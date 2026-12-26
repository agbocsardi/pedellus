/**
 * Turn, reply and notice delivery of the Telegram adapter: the outbound send and edit primitives,
 * the typing indicator, per-chat coalescing, the dispatch loop over the durable pending records and
 * the bounded failure bookkeeping that holds a permanently failing delivery instead of retrying it
 * forever.
 *
 * The durable records are the authority: every attempt persists its write-ahead intent first, a
 * proven non-send drops it, an accepted message id advances the cursor and an ambiguous outcome is
 * quarantined as `unknown` and never resent. Nothing here admits owner input or executes a control.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { AssistantEntry, type Conversation, type SubmissionId } from "@earendil-works/pi-durable";
import { withTelemetry } from "@earendil-works/chord/context";
import type { Message } from "grammy/types";
import { journalEvent, observeOperation } from "../../shared/diagnostics/observability.js";
import { recoverMediaRejection } from "../../media/context-repair.js";
import { PLAIN_TEXT_LIMIT, RICH_TEXT_LIMIT, disableRichMessages, escapeTelegramLiteral, isRichCapabilityRejection, isRichFormatRejection, richMessagesEnabled, splitRichText } from "./telegram-rich.js";
import { TELEGRAM_COALESCE_LIMITS, coalescedInputText, type TelegramInputPart } from "./telegram-interactions.js";
import { DeliveryTracker, MAX_DELIVERY_FAILURES } from "../session-runtime.js";
import {
  rememberOutgoingTelegramTarget,
  reportedControls,
  requestIdFor,
  type TelegramPendingDelivery,
  type TelegramSession,
} from "./telegram-session.js";
import {
  SubmissionOrderQueue,
  createPreviewWatcher,
  isLiveGeneratingFor,
  resolveSharedDeliveryGroup,
  sharedDeliveryRole,
  type LiveView,
  type PreviewWatcher,
  type SubmissionSlot,
} from "../turn-runtime.js";
import {
  TelegramApiError,
  isMessageNotFound,
  isNotModified,
  isProvenRefusal,
  type ApiCallOptions,
  type TelegramSendTextOptions,
} from "./telegram-transport.js";
import type { TelegramAttachmentIngress } from "./telegram-attachments.js";

/** The `sendMessage` limit; a rich message uses `RICH_TEXT_LIMIT` and falls back to this. */
const TELEGRAM_LIMIT = PLAIN_TEXT_LIMIT;
/** Input replies and acknowledgements have separate concurrency bounds, so a full reply queue cannot hide an ack. */
const MAX_ACTIVE_REPLIES = 8;
const MAX_ACTIVE_NOTICES = 8;
/** Telegram typing actions expire after about five seconds; refresh before that while a turn is active. */
const TYPING_REFRESH_MS = 4_000;
/** Coalescing delay between live preview edits. */
const PREVIEW_DELAY_MS = 700;

type PendingReply = TelegramPendingDelivery;
type ChunkPlan = "rich-v1" | "preview-v1" | "legacy";

/** One chat's shared typing indicator; overlapping queued turns keep it alive until the last settles. */
type TypingLoop = {
  /** Overlapping queued turns in one chat share this loop; the indicator stays until the last one settles. */
  turns: number;
  unavailable: boolean;
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/**
 * An ordinary owner input that a short idle window may hold open for the next one. Notices, steers,
 * legacy records and records already claimed by a send are excluded; a steer keeps its own native
 * placement, so coalescing never changes busy-mode behavior. A control seals the boundary instead.
 */
export function coalescableRecord(record: TelegramPendingDelivery): boolean {
  return record.notice !== true && record.hold !== true && record.whenBusy === undefined &&
    record.deliveryStatus === undefined && record.sendIntent === undefined &&
    record.admittedAtMs !== undefined && record.inputMessageId !== undefined &&
    record.coalescedParts === undefined && record.nextChunkIndex === 0 && record.messageId === undefined;
}

/**
 * Whether the typing indicator truthfully represents live work of one admitted input: an active
 * generation attempt of that input's run. A queued input, a tool round, a run natively waiting for
 * another task, a parked run and an answered run are not generating, so they do not type. Typing is
 * therefore presence, never a promise of progress and never an endless keepalive for background work.
 */
export function telegramTypingActive(live: LiveView, submissionId: number | undefined): boolean {
  return isLiveGeneratingFor(live, submissionId);
}

export interface TelegramDeliveryOptions {
  readonly session: TelegramSession;
  readonly attachments: TelegramAttachmentIngress;
  /** Whether this chat's ordinary inputs wait behind an unresolved control. */
  gated(chatId: number): boolean;
}

/** What the adapter and the model-action host may ask of delivery. */
export interface TelegramDelivery {
  /** Send one outbound text, preferring a rich markdown message; `undefined` when a gate skipped it. */
  send(chatId: number, text: string, options: TelegramSendTextOptions): Promise<number | undefined>;
  /** Chunk one text for a delivery plan. */
  split(text: string, plan?: ChunkPlan): string[];
  /** Dispatch every pending delivery this cycle allows. */
  drain(): void;
  /** Let one newly admitted ordinary message extend a waiting delivery's idle window. */
  extendCoalesceWindow(chatId: number): void;
  /** Close this chat's idle window now, so a control seals the boundary it applies. */
  sealCoalesceWindow(chatId: number): void;
  /** Release every waiting window, so shutdown never waits for an idle timer. */
  releaseCoalesceWindows(): void;
  /** Stop every chat's shared typing loop. */
  stopTyping(): void;
  /** Resolves once every in-flight delivery task settled. */
  settle(): Promise<void>;
  /** Start a new dispatch cycle: a record that failed in the previous one may be attempted again. */
  resetCycle(): void;
  /** Quarantine every record whose write-ahead send intent survived a crash. */
  recoverUnknownSends(): Promise<void>;
  /** The channel's own submission order, shared with the owner controls that flush ahead of inputs. */
  readonly order: SubmissionOrderQueue<number>;
}

export function createTelegramDelivery(options: TelegramDeliveryOptions): TelegramDelivery {
  const { session, attachments, gated } = options;
  const transport = session.transport;
  const api = session.api;
  const signal = session.signal;
  const active = new Set<Promise<void>>();
  let activeReplies = 0;
  let activeNotices = 0;
  /**
   * Each chat's submission order: a delivery reserves its place when it is dispatched, before any
   * asynchronous preparation, so admission order never depends on how long a lookup takes.
   */
  const order = new SubmissionOrderQueue<number>();
  /** In-flight, per-cycle-failed and consecutively-failed deliveries, with the hold bound. */
  const tracker = new DeliveryTracker<number>(MAX_DELIVERY_FAILURES);

  /** Chunk boundaries are independent of the process-local rich capability latch. */
  const split = (text: string, plan: ChunkPlan = "rich-v1"): string[] =>
    plan === "legacy" ? splitTelegramText(text) :
      splitRichText(text, plan === "preview-v1" ? PLAIN_TEXT_LIMIT : RICH_TEXT_LIMIT);

  const rememberOutgoing = (chatId: number, messageId: number, text: string) =>
    rememberOutgoingTelegramTarget(session, chatId, messageId, text);

  /**
   * Send one outbound text, preferring a rich markdown message.
   *
   * The body is sent as markdown so the visible text is what the model produced. Two rejections fall
   * back to plain text because both are proven non-sends: the server has no rich method at all (then
   * latched off for the process) and the body could not be parsed or was too long. Every other
   * rejection and every ambiguous outcome propagates unchanged, so no caller resends blindly.
   *
   * `literal` escapes host-generated text (`/status`, help, control acknowledgements) so rich
   * markdown renders paths, ids and placeholders exactly as written.
   */
  const send = async (
    chatId: number,
    text: string,
    sendOptions: TelegramSendTextOptions,
  ): Promise<number | undefined> => {
    const body = sendOptions.richBody ?? (sendOptions.mode === "literal" ? escapeTelegramLiteral(text) : text);
    const reply: { reply_parameters?: { message_id: number; allow_sending_without_reply: boolean } } =
      sendOptions.replyTo === undefined
        ? {}
        : { reply_parameters: { message_id: sendOptions.replyTo, allow_sending_without_reply: false } };
    const callOptions: ApiCallOptions = {
      ...(sendOptions.throttle === undefined ? {} : { throttle: sendOptions.throttle }),
      ...(sendOptions.replaceable === undefined ? {} : { replaceable: sendOptions.replaceable }),
    };
    if (richMessagesEnabled()) {
      let richAccepted = false;
      try {
        const sent = await transport.call<Message.RichMessageMessage>("sendRichMessage", async (callSignal) => {
          await sendOptions.hooks.before(text);
          if (signal?.aborted) {
            await sendOptions.hooks.abandoned();
            throw new TelegramApiError("sendRichMessage", 0, "not-sent");
          }
          try {
            return await transport.inChatOrder(chatId, () => api.sendRichMessage(
              chatId, { markdown: body }, reply, callSignal,
            ));
          } catch (error) {
            if (isProvenRefusal(error)) await sendOptions.hooks.abandoned();
            throw error;
          }
        }, callOptions);
        if (sent === undefined) return undefined;
        richAccepted = true;
        await sendOptions.hooks.partAccepted?.(sent.message_id, text);
        await rememberOutgoing(chatId, sent.message_id, text);
        await sendOptions.hooks.accepted(sent.message_id, text);
        return sent.message_id;
      } catch (error) {
        if (richAccepted || !(error instanceof TelegramApiError) || error.outcome !== "rejected") throw error;
        if (isRichCapabilityRejection(error)) {
          disableRichMessages();
          console.warn("Telegram rich messages are unavailable here; this process now sends plain text.");
        } else if (!isRichFormatRejection(error)) {
          throw error;
        }
      }
    }
    // Plain fallback: the rich body was refused before anything was shown, so the same text is safe
    // to send, split inside the sendMessage limit. All parts share one recorded intent, so a crash
    // leaves the whole chunk ambiguous instead of a later replay sending part of it twice.
    const parts = splitPlainTextLossless(text);
    let first: number | undefined;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      try {
        const sent = await transport.call<Message.TextMessage>("sendMessage", async (callSignal) => {
          await sendOptions.hooks.before(part);
          if (signal?.aborted) {
            if (index === 0) await sendOptions.hooks.abandoned();
            throw new TelegramApiError("sendMessage", 0, "not-sent");
          }
          try {
            return await transport.inChatOrder(chatId, () => api.sendMessage(
              chatId, part, index === 0 ? reply : {}, callSignal,
            ));
          } catch (error) {
            if (index === 0 && isProvenRefusal(error)) await sendOptions.hooks.abandoned();
            throw error;
          }
        }, callOptions);
        if (sent === undefined) {
          if (first !== undefined) throw new TelegramApiError("sendMessage", 0, "unknown");
          return undefined;
        }
        first = first ?? sent.message_id;
        await sendOptions.hooks.partAccepted?.(sent.message_id, part);
        await rememberOutgoing(chatId, sent.message_id, part);
      } catch (error) {
        if (first !== undefined || index > 0) {
          // Earlier parts were accepted, so this chunk as a whole is no longer a definite non-send.
          throw new TelegramApiError("sendMessage", 0, "unknown", "plain fallback lost part of the chunk");
        }
        throw error;
      }
    }
    if (first === undefined) return undefined;
    await sendOptions.hooks.accepted(first, text);
    return first;
  };

  /**
   * Edit an existing message in place, preferring rich markdown for the same reasons the send path
   * does. A body Telegram refuses to parse falls back to the plain edit, which is a proven non-edit.
   * "Not modified" and "not found" stay the caller's concern: they arrive unchanged as rejections.
   * Returns false only when a replaceable edit was skipped by the flood gate.
   */
  const edit = async (
    chatId: number,
    messageId: number,
    text: string,
    editOptions: {
      mode?: "markdown" | "literal";
      throttle?: TelegramSendTextOptions["throttle"];
      replaceable?: boolean;
    } = {},
  ): Promise<boolean> => {
    const body = editOptions.mode === "literal" ? escapeTelegramLiteral(text) : text;
    const callOptions: ApiCallOptions = {
      ...(editOptions.throttle === undefined ? {} : { throttle: editOptions.throttle }),
      ...(editOptions.replaceable === undefined ? {} : { replaceable: editOptions.replaceable }),
    };
    if (richMessagesEnabled()) {
      try {
        const edited = await transport.call("editMessageText", (callSignal) => transport.inChatOrder(chatId, () =>
          api.editMessageText(chatId, messageId, { markdown: body }, {}, callSignal)),
        callOptions);
        return edited !== undefined;
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.outcome !== "rejected") throw error;
        if (isRichCapabilityRejection(error)) {
          disableRichMessages();
          console.warn("Telegram rich messages are unavailable here; this process now sends plain text.");
        } else if (!isRichFormatRejection(error)) {
          throw error;
        }
      }
    }
    const edited = await transport.call("editMessageText", (callSignal) => transport.inChatOrder(chatId, () =>
      api.editMessageText(chatId, messageId, text, {}, callSignal)),
    callOptions);
    return edited !== undefined;
  };

  // ── Typing indicator ──────────────────────────────────────────────────────

  /**
   * Best-effort presence for live inbound turns only. One refresh loop per chat is shared by queued turns, so a
   * second turn cannot duplicate it. There is no durable typing state and no retry: the shared flood gate lets a
   * refresh yield, and any failure is ignored because the indicator is replaceable feedback.
   */
  const typingLoops = new Map<number, TypingLoop>();
  const refreshTyping = async (chatId: number, loop: TypingLoop): Promise<void> => {
    if (loop.stopped || !session.active()) return;
    try {
      const sent = await transport.call("sendChatAction",
        (callSignal) => api.sendChatAction(chatId, "typing", {}, callSignal),
        { throttle: transport.outbound, replaceable: true });
      if (!loop.stopped && !signal?.aborted) {
        if (sent === undefined && !loop.unavailable) {
          journalEvent("telegram.typing.skipped", { "chat.id": chatId, "cooldown.ms": transport.outbound.remainingMs() });
        } else if (sent !== undefined && loop.unavailable) {
          journalEvent("telegram.typing.recovered", { "chat.id": chatId });
        }
        loop.unavailable = sent === undefined;
      }
    } catch (error) {
      if (!loop.stopped && !signal?.aborted) {
        if (!loop.unavailable) journalEvent("telegram.typing.failed", { "chat.id": chatId }, error);
        loop.unavailable = true;
      }
    }
    if (loop.stopped) return;
    loop.timer = setTimeout(() => {
      loop.timer = undefined;
      void refreshTyping(chatId, loop);
    }, TYPING_REFRESH_MS);
  };
  const stopTypingLoop = (chatId: number, loop: TypingLoop): void => {
    loop.stopped = true;
    if (loop.timer !== undefined) {
      clearTimeout(loop.timer);
      loop.timer = undefined;
    }
    if (typingLoops.get(chatId) === loop) typingLoops.delete(chatId);
  };
  const startTyping = (chatId: number): (() => void) => {
    if (!session.active()) return () => undefined;
    let loop = typingLoops.get(chatId);
    if (loop === undefined) {
      const created: TypingLoop = { turns: 0, unavailable: false, stopped: false, timer: undefined };
      typingLoops.set(chatId, created);
      loop = created;
      void refreshTyping(chatId, created);
    }
    loop.turns += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      loop!.turns -= 1;
      if (loop!.turns === 0) stopTypingLoop(chatId, loop!);
    };
  };

  // ── Coalescing ───────────────────────────────────────────────────────────

  /**
   * Per-chat coalescing gate for the delivery that currently holds this chat's submission place.
   * Each newly admitted ordinary message resets a short idle timer (up to a fixed extension cap);
   * then the waiting delivery merges the records that arrived. Nothing here is durable: every
   * admitted message already has its pending record and polling offset committed, so a restart either
   * merges the surviving records again or delivers them separately — never both and never neither.
   */
  const coalesceWaiters = new Map<number, () => void>();
  const coalesceTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const coalesceExtensions = new Map<number, number>();

  const sealCoalesceWindow = (chatId: number): void => {
    const timer = coalesceTimers.get(chatId);
    if (timer !== undefined) clearTimeout(timer);
    coalesceTimers.delete(chatId);
    coalesceExtensions.delete(chatId);
    const waiter = coalesceWaiters.get(chatId);
    coalesceWaiters.delete(chatId);
    waiter?.();
  };

  /** Open this chat's idle window; `undefined` when the chat already has one or is stopping. */
  const openCoalesceWindow = (chatId: number): Promise<void> | undefined => {
    if (!session.active() || coalesceWaiters.has(chatId)) return undefined;
    return new Promise<void>((resolve) => {
      coalesceWaiters.set(chatId, resolve);
      coalesceTimers.set(chatId,
        setTimeout(() => sealCoalesceWindow(chatId), TELEGRAM_COALESCE_LIMITS.idleMs));
    });
  };

  /** Let one newly admitted ordinary message extend a waiting delivery's idle window, within the cap. */
  const extendCoalesceWindow = (chatId: number): void => {
    const timer = coalesceTimers.get(chatId);
    if (timer === undefined || !coalesceWaiters.has(chatId)) return;
    const extensions = coalesceExtensions.get(chatId) ?? 0;
    if (extensions >= TELEGRAM_COALESCE_LIMITS.maxExtensions) return;
    clearTimeout(timer);
    coalesceExtensions.set(chatId, extensions + 1);
    coalesceTimers.set(chatId, setTimeout(() => sealCoalesceWindow(chatId), TELEGRAM_COALESCE_LIMITS.idleMs));
  };

  /** Whether `candidate` is a later ordinary message from this same sender and chat that may join. */
  const coalescableWith = (owner: PendingReply, candidate: PendingReply): boolean =>
    candidate.updateId !== owner.updateId && candidate.updateId > owner.updateId &&
    candidate.chatId === owner.chatId && candidate.sessionKey === owner.sessionKey &&
    candidate.senderId === owner.senderId && coalescableRecord(candidate);

  /**
   * Give consecutive ordinary owner messages (and the separate updates of one media album) a bounded
   * chance to join this turn. The wait is a short in-memory idle window; the merge itself is one
   * commit that appends each later record's already-admitted text and attachments to this record in
   * arrival order and removes those records. That keeps the earlier record's stable request id and
   * its one reply, and a restart after the merge delivers the merged input once.
   *
   * Returns `absent` when this record is gone (already merged into an earlier delivery): the caller
   * then stops without submitting anything, so the same input cannot run twice.
   */
  const coalesceAdmittedDelivery = async (item: PendingReply): Promise<"ready" | "absent"> => {
    if (!coalescableRecord(item) || session.earlySubmissions.has(item.updateId)) return "ready";
    // Already merged into an earlier delivery: submit nothing, so the same input cannot run twice.
    if (!session.state().pending.some((entry) => entry.updateId === item.updateId)) return "absent";
    const wait = openCoalesceWindow(item.chatId);
    if (wait !== undefined) await wait;
    if (signal?.aborted) return "ready";
    let absent = false;
    await session.commit(async (_tx, doc) => {
      const owner = doc.pending.find((entry) => entry.updateId === item.updateId);
      if (owner === undefined) {
        absent = true;
        return;
      }
      if (!coalescableRecord(owner)) return;
      const parts: TelegramInputPart[] = [owner.inputMessageId === undefined
        ? { text: owner.text }
        : { messageId: owner.inputMessageId, text: owner.text }];
      const attachments = [...(owner.attachments ?? [])];
      const absorbed = new Set<number>();
      let chars = owner.text.length;
      for (const candidate of doc.pending) {
        if (candidate.chatId !== owner.chatId || candidate.updateId <= owner.updateId) continue;
        // Only consecutive same-chat inputs may join: another sender, a notice or control is a
        // barrier, never something to skip in search of a later matching message.
        if (!coalescableWith(owner, candidate) || doc.controls.some((control) =>
          control.chatId === owner.chatId && control.updateId > owner.updateId
          && control.updateId < candidate.updateId)) break;
        const nextChars = chars + candidate.text.length;
        if (parts.length >= TELEGRAM_COALESCE_LIMITS.maxParts ||
            nextChars > TELEGRAM_COALESCE_LIMITS.maxChars) break;
        parts.push(candidate.inputMessageId === undefined
          ? { text: candidate.text }
          : { messageId: candidate.inputMessageId, text: candidate.text });
        attachments.push(...(candidate.attachments ?? []));
        absorbed.add(candidate.updateId);
        chars = nextChars;
      }
      if (absorbed.size === 0) return;
      owner.text = coalescedInputText(parts);
      owner.coalescedParts = parts.length;
      if (attachments.length > 0) owner.attachments = attachments;
      doc.pending = doc.pending.filter((entry) => !absorbed.has(entry.updateId));
    });
    if (absent) return "absent";
    const merged = session.state().pending.find((entry) => entry.updateId === item.updateId);
    if (merged === undefined) return "absent";
    item.text = merged.text;
    if (merged.coalescedParts === undefined) delete item.coalescedParts;
    else item.coalescedParts = merged.coalescedParts;
    if (merged.attachments !== undefined) item.attachments = merged.attachments;
    return "ready";
  };

  // ── Pending-record commits ────────────────────────────────────────────────

  const mutatePending = (
    updateId: number,
    change: (item: PendingReply) => void,
    commitContext = session.context,
  ) => session.updatePending(updateId, change, commitContext);
  const clearSendIntent = (updateId: number) => mutatePending(updateId, (entry) => {
    delete entry.deliveryStatus;
    delete entry.sendIntent;
  }, session.cleanupContext);
  const rememberMessage = (updateId: number, messageId: number, text: string) =>
    mutatePending(updateId, (item) => { item.messageId = messageId; item.lastText = text; }, session.cleanupContext);
  const rememberText = (updateId: number, text: string) =>
    mutatePending(updateId, (item) => { item.lastText = text; }, session.cleanupContext);
  const clearPreview = (updateId: number) => mutatePending(updateId, (item) => {
    delete item.messageId;
    delete item.lastText;
  }, session.cleanupContext);
  const markChunkDelivered = (updateId: number, index: number, text: string, messageId?: number) =>
    mutatePending(updateId, (item) => {
      item.nextChunkIndex = Math.max(item.nextChunkIndex, index + 1);
      if (index === 0) {
        item.lastText = text;
        if (messageId !== undefined) item.messageId = messageId;
      }
    }, session.cleanupContext);
  const markUnknown = (updateId: number, stage: "preview" | "final", chunkIndex?: number) =>
    mutatePending(updateId, (item) => {
      item.deliveryStatus = "unknown";
      item.unknownStage = stage;
      item.unknownSince = Date.now();
      if (chunkIndex === undefined) delete item.unknownChunkIndex;
      else item.unknownChunkIndex = chunkIndex;
    }, session.cleanupContext);

  const forget = async (updateId: number): Promise<void> => {
    tracker.forget(updateId);
    session.earlySubmissions.delete(updateId);
    await session.commit((_tx, doc) => {
      const lateFor = doc.pending.find((entry) => entry.updateId === updateId)?.lateFor;
      doc.pending = doc.pending.filter((entry) => entry.updateId !== updateId);
      // Its terminal report (interrupted or refused) is now durably delivered, so the record has served
      // its purpose, unless another queued notice (its own acknowledgement or a late one) still reports it.
      const reported = reportedControls(doc.pending);
      doc.controls = doc.controls.filter((entry) =>
        !((entry.updateId === updateId || entry.updateId === lateFor) && !reported.has(entry.updateId) &&
          (entry.status === "unconfirmed" || entry.status === "refused")));
    }, session.cleanupContext);
  };

  /**
   * The admitted messages of this chat whose native submission settled with `answer`, with the earliest
   * native submission as the one that delivers their single shared reply. Durable settlement evidence plus
   * committed pending membership decide it, so every observer computes the same owner without a lock and a
   * reopened process reaches the same answer. A failed run has no committed answer and is never grouped.
   */
  const sharedDeliveryGroup = (conversationId: Conversation["id"], current: PendingReply, answer: number) =>
    // A read-only commit: committed pending membership and submissions are the whole identity.
    session.commit(async (tx, doc) => {
      const candidates = doc.pending
        .filter((candidate) => candidate.sessionKey === current.sessionKey)
        .map((candidate) => ({ key: candidate.updateId, requestId: requestIdFor(session.identity, candidate.updateId) }));
      const group = await resolveSharedDeliveryGroup(tx, conversationId, candidates, answer);
      return { ...group, present: doc.pending.some((candidate) => candidate.updateId === current.updateId) };
    });

  /**
   * One commit that retires this delivery owner and every still-pending sibling of the same answer, so a
   * delivered shared answer can never be sent again by a record left behind by a crash or a slow observer.
   * An unknown or held sibling keeps its own evidence: only pending membership is retired here.
   */
  const retireSharedDelivery = async (conversation: Conversation, current: PendingReply, answer: number) => {
    const group = await sharedDeliveryGroup(conversation.id, current, answer);
    const retired = new Set(group.keys);
    retired.add(current.updateId);
    for (const updateId of retired) {
      tracker.forget(updateId);
      session.earlySubmissions.delete(updateId);
    }
    await session.commit((_tx, doc) => {
      doc.pending = doc.pending.filter((entry) => !retired.has(entry.updateId));
      doc.controls = doc.controls.filter((entry) => !(retired.has(entry.updateId) &&
        (entry.status === "unconfirmed" || entry.status === "refused")));
    }, session.cleanupContext);
  };

  /**
   * A known Telegram rejection will not improve on retry, and a repeated failure should stay visible instead of
   * retrying on every poll. Hold the record for reconciliation; it is never resent automatically.
   *
   * Every attempt counts in the cycle and in the bounded consecutive-failure count, so the record is
   * skipped until the next poll instead of retried at once. Two outcomes are never held: an ambiguous
   * send is already quarantined by its own write-ahead intent, and a flood wait is a cooldown
   * instruction the shared gate already deferred.
   */
  const holdFailedDelivery = async (updateId: number, error: unknown): Promise<void> => {
    if (error instanceof TelegramApiError && (error.outcome === "unknown" || error.status === 429)) {
      tracker.skipThisCycle(updateId);
      return;
    }
    const failure = tracker.recordFailure(updateId);
    const rejected = error instanceof TelegramApiError && error.outcome === "rejected";
    if (!rejected && !failure.held) return;
    await mutatePending(updateId, (item) => {
      if (item.deliveryStatus === "unknown") return;
      item.deliveryStatus = "failed";
      delete item.sendIntent;
    }, session.cleanupContext);
    tracker.forget(updateId);
    console.warn(`Telegram delivery for update ${updateId} is held after ${failure.count} failure(s); inspect the Durable channel-state record.`);
  };

  // ── Dispatch ──────────────────────────────────────────────────────────────

  const drain = (): void => {
    if (!session.active()) return;
    const heldChats = new Set<number>();
    for (const item of session.state().pending) {
      const notice = item.notice === true;
      if (item.hold === true) {
        heldChats.add(item.chatId);
        continue;
      }
      // A chat's notices keep admission order behind an acknowledgement that is still held.
      if (notice && heldChats.has(item.chatId)) continue;
      if (notice ? activeNotices >= MAX_ACTIVE_NOTICES : activeReplies >= MAX_ACTIVE_REPLIES) continue;
      // A gated chat holds its inputs; an acknowledgement is never a model submission, so it can still be delivered.
      if (!notice && gated(item.chatId)) continue;
      if (item.deliveryStatus !== undefined && session.allows(item.senderId)) continue;
      if (tracker.isActive(item.updateId) || tracker.isSkippedThisCycle(item.updateId)) continue;
      tracker.start(item.updateId);
      if (notice) activeNotices += 1;
      else activeReplies += 1;
      const slot = order.beginSubmission(item.chatId);
      const task = observeOperation("gateway.telegram.delivery", {
        "update.id": item.updateId, "chat.id": item.chatId, notice,
        "queue.depth": session.state().pending.length, attempt: tracker.failureCount(item.updateId) + 1,
      }, (trace) => deliver(item, slot, trace)).catch(async (error: unknown) => {
        // The span logs safe failure causes; keep durable state for the next polling cycle.
        await holdFailedDelivery(item.updateId, error).catch(() => undefined);
      }).finally(() => {
        slot.release();
        if (notice) activeNotices -= 1;
        else activeReplies -= 1;
        active.delete(task);
        tracker.finish(item.updateId);
        if (session.active()) drain();
      });
      active.add(task);
    }
  };

  const deliver = async (item: PendingReply, slot: SubmissionSlot, trace: TelemetrySpan): Promise<void> => {
    if (!session.allows(item.senderId)) {
      if (item.messageId !== undefined) {
        await transport.call("deleteMessage", (callSignal) => transport.inChatOrder(item.chatId,
          () => api.deleteMessage(item.chatId, item.messageId!, callSignal)), { throttle: transport.outbound }).catch(() => undefined);
      }
      await forget(item.updateId);
      return;
    }
    if (item.notice === true) {
      await deliverNotice(item);
      return;
    }
    // Enter this chat's submission order before any asynchronous preparation, so a slow first lookup cannot let a
    // later message submit ahead of an earlier one.
    await observeOperation("gateway.telegram.queue", {}, () => slot.prior, trace);
    // A short, bounded idle window lets consecutive ordinary owner messages join this turn. The wait
    // holds this chat's submission place, so a later message's own delivery cannot submit first.
    const coalesced = await observeOperation("gateway.telegram.coalesce", {},
      () => coalesceAdmittedDelivery(item), trace);
    if (coalesced === "absent") return;
    // Attachment storage and local transcription happen inside this chat's admission order, before the model sees
    // anything. A failure keeps the durable record and the ordinary retry path; other chats keep polling.
    const content = await observeOperation("gateway.telegram.prepare", {},
      (span) => attachments.prepare(item, span), trace);
    const conversation = await observeOperation("gateway.telegram.conversation", {},
      () => session.gateway.conversationFor(item.sessionKey, session.context), trace);
    trace.setAttributes({ "conversation.id": conversation.id });
    const requestId = requestIdFor(session.identity, item.updateId);
    let submissionId: SubmissionId | undefined;
    let stopTyping: (() => void) | undefined;
    // Typing follows the committed live state, not submission: it starts when this input's run has
    // an active generation attempt, and stops at every other boundary (queued, tool round, waiting
    // for another task, parked, answered). A run waiting on background work therefore never keeps it
    // alive, and a tool round never pretends the model is typing.
    const syncTyping = (live: LiveView) => {
      if (telegramTypingActive(live, submissionId)) {
        if (stopTyping !== undefined) return;
        // One shared loop per chat: only a new loop is a request worth recording.
        if (!typingLoops.has(item.chatId)) {
          journalEvent("telegram.typing.requested", { "update.id": item.updateId, "chat.id": item.chatId });
        }
        stopTyping = startTyping(item.chatId);
        return;
      }
      stopTyping?.();
      stopTyping = undefined;
    };
    // One preview per run: only the run's first input publishes, so a steered sibling keeps the
    // chat's typing indicator but never publishes a second preview message.
    const watcher: PreviewWatcher = await createPreviewWatcher({
      conversation,
      context: session.context,
      delayMs: PREVIEW_DELAY_MS,
      publish: publishPreview,
      onFrame: (_view, frame) => syncTyping(frame.live),
      publishFailure: "rethrow",
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      const early = session.earlySubmissions.get(item.updateId);
      session.earlySubmissions.delete(item.updateId);
      if (early === undefined) {
        await session.gateway.beforeOwnerInput?.(item.sessionKey, conversation.id, content, session.context);
      }
      // The admission itself decided the busy-mode, so a later configuration change cannot redefine this message.
      const submission = early ?? await conversation.submit({
        type: "input",
        content,
        requestId,
        whenBusy: await session.submissionMode(conversation, item),
      }, withTelemetry(trace, session.context));
      // Ordering is established; free the chat's next submission place while this turn runs.
      slot.release();
      submissionId = submission.id;
      watcher.setSubmission(submission.id);
      // The acquisition/current watch value may already hold this run's generation; the next frame
      // covers the case where it starts later.
      syncTyping(watcher.value.docs["pi.live"] as LiveView);
      trace.setAttributes({ "submission.id": submission.id });
      let settled = await observeOperation("gateway.telegram.settlement", { "submission.id": submission.id },
        () => submission.wait(session.context), trace);
      if (settled.status === "unanswered" && settled.reason === "model_error") {
        const recovered = await recoverMediaRejection(conversation, settled, withTelemetry(trace, session.context), {
          onContinueSubmission: (continueId) => {
            submissionId = continueId;
            watcher.setSubmission(continueId);
            syncTyping(watcher.value.docs["pi.live"] as LiveView);
          },
        });
        if (recovered !== undefined) settled = recovered;
      }
      trace.setAttributes({ status: settled.status });
      if (settled.status !== "done" || (settled.type !== "input" && settled.type !== "continue")) {
        // A native abort or a queued reset deliberately ends the turn: it is not a delivery failure to report.
        const intentional = settled.status === "unanswered" &&
          (settled.reason === "aborted" || settled.reason === "reset");
        trace.setAttributes({ intentional });
        if (!intentional) trace.setStatus({ status: "error" });
        await watcher.stop();
        // A failed run has no committed answer and Durable exposes no run identity at settlement, so each
        // admitted message reports its own fixed notice. Grouping by the identical reason text would let a
        // held notice silently own an unrelated later failure.
        if (!intentional) await flushFinal("Your request could not be completed. Please try again.");
        await forget(item.updateId);
        return;
      }
      const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), session.context);
      const message = answer?.model?.[0] as AssistantMessage | undefined;
      const answerText = message?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("") ?? "";
      // Inputs the run consumed settle with this same committed answer, so one of them owns its single reply.
      const group = await sharedDeliveryGroup(conversation.id, item, settled.answer);
      const role = sharedDeliveryRole(group, item.updateId, group.present);
      trace.setAttributes({ outcome: role });
      await watcher.stop();
      if (role === "owner") {
        await observeOperation("gateway.telegram.reply", {}, () => flushFinal(answerText), trace);
        await retireSharedDelivery(conversation, item, settled.answer);
      } else if (role === "sibling") {
        await forget(item.updateId);
      }
    } finally {
      stopTyping?.();
      await watcher.stop();
    }

    async function deliverNotice(current: PendingReply) {
      // One bounded host-generated notice: `literal` keeps paths, ids and placeholders exactly as written.
      if (current.nextChunkIndex > 0) {
        await forget(current.updateId);
        return;
      }
      const sent = await sendTelegramMessage(current.text, "final", 0, false, "literal",
        current.noticeFormat === "status" || current.noticeFormat === "model"
          ? formatReadOnlyNotice(current.text, current.noticeFormat) : undefined);
      if (sent === undefined) throw new Error("Telegram send returned no result");
      await forget(current.updateId);
    }

    async function flushFinal(text: string) {
      let current = session.state().pending.find((entry) => entry.updateId === item.updateId) ?? item;
      if (current.chunkPlan !== undefined && current.chunkPlan !== "legacy" &&
          current.chunkPlan !== "rich-v1" && current.chunkPlan !== "preview-v1") {
        throw new Error("Telegram delivery has an invalid chunk plan");
      }
      // Old in-flight cursors refer to the original 4096-character split. A preview's first
      // final chunk must also fit a plain edit if Telegram rejects rich formatting.
      const plan = current.chunkPlan ?? (current.nextChunkIndex > 0 ? "legacy" :
        current.messageId === undefined ? "rich-v1" : "preview-v1");
      if (current.chunkPlan === undefined) {
        await mutatePending(item.updateId, (entry) => { entry.chunkPlan = plan; });
        current = session.state().pending.find((entry) => entry.updateId === item.updateId) ?? current;
      }
      // Before rich messages, foreground answers were trimmed before legacy chunking. Preserve
      // that exact input for an already-progressed legacy cursor during upgrade recovery.
      if (text.trim() === "" && current.messageId !== undefined) {
        // An empty final must remove a streamed preview. Keep its durable id until deletion is
        // confirmed: on an ambiguous result recovery retries deletion, where not-found is success.
        try {
          await transport.call("deleteMessage", (callSignal) => transport.inChatOrder(item.chatId, () =>
            api.deleteMessage(item.chatId, current.messageId!, callSignal)), { throttle: transport.outbound });
        } catch (error) {
          if (error instanceof TelegramApiError && error.method === "deleteMessage" && error.status === 400 &&
              error.description === "Bad Request: message to delete not found") {
            // Deletion is already achieved.
          } else {
            if (error instanceof TelegramApiError && error.outcome === "unknown") {
              await markUnknown(item.updateId, "final");
              console.warn(`Telegram preview deletion outcome unknown for update ${item.updateId}; inspect the Durable channel-state record.`);
            }
            throw error;
          }
        }
        await clearPreview(item.updateId);
        current = session.state().pending.find((entry) => entry.updateId === item.updateId) ?? current;
      }
      if (text.trim() === "") return;
      const chunks = split(plan === "legacy" ? text.trim() : text, plan);
      for (let index = current.nextChunkIndex; index < chunks.length; index++) {
        const chunk = chunks[index]!;
        if (index === 0 && current.messageId !== undefined) {
          if (current.lastText !== chunk) {
            try {
              await edit(item.chatId, current.messageId!, chunk, { throttle: transport.outbound });
            } catch (error) {
              if (isNotModified(error)) {
                // The remote edit may have succeeded before its response was lost.
              } else if (isMessageNotFound(error)) {
                await clearPreview(item.updateId);
                const sent = await sendTelegramMessage(chunk, "final", index);
                if (sent === undefined) throw new Error("Telegram send returned no result");
                await markChunkDelivered(item.updateId, index, chunk, sent);
                current = session.state().pending.find((entry) => entry.updateId === item.updateId) ?? current;
                continue;
              } else throw error;
            }
            await markChunkDelivered(item.updateId, index, chunk);
          } else {
            await markChunkDelivered(item.updateId, index, chunk);
          }
        } else {
          const sent = await sendTelegramMessage(chunk, "final", index);
          if (sent === undefined) throw new Error("Telegram send returned no result");
          await markChunkDelivered(item.updateId, index, chunk, index === 0 ? sent : undefined);
        }
        current = session.state().pending.find((entry) => entry.updateId === item.updateId) ?? current;
      }
    }

    async function sendTelegramMessage(
      text: string,
      stage: "preview" | "final",
      chunkIndex?: number,
      replaceable = false,
      mode: "markdown" | "literal" = "markdown",
      richBody?: string,
    ): Promise<number | undefined> {
      try {
        return await send(item.chatId, text, {
          mode,
          ...(richBody === undefined ? {} : { richBody }),
          replaceable,
          throttle: transport.outbound,
          hooks: {
            before: (attempt) => mutatePending(item.updateId, (entry) => {
              entry.deliveryStatus = "sending";
              entry.sendIntent = { text: attempt, stage, startedAt: Date.now(), ...(chunkIndex === undefined ? {} : { chunkIndex }) };
            }),
            abandoned: () => clearSendIntent(item.updateId),
            accepted: async (messageId, shown) => {
              await mutatePending(item.updateId, (entry) => {
                delete entry.deliveryStatus;
                delete entry.sendIntent;
                delete entry.unknownStage;
                delete entry.unknownChunkIndex;
                delete entry.unknownSince;
                if (stage === "final" && chunkIndex !== undefined) entry.nextChunkIndex = chunkIndex + 1;
                if (stage === "preview" || chunkIndex === 0) {
                  entry.messageId = messageId;
                  entry.lastText = shown;
                }
              }, session.cleanupContext);
            },
          },
        });
      } catch (error) {
        if (error instanceof TelegramApiError && error.outcome === "unknown") {
          await markUnknown(item.updateId, stage, chunkIndex);
          console.warn(`Telegram delivery outcome unknown for update ${item.updateId} (${stage}); inspect the Durable channel-state record.`);
        } else if (!(session.state().pending.find((entry) => entry.updateId === item.updateId)?.deliveryStatus === "sending")) {
          await clearSendIntent(item.updateId);
        } else {
          await markUnknown(item.updateId, stage, chunkIndex);
        }
        throw error;
      }
    }

    async function publishPreview(text: string) {
      // Previews stay inside one plain-sized message: they are replaced repeatedly while a turn runs.
      const preview = splitTelegramText(text)[0];
      if (!preview || signal?.aborted) return;
      const current = session.state().pending.find((entry) => entry.updateId === item.updateId) ?? item;
      if (current.deliveryStatus === "unknown" || current.lastText === preview) return;
      if (current.messageId === undefined) {
        const sent = await sendTelegramMessage(preview, "preview", undefined, true);
        if (sent !== undefined) await rememberMessage(item.updateId, sent, preview);
      } else {
        try {
          const edited = await edit(item.chatId, current.messageId!, preview, {
            throttle: transport.outbound,
            replaceable: true,
          });
          if (edited) await rememberText(item.updateId, preview);
        } catch (error) {
          if (isNotModified(error)) {
            await rememberText(item.updateId, preview);
          } else if (isMessageNotFound(error)) {
            await clearPreview(item.updateId);
            const sent = await sendTelegramMessage(preview, "preview", undefined, true);
            if (sent !== undefined) await rememberMessage(item.updateId, sent, preview);
          } else throw error;
        }
      }
    }
  };

  return {
    send,
    split,
    drain,
    order,
    resetCycle: () => tracker.resetCycle(),
    async recoverUnknownSends() {
      const interrupted = session.state().pending
        .filter((entry) => entry.sendIntent !== undefined || entry.deliveryStatus === "sending");
      for (const item of interrupted) {
        await markUnknown(item.updateId, item.sendIntent?.stage ?? "final", item.sendIntent?.chunkIndex);
        console.warn(`Telegram delivery outcome unknown for update ${item.updateId}; inspect the Durable channel-state record.`);
      }
    },
    extendCoalesceWindow,
    sealCoalesceWindow,
    releaseCoalesceWindows() {
      for (const chatId of [...coalesceWaiters.keys()]) sealCoalesceWindow(chatId);
    },
    stopTyping() {
      for (const [chatId, loop] of typingLoops) stopTypingLoop(chatId, loop);
    },
    async settle() {
      await Promise.allSettled([...active]);
    },
  };
}

/** A fixed host-generated notice layout; its underlying text stays plain. */
function formatReadOnlyNotice(text: string, kind: "status" | "model"): string {
  let inList = false;
  return text.split("\n").map((line) => {
    const escaped = escapeTelegramLiteral(line);
    if (kind === "status") {
      return escaped.replace(/^(Model|Run|Queued native inputs|Background):/u, "**$1:**");
    }
    const selected = /^\s+\\\* (.+)$/u.exec(escaped);
    const choice = /^\s{4}(.+)$/u.exec(escaped);
    if (selected !== null || choice !== null) {
      inList = true;
      return selected !== null ? `- **Selected:** ${selected[1]}` : `- ${choice![1]}`;
    }
    const separator = inList ? "\n" : "";
    inList = false;
    return separator + escaped.replace(/^(Current model|Configured default preset):/u, "**$1:**");
  }).join("\n");
}

function splitTelegramText(text: string): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > TELEGRAM_LIMIT) {
    let cut = remaining.lastIndexOf("\n", TELEGRAM_LIMIT);
    if (cut < TELEGRAM_LIMIT / 2) cut = remaining.lastIndexOf(" ", TELEGRAM_LIMIT);
    if (cut < TELEGRAM_LIMIT / 2) cut = TELEGRAM_LIMIT;
    if (cut > 0 && cut < remaining.length && /[\uD800-\uDBFF]/.test(remaining[cut - 1]!)) cut--;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\s+/, "");
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/** Plain fallback must preserve all whitespace and stay inside Telegram's per-message limit. */
function splitPlainTextLossless(text: string): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + TELEGRAM_LIMIT, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf("\n", end - 1);
      const space = text.lastIndexOf(" ", end - 1);
      const boundary = newline >= offset + TELEGRAM_LIMIT / 2 ? newline + 1 :
        space >= offset + TELEGRAM_LIMIT / 2 ? space + 1 : end;
      end = boundary;
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

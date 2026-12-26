/**
 * Discord delivery of admitted work: the bounded dispatch loop, the turn that owns one answer, host
 * notices, previews and the write-ahead intents that make every external request honest.
 *
 * Delivery is at-most-once with an honest unknown: an intent is committed before one external request
 * leaves, a proven refusal is retried or held, and an ambiguous outcome is quarantined and never
 * resent. The dispatch loop is per adapter lifetime: a record starts at most once at a time, a failed
 * record waits for the next scan cycle, and a record whose consecutive failures reach the shared
 * bound is held for inspection.
 */
import { withTelemetry } from "@earendil-works/chord/context";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import type {
  Conversation,
  ConversationId,
  SubmissionId,
} from "@earendil-works/pi-durable";
import type { AssistantMessage, ImageContent, TextContent } from "@earendil-works/pi-ai";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { observeOperation } from "../../shared/diagnostics/observability.js";
import { prepareModelImage } from "../../media/model-images.js";
import { recoverMediaRejection } from "../../media/context-repair.js";
import {
  createPreviewWatcher,
  isLiveGeneratingFor,
  resolveSharedDeliveryGroup,
  sharedDeliveryRole,
  type SubmissionSlot,
} from "../turn-runtime.js";
import {
  DISCORD_LIMITS,
  DiscordTransportError,
  classifyDiscordError,
  isGoneError,
  splitDiscordText,
  type DiscordSendResult,
} from "./discord-transport.js";
import {
  dropReportedControls,
  ownerBusyMode,
  requestIdFor,
  type DiscordSession,
} from "./discord-session.js";
import { DeliveryTracker, MAX_DELIVERY_FAILURES } from "../session-runtime.js";
import type { DiscordPendingDelivery } from "./discord-state.js";

const DELIVERY_FAILED_TEXT = "Your request could not be completed. Please try again.";
/** Ordinary answers and host notices in flight at once; the queue itself stays durable. */
const MAX_ACTIVE_PER_KIND = 8;

/** The model-facing content of one admitted input: plain text, or text plus native image parts. */
export type DiscordInputContent = string | (TextContent | ImageContent)[];

/** What the delivery loop needs from the rest of the adapter. */
export interface DiscordDeliveryDeps {
  /** Whether a channel's ordinary inputs wait behind an unresolved control. */
  readonly gated: (channelId: string) => boolean;
}

/** The delivery loop of one adapter lifetime. */
export interface DiscordDelivery {
  /** Dispatch every deliverable pending record now. */
  drain(): void;
  /** Start a new delivery cycle: nothing is skipped any more, failure counts are kept. */
  resetCycle(): void;
  /** Whether one record is being delivered right now. */
  inFlight(key: string): boolean;
  /** Quarantine one delivery whose write-ahead intent a reopen found ambiguous. */
  markUnknown(key: string): Promise<void>;
  /** The model-facing content of one admitted input. */
  prepareInputContent(item: DiscordPendingDelivery): Promise<DiscordInputContent>;
  /** Settle the deliveries active now. */
  idle(): Promise<void>;
}

export function createDiscordDelivery(
  session: DiscordSession,
  deps: DiscordDeliveryDeps,
): DiscordDelivery {
  const { gateway, transport, options, state } = session;
  const tracker = new DeliveryTracker<string>(MAX_DELIVERY_FAILURES);
  const active = new Set<Promise<void>>();
  let activeReplies = 0;
  let activeNotices = 0;

  /** Withdraw one record from the durable queue together with its delivery bookkeeping. */
  const forget = async (key: string): Promise<void> => {
    tracker.forget(key);
    session.earlySubmissions.delete(key);
    await state.mutate((doc) => {
      doc.pending = doc.pending.filter((entry) => entry.key !== key);
      dropReportedControls(doc);
    }, session.cleanupContext);
  };

  const markChunkDelivered = (key: string, index: number, text: string, messageId?: string) =>
    state.mutatePending(key, (item) => {
      item.nextChunkIndex = Math.max(item.nextChunkIndex, index + 1);
      if (index === 0) {
        item.lastText = text;
        if (messageId !== undefined) item.sentMessageId = messageId;
      }
    });

  const markUnknown = (key: string) =>
    state.mutatePending(key, (item) => {
      item.deliveryStatus = "unknown";
      item.unknownSince = Date.now();
    });

  /**
   * A proven rejection (or a repeated failure) is held for inspection instead of retried forever; an
   * ambiguous send was already quarantined with its write-ahead intent and is never downgraded.
   */
  const holdFailedDelivery = async (key: string, error: unknown): Promise<void> => {
    // Classify the thrown value itself: a client error may carry only a numeric status, so relying on
    // this module's own wrapper would treat a proven refusal as an ordinary retryable failure.
    const classified = classifyDiscordError(error);
    if (classified.status === 429 || (error instanceof DiscordTransportError && classified.outcome === "unknown")) {
      tracker.skipThisCycle(key);
      return;
    }
    const failure = tracker.recordFailure(key);
    if (classified.outcome !== "rejected" && !failure.held) return;
    tracker.forget(key);
    await state.mutatePending(key, (item) => {
      if (item.deliveryStatus === "unknown") return;
      item.deliveryStatus = "failed";
      delete item.sendIntent;
    });
    console.warn(`Discord delivery for ${key} is held after ${failure.count} failure(s); inspect the Durable channel-state record.`);
  };

  /** Build the model-facing content: plain text, or text plus native image content for photos. */
  const prepareInputContent = async (item: DiscordPendingDelivery): Promise<DiscordInputContent> => {
    if (item.attachments === undefined || item.attachments.length === 0) return item.text;
    const store = session.mediaStore;
    if (store === undefined) return item.text;
    const images: ImageContent[] = [];
    for (const attachment of item.attachments) {
      if (attachment.status !== "stored" || attachment.kind !== "photo" || attachment.relativePath === undefined) continue;
      try {
        const bytes = await store.read(attachment.relativePath);
        const prepared = await prepareModelImage(bytes, attachment.contentType ?? "image/png", {
          ...(session.adapterContext.abortSignal === undefined ? {} : { signal: session.adapterContext.abortSignal }),
        });
        if (prepared.ok) images.push(prepared.image);
      } catch {
        // The locator still names the stored original; a removed file is not re-fetched.
      }
    }
    if (images.length === 0) return item.text;
    const parts: (TextContent | ImageContent)[] = [];
    if (item.text.trim() !== "") parts.push({ type: "text", text: item.text });
    parts.push(...images);
    return parts;
  };

  const drain = (): void => {
    if (!session.lifecycle.deliverable()) return;
    // A known rate-limit window is waited out deliberately: no request is attempted and no failure
    // counter moves until it opens, so a long cooldown cannot exhaust the retry bound.
    if (!session.rateLimit.open()) return;
    const heldChannels = new Set<string>();
    const pending = state.current().pending;
    for (const item of pending) {
      const notice = item.notice === true;
      if (item.hold === true) {
        heldChannels.add(item.channelId);
        continue;
      }
      // A channel's notices keep admission order behind an acknowledgement that is still held.
      if (notice && heldChannels.has(item.channelId)) continue;
      if (notice ? activeNotices >= MAX_ACTIVE_PER_KIND : activeReplies >= MAX_ACTIVE_PER_KIND) continue;
      // A gated channel holds its inputs; an acknowledgement is never a model submission, so it can still be delivered.
      if (!notice && deps.gated(item.channelId)) continue;
      if (item.deliveryStatus !== undefined && options.allowFrom.includes(item.senderId)) continue;
      // In flight, failed in this cycle, or held for inspection: not dispatched from here.
      if (!tracker.canDeliver(item.key)) continue;
      if (!tracker.start(item.key)) continue;
      if (notice) activeNotices += 1;
      else activeReplies += 1;
      const slot = session.order.beginSubmission(item.channelId);
      const task = observeOperation("gateway.discord.delivery", {
        "message.key": item.key, "channel.id": item.channelId, notice,
        "queue.depth": state.current().pending.length, attempt: tracker.failureCount(item.key) + 1,
      }, (trace) => deliver(item, slot, trace)).catch(async (error: unknown) => {
        // The span logs safe failure causes; keep durable state for the next scan.
        await holdFailedDelivery(item.key, error).catch(() => undefined);
      }).finally(() => {
        slot.release();
        if (notice) activeNotices -= 1;
        else activeReplies -= 1;
        active.delete(task);
        tracker.finish(item.key);
        if (session.lifecycle.active()) drain();
      });
      active.add(task);
    }
  };

  const deliver = async (item: DiscordPendingDelivery, slot: SubmissionSlot, trace: TelemetrySpan): Promise<void> => {
    if (!options.allowFrom.includes(item.senderId)) {
      // The sender was removed from the live allowlist after admission: nothing is submitted or sent.
      await forget(item.key);
      return;
    }
    if (item.notice === true) {
      await deliverNotice(item);
      return;
    }
    // Enter this channel's submission order before any asynchronous preparation.
    await observeOperation("gateway.discord.queue", {}, () => slot.prior, trace);
    const content = await observeOperation("gateway.discord.prepare", {}, () => prepareInputContent(item), trace);
    const conversation = await observeOperation("gateway.discord.conversation", {},
      () => gateway.conversationFor(item.sessionKey, session.adapterContext), trace);
    trace.setAttributes({ "conversation.id": conversation.id });
    const requestId = requestIdFor(session.identity, item.key);
    const streaming = options.streaming !== false;
    let submissionId: SubmissionId | undefined;
    let stopTyping: (() => void) | undefined;
    // Typing follows the committed live state, not submission: it shows only while this input's run
    // has an active generation attempt, and stops while queued, in a tool round, waiting or answered.
    const syncTyping = (live: Parameters<typeof isLiveGeneratingFor>[0]): void => {
      if (isLiveGeneratingFor(live, submissionId)) {
        stopTyping ??= session.feedback.startTyping(item.channelId);
        return;
      }
      stopTyping?.();
      stopTyping = undefined;
    };
    // One preview per run: the watcher publishes only for the run's first input, so a steered sibling
    // never sends a second preview. Without streaming the watch still drives the typing indicator.
    const watcher = await createPreviewWatcher({
      conversation,
      context: session.adapterContext,
      delayMs: DISCORD_LIMITS.previewEditMs,
      publish: streaming ? publishPreview : async () => undefined,
      onFrame: (_view, frame) => syncTyping(frame.live),
      ...(session.signal === undefined ? {} : { signal: session.signal }),
    });
    const stopPreviewWatch = (): Promise<void> => watcher.stop();
    try {
      const early = session.earlySubmissions.get(item.key);
      session.earlySubmissions.delete(item.key);
      if (early === undefined) await gateway.beforeOwnerInput?.(item.sessionKey, conversation.id, content, session.adapterContext);
      // The admission itself decided the busy-mode, so a later configuration change cannot redefine it.
      const submission = early ?? await conversation.submit({
        type: "input",
        content,
        requestId,
        whenBusy: await ownerBusyMode(session, conversation, item),
      }, withTelemetry(trace, session.adapterContext));
      // Ordering is established; free the channel's next submission place while this turn runs.
      slot.release();
      submissionId = submission.id;
      watcher.setSubmission(submission.id);
      // The current watch value may already hold this run's generation; later frames cover the rest.
      syncTyping(watcher.value.docs["pi.live"] as Parameters<typeof isLiveGeneratingFor>[0]);
      trace.setAttributes({ "submission.id": submission.id });
      let settled = await observeOperation("gateway.discord.settlement", { "submission.id": submission.id },
        () => submission.wait(session.adapterContext), trace);
      if (settled.status === "unanswered" && settled.reason === "model_error") {
        const recovered = await recoverMediaRejection(conversation, settled, withTelemetry(trace, session.adapterContext), {
          onContinueSubmission: (continueId) => {
            submissionId = continueId;
            watcher.setSubmission(continueId);
            syncTyping(watcher.value.docs["pi.live"] as Parameters<typeof isLiveGeneratingFor>[0]);
          },
        });
        if (recovered !== undefined) settled = recovered;
      }
      trace.setAttributes({ status: settled.status });
      if (settled.status !== "done" || (settled.type !== "input" && settled.type !== "continue")) {
        // A native abort or a queued reset deliberately ends the turn: it is not a delivery failure.
        const intentional = settled.status === "unanswered" &&
          (settled.reason === "aborted" || settled.reason === "reset");
        trace.setAttributes({ intentional });
        if (!intentional) trace.setStatus({ status: "error" });
        await stopPreviewWatch();
        // A failed run has no committed answer and Durable exposes no run identity at settlement, so
        // each admitted message reports its own fixed notice.
        if (!intentional) await flushFinal(DELIVERY_FAILED_TEXT);
        await forget(item.key);
        return;
      }
      const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), session.adapterContext);
      const message = answer?.model?.[0] as AssistantMessage | undefined;
      const answerText = message?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("") ?? "";
      const text = answerText.trim() === "" ? "The assistant returned no text response." : answerText;
      // Inputs the run consumed settle with this same committed answer, so one of them owns its single reply.
      const settlement = settled.answer;
      const group = await sharedDeliveryGroup(conversation.id, item, settlement);
      const role = sharedDeliveryRole(group.group, item.key, group.present);
      trace.setAttributes({ outcome: role });
      await stopPreviewWatch();
      if (role === "owner") {
        await observeOperation("gateway.discord.reply", {}, () => flushFinal(text), trace);
        await retireSharedDelivery(conversation, item, settlement);
      } else if (role === "sibling") {
        await forget(item.key);
      }
    } finally {
      await stopPreviewWatch();
      stopTyping?.();
      await session.feedback.settle(item.channelId, item.replyToMessageId);
    }

    async function deliverNotice(current: DiscordPendingDelivery): Promise<void> {
      // A host notice is ordinary text to Discord, so it obeys the same chunk bound and cursor.
      const chunks = splitDiscordText(current.text);
      let latest = state.current().pending.find((entry) => entry.key === item.key) ?? current;
      for (let index = latest.nextChunkIndex; index < chunks.length; index++) {
        await sendDiscordMessage(latest, chunks[index]!, "final", index);
        latest = state.current().pending.find((entry) => entry.key === item.key) ?? latest;
      }
      await forget(item.key);
    }

    async function flushFinal(text: string): Promise<void> {
      let current = state.current().pending.find((entry) => entry.key === item.key) ?? item;
      const chunks = splitDiscordText(text);
      for (let index = current.nextChunkIndex; index < chunks.length; index++) {
        const chunk = chunks[index]!;
        if (index === 0 && current.sentMessageId !== undefined) {
          if (current.lastText !== chunk) {
            try {
              await editDiscordMessage(current.sentMessageId, chunk, index);
            } catch (error) {
              if (!isGoneError(error)) throw error;
              // The preview is gone; the final answer must still be sent, so it is a fresh message.
              await state.mutatePending(item.key, (entry) => {
                delete entry.sentMessageId;
                delete entry.lastText;
              });
              current = state.current().pending.find((entry) => entry.key === item.key) ?? current;
              const sent = await sendDiscordMessage(item, chunk, "final", index);
              await markChunkDelivered(item.key, index, chunk, sent.messageId);
              current = state.current().pending.find((entry) => entry.key === item.key) ?? current;
              continue;
            }
          }
          await markChunkDelivered(item.key, index, chunk);
        } else {
          const sent = await sendDiscordMessage(item, chunk, "final", index);
          await markChunkDelivered(item.key, index, chunk, current.sentMessageId === undefined ? sent.messageId : undefined);
        }
        current = state.current().pending.find((entry) => entry.key === item.key) ?? current;
      }
    }

    /**
     * Record the write-ahead intent for one external request. It is committed before the request
     * leaves, so a crash between an accepted send and its bookkeeping is observable as ambiguous and
     * can never be mistaken for a request that never happened.
     */
    async function beginExternal(key: string, text: string, stage: "preview" | "final", chunkIndex: number | undefined): Promise<void> {
      await state.mutatePending(key, (entry) => {
        entry.deliveryStatus = "sending";
        entry.sendIntent = {
          text,
          stage,
          ...(chunkIndex === undefined ? {} : { chunkIndex }),
          startedAt: Date.now(),
        };
      });
    }

    /** The request provably did not deliver anything: drop its intent and let the caller retry. */
    async function abandonExternal(key: string): Promise<void> {
      await state.mutatePending(key, (entry) => {
        if (entry.deliveryStatus === "unknown") return;
        delete entry.deliveryStatus;
        delete entry.sendIntent;
      });
    }

    /** The request was accepted: clear the intent and advance the durable cursor in one commit. */
    async function acceptExternal(
      key: string,
      accepted: { readonly messageId?: string; readonly text: string },
      stage: "preview" | "final",
      chunkIndex: number | undefined,
    ): Promise<void> {
      await state.mutatePending(key, (entry) => {
        delete entry.deliveryStatus;
        delete entry.sendIntent;
        delete entry.unknownSince;
        if (stage === "final" && chunkIndex !== undefined) {
          entry.nextChunkIndex = Math.max(entry.nextChunkIndex, chunkIndex + 1);
        }
        if (stage === "preview" || chunkIndex === 0) {
          entry.lastText = accepted.text;
          if (accepted.messageId !== undefined) entry.sentMessageId = accepted.messageId;
        }
      });
    }

    async function sendDiscordMessage(
      current: DiscordPendingDelivery,
      text: string,
      stage: "preview" | "final",
      chunkIndex: number,
    ): Promise<DiscordSendResult> {
      const fresh = state.current().pending.find((entry) => entry.key === item.key) ?? current;
      const replyTo = fresh.sentMessageId === undefined ? fresh.replyToMessageId : undefined;
      await beginExternal(item.key, text, stage, chunkIndex);
      try {
        const sent = await transport.send({
          channelId: item.channelId,
          text,
          ...(replyTo === undefined ? {} : { replyToMessageId: replyTo }),
        });
        await acceptExternal(item.key, sent, stage, chunkIndex);
        return sent;
      } catch (error) {
        const classified = classifyDiscordError(error);
        session.rateLimit.note(classified);
        if (classified.outcome === "unknown") {
          // Keep the intent: the record is ambiguous until a human inspects it, and is never resent.
          await markUnknown(item.key);
          console.warn(`Discord delivery outcome unknown for ${item.key}; inspect the Durable channel-state record.`);
        } else {
          await abandonExternal(item.key);
        }
        throw error;
      }
    }

    /**
     * Edit the message this turn owns. `chunkIndex` advances the final cursor; a preview omits it.
     * An edit is an external mutation too, so it keeps the same write-ahead intent as a send.
     */
    async function editDiscordMessage(
      messageId: string,
      text: string,
      chunkIndex: number | undefined,
    ): Promise<void> {
      const stage = chunkIndex === undefined ? "preview" : "final";
      await beginExternal(item.key, text, stage, chunkIndex);
      try {
        await transport.edit(item.channelId, messageId, text);
        await acceptExternal(item.key, { text }, stage, chunkIndex);
      } catch (error) {
        const classified = classifyDiscordError(error);
        session.rateLimit.note(classified);
        if (classified.outcome === "unknown") {
          await markUnknown(item.key);
          console.warn(`Discord edit outcome unknown for ${item.key}; inspect the Durable channel-state record.`);
        } else {
          await abandonExternal(item.key);
        }
        throw error;
      }
    }

    async function publishPreview(text: string) {
      // Previews stay inside one plain-sized message: they are replaced repeatedly while a turn runs.
      const preview = splitDiscordText(text)[0];
      if (!preview || session.signal?.aborted) return;
      const current = state.current().pending.find((entry) => entry.key === item.key) ?? item;
      if (current.deliveryStatus === "unknown" || current.lastText === preview) return;
      if (current.sentMessageId === undefined) {
        await sendDiscordMessage(current, preview, "preview", 0);
        return;
      }
      try {
        await editDiscordMessage(current.sentMessageId, preview, undefined);
      } catch (error) {
        if (!isGoneError(error)) throw error;
        await state.mutatePending(item.key, (entry) => {
          delete entry.sentMessageId;
          delete entry.lastText;
        });
        const fresh = state.current().pending.find((entry) => entry.key === item.key) ?? current;
        await sendDiscordMessage(fresh, preview, "preview", fresh.nextChunkIndex);
      }
    }
  };

  /**
   * The admitted records of this session whose submission settled with this committed answer, read
   * in one state transaction with this delivery's own pending presence.
   */
  const sharedDeliveryGroup = (
    conversationId: ConversationId,
    current: DiscordPendingDelivery,
    answer: number,
  ) => state.transact(async (tx, doc) => {
    const present = doc.pending.some((candidate) => candidate.key === current.key);
    const group = await resolveSharedDeliveryGroup(tx, conversationId, doc.pending
      .filter((candidate) => candidate.sessionKey === current.sessionKey)
      .map((candidate) => ({ key: candidate.key, requestId: requestIdFor(session.identity, candidate.key) })), answer);
    return { group, present };
  }, session.adapterContext);

  /**
   * One commit that retires this delivery owner and every still-pending sibling of the same answer,
   * so a delivered shared answer can never be sent again by a record left behind by a crash.
   */
  const retireSharedDelivery = async (conversation: Conversation, current: DiscordPendingDelivery, answer: number) => {
    const { group } = await sharedDeliveryGroup(conversation.id, current, answer);
    const retired = new Set(group.keys);
    retired.add(current.key);
    for (const key of retired) {
      tracker.forget(key);
      session.earlySubmissions.delete(key);
    }
    await state.mutate((doc) => {
      doc.pending = doc.pending.filter((entry) => !retired.has(entry.key));
      dropReportedControls(doc);
    }, session.cleanupContext);
  };

  return {
    drain,
    resetCycle: () => tracker.resetCycle(),
    inFlight: (key) => tracker.isActive(key),
    markUnknown,
    prepareInputContent,
    idle: () => Promise.allSettled([...active]).then(() => undefined),
  };
}

import type { FollowUpMode } from "../../types/config.js";
/**
 * The Telegram owner channel: an authenticated private chat becomes one Durable conversation, and
 * every owner command is a durable, ordered and recoverable control of that conversation.
 *
 * This module is the adapter itself: its options and public types, the strict validation of a
 * configured adapter, the shell authority check a scheduled run relies on, and `runTelegram`, which
 * wires the session, attachment ingress, delivery, scheduled results, owner controls and update
 * ingress together and owns the polling loop and its shutdown. The mechanics live in the focused
 * `telegram-*.ts` modules next to it.
 */
import type { Context, Draft } from "@earendil-works/chord";
import { copyJson } from "@earendil-works/chord";
import { withCancel, withoutAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader } from "@earendil-works/pi-durable";

import { CHANNEL_STATE_SESSION_SUFFIX } from "../../history/scope.js";
import { journalEvent } from "../../shared/diagnostics/observability.js";
import { AskDeliveryUnknown } from "../../shared/questions/index.js";
import { detectHostCapabilities, type HostRestartController } from "../contracts.js";
import {
  RESTART_LIVE,
  admitOwedRestartNotices,
  createControlCoordinator,
  createRestartRequester,
  executeChannelControl,
  recoverInterruptedControls,
  type ControlLedger,
} from "../controls.js";
import { createChannelControlLedger, submitFlushedOwnerInput } from "../session-runtime.js";
import { createTelegramActions } from "./telegram-actions.js";
import { createMediaIngress, createTelegramAttachments, type TelegramMediaOptions } from "./telegram-attachments.js";
import { createTelegramDelivery } from "./telegram-delivery.js";
import { createTelegramIngress, telegramCommands } from "./telegram-ingress.js";
import { createTelegramScheduled } from "./telegram-scheduled.js";
import {
  MAX_ADMITTED,
  MAX_LATE_CONTROL_CHARS,
  MAX_NOTICE_CHARS,
  MAX_RESTART_CONFIRMATIONS,
  RESTART_LIVE_UPDATE_ID,
  TelegramState,
  chatIdForSession,
  createTelegramSession,
  pruneTelegramControls,
  rememberOutgoingTelegramTarget,
  requestIdFor,
  telegramSessionKey,
  type TelegramChannelState,
  type TelegramControlRequest,
  type TelegramGateway,
  type TelegramPendingDelivery,
  type TelegramRestartRecord,
} from "./telegram-session.js";
import {
  POLL_TIMEOUT_MAX,
  TelegramApiError,
  createTelegramTransport,
  type ReadOutageHooks,
} from "./telegram-transport.js";

export { TelegramApiError, telegramFetch } from "./telegram-transport.js";
export { TelegramNoticeDismissals } from "./telegram-notices.js";
export { telegramTypingActive } from "./telegram-delivery.js";
export type { TelegramMediaOptions, TelegramMediaTranscriptionOptions } from "./telegram-attachments.js";
export {
  TelegramState,
  type TelegramChannelState,
  type TelegramControlRecord,
  type TelegramGateway,
  type TelegramOriginBinding,
  type TelegramPendingDelivery,
  type TelegramRestartRecord,
} from "./telegram-session.js";

/**
 * Host-owned full-process restart for the authenticated-owner `/restart` control (the shared
 * {@link HostRestartController}). The adapter confirms the request, never the restart, and never
 * retries it.
 */
export type TelegramRestartHost = HostRestartController;

export type TelegramOptions = {
  token: string;
  allowFrom: readonly string[];
  pollTimeoutSeconds?: number;
  /**
   * Configured owner busy-mode, persisted on each admitted message so recovery and a later config
   * change cannot alter an already admitted message's semantics. Absent keeps follow-up queueing.
   */
  followUpMode?: FollowUpMode;
  /** Absent keeps the previous attachment-disabled behavior for SDK callers. */
  media?: TelegramMediaOptions;
  /** Absent means `/restart` is neither advertised nor applied in this host. */
  restart?: TelegramRestartHost;
};

export async function runTelegram(
  gateway: TelegramGateway,
  options: TelegramOptions,
  context: Context,
): Promise<void> {
  validateOptions(options);
  const media = createMediaIngress(options.media);
  /**
   * Optional host operations this adapter may call, resolved once from the host surface. A narrow SDK
   * host keeps `/new`, `/abort` (and `/stop`), `/help` only; `/status`, `/model`, `/digest` and
   * `/restart` are then neither advertised nor applied, and typing one gets a truthful refusal
   * instead of a half-working control.
   */
  const hostCommands = detectHostCapabilities(gateway, options.restart);
  const scope = withCancel(context);
  const adapterContext = scope.context;
  const cleanupContext = withoutAbortSignal(adapterContext);
  const signal = adapterContext.abortSignal;
  if (signal?.aborted) return;
  /** One announcement and one recovery notice per read-outage episode, never one per retry. */
  let readOutage: { readonly method: string } | undefined;
  const readOutageHooks: ReadOutageHooks = {
    entered(method) {
      if (readOutage !== undefined) return;
      readOutage = { method };
      console.warn(`Telegram ${method} is retrying through a service outage.`);
    },
    recovered() {
      if (readOutage === undefined) return;
      const method = readOutage.method;
      readOutage = undefined;
      console.info(`Telegram ${method} read recovered after the service outage.`);
    },
  };
  const transport = createTelegramTransport(options.token, signal);
  const { api } = transport;

  let me: Awaited<ReturnType<typeof api.getMe>> | undefined;
  try {
    me = await transport.call("getMe", (callSignal) => api.getMe(callSignal), {
      throttle: transport.poll,
      retryOutage: readOutageHooks,
    });
  } catch (error) {
    if (signal?.aborted) return;
    throw error;
  }
  if (!me) throw new Error("Telegram getMe returned no result");
  const identity = String(me.id);
  const stateConversation = await gateway.conversationFor(
    `telegram:${identity}${CHANNEL_STATE_SESSION_SUFFIX}`,
    context,
  );
  /**
   * The busy-mode each admitted message *asked* for, written onto it so a later configuration change or a
   * recovery never re-reads it. Delivery may still fall back to follow-up when another path owns the run.
   */
  const admittedWhenBusy = options.followUpMode === "steer" ? "steer" as const : undefined;
  const initialState = await stateConversation.commit(async (tx) =>
    copyJson(await tx.doc(TelegramState, stateConversation.id)) as unknown as TelegramChannelState,
  context);

  const session = createTelegramSession({
    gateway,
    identity,
    allowFrom: options.allowFrom,
    transport,
    token: options.token,
    stateConversation,
    context: adapterContext,
    cleanupContext,
    signal,
    admittedWhenBusy,
    media,
    state: initialState,
  });
  const attachments = createTelegramAttachments(session);
  // The coordinator below reads this gate on every dispatch, so the forward reference is resolved
  // long before the first poll.
  const delivery = createTelegramDelivery({
    session,
    attachments,
    gated: (chatId) => controls.gated(chatId),
  });
  const scheduled = createTelegramScheduled({ session, delivery });
  let fatal: unknown;
  let detachTelegramActions: (() => void) | undefined;
  let detachMcpSurface: (() => void) | undefined;
  let detachAskSurface: (() => void) | undefined;

  // ── Model actions ─────────────────────────────────────────────────────────
  // The live authority for one action is re-derived on every call: the mapped session key is
  // host-owned, and the chat must still have durable private-chat admission evidence for this bot
  // whose sender is in the CURRENT allowlist. The model never supplies a chat or selector.
  const telegramActions = createTelegramActions({
    transport,
    outboundWorkspace: options.media?.workspace,
    state: () => session.state(),
    mutate: (change) => session.update(change),
    authorizedChat(sessionKey) {
      const chatId = chatIdForSession(sessionKey, identity);
      if (chatId === undefined) return undefined;
      const binding = session.originOf(chatId);
      if (binding === undefined || !session.allows(binding.senderId)) return undefined;
      return chatId;
    },
    active: () => session.active(),
    sendText: (chatId, text, sendOptions) => delivery.send(chatId, text, sendOptions),
    splitText: (text) => delivery.split(text),
    rememberOutgoing: (chatId, messageId, text) => rememberOutgoingTelegramTarget(session, chatId, messageId, text),
  });

  // ── Owner controls ────────────────────────────────────────────────────────
  // The shared coordinator owns ordering, the per-chat gate, deferred retries and outcome
  // wording; this adapter's ledger commits each step against its own channel state.

  /**
   * Ask the host to replace this process at most once per adapter lifetime. A refusal is a known
   * no-effect, so it is reported to the chats that asked and never retried or upgraded into a success.
   */
  const restartRequester = createRestartRequester(options.restart, {
    label: "Telegram",
    onClearOwed() {
      void session.commit((_tx, doc) => {
        delete doc.restart;
      }, cleanupContext).catch(() => undefined);
    },
    onDeferredNotice(text) {
      void session.commit((_tx, doc) => {
        const remaining = admitRestartNotices(session, doc, text);
        if (remaining.length > 0) doc.restart = remaining;
        else delete doc.restart;
      }, cleanupContext).then(() => {
        if (session.active()) delivery.drain();
      }).catch(() => undefined);
    },
  });

  const controlLedger: ControlLedger<number, number, TelegramControlRequest> =
    createChannelControlLedger<number, number, TelegramChannelState, TelegramControlRequest>({
      readState: () => session.state(),
      mutateState: async (change, commitContext) => { await session.update(change, commitContext); },
      adapterContext,
      findEntry: (doc, key) => doc.controls.find((entry) => entry.updateId === key),
      countUnresolved: (doc) =>
        doc.controls.filter((entry) => entry.status === "admitted" || entry.status === "unconfirmed").length,
      onAdmit(doc, record, ackText) {
        if (!doc.controls.some((entry) => entry.updateId === record.key)) {
          doc.controls = pruneTelegramControls([
            ...doc.controls,
            { updateId: record.key, command: record.command, status: "admitted", chatId: record.scope, senderId: record.senderId },
          ], doc.pending);
        }
        if (!doc.pending.some((entry) => entry.updateId === record.key)) {
          if (doc.pending.length >= MAX_ADMITTED) throw new Error("Telegram durable output queue is full");
          doc.pending.push({ ...controlNotice(record, ackText), hold: true });
        }
        doc.offset = Math.max(doc.offset, record.key + 1);
      },
      onApplied(doc, record) {
        const entry = doc.controls.find((item) => item.updateId === record.key);
        if (entry !== undefined) entry.status = "applied";
        // The host replaces the process only after this commit, so the record of who is owed a live
        // confirmation is durable first. Every requesting chat is recorded, not just one: chats admitted
        // in the same poll batch each keep the answer their acknowledgement promised.
        if (record.command === "restart" && entry !== undefined) {
          const owed = doc.restart ?? [];
          if (!owed.some((item) => item.chatId === record.scope)) {
            doc.restart = [...owed, { chatId: record.scope, senderId: entry.senderId }].slice(-MAX_RESTART_CONFIRMATIONS);
          }
        }
        // Bound the log here too: only applied, refused and already-reported records are pruned.
        doc.controls = pruneTelegramControls(doc.controls, doc.pending);
      },
      onSettleNotice(doc, key, text, lateRecord) {
        settleControlNotice(doc, key, text, lateRecord);
      },
      onPrune(doc) {
        doc.controls = pruneTelegramControls(doc.controls, doc.pending);
      },
      onRefuse: (record, text) => ingress.refuseNotice(record, text),
      maxNoticeChars: MAX_NOTICE_CHARS,
      maxLateControlChars: MAX_LATE_CONTROL_CHARS,
    });

  const controls = createControlCoordinator<number, number, TelegramControlRequest, TelegramPendingDelivery>({
    ledger: controlLedger,
    order: delivery.order,
    flush: {
      // Every input admitted before this command in its chat, from current committed state.
      inputs: (record) => session.state().pending.filter((item) =>
        item.notice !== true && item.chatId === record.scope && item.updateId < record.key &&
        session.allows(item.senderId)),
      // Attachment content is prepared in the same chat order as a normal delivery, so a media
      // message forced ahead of a control is never submitted as text only. An input delivered,
      // merged or already placed meanwhile is skipped.
      async prepareInput(input) {
        const current = session.state().pending.find((entry) => entry.updateId === input.updateId);
        if (current === undefined || session.earlySubmissions.has(input.updateId)) return undefined;
        return attachments.prepare(current);
      },
      async submit(input, content) {
        await submitFlushedOwnerInput({
          gateway,
          context: adapterContext,
          sessionKey: input.sessionKey,
          content,
          requestId: requestIdFor(identity, input.updateId),
          key: input.updateId,
          earlySubmissions: session.earlySubmissions,
          // The mode its own admission recorded, exactly as the normal delivery path submits it.
          resolveWhenBusy: (conversation) => session.submissionMode(conversation, input),
        });
      },
    },
    execute: (record) => executeChannelControl(gateway, {
      command: record.command,
      sessionKey: record.sessionKey,
      ...(record.option === undefined ? {} : { option: record.option }),
    }, adapterContext, { scope: "chat" }),
    requestRestart: (acknowledge) => restartRequester.request(acknowledge),
    onFatal(error) {
      // The record stays admitted and the acknowledgement held: a reopen reports it as unconfirmed.
      fatal ??= error;
      scope.cancel(error instanceof Error ? error : new Error("Telegram control command failed"));
    },
    drain: () => delivery.drain(),
    active: () => session.active(),
  });

  const ingress = createTelegramIngress({
    session,
    delivery,
    controls,
    restart: restartRequester,
    hostCommands,
    drainer: scheduled.drainer,
    botUsername: me.username,
    restartHost: options.restart,
  });

  /** One queued fixed notice for a control of this adapter. */
  function controlNotice(record: TelegramControlRequest, text: string): TelegramPendingDelivery {
    return {
      updateId: record.key,
      nextChunkIndex: 0,
      chatId: record.scope,
      sessionKey: record.sessionKey,
      senderId: record.senderId,
      text,
      notice: true,
    };
  }

  /**
   * Inside one state commit: rewrite (when `text` is given) and release this control's acknowledgement
   * while it is still held. A held notice is never dispatched, so rewriting it cannot race a send. Once
   * released it may be sending, sent or quarantined as unknown, so it is never touched again: a `late`
   * outcome then goes on its own record instead of being dropped or overwriting that provenance.
   */
  function settleControlNotice(
    doc: Draft<TelegramChannelState>,
    key: number,
    text: string | undefined,
    late?: TelegramControlRequest,
  ): void {
    const notice = doc.pending.find((item) => item.notice === true && item.updateId === key);
    if (notice?.hold === true) {
      if (text !== undefined) notice.text = text;
      delete notice.hold;
      return;
    }
    if (late === undefined || text === undefined) return;
    if (doc.pending.length >= MAX_ADMITTED) throw new Error("Telegram durable output queue is full");
    const used = new Set(doc.pending.map((item) => item.updateId));
    let updateId = RESTART_LIVE_UPDATE_ID;
    while (used.has(updateId)) updateId -= 1;
    doc.pending.push({ ...controlNotice(late, text), updateId, lateFor: late.key });
  }

  // ── Recovery ──────────────────────────────────────────────────────────────
  // A control recorded but never confirmed may or may not have taken effect: report it once, never
  // replay it. A restart is never re-requested by recovery: only its interrupted outcome is reported.
  if (session.state().controls.some((entry) => entry.status === "admitted") ||
      session.state().pending.some((item) => item.hold === true)) {
    let interrupted = 0;
    await session.update((doc) => {
      interrupted = recoverInterruptedControls(doc.controls, doc.pending, {
        controlKey: (entry) => entry.updateId,
        noticeKey: (item) => item.updateId,
        report(entry, text) {
          if (doc.pending.length >= MAX_ADMITTED) return false;
          const existing = doc.pending.some((item) => item.updateId === entry.updateId);
          let updateId = entry.updateId;
          if (existing) {
            const used = new Set(doc.pending.map((item) => item.updateId));
            updateId = RESTART_LIVE_UPDATE_ID;
            while (used.has(updateId)) updateId -= 1;
          }
          doc.pending.push({
            updateId,
            nextChunkIndex: 0,
            chatId: entry.chatId,
            sessionKey: telegramSessionKey(identity, entry.chatId),
            senderId: entry.senderId,
            text,
            notice: true,
            ...(existing ? { lateFor: entry.updateId } : {}),
          });
          return true;
        },
      });
    }, adapterContext);
    if (interrupted > 0) {
      console.warn(`Telegram ${interrupted} control command(s) were interrupted; their effect is unconfirmed.`);
    }
  }
  // A restart this store recorded was requested by the process this one replaced: confirm it is live in every
  // chat that asked, through the same durable notice queue every other host notice uses, then forget them. A
  // sender the live allowlist no longer admits is dropped like any other notice; records that do not fit the
  // admitted bound stay recorded for a later open rather than being reported as delivered.
  const owedRestarts = session.state().restart;
  if (owedRestarts !== undefined && owedRestarts.length > 0) {
    await session.commit((_tx, doc) => {
      const remaining = admitRestartNotices(session, doc, RESTART_LIVE);
      if (remaining.length > 0) doc.restart = remaining;
      else delete doc.restart;
    }, adapterContext);
  }
  // An unresolved write-ahead intent may have reached Telegram before a crash.
  await delivery.recoverUnknownSends();
  // A model-requested external action may have reached Telegram before a crash: quarantine it.
  await telegramActions.recover();
  // Recover admitted work before polling. Each requestId safely reacquires its existing submission.
  await scheduled.drainer.recover();
  // Cosmetic and best effort: a slow or flooded menu registration must not delay polling.
  void registerCommandMenu();
  const stopScheduled = scheduled.start();
  detachTelegramActions = gateway.telegramActions?.attach(telegramActions.host);
  detachMcpSurface = gateway.mcpSurfaces?.attach({
    owns: (sessionKey) => sessionKey.startsWith(`telegram:${identity}:chat:`),
    async deliverAuthorization(sessionKey, authorization) {
      const owner = ingress.ownerChat(sessionKey);
      if (owner === undefined) throw new Error("the requesting Telegram owner chat is no longer authorized");
      if (authorization.expiresAtMs <= Date.now()) throw new Error("authorization URL expired before delivery");
      await ingress.sendOwnerText(owner.chatId, owner.senderId, [
        "MCP OAuth authorization URL (owner only):",
        authorization.url,
        `Valid until ${new Date(authorization.expiresAtMs).toISOString()}.`,
        "Open it as the owner. If the browser cannot reach this host, paste the callback URL back into this chat.",
        "This gateway does not store this URL or its state in channel state.",
      ].join("\n"));
    },
    async deliverNotice(sessionKey, text) {
      const owner = ingress.ownerChat(sessionKey);
      if (owner === undefined) return;
      await ingress.sendOwnerText(owner.chatId, owner.senderId, text);
    },
  });
  detachAskSurface = gateway.askSurfaces?.attach({
    supportsInlineApproval: true,
    owns: (sessionKey) => ingress.ownerChat(sessionKey) !== undefined,
    async deliverQuestion(sessionKey, question) {
      const owner = ingress.ownerChat(sessionKey);
      if (owner === undefined) throw new Error("the requesting Telegram owner chat is no longer authorized");
      try {
        await ingress.sendQuestion(owner.chatId, question);
      } catch (error) {
        if (error instanceof TelegramApiError && error.outcome === "unknown") throw new AskDeliveryUnknown();
        throw error;
      }
    },
  });
  journalEvent("telegram.polling", { "queue.depth": session.state().pending.length });
  delivery.drain();

  try {
    while (!signal?.aborted) {
      delivery.resetCycle();
      delivery.drain();
      controls.resumeDeferred();
      scheduled.drainer.requestScan();
      const updates = await transport.call("getUpdates", (callSignal) => api.getUpdates({
        offset: session.state().offset,
        timeout: Math.min(options.pollTimeoutSeconds ?? 30, POLL_TIMEOUT_MAX),
        allowed_updates: ["message", "message_reaction", "callback_query"],
      }, callSignal), { throttle: transport.poll, retryOutage: readOutageHooks });
      if (!updates) throw new Error("Telegram getUpdates returned no result");
      for (const update of updates) {
        if (signal?.aborted) break;
        // A control update whose admission failed committed nothing, so the same update is polled
        // again instead of being skipped or admitted twice.
        if (!await ingress.accept(update)) break;
      }
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    restartRequester.dispose();
    session.stop();
    detachTelegramActions?.();
    detachTelegramActions = undefined;
    detachMcpSurface?.();
    detachMcpSurface = undefined;
    detachAskSurface?.();
    detachAskSurface = undefined;
    delivery.stopTyping();
    stopScheduled();
    // Release any delivery waiting on a coalescing window, so shutdown never waits for an idle timer.
    delivery.releaseCoalesceWindows();
    scope.cancel(new DOMException("Telegram adapter stopped", "AbortError"));
    await Promise.allSettled([delivery.settle(), controls.idle(), scheduled.drainer.idle()]);
  }
  if (fatal !== undefined) throw fatal;

  /**
   * Best-effort native command menu for exactly the controls this adapter implements. A failure or a
   * flood wait leaves typed commands working and never blocks polling; no dead menu entry is added.
   */
  async function registerCommandMenu(): Promise<void> {
    try {
      await transport.call("setMyCommands", (callSignal) => api.setMyCommands(
        telegramCommands(hostCommands),
        { scope: { type: "all_private_chats" } },
        callSignal,
      ), { throttle: transport.outbound, replaceable: true });
    } catch {
      if (!signal?.aborted) {
        console.warn("Telegram command menu registration failed; the implemented commands still work when typed.");
      }
    }
  }
}

/**
 * Queue one ordinary notice per recorded restart chat: the live confirmation in a replacement process, or
 * the host-refusal report in the process that stayed up. A chat whose sender the live allowlist no longer
 * admits is dropped like any other notice; records that do not fit the admitted bound are returned as still
 * owed instead of being claimed as delivered.
 */
function admitRestartNotices(
  session: { readonly identity: string; allows(senderId: string): boolean },
  doc: Draft<TelegramChannelState>,
  text: string,
): Draft<TelegramRestartRecord>[] {
  const used = new Set(doc.pending.map((item) => item.updateId));
  let next = RESTART_LIVE_UPDATE_ID;
  return admitOwedRestartNotices(doc.restart ?? [], (record) => {
    if (doc.pending.length >= MAX_ADMITTED) return false;
    while (used.has(next)) next -= 1;
    used.add(next);
    doc.pending.push({
      updateId: next,
      nextChunkIndex: 0,
      chatId: record.chatId,
      sessionKey: telegramSessionKey(session.identity, record.chatId),
      senderId: record.senderId,
      text,
      notice: true,
    });
    return true;
  }, (record) => session.allows(record.senderId));
}

/**
 * Shell authority for one `telegram:<botId>:chat:<chatId>` session key, the channel half of the
 * host's scheduled-run check. The durable origin binding is the only evidence: it must be this
 * bot's private chat, and its original authenticated sender must still pass `allowFrom`, so a
 * sender removed from the configuration loses cron work the same way it loses deliveries.
 */
export async function authorizeTelegramShellOrigin(options: {
  readonly sessionKey: string;
  readonly allowFrom: readonly string[];
  /** The mapped conversation of one host-owned state key, absent when this host never mapped it. */
  readonly stateConversationId: (stateSessionKey: string) => Promise<ConversationId | undefined>;
  readonly harness: DocumentReader;
  readonly context: Context;
}): Promise<boolean> {
  const match = /^telegram:([^:]+):chat:(\d+)$/u.exec(options.sessionKey);
  if (match === null) return false;
  const identity = match[1]!;
  const chatId = match[2]!;
  const stateId = await options.stateConversationId(`telegram:${identity}${CHANNEL_STATE_SESSION_SUFFIX}`);
  if (stateId === undefined) return false;
  const state = await options.harness.snapshot(TelegramState, stateId, options.context);
  const binding = state?.origins?.[chatId];
  if (binding === undefined || binding.botId !== identity || binding.chatType !== "private") return false;
  return options.allowFrom.includes(binding.senderId);
}

function validateOptions(options: TelegramOptions): void {
  if (!options.token || /[\r\n]/.test(options.token)) throw new Error("Telegram token is required");
  if (options.allowFrom.length === 0 || options.allowFrom.some((id) => !/^\d+$/.test(id))) {
    throw new Error("Telegram requires a non-empty allowFrom list of decimal user IDs");
  }
  if (options.pollTimeoutSeconds !== undefined &&
      (!Number.isInteger(options.pollTimeoutSeconds) || options.pollTimeoutSeconds < 0 || options.pollTimeoutSeconds > POLL_TIMEOUT_MAX)) {
    throw new Error(`pollTimeoutSeconds must be an integer from 0 to ${POLL_TIMEOUT_MAX}`);
  }
  if (options.media !== undefined) {
    if (typeof options.media.workspace !== "string" || options.media.workspace.trim() === "") {
      throw new Error("telegram media requires a configured workspace");
    }
    const transcription = options.media.transcription;
    if (transcription !== undefined) {
      if (transcription.enabled !== undefined && typeof transcription.enabled !== "boolean") {
        throw new Error("media.transcription.enabled must be a boolean");
      }
      if (transcription.language !== undefined && !/^[A-Za-z0-9_-]{1,35}$/.test(transcription.language)) {
        throw new Error("media.transcription.language must be a short language code");
      }
      if (transcription.maxDurationSeconds !== undefined &&
          (!Number.isInteger(transcription.maxDurationSeconds) ||
            transcription.maxDurationSeconds < 1 || transcription.maxDurationSeconds > 3_600)) {
        throw new Error("media.transcription.maxDurationSeconds must be an integer from 1 to 3600");
      }
      if (transcription.timeoutMs !== undefined &&
          (!Number.isInteger(transcription.timeoutMs) || transcription.timeoutMs < 1 || transcription.timeoutMs > 3_600_000)) {
        throw new Error("media.transcription.timeoutMs must be an integer from 1 to 3600000");
      }
      if (transcription.backend === "whisper-cli") {
        const engine = transcription.whisperCli;
        if (engine === undefined) {
          throw new Error("media.transcription.backend \"whisper-cli\" requires media.transcription.whisperCli");
        }
        for (const key of ["binary", "model", "vadModel", "ffmpeg", "ffprobe"] as const) {
          const value = engine[key];
          if (typeof value !== "string" || !value.startsWith("/")) {
            throw new Error(`media.transcription.whisperCli.${key} must be an absolute path`);
          }
        }
      } else if (transcription.backend === "hex") {
        const engine = transcription.hex;
        if (engine === undefined) {
          throw new Error("media.transcription.backend \"hex\" requires media.transcription.hex");
        }
        for (const key of ["binary", "ffmpeg", "ffprobe"] as const) {
          const value = engine[key];
          if (typeof value !== "string" || !value.startsWith("/")) {
            throw new Error(`media.transcription.hex.${key} must be an absolute path`);
          }
        }
        if (engine.model !== undefined && !/^[A-Za-z0-9_.-]{1,64}$/.test(engine.model)) {
          throw new Error("media.transcription.hex.model must be a Hex model id");
        }
      } else if (transcription.backend !== undefined && transcription.backend !== "faster-whisper") {
        throw new Error("media.transcription.backend must be faster-whisper, whisper-cli or hex");
      } else if (transcription.whisperCli !== undefined || transcription.hex !== undefined) {
        throw new Error(
          "media.transcription.whisperCli and media.transcription.hex are required exactly by their own backend",
        );
      }
    }
  }
}

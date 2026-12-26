/**
 * The app's client protocol: the authenticated device streams and every request frame they carry.
 *
 * One request gets exactly one reply, whether its handler succeeded, refused or failed. The request
 * path decides authority (a paired device, an open thread, this host's own catalogue), admits work
 * into the durable pending queue and leaves every model-facing effect to delivery; a mutating control
 * is admitted through the shared control coordinator, whose visible outcome arrives later as a
 * durable notice. Nothing here starts a turn of its own.
 *
 * Non-durable frames carry only what the wire cannot recover from the log: presence, the current
 * model preset, a live preview or tool-step tally, and the MCP login URL. Everything the owner must
 * be able to replay is a durable event append.
 */
import { journalEvent } from "../../../shared/diagnostics/observability.js";
import { renderMcpListing } from "../../../integrations/mcp/admin.js";
import { looksLikeOAuthCallback } from "../../../integrations/mcp/surface.js";
import {
  conversationCommandRefusal, conversationCommandUsage, conversationDetailBlock,
  conversationHelpListing, findConversationCommand, offeredConversationCommands,
} from "../../../shared/help/commands.js";
import {
  AskQuestionsDoc, claimOutcomeText, claimQuestionAnswer, claimTypedQuestionAnswer,
} from "../../../shared/questions/index.js";
import type { GatewayModelSelection } from "../../contracts.js";
import type { ControlCoordinator } from "../../controls.js";
import {
  handleOAuthCallback, matchingPresetName, MCP_UNAVAILABLE_HOST, MODEL_LISTING_UNAVAILABLE,
  modelPresetRefusal, parseModelArgument, readModelListing, readStatusNotice, renderDigestStatus,
  renderModelListing,
} from "../../controls.js";
import { detectHostCapabilities, offeredChannelCommandNames, type StatusDocumentReader } from "../../contracts.js";
import { AppFileRejected } from "./app-files.js";
import type { AppDevices } from "./app-devices.js";
import type { AppDeviceSession, AppSessionHooks } from "../app-listener.js";
import {
  APP_CLOSE, APP_LIMITS, APP_MAIN_THREAD, APP_PROTOCOL_VERSION, APP_QUESTION_OPTION_IDS, APP_REQUEST_OPS,
  appPresetInfos, parseHelloCursor, parsePushSubscription, parseQuestionId, parseThreadId,
  validAppPresetName, type AppCommandInfo, type AppDurableEvent, type AppErrorCode,
  type AppUploadRecord,
} from "../app-protocol.js";
import { callSummaryContext } from "../app-call-handback.js";
import {
  isReaction, reactionChangeSummary, retainReactionNote, takeReactionContextText,
} from "../app-reactions.js";
import type { AppSession } from "./app-session.js";
import { taskCancelReceipt } from "../app-tasks.js";
import { openThread, threadInfo, type AppThreads } from "./app-threads.js";
import { voiceInputPrefix } from "./app-voice.js";
import {
  appendEvent, appendMessage, boundNotice, findDurableMessage, hasEventId, latestReaction,
  MAX_LATE_CONTROL_CHARS, MAX_NOTICE_CHARS, pruneEvents, pruneKeys, publishQuestionEvents, QUEUE_FULL,
  queueNotice, sessionForThread,
} from "./app-state.js";
import type { AppChannelState, AppControl, AppGateway, SendAdmission } from "./app-state.js";
import type { AppDelivery } from "./app-delivery.js";

type LiveSocket = {
  readonly session: AppDeviceSession;
  hello: boolean;
  /** Highest durable cursor sent on this socket; live pushes continue from here. */
  lastSent: number;
};

/** A fixed usage notice: the catalogue's app line, a no-argument note, and the no-effect tail. */
function usageNotice(name: string): string {
  const argumentsNote = findConversationCommand(name)?.args === undefined ? " (no arguments)." : "";
  return `${conversationCommandUsage(name, "app")}${argumentsNote} Nothing was sent to the assistant.`;
}

export interface AppCommands {
  /** Register one authenticated device stream and dispatch the request frames it carries. */
  onSocket(session: AppDeviceSession, hooks: AppSessionHooks): void;
  /** The one owner-message admission path: `send` frames, shortcut asks and spoken voice input. */
  admitSend(
    deviceId: string | undefined,
    frame: Record<string, unknown>,
    spoken?: { readonly interrupted: boolean },
  ): Promise<SendAdmission>;
  /** Push each thread's current model preset to every streaming device. */
  pushModelEvents(threads: readonly string[], preferred?: string, request?: string): Promise<void>;
  /** Wake the sockets after a commit appended durable events, and resolve settled shortcut asks. */
  publish(): void;
  /** Send one non-durable frame to every streaming device; the number delivered. */
  broadcast(frame: string): number;
  /** Publish one thread's presence change to every streaming device. */
  broadcastStatus(thread: string, stateValue: string): void;
  /** Whether this device streams right now, so a Web Push would be redundant. */
  live(deviceId: string): boolean;
  /** Close one device's live stream: its authority was revoked. */
  closeDevice(deviceId: string): void;
  /** Close every stream when the adapter stops. */
  closeAll(code: number, reason: string): void;
  /** Await every request frame in flight when the adapter stops. */
  settle(): Promise<unknown>;
}

export interface AppCommandsOptions {
  readonly session: AppSession;
  readonly delivery: AppDelivery;
  readonly threads: AppThreads;
  readonly devices: AppDevices;
  /** The shared control coordinator a mutating `control` frame is admitted through. */
  readonly controls: ControlCoordinator<string, string, AppControl>;
  /** Why a `restart` cannot be admitted right now; `undefined` offers it. */
  restartRefusal(): string | undefined;
  /** Cancel a pending deferred restart and return the single owner-facing notice text. */
  cancelRestart(): string;
}

export function createAppCommands(options: AppCommandsOptions): AppCommands {
  const { session, delivery, threads, devices, controls } = options;
  const { gateway, now, files } = session;
  const adapterContext = session.context;
  const stopped = (): boolean => session.stopped();
  /** The last committed copy of the app state document; every read is of the current commit. */
  const state = (): AppChannelState => session.state();
  const mutateState = session.mutateState;
  const admitNotice = delivery.admitNotice;
  const drain = (): void => delivery.drain();
  const { options: app } = session;
  const admittedWhenBusy = app.followUpMode === "steer" ? "steer" as const : undefined;
  const agentName = app.agentName ?? "Pedellus";
  const capabilities = detectHostCapabilities(gateway as Omit<AppGateway, "harness">, app.restart);
  /** The catalogued app commands this host really implements, in catalogue order. */
  const offeredCommands = offeredChannelCommandNames("app", capabilities);
  const commandInfos: AppCommandInfo[] = offeredConversationCommands("app", offeredCommands).map((command) => ({
    name: command.name,
    ...(command.args === undefined ? {} : { args: command.args }),
    summary: command.summary,
    usage: conversationCommandUsage(command.name, "app"),
  }));
  const snapshotReader = typeof gateway.harness?.snapshot === "function"
    ? gateway.harness as StatusDocumentReader
    : undefined;
  const statusHost: Parameters<typeof readStatusNotice>[0] = {
    conversationFor: (sessionKey, ctx) => gateway.conversationFor(sessionKey, ctx),
    ...(snapshotReader === undefined ? {} : { harness: snapshotReader }),
    ...(gateway.listModels === undefined ? {} : { listModels: (sessionKey, ctx) => gateway.listModels!(sessionKey, ctx) }),
    ...(gateway.backgroundStatus === undefined
      ? {}
      : { backgroundStatus: (sessionKey, ctx) => gateway.backgroundStatus!(sessionKey, ctx) }),
  };
  /** The live streams by device id; a newer stream replaces the older one. */
  const sockets = new Map<string, LiveSocket>();
  /** Each thread's last published presence state; a repeat is never re-sent. */
  const statuses = new Map<string, string>();
  /** Request frames in flight, awaited on shutdown. */
  const active = new Set<Promise<void>>();

  // ── Egress: the durable cursor log, replayed and pushed ──────────────────

  const wireEvent = (event: AppDurableEvent): string =>
    JSON.stringify({ type: "event", ...event, thread: event.thread ?? APP_MAIN_THREAD });

  /** Push every durable event after one socket's position, in order; only hello'd sockets receive live events. */
  const pushEvents = (socket: LiveSocket): void => {
    if (!socket.hello || !socket.session.isOpen()) return;
    for (const event of state().events) {
      if (event.cursor <= socket.lastSent) continue;
      socket.session.send(wireEvent(event));
      socket.lastSent = event.cursor;
    }
  };

  const pushEventsToSockets = (): void => {
    // Every commit that appends events funnels through here; a settled shortcut ask resolves from
    // the log before the sockets are pushed, so an ask never polls.
    devices.wake();
    for (const socket of sockets.values()) pushEvents(socket);
  };

  const headCursor = (): number | null => state().nextCursor > 1 ? state().nextCursor - 1 : null;
  const statusFrame = (thread: string, stateValue: string): string =>
    JSON.stringify({ type: "event", event: "status", thread, state: stateValue });

  const broadcastStatus = (thread: string, stateValue: string): void => {
    if ((statuses.get(thread) ?? "idle") === stateValue) return;
    if (stateValue === "idle") statuses.delete(thread);
    else statuses.set(thread, stateValue);
    const frame = statusFrame(thread, stateValue);
    for (const socket of sockets.values()) {
      if (socket.hello && socket.session.isOpen()) socket.session.send(frame);
    }
  };

  /**
   * Non-durable `model` events: each thread's current preset name (`null` outside the presets) to one
   * socket or every hello'd one. Never stored in the outbox and never consumes a cursor.
   */
  // Pushes run one after another so a slow read can never send an older selection after a newer one.
  let modelPushes: Promise<void> = Promise.resolve();
  function pushModelEvents(
    threads: readonly string[], only?: LiveSocket, preferred?: string, request?: string,
  ): Promise<void> {
    const next = modelPushes.then(() => sendModelEvents(threads, only, preferred, request));
    modelPushes = next.catch(() => undefined);
    return next;
  }

  async function sendModelEvents(
    threads: readonly string[], only?: LiveSocket, preferred?: string, request?: string,
  ): Promise<void> {
    for (const thread of threads) {
      const host = gateway.modelPresets?.();
      if (host === undefined || gateway.selectedModel === undefined || !openThread(state(), thread)) continue;
      // Name only presets hello.presets can list; anything dropped by the wire bounds reads as null.
      const listed = new Set(appPresetInfos(host.presets).map((info) => info.name));
      if (listed.size === 0) continue;
      let selected: GatewayModelSelection | undefined;
      try {
        selected = await gateway.selectedModel(sessionForThread(thread), adapterContext);
      } catch {
        // An unreadable selection is unknown, never reported as the default.
        continue;
      }
      // Keep an explicitly requested alias only when it matches the effective native selection.
      // Otherwise report the first *listed* equivalent, not null for an unlisted alias of it.
      const visible = host.presets.filter((entry) => listed.has(entry.name));
      const requested = visible.find((entry) => entry.name === preferred);
      const preset = selected === undefined
        ? (listed.has(host.defaultPreset) ? host.defaultPreset : null)
        : (requested === undefined ? undefined : matchingPresetName({ models: [], selected, presets: [requested] }))
          ?? matchingPresetName({ models: [], selected, presets: visible }) ?? null;
      if (!openThread(state(), thread)) continue;
      // `request` names the applied control that pushed this event; snapshot pushes leave it out,
      // so a client can confirm its own switch and never a coincidental fresh value.
      const frame = JSON.stringify({ type: "event", event: "model", thread, preset, ...(request === undefined ? {} : { request }) });
      for (const socket of only === undefined ? sockets.values() : [only]) {
        if (socket.hello && socket.session.isOpen()) socket.session.send(frame);
      }
    }
  }

  // ── Sockets ───────────────────────────────────────────────────────────────

  const onSocket = (session: AppDeviceSession, hooks: AppSessionHooks): void => {
    if (stopped()) {
      session.close(1001, "stopping");
      return;
    }
    const previous = sockets.get(session.deviceId);
    if (previous !== undefined) {
      // The newer stream wins; the older one learns it was replaced, not unauthorized.
      sockets.delete(session.deviceId);
      previous.session.close(APP_CLOSE.replaced, "replaced");
    }
    const live: LiveSocket = { session, hello: false, lastSent: state().floor };
    sockets.set(session.deviceId, live);
    hooks.onFrame((frame) => {
      if (stopped()) return;
      const task = handleFrame(live, frame).catch(() => undefined).finally(() => active.delete(task));
      active.add(task);
    });
    hooks.onClosed(() => {
      if (sockets.get(session.deviceId) === live) sockets.delete(session.deviceId);
    });
  };

  async function handleFrame(socket: LiveSocket, text: string): Promise<void> {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text) as Record<string, unknown>;
    } catch {
      socket.session.close(APP_CLOSE.protocol, "bad json");
      return;
    }
    if (frame === null || typeof frame !== "object" || Array.isArray(frame) ||
        frame.type !== "req" || typeof frame.id !== "string" || !APP_LIMITS.idPattern.test(frame.id) ||
        typeof frame.op !== "string" || !APP_REQUEST_OPS.includes(frame.op)) {
      socket.session.close(APP_CLOSE.protocol, "bad request");
      return;
    }
    const id = frame.id;
    if (frame.op !== "hello" && !socket.hello) {
      socket.session.close(APP_CLOSE.protocol, "hello first");
      return;
    }
    // Exactly one reply per request, even on an unexpected failure: the helpers mark the request
    // answered, so the catch below never leaves a request silent and never double-replies.
    let answered = false;
    const sendOk = (body: Record<string, unknown> = {}): void => {
      answered = true;
      if (socket.session.isOpen()) {
        socket.session.send(JSON.stringify({ type: "res", id, ok: true, ...body }));
      }
    };
    const sendError = (error: AppErrorCode): void => {
      answered = true;
      if (socket.session.isOpen()) {
        socket.session.send(JSON.stringify({ type: "res", id, ok: false, error }));
      }
    };
    try {
      switch (frame.op) {
        case "hello":
          await handleHello(socket, frame, sendOk, sendError);
          return;
        case "send":
          await handleSendFrame(socket.session.deviceId, frame, sendOk, sendError);
          return;
        case "ack":
          await handleAck(socket, frame, sendOk, sendError);
          return;
        case "control":
          await handleControlFrame(frame, sendOk, sendError);
          return;
        case "answer":
          await handleAnswerFrame(frame, sendOk, sendError);
          return;
        case "threads": {
          const query = frame.query;
          if (query !== undefined && (typeof query !== "string" || query.length === 0 ||
              Array.from(query).length > APP_LIMITS.threadTitleChars)) return sendError("bad_request");
          const sorted = [...(state().threads ?? [])].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
          let archived = 0;
          const needle = query?.toLowerCase();
          const threads = needle === undefined
            ? sorted.filter((thread) => !thread.archived || archived++ < APP_LIMITS.maxListedArchivedThreads)
            : sorted.filter((thread) => thread.title.toLowerCase().includes(needle)).slice(0, APP_LIMITS.maxListedArchivedThreads);
          sendOk({ threads });
          return;
        }
        case "thread.create":
          await threads.create(frame, sendOk, sendError);
          return;
        case "thread.rename":
          await threads.rename(frame, sendOk, sendError);
          return;
        case "thread.archive":
          await threads.archive(frame, sendOk, sendError);
          return;
        case "push.key":
          if (app.push === undefined) return sendError("unsupported");
          sendOk({ key: app.push.publicKey });
          return;
        case "push.subscribe":
          return await handlePushSubscribe(socket, frame, sendOk, sendError);
        case "push.unsubscribe":
          return await handlePushUnsubscribe(socket, sendOk, sendError);
        case "react":
          await handleReactFrame(frame, sendOk, sendError);
          return;
        case "read":
          await handleReadFrame(frame, sendOk, sendError);
          return;
        case "ping":
          sendOk();
          return;
        case "history":
          sendError("unsupported");
          return;
        case "tasks": {
          const thread = parseThreadId(frame.thread === undefined ? APP_MAIN_THREAD : frame.thread);
          if (thread === undefined) return sendError("bad_request");
          if (gateway.appTasks === undefined) return sendError("unsupported");
          // Read-only expansion: listing never maps a thread, so an unknown thread lists nothing.
          const listed = await gateway.appTasks(sessionForThread(thread), adapterContext);
          sendOk({ tasks: [...listed.tasks] });
          return;
        }
        case "task.cancel": {
          const thread = parseThreadId(frame.thread === undefined ? APP_MAIN_THREAD : frame.thread);
          const task = frame.task;
          if (thread === undefined || typeof task !== "string" || !APP_LIMITS.taskIdPattern.test(task)) {
            return sendError("bad_request");
          }
          if (gateway.appTaskCancel === undefined) return sendError("unsupported");
          // An archived thread is read-only here as it is for `send` and `control`.
          if (!openThread(state(), thread)) return sendError("bad_request");
          const result = await gateway.appTaskCancel(sessionForThread(thread), task, adapterContext);
          sendOk({ outcome: result.outcome });
          // The visible receipt is a durable `notice`; a full queue must not turn a recorded
          // cancellation into a failure reply, so only the notice is lost and it is journaled.
          try {
            await admitNotice(thread, `task.cancel:${id}`, taskCancelReceipt(result));
          } catch (error) {
            journalEvent("app.task.cancel.receipt-failed", { op: "task.cancel" }, error);
          }
          return;
        }
        default:
          socket.session.close(APP_CLOSE.protocol, "unknown op");
      }
    } catch (error) {
      if (stopped()) return;
      // A request is never left unanswered: an unexpected failure is one fixed `internal` reply.
      journalEvent("app.request.failed", { op: String(frame.op) }, error);
      if (!answered) sendError("internal");
    }
  }

  async function handleHello(
    socket: LiveSocket,
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    if (frame.v !== APP_PROTOCOL_VERSION) {
      socket.session.close(APP_CLOSE.version, "unsupported version");
      return;
    }
    const cursor = parseHelloCursor(frame.cursor);
    if (cursor === undefined) {
      sendError("bad_request");
      return;
    }
    // Synchronous host read: no await between here and `hello = true`, so no frame slips in first.
    const presets = appPresetInfos(gateway.modelPresets?.()?.presets);
    socket.hello = true;
    sendOk({
      v: APP_PROTOCOL_VERSION, device: socket.session.label, head: headCursor(), agent: agentName, commands: commandInfos,
      presets, uploads: files.available,
      ...(app.voice === undefined ? {} : { voice: true }),
      ...(app.voice?.preset === undefined ? {} : { voicePreset: app.voice.preset }),
    });
    // Replay from the acknowledged position (or the retention floor), oldest first, bounded.
    const head = headCursor();
    socket.lastSent = head === null ? state().floor : Math.min(Math.max(cursor ?? 0, state().floor), head);
    let sent = 0;
    for (const event of state().events) {
      if (event.cursor <= socket.lastSent) continue;
      if (sent >= APP_LIMITS.replayBatch) break;
      if (!socket.session.isOpen()) return;
      socket.session.send(wireEvent(event));
      socket.lastSent = event.cursor;
      sent += 1;
    }
    // After the replay the socket always learns the current presence state; unknown means idle.
    if (socket.session.isOpen()) {
      socket.session.send(statusFrame(APP_MAIN_THREAD, statuses.get(APP_MAIN_THREAD) ?? "idle"));
      for (const [thread, status] of statuses) {
        if (thread !== APP_MAIN_THREAD) socket.session.send(statusFrame(thread, status));
      }
      if (presets.length > 0) {
        const open = (state().threads ?? []).filter((entry) => entry.id !== APP_MAIN_THREAD && !entry.archived);
        await pushModelEvents([APP_MAIN_THREAD, ...open.map((entry) => entry.id)], socket);
      }
    }
  }

  async function handleAck(
    socket: LiveSocket,
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    const cursor = parseHelloCursor(frame.cursor);
    if (cursor === null || cursor === undefined) {
      sendError("bad_request");
      return;
    }
    const deviceId = socket.session.deviceId;
    await mutateState((doc) => {
      // An ack never advances past what exists: clamping keeps the retention cursor honest.
      const head = doc.events.length === 0 ? doc.floor : doc.events.at(-1)!.cursor;
      const clamped = Math.min(cursor, head);
      const previous = doc.acks[deviceId];
      if (previous !== undefined && Number.isSafeInteger(previous) && previous >= clamped) return;
      doc.acks[deviceId] = clamped;
      pruneEvents(doc);
    });
    sendOk();
  }

  async function handlePushSubscribe(
    socket: LiveSocket,
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    if (app.push === undefined) {
      sendError("unsupported");
      return;
    }
    const subscription = parsePushSubscription(frame.subscription);
    if (subscription === undefined) {
      sendError("bad_request");
      return;
    }
    const deviceId = socket.session.deviceId;
    await mutateState((doc) => {
      const device = doc.devices.find((entry) => entry.id === deviceId && entry.revokedAtMs === undefined);
      // One subscription per device: a new one replaces the old, endpoints and keys included.
      if (device !== undefined) device.pushSubscription = subscription;
    });
    sendOk();
  }

  async function handlePushUnsubscribe(
    socket: LiveSocket,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    if (app.push === undefined) {
      sendError("unsupported");
      return;
    }
    const deviceId = socket.session.deviceId;
    await mutateState((doc) => {
      const device = doc.devices.find((entry) => entry.id === deviceId);
      if (device !== undefined) delete device.pushSubscription;
    });
    // Idempotent: a device that never subscribed is simply already unsubscribed.
    sendOk();
  }

  // ── Ingress ───────────────────────────────────────────────────────────────

  /**
   * One tapped option becomes one ordinary follow-up turn only after the durable record accepts it.
   * The claim and the admission share one commit, so a duplicate, stale, expired, cancelled or
   * replayed tap can never admit a second turn; the gateway replies and then publishes the change.
   */
  async function handleAnswerFrame(
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    const thread = parseThreadId(frame.thread === undefined ? APP_MAIN_THREAD : frame.thread);
    if (thread === undefined || !openThread(state(), thread)) return sendError("bad_request");
    if (threads.archiving(thread)) return sendError("not_ready");
    const questionId = parseQuestionId(frame.question);
    const option = frame.option;
    if (questionId === undefined || typeof option !== "string" || !APP_QUESTION_OPTION_IDS.includes(option)) {
      return sendError("bad_request");
    }
    const sessionKey = sessionForThread(thread);
    let accepted = false;
    let elicitationOption: "a" | "b" | "c" | "d" | undefined;
    let blocked: AppErrorCode | undefined;
    try {
      const conversation = await gateway.conversationFor(sessionKey, adapterContext);
      await mutateState(async (doc, tx) => {
        if (!openThread(doc, thread)) { blocked = "bad_request"; return; }
        if (threads.archiving(thread)) { blocked = "not_ready"; return; }
        const questions = await tx.doc(AskQuestionsDoc, conversation.id);
        // Repair a delivery mark lost in a crash before the claim reads the record, so a live open
        // card is answerable even when a read already quarantined it.
        publishQuestionEvents(doc, questions, thread, now());
        const claim = claimQuestionAnswer(questions, {
          questionId, optionId: option, sessionKey, nowMs: now(),
        });
        // Expiry, and every other settled record, becomes durable before this reply leaves.
        publishQuestionEvents(doc, questions, thread, now());
        if (claim.result.status !== "accepted") {
          // Nothing is admitted. A retried request id explains once; a fresh tap explains again.
          const noticeId = `notice:answer:${questionId}:${frame.id as string}`;
          if (!hasEventId(doc, noticeId)) {
            appendMessage(doc, {
              event: "message", thread, id: noticeId, role: "notice",
              text: claimOutcomeText(claim.result), at: new Date(now()).toISOString(),
            });
          }
          return;
        }
        const isPendingInline = (id: string): boolean =>
          gateway.isPendingApproval?.(id) === true || gateway.isPendingMcpElicitation?.(id) === true;
        if (isPendingInline(questionId)) {
          elicitationOption = claim.result.optionId;
          accepted = true;
          return;
        }
        if (doc.pending.length >= APP_LIMITS.maxPending) throw new Error(QUEUE_FULL);
        // Only the stored record's own label is admitted, never a client-supplied payload.
        doc.pending.push({
          key: `answer:${questionId}`,
          thread,
          text: claim.result.text,
          admittedAtMs: now(),
          ...(admittedWhenBusy === undefined ? {} : { whenBusy: admittedWhenBusy }),
        });
        accepted = true;
      });
    } catch (error) {
      if (stopped()) return;
      if (error instanceof Error && error.message === QUEUE_FULL) return sendError("not_ready");
      journalEvent("app.answer.failed", {}, error);
      sendError("internal");
      return;
    }
    if (blocked !== undefined) return sendError(blocked);
    if (elicitationOption !== undefined) {
      const resolveInline = gateway.resolveApproval ?? gateway.resolveMcpElicitation;
      resolveInline?.(questionId, elicitationOption);
    }
    // The reply precedes the state event; the app still treats the card as answered only once the
    // `question` event arrives (protocol v2, "Owner questions").
    sendOk({ accepted });
    pushEventsToSockets();
    if (accepted && elicitationOption === undefined) {
      journalEvent("app.answered", { "send.key": `answer:${questionId}` });
      drain();
    }
  }

  /**
   * A `send`'s attachment ids: `undefined` for none, `"bad"` for a list that refuses the request.
   * Upload ids are the only attachment authority: this device's, unexpired, unused, bounded. An
   * empty list is indistinguishable from no attachments at all, and without media storage no
   * upload can exist, so every id is unknown. A shortcut request has no attachments field at all.
   */
  const attachmentIdsFor = (raw: unknown): string[] | "bad" | undefined => {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length > APP_LIMITS.maxAttachments ||
        raw.some((id) => typeof id !== "string" || !APP_LIMITS.uploadIdPattern.test(id))) return "bad";
    if (raw.length > 0 && !files.available) return "bad";
    return raw.length === 0 ? undefined : raw as string[];
  };

  /**
   * One callback-shaped `send`: consumed before admission and offered to the MCP login lifecycle.
   *
   * The callback text never enters channel state, a push, a log or the model. Only the lifecycle's
   * fixed notice is appended, and the attempt is bound to this thread's exact session, so a
   * callback pasted into another thread is refused. The send key keeps its idempotency: it is
   * claimed in a durable commit before the lifecycle sees the text, so a re-sent key answers
   * `duplicate` and cannot start a second exchange.
   */
  async function handleCallbackSend(
    thread: string, key: string, text: string,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    const noticeKey = `callback:${key}`;
    let duplicate = true;
    let blocked: AppErrorCode | undefined;
    try {
      await mutateState((doc) => {
        if (!openThread(doc, thread)) { blocked = "bad_request"; return; }
        if (threads.archiving(thread)) { blocked = "not_ready"; return; }
        // A key whose echo or notice is still in the log is a duplicate even if its window entry
        // was pruned.
        if (doc.sendKeys.some((entry) => entry.key === key) || hasEventId(doc, `send:${key}`) ||
            hasEventId(doc, `notice:${noticeKey}`) || doc.pending.some((entry) => entry.key === noticeKey) ||
            doc.events.some((event) => event.event === "message" && event.id.startsWith(`notice:${noticeKey}#`))) return;
        if (doc.pending.length >= APP_LIMITS.maxPending) { blocked = "not_ready"; return; }
        duplicate = false;
        doc.sendKeys = pruneKeys([...doc.sendKeys, { key, atMs: now() }], now());
        // Reserve the notice slot before offering the callback so a full queue never consumes an
        // OAuth callback without delivering its receipt.
        queueNotice(doc, noticeKey, thread, "", now(), true);
      });
    } catch (error) {
      if (stopped()) return;
      journalEvent("app.send.failed", {}, error);
      sendError("internal");
      return;
    }
    if (blocked !== undefined) return sendError(blocked);
    if (duplicate) return sendOk({ duplicate: true });

    // A failure to offer the callback still must not echo, store or model the text: the shared
    // handler answers only fixed wording or the lifecycle's own credential-free text.
    const admin = gateway.mcpAdmin;
    const reply = (await handleOAuthCallback(
      admin === undefined
        ? undefined
        : (callback) => admin.submitCallback(sessionForThread(thread), callback, adapterContext),
      text,
      { scope: "thread" },
    )).text;
    try {
      // Release the reserved notice slot with the receipt text; still ordered behind any held ack.
      await mutateState((doc) => {
        const reserved = doc.pending.find((entry) => entry.notice === true && entry.key === noticeKey);
        if (reserved !== undefined) {
          reserved.text = boundNotice(reply, MAX_NOTICE_CHARS);
          delete reserved.hold;
        } else if (doc.pending.length < APP_LIMITS.maxPending) {
          queueNotice(doc, noticeKey, thread, boundNotice(reply, MAX_NOTICE_CHARS), now());
        } else {
          throw new Error(QUEUE_FULL);
        }
      });
      drain();
    } catch (error) {
      if (stopped()) return;
      journalEvent("app.send.failed", {}, error);
      sendError(error instanceof Error && error.message === QUEUE_FULL ? "not_ready" : "internal");
      return;
    }
    sendOk({ duplicate: false });
  }

  /**
   * The one owner-message admission path: `send` frames and `POST /v1/ask` both come through here,
   * so a shortcut gets exactly a device send's bounds, idempotency by key, echo event, pending
   * record and question settlement. `deviceId` is absent only for a shortcut, which can never name
   * an upload (its request has no attachments field).
   */
  async function admitSend(
    deviceId: string | undefined,
    frame: Record<string, unknown>,
    /**
     * A spoken utterance from a voice call: framed for the model and always offered as a steer,
     * and refused unless `deviceId` is still a live device at the admission commit.
     */
    spoken?: { readonly interrupted: boolean },
  ): Promise<SendAdmission> {
    const thread = parseThreadId(frame.thread === undefined ? APP_MAIN_THREAD : frame.thread);
    if (thread === undefined || !openThread(state(), thread)) return { kind: "error", error: "bad_request" };
    if (threads.archiving(thread)) return { kind: "error", error: "not_ready" };
    const key = frame.key;
    const text = frame.text;
    const attachmentIds = attachmentIdsFor(frame.attachments);
    if (attachmentIds === "bad") return { kind: "error", error: "bad_request" };
    if (typeof key !== "string" || !APP_LIMITS.idPattern.test(key) || typeof text !== "string" ||
        (text.length === 0 && (attachmentIds === undefined || attachmentIds.length === 0))) {
      return { kind: "error", error: "bad_request" };
    }
    if (text.length > APP_LIMITS.sendTextChars) {
      return { kind: "error", error: "too_large" };
    }
    // The first send into a thread creates its mapping and snapshot: reserve that before the
    // admission is acked, so nothing is admitted that the host cannot hold.
    if (state().sendKeys.some((item) => item.key === key) || hasEventId(state(), `send:${key}`)) {
      return { kind: "admitted", duplicate: true };
    }
    if (gateway.reserveAppThread !== undefined) {
      // Rechecked here, immediately before the reservation, so an archived thread is refused
      // before its snapshot can be reinstalled, whatever awaits are added above this point.
      if (!openThread(state(), thread)) return { kind: "error", error: "bad_request" };
      let reserved: "ok" | "full";
      try {
        reserved = await gateway.reserveAppThread(thread, adapterContext);
      } catch (error) {
        if (stopped()) return { kind: "stopped" };
        journalEvent("app.reserve.failed", {}, error);
        return { kind: "error", error: "internal" };
      }
      if (reserved === "full") {
        journalEvent("app.send.refused", { reason: "capacity" });
        return { kind: "error", error: "not_ready" };
      }
    }
    // A typed ordinary message settles the oldest delivered question in this thread in the same
    // commit as its admission, as Telegram and the terminal do; commands never count (callback text
    // never reaches here), and an attachment-only send has no text to count with.
    const answerConversation = gateway.askSurfaces === undefined
      ? undefined
      : await gateway.conversationFor(sessionForThread(thread), adapterContext).catch((error: unknown) => {
          if (!stopped()) journalEvent("app.send.failed", {}, error);
          return undefined;
        });
    let duplicate = true;
    let blocked: AppErrorCode | undefined;
    try {
      await mutateState(async (doc, tx) => {
        if (!openThread(doc, thread)) { blocked = "bad_request"; return; }
        if (threads.archiving(thread)) { blocked = "not_ready"; return; }
        // Revocation commits on this same line, so a revoked device's call admits nothing more.
        if (spoken !== undefined &&
            !doc.devices.some((device) => device.id === deviceId && device.revokedAtMs === undefined)) {
          blocked = "bad_request";
          return;
        }
        if (doc.sendKeys.some((entry) => entry.key === key)) return;
        if (doc.pending.some((entry) => entry.key === key && entry.notice !== true)) return;
        // A key whose echo is still in the log is a duplicate even if its window entry was pruned.
        const eventId = `send:${key}`;
        if (hasEventId(doc, eventId)) return;
        if (doc.pending.length >= APP_LIMITS.maxPending) throw new Error(QUEUE_FULL);
        duplicate = false;
        const atMs = now();
        const at = new Date(atMs).toISOString();
        // Claimed inside this transaction: an unknown, foreign, expired or reused id refuses the
        // whole send and the commit admits nothing, not even the idempotency key.
        let claimed: AppUploadRecord[] | undefined;
        if (attachmentIds !== undefined) {
          // Only a paired device owns uploads; a shortcut caller has no device to claim with.
          if (deviceId === undefined) { blocked = "bad_request"; return; }
          try {
            claimed = await files.claim(tx, { deviceId, ids: attachmentIds, atMs, messageId: eventId });
          } catch (error) {
            if (!(error instanceof AppFileRejected)) throw error;
            blocked = "bad_request";
            return;
          }
        }
        doc.sendKeys = pruneKeys([...doc.sendKeys, { key, atMs }], atMs);
        appendMessage(doc, {
          event: "message", thread, id: eventId, role: "user", text, at, key,
          ...(claimed === undefined || claimed.length === 0 ? {} : { attachments: files.infos(claimed) }),
        });
        // This thread's retained reaction notes are passive context for the model-facing input only:
        // the echo above keeps the owner's exact text, and the notes are cleared in this same commit
        // so a replay cannot attach them twice.
        const retained = doc.reactions?.[thread];
        let notes: string | undefined;
        if (retained !== undefined) {
          notes = takeReactionContextText(retained, atMs);
          // Written back even when empty: the consumption is the commit's own record of it.
          doc.reactions![thread] = retained;
        }
        const callNotes = doc.callSummaries?.[thread];
        const passive = callNotes === undefined ? [] : callSummaryContext(callNotes, atMs);
        if (callNotes !== undefined) delete doc.callSummaries![thread];
        if (notes !== undefined) passive.unshift(notes);
        const modelText = [...passive, text].join("\n");
        const whenBusy = spoken === undefined ? admittedWhenBusy : "steer";
        doc.pending.push({
          key, thread, admittedAtMs: atMs,
          text: spoken === undefined ? modelText : `${voiceInputPrefix(spoken.interrupted)}\n${modelText}`,
          ...(claimed === undefined ? {} : { attachments: claimed }),
          ...(whenBusy === undefined ? {} : { whenBusy }),
        });
        if (thread === APP_MAIN_THREAD) doc.origin = { admittedAtMs: atMs };
        else if (doc.sideOrigins === undefined) doc.sideOrigins = { [thread]: { admittedAtMs: atMs } };
        else doc.sideOrigins[thread] = { admittedAtMs: atMs };
        if (answerConversation !== undefined) {
          const questions = await tx.doc(AskQuestionsDoc, answerConversation.id);
          // The read repairs a delivery mark lost in a crash before the claim, so a live open card
          // can be answered by typing as well as by tapping. Leave live inline approvals for taps.
          publishQuestionEvents(doc, questions, thread, atMs);
          claimTypedQuestionAnswer(questions, sessionForThread(thread), text, atMs, {
            skip: (id) => gateway.isPendingApproval?.(id) === true || gateway.isPendingMcpElicitation?.(id) === true,
          });
          publishQuestionEvents(doc, questions, thread, atMs);
        }
      });
    } catch (error) {
      if (stopped()) return { kind: "stopped" };
      if (error instanceof Error && error.message === QUEUE_FULL) {
        journalEvent("app.send.refused", { reason: "queue-full" });
        return { kind: "error", error: "not_ready" };
      }
      journalEvent("app.send.failed", {}, error);
      return { kind: "error", error: "internal" };
    }
    if (blocked !== undefined) return { kind: "error", error: blocked };
    pushEventsToSockets();
    if (!duplicate) {
      journalEvent("app.admitted", { "send.key": key, "queue.depth": state().pending.length });
      void session.releaseWithheld(thread);
      drain();
      // The message this admission just stored is the badge trigger, handed over as its own text so
      // no transcript read can supply a trimmed or wrong one; it never delays this send.
      threads.badge(thread, { message: text });
    }
    return { kind: "admitted", duplicate };
  }

  async function handleSendFrame(
    deviceId: string,
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    // A callback-shaped line is consumed before admission and offered to the MCP login lifecycle: it
    // never becomes a turn, so there is nothing to admit. Its send key keeps its own idempotency.
    // Only the frame's own preconditions are checked here; everything else takes `admitSend`.
    const callback = frame.text;
    if (typeof callback === "string" && looksLikeOAuthCallback(callback)) {
      const thread = parseThreadId(frame.thread === undefined ? APP_MAIN_THREAD : frame.thread);
      if (thread === undefined || !openThread(state(), thread)) return sendError("bad_request");
      if (threads.archiving(thread)) return sendError("not_ready");
      if (attachmentIdsFor(frame.attachments) === "bad") return sendError("bad_request");
      const key = frame.key;
      if (typeof key !== "string" || !APP_LIMITS.idPattern.test(key)) return sendError("bad_request");
      if (callback.length > APP_LIMITS.sendTextChars) return sendError("too_large");
      await handleCallbackSend(thread, key, callback, sendOk, sendError);
      return;
    }
    const admission = await admitSend(deviceId, frame);
    if (admission.kind === "stopped") return;
    if (admission.kind === "error") return sendError(admission.error);
    sendOk({ duplicate: admission.duplicate });
  }

  // ── Reactions ──────────────────────────────────────────────────────────

  /**
   * `react`: one owner reaction (or its clear) on a durable message of an open thread. It appends
   * the durable `reaction` event every device renders and retains a bounded passive note for the
   * thread's next ordinary owner message; it never admits input and never starts a turn.
   */
  async function handleReactFrame(
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    const thread = parseThreadId(frame.thread === undefined ? APP_MAIN_THREAD : frame.thread);
    const message = frame.message;
    const emoji = frame.emoji;
    if (thread === undefined || !openThread(state(), thread) || threads.archiving(thread)) return sendError("bad_request");
    if (typeof message !== "string" || message.length === 0 || message.length > 256) return sendError("bad_request");
    if (emoji !== null && !isReaction(emoji)) return sendError("bad_request");
    let blocked: AppErrorCode | undefined;
    try {
      await mutateState((doc) => {
        // Rechecked inside the commit exactly as a send does: an archive may have landed, or be in
        // flight, while this request waited for its own commit.
        if (!openThread(doc, thread) || threads.archiving(thread)) { blocked = "bad_request"; return; }
        const target = findDurableMessage(doc, thread, message);
        // A gateway `notice` is neither the owner's nor the agent's message. Summarising it would
        // attribute the gateway's own text to the owner, so it is not a target at all.
        if (target === undefined || target.role === "notice") { blocked = "bad_request"; return; }
        const previous = latestReaction(doc, thread, message)?.emoji ?? null;
        const atMs = now();
        if (doc.reactions === undefined) doc.reactions = {};
        // Build the next list before assigning it: a draft stores the assigned value, so an array
        // created by a property write is not the one the commit keeps.
        const notes = [...(doc.reactions[thread] ?? [])];
        retainReactionNote(notes, {
          messageId: message,
          emoji,
          text: reactionChangeSummary({ messageId: message, role: target.role, text: target.text, previous, emoji }),
          observedAtMs: atMs,
        });
        doc.reactions[thread] = notes;
        appendEvent(doc, { event: "reaction", thread, message, by: "owner", emoji });
      });
    } catch (error) {
      if (stopped()) return;
      journalEvent("app.react.failed", {}, error);
      sendError("internal");
      return;
    }
    if (blocked !== undefined) return sendError(blocked);
    sendOk();
    pushEventsToSockets();
  }

  /**
   * `read`: the owner has seen a known thread (open or archived) up to one durable cursor on some
   * device. Only a rise is recorded, as one durable `read` event every device applies; it never
   * admits input and never starts a turn.
   */
  async function handleReadFrame(
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    const thread = parseThreadId(frame.thread);
    const upTo = frame.upTo;
    if (thread === undefined || typeof upTo !== "number" || !Number.isSafeInteger(upTo) || upTo < 1) {
      return sendError("bad_request");
    }
    // Already read that far: no commit at all. The commit below rechecks, so a race only repeats this.
    if ((thread === APP_MAIN_THREAD || threadInfo(state(), thread) !== undefined) && upTo < state().nextCursor &&
        upTo <= (state().reads?.[thread] ?? 0)) return sendOk();
    let blocked = false;
    let appended = false;
    try {
      await mutateState((doc) => {
        if ((thread !== APP_MAIN_THREAD && threadInfo(doc, thread) === undefined) || upTo >= doc.nextCursor) {
          blocked = true;
          return;
        }
        if (upTo <= (doc.reads?.[thread] ?? 0)) return;
        doc.reads = { ...doc.reads, [thread]: upTo };
        appendEvent(doc, { event: "read", thread, upTo });
        appended = true;
      });
    } catch (error) {
      if (stopped()) return;
      journalEvent("app.read.failed", {}, error);
      sendError("internal");
      return;
    }
    if (blocked) return sendError("bad_request");
    sendOk();
    if (appended) pushEventsToSockets();
  }

  // ── Controls ──────────────────────────────────────────────────────────────

  async function handleControlFrame(
    frame: Record<string, unknown>,
    sendOk: (body?: Record<string, unknown>) => void,
    sendError: (error: AppErrorCode) => void,
  ): Promise<void> {
    const thread = parseThreadId(frame.thread === undefined ? APP_MAIN_THREAD : frame.thread);
    if (thread === undefined || !openThread(state(), thread)) return sendError("bad_request");
    if (threads.archiving(thread)) return sendError("not_ready");
    const command = frame.command;
    // Only an absent `args` means none; `null` or any other non-string is malformed.
    const rawArgs = frame.args === undefined ? "" : frame.args;
    if (typeof command !== "string" || typeof rawArgs !== "string" ||
        rawArgs.length > APP_LIMITS.controlArgsChars) {
      sendError("bad_request");
      return;
    }
    if (!offeredCommands.includes(command)) {
      sendError("unsupported");
      return;
    }
    const args = rawArgs.trim();
    const key = thread === APP_MAIN_THREAD ? `c:${frame.id as string}` : `c:${thread}:${frame.id as string}`;
    const sessionKey = sessionForThread(thread);
    const recorded = state().controls.find((entry) => entry.key === key);
    if (recorded !== undefined) {
      // The command was durably admitted before its effect, so a replay reports it instead of
      // rerunning. While it is still applying here, its own held acknowledgement is the answer.
      const text = await controls.replay(recorded);
      if (text !== undefined) await admitNotice(thread, key, text);
      sendOk();
      drain();
      return;
    }
    // Read-only commands answer with one notice; a refused or malformed one has no effect.
    const notice = async (text: string, limit?: number): Promise<void> => {
      await admitNotice(thread, key, text, limit);
      sendOk();
      drain();
    };
    let mutation: AppControl["command"];
    let option: string | undefined;
    switch (command) {
      case "help": {
        if (args === "") return notice(conversationHelpListing("app", offeredCommands), MAX_LATE_CONTROL_CHARS);
        const requested = args.toLowerCase();
        const found = offeredCommands.includes(requested) ? findConversationCommand(requested) : undefined;
        return notice(found === undefined
          ? `${conversationCommandRefusal("app", requested, offeredCommands)} Nothing was sent to the assistant.`
          : conversationDetailBlock(found, "app"), MAX_LATE_CONTROL_CHARS);
      }
      case "status":
        if (args !== "") return notice(usageNotice("status"));
        return notice(await readStatusNotice(statusHost, sessionKey, "thread", adapterContext));
      case "mcp": {
        const admin = gateway.mcpAdmin;
        if (!capabilities.mcp || admin === undefined) return notice(MCP_UNAVAILABLE_HOST);
        if (args !== "") return notice(usageNotice("mcp"));
        // Read-only status; management itself is the model tool acting for this authenticated thread.
        return notice(renderMcpListing(await admin.list(adapterContext), MAX_NOTICE_CHARS));
      }
      case "model": {
        const argument = parseModelArgument(args);
        // The shared preset-token validator: whatever the hello projection would drop, the control
        // refuses too, instead of accepting names the advertised presets can never include.
        if (argument.kind === "usage" || (argument.kind === "preset" && !validAppPresetName(argument.name))) {
          return notice(usageNotice("model"));
        }
        const listing = await readModelListing(gateway, sessionKey, adapterContext);
        if (argument.kind === "list") {
          return notice(listing === undefined
            ? MODEL_LISTING_UNAVAILABLE
            : renderModelListing(listing, { scope: "thread" }), MAX_LATE_CONTROL_CHARS);
        }
        const refusal = modelPresetRefusal(listing, argument.name);
        if (refusal !== undefined) return notice(refusal);
        mutation = "model";
        option = argument.name;
        break;
      }
      case "digest":
        // Read-only bounded status: no scan, no model call and no cursor change.
        if (args.toLowerCase() === "status") return notice(await renderDigestStatus(gateway, sessionKey, adapterContext));
        if (args !== "") return notice(usageNotice("digest"));
        mutation = "digest";
        break;
      case "restart": {
        if (args.toLowerCase() === "cancel") return notice(options.cancelRestart());
        if (args !== "") return notice(usageNotice("restart"));
        const refusal = options.restartRefusal();
        if (refusal !== undefined) return notice(refusal);
        mutation = "restart";
        break;
      }
      case "new":
      case "abort":
      case "stop":
        if (args !== "") return notice(usageNotice(command));
        // `stop` is an alias of `abort`: the same durable record and effect.
        mutation = command === "stop" ? "abort" : command;
        break;
      default:
        sendError("unsupported");
        return;
    }
    // A mutating control: the visible result arrives later as `message{role:"notice"}`.
    try {
      await controls.admit({
        key, scope: thread, command: mutation, ...(option === undefined ? {} : { option }), earlierKeys: new Set(),
      });
    } catch (error) {
      if (stopped()) return;
      if (error instanceof Error && error.message === QUEUE_FULL) {
        sendError("not_ready");
        return;
      }
      journalEvent("app.control.failed", {}, error);
      sendError("internal");
      return;
    }
    sendOk();
  }

  return {
    onSocket,
    admitSend,
    pushModelEvents: (threads, preferred, request) => pushModelEvents(threads, undefined, preferred, request),
    publish: pushEventsToSockets,
    broadcast(frame) {
      let delivered = 0;
      for (const socket of sockets.values()) {
        if (!socket.hello || !socket.session.isOpen()) continue;
        socket.session.send(frame);
        delivered += 1;
      }
      return delivered;
    },
    broadcastStatus,
    live: (deviceId) => {
      const socket = sockets.get(deviceId);
      return socket !== undefined && socket.hello && socket.session.isOpen();
    },
    closeDevice(deviceId) {
      sockets.get(deviceId)?.session.close(APP_CLOSE.unauthorized, "revoked");
    },
    closeAll(code, reason) {
      for (const socket of sockets.values()) socket.session.close(code, reason);
      sockets.clear();
    },
    settle: () => Promise.allSettled([...active]),
  };
}
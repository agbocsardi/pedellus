/**
 * The `app` channel adapter: a third opt-in owner surface next to Telegram, Discord and the CLI.
 *
 * It serves an installable web app (PWA) over one loopback HTTP+WebSocket listener that
 * `tailscale serve` publishes on the tailnet, speaking the sibling repository's wire protocol v2.
 * Every paired device shares the same threads, each a host-derived ordinary mapped chat with
 * unchanged tool policy, cron and memory rules.
 *
 * Delivery semantics follow the Telegram adapter, the battle-tested reference:
 * - ingress admission is one durable commit (echo event, pending record, idempotency key) before
 *   any model submission; a re-sent key answers `duplicate` and admits nothing;
 * - egress is the adapter's own durable event log: cursor-numbered `message`/`settled`/`divider`
 *   events, at-least-once per device, replayed after `hello` and trimmed by per-device `ack`s.
 *   Because replay is idempotent by cursor there is no external send to fence: the log append is
 *   the delivery, so Telegram's held-unknown boundary cannot arise here. APP.md documents this
 *   reconciliation of the two channels' delivery models;
 * - a mutating control (`new`, `abort`, `model`, `digest`, `restart`) runs on the shared control
 *   coordinator (`controls.ts`): a held acknowledgement and a durable record before its native call,
 *   the thread's earlier inputs placed first with their attachments, and an applied, refused or
 *   unconfirmed report, exactly like the Telegram and Discord controls;
 * - scheduled cron results and interruption notices arrive through the same channel-neutral
 *   durable outbox, authorized by this channel's own admission evidence and deduplicated by the
 *   outbox record id.
 *
 * No new tool authority exists: the adapter grants nothing. The app chat is the MCP login owner
 * surface for its own open threads: the one-time authorization URL leaves as a non-durable `login`
 * frame to the devices streaming right now (never durable state, a push or a log line), and a
 * callback-shaped `send` is offered to the login lifecycle before admission, with its text never
 * stored. The completion is one fixed notice in that thread. It also owns an `ask_user` surface: a
 * durable `question` event is the channel's delivery path, so the append is a definite delivery.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { defineDoc, AssistantEntry, InboxDoc, LiveDoc, UserEntry } from "@earendil-works/pi-durable";
import type { Context, Draft } from "@earendil-works/chord";
import { copyJson } from "@earendil-works/chord";
import { withCancel, withoutAbortSignal } from "@earendil-works/chord/context";
import { journalEvent, observeOperation } from "../observability.js";
import type { Conversation, ConversationId, DocumentReader, EntryId, Harness, LiveState, Tx } from "@earendil-works/pi-durable";
import type { AppVoiceConfig, FollowUpMode } from "../config.js";
import type { CronDeliveryRecord } from "../automation/cron-delivery.js";
import { createAppLoginSurface } from "./app-login.js";
import { isTurnInterruptionNotice } from "../recovery/interruption.js";
import { CHANNEL_STATE_SESSION_SUFFIX } from "../history/scope.js";
import { AskQuestionsDoc, cancelPendingQuestions, type AskQuestionsDocument } from "../questions/index.js";
import {
  openQuestionEvent,
  questionMarkOf,
  reconcileQuestionEvents,
  type AppQuestionMarksByThread,
} from "./app-questions.js";
import type { GatewayModelPresets, GatewayModelSelection } from "../runtime.js";
import {
  createSingleHostRegistry,
  type ChannelGateway,
  type HostRestartController,
  type StatusDocumentReader,
} from "./contracts.js";
import {
  admitOwedRestartNotices,
  createControlCoordinator,
  createRestartRequester,
  executeChannelControl,
  executeNewSession,
  pruneControls,
  recoverInterruptedControls,
  RESTART_LIVE,
  type ControlLedger,
  type ControlOutcome,
  type ControlRecord,
} from "./controls.js";
import { createOutboxDrainer } from "./outbox-drainer.js";
import { SubmissionOrderQueue } from "./turn-runtime.js";
import type { AppTaskCancelResult, AppTaskList } from "./app-tasks.js";
import {
  APP_LIMITS,
  APP_MAIN_THREAD,
  parseThreadId,
  validAppAgentName,
  validThreadTitle,
  validVapidPrivateKey,
  validVapidPublicKey,
  validVapidSubject,
  type AppControlRecord,
  type AppDeviceRecord,
  type AppDurableEvent,
  type AppErrorCode,
  type AppPairingRecord,
  type AppPendingInput,
  type AppThreadBadge,
  type AppThreadInfo,
  type AppThreadOrigin,
} from "./app-protocol.js";
import { createAppPushDispatcher, pushPayload, type AppPushDispatcher, type AppPushOptions } from "./app-push.js";
import { startAppListener } from "./app-listener.js";
import { createVoiceCalls, type VoiceCalls, type VoiceHangup, type VoiceSchedule } from "./app-voice.js";
import {
  CALL_SUMMARY_TIMEOUT_MS, callTranscript, type CallSummaryNote,
} from "./app-call-handback.js";
import { createCallFeed } from "./app-call-feed.js";
import type { AppShortcutRecord } from "./app-shortcuts.js";
import { createAppFiles, type AppMediaOptions } from "./app-files.js";
import { createAppActionHost } from "./app-actions.js";
import type { ThreadBadgeRequest } from "./app-badge.js";
import { createAppCommands } from "./app-commands.js";
import { createAppDelivery, type AppDelivery } from "./app-delivery.js";
import { createAppDevices, type AppConsole } from "./app-devices.js";
import type { AppSession } from "./app-session.js";
import { AppThreadCapacityError, canOpenSideThread, createAppThreads, openThread, setArchived, threadInfo } from "./app-threads.js";
import type { AppActionRegistry } from "./app-tool.js";
import type { AppInboundEmailHost, AppInboundEmailRegistry, InboundEmailAdmission, InboundEmailRequest } from "./email-inbound.js";
import { sanitizeEmailSubject } from "./email-render.js";
import type { AppReactionNote } from "./app-reactions.js";
import { createChannelControlLedger, submitFlushedOwnerInput } from "./session-runtime.js";

export type {
  AppConsole,
  AppDeviceListing,
  AppPairingCreated,
  AppPairingRefusal,
} from "./app-devices.js";
export { AppThreadCapacityError, threadInfo } from "./app-threads.js";

/** Preserve the original mapped chat and its history. */
export const APP_CHAT_SESSION_KEY = "app:chat";
export const APP_STATE_SESSION_KEY = `app${CHANNEL_STATE_SESSION_SUFFIX}`;
export function sessionForThread(thread: string): string {
  return thread === APP_MAIN_THREAD ? APP_CHAT_SESSION_KEY : `${APP_CHAT_SESSION_KEY}:${thread}`;
}
export function threadOf(record: { readonly thread?: string }): string {
  return record.thread ?? APP_MAIN_THREAD;
}

const SCHEDULED_SCAN_INTERVAL_MS = 2_000;
const MAX_SCHEDULED_ACTIVE = 4;
export const MAX_NOTICE_CHARS = 1_500;
const DAY_MS = 86_400_000;
export const MAX_LATE_CONTROL_CHARS = 4_000;
export const QUEUE_FULL = "app durable output queue is full";

export type AppChannelState = {
  /** Next durable cursor; positive, strictly increasing, never reused. */
  nextCursor: number;
  /** Events at or below this cursor were pruned; a lower `hello.cursor` replays from here. */
  floor: number;
  events: AppDurableEvent[];
  pending: AppPendingInput[];
  controls: AppControlRecord[];
  devices: AppDeviceRecord[];
  pairings: AppPairingRecord[];
  /** Shortcut credentials: a label and a token hash, never a device and never a token. */
  shortcuts?: AppShortcutRecord[];
  /** Highest acknowledged durable cursor per device id. */
  acks: Record<string, number>;
  /** Monotonic admission stamp for notice event ids; time alone can repeat within a millisecond. */
  nextNoticeSeq: number;
  /** Bounded recent `send` keys, kept for at least seven days. */
  sendKeys: { readonly key: string; readonly atMs: number }[];
  // These fields are optional on stores written by v1. Existing records belong to main.
  threads?: AppThreadInfo[];
  /** Enrollment (authority) for each registered fork, keyed by its native conversation id. */
  forks?: Record<string, { thread: string; parentThread?: string; at: number; messageId: string }>;
  /** Committed app-visible assistant messages, independent of cursor retention. */
  answerAnchors?: Record<string, { thread: string; at: number }>;
  createKeys?: { readonly key: string; readonly atMs: number; readonly thread: string }[];
  /** Durable admission evidence, set by authenticated input to that exact thread. */
  origin?: { readonly admittedAtMs: number };
  sideOrigins?: Record<string, { readonly admittedAtMs: number }>;
  /** Threads owed a confirmation once the process that recorded an applied `restart` is replaced. */
  restart?: string[];
  /**
   * Passive reaction notes per thread: bounded, replaced per message, and consumed by that
   * thread's next ordinary owner message in the same commit that admits it.
   */
  reactions?: Record<string, AppReactionNote[]>;
  /** The owner's read cursor per thread, shared by every device; only ever rises. */
  reads?: Record<string, number>;
  /** Bounded call summaries, consumed on the destination's next ordinary owner admission. */
  callSummaries?: Record<string, CallSummaryNote[]>;
  /**
   * The last `question` state published per thread and question id. The durable log is trimmed by
   * retention, so this is what keeps a terminal state from being re-published after its event was
   * pruned. Bounded by the question records of each thread: an entry goes away with the record that
   * owns it, and a thread's map is rebuilt only by that thread's own reconcile.
   */
  questionMarks?: AppQuestionMarksByThread;
  /**
   * Terminal (`unconfirmed`/`refused`) control keys whose report was already delivered. Their
   * records are kept, bounded, so a replayed request id is answered from the record instead of
   * looking new and running the command again.
   */
  reportedControls?: string[];
};

export const AppState = defineDoc<AppChannelState>({
  kind: "nanobot.app-state",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
  initial: () => ({
    nextCursor: 1,
    floor: 0,
    events: [],
    pending: [],
    controls: [],
    devices: [],
    pairings: [],
    acks: {},
    nextNoticeSeq: 1,
    sendKeys: [],
  }),
});

/**
 * Shell authority for a mapped app chat (`app:chat` or one admitted side-thread fork), the channel
 * half of the host's scheduled-run check. The durable app state must still hold one device the
 * owner never revoked: an adapter with no live enrollment runs no cron shell work.
 */
export async function authorizeAppShellOrigin(options: {
  readonly sessionKey: string;
  /** The mapped conversation of one host-owned state key, absent when this host never mapped it. */
  readonly stateConversationId: (stateSessionKey: string) => Promise<ConversationId | undefined>;
  readonly harness: DocumentReader;
  readonly context: Context;
}): Promise<boolean> {
  if (options.sessionKey !== APP_CHAT_SESSION_KEY && !options.sessionKey.startsWith(`${APP_CHAT_SESSION_KEY}:`)) {
    return false;
  }
  const stateId = await options.stateConversationId(APP_STATE_SESSION_KEY);
  if (stateId === undefined) return false;
  const state = await options.harness.snapshot(AppState, stateId, options.context);
  return state?.devices?.some((device) => device.revokedAtMs === undefined) === true;
}

/**
 * The app channel's host surface: the shared channel gateway plus the thread, task, preset and
 * registry operations only this channel uses.
 */
export interface AppGateway extends Omit<ChannelGateway, "harness"> {
  /**
   * Submission lookup for a recovered input and, when present, the read-only snapshot reader
   * `status` uses; a host without `snapshot` gets the read-only watch projection instead.
   */
  readonly harness?: Pick<Harness, "submission"> & Partial<StatusDocumentReader & Pick<Harness, "observeCommits">>;
  forkAppThread?(
    stateId: ConversationId, thread: string, from: AppThreadOrigin,
    init: (doc: Draft<AppChannelState>) => void, context: Context, requireActiveContext?: true,
  ): Promise<boolean>;
  /** Check native work in the same transaction as idle archive without creating a chat. */
  appThreadBusy?(tx: Tx, thread: string): Promise<boolean>;
  createAppThread?(stateId: ConversationId, thread: string, init: (doc: Draft<AppChannelState>) => void, context: Context): Promise<void>;
  /** Whether one more open mapping fits, checked in the restore transaction. */
  appSnapshotRoom?(tx: Tx): Promise<boolean>;
  /** Create the thread's mapping and snapshot now; `full` reports the snapshot-slot cap. */
  reserveAppThread?(thread: string, context: Context): Promise<"ok" | "full">;
  /**
   * One off-request-path classification of an app side thread: a fixed-list badge emoji and verb
   * from its title and, when at hand, its first owner message. Absent leaves badges off.
   */
  classifyThreadBadge?(request: ThreadBadgeRequest, context: Context): Promise<AppThreadBadge | undefined>;
  /** Off-path voice handback completion; no tools and no submission to either thread. */
  summarizeVoiceCall?(transcript: string, context: Context): Promise<string | undefined>;
  /** Read-only host preset catalog (no conversation involved); `undefined` without named presets. */
  modelPresets?(): GatewayModelPresets | undefined;
  /** Read-only selected model of a mapped key; `undefined` when unmapped, rejects when unreadable. */
  selectedModel?(sessionKey: string, context: Context): Promise<GatewayModelSelection | undefined>;
  /**
   * The Tasks view (`tasks`): that thread's own workers and scheduled jobs, newest first and
   * bounded. Read-only; an unmapped thread lists nothing and creates nothing.
   */
  appTasks?(sessionKey: string, context: Context): Promise<AppTaskList>;
  /**
   * Cancel one task of that thread (`task.cancel`). A worker is aborted and a job removed through
   * the existing durable paths; a task that is not this thread's own reports `unknown` untouched.
   */
  appTaskCancel?(sessionKey: string, task: string, context: Context): Promise<AppTaskCancelResult>;
  /** Live operator console registry; the running adapter attaches its pairing host here. */
  appConsole?: AppConsoleRegistry;
  /**
   * Model-tool host registry for agent file delivery (`send`/`artifact`). The running adapter
   * attaches here; without a live host a mapped app chat still sees the tool but every call is
   * refused, because no channel can deliver it.
   */
  appActions?: AppActionRegistry;
  /**
   * Live inbound email admission host registry; attached by the running app adapter so the
   * authenticated IMAP poller can atomically open titled side-threads and admit messages.
   */
  appInboundEmail?: AppInboundEmailRegistry;
}

export interface AppConsoleRegistry {
  /** The running adapter attaches its live console; the returned function detaches it. */
  attach(console: AppConsole): () => void;
  console(): AppConsole | undefined;
}

export function createAppConsoleRegistry(): AppConsoleRegistry {
  const registry = createSingleHostRegistry<AppConsole>();
  return { attach: (host) => registry.attach(host), console: () => registry.current() };
}

/** Host process replacement for the `restart` control: the shared host restart controller. */
export type AppRestartHost = HostRestartController;

export type AppOptions = {
  /** Explicit loopback port from the strict `app` config block; tests may request an ephemeral 0. */
  readonly port: number;
  /** Absolute directory holding the built PWA, served as static files. */
  readonly staticRoot: string;
  readonly autoArchiveDays?: number;
  /** Agent display name sent in every hello reply; 1–40 printable characters. */
  readonly agentName?: string;
  /** Optional absolute directory holding custom avatar sprites and app icons. */
  readonly avatarDir?: string;
  /** Resolved Web Push configuration; absent leaves every push op `unsupported` and sends nothing. */
  readonly push?: AppPushOptions;
  /** Configured owner busy-mode, written onto each admitted input. */
  readonly followUpMode?: FollowUpMode;
  /** Host process replacement for the `restart` control; absent leaves it unoffered. */
  readonly restart?: AppRestartHost;
  /** Attachment opt-in, exactly the other channels' `media` block; absent means no uploads. */
  readonly media?: AppMediaOptions;
  /** Controlled clock for offline checks; absent keeps wall time. */
  readonly now?: () => number;
  /** Adapter scan cadence; tests may shorten it. Default 2s, bounds 50ms–60s. */
  readonly scanIntervalMs?: number;
  /** How long `POST /v1/ask` waits for its answer; tests may shorten it. Bounds 50ms–120s. */
  readonly askWaitMs?: number;
  /** Optional host/test hook with the bound port, fired once when the listener is serving. */
  readonly onListening?: (port: number) => void;
  /** Opt-in voice calls (docs/VOICE.md); absent keeps `/v1/voice` closing 4404. */
  readonly voice?: AppVoiceConfig;
  /** Offline checks only: the voice provider origin and the environment its key is read from. */
  readonly voiceProvider?: {
    readonly baseUrl: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly schedule?: VoiceSchedule;
  };
};

/** One durable event without its cursor, distributive over the union. */
type WithoutCursor<T> = T extends { cursor: number } ? Omit<T, "cursor"> : never;
type AppEventInput = WithoutCursor<AppDurableEvent> & { thread: string | AppThreadInfo };
/** A durable `message` as callers hand it over, before `appendMessage` sizes its frame. */
type AppMessageInput = Omit<Extract<AppEventInput, { event: "message" }>, "part">;

/** One `send` admission's result, whether it came from a device socket or a shortcut request. */
export type SendAdmission =
  | { readonly kind: "admitted"; readonly duplicate: boolean }
  | { readonly kind: "error"; readonly error: AppErrorCode }
  | { readonly kind: "stopped" };

/**
 * What the extracted app modules (devices, threads, actions) share with the running adapter: the
 * state document, its commits and the fan-out after a commit appended durable events.
 */
export interface AppCore {
  readonly gateway: AppGateway;
  readonly now: () => number;
  /** The adapter's live context. */
  readonly context: Context;
  readonly stateConversation: Conversation;
  /** The last committed copy of the app state document. */
  state(): AppChannelState;
  /** One commit of the app state document; the returned copy becomes `state()`. */
  mutateState(
    change: (doc: Draft<AppChannelState>, tx: Tx) => void | Promise<void>,
    commitContext?: Context,
  ): Promise<AppChannelState>;
  /** Push newly appended durable events to every streaming device and wake shortcut asks. */
  publish(): void;
  /** Content-free Web Push to subscribed devices without an open stream. */
  notifyPush(thread: string): void;
  /** True once the adapter is stopping or its context aborted. */
  stopped(): boolean;
}

/** One admitted app control: the shared record plus the inputs that were queued before it. */
export type AppControl = ControlRecord<string, string> & { readonly earlierKeys: Set<string> };

/** Resolve an app message, not an arbitrary entry ID, to a typed committed transcript entry. */
export async function appForkEntry(
  tx: Tx, state: AppChannelState, source: ConversationId, from: AppThreadOrigin,
): Promise<EntryId | undefined> {
  const { thread, messageId } = from;
  const userKey = messageId.startsWith("send:") ? messageId.slice(5) : undefined;
  let at: number | undefined;
  if (userKey !== undefined && APP_LIMITS.idPattern.test(userKey)) {
    const submission = await tx.submissionByRequest(source, requestIdFor(userKey));
    if (submission?.type === "input") at = submission.entry;
  } else {
    const anchor = state.answerAnchors?.[messageId];
    if (anchor?.thread === thread) at = anchor.at;
    else {
      const legacy = state.events.find((event) => event.event === "message" && event.role === "assistant" &&
        threadOf(event) === thread && event.id === messageId);
      if (legacy?.event === "message" && legacy.key !== undefined) {
        const submission = await tx.submissionByRequest(source, requestIdFor(legacy.key));
        if (submission?.type === "input" && submission.status === "done") at = submission.answer;
      }
    }
  }
  if (at === undefined || !Number.isSafeInteger(at) || at <= 0) return undefined;
  const raw = await tx.entry(at as EntryId);
  // Only a committed app user or assistant message can anchor a fork: bookkeeping entries and
  // display-only records never name model context.
  if (raw === undefined || raw.conversationId !== source) return undefined;
  const token = userKey === undefined ? AssistantEntry : UserEntry;
  if (!(await tx.entry(token, at as EntryId))?.model?.some((message) =>
    message.role === (userKey === undefined ? "assistant" : "user"))) return undefined;
  return raw.id;
}

// ── The durable event log ────────────────────────────────────────────────────

export function requestIdFor(key: string): string {
  return `app:send:${key}`;
}

/**
 * The client request id behind an app control key (`c:<id>`, or `c:<thread>:<id>` on a side thread),
 * when the key parses. `idPattern` ids cannot contain `:`, so the split is unambiguous. The
 * applied `model` push names it, so a client can confirm its own switch and nothing else.
 */
export function controlRequestId(record: { readonly key: string; readonly scope: string }): string | undefined {
  if (!record.key.startsWith("c:")) return undefined;
  const body = record.key.slice(2);
  return body.startsWith(`${record.scope}:`) ? body.slice(record.scope.length + 1) : body;
}

/** `send` key idempotency window: entries are pruned by age only, so the window is really seven days. */
export function pruneKeys<T extends { readonly atMs: number }>(keys: readonly T[], nowMs: number): T[] {
  return keys.filter((entry) => nowMs - entry.atMs < APP_LIMITS.sendKeyTtlMs);
}

/** Trim the durable event log: acknowledged events first, then the hard cap keeps the newest. */
export function pruneEvents(doc: Draft<AppChannelState>): void {
  let floor = doc.floor;
  const activeAcks = doc.devices
    .filter((device) => device.revokedAtMs === undefined)
    .map((device) => doc.acks[device.id] ?? 0);
  if (activeAcks.length > 0) floor = Math.max(floor, Math.min(...activeAcks));
  if (doc.events.length > APP_LIMITS.maxEvents) {
    const cut = doc.events[doc.events.length - APP_LIMITS.maxEvents]!;
    floor = Math.max(floor, cut.cursor - 1);
  }
  if (floor > doc.floor) {
    doc.floor = floor;
    doc.events = doc.events.filter((event) => event.cursor > floor);
  }
}

export function appendEvent(doc: Draft<AppChannelState>, event: AppEventInput): void {
  const cursor = doc.nextCursor;
  doc.nextCursor = cursor + 1;
  // An idle rollover is not activity: it must not delay the idle auto-archive.
  if (event.event === "message" || (event.event === "divider" && event.reason !== "idle")) {
    const info = doc.threads?.find((entry) => entry.id === event.thread);
    if (info !== undefined && info.lastAt < event.at) info.lastAt = event.at;
  }
  doc.events.push({ ...event, cursor });
  pruneEvents(doc);
}

/**
 * Bytes of one code point as `JSON.stringify` writes it inside a string literal: `"` and `\\` take
 * two, most control characters six, and a lone surrogate is escaped as `\uXXXX`. Counting the
 * escaped size is what keeps a split part's whole frame inside `frameBytes`.
 */
function escapedCodePointBytes(codePoint: number): number {
  if (codePoint === 0x22 || codePoint === 0x5c) return 2;
  if (codePoint < 0x20) {
    return codePoint === 0x08 || codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0c ||
      codePoint === 0x0d ? 2 : 6;
  }
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** Escaped bytes of a whole string, as the wire's JSON writes it. */
function escapedTextBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

/** The longest prefix of `text`, in whole code points, whose escaped bytes fit `budget`. */
function fittingPrefix(text: string, budget: number): number {
  let used = 0;
  let end = 0;
  while (end < text.length) {
    const codePoint = text.codePointAt(end)!;
    used += escapedCodePointBytes(codePoint);
    if (used > budget) break;
    end += codePoint > 0xffff ? 2 : 1;
  }
  return end;
}

/** `[truncated]` ends a message that needed more parts than the protocol allows. */
const MESSAGE_TRUNCATED = "\n\n[truncated]";
/** The widest `{i, n}` value the splitter can emit, as all nines of `maxMessageParts`'s width. */
const PART_MARKER_BOUND = Number("9".repeat(String(APP_LIMITS.maxMessageParts).length));

/** One message frame's exact size in bytes, in the shape `wireEvent` emits. */
function messageFrameBytes(
  event: AppMessageInput, cursor: number, part?: { i: number; n: number },
): number {
  return Buffer.byteLength(JSON.stringify({
    type: "event", ...event, thread: event.thread ?? APP_MAIN_THREAD, cursor,
    ...(part === undefined ? {} : { part }),
  }));
}

/**
 * Append one durable `message`, split into wire-sized parts when its frame would exceed the frame
 * limit (protocol v2, "Long messages"): same id, thread, role, at and key, one cursor per part,
 * `part: {i, n}`, and every part's frame inside the limit. Parts never cut a UTF-16 surrogate pair;
 * a text needing more than `maxMessageParts` keeps its leading parts and truncates the last, which
 * is marked and reported (APP.md, known bounds). Callers keep their `settled` after this call.
 */
export function appendMessage(doc: Draft<AppChannelState>, event: AppMessageInput): void {
  const first = doc.nextCursor;
  if (messageFrameBytes(event, first) <= APP_LIMITS.frameBytes) {
    appendEvent(doc, event);
    return;
  }
  // `n` is unknown until the text is split, so every budget assumes the widest `{i, n}`; the
  // cursor is exact per part because each append takes the next one.
  const budget = (index: number): number => APP_LIMITS.frameBytes - messageFrameBytes(
    { ...event, text: "" }, first + index, { i: PART_MARKER_BOUND, n: PART_MARKER_BOUND });
  const texts: string[] = [];
  let rest = event.text;
  while (rest !== "" && texts.length < APP_LIMITS.maxMessageParts) {
    // A budget below one code point is unreachable at the protocol's limits; still never cut a pair.
    const take = fittingPrefix(rest, budget(texts.length)) || (rest.codePointAt(0)! > 0xffff ? 2 : 1);
    texts.push(rest.slice(0, take));
    rest = rest.slice(take);
  }
  if (rest !== "") {
    const last = texts.length - 1;
    const room = Math.max(1, budget(last) - escapedTextBytes(MESSAGE_TRUNCATED));
    texts[last] = texts[last]!.slice(0, fittingPrefix(texts[last]! + rest, room)) + MESSAGE_TRUNCATED;
    console.warn(`App message ${event.id} exceeds ${APP_LIMITS.maxMessageParts} parts and was truncated.`);
  }
  texts.forEach((text, i) => {
    // A split message carries its attachments and its tool steps on the first part only
    // (protocol v2, Files and Activity).
    const { attachments, steps, omitted, ...rest } = event;
    appendEvent(doc, i === 0
      ? { ...event, text, part: { i, n: texts.length } }
      : { ...rest, text, part: { i, n: texts.length } });
  });
}

/** Message events carry stable ids, so a replayed or crashed append can be recognized exactly. */
export function rememberAnswer(doc: Draft<AppChannelState>, id: string, thread: string, at: number): void {
  if (doc.answerAnchors === undefined) doc.answerAnchors = { [id]: { thread, at } };
  else doc.answerAnchors[id] = { thread, at };
}

export function hasEventId(doc: Draft<AppChannelState>, id: string): boolean {
  return doc.events.some((event) => event.event === "message" && event.id === id);
}

type DurableMessageEvent = Extract<AppDurableEvent, { event: "message" }>;
type DurableReactionEvent = Extract<AppDurableEvent, { event: "reaction" }>;

/** The durable `message` a reaction may target: in this thread, and its first part when split. */
export function findDurableMessage(
  doc: AppChannelState, thread: string, id: string,
): DurableMessageEvent | undefined {
  return doc.events.find((event): event is DurableMessageEvent => event.event === "message" &&
    threadOf(event) === thread && event.id === id && (event.part === undefined || event.part.i === 0));
}

/** The thread's latest reaction event for one message; the log is ascending, so the last wins. */
export function latestReaction(
  doc: AppChannelState, thread: string, message: string,
): DurableReactionEvent | undefined {
  let found: DurableReactionEvent | undefined;
  for (const event of doc.events) {
    if (event.event === "reaction" && threadOf(event) === thread && event.message === message) found = event;
  }
  return found;
}

/**
 * Append this thread's missing `question` events and keep the marks they leave, in the caller's own
 * commit. Returns true when the app has new question state to replay.
 */
export function publishQuestionEvents(
  doc: Draft<AppChannelState>,
  questions: Draft<AskQuestionsDocument>,
  thread: string,
  nowMs: number,
): boolean {
  const byThread = doc.questionMarks ?? {};
  const reconciled = reconcileQuestionEvents(questions, doc.events, byThread[thread], thread, nowMs);
  // Only this thread's map is rebuilt: another thread's marks belong to its own question document.
  doc.questionMarks = { ...byThread, [thread]: reconciled.marks };
  for (const event of reconciled.events) appendEvent(doc, event);
  return reconciled.events.length > 0;
}

/** Keep the control log bounded: a terminal record stays only while its report is still queued. */
export function pruneAppControls(doc: Draft<AppChannelState>): void {
  const max = APP_LIMITS.maxUnresolvedControls;
  const queued = new Set(doc.pending.filter((item) => item.notice === true).map((item) => item.key));
  const reported = new Set(doc.reportedControls ?? []);
  let controls = pruneControls(doc.controls, (entry) => queued.has(entry.key) || reported.has(entry.key), max);
  // Keep at most `max` reported replay records total (oldest evicted first when not actively queued).
  const reportedEntries = controls.filter((entry) => (entry.status === "unconfirmed" || entry.status === "refused") &&
    reported.has(entry.key));
  if (reportedEntries.length > max) {
    let excess = reportedEntries.length - max;
    const dropped = new Set<string>();
    for (const entry of reportedEntries) {
      if (excess <= 0) break;
      if (queued.has(entry.key)) continue;
      dropped.add(entry.key);
      excess -= 1;
    }
    if (dropped.size > 0) controls = controls.filter((entry) => !dropped.has(entry.key));
  }
  doc.controls = controls;
  const present = new Set(controls.map((entry) => entry.key));
  const kept = [...reported].filter((key) => present.has(key));
  if (kept.length > max) kept.splice(0, kept.length - max);
  if (kept.length > 0) doc.reportedControls = kept;
  else delete doc.reportedControls;
}

/** Whether this thread has a control acknowledgement still pending append; later notices wait behind it. */
function heldAcknowledgement(doc: AppChannelState, thread: string): boolean {
  const controlKeys = new Set(doc.controls.map((entry) => entry.key));
  return doc.pending.some((item) => item.notice === true && threadOf(item) === thread &&
    (item.hold === true || controlKeys.has(item.key)));
}

/** Queue one host notice in the caller's commit; the sequence stamp makes its event id unique. */
export function queueNotice(
  doc: Draft<AppChannelState>, key: string, thread: string, text: string, nowMs: number, hold?: true,
  callHandback?: AppPendingInput["callHandback"],
): void {
  const noticeSeq = doc.nextNoticeSeq;
  doc.nextNoticeSeq = noticeSeq + 1;
  doc.pending.push({
    key, thread, text, admittedAtMs: nowMs, notice: true, noticeSeq, ...(hold ? { hold } : {}),
    ...(callHandback === undefined ? {} : { callHandback }),
  });
}

/**
 * Commit one control's `applied` status. Only the transition records its effects: a `restart` owes
 * the asking thread a live confirmation, and a `new` appends the one durable `divider` context
 * boundary. A record already applied changes nothing, so a repeated commit never adds a second
 * divider (a divider has no event id to recognise it by).
 */
export function commitControlApplied(
  doc: Draft<AppChannelState>,
  control: { readonly key: string; readonly thread: string; readonly command: string },
  at: string,
): void {
  const entry = doc.controls.find((item) => item.key === control.key);
  if (entry?.status === "applied") return;
  if (entry !== undefined) entry.status = "applied";
  // The host replaces the process only after this commit, so the owed confirmation is durable first.
  if (control.command === "restart" && entry !== undefined) {
    const owed = doc.restart ?? [];
    if (!owed.includes(control.thread)) doc.restart = [...owed, control.thread].slice(-APP_LIMITS.maxOpenThreads - 1);
  }
  pruneAppControls(doc);
  if (control.command === "new") appendEvent(doc, { event: "divider", thread: control.thread, at, reason: "new" });
}

const RESET_BUSY = "Reset refused: thread busy. /abort or retry /new when idle.";
const RESET_UNREPAIRED = "Reset refused: open questions could not be checked. Nothing changed; try again.";
const ARCHIVED_CONTROL_TEXT =
  "That command was not applied: its thread is archived. Restore the thread first.";

/** Bound one host notice; a shortened notice says so instead of dropping its tail silently. */
export function boundNotice(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n… (truncated)";
  let end = Math.max(0, limit - marker.length);
  if (end > 0 && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
  return `${text.slice(0, end)}${marker}`;
}

function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal === undefined || signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** Validate the adapter options before any listener, conversation or network call. */
export function validateOptions(options: AppOptions): void {
  if (typeof options.port !== "number" || !Number.isSafeInteger(options.port) ||
      options.port < 0 || options.port > 65_535) {
    throw new Error("App requires an explicit loopback port");
  }
  if (typeof options.staticRoot !== "string" || options.staticRoot.trim() === "") {
    throw new Error("App requires a staticRoot directory");
  }
  if (!options.staticRoot.startsWith("/")) {
    throw new Error("App staticRoot must be an absolute path");
  }
  if (options.autoArchiveDays !== undefined && (!Number.isSafeInteger(options.autoArchiveDays) || options.autoArchiveDays < 1)) {
    throw new Error("App autoArchiveDays must be an integer of at least 1");
  }
  if (options.scanIntervalMs !== undefined && (!Number.isSafeInteger(options.scanIntervalMs) ||
      options.scanIntervalMs < 50 || options.scanIntervalMs > 60_000)) {
    throw new Error("App scanIntervalMs must be an integer from 50 to 60000");
  }
  if (options.askWaitMs !== undefined && (!Number.isSafeInteger(options.askWaitMs) ||
      options.askWaitMs < 50 || options.askWaitMs > 120_000)) {
    throw new Error("App askWaitMs must be an integer from 50 to 120000");
  }
  if (options.agentName !== undefined && !validAppAgentName(options.agentName)) {
    throw new Error("App agentName must be 1 to 40 printable characters");
  }
  if (options.avatarDir !== undefined &&
      (typeof options.avatarDir !== "string" || options.avatarDir.trim() === "" || !options.avatarDir.startsWith("/"))) {
    throw new Error("App avatarDir must be an absolute path");
  }
  if (options.push !== undefined &&
      (!validVapidSubject(options.push.subject) || !validVapidPublicKey(options.push.publicKey) ||
       !validVapidPrivateKey(options.push.privateKey))) {
    throw new Error("App push configuration is not a valid VAPID key pair");
  }
}

// ── The adapter ──────────────────────────────────────────────────────────────

export async function runApp(gateway: AppGateway, options: AppOptions, context: Context): Promise<void> {
  validateOptions(options);
  const now = options.now ?? (() => Date.now());
  const scanIntervalMs = options.scanIntervalMs ?? SCHEDULED_SCAN_INTERVAL_MS;
  /** How long a shortcut waits for its turn before the endpoint answers `pending`. */
  const askWaitMs = options.askWaitMs ?? APP_LIMITS.askWaitMs;
  const archiveAfterMs = (options.autoArchiveDays ?? 14) * DAY_MS;
  const scope = withCancel(context);
  const adapterContext = scope.context;
  const cleanupContext = withoutAbortSignal(adapterContext);
  const signal = adapterContext.abortSignal;
  if (signal?.aborted) return;

  const stateConversation = await gateway.conversationFor(APP_STATE_SESSION_KEY, context);
  let state = await stateConversation.commit(async (tx) => {
    const doc = await tx.doc(AppState, stateConversation.id);
    if (doc.threads === undefined) {
      const activity = doc.events.flatMap((event) => "at" in event ? [event.at] : []).sort();
      const createdAt = activity[0] ?? new Date(doc.origin?.admittedAtMs ?? now()).toISOString();
      doc.threads = [{
        id: APP_MAIN_THREAD, title: "Main", archived: false, createdAt, lastAt: activity.at(-1) ?? createdAt,
      }];
    }
    return copyJson(doc) as unknown as AppChannelState;
  }, context);
  // Files share the state conversation's storage: an upload is durable before its id is answered,
  // and an admitted attachment reference commits in the same transaction as the echo and pending
  // input, so a refused id admits nothing. Without `media` the host reports itself unavailable.
  const files = createAppFiles({
    ...(options.media === undefined ? {} : { media: options.media }),
    conversation: stateConversation,
    context: adapterContext,
    now,
  });
  /** Set just before the listener opens; deliveries during recovery have no call to feed. */
  let voice: VoiceCalls | undefined;

  /** Per-thread submission order, shared by deliveries, control flushes and archive fences. */
  const order = new SubmissionOrderQueue<string>();
  /** Adapter work in flight that is neither a delivery nor a call handback; awaited on shutdown. */
  const active = new Set<Promise<void>>();
  const handbacks = new Set<Promise<void>>();
  let fatal: unknown;
  let stopping = false;
  const stopped = (): boolean => stopping || signal?.aborted === true;
  let recoveryComplete = false;
  let scheduledScanning = false;
  let scanTimer: ReturnType<typeof setInterval> | undefined;

  const mutateState = async (
    change: (doc: Draft<AppChannelState>, tx: Tx) => void | Promise<void>,
    commitContext: Context = adapterContext,
  ): Promise<AppChannelState> => {
    state = await stateConversation.commit(async (tx) => {
      const doc = await tx.doc(AppState, stateConversation.id);
      await change(doc, tx);
      return copyJson(doc) as unknown as AppChannelState;
    }, commitContext);
    return state;
  };

  // ── Web Push: content-free notifications to devices with no open stream ──

  const push: AppPushDispatcher | undefined = options.push === undefined ? undefined : createAppPushDispatcher({
    options: options.push,
    // Read at send time, so a coalesced follow-up carries the latest unread count.
    snapshot(deviceId, thread) {
      const device = state.devices.find((entry) => entry.id === deviceId && entry.revokedAtMs === undefined);
      const subscription = device?.pushSubscription;
      if (subscription === undefined) return undefined;
      const acked = state.acks[deviceId] ?? 0;
      let unread = 0;
      for (const event of state.events) {
        // A split message counts once (its first part), as v2.md's "first part only" says; one the
        // owner already read on another device is not unread here either.
        if (event.event === "message" && event.role !== "user" && event.cursor > acked && !(event.part?.i) &&
            event.cursor > (state.reads?.[threadOf(event)] ?? 0)) unread += 1;
      }
      return { subscription, payload: pushPayload(thread, unread) };
    },
    gone(deviceId, endpoint) {
      void mutateState((doc) => {
        const device = doc.devices.find((entry) => entry.id === deviceId);
        // A replacement subscription is not this dead one; only the failed endpoint is dropped.
        if (device?.pushSubscription?.endpoint === endpoint) delete device.pushSubscription;
      }).catch(() => undefined);
    },
  });

  /** One push per subscribed device without an open, hello'd stream; never message text. */
  const notifyPush = (thread: string): void => {
    if (push === undefined) return;
    for (const device of state.devices) {
      if (device.revokedAtMs !== undefined || device.pushSubscription === undefined) continue;
      // A device already streaming this thread needs no wake-up.
      if (commands.live(device.id)) continue;
      push.notify(device.id, thread);
    }
  };

  // ── The shared session, delivery loop and request path ────────────────────

  const core: AppCore = {
    gateway,
    now,
    context: adapterContext,
    stateConversation,
    state: () => state,
    mutateState,
    // The live streams own the fan-out: every commit that appends events publishes through them.
    publish: () => commands.publish(),
    notifyPush: (thread) => notifyPush(thread),
    stopped,
  };
  /**
   * What the extracted request-path modules share: the core above plus this adapter's options, file
   * surface, submission order, thread gates and the two fan-outs only the live streams can perform.
   */
  const session: AppSession = {
    ...core,
    options,
    files,
    cleanupContext,
    signal,
    order,
    gated: (thread) => controls.gated(thread),
    archiving: (thread) => threads.archiving(thread),
    ready: () => recoveryComplete,
    broadcast: (frame) => commands.broadcast(frame),
    broadcastStatus: (thread, stateValue) => commands.broadcastStatus(thread, stateValue),
    releaseWithheld: (thread) => releaseWithheld(thread),
  };
  const delivery: AppDelivery = createAppDelivery(session);
  const devices = createAppDevices({
    core,
    askWaitMs,
    admitSend: (deviceId, frame) => commands.admitSend(deviceId, frame),
    closeDevice(deviceId) {
      commands.closeDevice(deviceId);
      voice?.closeDevice(deviceId);
    },
  });
  const threads = createAppThreads({
    core,
    archiveAfterMs,
    gated: (thread) => controls.gated(thread),
    submitInOrder: (thread, work) => order.submitInOrder(thread, work),
    drain: () => delivery.drain(),
    pushModelEvents: (list) => commands.pushModelEvents(list),
  });

  // ── Controls ──────────────────────────────────────────────────────────────

  /**
   * Queue one ordinary notice per recorded restart thread: the live confirmation in a replacement
   * process, or the host-refusal report in the process that stayed up. Threads that do not fit stay owed.
   */
  const admitRestartNotices = (doc: Draft<AppChannelState>, text: string): void => {
    const remaining = admitOwedRestartNotices(doc.restart ?? [], (thread) => {
      if (doc.pending.length >= APP_LIMITS.maxPending) return false;
      queueNotice(doc, `restart:${doc.nextNoticeSeq}`, thread, text, now());
      return true;
    }, (thread) => openThread(doc, thread));
    if (remaining.length > 0) doc.restart = remaining;
    else delete doc.restart;
  };

  /** The one host restart controller of this adapter lifetime; deferred end notices are emitted once. */
  const restartRequester = createRestartRequester(options.restart, {
    label: "App",
    onClearOwed() {
      void mutateState((doc) => { delete doc.restart; }, cleanupContext).catch(() => undefined);
    },
    onDeferredNotice(text) {
      void mutateState((doc) => admitRestartNotices(doc, text), cleanupContext).then(() => {
        if (!stopped()) delivery.drain();
      }).catch(() => undefined);
    },
  });

  /** Rewrite (bounded) and release a still-queued acknowledgement; whether it was still queued. */
  const releaseAck = (doc: Draft<AppChannelState>, key: string, text: string | undefined, limit: number): boolean => {
    const notice = doc.pending.find((item) => item.notice === true && item.key === key);
    if (notice === undefined) return false;
    if (text !== undefined) notice.text = boundNotice(text, limit);
    delete notice.hold;
    return true;
  };

  /** A final outcome after its acknowledgement was already delivered: one fresh notice, if it fits. */
  const queueLate = (doc: Draft<AppChannelState>, record: AppControl, text: string): void => {
    if (doc.pending.some((item) => item.key === record.key)) return;
    if (doc.pending.length >= APP_LIMITS.maxPending) {
      // Even if the late notice cannot fit in the queue, retain the control in reportedControls
      // so pruning cannot delete an unconfirmed /restart record and allow replay to re-run it.
      const existing = doc.reportedControls ?? [];
      if (!existing.includes(record.key)) doc.reportedControls = [...existing, record.key];
      return;
    }
    queueNotice(doc, record.key, record.scope, boundNotice(text, MAX_LATE_CONTROL_CHARS), now());
  };

  /** The shared coordinator's durable commits, each one commit of the app state document. */
  const ledger = createChannelControlLedger<string, string, AppChannelState, AppControl>({
    readState: () => state,
    mutateState: (mutate, commitContext) => mutateState(mutate, commitContext),
    adapterContext,
    findEntry: (doc, key) => doc.controls.find((entry) => entry.key === key),
    countUnresolved: (doc) => {
      // A delivered interruption report resolved its record for the owner; it is kept only for replay.
      const reported = new Set(doc.reportedControls ?? []);
      return doc.controls.filter((entry) => entry.status === "admitted" ||
        (entry.status === "unconfirmed" && !reported.has(entry.key))).length;
    },
    onAdmit(doc, record, ackText) {
      // The owner inputs already queued in this thread are placed before the control's effect.
      for (const item of doc.pending) {
        if (item.notice !== true && threadOf(item) === record.scope) record.earlierKeys.add(item.key);
      }
      if (!doc.controls.some((entry) => entry.key === record.key)) {
        doc.controls = [...doc.controls, {
          key: record.key, thread: record.scope, command: record.command,
          ...(record.option === undefined ? {} : { option: record.option }), status: "admitted",
        }];
      }
      if (!doc.pending.some((entry) => entry.key === record.key)) {
        if (doc.pending.length >= APP_LIMITS.maxPending) throw new Error(QUEUE_FULL);
        queueNotice(doc, record.key, record.scope, ackText, now(), true);
      }
    },
    onApplied(doc, record) {
      commitControlApplied(doc, { key: record.key, thread: record.scope, command: record.command },
        new Date(now()).toISOString());
    },
    onSettleNotice(doc, key, text, lateRecord) {
      // The helper bounded `text` already; a released acknowledgement keeps that wording, and a late
      // outcome whose acknowledgement is gone becomes one fresh notice instead.
      const limit = lateRecord === undefined ? MAX_NOTICE_CHARS : MAX_LATE_CONTROL_CHARS;
      if (releaseAck(doc, key, text, limit)) return;
      if (lateRecord !== undefined && text !== undefined) queueLate(doc, lateRecord, text);
    },
    onPrune: pruneAppControls,
    onRefuse: (record, text) => delivery.admitNotice(record.scope, record.key, text),
    maxNoticeChars: MAX_NOTICE_CHARS,
    maxLateControlChars: MAX_LATE_CONTROL_CHARS,
  });

  /** The applied commit may append the `new` divider, so it is published as it lands. */
  const appLedger: ControlLedger<string, string, AppControl> = {
    ...ledger,
    async markApplied(record) {
      await ledger.markApplied(record);
      commands.publish();
    },
  };

  const controls = createControlCoordinator<string, string, AppControl, AppPendingInput>({
    ledger: appLedger,
    order,
    flush: {
      inputs: (record) => state.pending.filter((item) => record.earlierKeys.has(item.key)),
      async prepareInput(earlier, record) {
        // Withdrawn or delivered meanwhile, or the thread is closing: nothing to place.
        if (!state.pending.some((item) => item.key === earlier.key) ||
            threads.archiving(record.scope) || !openThread(state, record.scope)) return undefined;
        // Already admitted natively (a live turn stays pending until it settles): it is placed, so it
        // is neither prepared again (no second download or transcription) nor resubmitted.
        const conversation = await gateway.conversationFor(sessionForThread(record.scope), adapterContext);
        const placed = await conversation.commit((tx) =>
          tx.submissionByRequest(conversation.id, requestIdFor(earlier.key)), adapterContext);
        if (placed !== undefined) return undefined;
        // The same full content a normal delivery submits: text plus every stored attachment.
        return files.prepare(earlier.attachments, earlier.text, signal);
      },
      async submit(earlier, content, record) {
        await submitFlushedOwnerInput({
          // The app's own host surface, minus the narrower `harness` a shared path never reads.
          gateway: gateway as Omit<AppGateway, "harness">,
          context: adapterContext,
          sessionKey: sessionForThread(record.scope),
          content,
          requestId: requestIdFor(earlier.key),
          key: earlier.key,
          earlySubmissions: delivery.earlySubmissions,
          resolveWhenBusy: (conversation) => delivery.submissionMode(conversation, earlier),
        });
      },
    },
    async execute(record) {
      // An archived or archiving thread never receives a control effect, even one admitted while it
      // was open: manual archive is refused while a control is pending, so this fails closed.
      if (threads.archiving(record.scope) || !openThread(state, record.scope)) {
        return { kind: "refused", text: ARCHIVED_CONTROL_TEXT };
      }
      if (record.command === "new") return applyNewSession(record.scope);
      const outcome = await executeChannelControl(gateway, {
        command: record.command,
        sessionKey: sessionForThread(record.scope),
        ...(record.option === undefined ? {} : { option: record.option }),
      }, adapterContext, { scope: "thread" });
      if (outcome.kind === "applied" && record.command === "model") {
        await commands.pushModelEvents([record.scope], record.option, controlRequestId(record));
      }
      return outcome;
    },
    requestRestart: (acknowledge) => restartRequester.request(acknowledge),
    onFatal(error) {
      fatal ??= error;
      scope.cancel(error instanceof Error ? error : new Error("App control command failed"));
    },
    drain: () => delivery.drain(),
    active: () => !stopped(),
    maxUnresolved: APP_LIMITS.maxUnresolvedControls,
  });

  const commands = createAppCommands({
    session,
    delivery,
    threads,
    devices,
    controls,
    restartRefusal: () => restartRequester.admissionRefusal(),
    cancelRestart: () => restartRequester.cancel(),
  });

  /**
   * `new`: the shared native (or host-paired) reset, plus this channel's question repair. A context
   * boundary retires questions the new context can no longer answer, so a delivery mark lost in a
   * crash is repaired in the right order: before a host reset (which cancels pending questions in
   * its own commit; a failed repair refuses the reset), or in the cancel commit after a plain one.
   */
  async function applyNewSession(thread: string): Promise<ControlOutcome> {
    const sessionKey = sessionForThread(thread);
    const paired = gateway.resetSession !== undefined;
    if (paired && gateway.askSurfaces !== undefined) {
      const repaired = await reconcileThreadQuestions(thread).then(() => true, (error: unknown) => {
        if (!signal?.aborted) journalEvent("app.question.reconcile_failed", {}, error);
        return false;
      });
      if (!repaired) return { kind: "refused", text: RESET_UNREPAIRED };
    }
    const outcome = await executeNewSession(gateway, sessionKey, adapterContext, { busyText: RESET_BUSY });
    if (outcome.kind !== "applied" || gateway.askSurfaces === undefined) return outcome;
    if (paired) {
      // Publishing the host-cancelled questions' final state is not part of the reset's contract,
      // so it never turns an applied reset into a failure.
      await reconcileThreadQuestions(thread).catch((error: unknown) => {
        if (!signal?.aborted) journalEvent("app.question.reconcile_failed", {}, error);
      });
      return outcome;
    }
    const conversation = await gateway.conversationFor(sessionKey, adapterContext);
    let changed = false;
    await mutateState(async (doc, tx) => {
      const questions = await tx.doc(AskQuestionsDoc, conversation.id);
      changed = publishQuestionEvents(doc, questions, thread, now());
      cancelPendingQuestions(questions);
      changed = publishQuestionEvents(doc, questions, thread, now()) || changed;
    });
    if (changed) commands.publish();
    return outcome;
  }

  // ── Scheduled results and interruption notices ────────────────────────────

  const threadForSession = (sessionKey: string): string | undefined => {
    if (sessionKey === APP_CHAT_SESSION_KEY) return APP_MAIN_THREAD;
    const prefix = `${APP_CHAT_SESSION_KEY}:`;
    if (!sessionKey.startsWith(prefix)) return undefined;
    const thread = sessionKey.slice(prefix.length);
    return thread !== APP_MAIN_THREAD && threadInfo(state, thread) !== undefined ? thread : undefined;
  };
  const hasOrigin = (thread: string): boolean =>
    (thread === APP_MAIN_THREAD ? state.origin : state.sideOrigins?.[thread]) !== undefined;

  /**
   * Publish this thread's question changes the app has not seen yet. The read is where expiry and a
   * crashed delivery settle, so nothing here runs on a timer; the append and the record change share
   * one commit and the durable log (not a live socket) is what the app replays.
   */
  const reconcileThreadQuestions = async (thread: string): Promise<void> => {
    const conversation = await gateway.conversationFor(sessionForThread(thread), adapterContext);
    let changed = false;
    await mutateState(async (doc, tx) => {
      changed = publishQuestionEvents(
        doc, await tx.doc(AskQuestionsDoc, conversation.id), thread, now());
    });
    if (changed) commands.publish();
  };

  /**
   * The archived-origin room check, read at most once per scan this adapter requests and only when
   * an archived origin has a result waiting: `undefined` means not read yet.
   */
  let snapshotBlocked: boolean | undefined;

  /**
   * The host's durable outbox, drained with the shared bookkeeping (validation, quarantine, the
   * origin hold and bounded concurrency). The app's own send is the event-log append: restoring an
   * archived origin, appending the message and settling the record share one outbox commit, so a
   * stale scan can never append again, even after the original event was trimmed. There is no
   * write-ahead send intent, so nothing here can be left `sending` or `unknown`.
   */
  const outboxDrainer = createOutboxDrainer<string>({
    outbox: gateway.cronOutbox,
    context: adapterContext,
    cleanupContext,
    label: "App",
    maxActive: MAX_SCHEDULED_ACTIVE,
    now,
    active: () => !stopped(),
    decodeSession: threadForSession,
    // Authorization is this channel's own durable admission evidence, never the session string alone.
    authorizeOrigin: (thread) => hasOrigin(thread)
      ? { status: "deliver" }
      : { status: "withheld", reason: "app chat has no durable admission evidence" },
    async admitDispatch(_sessionKey, thread, record) {
      // A capacity-blocked archived origin consumes no dispatch slot — neither for the open-thread
      // cap nor for the snapshot cap: its result waits in the outbox until room exists, and every
      // other thread (main included) keeps flowing.
      // A host interruption notice waits behind a held control acknowledgement in its thread.
      if (isTurnInterruptionNotice(record)) return !heldAcknowledgement(state, thread);
      if (threadInfo(state, thread)?.archived !== true) return true;
      if (!canOpenSideThread(state)) return false;
      if (snapshotBlocked === undefined) {
        const room = gateway.appSnapshotRoom;
        snapshotBlocked = room === undefined ? false
          : !(await stateConversation.commit((tx) => room(tx), adapterContext).catch(() => true));
      }
      return !snapshotBlocked;
    },
    observe: (_sessionKey, _thread, record, run) =>
      observeOperation("gateway.app.scheduled_delivery", { "delivery.id": record.id }, run),
    deliverRecord: (sessionKey, thread, record) => deliverScheduled(sessionKey, thread, record),
  });

  async function deliverScheduled(sessionKey: string, thread: string, record: CronDeliveryRecord): Promise<"kept"> {
    const outbox = gateway.cronOutbox!;
    const id = thread === APP_MAIN_THREAD ? `outbox:${record.id}` : `outbox:${thread}:${record.id}`;
    let restored = false;
    let appended = false;
    await outbox.update(sessionKey, record.id, async (entry, tx) => {
      // Still pending and still this origin; an archive in flight keeps it for the next scan.
      if (entry.status !== "pending" || entry.sessionKey !== sessionKey || threads.archiving(thread)) return;
      const doc = await tx.doc(AppState, stateConversation.id);
      const info = threadInfo(doc, thread);
      if (info === undefined) return;
      const interruption = isTurnInterruptionNotice(entry);
      // Rechecked in the commit: the notice is left pending for the next scan while a held
      // acknowledgement in this thread is still waiting for its control.
      if (interruption && heldAcknowledgement(doc, thread)) return;
      if (!hasEventId(doc, id)) {
        if (!interruption && info.archived) {
          if (!canOpenSideThread(doc) || await gateway.appSnapshotRoom?.(tx) === false) return;
          setArchived(doc, info, new Date(now()).toISOString());
          restored = true;
        }
        if (entry.appAnswerEntry !== undefined) rememberAnswer(doc, id, thread, entry.appAnswerEntry);
        appendMessage(doc, {
          event: "message", id, thread, role: interruption ? "notice" : "assistant",
          text: entry.text, at: new Date(now()).toISOString(),
        });
        appended = true;
      }
      entry.status = "delivered";
      entry.settledAt = now();
      delete entry.error;
    }, cleanupContext);
    await mutateState(() => undefined);
    commands.publish();
    if (appended) notifyPush(thread);
    if (restored) await gateway.reserveAppThread?.(thread, adapterContext);
    // The record was settled (or left pending) in the commit above.
    return "kept";
  }

  /** Discard unreferenced uploads past their TTL; a failed pass is retried by the next scan. */
  const pruneUploads = async (): Promise<void> => {
    if (!files.available) return;
    await files.prune(now());
  };

  const requestScheduledScan = (): void => {
    if (scheduledScanning || stopped()) return;
    scheduledScanning = true;
    snapshotBlocked = undefined;
    const task = threads.scanIdle().catch((error: unknown) => {
      if (!signal?.aborted) journalEvent("app.auto_archive.failed", {}, error);
    }).then(() => outboxDrainer.scan()).catch(() => undefined).finally(() => {
      scheduledScanning = false;
      active.delete(task);
    });
    active.add(task);
  };

  /** A fresh authenticated admission restores the origin evidence, releasing withheld results. */
  const releaseWithheld = async (thread: string): Promise<void> => {
    if (stopped() || !hasOrigin(thread)) return;
    await outboxDrainer.releaseWithheld(sessionForThread(thread));
  };

  // ── Recovery on open ───────────────────────────────────────────────────────

  // A control recorded but never confirmed may or may not have taken effect: report once, never replay.
  if (state.controls.some((entry) => entry.status === "admitted") || state.pending.some((item) => item.hold === true)) {
    let interrupted = 0;
    await mutateState((doc) => {
      interrupted = recoverInterruptedControls(doc.controls, doc.pending, {
        controlKey: (entry) => entry.key,
        noticeKey: (item) => item.key,
        report(entry, text) {
          if (doc.pending.length >= APP_LIMITS.maxPending) return false;
          queueNotice(doc, entry.key, threadOf(entry), text, now());
          return true;
        },
      });
    }, adapterContext);
    if (interrupted > 0) {
      console.warn(`App ${interrupted} control command(s) were interrupted; their effect is unconfirmed.`);
    }
  }

  // A restart this store recorded was requested by the process this one replaced: confirm it is live
  // in every thread that asked, through the same durable notice queue every other notice uses.
  if (state.restart !== undefined && state.restart.length > 0) {
    await mutateState((doc) => admitRestartNotices(doc, RESTART_LIVE), adapterContext);
  }

  const actionHost = createAppActionHost({
    core, files, workspace: options.media?.workspace, threadForSession,
  });

  type ObservedCallFeed = ReturnType<typeof createCallFeed> & { detach(): void };
  const callFeeds = new Map<string, ObservedCallFeed>();

  /** Snapshot an idle call's proven excerpts, without absorbing sends made after hang-up. */
  const readCallTranscript = async (
    call: VoiceHangup, source: string, feed: ReturnType<typeof createCallFeed>, ctx: Context,
  ): Promise<string | undefined> => {
    const conversation = await gateway.conversationFor(sessionForThread(call.thread), ctx);
    while (!ctx.abortSignal?.aborted) {
      const sample = await conversation.commit(async (tx) => {
        const doc = await tx.doc(AppState, stateConversation.id);
        if (doc.pending.some((item) => item.notice !== true && threadOf(item) === call.thread) ||
            (await tx.doc(LiveDoc, conversation.id)).run !== undefined ||
            (await tx.doc(InboxDoc, conversation.id)).items.length > 0) return { kind: "busy" } as const;
        const excerpts = feed.transcript();
        return { kind: "ready", text: !openThread(doc, source) || threads.archiving(source) || excerpts === undefined
          ? undefined : callTranscript(excerpts) } as const;
      }, ctx);
      if (sample.kind === "ready") return sample.text;
      // A final utterance may not have been submitted yet. An owner question or held send is bounded
      // by the same deadline as the recap completion.
      if (feed.transcript() === undefined || !openThread(state, source) || threads.archiving(source)) return undefined;
      await delay(250, undefined, { signal: ctx.abortSignal, ref: false });
    }
    return undefined;
  };

  const handBackCall = async (call: VoiceHangup, feed: ObservedCallFeed | undefined): Promise<void> => {
    const info = threadInfo(state, call.thread);
    const source = info?.origin?.thread;
    const preset = options.voice?.summaryPreset;
    let summary: string | undefined;
    const work = withCancel(adapterContext);
    const cutoff = aborted(work.context.abortSignal).then(() => undefined);
    const timer = setTimeout(() => work.cancel(new DOMException("Voice handback timed out", "TimeoutError")), CALL_SUMMARY_TIMEOUT_MS);
    timer.unref?.();
    try {
      if (stopped()) return;
      const admitted = await Promise.race([call.admitted, cutoff]);
      if (!(admitted ?? call.alreadyAdmitted) || stopped()) return;
      if (info === undefined || source === undefined || !openThread(state, source) || threads.archiving(source)) {
        journalEvent("app.voice.handback_skipped", { reason: source === undefined ? "no_origin" : "source_closed" });
        return;
      }
      const summarize = gateway.summarizeVoiceCall?.bind(gateway);
      if (preset !== undefined && summarize !== undefined && feed !== undefined && !work.context.abortSignal?.aborted) {
        try {
          summary = await Promise.race([
            (async () => {
              const transcript = await readCallTranscript(call, source, feed, work.context);
              feed.detach(); // the scope is frozen; no need to watch while the provider runs
              if (transcript === undefined || work.context.abortSignal?.aborted) return undefined;
              return summarize(transcript, work.context);
            })(),
            cutoff,
          ]);
        } catch {
          // A provider/read failure only changes the receipt. Never journal the payload or retry.
        }
      }
    } finally {
      feed?.detach();
      clearTimeout(timer);
      work.cancel();
    }
    if (stopped()) return;
    const minutes = Math.floor(call.durationMs / 60_000);
    const duration = minutes < 1 ? "under 1 min" : `${minutes} min`;
    const prefix = `📞 Call in “${info.title}” (${duration}): `;
    const recap = summary?.trim();
    const bounded = recap ? boundNotice(recap, MAX_NOTICE_CHARS - prefix.length) : undefined;
    const text = bounded === undefined
      ? `📞 Call ended in “${info.title}” (${duration}); ${preset === undefined ? "see the call thread" : "summary unavailable"}.`
      : prefix + bounded;
    const key = `voice-handback:${call.id}`;
    let sourceClosed = false;
    await mutateState((doc) => {
      if (stopped()) return;
      if (!openThread(doc, source) || threads.archiving(source)) {
        sourceClosed = true;
        return;
      }
      if (doc.pending.some((item) => item.key === key) ||
          doc.events.some((event) => event.event === "message" && event.id.startsWith(`notice:${key}#`))) return;
      if (doc.pending.length >= APP_LIMITS.maxPending) throw new Error(QUEUE_FULL);
      queueNotice(doc, key, source, text, now(), undefined, {
        title: info.title, ...(bounded === undefined ? {} : { summary: bounded }),
      });
    });
    if (sourceClosed) journalEvent("app.voice.handback_skipped", { reason: "source_closed" });
    else delivery.drain();
  };

  voice = options.voice === undefined ? undefined : createVoiceCalls({
    config: options.voice,
    ...(options.voiceProvider === undefined ? {} : {
      baseUrl: options.voiceProvider.baseUrl,
      env: options.voiceProvider.env,
      ...(options.voiceProvider.schedule === undefined ? {} : { schedule: options.voiceProvider.schedule }),
    }),
    host: {
      threadOpen: (thread) => openThread(state, thread) && !threads.archiving(thread),
      async watermark(thread, id, callSignal) {
        const harness = gateway.harness;
        if (harness?.observeCommits === undefined) throw new Error("Voice requires native commit provenance");
        const conversation = await gateway.conversationFor(sessionForThread(thread), adapterContext);
        return conversation.commit(async (tx) => {
          const doc = await tx.doc(AppState, stateConversation.id);
          const live = copyJson(await tx.doc(LiveDoc, conversation.id)) as LiveState;
          const watermark = await tx.latestEntryId(conversation.id) ?? -1;
          const placed = [];
          if (live.run?.inputs.length) {
            for (const item of doc.pending) {
              if (item.notice === true || threadOf(item) !== thread) continue;
              const record = await tx.submissionByRequest(conversation.id, requestIdFor(item.key));
              if (record?.type === "input" && record.status === "placed" && live.run.inputs.includes(record.id)) {
                placed.push(record.id);
              }
            }
          }
          callSignal.throwIfAborted();
          const feed = createCallFeed({
            thread, conversationId: conversation.id, stateId: stateConversation.id, appStateKind: AppState.definition.kind,
            doc, live, watermark, placed, requestIdFor,
            recap: options.voice?.summaryPreset !== undefined && threadInfo(doc, thread)?.origin !== undefined,
            calls: () => callSignal.aborted ? undefined : voice,
          });
          // Attach on the Session line, with the same baseline as the watermark and the placed
          // owner inputs. No cursor log, delivery watch or settlement promise has to keep up.
          const observation = harness.observeCommits!({ advance: feed.advance, end: feed.invalidate });
          callFeeds.set(id, { ...feed, detach: () => observation.detach() });
          return watermark;
        }, adapterContext);
      },
      finished(id) {
        callFeeds.get(id)?.detach();
        callFeeds.delete(id);
      },
      // Exactly a device `send`: same admission, bounds, echo, idempotency key and question claim.
      admit: async (utterance) => {
        const result = await commands.admitSend(utterance.deviceId, {
          thread: utterance.thread, key: utterance.key, text: utterance.text,
        }, { interrupted: utterance.interrupted });
        return result.kind === "admitted" && !result.duplicate;
      },
      hangup(call) {
        const feed = callFeeds.get(call.id);
        // Keep only bounded recap work past a peer hang-up. All other call ends detach immediately.
        const retained = options.voice?.summaryPreset !== undefined && handbacks.size < 8 ? feed : undefined;
        if (retained !== undefined) {
          retained.seal(call.pendingKeys);
          callFeeds.delete(call.id);
        }
        const job = handBackCall(call, retained).catch((error: unknown) => {
          if (!stopped()) journalEvent("app.voice.handback_skipped", {
            reason: error instanceof Error && error.message === QUEUE_FULL ? "queue_full" : "failed",
          });
        }).finally(() => { handbacks.delete(job); });
        handbacks.add(job);
      },
    },
  });
  const voiceCalls = voice;

  // The listener opens only after recovery, so no socket can observe pre-recovery state.
  const listener = await startAppListener({
    port: options.port,
    staticRoot: options.staticRoot,
    ...(options.avatarDir === undefined ? {} : { avatarDir: options.avatarDir }),
    host: {
      pairRedeem: (code, label) => devices.pairRedeem(code, label),
      authenticate: (token) => devices.authenticate(token),
      onSocket: (session, hooks) => commands.onSocket(session, hooks),
      ...(voiceCalls === undefined ? {} : { onVoiceSocket: (socket, hooks) => voiceCalls.onSocket(socket, hooks) }),
      upload: (device, request) => files.upload({ deviceId: device.deviceId, ...request }),
      // A shortcut token is its own credential class: only `POST /v1/ask` resolves it.
      ask: (token, request, requestSignal) => devices.ask(token, request, requestSignal),
      // Any paired device may fetch a file once a durable message references it; nothing else.
      download: async (_device, id) => {
        const file = await files.download(id);
        return file === undefined
          ? undefined
          : {
              absolutePath: file.absolutePath, bytes: file.bytes, mimeType: file.mimeType,
              name: file.name, kind: file.kind, ...(file.preview === undefined ? {} : { preview: file.preview }),
            };
      },
    },
    // A listener that dies takes the channel with it: the supervisor reports gateway.app and the
    // host shuts down, instead of a half-open listener nobody is serving.
    onError: (error) => {
      if (stopping || signal?.aborted) return;
      fatal ??= error instanceof Error ? error : new Error("App listener failed", { cause: error });
      scope.cancel(fatal as Error);
    },
  });
  // Questions admitted before this process started, or whose delivery mark did not survive a
  // crash, are projected once here. Only a thread with durable admission evidence can have asked.
  if (gateway.askSurfaces !== undefined) {
    for (const thread of [APP_MAIN_THREAD, ...(state.threads ?? [])
      .filter((entry) => entry.id !== APP_MAIN_THREAD && !entry.archived).map((entry) => entry.id)]) {
      if (!hasOrigin(thread)) continue;
      // A question projection must never keep the channel from serving other work.
      await reconcileThreadQuestions(thread).catch((error: unknown) => {
        if (!signal?.aborted) journalEvent("app.question.reconcile_failed", {}, error);
      });
    }
  }
  const detachConsole = gateway.appConsole?.attach(devices.console);
  const detachActions = gateway.appActions?.attach(actionHost);
  class InboundEmailDuplicateError extends Error {
    constructor(readonly thread: string) {
      super("inbound-email-duplicate");
    }
  }
  class InboundEmailCapacityError extends Error {
    constructor() {
      super("inbound-email-capacity");
    }
  }
  const inboundEmailHost: AppInboundEmailHost = {
    async admitInboundEmail(request: InboundEmailRequest): Promise<InboundEmailAdmission> {
      if (stopping || signal?.aborted) return { status: "stopped" };
      const existing = state.createKeys?.find((entry) => entry.key === request.dedupeKey);
      if (existing !== undefined) {
        return { status: "admitted", thread: existing.thread, duplicate: true };
      }
      let thread: string;
      do { thread = `t_${randomBytes(18).toString("base64url")}`; } while (threadInfo(state, thread) !== undefined);
      const rawTitle = request.subject.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ");
      const candidateTitle = sanitizeEmailSubject(rawTitle, APP_LIMITS.threadTitleChars);
      const title = candidateTitle !== undefined && validThreadTitle(candidateTitle) ? candidateTitle : "Email";
      const atMs = request.atMs;
      const at = new Date(atMs).toISOString();
      const emailInbound = request.ownerNote === undefined ? {} : { ownerNote: request.ownerNote };
      const register = (doc: Draft<AppChannelState>): void => {
        const prior = doc.createKeys?.find((entry) => entry.key === request.dedupeKey);
        if (prior !== undefined) {
          // Throw to roll back `createAppThread` so no orphan conversation is created or mapped.
          throw new InboundEmailDuplicateError(prior.thread);
        }
        if (!canOpenSideThread(doc) || doc.pending.length >= APP_LIMITS.maxPending) {
          throw new InboundEmailCapacityError();
        }
        const info: AppThreadInfo = {
          id: thread,
          title,
          archived: false,
          createdAt: at,
          lastAt: at,
          badge: { emoji: "📧", verb: "Read" },
        };
        doc.threads!.push(info);
        doc.createKeys = pruneKeys([...(doc.createKeys ?? []), { key: request.dedupeKey, atMs, thread }], atMs);
        doc.sendKeys = pruneKeys([...doc.sendKeys, { key: request.dedupeKey, atMs }], atMs);
        appendEvent(doc, { event: "thread", thread: { ...info } });
        appendMessage(doc, {
          event: "message",
          thread,
          id: `send:${request.dedupeKey}`,
          role: "user",
          text: request.text,
          at,
          key: request.dedupeKey,
        });
        doc.pending.push({
          key: request.dedupeKey,
          thread,
          text: request.text,
          admittedAtMs: atMs,
          emailInbound,
        });
        if (doc.sideOrigins === undefined) doc.sideOrigins = { [thread]: { admittedAtMs: atMs } };
        else doc.sideOrigins[thread] = { admittedAtMs: atMs };
      };
      try {
        if (gateway.createAppThread === undefined) {
          await mutateState(register);
        } else {
          await gateway.createAppThread(stateConversation.id, thread, register, adapterContext);
          await mutateState(() => undefined);
        }
      } catch (error) {
        if (error instanceof InboundEmailDuplicateError) {
          await mutateState(() => undefined).catch(() => undefined);
          return { status: "admitted", thread: error.thread, duplicate: true };
        }
        if (error instanceof InboundEmailCapacityError || error instanceof AppThreadCapacityError) {
          // Refresh state to distinguish a racing duplicate at capacity from genuine capacity exhaustion.
          await mutateState(() => undefined).catch(() => undefined);
          const raced = state.createKeys?.find((entry) => entry.key === request.dedupeKey);
          if (raced !== undefined) {
            return { status: "admitted", thread: raced.thread, duplicate: true };
          }
          return { status: "capacity" };
        }
        if (stopping || signal?.aborted) return { status: "stopped" };
        throw error;
      }
      commands.publish();
      void commands.pushModelEvents([thread]);
      delivery.drain();
      return { status: "admitted", thread, duplicate: false };
    },
  };
  const detachInboundEmail = gateway.appInboundEmail?.attach(inboundEmailHost);
  // A question is delivered by appending its `open` event: this log is the channel's delivery path,
  // so the append is definite and needs none of Telegram's external-send fencing. Only a mapped,
  // open thread is owned; an archived thread has no surface, and the tool then admits nothing.
  const detachAskSurface = gateway.askSurfaces?.attach({
    supportsInlineApproval: true,
    owns(sessionKey) {
      const target = threadForSession(sessionKey);
      return target !== undefined && openThread(state, target);
    },
    async deliverQuestion(sessionKey, question) {
      const target = threadForSession(sessionKey);
      if (target === undefined || !openThread(state, target)) {
        throw new Error("the app thread is not open");
      }
      await mutateState((doc) => {
        if (!openThread(doc, target)) throw new Error("the app thread is not open");
        const event = openQuestionEvent(target, question);
        appendEvent(doc, event);
        // Recorded now so the append stays known even after retention trims this event.
        const byThread = doc.questionMarks ?? {};
        doc.questionMarks = {
          ...byThread,
          [target]: { ...(byThread[target] ?? {}), [event.id]: questionMarkOf(event) },
        };
      });
      // The commit above is the delivery. A failing live push must not report it as failed: every
      // device replays the same durable event after `hello`.
      try {
        commands.publish();
      } catch {
        // A closed socket is replaced by its own reconnect and replay.
      }
    },
    async onQuestionSettled(sessionKey) {
      const target = threadForSession(sessionKey);
      if (target === undefined || !openThread(state, target)) return;
      await reconcileThreadQuestions(target);
    },
  });
  // The MCP login owner surface for this adapter's open app threads. The one-time URL leaves as a
  // non-durable `login` frame to the devices streaming right now; a completion is one durable
  // notice. Both are pinned to this attachment, so a restarted adapter's replacement never
  // receives an earlier attempt's URL or outcome.
  const appLoginSurface = gateway.mcpSurfaces === undefined ? undefined : createAppLoginSurface({
    threadFor(sessionKey) {
      if (sessionKey === APP_CHAT_SESSION_KEY) {
        return openThread(state, APP_MAIN_THREAD) ? APP_MAIN_THREAD : undefined;
      }
      const prefix = `${APP_CHAT_SESSION_KEY}:`;
      if (!sessionKey.startsWith(prefix)) return undefined;
      const thread = sessionKey.slice(prefix.length);
      if (parseThreadId(thread) === undefined || thread === APP_MAIN_THREAD) return undefined;
      return openThread(state, thread) ? thread : undefined;
    },
    broadcast(_thread, frame) {
      return commands.broadcast(frame);
    },
    async notice(thread, text) {
      await delivery.admitNotice(thread, `mcp-login:${randomBytes(8).toString("hex")}`, text);
    },
  });
  const detachMcpSurface = appLoginSurface === undefined ? undefined : gateway.mcpSurfaces!.attach(appLoginSurface);
  recoveryComplete = true;
  journalEvent("app.serving", { port: listener.port, "queue.depth": state.pending.length });
  options.onListening?.(listener.port);
  delivery.drain();
  requestScheduledScan();
  await pruneUploads();
  scanTimer = setInterval(() => {
    delivery.resetCycle();
    controls.resumeDeferred();
    delivery.drain();
    requestScheduledScan();
    void pruneUploads();
  }, scanIntervalMs);
  scanTimer.unref?.();

  try {
    await aborted(signal);
  } finally {
    stopping = true;
    restartRequester.dispose();
    if (scanTimer !== undefined) clearInterval(scanTimer);
    detachConsole?.();
    detachActions?.();
    detachInboundEmail?.();
    detachAskSurface?.();
    detachMcpSurface?.();
    commands.closeAll(1001, "stopping");
    voice?.close();
    scope.cancel(new DOMException("App adapter stopped", "AbortError"));
    await Promise.allSettled([
      ...active, ...handbacks, commands.settle(), delivery.settle(), controls.idle(), outboxDrainer.idle(),
    ]);
    await push?.close();
    await listener.close().catch(() => undefined);
  }
  if (fatal !== undefined) throw fatal;
}

import type { AppVoiceConfig, FollowUpMode } from "../../../types/config.js";
/**
 * The app channel's state model and shared request-path helpers: the durable state document,
 * cursor log framing, session-key helpers, core host contracts and queued-notice primitives.
 *
 * The adapter in `app.ts` composes the extracted modules (`app-commands`, `app-delivery`,
 * `app-devices`, `app-threads`, ...); they share this module instead of the adapter closure.
 */
import { defineDoc, AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import type { Context, Draft } from "@earendil-works/chord";
import type { Conversation, ConversationId, DocumentReader, EntryId, Harness, Tx } from "@earendil-works/pi-durable";

import { CHANNEL_STATE_SESSION_SUFFIX } from "../../../history/scope.js";
import type { AskQuestionsDocument } from "../../../shared/questions/index.js";
import { reconcileQuestionEvents, type AppQuestionMarksByThread } from "../app-questions.js";
import type { GatewayModelPresets, GatewayModelSelection } from "../../contracts.js";
import {
  createSingleHostRegistry,
  type ChannelGateway,
  type HostRestartController,
  type StatusDocumentReader,
} from "../../contracts.js";
import { pruneControls, type ControlRecord } from "../../controls.js";
import type { AppTaskCancelResult, AppTaskList } from "../app-tasks.js";
import {
  APP_LIMITS,
  APP_MAIN_THREAD,
  type AppControlRecord,
  type AppDeviceRecord,
  type AppDurableEvent,
  type AppErrorCode,
  type AppPairingRecord,
  type AppPendingInput,
  type AppThreadBadge,
  type AppThreadInfo,
  type AppThreadOrigin,
} from "../app-protocol.js";
import type { AppPushOptions } from "../app-push.js";
import type { VoiceSchedule } from "./app-voice.js";
import type { CallSummaryNote } from "../app-call-handback.js";
import type { AppShortcutCreated, AppShortcutListing, AppShortcutRecord, AppShortcutRefusal } from "../app-shortcuts.js";
import type { AppMediaOptions } from "./app-files.js";
import type { ThreadBadgeRequest } from "../app-badge.js";
import type { AppActionRegistry } from "../app-tool.js";
import type { AppInboundEmailRegistry } from "../../email/email-inbound.js";
import type { AppReactionNote } from "../app-reactions.js";

/** Preserve the original mapped chat and its history. */
export const APP_CHAT_SESSION_KEY = "app:chat";
export const APP_STATE_SESSION_KEY = `app${CHANNEL_STATE_SESSION_SUFFIX}`;
export function sessionForThread(thread: string): string {
  return thread === APP_MAIN_THREAD ? APP_CHAT_SESSION_KEY : `${APP_CHAT_SESSION_KEY}:${thread}`;
}
export function threadOf(record: { readonly thread?: string }): string {
  return record.thread ?? APP_MAIN_THREAD;
}

export const MAX_NOTICE_CHARS = 1_500;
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

/** Terminal pairing console results, rendered by `src/channels/app/runtime/app-operator-cli.ts`. */
export type AppPairingCreated = { readonly code: string; readonly expiresAtMs: number };
export type AppDeviceListing = {
  readonly label: string;
  readonly createdAtMs: number;
  readonly revokedAtMs?: number;
};
export type AppPairingRefusal = "label-in-use" | "device-limit" | "pairing-limit" | "invalid-label";

/** The operator console this adapter serves over the gateway's private local socket. */
export interface AppConsole {
  pair(label?: string): Promise<AppPairingCreated | { readonly refused: AppPairingRefusal }>;
  devices(): Promise<readonly AppDeviceListing[]>;
  revoke(label: string): Promise<"revoked" | "missing" | "invalid-label">;
  /** Create one shortcut token; it is returned once and only its hash is stored. */
  shortcutAdd(label: string): Promise<AppShortcutCreated | { readonly refused: AppShortcutRefusal }>;
  shortcuts(): Promise<readonly AppShortcutListing[]>;
  shortcutRevoke(label: string): Promise<"revoked" | "missing" | "invalid-label">;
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

/** Bound one host notice; a shortened notice says so instead of dropping its tail silently. */
export function boundNotice(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n… (truncated)";
  let end = Math.max(0, limit - marker.length);
  if (end > 0 && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
  return `${text.slice(0, end)}${marker}`;
}


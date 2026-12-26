/**
 * Minimal private protocol between the local gateway owner and a CLI/terminal surface.
 *
 * The transport is a filesystem-protected Unix socket inside the configured data
 * directory and a newline-delimited JSON request/response/event stream. It is not a
 * public listener, a general RPC framework or a second runtime: the gateway keeps
 * every Durable handle, root/state/fork conversation and model credential.
 */

import type { Cursor } from "@earendil-works/pi-durable";
import type { CronOperatorCancelOutcome, CronOperatorCreateOutcome, CronOperatorJob, CronOperatorListing, CronOperatorResumeOutcome } from "../../automation/cron/operator.js";
import { CRON_OPERATOR_LIMITS } from "../../automation/cron/operator-types.js";
import {
  CRON_DIAGNOSTIC_LIMITS,
  CRON_DIAGNOSTIC_OUTCOMES,
  CRON_DIAGNOSTIC_REFUSALS,
  CRON_DIAGNOSTIC_TASK_STATUSES,
  CRON_DIAGNOSTIC_TRANSCRIPT_SCOPES,
  type CronDiagnosticResult,
  type CronDiagnosticSelector,
} from "../../automation/cron/cron-diagnostics.js";
import {
  CRON_INSPECT_LIMITS,
  CRON_INSPECT_REFUSALS,
  CRON_INSPECT_SECTIONS,
  projectClassifyTree,
  type CronInspectSection,
  type CronJobInspectResult,
} from "../../automation/cron/cron-inspect.js";
import type { LocalEventEmitResult, LocalEventInput } from "../../automation/events/events.js";
import { SQL_QUERY_LIMITS, type StoreSqlResult } from "../../history/sql-query.js";
import { sanitizeTerminalText } from "../../types/text.js";
import { CRON_MAX_FIRES_LIMIT, MAX_DATE_MS, type CronSchedule } from "../../automation/cron/cron-schedule.js";
import { CRON_TRIAGE_FAILURE_CLASSES, CRON_TRIAGE_GATES, type CronClassifyTree, type CronScheduleInput } from "../../automation/cron/cron.js";
import type { BackgroundStatus } from "../../automation/background-status.js";
import type { AppDeviceListing, AppPairingCreated, AppPairingRefusal } from "../../channels/app/runtime/app-state.js";
import type { AppShortcutCreated, AppShortcutListing, AppShortcutRefusal } from "../../channels/app/app-shortcuts.js";
import type { HistoryEpisode, HistoryEpisodePage, HistoryEpisodeQuery } from "../../history/episodes.js";
import type { HistoryPage, HistoryQuery } from "../../history/index.js";
import type { MemoryDigestStartResult, MemoryDigestStatusView } from "../../history/digest/memory-digest.js";
import type { McpAdminListing, McpCallbackResult } from "../../integrations/mcp/index.js";
import type { ModelReloadResult } from "../../models/model-reload.js";
import { validAskQuestionView, type AskOptionId, type AskQuestionView } from "../../shared/questions/index.js";
import type { AcpClientMcpBindResult, AcpClientMcpServerSpec } from "../../integrations/acp/session-mcp.js";
import type {
  GatewayModelList,
  GatewayModelSelection,
  GatewayModelSelectionRequest,
  GatewaySessionReset,
} from "../../channels/contracts.js";
import type {
  TerminalAnswerText,
  TerminalEntryPage,
  TerminalEntryQuery,
  TerminalStatus,
} from "../terminal/conversation.js";

export const LOCAL_PROTOCOL_VERSION = 4;

export const LOCAL_PROTOCOL_LIMITS = Object.freeze({
  /** One request line; inputs are capped well below this by the CLI itself. */
  maxRequestLineBytes: 256 * 1024,
  /** One ACP multimodal request line (supports bounded inline base64 screenshots). */
  maxAcpRequestLineBytes: 28 * 1024 * 1024,
  /** Maximum ordered content blocks in one ACP multimodal prompt. */
  maxMultimodalBlocks: 32,
  /** Maximum inline images in one ACP multimodal prompt. */
  maxMultimodalImages: 8,
  /** One response line; entry pages are already projected and bounded. */
  maxResponseLineBytes: 4 * 1024 * 1024,
  /** Outstanding client requests before the client refuses more. */
  maxPendingRequests: 64,
  /** Buffered server snapshots before the oldest is dropped. */
  maxPendingSnapshots: 64,
  /** Bytes queued on one connection socket before a slow client is disconnected. */
  maxOutboundBytes: 8 * 1024 * 1024,
  /** Admitted prompt length, matching the terminal's own line bound. */
  maxInputChars: 32_000,
  /** One operator-supplied attachment path; the CLI may send a workspace-independent absolute path. */
  maxAttachmentPathChars: 4_096,
  maxEntryPage: 200,
  maxHistoryLimit: 50,
  maxConversationTokenChars: 32,
  maxLabelChars: 200,
  maxEntryId: Number.MAX_SAFE_INTEGER,
  /** One attach carries at most this many pending host notices, delivered once each. */
  maxNoticeIds: 8,
  maxNoticeTextChars: 512,
} as const);

/** Fixed error codes; the message never carries dependency or path text. */
export type LocalErrorCode = "invalid" | "busy" | "unavailable" | "failed";

export type LocalRestartResult = {
  readonly status?: "restarting" | "deferred" | "cancelled" | "idle";
  readonly activeTasks?: number;
  readonly message?: string;
};

export class LocalRequestError extends Error {
  override name = "LocalRequestError";
  readonly code: LocalErrorCode;
  constructor(code: LocalErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The local endpoint cannot be used: another live owner holds it, the path cannot
 * be represented, or the gateway process cannot bind it. The CLI prints fixed text.
 */
export class LocalGatewayError extends Error {
  override name = "LocalGatewayError";
  constructor(readonly reason: "address" | "unavailable", message: string) {
    super(message);
  }
}

export interface LocalRequestEnvelope {
  readonly id: number;
  readonly method: string;
  readonly params: unknown;
}

export interface LocalErrorBody {
  readonly code: LocalErrorCode;
  readonly message: string;
}

export type LocalServerMessage =
  | { readonly id: number; readonly result: unknown }
  | { readonly id: number; readonly error: LocalErrorBody }
  | { readonly event: "snapshot"; readonly snapshot: unknown }
  | { readonly event: "settled"; readonly id: number; readonly settlement: unknown }
  | { readonly event: "askQuestion"; readonly question: unknown }
  | { readonly event: "mcpAuthorization"; readonly authorization: unknown }
  | { readonly event: "mcpNotice"; readonly text: string }
  | { readonly event: "restartNotice"; readonly text: string };

type LocalEmpty = Readonly<Record<string, never>>;

export interface LocalHostNotice {
  readonly id: string;
  readonly text: string;
}

/** The attach handshake: protocol version, the one scoped conversation and its capability flags. */
export interface LocalAttachResult {
  readonly protocol: number;
  readonly sessionKey: string;
  readonly conversationId: number;
  readonly tools: readonly string[];
  readonly contextRefresh: boolean;
  readonly presets: boolean;
  readonly reload: boolean;
  readonly attachments: boolean;
  readonly digest: boolean;
  readonly mcp: boolean;
  readonly restart: boolean;
  readonly notices: readonly LocalHostNotice[];
  readonly questions: readonly AskQuestionView[];
}

export type LocalMultimodalBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string };

/** The ACP attach handshake: protocol version, opaque session id, project context and capabilities. */
export interface LocalAcpAttachResult extends LocalAttachResult {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly images: boolean;
  readonly clientMcp: AcpClientMcpBindResult;
}

export type LocalRevokeResult = "revoked" | "missing";

/**
 * Every request the local socket accepts, with its wire params and wire result. The server's handler
 * tables and the client's calls are both typed from this one map, so a method added, renamed or
 * reshaped on one side is a compile error on the other. Results are still untrusted on arrival: the
 * client checks each one with `LOCAL_RESULT_CHECKS` before use.
 */
export interface LocalProtocolMethods {
  attach: { params: { readonly conversation?: string }; result: LocalAttachResult };
  acpAttach: {
    params: {
      readonly create: boolean;
      readonly sessionId?: string;
      readonly cwd?: string;
      readonly externalSessionId?: string;
      readonly t3ThreadId?: string;
      readonly mcpServers?: readonly AcpClientMcpServerSpec[];
    };
    result: LocalAcpAttachResult;
  };
  // Store-wide operator controls: reachable without an attach.
  cronList: { params: { readonly offset?: number }; result: CronOperatorListing };
  cronShow: { params: { readonly id: string }; result: { readonly jobs: CronOperatorJob[] } };
  cronInspect: {
    params: {
      readonly id: string;
      readonly section?: CronInspectSection;
      readonly offset?: number;
      readonly limit?: number;
    };
    result: CronJobInspectResult;
  };
  cronDiagnose: {
    params: { readonly id: string } & CronDiagnosticSelector;
    result: CronDiagnosticResult;
  };
  cronCreate: { params: { readonly origin: string; readonly request: CronScheduleInput }; result: CronOperatorCreateOutcome };
  cronCancel: { params: { readonly id: string }; result: CronOperatorCancelOutcome };
  cronResume: { params: { readonly id: string }; result: CronOperatorResumeOutcome };
  eventEmit: { params: { readonly event: LocalEventInput }; result: LocalEventEmitResult };
  dbQuery: { params: { readonly sql: string; readonly limit?: number }; result: StoreSqlResult };
  appPair: {
    params: { readonly label?: string };
    result: AppPairingCreated | { readonly refused: AppPairingRefusal };
  };
  appDevices: { params: LocalEmpty; result: { readonly devices: readonly AppDeviceListing[] } };
  appRevoke: { params: { readonly label: string }; result: { readonly result: LocalRevokeResult } };
  appShortcutAdd: {
    params: { readonly label: string };
    result: AppShortcutCreated | { readonly refused: AppShortcutRefusal };
  };
  appShortcutList: { params: LocalEmpty; result: { readonly shortcuts: readonly AppShortcutListing[] } };
  appShortcutRevoke: { params: { readonly label: string }; result: { readonly result: LocalRevokeResult } };
  // Attached-conversation requests.
  watch: { params: LocalEmpty; result: LocalEmpty };
  submit: { params: { readonly content: string }; result: { readonly id: number } };
  acpSubmitMultimodal: {
    params: { readonly blocks: readonly LocalMultimodalBlock[] };
    result: { readonly id: number };
  };
  acpResolveApproval: {
    params: { readonly questionId: string; readonly optionId?: AskOptionId; readonly cancel?: boolean };
    result: { readonly resolved: boolean };
  };
  submitAttachment: {
    params: { readonly path: string; readonly content?: string };
    result: { readonly id: number; readonly attachment: { readonly relativePath: string; readonly bytes: number } };
  };
  submissionStatus: { params: { readonly id: number }; result: { readonly status: string } };
  answer: { params: { readonly entryId: number }; result: TerminalAnswerText };
  status: { params: LocalEmpty; result: TerminalStatus & { readonly background?: BackgroundStatus } };
  ackNotices: { params: { readonly ids: readonly string[] }; result: LocalEmpty };
  entries: {
    params: { readonly query: TerminalEntryQuery; readonly limit: number; readonly cursor?: Cursor };
    result: TerminalEntryPage;
  };
  compact: { params: LocalEmpty; result: { readonly taskId: number } };
  abort: { params: LocalEmpty; result: LocalEmpty };
  reset: { params: LocalEmpty; result: GatewaySessionReset };
  restart: { params: { readonly cancel?: boolean }; result: LocalRestartResult };
  listModels: { params: LocalEmpty; result: GatewayModelList };
  selectModel: { params: { readonly selection: GatewayModelSelectionRequest }; result: GatewayModelSelection };
  selectModelPreset: { params: { readonly name: string }; result: GatewayModelSelection };
  reloadModels: { params: LocalEmpty; result: ModelReloadResult };
  refreshContext: { params: LocalEmpty; result: { readonly skills: number } };
  mcpList: { params: LocalEmpty; result: { readonly listing: McpAdminListing } };
  mcpCallback: { params: { readonly text: string }; result: McpCallbackResult };
  digestStart: { params: LocalEmpty; result: MemoryDigestStartResult };
  digestStatus: { params: LocalEmpty; result: MemoryDigestStatusView };
  historySearch: { params: { readonly query: HistoryQuery }; result: HistoryPage };
  historyEpisodes: {
    params: { readonly session?: string; readonly query?: HistoryEpisodeQuery };
    result: HistoryEpisodePage;
  };
  /** JSON has no `undefined`: a missing episode crosses the socket as `null`. */
  historyEpisode: { params: { readonly session?: string; readonly startEntryId: number }; result: HistoryEpisode | null };
  historyEntries: {
    params: {
      readonly session?: string;
      readonly query: TerminalEntryQuery;
      readonly limit: number;
      readonly cursor?: Cursor;
    };
    result: TerminalEntryPage;
  };
}

export type LocalMethod = keyof LocalProtocolMethods;
export type LocalParams<M extends LocalMethod> = LocalProtocolMethods[M]["params"];
export type LocalResult<M extends LocalMethod> = LocalProtocolMethods[M]["result"];

/** Requests served on the private socket without an attach; everything else needs one. */
export const LOCAL_OPERATOR_METHODS = Object.freeze([
  "cronList", "cronShow", "cronInspect", "cronDiagnose", "cronCreate", "cronCancel", "cronResume", "eventEmit", "dbQuery",
  "appPair", "appDevices", "appRevoke", "appShortcutAdd", "appShortcutList", "appShortcutRevoke",
] as const satisfies readonly LocalMethod[]);

export type LocalOperatorMethod = typeof LOCAL_OPERATOR_METHODS[number];
export type LocalSessionMethod = Exclude<LocalMethod, "attach" | "acpAttach" | LocalOperatorMethod>;

export function isLocalOperatorMethod(method: string): method is LocalOperatorMethod {
  return (LOCAL_OPERATOR_METHODS as readonly string[]).includes(method);
}

function unexpected(what: string): never {
  throw new LocalGatewayError("unavailable", `local gateway sent an unexpected ${what}`);
}

function resultObject(value: unknown, what: string): Record<string, unknown> {
  return asObject(value) ?? unexpected(what);
}

function safeId(value: unknown, what: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : unexpected(what);
}

// The one shared renderable-time bound (cron-schedule's `MAX_DATE_MS`): the operator renderer
// prints `new Date(ms).toISOString()`, which throws past it, so a later timestamp is malformed.
const RENDERABLE_DATE_MS = MAX_DATE_MS;

/** Count text in Unicode code points: the producer's `projectedLine` truncates by code point, so
 * a legal line with astral characters can be up to twice its limit in UTF-16 units. */
function codePointCount(value: string): number {
  return [...value].length;
}

/** One bounded timestamp field; `null` is the wire spelling of "none yet" and is always legal. */
function cronTimestamp(value: unknown, what: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > RENDERABLE_DATE_MS) {
    unexpected(what);
  }
  return value;
}

/*
 * The result decoder toolkit. One field decoder either accepts a value or fails the whole reply
 * with the enclosing result's own name, so a malformed reply is refused before any success receipt
 * and never reaches the terminal. Every bound here is the producer's own bound.
 */
type Decoder<T> = (value: unknown, what: string) => T;

const bool: Decoder<boolean> = (value, what) => typeof value === "boolean" ? value : unexpected(what);
const num: Decoder<number> = (value, what) => typeof value === "number" ? value : unexpected(what);
/** Any safe integer, negative included: only the wire's `taskId` fields are bounded this loosely. */
const anyInt: Decoder<number> = (value, what) => safeId(value, what);
const str: Decoder<string> = (value, what) => typeof value === "string" ? value : unexpected(what);
const nonEmpty: Decoder<string> = (value, what) =>
  typeof value === "string" && value.length > 0 ? value : unexpected(what);

const integer = (min: number, max: number = Number.MAX_SAFE_INTEGER): Decoder<number> => (value, what) => {
  const accepted = safeId(value, what);
  if (accepted < min || accepted > max) unexpected(what);
  return accepted;
};

/** One projected text line, bounded in code points at the producer's own limit. Projected text can
 * legitimately be empty (control characters collapse), so only the bound is enforced. */
const line = (maxCodePoints: number): Decoder<string> => (value, what) =>
  typeof value === "string" && codePointCount(value) <= maxCodePoints ? value : unexpected(what);

/** A generated or operator-supplied identifier: bounded in code points and never empty. */
const identifier = (maxCodePoints: number): Decoder<string> => (value, what) =>
  typeof value === "string" && codePointCount(value) >= 1 && codePointCount(value) <= maxCodePoints
    ? value
    : unexpected(what);

/** One value from a closed set the producer itself can emit; anything else is not renderable. */
const oneOf = <const T extends readonly string[]>(values: T): Decoder<T[number]> => (value, what) => {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) unexpected(what);
  return value as T[number];
};

const arrayOf = <T>(decode: Decoder<T>, maxLength: number = Number.MAX_SAFE_INTEGER): Decoder<T[]> =>
  (value, what) => {
    if (!Array.isArray(value) || value.length > maxLength) unexpected(what);
    return value.map((entry) => decode(entry, what));
  };

/** An absent optional field stays absent; a present one must still decode. */
const optional = <T>(decode: Decoder<T>): Decoder<T | undefined> => (value, what) =>
  value === undefined ? undefined : decode(value, what);

/** Both spellings of "not sent" — omitted, or the wire's `null` — mean the field is absent. */
const omitted = <T>(decode: Decoder<T>): Decoder<T | undefined> => (value, what) =>
  value === undefined || value === null ? undefined : decode(value, what);

/** `null` is the wire spelling of "none"; every other value must decode. */
const nullable = <T>(decode: Decoder<T>): Decoder<T | null> => (value, what) =>
  value === null ? null : decode(value, what);

/** A timestamp that must be placed; `null` is only legal where the producer may omit it. */
const placedAt: Decoder<number> = (value, what) => cronTimestamp(value, what) ?? unexpected(what);

type ShapeValue<D> = D extends Decoder<infer T> ? T : never;
/** A decoded record keeps required fields required and turns a possibly-absent field into `?`. */
type DecodedShape<S> = {
  [K in keyof S as undefined extends ShapeValue<S[K]> ? never : K]: ShapeValue<S[K]>;
} & {
  [K in keyof S as undefined extends ShapeValue<S[K]> ? K : never]?: Exclude<ShapeValue<S[K]>, undefined>;
};

/**
 * One flat record decoder from its field table: only the listed fields are read, and a field that
 * decodes to `undefined` is left out, because JSON has no `undefined` and the producer never emits it.
 */
function shape<S extends Record<string, Decoder<unknown>>>(spec: S): Decoder<DecodedShape<S>> {
  const fields = Object.entries(spec) as [string, Decoder<unknown>][];
  return (value, what) => {
    const source = resultObject(value, what);
    const accepted: Record<string, unknown> = {};
    for (const [key, decode] of fields) {
      const field = decode(source[key], what);
      if (field !== undefined) accepted[key] = field;
    }
    return accepted as unknown as DecodedShape<S>;
  };
}

/** Every task status the producer's job state machine can report, and every job-level one. */
const CRON_TASK_STATUSES = [
  "pending", "running", "waiting", "sleeping", "completing",
  "completed", "failed", "aborted", "faulted", "orphaned", "parked", "missing",
] as const;
const CRON_JOB_STATUSES = [...CRON_TASK_STATUSES, "scheduled", "queued", "paused", "cancelled", "stopped"] as const;

/** The producer's own bounds as ready-made field decoders, so every view below reads as a shape. */
const jobIdText = identifier(CRON_OPERATOR_LIMITS.maxJobIdChars);
const sessionKeyText = identifier(CRON_OPERATOR_LIMITS.maxSessionKeyChars);
const nameLine = line(CRON_OPERATOR_LIMITS.maxNameChars);
const bodyLine = line(CRON_OPERATOR_LIMITS.maxMessageLineChars);
const errorLine = line(CRON_OPERATOR_LIMITS.maxErrorLineChars);
const nullErrorLine = nullable(errorLine);
const taskStatus = oneOf(CRON_TASK_STATUSES);
const jobStatus = oneOf(CRON_JOB_STATUSES);

/** Receipt prose is already sanitized by the producer: sanitizing it again must change nothing. */
const sanitizedText = (maxChars: number): Decoder<string> => (value, what) => {
  if (typeof value !== "string" || value.length > maxChars || sanitizeTerminalText(value) !== value) unexpected(what);
  return value;
};

/** Diagnostic failure reason: one non-empty single-line sanitized host string. */
const sanitizedSingleLine = (maxChars: number): Decoder<string> => (value, what) => {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars
    || /[\r\n\t]/.test(value) || sanitizeTerminalText(value) !== value) unexpected(what);
  return value;
};

/** One tool name from a prior run: a bounded identifier the runtime itself emitted, never prose. */
const toolName: Decoder<string> = (value, what) => {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,119}$/.test(value)) unexpected(what);
  return value;
};

const cronDiagnosticBlockType: Decoder<string> = (value, what) => {
  if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]{0,47}$/.test(value)) unexpected(what);
  return value;
};

const cronDiagnosticReady = shape({
  jobId: jobIdText,
  runTaskId: integer(1),
  scheduledAtMs: placedAt,
  startedAtMs: cronTimestamp,
  finishedAtMs: cronTimestamp,
  mode: oneOf(["background", "origin"] as const),
  intent: oneOf(["message", "command", "notify", "digest"] as const),
  taskStatus: oneOf(CRON_DIAGNOSTIC_TASK_STATUSES),
  phase: nullable(cronDiagnosticBlockType),
  outcome: oneOf(CRON_DIAGNOSTIC_OUTCOMES),
  reason: nullable(sanitizedSingleLine(CRON_DIAGNOSTIC_LIMITS.reasonChars)),
  delivery: nullable(shape({
    status: sanitizedSingleLine(64),
    createdAtMs: cronTimestamp,
    settledAtMs: cronTimestamp,
  })),
  transcriptScope: oneOf(CRON_DIAGNOSTIC_TRANSCRIPT_SCOPES),
  answerShape: nullable(shape({
    blockTypes: arrayOf(cronDiagnosticBlockType, 16),
    textChars: integer(0),
    stopReason: nullable(cronDiagnosticBlockType),
  })),
  receipt: nullable(shape({ text: sanitizedText(CRON_DIAGNOSTIC_LIMITS.receiptChars), truncated: bool })),
  execution: nullable(shape({
    scannedEntries: integer(1, CRON_DIAGNOSTIC_LIMITS.entries),
    generations: integer(1, CRON_DIAGNOSTIC_LIMITS.entries),
    toolsOmitted: integer(0),
    tools: arrayOf(shape({ entryId: integer(1), name: toolName, isError: bool }), CRON_DIAGNOSTIC_LIMITS.tools),
  })),
});

function cronDiagnostic(value: unknown): CronDiagnosticResult {
  const what = "cron diagnostic";
  const result = resultObject(value, what);
  if (result.status === "unavailable") {
    return { status: "unavailable", reason: oneOf(CRON_DIAGNOSTIC_REFUSALS)(result.reason, what) };
  }
  if (result.status !== "ready") unexpected(what);
  return { status: "ready", ...cronDiagnosticReady(result, what) };
}

const boundedText = (maxChars: number): Decoder<string> => (value, what) =>
  typeof value === "string" && value.length <= maxChars ? value : unexpected(what);

const cronScheduleWire: Decoder<CronSchedule> = (value, what) => {
  const record = resultObject(value, what);
  switch (record.kind) {
    case "at":
      return { kind: "at", at: anyInt(record.at, what) };
    case "every":
      return { kind: "every", everyMs: integer(1)(record.everyMs, what), anchorMs: anyInt(record.anchorMs, what) };
    case "cron":
      return { kind: "cron", expr: identifier(500)(record.expr, what), timeZone: identifier(200)(record.timeZone, what) };
    case "event": {
      const source = identifier(64)(record.source, what);
      const eventKind = optional(identifier(64))(record.eventKind, what);
      return eventKind === undefined ? { kind: "event", source } : { kind: "event", source, eventKind };
    }
    default:
      unexpected(what);
  }
};

const cronInspectClassifyWire: Decoder<CronClassifyTree> = (value, what) => {
  const tree = projectClassifyTree(value);
  if (tree === undefined) unexpected(what);
  return tree;
};

const cronInspectSectionStatus = shape({
  present: bool,
  totalChars: integer(0),
  included: oneOf(["none", "partial", "full"] as const),
  offset: optional(integer(0)),
  returnedChars: optional(integer(0)),
  nextOffset: nullable(integer(0)),
});

const cronInspectTextSlice = shape({
  offset: integer(0),
  length: integer(0, CRON_INSPECT_LIMITS.operatorMaxChars),
  totalChars: integer(0),
  nextOffset: nullable(integer(0)),
  complete: bool,
  text: boundedText(CRON_INSPECT_LIMITS.operatorMaxChars),
});

const trueFlag: Decoder<true | undefined> = (value) => value === true ? true : undefined;

const cronFailureTriageView = shape({
  status: oneOf(["pending", "running", "completed", "failed"] as const),
  gate: oneOf(CRON_TRIAGE_GATES),
  failureClass: oneOf(CRON_TRIAGE_FAILURE_CLASSES),
  exitCode: optional(anyInt),
  error: errorLine,
  scheduledAtMs: cronTimestamp,
  failedAtMs: cronTimestamp,
  settledAtMs: cronTimestamp,
});

const cronInspectMetadata = shape({
  id: jobIdText,
  origin: sessionKeyText,
  name: boundedText(CRON_INSPECT_LIMITS.maxNameChars),
  status: jobStatus,
  mode: oneOf(["background", "origin"] as const),
  intent: oneOf(["message", "digest", "command", "notify"] as const),
  schedule: cronScheduleWire,
  scheduleText: boundedText(1_000),
  createdAtMs: cronTimestamp,
  nextAtMs: cronTimestamp,
  cancelledAtMs: cronTimestamp,
  preset: optional(boundedText(CRON_OPERATOR_LIMITS.maxNameChars)),
  timeoutSeconds: optional(integer(1, 600)),
  mcpTools: optional(arrayOf(identifier(120), 16)),
  mcpRevoked: trueFlag,
  shellRevoked: trueFlag,
  classifierRevoked: trueFlag,
  silent: bool,
  allowQuiet: bool,
  route: optional(shape({
    name: identifier(64),
    mode: oneOf(["probe", "direct"] as const),
  })),
  maxFires: optional(integer(1, CRON_MAX_FIRES_LIMIT)),
  firesCount: optional(integer(0)),
  expiresAtMs: optional(placedAt),
  onExpire: optional(oneOf(["silent", "notify"] as const)),
  disarmedReason: optional(oneOf(["max_fires", "expired", "failure"] as const)),
  failureTriage: optional(cronFailureTriageView),
  classifySummary: optional(shape({
    start: identifier(40),
    nodeCount: integer(1, 16),
    nodes: arrayOf(identifier(40), 16),
    totalJsonChars: integer(1),
    revoked: bool,
  })),
});

function cronInspection(value: unknown): CronJobInspectResult {
  const what = "cron inspection";
  const result = resultObject(value, what);
  if (result.status === "unavailable") {
    return { status: "unavailable", reason: oneOf(CRON_INSPECT_REFUSALS)(result.reason, what) };
  }
  if (result.status !== "ready") unexpected(what);
  const section = oneOf(CRON_INSPECT_SECTIONS)(result.section, what);
  const complete = bool(result.complete, what);
  const job = cronInspectMetadata(result.job, what);
  if (section === "all") {
    const sections = shape({
      message: cronInspectSectionStatus,
      command: cronInspectSectionStatus,
      check: cronInspectSectionStatus,
      classify: cronInspectSectionStatus,
    })(result.sections, what);
    const message = optional(boundedText(CRON_INSPECT_LIMITS.operatorMaxChars))(result.message, what);
    const command = optional(boundedText(CRON_INSPECT_LIMITS.operatorMaxChars))(result.command, what);
    const check = optional(boundedText(CRON_INSPECT_LIMITS.operatorMaxChars))(result.check, what);
    const classify = optional(cronInspectClassifyWire)(result.classify, what);
    return {
      status: "ready",
      section,
      complete,
      job,
      sections,
      ...(message === undefined ? {} : { message }),
      ...(command === undefined ? {} : { command }),
      ...(check === undefined ? {} : { check }),
      ...(classify === undefined ? {} : { classify }),
    };
  }
  const slice = nullable(cronInspectTextSlice)(result.slice, what);
  if (slice !== null && slice.text.length !== slice.length) unexpected(what);
  return { status: "ready", section, complete, job, slice };
}

/** A task summary a job view may carry; `null` means the task does not exist, and a task that
 * exists may not be placed yet (`scheduledAtMs: null`). */
const taskSummary = shape({
  taskId: placedAt, status: taskStatus, scheduledAtMs: cronTimestamp, error: nullErrorLine, reason: nullErrorLine,
});

/** True only when the producer marked the run quiet-capable; any other value is simply absent. */
const allowQuiet: Decoder<true | undefined> = (value) => value === true ? true : undefined;

/**
 * A job view exactly as the terminal renders it: every required field is checked against the
 * producer's own limits (`CRON_OPERATOR_LIMITS`, code-point text bounds, renderable timestamps,
 * the closed status set), so a same-version reply is always accepted while a malformed view fails
 * the call and the operator command holds its outcome as unknown instead of rendering a success
 * built from garbage.
 */
const cronJobView: Decoder<CronOperatorJob> = shape({
  id: jobIdText,
  origin: sessionKeyText,
  name: nameLine,
  mode: oneOf(["background", "origin"] as const),
  intent: oneOf(["message", "digest", "command", "notify"] as const),
  preset: optional(nameLine),
  command: optional(bodyLine),
  check: optional(bodyLine),
  mcpTools: optional(bodyLine),
  maxFires: optional(integer(1, CRON_MAX_FIRES_LIMIT)),
  firesCount: optional(integer(0)),
  expiresAtMs: optional(placedAt),
  onExpire: optional(oneOf(["silent", "notify"] as const)),
  disarmedReason: optional(oneOf(["max_fires", "expired", "failure"] as const)),
  failureTriage: optional(cronFailureTriageView),
  timeoutSeconds: optional(integer(1, 600)),
  classify: optional(bodyLine),
  allowQuiet,
  schedule: bodyLine,
  status: jobStatus,
  nextAtMs: cronTimestamp,
  message: bodyLine,
  lastOutcome: nullable(shape({
    status: oneOf(["ok", "error", "unknown"] as const), finishedAtMs: placedAt, error: nullErrorLine,
  })),
  lastSkip: nullable(shape({ skippedAtMs: placedAt, reason: errorLine })),
  lastFault: nullable(shape({ taskId: anyInt, scheduledAtMs: optional(cronTimestamp), recordedAtMs: placedAt, error: errorLine })),
  deliveryFault: nullable(shape({ recordedAtMs: placedAt, message: errorLine })),
  timer: nullable(taskSummary),
  execution: nullable(taskSummary),
  // The target summary is the task summary without a placement time of its own.
  target: nullable(shape({ taskId: placedAt, status: taskStatus, error: nullErrorLine, reason: nullErrorLine })),
});

/** One listing row: the bounded subset of a job view that `list` renders. */
const cronRowView = shape({
  id: jobIdText, origin: sessionKeyText, name: nameLine, schedule: bodyLine, status: jobStatus, nextAtMs: cronTimestamp,
});

/** One bounded page of mapped-chat jobs, plus the chats a selector can name. */
const cronListingView = shape({
  origins: arrayOf(sessionKeyText),
  // The producer pages `list` at its own row bound; `show` is unbounded by design.
  jobs: arrayOf(cronRowView, CRON_OPERATOR_LIMITS.maxListRows),
  total: integer(0),
  nextOffset: optional(nullable(integer(0))),
});

/** A job view or `null` when the producer could not read it back after the change. */
const cronJobOrNull = nullable(cronJobView);

const cronCreateScheduledView = shape({
  job: cronJobOrNull, jobId: jobIdText, nextAtMs: cronTimestamp, deduplicated: bool,
});

/** The create reply's required fields, per outcome. */
function cronCreateOutcome(value: unknown, what: string): CronOperatorCreateOutcome {
  const status = resultObject(value, what).status;
  if (status === "unknown_origin") return { status: "unknown_origin" };
  if (status !== "scheduled") unexpected(what);
  return { status: "scheduled", ...cronCreateScheduledView(value, what) };
}

const cronCancelledView = shape({
  job: cronJobOrNull,
  withdrawn: optional(nullable(oneOf(["aborted", "already_placed", "settled", "not_found"] as const))),
  abortError: optional(nullable(errorLine)),
});

function cronResumeOutcome(value: unknown, what: string): CronOperatorResumeOutcome {
  const result = resultObject(value, what);
  switch (result.status) {
    case "not_found":
    case "ambiguous":
    case "forbidden":
      return { status: result.status };
    case "cancelled":
    case "retired":
    case "not_paused":
      return { status: result.status, job: cronJobView(result.job, what) };
    case "refused":
      return {
        status: "refused",
        reason: errorLine(result.reason, what),
        job: cronJobView(result.job, what),
      };
    case "resumed":
      return {
        status: "resumed",
        job: cronJobOrNull(result.job, what),
        nextAtMs: cronTimestamp(result.nextAtMs, what),
      };
    default:
      unexpected(what);
  }
}

/** The cancel reply's required fields, per outcome. */
function cronCancelOutcome(value: unknown, what: string): CronOperatorCancelOutcome {
  const result = resultObject(value, what);
  switch (result.status) {
    case "not_found":
    case "ambiguous":
    case "forbidden":
      return { status: result.status };
    case "already_terminal":
      return { status: "already_terminal", job: cronJobView(result.job, what) };
    case "cancelled": {
      const cancelled = cronCancelledView(value, what);
      return {
        status: "cancelled",
        job: cancelled.job,
        withdrawn: cancelled.withdrawn ?? null,
        abortError: cancelled.abortError ?? null,
      };
    }
    default:
      unexpected(what);
  }
}

/**
 * The emit reply's exact counters; a missing, extra, negative or non-integer entry is malformed and
 * fails the call, so a receipt is never printed from a partially understood result.
 */
function eventEmitResult(value: unknown): LocalEventEmitResult {
  const what = "event result";
  const result = resultObject(value, what);
  const keys = Object.keys(result).sort();
  const expected = ["admitted", "deduplicated", "matched", "skipped"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) unexpected(what);
  const count = (field: keyof LocalEventEmitResult): number => {
    const entry = result[field];
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 0) unexpected(what);
    return entry;
  };
  return {
    matched: count("matched"),
    admitted: count("admitted"),
    skipped: count("skipped"),
    deduplicated: count("deduplicated"),
  };
}

function dbQueryResult(value: unknown): StoreSqlResult {
  const what = "db query result";
  const result = resultObject(value, what);
  if (result.mode === "describe") {
    const tables = arrayOf(shape({ name: nonEmpty, columns: arrayOf(nonEmpty) }))(result.tables, what);
    return { mode: "describe", tables };
  }
  if (result.mode === "sql") {
    const columns = arrayOf(str)(result.columns, what);
    const rows = arrayOf((item, w) => resultObject(item, w), SQL_QUERY_LIMITS.maxRows)(result.rows, what);
    const rowCount = integer(0, SQL_QUERY_LIMITS.maxRows)(result.rowCount, what);
    const truncated = bool(result.truncated, what);
    return { mode: "sql", columns, rows, rowCount, truncated };
  }
  unexpected(what);
}

/** The revoke reply: the one closed set of outcomes, or the call fails. */
const revokeResult = (what: string) => {
  const check = shape({ result: oneOf(["revoked", "missing"] as const) });
  return (value: unknown): { readonly result: LocalRevokeResult } => check(value, what);
};

/** One console listing: every row carries a label and a creation time; the rest is presentation. */
const consoleRows = <T>(key: string): Decoder<T[]> => (value, what) => {
  const rows = resultObject(value, what)[key];
  if (!Array.isArray(rows) || rows.some((entry) => {
    const row = asObject(entry);
    return row === undefined || typeof row.label !== "string" || typeof row.createdAtMs !== "number";
  })) unexpected(what);
  return rows as T[];
};

/**
 * A result whose detailed shape is presentation data the terminal renders defensively; the
 * transport only requires the JSON object the server always sends.
 */
const objectResult = <T>(what: string) => (value: unknown): T => resultObject(value, what) as T;

/** One question admitted before this attachment and still open for this exact conversation. */
const askQuestionView: Decoder<AskQuestionView> = (value, what) =>
  validAskQuestionView(value) ? value : unexpected(what);

/** Owner app-console refusals, printed as a fixed reason instead of a result. */
const APP_PAIRING_REFUSALS = ["label-in-use", "device-limit", "pairing-limit", "invalid-label"] as const;
const APP_SHORTCUT_REFUSALS = ["invalid-label", "label-in-use", "shortcut-limit"] as const;

/** One host notice: an exact record id and one bounded, non-blank line of text. */
const attachNoticeView = shape({
  id: nonEmpty,
  text: (value, what) => {
    if (typeof value !== "string" || value.trim() === "" || value.length > LOCAL_PROTOCOL_LIMITS.maxNoticeTextChars) {
      unexpected(what);
    }
    return value;
  },
});

const attachHandshakeView = shape({
  sessionKey: nonEmpty,
  conversationId: anyInt,
  tools: arrayOf(str),
  questions: omitted(arrayOf(askQuestionView)),
  notices: omitted(arrayOf(attachNoticeView, LOCAL_PROTOCOL_LIMITS.maxNoticeIds)),
});

function attachResult(value: unknown): LocalAttachResult {
  const what = "attach result";
  const result = resultObject(value, what);
  if (result.protocol !== LOCAL_PROTOCOL_VERSION) {
    throw new LocalGatewayError("unavailable", "local gateway protocol mismatch");
  }
  const attach = attachHandshakeView(result, what);
  return {
    protocol: LOCAL_PROTOCOL_VERSION,
    sessionKey: attach.sessionKey,
    conversationId: attach.conversationId,
    tools: attach.tools,
    contextRefresh: result.contextRefresh === true,
    presets: result.presets === true,
    reload: result.reload === true,
    attachments: result.attachments === true,
    digest: result.digest === true,
    mcp: result.mcp === true,
    restart: result.restart === true,
    questions: attach.questions ?? [],
    notices: attach.notices ?? [],
  };
}

function acpAttachResult(value: unknown): LocalAcpAttachResult {
  const base = attachResult(value);
  const what = "ACP attach result";
  const result = resultObject(value, what);
  const sessionId = nonEmpty(result.sessionId, what);
  const cwd = optional(str)(result.cwd, what);
  const clientMcp = shape({
    connected: arrayOf(str),
    failed: arrayOf(str),
  })(result.clientMcp, what);
  return {
    ...base,
    sessionId,
    ...(cwd === undefined ? {} : { cwd }),
    images: result.images === true,
    clientMcp,
  };
}

/**
 * The client's trust boundary: one check per method, applied to every result before use. A wrong
 * shape fails the call with a fixed `unavailable` diagnostic and never reaches the terminal.
 */
export const LOCAL_RESULT_CHECKS: { readonly [M in LocalMethod]: (value: unknown) => LocalResult<M> } = Object.freeze({
  attach: attachResult,
  acpAttach: acpAttachResult,
  cronList: (value: unknown) => {
    const listing = cronListingView(value, "job listing");
    return { ...listing, nextOffset: listing.nextOffset ?? null };
  },
  // One exact job id can be recorded under several origins, so the producer caps nothing here.
  cronShow: (value: unknown) => shape({ jobs: arrayOf(cronJobView) })(value, "job listing"),
  cronInspect: (value: unknown) => cronInspection(value),
  cronDiagnose: (value: unknown) => cronDiagnostic(value),
  cronCreate: (value: unknown) => cronCreateOutcome(value, "job result"),
  cronCancel: (value: unknown) => cronCancelOutcome(value, "job result"),
  cronResume: (value: unknown) => cronResumeOutcome(value, "job result"),
  eventEmit: (value: unknown) => eventEmitResult(value),
  dbQuery: (value: unknown) => dbQueryResult(value),
  appPair: (value: unknown) => {
    const what = "pairing result";
    const result = resultObject(value, what);
    if (typeof result.refused === "string") return { refused: oneOf(APP_PAIRING_REFUSALS)(result.refused, what) };
    return { code: str(result.code, what), expiresAtMs: num(result.expiresAtMs, what) };
  },
  appDevices: (value: unknown) => ({ devices: consoleRows<AppDeviceListing>("devices")(value, "device listing") }),
  appRevoke: revokeResult("revoke result"),
  appShortcutAdd: (value: unknown) => {
    const what = "shortcut result";
    const result = resultObject(value, what);
    if (typeof result.refused === "string") return { refused: oneOf(APP_SHORTCUT_REFUSALS)(result.refused, what) };
    return { label: str(result.label, what), token: str(result.token, what), createdAtMs: num(result.createdAtMs, what) };
  },
  appShortcutList: (value: unknown) => ({
    shortcuts: consoleRows<AppShortcutListing>("shortcuts")(value, "shortcut listing"),
  }),
  appShortcutRevoke: revokeResult("shortcut revoke result"),
  watch: objectResult<LocalEmpty>("watch result"),
  submit: (value: unknown) => shape({ id: anyInt })(value, "submission"),
  acpSubmitMultimodal: (value: unknown) => shape({ id: anyInt })(value, "multimodal submission"),
  acpResolveApproval: (value: unknown) => shape({ resolved: bool })(value, "approval resolution"),
  submitAttachment: (value: unknown) => shape({
    id: integer(1),
    attachment: shape({ relativePath: nonEmpty, bytes: integer(0) }),
  })(value, "attachment submission"),
  submissionStatus: (value: unknown) => shape({ status: str })(value, "submission status"),
  answer: (value: unknown) => {
    const result = resultObject(value, "answer");
    if (typeof result.text !== "string") unexpected("answer");
    return result as unknown as TerminalAnswerText;
  },
  status: objectResult<LocalResult<"status">>("status"),
  ackNotices: objectResult<LocalEmpty>("acknowledgement"),
  entries: objectResult<TerminalEntryPage>("entry page"),
  compact: (value: unknown) => ({ taskId: safeId(resultObject(value, "compaction result").taskId, "compaction result") }),
  abort: objectResult<LocalEmpty>("abort result"),
  reset: (value: unknown) => {
    const result = resultObject(value, "reset result");
    if (result.status !== "reset" && result.status !== "busy") unexpected("reset result");
    return result as unknown as GatewaySessionReset;
  },
  restart: objectResult<LocalRestartResult>("restart result"),
  listModels: objectResult<GatewayModelList>("model list"),
  selectModel: objectResult<GatewayModelSelection>("model selection"),
  selectModelPreset: objectResult<GatewayModelSelection>("model selection"),
  reloadModels: objectResult<ModelReloadResult>("reload result"),
  refreshContext: (value: unknown) => {
    const skills = resultObject(value, "context refresh").skills;
    if (typeof skills !== "number") unexpected("context refresh");
    return { skills };
  },
  mcpList: (value: unknown) => ({ listing: resultObject(resultObject(value, "MCP listing").listing, "MCP listing") as unknown as McpAdminListing }),
  mcpCallback: objectResult<McpCallbackResult>("MCP callback result"),
  digestStart: objectResult<MemoryDigestStartResult>("digest result"),
  digestStatus: objectResult<MemoryDigestStatusView>("digest status"),
  historySearch: objectResult<HistoryPage>("history page"),
  historyEpisodes: objectResult<HistoryEpisodePage>("episode page"),
  historyEpisode: (value: unknown) => value === null ? null : objectResult<HistoryEpisode>("episode")(value),
  historyEntries: objectResult<TerminalEntryPage>("entry page"),
});

/** Parse one request line into a bounded envelope; reject everything else. */
export function parseRequestLine(line: string): LocalRequestEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new LocalRequestError("invalid", "request is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LocalRequestError("invalid", "request must be an object");
  }
  const record = value as Record<string, unknown>;
  const id = record.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
    throw new LocalRequestError("invalid", "request id must be a positive integer");
  }
  const method = record.method;
  if (typeof method !== "string" || !/^[a-z][a-zA-Z]{0,31}$/.test(method)) {
    throw new LocalRequestError("invalid", "request method is not accepted");
  }
  return { id, method, params: record.params };
}

/** Parse one server line; unknown shapes are refused by the client. */
export function parseServerLine(line: string): LocalServerMessage {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new LocalGatewayError("unavailable", "local gateway sent malformed JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new LocalGatewayError("unavailable", "local gateway sent an unexpected message");
  }
  const record = value as Record<string, unknown>;
  if (record.event === "snapshot" && Object.hasOwn(record, "snapshot")) {
    return { event: "snapshot", snapshot: record.snapshot };
  }
  if (record.event === "settled" && typeof record.id === "number" && Number.isSafeInteger(record.id) && Object.hasOwn(record, "settlement")) {
    return { event: "settled", id: record.id, settlement: record.settlement };
  }
  if (record.event === "askQuestion" && Object.hasOwn(record, "question")) {
    return { event: "askQuestion", question: record.question };
  }
  if (record.event === "mcpAuthorization" && Object.hasOwn(record, "authorization")) {
    return { event: "mcpAuthorization", authorization: record.authorization };
  }
  if (record.event === "mcpNotice" && typeof record.text === "string") {
    return { event: "mcpNotice", text: record.text };
  }
  if (record.event === "restartNotice" && typeof record.text === "string") {
    return { event: "restartNotice", text: record.text };
  }
  if (typeof record.id === "number" && Number.isSafeInteger(record.id) && record.id >= 1) {
    if (Object.hasOwn(record, "error")) {
      const error = asObject(record.error);
      const code = error?.code;
      const message = error?.message;
      if (code !== "invalid" && code !== "busy" && code !== "unavailable" && code !== "failed") {
        throw new LocalGatewayError("unavailable", "local gateway sent an unexpected error");
      }
      if (typeof message !== "string") {
        throw new LocalGatewayError("unavailable", "local gateway sent an unexpected error");
      }
      return { id: record.id, error: { code, message } };
    }
    if (Object.hasOwn(record, "result")) return { id: record.id, result: record.result };
  }
  throw new LocalGatewayError("unavailable", "local gateway sent an unexpected message");
}

/** CLI conversation name (`cli:<name>`), shared by `pedellus agent --conversation` and the attach request. */
export const CONVERSATION_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,30})[a-z0-9]$|^[a-z0-9]$/;

/** An absent name is the historical `cli:default` conversation. */
export function conversationToken(value: unknown): string {
  if (value === undefined) return "default";
  if (typeof value !== "string" || value.length > LOCAL_PROTOCOL_LIMITS.maxConversationTokenChars
    || !CONVERSATION_NAME_PATTERN.test(value)) {
    throw new LocalRequestError("invalid", "conversation name is not accepted");
  }
  return value;
}

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function requireObject(value: unknown): Record<string, unknown> {
  const record = asObject(value);
  if (record === undefined) throw new LocalRequestError("invalid", "request parameters must be an object");
  return record;
}

/**
 * A request's parameters as a strict record: they must be the object the protocol declares and
 * carry no field the handler does not read, so a stray selector is refused instead of ignored.
 */
export function strictParams(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  const params = requireObject(raw);
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) throw new LocalRequestError("invalid", "request has an unsupported field");
  }
  return params;
}

/** A request whose `params` the wire may omit; `undefined` becomes `{}`, while `null` is refused. */
export function optionalParams(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  return strictParams(raw === undefined ? {} : raw, allowed);
}

/** A request that carries no parameters of its own. */
export function emptyParams(raw: unknown): LocalEmpty {
  optionalParams(raw, []);
  return {};
}

export function requireString(record: Record<string, unknown>, key: string, maxChars: number): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) {
    throw new LocalRequestError("invalid", `${key} is not accepted`);
  }
  return value;
}

export function optionalString(record: Record<string, unknown>, key: string, maxChars: number): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) {
    throw new LocalRequestError("invalid", `${key} is not accepted`);
  }
  return value;
}

export function requireInteger(record: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new LocalRequestError("invalid", `${key} is not accepted`);
  }
  return value;
}

export function optionalCursor(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  const cursor = asObject(value);
  if (cursor === undefined) throw new LocalRequestError("invalid", `${key} is not accepted`);
  return cursor;
}

/** Bounded host-notice record ids acknowledged after an attach printed them. */
export function noticeIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > LOCAL_PROTOCOL_LIMITS.maxNoticeIds || value.length === 0) {
    throw new LocalRequestError("invalid", "ids is not accepted");
  }
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > 200) {
      throw new LocalRequestError("invalid", "ids is not accepted");
    }
    return entry;
  });
}

export function errorBody(error: unknown): LocalErrorBody {
  if (error instanceof LocalRequestError) return { code: error.code, message: error.message };
  if (error instanceof Error && error.name === "ConversationBusy") {
    return { code: "busy", message: "conversation is busy" };
  }
  return { code: "failed", message: "operation failed" };
}

// Generated from pwa/protocol/v2.ts by scripts/sync-protocol.mjs: do not edit.
// The normative contract lives there and in pwa/protocol/v2.md; run `npm run sync:protocol`.
// Wire protocol v2 shapes (v1 + threads). Normative text: ./v2.md
export const PROTOCOL_VERSION = 2;

export const LIMITS = {
  frameBytes: 262_144,
  sendTextChars: 16_000,
  idPattern: /^[A-Za-z0-9_-]{1,64}$/,
  replayBatch: 500,
  pingIntervalMs: 25_000,
  pingTimeoutMs: 10_000,
  threadTitleChars: 80,
  /** `ThreadInfo.badge.emoji` and `.verb`: short display text, no controls. */
  threadBadgeEmojiChars: 8,
  threadBadgeVerbChars: 32,
  maxOpenThreads: 50,
  /** Archived threads in a `threads` reply, newest activity first; not a storage cap. */
  maxListedArchivedThreads: 200,
  threadIdPattern: /^(main|t_[A-Za-z0-9_-]{1,40})$/,
  /** One-time pairing code: `PAIR_ALPHABET`, single use, ten minutes. */
  pairCodeChars: 8,
  pairTtlMs: 10 * 60_000,
  /** Device label: printable, 1–40 characters. */
  labelMinChars: 1,
  labelMaxChars: 40,
  /** `hello.agent`, the gateway's display name: 1–40 printable characters. */
  agentNameMaxChars: 40,
  /** `control.args`: the text after the command name. */
  controlArgsChars: 1_000,
  /** A split `message` has at most this many parts (see v2.md, Long messages). */
  maxMessageParts: 64,
  /** `push.subscribe` bounds. */
  pushEndpointChars: 2_048,
  pushP256dhChars: 128,
  pushAuthChars: 64,
  /** `unread` in a push payload is capped here. */
  pushUnreadCap: 99,
  /** Files (see v2.md, Files). */
  uploadBytes: 20 * 1024 * 1024,
  uploadNameChars: 120,
  uploadsPerMinute: 30,
  maxAttachments: 10,
  /** An agent artifact (.html/.svg) the app renders in a sandboxed frame. */
  artifactBytes: 2 * 1024 * 1024,
  /** Owner questions (ASK_USER.md bounds): prompt, option label, option description. */
  questionPromptChars: 500,
  questionLabelChars: 60,
  questionDescriptionChars: 200,
  questionIdPattern: /^[0-9a-f]{10}$/,
  /** Tasks view: entries per reply, title and detail length. */
  maxListedTasks: 50,
  /** Shortcuts `POST /v1/ask`: how long it waits for the answer, and its per-token rate. */
  askWaitMs: 25_000,
  asksPerMinute: 10,
  /** Activity: tool steps kept per turn, tool name length. */
  maxActivitySteps: 50,
  activityToolChars: 64,
  activityStepIdChars: 64,
  taskTitleChars: 120,
  taskDetailChars: 200,
  /** `TaskInfo.id` and `task.cancel.task`: one namespaced id (`w:` worker, `c:` scheduled job). */
  taskIdPattern: /^[wc]:[A-Za-z0-9_-]{1,80}$/,
  uploadIdPattern: /^f_[A-Za-z0-9_-]{22}$/,
  /** `hello.presets`: at most this many entries; `name` and `model` printable, no whitespace. */
  maxPresets: 50,
  presetNameChars: 80,
  presetModelChars: 240,
  /** `PresetInfo.label` and `.thinking`: short display text. */
  presetLabelChars: 40,
  /** `CommandInfo.name`. */
  commandNamePattern: /^[a-z][a-z0-9_-]{0,22}$/,
} as const;

/** `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`: no `I`/`O`, case-insensitive input. */
export const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const CLOSE = {
  unauthorized: 4401,
  protocol: 4400,
  version: 4426,
  replaced: 4409,
} as const;

/** Voice calls over `GET /v1/voice` (v2.md, Voice calls). */
export const VOICE = {
  /** App → gateway audio: PCM s16le mono at this rate. */
  inputSampleRate: 16_000,
  /** One binary audio frame from the app; one second of input. */
  maxAudioFrameBytes: 32_000,
  /** One text frame in either direction. */
  maxTextFrameBytes: 4_096,
  /** Close code for a gateway without `app.voice`. */
  notConfigured: 4404,
} as const;
/**
 * Inline speech tags (Mistral `voxtral-mini-tts-3-0`) that assistant `message`/`preview` text may
 * carry: `[emotion=<emotion>]`, `[pace=<pace>]` and sounds such as `[laugh]`. The gateway speaks
 * them; clients hide exactly these forms (outside code) when rendering.
 */
export const SPEECH_TAGS = {
  emotions: [
    "amused", "angry", "anxious", "apologetic", "appreciative", "assertive", "bored", "calm", "confident",
    "confused", "critical", "curious", "determined", "disappointed", "disgusted", "excited", "frustrated",
    "grateful", "happy", "hopeful", "playful", "proud", "reflective", "resigned", "sad", "sarcastic",
    "skeptical", "somber", "surprised", "tense", "tired", "urgent", "warm", "wistful",
  ],
  paces: ["very-slow", "slow", "moderate", "fast", "very-fast"],
  sounds: [
    "um", "uh", "laugh", "breath", "sigh", "gasp", "sniff", "cough", "throat clearing", "yawn", "chuckle",
    "laugh hard", "gasping",
  ],
} as const;
/**
 * `idle.frames`: how many binary audio frames the app had received on this socket when its
 * playback queue drained. An idle that predates audio the gateway sent later is ignored.
 */
export type VoiceClientFrame =
  | { type: "start"; thread: ThreadId }
  /** Cut the agent's speech off now; a no-op when nothing is playing (see VOICE.md, Barge-in). */
  | { type: "interrupt" }
  | { type: "idle"; frames: number }
  | { type: "end" };
export type VoiceError = "unavailable" | "provider" | "thread" | "limit";
export type VoiceServerFrame =
  | { type: "ready" }
  | { type: "heard"; text: string; final: boolean }
  | { type: "format"; sampleRate: number }
  | { type: "stop" }
  | { type: "error"; error: VoiceError };

export type ErrorCode = "bad_request" | "too_large" | "unsupported" | "not_ready" | "internal";
export type ControlCommand = string;
export type CommandInfo = { name: string; args?: string; summary: string; usage: string };
export type PresetInfo = { name: string; label?: string; model: string; thinking?: string };
export const MAIN_THREAD = "main";
export type ThreadId = string;
export type ThreadOrigin = { thread: ThreadId; messageId: string };
/** A side thread's short display badge, picked by the gateway's classifier from fixed lists. */
export type ThreadBadge = { emoji: string; verb: string };
export type ThreadInfo = {
  id: ThreadId; title: string; archived: boolean; archivedReason?: "manual" | "idle";
  /** Absent until the gateway classifies the thread; `main` is never badged. */
  badge?: ThreadBadge;
  origin?: ThreadOrigin; createdAt: string; lastAt: string;
};

export type Request =
  | { type: "req"; id: string; op: "hello"; v: 2; cursor: number | null }
  | { type: "req"; id: string; op: "send"; key: string; text: string; thread?: ThreadId; attachments?: string[] }
  | { type: "req"; id: string; op: "ack"; cursor: number }
  | { type: "req"; id: string; op: "control"; command: ControlCommand; args?: string; thread?: ThreadId }
  | { type: "req"; id: string; op: "ping" }
  | { type: "req"; id: string; op: "threads"; query?: string }
  | { type: "req"; id: string; op: "thread.create"; key: string; title?: string; from?: ThreadOrigin; requireActiveContext?: true }
  | { type: "req"; id: string; op: "thread.rename"; thread: ThreadId; title: string }
  | { type: "req"; id: string; op: "thread.archive"; thread: ThreadId; archived: boolean }
  | { type: "req"; id: string; op: "push.key" }
  | { type: "req"; id: string; op: "push.subscribe"; subscription: PushSubscriptionInfo }
  | { type: "req"; id: string; op: "push.unsubscribe" }
  | { type: "req"; id: string; op: "answer"; thread: ThreadId; question: string; option: QuestionOptionId }
  | { type: "req"; id: string; op: "react"; thread?: ThreadId; message: string; emoji: Reaction | null }
  | { type: "req"; id: string; op: "read"; thread: ThreadId; upTo: number }
  | { type: "req"; id: string; op: "tasks"; thread?: ThreadId }
  | { type: "req"; id: string; op: "task.cancel"; thread?: ThreadId; task: string };

export type PushSubscriptionInfo = { endpoint: string; keys: { p256dh: string; auth: string } };
export type PushKeyResult = { key: string };
/** Content-free Web Push payload; never message text. */
export type PushPayload = { v: 2; thread: ThreadId; unread: number };

export type HelloResult = {
  v: 2; device: string; head: number | null; agent: string; commands: CommandInfo[]; presets: PresetInfo[]; uploads: boolean;
  /** Present and true only when the gateway accepts voice calls on `GET /v1/voice`. */
  voice?: true;
  /** With `voice`: the preset (from `presets`) the app selects on a call's own thread (`app.voice.preset`). */
  voicePreset?: string;
};
export type SendResult = { duplicate: boolean };
export type ThreadsResult = { threads: ThreadInfo[] };
export type ThreadCreateResult = { thread: ThreadId; duplicate: boolean };

export type ErrorResponse = { type: "res"; id: string; ok: false; error: ErrorCode };
/** Any reply, without knowing its request; prefer `ResponseMap[op]`, which is exact per op. */
export type Response =
  | ({ type: "res"; id: string; ok: true } & Partial<HelloResult & SendResult & ThreadsResult & ThreadCreateResult & PushKeyResult & AnswerResult & TasksResult & TaskCancelResult>)
  | ErrorResponse;

export type MessageEvent = {
  type: "event"; event: "message"; cursor: number; thread: ThreadId; id: string;
  role: "user" | "assistant" | "notice"; text: string; at: string; key?: string;
  /** Files sent with this message (first part only when split). */
  attachments?: AttachmentInfo[];
  /** Assistant only: the turn's tool steps (first part only when split). */
  steps?: ActivityStep[];
  omitted?: number;
  /** Present only on a split message: part `i` (from 0) of `n`. */
  part?: { i: number; n: number };
};
/** Why a `failed` turn's model request failed; absent for any other failure. */
export type ModelFailureReason = "quota" | "auth" | "rate_limit" | "model";
export type SettledEvent = {
  type: "event"; event: "settled"; cursor: number; thread: ThreadId; key: string;
  outcome: "answered" | "failed" | "aborted";
  reason?: ModelFailureReason;
};
export type DividerEvent = { type: "event"; event: "divider"; cursor: number; thread: ThreadId; at: string; reason: "new" | "idle" };
export type PreviewEvent = { type: "event"; event: "preview"; thread: ThreadId; key: string; text: string };
export type StatusEvent = {
  type: "event"; event: "status"; thread: ThreadId;
  state: "idle" | "queued" | "thinking" | "tool" | "error"; label?: string;
};

export type ThreadEvent = { type: "event"; event: "thread"; cursor: number; thread: ThreadInfo };

export type QuestionOptionId = "a" | "b" | "c" | "d";
export type QuestionOption = { id: QuestionOptionId; label: string; description?: string };
export type QuestionEvent = {
  type: "event"; event: "question"; cursor: number; thread: ThreadId; id: string; prompt: string;
  options: QuestionOption[]; expiresAt: string;
  state: "open" | "answered" | "expired" | "cancelled" | "unknown"; answer?: QuestionOptionId;
};
export type AnswerResult = { accepted: boolean };

/** The owner's reaction palette (protocol v2, Reactions). */
export const REACTIONS = ["👍", "👎", "❤️", "😂", "🤔", "🎉"] as const;
export type Reaction = (typeof REACTIONS)[number];
export type ReactionEvent = {
  type: "event"; event: "reaction"; cursor: number; thread: ThreadId; message: string; by: "owner"; emoji: Reaction | null;
};

/** The owner read `thread` up to cursor `upTo` on some device; every device shares it (v2.md, Read state). */
export type ReadEvent = { type: "event"; event: "read"; cursor: number; thread: ThreadId; upTo: number };

export type TaskInfo = {
  id: string; kind: "worker" | "cron"; title: string;
  state: "running" | "queued" | "scheduled" | "done" | "failed" | "cancelled";
  createdAt: string; nextAt?: string; lastAt?: string; detail?: string;
};
export type TasksResult = { tasks: TaskInfo[] };
export type TaskCancelResult = { outcome: "cancelled" | "finished" | "unknown" };

export type ActivityStep = {
  id: string; tool: string; state: "running" | "done" | "failed"; startedAt: string; endedAt?: string;
};
export type ActivityEvent = {
  type: "event"; event: "activity"; thread: ThreadId; key: string; steps: ActivityStep[]; omitted?: number;
};

export type LoginEvent = { type: "event"; event: "login"; thread: ThreadId; server: string; url: string; expiresAt: string };

/**
 * The current preset of one thread. `request` names the applied `model` control that pushed this
 * event (the control's client request id), so a client can confirm its own switch; the replay and
 * snapshot pushes after `hello` or `thread.create` never carry it.
 */
export type ModelEvent = { type: "event"; event: "model"; thread: ThreadId; preset: string | null; request?: string };

export type DurableEvent = MessageEvent | SettledEvent | DividerEvent | ThreadEvent | QuestionEvent | ReactionEvent | ReadEvent;
export type Event = DurableEvent | PreviewEvent | StatusEvent | ModelEvent | ActivityEvent | LoginEvent;
export type ServerFrame = Response | Event;

export type AttachmentInfo = {
  id: string; name: string; type: string; size: number; kind: "image" | "audio" | "file" | "artifact";
  /** Images only: the pixel size of `GET /v1/files/<id>?view=preview` (v2.md, Files). */
  preview?: { width: number; height: number };
};
export type UploadResult = { id: string };
export type UploadError = "bad_request" | "unsupported" | "unauthorized" | "too_large" | "rate_limited";

export type AskRequest = { text: string; thread?: ThreadId; key?: string };
export type AskResult =
  | { outcome: "answered"; text: string }
  | { outcome: "failed" | "aborted" }
  | { outcome: "pending"; key: string };

export type PairRequest = { code: string; label: string };
export type PairError = "bad_request" | "invalid_code" | "rate_limited";

type NoResult = Record<never, never>;
/** Each request's `ok: true` result fields (v2.md, Requests). */
export interface ResultMap {
  hello: HelloResult; send: SendResult; ack: NoResult; control: NoResult; ping: NoResult;
  threads: ThreadsResult; "thread.create": ThreadCreateResult; "thread.rename": NoResult; "thread.archive": NoResult;
  "push.key": PushKeyResult; "push.subscribe": NoResult; "push.unsubscribe": NoResult;
  answer: AnswerResult; react: NoResult; read: NoResult; tasks: TasksResult; "task.cancel": TaskCancelResult;
}
/** The reply to one request op. Fields are as the gateway sends them; a client still checks them. */
export type ResponseMap = {
  [Op in Request["op"]]: ({ type: "res"; id: string; ok: true } & ResultMap[Op]) | ErrorResponse;
};

// -- Wire codec shared by the gateway and the app (pure, no dependencies) ----------------------
//
// One narrow codec surface over internal schema tables: `parseWire(kind, raw)` decodes each
// durable wire shape and `validWireField(field, value)` applies the shared field rules. Field
// rules and event decoders stay private so callers depend only on the named shapes and bounds.

/** Bidirectional overrides and isolates: never in a label, name or title. */
const BIDI = /[\u202a-\u202e\u2066-\u2069]/u;
/**
 * Code points U+0020–U+007E and U+00A0–U+FFFF: no C0/C1 controls or DEL, and nothing outside
 * the Basic Multilingual Plane (so no emoji such as U+1F600). Other format characters (e.g.
 * U+200B) and U+2028/U+2029 are not excluded by this class; the gateway has always accepted them.
 */
const PRINTABLE = /^[\x20-\x7e\u00a0-\uffff]+$/u;

const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isCursor = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isText = (v: unknown): v is string => typeof v === "string";
const isId = (v: unknown): v is string => typeof v === "string" && v !== "";
const oneOf = <T extends string>(v: unknown, values: readonly T[]): v is T =>
  typeof v === "string" && (values as readonly string[]).includes(v);
const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

const ATTACHMENT_KINDS = ["image", "audio", "file", "artifact"] as const;

/** A positive pixel count a layout can use. */
const pixels = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000;

function parseAttachments(raw: unknown): AttachmentInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.slice(0, LIMITS.maxAttachments).flatMap((item): AttachmentInfo[] => {
    const f = record(item);
    if (!f || !isText(f.id) || !LIMITS.uploadIdPattern.test(f.id) || !isText(f.name) || !isText(f.type) ||
        typeof f.size !== "number" || !Number.isSafeInteger(f.size) || f.size < 0 || !oneOf(f.kind, ATTACHMENT_KINDS)) return [];
    const preview = record(f.preview);
    const dims = preview && pixels(preview.width) && pixels(preview.height)
      ? { preview: { width: preview.width, height: preview.height } } : {};
    return [{ id: f.id, name: f.name, type: f.type, size: f.size, kind: f.kind, ...dims }];
  });
  return out.length ? out : undefined;
}

/** One badge field: 1–`max` code points, printable (no control, line or paragraph separator or
 * other format character) and not blank. */
function badgeText(value: unknown, max: number): value is string {
  if (typeof value !== "string") return false;
  const length = Array.from(value).length;
  return length > 0 && length <= max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && !/^\s+$/u.test(value);
}

function validThreadId(value: unknown): value is ThreadId {
  return typeof value === "string" && LIMITS.threadIdPattern.test(value);
}

function validThreadBadge(value: unknown): value is ThreadBadge {
  const badge = record(value);
  return badge !== undefined && badgeText(badge.emoji, LIMITS.threadBadgeEmojiChars) &&
    badgeText(badge.verb, LIMITS.threadBadgeVerbChars);
}

function validPresetToken(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f-\u009f\s]/u.test(value) && !BIDI.test(value);
}

/** A wire field name a shared validator accepts; each rule is applied once in the internal table. */
export type WireField =
  | "thread-id"
  | "thread-title"
  | "device-label"
  | "agent-name"
  | "pair-code"
  | "preset-name"
  | "preset-model";

const FIELD_RULES: Readonly<Record<WireField, (value: string) => boolean>> = {
  "thread-id": (value) => LIMITS.threadIdPattern.test(value),
  /**
   * A thread title: 1–80 code points, not blank, and no character of Unicode category C (controls,
   * format characters such as ZWJ, private use, unassigned, lone surrogates) or Zl/Zp. Emoji are
   * allowed unless they need a joiner or variation selector of category Cf.
   */
  "thread-title": (value) => Array.from(value).length <= LIMITS.threadTitleChars &&
    value.trim() !== "" && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value),
  /**
   * A device label: 1–40 UTF-16 units of `PRINTABLE` (BMP only, no C0/C1 controls), no bidi
   * override or isolate, and no leading or trailing whitespace.
   */
  "device-label": (value) => value.length >= LIMITS.labelMinChars && value.length <= LIMITS.labelMaxChars &&
    value.trim() === value && PRINTABLE.test(value) && !BIDI.test(value),
  /**
   * `hello.agent`, the gateway's display name: 1–40 UTF-16 units of `PRINTABLE` (BMP only, no C0/C1
   * controls), no bidi override or isolate, not blank; inner and outer spaces are allowed.
   */
  "agent-name": (value) => value.length > 0 && value.length <= LIMITS.agentNameMaxChars &&
    value.trim() !== "" && PRINTABLE.test(value) && !BIDI.test(value),
  "pair-code": (value) => value.length === LIMITS.pairCodeChars &&
    [...value].every((c) => PAIR_ALPHABET.includes(c)),
  "preset-name": (value) => validPresetToken(value, LIMITS.presetNameChars),
  "preset-model": (value) => validPresetToken(value, LIMITS.presetModelChars),
};

/** Validate one shared wire field, without exposing each field's rule as a separate operation. */
export function validWireField(field: WireField, value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(FIELD_RULES, field) && FIELD_RULES[field](value);
}

/** One pairing code as typed: upper-cased, anything outside `PAIR_ALPHABET` dropped, bounded. */
export function normalizePairCode(input: string): string {
  return [...input.toUpperCase()].filter((c) => PAIR_ALPHABET.includes(c)).join("").slice(0, LIMITS.pairCodeChars);
}

/**
 * `hello.presets` as a client reads it: well-formed, uniquely named entries within the bounds the
 * gateway projects them with; `undefined` when the field is absent or not a list.
 */
function parsePresets(raw: unknown): PresetInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" &&
    v.length <= LIMITS.presetLabelChars && !/[\p{Cc}]/u.test(v);
  const out: PresetInfo[] = [];
  for (const p of raw) {
    if (out.length >= LIMITS.maxPresets) break;
    if (!p || typeof p !== "object") continue;
    const { name, label, model, thinking } = p as Record<string, unknown>;
    if (typeof name !== "string" || !validWireField("preset-name", name) || seen.has(name) ||
        typeof model !== "string" || !validWireField("preset-model", model) ||
        (label !== undefined && !text(label)) || (thinking !== undefined && !text(thinking))) continue;
    seen.add(name);
    out.push({ name, model, ...(label ? { label } : {}), ...(thinking ? { thinking } : {}) });
  }
  return out;
}

/** Well-formed `ActivityStep`s, bounded by `maxActivitySteps`/`activityToolChars`; the rest dropped. */
function parseActivitySteps(raw: unknown): ActivityStep[] {
  if (!Array.isArray(raw)) return [];
  const out: ActivityStep[] = [];
  for (const item of raw.slice(0, LIMITS.maxActivitySteps)) {
    const step = record(item);
    if (!step) continue;
    const { id, tool, state, startedAt, endedAt } = step;
    if (!isId(id) || !isId(tool) || !oneOf(state, ["running", "done", "failed"] as const) || !isIso(startedAt)) continue;
    out.push({
      id: id.slice(0, LIMITS.activityStepIdChars), tool: tool.slice(0, LIMITS.activityToolChars), state, startedAt,
      ...(isIso(endedAt) ? { endedAt } : {}),
    });
  }
  return out;
}

/** One well-formed `ThreadInfo` (a `thread` event or a `threads` reply entry), or `undefined`. */
function parseThreadInfo(raw: unknown): ThreadInfo | undefined {
  const t = record(raw);
  if (!t || !validThreadId(t.id) || !isText(t.title) || typeof t.archived !== "boolean" ||
      !isText(t.createdAt) || !isText(t.lastAt)) return undefined;
  const origin = record(t.origin);
  if (t.origin !== undefined && (!origin || !validThreadId(origin.thread) || !isId(origin.messageId))) return undefined;
  if (t.archivedReason !== undefined && !oneOf(t.archivedReason, ["manual", "idle"] as const)) return undefined;
  // A badge is display metadata for a side thread only: `main` never carries one, not even from a
  // gateway or state file that sends one anyway.
  if (t.badge !== undefined && (t.id === MAIN_THREAD || !validThreadBadge(t.badge))) return undefined;
  const badge = t.badge as ThreadBadge | undefined;
  return {
    id: t.id, title: t.title, archived: t.archived, createdAt: t.createdAt, lastAt: t.lastAt,
    ...(t.archivedReason === undefined ? {} : { archivedReason: t.archivedReason }),
    ...(badge === undefined ? {} : { badge: { emoji: badge.emoji, verb: badge.verb } }),
    ...(origin ? { origin: { thread: origin.thread as ThreadId, messageId: origin.messageId as string } } : {}),
  };
}

const QUESTION_OPTION_IDS = ["a", "b", "c", "d"] as const;

type EventPayloadParser = (
  f: Record<string, unknown>,
  cursor: number,
  thread: ThreadId,
) => DurableEvent | undefined;

/** One decoder per non-thread durable event kind; unknown kinds fall through to undefined. */
const EVENT_PAYLOAD_PARSERS: Readonly<Record<string, EventPayloadParser>> = {
  message: (f, cursor, thread) => {
    if (!isId(f.id) || !oneOf(f.role, ["user", "assistant", "notice"] as const) || !isText(f.text) || !isText(f.at)) return;
    const part = record(f.part);
    const validPart = part && Number.isSafeInteger(part.n) && Number.isSafeInteger(part.i) &&
      (part.i as number) >= 0 && (part.i as number) < (part.n as number) && (part.n as number) <= LIMITS.maxMessageParts;
    if (f.part !== undefined && !validPart) return undefined;
    const attachments = parseAttachments(f.attachments);
    const steps = f.role === "assistant" ? parseActivitySteps(f.steps) : [];
    const omitted = typeof f.omitted === "number" && Number.isSafeInteger(f.omitted) && f.omitted > 0 ? f.omitted : undefined;
    return {
      type: "event", event: "message", cursor, thread, id: f.id, role: f.role, text: f.text, at: f.at,
      ...(isText(f.key) ? { key: f.key } : {}),
      ...(attachments ? { attachments } : {}),
      ...(steps.length ? { steps } : {}),
      ...(steps.length && omitted !== undefined ? { omitted } : {}),
      ...(validPart ? { part: { i: part.i as number, n: part.n as number } } : {}),
    };
  },
  settled: (f, cursor, thread) => {
    if (!isText(f.key) || !oneOf(f.outcome, ["answered", "failed", "aborted"] as const)) return;
    return {
      type: "event", event: "settled", cursor, thread, key: f.key, outcome: f.outcome,
      ...(f.outcome === "failed" && oneOf(f.reason, ["quota", "auth", "rate_limit", "model"] as const) ? { reason: f.reason } : {}),
    };
  },
  divider: (f, cursor, thread) => {
    if (!isText(f.at) || !oneOf(f.reason, ["new", "idle"] as const)) return;
    return { type: "event", event: "divider", cursor, thread, at: f.at, reason: f.reason };
  },
  reaction: (f, cursor, thread) => {
    if (!isId(f.message) || f.by !== "owner" || (f.emoji !== null && !oneOf(f.emoji, REACTIONS))) return;
    return { type: "event", event: "reaction", cursor, thread, message: f.message, by: "owner", emoji: f.emoji };
  },
  read: (f, cursor, thread) => {
    if (!isCursor(f.upTo) || f.upTo >= cursor) return;
    return { type: "event", event: "read", cursor, thread, upTo: f.upTo };
  },
  question: (f, cursor, thread) => {
    if (!isText(f.id) || !LIMITS.questionIdPattern.test(f.id) || !isText(f.prompt) || !isText(f.expiresAt) ||
        !oneOf(f.state, ["open", "answered", "expired", "cancelled", "unknown"] as const) || !Array.isArray(f.options)) return;
    const options: QuestionOption[] = [];
    for (const item of f.options) {
      const o = record(item);
      if (!o || !oneOf(o.id, QUESTION_OPTION_IDS) || !isText(o.label)) return undefined;
      options.push({ id: o.id, label: o.label, ...(isText(o.description) ? { description: o.description } : {}) });
    }
    if (options.length === 0) return undefined;
    return {
      type: "event", event: "question", cursor, thread, id: f.id, prompt: f.prompt, options, expiresAt: f.expiresAt,
      state: f.state, ...(oneOf(f.answer, QUESTION_OPTION_IDS) ? { answer: f.answer } : {}),
    };
  },
};

/**
 * One durable server event (`message`, `settled`, `divider`, `reaction`, `read`, `question`, `thread`), or
 * `undefined` when a required field is missing or malformed. Malformed optional fields are dropped
 * rather than refusing the event. The result holds only known fields, so it is safe to persist.
 */
function parseDurableEvent(raw: unknown): DurableEvent | undefined {
  const f = record(raw);
  if (!f || f.type !== "event" || !isCursor(f.cursor)) return undefined;
  const cursor = f.cursor;
  if (f.event === "thread") {
    const thread = parseThreadInfo(f.thread);
    return thread && { type: "event", event: "thread", cursor, thread };
  }
  if (!validThreadId(f.thread)) return undefined;
  const parsePayload = typeof f.event === "string" && Object.hasOwn(EVENT_PAYLOAD_PARSERS, f.event)
    ? EVENT_PAYLOAD_PARSERS[f.event]
    : undefined;
  return parsePayload?.(f, cursor, f.thread);
}

/** The decoded shape for one wire parser kind. */
export interface WireParsed {
  "durable-event": DurableEvent | undefined;
  "thread-info": ThreadInfo | undefined;
  "activity-steps": ActivityStep[];
  "presets": PresetInfo[] | undefined;
}

export type WireParseKind = keyof WireParsed;

const WIRE_PARSERS: { [K in WireParseKind]: (raw: unknown) => WireParsed[K] } = {
  "durable-event": parseDurableEvent,
  "thread-info": parseThreadInfo,
  "activity-steps": parseActivitySteps,
  "presets": parsePresets,
};

/** Decode one wire value through the shared schema table, preserving each shape's fallback rule. */
export function parseWire<K extends WireParseKind>(kind: K, raw: unknown): WireParsed[K] {
  return Object.hasOwn(WIRE_PARSERS, kind) ? WIRE_PARSERS[kind](raw) : undefined as WireParsed[K];
}

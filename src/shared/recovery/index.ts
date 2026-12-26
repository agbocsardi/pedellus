import type { PortConfig } from "../../types/config.js";
import type { Draft } from "@earendil-works/chord";
import { CONTEXT_SECTION_KEYS } from "../../types/context.js";
import type { CronDeliveryRecord } from "../../types/cron-delivery.js";
import { createHash } from "node:crypto";
import { isChordError } from "@earendil-works/chord";
import { processLock } from "@earendil-works/chord/node";
import type { Context } from "@earendil-works/chord";
import { withoutAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineDoc,
  Harness,
  LiveDoc,
  type ConversationId,
  type Cursor,
  type EntryId,
  type Harness as HarnessType,
  type Storage,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";

import { assertExistingDatabaseFileForRecovery, prepareDataDirectory } from "../storage/store.js";
import { openFullSyncNodeSqliteStorage } from "../storage/sqlite.js";

/**
 * Stopped-store inspection and explicit cancellation of prepared dispatches.
 *
 * Normal gateway startup no longer refuses solely because such a dispatch exists: after its prepared
 * model passes the configured authority scan, the open cancels it through the same native
 * `abortTask` and records one durable interruption notice. These functions remain the owner fallback
 * for an unsupported or failed automatic path (for example a full interruption record, an abort mark
 * that did not persist, or a prepared model outside `allowedModels`).
 */
const RECOVERY_FINGERPRINT_VERSION = "nanobot.prepared-context-recovery.v2";


/** Expected failure of owner-driven recovery, safe to show without suppressing context. */
export class PreparedContextRecoveryError extends Error {
  override name = "PreparedContextRecoveryError";
}

export interface ContextRecoveryOptions {
  /**
   * Model catalog used only to construct the paused Harness. Recovery itself
   * never dispatches, resumes, or authorizes a model; the default empty catalog
   * works offline and needs no credentials. A later gateway open still uses its
   * own authoritative `allowedModels` and model catalog.
   */
  readonly models?: Models;
}

/** One live provider dispatch whose pinned context still contains Nanobot sections. */
export interface PreparedContextBlock {
  readonly taskId: number;
  readonly kind: "pi.generation" | "pi.compaction";
  readonly conversationId: ConversationId;
  readonly phase: "request" | "poll" | "summarize";
  /** Pinned cutoff (generation) or tail (compaction) entry ID. */
  readonly at: number;
  /** What durable state records about this dispatch's provider response. */
  readonly response: PreparedResponseEvidence;
  /**
   * SHA-256 of the fingerprint version, task ID, kind, conversation ID, phase,
   * pinned entry ID, pinned attempt, and response evidence. It does not bind the
   * rest of the checkpoint.
   */
  readonly fingerprint: string;
}

/** Exact task identity copied from a prior `listPreparedContextBlocks` result. */
export interface PreparedContextBlockTarget {
  readonly taskId: number;
  readonly fingerprint: string;
}

export interface PreparedContextCancelResult {
  /**
   * Re-read after `abortTask`: `abort-marked` is durable and live, `terminal`
   * already settled, and `orphaned` settled because no registered definition can
   * take the task (for example an unsupported persisted version).
   */
  readonly status: "abort-marked" | "terminal" | "orphaned";
  readonly taskId: number;
}

interface OpenedRecovery {
  readonly harness: HarnessType;
  readonly releaseLock: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fingerprint(replay: PreparedContextReplay, response: PreparedResponseEvidence): string {
  return createHash("sha256")
    .update(JSON.stringify([
      RECOVERY_FINGERPRINT_VERSION,
      replay.id,
      replay.kind,
      replay.conversationId,
      replay.phase,
      replay.at,
      replay.attempt,
      response,
    ]))
    .digest("hex");
}

async function openRecoveryHarness(
  config: PortConfig,
  context: Context,
  options: ContextRecoveryOptions,
): Promise<OpenedRecovery> {
  let dbPath: string;
  try {
    ({ dbPath } = await prepareDataDirectory(config, { requireExistingDatabase: true }));
  } catch (error) {
    throw new PreparedContextRecoveryError(
      `Cannot open recovery store: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let releaseLock;
  try {
    releaseLock = await processLock(`nanobot:${dbPath}`);
  } catch (error) {
    if (isChordError(error) && error.reason === "locked") {
      throw new PreparedContextRecoveryError(
        "Recovery cannot acquire the store lock because another live owner holds it. " +
        "Stop the running gateway process before inspecting or cancelling prepared tasks.",
      );
    }
    throw error;
  }
  let storage: Storage | undefined;
  try {
    await assertExistingDatabaseFileForRecovery(dbPath);
    storage = await openFullSyncNodeSqliteStorage(dbPath, context);
    const models = options.models ?? createModels({
      authContext: { env: async () => undefined, fileExists: async () => false },
    });
    const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
    return { harness, releaseLock };
  } catch (error) {
    try {
      const cleanup = withoutAbortSignal(context);
      if (storage) await storage.close(cleanup);
    } finally {
      await releaseLock();
    }
    throw error;
  }
}

async function closeRecoveryHarness(opened: OpenedRecovery, context: Context): Promise<void> {
  try {
    await opened.harness.close(withoutAbortSignal(context));
  } finally {
    await opened.releaseLock();
  }
}

async function collectPreparedContextBlocks(
  harness: HarnessType,
  context: Context,
): Promise<PreparedContextBlock[]> {
  const prepared: PreparedContextReplay[] = [];
  await harness.commit(async (tx) => {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({}, 1000, cursor);
      for (const task of page.items) {
        const replay = preparedContextReplay(task);
        if (replay !== undefined) prepared.push(replay);
      }
      cursor = page.next;
    } while (cursor !== undefined);
  }, context);

  const blocks: PreparedContextBlock[] = [];
  for (const replay of prepared) {
    const conversation = await harness.conversation(replay.conversationId, context);
    if (!conversation) {
      throw new PreparedContextRecoveryError(
        `Cannot inspect prepared ${replay.kind} task ${replay.id}: its conversation is missing`,
      );
    }
    const view = await conversation.context(context, { at: replay.at as EntryId });
    if (!hasPersistedNanobotContext(view.messages)) continue;
    const response = preparedResponseEvidence(
      replay,
      await harness.snapshot(LiveDoc, replay.conversationId, context),
    );
    blocks.push({
      taskId: replay.id,
      kind: replay.kind,
      conversationId: replay.conversationId,
      phase: replay.phase,
      at: replay.at,
      response,
      fingerprint: fingerprint(replay, response),
    });
  }
  blocks.sort((left, right) => left.taskId - right.taskId);
  return blocks;
}

/**
 * List prepared generation request/poll or compaction summarize dispatches that
 * still pin historical Nanobot context. Opens the store under the gateway's
 * process lock and never resumes scheduling, so no provider request, tool,
 * policy, or transcript write is performed. Native Harness open recovery may still
 * move a crashed running task to pending and increment its restart counter. The
 * conservative guard also reports an unchanged host snapshot, and it reports what
 * durable state records about each dispatch's provider response.
 */
export async function listPreparedContextBlocks(
  config: PortConfig,
  context: Context,
  options: ContextRecoveryOptions = {},
): Promise<readonly PreparedContextBlock[]> {
  const opened = await openRecoveryHarness(config, context, options);
  try {
    return await collectPreparedContextBlocks(opened.harness, context);
  } finally {
    await closeRecoveryHarness(opened, context);
  }
}

function validateTarget(target: PreparedContextBlockTarget): void {
  if (!isRecord(target) || !Number.isSafeInteger(target.taskId) || target.taskId < 1 ||
      typeof target.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(target.fingerprint)) {
    throw new PreparedContextRecoveryError(
      "Cancellation requires a taskId and the exact fingerprint returned by listPreparedContextBlocks",
    );
  }
}

/**
 * Durably abort exactly one prepared dispatch after revalidating its current
 * fingerprint. No scheduling is resumed and no checkpoint is rewritten: the
 * native abort mark is persisted, and the next `openGateway` runs the native
 * abort protocol before any provider phase. `abortTask` can also settle a task
 * as terminal/orphaned immediately, so the result is read back rather than
 * inferred from the native return value. Cancelling is the only supported
 * reconciliation; a pinned request cannot be safely re-rendered in place.
 */
export async function cancelPreparedContextBlock(
  config: PortConfig,
  target: PreparedContextBlockTarget,
  context: Context,
  options: ContextRecoveryOptions = {},
): Promise<PreparedContextCancelResult> {
  validateTarget(target);
  const opened = await openRecoveryHarness(config, context, options);
  try {
    const blocks = await collectPreparedContextBlocks(opened.harness, context);
    const match = blocks.find((block) => block.taskId === target.taskId);
    if (!match) {
      throw new PreparedContextRecoveryError(
        `Task ${target.taskId} is not a live prepared dispatch with historical Nanobot context`,
      );
    }
    if (match.fingerprint !== target.fingerprint) {
      throw new PreparedContextRecoveryError(
        `Task ${target.taskId} changed since inspection; list blocked dispatches again before cancelling`,
      );
    }
    await opened.harness.abortTask(target.taskId as TaskId, context);
    const task = await opened.harness.getTask(target.taskId as TaskId, context);
    if (!task) {
      throw new PreparedContextRecoveryError(
        `Task ${target.taskId} disappeared while it was being cancelled`,
      );
    }
    if (task.state.status === "terminal") {
      return {
        status: task.state.outcome.status === "orphaned" ? "orphaned" : "terminal",
        taskId: target.taskId,
      };
    }
    if (task.abortRequested === true) return { status: "abort-marked", taskId: target.taskId };
    throw new PreparedContextRecoveryError(
      `Task ${target.taskId} is live but did not accept an abort mark; refusing to report success`,
    );
  } finally {
    await closeRecoveryHarness(opened, context);
  }
}

/**
 * Prepared provider dispatches are the only task phases that replay pinned
 * provider state on resume. A generation request/poll pins `cutoff`, and a
 * compaction summarize pins `tail`; every other phase re-renders or only
 * performs local work.
 *
 * A compaction `retry` is deliberately not one of them. Its checkpoint is
 * committed only after the previous attempt's provider response arrived and its
 * error was stored, and it still has to commit the `summarize` checkpoint of the
 * next attempt before that attempt can dispatch. A stored `retry` therefore
 * proves that the attempt it would send was never dispatched, so resuming it
 * repeats no unrecorded request and replays no host context.
 */
export interface PreparedContextReplay {
  readonly id: number;
  readonly kind: "pi.generation" | "pi.compaction";
  readonly conversationId: ConversationId;
  readonly at: number;
  readonly phase: "request" | "poll" | "summarize";
  /** The pinned provider attempt, used to read the live attempt marker. */
  readonly attempt: number;
}

/**
 * What Durable's durable state records about a pinned dispatch's provider response.
 * Nothing is claimed as "never dispatched": see `preparedResponseEvidence()`.
 */
export type PreparedResponseEvidence =
  /** A committed partial of this attempt: the provider stream produced content; its remote outcome is unknown. */
  | "partial-response"
  /** A deferred handle is recorded; any fetch attempt or answer may be uncommitted. */
  | "deferred-response"
  /** Nothing durable records whether a provider request was sent or answered. */
  | "unrecorded";

// "nanobot_tools" is no longer rendered, but historical transcripts may still persist it, so it
// stays recognized here to keep prepared-context recovery of those turns intact.
const NANOBOT_CONTEXT_SECTION_KEYS = new Set<string>([...Object.values(CONTEXT_SECTION_KEYS), "nanobot_tools"]);

/** Models selected into checkpoints by Durable's native provider-dispatch tasks. */
export function preparedTaskModel(task: unknown): { provider: string; modelId: string } | undefined {
  if (!isRecord(task) || typeof task.kind !== "string") return undefined;
  const { kind, id } = task;
  if (kind !== "pi.generation" && kind !== "pi.compaction") return undefined;
  if (!isRecord(task.state)) throw new Error(`Cannot safely validate live ${kind} task ${String(id)} state`);
  const { status, checkpoint } = task.state;
  if (status === "terminal" || status === "completing") return undefined;
  if (!["pending", "running", "waiting", "sleeping"].includes(String(status))) {
    throw new Error(`Cannot safely validate live ${kind} task ${String(id)} status ${String(status)}`);
  }
  if (!isRecord(checkpoint) || typeof checkpoint.phase !== "string") {
    throw new Error(`Cannot safely validate live ${kind} task ${String(id)} checkpoint`);
  }
  const phase = checkpoint.phase;
  const hasPreparedRequest = kind === "pi.generation"
    ? phase === "request" || phase === "poll"
    : phase === "summarize" || phase === "retry";
  const hasNoPreparedRequest = kind === "pi.generation"
    ? phase === "prepare" || phase === "retry" || phase === "tools"
    : phase === "select";
  if (hasNoPreparedRequest) return undefined;
  if (!hasPreparedRequest || !isRecord(checkpoint.model) ||
      typeof checkpoint.model.provider !== "string" ||
      typeof checkpoint.model.modelId !== "string") {
    throw new Error(`Cannot safely validate live ${kind} task ${String(id)} checkpoint phase ${phase}`);
  }
  // An abort-marked task runs its abort protocol, never a run phase, so most
  // abort-marked checkpoints do not need the model guard. The exception is a
  // generation poll: its native abort calls models.cancelDeferred, which may be a
  // provider request. Keep that model authoritative even after cancellation.
  if (task.abortRequested === true && !(kind === "pi.generation" && phase === "poll")) return undefined;
  return {
    provider: checkpoint.model.provider,
    modelId: checkpoint.model.modelId,
  };
}

/** The pinned model input of a live generation request/poll or compaction summarize. */
export function preparedContextReplay(task: unknown): PreparedContextReplay | undefined {
  if (!isRecord(task) || (task.kind !== "pi.generation" && task.kind !== "pi.compaction")) return undefined;
  const { id, conversationId, state } = task;
  if (!isRecord(state) || state.status === "terminal" || state.status === "completing" ||
      task.abortRequested === true) return undefined;
  if (!isRecord(state.checkpoint) || typeof state.checkpoint.phase !== "string") {
    throw new Error(`Cannot safely inspect prepared ${task.kind} task ${String(id)} checkpoint`);
  }
  const { phase, attempt } = state.checkpoint;
  // Generation request/poll pin `cutoff`; a compaction summarize pins `tail`.
  const field = task.kind === "pi.generation"
    ? phase === "request" || phase === "poll" ? "cutoff" : undefined
    : phase === "summarize" ? "tail" : undefined;
  if (field === undefined) return undefined;
  const at = state.checkpoint[field];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof conversationId !== "number" || !Number.isSafeInteger(conversationId) ||
      conversationId < 1 || typeof at !== "number" || !Number.isSafeInteger(at) || at < 1 ||
      typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error(`Cannot safely inspect prepared ${task.kind} task ${String(id)} checkpoint`);
  }
  return {
    id,
    kind: task.kind,
    conversationId: conversationId as ConversationId,
    at,
    phase: phase as PreparedContextReplay["phase"],
    attempt,
  };
}

/**
 * What Durable's own durable state records about the provider response of a
 * pinned dispatch, from `pi.live` of its conversation.
 *
 * `request` commits `live.generation = { attempt }` before it calls the provider, but
 * Durable stores that commit like streamed progress (`PROGRESS_COMMIT`), so a crash
 * can lose it, and an absent `pi.live` document too. A missing or different attempt
 * marker therefore no longer proves this attempt was never dispatched, so this
 * reports `unrecorded` instead of claiming a proof it does not have. A committed
 * `message` proves the stream produced content. A
 * `poll` checkpoint records a received deferred handle, not whether a fetch was
 * attempted or answered. Compaction records no dispatch marker at all.
 */
export function preparedResponseEvidence(
  replay: PreparedContextReplay,
  live: unknown,
): PreparedResponseEvidence {
  if (replay.kind === "pi.generation" && replay.phase === "poll") return "deferred-response";
  if (replay.kind !== "pi.generation") return "unrecorded";
  if (live === undefined) return "unrecorded";
  if (!isRecord(live)) {
    throw new Error(`Cannot safely inspect live generation state of prepared task ${replay.id}`);
  }
  const generation = live.generation;
  if (generation === undefined) return "unrecorded";
  if (!isRecord(generation) || typeof generation.attempt !== "number") {
    throw new Error(`Cannot safely inspect live generation state of prepared task ${replay.id}`);
  }
  if (generation.attempt !== replay.attempt) return "unrecorded";
  return generation.message === undefined ? "unrecorded" : "partial-response";
}

/** Whether the pinned model messages still carry a nonempty Nanobot context section. */
export function hasPersistedNanobotContext(messages: readonly unknown[]): boolean {
  const effective = new Map<string, string>();
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "system" || !isRecord(message.sections)) continue;
    for (const [key, value] of Object.entries(message.sections)) {
      if (!NANOBOT_CONTEXT_SECTION_KEYS.has(key)) continue;
      if (value === null) effective.delete(key);
      else if (typeof value === "string") effective.set(key, value);
      else throw new Error(`Cannot safely inspect persisted context section ${key}`);
    }
  }
  return [...effective.values()].some((value) => value.length > 0);
}


/**
 * Automatic startup recovery of one interrupted prepared turn.
 *
 * A prepared dispatch that pins historical Nanobot context cannot be resumed, so the open cancels
 * it through native `abortTask` instead of refusing to serve. This module owns the small durable
 * record that bridges the native abort and the channel notice, and the notice record itself. It
 * grants no authority: delivery still uses the existing bounded channel outbox, which re-checks the
 * live origin admission and keeps an ambiguous external send held.
 *
 * The notice never enters a transcript, starts a turn or calls a model. It says only what the host
 * knows: the turn was cancelled, stored progress survived, and an already-started external action
 * may have completed without a confirmed result.
 */
export const TURN_INTERRUPTION_NOTICE =
  "Previous turn was interrupted. Recorded progress is preserved, but some actions may have completed " +
  "without confirmation. Ask me to continue.";

/** A compaction is background maintenance, not a user turn: say what was interrupted and that nothing is owed. */
export const COMPACTION_INTERRUPTION_NOTICE =
  "Background context compaction was interrupted. Recorded progress is preserved; no action is needed.";

/** A worker or scheduled run is background work, not the owner's previous turn. */
export const BACKGROUND_INTERRUPTION_NOTICE =
  "Background work was interrupted. Recorded progress is preserved, but some actions may have completed " +
  "without confirmation. Ask me to continue if you still need it.";

/** Memory digestion is host maintenance: the unacknowledged batch is offered again, so nothing is owed. */
export const DIGEST_INTERRUPTION_NOTICE =
  "Background memory digestion was interrupted. Recorded progress is preserved; the unacknowledged batch " +
  "is offered again, so no action is needed.";

export type InterruptedPreparedKind = "pi.generation" | "pi.compaction";

/** The owner-visible class of the surface a cancelled prepared dispatch belonged to. */
export type InterruptionSurface = "chat" | "worker" | "digest" | "scheduled";

/** Record ids in the shared bounded delivery outbox that are host interruption notices, not cron results. */
export const TURN_INTERRUPTION_NOTICE_ID_PREFIX = "host:turn-interrupted:";

/**
 * Pending interruption marks are transient: one is cleared in the same commit that admits its
 * notice. The bound keeps a damaged or repeatedly failing store from growing without limit; a full
 * list refuses automatic recovery instead of dropping the notice silently.
 */
export const TURN_INTERRUPTION_MAX_MARKS = 8;

export type TurnInterruptionMark = {
  readonly taskId: number;
  /** Which prepared dispatch was interrupted; the notice wording must stay truthful about a turn vs compaction. */
  readonly kind: InterruptedPreparedKind;
  /** Mapped chat conversation that owns the originating surface, never a worker/digest/automation target. */
  readonly originConversationId: ConversationId;
  readonly sessionKey: string;
  readonly createdAtMs: number;
};

export type TurnInterruptionMarks = {
  marks: TurnInterruptionMark[];
};

/**
 * Session-scoped, so one read finds every pending mark regardless of conversation. A mark is
 * written before the native abort, so a crash in either window still admits the notice on the next
 * open; it is removed only with the notice admission, so no notice is lost or duplicated by a crash.
 */
export const TurnInterruptionMarksDoc = defineDoc<TurnInterruptionMarks>({
  kind: "nanobot.turn-interruptions",
  version: 1,
  scope: "session",
  initial: () => ({ marks: [] }),
  checkpointWhen: () => true,
});

export type TurnInterruptionMarkAdmission = "added" | "duplicate" | "full";

export type TurnInterruptionOrigin = {
  readonly conversationId: ConversationId;
  readonly sessionKey: string;
  readonly surface: InterruptionSurface;
};

export type InterruptionOriginSources = {
  /** The mapped chat session key of one conversation, or undefined when it is not mapped chat. */
  readonly chatSessionKey: (conversationId: ConversationId) => string | undefined;
  /** The origin this conversation records as a scheduled run's automation target. */
  readonly automationOrigin: (conversationId: ConversationId) => ConversationId | undefined;
  /** The origin and class of the worker or digest task that owns this target conversation. */
  readonly backgroundOrigin: (conversationId: ConversationId) => {
    readonly originConversationId: ConversationId;
    readonly surface: "worker" | "digest";
  } | undefined;
};

/**
 * Fixed, credential-free fault text for a store whose interruption record could not be read. Retiring
 * it keeps startup available; the notices it held are gone, so this is the only remaining evidence.
 */
export const INTERRUPTION_RECORD_DAMAGED_FAULT =
  "an unreadable interruption record was retired so startup could continue; a pending interruption " +
  "notice may have been lost";

/** Owner-visible interruption notices: wording, owning surface, id and outbox record. */
/**
 * Truthful wording for the interrupted class. Compaction is background maintenance wherever it ran;
 * an owner turn keeps its manual continuation suggestion, and background work never claims a turn.
 */
function interruptionNoticeText(kind: InterruptedPreparedKind, surface: InterruptionSurface = "chat"): string {
  if (kind === "pi.compaction") return COMPACTION_INTERRUPTION_NOTICE;
  if (surface === "worker" || surface === "scheduled") return BACKGROUND_INTERRUPTION_NOTICE;
  if (surface === "digest") return DIGEST_INTERRUPTION_NOTICE;
  return TURN_INTERRUPTION_NOTICE;
}

/**
 * The legitimate owning surface of a prepared dispatch, in class order: a mapped chat owns itself,
 * a scheduled-run automation conversation is owned by its origin, and a worker/digest target is
 * owned by the run task that created it. A target with no mapped-chat origin yields none rather than
 * routing a user-facing notice to a task-owned conversation.
 */
export function interruptionOrigin(
  conversationId: ConversationId,
  sources: InterruptionOriginSources,
): TurnInterruptionOrigin | undefined {
  const direct = sources.chatSessionKey(conversationId);
  if (direct !== undefined) return { conversationId, sessionKey: direct, surface: "chat" };
  const automation = sources.automationOrigin(conversationId);
  if (automation !== undefined) {
    const sessionKey = sources.chatSessionKey(automation);
    if (sessionKey !== undefined) return { conversationId: automation, sessionKey, surface: "scheduled" };
  }
  const background = sources.backgroundOrigin(conversationId);
  if (background !== undefined) {
    const sessionKey = sources.chatSessionKey(background.originConversationId);
    if (sessionKey !== undefined) {
      return { conversationId: background.originConversationId, sessionKey, surface: background.surface };
    }
  }
  return undefined;
}

function turnInterruptionNoticeId(taskId: number): string {
  if (!Number.isSafeInteger(taskId) || taskId < 1) {
    throw new Error("Interruption notice requires a positive integer task id");
  }
  return `${TURN_INTERRUPTION_NOTICE_ID_PREFIX}${taskId}`;
}

/** One pending delivery through the existing bounded channel outbox; keyed by task for idempotent admission. */
export function turnInterruptionDelivery(
  sessionKey: string,
  taskId: number,
  createdAtMs: number,
  kind: InterruptedPreparedKind = "pi.generation",
  surface: InterruptionSurface = "chat",
): CronDeliveryRecord {
  if (sessionKey.length === 0) throw new Error("Interruption notice requires an origin session key");
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) {
    throw new Error("Interruption notice requires a valid creation time");
  }
  return {
    id: turnInterruptionNoticeId(taskId),
    sessionKey,
    text: interruptionNoticeText(kind, surface),
    createdAtMs,
    status: "pending",
    nextChunkIndex: 0,
  };
}

/** True for a host interruption notice record, including a settled or held one. */
export function isTurnInterruptionNotice(record: { readonly id?: unknown }): boolean {
  return typeof record.id === "string" && record.id.startsWith(TURN_INTERRUPTION_NOTICE_ID_PREFIX);
}


/** Pending interruption marks bridging the native abort and notice admission. */
/** Strict validation: a mark this build does not understand is never overwritten or guessed. */
export function parseTurnInterruptionMarks(doc: unknown): TurnInterruptionMark[] {
  if (!isRecord(doc) || !Array.isArray(doc.marks)) {
    throw new Error("Stored interruption recovery record is malformed");
  }
  const seen = new Set<number>();
  const marks: TurnInterruptionMark[] = [];
  for (const entry of doc.marks) {
    if (!isRecord(entry)
      || !Number.isSafeInteger(entry.taskId) || (entry.taskId as number) < 1
      || (entry.kind !== "pi.generation" && entry.kind !== "pi.compaction")
      || !Number.isSafeInteger(entry.originConversationId) || (entry.originConversationId as number) < 1
      || typeof entry.sessionKey !== "string" || entry.sessionKey.length === 0
      || !Number.isSafeInteger(entry.createdAtMs) || (entry.createdAtMs as number) < 0) {
      throw new Error("Stored interruption recovery record is malformed");
    }
    if (seen.has(entry.taskId as number)) {
      throw new Error("Stored interruption recovery record repeats a task");
    }
    seen.add(entry.taskId as number);
    marks.push({
      taskId: entry.taskId as number,
      kind: entry.kind,
      originConversationId: entry.originConversationId as ConversationId,
      sessionKey: entry.sessionKey,
      createdAtMs: entry.createdAtMs as number,
    });
  }
  return marks;
}

/** Add one mark without touching an existing one. The caller supplies the validated persisted list. */
export function addTurnInterruptionMark(
  doc: Draft<TurnInterruptionMarks>,
  mark: TurnInterruptionMark,
  max: number = TURN_INTERRUPTION_MAX_MARKS,
): TurnInterruptionMarkAdmission {
  const marks = parseTurnInterruptionMarks(doc);
  if (marks.some((entry) => entry.taskId === mark.taskId)) return "duplicate";
  if (marks.length >= max) return "full";
  doc.marks = [...marks, mark];
  return "added";
}

/** Remove exactly the named task marks; other marks stay untouched. Returns the number removed. */
export function removeTurnInterruptionMarks(doc: Draft<TurnInterruptionMarks>, taskIds: ReadonlySet<number>): number {
  const marks = parseTurnInterruptionMarks(doc);
  const kept = marks.filter((entry) => !taskIds.has(entry.taskId));
  doc.marks = kept;
  return marks.length - kept.length;
}


/**
 * One background run whose internal model-facing terminal report the host suppressed.
 *
 * Startup recovery cancels a prepared dispatch inside a worker or digest target conversation; the
 * owning run then fails and would normally admit its internal result event into the origin chat,
 * which starts a model turn. The owner's policy is one host notice and manual continuation, so the
 * exact run is recorded here before the native abort and consumed by its own terminal commit. That
 * commit and the suppression are atomic, so a reopen, an abort, or a crash between the abort and the
 * notice admission cannot resurrect the report.
 */
export type InterruptedRunReport = {
  readonly runTaskId: number;
  readonly targetConversationId: ConversationId;
  readonly recordedAtMs: number;
};

export type InterruptedRunReports = {
  runs: InterruptedRunReport[];
};

/** Bounded like the marks: one entry per live background run that startup recovery interrupted. */
export const INTERRUPTED_RUN_REPORT_MAX = 8;

export const InterruptedRunReportsDoc = defineDoc<InterruptedRunReports>({
  kind: "nanobot.interrupted-run-reports",
  version: 1,
  scope: "session",
  initial: () => ({ runs: [] }),
  checkpointWhen: () => true,
});

export type InterruptedRunReportAdmission = "added" | "duplicate" | "full";

/** Suppressed startup-interrupted background run reports. */
/** Strict validation: an entry this build does not understand is never overwritten or guessed. */
export function parseInterruptedRunReports(doc: unknown): InterruptedRunReport[] {
  if (!isRecord(doc) || !Array.isArray(doc.runs)) {
    throw new Error("Stored interrupted-run report record is malformed");
  }
  const seen = new Set<number>();
  const runs: InterruptedRunReport[] = [];
  for (const entry of doc.runs) {
    if (!isRecord(entry)
      || !Number.isSafeInteger(entry.runTaskId) || (entry.runTaskId as number) < 1
      || !Number.isSafeInteger(entry.targetConversationId) || (entry.targetConversationId as number) < 1
      || !Number.isSafeInteger(entry.recordedAtMs) || (entry.recordedAtMs as number) < 0) {
      throw new Error("Stored interrupted-run report record is malformed");
    }
    if (seen.has(entry.runTaskId as number)) {
      throw new Error("Stored interrupted-run report record repeats a run");
    }
    seen.add(entry.runTaskId as number);
    runs.push({
      runTaskId: entry.runTaskId as number,
      targetConversationId: entry.targetConversationId as ConversationId,
      recordedAtMs: entry.recordedAtMs as number,
    });
  }
  return runs;
}

export function addInterruptedRunReport(
  doc: Draft<InterruptedRunReports>,
  run: InterruptedRunReport,
  max: number = INTERRUPTED_RUN_REPORT_MAX,
): InterruptedRunReportAdmission {
  const runs = parseInterruptedRunReports(doc);
  if (runs.some((entry) => entry.runTaskId === run.runTaskId)) return "duplicate";
  if (runs.length >= max) return "full";
  doc.runs = [...runs, run];
  return "added";
}

/** True when exactly this run's report is recorded as suppressed. */
function interruptedRunReportPending(
  doc: InterruptedRunReports | undefined,
  runTaskId: number,
  targetConversationId: ConversationId,
): boolean {
  if (doc === undefined) return false;
  try {
    return parseInterruptedRunReports(doc)
      .some((entry) => entry.runTaskId === runTaskId && entry.targetConversationId === targetConversationId);
  } catch {
    return false;
  }
}

/** Remove exactly this run's entry after its terminal commit suppressed the report. */
function consumeInterruptedRunReport(
  doc: Draft<InterruptedRunReports>,
  runTaskId: number,
  targetConversationId: ConversationId,
): boolean {
  const runs = parseInterruptedRunReports(doc);
  const kept = runs.filter((entry) =>
    entry.runTaskId !== runTaskId || entry.targetConversationId !== targetConversationId);
  doc.runs = kept;
  return kept.length !== runs.length;
}

/** Whether an automatic startup interruption suppresses this run's own internal report. */
export async function interruptedRunSuppressed(
  reader: { snapshot(doc: typeof InterruptedRunReportsDoc, context: Context): Promise<unknown> },
  taskId: number,
  target: ConversationId,
  context: Context,
): Promise<boolean> {
  try {
    return interruptedRunReportPending(
      await reader.snapshot(InterruptedRunReportsDoc, context) as Parameters<typeof interruptedRunReportPending>[0],
      taskId,
      target,
    );
  } catch {
    return false;
  }
}

/** Consume the interruption disposition inside the terminal commit, so a reopen cannot resurrect it. */
export async function consumeInterruptedRun(tx: Tx, taskId: number, target: ConversationId): Promise<void> {
  consumeInterruptedRunReport(await tx.doc(InterruptedRunReportsDoc), taskId, target);
}

/**
 * Cron durable job model: the job document, public lifecycle contracts, request admission
 * validation and dedupe, and validated occurrence inputs. Pure model/normalization code shared by
 * the foundation controller, inspection views and failure triage; no task registration or execution.
 */
import { copyJson, type Context, type Draft, type JsonValue } from "@earendil-works/chord";
import { defineDoc } from "@earendil-works/pi-durable";
import type {
  ConversationHandle,
  ConversationId,
  EntryId,
  Extension,
  Harness,
  NextTaskState,
  TaskId,
  Tx,
} from "@earendil-works/pi-durable";
import {
  CRON_DEFAULT_TIME_ZONE,
  CronScheduleError,
  parseCronScheduleRequest,
  parseWatchOptions,
  type CronExpireAction,
  type CronSchedule,
  type CronScheduleRequest,
  type NormalizedWatchOptions,
} from "./cron-schedule.js";
import {
  parseLocalEventInput,
  type LocalEventEmitResult,
  type LocalEventInput,
} from "../events/events.js";
import type { CronDeliveryAdmission, CronDeliveryFault } from "./cron-delivery.js";
import { CRON_ONE_OFF_QUEUE_LIMIT, type CronOneOffQueueEntry } from "./cron-conversations.js";
import type { ConversationCommitter } from "../../shared/background.js";
import { CronRequestError, classifyTreeOf, presetOf } from "./pipeline.js";
import type {
  CronClassifyTree,
  CronClassifier,
  CronCommandRunner,
  CronEventPayload,
  CronFailureTriagePreviousOutcome,
  CronIntent,
  CronJob,
  CronMode,
  CronOccurrenceInput,
  CronOwner,
  CronRoute,
  CronRunCheckpoint,
  CronRunResult,
  CronTriageFailureClass,
  CronTriageGate,
} from "./cron-types.js";

export const terminalCompleted = <S, R>(result: R): NextTaskState<S, R> =>
  ({ status: "terminal", outcome: { status: "completed", result } });
export const terminalAborted = <S, R>(result: R, reason: string): NextTaskState<S, R> =>
  ({ status: "terminal", outcome: { status: "aborted", reason, result } });
export const terminalFailed = <S, R>(result: R, message: string): NextTaskState<S, R> =>
  ({ status: "terminal", outcome: { status: "failed", error: { message }, result } });
export const CRON_EXTENSION_NAME = "nanobot.cron";
export const CRON_TIMER_TASK_NAME = "nanobot.cron.timer";
export const CRON_RUN_TASK_NAME = "nanobot.cron.run";
export const CRON_TRIAGE_TASK_NAME = "nanobot.cron.triage";
export const CRON_JOBS_KIND = "nanobot.cron.jobs";
export const DOC_VERSION = 1;
/** The timer task is unchanged; the run task gained the claim phase that picks its conversation. */
export const TIMER_TASK_VERSION = 1;
export const RUN_TASK_VERSION = 2;
export const TRIAGE_TASK_VERSION = 1;
/** Max failed jobs batched into a single per-origin failure-triage wake-up. */
export const CRON_TRIAGE_MAX_BATCH = 16;
/**
 * Fixed failure text for an occurrence whose one-off conversation already has the bound number of
 * admitted runs. It names no message, provider error or path, and the job record keeps it visible.
 */
export const ONE_OFF_QUEUE_FULL =
  `one-off run queue is full (${CRON_ONE_OFF_QUEUE_LIMIT} admitted runs); this occurrence was not run`;
/**
 * Fixed failure text for an occurrence whose shared one-off queue cannot be read. The document is
 * never guessed at or rewritten: the occurrence is refused with visible text instead of faulting its
 * run task and blocking the job behind a blocked task.
 */
export const ONE_OFF_QUEUE_MALFORMED = "one-off run queue is malformed; this occurrence was not run";
/**
 * How long a cancelled run waits for its automation conversation to go idle. It is a bound, not a
 * guarantee: a provider request that ignores the abort signal can keep running, and the next run
 * then simply queues behind it.
 */
export const CRON_TARGET_ABORT_MS = 5_000;
/**
 * How long an origin-mode occurrence waits before re-checking that its chat may take its input. Avoid
 * placing an occurrence in the chat's native inbox beside an owner steer: a final boundary would place
 * the steer and the occurrence into the next run together, and the scheduled outbox and the chat would
 * then deliver that one committed answer twice. It waits here and rejects admission if a run starts.
 */
export const CRON_ORIGIN_IDLE_RETRY_MS = 1_000;
export const CRON_ORIGIN_IDLE_WAIT_MS = 5 * 60_000;

/** Max length of a stored shell command or pre-check command. */
export const CRON_MAX_COMMAND_CHARS = 4_000;
/** Max caller-supplied timeout for a cron shell command or pre-check, matching HostExecutionEnv. */
export const CRON_MAX_TIMEOUT_SECONDS = 600;
/** Exact MCP registrations one `command` job or `check` gate may be granted. */
export const CRON_MAX_MCP_TOOLS = 16;

export interface CronJobsDocument {
  readonly [key: string]: JsonValue;
  readonly jobs: CronJob[];
  /**
   * The catch-all automation conversation this origin's one-off jobs share. Optional for the same
   * backward-compatibility reason as `CronJob.conversationId`, and created lazily on first use.
   */
  readonly oneOffConversationId?: number | null;
  /**
   * Durable FIFO of admitted one-off runs waiting for that conversation, in admission order. It
   * holds one entry per admitted but unfinished run, so it is bounded by the run queue limit rather
   * than by time or by the number of one-off jobs ever created.
   */
  readonly oneOffQueue?: CronOneOffQueueEntry[];
  /**
   * Single-flight failure-triage task for this origin conversation, when one is live. Coalesces
   * concurrent shell-gate failures so one outage wakes the agent once instead of storming.
   */
  readonly activeTriageTaskId?: number | null;
}

/** One job list per origin conversation. A fork starts empty. */
export const CronJobsDoc = defineDoc<CronJobsDocument>({
  kind: CRON_JOBS_KIND, version: DOC_VERSION, scope: "conversation",
  history: "latest", fork: "initial", initial: () => ({ jobs: [] }),
  checkpointWhen: () => true,
});

/**
 * Whether this origin conversation has a live origin-mode occurrence that could still answer a turn in
 * it: the job's execution task is not terminal, so it is admitted and waiting for an idle chat, or it is
 * currently running here. A `background` occurrence answers in its own task-owned conversation and a
 * digest occurrence submits no input at all, so neither blocks an owner message from steering. This is a
 * predicate over durable records. Reading an absent job document creates its empty incarnation.
 */
export async function originOccurrencePending(tx: Tx, conversationId: ConversationId): Promise<boolean> {
  const doc = await tx.doc(CronJobsDoc, conversationId);
  if (doc.activeTriageTaskId !== undefined && doc.activeTriageTaskId !== null) {
    const triage = await tx.task(doc.activeTriageTaskId as TaskId);
    if (triage !== undefined && triage.state.status !== "terminal") return true;
  }
  for (const job of doc.jobs) {
    if (job.cancelledAtMs !== null || job.mode === "background"
      || job.intent === "digest" || job.intent === "command" || job.intent === "notify") continue;
    if (job.executionTaskId === null) continue;
    const record = await tx.task(job.executionTaskId as TaskId);
    if (record !== undefined && record.state.status !== "terminal") return true;
  }
  return false;
}

/**
 * One pushed local event as a durable task input carries it: the validated event shape from
 * `events.ts`, declared as a type alias so it is plain JSON a stored task input can hold. Every read
 * re-validates it through `parseLocalEventInput` instead of trusting the stored record.
 */
export type CronTimerCheckpoint = { readonly phase: "fire" };
export interface CronTimerResult {
  readonly [key: string]: JsonValue;
  readonly jobId: string;
  readonly scheduledAtMs: number;
  readonly outcome: "admitted" | "skipped" | "expired" | "cancelled" | "superseded" | "missing";
  readonly reason: string | null;
}
/** Immutable input of one per-origin failure-triage task. */
export interface CronTriageInput {
  readonly [key: string]: JsonValue;
  /** Stable request ID (`cron-triage:<uuid>`) used for idempotent submission in the origin chat. */
  readonly triageId: string;
  readonly createdAtMs: number;
}

/**
 * Frozen metadata of one failed job claimed by a triage turn. Stored in the triage task's
 * checkpoint atomically with submission so a crash after submit reattaches and delivers cleanly
 * even if the triage turn itself cancelled or resumed the job.
 */
export interface CronTriageJobItem {
  readonly [key: string]: JsonValue;
  readonly jobId: string;
  readonly runTaskId: number;
  readonly scheduledAtMs: number;
  readonly failedAtMs: number;
  readonly generation: number;
  readonly gate: CronTriageGate;
  readonly failureClass: CronTriageFailureClass;
  readonly exitCode?: number;
  readonly error: string;
  /** Bounded check/event evidence a failed allowQuiet run already committed, for owner fallback. */
  readonly evidence?: string;
  readonly diagnosable: boolean;
  readonly mode: CronMode;
  readonly intent: CronIntent;
  readonly name: string;
  readonly owner: CronOwner;
  readonly route?: CronRoute;
}

export type CronTriageCheckpoint = {
  readonly phase: "triage";
  /** First deferred origin-idle wait, persisted so a reopen cannot restart the wait bound. */
  readonly originWaitStartedAtMs?: number;
  /** Exact batch claimed atomically with the triage submission. */
  readonly batch?: readonly CronTriageJobItem[];
};

export interface CronTriageResult {
  readonly [key: string]: JsonValue;
  readonly triageId: string;
  readonly outcome: "delivered" | "fallback" | "skipped" | "error";
  readonly error: string | null;
}

export interface CronScheduleInput {
  readonly message: string;
  readonly schedule: CronScheduleRequest;
  /** Caller-stable retry key, scoped to the owner and origin conversation. */
  readonly idempotencyKey: string;
  readonly name?: string;
  /** Default `background`: each run gets a fresh, task-owned conversation. */
  readonly mode?: CronMode;
  /** Default `message`; `digest` invokes memory digestion; `command` runs a guarded shell command. */
  readonly intent?: CronIntent;
  /** Named model preset for a `message` job (origin mode: must match the chat's model). */
  readonly preset?: string;
  /** Shell command for `intent: "command"` jobs. */
  readonly command?: string;
  /** Optional pre-check shell command for `intent: "message"` jobs. */
  readonly check?: string;
  /** Optional shell timeout in seconds (1..600) for `command` or `check`. */
  readonly timeoutSeconds?: number;
  /** Exact MCP registrations a `command` job or `check` gate may call through its run's bridge. */
  readonly mcpTools?: readonly string[];
  /** Optional classifier decision tree over `check` output; requires `check` and a classifier. */
  readonly classify?: unknown;
  /**
   * Default `false`. When true, a successful occurrence queues no automatic channel delivery
   * (including an empty answer); a failed occurrence still queues its sanitized notice. It has no
   * effect on a `digest` occurrence, which never queues a delivery either way.
   */
  readonly silent?: boolean;
  /** Default `false`. Lets a check-gated `message` run answer `[QUIET]` to skip its own delivery. */
  readonly allowQuiet?: boolean;
  /**
   * Opt-in delivery route for every result this job queues; validated by the host's
   * `validateRoute`. Refused for a `digest` job, which queues no delivery.
   */
  readonly route?: CronRoute;
  /** Optional watch lifetime: retire after this many real fires (refused on a one-off schedule). */
  readonly maxFires?: number;
  /** Optional watch deadline: retire at this instant instead of running past it. */
  readonly expiresAtMs?: number;
  /** What a passed deadline does. Default `silent`; refused without `expiresAtMs`. */
  readonly onExpire?: CronExpireAction;
}
export interface CronActor {
  readonly owner: CronOwner;
}
/**
 * The committing handle cron needs for a conversation's job document. A tool call and a host both
 * commit conversation-scoped documents, so neither needs the full `Conversation` surface.
 */
export type CronConversationWriter = ConversationCommitter;
/**
 * One run's durable preparation or finalization. Preparation runs in the commit that chooses the
 * run's target conversation; finalization runs in the commit that records the run's terminal result
 * or cancellation. A crash before either commit reruns its callback; a crash after it does not.
 * Preparation runs once per run even when the target conversation is the same one an earlier run
 * used, so authority and workspace context are never carried over from a previous episode.
 */
export interface CronPreparation {
  readonly tx: Tx;
  readonly job: CronJob;
  readonly occurrence: CronOccurrenceInput;
  readonly originConversationId: ConversationId;
  readonly targetConversationId: ConversationId;
  readonly background: boolean;
}
/**
 * Optional durable preparation for one run. It runs in the commit that claims this run's
 * conversation and place in the queue, so its writes, the conversation choice and the queue entry
 * are atomic; a crash before that commit reruns it, and a crash after it does not. A background
 * run's authority therefore lives from that commit until the run's terminal commit, never across
 * runs: a job whose captured tools were narrowed by configuration loses them on its next run.
 */
export type CronPrepare = (preparation: CronPreparation, context: Context) => void | Promise<void>;
/**
 * One run's durable settlement in the same commit that records its terminal result or cancellation,
 * whether the target is the origin conversation (origin mode) or an automation conversation. It is
 * called for every terminal path that already prepared a target, so a host can retire that target's
 * captured authority when `background` is true, and can durably admit delivery for either mode. The
 * foundation itself changes no tool state and performs no external send.
 */
export interface CronFinalization {
  readonly tx: Tx;
  readonly job: CronJob | null;
  readonly occurrence: CronOccurrenceInput;
  readonly originConversationId: ConversationId;
  readonly targetConversationId: ConversationId;
  readonly background: boolean;
  /**
   * Present only for a normal run settlement (success or error); `null` for a rejected, fenced,
   * superseded or cancelled terminal path. A host may durably record delivery here, in the same
   * commit as `lastOutcome`, without re-running or re-reading the model.
   */
  readonly delivery: CronRunDelivery | null;
  /**
   * The origin conversation, bound to this run's invocation, when `delivery` is present. A host may
   * admit a passive write to it in this same commit (before any table write of the commit).
   */
  readonly origin: ConversationHandle | null;
}
/**
 * One normal run settlement. `answerEntryId` identifies the committed final assistant entry in the
 * target conversation, so a channel host can read its text without another model turn.
 */
export interface CronRunDelivery {
  readonly status: "ok" | "error";
  readonly error: string | null;
  readonly answerEntryId: EntryId | null;
  /** Host-produced text for a standalone `command` job (when there is no assistant entry). */
  readonly text?: string;
  /**
   * True when this delivery is a failure-triage turn's final answer replacing the generic failure
   * notice. Never suppressed by `job.silent` (failures always notify).
   */
  readonly triage?: boolean;
  /** Bounded check/event evidence to append to a triage answer or fallback notice. */
  readonly evidence?: string;
  /** Explicit fallback notice kind when the occurrence failed without an assistant answer. */
  readonly notice?: "failed" | "empty";
}
/**
 * Optional finalization of one run's target in the same commit that records its terminal result or
 * cancellation. A host retires a separate target's authority when `background` is true; an
 * origin-mode target keeps the origin's own policy. Either mode may admit a successful final answer
 * to durable delivery here, without another model turn.
 */
export type CronFinalize = (
  finalization: CronFinalization,
  context: Context,
) => void | CronDeliveryAdmission | Promise<void | CronDeliveryAdmission>;

export interface CronScheduleReceipt {
  readonly jobId: string;
  readonly timerTaskId: number | null;
  readonly nextAtMs: number | null;
  readonly deduplicated: boolean;
}
export type CronWithdrawal = "aborted" | "already_placed" | "settled" | "not_found";
export type CronCancellation =
  | {
      readonly status: "cancelled";
      readonly timer: "marked" | "terminal" | null;
      readonly execution: "marked" | "terminal" | null;
      /** Result of withdrawing this occurrence's origin/target submission, when one was known. */
      readonly withdrawn: CronWithdrawal | null;
      /**
       * Post-commit failure while signalling a task or withdrawing queued work. The cancellation
       * itself is durably recorded; callers must not report the operation as failed.
       */
      readonly abortError: string | null;
      readonly job: CronJob;
    }
  | { readonly status: "already_terminal"; readonly job: CronJob }
  | { readonly status: "not_found" }
  | { readonly status: "forbidden" };

export type CronTaskStatus =
  | "pending" | "running" | "waiting" | "sleeping" | "completing"
  | "completed" | "failed" | "aborted" | "faulted" | "orphaned" | "parked" | "missing";
export interface CronTaskSummary {
  readonly taskId: number;
  readonly status: CronTaskStatus;
  readonly scheduledAtMs: number | null;
  readonly error: string | null;
  readonly reason: string | null;
}
/** The target conversation's current generation run, so a blocked target is not hidden. */
export interface CronTargetSummary {
  readonly conversationId: number;
  readonly taskId: number;
  readonly status: CronTaskStatus;
  readonly error: string | null;
  readonly reason: string | null;
}
export type CronResumeResult =
  | {
      readonly status: "resumed";
      readonly job: CronJob;
      /** Null for an event watch with no deadline: it has no timer to arm. */
      readonly timerTaskId: number | null;
      readonly nextAtMs: number | null;
    }
  | { readonly status: "not_found" }
  | { readonly status: "forbidden" }
  | { readonly status: "cancelled"; readonly job: CronJob }
  | { readonly status: "retired"; readonly job: CronJob }
  | { readonly status: "not_paused"; readonly job: CronJob }
  | { readonly status: "refused"; readonly reason: string; readonly job: CronJob };

export type CronJobStatus = CronTaskStatus | "scheduled" | "queued" | "paused" | "cancelled" | "stopped";
/** Job plus state derived from its actual timer and execution tasks. */
export interface CronJobView {
  readonly job: CronJob;
  readonly status: CronJobStatus;
  readonly nextAtMs: number | null;
  readonly timer: CronTaskSummary | null;
  readonly execution: CronTaskSummary | null;
  readonly target: CronTargetSummary | null;
  /** Newest durable delivery fault for this job, sanitized; `null` when none is recorded. */
  readonly deliveryFault: CronDeliveryFault | null;
}

/**
 * Place one native reset boundary before an automation run's own input. The foundation calls it for
 * a background run whose input is not placed yet, so the previous episode stays stored and
 * searchable while the new run's model context starts empty. It must use Durable's own reset, never
 * a trim of stored entries; a host without it starts no boundary and every entry stays in context.
 */
export type CronReset = (conversationId: ConversationId, context: Context) => Promise<void>;

export interface CronFoundationOptions {
  /** Optional durable preparation. Without it no context or tool grant is added. */
  readonly prepare?: CronPrepare;
  /**
   * Optional durable finalization in the run's terminal commit. A separate target's authority is
   * retired when `background` is true; a successful final answer of either mode may be admitted to
   * durable delivery here.
   */
  readonly finalize?: CronFinalize;
  /**
   * Optional host entry for a `digest`-intent occurrence. The foundation passes the authenticated
   * origin conversation, never a task-owned target, and records no user/channel delivery for it;
   * only a failed or cancelled digest run reports an internal issue to that origin's agent, and a
   * successful run is silent.
   */
  readonly digest?: CronDigest;
  /**
   * Optional native reset boundary for one background run. Called only for an occurrence whose own
   * input is not placed yet and whose conversation does not already end at a reset entry, never in
   * origin mode and never for a digest occurrence.
   */
  readonly reset?: CronReset;
  /** The Harness clock (`HarnessOptions.now`); default `Date.now`. */
  readonly now?: () => number;
  /**
   * Whether owner messages are submitted with native steering. Only then can an owner steer and a queued
   * origin occurrence be placed into the same run at one final boundary, so only then does an origin
   * occurrence wait for a completely idle chat instead of queueing in it. Default `false` keeps the
   * historical queueing for hosts that never steer.
   */
  readonly ownerSteering?: boolean;
  /**
   * Host check of a requested delivery route against its configuration and the job's owner; a
   * returned string refuses the request with that fixed text. Without it every route is refused.
   */
  readonly validateRoute?: (route: CronRoute, owner: CronOwner) => string | undefined;
  /**
   * Host check of a requested model preset name; a returned string refuses the request with that
   * fixed text. Without it every preset is refused.
   */
  readonly validatePreset?: (preset: string) => string | undefined;
  /**
   * Host check of whether shell command execution (`intent: "command"` or `check` gate) is enabled
   * for this origin conversation; a returned string refuses the request. Without it commands are refused.
   */
  readonly validateCommand?: (
    originConversationId: ConversationId,
    owner: CronOwner,
    context: Context,
  ) => string | undefined | Promise<string | undefined>;
  /**
   * Optional host hook run inside the atomic commit that admits a *new* model submission, so the
   * host can revalidate and synchronize a named preset's live model/thinking binding before submit.
   * Returning a string refuses the submission and fails the occurrence closed.
   */
  readonly prepareSubmit?: (
    invocation: {
      readonly tx: Tx;
      readonly job: CronJob;
      /** The preset this submission uses: a `classify` outcome's own, else the job's. */
      readonly preset: string | undefined;
      readonly originConversationId: ConversationId;
      readonly targetConversationId: ConversationId;
      readonly background: boolean;
    },
    context: Context,
  ) => string | undefined | Promise<string | undefined>;
  /**
   * Optional host executor for `intent: "command"` jobs and `check` gates. Must re-check authority
   * on every occurrence and run through the guarded `HostExecutionEnv` (never raw `child_process`).
   */
  readonly runCommand?: CronCommandRunner;
  /**
   * Host capture of a new job's `mcpTools` grant from its authenticated origin: each name must be a
   * live MCP registration the origin holds now. Returns the server identity keys to store, or a
   * refusal. Without it every MCP grant is refused.
   */
  readonly captureMcpGrant?: (
    originConversationId: ConversationId,
    owner: CronOwner,
    tools: readonly string[],
    context: Context,
  ) => { readonly servers: { readonly [server: string]: string } } | string
    | Promise<{ readonly servers: { readonly [server: string]: string } } | string>;
  /**
   * Optional host re-check of a job's captured MCP grant (`mcpServers`) against the live MCP
   * configuration; a returned string fails the occurrence closed. It covers the paths that act on
   * already-captured shell output without running the shell again (a reattached `notify` decision,
   * and a new model turn admitted after a `check`), so a server removed or re-pointed while the
   * gateway stayed up cannot keep a stale grant alive there. `runCommand` re-checks the same grant
   * for every dispatch. Without it no live grant is revalidated on those two paths.
   */
  readonly validateMcpGrant?: (
    originConversationId: ConversationId,
    owner: CronOwner,
    servers: { readonly [server: string]: string } | undefined,
    context: Context,
  ) => string | undefined | Promise<string | undefined>;
  /**
   * The host's one configured classifier for `classify` trees. Absent refuses new `classify` jobs
   * and fails existing ones closed.
   */
  readonly classifier?: CronClassifier;
  /**
   * Host authorization check before waking a shell-gate triage turn in `originConversationId`.
   * Must verify that the origin is still an authenticated mapped ordinary chat matching `owner`
   * with live channel and shell authorization. Returning `false` fails closed without a model.
   */
  readonly authorizeTriageOrigin?: (
    originConversationId: ConversationId,
    owner: CronOwner,
    context: Context,
  ) => boolean | Promise<boolean>;
  /**
   * Host authorization check before waking a model-run triage turn in `originConversationId`.
   * It needs only live authenticated channel admission for `owner` (no shell authority). When
   * absent, `authorizeTriageOrigin` is used if it was supplied.
   */
  readonly authorizeRunTriageOrigin?: (
    originConversationId: ConversationId,
    owner: CronOwner,
    context: Context,
  ) => boolean | Promise<boolean>;
  /**
   * Optional origin chat preparation right before a triage submission commits (for example,
   * restoring an archived app side thread's context snapshot).
   */
  readonly prepareTriage?: (
    invocation: {
      readonly tx: Tx;
      readonly originConversationId: ConversationId;
      readonly owner: CronOwner;
    },
    context: Context,
  ) => void | Promise<void>;
  /**
   * Override the maximum idle-wait duration for origin-mode runs and failure triage when
   * `ownerSteering` is enabled (default `CRON_ORIGIN_IDLE_WAIT_MS`, 5 minutes).
   */
  readonly originIdleWaitMs?: number;
}

/** One `digest` occurrence, handed to the host without any model or channel work here. */
export interface CronDigestInvocation {
  readonly job: CronJob;
  readonly occurrence: CronOccurrenceInput;
  readonly originConversationId: ConversationId;
}
/**
 * Host settlement of one digest occurrence. `ok` means the host accepted (started, already caught
 * up, or one run already live); `error` carries bounded, value-free text shown in `cron list`.
 */
export interface CronDigestSettlement {
  readonly status: "ok" | "error";
  readonly error: string | null;
}
export type CronDigest = (
  invocation: CronDigestInvocation,
  context: Context,
) => CronDigestSettlement | Promise<CronDigestSettlement>;
export interface CronFoundation {
  /** Install before opening or resuming the Harness; registers the timer and run tasks. */
  readonly extension: Extension;
  schedule(
    actor: CronActor, conversation: CronConversationWriter, request: CronScheduleInput,
    context: Context,
  ): Promise<CronScheduleReceipt>;
  cancel(
    harness: Pick<Harness, "abortTask" | "waitForTask" | "commit" | "abortSubmission">,
    conversationId: ConversationId, jobId: string, actor: CronActor, context: Context,
  ): Promise<CronCancellation>;
  /**
   * Explicitly re-arm a job paused after a shell-gate failure. Re-checks permanent revocations,
   * live authority, and schedule bounds, clears the failure/pause state, bumps generation, and
   * arms the next future timer slot on the job's original schedule.
   */
  resume(
    harness: Pick<Harness, "snapshot" | "commit">,
    conversationId: ConversationId, jobId: string, actor: CronActor, context: Context,
  ): Promise<CronResumeResult>;
  inspect(
    harness: Pick<Harness, "snapshot" | "getTask" | "inspect">,
    conversationId: ConversationId, jobId: string, actor: CronActor, context: Context,
  ): Promise<CronJobView | undefined>;
  list(
    harness: Pick<Harness, "snapshot" | "getTask" | "inspect">,
    conversationId: ConversationId, actor: CronActor, context: Context,
  ): Promise<CronJobView[]>;
  /**
   * Admit one local push event to the armed `event` watches of the given origins. Each origin is
   * matched under its own recorded owner, a watch that is cancelled, disarmed, past its deadline or
   * out of fires takes nothing, and a repeated `(source, key)` pair is recognised durably per
   * conversation so a producer's own retry starts no second run.
   */
  emitEvent(
    harness: Pick<Harness, "snapshot" | "conversation">,
    origins: readonly CronEventOrigin[],
    event: LocalEventInput,
    context: Context,
  ): Promise<LocalEventEmitResult>;
}

/** One scheduling origin an emitted event is matched against, with its authenticated owner. */
export interface CronEventOrigin {
  readonly conversationId: ConversationId;
  readonly owner: CronOwner;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
export const sameOwner = (left: CronOwner, right: CronOwner): boolean =>
  left.ownerId === right.ownerId && left.sessionKey === right.sessionKey;

export function ownerOf(actor: CronActor): CronOwner {
  const owner = actor?.owner;
  if (
    !isRecord(owner)
    || typeof owner.ownerId !== "string" || owner.ownerId === ""
    || typeof owner.sessionKey !== "string" || owner.sessionKey === ""
  ) {
    throw new CronRequestError("owner must carry non-empty ownerId and sessionKey");
  }
  return { ownerId: owner.ownerId, sessionKey: owner.sessionKey };
}

export interface NormalizedRequest {
  readonly owner: CronOwner;
  readonly message: string;
  readonly name: string;
  readonly mode: CronMode;
  readonly intent: CronIntent;
  readonly preset: string | undefined;
  readonly command: string | undefined;
  readonly check: string | undefined;
  readonly timeoutSeconds: number | undefined;
  readonly mcpTools: readonly string[] | undefined;
  readonly classify: CronClassifyTree | undefined;
  readonly silent: boolean;
  readonly allowQuiet: boolean;
  readonly route: CronRoute | undefined;
  readonly maxFires: number | undefined;
  readonly expiresAtMs: number | undefined;
  readonly onExpire: CronExpireAction | undefined;
  readonly schedule: CronScheduleRequest;
  readonly idempotencyKey: string;
}

export const intentOf = (job: CronJob): CronIntent =>
  job.intent === "digest" ? "digest"
    : job.intent === "command" ? "command"
      : job.intent === "notify" ? "notify"
        : "message";
export const silentOf = (job: CronJob): boolean => job.silent === true;
export const sameRoute = (left: CronRoute | undefined, right: CronRoute | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.name === right.name && left.mode === right.mode;

export function routeOf(value: unknown): CronRoute | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.name !== "string" || value.name === "") {
    throw new CronRequestError("route must name a configured delivery route");
  }
  if (value.mode !== "probe" && value.mode !== "direct") {
    throw new CronRequestError("route mode must be 'probe' or 'direct'");
  }
  return { name: value.name, mode: value.mode };
}

export function commandTextOf(value: unknown, field: "command" | "check"): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new CronRequestError(`${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > CRON_MAX_COMMAND_CHARS) {
    throw new CronRequestError(`${field} must be at most ${CRON_MAX_COMMAND_CHARS} characters`);
  }
  return trimmed;
}

export function mcpToolsOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > CRON_MAX_MCP_TOOLS) {
    throw new CronRequestError(`mcpTools must list 1-${CRON_MAX_MCP_TOOLS} MCP tool names`);
  }
  for (const name of value) {
    if (typeof name !== "string" || !/^mcp__[A-Za-z0-9_]{1,59}$/.test(name)) {
      throw new CronRequestError("mcpTools entries must be exact MCP tool names like mcp__<server>__<tool>");
    }
  }
  if (new Set(value).size !== value.length) throw new CronRequestError("mcpTools must not repeat a name");
  return [...value].sort();
}

export function timeoutSecondsOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > CRON_MAX_TIMEOUT_SECONDS) {
    throw new CronRequestError(`timeoutSeconds must be an integer between 1 and ${CRON_MAX_TIMEOUT_SECONDS}`);
  }
  return value;
}

/**
 * Validate a watch's lifecycle fields with the shared schedule rules, rethrown as the fixed request
 * error a caller sees: the store's own error class never escapes admission.
 */
export function watchOptionsOf(
  request: CronScheduleInput, scheduleKind: CronScheduleRequest["kind"], isDigest: boolean,
): NormalizedWatchOptions {
  try {
    return parseWatchOptions({
      maxFires: request.maxFires,
      expiresAtMs: request.expiresAtMs,
      onExpire: request.onExpire,
      scheduleKind,
      isDigest,
    });
  } catch (error) {
    if (error instanceof CronScheduleError) throw new CronRequestError(error.message);
    throw error;
  }
}

/** Default name of an event watch: the event that admits it, as the schedule text names it. */
export function eventWatchName(schedule: CronScheduleRequest): string {
  if (schedule.kind !== "event") return "Event watch";
  return schedule.eventKind === undefined
    ? `event ${schedule.source}`
    : `event ${schedule.source}:${schedule.eventKind}`;
}

export function normalizeRequest(actor: CronActor, request: CronScheduleInput): NormalizedRequest {
  const owner = ownerOf(actor);
  if (!isRecord(request)) throw new CronRequestError("schedule request must be an object");
  const intent = request.intent === undefined ? "message" : request.intent;
  if (intent !== "message" && intent !== "digest" && intent !== "command" && intent !== "notify") {
    throw new CronRequestError("intent must be 'message', 'digest', 'command', or 'notify'");
  }
  let schedule: CronScheduleRequest;
  try {
    schedule = parseCronScheduleRequest(request.schedule);
  } catch (error) {
    throw new CronRequestError(errorText(error));
  }
  // An event watch is admitted by a pushed payload, never by a clock slot: it takes no shell work at
  // all, and its only two intents are the payload itself (`notify`) and a routed model turn (`message`).
  const eventSchedule = schedule.kind === "event";
  if (eventSchedule) {
    if (intent === "command") {
      throw new CronRequestError(
        "event schedules do not take command intent; use intent 'notify' or 'message'",
      );
    }
    if (intent === "digest") {
      throw new CronRequestError("digest intent cannot use an event schedule");
    }
  } else if (intent === "notify") {
    throw new CronRequestError("notify intent requires an event schedule");
  }
  const command = commandTextOf(request.command, "command");
  const check = commandTextOf(request.check, "check");
  const timeoutSeconds = timeoutSecondsOf(request.timeoutSeconds);
  const mcpTools = mcpToolsOf(request.mcpTools);
  // Nothing runs a shell for an event watch, so every field that exists to arm one would be a stored
  // difference that never acts.
  if (eventSchedule
    && (command !== undefined || check !== undefined || timeoutSeconds !== undefined || mcpTools !== undefined)) {
    throw new CronRequestError(
      "event schedules receive pushed payloads and do not take command, check, mcpTools, or timeoutSeconds",
    );
  }
  // The bridge hangs off a shell gate: a `command`, or the `check` of a `message` job. A digest or
  // plain message job runs no shell, so there would be nothing to hand the capability to.
  if (mcpTools !== undefined && command === undefined && check === undefined) {
    throw new CronRequestError("mcpTools requires a command or check");
  }
  const preset = presetOf(request.preset);
  if (intent === "notify") {
    // The pushed payload is delivered as it arrived: there is no model turn to preset, classify or
    // quiet, so those settings would be stored differences that never act.
    if (preset !== undefined) throw new CronRequestError("notify intent runs no model turn, so it cannot take a preset");
    if (request.allowQuiet !== undefined) throw new CronRequestError("notify intent runs no model turn, so it cannot take allowQuiet");
    if (request.classify !== undefined) throw new CronRequestError("notify intent runs no model turn, so it cannot take classify");
  }
  if (intent === "command") {
    if (command === undefined) throw new CronRequestError("command intent requires a non-empty command");
    if (check !== undefined) throw new CronRequestError("command intent cannot also take a check command");
    if (preset !== undefined) throw new CronRequestError("command intent runs no model turn, so it cannot take a preset");
  } else {
    if (command !== undefined) throw new CronRequestError("command is only valid with intent 'command'");
  }
  if (intent === "digest") {
    if (check !== undefined) throw new CronRequestError("digest intent cannot take a check command");
    if (preset !== undefined) throw new CronRequestError("digest intent uses the configured digest model, not a per-job preset");
  }
  if (timeoutSeconds !== undefined && command === undefined && check === undefined) {
    throw new CronRequestError("timeoutSeconds requires a command or check");
  }
  // A `notify` watch has no message of its own: what it delivers is the pushed payload.
  if (intent === "notify") {
    if (request.message !== undefined && typeof request.message !== "string") {
      throw new CronRequestError("message must be a string when provided");
    }
  } else if (typeof request.message !== "string" || (intent === "message" && request.message.trim() === "")) {
    throw new CronRequestError("message must be a non-empty string");
  }
  if (typeof request.idempotencyKey !== "string" || request.idempotencyKey === "") {
    throw new CronRequestError("idempotencyKey must be a non-empty string");
  }
  if (request.name !== undefined && typeof request.name !== "string") {
    throw new CronRequestError("name must be a string when provided");
  }
  if (request.silent !== undefined && typeof request.silent !== "boolean") {
    throw new CronRequestError("silent must be a boolean when provided");
  }
  if (request.allowQuiet !== undefined && typeof request.allowQuiet !== "boolean") {
    throw new CronRequestError("allowQuiet must be a boolean when provided");
  }
  const allowQuiet = request.allowQuiet === true;
  // Only a run started by a deterministic check (or by a pushed event) may withhold its own message:
  // a plain scheduled message (a reminder) is never offered a way to lose itself.
  if (allowQuiet && (intent !== "message" || (check === undefined && !eventSchedule))) {
    throw new CronRequestError("allowQuiet requires a message job with a check command");
  }
  const requestedMode = request.mode === undefined ? "background" : request.mode;
  if (requestedMode !== "background" && requestedMode !== "origin") {
    throw new CronRequestError("mode must be 'background' or 'origin'");
  }
  // A digest occurrence runs from the authenticated origin itself; a command or notify occurrence
  // never submits a turn into the origin chat, so both normalize to background.
  const mode: CronMode = intent === "digest"
    ? "origin"
    : intent === "command" || intent === "notify" ? "background" : requestedMode;
  const classify = classifyTreeOf(request.classify, mode === "background");
  if (classify !== undefined && (intent !== "message" || (check === undefined && !eventSchedule))) {
    throw new CronRequestError("classify requires a message job with a check command");
  }
  // A digest occurrence never queues a channel delivery, so its delivery setting is normalized off
  // instead of being stored as a meaningless difference in the dedupe identity.
  const silent = intent === "digest" ? false : request.silent === true;
  const route = routeOf(request.route);
  if (route !== undefined && intent === "digest") {
    throw new CronRequestError("a digest job queues no delivery, so it cannot take a route");
  }
  const watch = watchOptionsOf(request, schedule.kind, intent === "digest");
  const normalizedMessage = intent === "digest"
    ? (request.message.trim() === "" ? "Memory digestion run" : request.message)
    : intent === "command" || intent === "notify"
      ? ""
      : request.message;
  const defaultName = intent === "digest"
    ? "Memory digestion"
    : intent === "command"
      ? "Scheduled command"
      : eventSchedule
        ? eventWatchName(schedule)
        : request.message.slice(0, 30);
  return {
    owner,
    message: normalizedMessage,
    name: request.name?.trim() || defaultName,
    mode,
    intent,
    preset,
    command,
    check,
    timeoutSeconds,
    mcpTools,
    classify,
    silent,
    allowQuiet,
    route,
    maxFires: watch.maxFires,
    expiresAtMs: watch.expiresAtMs,
    onExpire: watch.onExpire,
    schedule,
    idempotencyKey: request.idempotencyKey,
  };
}

export function sameScheduleRequest(job: CronJob, right: CronScheduleRequest): boolean {
  const left = job.schedule;
  if (right.kind === "after") {
    // The relative request was resolved once, at admission, so a replay names the original stored
    // deadline: createdAtMs is that admission and the stored at is already frozen. Comparing it
    // this way keeps a retry deduplicated after the deadline passes, and after a reopen, without
    // recalculating the deadline from the current clock.
    const replayAt = job.createdAtMs + right.afterMs;
    return left.kind === "at" && Number.isSafeInteger(replayAt) && left.at === replayAt;
  }
  if (left.kind === "at" && (right.kind === "at" || right.kind === "once")) {
    return left.at === right.at;
  }
  if (left.kind === "every" && right.kind === "every") return left.everyMs === right.everyMs;
  if (left.kind === "cron" && right.kind === "cron") {
    return left.expr === right.expr
      && left.timeZone === (right.timeZone ?? CRON_DEFAULT_TIME_ZONE);
  }
  // An event watch has no instant and no recurrence: the event it waits for is the whole schedule.
  return left.kind === "event" && right.kind === "event"
    && left.source === right.source
    && left.eventKind === right.eventKind;
}
export function sameNormalizedRequest(job: CronJob, request: NormalizedRequest): boolean {
  return job.message === request.message
    && job.name === request.name
    && job.mode === request.mode
    && intentOf(job) === request.intent
    && job.preset === request.preset
    && job.command === request.command
    && job.check === request.check
    && job.timeoutSeconds === request.timeoutSeconds
    && JSON.stringify(job.mcpTools ?? null) === JSON.stringify(request.mcpTools ?? null)
    && JSON.stringify(job.classify ?? null) === JSON.stringify(request.classify ?? null)
    && silentOf(job) === request.silent
    && (job.allowQuiet === true) === request.allowQuiet
    && sameRoute(job.route, request.route)
    && job.maxFires === request.maxFires
    && job.expiresAtMs === request.expiresAtMs
    && job.onExpire === request.onExpire
    && sameScheduleRequest(job, request.schedule);
}
/**
 * Whether a stored job is exactly the job this request would create: the same message, name, mode,
 * intent, delivery setting and schedule (after the same normalization admission applies). The
 * idempotency key is not compared, so a caller can ask whether an older key names this very job.
 */
export function cronJobMatchesRequest(job: CronJob, request: CronScheduleInput): boolean {
  try {
    return sameNormalizedRequest(job, normalizeRequest({ owner: job.owner }, request));
  } catch {
    return false;
  }
}
export function parseOccurrenceInput(value: unknown): CronOccurrenceInput | undefined {
  if (!isRecord(value) || typeof value.jobId !== "string" || value.jobId === "") return undefined;
  if (!Number.isSafeInteger(value.scheduledAtMs)) return undefined;
  if (!Number.isSafeInteger(value.generation) || (value.generation as number) < 1) return undefined;
  if (value.expire !== undefined && typeof value.expire !== "boolean") return undefined;
  // A stored event is untrusted like any other persisted value: it is re-validated here, so a
  // hand-edited or truncated record can never reach an event framing or a run.
  let event: CronEventPayload | undefined;
  if (value.event !== undefined) {
    try {
      const parsed = parseLocalEventInput(value.event);
      event = {
        source: parsed.source,
        ...(parsed.kind === undefined ? {} : { kind: parsed.kind }),
        key: parsed.key,
        payload: parsed.payload,
      };
    } catch {
      return undefined;
    }
  }
  // Every input written before watches and events existed carries neither field and still parses to
  // exactly the occurrence it always named.
  return {
    jobId: value.jobId,
    scheduledAtMs: value.scheduledAtMs as number,
    generation: value.generation as number,
    ...(value.expire === true ? { expire: true } : {}),
    ...(event === undefined ? {} : { event }),
  };
}
export const occurrenceKey = (jobId: string, scheduledAtMs: number): string =>
  `cron:${jobId}:${scheduledAtMs}`;
export const copyJob = (job: Draft<CronJob> | CronJob): CronJob => copyJson(job) as unknown as CronJob;
export const timerResult = (
  input: CronOccurrenceInput, outcome: CronTimerResult["outcome"], reason: string | null,
): CronTimerResult => ({
  jobId: input.jobId, scheduledAtMs: input.scheduledAtMs, outcome, reason,
});
export const runResult = (
  input: CronOccurrenceInput, outcome: CronRunResult["outcome"], error: string | null,
): CronRunResult => ({
  jobId: input.jobId, scheduledAtMs: input.scheduledAtMs, outcome, error,
});
export const zeroInput: CronOccurrenceInput = { jobId: "", scheduledAtMs: 0, generation: 0 };


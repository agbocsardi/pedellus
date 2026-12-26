/**
 * Shared cron domain types: job records, occurrence inputs, run checkpoints/results, shell-gate
 * inputs/outcomes and classifier decision trees. Pure contracts so the scheduler (`cron.ts`) and the
 * gate pipeline (`pipeline.ts`) can agree on their shapes without depending on each other.
 */
import type { Context, JsonValue } from "@earendil-works/chord";
import type { ConversationId, NextTaskState, TaskRuntime, Tx } from "@earendil-works/pi-durable";
import type { CronExpireAction, CronSchedule } from "./cron-schedule.js";

/** Structured runtime failure classes for shell gates (`command` and `check`). */
export const CRON_GATE_FAILURE_CLASSES = [
  "nonzero_exit",
  "terminated_without_exit_status",
  "timeout",
  "aborted",
  "spawn_error",
  "shell_unavailable",
  "mcp_bridge_error",
  "execution_error",
] as const;
export type CronGateFailureClass = typeof CRON_GATE_FAILURE_CLASSES[number];

/** Structured failure classes for model-run outcomes that enter the same one-shot triage. */
export const CRON_RUN_FAILURE_CLASSES = [
  "empty_answer",
  "reported_failure",
  "run_error",
] as const;
export type CronRunFailureClass = typeof CRON_RUN_FAILURE_CLASSES[number];

/** Every gate/source that can arm a one-shot failure triage turn. */
export const CRON_TRIAGE_GATES = ["command", "check", "run"] as const;
export type CronTriageGate = typeof CRON_TRIAGE_GATES[number];
export type CronTriageFailureClass = CronGateFailureClass | CronRunFailureClass;
export const CRON_TRIAGE_FAILURE_CLASSES = [
  ...CRON_GATE_FAILURE_CLASSES,
  ...CRON_RUN_FAILURE_CLASSES,
] as const;

/** Host-authenticated identity captured when the job is created. */
export interface CronOwner {
  readonly [key: string]: JsonValue;
  readonly ownerId: string;
  readonly sessionKey: string;
}
export type CronMode = "background" | "origin";
/**
 * One occurrence's explicit intent. Absent on historical job records means `message`. `notify` is
 * the event watch's own intent: the pushed payload itself is delivered, with no model turn at all.
 */
export type CronIntent = "message" | "digest" | "command" | "notify";
/**
 * A job's opt-in delivery route: the name of a route the host configuration defines, and whether
 * each queued result first probes the origin's reachability (`probe`) or goes straight to the
 * route's configured target (`direct`). The foundation stores only this choice; the host validates
 * the name and owns every routing decision. Absent on every historical record and on every job that
 * never chose one, which then delivers to its origin exactly as before.
 */
export interface CronRoute {
  readonly [key: string]: JsonValue;
  readonly name: string;
  readonly mode: CronRouteMode;
}
export type CronRouteMode = "probe" | "direct";

export interface CronOutcome {
  readonly [key: string]: JsonValue;
  readonly scheduledAtMs: number;
  readonly finishedAtMs: number;
  /** `unknown` is an unresolved wait: the admitted input may still be answered after the run ended. */
  readonly status: "ok" | "error" | "unknown";
  readonly error: string | null;
  readonly conversationId: number;
}
export interface CronSkip {
  readonly [key: string]: JsonValue;
  readonly scheduledAtMs: number;
  readonly skippedAtMs: number;
  readonly reason: string;
  readonly executionTaskId: number | null;
}
export type CronDisarmedReason = "max_fires" | "expired" | "failure";
export type CronFailureTriageStatus = "pending" | "running" | "completed" | "failed";

/** Sanitized snapshot of the occurrence outcome recorded immediately before a gate failure. */
export interface CronFailureTriagePreviousOutcome {
  readonly [key: string]: JsonValue;
  readonly status: "ok" | "error" | "unknown";
  readonly finishedAtMs: number;
  readonly note: string | null;
}

/**
 * Durable one-shot failure triage state for a failed shell gate (`command`/`check`) or a failed
 * model-run outcome (with `gate: "run"`). Carries only sanitized host metadata; a failed
 * allowQuiet run's already-committed detection evidence is kept for its owner fallback notice.
 * Cleared when the job is explicitly resumed.
 */
export interface CronFailureTriageState {
  readonly [key: string]: JsonValue;
  readonly runTaskId: number;
  readonly scheduledAtMs: number;
  readonly failedAtMs: number;
  readonly gate: CronTriageGate;
  readonly failureClass: CronTriageFailureClass;
  readonly exitCode?: number;
  readonly error: string;
  readonly evidence?: string;
  readonly status: CronFailureTriageStatus;
  readonly triageTaskId: number | null;
  readonly settledAtMs: number | null;
  readonly previousOutcome?: CronFailureTriagePreviousOutcome | null;
}
export interface CronFault {
  readonly [key: string]: JsonValue;
  readonly taskId: number;
  readonly scheduledAtMs: number;
  readonly recordedAtMs: number;
  readonly error: string;
}

/**
 * One job definition plus two live pointers, its newest outcome, and its newest skip.
 *
 * There is no stored next time, occurrence array, or job lifecycle state machine. The timer task's
 * immutable input carries the next slot; the execution task and its record carry the current run.
 */
export interface CronJob {
  readonly [key: string]: JsonValue;
  readonly id: string;
  readonly owner: CronOwner;
  readonly name: string;
  readonly message: string;
  readonly mode: CronMode;
  /**
   * What one occurrence does. `message` (also the historical default when absent) submits the job
   * message as a turn. `digest` calls the host's memory-digestion entry for this origin instead; it
   * never submits the message and never runs in a task-owned background conversation. `command` runs
   * a host-guarded shell command without starting a model turn.
   */
  readonly intent?: CronIntent;
  /**
   * Named model preset for a `message` job; absent inherits the origin chat's model. Re-resolved
   * against the live configuration on every run (fails closed if removed). A background run is
   * switched to it; an origin-mode run never changes the chat's model and instead fails closed unless
   * the chat's current model and thinking level are exactly the preset's.
   */
  readonly preset?: string;
  /** Shell command for `intent: "command"` jobs; executed through the host's guarded shell env. */
  readonly command?: string;
  /**
   * Optional pre-check shell command for `intent: "message"` jobs. Runs before any model turn:
   * exit 0 with empty stdout skips the model turn silently; exit 0 with non-empty stdout forwards
   * the bounded output to the model turn; non-zero exit fails the occurrence without calling a model.
   */
  readonly check?: string;
  /** Optional shell timeout in seconds (1..600) for `command` or `check`. */
  readonly timeoutSeconds?: number;
  /** Optional classifier decision tree run over non-empty `check` output before any model turn. */
  readonly classify?: CronClassifyTree;
  /** Classifier identity captured when a `classify` job was created; every run must still match it. */
  readonly classifierModelKey?: string;
  /**
   * Permanently set when an open finds the configured classifier removed or changed while this
   * `classify` job exists. Restoring the same classifier later never revives the job.
   */
  readonly classifierRevokedAtMs?: number | null;
  /**
   * Permanently set when `bash` is removed from configuration while this shell-using job exists.
   * Re-enabling `bash` later never revives a revoked job; the owner must reschedule explicitly.
   */
  readonly shellRevokedAtMs?: number | null;
  /**
   * Exact MCP tool registrations (`mcp__<server>__<tool>`) a `command` job or a check-gated
   * `message` job may call through its run's private bridge. Captured from the authenticated origin
   * when the job was created.
   */
  readonly mcpTools?: string[];
  /** Server name to configured-identity key for every server `mcpTools` named at creation. */
  readonly mcpServers?: { readonly [server: string]: string };
  /**
   * Permanently set when a granted server is removed, disabled or re-pointed in configuration.
   * Restoring the same entry later never revives the grant; the owner must reschedule explicitly.
   */
  readonly mcpRevokedAtMs?: number | null;
  /**
   * Silences this job's successful automatic channel delivery for every occurrence, including one
   * whose answer is empty. A failure still queues its fixed sanitized notice. Optional so a job
   * document written before silent delivery existed keeps working: an absent value means `false`.
   */
  readonly silent?: boolean;
  /**
   * Opt-in for a check-gated or event-triggered `message` job: a successful answer beginning with
   * the leading `[QUIET]` marker queues no channel delivery for that occurrence. Absent means
   * `false`. A failed run still notifies, and its notice carries the committed check output or
   * event summary.
   */
  readonly allowQuiet?: boolean;
  /** Opt-in delivery route; absent delivers every queued result to the origin chat. */
  readonly route?: CronRoute;
  /**
   * Watch lifecycle, every field optional so a job document written before watches existed keeps
   * working: an absent `maxFires` or `expiresAtMs` is an unbounded watch, an absent `firesCount` is
   * zero, and an absent `disarmedReason` means the watch has not retired itself. `maxFires` bounds how
   * many real fires (occurrences that actually told the owner something) may run; `expiresAtMs`
   * retires the watch at a deadline; `onExpire` says whether that deadline is quiet or announced.
   */
  readonly maxFires?: number;
  readonly firesCount?: number;
  readonly expiresAtMs?: number;
  readonly onExpire?: CronExpireAction;
  readonly disarmedReason?: CronDisarmedReason | null;
  /**
   * One-shot failure triage state for a failed shell gate (`command` or `check`) or failed model run
   * outcome. Cleared when the job is explicitly resumed.
   */
  readonly failureTriage?: CronFailureTriageState | null;
  readonly schedule: CronSchedule;
  readonly idempotencyKey: string;
  readonly createdAtMs: number;
  /** Bumped by cancellation; every timer and run commit checks it. */
  readonly generation: number;
  /** The only timer allowed to arm the next slot, or `null` once cancelled/settled. */
  readonly timerTaskId: number | null;
  /** The newest execution task; a non-terminal one makes the next due slot skip. */
  readonly executionTaskId: number | null;
  readonly cancelledAtMs: number | null;
  readonly lastOutcome: CronOutcome | null;
  readonly lastSkip: CronSkip | null;
  /** Newest execution-task fault seen by a timer before its pointer was replaced. */
  readonly lastFault: CronFault | null;
  /**
   * This job's own automation conversation, once a run has created one. Optional so a job document
   * written before automation conversations existed keeps working: an absent or stale value is
   * simply recreated by the next run. Only a recurring job records one; a one-off job uses the
   * origin's shared catch-all conversation below.
   */
  readonly conversationId?: number | null;
}

export type CronEventPayload = {
  readonly source: string;
  readonly kind?: string;
  readonly key: string;
  readonly payload: string;
};

/** Immutable input of both finite task kinds. */
export interface CronOccurrenceInput {
  readonly [key: string]: JsonValue;
  readonly jobId: string;
  readonly scheduledAtMs: number;
  readonly generation: number;
  /**
   * Set on a timer whose wake-up is a watch's deadline instead of a clock slot, so a timer that
   * wakes at (or after) its deadline retires the watch rather than running an occurrence.
   */
  readonly expire?: boolean;
  /** The pushed event this run was admitted by; absent on every clock-driven occurrence. */
  readonly event?: CronEventPayload;
}
/**
 * Two phases, because a run may have to wait for its shared conversation: `claim` resolves and
 * records the target conversation, chooses this run's place in the durable queue and prepares the
 * run's authority in one commit; `execute` submits the occurrence and records the result. A crash
 * before the claim commit reruns it, and a crash after it resumes at `execute` without preparing a
 * second time.
 */
export type CronRunCheckpoint =
  | {
      readonly phase: "claim";
      /** No target is chosen until this claim commits. */
      readonly targetConversationId: null;
    }
  | {
      readonly phase: "execute";
      /** Chosen once, in the same commit as host preparation, then reused after a crash. */
      readonly targetConversationId: ConversationId;
      /** First deferred origin admission, persisted so a reopen cannot restart the wait bound. */
      readonly originWaitStartedAtMs?: number;
      /**
       * Durable replay fence for shell execution (`intent: "command"` or `check` gate):
       * - `"dispatched"` is committed *before* spawning the shell process; if the gateway restarts
       *   in this state, the command is never blindly replayed and the occurrence settles `unknown`.
       * - `"completed"` is committed after a `check` gate succeeds with output, so a crash during
       *   the subsequent model turn reattaches to the model submission without re-running `check`.
       */
      readonly commandState?: "dispatched" | "completed";
      /** Bounded stdout captured from a `check` gate that triggered the model turn. */
      readonly checkOutput?: string;
      /** The resolved `classify` tree, committed before acting so a crash never re-routes. */
      readonly classifyDecision?: CronClassifyDecision;
    };
export interface CronRunResult {
  readonly [key: string]: JsonValue;
  readonly jobId: string;
  readonly scheduledAtMs: number;
  /** `unknown` is an unresolved wait: the admitted input may still be answered after the run ended. */
  readonly outcome: "ok" | "error" | "unknown" | "cancelled" | "superseded" | "missing";
  readonly error: string | null;
}

export interface CronCommandInvocation {
  readonly job: CronJob;
  readonly occurrence: CronOccurrenceInput;
  readonly originConversationId: ConversationId;
  readonly targetConversationId: ConversationId;
  readonly command: string;
  readonly timeoutSeconds?: number;
}
export type CronCommandSettlement =
  | { readonly status: "ok"; readonly stdout: string }
  | {
      readonly status: "error";
      readonly error: string;
      /** Structured runtime failure class, or `"authority_refusal"` to fail closed without triage. */
      readonly failureClass?: CronGateFailureClass | "authority_refusal";
      /** Integer exit code when `failureClass === "nonzero_exit"`. */
      readonly exitCode?: number;
    };
export type CronCommandRunner = (
  invocation: CronCommandInvocation,
  context: Context,
) => CronCommandSettlement | Promise<CronCommandSettlement>;

export type CronClassifyActionKind = "skip" | "notify" | "run" | "next";
export interface CronClassifyAction {
  readonly [key: string]: JsonValue;
  readonly action: CronClassifyActionKind;
  /** `run` only: replaces the job message for this outcome. */
  readonly message?: string;
  /** `run` only: configured model preset for this outcome (background jobs only). */
  readonly preset?: string;
  /** `next` only: the node to ask next. */
  readonly node?: string;
}
export interface CronClassifyChoice extends CronClassifyAction {
  /** The one line the classifier judges this choice by. */
  readonly criterion: string;
}
export interface CronClassifyNode {
  readonly [key: string]: JsonValue;
  readonly question: string;
  readonly choices: { readonly [label: string]: CronClassifyChoice };
  /** A chosen answer below this confidence (0..1) takes `fallback` instead. */
  readonly minConfidence?: number;
  /** Taken below `minConfidence`; default `skip`. */
  readonly fallback?: CronClassifyAction;
}
/**
 * A decision tree of classifier questions run over a `check` gate's output before any model turn.
 * Every path ends in skip, notify or run; cycles and unreachable nodes are refused at creation.
 */
export interface CronClassifyTree {
  readonly [key: string]: JsonValue;
  readonly start: string;
  readonly nodes: { readonly [name: string]: CronClassifyNode };
}
/** One answered node on the path a tree took. */
export interface CronClassifyStep {
  readonly [key: string]: JsonValue;
  readonly node: string;
  readonly choice: string;
  readonly confidence: number;
  /** True when the answer was below `minConfidence` and the node's fallback was taken. */
  readonly fellBack: boolean;
}
/** A resolved tree: the terminal action and the path that reached it. */
export interface CronClassifyDecision {
  readonly [key: string]: JsonValue;
  readonly action: "skip" | "notify" | "run";
  readonly message?: string;
  readonly preset?: string;
  readonly path: CronClassifyStep[];
}
/** One classifier question as the host executes it: fixed labels, each with its criterion. */
export interface CronClassifyInvocation {
  readonly job: CronJob;
  readonly originConversationId: ConversationId;
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
  readonly state: { readonly [key: string]: JsonValue };
}
export type CronClassifySettlement =
  | { readonly status: "ok"; readonly choice: string; readonly confidence: number }
  | { readonly status: "error"; readonly error: string };
/** The host's one configured classifier, identified so a job can capture it. */
export interface CronClassifier {
  /** Stable identity of the configured classifier model (`JSON.stringify([provider, modelId])`). */
  readonly key: string;
  readonly classify: (
    invocation: CronClassifyInvocation, context: Context,
  ) => CronClassifySettlement | Promise<CronClassifySettlement>;
}

/** The two runtime members a gate needs: the abort signal and the task's own commit. */
export type GateRuntime = Pick<
  TaskRuntime<CronOccurrenceInput, CronRunCheckpoint, CronRunResult, object>,
  "commit" | "signal"
>;

/** Which shell a gate runs: a `command` job's command, or a check-gated `message` job's check. */
export type ShellGatePurpose = "command" | "check";

export interface ShellGateRequest {
  readonly runtime: GateRuntime;
  readonly job: CronJob;
  readonly occurrence: CronOccurrenceInput;
  readonly originConversationId: ConversationId;
  readonly targetConversationId: ConversationId;
  readonly purpose: ShellGatePurpose;
  /** The text to run; a stored job that lost its command fails closed instead of running nothing. */
  readonly command: string | undefined;
  /** The host's guarded executor; absent means this host offers no shell at all. */
  readonly runCommand: CronCommandRunner | undefined;
  /** Replay fence read from this run's committed checkpoint. */
  readonly commandState: "dispatched" | "completed" | undefined;
  /** A deferred origin admission, preserved when the dispatch commit rewrites the checkpoint. */
  readonly originWaitStartedAtMs: number | undefined;
  readonly context: Context;
  /**
   * The fenced commit that must decide ownership before any spawn. It returns the settlement state
   * (and retires what the run prepared) when this run no longer owns the job, or `undefined` to run.
   */
  readonly fence: (tx: Tx) => Promise<NextTaskState<CronRunCheckpoint, CronRunResult> | undefined>;
}

/**
 * One shell gate outcome. `fenced` and `aborted` place no settlement (the fenced commit already
 * recorded its own, and an aborted run settles through the abort path); `unknown` is the honest
 * replay fence, and `output` carries raw stdout for the caller to trim (`command`) or bound (`check`).
 */
export type ShellGateOutcome =
  | { readonly kind: "fenced" }
  | { readonly kind: "aborted" }
  | { readonly kind: "unknown"; readonly error: string }
  | {
      readonly kind: "error";
      readonly error: string;
      /**
       * Present for real runtime shell failures eligible for one-shot failure triage. Absent for
       * permanent revocations, missing commands, or live authority refusals, which fail closed.
       */
      readonly triage?: { readonly failureClass: CronGateFailureClass; readonly exitCode?: number };
    }
  | { readonly kind: "empty" }
  | { readonly kind: "output"; readonly stdout: string };

export interface ClassifyGateRequest {
  readonly runtime: GateRuntime;
  readonly job: CronJob;
  readonly originConversationId: ConversationId;
  readonly targetConversationId: ConversationId;
  /** Bounded, non-empty `check` output the tree routes. */
  readonly checkOutput: string;
  /** A deferred origin admission, preserved when the decision commit rewrites the checkpoint. */
  readonly originWaitStartedAtMs: number | undefined;
  /** The decision this run already committed, so a crash after it never asks or routes again. */
  readonly committed: CronClassifyDecision | undefined;
  /** The host's one configured classifier, absent when the configuration has none. */
  readonly classifier: CronClassifier | undefined;
  readonly context: Context;
}

export type ClassifyGateOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "decided"; readonly decision: CronClassifyDecision }
  | { readonly kind: "aborted" }
  | { readonly kind: "error"; readonly error: string };

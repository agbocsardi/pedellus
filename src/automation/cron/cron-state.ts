/**
 * Cron durable state projection and recovery: job/task views and statuses, run fences and
 * automation-conversation pointers, wait settlement, quiet/failure answer markers, background
 * target recovery and the legacy sleeping-timer disarm sweep.
 */
import type { Context, JsonValue } from "@earendil-works/chord";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import type {
  ConversationHandle,
  ConversationId,
  Cursor,
  EntryId,
  Harness,
  NextTaskState,
  Submission,
  SubmissionRecord,
  TaskId,
  TaskInspection,
  TaskRecord,
  TaskRuntime,
  Tx,
} from "@earendil-works/pi-durable";
import { MAX_DATE_MS } from "./cron-schedule.js";
import { sanitizedCronFaultError } from "./pipeline.js";
import {
  CRON_RUN_TASK_NAME,
  CRON_TIMER_TASK_NAME,
  CronJobsDoc,
  copyJob,
  errorText,
  isRecord,
  ownerOf,
  parseOccurrenceInput,
  runResult,
  sameOwner,
  terminalAborted,
  terminalFailed,
  zeroInput,
  type CronActor,
  type CronJobStatus,
  type CronJobView,
  type CronRunDelivery,
  type CronTargetSummary,
  type CronTaskStatus,
  type CronTaskSummary,
  type CronTimerResult,
} from "./cron-model.js";
import type {
  CronFault,
  CronJob,
  CronOccurrenceInput,
  CronRunCheckpoint,
  CronRunResult,
} from "./cron-types.js";
import {
  CronConversationDoc,
  readOneOffQueue,
  type CronOneOffQueueEntry,
} from "./cron-conversations.js";
import { CronDeliveryFaultsDoc, latestCronDeliveryFault } from "./cron-delivery.js";
import { assistantEntryText } from "../../shared/transcript.js";
import { waitForTurnAnswer } from "../../shared/background.js";

/**
 * The one owner-facing text a watch's deadline produces when it was asked to announce itself. It is
 * host text, never model text or a payload, and the host frames it in the origin chat as its own
 * notice rather than as scheduled output.
 */
export function cronWatchExpiryText(job: Pick<CronJob, "id" | "name">): string {
  return `Watch "${job.name}" (${job.id}) expired without completing.`;
}

export interface WaitSettlement {
  readonly status: "ok" | "error" | "unknown";
  readonly error: string | null;
  readonly answerEntryId: EntryId | null;
  readonly deliveryText?: string;
  readonly suppressDelivery?: boolean;
  /** True when authority revocation failed closed, so `allowQuiet` must not leak committed output. */
  readonly suppressEvidence?: boolean;
  /** True when a gate/authority refusal must fail closed with its notice and wake no triage turn. */
  readonly suppressTriage?: boolean;
}
/** An answer whose first line is exactly this marker reports that the occurrence failed. */
export const CRON_FAILURE_MARKER = "[FAILED]";
/**
 * For an `allowQuiet` job only: an answer beginning with this leading marker is not delivered.
 * Accepts `[QUIET]` alone on the first line (with any line ending) as well as `[QUIET]` followed
 * by whitespace, `:` or `.` before whitespace/end-of-text, or an en/em dash (`–`/`—`) and ordinary
 * same-line content.
 */
export const CRON_QUIET_MARKER = "[QUIET]";
export const CRON_QUIET_PREFIX = /^\[QUIET\](?:$|\s|[:.](?:$|\s)|[–—])/;
export function firstLineIs(entry: { readonly model?: readonly unknown[] } | undefined, marker: string): boolean {
  return assistantEntryText(entry).trimStart().split(/\r?\n/, 1)[0]!.trim() === marker;
}
/**
 * Whether `text` begins with an unambiguous leading `[QUIET]` marker. Rejects attached word/token
 * continuations (`[QUIETLY]`, `[QUIET]foo`), markdown links/references (`[QUIET](...)`,
 * `[QUIET][...]`), quoted or prefixed markers (`"[QUIET]"`, `` `[QUIET]` ``, `> [QUIET]`), wrong
 * case (`[quiet]`), and markers appearing later in the text.
 */
export function isCronQuietAnswer(text: string): boolean {
  return CRON_QUIET_PREFIX.test(text.trimStart());
}
export const reportsFailure = (entry: { readonly model?: readonly unknown[] } | undefined): boolean =>
  firstLineIs(entry, CRON_FAILURE_MARKER);
export const choosesQuiet = (entry: { readonly model?: readonly unknown[] } | undefined): boolean =>
  isCronQuietAnswer(assistantEntryText(entry));
export function outcomeOf(record: SubmissionRecord): WaitSettlement {
  if (record.status === "done" && record.type === "input") {
    return { status: "ok", error: null, answerEntryId: record.answer };
  }
  if (record.status === "unanswered" && typeof record.reason === "string") {
    const detail = record.detail === undefined ? "" : `: ${JSON.stringify(record.detail)}`;
    return { status: "error", error: `${record.reason}${detail}`, answerEntryId: null };
  }
  return { status: "error", error: "submission settled without an answer", answerEntryId: null };
}

/**
 * Whether an origin-mode occurrence may admit now. A live run means the occurrence would have to queue, so
 * it waits. A queued steer is the one remaining way an occurrence could share a final boundary, because
 * that boundary places one steer and one follow-up into the same next run; while an origin occurrence is
 * live an owner surface never admits a new steer, and the occurrence waits for a pre-existing one to drain.
 * Leftover queued follow-ups do not block it: only one follow-up is placed per boundary, so they can never
 * share a run with it.
 */
export async function chatIdleForOccurrence(
  runtime: {
    commit(
      change: (tx: Tx) => Promise<undefined>,
      context: Context,
    ): Promise<unknown>;
  },
  conversationId: ConversationId,
  context: Context,
): Promise<boolean> {
  let ready = false;
  await runtime.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, conversationId);
    const inbox = await tx.doc(InboxDoc, conversationId);
    ready = live.run === undefined && !inbox.items.some((item) => item.mode === "steer");
    return undefined;
  }, context);
  return ready;
}

/**
 * Wait for the native submission, but also notice a run that ended without answering it.
 * Durable's default `afterFailedRun: "keep"` leaves the input queued, so waiting only on
 * `submission.wait()` would never finish. Once the target is idle, a still-queued input has no
 * run left to answer it: withdraw it, record the error, and let the next timer continue. An
 * unresolved wait is neither: the admitted input may still be answered later, so the occurrence
 * records `unknown`, withdraws nothing and never retries the same input.
 */
export async function waitForAnswer(
  submission: Submission, conversation: ConversationHandle, context: Context,
): Promise<WaitSettlement> {
  const wait = await waitForTurnAnswer(submission, conversation, context);
  if (wait.kind === "settled") return outcomeOf(wait.record);
  if (wait.kind === "unresolved") {
    return {
      status: "unknown",
      error: `run outcome unknown: the admitted input can still be answered (submission is ${wait.record?.status ?? "unreadable"}); withdrawal was not confirmed and nothing was retried`,
      answerEntryId: null,
    };
  }
  return {
    status: "error",
    error: `run ended before answering (submission is ${wait.record.status})`,
    answerEntryId: null,
  };
}

export const TERMINAL_TASK: ReadonlySet<CronTaskStatus> = new Set([
  "completed", "failed", "aborted", "orphaned", "faulted", "missing",
]);
export const UNHEALTHY_TASK: ReadonlySet<CronTaskStatus> = new Set([
  "parked", "failed", "aborted", "orphaned", "faulted", "missing",
]);

/**
 * Sanitize one stored instant before it is projected: a legacy or damaged record can carry a time
 * no renderer, receipt or operator wire bound can print. It projects as `null` — no renderable
 * time — instead of throwing, so such jobs stay inspectable and cancellable; admission and timer
 * arming refuse out-of-range times outright, so nothing new is written in that state.
 */
export function renderableInstant(value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS
    ? value
    : null;
}

export function taskSummaryOf(
  taskId: number, task: TaskInspection | undefined,
  record: Awaited<ReturnType<Harness["getTask"]>>,
): CronTaskSummary {
  const state = record?.state;
  const blocked = task?.state.kind === "blocked" ? task.state : undefined;
  const status: CronTaskStatus = record === undefined
    ? "missing"
    : state?.status === "terminal"
      ? state.outcome.status
      : blocked !== undefined
        ? "parked"
        : state!.status;
  const outcome = state?.status === "terminal" ? state.outcome : undefined;
  return {
    taskId,
    status,
    scheduledAtMs: renderableInstant(
      record === undefined ? null : parseOccurrenceInput(record.input)?.scheduledAtMs ?? null,
    ),
    error: blocked?.error !== undefined
      ? errorText(blocked.error)
      : outcome?.status === "failed" || outcome?.status === "faulted" ? outcome.error.message : null,
    reason: blocked?.reason
      ?? (outcome?.status === "aborted" || outcome?.status === "orphaned" ? outcome.reason ?? null : null),
  };
}

export function jobStatusOf(
  job: CronJob, timer: CronTaskSummary | null,
  execution: CronTaskSummary | null, target: CronTargetSummary | null,
): CronJobStatus {
  if (job.cancelledAtMs !== null) return "cancelled";
  // An unhealthy timer or target must not be hidden by a still-running execution.
  if (timer !== null && UNHEALTHY_TASK.has(timer.status)) return timer.status;
  if (execution !== null && UNHEALTHY_TASK.has(execution.status)) return execution.status;
  if (target !== null && UNHEALTHY_TASK.has(target.status)) return target.status;
  // An admitted one-off run waiting for its shared conversation is queued, not running.
  if (execution !== null && execution.status === "waiting") return "queued";
  if (execution !== null && execution.status !== "completed" && execution.status !== "aborted") {
    return "running";
  }
  // A watch that retired itself with no run in flight has settled: a spent fire bound reads as
  // finished, a passed deadline as stopped, and a gate-failure disarm as paused.
  if (job.disarmedReason === "max_fires") return "completed";
  if (job.disarmedReason === "expired") return "stopped";
  if (job.disarmedReason === "failure") return "paused";
  if (timer !== null) return TERMINAL_TASK.has(timer.status) ? "stopped" : "scheduled";
  // An armed event watch has no clock timer of its own: once its latest run finishes, it stays
  // listening until a fire bound, deadline, or cancellation retires it.
  if (job.schedule.kind === "event") {
    return execution === null || execution.status === "completed" ? "scheduled" : execution.status;
  }
  if (execution !== null) return execution.status === "completed" ? "completed" : execution.status;
  return job.schedule.kind === "at" && job.lastOutcome !== null ? "completed" : "stopped";
}

export function runTargetOf(record: Awaited<ReturnType<Harness["getTask"]>>): ConversationId | null {
  const state = record?.state;
  const checkpoint = state !== undefined && "checkpoint" in state ? state.checkpoint : undefined;
  if (isRecord(checkpoint) && typeof checkpoint.targetConversationId === "number") {
    return checkpoint.targetConversationId as ConversationId;
  }
  return null;
}

/** A live background cron run's task-owned target, recovered from its durable checkpoint. */
export interface CronBackgroundTarget {
  readonly originConversationId: ConversationId;
  readonly targetConversationId: ConversationId;
}

/**
 * The target of one non-terminal cron run whose checkpoint already chose it. A background run's
 * target is task-owned and deliberately absent from the SessionMap, so it is restored from the run
 * task itself. An origin-mode run's target is the origin, which the map already restores.
 */
export function cronBackgroundTarget(task: unknown): CronBackgroundTarget | undefined {
  if (!isRecord(task) || task.kind !== CRON_RUN_TASK_NAME) return undefined;
  const { conversationId, state } = task;
  if (!Number.isSafeInteger(conversationId) || (conversationId as number) < 1) return undefined;
  if (!isRecord(state) || state.status === "terminal" || state.status === "completing") return undefined;
  if (!isRecord(state.checkpoint)) return undefined;
  const targetConversationId = state.checkpoint.targetConversationId;
  if (!Number.isSafeInteger(targetConversationId) || (targetConversationId as number) < 1) return undefined;
  if (targetConversationId === conversationId) return undefined;
  return {
    originConversationId: conversationId as ConversationId,
    targetConversationId: targetConversationId as ConversationId,
  };
}

export async function viewsOf(
  harness: Pick<Harness, "snapshot" | "getTask" | "inspect">,
  conversationId: ConversationId, actor: CronActor, context: Context,
): Promise<CronJobView[]> {
  const caller = ownerOf(actor);
  const doc = await harness.snapshot(CronJobsDoc, conversationId, context);
  if (doc === undefined) return [];
  const jobs = doc.jobs.filter((job) => sameOwner(job.owner, caller));
  if (jobs.length === 0) return [];
  const live = new Map((await harness.inspect(context)).tasks.map((task) => [Number(task.record.id), task]));
  // Delivery faults are derived diagnostics; a corrupt fault document must not hide the job list.
  let deliveryFaults: unknown;
  try {
    deliveryFaults = await harness.snapshot(CronDeliveryFaultsDoc, conversationId, context);
  } catch {
    deliveryFaults = undefined;
  }
  return Promise.all(jobs.map(async (job) => {
    const timerRecord = job.timerTaskId === null
      ? undefined
      : await harness.getTask(job.timerTaskId as TaskId<CronTimerResult>, context);
    const timer = job.timerTaskId === null
      ? null
      : taskSummaryOf(job.timerTaskId, live.get(job.timerTaskId), timerRecord);
    const executionRecord = job.executionTaskId === null
      ? undefined
      : await harness.getTask(job.executionTaskId as TaskId<CronRunResult>, context);
    const execution = job.executionTaskId === null
      ? null
      : taskSummaryOf(job.executionTaskId, live.get(job.executionTaskId), executionRecord);
    const targetConversationId = runTargetOf(executionRecord);
    let target: CronTargetSummary | null = null;
    if (targetConversationId !== null) {
      const targetLive = await harness.snapshot(LiveDoc, targetConversationId, context);
      const targetTaskId = targetLive?.run?.taskId;
      if (targetTaskId !== undefined) {
        const summary = taskSummaryOf(
          Number(targetTaskId), live.get(Number(targetTaskId)),
          await harness.getTask(targetTaskId, context),
        );
        target = {
          conversationId: targetConversationId,
          taskId: Number(targetTaskId),
          status: summary.status,
          error: summary.error,
          reason: summary.reason,
        };
      }
    }
    return {
      job: copyJob(job),
      status: jobStatusOf(job, timer, execution, target),
      nextAtMs: timer !== null && !TERMINAL_TASK.has(timer.status) ? timer.scheduledAtMs : null,
      // `timer.scheduledAtMs` above is already `renderableInstant`-sanitized by taskSummaryOf.
      timer,
      execution,
      target,
      deliveryFault: latestCronDeliveryFault(deliveryFaults, job.id),
    };
  }));
}

export interface RunFence {
  readonly job?: CronJob;
  readonly rejected?: NextTaskState<CronRunCheckpoint, CronRunResult>;
}

/**
 * Fence one run against the job record it was admitted for. A missing record, a generation change,
 * a cancellation, or a newer execution pointer means this task must neither run nor prepare
 * anything for that job; the caller retires an already-prepared target in the same commit.
 */
export function runFence(
  found: CronJob | undefined, input: CronOccurrenceInput, taskId: TaskId<CronRunResult>,
): RunFence {
  if (found === undefined) {
    return {
      rejected: terminalFailed<CronRunCheckpoint, CronRunResult>(
        runResult(input, "missing", "cron job record is missing"), "cron job record is missing",
      ),
    };
  }
  if (found.generation !== input.generation) {
    return {
      rejected: terminalAborted<CronRunCheckpoint, CronRunResult>(
        runResult(input, "superseded", "job generation changed"), "superseded",
      ),
    };
  }
  if (found.cancelledAtMs !== null) {
    return {
      rejected: terminalAborted<CronRunCheckpoint, CronRunResult>(
        runResult(input, "cancelled", "cancelled before execution"), "cancelled",
      ),
    };
  }
  if (found.executionTaskId !== taskId) {
    return {
      rejected: terminalAborted<CronRunCheckpoint, CronRunResult>(
        runResult(input, "superseded", "job is owned by another execution"), "superseded",
      ),
    };
  }
  return { job: copyJob(found) };
}

/**
 * Remove one run's catch-all queue entry. It is written in the same commit as the run's terminal
 * outcome or cancellation, so an admitted run that will never execute leaves the queue with it.
 */
export async function leaveOneOffQueue(
  doc: { oneOffQueue?: CronOneOffQueueEntry[] }, taskId: number,
): Promise<void> {
  try {
    const queue = readOneOffQueue(doc.oneOffQueue);
    const remaining = queue.filter((entry) => entry.taskId !== taskId);
    if (remaining.length === queue.length) return;
    doc.oneOffQueue = remaining;
  } catch {
    // This runs in a terminal commit: a damaged queue must not fault a run's recorded outcome.
    // A malformed queue then keeps its entries and stays visible to the claim phase that reads it.
  }
}

export type CronRunRuntime = TaskRuntime<CronOccurrenceInput, CronRunCheckpoint, CronRunResult, object>;

/**
 * Read one recorded automation conversation and its own class marker before the claim commit. It is
 * a plain snapshot read, so an unadoptable pointer never even gets a document written onto it;
 * `ensureAutomationConversation` then decides adoption from this exact pair.
 */
export async function recordedAutomationConversation(
  runtime: Pick<CronRunRuntime, "snapshot">,
  context: Context,
  recordedId: number | null | undefined,
): Promise<{ readonly id: number; readonly marker: unknown } | null> {
  if (recordedId === null || recordedId === undefined
    || !Number.isSafeInteger(recordedId) || recordedId < 1) return null;
  try {
    return {
      id: recordedId,
      marker: await runtime.snapshot(CronConversationDoc, recordedId as ConversationId, context),
    };
  } catch {
    return null;
  }
}

/** Project a terminal failed/faulted/orphaned/error run task into a retained `CronFault`. */
export function faultFromTerminalTask(
  task: TaskRecord<JsonValue, JsonValue, JsonValue> | undefined,
  recordedAtMs: number,
): CronFault | undefined {
  if (task?.state.status !== "terminal") return undefined;
  const outcome = task.state.outcome;
  const scheduledAtMs = parseOccurrenceInput(task.input)?.scheduledAtMs ?? 0;
  if (outcome.status === "failed" || outcome.status === "faulted" || outcome.status === "orphaned") {
    const raw = outcome.status === "failed" || outcome.status === "faulted"
      ? outcome.error.message
      : outcome.reason;
    return {
      taskId: Number(task.id),
      scheduledAtMs,
      recordedAtMs,
      error: sanitizedCronFaultError(raw, `execution ${outcome.status}`),
    };
  }
  if (outcome.status === "completed" && isRecord(outcome.result) && outcome.result.outcome === "error") {
    return {
      taskId: Number(task.id),
      scheduledAtMs,
      recordedAtMs,
      error: sanitizedCronFaultError(outcome.result.error, "run failed"),
    };
  }
  return undefined;
}

/**
 * Recovery sweep for legacy damage, run once by the host that owns the process before it serves
 * anything: a timer task persisted by an older build can sleep on a deadline beyond the shared
 * renderable bound. Durable restores such a sleep at open and, because the deadline can never come
 * due, nothing would ever run the phase that settles it. The sweep commits an abort mark on exactly
 * those timers through the supported `abortTask` path. Durable's public task contract is that an
 * abort mark does not wait for a sleep's `until`, so the committed mark itself ends the sleep: the
 * task leaves the wake computation and becomes runnable, and the timer's own abort handler later
 * settles it "cancelled" through the ordinary scheduler without arming an occurrence. The sweep
 * therefore does not wait for that settlement (an unbounded wait, which as `waitForTask` would also
 * resume scheduling early). Valid timers are untouched (the filter is exact), already-marked timers
 * are skipped, and job records are not mutated.
 *
 * Nothing here is best-effort: a scan, commit or abort failure (for example a storage failure that
 * fails the Durable session) and a cancelled `context` reject, so the caller can refuse to serve. A
 * timer that settled after the scan is the one benign race, and `abortTask` reports it as
 * `"terminal"` rather than throwing.
 *
 * Known limitation: Durable restores the sleep at open and arms its clamped native wakeup
 * reference once scheduling is enabled (`harness.resume()` inside `openGateway()`), so between
 * `openGateway()` returning and this sweep that reference still exists. That window is inert (the
 * due check holds forever for an out-of-range deadline, and the fire-phase guard settles the task
 * if it is ever run).
 */
export async function disarmInvalidSleepingCronTimers(
  harness: Pick<Harness, "commit" | "abortTask">,
  context: Context,
): Promise<number> {
  const invalid: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
  let cursor: Cursor | undefined;
  do {
    context.abortSignal?.throwIfAborted();
    const page = await harness.commit(
      (tx) => tx.scanTasks({ kind: CRON_TIMER_TASK_NAME, status: "sleeping" }, 1_000, cursor),
      context,
    );
    for (const record of page.items) {
      if (record.abortRequested) continue;
      const input = parseOccurrenceInput(record.input);
      if (input !== undefined && (input.scheduledAtMs < 0 || input.scheduledAtMs > MAX_DATE_MS)) {
        invalid.push(record);
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  let disarmed = 0;
  for (const record of invalid) {
    context.abortSignal?.throwIfAborted();
    if (await harness.abortTask(record.id as TaskId<CronTimerResult>, context) === "marked") disarmed += 1;
  }
  context.abortSignal?.throwIfAborted();
  return disarmed;
}

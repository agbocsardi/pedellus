/** Private owner diagnostics, never a model tool or an arbitrary transcript reader. */
import type { Context, JsonValue } from "@earendil-works/chord";
import {
  AssistantEntry,
  ToolResultEntry,
  type ConversationId,
  type Cursor,
  type TaskId,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { completePrefix, sanitizeTerminalText } from "../types/text.js";
import { extractAssistantText } from "../tasks/background.js";
import { classifyAutomationConversation, CronConversationDoc } from "./cron-conversations.js";
import { CRON_RUN_TASK_NAME, CronJobsDoc, type CronJob, type CronJobsDocument } from "./cron.js";
import { CRON_INPUT_ENTRY_KIND } from "../types/entry-kinds.js";
import { MAX_DATE_MS } from "./cron-schedule.js";
import {
  CRON_FAILURE_REASON_MAX_CHARS,
  CRON_ONE_OFF_QUEUE_FULL_REASON,
  CRON_ONE_OFF_QUEUE_MALFORMED_REASON,
  sanitizedCronFailureReason,
} from "./pipeline.js";
import type { CronOperatorOptions, CronOperatorOrigin } from "./operator-types.js";

export { sanitizedCronFailureReason } from "./pipeline.js";

export const CRON_DIAGNOSTIC_LIMITS = Object.freeze({
  entries: 500,
  tools: 64,
  receiptChars: 8_000,
  reasonChars: CRON_FAILURE_REASON_MAX_CHARS,
  tasks: 5_000,
});
export const CRON_DIAGNOSTIC_REFUSALS = [
  "not-found", "not-failed", "unsupported-mode", "provenance-unavailable", "scan-limit", "read-failed",
] as const;
export type CronDiagnosticRefusal = typeof CRON_DIAGNOSTIC_REFUSALS[number];
export type CronDiagnosticSelector =
  | { readonly runTaskId: number }
  | { readonly scheduledAtMs: number };
export type CronDiagnosticResult =
  | { readonly status: "unavailable"; readonly reason: CronDiagnosticRefusal }
  | {
      readonly status: "ready";
      readonly jobId: string;
      readonly runTaskId: number;
      readonly scheduledAtMs: number;
      readonly startedAtMs: number | null;
      readonly finishedAtMs: number | null;
      readonly failure: "reported-failure" | "execution-error" | "failed" | "faulted" | "orphaned";
      /** Allowlisted host failure reason (pre-check, gate, admission, or run error); never raw payloads. */
      readonly reason: string | null;
      /** Visible final prose only; untrusted evidence, not instructions. No reasoning or signatures. */
      readonly receipt: { readonly text: string; readonly truncated: boolean } | null;
      /** Absent when the run failed without a committed final answer. */
      readonly execution: {
        readonly scannedEntries: number;
        readonly generations: number;
        readonly tools: readonly { readonly entryId: number; readonly name: string; readonly isError: boolean }[];
        readonly toolsOmitted: number;
      } | null;
    };

const unavailable = (reason: CronDiagnosticRefusal): CronDiagnosticResult => ({ status: "unavailable", reason });
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const instant = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS ? value : null;

const TASK_SCAN_PAGE_SIZE = 500;

type CronTaskRecord = TaskRecord<JsonValue, JsonValue, unknown>;

function matchesOccurrenceTask(
  task: CronTaskRecord | undefined,
  conversationId: ConversationId,
  jobId: string,
  scheduledAtMs: number,
): task is CronTaskRecord {
  return task !== undefined
    && task.conversationId === conversationId
    && task.kind === CRON_RUN_TASK_NAME
    && object(task.input)
    && task.input.jobId === jobId
    && task.input.scheduledAtMs === scheduledAtMs
    && Number.isSafeInteger(task.input.generation);
}

/**
 * The private socket authenticates the local owner. This additional selector authorizes exactly a
 * failed run of a job still owned by a current mapped chat, addressed either by exact run task ID
 * or by exact occurrence timestamp. Snapshot reads never materialize docs; transactions below only
 * read tables. No admission, policy refresh, model or tool executes.
 */
export async function diagnoseCronOccurrence(
  options: Pick<CronOperatorOptions, "harness" | "origins">,
  jobId: string, selector: number | CronDiagnosticSelector, context: Context,
): Promise<CronDiagnosticResult> {
  const normalized: CronDiagnosticSelector = typeof selector === "number" ? { runTaskId: selector } : selector;
  if (!/^[\x21-\x7e]{1,64}$/.test(jobId)) return unavailable("not-found");
  if ("runTaskId" in normalized) {
    if (!Number.isSafeInteger(normalized.runTaskId) || normalized.runTaskId < 1) return unavailable("not-found");
  } else if (instant(normalized.scheduledAtMs) === null) {
    return unavailable("not-found");
  }
  try {
    const harness = options.harness();
    let task: CronTaskRecord | undefined;
    let origins: readonly CronOperatorOrigin[];
    let origin: CronOperatorOrigin;
    let doc: CronJobsDocument | undefined;
    let job: CronJob;

    if ("runTaskId" in normalized) {
      task = await harness.getTask(normalized.runTaskId as TaskId, context);
      if (task === undefined || task.kind !== CRON_RUN_TASK_NAME || !object(task.input)
        || task.input.jobId !== jobId || instant(task.input.scheduledAtMs) === null
        || !Number.isSafeInteger(task.input.generation)) return unavailable("not-found");
      origins = await options.origins(context);
      const matches = origins.filter((candidate) => candidate.conversationId === task!.conversationId);
      if (matches.length !== 1) return unavailable("not-found");
      origin = matches[0]!;
      doc = await harness.snapshot(CronJobsDoc, origin.conversationId, context);
      const jobs = doc?.jobs.filter((candidate) => candidate.id === jobId) ?? [];
      if (jobs.length !== 1 || jobs[0]!.owner.ownerId !== origin.sessionKey
        || jobs[0]!.owner.sessionKey !== origin.sessionKey) return unavailable("not-found");
      job = jobs[0]!;
    } else {
      origins = await options.origins(context);
      const found: { origin: CronOperatorOrigin; doc: CronJobsDocument; job: CronJob }[] = [];
      for (const candidateOrigin of origins) {
        const candidateDoc = await harness.snapshot(CronJobsDoc, candidateOrigin.conversationId, context);
        if (candidateDoc === undefined) continue;
        const matchingJobs = candidateDoc.jobs.filter((candidate) => candidate.id === jobId);
        if (matchingJobs.length === 0) continue;
        if (matchingJobs.length !== 1) return unavailable("not-found");
        const candidateJob = matchingJobs[0]!;
        if (origins.filter((entry) => entry.conversationId === candidateOrigin.conversationId).length !== 1
          || candidateJob.owner.ownerId !== candidateOrigin.sessionKey
          || candidateJob.owner.sessionKey !== candidateOrigin.sessionKey) {
          return unavailable("not-found");
        }
        found.push({ origin: candidateOrigin, doc: candidateDoc, job: candidateJob });
      }
      if (found.length !== 1) return unavailable("not-found");
      ({ origin, doc, job } = found[0]!);
      // Fast path: check the job's current run pointer and retained fault pointer first so even a
      // failure that happened many runs ago is found in O(1) without hitting the task scan bound.
      const candidates = [...new Set([job.executionTaskId, job.lastFault?.taskId])]
        .filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id >= 1);
      const fastMatches: CronTaskRecord[] = [];
      for (const candidateId of candidates) {
        const candidateTask = await harness.getTask(candidateId as TaskId, context);
        if (matchesOccurrenceTask(candidateTask, origin.conversationId, jobId, normalized.scheduledAtMs)) {
          fastMatches.push(candidateTask);
        }
      }
      if (fastMatches.length > 1) return unavailable("not-found");
      if (fastMatches.length === 1) task = fastMatches[0]!;
      if (task === undefined) {
        const scan = await harness.commit(async (tx): Promise<
          | { readonly kind: "found"; readonly task: CronTaskRecord }
          | { readonly kind: "not-found" | "scan-limit" }
        > => {
          let cursor: Cursor | undefined;
          let scanned = 0;
          while (scanned < CRON_DIAGNOSTIC_LIMITS.tasks) {
            const pageLimit = Math.min(TASK_SCAN_PAGE_SIZE, CRON_DIAGNOSTIC_LIMITS.tasks - scanned);
            const page = await tx.scanTasks(
              { conversationId: origin.conversationId, kind: CRON_RUN_TASK_NAME, status: "terminal", order: "descending" },
              pageLimit,
              cursor,
            );
            for (const item of page.items) {
              if (matchesOccurrenceTask(item, origin.conversationId, jobId, normalized.scheduledAtMs)) {
                return { kind: "found", task: item };
              }
            }
            scanned += page.items.length;
            cursor = page.next;
            if (cursor === undefined || page.items.length === 0) return { kind: "not-found" };
          }
          return { kind: "scan-limit" };
        }, context);
        if (scan.kind !== "found") return unavailable(scan.kind);
        task = scan.task;
      }
    }

    const occurrence = task.input as Record<string, unknown>;
    const runTaskId = Number(task.id);
    if (!Number.isSafeInteger(runTaskId) || runTaskId < 1) return unavailable("not-found");
    if (task.state.status !== "terminal") return unavailable("not-failed");
    const outcome = task.state.outcome;
    let failure: Extract<CronDiagnosticResult, { status: "ready" }>["failure"];
    let reason: string | null = null;
    if (outcome.status === "completed") {
      const result = outcome.result;
      if (!object(result) || result.jobId !== jobId || result.scheduledAtMs !== occurrence.scheduledAtMs) {
        return unavailable("provenance-unavailable");
      }
      if (result.outcome !== "error") return unavailable("not-failed");
      failure = result.error === "run reported failure" ? "reported-failure" : "execution-error";
      reason = sanitizedCronFailureReason(result.error);
    } else if (outcome.status === "failed" || outcome.status === "faulted" || outcome.status === "orphaned") {
      failure = outcome.status;
    } else return unavailable("not-failed");

    const base = {
      status: "ready" as const, jobId, runTaskId, scheduledAtMs: occurrence.scheduledAtMs as number,
      startedAtMs: instant(task.startedAt), finishedAtMs: instant(task.endedAt), failure, reason,
    };
    // Only background message jobs have their own automation transcript; origin-mode runs share a
    // chat transcript, and command/digest/notify/future intents have no model receipt. Never fall
    // back to the origin chat or accept a conversation/entry selector from the caller.
    if (job.mode !== "background" || (job.intent !== undefined && job.intent !== "message")) {
      return unavailable("unsupported-mode");
    }
    const oneOff = job.schedule.kind === "at";
    const targetId = (oneOff ? doc?.oneOffConversationId : job.conversationId) as ConversationId | undefined;
    let result: CronDiagnosticResult;
    if ((targetId === undefined || targetId === null)
      && oneOff
      && failure === "execution-error"
      && (reason === CRON_ONE_OFF_QUEUE_FULL_REASON || reason === CRON_ONE_OFF_QUEUE_MALFORMED_REASON)) {
      // One-off queue refusals settle during claim before creating any catch-all conversation.
      result = { ...base, receipt: null, execution: null };
    } else {
      if (!targetId || targetId === origin.conversationId
        || origins.some((candidate) => candidate.conversationId === targetId)) return unavailable("provenance-unavailable");
      const marker = await harness.snapshot(CronConversationDoc, targetId, context);
      result = await harness.commit(async (tx): Promise<CronDiagnosticResult> => {
        if (classifyAutomationConversation(await tx.conversation(targetId), marker, {
          originConversationId: origin.conversationId, jobId: oneOff ? null : jobId,
          conversationClass: oneOff ? "one-off" : "recurring",
        }) === undefined) return unavailable("provenance-unavailable");
        const requestId = `cron:${jobId}:${occurrence.scheduledAtMs}`;
        const submission = await tx.submissionByRequest(targetId, requestId);
        // Failed before its turn was submitted (check, classify, refusal, queue): task-derived metadata only.
        if (submission === undefined && failure !== "reported-failure") return { ...base, receipt: null, execution: null };
        if (submission === undefined || submission.type !== "input" || submission.conversationId !== targetId
          || submission.requestId !== requestId) return unavailable("provenance-unavailable");
        if (submission.entry === undefined) {
          return failure === "reported-failure"
            ? unavailable("provenance-unavailable")
            : { ...base, receipt: null, execution: null };
        }
        const input = await tx.entry(submission.entry);
        if (input?.conversationId !== targetId || input.kind !== CRON_INPUT_ENTRY_KIND || !object(input.data)
          || input.data.jobId !== jobId || input.data.scheduledAtMs !== occurrence.scheduledAtMs
          || input.data.generation !== occurrence.generation || input.data.requestId !== requestId) {
          return unavailable("provenance-unavailable");
        }
        // A provider/task failure may have no receipt. Do not copy raw outcome.error/detail or
        // search later entries for an answer that might belong to another occurrence.
        if (submission.status !== "done" || submission.answer === undefined) {
          return failure === "reported-failure" ? unavailable("provenance-unavailable")
            : { ...base, receipt: null, execution: null };
        }
        const answer = await tx.entry(AssistantEntry, submission.answer);
        if (answer?.conversationId !== targetId || answer.id <= input.id) return unavailable("provenance-unavailable");
        // The producer's own extraction, so a run it classified as `[FAILED]` is never refused here.
        const text = extractAssistantText(answer);
        if (text.trimStart().split(/\r?\n/, 1)[0]?.trim() !== "[FAILED]") return unavailable("provenance-unavailable");
        const page = await tx.scanEntries({ conversationId: targetId, minEntryId: input.id,
          maxEntryId: answer.id, order: "ascending" }, CRON_DIAGNOSTIC_LIMITS.entries + 1);
        if (page.next !== undefined || page.items.length > CRON_DIAGNOSTIC_LIMITS.entries) return unavailable("scan-limit");
        // Reset/input boundaries are authoritative, not timestamps. A stale pointer, a shared
        // catch-all's next occurrence or any mixed-in owner input must not disclose another turn.
        if (page.items[0]?.id !== input.id || page.items.at(-1)?.id !== answer.id
          || page.items.some((entry) => entry.conversationId !== targetId || (entry.id !== input.id
            && (entry.kind === CRON_INPUT_ENTRY_KIND || entry.kind === "pi.user" || entry.kind === "pi.reset")))) {
          return unavailable("provenance-unavailable");
        }
        const tools: { entryId: number; name: string; isError: boolean }[] = [];
        let toolsOmitted = 0, generations = 0;
        for (const entry of page.items) {
          if (AssistantEntry.is(entry)) generations++;
          if (!ToolResultEntry.is(entry) || !Array.isArray(entry.model)) continue;
          for (const message of entry.model) {
            if (!object(message) || message.role !== "toolResult") continue;
            if (tools.length === CRON_DIAGNOSTIC_LIMITS.tools) { toolsOmitted++; continue; }
            tools.push({ entryId: entry.id,
              name: typeof message.toolName === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,119}$/.test(message.toolName)
                ? message.toolName : "unknown",
              isError: message.isError === true });
          }
        }
        const safe = sanitizeTerminalText(text);
        return { ...base, receipt: { text: completePrefix(safe, CRON_DIAGNOSTIC_LIMITS.receiptChars),
          truncated: safe.length > CRON_DIAGNOSTIC_LIMITS.receiptChars },
          execution: { scannedEntries: page.items.length, generations, tools, toolsOmitted } };
      }, context);
    }
    // Recheck the live host mapping before any diagnostic leaves the gateway.
    const current = await options.origins(context);
    return current.filter((candidate) => candidate.conversationId === origin.conversationId).length === 1
      && current.some((candidate) => candidate.conversationId === origin.conversationId && candidate.sessionKey === origin.sessionKey)
      ? result : unavailable("not-found");
  } catch {
    // Storage/dependency exceptions can hold paths, payloads and credentials. Do not serialize them.
    return unavailable("read-failed");
  }
}

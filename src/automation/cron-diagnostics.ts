/** Private owner diagnostics, never a model tool or an arbitrary transcript reader. */
import type { Context } from "@earendil-works/chord";
import { AssistantEntry, ToolResultEntry, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import { completePrefix, sanitizeTerminalText } from "../terminal/text.js";
import { extractAssistantText } from "../tasks/background.js";
import { classifyAutomationConversation, CronConversationDoc } from "./cron-conversations.js";
import { CRON_INPUT_ENTRY_KIND, CRON_RUN_TASK_NAME, CronJobsDoc } from "./cron.js";
import type { CronOperatorOptions } from "./operator.js";

export const CRON_DIAGNOSTIC_LIMITS = Object.freeze({ entries: 500, tools: 64, receiptChars: 8_000 });
export const CRON_DIAGNOSTIC_REFUSALS = [
  "not-found", "not-failed", "unsupported-mode", "provenance-unavailable", "scan-limit", "read-failed",
] as const;
export type CronDiagnosticRefusal = typeof CRON_DIAGNOSTIC_REFUSALS[number];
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
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null;

/**
 * The private socket authenticates the local owner. This additional selector authorizes exactly a
 * failed run of a job still owned by a current mapped chat. Snapshot reads never materialize docs;
 * the transaction below only reads tables. No admission, policy refresh, model or tool executes.
 */
export async function diagnoseCronOccurrence(
  options: Pick<CronOperatorOptions, "harness" | "origins">,
  jobId: string, runTaskId: number, context: Context,
): Promise<CronDiagnosticResult> {
  if (!/^[\x21-\x7e]{1,64}$/.test(jobId) || !Number.isSafeInteger(runTaskId) || runTaskId < 1) {
    return unavailable("not-found");
  }
  try {
    const harness = options.harness();
    const task = await harness.getTask(runTaskId as TaskId, context);
    if (task === undefined || task.kind !== CRON_RUN_TASK_NAME || !object(task.input)
      || task.input.jobId !== jobId || instant(task.input.scheduledAtMs) === null
      || !Number.isSafeInteger(task.input.generation)) return unavailable("not-found");
    const occurrence = task.input;
    const origins = await options.origins(context);
    const matches = origins.filter((origin) => origin.conversationId === task.conversationId);
    if (matches.length !== 1) return unavailable("not-found");
    const origin = matches[0]!;
    const doc = await harness.snapshot(CronJobsDoc, origin.conversationId, context);
    const jobs = doc?.jobs.filter((job) => job.id === jobId) ?? [];
    const job = jobs[0];
    if (jobs.length !== 1 || job?.owner.ownerId !== origin.sessionKey
      || job.owner.sessionKey !== origin.sessionKey) return unavailable("not-found");
    if (task.state.status !== "terminal") return unavailable("not-failed");
    const outcome = task.state.outcome;
    let failure: Extract<CronDiagnosticResult, { status: "ready" }>["failure"];
    if (outcome.status === "completed") {
      const result = outcome.result;
      if (!object(result) || result.jobId !== jobId || result.scheduledAtMs !== task.input.scheduledAtMs) {
        return unavailable("provenance-unavailable");
      }
      if (result.outcome !== "error") return unavailable("not-failed");
      failure = result.error === "run reported failure" ? "reported-failure" : "execution-error";
    } else if (outcome.status === "failed" || outcome.status === "faulted" || outcome.status === "orphaned") {
      failure = outcome.status;
    } else return unavailable("not-failed");

    const base = {
      status: "ready" as const, jobId, runTaskId, scheduledAtMs: task.input.scheduledAtMs as number,
      startedAtMs: instant(task.startedAt), finishedAtMs: instant(task.endedAt), failure,
    };
    // These can contain interleaved owner inputs, or have no model transcript at all. Never fall
    // back to the origin chat or accept a conversation/entry selector from the caller.
    if (job.mode !== "background" || job.intent === "command" || job.intent === "digest" || job.intent === "notify") {
      return unavailable("unsupported-mode");
    }
    const oneOff = job.schedule.kind === "at";
    const targetId = (oneOff ? doc?.oneOffConversationId : job.conversationId) as ConversationId | undefined;
    if (!targetId || targetId === origin.conversationId
      || origins.some((candidate) => candidate.conversationId === targetId)) return unavailable("provenance-unavailable");
    const marker = await harness.snapshot(CronConversationDoc, targetId, context);
    const result = await harness.commit(async (tx): Promise<CronDiagnosticResult> => {
      if (classifyAutomationConversation(await tx.conversation(targetId), marker, {
        originConversationId: origin.conversationId, jobId: oneOff ? null : jobId,
        conversationClass: oneOff ? "one-off" : "recurring",
      }) === undefined) return unavailable("provenance-unavailable");
      const requestId = `cron:${jobId}:${occurrence.scheduledAtMs}`;
      const submission = await tx.submissionByRequest(targetId, requestId);
      // Failed before its turn was submitted (check, refusal, queue): task-derived metadata only.
      if (submission === undefined && failure !== "reported-failure") return { ...base, receipt: null, execution: null };
      if (submission === undefined || submission.type !== "input" || submission.conversationId !== targetId
        || submission.requestId !== requestId || submission.entry === undefined) return unavailable("provenance-unavailable");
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
    // Recheck the live host mapping before any receipt leaves the gateway.
    const current = await options.origins(context);
    return current.filter((candidate) => candidate.conversationId === origin.conversationId).length === 1
      && current.some((candidate) => candidate.conversationId === origin.conversationId && candidate.sessionKey === origin.sessionKey)
      ? result : unavailable("not-found");
  } catch {
    // Storage/dependency exceptions can hold paths, payloads and credentials. Do not serialize them.
    return unavailable("read-failed");
  }
}

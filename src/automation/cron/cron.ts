/**
 * Cron foundation entry point: installs the timer, run and failure-triage tasks, implements the
 * schedule/cancel/resume/inspect/list/event controller surface and coordinates host preparation,
 * shell/classifier gates, delivery admission and terminal settlement. The durable job model and
 * admission rules live in `cron-model.ts`, state/view projection in `cron-state.ts` and failure
 * triage in `cron-triage.ts`.
 */
import {
  randomUUID,
} from "node:crypto";
import {
  type Context,
} from "@earendil-works/chord";
import {
  AssistantEntry,
  ConversationBusy,
  ResetEntry,
  defineExtension,
  defineTask,
} from "@earendil-works/pi-durable";
import type {
  ConversationHandle,
  ConversationId,
  Harness,
  NextTaskState,
  Task,
  TaskId,
  TaskRuntime,
  Tx,
} from "@earendil-works/pi-durable";
import {
  MAX_DATE_MS,
  materializeCronSchedule,
  nextWatchTimerAtMs,
  validateWatchDeadline,
  type CronSchedule,
} from "./cron-schedule.js";
import {
  formatEventSummary,
  matchesEventTrigger,
  messageWithEventInput,
  parseLocalEventInput,
  recordEventDedupe,
} from "../events/events.js";
import {
  type CronDeliveryAdmission,
} from "./cron-delivery.js";
import {
  CRON_ONE_OFF_QUEUE_LIMIT,
  ensureAutomationConversation,
  readOneOffQueue,
  type CronOneOffQueueEntry,
} from "./cron-conversations.js";
import {
  CRON_MCP_REVOKED,
  CRON_SHELL_REVOKED,
  CronRequestError,
  boundCheckOutput,
  classifyPathText,
  classifyPresets,
  describeAssistantAnswer,
  messageWithCheckOutput,
  messageWithClassifyPath,
  runClassifyGate,
  runShellGate,
  sanitizedCronFaultError,
} from "./pipeline.js";
import {
  type CronClassifyDecision,
  type CronEventPayload,
  type CronJob,
  type CronOccurrenceInput,
  type CronRunCheckpoint,
  type CronRunFailureClass,
  type CronRunResult,
} from "./cron-types.js";
import {
  terminalCompleted,
  terminalAborted,
  terminalFailed,
  CRON_EXTENSION_NAME,
  CRON_TIMER_TASK_NAME,
  CRON_RUN_TASK_NAME,
  TIMER_TASK_VERSION,
  RUN_TASK_VERSION,
  ONE_OFF_QUEUE_FULL,
  ONE_OFF_QUEUE_MALFORMED,
  CRON_TARGET_ABORT_MS,
  CRON_ORIGIN_IDLE_RETRY_MS,
  CRON_ORIGIN_IDLE_WAIT_MS,
  CronJobsDoc,
  isRecord,
  errorText,
  sameOwner,
  ownerOf,
  intentOf,
  normalizeRequest,
  sameNormalizedRequest,
  parseOccurrenceInput,
  occurrenceKey,
  copyJob,
  timerResult,
  runResult,
  zeroInput,
} from "./cron-model.js";
import type {
  CronTimerCheckpoint,
  CronTimerResult,
  CronRunDelivery,
  CronWithdrawal,
  CronResumeResult,
  CronFoundationOptions,
  CronFoundation,
} from "./cron-model.js";
import {
  cronWatchExpiryText,
  reportsFailure,
  choosesQuiet,
  chatIdleForOccurrence,
  waitForAnswer,
  renderableInstant,
  runTargetOf,
  viewsOf,
  runFence,
  leaveOneOffQueue,
  recordedAutomationConversation,
  faultFromTerminalTask,
} from "./cron-state.js";
import type {
  WaitSettlement,
} from "./cron-state.js";
import {
  isTriageAuthorityRefusal,
  armFailureTriage,
  createCronTriageTask,
  finishRunWithTriage,
} from "./cron-triage.js";
import type {
  FailureTriageArmInfo,
} from "./cron-triage.js";

export { CRON_GATE_FAILURE_CLASSES, CRON_RUN_FAILURE_CLASSES, CRON_TRIAGE_FAILURE_CLASSES, CRON_TRIAGE_GATES } from "./cron-types.js";
export type {
  ClassifyGateOutcome,
  CronClassifyAction,
  CronClassifyActionKind,
  CronClassifyChoice,
  CronClassifyDecision,
  CronClassifyInvocation,
  CronClassifyNode,
  CronClassifySettlement,
  CronClassifyStep,
  CronClassifyTree,
  CronClassifier,
  CronCommandInvocation,
  CronCommandRunner,
  CronCommandSettlement,
  CronDisarmedReason,
  CronEventPayload,
  CronFailureTriagePreviousOutcome,
  CronFailureTriageState,
  CronFailureTriageStatus,
  CronFault,
  CronGateFailureClass,
  CronIntent,
  CronJob,
  CronMode,
  CronOccurrenceInput,
  CronOutcome,
  CronOwner,
  CronRoute,
  CronRouteMode,
  CronRunCheckpoint,
  CronRunFailureClass,
  CronRunResult,
  CronSkip,
  CronTriageFailureClass,
  CronTriageGate,
  GateRuntime,
  ShellGateOutcome,
  ShellGatePurpose,
  ShellGateRequest,
} from "./cron-types.js";

/**
 * The classifier tree and its bounds, the check-output formatting helpers, and the two gates over
 * them (shell, then optional classify) live in `./pipeline.ts`, so validation, the run phase and the
 * host share one implementation. They stay re-exported here, this module's public entry point.
 */
export {
  CRON_CHECK_MAX_OUTPUT_CHARS,
  CRON_CLASSIFY_LIMITS,
  CRON_CLASSIFY_TIMEOUT_MS,
  CronRequestError,
  boundCheckOutput,
  classifyPathText,
  classifyPresets,
  classifyTreeOf,
  describeAssistantAnswer,
  messageWithCheckOutput,
  messageWithClassifyPath,
  resolveClassifyTree,
  runClassifyGate,
  runShellGate,
} from "./pipeline.js";

import { CRON_INPUT_ENTRY_KIND, CRON_RESULT_ENTRY_KIND } from "../../types/entry-kinds.js";

export {
  CRON_EXTENSION_NAME,
  CRON_JOBS_KIND,
  CRON_MAX_COMMAND_CHARS,
  CRON_MAX_MCP_TOOLS,
  CRON_MAX_TIMEOUT_SECONDS,
  CRON_RUN_TASK_NAME,
  CRON_TIMER_TASK_NAME,
  CRON_TRIAGE_TASK_NAME,
  CronJobsDoc,
  cronJobMatchesRequest,
  originOccurrencePending,
} from "./cron-model.js";
export type {
  CronActor,
  CronCancellation,
  CronConversationWriter,
  CronDigest,
  CronDigestInvocation,
  CronDigestSettlement,
  CronEventOrigin,
  CronFinalization,
  CronFinalize,
  CronFoundation,
  CronFoundationOptions,
  CronJobsDocument,
  CronJobStatus,
  CronJobView,
  CronPreparation,
  CronPrepare,
  CronReset,
  CronResumeResult,
  CronRunDelivery,
  CronScheduleInput,
  CronScheduleReceipt,
  CronTargetSummary,
  CronTaskStatus,
  CronTaskSummary,
  CronTimerCheckpoint,
  CronTimerResult,
  CronTriageCheckpoint,
  CronTriageInput,
  CronTriageJobItem,
  CronTriageResult,
  CronWithdrawal,
} from "./cron-model.js";
export {
  CRON_QUIET_MARKER,
  cronBackgroundTarget,
  cronWatchExpiryText,
  disarmInvalidSleepingCronTimers,
  isCronQuietAnswer,
} from "./cron-state.js";
export type { CronBackgroundTarget } from "./cron-state.js";

export function createCronFoundation(options: CronFoundationOptions): CronFoundation {
  const prepare = options.prepare;
  const finalize = options.finalize;
  const digest = options.digest;
  const runCommand = options.runCommand;
  const reset = options.reset;
  const clock = options.now ?? (() => Date.now());
  const originWaitsForIdle = options.ownerSteering === true;
  const originIdleWaitMs = options.originIdleWaitMs ?? CRON_ORIGIN_IDLE_WAIT_MS;

  /**
   * The authority one occurrence's shell gate still needs when nothing runs the shell again: a
   * reattached `notify` decision, or a model turn admitted after a `check` already succeeded.
   * Revoked shell or MCP stamps fail with their fixed text, and the host revalidates live shell and
   * captured-MCP grants, so a removed `bash`, channel, server or sender fails closed instead of
   * delivering output or starting a turn from authority the job no longer has.
   */
  const gateAuthorityRefusal = async (
    job: CronJob, originConversationId: ConversationId, context: Context,
  ): Promise<string | undefined> => {
    if (job.shellRevokedAtMs !== undefined && job.shellRevokedAtMs !== null) return CRON_SHELL_REVOKED;
    const refusal = options.validateCommand === undefined
      ? "shell command execution is not enabled in this host"
      : await options.validateCommand(originConversationId, job.owner, context);
    if (refusal !== undefined) return refusal;
    if (job.mcpTools === undefined) return undefined;
    if (job.mcpRevokedAtMs !== undefined && job.mcpRevokedAtMs !== null) return CRON_MCP_REVOKED;
    return options.validateMcpGrant === undefined
      ? undefined
      : await options.validateMcpGrant(originConversationId, job.owner, job.mcpServers, context);
  };

  /**
   * Finish one already-prepared target inside the commit that ends its run. The target is the run
   * task's own conversation, chosen once in its checkpoint, so it cannot belong to a newer run.
   * `background` tells the host whether that target is a separate, task-owned conversation whose
   * captured authority is retired; an origin-mode target is the origin conversation itself and the
   * host leaves its policy alone. Delivery admission is offered for either mode.
   */
  const retireTarget = async (
    tx: Tx,
    originConversationId: ConversationId,
    targetConversationId: ConversationId,
    job: CronJob | null,
    occurrence: CronOccurrenceInput,
    delivery: CronRunDelivery | null,
    context: Context,
    origin: ConversationHandle | null = null,
  ): Promise<CronDeliveryAdmission | void> => {
    if (finalize === undefined) return;
    return finalize({
      tx, job, occurrence, originConversationId, targetConversationId,
      background: targetConversationId !== originConversationId,
      delivery,
      origin,
    }, context);
  };


  const triageTask = createCronTriageTask({
    authorizeTriageOrigin: options.authorizeTriageOrigin,
    authorizeRunTriageOrigin: options.authorizeRunTriageOrigin,
    prepareTriage: options.prepareTriage,
    originWaitsForIdle,
    originIdleWaitMs,
    retireTarget,
  });
  const runTask: Task<CronOccurrenceInput, CronRunCheckpoint, CronRunResult, object> =
    defineTask<CronOccurrenceInput, CronRunCheckpoint, CronRunResult>({
      name: CRON_RUN_TASK_NAME,
      version: RUN_TASK_VERSION,
      initial: () => ({ phase: "claim", targetConversationId: null }),
      // Stored version 1 chose its target and executed in one `run` phase. Mapping it to `execute`
      // lets an in-flight occurrence finish in the conversation it already prepared, whoever owns
      // it; one that crashed before choosing a target claims one under the conversation model.
      migrate: (input, checkpoint) => {
        const stored = isRecord(checkpoint) ? checkpoint : {};
        const target = stored.targetConversationId;
        const chosen = Number.isSafeInteger(target) && (target as number) > 0
          ? target as ConversationId
          : null;
        return {
          input: input as CronOccurrenceInput,
          checkpoint: (chosen === null
            ? { phase: "claim", targetConversationId: null }
            : { phase: "execute", targetConversationId: chosen }) as CronRunCheckpoint,
        };
      },
      phases: {
        /**
         * Resolve this run's conversation and its place in the shared queue, then prepare this run's
         * authority and workspace context — all in one commit. A run that has to wait behind another
         * one commits only its waiting state, so nothing is prepared and no authority exists while
         * it is queued.
         */
        claim: async (running, runtime, context) => {
          const input = parseOccurrenceInput(running.input);
          if (input === undefined) {
            await runtime.commit(
              () => terminalFailed<CronRunCheckpoint, CronRunResult>(
                runResult(zeroInput, "missing", "task input is invalid"), "task input is invalid",
              ),
              context,
            );
            return;
          }
          let refused: string | null = null;
          let waitFor: TaskId | null = null;
          let fenced = false;
          let prepareError: string | null = null;
          let target: ConversationId | null = null;
          // Read the recorded conversation pointers and their own class markers before the claim
          // commit. A snapshot read creates nothing, so a damaged or hand-edited pointer cannot even
          // have a marker written onto the chat it names; a pointer that changed before the commit
          // is simply not adopted and costs one new conversation. `Tx` has no non-creating
          // conversation-document read, so this pre-read is the only correct way to avoid
          // materializing a marker on an unrelated conversation. The marker is stale evidence by
          // commit time and `ensureAutomationConversation` re-reads owner, parent and marker there,
          // so owner/parent/root safety is decided in the transaction that also records the pointer:
          // no chat, root, fork or task-owned conversation can be pulled into the automation class.
          const before = await runtime.snapshot(CronJobsDoc, running.conversationId, context);
          const beforeJob = before?.jobs.find((candidate) => candidate.id === input.jobId);
          const jobPointer = await recordedAutomationConversation(
            runtime, context, beforeJob?.conversationId,
          );
          const oneOffPointer = await recordedAutomationConversation(
            runtime, context, before?.oneOffConversationId,
          );

          await runtime.commit(async (tx) => {
            const doc = await tx.doc(CronJobsDoc, running.conversationId);
            const fence = runFence(
              doc.jobs.find((candidate) => candidate.id === input.jobId), input, running.id,
            );
            if (fence.rejected !== undefined) {
              // A fenced run leaves the catch-all queue too: a one-off cancelled while the gateway
              // was down is claimed again on reopen and terminates here.
              await leaveOneOffQueue(doc, running.id);
              fenced = true;
              return fence.rejected;
            }
            const stored = doc.jobs.find((candidate) => candidate.id === input.jobId)!;
            const job = fence.job!;
            const background = job.mode === "background" && intentOf(job) === "message";
            if (!background) {
              // Origin mode keeps its semantics: the occurrence runs in the origin chat itself, and
              // the owner's own reset is that conversation's boundary.
              target = running.conversationId;
            } else if (job.schedule.kind !== "at") {
              // A recurring job keeps one conversation for its whole life; each run is an episode.
              target = await ensureAutomationConversation(tx, {
                originConversationId: running.conversationId,
                conversationClass: "recurring",
                jobId: job.id,
                recorded: jobPointer?.id === stored.conversationId ? jobPointer : null,
              });
              stored.conversationId = target;
            } else {
              // One-off jobs share one catch-all conversation per origin and queue on it.
              let queue: CronOneOffQueueEntry[] | null;
              try {
                queue = readOneOffQueue(doc.oneOffQueue);
              } catch {
                queue = null;
              }
              if (queue === null) {
                // A malformed queue is never guessed at or rewritten: the occurrence is refused with
                // visible text instead of faulting its run task and blocking the job behind it.
                refused = ONE_OFF_QUEUE_MALFORMED;
              } else {
                // An entry whose run task already ended can never execute, so it must not hold the
                // queue in front of a live occurrence after a crash or a lost pointer.
                const live: CronOneOffQueueEntry[] = [];
                for (const entry of queue) {
                  const record = await tx.task(entry.taskId as TaskId);
                  if (record !== undefined && record.state.status !== "terminal") live.push(entry);
                }
                if (!live.some((entry) => entry.taskId === running.id)) {
                  if (live.length >= CRON_ONE_OFF_QUEUE_LIMIT) refused = ONE_OFF_QUEUE_FULL;
                  else {
                    live.push({
                      jobId: job.id,
                      scheduledAtMs: input.scheduledAtMs,
                      taskId: running.id,
                    });
                  }
                }
                doc.oneOffQueue = live;
                // A refused occurrence leaves the conversation untouched: nothing is created or
                // classified for it, so a full queue never leaves a new catch-all behind.
                if (refused === null) {
                  const head = live[0];
                  if (head !== undefined && head.taskId !== running.id) {
                    // Waiting commits only this waiting state: a queued run needs no target yet, so
                    // it neither creates nor records a catch-all conversation. It re-reads the
                    // document when it wakes, so the one-catch-all-per-origin identity cannot be
                    // split by two runs claiming in the same tick.
                    waitFor = head.taskId as TaskId;
                  } else {
                    target = await ensureAutomationConversation(tx, {
                      originConversationId: running.conversationId,
                      conversationClass: "one-off",
                      jobId: null,
                      recorded: oneOffPointer?.id === doc.oneOffConversationId ? oneOffPointer : null,
                    });
                    doc.oneOffConversationId = target;
                  }
                }
              }
            }
            if (refused !== null) {
              // A full or unreadable queue: this occurrence is refused with fixed text the job record
              // keeps for `list`; no catch-all conversation is created, and one-shot failure triage
              // owns the single user-facing notice instead of inventing a channel record here.
              const finishedAtMs = runtime.now();
              await armFailureTriage(
                tx, doc, stored, running.conversationId, input, running.id, finishedAtMs,
                { gate: "run", failureClass: "run_error", error: sanitizedCronFaultError(refused) },
                context,
                triageTask,
              );
              stored.lastOutcome = {
                scheduledAtMs: input.scheduledAtMs,
                finishedAtMs,
                status: "error",
                error: refused,
                conversationId: target ?? running.conversationId,
              };
              stored.lastFault = {
                taskId: Number(running.id),
                scheduledAtMs: input.scheduledAtMs,
                recordedAtMs: finishedAtMs,
                error: refused,
              };
              return terminalCompleted<CronRunCheckpoint, CronRunResult>(
                runResult(input, "error", refused),
              );
            }
            if (waitFor !== null) {
              // Wait for the run ahead in the durable queue, then claim again: the order is the
              // document's order, so it survives a restart and is never decided in memory.
              return {
                status: "waiting",
                on: [waitFor],
                policy: "allSettled",
                checkpoint: { phase: "claim", targetConversationId: null },
              };
            }
            try {
              if (background && prepare !== undefined) {
                await prepare({
                  tx,
                  job: copyJob(stored),
                  occurrence: input,
                  originConversationId: running.conversationId,
                  targetConversationId: target!,
                  background: true,
                }, context);
              }
            } catch (error) {
              // Returning nothing leaves the task's state unchanged, but the staged document writes
              // still commit: this run's conversation, its marker, the job's or the origin's pointer
              // and the queue entry all stay, and nothing was prepared that could be retired.
              prepareError = `preparation failed: ${errorText(error)}`;
              return undefined;
            }
            return {
              status: "running",
              checkpoint: { phase: "execute", targetConversationId: target! },
            };
          }, context);

          // A run whose claim committed a terminal fence has already settled: there is nothing left
          // to finish, and finishing again would rely on the framework refusing a terminal task.
          if (fenced) return;
          if (runtime.signal.aborted || refused !== null) return;
          if (prepareError !== null || target === null) {
            await finishRun(
              runtime, running.conversationId, running.id, input,
              {
                status: "error",
                error: prepareError ?? "execution could not be prepared",
                answerEntryId: null,
              },
              target ?? running.conversationId, context,
            );
          }
        },

        /**
         * Submit this run's occurrence into its chosen conversation and record the settlement. The
         * job is fenced once more here, so a run cancelled after its claim neither places an input
         * nor keeps the authority its claim prepared.
         */
        execute: async (running, runtime, context) => {
          const input = parseOccurrenceInput(running.input);
          const targetConversationId = running.state.checkpoint.targetConversationId;
          if (input === undefined || targetConversationId === null) {
            await runtime.commit(
              () => terminalFailed<CronRunCheckpoint, CronRunResult>(
                runResult(input ?? zeroInput, "missing", "run checkpoint is invalid"),
                "run checkpoint is invalid",
              ),
              context,
            );
            return;
          }
          let job: CronJob | undefined;
          let wasRejected = false;
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(CronJobsDoc, running.conversationId);
            const fence = runFence(
              doc.jobs.find((candidate) => candidate.id === input.jobId), input, running.id,
            );
            if (fence.rejected === undefined) {
              job = fence.job;
              return undefined;
            }
            wasRejected = true;
            await retireTarget(
              tx, running.conversationId, targetConversationId, null, input, null, context,
            );
            await leaveOneOffQueue(doc, running.id);
            return fence.rejected;
          }, context);
          if (wasRejected || job === undefined) return;

          const conversation = await runtime.conversation(targetConversationId, context);
          if (conversation === undefined) {
            await finishRun(
              runtime, running.conversationId, running.id, input,
              { status: "error", error: "target conversation is missing", answerEntryId: null },
              targetConversationId, context,
            );
            return;
          }

          const deferOrigin = async (completedCheck?: {
            readonly checkOutput: string;
            readonly classifyDecision?: CronClassifyDecision;
          }): Promise<void> => {
            const checkpoint = running.state.checkpoint;
            const startedAt = checkpoint.phase === "execute"
              ? checkpoint.originWaitStartedAtMs ?? runtime.now()
              : runtime.now();
            if (runtime.now() - startedAt >= originIdleWaitMs) {
              await finishRun(
                runtime, running.conversationId, running.id, input,
                {
                  status: "error",
                  error: "scheduled run could not start within five minutes; chat work or queued steering is blocking it",
                  answerEntryId: null,
                },
                targetConversationId, context,
              );
              return;
            }
            await runtime.sleepUntil(runtime.now() + CRON_ORIGIN_IDLE_RETRY_MS, {
              phase: "execute",
              targetConversationId,
              originWaitStartedAtMs: startedAt,
              ...(completedCheck === undefined ? {} : {
                commandState: "completed" as const,
                checkOutput: completedCheck.checkOutput,
                ...(completedCheck.classifyDecision === undefined ? {} : { classifyDecision: completedCheck.classifyDecision }),
              }),
            }, context);
          };

          let settlement: WaitSettlement;
          if (job.intent === "digest") {
            // A digest occurrence is a host entry, not a model turn: it asks for the same bounded
            // native execution a manual command uses, with this authenticated origin's current
            // authority. The message is never submitted and no target conversation is involved.
            try {
              settlement = digest === undefined
                ? { status: "error", error: "memory digestion is not available in this host", answerEntryId: null }
                : { ...(await digest({ job, occurrence: input, originConversationId: running.conversationId }, context)), answerEntryId: null };
            } catch (error) {
              if (runtime.signal.aborted) return;
              settlement = { status: "error", error: errorText(error), answerEntryId: null };
            }
            if (runtime.signal.aborted) return;
            await finishRun(
              runtime, running.conversationId, running.id, input, settlement,
              targetConversationId, context,
            );
            return;
          }
          const currentCheckpoint = running.state.checkpoint.phase === "execute" ? running.state.checkpoint : undefined;
          /**
           * The commit that must decide ownership before any shell spawn: a run whose job record,
           * generation, cancellation or execution pointer moved on neither runs nor keeps whatever
           * its claim prepared. Both shell gates share it, so a shell is never started after a
           * cancellation that already won.
           */
          const dispatchFence = async (
            tx: Tx,
          ): Promise<NextTaskState<CronRunCheckpoint, CronRunResult> | undefined> => {
            const doc = await tx.doc(CronJobsDoc, running.conversationId);
            const fence = runFence(
              doc.jobs.find((candidate) => candidate.id === input.jobId), input, running.id,
            );
            if (fence.rejected === undefined) return undefined;
            await retireTarget(
              tx, running.conversationId, targetConversationId, null, input, null, context,
            );
            await leaveOneOffQueue(doc, running.id);
            return fence.rejected;
          };
          if (job.intent === "command") {
            // A standalone command occurrence runs through the host's guarded shell without starting
            // any model turn. The gate owns the revocation, replay and dispatch fences for it.
            const gate = await runShellGate({
              runtime,
              job,
              occurrence: input,
              originConversationId: running.conversationId,
              targetConversationId,
              purpose: "command",
              command: job.command,
              runCommand,
              commandState: currentCheckpoint?.commandState,
              originWaitStartedAtMs: currentCheckpoint?.originWaitStartedAtMs,
              context,
              fence: dispatchFence,
            });
            if (gate.kind === "fenced" || gate.kind === "aborted") return;
            if (gate.kind === "error" && gate.triage !== undefined) {
              await finishRunWithTriage(
                { retireTarget, triageTask },
                runtime, running.conversationId, running.id, input,
                "command", gate.error, gate.triage, targetConversationId, context,
              );
              return;
            }
            if (gate.kind === "unknown" || gate.kind === "error") {
              await finishRun(
                runtime, running.conversationId, running.id, input,
                {
                  status: gate.kind === "unknown" ? "unknown" : "error",
                  error: gate.error,
                  answerEntryId: null,
                  suppressTriage: true,
                },
                targetConversationId, context,
              );
              return;
            }
            const output = gate.kind === "output" ? gate.stdout.trim() : "";
            await finishRun(
              runtime, running.conversationId, running.id, input,
              output === ""
                ? { status: "ok", error: null, answerEntryId: null, suppressDelivery: true }
                : { status: "ok", error: null, answerEntryId: null, deliveryText: output },
              targetConversationId, context,
            );
            return;
          }
          let checkOutput: string | undefined = currentCheckpoint?.checkOutput;
          // An event-triggered run carries the payload that admitted it. `notify` delivers that payload
          // itself with no model turn at all; `message` treats it as the run's gate output, so the
          // optional tree routes it and the model turn receives it under the event framing below.
          const event = input.event;
          if (event !== undefined) {
            const eventText = formatEventSummary(event);
            if (intentOf(job) === "notify") {
              await finishRun(
                runtime, running.conversationId, running.id, input,
                { status: "ok", error: null, answerEntryId: null, deliveryText: eventText },
                targetConversationId, context,
              );
              return;
            }
            checkOutput = eventText;
          }
          if (event === undefined && job.check !== undefined && currentCheckpoint?.commandState !== "completed") {
            // Check permanent revocation and replay fence before resolving a preset, so a revoked
            // gate or uncertain pre-restart dispatch is never masked by a removed preset.
            if (job.preset !== undefined
              && !(job.shellRevokedAtMs !== undefined && job.shellRevokedAtMs !== null)
              && !(job.mcpTools !== undefined && job.mcpRevokedAtMs !== undefined && job.mcpRevokedAtMs !== null)
              && currentCheckpoint?.commandState !== "dispatched") {
              const presetRefusal = options.validatePreset === undefined
                ? "no model presets are configured"
                : options.validatePreset(job.preset);
              if (presetRefusal !== undefined) {
                await finishRun(
                  runtime, running.conversationId, running.id, input,
                  { status: "error", error: presetRefusal, answerEntryId: null },
                  targetConversationId, context,
                );
                return;
              }
            }
            const gate = await runShellGate({
              runtime,
              job,
              occurrence: input,
              originConversationId: running.conversationId,
              targetConversationId,
              purpose: "check",
              command: job.check,
              runCommand,
              commandState: currentCheckpoint?.commandState,
              originWaitStartedAtMs: currentCheckpoint?.originWaitStartedAtMs,
              context,
              fence: dispatchFence,
            });
            if (gate.kind === "fenced" || gate.kind === "aborted") return;
            if (gate.kind === "error" && gate.triage !== undefined) {
              await finishRunWithTriage(
                { retireTarget, triageTask },
                runtime, running.conversationId, running.id, input,
                "check", gate.error, gate.triage, targetConversationId, context,
              );
              return;
            }
            if (gate.kind === "unknown" || gate.kind === "error") {
              await finishRun(
                runtime, running.conversationId, running.id, input,
                {
                  status: gate.kind === "unknown" ? "unknown" : "error",
                  error: gate.error,
                  answerEntryId: null,
                  suppressTriage: true,
                },
                targetConversationId, context,
              );
              return;
            }
            if (gate.kind === "empty") {
              // Empty stdout on exit 0 means nothing changed: skip the model turn cleanly and silently.
              await finishRun(
                runtime, running.conversationId, running.id, input,
                {
                  status: "ok",
                  error: "check returned no output; model turn skipped",
                  answerEntryId: null,
                  suppressDelivery: true,
                },
                targetConversationId, context,
              );
              return;
            }
            const bounded = boundCheckOutput(gate.stdout);
            checkOutput = bounded;
            await runtime.commit(
              () => ({
                status: "running" as const,
                checkpoint: {
                  phase: "execute" as const,
                  targetConversationId,
                  ...(currentCheckpoint?.originWaitStartedAtMs === undefined
                    ? {}
                    : { originWaitStartedAtMs: currentCheckpoint.originWaitStartedAtMs }),
                  commandState: "completed" as const,
                  checkOutput: bounded,
                },
              }),
              context,
            );
          }
          // A `classify` tree routes non-empty check output before any model turn. Its decision is
          // committed before acting, so a crash after it reattaches to the same outcome; a crash while
          // asking only repeats the side-effect-free classifier questions.
          let classifyDecision: CronClassifyDecision | undefined = currentCheckpoint?.classifyDecision;
          if (job.classify !== undefined) {
            const gate = await runClassifyGate({
              runtime,
              job,
              originConversationId: running.conversationId,
              targetConversationId,
              checkOutput: checkOutput ?? "",
              originWaitStartedAtMs: currentCheckpoint?.originWaitStartedAtMs,
              committed: classifyDecision,
              classifier: options.classifier,
              context,
            });
            if (gate.kind === "aborted") return;
            if (gate.kind === "error") {
              await finishRun(
                runtime, running.conversationId, running.id, input,
                { status: "error", error: gate.error, answerEntryId: null },
                targetConversationId, context,
              );
              return;
            }
            if (gate.kind === "decided") classifyDecision = gate.decision;
          }
          if (event === undefined && classifyDecision !== undefined && classifyDecision.action === "notify") {
            // A decision reattached after a crash delivers shell output only while the check's shell
            // and captured-MCP authority still holds, as a `run` outcome re-checks it before
            // submitting. Nothing runs the shell here, so this is the only revalidation. An event
            // watch ran no shell at all, so it has no shell authority to revalidate.
            const refusal = await gateAuthorityRefusal(job, running.conversationId, context);
            if (refusal !== undefined) {
              await finishRun(
                runtime, running.conversationId, running.id, input,
                { status: "error", error: refusal, answerEntryId: null, suppressEvidence: true, suppressTriage: true },
                targetConversationId, context,
              );
              return;
            }
          }
          if (classifyDecision !== undefined && classifyDecision.action !== "run") {
            const path = classifyPathText(classifyDecision.path);
            await finishRun(
              runtime, running.conversationId, running.id, input,
              classifyDecision.action === "skip"
                ? { status: "ok", error: `classifier chose skip (${path})`, answerEntryId: null, suppressDelivery: true }
                : { status: "ok", error: `classifier chose notify (${path})`, answerEntryId: null, deliveryText: checkOutput ?? "" },
              targetConversationId, context,
            );
            return;
          }
          const effectivePreset = classifyDecision?.preset ?? job.preset;
          try {
            const requestId = occurrenceKey(input.jobId, input.scheduledAtMs);
            // Keep an origin occurrence away from a queued owner steer: the native final boundary
            // would otherwise place both into one run and both delivery paths would send its answer.
            // Defer while a run or steer is present, then reject admission if a run starts meanwhile.
            // Other queued follow-ups may still precede it. A non-steering host keeps historical queueing.
            const origin = targetConversationId === running.conversationId && originWaitsForIdle;
            let settled: unknown;
            let boundaryPlaced = false;
            await runtime.commit(async (tx) => {
              settled = await tx.submissionByRequest(targetConversationId, requestId);
              if (settled !== undefined) return undefined;
              // The boundary is itself a durable entry: a retry after a crash between `reset(...)` and
              // `submit(...)` finds it as the newest entry and places no second one. A boundary that
              // is already the end of the conversation means the run's context is already empty.
              const newest = await tx.scanEntries({ conversationId: targetConversationId, order: "descending" }, 1);
              boundaryPlaced = newest.items[0]?.kind === ResetEntry.kind;
              return undefined;
            }, context);
            const completedCheck = checkOutput === undefined
              ? undefined
              : { checkOutput, ...(classifyDecision === undefined ? {} : { classifyDecision }) };
            if (settled === undefined) {
              // Before admitting a *new* model submission (including after reopening at `completed`),
              // revalidate any named preset and check-gate authority so a revoked preset/tool/channel
              // fails closed instead of falling back to another model or bypassing revocation.
              if (job.check !== undefined) {
                const refusal = await gateAuthorityRefusal(job, running.conversationId, context);
                if (refusal !== undefined) {
                  await finishRun(
                    runtime, running.conversationId, running.id, input,
                    { status: "error", error: refusal, answerEntryId: null, suppressEvidence: true, suppressTriage: true },
                    targetConversationId, context,
                  );
                  return;
                }
              }
              if (effectivePreset !== undefined) {
                const refusal = options.validatePreset === undefined
                  ? "no model presets are configured"
                  : options.validatePreset(effectivePreset);
                if (refusal !== undefined) {
                  await finishRun(
                    runtime, running.conversationId, running.id, input,
                    { status: "error", error: refusal, answerEntryId: null },
                    targetConversationId, context,
                  );
                  return;
                }
              }
            }
            if (origin && settled === undefined && !(await chatIdleForOccurrence(runtime, targetConversationId, context))) {
              await deferOrigin(completedCheck);
              return;
            }
            // Each run is a new episode: a native reset boundary keeps every earlier entry stored
            // and searchable while this run's model context starts empty. It is the same native
            // reset `/new` places, admitted before this run's own input, so an ordered inbox keeps
            // the boundary ahead of the input even if another run is still finishing.
            if (settled === undefined && !boundaryPlaced && targetConversationId !== running.conversationId
              && reset !== undefined) {
              await reset(targetConversationId, context);
            }
            const submissionDraft = {
              type: "input" as const,
              // The job's own message is the whole input (plus bounded check output, or the pushed event
              // when this run was admitted by one): the host appends no delivery instruction, because
              // delivery is the job's `silent` setting, never the run's own choice. Only an `allowQuiet`
              // job's own message can tell the run about the `[QUIET]` marker.
              content: event !== undefined
                ? (classifyDecision === undefined
                  ? messageWithEventInput(job.message, event)
                  : messageWithClassifyPath(
                    messageWithEventInput(classifyDecision.message ?? job.message, event), classifyDecision.path,
                  ))
                : checkOutput === undefined
                  ? job.message
                  : classifyDecision === undefined
                    ? messageWithCheckOutput(job.message, checkOutput)
                    : messageWithClassifyPath(
                      messageWithCheckOutput(classifyDecision.message ?? job.message, checkOutput), classifyDecision.path,
                    ),
              requestId,
              entry: {
                kind: CRON_INPUT_ENTRY_KIND,
                data: {
                  jobId: input.jobId,
                  scheduledAtMs: input.scheduledAtMs,
                  generation: input.generation,
                  requestId,
                },
              },
              // Atomic re-check: an input that arrived after the idle read makes this throw instead of
              // queueing, so the occurrence sleeps and retries rather than joining that turn.
              ...(origin ? { whenBusy: "reject" as const } : {}),
            };
            if (settled === undefined) {
              // Admit a *new* submission atomically with the job fence and any live preset binding
              // update, so cancellation that already committed can never race ahead of submit.
              let submitFenced = false;
              let submitRefusal: string | undefined;
              await runtime.commit(async (tx) => {
                const existing = await tx.submissionByRequest(targetConversationId, requestId);
                if (existing !== undefined) return undefined;
                const doc = await tx.doc(CronJobsDoc, running.conversationId);
                const fence = runFence(
                  doc.jobs.find((candidate) => candidate.id === input.jobId), input, running.id,
                );
                if (fence.rejected !== undefined) {
                  submitFenced = true;
                  await retireTarget(
                    tx, running.conversationId, targetConversationId, null, input, null, context,
                  );
                  await leaveOneOffQueue(doc, running.id);
                  return fence.rejected;
                }
                if (options.prepareSubmit !== undefined) {
                  const refusal = await options.prepareSubmit({
                    tx,
                    job: fence.job!,
                    preset: effectivePreset,
                    originConversationId: running.conversationId,
                    targetConversationId,
                    background: targetConversationId !== running.conversationId,
                  }, context);
                  if (refusal !== undefined) {
                    submitRefusal = refusal;
                    return undefined;
                  }
                }
                await conversation.submit(tx, submissionDraft);
                return undefined;
              }, context);
              if (submitFenced || runtime.signal.aborted) return;
              if (submitRefusal !== undefined) {
                await finishRun(
                  runtime, running.conversationId, running.id, input,
                  { status: "error", error: submitRefusal, answerEntryId: null },
                  targetConversationId, context,
                );
                return;
              }
            }
            const submission = await conversation.submit(submissionDraft, context);
            settlement = await waitForAnswer(submission, conversation, context);
          } catch (error) {
            if (runtime.signal.aborted) return;
            if (originWaitsForIdle && targetConversationId === running.conversationId && error instanceof ConversationBusy) {
              await deferOrigin(checkOutput === undefined
                ? undefined
                : { checkOutput, ...(classifyDecision === undefined ? {} : { classifyDecision }) });
              return;
            }
            settlement = { status: "error", error: errorText(error), answerEntryId: null };
          }
          if (runtime.signal.aborted) return;
          await finishRun(
            runtime, running.conversationId, running.id, input, settlement,
            targetConversationId, context,
          );
        },
      },

      abort: async (running, runtime, context) => {
        const parsed = parseOccurrenceInput(running.input);
        const input = parsed ?? zeroInput;
        const targetConversationId = running.state.checkpoint.targetConversationId;
        // Stop the shared conversation's own live work first: a cancelled occurrence must not keep a
        // model turn running in a conversation the next run will reuse, and a later abort would
        // withdraw that next run's own queued input. History is untouched, and a provider request
        // that ignores the signal only delays this bound, never the queue.
        if (targetConversationId !== null && targetConversationId !== running.conversationId) {
          const conversation = await runtime.conversation(targetConversationId, context);
          if (conversation !== undefined) {
            await new Promise<void>((resolve) => {
              const disarm = runtime.setTimer(resolve, CRON_TARGET_ABORT_MS);
              conversation.abort(context).then(
                () => { disarm(); resolve(); },
                () => { disarm(); resolve(); },
              );
            });
          }
        }
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(CronJobsDoc, running.conversationId);
          // A cancelled run leaves its queue, and gives up its target's authority, in this same
          // commit: an abort is not a reason to leave a prepared copy or a queued occurrence alive.
          await leaveOneOffQueue(doc, running.id);
          if (finalize !== undefined && targetConversationId !== null) {
            const job = doc.jobs.find((candidate) => candidate.id === parsed?.jobId);
            await retireTarget(
              tx, running.conversationId, targetConversationId,
              job === undefined ? null : copyJob(job), parsed ?? zeroInput, null, context,
            );
          }
          return terminalAborted<CronRunCheckpoint, CronRunResult>(
            runResult(input, "cancelled", "cancelled"), "cancelled",
          );
        }, context);
      },
    });

  const timerTask: Task<CronOccurrenceInput, CronTimerCheckpoint, CronTimerResult, object> =
    defineTask<CronOccurrenceInput, CronTimerCheckpoint, CronTimerResult>({
      name: CRON_TIMER_TASK_NAME,
      version: TIMER_TASK_VERSION,
      initial: () => ({ phase: "fire" }),
      phases: {
        // One phase: sleep, then rerun from the top when due and commit the atomic handoff.
        fire: async (running, runtime, context) => {
          const input = parseOccurrenceInput(running.input);
          if (input === undefined) {
            await runtime.commit(
              () => terminalFailed<CronTimerCheckpoint, CronTimerResult>(
                timerResult(zeroInput, "missing", "task input is invalid"),
                "task input is invalid",
              ),
              context,
            );
            return;
          }
          // A legacy persisted input can name a deadline no `Date` can represent. Durable recovery
          // re-runs this phase for a pending, interrupted or restored timer, so such a deadline
          // must never reach `sleepUntil` — the task would park on a sleep that is never due and
          // never settle — and must never arm or run an occurrence. The timer settles as failed
          // with fixed text and without touching the job record, which stays inspectable and
          // cancellable through the same paths as any other failed timer; a sleeping deadline
          // beyond the bound written by an older build can never become due, so it is equally
          // inert and remains cancellable through the abort path.
          if (input.scheduledAtMs < 0 || input.scheduledAtMs > MAX_DATE_MS) {
            const reason = "the persisted timer deadline is not a representable time";
            await runtime.commit(
              () => terminalFailed<CronTimerCheckpoint, CronTimerResult>(
                timerResult(input, "missing", reason),
                reason,
              ),
              context,
            );
            return;
          }
          const now = runtime.now();
          if (input.scheduledAtMs > now) {
            await runtime.sleepUntil(input.scheduledAtMs, { phase: "fire" }, context);
            return;
          }
          // A watch's deadline notice is host text into the origin chat, so the origin handle is bound
          // before the commit that may queue it (a commit callback cannot read a conversation). Only a
          // watch that carries a deadline can reach that path, and only such timers read it.
          const watch = (await runtime.snapshot(CronJobsDoc, running.conversationId, context))
            ?.jobs.find((candidate) => candidate.id === input.jobId);
          const watchOrigin = watch?.expiresAtMs === undefined
            ? null
            : await runtime.conversation(running.conversationId, context) ?? null;
          await runtime.commit(async (tx) => {
            const doc = await tx.doc(CronJobsDoc, running.conversationId);
            const job = doc.jobs.find((candidate) => candidate.id === input.jobId);
            if (job === undefined) {
              return terminalFailed<CronTimerCheckpoint, CronTimerResult>(
                timerResult(input, "missing", "cron job record is missing"),
                "cron job record is missing",
              );
            }
            if (job.generation !== input.generation) {
              return terminalAborted<CronTimerCheckpoint, CronTimerResult>(
                timerResult(input, "superseded", "job generation changed"), "superseded",
              );
            }
            if (job.cancelledAtMs !== null) {
              return terminalAborted<CronTimerCheckpoint, CronTimerResult>(
                timerResult(input, "cancelled", "cancelled before the slot fired"), "cancelled",
              );
            }
            if (job.timerTaskId !== running.id) {
              return terminalAborted<CronTimerCheckpoint, CronTimerResult>(
                timerResult(input, "superseded", "job is owned by another timer"), "superseded",
              );
            }

            // A watch that already retired (spent fire bound, passed deadline) or that has used up its
            // fires starts nothing and arms nothing: this timer is the leftover that the retire commit
            // released when it cleared the pointer.
            if (job.disarmedReason != null
              || (job.maxFires !== undefined && (job.firesCount ?? 0) >= job.maxFires)) {
              job.timerTaskId = null;
              if (job.disarmedReason == null) job.disarmedReason = "max_fires";
              return terminalAborted<CronTimerCheckpoint, CronTimerResult>(
                timerResult(input, "superseded", "watch already disarmed"), "superseded",
              );
            }
            const prior = job.executionTaskId === null
              ? undefined
              : await tx.task(job.executionTaskId as TaskId<CronRunResult>);
            const busy = prior !== undefined && prior.state.status !== "terminal";
            // A deadline timer wakes at the deadline; a clock slot that fires at or after its own
            // watch's deadline is equally a wake-up that retires instead of running.
            const expiring = input.expire === true
              || (job.expiresAtMs !== undefined && now >= job.expiresAtMs);
            if (expiring) {
              if (busy) {
                // The in-flight occurrence gets to finish; it finalizes the expiry in its own terminal
                // commit, so a second occurrence never starts at the deadline.
                job.timerTaskId = null;
                job.lastSkip = {
                  scheduledAtMs: input.scheduledAtMs,
                  skippedAtMs: now,
                  reason: "previous occurrence is still active at expiry",
                  executionTaskId: job.executionTaskId,
                };
                return terminalCompleted<CronTimerCheckpoint, CronTimerResult>(
                  timerResult(input, "skipped", "previous occurrence is still active at expiry"),
                );
              }
              const priorFault = faultFromTerminalTask(prior, now);
              if (priorFault !== undefined && job.lastFault?.taskId !== priorFault.taskId) {
                job.lastFault = priorFault;
              }
              job.timerTaskId = null;
              job.disarmedReason = "expired";
              job.lastOutcome = {
                scheduledAtMs: input.scheduledAtMs,
                finishedAtMs: now,
                status: "ok",
                error: "watch expired",
                conversationId: running.conversationId,
              };
              if (job.onExpire === "notify" && job.silent !== true) {
                await retireTarget(
                  tx, running.conversationId, running.conversationId, copyJob(job), input,
                  { status: "ok", error: null, answerEntryId: null, text: cronWatchExpiryText(job) },
                  context, watchOrigin,
                );
              }
              return terminalCompleted<CronTimerCheckpoint, CronTimerResult>(
                timerResult(input, "expired", "watch expired"),
              );
            }
            const nextSlot = job.schedule.kind === "at"
              ? null
              : nextWatchTimerAtMs(job.schedule, Math.max(now, input.scheduledAtMs), job.expiresAtMs);
            let executionTaskId: number | null = null;

            if (busy) {
              job.lastSkip = {
                scheduledAtMs: input.scheduledAtMs,
                skippedAtMs: now,
                reason: "previous occurrence is still active",
                executionTaskId: job.executionTaskId,
              };
            } else {
              const priorFault = faultFromTerminalTask(prior, now);
              if (priorFault !== undefined && job.lastFault?.taskId !== priorFault.taskId) {
                job.lastFault = priorFault;
              }
              executionTaskId = await tx.createTask(
                runTask,
                { jobId: job.id, scheduledAtMs: input.scheduledAtMs, generation: job.generation },
                { ownership: { kind: "conversation" }, conversationId: running.conversationId, background: true },
              );
              job.executionTaskId = executionTaskId;
            }

            job.timerTaskId = nextSlot === null
              ? null
              : await tx.createTask(
                  timerTask,
                  {
                    jobId: job.id,
                    scheduledAtMs: nextSlot.atMs,
                    generation: job.generation,
                    ...(nextSlot.kind === "expire" ? { expire: true } : {}),
                  },
                  { ownership: { kind: "conversation" }, conversationId: running.conversationId, background: true },
                );

            const reason = busy ? "previous occurrence is still active" : null;
            return terminalCompleted<CronTimerCheckpoint, CronTimerResult>(
              timerResult(input, busy ? "skipped" : "admitted", reason),
            );
          }, context);
        },
      },

      abort: async (running, runtime, context) => {
        const input = parseOccurrenceInput(running.input) ?? zeroInput;
        await runtime.commit(
          () => terminalAborted<CronTimerCheckpoint, CronTimerResult>(
            timerResult(input, "cancelled", "cancelled"), "cancelled",
          ),
          context,
        );
      },
    });

  async function finishRun(
    runtime: TaskRuntime<CronOccurrenceInput, CronRunCheckpoint, CronRunResult, object>,
    conversationId: ConversationId, taskId: TaskId<CronRunResult>, input: CronOccurrenceInput,
    settlement: WaitSettlement, targetConversationId: ConversationId, context: Context,
  ): Promise<void> {
    const now = runtime.now();
    // Bound to this invocation, so the host can copy a background result into the origin chat in the
    // terminal commit below.
    const origin = await runtime.conversation(conversationId, context) ?? null;
    await runtime.commit(async (tx) => {
      const doc = await tx.doc(CronJobsDoc, conversationId);
      // A one-off run leaves the catch-all queue in the same commit as its outcome, whatever the
      // outcome is; a recurring or origin-mode run was never queued, so this changes nothing.
      await leaveOneOffQueue(doc, taskId);
      const job = doc.jobs.find((candidate) => candidate.id === input.jobId);
      if (job === undefined) {
        await retireTarget(tx, conversationId, targetConversationId, null, input, null, context);
        return terminalFailed<CronRunCheckpoint, CronRunResult>(
          runResult(input, "missing", "cron job record is missing"), "cron job record is missing",
        );
      }
      // The run records only its result. It never computes or creates a schedule. A fenced-out run
      // still retires its already-prepared target in this same commit.
      if (job.generation !== input.generation) {
        await retireTarget(tx, conversationId, targetConversationId, copyJob(job), input, null, context);
        return terminalAborted<CronRunCheckpoint, CronRunResult>(
          runResult(input, "superseded", "job generation changed"), "superseded",
        );
      }
      if (job.cancelledAtMs !== null) {
        await retireTarget(tx, conversationId, targetConversationId, copyJob(job), input, null, context);
        return terminalAborted<CronRunCheckpoint, CronRunResult>(
          runResult(input, "cancelled", "cancelled before the run finished"), "cancelled",
        );
      }
      if (job.executionTaskId !== taskId) {
        await retireTarget(tx, conversationId, targetConversationId, copyJob(job), input, null, context);
        return terminalAborted<CronRunCheckpoint, CronRunResult>(
          runResult(input, "superseded", "job is owned by another execution"), "superseded",
        );
      }
      // A run that answered may still report that its own work failed. The marker can only turn an
      // answered occurrence into a failure, never suppress or alter a delivery, so it reaches the same
      // sanitized failure path as an unanswered run, `silent` or not. No model text is copied.
      const answerEntry = settlement.status === "ok" && settlement.answerEntryId !== null
        ? await tx.entry(AssistantEntry, settlement.answerEntryId)
        : undefined;
      let recordEmptyFault = false;
      if (settlement.status === "ok" && settlement.answerEntryId !== null && reportsFailure(answerEntry)) {
        settlement = { status: "error", error: "run reported failure", answerEntryId: null };
      } else if (job.allowQuiet === true && settlement.status === "ok" && settlement.answerEntryId !== null
        && choosesQuiet(answerEntry)) {
        // The job opted in at creation; the answer itself stays in its conversation.
        settlement = { ...settlement, error: "run chose to stay quiet", suppressDelivery: true };
      } else if (settlement.status === "ok" && settlement.answerEntryId !== null
        && settlement.suppressDelivery !== true && job.silent !== true && intentOf(job) !== "digest") {
        const answerCheck = describeAssistantAnswer(answerEntry);
        if (answerCheck.kind !== "usable" && answerCheck.reason !== null) {
          settlement = { ...settlement, error: answerCheck.reason };
          recordEmptyFault = true;
        }
      }
      // An `allowQuiet` run investigates an event its check already detected. When that run fails
      // (a busy chat, a refused preset, a provider error, `[FAILED]`) or produces no usable answer
      // (including retired `[SILENT]`), the committed check output is carried into triage and its
      // single notice/fallback, so the detection is never reduced to a contentless notice.
      // An event-triggered run has no check output: the pushed payload that admitted it is its evidence.
      const unusableQuietAnswer = settlement.status === "ok" && settlement.error !== null
        && settlement.error.startsWith("empty answer (");
      if (job.allowQuiet === true && (settlement.status === "error" || unusableQuietAnswer)
        && settlement.deliveryText === undefined && settlement.suppressEvidence !== true) {
        const record = await tx.task(taskId);
        const checkpoint = record === undefined || record.state.status === "terminal"
          || record.state.status === "completing"
          ? undefined
          : record.state.checkpoint as CronRunCheckpoint | null;
        const evidence = checkpoint?.phase === "execute" ? checkpoint.checkOutput : undefined;
        if (evidence !== undefined) settlement = { ...settlement, deliveryText: evidence };
        else if (input.event !== undefined) settlement = { ...settlement, deliveryText: formatEventSummary(input.event) };
      }
      // A failed or unusable model-run outcome enters the same atomic one-shot failure triage as a
      // shell-gate runtime failure. Authority/revocation refusals stay fail-closed notices with no
      // model wake; unresolved waits and successful quiet/skip outcomes never enter triage.
      let runTriage: FailureTriageArmInfo | undefined;
      if (intentOf(job) === "message" && settlement.suppressTriage !== true) {
        if (settlement.status === "error" && settlement.error !== null
          && !isTriageAuthorityRefusal(settlement.error)) {
          const failureClass: CronRunFailureClass = settlement.error === "run reported failure"
            ? "reported_failure"
            : "run_error";
          const evidence = settlement.deliveryText !== undefined && settlement.deliveryText.trim() !== ""
            ? settlement.deliveryText
            : undefined;
          runTriage = {
            gate: "run",
            failureClass,
            error: sanitizedCronFaultError(settlement.error, "run failed"),
            ...(evidence === undefined ? {} : { evidence }),
          };
        } else if (settlement.status === "ok" && settlement.error !== null
          && settlement.error.startsWith("empty answer (")) {
          const evidence = settlement.deliveryText !== undefined && settlement.deliveryText.trim() !== ""
            ? settlement.deliveryText
            : undefined;
          runTriage = {
            gate: "run",
            failureClass: "empty_answer",
            error: sanitizedCronFaultError(settlement.error, "run failed"),
            ...(evidence === undefined ? {} : { evidence }),
          };
        }
      }
      if (runTriage !== undefined) {
        await armFailureTriage(
          tx, doc, job, conversationId, input, taskId, now, runTriage, context, triageTask,
        );
      } else if (settlement.status === "error" && job.schedule.kind !== "at") {
        // Authority/revocation/configuration refusals do not wake a model triage turn, but a
        // failed repeating or event job must still stop its successor and not loop notices.
        job.timerTaskId = null;
        job.disarmedReason = "failure";
      }
      // A real fire is an occurrence that actually told the owner something: a skipped, quiet or empty
      // gate, a classifier `skip`, an unresolved wait and a digest never count against `maxFires`.
      const countedFire = runTriage === undefined && settlement.status === "ok"
        && settlement.suppressDelivery !== true && intentOf(job) !== "digest";
      if (countedFire && job.maxFires !== undefined) {
        const nextFires = (job.firesCount ?? 0) + 1;
        job.firesCount = nextFires;
        if (nextFires >= job.maxFires) {
          // A spent fire bound retires the watch exactly as a cancellation would stop it, except that
          // the record keeps saying why: no timer is armed and no later tick can run.
          job.timerTaskId = null;
          job.disarmedReason = "max_fires";
        }
      }
      let expiryDelivery: CronRunDelivery | null = null;
      if (job.disarmedReason == null && job.expiresAtMs !== undefined
        && now >= job.expiresAtMs && job.timerTaskId === null) {
        // The deadline passed while this run was in flight: its expiry timer retired without starting
        // a second occurrence, so this terminal commit is what retires the watch. The notice the owner
        // asked for still reaches them when this run queued nothing of its own.
        job.disarmedReason = "expired";
        if (job.onExpire === "notify" && job.silent !== true) {
          if (settlement.suppressDelivery === true) {
            settlement = {
              ...settlement,
              error: "watch expired",
              answerEntryId: null,
              suppressDelivery: false,
              deliveryText: cronWatchExpiryText(job),
            };
          } else if (settlement.status === "unknown") {
            expiryDelivery = {
              status: "ok",
              error: null,
              answerEntryId: null,
              text: cronWatchExpiryText(job),
            };
          }
        }
      }
      // Model-run errors may carry provider payloads or exception text; store only the strict
      // sanitized reason on the job and task result. Fixed ok/unknown notes stay as recorded.
      const recordedError = settlement.status === "error" && intentOf(job) === "message"
        ? sanitizedCronFaultError(settlement.error, "run failed")
        : settlement.error;
      job.lastOutcome = {
        scheduledAtMs: input.scheduledAtMs,
        finishedAtMs: now,
        status: settlement.status,
        error: recordedError,
        conversationId: targetConversationId,
      };
      if (settlement.status === "error" || recordEmptyFault) {
        job.lastFault = {
          taskId: Number(taskId),
          scheduledAtMs: input.scheduledAtMs,
          recordedAtMs: now,
          error: sanitizedCronFaultError(settlement.error, "run failed"),
        };
      }
      // The run's authority ends with the run, in this same terminal commit. A separate target is
      // retired; the origin-mode target is the origin conversation itself and keeps its policy.
      // A digest occurrence queues no user/channel delivery: only a failed or cancelled digest run's
      // internal issue report reaches the origin agent, a successful run is silent, and the job
      // record keeps this bounded status for `cron list`. An unresolved wait delivers nothing: the
      // admitted input may still be answered, and a delivered failure receipt would misreport it.
      await retireTarget(
        tx,
        conversationId,
        targetConversationId,
        copyJob(job),
        input,
        expiryDelivery ?? (
          intentOf(job) === "digest" || runTriage !== undefined || settlement.status === "unknown"
            || settlement.suppressDelivery === true
            ? null
            : {
                status: settlement.status,
                error: settlement.error,
                answerEntryId: settlement.answerEntryId,
                ...(settlement.deliveryText === undefined ? {} : { text: settlement.deliveryText }),
              }
        ),
        context,
        origin,
      );
      return terminalCompleted<CronRunCheckpoint, CronRunResult>(
        runResult(
          input,
          settlement.status === "ok" ? "ok" : settlement.status === "unknown" ? "unknown" : "error",
          recordedError,
        ),
      );
    }, context);
  }

  async function abortOne(
    harness: Pick<Harness, "abortTask" | "waitForTask">,
    taskId: TaskId, context: Context,
  ): Promise<"marked" | "terminal"> {
    const result = await harness.abortTask(taskId, context);
    if (result === "marked") await harness.waitForTask(taskId, context);
    return result;
  }

  return {
    extension: defineExtension({ name: CRON_EXTENSION_NAME, tasks: [timerTask, runTask, triageTask] }),

    async emitEvent(harness, origins, event, context) {
      // The payload is validated once, before any conversation is opened: a malformed push is the
      // producer's own error and must not touch a stored document.
      const parsed = parseLocalEventInput(event);
      // The validated event written as the stored input shape (a type alias, so a durable task input can
      // hold it as plain JSON).
      const stored: CronEventPayload = {
        source: parsed.source,
        ...(parsed.kind === undefined ? {} : { kind: parsed.kind }),
        key: parsed.key,
        payload: parsed.payload,
      };
      const result = { matched: 0, admitted: 0, skipped: 0, deduplicated: 0 };
      const now = clock();
      for (const { conversationId, owner } of origins) {
        // A snapshot read first: an origin with no armed trigger for this event is never opened for a
        // commit, so an unmatched emission writes nothing at all.
        const before = await harness.snapshot(CronJobsDoc, conversationId, context);
        const candidates = before?.jobs.filter((job) => sameOwner(job.owner, owner)
          && job.cancelledAtMs === null
          && job.disarmedReason == null
          && job.schedule.kind === "event"
          && matchesEventTrigger(job.schedule, parsed)) ?? [];
        if (candidates.length === 0) continue;
        const conversation = await harness.conversation(conversationId, context);
        if (conversation === undefined) continue;
        await conversation.commit(async (tx) => {
          const doc = await tx.doc(CronJobsDoc, conversationId);
          // Re-filtered in the commit that admits the runs: a watch cancelled, disarmed or expired in
          // between is already gone, and a watch at its fire bound takes no more.
          const matching = doc.jobs.filter((job) => sameOwner(job.owner, owner)
            && job.cancelledAtMs === null
            && job.disarmedReason == null
            && (job.expiresAtMs === undefined || now < job.expiresAtMs)
            && (job.maxFires === undefined || (job.firesCount ?? 0) < job.maxFires)
            && job.schedule.kind === "event"
            && matchesEventTrigger(job.schedule, parsed));
          if (matching.length === 0) return undefined;
          // Dedupe is recorded in this same commit as the admissions it guards, so a producer's own
          // retry is recognised without a model turn and no run is admitted twice.
          const fresh = await recordEventDedupe(tx, conversationId, parsed.source, parsed.key, now);
          if (!fresh) {
            result.deduplicated += matching.length;
            return undefined;
          }
          for (const job of matching) {
            result.matched += 1;
            const prior = job.executionTaskId === null
              ? undefined
              : await tx.task(job.executionTaskId as TaskId<CronRunResult>);
            if (prior !== undefined && prior.state.status !== "terminal") {
              // One occurrence per watch at a time: the payload is not queued behind it, and the job
              // record says why this event started nothing.
              job.lastSkip = {
                scheduledAtMs: now,
                skippedAtMs: now,
                reason: "previous occurrence is still active",
                executionTaskId: job.executionTaskId,
              };
              result.skipped += 1;
              continue;
            }
            const priorFault = faultFromTerminalTask(prior, now);
            if (priorFault !== undefined && job.lastFault?.taskId !== priorFault.taskId) {
              job.lastFault = priorFault;
            }
            // The occurrence instant is the event's arrival, kept strictly after the previous one so
            // two events admitted in the same millisecond stay two distinct occurrences (a run's
            // submission request and its queued delivery are both keyed by that instant).
            const priorAtMs = prior === undefined
              ? 0
              : parseOccurrenceInput(prior.input)?.scheduledAtMs ?? 0;
            const scheduledAtMs = Math.max(now, priorAtMs + 1);
            const taskId = await tx.createTask(
              runTask,
              { jobId: job.id, scheduledAtMs, generation: job.generation, event: stored },
              { ownership: { kind: "conversation" }, conversationId, background: true },
            );
            job.executionTaskId = taskId;
            result.admitted += 1;
          }
          return undefined;
        }, context);
      }
      return result;
    },

    async schedule(actor, conversation, request, context) {
      const now = clock();
      if (!Number.isSafeInteger(now)) {
        throw new TypeError("the cron clock must return an integer epoch-millisecond time");
      }
      const value = normalizeRequest(actor, request);
      // A new command/check grant is validated *before* the commit: the host's shell-authority check
      // reads durable channel state through the harness, and awaiting a snapshot inside a commit
      // callback can deadlock the store when that document is not already cached. An identical
      // retry after the host lost shell authority is therefore refused here instead of deduplicating;
      // every occurrence re-checks authority anyway, so nothing previously scheduled changes.
      if (value.intent === "command" || value.check !== undefined) {
        const refusal = options.validateCommand === undefined
          ? "shell command execution is not enabled in this host"
          : await options.validateCommand(conversation.id, value.owner, context);
        if (refusal !== undefined) throw new CronRequestError(refusal);
      }
      // The MCP grant is captured before the commit for the same reason, and only from the origin's
      // authority right now: an identical retry after the grant became unavailable is refused too.
      let mcpServers: { readonly [server: string]: string } | undefined;
      if (value.mcpTools !== undefined) {
        const captured = options.captureMcpGrant === undefined
          ? "MCP tools are not available to scheduled commands in this host"
          : await options.captureMcpGrant(conversation.id, value.owner, value.mcpTools, context);
        if (typeof captured === "string") throw new CronRequestError(captured);
        mcpServers = captured.servers;
      }
      const classifier = options.classifier;
      if (value.classify !== undefined && classifier === undefined) {
        throw new CronRequestError("classify requires classifierModel in the configuration");
      }
      return conversation.commit(async (tx) => {
        const doc = await tx.doc(CronJobsDoc, conversation.id);
        const existing = doc.jobs.find(
          (job) => job.idempotencyKey === value.idempotencyKey && sameOwner(job.owner, value.owner),
        );
        if (existing !== undefined) {
          if (!sameNormalizedRequest(existing, value)) {
            throw new CronRequestError("idempotencyKey already names a different cron job");
          }
          const timer = existing.timerTaskId === null
            ? undefined
            : await tx.task(existing.timerTaskId as TaskId<CronTimerResult>);
          return {
            jobId: existing.id,
            timerTaskId: existing.timerTaskId,
            nextAtMs: renderableInstant(
              timer === undefined ? null : parseOccurrenceInput(timer.input)?.scheduledAtMs ?? null,
            ),
            deduplicated: true,
          };
        }
        // A route or preset grant is checked only for a new job: an identical replay above still finds
        // its job even after the configuration dropped the route or preset. (A command/check grant is
        // validated before the commit instead; see the note above `conversation.commit`.)
        if (value.route !== undefined) {
          const refusal = options.validateRoute === undefined
            ? "no delivery routes are configured"
            : options.validateRoute(value.route, value.owner);
          if (refusal !== undefined) throw new CronRequestError(refusal);
        }
        for (const preset of [...(value.preset === undefined ? [] : [value.preset]), ...classifyPresets(value.classify)]) {
          const refusal = options.validatePreset === undefined
            ? "no model presets are configured"
            : options.validatePreset(preset);
          if (refusal !== undefined) throw new CronRequestError(refusal);
        }
        let schedule: CronSchedule;
        try {
          schedule = materializeCronSchedule(value.schedule, now);
        } catch (error) {
          throw new CronRequestError(errorText(error));
        }
        // A deadline is admission-time evidence only: dedupe above normalizes the same request without
        // reading a clock, so an identical replay of a job whose deadline has since passed still finds
        // its job instead of being told the deadline is past.
        try {
          validateWatchDeadline(value.expiresAtMs, now);
        } catch (error) {
          throw new CronRequestError(errorText(error));
        }
        // The first wake-up is the watch's own: a clock slot when the schedule has one, or the deadline
        // that retires a watch which has no slot of its own. An event watch without a deadline arms no
        // timer at all: it listens until it is cancelled or runs out of fires.
        const timerSlot = nextWatchTimerAtMs(schedule, now, value.expiresAtMs);
        if (timerSlot === null) {
          if (schedule.kind !== "event") throw new CronRequestError("schedule has no future occurrence");
        } else if (timerSlot.atMs > MAX_DATE_MS) {
          // The shared renderable bound, enforced before the job record or its timer is written: a
          // commit beyond it would arm an unrenderable instant no receipt or renderer can print.
          throw new CronRequestError("the first occurrence is beyond the representable date range");
        }
        const jobId = `cron-${randomUUID()}`;
        const generation = 1;
        const timerTaskId = timerSlot === null
          ? null
          : await tx.createTask(
              timerTask,
              {
                jobId,
                scheduledAtMs: timerSlot.atMs,
                generation,
                ...(timerSlot.kind === "expire" ? { expire: true } : {}),
              },
              { ownership: { kind: "conversation" }, conversationId: conversation.id, background: true },
            );
        doc.jobs.push({
          id: jobId,
          owner: value.owner,
          name: value.name,
          message: value.message,
          mode: value.mode,
          intent: value.intent,
          ...(value.preset === undefined ? {} : { preset: value.preset }),
          ...(value.command === undefined ? {} : { command: value.command }),
          ...(value.check === undefined ? {} : { check: value.check }),
          ...(value.timeoutSeconds === undefined ? {} : { timeoutSeconds: value.timeoutSeconds }),
          ...(value.mcpTools === undefined ? {} : { mcpTools: [...value.mcpTools], mcpServers: { ...mcpServers } }),
          ...(value.classify === undefined ? {} : { classify: value.classify, classifierModelKey: classifier!.key }),
          silent: value.silent,
          ...(value.allowQuiet ? { allowQuiet: true } : {}),
          // Stored only when chosen, so a job without a route keeps the historical shape.
          ...(value.route === undefined ? {} : { route: value.route }),
          // Watch lifecycle, stored only when chosen so an unbounded, deadline-free job keeps the
          // historical shape (and `firesCount` starts at its absent value, which reads as zero).
          ...(value.maxFires === undefined ? {} : { maxFires: value.maxFires }),
          ...(value.expiresAtMs === undefined ? {} : { expiresAtMs: value.expiresAtMs }),
          ...(value.onExpire === undefined ? {} : { onExpire: value.onExpire }),
          schedule,
          idempotencyKey: value.idempotencyKey,
          createdAtMs: now,
          generation,
          timerTaskId,
          executionTaskId: null,
          cancelledAtMs: null,
          lastOutcome: null,
          lastSkip: null,
          lastFault: null,
        });
        return { jobId, timerTaskId, nextAtMs: timerSlot?.atMs ?? null, deduplicated: false };
      }, context);
    },

    async cancel(harness, conversationId, jobId, actor, context) {
      const caller = ownerOf(actor);
      const now = clock();
      let timerTaskId: TaskId<CronTimerResult> | undefined;
      let executionTaskId: TaskId<CronRunResult> | undefined;
      let withdrawal: { conversationId: ConversationId; requestId: string } | undefined;

      const decision = await harness.commit(async (tx) => {
        const doc = await tx.doc(CronJobsDoc, conversationId);
        const job = doc.jobs.find((candidate) => candidate.id === jobId);
        if (job === undefined) return { status: "not_found" } as const;
        if (!sameOwner(job.owner, caller)) return { status: "forbidden" } as const;
        if (job.cancelledAtMs !== null) {
          return { status: "already_terminal", job: copyJob(job) } as const;
        }
        const timerRecord = job.timerTaskId === null
          ? undefined
          : await tx.task(job.timerTaskId as TaskId<CronTimerResult>);
        const executionRecord = job.executionTaskId === null
          ? undefined
          : await tx.task(job.executionTaskId as TaskId<CronRunResult>);
        const live = [timerRecord, executionRecord]
          .some((record) => record !== undefined && record.state.status !== "terminal");
        const settledOnce = job.schedule.kind === "at"
          && job.lastOutcome !== null
          && job.timerTaskId === null
          && executionRecord?.state.status === "terminal";
        const retired = job.disarmedReason === "max_fires" || job.disarmedReason === "expired";
        if (settledOnce || (!live && retired)) {
          return { status: "already_terminal", job: copyJob(job) } as const;
        }
        // An armed event watch or a failure-paused repeating job has no timer/run of its own, but
        // it is not terminal yet and must remain cancellable.
        const armedEventWatch = job.schedule.kind === "event" && job.disarmedReason == null;
        const pausedForFailure = job.disarmedReason === "failure";
        if (!live && job.timerTaskId === null && job.executionTaskId === null && !armedEventWatch && !pausedForFailure) {
          return { status: "already_terminal", job: copyJob(job) } as const;
        }
        timerTaskId = job.timerTaskId === null
          ? undefined : job.timerTaskId as TaskId<CronTimerResult>;
        executionTaskId = job.executionTaskId === null
          ? undefined : job.executionTaskId as TaskId<CronRunResult>;
        const executionInput = executionRecord === undefined
          ? undefined : parseOccurrenceInput(executionRecord.input);
        const target = runTargetOf(executionRecord)
          ?? (job.mode === "origin" ? conversationId : null);
        // A digest run submits no occurrence message, so there is no queued submission to withdraw;
        // cancelling the job only stops this occurrence and every later one.
        if (executionInput !== undefined && target !== null && intentOf(job) !== "digest") {
          withdrawal = {
            conversationId: target,
            requestId: occurrenceKey(job.id, executionInput.scheduledAtMs),
          };
        }
        job.cancelledAtMs = now;
        job.generation += 1;
        job.timerTaskId = null;
        job.executionTaskId = null;
        return { status: "to_cancel", job: copyJob(job) } as const;
      }, context);

      if (decision.status !== "to_cancel") return decision;
      let timer: "marked" | "terminal" | null = null;
      let execution: "marked" | "terminal" | null = null;
      const failures: unknown[] = [];
      await Promise.all([
        timerTaskId === undefined
          ? undefined
          : abortOne(harness, timerTaskId, context)
            .then((result) => { timer = result; }, (error: unknown) => { failures.push(error); }),
        executionTaskId === undefined
          ? undefined
          : abortOne(harness, executionTaskId, context)
            .then((result) => { execution = result; }, (error: unknown) => { failures.push(error); }),
      ]);
      let withdrawn: CronWithdrawal | null = null;
      const pending = withdrawal;
      try {
        if (pending !== undefined) {
          const record = await harness.commit(
            (tx) => tx.submissionByRequest(pending.conversationId, pending.requestId),
            context,
          );
          withdrawn = record === undefined
            ? "not_found"
            : await harness.abortSubmission(record.id, context, pending.conversationId);
        }
      } catch (error) {
        failures.push(error);
      }
      // The cancellation commit above is final, and every timer/run commit checks the generation,
      // so a post-commit signalling failure cannot resurrect the job. Report it in the result; a
      // thrown error here would tell the caller the removal failed and invite a retry.
      return {
        status: "cancelled",
        timer,
        execution,
        withdrawn,
        abortError: failures.length === 0 ? null : errorText(failures[0]),
        job: decision.job,
      };
    },

    async resume(harness, conversationId, jobId, actor, context) {
      const caller = ownerOf(actor);
      const now = clock();
      if (!Number.isSafeInteger(now)) {
        throw new TypeError("the cron clock must return an integer epoch-millisecond time");
      }
      // Snapshot and check live authority outside the commit so async channel/MCP checks never
      // read another snapshot inside an open transaction.
      const beforeDoc = await harness.snapshot(CronJobsDoc, conversationId, context);
      const before = beforeDoc?.jobs.find((candidate) => candidate.id === jobId);
      if (before === undefined) return { status: "not_found" };
      if (!sameOwner(before.owner, caller)) return { status: "forbidden" };
      if (before.cancelledAtMs !== null) return { status: "cancelled", job: copyJob(before) };
      if (before.disarmedReason === "max_fires" || before.disarmedReason === "expired") {
        return { status: "retired", job: copyJob(before) };
      }
      if (before.disarmedReason !== "failure") return { status: "not_paused", job: copyJob(before) };
      if (before.schedule.kind === "at") {
        return {
          status: "refused",
          reason: "one-shot jobs have no future schedule to re-arm; schedule a new job instead",
          job: copyJob(before),
        };
      }
      if (before.shellRevokedAtMs !== undefined && before.shellRevokedAtMs !== null) {
        return { status: "refused", reason: CRON_SHELL_REVOKED, job: copyJob(before) };
      }
      if (before.mcpTools !== undefined && before.mcpRevokedAtMs !== undefined && before.mcpRevokedAtMs !== null) {
        return { status: "refused", reason: CRON_MCP_REVOKED, job: copyJob(before) };
      }
      if (before.classify !== undefined && before.classifierRevokedAtMs !== undefined && before.classifierRevokedAtMs !== null) {
        return {
          status: "refused",
          reason: "classifier authority for this job was permanently revoked; reschedule explicitly to re-enable",
          job: copyJob(before),
        };
      }
      if (intentOf(before) === "command" || before.check !== undefined) {
        const refusal = options.validateCommand === undefined
          ? "shell command execution is not enabled in this host"
          : await options.validateCommand(conversationId, before.owner, context);
        if (refusal !== undefined) return { status: "refused", reason: refusal, job: copyJob(before) };
      }
      if (before.mcpTools !== undefined && options.validateMcpGrant !== undefined) {
        const refusal = await options.validateMcpGrant(conversationId, before.owner, before.mcpServers, context);
        if (refusal !== undefined) return { status: "refused", reason: refusal, job: copyJob(before) };
      }
      if (before.classify !== undefined) {
        if (options.classifier === undefined || options.classifier.key !== before.classifierModelKey) {
          return {
            status: "refused",
            reason: "the configured classifier model is missing or changed since this job was created",
            job: copyJob(before),
          };
        }
      }
      for (const preset of [...(before.preset === undefined ? [] : [before.preset]), ...classifyPresets(before.classify)]) {
        const refusal = options.validatePreset === undefined
          ? "no model presets are configured"
          : options.validatePreset(preset);
        if (refusal !== undefined) return { status: "refused", reason: refusal, job: copyJob(before) };
      }
      return harness.commit(async (tx): Promise<CronResumeResult> => {
        const doc = await tx.doc(CronJobsDoc, conversationId);
        const job = doc.jobs.find((candidate) => candidate.id === jobId);
        if (job === undefined) return { status: "not_found" };
        if (!sameOwner(job.owner, caller)) return { status: "forbidden" };
        if (job.cancelledAtMs !== null) return { status: "cancelled", job: copyJob(job) };
        if (job.disarmedReason === "max_fires" || job.disarmedReason === "expired") {
          return { status: "retired", job: copyJob(job) };
        }
        if (job.disarmedReason !== "failure") return { status: "not_paused", job: copyJob(job) };
        if (job.schedule.kind === "at") {
          return {
            status: "refused",
            reason: "one-shot jobs have no future schedule to re-arm; schedule a new job instead",
            job: copyJob(job),
          };
        }
        if (job.shellRevokedAtMs !== undefined && job.shellRevokedAtMs !== null) {
          return { status: "refused", reason: CRON_SHELL_REVOKED, job: copyJob(job) };
        }
        if (job.mcpTools !== undefined && job.mcpRevokedAtMs !== undefined && job.mcpRevokedAtMs !== null) {
          return { status: "refused", reason: CRON_MCP_REVOKED, job: copyJob(job) };
        }
        if (job.classify !== undefined && job.classifierRevokedAtMs !== undefined && job.classifierRevokedAtMs !== null) {
          return {
            status: "refused",
            reason: "classifier authority for this job was permanently revoked; reschedule explicitly to re-enable",
            job: copyJob(job),
          };
        }
        if (job.maxFires !== undefined && (job.firesCount ?? 0) >= job.maxFires) {
          job.disarmedReason = "max_fires";
          job.failureTriage = null;
          return { status: "retired", job: copyJob(job) };
        }
        if (job.expiresAtMs !== undefined && now >= job.expiresAtMs) {
          job.disarmedReason = "expired";
          job.failureTriage = null;
          return { status: "retired", job: copyJob(job) };
        }
        const nextSlot = nextWatchTimerAtMs(job.schedule, now, job.expiresAtMs);
        if (nextSlot === null && job.schedule.kind !== "event") {
          return { status: "refused", reason: "schedule has no future occurrence", job: copyJob(job) };
        }
        if (nextSlot !== null && nextSlot.atMs > MAX_DATE_MS) {
          return { status: "refused", reason: "the next occurrence is beyond the representable date range", job: copyJob(job) };
        }
        // Explicitly re-arming clears failure/pause state, bumps generation to fence any stale
        // pre-pause timer, and arms the next future slot on the job's original schedule. An event
        // watch with no deadline has no timer: it resumes listening for pushed events directly.
        job.generation += 1;
        job.disarmedReason = null;
        job.failureTriage = null;
        const timerTaskId = nextSlot === null
          ? null
          : await tx.createTask(
              timerTask,
              {
                jobId: job.id,
                scheduledAtMs: nextSlot.atMs,
                generation: job.generation,
                ...(nextSlot.kind === "expire" ? { expire: true } : {}),
              },
              { ownership: { kind: "conversation" }, conversationId, background: true },
            );
        job.timerTaskId = timerTaskId;
        return { status: "resumed", job: copyJob(job), timerTaskId, nextAtMs: nextSlot?.atMs ?? null };
      }, context);
    },

    async inspect(harness, conversationId, jobId, actor, context) {
      return (await viewsOf(harness, conversationId, actor, context))
        .find((view) => view.job.id === jobId);
    },

    list(harness, conversationId, actor, context) {
      return viewsOf(harness, conversationId, actor, context);
    },
  };
}

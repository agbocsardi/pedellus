// Synthetic retained occurrences only: no production store, provider, credentials or tools.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diagnoseCronOccurrence,
  sanitizedCronFailureReason,
  CRON_DIAGNOSTIC_LIMITS,
} from "../../dist/automation/cron/cron-diagnostics.js";
import { CronJobsDoc } from "../../dist/automation/cron/cron.js";
import { CronConversationDoc } from "../../dist/automation/cron/cron-conversations.js";
import { cronOutcomeNotice } from "../../dist/automation/cron/cron-delivery.js";
import { LOCAL_RESULT_CHECKS, LOCAL_OPERATOR_METHODS } from "../../dist/interfaces/local/protocol.js";
import { parseCronInvocation, renderCronDiagnostic } from "../../dist/automation/cron/operator-cli.js";

const jobId = "cron-fixture";
const runId = 20;
const requestId = `cron:${jobId}:1000`;
function fixture() {
  const state = {
    origins: [{ sessionKey: "cli:owner", conversationId: 11 }],
    job: { id: jobId, owner: { ownerId: "cli:owner", sessionKey: "cli:owner" },
      mode: "background", schedule: { kind: "every", everyMs: 1000 }, conversationId: 12,
      executionTaskId: runId, lastFault: null },
    task: { id: runId, kind: "nanobot.cron.run", conversationId: 11,
      input: { jobId, scheduledAtMs: 1000, generation: 1 }, startedAt: 1100, endedAt: 2000,
      state: { status: "terminal", outcome: { status: "completed", result: {
        jobId, scheduledAtMs: 1000, outcome: "error", error: "run reported failure" } } } },
    tasks: [],
    conversation: { id: 12 },
    marker: { conversationClass: "recurring", originConversationId: 11, jobId },
    submission: { id: 31, conversationId: 12, requestId, type: "input", status: "done", entry: 30, answer: 40 },
    entries: [
      { id: 29, conversationId: 12, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "PREVIOUS-OCCURRENCE" }] }] },
      { id: 30, conversationId: 12, kind: "nanobot.cron", data: { jobId, scheduledAtMs: 1000, generation: 1, requestId } },
      { id: 32, conversationId: 12, kind: "pi.assistant", model: [{ role: "assistant", content: [
        { type: "toolCall", name: "bash", arguments: { command: "SECRET-ARGUMENT" } },
        { type: "text", text: "UNRELATED-NARRATION" },
      ] }] },
      { id: 35, conversationId: 12, kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "bash", isError: true,
        content: [{ type: "text", text: "SECRET-TOOL-BODY" }], providerData: "SECRET-PROVIDER" }] },
      { id: 40, conversationId: 12, kind: "pi.assistant", model: [{ role: "assistant", responseId: "SECRET-RESPONSE", content: [
        { type: "thinking", thinking: "SECRET-THINKING", thinkingSignature: "SECRET-SIGNATURE" },
        { type: "text", text: "[FAILED]\nThe note failed its preservation check.\u001b[31m\u202e" },
      ] }] },
      { id: 41, conversationId: 12, kind: "nanobot.cron", data: { jobId: "OTHER-JOB" } },
      { id: 45, conversationId: 12, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "NEXT-OCCURRENCE" }] }] },
    ],
  };
  const counts = { entryReads: 0, commits: 0, scans: 0, taskScans: 0 };
  const tx = {
    conversation: async () => state.conversation,
    submissionByRequest: async () => state.submission,
    entry: async (tokenOrId, id) => { counts.entryReads++; return state.entries.find(e => e.id === (id ?? tokenOrId)); },
    scanEntries: async (q, limit) => {
      counts.scans++;
      const entries = state.entries.filter(e => e.id >= q.minEntryId && e.id <= q.maxEntryId);
      return { items: entries.slice(0, limit), ...(entries.length > limit ? { next: { more: true } } : {}) };
    },
    scanTasks: async (q, limit, cursor) => {
      counts.taskScans++;
      const all = state.tasks.filter(t =>
        (q.conversationId === undefined || t.conversationId === q.conversationId)
        && (q.kind === undefined || t.kind === q.kind)
        && (q.status === undefined || t.state?.status === q.status));
      const offset = cursor?.offset ?? 0;
      const slice = all.slice(offset, offset + limit);
      return {
        items: slice,
        ...(offset + slice.length < all.length ? { next: { offset: offset + slice.length } } : {}),
      };
    },
  };
  const harness = {
    getTask: async (id) => id === state.task?.id ? state.task : state.tasks.find(t => t.id === id),
    snapshot: async (token) => token === CronJobsDoc ? { jobs: [state.job], oneOffConversationId: 12 }
      : token === CronConversationDoc ? state.marker : undefined,
    commit: async (f) => { counts.commits++; return f(tx); },
  };
  const options = { harness: () => harness, origins: async () => state.origins };
  return { state, counts, harness, options, diagnose: (id = jobId, selector = runId) => diagnoseCronOccurrence(options, id, selector, {}) };
}
const refused = reason => ({ status: "unavailable", reason });

test("cron diagnosis selects one failed occurrence and projects only receipt plus metadata", async () => {
  const f = fixture();
  const before = structuredClone(f.state);
  const result = await f.diagnose();
  assert.equal(result.status, "ready");
  assert.equal(result.scheduledAtMs, 1000);
  assert.equal(result.startedAtMs, 1100);
  assert.equal(result.finishedAtMs, 2000);
  assert.equal(result.outcome, "reported-failure");
  assert.equal(result.mode, "background");
  assert.equal(result.intent, "message");
  assert.equal(result.taskStatus, "terminal");
  assert.equal(result.transcriptScope, "automation");
  assert.deepEqual(result.answerShape, { blockTypes: ["thinking", "text"], textChars: 54, stopReason: null });
  assert.deepEqual(result.receipt, { text: "[FAILED]\nThe note failed its preservation check.", truncated: false });
  assert.deepEqual(result.execution, { scannedEntries: 4, generations: 2,
    tools: [{ entryId: 35, name: "bash", isError: true }], toolsOmitted: 0 });
  assert.doesNotMatch(JSON.stringify(result), /SECRET|PREVIOUS|NEXT|UNRELATED|conversationId|requestId/);
  assert.deepEqual(f.state, before, "diagnostic makes no document, table, capture or scheduler mutation");
  assert.deepEqual(LOCAL_RESULT_CHECKS.cronDiagnose(result), result);
  assert.match(renderCronDiagnostic(result), /receipt: "\[FAILED\]\\n/);
  assert.match(renderCronDiagnostic(result), /bash \(error\)/);
  assert.ok(LOCAL_OPERATOR_METHODS.includes("cronDiagnose"));
  // Newer outcomes must not substitute for the explicitly selected historical task.
  f.state.job.lastOutcome = { scheduledAtMs: 2000, status: "ok", conversationId: 12 };
  assert.deepEqual(await f.diagnose(), result);
});

test("cron diagnosis denies unowned and mismatched selections, and truthfully diagnoses ok, empty, active, and all modes", async () => {
  const mutations = [
    s => { s.origins = []; },
    s => { s.origins.push({ sessionKey: "cli:alias", conversationId: 11 }); },
    s => { s.task.conversationId = 99; },
    s => { s.task.kind = "pi.run"; },
    s => { s.task.input.jobId = "cron-other"; },
    s => { s.job.id = "cron-other"; },
    s => { s.job.owner.ownerId = "cli:other"; },
    s => { s.job.owner.sessionKey = "cli:other"; },
  ];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f.state);
    assert.deepEqual(await f.diagnose(), refused("not-found"));
    assert.equal(f.counts.entryReads, 0);
  }
  for (const [id, task] of [["cron-other", runId], [jobId, 99], [jobId, -1], [jobId, NaN]]) {
    assert.deepEqual(await fixture().diagnose(id, task), refused("not-found"));
  }

  // Successful answered occurrence
  const ok = fixture();
  ok.state.task.state.outcome.result = { jobId, scheduledAtMs: 1000, outcome: "ok", error: null };
  ok.state.entries[4].model[0].content = [{ type: "text", text: "All good." }];
  const okRes = await ok.diagnose();
  assert.equal(okRes.status, "ready");
  assert.equal(okRes.outcome, "ok");
  assert.deepEqual(okRes.receipt, { text: "All good.", truncated: false });
  assert.deepEqual(LOCAL_RESULT_CHECKS.cronDiagnose(okRes), okRes);

  // Quiet occurrence
  const quiet = fixture();
  quiet.state.task.state.outcome.result = { jobId, scheduledAtMs: 1000, outcome: "ok", error: "run chose to stay quiet" };
  quiet.state.entries[4].model[0].content = [{ type: "text", text: "[QUIET]" }];
  const quietRes = await quiet.diagnose();
  assert.equal(quietRes.status, "ready");
  assert.equal(quietRes.outcome, "quiet");
  assert.equal(quietRes.reason, "run chose to stay quiet");
  assert.deepEqual(quietRes.receipt, { text: "[QUIET]", truncated: false });

  // Empty-answer occurrences: reasoning-only, no visible text, retired [SILENT]
  const reasoningOnly = fixture();
  reasoningOnly.state.task.state.outcome.result = { jobId, scheduledAtMs: 1000, outcome: "ok", error: null };
  reasoningOnly.state.entries[4].model[0] = { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hmm" }] };
  const roRes = await reasoningOnly.diagnose();
  assert.equal(roRes.status, "ready");
  assert.equal(roRes.outcome, "empty-answer");
  assert.equal(roRes.reason, "empty answer (reasoning-only)");
  assert.deepEqual(roRes.answerShape, { blockTypes: ["thinking"], textChars: 0, stopReason: "stop" });
  assert.equal(roRes.receipt, null);
  assert.equal(roRes.execution.generations, 2);
  assert.deepEqual(LOCAL_RESULT_CHECKS.cronDiagnose(roRes), roRes);

  const retiredSilent = fixture();
  retiredSilent.state.task.state.outcome.result = { jobId, scheduledAtMs: 1000, outcome: "ok", error: null };
  retiredSilent.state.entries[4].model[0].content = [{ type: "text", text: "[SILENT]" }];
  const silentRes = await retiredSilent.diagnose();
  assert.equal(silentRes.status, "ready");
  assert.equal(silentRes.outcome, "empty-answer");
  assert.equal(silentRes.reason, "empty answer (retired [SILENT] marker)");

  // Active in-flight occurrence
  const active = fixture();
  active.state.task.state = { status: "running", checkpoint: { phase: "execute" } };
  active.state.submission = undefined;
  const activeRes = await active.diagnose();
  assert.equal(activeRes.status, "ready");
  assert.equal(activeRes.outcome, "active");
  assert.equal(activeRes.taskStatus, "running");
  assert.equal(activeRes.phase, "execute");
  assert.equal(activeRes.receipt, null);
  assert.deepEqual(LOCAL_RESULT_CHECKS.cronDiagnose(activeRes), activeRes);

  // Origin, command, digest, and notify modes return truthful availability instead of refusing
  for (const mode of ["origin", "command", "digest", "notify"]) {
    const f = fixture();
    if (mode === "origin") f.state.job.mode = mode; else f.state.job.intent = mode;
    const res = await f.diagnose();
    assert.equal(res.status, "ready");
    assert.equal(res.transcriptScope, mode === "origin" ? "shared-origin-chat" : "no-model-turn");
    assert.equal(res.receipt, null);
    assert.equal(res.execution, null);
    assert.equal(f.counts.entryReads, 0);
    assert.deepEqual(LOCAL_RESULT_CHECKS.cronDiagnose(res), res);
  }
});

test("cron diagnosis refuses stale or forged provenance and mixed transcript boundaries", async () => {
  const mutations = [
    s => { s.marker = undefined; },
    s => { s.marker.originConversationId = 99; },
    s => { s.marker.jobId = "cron-other"; },
    s => { s.marker.conversationClass = "one-off"; },
    s => { s.conversation.owner = { conversationId: 11, taskId: 20 }; },
    s => { s.conversation.parent = { conversationId: 99, at: 1 }; },
    s => { s.job.conversationId = 11; },
    s => { s.submission = undefined; },
    s => { s.submission.requestId = "other"; },
    s => { s.submission.conversationId = 99; },
    s => { s.entries[1].data.scheduledAtMs = 999; },
    s => { s.entries[1].data.generation = 2; },
    s => { s.entries[4].conversationId = 99; },
    s => { s.entries[4].model[0].content = [{ type: "text", text: "OTHER-RECEIPT" }]; },
    s => { s.task.state.outcome.result.scheduledAtMs = 999; },
  ];
  for (const kind of ["pi.user", "pi.reset", "nanobot.cron"]) {
    mutations.push(s => { s.entries.splice(4, 0, { id: 39, conversationId: 12, kind }); });
  }
  for (const mutate of mutations) {
    const f = fixture(); mutate(f.state);
    assert.deepEqual(await f.diagnose(), refused("provenance-unavailable"));
  }
  const f = fixture();
  f.state.job.schedule = { kind: "at", at: 1000 };
  f.state.marker = { conversationClass: "one-off", originConversationId: 11, jobId: null };
  assert.equal((await f.diagnose()).status, "ready", "catch-all reads stop before the next job's input");
});

test("cron diagnosis bounds receipts and execution scans, and names omissions", async () => {
  const f = fixture();
  f.state.entries[4].model[0].content = [{ type: "text", text: "[FAILED]\n" + "x".repeat(9000) }];
  const result = await f.diagnose();
  assert.equal(result.receipt.text.length, CRON_DIAGNOSTIC_LIMITS.receiptChars);
  assert.equal(result.receipt.truncated, true);
  const many = fixture();
  many.state.entries[3].model = Array.from({ length: 70 }, () => ({ role: "toolResult", toolName: "read", isError: false }));
  const metadata = (await many.diagnose()).execution;
  assert.equal(metadata.tools.length, 64);
  assert.equal(metadata.toolsOmitted, 6);
  const huge = fixture();
  huge.state.entries[4].id = 1000;
  huge.state.submission.answer = 1000;
  huge.state.entries = [huge.state.entries[1], ...Array.from({ length: 501 }, (_, i) => ({ id: i + 41, kind: "pi.system", conversationId: 12 })), huge.state.entries[4]];
  assert.deepEqual(await huge.diagnose(), refused("scan-limit"));
});

test("cron diagnosis reports absent receipts honestly and suppresses raw errors on failure or revocation", async () => {
  for (const status of ["failed", "faulted", "orphaned"]) {
    const f = fixture();
    f.state.task.state.outcome = { status, error: { message: "SECRET-ERROR", detail: "SECRET-DETAIL" }, reason: "SECRET-REASON" };
    f.state.submission.status = "unanswered";
    delete f.state.submission.answer;
    const r = await f.diagnose();
    assert.equal(r.status, "ready");
    assert.equal(r.outcome, status);
    assert.equal(r.receipt, null);
    assert.equal(r.execution, null);
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  }
  // Failed before submitting its turn (e.g. a failed check): metadata only; a [FAILED] claim still needs its receipt.
  const early = fixture();
  early.state.task.state.outcome.result.error = "SECRET-CHECK-OUTPUT";
  early.state.submission = undefined;
  const pre = await early.diagnose();
  assert.equal(pre.status, "ready");
  assert.equal(pre.outcome, "execution-error");
  assert.equal(pre.receipt, null);
  assert.doesNotMatch(JSON.stringify(pre), /SECRET/);
  const claimed = fixture(); claimed.state.submission = undefined;
  assert.deepEqual(await claimed.diagnose(), refused("provenance-unavailable"));
  // The marker is read exactly as the producer reads it: text blocks of the first message, unseparated.
  const split = fixture();
  split.state.entries[4].model[0].content = [{ type: "text", text: "[FAILED" }, { type: "text", text: "]\nsplit" }];
  assert.equal((await split.diagnose()).status, "ready");
  const broken = fixture(); broken.harness.getTask = async () => { throw new Error("SECRET-STORAGE-ERROR"); };
  assert.deepEqual(await broken.diagnose(), refused("read-failed"));
  const revoked = fixture();
  const commit = revoked.harness.commit;
  revoked.harness.commit = async f => { const result = await commit(f); revoked.state.origins = []; return result; };
  assert.deepEqual(await revoked.diagnose(), refused("not-found"));
});

test("cron diagnose CLI and wire refuse implicit or malformed selectors and malformed replies", async () => {
  assert.deepEqual(parseCronInvocation(["diagnose", jobId, "--run", "20"]).command,
    { kind: "diagnose", jobId, selector: { runTaskId: 20 } });
  assert.deepEqual(parseCronInvocation(["diagnose", jobId, "--at", "2026-12-13T23:00:00.000Z"]).command,
    { kind: "diagnose", jobId, selector: { scheduledAtMs: Date.parse("2026-12-13T23:00:00.000Z") } });
  for (const args of [[], ["--run", "20"], [jobId], [jobId, "--run", "0"], [jobId, "--run", "1.5"],
    [jobId, "--run", "9007199254740992"], [jobId, "--run", "20", "--entry", "40"],
    [jobId, "--run", "20", "--run", "21"], [jobId, "--run", "20", "--at", "2026-12-13T23:00:00Z"],
    [jobId, "--at", "2026-12-13T23:00:00"], [jobId, "--at", "not-a-date"], [jobId, "--at", "1969-12-31T23:59:59Z"]]) {
    assert.throws(() => parseCronInvocation(["diagnose", ...args]));
  }
  const good = await fixture().diagnose();
  for (const change of [r => { r.receipt = {}; }, r => { r.execution.tools[0].isError = "false"; },
    r => { r.runTaskId = -1; }, r => { r.scheduledAtMs = 8.65e15; }, r => { r.receipt.text += "\u001b[31m"; },
    r => { r.receipt.text = "x".repeat(8001); }, r => { r.execution.scannedEntries = 501; },
    r => { r.reason = "bad\u001b[31m"; }, r => { r.reason = ""; }, r => { r.reason = "line1\nline2"; },
    r => { r.reason = "x".repeat(401); }, r => { r.reason = 42; }]) {
    const r = structuredClone(good); change(r);
    assert.throws(() => LOCAL_RESULT_CHECKS.cronDiagnose(r));
  }
  assert.throws(() => LOCAL_RESULT_CHECKS.cronDiagnose({ status: "unavailable", reason: "SECRET-ERROR" }));
});

test("cron diagnosis surfaces allowlisted pre-check and admission reasons while suppressing raw errors", async () => {
  const allowed = [
    ["check failed: command exited with status 1", "check failed: command exited with status 1"],
    ["check failed: command timed out", "check failed: command timed out"],
    ["check failed: command terminated without exit status", "check failed: command terminated without exit status"],
    ["check failed: MCP authority for this job is no longer configured", "check failed: MCP authority for this job is no longer configured"],
    ["shell authority for this job was permanently revoked; reschedule explicitly to re-enable", "shell authority for this job was permanently revoked; reschedule explicitly to re-enable"],
    ["classifier failed at node 'triage': classifier timed out", "classifier failed at node 'triage': classifier timed out"],
    ['model preset "ds-flash-summary" is no longer configured', 'model preset "ds-flash-summary" is no longer configured'],
    ['unknown model preset "old"; configured presets: a, b', 'unknown model preset "old"'],
    ["preparation failed: ENOENT /home/secret/file", "execution preparation failed"],
    ['aborted: {"providerPayload":"SECRET-TOKEN"}', "submission unanswered (aborted)"],
    ['model_error: {"apiKey":"SECRET-KEY","message":"rate limit"}', "submission unanswered (model_error)"],
    ["turn_limit: 20", "submission unanswered (turn_limit)"],
    ["no_model", "submission unanswered (no_model)"],
    ["restart_limit", "submission unanswered (restart_limit)"],
    ["run ended before answering (submission is queued)", "run ended before answering (submission is queued)"],
  ];
  for (const [raw, expected] of allowed) {
    assert.equal(sanitizedCronFailureReason(raw), expected);
    const f = fixture();
    f.state.task.state.outcome.result.error = raw;
    f.state.submission = undefined;
    const res = await f.diagnose();
    assert.equal(res.status, "ready");
    assert.equal(res.outcome, "execution-error");
    assert.equal(res.reason, expected);
    assert.equal(res.receipt, null);
    assert.equal(res.execution, null);
    assert.doesNotMatch(JSON.stringify(res), /SECRET|\/home\/secret/);
    assert.deepEqual(LOCAL_RESULT_CHECKS.cronDiagnose(res), res);
  }
  const rendered = renderCronDiagnostic({
    status: "ready", jobId, runTaskId: runId, scheduledAtMs: 1000, startedAtMs: 1100, finishedAtMs: 2000,
    mode: "background", intent: "message", taskStatus: "terminal", phase: null,
    outcome: "execution-error", reason: "check failed: command exited with status 1",
    delivery: null, transcriptScope: "automation", answerShape: null, receipt: null, execution: null,
  });
  assert.match(rendered, /reason: check failed: command exited with status 1/);
  assert.match(rendered, /execution details: unavailable \(no model turn was completed\)/);
  for (const raw of ["", "SECRET-STDERR", "check failed: raw stderr SECRET", "Error: /etc/passwd", "aborted\u001b[31m"]) {
    assert.equal(sanitizedCronFailureReason(raw), null);
  }
  // One-off queue refusal settles before any catch-all conversation is created.
  const queued = fixture();
  queued.state.job.schedule = { kind: "at", at: 1000 };
  queued.state.task.state.outcome.result.error = "one-off run queue is full (16 admitted runs); this occurrence was not run";
  queued.harness.snapshot = async (token) => token === CronJobsDoc ? { jobs: [queued.state.job] } : undefined;
  const queueRes = await queued.diagnose();
  assert.equal(queueRes.status, "ready");
  assert.equal(queueRes.reason, "one-off run queue is full (16 admitted runs); this occurrence was not run");
  assert.equal(queueRes.receipt, null);
  // Unplaced unanswered submission (entry undefined) stays diagnosable for non-reported failures.
  const withdrawn = fixture();
  withdrawn.state.task.state.outcome.result.error = "run ended before answering (submission is queued)";
  withdrawn.state.submission = { id: 31, conversationId: 12, requestId, type: "input", status: "unanswered", reason: "aborted" };
  const withdrawnRes = await withdrawn.diagnose();
  assert.equal(withdrawnRes.status, "ready");
  assert.equal(withdrawnRes.reason, "run ended before answering (submission is queued)");
  assert.equal(withdrawnRes.receipt, null);
});

test("cron diagnosis resolves occurrences by timestamp via fast-path and bounded task scan", async () => {
  // Fast-path via lastFault (no task scan required even after newer executionTaskId replaced it).
  const fast = fixture();
  fast.state.job.executionTaskId = 999;
  fast.state.job.lastFault = { taskId: runId, scheduledAtMs: 1000, recordedAtMs: 2000, error: "check failed: command exited with status 1" };
  fast.state.task.state.outcome.result.error = "check failed: command exited with status 1";
  fast.state.submission = undefined;
  const fastRes = await fast.diagnose(jobId, { scheduledAtMs: 1000 });
  assert.equal(fastRes.status, "ready");
  assert.equal(fastRes.runTaskId, runId);
  assert.equal(fastRes.reason, "check failed: command exited with status 1");
  assert.equal(fast.counts.taskScans, 0);

  // Scan-path: historical failure whose task ID is no longer in executionTaskId or lastFault.
  const scan = fixture();
  scan.state.job.executionTaskId = 999;
  scan.state.job.lastFault = null;
  scan.state.task.state.outcome.result.error = "check failed: command timed out";
  scan.state.submission = undefined;
  scan.state.tasks = [
    { id: 999, kind: "nanobot.cron.run", conversationId: 11, input: { jobId, scheduledAtMs: 2000, generation: 1 },
      state: { status: "terminal", outcome: { status: "completed", result: { jobId, scheduledAtMs: 2000, outcome: "ok", error: null } } } },
    scan.state.task,
  ];
  const scanRes = await scan.diagnose(jobId, { scheduledAtMs: 1000 });
  assert.equal(scanRes.status, "ready");
  assert.equal(scanRes.runTaskId, runId);
  assert.equal(scanRes.reason, "check failed: command timed out");
  assert.equal(scan.counts.taskScans, 1);
  // Selecting the successful occurrence at 2000 now succeeds with outcome "ok".
  const okAt2000 = await scan.diagnose(jobId, { scheduledAtMs: 2000 });
  assert.equal(okAt2000.status, "ready");
  assert.equal(okAt2000.outcome, "ok");
  // Selecting a nonexistent occurrence returns not-found.
  assert.deepEqual(await scan.diagnose(jobId, { scheduledAtMs: 3000 }), refused("not-found"));

  // Exceeding the bounded task scan fails closed with scan-limit.
  const bounded = fixture();
  bounded.state.job.executionTaskId = null;
  bounded.state.job.lastFault = null;
  bounded.state.tasks = Array.from({ length: CRON_DIAGNOSTIC_LIMITS.tasks + 1 }, (_, i) => ({
    id: 100 + i, kind: "nanobot.cron.run", conversationId: 11,
    input: { jobId: "cron-other", scheduledAtMs: 5000 + i, generation: 1 },
    state: { status: "terminal", outcome: { status: "completed", result: { jobId: "cron-other", scheduledAtMs: 5000 + i, outcome: "ok", error: null } } },
  }));
  assert.deepEqual(await bounded.diagnose(jobId, { scheduledAtMs: 1000 }), refused("scan-limit"));

  // Failure notices never make the owner relay a machine diagnostic or promise a retry; a
  // diagnosable fallback states that automatic diagnosis did not produce a report.
  const notice = cronOutcomeNotice("failed", jobId, Date.parse("2026-12-13T23:00:00.000Z"));
  assert.match(notice, /did not complete its occurrence at 2026-12-13T23:00:00\.000Z/);
  assert.match(notice, /Automatic diagnosis did not produce a report/);
  assert.doesNotMatch(notice, /Ask me|cron diagnose|list scheduled jobs|retry/i);
  const emptyNotice = cronOutcomeNotice("empty", jobId, Date.parse("2026-12-13T23:00:00.000Z"));
  assert.match(emptyNotice, /without an answer/);
  assert.match(emptyNotice, /Automatic diagnosis did not produce a report/);
  assert.doesNotMatch(emptyNotice, /Ask me|cron diagnose|list scheduled jobs|retry/i);
  const nonDiagNotice = cronOutcomeNotice("failed", jobId, Date.parse("2026-12-13T23:00:00.000Z"), { diagnosable: false });
  assert.match(nonDiagNotice, /did not complete its occurrence/);
  assert.match(nonDiagNotice, /The job needs attention/);
  assert.doesNotMatch(nonDiagNotice, /Ask me|cron diagnose|list scheduled jobs|retry/i);

  // --at enforces origin uniqueness, duplicate-job denial, live-task refusal and origin revocation.
  const dupAcross = fixture();
  dupAcross.state.origins = [{ sessionKey: "cli:owner", conversationId: 11 }, { sessionKey: "cli:other", conversationId: 99 }];
  dupAcross.harness.snapshot = async (token, convId) => token === CronJobsDoc
    ? { jobs: [{ ...dupAcross.state.job, owner: { ownerId: convId === 11 ? "cli:owner" : "cli:other", sessionKey: convId === 11 ? "cli:owner" : "cli:other" } }] }
    : undefined;
  assert.deepEqual(await dupAcross.diagnose(jobId, { scheduledAtMs: 1000 }), refused("not-found"));

  const dupWithin = fixture();
  dupWithin.harness.snapshot = async (token) => token === CronJobsDoc ? { jobs: [dupWithin.state.job, dupWithin.state.job] } : undefined;
  assert.deepEqual(await dupWithin.diagnose(jobId, { scheduledAtMs: 1000 }), refused("not-found"));

  const liveAt = fixture();
  liveAt.state.task.state = { status: "running", checkpoint: { phase: "execute" } };
  liveAt.state.submission = undefined;
  const liveAtRes = await liveAt.diagnose(jobId, { scheduledAtMs: 1000 });
  assert.equal(liveAtRes.status, "ready");
  assert.equal(liveAtRes.outcome, "active");
  assert.equal(liveAt.counts.taskScans, 0);

  const revokedAt = fixture();
  revokedAt.state.job.schedule = { kind: "at", at: 1000 };
  revokedAt.state.task.state.outcome.result.error = "one-off run queue is full (16 admitted runs); this occurrence was not run";
  revokedAt.harness.snapshot = async (token) => token === CronJobsDoc ? { jobs: [revokedAt.state.job] } : undefined;
  let originCalls = 0;
  revokedAt.options.origins = async () => (++originCalls === 1 ? revokedAt.state.origins : []);
  assert.deepEqual(await revokedAt.diagnose(jobId, { scheduledAtMs: 1000 }), refused("not-found"));

  // Empty scan page with defined cursor terminates cleanly instead of looping.
  const emptyCursor = fixture();
  emptyCursor.state.job.executionTaskId = null;
  emptyCursor.state.job.lastFault = null;
  const origCommit = emptyCursor.harness.commit;
  emptyCursor.harness.commit = async (f) => origCommit(async (tx) => f({ ...tx, scanTasks: async () => ({ items: [], next: { offset: 0 } }) }));
  assert.deepEqual(await emptyCursor.diagnose(jobId, { scheduledAtMs: 1000 }), refused("not-found"));
});

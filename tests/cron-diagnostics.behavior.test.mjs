// Synthetic retained occurrences only: no production store, provider, credentials or tools.
import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnoseCronOccurrence, CRON_DIAGNOSTIC_LIMITS } from "../dist/automation/cron-diagnostics.js";
import { CronJobsDoc } from "../dist/automation/cron.js";
import { CronConversationDoc } from "../dist/automation/cron-conversations.js";
import { LOCAL_RESULT_CHECKS, LOCAL_OPERATOR_METHODS } from "../dist/local/protocol.js";
import { parseCronInvocation, renderCronDiagnostic } from "../dist/automation/operator-cli.js";

const jobId = "cron-fixture";
const runId = 20;
const requestId = `cron:${jobId}:1000`;
function fixture() {
  const state = {
    origins: [{ sessionKey: "cli:owner", conversationId: 11 }],
    job: { id: jobId, owner: { ownerId: "cli:owner", sessionKey: "cli:owner" },
      mode: "background", schedule: { kind: "every", everyMs: 1000 }, conversationId: 12 },
    task: { id: runId, kind: "nanobot.cron.run", conversationId: 11,
      input: { jobId, scheduledAtMs: 1000, generation: 1 }, startedAt: 1100, endedAt: 2000,
      state: { status: "terminal", outcome: { status: "completed", result: {
        jobId, scheduledAtMs: 1000, outcome: "error", error: "run reported failure" } } } },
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
  const counts = { entryReads: 0, commits: 0, scans: 0 };
  const tx = {
    conversation: async () => state.conversation,
    submissionByRequest: async () => state.submission,
    entry: async (tokenOrId, id) => { counts.entryReads++; return state.entries.find(e => e.id === (id ?? tokenOrId)); },
    scanEntries: async (q, limit) => {
      counts.scans++;
      const entries = state.entries.filter(e => e.id >= q.minEntryId && e.id <= q.maxEntryId);
      return { items: entries.slice(0, limit), ...(entries.length > limit ? { next: { more: true } } : {}) };
    },
  };
  const harness = {
    getTask: async (id) => id === runId ? state.task : undefined,
    snapshot: async (token) => token === CronJobsDoc ? { jobs: [state.job], oneOffConversationId: 12 }
      : token === CronConversationDoc ? state.marker : undefined,
    commit: async (f) => { counts.commits++; return f(tx); },
  };
  const options = { harness: () => harness, origins: async () => state.origins };
  return { state, counts, harness, options, diagnose: (id = jobId, task = runId) => diagnoseCronOccurrence(options, id, task, {}) };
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
  assert.equal(result.failure, "reported-failure");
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

test("cron diagnosis denies unowned, mismatched, live, successful and unknown selections before reading entries", async () => {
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
  for (const outcome of ["ok", "unknown", "cancelled", "superseded"]) {
    const f = fixture(); f.state.task.state.outcome.result.outcome = outcome;
    assert.deepEqual(await f.diagnose(), refused("not-failed"));
    assert.equal(f.counts.entryReads, 0);
  }
  const f = fixture(); f.state.task.state = { status: "running" };
  assert.deepEqual(await f.diagnose(), refused("not-failed"));
  for (const [id, task] of [["cron-other", runId], [jobId, 99], [jobId, -1], [jobId, NaN]]) {
    assert.deepEqual(await f.diagnose(id, task), refused("not-found"));
  }
  for (const mode of ["origin", "command", "digest"]) {
    const f = fixture();
    if (mode === "origin") f.state.job.mode = mode; else f.state.job.intent = mode;
    assert.deepEqual(await f.diagnose(), refused("unsupported-mode"));
    assert.equal(f.counts.entryReads, 0);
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
    assert.equal(r.failure, status);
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
  assert.equal(pre.failure, "execution-error");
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
    { kind: "diagnose", jobId, runTaskId: 20 });
  for (const args of [[], ["--run", "20"], [jobId], [jobId, "--run", "0"], [jobId, "--run", "1.5"],
    [jobId, "--run", "9007199254740992"], [jobId, "--run", "20", "--entry", "40"],
    [jobId, "--run", "20", "--run", "21"]]) {
    assert.throws(() => parseCronInvocation(["diagnose", ...args]));
  }
  const good = await fixture().diagnose();
  for (const change of [r => { r.receipt = {}; }, r => { r.execution.tools[0].isError = "false"; },
    r => { r.runTaskId = -1; }, r => { r.scheduledAtMs = 8.65e15; }, r => { r.receipt.text += "\u001b[31m"; },
    r => { r.receipt.text = "x".repeat(8001); }, r => { r.execution.scannedEntries = 501; }]) {
    const r = structuredClone(good); change(r);
    assert.throws(() => LOCAL_RESULT_CHECKS.cronDiagnose(r));
  }
  assert.throws(() => LOCAL_RESULT_CHECKS.cronDiagnose({ status: "unavailable", reason: "SECRET-ERROR" }));
});

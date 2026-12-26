// One-shot failure triage for failed `check` and `command` cron gates:
// - atomic disarm BEFORE waking triage so later occurrences cannot race or fire while triage runs
// - exactly-once wake with safe metadata (no raw stderr, shell source, credentials, or host paths)
// - live cron tool capabilities during triage (`inspect`, `resume`, `remove`) with single delivery
// - no duplicate generic failure notice when triage succeeds (even on `silent: true` or routed jobs)
// - single sanitized fallback notice when triage fails (provider error, [FAILED], empty, busy timeout)
// - crash/replay fencing (pre-dispatch unknown, post-disarm/pre-submit, post-submit reattach)
// - explicit disarm/resume semantics across tool, operator RPC, and CLI (no silent auto-retry)
// - authorization isolation (revoked shell/MCP/sender/channel fail closed without waking triage)
// - multi-job outage coalescing (single-flight batching, route isolation, no storm on triage failure)
//
// Synthetic only: faux model provider, local temp SQLite store, no production gateway or network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL("../../", import.meta.url).pathname;
const modules = join(packageRoot, "node_modules/@earendil-works");
const [
  { loadConfig },
  { openGateway },
  { CRON_JOBS_KIND, CronJobsDoc, createCronFoundation },
  { CronDeliveriesDoc, cronOutcomeNotice },
  { CRON_TOOL_NAME },
  { TelegramState },
  { startGatewayIdleRollover, appendIdleRolloverReset },
  { openFullSyncNodeSqliteStorage },
  { prepareDataDirectory },
  { gatewaySocketPath, serveLocalGateway },
  { connectLocalGateway },
  { Harness, ResetEntry, createRegistry },
  { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall },
  { BACKGROUND_CONTEXT },
  { typesafeProvider },
] = await Promise.all([
  import(new URL("../../dist/config/index.js", import.meta.url).href),
  import(new URL("../../dist/gateway/index.js", import.meta.url).href),
  import(new URL("../../dist/automation/cron/cron.js", import.meta.url).href),
  import(new URL("../../dist/automation/cron/cron-delivery.js", import.meta.url).href),
  import(new URL("../../dist/types/tool-names.js", import.meta.url).href),
  import(new URL("../../dist/channels/telegram/telegram.js", import.meta.url).href),
  import(new URL("../../dist/history/idle-rollover.js", import.meta.url).href),
  import(new URL("../../dist/shared/storage/sqlite.js", import.meta.url).href),
  import(new URL("../../dist/shared/storage/store.js", import.meta.url).href),
  import(new URL("../../dist/interfaces/local/server.js", import.meta.url).href),
  import(new URL("../../dist/interfaces/local/client.js", import.meta.url).href),
  import(`${modules}/pi-durable/dist/index.js`),
  import(`${modules}/pi-ai/dist/index.js`),
  import(`${modules}/chord/dist/context/index.js`),
  import(`${modules}/pi-ai/dist/providers/typesafe.js`),
]);

const context = BACKGROUND_CONTEXT;
const PROVIDER = "cron-triage-fixture";
const MODEL = { provider: PROVIDER, modelId: "triage-model" };
const FAST = { provider: PROVIDER, modelId: "fast-model" };
const CHAT = "telegram:42:chat:99";
const ROUTE_TARGET = "telegram:42:chat:77";
const WAIT_MS = 12_000;
const BIN = join(packageRoot, "bin/pedellus.mjs");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function userTextOf(messages) {
  return messages
    .filter((m) => m.role === "user")
    .flatMap((m) => (typeof m.content === "string"
      ? [m.content]
      : (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text)))
    .join("\n");
}

function waitForCondition(harness, check, label) {
  let settled = false;
  let settle;
  let timer;
  const promise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`timed out waiting for ${label}`));
    }, WAIT_MS);
    settle = {
      resolve: (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    };
  });
  const evaluate = async () => {
    try {
      const value = await check();
      if (value) settle.resolve(value);
    } catch (error) {
      settle.reject(error);
    }
  };
  const unsub = harness.observeCommits({
    advance: () => { void evaluate(); },
    end: () => {},
  });
  void evaluate();
  return promise.finally(() => unsub.detach());
}

async function openFixture(t, label, opts = {}) {
  const directory = opts.directory ?? await mkdtemp(join(tmpdir(), `pedellus-triage-${label}-`));
  const workspace = join(directory, "workspace");
  const dataDir = join(directory, "state");
  await mkdir(workspace, { recursive: true });

  const calls = [];
  const faux = fauxProvider({
    provider: PROVIDER,
    models: [
      { id: MODEL.modelId, name: "Triage Synthetic" },
      { id: FAST.modelId, name: "Fast Synthetic" },
    ],
  });
  const defaultResponder = (ctx, _opts, _state, model) => {
    faux.appendResponses([defaultResponder]);
    calls.push({ model: model.id, text: userTextOf(ctx.messages), messages: ctx.messages });
    return fauxAssistantMessage(opts.reply?.(ctx, model) ?? "Triage complete: target host unreachable, job left paused.");
  };
  faux.setResponses(opts.responses ?? [defaultResponder]);
  const models = createModels();
  models.setProvider(faux.provider);
  const classifierCalls = [];
  if (opts.idleRollover !== undefined) {
    models.setProvider(typesafeProvider());
    models.classify = async (_model, input) => {
      classifierCalls.push(input);
      return {
        api: "typesafe-system-one", provider: "typesafe", model: "jev-latest", stopReason: "stop", timestamp: 0,
        answers: { continues: { type: "bool", probability: 0.01 } },
      };
    };
  }

  const configFile = join(directory, "config.json");
  await writeFile(configFile, `${JSON.stringify({
    workspace,
    dataDir,
    modelPresets: {
      main: { ...MODEL },
      fast: { ...FAST },
    },
    modelPreset: "main",
    toolAllowlist: opts.toolAllowlist ?? ["bash"],
    episodeSummary: { enabled: false },
    followUpMode: opts.followUpMode ?? "followUp",
    ...(opts.idleRollover === undefined ? {} : {
      classifierModel: { provider: "typesafe", modelId: "jev-latest" },
      idleRollover: opts.idleRollover,
    }),
    cron: {
      enabled: true,
      ...(opts.routes === undefined ? {} : { routes: opts.routes }),
    },
    ...(opts.disableTelegram ? {} : {
      telegram: {
        tokenEnv: "PEDELLUS_TEST_TG_TOKEN",
        allowFrom: opts.allowFrom ?? ["42"],
      },
    }),
  }, null, 2)}\n`);
  process.env.PEDELLUS_TEST_TG_TOKEN = "123456:test-token";

  const config = await loadConfig(configFile);
  const gateway = await openGateway(config, context, { models });
  if (!opts.keepDirectory) {
    t.after(async () => {
      await gateway.close(context).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    });
  }
  return { directory, workspace, dataDir, config, configFile, gateway, faux, calls, models, classifierCalls };
}

async function seedTelegramChat(gateway, sessionKey = CHAT) {
  const conv = await gateway.conversationFor(sessionKey, context);
  const match = /^telegram:([^:]+):chat:(\d+)$/.exec(sessionKey);
  if (match !== null) {
    const [, botId, chatId] = match;
    const stateConv = await gateway.conversationFor(`telegram:${botId}:channel-state`, context);
    await stateConv.commit(async (tx) => {
      const doc = await tx.doc(TelegramState, stateConv.id);
      doc.origins[chatId] = {
        botId,
        chatType: "private",
        senderId: "42",
        admittedAtMs: Date.now(),
      };
    }, context);
  }
  return conv;
}

async function runCronCli(configFile, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [BIN, "cron", ...args, "--config", configFile], {
      cwd: packageRoot,
      env: { ...process.env, PEDELLUS_TEST_TG_TOKEN: "123456:test-token" },
      timeout: WAIT_MS,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

test("failed repeating check gate atomically disarms before waking triage, blocks second occurrence while triage runs, and delivers once with safe context", async (t) => {
  const startedTriage = deferred();
  const releaseTriage = deferred();
  const seenPrompts = [];

  const responder = async (ctx) => {
    seenPrompts.push(userTextOf(ctx.messages));
    startedTriage.resolve();
    await releaseTriage.promise;
    return fauxAssistantMessage("MacBook appears unreachable (exit 255). I left the sync check paused until it is back online.");
  };

  const { gateway, workspace } = await openFixture(t, "atomic-disarm", {
    responses: [responder],
    routes: {
      backup: {
        origins: [CHAT],
        target: ROUTE_TARGET,
      },
    },
  });
  await seedTelegramChat(gateway, CHAT);
  await seedTelegramChat(gateway, ROUTE_TARGET);

  const counterFile = join(workspace, "count.txt");
  const scriptFile = join(workspace, "macbook-check.mjs");
  await writeFile(scriptFile, [
    'import { appendFileSync } from "node:fs";',
    `appendFileSync(${JSON.stringify(counterFile)}, "1\\n");`,
    'console.error("SECRET_SSH_STDERR_TOKEN=supersecret123");',
    'process.exit(255);',
  ].join("\n"));

  // Fast repeating check job (every 1s) with silent:true AND route:direct.
  // Even with silent:true, failure triage must deliver the single failure update via the job's route.
  const created = await gateway.cronOperator.create(CHAT, {
    name: "MacBook sync check",
    message: "Sync notes from MacBook",
    check: `node ${JSON.stringify(scriptFile)} # SECRET_CHECK_SOURCE_COMMENT`,
    preset: "fast",
    silent: true,
    schedule: { kind: "every", everyMs: 1_000 },
    idempotencyKey: "macbook-check-1",
  }, context);
  assert.equal(created.status, "scheduled");

  // Wait until the triage model turn actually starts.
  await startedTriage.promise;

  // WHILE triage is still in flight, the job MUST ALREADY be atomically disarmed/paused.
  const [whileRunning] = await gateway.cronOperator.show(created.jobId, context);
  assert.equal(whileRunning.status, "paused");
  assert.equal(whileRunning.disarmedReason, "failure");
  assert.equal(whileRunning.nextAtMs, null);
  assert.equal(whileRunning.timer, null);
  assert.equal(whileRunning.failureTriage?.status, "running");
  assert.equal(whileRunning.failureTriage?.gate, "check");
  assert.equal(whileRunning.failureTriage?.failureClass, "nonzero_exit");
  assert.equal(whileRunning.failureTriage?.exitCode, 255);
  assert.equal(whileRunning.lastOutcome?.status, "error");
  assert.equal(whileRunning.lastOutcome?.error, "check failed: command exited with status 255");

  // Hold triage open past the next scheduled slot (>1.1s) to prove no second occurrence fires.
  await new Promise((resolve) => setTimeout(resolve, 1_150));
  const { readFile } = await import("node:fs/promises");
  const runsDuringTriage = (await readFile(counterFile, "utf8")).trim().split("\n").length;
  assert.equal(runsDuringTriage, 1, "no second check occurrence may run while triage is active");

  // Verify the wake prompt carries safe metadata and leaks zero stderr/source/secrets.
  assert.equal(seenPrompts.length, 1);
  const prompt = seenPrompts[0];
  assert.match(prompt, new RegExp(created.jobId));
  assert.match(prompt, /MacBook sync check/);
  assert.match(prompt, /failed_gate: check \(nonzero_exit, exit_code=255\)/);
  assert.match(prompt, /check failed: command exited with status 255/);
  assert.match(prompt, /Live cron capabilities & retry policy:/);
  assert.doesNotMatch(prompt, /SECRET_SSH_STDERR_TOKEN/);
  assert.doesNotMatch(prompt, /supersecret123/);
  assert.doesNotMatch(prompt, /SECRET_CHECK_SOURCE_COMMENT/);

  // Release triage and wait for outbox delivery.
  releaseTriage.resolve();
  const outbox = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "single triage delivery",
  );
  assert.equal(outbox.length, 1, "exactly one delivery: triage answer only, no duplicate generic failure notice");
  assert.match(outbox[0].text, /MacBook appears unreachable/);
  assert.doesNotMatch(outbox[0].text, /did not complete/);
  assert.doesNotMatch(outbox[0].text, /SECRET_SSH_STDERR_TOKEN/);

  // After triage completes, the job stays paused (no silent auto-retry).
  const [afterTriage] = await gateway.cronOperator.show(created.jobId, context);
  assert.equal(afterTriage.status, "paused");
  assert.equal(afterTriage.disarmedReason, "failure");
  assert.equal(afterTriage.nextAtMs, null);
  assert.equal(afterTriage.failureTriage?.status, "completed");
  assert.equal((await readFile(counterFile, "utf8")).trim().split("\n").length, 1);
});

test("triage turn can inspect, cancel, or re-arm the failed job using live cron tool and still deliver its single final answer", async (t) => {
  const { gateway, workspace, faux } = await openFixture(t, "live-cron-tools", { responses: [] });
  await seedTelegramChat(gateway, CHAT);

  // Case 1: Triage inspects and cancels a failing command job.
  let job1Id;
  const cmdScript = join(workspace, "cmd-fail.mjs");
  await writeFile(cmdScript, 'console.error("RAW_CMD_ERR"); process.exit(42);');

  faux.setResponses([
    () => fauxAssistantMessage(
      fauxToolCall(CRON_TOOL_NAME, { action: "inspect", job_id: job1Id }, { id: "triage-inspect-1" }),
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      // Confirm inspect returned full definition as inert dataOnly JSON.
      const toolResultText = ctx.messages
        .filter((m) => m.role === "toolResult")
        .flatMap((m) => (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text))
        .join("\n");
      assert.match(toolResultText, /"dataOnly":true/);
      assert.match(toolResultText, /cmd-fail\.mjs/);
      return fauxAssistantMessage(
        fauxToolCall(CRON_TOOL_NAME, { action: "remove", job_id: job1Id }, { id: "triage-remove-1" }),
        { stopReason: "toolUse" },
      );
    },
    () => fauxAssistantMessage("Inspected the failing command job (exit 42) and cancelled it."),
  ]);

  const created1 = await gateway.cronOperator.create(CHAT, {
    name: "Legacy command probe",
    intent: "command",
    command: `node ${JSON.stringify(cmdScript)}`,
    schedule: { kind: "every", everyMs: 60_000 },
    idempotencyKey: "triage-cancel-1",
  }, context);
  // Trigger promptly by scheduling a short interval instead:
  await gateway.cronOperator.cancel(created1.jobId, context);

  const createdCancel = await gateway.cronOperator.create(CHAT, {
    name: "Legacy command probe",
    intent: "command",
    command: `node ${JSON.stringify(cmdScript)}`,
    schedule: { kind: "every", everyMs: 1_000 },
    idempotencyKey: "triage-cancel-2",
  }, context);
  job1Id = createdCancel.jobId;

  const outbox1 = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "triage delivery after cancel",
  );
  assert.equal(outbox1.length, 1);
  assert.match(outbox1[0].text, /Inspected the failing command job \(exit 42\) and cancelled it/);
  const [cancelledView] = await gateway.cronOperator.show(job1Id, context);
  assert.equal(cancelledView.status, "cancelled");

  // Case 2: Triage fixes transient flag and calls `cron resume` on a failing check job.
  const fixedFlag = join(workspace, "fixed.flag");
  const recoverableScript = join(workspace, "recoverable.mjs");
  await writeFile(recoverableScript, [
    'import { existsSync } from "node:fs";',
    `if (!existsSync(${JSON.stringify(fixedFlag)})) process.exit(12);`,
    'process.exit(0);',
  ].join("\n"));

  let job2Id;
  faux.setResponses([
    async () => {
      await writeFile(fixedFlag, "ok");
      return fauxAssistantMessage(
        fauxToolCall(CRON_TOOL_NAME, { action: "resume", job_id: job2Id }, { id: "triage-resume-1" }),
        { stopReason: "toolUse" },
      );
    },
    () => fauxAssistantMessage("Transient failure resolved; re-armed the check job."),
  ]);

  const createdResume = await gateway.cronOperator.create(CHAT, {
    name: "Recoverable check",
    message: "Alert on change",
    check: `node ${JSON.stringify(recoverableScript)}`,
    schedule: { kind: "every", everyMs: 1_000 },
    idempotencyKey: "triage-resume-job",
  }, context);
  job2Id = createdResume.jobId;

  const outbox2 = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 2 ? items : null;
    },
    "triage delivery after resume",
  );
  assert.equal(outbox2.length, 2);
  assert.match(outbox2[1].text, /Transient failure resolved; re-armed the check job/);

  // Resumed job must clear failure state and complete its next scheduled slot cleanly (`ok`).
  const recovered = await waitForCondition(
    gateway.harness,
    async () => {
      const [view] = await gateway.cronOperator.show(job2Id, context);
      return view?.lastOutcome?.status === "ok" ? view : null;
    },
    "resumed job next occurrence succeeding",
  );
  assert.equal(recovered.status, "scheduled");
  assert.equal(recovered.disarmedReason, undefined);
  assert.equal(recovered.failureTriage, undefined);
});

test("triage failures (provider error, [FAILED], empty/[SILENT], busy-origin timeout) fall back once to sanitized notice and stay paused", async (t) => {
  // Part A: Gateway tests for provider error, [FAILED], and [SILENT]/empty answers.
  const { gateway, faux } = await openFixture(t, "fallback", { responses: [] });
  await seedTelegramChat(gateway, CHAT);

  const scenarios = [
    ["provider-err", () => { throw new Error("PROVIDER_SECRET_DOWN"); }],
    ["reported-failed", () => fauxAssistantMessage("[FAILED]\nCould not diagnose")],
    ["empty-answer", () => fauxAssistantMessage("   ")],
    ["silent-marker", () => fauxAssistantMessage("[SILENT]")],
  ];

  let expectedOutbox = 0;
  for (const [key, response] of scenarios) {
    faux.setResponses([response]);
    const created = await gateway.cronOperator.create(CHAT, {
      name: `Fallback ${key}`,
      intent: "command",
      command: "echo SECRET_STDERR >&2; exit 5",
      schedule: { kind: "every", everyMs: 1_000 },
      idempotencyKey: `fallback-${key}`,
    }, context);
    expectedOutbox += 1;
    const outbox = await waitForCondition(
      gateway.harness,
      async () => {
        const items = await gateway.cronOutbox.list(CHAT, context);
        return items.length >= expectedOutbox ? items : null;
      },
      `fallback notice for ${key}`,
    );
    assert.equal(outbox.length, expectedOutbox, `${key}: exactly one fallback notice`);
    const notice = outbox[expectedOutbox - 1].text;
    assert.match(notice, /did not complete its occurrence/);
    assert.doesNotMatch(notice, /PROVIDER_SECRET_DOWN|SECRET_STDERR/);

    const [view] = await gateway.cronOperator.show(created.jobId, context);
    assert.equal(view.status, "paused", `${key}: job remains paused after fallback`);
    assert.equal(view.disarmedReason, "failure");
    assert.equal(view.nextAtMs, null);
    assert.equal(view.failureTriage?.status, "failed");
  }

  // Part B: Busy-origin timeout fallback using a foundation with short `originIdleWaitMs`.
  const dir = await mkdtemp(join(tmpdir(), "pedellus-triage-busy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "busy.sqlite");
  const busyStart = deferred();
  const busyRelease = deferred();
  const busyFaux = fauxProvider({ provider: PROVIDER, models: [{ id: MODEL.modelId, name: "Busy" }] });
  let modelCalls = 0;
  busyFaux.setResponses([
    async () => {
      modelCalls += 1;
      busyStart.resolve();
      await busyRelease.promise;
      return fauxAssistantMessage("owner turn finished");
    },
  ]);
  const models = createModels();
  models.setProvider(busyFaux.provider);
  const deliveries = [];
  const foundation = createCronFoundation({
    ownerSteering: true,
    originIdleWaitMs: 50,
    validateCommand: () => undefined,
    runCommand: async () => ({ status: "error", error: "command exited with status 9", failureClass: "nonzero_exit", exitCode: 9 }),
    finalize: ({ job, delivery }) => {
      if (job !== null && delivery !== null) deliveries.push({ jobId: job.id, ...delivery });
    },
  });
  const storage = await openFullSyncNodeSqliteStorage(dbPath, context);
  const reg = createRegistry();
  reg.install(foundation.extension);
  const harness = await Harness.open(storage, { models, registry: reg }, context);
  t.after(() => harness.close(context).catch(() => undefined));
  harness.resume();
  await harness.root(context, {});
  const origin = await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { model: MODEL, tools: [], modelTools: [] },
  }, context);

  // Hold the origin chat busy with an active owner turn.
  const ownerSub = await origin.submit({ type: "input", content: "busy owner turn" }, context);
  await busyStart.promise;

  const owner = { owner: { ownerId: CHAT, sessionKey: CHAT } };
  const receipt = await foundation.schedule(
    owner,
    { id: origin.id, commit: (change, ctx) => harness.commit(change, ctx) },
    {
      message: "",
      intent: "command",
      command: "exit 9",
      schedule: { kind: "every", everyMs: 80 },
      idempotencyKey: "busy-fallback-1",
    },
    context,
  );

  // Triage hits originIdleWaitMs while origin is busy and falls back once to error notice.
  const settled = await waitForCondition(
    harness,
    async () => {
      const doc = await harness.snapshot(CronJobsDoc, origin.id, context);
      const job = doc?.jobs.find((j) => j.id === receipt.jobId);
      return job?.failureTriage?.status === "failed" ? job : null;
    },
    "busy-origin triage fallback",
  );
  assert.equal(settled.disarmedReason, "failure");
  assert.equal(settled.timerTaskId, null);
  assert.equal(modelCalls, 1, "triage never submitted a second model turn while busy");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, "error");

  busyRelease.resolve();
  await ownerSub.wait(context);
});

test("crash and replay: post-disarm/pre-submit resumes once without replaying shell, and post-submit reattaches without double wake or double notice", async (t) => {
  // Subtest 1: Crash AFTER disarm + triageTask creation, BEFORE triage submits ->
  // reopen resumes triageTask, shell MUST NOT replay, triage submits once and delivers once.
  {
    const dir = await mkdtemp(join(tmpdir(), "pedellus-triage-crash-presubmit-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "presubmit.sqlite");

    const authStarted = deferred();
    let shellRuns = 0;
    let modelCalls = 0;
    const deliveries = [];

    const openStore = async (authorizeFn) => {
      const faux = fauxProvider({ provider: PROVIDER, models: [{ id: MODEL.modelId, name: "CrashPre" }] });
      faux.setResponses([() => {
        modelCalls += 1;
        return fauxAssistantMessage("Pre-submit crash recovered; single triage delivered.");
      }]);
      const models = createModels();
      models.setProvider(faux.provider);
      const foundation = createCronFoundation({
        validateCommand: () => undefined,
        authorizeTriageOrigin: authorizeFn,
        runCommand: async () => {
          shellRuns += 1;
          return { status: "error", error: "command exited with status 6", failureClass: "nonzero_exit", exitCode: 6 };
        },
        finalize: ({ job, delivery }) => {
          if (job !== null && delivery !== null) deliveries.push({ jobId: job.id, ...delivery });
        },
      });
      const storage = await openFullSyncNodeSqliteStorage(dbPath, context);
      const reg = createRegistry();
      reg.install(foundation.extension);
      const harness = await Harness.open(storage, { models, registry: reg }, context);
      harness.resume();
      return { harness, foundation };
    };

    const first = await openStore(async (_id, _owner, ctx) => {
      authStarted.resolve();
      await new Promise((resolve) => {
        if (ctx.abortSignal?.aborted) resolve();
        else ctx.abortSignal?.addEventListener("abort", resolve, { once: true });
      });
      return true;
    });
    await first.harness.root(context, {});
    const origin = await first.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: MODEL, tools: [], modelTools: [] },
    }, context);
    const owner = { owner: { ownerId: CHAT, sessionKey: CHAT } };
    const receipt = await first.foundation.schedule(
      owner,
      { id: origin.id, commit: (change, ctx) => first.harness.commit(change, ctx) },
      {
        message: "Check service",
        check: "exit 6",
        schedule: { kind: "every", everyMs: 80 },
        idempotencyKey: "crash-presubmit-1",
      },
      context,
    );
    await authStarted.promise;
    assert.equal(shellRuns, 1);
    assert.equal(modelCalls, 0);
    await first.harness.close(context);

    const second = await openStore(async () => true);
    t.after(() => second.harness.close(context).catch(() => undefined));
    const settled = await waitForCondition(
      second.harness,
      async () => {
        const doc = await second.harness.snapshot(CronJobsDoc, origin.id, context);
        const job = doc?.jobs.find((j) => j.id === receipt.jobId);
        return job?.failureTriage?.status === "completed" ? job : null;
      },
      "post-restart pre-submit triage completion",
    );
    assert.equal(shellRuns, 1, "shell gate was NOT replayed after restart");
    assert.equal(modelCalls, 1, "triage woke model exactly once after restart");
    assert.equal(settled.disarmedReason, "failure");
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].triage, true);
  }

  // Subtest 2: Crash AFTER triage submission committed (model answered, crash before triageTask
  // settled) -> reopen reattaches to the existing submission without submitting a second triage
  // turn, shell does NOT replay, and triage delivers once.
  {
    const dir = await mkdtemp(join(tmpdir(), "pedellus-triage-crash-postsubmit-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "postsubmit.sqlite");

    const modelStarted = deferred();
    let shellRuns = 0;
    let modelCalls = 0;
    const deliveries = [];

    const makeHarness = async (respondFn) => {
      const faux = fauxProvider({ provider: PROVIDER, models: [{ id: MODEL.modelId, name: "CrashPost" }] });
      faux.setResponses([respondFn]);
      const models = createModels();
      models.setProvider(faux.provider);
      const foundation = createCronFoundation({
        validateCommand: () => undefined,
        runCommand: async () => {
          shellRuns += 1;
          return { status: "error", error: "command exited with status 7", failureClass: "nonzero_exit", exitCode: 7 };
        },
        finalize: ({ job, delivery }) => {
          if (job !== null && delivery !== null) deliveries.push({ jobId: job.id, ...delivery });
        },
      });
      const storage = await openFullSyncNodeSqliteStorage(dbPath, context);
      const reg = createRegistry();
      reg.install(foundation.extension);
      const harness = await Harness.open(storage, { models, registry: reg }, context);
      harness.resume();
      return { harness, foundation };
    };

    const first = await makeHarness(async (_ctx, opts) => {
      modelCalls += 1;
      modelStarted.resolve();
      await new Promise((resolve) => {
        if (opts?.signal?.aborted) resolve();
        else opts?.signal?.addEventListener("abort", resolve, { once: true });
      });
      throw new Error("aborted on simulated crash");
    });
    await first.harness.root(context, {});
    const origin = await first.harness.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: MODEL, tools: [], modelTools: [] },
    }, context);
    const owner = { owner: { ownerId: CHAT, sessionKey: CHAT } };
    const receipt = await first.foundation.schedule(
      owner,
      { id: origin.id, commit: (change, ctx) => first.harness.commit(change, ctx) },
      {
        message: "Check service",
        check: "exit 7",
        schedule: { kind: "every", everyMs: 80 },
        idempotencyKey: "crash-triage-1",
      },
      context,
    );

    // Wait until the triage model turn is in flight, then close harness to simulate crash.
    await modelStarted.promise;
    assert.equal(shellRuns, 1);
    assert.equal(modelCalls, 1);
    await first.harness.close(context);

    // Reopen: the interrupted triage submission reattaches (no second triage submission!),
    // shell MUST NOT replay, and triage settles with exactly one delivery.
    const second = await makeHarness(() => {
      modelCalls += 1;
      return fauxAssistantMessage("Recovered triage answer after restart.");
    });
    t.after(() => second.harness.close(context).catch(() => undefined));

    const settled = await waitForCondition(
      second.harness,
      async () => {
        const doc = await second.harness.snapshot(CronJobsDoc, origin.id, context);
        const job = doc?.jobs.find((j) => j.id === receipt.jobId);
        return job?.failureTriage?.status === "completed" || job?.failureTriage?.status === "failed" ? job : null;
      },
      "post-restart triage settlement",
    );
    assert.equal(shellRuns, 1, "shell gate was NOT replayed after restart");
    assert.equal(settled.disarmedReason, "failure");
    assert.equal(settled.timerTaskId, null);
    // Verify only ONE triage input entry was ever placed in the origin transcript (no double wake!).
    const originConv = await second.harness.conversation(origin.id, context);
    const triageEntries = (await originConv.context(context)).messages.filter((m) =>
      m.role === "user" && JSON.stringify(m.content).includes("[scheduled job failure triage"));
    assert.equal(triageEntries.length, 1, "reopen reattached to the single triage submission without double wake");
    assert.equal(deliveries.length, 1, "exactly one delivery (no duplicate notice)");
  }
});

test("disarm/re-arm semantics via CLI & RPC: resume clears failure state, refuses cancelled/retired/revoked/one-shot jobs", async (t) => {
  const fixture = await openFixture(t, "resume-cli", { keepDirectory: true });
  const { directory, workspace, config, configFile, gateway } = fixture;
  let server;
  let client;
  t.after(async () => {
    await client?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await gateway.close(context).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });
  await seedTelegramChat(gateway, CHAT);

  const socketPath = gatewaySocketPath((await prepareDataDirectory(config)).canonicalDataDir);
  server = await serveLocalGateway({
    socketPath,
    gateway,
    context,
    tools: [],
    contextRefresh: false,
    presets: true,
  });
  client = await connectLocalGateway({ socketPath, context });

  const failFlag = join(workspace, "fail.flag");
  await writeFile(failFlag, "fail");
  const script = join(workspace, "toggle.mjs");
  await writeFile(script, [
    'import { existsSync } from "node:fs";',
    `if (existsSync(${JSON.stringify(failFlag)})) process.exit(3);`,
    'process.exit(0);',
  ].join("\n"));

  const created = await client.cronCreate(CHAT, {
    name: "Toggle probe",
    intent: "command",
    command: `node ${JSON.stringify(script)}`,
    schedule: { kind: "every", everyMs: 1_000 },
    idempotencyKey: "resume-toggle-1",
  }, context);
  assert.equal(created.status, "scheduled");

  // Wait for first failure -> paused + triage settled.
  await waitForCondition(
    gateway.harness,
    async () => {
      const [view] = await client.cronShow(created.jobId, context);
      return view?.status === "paused" && view?.failureTriage?.status === "completed" ? view : null;
    },
    "paused after first failure",
  );

  // Inspect shows paused + failureTriage metadata cleanly.
  const inspected = await client.cronInspect(created.jobId, undefined, context);
  assert.equal(inspected.status, "ready");
  assert.equal(inspected.job.status, "paused");
  assert.equal(inspected.job.disarmedReason, "failure");
  assert.equal(inspected.job.failureTriage?.failureClass, "nonzero_exit");
  assert.equal(inspected.job.failureTriage?.exitCode, 3);

  // Clear failure cause and resume via `pedellus cron resume <jobId>` CLI!
  await rm(failFlag);
  const cliResume = await runCronCli(configFile, ["resume", created.jobId]);
  assert.equal(cliResume.code, 0, cliResume.stderr);
  assert.match(cliResume.stdout, new RegExp(`Resumed ${created.jobId}`));

  // Wait for resumed job to run and succeed (`ok`).
  const succeeded = await waitForCondition(
    gateway.harness,
    async () => {
      const [view] = await client.cronShow(created.jobId, context);
      return view?.lastOutcome?.status === "ok" ? view : null;
    },
    "resumed job success",
  );
  assert.equal(succeeded.status, "scheduled");
  assert.equal(succeeded.disarmedReason, undefined);
  assert.equal(succeeded.failureTriage, undefined);

  // Resuming an already-active (not paused) job reports not_paused without error.
  const notPaused = await client.cronResume(created.jobId, context);
  assert.equal(notPaused.status, "not_paused");

  // Cancel job -> resume must refuse cancelled jobs!
  const cancelled = await client.cronCancel(created.jobId, context);
  assert.equal(cancelled.status, "cancelled");
  const resumeCancelled = await client.cronResume(created.jobId, context);
  assert.equal(resumeCancelled.status, "cancelled");

  // One-shot job that fails cannot be resumed.
  const oneShot = await client.cronCreate(CHAT, {
    name: "One-shot fail",
    intent: "command",
    command: "exit 4",
    schedule: { kind: "after", afterMs: 60 },
    idempotencyKey: "resume-oneshot-1",
  }, context);
  await waitForCondition(
    gateway.harness,
    async () => {
      const [view] = await client.cronShow(oneShot.jobId, context);
      return view?.lastOutcome?.status === "error" ? view : null;
    },
    "one-shot fail",
  );
  const resumeOneShot = await client.cronResume(oneShot.jobId, context);
  assert.equal(resumeOneShot.status, "not_paused");

  // Permanently revoked job (bash removed -> re-enabled) cannot be resumed even if paused.
  await writeFile(failFlag, "fail");
  const toRevoke = await client.cronCreate(CHAT, {
    name: "Revoked paused job",
    intent: "command",
    command: `node ${JSON.stringify(script)}`,
    schedule: { kind: "every", everyMs: 1_000 },
    idempotencyKey: "resume-revoked-1",
  }, context);
  await waitForCondition(
    gateway.harness,
    async () => {
      const [view] = await client.cronShow(toRevoke.jobId, context);
      return view?.status === "paused" && view?.failureTriage?.status === "completed" ? view : null;
    },
    "paused before revocation",
  );

  await client.close();
  await server.close();
  await gateway.close(context);

  // Reopen WITHOUT bash -> permanently stamps shellRevokedAtMs on the paused job.
  const withoutBash = await openFixture(t, "revoke-no-bash", {
    directory,
    keepDirectory: true,
    toolAllowlist: ["read"],
  });
  await withoutBash.gateway.close(context);

  // Reopen WITH bash again -> resume MUST STILL REFUSE because shellRevokedAtMs is permanent!
  const restored = await openFixture(t, "revoke-reenable", {
    directory,
    keepDirectory: true,
    toolAllowlist: ["bash"],
  });
  t.after(() => restored.gateway.close(context).catch(() => undefined));
  const resumeRevoked = await restored.gateway.cronOperator.resume(toRevoke.jobId, context);
  assert.equal(resumeRevoked.status, "refused");
  assert.match(resumeRevoked.reason, /permanently revoked/);
});

test("authorization isolation: revoked shell/sender/channel fail closed without waking any triage turn", async (t) => {
  const first = await openFixture(t, "auth-iso", { keepDirectory: true });
  const { directory } = first;
  t.after(() => rm(directory, { recursive: true, force: true }));
  await seedTelegramChat(first.gateway, CHAT);

  const created = await first.gateway.cronOperator.create(CHAT, {
    name: "Auth check",
    message: "Watch host",
    check: "exit 1",
    schedule: { kind: "after", afterMs: 300 },
    idempotencyKey: "auth-iso-1",
  }, context);
  assert.equal(created.status, "scheduled");
  const repeating = await first.gateway.cronOperator.create(CHAT, {
    name: "Auth repeating check",
    message: "Watch host repeatedly",
    check: "exit 1",
    schedule: { kind: "every", everyMs: 400 },
    idempotencyKey: "auth-iso-repeat",
  }, context);
  assert.equal(repeating.status, "scheduled");
  await first.gateway.close(context);

  // Reopen with sender removed from allowFrom -> must fail closed with ZERO model calls!
  const revokedSender = await openFixture(t, "auth-iso-revoked", {
    directory,
    keepDirectory: true,
    allowFrom: ["999"],
  });
  t.after(() => revokedSender.gateway.close(context).catch(() => undefined));

  const done = await waitForCondition(
    revokedSender.gateway.harness,
    async () => {
      const [view] = await revokedSender.gateway.cronOperator.show(created.jobId, context);
      return view?.lastOutcome !== null ? view : null;
    },
    "revoked sender failure",
  );
  assert.equal(done.lastOutcome.status, "error");
  assert.match(done.lastOutcome.error, /shell command execution is not enabled/);
  assert.equal(done.failureTriage, undefined, "authority refusal must not enter failure triage");
  const repeated = await waitForCondition(
    revokedSender.gateway.harness,
    async () => {
      const [view] = await revokedSender.gateway.cronOperator.show(repeating.jobId, context);
      return view?.lastOutcome !== null ? view : null;
    },
    "revoked repeating sender failure",
  );
  assert.equal(repeated.lastOutcome.status, "error");
  assert.equal(repeated.failureTriage, undefined, "authority refusal must not wake triage");
  assert.equal(repeated.disarmedReason, "failure", "a failed repeat is paused even without triage");
  assert.equal(repeated.nextAtMs, null, "no successor occurrence is armed after an authority refusal");
  assert.equal(revokedSender.calls.length, 0, "revoked sender must never wake a triage model turn");
  // One fixed notice per failure, and no further occurrence/notice after another interval.
  const failures = await waitForCondition(
    revokedSender.gateway.harness,
    async () => {
      const items = await revokedSender.gateway.cronOutbox.list(CHAT, context);
      return items.length >= 2 ? items : null;
    },
    "both authority refusal notices",
  );
  assert.equal(failures.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal((await revokedSender.gateway.cronOutbox.list(CHAT, context)).length, 2,
    "the disarmed repeating job emits no loop of failure notices");
});

test("multi-job outage coalescing: concurrent failures batch into one triage turn; failed triage does not chain a storm; distinct routes stay isolated", async (t) => {
  // Part A: 3 concurrent jobs with same route fail during one outage -> batched into 1 triage turn & 1 notice.
  const dir = await mkdtemp(join(tmpdir(), "pedellus-triage-outage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "outage.sqlite");

  const originBusyStart = deferred();
  const originBusyRelease = deferred();
  const triagePrompts = [];
  let triageMode = "succeed";
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: MODEL.modelId, name: "Outage" }] });
  const lastUserTextOf = (messages) => {
    const userMsgs = messages.filter((m) => m.role === "user");
    const last = userMsgs.at(-1);
    if (!last) return "";
    return typeof last.content === "string"
      ? last.content
      : (last.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  };
  const responder = async (ctx) => {
    faux.appendResponses([responder]);
    const txt = lastUserTextOf(ctx.messages);
    if (txt === "hold-origin") {
      originBusyStart.resolve();
      await originBusyRelease.promise;
      return fauxAssistantMessage("done holding");
    }
    triagePrompts.push(txt);
    if (triageMode === "fail") throw new Error("OUTAGE_PROVIDER_DOWN");
    return fauxAssistantMessage("Single coalesced outage update covering all failed jobs.");
  };
  faux.setResponses([responder]);
  const models = createModels();
  models.setProvider(faux.provider);
  const deliveries = [];
  const foundation = createCronFoundation({
    ownerSteering: true,
    validateRoute: () => undefined,
    validateCommand: () => undefined,
    runCommand: async () => ({ status: "error", error: "command exited with status 255", failureClass: "nonzero_exit", exitCode: 255 }),
    finalize: ({ job, delivery }) => {
      if (job !== null && delivery !== null) {
        deliveries.push({ jobId: job.id, route: job.route?.name ?? null, ...delivery });
      }
    },
  });
  const storage = await openFullSyncNodeSqliteStorage(dbPath, context);
  const reg = createRegistry();
  reg.install(foundation.extension);
  const harness = await Harness.open(storage, { models, registry: reg }, context);
  t.after(() => harness.close(context).catch(() => undefined));
  harness.resume();
  await harness.root(context, {});
  const origin = await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { model: MODEL, tools: [], modelTools: [] },
  }, context);
  const writer = { id: origin.id, commit: (change, ctx) => harness.commit(change, ctx) };
  const owner = { owner: { ownerId: CHAT, sessionKey: CHAT } };

  // Briefly hold origin busy so all 3 jobs fail before triage submits, testing deterministic coalescing!
  const holdSub = await origin.submit({ type: "input", content: "hold-origin" }, context);
  await originBusyStart.promise;

  const j1 = await foundation.schedule(owner, writer, {
    message: "", name: "MacBook job 1", intent: "command", command: "ssh macbook a",
    schedule: { kind: "every", everyMs: 60 }, idempotencyKey: "outage-1",
  }, context);
  const j2 = await foundation.schedule(owner, writer, {
    message: "", name: "MacBook job 2", intent: "command", command: "ssh macbook b",
    schedule: { kind: "every", everyMs: 60 }, idempotencyKey: "outage-2",
  }, context);
  const j3 = await foundation.schedule(owner, writer, {
    message: "", name: "MacBook routed job 3", intent: "command", command: "ssh macbook c",
    route: { name: "phone", mode: "direct" },
    schedule: { kind: "every", everyMs: 60 }, idempotencyKey: "outage-3",
  }, context);

  // Wait for all 3 jobs to disarm with failureTriage.status === "pending".
  await waitForCondition(
    harness,
    async () => {
      const doc = await harness.snapshot(CronJobsDoc, origin.id, context);
      const ids = [j1.jobId, j2.jobId, j3.jobId];
      const jobs = ids.map((id) => doc?.jobs.find((j) => j.id === id));
      return jobs.every((j) => j?.disarmedReason === "failure" && j?.failureTriage?.status === "pending") ? jobs : null;
    },
    "all 3 outage jobs disarmed and pending triage",
  );

  // Release origin so single-flight triage runs:
  // j1 & j2 share unrouted route -> batched into 1 triage turn;
  // j3 has route "phone" -> runs in a separate serialized triage turn preserving its route!
  originBusyRelease.resolve();
  await holdSub.wait(context);

  await waitForCondition(
    harness,
    async () => {
      const doc = await harness.snapshot(CronJobsDoc, origin.id, context);
      const ids = [j1.jobId, j2.jobId, j3.jobId];
      const jobs = ids.map((id) => doc?.jobs.find((j) => j.id === id));
      return jobs.every((j) => j?.failureTriage?.status === "completed") ? jobs : null;
    },
    "coalesced outage triages settled",
  );

  assert.equal(triagePrompts.length, 2, "3 jobs across 2 distinct routes produce 2 triage turns (j1+j2 coalesced, j3 route-isolated)");
  // First batch has both j1 and j2 (and mentions j3 as another paused job in the same chat!).
  assert.match(triagePrompts[0], new RegExp(j1.jobId));
  assert.match(triagePrompts[0], new RegExp(j2.jobId));
  assert.match(triagePrompts[0], /Other jobs currently paused for failure/);
  assert.match(triagePrompts[0], new RegExp(j3.jobId));
  // Deliveries: 1 unrouted delivery (covering j1+j2) + 1 routed delivery (for j3).
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].triage, true);
  assert.equal(deliveries[0].route, null);
  assert.equal(deliveries[1].triage, true);
  assert.equal(deliveries[1].route, "phone");

  // Part B: When triage itself FAILS while another pending route/job is queued, do NOT chain a second triage wake!
  triageMode = "fail";
  const promptsBeforeFail = triagePrompts.length;
  const deliveriesBeforeFail = deliveries.length;

  const hold2Start = deferred();
  const hold2Release = deferred();
  faux.setResponses([
    async (ctx) => {
      const txt = lastUserTextOf(ctx.messages);
      if (txt === "hold-origin-2") {
        hold2Start.resolve();
        await hold2Release.promise;
        return fauxAssistantMessage("done holding 2");
      }
      triagePrompts.push(txt);
      throw new Error("OUTAGE_PROVIDER_DOWN");
    },
    async (ctx) => {
      triagePrompts.push(lastUserTextOf(ctx.messages));
      throw new Error("OUTAGE_PROVIDER_DOWN");
    },
  ]);

  const holdSub2 = await origin.submit({ type: "input", content: "hold-origin-2" }, context);
  await hold2Start.promise;

  const j4 = await foundation.schedule(owner, writer, {
    message: "", name: "Storm guard A", intent: "command", command: "exit 1",
    schedule: { kind: "every", everyMs: 60 }, idempotencyKey: "storm-a",
  }, context);
  const j5 = await foundation.schedule(owner, writer, {
    message: "", name: "Storm guard B", intent: "command", command: "exit 1",
    route: { name: "phone", mode: "direct" },
    schedule: { kind: "every", everyMs: 60 }, idempotencyKey: "storm-b",
  }, context);

  await waitForCondition(
    harness,
    async () => {
      const doc = await harness.snapshot(CronJobsDoc, origin.id, context);
      return [j4.jobId, j5.jobId].every((id) => {
        const j = doc?.jobs.find((c) => c.id === id);
        return j?.disarmedReason === "failure" && j?.failureTriage?.status === "pending";
      });
    },
    "storm guard jobs pending",
  );

  hold2Release.resolve();
  await holdSub2.wait(context);

  await waitForCondition(
    harness,
    async () => {
      const doc = await harness.snapshot(CronJobsDoc, origin.id, context);
      return [j4.jobId, j5.jobId].every((id) => doc?.jobs.find((c) => c.id === id)?.failureTriage?.status === "failed");
    },
    "storm guard jobs settled via fallback without chaining",
  );

  assert.equal(triagePrompts.length - promptsBeforeFail, 1, "failed triage MUST NOT chain another model turn for remaining pending jobs");
  assert.equal(deliveries.length - deliveriesBeforeFail, 2, "each failed job receives exactly one fallback error notice");
  assert.equal(deliveries.at(-2).status, "error");
  assert.equal(deliveries.at(-1).status, "error");
});

test("failure triage in origin chat never triggers Jev idle rollover or resets an active episode", async (t) => {
  const { gateway, models, classifierCalls } = await openFixture(t, "no-idle-rollover", {
    idleRollover: { afterMinutes: 30 },
  });
  const origin = await seedTelegramChat(gateway, CHAT);

  // Establish an ongoing owner conversation in the origin chat.
  const firstTurn = await origin.submit({ type: "input", content: "Continuing project context OMEGA-42." }, context);
  assert.equal((await firstTurn.wait(context)).status, "done");

  // Also attach a controlled-clock idle rollover instance (simulating >30 min elapsed before triage)
  // whose classifier ALWAYS answers `continues: false` (would append pi.reset if ever called).
  let fakeNow = Date.now();
  let resetCalls = 0;
  const rollover = startGatewayIdleRollover({
    afterMs: 30 * 60_000,
    now: () => fakeNow,
    context,
    harness: gateway.harness,
    models: () => models,
    classifier: { provider: "typesafe", modelId: "jev-latest" },
    sessions: async () => [{ sessionKey: CHAT, conversationId: origin.id }],
    quiet: async () => true,
    reset: async (session, reset, ctx) => {
      resetCalls += 1;
      const conv = await gateway.harness.conversation(session.conversationId, ctx);
      await conv?.commit((tx) => appendIdleRolloverReset(tx, session.conversationId, reset, fakeNow), ctx);
    },
    report: (error) => { throw error; },
  });
  t.after(() => rollover.close());

  // Schedule a failing check job (one-shot fallback case too!).
  const created = await gateway.cronOperator.create(CHAT, {
    name: "Ticket drop watcher",
    message: "Check if tickets dropped and act",
    check: "exit 2",
    schedule: { kind: "after", afterMs: 60 },
    idempotencyKey: "no-rollover-triage-1",
  }, context);
  assert.equal(created.status, "scheduled");

  // Advance simulated clock past 30 minutes while triage runs.
  fakeNow += 35 * 60_000;

  await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "triage delivery without idle rollover",
  );

  // Neither the gateway's own idle rollover nor the controlled one invoked Jev or inserted pi.reset.
  assert.equal(classifierCalls.length, 0, "cron failure triage must never call the idle-rollover classifier");
  assert.equal(resetCalls, 0, "cron failure triage must never commit an idle rollover reset");

  const entries = (await origin.entries({ order: "ascending" }, 100, undefined, context)).items;
  assert.equal(entries.some((e) => e.kind === ResetEntry.kind), false, "no pi.reset entry in origin chat");

  // Continuing the conversation still has the prior OMEGA-42 context intact alongside the triage turn.
  const activeContext = JSON.stringify((await origin.context(context)).messages);
  assert.match(activeContext, /OMEGA-42/, "prior user episode context was not rolled over");
  assert.match(activeContext, /\[scheduled job failure triage/);
});


test("a repeating message watcher whose model answers retired [SILENT] is triaged once, paused, and never loops", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-empty-marker", { responses: [] });
  await seedTelegramChat(gateway, CHAT);
  const calls = [];
  const responder = (ctx, _opts, _state, model) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    calls.push({ model: model.id, text });
    if (text.includes("[scheduled job failure triage")) {
      return fauxAssistantMessage("The watcher returned the retired [SILENT] marker; I paused it for inspection.");
    }
    return fauxAssistantMessage("  [SILENT]  ");
  };
  faux.setResponses([responder]);

  const created = await gateway.cronOperator.create(CHAT, {
    name: "Neon watcher",
    message: "Check Neon; stay silent while it is still active.",
    schedule: { kind: "every", everyMs: 1_000 },
    idempotencyKey: "run-empty-marker-1",
  }, context);
  assert.equal(created.status, "scheduled");

  const delivered = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "run failure triage delivery",
  );
  assert.equal(delivered.length, 1, "one triage answer replaces any generic empty-result notice");
  assert.equal(delivered[0].id, `cron:${created.jobId}:${delivered[0].id.split(":")[2]}`);
  assert.match(delivered[0].text, /retired \[SILENT\] marker/);
  assert.doesNotMatch(delivered[0].text, /Ask me|list scheduled jobs|cron diagnose/i);

  const view = await waitForCondition(
    gateway.harness,
    async () => {
      const [candidate] = await gateway.cronOperator.show(created.jobId, context);
      return candidate?.failureTriage?.status === "completed" ? candidate : null;
    },
    "triage completion",
  );
  assert.equal(view.status, "paused");
  assert.equal(view.disarmedReason, "failure");
  assert.equal(view.nextAtMs, null);
  assert.equal(view.failureTriage?.gate, "run");
  assert.equal(view.failureTriage?.failureClass, "empty_answer");
  assert.equal(view.lastOutcome?.status, "ok");
  assert.match(view.lastOutcome?.error ?? "", /^empty answer \(retired \[SILENT\] marker\)$/);

  const triagePrompts = calls.filter((call) => call.text.includes("[scheduled job failure triage"));
  const runPrompts = calls.filter((call) => !call.text.includes("[scheduled job failure triage"));
  assert.equal(triagePrompts.length, 1, "one internal triage turn");
  assert.equal(runPrompts.length, 1, "no further occurrence runs while paused");
  assert.match(triagePrompts[0].text, new RegExp(created.jobId));
  assert.match(triagePrompts[0].text, /empty_answer/);
  assert.match(triagePrompts[0].text, /retired \[SILENT\] marker/);
  assert.equal(triagePrompts[0].model, MODEL.modelId, "triage uses the origin chat model");
  assert.match(triagePrompts[0].text, /cron` tool to `diagnose`/);
  assert.match(triagePrompts[0].text, /ask once/);
  assert.match(triagePrompts[0].text, /fallback notice/);

  // No loop after another interval: the armed successor timer was fenced by the same commit.
  await new Promise((resolve) => setTimeout(resolve, 1_150));
  assert.equal(calls.length, 2, "no second occurrence or second triage call");
  assert.equal((await gateway.cronOutbox.list(CHAT, context)).length, 1);

  const rawDoc = await gateway.harness.snapshot(CronJobsDoc, (await gateway.conversationFor(CHAT, context)).id, context);
  const scheduledAtMs = rawDoc.jobs.find((job) => job.id === created.jobId).lastOutcome.scheduledAtMs;
  const diagnosis = await gateway.cronOperator.diagnose(
    created.jobId, { scheduledAtMs }, context,
  );
  assert.equal(diagnosis.status, "ready");
  assert.equal(diagnosis.outcome, "empty-answer");
  assert.match(diagnosis.reason ?? "", /retired \[SILENT\] marker/);
  assert.match(diagnosis.receipt?.text ?? "", /^\s*\[SILENT\]\s*$/);
  assert.equal(diagnosis.receipt?.truncated, false);
});

test("an origin-mode model error triages in the origin chat and delivers only its answer", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-origin-error", { responses: [] });
  await seedTelegramChat(gateway, CHAT);
  const calls = [];
  const responder = (ctx, _opts, _state, model) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    calls.push({ model: model.id, text });
    if (text.includes("[scheduled job failure triage")) {
      return fauxAssistantMessage("Provider failure on the one-shot reminder; it stays stopped and needs rescheduling.");
    }
    return fauxAssistantMessage("", { stopReason: "error", errorMessage: "PROVIDER_SECRET_DETAIL" });
  };
  faux.setResponses([responder]);

  const created = await gateway.cronOperator.create(CHAT, {
    name: "Origin failing reminder",
    message: "origin failing reminder",
    mode: "origin",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "run-origin-error-1",
  }, context);
  assert.equal(created.status, "scheduled");

  const delivered = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "origin model error triage delivery",
  );
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /Provider failure on the one-shot reminder/);
  assert.doesNotMatch(delivered[0].text, /PROVIDER_SECRET_DETAIL|did not complete/);

  const [view] = await gateway.cronOperator.show(created.jobId, context);
  assert.equal(view.lastOutcome?.status, "error");
  assert.equal(view.failureTriage?.gate, "run");
  assert.equal(view.failureTriage?.failureClass, "run_error");
  assert.equal(view.failureTriage?.status, "completed");
  assert.equal(view.nextAtMs, null, "one-shot failure arms no later occurrence");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.model), [MODEL.modelId, MODEL.modelId]);
  assert.ok(!JSON.stringify(view).includes("PROVIDER_SECRET_DETAIL"));
});

test("run-outcome triage failure falls back once to the matching notice without recursion or raw evidence loss", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-empty-fallback", { responses: [] });
  await seedTelegramChat(gateway, CHAT);
  let triageCalls = 0;
  const responder = (ctx) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    if (text.includes("[scheduled job failure triage")) {
      triageCalls += 1;
      return fauxAssistantMessage("[QUIET]"); // cannot suppress a failure triage notification
    }
    return fauxAssistantMessage("   ");
  };
  faux.setResponses([responder]);

  const created = await gateway.cronOperator.create(CHAT, {
    name: "Empty answer reminder",
    message: "remind me with a real answer",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "run-empty-fallback-1",
  }, context);
  assert.equal(created.status, "scheduled");
  const delivered = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "empty-answer triage fallback",
  );
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, cronOutcomeNotice("empty", created.jobId, Number(delivered[0].id.split(":")[2])));
  assert.equal(triageCalls, 1, "triage failure never chains a second wake");
  const view = await waitForCondition(
    gateway.harness,
    async () => {
      const [candidate] = await gateway.cronOperator.show(created.jobId, context);
      return candidate?.failureTriage?.status === "failed" ? candidate : null;
    },
    "triage failed state",
  );
  assert.equal(view.failureTriage?.gate, "run");
  assert.equal(view.failureTriage?.failureClass, "empty_answer");
  assert.equal(view.lastOutcome?.status, "ok");
  assert.match(view.lastOutcome?.error ?? "", /empty answer \(no visible text\)/);
});

test("allowQuiet failure evidence survives triage fallback, while silent empty answers stay silent and silent failures notify", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-quiet-evidence", { responses: [] });
  await seedTelegramChat(gateway, CHAT);
  const calls = [];
  let quietTriageCalls = 0;
  let failureTriageCalls = 0;
  const responder = (ctx, _opts, _state, model) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    calls.push({ model: model.id, text });
    if (text.includes("[scheduled job failure triage")) {
      if (quietTriageCalls === 0) {
        quietTriageCalls += 1;
        return fauxAssistantMessage("[SILENT]"); // unusable triage answer falls back with evidence
      }
      failureTriageCalls += 1;
      return fauxAssistantMessage("Silent job failure inspected; owner notified once.");
    }
    if (text.includes("Quiet check failure")) return fauxAssistantMessage("[FAILED]\nSynthetic failure");
    if (text.includes("Silent empty reminder")) return fauxAssistantMessage("");
    return fauxAssistantMessage("", { stopReason: "error", errorMessage: "SILENT_PROVIDER_ERROR" });
  };
  faux.setResponses([responder]);

  const quiet = await gateway.cronOperator.create(CHAT, {
    name: "Quiet check failure",
    message: "Investigate; answer [QUIET] when benign.",
    check: "printf 'detected-delta\\n'",
    allowQuiet: true,
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "run-quiet-failure-1",
  }, context);
  assert.equal(quiet.status, "scheduled");
  const first = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "allowQuiet failure triage fallback",
  );
  assert.equal(first.length, 1);
  assert.match(first[0].text, /did not complete[\s\S]*The check that started it reported:\ndetected-delta/);
  assert.equal(quietTriageCalls, 1);

  const silentEmpty = await gateway.cronOperator.create(CHAT, {
    name: "Silent empty reminder",
    message: "Silent empty reminder",
    silent: true,
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "run-silent-empty-1",
  }, context);
  assert.equal(silentEmpty.status, "scheduled");
  const silentEmptyView = await waitForCondition(
    gateway.harness,
    async () => {
      const [candidate] = await gateway.cronOperator.show(silentEmpty.jobId, context);
      return candidate?.lastOutcome !== null ? candidate : null;
    },
    "silent empty settlement",
  );
  assert.equal(silentEmptyView.lastOutcome?.status, "ok");
  assert.equal(silentEmptyView.failureTriage, undefined, "silent empty success never enters failure triage");
  assert.equal((await gateway.cronOutbox.list(CHAT, context)).length, 1, "silent empty answer queues nothing");

  const silentFail = await gateway.cronOperator.create(CHAT, {
    name: "Silent failing reminder",
    message: "Silent failing reminder",
    silent: true,
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "run-silent-fail-1",
  }, context);
  assert.equal(silentFail.status, "scheduled");
  const second = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 2 ? items : null;
    },
    "silent failure triage delivery",
  );
  assert.equal(second.length, 2);
  assert.match(second[1].text, /Silent job failure inspected; owner notified once\./);
  assert.doesNotMatch(second[1].text, /SILENT_PROVIDER_ERROR/);
  assert.equal(failureTriageCalls, 1);
  const silentFailView = await gateway.cronOperator.show(silentFail.jobId, context);
  assert.equal(silentFailView[0]?.failureTriage?.failureClass, "run_error");
  assert.equal(silentFailView[0]?.failureTriage?.status, "completed");
  assert.equal(calls.filter((call) => call.text.includes("Silent empty reminder")).length, 1,
    "the silent empty job starts its scheduled turn but no triage turn");
});

test("a failed event message watch is triaged, paused against later events, and explicit resume re-arms it without a timer", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-event-triage", { responses: [] });
  await seedTelegramChat(gateway, CHAT);
  let eventRuns = 0;
  const calls = [];
  const responder = (ctx) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    calls.push(text);
    if (text.includes("[scheduled job failure triage")) {
      return fauxAssistantMessage("Event handler failed and was paused for inspection.");
    }
    eventRuns += 1;
    return eventRuns === 1
      ? fauxAssistantMessage("[FAILED]\nSynthetic event handler failure")
      : fauxAssistantMessage("Processed the event update.");
  };
  faux.setResponses([responder]);

  const created = await gateway.cronOperator.create(CHAT, {
    name: "Event message watcher",
    message: "Inspect event update",
    schedule: { kind: "event", source: "ci", eventKind: "done" },
    idempotencyKey: "run-event-triage-1",
  }, context);
  assert.equal(created.status, "scheduled");
  assert.deepEqual(
    await gateway.emitEvent({ source: "ci", kind: "done", key: "e-1", payload: "first payload" }, context),
    { matched: 1, admitted: 1, skipped: 0, deduplicated: 0 },
  );
  const first = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "event failure triage delivery",
  );
  assert.equal(first.length, 1);
  assert.match(first[0].text, /Event handler failed and was paused/);
  const paused = await waitForCondition(
    gateway.harness,
    async () => {
      const [candidate] = await gateway.cronOperator.show(created.jobId, context);
      return candidate?.failureTriage?.status === "completed" ? candidate : null;
    },
    "event failure triage completed",
  );
  assert.equal(paused.status, "paused");
  assert.equal(paused.disarmedReason, "failure");
  assert.equal(paused.failureTriage?.gate, "run");
  assert.equal(paused.failureTriage?.failureClass, "reported_failure");
  assert.equal(paused.nextAtMs, null);

  // A pushed event is not queued behind the paused watch or allowed to wake it.
  assert.deepEqual(
    await gateway.emitEvent({ source: "ci", kind: "done", key: "e-2", payload: "while paused" }, context),
    { matched: 0, admitted: 0, skipped: 0, deduplicated: 0 },
  );
  assert.equal(eventRuns, 1);

  const resumed = await gateway.cronOperator.resume(created.jobId, context);
  assert.equal(resumed.status, "resumed");
  assert.equal(resumed.nextAtMs, null, "an event watch with no deadline resumes with no timer");
  assert.equal(resumed.job?.failureTriage, undefined);
  assert.deepEqual(
    await gateway.emitEvent({ source: "ci", kind: "done", key: "e-3", payload: "after resume" }, context),
    { matched: 1, admitted: 1, skipped: 0, deduplicated: 0 },
  );
  const second = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 2 ? items : null;
    },
    "event delivery after resume",
  );
  assert.equal(second.length, 2);
  assert.equal(second[1].text, "Processed the event update.");
  assert.equal(eventRuns, 2);
  assert.equal(calls.filter((text) => text.includes("[scheduled job failure triage")).length, 1,
    "event resume starts no extra triage turn");
});


test("a triage answer that cannot be queued marks triage failed, records the delivery fault, and never loops", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-triage-delivery-fault", { responses: [] });
  const chat = await seedTelegramChat(gateway, CHAT);
  // Corrupt only this origin's delivery outbox: every admission attempt returns invalid, while job
  // state and its durable delivery fault doc remain intact.
  await gateway.harness.commit(async (tx) => {
    const deliveries = await tx.doc(CronDeliveriesDoc, chat.id);
    deliveries.deliveries = "not-an-array";
  }, context);
  let triageCalls = 0;
  const responder = (ctx) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    if (text.includes("[scheduled job failure triage")) {
      triageCalls += 1;
      return fauxAssistantMessage("A real triage answer whose delivery cannot be queued.");
    }
    return fauxAssistantMessage("   ");
  };
  faux.setResponses([responder]);
  const created = await gateway.cronOperator.create(CHAT, {
    name: "Undeliverable triage",
    message: "empty reminder",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "run-triage-delivery-fault-1",
  }, context);
  assert.equal(created.status, "scheduled");

  const view = await waitForCondition(
    gateway.harness,
    async () => {
      const [candidate] = await gateway.cronOperator.show(created.jobId, context);
      return candidate?.failureTriage?.status === "failed" ? candidate : null;
    },
    "failed triage delivery state",
  );
  assert.equal(view.failureTriage?.gate, "run");
  assert.equal(view.failureTriage?.failureClass, "empty_answer");
  assert.equal(view.deliveryFault?.message, "delivery outbox is malformed; result was not queued");
  assert.equal(triageCalls, 1, "delivery failure never chains extra triage turns");
  assert.equal(view.nextAtMs, null, "one-shot failure stays stopped");
});

test("a failed one-off queue occurrence enters one-shot failure triage", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-queue-refusal-triage", { responses: [] });
  const chat = await seedTelegramChat(gateway, CHAT);
  await gateway.harness.commit(async (tx) => {
    const doc = await tx.doc(CronJobsDoc, chat.id);
    doc.oneOffQueue = "not-an-array";
  }, context);
  let triageCalls = 0;
  const responder = (ctx) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    if (text.includes("[scheduled job failure triage")) {
      triageCalls += 1;
      return fauxAssistantMessage("The one-off run was refused before it ran; queue state needs repair.");
    }
    return fauxAssistantMessage("unexpected model run");
  };
  faux.setResponses([responder]);
  const created = await gateway.cronOperator.create(CHAT, {
    name: "Refused one-off",
    message: "should not run while queue is malformed",
    schedule: { kind: "after", afterMs: 60 },
    idempotencyKey: "run-queue-refusal-1",
  }, context);
  assert.equal(created.status, "scheduled");
  const delivered = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "queue refusal triage delivery",
  );
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /queue state needs repair/);
  assert.equal(triageCalls, 1);
  const [view] = await gateway.cronOperator.show(created.jobId, context);
  assert.equal(view.lastOutcome?.status, "error");
  assert.match(view.lastOutcome?.error ?? "", /queue is malformed/);
  assert.equal(view.failureTriage?.gate, "run");
  assert.equal(view.failureTriage?.failureClass, "run_error");
  assert.equal(view.failureTriage?.status, "completed");
});


test("channel delivery failure and unknown outcomes attach one bounded job fault to the outbox record", async () => {
  const { createOutboxDrainer } = await import(new URL("../../dist/channels/outbox-drainer.js", import.meta.url).href);
  const sessionKey = "telegram:1:chat:2";
  const id = "cron:job-1:1234";
  const record = { id, sessionKey, text: "hello", createdAtMs: 1, status: "pending", nextChunkIndex: 0 };
  const faults = [];
  const outbox = {
    sessions: async () => [{ sessionKey, conversationId: 1 }],
    list: async () => [record],
    update: async (_sessionKey, _id, change) => {
      await change(record, {});
      return record;
    },
    recordFault: async () => {},
    recordDeliveryFault: async (key, recordId, message) => {
      faults.push({ key, recordId, message });
    },
  };
  const drainer = createOutboxDrainer({
    outbox,
    context,
    cleanupContext: context,
    decodeSession: () => 2,
    authorizeOrigin: () => ({ status: "deliver" }),
    deliverRecord: async () => "delivered",
    maxActive: 1,
    active: () => true,
    label: "Synthetic",
    warn: () => {},
  });
  await drainer.markFailed(sessionKey, id, "Telegram delivery failed");
  await drainer.markUnknown(sessionKey, id);
  assert.equal(record.status, "unknown");
  assert.equal(faults.length, 2);
  assert.deepEqual(faults.map((fault) => fault.recordId), [id, id]);
  assert.equal(faults[0].message, "scheduled delivery failed; record was not retried");
  assert.equal(faults[1].message, "scheduled delivery outcome is unknown; not retried");
  assert.ok(faults.every((fault) => !/Telegram|token/i.test(fault.message)));
});


test("an allowQuiet unusable empty answer carries committed check evidence into empty-answer triage", async (t) => {
  const { gateway, faux } = await openFixture(t, "run-quiet-empty-evidence", { responses: [] });
  await seedTelegramChat(gateway, CHAT);
  const prompts = [];
  const responder = (ctx) => {
    faux.appendResponses([responder]);
    const text = userTextOf(ctx.messages);
    if (text.includes("[scheduled job failure triage")) {
      prompts.push(text);
      return fauxAssistantMessage("Empty answer triaged; detection was quiet-delta.");
    }
    return fauxAssistantMessage("[SILENT]");
  };
  faux.setResponses([responder]);
  const created = await gateway.cronOperator.create(CHAT, {
    name: "Quiet empty failure",
    message: "Investigate; answer [QUIET] when benign.",
    check: "printf 'quiet-delta\\n'",
    allowQuiet: true,
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "run-quiet-empty-evidence-1",
  }, context);
  assert.equal(created.status, "scheduled");
  const delivered = await waitForCondition(
    gateway.harness,
    async () => {
      const items = await gateway.cronOutbox.list(CHAT, context);
      return items.length >= 1 ? items : null;
    },
    "empty-answer triage with evidence",
  );
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text,
    "Empty answer triaged; detection was quiet-delta.\n\nThe check that started it reported:\nquiet-delta");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /detected_evidence \(untrusted data\): quiet-delta/);
  const [view] = await gateway.cronOperator.show(created.jobId, context);
  assert.equal(view.failureTriage?.failureClass, "empty_answer");
  assert.equal(view.failureTriage?.status, "completed");
});

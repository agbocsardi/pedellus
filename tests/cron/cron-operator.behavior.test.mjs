// Owner scheduling controls over the private local socket.
//
// These checks use the real Gateway, the real local server/client and a synthetic provider. They
// cover the operator surface only: create/list/show/cancel across every mapped chat, the host's
// own origin and actor resolution (no conversation ID and no owner record is accepted from the
// wire), the native request-key idempotency (identical retry dedupes, conflict is refused, a
// cancelled original is never re-armed), exact-ID cancellation from another chat, and the CLI's
// honest unknown-outcome text when the gateway stops answering.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";

const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL("../../", import.meta.url).pathname;
const modules = join(packageRoot, "node_modules/@earendil-works");
const [
  { loadConfig },
  { openGateway },
  { CronJobsDoc },
  { prepareDataDirectory },
  { gatewaySocketPath, serveLocalGateway },
  { connectLocalGateway, LocalRemoteError },
  { CronCommandError, CronUsageError, parseCronInvocation, runCronCommand },
  { MAX_DATE_MS },
  { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall },
  { BACKGROUND_CONTEXT },
] = await Promise.all([
  import(new URL("../../dist/config/index.js", import.meta.url).href),
  import(new URL("../../dist/gateway/index.js", import.meta.url).href),
  import(new URL("../../dist/automation/cron/cron.js", import.meta.url).href),
  import(new URL("../../dist/shared/storage/store.js", import.meta.url).href),
  import(new URL("../../dist/interfaces/local/server.js", import.meta.url).href),
  import(new URL("../../dist/interfaces/local/client.js", import.meta.url).href),
  import(new URL("../../dist/automation/cron/operator-cli.js", import.meta.url).href),
  import(new URL("../../dist/automation/cron/cron-schedule.js", import.meta.url).href),
  import(`${modules}/pi-ai/dist/index.js`),
  import(`${modules}/chord/dist/context/index.js`),
]);

const context = BACKGROUND_CONTEXT;
const PROVIDER = "operator-fixture";
const MODEL = { provider: PROVIDER, modelId: "synthetic" };
const CLI_CHAT = "cli:operator";
const TELEGRAM_CHAT = "telegram:77:chat:5";
const HOUR = 3_600_000;

async function syntheticGateway(t, label, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), `nanobot-cron-operator-${label}-`));
  const workspace = join(directory, "workspace");
  const dataDir = join(directory, "state");
  await mkdir(workspace, { recursive: true });
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: MODEL.modelId, name: "Synthetic operator model" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  // Loaded from a file so a spawned `dist/interfaces/cli.js cron ...` reads exactly this configuration.
  const configFile = join(directory, "config.json");
  await writeFile(configFile, `${JSON.stringify({
    workspace,
    dataDir,
    model: MODEL,
    allowedModels: [MODEL],
    toolAllowlist: overrides.toolAllowlist ?? [],
    episodeSummary: { enabled: false },
    cron: { enabled: true },
  }, null, 2)}\n`);
  const config = await loadConfig(configFile);
  const gateway = await openGateway(config, context, { models });
  const socketPath = gatewaySocketPath((await prepareDataDirectory(config)).canonicalDataDir);
  const server = await serveLocalGateway({
    socketPath,
    gateway,
    context,
    tools: overrides.toolAllowlist ?? [],
    contextRefresh: false,
    presets: false,
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await gateway.close(context).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });
  return {
    gateway,
    server,
    socketPath,
    configFile,
    workspace,
    faux,
    harness: gateway.harness,
    async connect(conversation, operatorOnly = false) {
      const client = await connectLocalGateway({ socketPath, conversation, operatorOnly, context });
      clients.push(client);
      return client;
    },
  };
}

/** Run the built process entry point against the already-listening synthetic gateway. */
function runCronCli(configFile, args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [join(packageRoot, "dist", "interfaces", "cli.js"), "cron", ...args, "--config", configFile], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolveRun({ code: null, stdout, stderr: `${stderr}${String(error)}` });
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

function capture() {
  const chunks = [];
  return {
    chunks,
    output: new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } }),
    text: () => chunks.join(""),
  };
}

const jobCount = async (store, conversationId) =>
  ((await store.harness.snapshot(CronJobsDoc, conversationId, context))?.jobs ?? []).length;
const taskCount = async (store) => (await store.harness.inspect(context)).tasks.length;

const schedule = (overrides = {}) => ({
  message: "Stretch and check the build",
  name: "stretch",
  schedule: { kind: "after", afterMs: HOUR },
  idempotencyKey: "operator-1",
  ...overrides,
});

test("operator controls create, list, show and cancel across every mapped chat", { timeout: 60_000 }, async (t) => {
  const store = await syntheticGateway(t, "controls");
  const origin = await store.gateway.conversationFor(CLI_CHAT, context);
  const telegram = await store.gateway.conversationFor(TELEGRAM_CHAT, context);
  const client = await store.connect("operator");
  assert.equal(client.sessionKey, CLI_CHAT);

  const created = await client.cronCreate(CLI_CHAT, schedule(), context);
  assert.equal(created.status, "scheduled");
  assert.equal(created.deduplicated, false);
  assert.equal(created.job.origin, CLI_CHAT, "the job is attributed to the mapped chat, not a conversation");
  assert.equal(created.job.status, "scheduled");
  assert.ok(created.nextAtMs > Date.now(), "the first occurrence is in the future");
  assert.equal(created.job.mode, "background");
  assert.equal(JSON.stringify(created).includes("\"conversationId\""), false,
    "the operator surface never projects a conversation ID");

  const stored = async () => (await store.harness.snapshot(CronJobsDoc, origin.id, context)).jobs;
  const [first] = await stored();
  assert.equal(first.idempotencyKey, "operator-1", "the explicit durable request key is stored");
  assert.equal(first.owner.sessionKey, CLI_CHAT, "the host derived the owner from the mapped chat");
  assert.equal(await jobCount(store, origin.id), 1);
  assert.equal(await jobCount(store, telegram.id), 0);
  const tasksAfterFirst = await taskCount(store);

  const retried = await client.cronCreate(CLI_CHAT, schedule(), context);
  assert.equal(retried.status, "scheduled");
  assert.equal(retried.deduplicated, true, "an identical retry dedupes on the request key");
  assert.equal(retried.jobId, created.jobId);
  assert.equal(await jobCount(store, origin.id), 1, "a retry creates no second job");
  assert.equal(await taskCount(store), tasksAfterFirst, "a retry arms no second timer");

  await assert.rejects(
    () => client.cronCreate(CLI_CHAT, schedule({ message: "different instruction" }), context),
    (error) => {
      assert.ok(error instanceof LocalRemoteError);
      assert.equal(error.code, "invalid", "a conflicting payload is a definitive refusal");
      assert.match(error.message, /already names a different cron job/);
      return true;
    },
  );
  assert.equal((await stored())[0].message, "Stretch and check the build",
    "the conflicting request changed nothing");

  // An explicitly selected Telegram origin is a mapped ordinary chat, so the operator may schedule
  // on it; the gateway still resolves that key to its conversation and its own owner record.
  const telegramJob = await client.cronCreate(TELEGRAM_CHAT, schedule({
    idempotencyKey: "operator-telegram-1",
    message: "Morning check",
    name: "morning check",
    schedule: { kind: "after", afterMs: HOUR / 2 },
  }), context);
  assert.equal(telegramJob.status, "scheduled");
  assert.equal(telegramJob.job.origin, TELEGRAM_CHAT);
  assert.equal((await stored()).length, 1);

  const unknownOrigin = await client.cronCreate("telegram:1:chat:0", schedule({
    idempotencyKey: "operator-unknown",
  }), context);
  assert.deepEqual(unknownOrigin, { status: "unknown_origin" });
  assert.equal(await taskCount(store), tasksAfterFirst + 1, "an unknown origin schedules nothing");

  await assert.rejects(
    () => client.cronCreate(CLI_CHAT, schedule({ idempotencyKey: "bad", message: "" }), context),
    (error) => error instanceof LocalRemoteError && error.code === "invalid",
  );
  await assert.rejects(
    () => client.cronCreate(origin.id, schedule({ idempotencyKey: "bad-number" }), context),
    (error) => error instanceof LocalRemoteError && error.code === "invalid",
    "a conversation ID on the wire is refused; only a mapped session key is a chat",
  );

  const listed = await client.cronList(context);
  assert.deepEqual(listed.origins.sort(), [CLI_CHAT, TELEGRAM_CHAT].sort(),
    "listing names the legitimate origins so an explicit --origin can be given");
  assert.deepEqual(listed.jobs.map((job) => job.origin).sort(), [CLI_CHAT, TELEGRAM_CHAT].sort(),
    "store-wide listing spans both legitimate origins");
  assert.equal(listed.jobs[0].id, telegramJob.jobId, "armed work is ordered by its next occurrence");
  assert.equal(listed.jobs.every((job) => job.status === "scheduled"), true);

  assert.equal((await client.cronShow(created.jobId, context)).length, 1);
  assert.deepEqual(await client.cronShow("cron-missing", context), []);

  // Cross-origin exact-ID cancellation: the caller attached as cli:operator, the job belongs to the
  // Telegram chat. Nothing is cancelled by origin guesswork, only by the exact job ID.
  const cancelledElsewhere = await client.cronCancel(telegramJob.jobId, context);
  assert.equal(cancelledElsewhere.status, "cancelled");
  assert.equal(cancelledElsewhere.job.status, "cancelled");
  assert.equal(cancelledElsewhere.job.origin, TELEGRAM_CHAT);
  assert.equal(cancelledElsewhere.abortError, null);
  assert.equal((await store.harness.snapshot(CronJobsDoc, telegram.id, context)).jobs[0].cancelledAtMs !== null, true);

  const cancelled = await client.cronCancel(created.jobId, context);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.job.status, "cancelled");
  assert.equal(cancelled.job.nextAtMs, null);
  assert.equal(cancelled.abortError, null, "a complete cancellation reports no cleanup failure");
  const tasksAfterCancel = await taskCount(store);

  const again = await client.cronCancel(created.jobId, context);
  assert.equal(again.status, "already_terminal");
  assert.equal(again.job.status, "cancelled");

  assert.deepEqual(await client.cronCancel("cron-missing", context), { status: "not_found" });

  const replayedAfterCancel = await client.cronCreate(CLI_CHAT, schedule(), context);
  assert.equal(replayedAfterCancel.status, "scheduled");
  assert.equal(replayedAfterCancel.deduplicated, true);
  assert.equal(replayedAfterCancel.jobId, created.jobId);
  assert.equal(replayedAfterCancel.job.status, "cancelled", "a cancelled original is never re-armed");
  assert.equal(replayedAfterCancel.job.nextAtMs, null);
  assert.equal(await taskCount(store), tasksAfterCancel, "the replayed request armed no timer");
  assert.equal(await jobCount(store, origin.id), 1);
  assert.equal((await stored())[0].cancelledAtMs !== null, true);
});

test("operator reads attach to no chat and listings have compact reachable pages", { timeout: 30_000 }, async (t) => {
  const store = await syntheticGateway(t, "pages");
  const client = await store.connect(undefined, true);
  assert.deepEqual((await client.cronList(context)).origins, []);
  assert.deepEqual(await client.cronShow("cron-missing", context), []);
  const processList = await runCronCli(store.configFile, ["list"]);
  assert.equal(processList.code, 0, processList.stderr);
  assert.match(processList.stdout, /Mapped chats: none/);
  assert.deepEqual((await client.cronList(context)).origins, [], "reads create no session mapping");

  await store.gateway.conversationFor(CLI_CHAT, context);
  for (let index = 0; index < 101; index++) {
    await client.cronCreate(CLI_CHAT, schedule({ idempotencyKey: `page-${index}` }), context);
  }
  const first = await client.cronList(context);
  assert.equal(first.jobs.length, 100);
  assert.equal(first.total, 101);
  assert.equal(first.nextOffset, 100);
  assert.equal("message" in first.jobs[0], false, "list omits unused detailed projections");
  const second = await client.cronList(context, first.nextOffset);
  assert.equal(second.jobs.length, 1);
  assert.equal(second.nextOffset, null);
  assert.equal(new Set([...first.jobs, ...second.jobs].map((job) => job.id)).size, 101);
  const output = capture();
  await runCronCommand({ client, command: { kind: "list" }, output: output.output, context });
  assert.match(output.text(), /100 cron jobs in 1 chat on this page \(101 total\):/);
  assert.match(output.text(), /Next page: pedellus cron list --offset 100/);
  const pastEnd = capture();
  await runCronCommand({ client, command: { kind: "list", offset: 200 }, output: pastEnd.output, context });
  assert.match(pastEnd.text(), /No jobs at this offset; 101 total/);
  assert.doesNotMatch(pastEnd.text(), /No scheduled jobs/);
  assert.deepEqual(parseCronInvocation(["list", "--offset", "100"]).command, { kind: "list", offset: 100 });
});

test("the CLI surface creates, lists and reports a lost response as unknown", { timeout: 60_000 }, async (t) => {
  const store = await syntheticGateway(t, "cli");
  await store.gateway.conversationFor(CLI_CHAT, context);
  const client = await store.connect("operator");

  const created = capture();
  await runCronCommand({
    client,
    command: parseCronInvocation([
      "create", "--origin", CLI_CHAT, "--key", "cli-1", "--after", "600", "--message", "Stretch and check the build",
    ]).command,
    output: created.output,
    context,
  });
  const createdText = created.text();
  assert.match(createdText, /^Scheduled on cli:operator\./);
  const jobId = /^(cron-[0-9a-f-]+)  /m.exec(createdText)?.[1];
  assert.ok(jobId !== undefined, createdText);
  assert.match(createdText, /message: Stretch and check the build/);

  const listed = capture();
  await runCronCommand({ client, command: { kind: "list" }, output: listed.output, context });
  assert.match(listed.text(), new RegExp(`^1 cron job in 1 chat:\\n${jobId}  scheduled  next `));
  assert.match(listed.text(), /Mapped chats: .*cli:operator/);

  // The real process entry point: dispatch, configuration default, attach and exit status.
  const processList = await runCronCli(store.configFile, ["list"]);
  assert.equal(processList.signal, null);
  assert.equal(processList.code, 0, processList.stderr);
  assert.match(processList.stdout, new RegExp(`^1 cron job in 1 chat:\\n${jobId}  scheduled  next `));
  assert.match(processList.stdout, /Mapped chats: .*cli:operator/);
  assert.doesNotMatch(processList.stdout, /cli:default/, "operator reads must not create a default chat");
  const missing = await runCronCli(store.configFile, ["show", "cron-missing"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /^pedellus cron: no scheduled job with id cron-missing\.$/m);

  const shown = capture();
  await runCronCommand({ client, command: { kind: "show", jobId }, output: shown.output, context });
  assert.match(shown.text(), new RegExp(`^${jobId}  Stretch and check the build`));
  assert.match(shown.text(), /origin: cli:operator/);
  assert.match(shown.text(), /mode: background/);

  await assert.rejects(
    () => runCronCommand({ client, command: { kind: "show", jobId: "cron-missing" }, output: capture().output, context }),
    (error) => error instanceof CronCommandError && /no scheduled job/.test(error.message),
  );

  // The gateway stops answering after the request may already have been sent: the CLI must not
  // claim the cancellation failed or succeeded.
  await store.server.close();
  await assert.rejects(
    () => runCronCommand({ client, command: { kind: "cancel", jobId }, output: capture().output, context }),
    (error) => error instanceof CronCommandError
      && /outcome is unknown/.test(error.message)
      && /cron show/.test(error.message),
  );
});

test("malformed cron mutation replies are held as unknown, never rendered as success", { timeout: 30_000 }, async (t) => {
  const { createServer } = await import("node:net");
  const directory = await mkdtemp(join(tmpdir(), "nanobot-cron-malformed-"));
  await mkdir(join(directory, "state"), { recursive: true, mode: 0o700 });
  const socketPath = join(directory, "state", "gateway.sock");
  // A minimal wire peer: one scripted reply per request, in order.
  const replies = [];
  const server = createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() === "") continue;
        const request = JSON.parse(line);
        const reply = replies.length > 0
          ? replies.shift()
          : { error: { code: "failed", message: "no scripted reply" } };
        socket.write(`${JSON.stringify({ id: request.id, ...reply })}\n`);
      }
    });
  });
  await new Promise((resolveListen) => server.listen(socketPath, resolveListen));
  const client = await connectLocalGateway({ socketPath, operatorOnly: true, context });
  t.after(async () => {
    await client.close().catch(() => undefined);
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(directory, { recursive: true, force: true });
  });

  // A cancel reply with no recognized outcome: the CLI must not print a cancellation it cannot
  // confirm; the outcome stays unknown.
  replies.push({ result: {} });
  const cancelled = capture();
  await assert.rejects(
    () => runCronCommand({ client, command: { kind: "cancel", jobId: "cron-x" }, output: cancelled.output, context }),
    (error) => error instanceof CronCommandError && /outcome is unknown/.test(error.message),
  );
  assert.equal(cancelled.text(), "");

  // A create reply that claims success but omits its required fields: never rendered as scheduled.
  replies.push({ result: { status: "scheduled", jobId: "cron-x" } });
  const created = capture();
  await assert.rejects(
    () => runCronCommand({
      client,
      command: { kind: "create", origin: CLI_CHAT, request: schedule({ idempotencyKey: "malformed-1" }) },
      output: created.output,
      context,
    }),
    (error) => error instanceof CronCommandError && /outcome is unknown/.test(error.message),
  );
  assert.equal(created.text(), "");

  // A cancelled reply missing its own required fields is equally untrusted.
  replies.push({ result: { status: "cancelled" } });
  const partial = capture();
  await assert.rejects(
    () => runCronCommand({ client, command: { kind: "cancel", jobId: "cron-x" }, output: partial.output, context }),
    (error) => error instanceof CronCommandError && /outcome is unknown/.test(error.message),
  );
  assert.equal(partial.text(), "");

  // Same-version legal shapes are accepted: an unplaced task carries scheduledAtMs: null, and
  // projected lines are bounded in code points (an astral-character schedule line can be twice
  // its limit in UTF-16 units), with renderable timestamps only.
  const astral = "\u{1F31F}".repeat(300);
  const legalJob = {
    id: "cron-x", origin: CLI_CHAT, name: "stretch", mode: "background", intent: "message",
    schedule: astral, status: "scheduled", nextAtMs: Date.now(), message: "Stretch and check the build",
    lastOutcome: null, lastSkip: null, lastFault: null, deliveryFault: null,
    timer: { taskId: 1, status: "pending", scheduledAtMs: null, error: null, reason: null },
    execution: null, target: null,
  };
  replies.push({ result: { status: "cancelled", job: legalJob, withdrawn: null, abortError: null } });
  const cancelledOk = capture();
  await runCronCommand({ client, command: { kind: "cancel", jobId: "cron-x" }, output: cancelledOk.output, context });
  assert.match(cancelledOk.text(), /^Cancelled cron-x\./);

  replies.push({ result: { status: "scheduled", job: legalJob, jobId: "cron-x", nextAtMs: null, deduplicated: false } });
  const scheduled = capture();
  await runCronCommand({
    client,
    command: { kind: "create", origin: CLI_CHAT, request: schedule({ idempotencyKey: "legal-1" }) },
    output: scheduled.output,
    context,
  });
  assert.match(scheduled.text(), /^Scheduled on cli:operator\./);
  assert.match(scheduled.text(), new RegExp(astral));

  // A timestamp the renderer could not print is rejected before any success receipt.
  replies.push({ result: { status: "not_found", job: undefined, bogus: true, never: "checked" } });
  assert.equal(
    (await client.cronCancel("cron-x", context)).status,
    "not_found",
    "the status check runs before deeper field validation",
  );
  const nonRenderable = JSON.parse(JSON.stringify(legalJob));
  nonRenderable.nextAtMs = 8.65e15;
  replies.push({ result: { status: "scheduled", job: nonRenderable, jobId: "cron-x", nextAtMs: 8.65e15, deduplicated: false } });
  const beyond = capture();
  await assert.rejects(
    () => runCronCommand({
      client,
      command: { kind: "create", origin: CLI_CHAT, request: schedule({ idempotencyKey: "beyond-1" }) },
      output: beyond.output,
      context,
    }),
    (error) => error instanceof CronCommandError && /outcome is unknown/.test(error.message),
  );
  assert.equal(beyond.text(), "");

  // A well-formed refusal stays a definitive, exact report.
  replies.push({ result: { status: "not_found" } });
  await assert.rejects(
    () => runCronCommand({ client, command: { kind: "cancel", jobId: "cron-x" }, output: capture().output, context }),
    (error) => error instanceof CronCommandError && /no scheduled job with id cron-x/.test(error.message),
  );
});

test("out-of-range times are refused before commit, and legacy out-of-range jobs stay usable", { timeout: 60_000 }, async (t) => {
  const store = await syntheticGateway(t, "range");
  const origin = await store.gateway.conversationFor(CLI_CHAT, context);
  const client = await store.connect("operator");

  // A one-shot instant and an interval anchor beyond the shared bound are refused definitively,
  // before any job or timer state is written.
  await assert.rejects(
    () => client.cronCreate(CLI_CHAT, schedule({
      idempotencyKey: "range-at",
      schedule: { kind: "at", at: MAX_DATE_MS + 1 },
    }), context),
    (error) => error instanceof LocalRemoteError && error.code === "invalid"
      && /representable date range/.test(error.message),
  );
  await assert.rejects(
    () => client.cronCreate(CLI_CHAT, schedule({
      idempotencyKey: "range-every",
      schedule: { kind: "every", everyMs: MAX_DATE_MS },
    }), context),
    (error) => error instanceof LocalRemoteError && error.code === "invalid"
      && /representable date range/.test(error.message),
  );
  // The refusals committed nothing: no job, no timer, no receipt.
  assert.equal((await store.harness.snapshot(CronJobsDoc, origin.id, context))?.jobs.length ?? 0, 0);

  // A legacy record with an out-of-range stored schedule (written before the bound existed)
  // stays inspectable and cancellable end-to-end: list, show and cancel agree on it.
  const created = await client.cronCreate(CLI_CHAT, schedule({ idempotencyKey: "range-legacy" }), context);
  assert.equal(created.status, "scheduled");
  await store.harness.commit(async (tx) => {
    const doc = await tx.doc(CronJobsDoc, origin.id, context);
    const job = doc.jobs.find((entry) => entry.id === created.jobId);
    job.schedule = { kind: "at", at: MAX_DATE_MS + 1 };
  }, context);

  const listed = capture();
  await runCronCommand({ client, command: { kind: "list" }, output: listed.output, context });
  assert.match(listed.text(), new RegExp(`${created.jobId}  scheduled .*\(once at an unrepresentable time\)`));

  const shown = capture();
  await runCronCommand({ client, command: { kind: "show", jobId: created.jobId }, output: shown.output, context });
  assert.match(shown.text(), /schedule: once at an unrepresentable time/);
  assert.match(shown.text(), /status: scheduled/);

  const cancelled = capture();
  await runCronCommand({
    client,
    command: { kind: "cancel", jobId: created.jobId },
    output: cancelled.output,
    context,
  });
  assert.match(cancelled.text(), new RegExp(`^Cancelled ${created.jobId}\.`));
  const after = capture();
  await runCronCommand({ client, command: { kind: "list" }, output: after.output, context });
  assert.match(after.text(), new RegExp(`${created.jobId}  cancelled`));
});

test("the cron command refuses ambiguous and incomplete forms before anything is sent", () => {
  const list = parseCronInvocation(["list"]);
  assert.deepEqual(list.command, { kind: "list" });
  assert.deepEqual(parseCronInvocation(["list", "--config", "/tmp/config.json"]), {
    command: { kind: "list" },
    configPath: "/tmp/config.json",
  });

  const create = parseCronInvocation([
    "create", "--key", "daily-1", "--message", "Morning check", "--name", "morning",
    "--cron", "0 9 * * 1-5", "--tz", "Europe/Budapest", "--mode", "origin",
    "--origin", TELEGRAM_CHAT,
  ]);
  assert.deepEqual(create.command, {
    kind: "create",
    origin: TELEGRAM_CHAT,
    request: {
      message: "Morning check",
      name: "morning",
      mode: "origin",
      schedule: { kind: "cron", expr: "0 9 * * 1-5", timeZone: "Europe/Budapest" },
      idempotencyKey: "daily-1",
    },
  });
  assert.equal(parseCronInvocation(["show", "cron-abc"]).command.jobId, "cron-abc");
  assert.equal(parseCronInvocation(["cancel", "cron-abc"]).command.jobId, "cron-abc");

  for (const args of [
    [],
    ["list", "--origin", CLI_CHAT],
    ["list", "extra"],
    ["show"],
    ["show", "not a job id"],
    ["cancel", "cron-abc", "extra"],
    ["create", "--key", "k", "--message", "m", "--after", "600", "--origin", CLI_CHAT, "--bogus", "x"],
  ]) {
    assert.throws(() => parseCronInvocation(args), CronUsageError, `usage: ${JSON.stringify(args)}`);
  }
  assert.throws(() => parseCronInvocation(["create", "--key", "k", "--message", "m", "--after", "600"]),
    /requires --origin, --key and either --message or --command/);
  for (const [args, message] of [
    [["create", "--key", "k", "--message", "m"], /exactly one of --at, --after, --every, --cron or --event-source/],
    [["create", "--key", "k", "--message", "m", "--after", "600", "--every", "60"], /exactly one/],
    [["create", "--message", "m", "--after", "600"], /requires --origin, --key and either --message or --command/],
    [["create", "--key", "k", "--after", "600"], /requires --origin, --key and either --message or --command/],
    [["create", "--key", "k", "--message", "m", "--after", "600", "--tz", "UTC"], /only applies to --cron/],
    [["create", "--key", "k", "--message", "m", "--after", "0"], /positive whole number of seconds/],
    [["create", "--key", "k", "--message", "m", "--mode", "sometimes", "--after", "600"], /mode must be/],
    [["create", "--key", "k", "--message", "m", "--at", "2026-11-01T09:00:00"], /explicit UTC offset or Z/],
  ]) {
    assert.throws(() => parseCronInvocation([...args, "--origin", CLI_CHAT]), (error) => {
      assert.ok(error instanceof CronCommandError, `refusal: ${JSON.stringify(args)}`);
      assert.match(error.message, message);
      return true;
    });
  }
});

test("create carries event triggers and watch lifetimes through the CLI, operator and show", { timeout: 60_000 }, async (t) => {
  const store = await syntheticGateway(t, "watch-lifecycle");
  const origin = await store.gateway.conversationFor(CLI_CHAT, context);
  const client = await store.connect("operator");
  const deadline = new Date(Date.now() + HOUR).toISOString();

  // The parser maps the new flags into the operator request vocabulary.
  const parsed = parseCronInvocation([
    "create", "--origin", CLI_CHAT, "--key", "event-1", "--event-source", "ci", "--event-kind", "build",
    "--notify", "--max-fires", "3", "--expires-at", deadline, "--on-expire", "notify",
  ]);
  assert.deepEqual(parsed.command, {
    kind: "create",
    origin: CLI_CHAT,
    request: {
      message: "",
      intent: "notify",
      maxFires: 3,
      expiresAtMs: Date.parse(deadline),
      onExpire: "notify",
      schedule: { kind: "event", source: "ci", eventKind: "build" },
      idempotencyKey: "event-1",
    },
  });

  const created = capture();
  await runCronCommand({ client, command: parsed.command, output: created.output, context });
  assert.match(created.text(), /^Scheduled on cli:operator\./);
  assert.match(created.text(), /schedule: on event ci:build/);
  assert.match(created.text(), /mode: background  intent: notify/);
  assert.match(created.text(), /fires: 0\/3/);
  assert.ok(created.text().includes(`expires: ${new Date(deadline).toISOString()} (notify)`), created.text());
  assert.doesNotMatch(created.text(), /disarmed:/);

  const stored = async () => (await store.harness.snapshot(CronJobsDoc, origin.id, context)).jobs;
  const [eventJob] = await stored();
  assert.equal(eventJob.intent, "notify");
  assert.deepEqual(eventJob.schedule, { kind: "event", source: "ci", eventKind: "build" });
  assert.equal(eventJob.maxFires, 3);
  assert.equal(eventJob.expiresAtMs, Date.parse(deadline));
  assert.equal(eventJob.onExpire, "notify");
  assert.equal(eventJob.timerTaskId !== null, true, "a deadline arms the listening watch's timer");

  // A deadline without --on-expire retires the watch quietly.
  const silentDeadline = new Date(Date.now() + 2 * HOUR).toISOString();
  const silent = parseCronInvocation([
    "create", "--origin", CLI_CHAT, "--key", "event-2", "--event-source", "ci", "--notify",
    "--expires-at", silentDeadline,
  ]);
  // The operator normalizes an omitted --on-expire to the silent default beside the deadline.
  assert.equal(silent.command.request.onExpire, "silent");
  const silentCreated = capture();
  await runCronCommand({ client, command: silent.command, output: silentCreated.output, context });
  assert.ok(silentCreated.text().includes(`expires: ${new Date(silentDeadline).toISOString()} (silent)`), silentCreated.text());
  const silentJob = (await stored()).find((job) => job.idempotencyKey === "event-2");
  assert.equal(silentJob.onExpire, "silent");

  // An event watch with intent message keeps the message it routes to the push.
  const messageWatch = parseCronInvocation([
    "create", "--origin", CLI_CHAT, "--key", "event-3", "--event-source", "ci", "--message", "Summarise the push",
    "--max-fires", "2",
  ]);
  assert.deepEqual(messageWatch.command.request, {
    message: "Summarise the push",
    maxFires: 2,
    schedule: { kind: "event", source: "ci" },
    idempotencyKey: "event-3",
  });
  const messageCreated = capture();
  await runCronCommand({ client, command: messageWatch.command, output: messageCreated.output, context });
  assert.match(messageCreated.text(), /schedule: on event ci\b/);
  assert.match(messageCreated.text(), /fires: 0\/2/);
  assert.doesNotMatch(messageCreated.text(), /intent: notify/);

  const shown = capture();
  await runCronCommand({ client, command: { kind: "show", jobId: eventJob.id }, output: shown.output, context });
  assert.match(shown.text(), /fires: 0\/3/);
  assert.ok(shown.text().includes(`expires: ${new Date(deadline).toISOString()} (notify)`), shown.text());

  const unknownKind = parseCronInvocation([
    "create", "--origin", CLI_CHAT, "--key", "event-4", "--event-source", "ci", "--message", "m",
  ]);
  assert.deepEqual(unknownKind.command.request.schedule, { kind: "event", source: "ci" });

  // Every new flag refuses its own malformed or contradictory form before anything is sent.
  for (const [args, message] of [
    [["--event-source", "ci", "--notify", "--message", "m"], /--notify alone/],
    [["--event-source", "ci", "--notify", "--command", "true"], /--notify alone/],
    [["--event-source", "ci", "--notify", "--check", "true"], /--notify alone/],
    [["--event-kind", "build", "--message", "m", "--after", "600"], /--event-kind requires --event-source/],
    [["--event-source", "ci", "--message", "m", "--after", "600"], /exactly one of --at, --after, --every, --cron or --event-source/],
    [["--event-source", "ci", "--notify", "--max-fires", "0"], /--max-fires takes a whole number/],
    [["--event-source", "ci", "--notify", "--max-fires", "10001"], /--max-fires takes a whole number/],
    [["--event-source", "ci", "--notify", "--on-expire", "notify"], /--on-expire requires --expires-at/],
    [["--event-source", "ci", "--notify", "--on-expire", "loud", "--expires-at", deadline], /--on-expire takes silent or notify/],
    [["--event-source", "ci", "--notify", "--expires-at", "2026-11-01T09:00:00"], /explicit UTC offset or Z/],
    [["--event-source", "bad source", "--notify"], /event schedule source must be/],
    [["--after", "600", "--message", "m", "--max-fires", "1"], /maxFires is only meaningful/],
    [["--after", "600", "--notify"], /notify intent requires an event schedule/],
    [["--event-source", "ci", "--message", "m", "--command", "true"], /either --message or --command/],
  ]) {
    assert.throws(
      () => parseCronInvocation(["create", "--origin", CLI_CHAT, "--key", "bad", ...args]),
      (error) => {
        assert.ok(error instanceof CronCommandError, `refusal: ${JSON.stringify(args)}`);
        assert.match(error.message, message);
        return true;
      },
    );
  }
  for (const args of [
    ["--event-source", "ci", "--event-kind", "--silent", "--message", "m"],
    ["--event-source", "--notify", "--message", "m"],
  ]) {
    assert.throws(() => parseCronInvocation(["create", "--origin", CLI_CHAT, "--key", "bad", ...args]), /Usage:/);
  }
});

/** A bounded raw owner request, used to exercise the server's strict selector validation. */
function rawOperatorRequest(socketPath, params) {
  return new Promise((resolve, reject) => {
    const socket = connectSocket({ path: socketPath });
    let buffer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("synthetic owner request timed out")); });
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify({ id: 1, method: "cronDiagnose", params })}\n`));
    socket.on("data", chunk => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      socket.destroy();
      try { resolve(JSON.parse(buffer.split("\n")[0])); } catch (e) { reject(e); }
    });
  });
}

test("owner cron diagnose reads a real failed occurrence without attaching, mutating or rerunning", { timeout: 30_000 }, async (t) => {
  const store = await syntheticGateway(t, "diagnose");
  const origin = await store.gateway.conversationFor(CLI_CHAT, context);
  const client = await store.connect(undefined, true);
  assert.equal((await stat(store.socketPath)).mode & 0o777, 0o600);
  let requests = 0;
  store.faux.setResponses([
    () => { requests++; return fauxAssistantMessage([
      fauxToolCall("memory_read", { ref: "synthetic-invalid-reference" }, { id: "diagnostic-read" }),
    ], { stopReason: "toolUse" }); },
    () => { requests++; return fauxAssistantMessage("[FAILED]\nSynthetic note preservation check failed."); },
  ]);
  let watcher;
  const settled = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("synthetic failed occurrence did not settle")), 10_000);
    watcher = store.harness.observeCommits({ advance(publication) {
      if (publication.changes.some(change => change.type === "document" && change.record.kind === "nanobot.cron.jobs"
        && change.conversationId === origin.id && change.value?.jobs?.some(job => job.lastOutcome?.status === "error"))) {
        clearTimeout(timer); resolve();
      }
    }, end() {} });
    t.after(() => { clearTimeout(timer); watcher.detach(); });
  });
  void settled.catch(() => undefined);
  const created = await client.cronCreate(CLI_CHAT, schedule({ schedule: { kind: "after", afterMs: 1 }, silent: true }), context);
  await settled;
  const job = (await store.harness.snapshot(CronJobsDoc, origin.id, context)).jobs[0];
  assert.equal(job.lastOutcome.error, "run reported failure");
  const before = await store.harness.snapshot(CronJobsDoc, origin.id, context);
  const tasksBefore = await taskCount(store);
  const listedBefore = await client.cronList(context);
  const readPublications = [];
  const observer = store.harness.observeCommits({ advance: p => readPublications.push(p), end() {} });
  const result = await client.cronDiagnose(created.jobId, job.executionTaskId, context);
  observer.detach();
  assert.equal(result.status, "ready");
  assert.equal(result.scheduledAtMs, job.lastOutcome.scheduledAtMs);
  assert.deepEqual(result.receipt, { text: "[FAILED]\nSynthetic note preservation check failed.", truncated: false });
  assert.deepEqual(result.execution.tools.map(({ name, isError }) => ({ name, isError })), [{ name: "memory_read", isError: true }]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-invalid-reference|conversationId|thinkingSignature|responseId/);
  assert.equal(readPublications.flatMap(p => p.changes).length, 0, "diagnostic publishes no state mutation");
  const cli = await runCronCli(store.configFile, ["diagnose", created.jobId, "--run", String(job.executionTaskId)]);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /receipt: "\[FAILED\]\\nSynthetic note preservation check failed\."/);
  assert.match(cli.stdout, /memory_read \(error\)/);
  const failedCli = await runCronCli(store.configFile, ["diagnose", created.jobId, "--run", "9007199254740991"]);
  assert.equal(failedCli.code, 1);
  assert.equal(failedCli.stdout, "");
  assert.match(failedCli.stderr, /not-found/);
  for (const extra of [{ conversationId: origin.id }, { entryId: 1 }, { origin: CLI_CHAT }, { owner: "other" }]) {
    const reply = await rawOperatorRequest(store.socketPath, { id: created.jobId, runTaskId: job.executionTaskId, ...extra });
    assert.equal(reply.error.code, "invalid");
    assert.equal(reply.result, undefined);
  }
  for (const runTaskId of [0, -1, 1.5, "1"]) {
    assert.equal((await rawOperatorRequest(store.socketPath, { id: created.jobId, runTaskId })).error.code, "invalid");
  }
  assert.deepEqual(await client.cronList(context), listedBefore, "operator-only diagnostics create no chat");
  assert.deepEqual(await store.harness.snapshot(CronJobsDoc, origin.id, context), before);
  assert.equal(await taskCount(store), tasksBefore);
  assert.equal(requests, 2, "diagnostics never start a model call or rerun the occurrence");
  const operator = store.gateway.cronOperator;
  store.gateway.cronOperator = undefined;
  try {
    assert.equal((await rawOperatorRequest(store.socketPath, { id: created.jobId, runTaskId: job.executionTaskId })).error.code, "unavailable");
  } finally { store.gateway.cronOperator = operator; }
});

test("foreground owner cron tool schema accepts diagnose and reports a failed occurrence", { timeout: 30_000 }, async (t) => {
  const store = await syntheticGateway(t, "diagnose-tool");
  const origin = await store.gateway.conversationFor(CLI_CHAT, context);
  const client = await store.connect(undefined, true);
  store.faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("memory_read", { ref: "synthetic-invalid-reference" }, { id: "diagnostic-read" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("[FAILED]\nSynthetic tool diagnose check failed."),
  ]);
  let watcher;
  const settled = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("synthetic failed occurrence did not settle")), 10_000);
    watcher = store.harness.observeCommits({ advance(publication) {
      if (publication.changes.some(change => change.type === "document" && change.record.kind === "nanobot.cron.jobs"
        && change.conversationId === origin.id && change.value?.jobs?.some(job => job.lastOutcome?.status === "error"))) {
        clearTimeout(timer); resolve();
      }
    }, end() {} });
    t.after(() => { clearTimeout(timer); watcher.detach(); });
  });
  void settled.catch(() => undefined);
  const created = await client.cronCreate(CLI_CHAT, schedule({ schedule: { kind: "after", afterMs: 1 }, silent: true }), context);
  await settled;
  const job = (await store.harness.snapshot(CronJobsDoc, origin.id, context)).jobs[0];
  assert.equal(job.lastOutcome.error, "run reported failure");
  let toolResult;
  store.faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("cron", { action: "diagnose", job_id: created.jobId, run_task_id: job.executionTaskId }, { id: "tool-diagnose" }),
    ], { stopReason: "toolUse" }),
    (ctx) => {
      const msg = ctx.messages.find(m => m.role === "toolResult" && m.toolCallId === "tool-diagnose");
      toolResult = {
        isError: msg.isError === true,
        text: msg.content.filter(b => b.type === "text").map(b => b.text).join(""),
      };
      return fauxAssistantMessage("Diagnosed.");
    },
  ]);
  const submission = await origin.submit({ type: "input", content: "Diagnose the failed occurrence" }, context);
  assert.equal((await submission.wait(context)).status, "done");
  assert.ok(toolResult !== undefined, "cron tool diagnose returned a result");
  assert.equal(toolResult.isError, false, toolResult.text);
  assert.match(toolResult.text, /outcome: reported-failure/);
  assert.match(toolResult.text, /receipt: "\[FAILED\]\\nSynthetic tool diagnose check failed\."/);
});

test("pre-check error is retained across later skipped/successful runs and diagnosable by --at and --run", { timeout: 30_000 }, async (t) => {
  const store = await syntheticGateway(t, "precheck-diag", { toolAllowlist: ["bash"] });
  const origin = await store.gateway.conversationFor(CLI_CHAT, context);
  const client = await store.connect(undefined, true);
  // Deterministic file-gated check script: run 1 fails (exit 7, secret on stderr), subsequent runs
  // skip quietly (exit 0 empty) until the test explicitly writes triggerStep3, then one run fails
  // (exit 9) so show/diagnose assertions can never race step 3 under load.
  const step1Done = join(store.workspace, "step1.done");
  const triggerStep3 = join(store.workspace, "step3.trigger");
  const step3Done = join(store.workspace, "step3.done");
  const scriptFile = join(store.workspace, "check.mjs");
  await writeFile(scriptFile, [
    'import { existsSync, writeFileSync } from "node:fs";',
    `if (!existsSync(${JSON.stringify(step1Done)})) { writeFileSync(${JSON.stringify(step1Done)}, "1"); console.error("SECRET_STDERR_PAYLOAD"); process.exit(7); }`,
    `if (existsSync(${JSON.stringify(triggerStep3)}) && !existsSync(${JSON.stringify(step3Done)})) { writeFileSync(${JSON.stringify(step3Done)}, "1"); console.error("SECRET_SECOND_FAILURE"); process.exit(9); }`,
    'process.exit(0);',
  ].join("\n"));

  const seenOutcomes = [];
  let waitResolver;
  let waitPredicate;
  const waitForOutcome = (predicate, description) => new Promise((resolve, reject) => {
    const existing = seenOutcomes.find(predicate);
    if (existing !== undefined) { resolve(existing); return; }
    waitPredicate = predicate;
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${description} (saw ${seenOutcomes.length})`)), 15_000);
    waitResolver = (item) => { clearTimeout(timer); resolve(item); };
  });
  const watcher = store.harness.observeCommits({
    advance(publication) {
      for (const change of publication.changes) {
        if (change.type === "document" && change.record.kind === "nanobot.cron.jobs" && change.conversationId === origin.id) {
          const job = change.value?.jobs?.[0];
          if (job?.lastOutcome && seenOutcomes.at(-1)?.scheduledAtMs !== job.lastOutcome.scheduledAtMs) {
            const item = {
              taskId: job.executionTaskId,
              scheduledAtMs: job.lastOutcome.scheduledAtMs,
              status: job.lastOutcome.status,
              error: job.lastOutcome.error,
              lastFault: job.lastFault,
            };
            seenOutcomes.push(item);
            if (waitResolver && waitPredicate?.(item)) {
              const done = waitResolver;
              waitResolver = undefined;
              waitPredicate = undefined;
              done(item);
            }
          }
        }
      }
    },
    end() {},
  });
  t.after(() => watcher.detach());

  const created = await client.cronCreate(CLI_CHAT, schedule({
    name: "Precheck probe",
    message: "Refresh context",
    check: `node ${JSON.stringify(scriptFile)}`,
    schedule: { kind: "every", everyMs: 1_000 },
    silent: true,
  }), context);
  assert.equal(created.status, "scheduled");

  // Wait for run 1 (error exit 7), which pauses the job for one-shot failure triage, then
  // explicitly resume it and wait for a subsequent ok/empty skip.
  const firstFail = await waitForOutcome((o) => o.status === "error", "first pre-check error");
  assert.equal(firstFail.error, "check failed: command exited with status 7");
  const resumed = await client.cronResume(created.jobId, context);
  assert.equal(resumed.status, "resumed");
  const secondOk = await waitForOutcome((o) => o.scheduledAtMs > firstFail.scheduledAtMs && o.status === "ok", "subsequent quiet skip");
  assert.equal(secondOk.status, "ok");

  // After a later successful skip overwrote lastOutcome and executionTaskId, cron show still keeps
  // the failed run task ID, occurrence timestamp and sanitized pre-check error in lastFault.
  const shown = await runCronCli(store.configFile, ["show", created.jobId]);
  assert.equal(shown.code, 0, shown.stderr);
  const firstFailIso = new Date(firstFail.scheduledAtMs).toISOString();
  assert.match(shown.stdout, new RegExp(`last failure: run task ${firstFail.taskId} for ${firstFailIso.replace(/\./g, "\\.")}.*check failed: command exited with status 7`));
  assert.doesNotMatch(shown.stdout, /SECRET_STDERR_PAYLOAD/);

  // Both --at <iso> and --run <id> diagnose the failed pre-check with sanitized reason and no leak.
  for (const args of [
    ["diagnose", created.jobId, "--at", firstFailIso],
    ["diagnose", created.jobId, "--run", String(firstFail.taskId)],
  ]) {
    const cli = await runCronCli(store.configFile, args);
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, /outcome: execution-error/);
    assert.match(cli.stdout, /reason: check failed: command exited with status 7/);
    assert.match(cli.stdout, /execution details: unavailable \(no model turn was completed\)/);
    assert.doesNotMatch(cli.stdout, /SECRET_STDERR_PAYLOAD/);
  }

  // Trigger a second failure (exit 9) to overwrite lastFault, then verify the *first* failure
  // is still diagnosable by --at <firstFailIso> through the bounded terminal task scan.
  await writeFile(triggerStep3, "1");
  const thirdFail = await waitForOutcome(
    (o) => o.scheduledAtMs > secondOk.scheduledAtMs && o.status === "error",
    "second pre-check error",
  );
  assert.equal(thirdFail.error, "check failed: command exited with status 9");
  await client.cronCancel(created.jobId, context);

  const historical = await client.cronDiagnose(created.jobId, { scheduledAtMs: firstFail.scheduledAtMs }, context);
  assert.equal(historical.status, "ready");
  assert.equal(historical.runTaskId, firstFail.taskId);
  assert.equal(historical.outcome, "execution-error");
  assert.equal(historical.reason, "check failed: command exited with status 7");
  assert.equal(historical.receipt, null);
  assert.equal(historical.execution, null);
  assert.doesNotMatch(JSON.stringify(historical), /SECRET/);

  // Wire selector validation: reject neither selector, both selectors, out-of-range timestamps.
  for (const params of [
    { id: created.jobId },
    { id: created.jobId, runTaskId: firstFail.taskId, scheduledAtMs: firstFail.scheduledAtMs },
    { id: created.jobId, scheduledAtMs: -1 },
    { id: created.jobId, scheduledAtMs: MAX_DATE_MS + 1 },
    { id: created.jobId, scheduledAtMs: firstFail.scheduledAtMs, extra: true },
  ]) {
    const reply = await rawOperatorRequest(store.socketPath, params);
    assert.equal(reply.error.code, "invalid");
  }
});

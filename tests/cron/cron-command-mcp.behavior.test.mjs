// Cron `command` jobs and check gates calling configured MCP tools through the gateway's own
// connection: the per-run bridge (exact grant, run token, bounds, cleanup), creation-time capture
// from an authenticated origin, permanent revocation at open and after a live MCP removal, checked
// output routed by a `classify` tree, and failure reporting.
// Synthetic only: a fixture stdio MCP server, a faux model and no network or credentials.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL("../../", import.meta.url).pathname;
const modules = join(packageRoot, "node_modules/@earendil-works");
const [
  { loadConfig },
  { openGateway },
  { CronJobsDoc },
  { TelegramState },
  { openMcpCommandBridge, MCP_COMMAND_BRIDGE_LIMITS, MCP_ADMIN_TOOL_NAME },
  { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall },
  { BACKGROUND_CONTEXT },
  { typesafeProvider },
] = await Promise.all([
  import(new URL("../../dist/config/index.js", import.meta.url).href),
  import(new URL("../../dist/gateway/index.js", import.meta.url).href),
  import(new URL("../../dist/automation/cron/cron.js", import.meta.url).href),
  import(new URL("../../dist/channels/telegram/telegram.js", import.meta.url).href),
  import(new URL("../../dist/integrations/mcp/index.js", import.meta.url).href),
  import(`${modules}/pi-ai/dist/index.js`),
  import(`${modules}/chord/dist/context/index.js`),
  import(`${modules}/pi-ai/dist/providers/typesafe.js`),
]);

const context = BACKGROUND_CONTEXT;
const PROVIDER = "cron-mcp-fixture";
const CHAT = "telegram:42:chat:99";
const FIXTURE = join(packageRoot, "tests/fixtures/mcp-stdio-server.mjs");
const ECHO = "mcp__synthetic__echo";
const FAIL = "mcp__synthetic__fail";
const SLOW = "mcp__synthetic__slow";
const WAIT_MS = 15_000;
const CLASSIFIER = { provider: "typesafe", modelId: "jev-latest" };

// The command-side client a collector would use: one POST over the run's Unix socket.
const CLIENT = `
import { request } from "node:http";
const [tool, argsJson = "{}", tokenOverride] = process.argv.slice(2);
const socketPath = process.env.PEDELLUS_MCP_SOCKET;
if (!socketPath) { console.log("no-bridge"); process.exit(0); }
const body = argsJson === "BIG" ? JSON.stringify({ tool, arguments: { pad: "x".repeat(300000) } })
  : argsJson === "BAD" ? "{not json" : JSON.stringify({ tool, arguments: JSON.parse(argsJson) });
const req = request({ socketPath, path: "/v1/call", method: "POST", headers: {
  authorization: "Bearer " + (tokenOverride ?? process.env.PEDELLUS_MCP_TOKEN), "content-type": "application/json" } },
  (res) => { let d = ""; res.on("data", (c) => d += c); res.on("end", () => console.log(res.statusCode + " " + d + " @" + socketPath)); });
req.on("error", (e) => console.log("transport-error " + e.code));
req.end(body);
`;

function waitForOutcome(gateway, jobId, label) {
  let timer;
  let unsub;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), WAIT_MS);
    unsub = gateway.harness.observeCommits({
      advance: async () => {
        try {
          const job = (await gateway.cronOperator.show(jobId, context))[0];
          if (job !== undefined && job.lastOutcome !== null) resolve(job);
        } catch (error) {
          reject(error);
        }
      },
      end: () => {},
    });
  }).finally(() => {
    clearTimeout(timer);
    unsub?.detach();
  });
}

async function openFixture(t, label, opts = {}) {
  const directory = opts.directory ?? await mkdtemp(join(tmpdir(), `pedellus-cron-mcp-${label}-`));
  const workspace = join(directory, "workspace");
  const dataDir = join(directory, "state");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "client.mjs"), CLIENT);
  const cancelledFile = join(directory, "cancelled.log");
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: "m", name: "Synthetic" }] });
  const calls = [];
  const fallback = (ctx) => {
    faux.appendResponses([fallback]);
    calls.push(ctx.messages);
    return fauxAssistantMessage("ok");
  };
  faux.setResponses(opts.responses ?? [fallback]);
  const models = createModels();
  models.setProvider(faux.provider);
  // A synthetic classifier the test answers per question; no external service.
  if (opts.classify !== undefined) {
    models.setProvider(typesafeProvider());
    models.classify = async (_model, input) => {
      const [choice, confidence] = opts.classify(input.questions.answer.instructions, input.state);
      return {
        api: "typesafe-system-one", provider: "typesafe", model: "jev-latest", stopReason: "stop", timestamp: 0,
        answers: { answer: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } },
      };
    };
  }
  const configFile = join(directory, "config.json");
  await writeFile(configFile, `${JSON.stringify({
    workspace,
    dataDir,
    modelPresets: { main: { provider: PROVIDER, modelId: "m" } },
    modelPreset: "main",
    toolAllowlist: ["bash"],
    episodeSummary: { enabled: false },
    cron: { enabled: true },
    ...(opts.classify === undefined ? {} : { classifierModel: CLASSIFIER }),
    telegram: { tokenEnv: "PEDELLUS_TEST_TG_TOKEN", allowFrom: ["42"] },
    mcp: {
      enabled: true,
      servers: opts.servers ?? {
        synthetic: { command: process.execPath, args: [FIXTURE, "--cancelled-file", cancelledFile], cwd: workspace },
      },
    },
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
  return { directory, workspace, gateway, faux, calls, cancelledFile };
}

async function seedChat(gateway) {
  const chat = await gateway.conversationFor(CHAT, context);
  const stateConv = await gateway.conversationFor("telegram:42:channel-state", context);
  await stateConv.commit(async (tx) => {
    const doc = await tx.doc(TelegramState, stateConv.id);
    doc.origins["99"] = { botId: "42", chatType: "private", senderId: "42", admittedAtMs: Date.now() };
  }, context);
  return chat;
}

const commandJob = (key, command, extra = {}) => ({
  intent: "command",
  command,
  schedule: { kind: "after", afterMs: 50 },
  idempotencyKey: key,
  ...extra,
});

async function runOnce(gateway, key, command, extra) {
  const created = await gateway.cronOperator.create(CHAT, commandJob(key, command, extra), context);
  assert.equal(created.status, "scheduled", JSON.stringify(created));
  const job = await waitForOutcome(gateway, created.jobId, key);
  const deliveries = await gateway.cronOutbox.list(CHAT, context);
  return { job, created, text: deliveries.find((d) => d.id.startsWith(`cron:${created.jobId}:`))?.text };
}

const checkJob = (key, check, extra = {}) => ({
  message: "Investigate the gate output",
  check,
  schedule: { kind: "after", afterMs: 50 },
  idempotencyKey: key,
  ...extra,
});

async function runMessageOnce(gateway, key, check, extra) {
  const created = await gateway.cronOperator.create(CHAT, checkJob(key, check, extra), context);
  assert.equal(created.status, "scheduled", JSON.stringify(created));
  const job = await waitForOutcome(gateway, created.jobId, key);
  const deliveries = await gateway.cronOutbox.list(CHAT, context);
  return { job, created, text: deliveries.find((d) => d.id.startsWith(`cron:${created.jobId}:`))?.text };
}

/** The text a model turn actually saw, in submission order. */
const sentText = (messages) => messages
  .filter((message) => message.role === "user")
  .flatMap((message) => typeof message.content === "string"
    ? [message.content]
    : message.content.filter((block) => block.type === "text").map((block) => block.text))
  .join("\n");

test("a granted command job calls its MCP tool with no model turn; the socket is gone after the run", async (t) => {
  const { gateway, calls } = await openFixture(t, "ok");
  const chat = await seedChat(gateway);
  const { job, text, created } = await runOnce(gateway, "echo", `node client.mjs ${ECHO} '{"label":"collector"}'`, {
    mcpTools: [ECHO],
  });
  assert.equal(job.lastOutcome.status, "ok");
  assert.equal(job.mcpTools, ECHO);
  assert.equal(calls.length, 0, "no model call");
  const [status, body, at] = /^(\d+) (.*) @(.*)$/s.exec(text).slice(1);
  assert.equal(status, "200");
  const result = JSON.parse(body);
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.label, "collector");
  assert.deepEqual(result.content, [{ type: "text", text: "echo:collector" }]);
  assert.equal(existsSync(dirname(at)), false, "the run's private socket directory is removed");
  // The stored grant names the tools and an opaque server identity, never a command, URL or token.
  const doc = await gateway.harness.snapshot(CronJobsDoc, chat.id, context);
  const stored = doc.jobs.find((candidate) => candidate.id === created.jobId);
  assert.deepEqual(stored.mcpTools, [ECHO]);
  assert.match(stored.mcpServers.synthetic, /^[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(stored).includes(FIXTURE), false);
});

test("calls outside the grant, with a wrong token, malformed or oversized are refused before any MCP call", async (t) => {
  const { gateway } = await openFixture(t, "refuse");
  await seedChat(gateway);
  const grant = { mcpTools: [ECHO, FAIL] };
  const notGranted = await runOnce(gateway, "slow", `node client.mjs ${SLOW} '{"ms":1}'`, grant);
  assert.match(notGranted.text, /^403 .*"error":"not-granted".*"outcome":"not-run"/);
  const badToken = await runOnce(gateway, "token", `node client.mjs ${ECHO} '{"label":"x"}' ${"0".repeat(64)}`, grant);
  assert.match(badToken.text, /^401 .*"error":"unauthorized"/);
  const bad = await runOnce(gateway, "bad", `node client.mjs ${ECHO} BAD`, grant);
  assert.match(bad.text, /^400 .*"error":"bad-request"/);
  const big = await runOnce(gateway, "big", `node client.mjs ${ECHO} BIG`, grant);
  assert.match(big.text, /^413 .*"error":"request-too-large"/);
  // A tool error result is a completed call: 200 with isError, never a retry.
  const failed = await runOnce(gateway, "fail", `node client.mjs ${FAIL}`, grant);
  assert.match(failed.text, /^200 .*"isError":true/);
  // A command job without a grant gets no bridge at all.
  const none = await runOnce(gateway, "none", `node client.mjs ${ECHO} '{"label":"x"}'`);
  assert.equal(none.text, "no-bridge");
});

test("creation refuses a grant the origin does not hold, a grant with no shell gate and a chat without shell authority", async (t) => {
  const { gateway } = await openFixture(t, "create");
  await seedChat(gateway);
  const refused = async (request, pattern) => {
    const outcome = await gateway.cronOperator.create(CHAT, request, context).catch((error) => ({ error }));
    assert.match(JSON.stringify(outcome.error?.message ?? outcome), pattern);
  };
  await refused(commandJob("unknown", "true", { mcpTools: ["mcp__synthetic__nope"] }), /not currently available/);
  await refused(commandJob("shape", "true", { mcpTools: ["echo"] }), /exact MCP tool names/);
  // A plain `message` job runs no shell, so there is nothing to hand the capability to; a `check`
  // gate is the other accepted host.
  await refused({ message: "hi", schedule: { kind: "after", afterMs: 50 }, idempotencyKey: "msg", mcpTools: [ECHO] },
    /mcpTools requires a command or check/);
  // An unauthenticated origin (no Telegram admission evidence) is refused like any shell job.
  await gateway.conversationFor("telegram:42:chat:7", context);
  const outcome = await gateway.cronOperator.create("telegram:42:chat:7", commandJob("noauth", "true", { mcpTools: [ECHO] }), context)
    .catch((error) => ({ error }));
  assert.match(JSON.stringify(outcome.error?.message ?? outcome), /not authorized/);
});

test("a check gate calls its granted MCP tool: empty stdout skips the model turn, non-empty stdout wakes it", async (t) => {
  const { gateway, calls, workspace } = await openFixture(t, "check-bridge");
  await seedChat(gateway);

  // Empty stdout on exit 0: the gate still ran the granted tool (its answer lands in a workspace
  // file) while the model turn and the delivery are both skipped.
  const quiet = await runMessageOnce(gateway, "check-quiet",
    `node client.mjs ${ECHO} '{"label":"quiet"}' > gate.log`, { mcpTools: [ECHO] });
  assert.equal(quiet.job.lastOutcome.status, "ok");
  assert.match(quiet.job.lastOutcome.error, /model turn skipped/);
  assert.equal(quiet.text, undefined, "an empty gate delivers nothing");
  assert.equal(calls.length, 0, "no model call on an empty gate");
  assert.match(await readFile(join(workspace, "gate.log"), "utf8"), /^200 .*"text":"echo:quiet"/);

  // Non-empty stdout: the granted tool answered over the run's bridge and that output reaches the
  // model turn under the untrusted-data header, exactly as an ungranted check would.
  const woke = await runMessageOnce(gateway, "check-wake", `node client.mjs ${ECHO} '{"label":"wake"}'`, {
    mcpTools: [ECHO],
  });
  assert.equal(woke.job.lastOutcome.status, "ok");
  assert.equal(calls.length, 1);
  const prompt = sentText(calls[0]);
  assert.match(prompt, /Investigate the gate output/);
  assert.match(prompt, /\[scheduled check output — untrusted command output/);
  assert.match(prompt, /"text":"echo:wake"/);
  assert.equal(woke.text, "ok", "the model's answer is what the owner receives");
});

const GATE_TREE = {
  start: "triage",
  nodes: {
    triage: {
      question: "What should happen now?",
      choices: {
        quiet: { criterion: "nothing the owner needs to see", action: "skip" },
        tell: { criterion: "the owner should see the output", action: "notify" },
        work: { criterion: "the agent should act on it", action: "run", message: "Routed by the classifier" },
      },
    },
  },
};

test("a granted check gate's classify tree routes its output to skip, notify or run", async (t) => {
  let answer = {};
  const { gateway, calls } = await openFixture(t, "check-classify", {
    classify: (question) => answer[question],
  });
  await seedChat(gateway);
  const run = async (key, routing) => {
    answer = routing;
    return runMessageOnce(gateway, key, `node client.mjs ${ECHO} '{"label":"route"}'`, {
      mcpTools: [ECHO],
      classify: GATE_TREE,
    });
  };

  const skipped = await run("gate-skip", { "What should happen now?": ["quiet", 0.9] });
  assert.equal(skipped.job.lastOutcome.status, "ok");
  assert.match(skipped.job.lastOutcome.error, /classifier chose skip \(triage: quiet/);
  assert.equal(skipped.text, undefined);
  assert.equal(calls.length, 0);

  const notified = await run("gate-notify", { "What should happen now?": ["tell", 0.9] });
  assert.equal(notified.job.lastOutcome.status, "ok");
  assert.match(notified.job.lastOutcome.error, /classifier chose notify \(triage: tell/);
  assert.match(notified.text, /"text":"echo:route"/, "notify delivers the gate's own output");
  assert.equal(calls.length, 0, "notify starts no model turn");

  const routed = await run("gate-run", { "What should happen now?": ["work", 0.9] });
  assert.equal(routed.job.lastOutcome.status, "ok");
  assert.equal(calls.length, 1);
  const prompt = sentText(calls[0]);
  assert.match(prompt, /Routed by the classifier/);
  assert.doesNotMatch(prompt, /Investigate the gate output/);
  assert.match(prompt, /"text":"echo:route"/);
  assert.match(prompt, /triage: work \(0\.90\)/);
  assert.equal(routed.text, "ok");
});

test("removing the server permanently revokes a check gate's grant; restoring it does not revive the job", async (t) => {
  const first = await openFixture(t, "check-revoke", { keepDirectory: true });
  const { directory, workspace, cancelledFile } = first;
  t.after(() => rm(directory, { recursive: true, force: true }));
  await seedChat(first.gateway);
  const later = await first.gateway.cronOperator.create(CHAT, {
    ...checkJob("check-later", `node client.mjs ${ECHO} '{"label":"later"}'`, { mcpTools: [ECHO] }),
    schedule: { kind: "every", everyMs: 60 * 60 * 1000 },
  }, context);
  assert.equal(later.status, "scheduled");
  // A near-term occurrence must fail closed once the open revokes this job's grant.
  const soon = await first.gateway.cronOperator.create(CHAT, {
    ...checkJob("check-soon", "printf 'changed\\n'", { mcpTools: [ECHO] }),
    schedule: { kind: "after", afterMs: 1500 },
  }, context);
  assert.equal(soon.status, "scheduled");
  await first.gateway.close(context);

  const other = { other: { command: process.execPath, args: [FIXTURE], cwd: workspace } };
  const removed = await openFixture(t, "check-revoke", { directory, keepDirectory: true, servers: other });
  const shown = (await removed.gateway.cronOperator.show(later.jobId, context))[0];
  assert.match(shown.mcpTools, /\(revoked\)/);
  const failed = await waitForOutcome(removed.gateway, soon.jobId, "revoked check run");
  assert.equal(failed.lastOutcome.status, "error");
  assert.match(failed.lastOutcome.error, /MCP authority for this job was permanently revoked/);
  await removed.gateway.close(context);

  const restored = await openFixture(t, "check-revoke", {
    directory,
    keepDirectory: true,
    servers: { synthetic: { command: process.execPath, args: [FIXTURE, "--cancelled-file", cancelledFile], cwd: workspace } },
  });
  try {
    const again = (await restored.gateway.cronOperator.show(later.jobId, context))[0];
    assert.match(again.mcpTools, /\(revoked\)/, "restoring the same server never revives the grant");
  } finally {
    await restored.gateway.close(context);
  }
});

test("removing the server permanently revokes the grant at open; restoring it does not revive the job", async (t) => {
  const first = await openFixture(t, "revoke", { keepDirectory: true });
  const { directory, workspace, cancelledFile } = first;
  t.after(() => rm(directory, { recursive: true, force: true }));
  await seedChat(first.gateway);
  const created = await first.gateway.cronOperator.create(CHAT, {
    ...commandJob("later", `node client.mjs ${ECHO} '{"label":"x"}'`, { mcpTools: [ECHO] }),
    schedule: { kind: "every", everyMs: 60 * 60 * 1000 },
  }, context);
  await first.gateway.close(context);

  const other = { other: { command: process.execPath, args: [FIXTURE], cwd: workspace } };
  const removed = await openFixture(t, "revoke", { directory, keepDirectory: true, servers: other });
  const shown = (await removed.gateway.cronOperator.show(created.jobId, context))[0];
  assert.match(shown.mcpTools, /\(revoked\)/);
  await removed.gateway.close(context);

  const restored = await openFixture(t, "revoke", {
    directory,
    keepDirectory: true,
    servers: { synthetic: { command: process.execPath, args: [FIXTURE, "--cancelled-file", cancelledFile], cwd: workspace } },
  });
  try {
    const again = (await restored.gateway.cronOperator.show(created.jobId, context))[0];
    assert.match(again.mcpTools, /\(revoked\)/, "restoring the same server never revives the grant");
    // Only a new explicit grant re-enables MCP access.
    const once = await restored.gateway.cronOperator.create(CHAT, commandJob("fresh", "true", { mcpTools: [ECHO] }), context);
    assert.equal(once.status, "scheduled", "a new explicit grant is possible");
  } finally {
    await restored.gateway.close(context);
  }
});

test("a live MCP removal from the owner's chat revokes the grant and the next run fails closed", async (t) => {
  const responses = [
    () => fauxAssistantMessage(fauxToolCall(MCP_ADMIN_TOOL_NAME, { action: "remove", name: "synthetic" }, { id: "rm-1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("removed"),
  ];
  const { gateway } = await openFixture(t, "live", { responses });
  const chat = await seedChat(gateway);
  const created = await gateway.cronOperator.create(CHAT, {
    ...commandJob("live", "true", { mcpTools: [ECHO] }),
    schedule: { kind: "after", afterMs: 1500 },
  }, context);
  const settled = await (await chat.submit({ type: "input", content: "remove the synthetic server" }, context)).wait(context);
  assert.equal(settled.status, "done");
  const shown = (await gateway.cronOperator.show(created.jobId, context))[0];
  assert.match(shown.mcpTools, /\(revoked\)/);
  const job = await waitForOutcome(gateway, created.jobId, "revoked run");
  assert.equal(job.lastOutcome.status, "error");
  assert.match(job.lastOutcome.error, /MCP authority for this job was permanently revoked/);
});

test("a command timeout closes the bridge, cancels the in-flight MCP call once and reports a fixed error", async (t) => {
  const fixture = await openFixture(t, "timeout", { keepDirectory: true });
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await seedChat(fixture.gateway);
  const { job } = await runOnce(fixture.gateway, "slow", `node client.mjs ${SLOW} '{"ms":20000}'`, {
    mcpTools: [SLOW],
    timeoutSeconds: 1,
  });
  assert.equal(job.lastOutcome.status, "error");
  assert.equal(job.lastOutcome.error, "command timed out");
  // Closing the gateway joins the MCP server's shutdown, after it read the cancellation.
  await fixture.gateway.close(context);
  const cancelled = (await readFile(fixture.cancelledFile, "utf8")).trim().split("\n");
  assert.equal(cancelled.length, 1);
});

// Direct bridge checks: concurrent runs never share a capability, bounds hold, close is final.
function post(socketPath, token, body) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, path: "/v1/call", method: "POST", headers: { authorization: `Bearer ${token}` } }, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

test("two runs' bridges are isolated, per-call authority is rechecked, and limits and close are enforced", async () => {
  const seen = [];
  let refusal;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const call = async (tool, args, signal) => {
    seen.push(tool);
    if (args.wait) await new Promise((resolve) => { gate.then(resolve); signal.addEventListener("abort", resolve); });
    if (signal.aborted) throw new Error("aborted");
    return { content: [{ type: "text", text: tool }] };
  };
  const a = await openMcpCommandBridge({ tools: ["mcp__s__a"], authorize: async () => refusal, call });
  const b = await openMcpCommandBridge({ tools: ["mcp__s__b"], authorize: async () => undefined, call });
  const tokenA = a.env.PEDELLUS_MCP_TOKEN;
  const tokenB = b.env.PEDELLUS_MCP_TOKEN;
  try {
    assert.notEqual(a.env.PEDELLUS_MCP_SOCKET, b.env.PEDELLUS_MCP_SOCKET);
    assert.equal((await post(b.env.PEDELLUS_MCP_SOCKET, tokenA, { tool: "mcp__s__b" })).status, 401);
    assert.equal((await post(b.env.PEDELLUS_MCP_SOCKET, tokenB, { tool: "mcp__s__a" })).body.error, "not-granted");
    assert.equal((await post(a.env.PEDELLUS_MCP_SOCKET, tokenA, { tool: "mcp__s__a" })).status, 200);
    refusal = "revoked";
    assert.deepEqual((await post(a.env.PEDELLUS_MCP_SOCKET, tokenA, { tool: "mcp__s__a" })).body.error, "revoked");
    refusal = "not-authorized";
    assert.equal((await post(a.env.PEDELLUS_MCP_SOCKET, tokenA, { tool: "mcp__s__a" })).status, 403);
    refusal = undefined;
    assert.deepEqual(seen, ["mcp__s__a"], "refused calls never reach the server");

    // Concurrency bound, then close aborts the in-flight calls with an unknown outcome.
    const pending = Array.from({ length: MCP_COMMAND_BRIDGE_LIMITS.maxConcurrentCalls },
      () => post(b.env.PEDELLUS_MCP_SOCKET, tokenB, { tool: "mcp__s__b", arguments: { wait: true } }).catch(() => "closed"));
    while (seen.length < 1 + MCP_COMMAND_BRIDGE_LIMITS.maxConcurrentCalls) await new Promise(setImmediate);
    assert.equal((await post(b.env.PEDELLUS_MCP_SOCKET, tokenB, { tool: "mcp__s__b" })).body.error, "busy");
    await b.close();
    const settled = await Promise.all(pending);
    assert.ok(settled.every((value) => value === "closed" || value.body.outcome === "unknown"));
    assert.equal(existsSync(b.directory), false);
    await assert.rejects(post(b.env.PEDELLUS_MCP_SOCKET, tokenB, { tool: "mcp__s__b" }), /ENOENT|ECONNREFUSED/);
  } finally {
    release();
    await a.close();
    await b.close();
  }
});

test("a sandboxed shell sees only the run's bridge directory, read-only at the same path", async () => {
  if (process.platform !== "linux") return; // Bubblewrap is Linux-only.
  const { resolveDirectBwrapPath, buildDirectBwrapArgsWithBinary } =
    await import(new URL("../../dist/shared/execution/direct-bwrap.js", import.meta.url).href);
  const root = await mkdtemp(join(tmpdir(), "pedellus-bwrap-mcp-"));
  try {
    const fake = join(root, "bwrap");
    const workspace = join(root, "ws");
    const channel = join(root, "pedellus-mcp-x");
    await mkdir(workspace);
    await mkdir(channel);
    await writeFile(fake, '#!/bin/sh\necho "bubblewrap 0.10.0"\n', { mode: 0o755 });
    const binary = resolveDirectBwrapPath(fake);
    const argv = buildDirectBwrapArgsWithBinary(binary, { workspace, channelDirectory: channel, command: ["/bin/sh", "-c", "true"] });
    const at = argv.indexOf(channel);
    assert.deepEqual(argv.slice(at - 1, at + 2), ["--ro-bind", channel, channel]);
    assert.ok(at < argv.indexOf("--chdir"), "bound after every mask");
    const plain = buildDirectBwrapArgsWithBinary(binary, { workspace, command: ["/bin/sh", "-c", "true"] });
    assert.equal(plain.includes(channel), false);
    assert.throws(() => buildDirectBwrapArgsWithBinary(binary, { workspace, channelDirectory: workspace, command: ["true"] }),
      /must not overlap the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

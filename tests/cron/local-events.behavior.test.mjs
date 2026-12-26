// Local event intake over the private Unix socket and the `pedellus event emit` process command.
//
// These checks use the real local server and client over a temporary socket with a stub intake:
// no gateway, store, provider credential or chat is involved. The process checks spawn the built
// entry point, so flag parsing, the socket handshake and the printed receipt are the shipped path.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const pkg = process.env.PI_NANOBOT_CANDIDATE ?? resolve(import.meta.dirname, "../..");
const load = (path) => import(pathToFileURL(path).href);
const { gatewaySocketPath, serveLocalGateway } = await load(`${pkg}/dist/interfaces/local/server.js`);
const { connectLocalGateway, LocalRemoteError } = await load(`${pkg}/dist/interfaces/local/client.js`);
const { parseConfig } = await load(`${pkg}/dist/config/index.js`);
const { prepareDataDirectory } = await load(`${pkg}/dist/shared/storage/store.js`);
const { BACKGROUND_CONTEXT } = await load(`${pkg}/node_modules/@earendil-works/chord/dist/context/index.js`);

const context = BACKGROUND_CONTEXT;
const CLI = join(pkg, "dist", "interfaces", "cli.js");
const ACCEPTED = { matched: 1, admitted: 1, skipped: 0, deduplicated: 0 };

/**
 * A real local socket with a stub event intake. With `withConfig` the socket lives at the path the
 * shipped CLI derives from that configuration's data directory, so a spawned `dist/interfaces/cli.js` reaches
 * exactly this listener.
 */
async function localHost(t, { emitEvent, withConfig = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nanobot-local-events-"));
  let socketPath = join(directory, "gateway.sock");
  let configFile;
  if (withConfig) {
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    const model = { provider: "fixture", modelId: "event-stub" };
    const values = {
      workspace,
      dataDir: join(directory, "state"),
      model,
      allowedModels: [model],
      toolAllowlist: [],
      episodeSummary: { enabled: false },
    };
    configFile = join(directory, "config.json");
    await writeFile(configFile, `${JSON.stringify(values, null, 2)}\n`);
    socketPath = gatewaySocketPath((await prepareDataDirectory(parseConfig(values, directory))).canonicalDataDir);
  }
  const calls = [];
  const server = await serveLocalGateway({
    socketPath,
    gateway: emitEvent === undefined
      ? {}
      : {
          emitEvent: async (event, ctx) => {
            calls.push(event);
            return emitEvent(event, ctx);
          },
        },
    context,
    tools: [],
    contextRefresh: false,
    presets: false,
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });
  return {
    socketPath,
    calls,
    configFile,
    async connect() {
      const client = await connectLocalGateway({ socketPath, operatorOnly: true, context });
      clients.push(client);
      return client;
    },
  };
}

/** One isolated CLI child: no owner configuration, environment or default directory leaks in. */
function runCliProcess(t, args, stdin = "ignore") {
  const home = join(tmpdir(), `nanobot-local-events-home-${process.pid}-${Math.random().toString(16).slice(2)}`);
  return mkdtemp(home).then((homeDirectory) => {
    t.after(() => rm(homeDirectory, { recursive: true, force: true }));
    return new Promise((resolveRun) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        cwd: pkg,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: homeDirectory, LANG: "C.UTF-8" },
        stdio: [stdin, "pipe", "pipe"],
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
        resolveRun({ code: null, signal: null, stdout, stderr: `${stderr}${String(error)}` });
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolveRun({ code, signal, stdout, stderr });
      });
    });
  });
}

test("eventEmit round-trips one bounded event and returns its counters", { timeout: 30_000 }, async (t) => {
  const host = await localHost(t, { emitEvent: async () => ACCEPTED });
  const client = await host.connect();

  const result = await client.eventEmit({ source: "ci", kind: "build", key: "run-1", payload: "ok" }, context);
  assert.deepEqual(result, ACCEPTED);
  assert.deepEqual(host.calls, [{ source: "ci", kind: "build", key: "run-1", payload: "ok" }],
    "the host intake receives the validated event, not the raw wire value");

  // The payload keeps its head and gains the fixed marker: an overlong push is bounded, not refused.
  const overlong = "x".repeat(20_000);
  const bounded = await client.eventEmit({ source: "ci", key: "run-2", payload: overlong }, context);
  assert.deepEqual(bounded, ACCEPTED);
  const [received] = host.calls.slice(-1);
  assert.equal(received.payload.endsWith("\n\n[truncated]"), true, "the stored payload is explicitly truncated");
  assert.equal(received.payload.length <= 16_000, true, "the payload is bounded at the documented limit");
});

test("malformed events are refused before the host intake runs", { timeout: 30_000 }, async (t) => {
  const host = await localHost(t, { emitEvent: async () => ACCEPTED });
  const client = await host.connect();
  const refused = [
    { source: "not a name", key: "run-1" },
    { source: "ci" },
    { source: "ci", key: "run-1", unknown: true },
  ];
  for (const event of refused) {
    await assert.rejects(
      () => client.eventEmit(event, context),
      (error) => {
        assert.ok(error instanceof LocalRemoteError);
        assert.equal(error.code, "invalid");
        return true;
      },
      `refused ${JSON.stringify(event)}`,
    );
  }
  assert.deepEqual(host.calls, [], "no refused event reached the host intake");
});

test("a host without event intake reports it unavailable", { timeout: 30_000 }, async (t) => {
  const host = await localHost(t);
  const client = await host.connect();
  await assert.rejects(
    () => client.eventEmit({ source: "ci", key: "run-1" }, context),
    (error) => error instanceof LocalRemoteError && error.code === "unavailable"
      && /local event intake is unavailable/.test(error.message),
  );
});

test("the event help page renders without a gateway or configuration", { timeout: 30_000 }, async (t) => {
  const direct = await runCliProcess(t, ["event", "--help"]);
  assert.deepEqual({ code: direct.code, signal: direct.signal }, { code: 0, signal: null }, direct.stderr);
  assert.equal(direct.stderr, "", "a help page is not a diagnostic");
  assert.match(direct.stdout, /Usage: pedellus event emit --source <name> --key <dedupe-key>/);
  assert.match(direct.stdout, /--payload-stdin/);
  assert.match(direct.stdout, /pedellus event emit --source ci --key run-1/);

  const explicit = await runCliProcess(t, ["help", "event"]);
  assert.deepEqual({ code: explicit.code, signal: explicit.signal }, { code: 0, signal: null }, explicit.stderr);
  assert.equal(explicit.stdout, direct.stdout, "both help spellings print the same page");
});

test("pedellus event emit reaches the local socket and prints the receipt", { timeout: 30_000 }, async (t) => {
  const host = await localHost(t, { emitEvent: async () => ACCEPTED, withConfig: true });
  const run = await runCliProcess(t, [
    "event", "emit", "--config", host.configFile, "--source", "ci", "--key", "run-1", "--payload", "ok",
  ]);
  assert.deepEqual({ code: run.code, signal: run.signal }, { code: 0, signal: null }, run.stderr);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "Event accepted: 1 matched, 1 admitted, 0 skipped, 0 deduplicated.\n");
  assert.deepEqual(host.calls, [{ source: "ci", key: "run-1", payload: "ok" }],
    "the child connected to this socket and sent exactly the parsed event");
});

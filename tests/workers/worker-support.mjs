// Shared support for the split background-worker behavior suites: the real Gateway over temporary
// workspaces with a faux provider, plus event-driven waits. No helper here reads the real clock;
// node:test's per-test timeout bounds a missing event and the original suite keeps its own timed
// helpers for the allow-listed entries.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL("../../", import.meta.url).pathname;
export const modules = join(packageRoot, "node_modules/@earendil-works");
export const [
  { parseConfig },
  { openGateway },
  {
    WORKER_TASK_NAME,
    WorkerRecordsDoc,
    createWorkerFoundation,
    resolveWorkerTarget,
    workerResultRequestId,
    workerSteerRequestId,
    workerTaskPrompt,
  },
  { WORKER_TOOL_NAME, createWorkerTool },
  { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall },
  { BACKGROUND_CONTEXT },
  { AgentDoc, InboxDoc },
  { ConfigToolCaptureDoc },
  { CODEMODE_TOOL_NAME },
  { waitForTurnAnswer },
  { workerTask },
  { InterruptedRunReportsDoc, addInterruptedRunReport },
] = await Promise.all([
  import(new URL("../../dist/config/index.js", import.meta.url).href),
  import(new URL("../../dist/gateway/index.js", import.meta.url).href),
  import(new URL("../../dist/automation/workers/worker-task.js", import.meta.url).href),
  import(new URL("../../dist/automation/workers/tool.js", import.meta.url).href),
  import(`${modules}/pi-ai/dist/index.js`),
  import(`${modules}/chord/dist/context/index.js`),
  import(`${modules}/pi-durable/dist/index.js`),
  import(new URL("../../dist/tools/index.js", import.meta.url).href),
  import(new URL("../../dist/shared/codemode.js", import.meta.url).href),
  import(new URL("../../dist/shared/background.js", import.meta.url).href),
  import(new URL("../../dist/channels/app/app-tasks.js", import.meta.url).href),
  import(new URL("../../dist/shared/recovery/index.js", import.meta.url).href),
]);
export const { WORKER_INPUT_ENTRY_KIND, WORKER_RESULT_ENTRY_KIND, WORKER_STEER_ENTRY_KIND } = await import(
  new URL("../../dist/types/entry-kinds.js", import.meta.url).href
);

export const context = BACKGROUND_CONTEXT;
export const WAIT_MS = 15_000;
export const ORIGIN = "telegram:11:chat:501";
export const ELSEWHERE = "telegram:11:chat:502";
export { spawn };

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Await a test promise; node:test's per-test timeout is the bound for a missing event. */
export function within(promise, _ms, _label) {
  return promise;
}

/** Resolve on the next matching commit; always disposable. */
export function changeWatcher(harness, predicate, label) {
  void label;
  let settled = false;
  let settle;
  const promise = new Promise((resolveWatcher, reject) => {
    settle = {
      resolve: (publication) => {
        if (settled) return;
        settled = true;
        resolveWatcher(publication);
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      },
    };
  });
  void promise.catch(() => undefined);
  const unsubscribe = harness.observeCommits({ advance: (publication) => {
    try {
      if (predicate(publication.changes)) settle.resolve(publication);
    } catch (error) {
      settle.reject(error);
    }
  }, end: () => {} });
  return {
    promise,
    stop() {
      settled = true;
      unsubscribe.detach();
    },
  };
}

/** Bounded poll for durable state that a later commit records; the test timeout bounds it. */
export async function waitFor(predicate, label) {
  for (;;) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
    void label;
  }
}

export const workerResultCommitted = (conversationId) => (changes) => changes.some((change) =>
  change.type === "entry"
  && change.value.conversationId === conversationId
  && change.value.kind === WORKER_RESULT_ENTRY_KIND);

export const workerResultWatcher = (harness, conversationId, label) =>
  changeWatcher(harness, workerResultCommitted(conversationId), label);

export function workerResultEntry(publication, conversationId) {
  return publication.changes.find((change) => change.type === "entry"
    && change.value.conversationId === conversationId
    && change.value.kind === WORKER_RESULT_ENTRY_KIND)?.value;
}

export function messageText(message) {
  if (typeof message?.content === "string") return message.content;
  return (Array.isArray(message?.content) ? message.content : [])
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("");
}

export function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user") continue;
    return typeof message.content === "string"
      ? message.content
      : (message.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}

export function transcriptText(messages) {
  return JSON.stringify(messages);
}

export function toolOutput(result) {
  return (result.output ?? []).map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

export async function run(command, args, cwd) {
  await new Promise((resolve, reject) => {
    execFile(command, args, { cwd, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${command} ${args.join(" ")} failed: ${stderr || stdout}`));
      else resolve();
    });
  });
}

export const git = (cwd, ...args) => run("git", [
  "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "commit.gpgsign=false",
  ...args,
], cwd);

export async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function fixtureWorkspace({ git: useGit = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nanobot-workers-"));
  const workspace = join(directory, "workspace");
  const dataDir = join(directory, "state");
  await mkdir(workspace);
  await writeFile(join(workspace, "note.txt"), "WORKER-NOTE-CONTENT\n");
  if (useGit) {
    await git(workspace, "init", "-q", "-b", "main");
    await git(workspace, "add", "note.txt");
    await git(workspace, "commit", "-q", "-m", "base");
  }
  return { directory, workspace, dataDir };
}

export async function syntheticStore(fixture, dispatcher, overrides = {}) {
  const faux = fauxProvider({ provider: "worker-fixture", models: [{ id: "synthetic", name: "Synthetic" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 60 }, () => dispatcher));
  const model = { provider: "worker-fixture", modelId: "synthetic" };
  const config = parseConfig({
    workspace: fixture.workspace,
    dataDir: fixture.dataDir,
    model,
    allowedModels: [model],
    toolAllowlist: ["read", "write"],
    workers: { enabled: true },
    ...overrides,
  }, fixture.directory);
  const gateway = await openGateway(config, context, { models });
  return { faux, models, config, gateway };
}


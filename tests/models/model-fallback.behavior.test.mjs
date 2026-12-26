import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const pkg = resolve(import.meta.dirname, "../..");
const ai = `${pkg}/node_modules/@earendil-works/pi-ai/dist`;
const { openGateway } = await import(pathToFileURL(`${pkg}/dist/gateway/index.js`).href);
const { parseConfig } = await import(pathToFileURL(`${pkg}/dist/config/index.js`).href);
const { createModels, fauxAssistantMessage, fauxProvider } = await import(pathToFileURL(`${ai}/index.js`).href);
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(`${pkg}/node_modules/@earendil-works/chord/dist/context/index.js`).href);

const QUOTA = "429 insufficient_quota: You exceeded your current quota";

/** `alpha` answers with `primary(n)` for its n-th call; `beta` always answers. */
function buildProvider(primary) {
  const provider = fauxProvider({ provider: "fixture", models: [
    { id: "alpha", name: "Alpha", reasoning: true },
    { id: "beta", name: "Beta", reasoning: true },
  ] });
  const models = createModels();
  models.setProvider(provider.provider);
  const calls = [];
  const dispatcher = (_transcript, options, _state, model) => {
    provider.appendResponses([dispatcher]);
    calls.push(`${model.id}/${options?.reasoning ?? "off"}`);
    return model.id === "alpha" ? primary(calls.length) : fauxAssistantMessage("fallback answer");
  };
  provider.setResponses([dispatcher]);
  return { models, calls };
}

const roots = [];
async function config(extra = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "pedellus-model-fallback-"));
  roots.push(root);
  await mkdir(resolve(root, "workspace"));
  return parseConfig({
    workspace: "workspace",
    dataDir: "state",
    modelPresets: {
      main: { provider: "fixture", modelId: "alpha", thinkingLevel: "high" },
      backup: { provider: "fixture", modelId: "beta", thinkingLevel: "low" },
    },
    modelPreset: "main",
    fallbackPreset: "backup",
    ...extra,
  }, root);
}

test.after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test("fallbackPreset is validated against the preset catalog", { timeout: 10_000 }, async () => {
  await assert.rejects(config({ fallbackPreset: "missing" }), /fallbackPreset must name an entry/);
  assert.throws(() => parseConfig({
    workspace: "w", dataDir: "d", model: { provider: "fixture", modelId: "alpha" }, fallbackPreset: "backup",
  }), /fallbackPreset requires modelPresets/);
});

async function turn(models, requestId) {
  const gateway = await openGateway(await config(), context, { models, agentHistory: false });
  try {
    const conversation = await gateway.conversationFor(`telegram:${requestId}`, context);
    const submission = await conversation.submit({ type: "input", content: "hi", requestId }, context);
    return await submission.wait(context);
  } finally {
    await gateway.close(context);
  }
}

test("an output-free provider error is answered by the fallback preset at its own level", { timeout: 10_000 }, async () => {
  const { models, calls } = buildProvider(() => fauxAssistantMessage([], { stopReason: "error", errorMessage: QUOTA }));
  const settled = await turn(models, "fallback-used");
  assert.equal(settled.status, "done");
  assert.deepEqual(calls, ["alpha/high", "beta/low"]);
});

test("an error after streamed content is never resent to the fallback", { timeout: 10_000 }, async () => {
  const { models, calls } = buildProvider(() => fauxAssistantMessage("partial", { stopReason: "error", errorMessage: QUOTA }));
  const settled = await turn(models, "fallback-skipped");
  assert.equal(settled.status, "unanswered");
  assert.equal(settled.reason, "model_error");
  assert.deepEqual(calls, ["alpha/high"]);
});

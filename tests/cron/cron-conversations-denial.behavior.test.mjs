// Gateway-level cron conversation denial: a conversation marked as cron automation stays denied
// even when the gateway reopens with cron disabled, and channel-state conversations never receive
// cron ownership or the cron tool. These cases drive the real Gateway over a disposable store.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { scheduledContent } from "../fixtures/cron-input.mjs";

const pkg = process.env.PI_MODEL_CANDIDATE ?? resolve(import.meta.dirname, "../..");
const ai = `${pkg}/node_modules/@earendil-works/pi-ai/dist`;
const chord = `${pkg}/node_modules/@earendil-works/chord/dist`;
const durable = `${pkg}/node_modules/@earendil-works/pi-durable/dist`;
const load = (path) => import(pathToFileURL(path).href);

const { CRON_JOBS_KIND } = await load(`${pkg}/dist/automation/cron/cron.js`);
const { AgentDoc, ROOT_CONVERSATION_ID, configure, createRegistry, defineDoc } = await load(`${durable}/index.js`);
const { BACKGROUND_CONTEXT } = await load(`${chord}/context/index.js`);
const { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } = await load(`${ai}/index.js`);
const context = BACKGROUND_CONTEXT;
const MODEL = { id: "synthetic", name: "Synthetic" };
const temp = (prefix) => mkdtemp(resolve(tmpdir(), prefix));

/** The stored session map, as the gateway's own doc kind, for seeding a forged mapping. */
const SessionMap = defineDoc({
  kind: "nanobot.session-map",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ sessions: {} }),
  checkpointWhen: () => true,
});
/** The stored key for one session key, as the gateway encodes it. */
const mappedKey = (sessionKey) => `k:${Buffer.from(sessionKey, "utf8").toString("base64url")}`;

/** The user text of the last request in one recorded provider call, for context assertions. */
function userTexts(messages) {
  const texts = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user") continue;
    texts.push(typeof message.content === "string"
      ? message.content
      : (message.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""));
  }
  return texts;
}

/** The tools one conversation's agent offers, by registration name. */
const offeredToolNames = (agent) => (agent.tools ?? [])
  .map((tool) => (typeof tool === "string" ? tool : tool.name));

/** Resolve on the next matching commit; the test timeout bounds a missing one. */
function changeWatcher(harness, predicate, label) {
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
  }, end: () => {}});
  return {
    promise,
    stop() {
      settled = true;
      unsubscribe.detach();
    },
  };
}

test("a forged mapping to a marked automation conversation stays denied even when reopened with cron disabled", { timeout: 30_000 }, async () => {
  const { openGateway } = await load(`${pkg}/dist/gateway/index.js`);
  const { parseConfig } = await load(`${pkg}/dist/config/index.js`);
  const directory = await temp("nanobot-cron-forged-disabled-");
  try {
    const workspace = resolve(directory, "workspace");
    await mkdir(workspace);
    const providerId = "cron-forged-disabled-faux";
    const model = { provider: providerId, modelId: "synthetic" };
    const baseConfig = {
      workspace,
      dataDir: resolve(directory, "state"),
      model,
      allowedModels: [model],
      toolAllowlist: ["read"],
      episodeSummary: { enabled: false },
    };
    const provider = fauxProvider({ provider: providerId, models: [MODEL] });
    let addIssued = false;
    provider.setResponses(Array.from({ length: 8 }, () => (transcript) => {
      const input = userTexts(transcript.messages)[0];
      if (input === scheduledContent("forged disabled probe")) return fauxAssistantMessage("FORGED-PROBE-ANSWER");
      if (input === "schedule forged disabled probe" && !addIssued) {
        addIssued = true;
        return fauxAssistantMessage([
          fauxToolCall("cron", { action: "add", message: "forged disabled probe", after_seconds: 1 }, { id: "forged-disabled-add" }),
        ], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("Scheduled.");
    }));
    const models = createModels();
    models.setProvider(provider.provider);

    let automationId;
    const first = await openGateway(
      parseConfig({ ...baseConfig, cron: { enabled: true, timeZone: "UTC" } }, directory),
      context,
      { models },
    );
    try {
      const chat = await first.conversationFor("cron-conversations:forged-disabled-origin", context);
      const settledWatcher = changeWatcher(first.harness, (changes) => changes.some((change) => {
        if (change.type !== "document" || change.record.kind !== CRON_JOBS_KIND
          || change.conversationId !== chat.id || change.value === null) return false;
        return Array.isArray(change.value.jobs)
          && change.value.jobs.some((job) => job.lastOutcome?.status === "ok");
      }), "forged disabled probe run to settle");
      try {
        const submission = await chat.submit(
          { type: "input", content: "schedule forged disabled probe", requestId: "forged-disabled-req" },
          context,
        );
        assert.equal((await submission.wait(context)).status, "done");
        const publication = await settledWatcher.promise;
        automationId = publication.changes.find((change) =>
          change.type === "document" && change.record.kind === CRON_JOBS_KIND
          && change.conversationId === chat.id)?.value?.jobs[0]?.lastOutcome?.conversationId;
        assert.equal(typeof automationId, "number");
      } finally {
        settledWatcher.stop();
      }
      // Forge a SessionMap entry pointing a chat key directly at the marked automation conversation.
      await first.harness.commit(async (tx) => {
        const map = await tx.doc(SessionMap, ROOT_CONVERSATION_ID);
        map.sessions[mappedKey("telegram:7:chat:forged-automation")] = automationId;
      }, context);
    } finally {
      await first.close(context);
    }

    // Reopen with cron disabled: CronConversationDoc denial classification must still be restored,
    // so the forged mapping never gains ask_user, coding tools, or foreground chat admission.
    const second = await openGateway(parseConfig(baseConfig, directory), context, { models, agentHistory: false });
    try {
      const agent = await second.harness.snapshot(AgentDoc, automationId, context);
      assert.deepEqual(offeredToolNames(agent), [],
        "marked automation conversation keeps no tools when reopened with cron disabled");
      assert.deepEqual(agent?.modelTools ?? [], [],
        "marked automation conversation keeps no modelTools when reopened with cron disabled");
      await assert.rejects(
        () => second.conversationFor("telegram:7:chat:forged-automation", context),
        /automation/i,
        "forged chat key naming a marked automation conversation is rejected even when cron is disabled",
      );
    } finally {
      await second.close(context);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("channel state conversations never receive cron ownership or the cron tool, live or after reopen", { timeout: 30_000 }, async () => {
  const { openGateway } = await load(`${pkg}/dist/gateway/index.js`);
  const { parseConfig } = await load(`${pkg}/dist/config/index.js`);
  const extensionNames = (agent) => (agent?.extensions ?? []).map((ext) => (typeof ext === "string" ? ext : ext.name));
  const directory = await temp("nanobot-cron-channel-state-");
  try {
    const workspace = resolve(directory, "workspace");
    await mkdir(workspace);
    const providerId = "cron-channel-state-faux";
    const model = { provider: providerId, modelId: "synthetic" };
    const config = parseConfig({
      workspace,
      dataDir: resolve(directory, "state"),
      model,
      allowedModels: [model],
      toolAllowlist: ["read"],
      cron: { enabled: true, timeZone: "UTC" },
      episodeSummary: { enabled: false },
    }, directory);
    const provider = fauxProvider({ provider: providerId, models: [MODEL] });
    const models = createModels();
    models.setProvider(provider.provider);

    let stateId;
    const first = await openGateway(config, context, { models });
    try {
      const chat = await first.conversationFor("telegram:7:chat:501", context);
      assert.ok(offeredToolNames(await chat.agent(context)).includes("cron"), "ordinary mapped chat gets cron");

      const state = await first.conversationFor("telegram:7:channel-state", context);
      stateId = state.id;
      const stateAgent = await first.harness.snapshot(AgentDoc, stateId, context);
      assert.deepEqual(offeredToolNames(stateAgent), [], "channel state conversation gets no tools (including cron)");
      assert.deepEqual(stateAgent?.modelTools ?? [], [], "channel state conversation gets no modelTools");
      const exts = extensionNames(stateAgent);
      assert.ok(!exts.some((name) => name.includes("cron")), `channel state conversation gets no cron extensions: ${exts}`);
    } finally {
      await first.close(context);
    }

    const second = await openGateway(config, context, { models });
    try {
      const reopenedStateAgent = await second.harness.snapshot(AgentDoc, stateId, context);
      assert.deepEqual(offeredToolNames(reopenedStateAgent), [], "reopened channel state conversation keeps no tools");
      assert.deepEqual(reopenedStateAgent?.modelTools ?? [], [], "reopened channel state conversation keeps no modelTools");
      const exts = extensionNames(reopenedStateAgent);
      assert.ok(!exts.some((name) => name.includes("cron")), `reopened channel state conversation keeps no cron extensions: ${exts}`);
    } finally {
      await second.close(context);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

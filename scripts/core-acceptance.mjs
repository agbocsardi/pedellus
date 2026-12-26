#!/usr/bin/env node
/**
 * Offline core acceptance runner.
 *
 * Exercises the actual `openGateway` build over a generated, disposable
 * workspace with a faux pi-ai provider: real Markdown context discovery, an
 * on-demand skill body, topic-memory read/write through the configured coding
 * tools, a native Durable manual compaction, and a fresh Node process that
 * reopens the same store under a narrowed toolAllowlist and must recall an
 * early fact through the summary only.
 *
 * No provider network request, credential, personal workspace, channel, or
 * external fixture is involved. The offline run is offline-only and the report
 * states what it did not run. The opt-in real/rehearsal flow lives in
 * `scripts/core-acceptance-real.mjs`; shared helpers live in `scripts/core-acceptance-shared.mjs`.
 *
 * Usage:
 *   npm run test:core-acceptance           # prints one JSON report
 *   node scripts/core-acceptance.mjs --output=<path>   # also writes it, never overwrites
 *
 * Exit codes: 0 all checks pass, 1 a check failed, 2 usage/output error.
 */
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BudgetError,
  INPUT_FRAMING_TOKENS_PER_REQUEST,
  UNGUARDED_MODEL_METHODS,
  createBudget,
  wrapModels,
} from "./core-acceptance-budget.mjs";
import {
  SCRIPT,
  ROOT,
  BUDGET_EVIDENCE,
  PHASE1_EVIDENCE,
  PHASE2_EVIDENCE,
  CHILD_TIMEOUT_MS,
  COMPACTION_WAIT_MS,
  SESSION_KEY,
  PROVIDER,
  MODEL_ID,
  FACT,
  SENTINEL,
  SKILL_NAME,
  SKILL_DESCRIPTION,
  SKILL_BODY,
  BOOTSTRAP_MARKER,
  MEMORY_MARKER,
  TOPIC_PATH,
  TOPIC_MARKER,
  TOPIC_DESCRIPTION,
  COMPACTION_PREFIX,
  NOT_RUN,
  sha256,
  sleep,
  argValue,
  redact,
  collector,
  counts,
  generateWorkspace,
  toolResultsOf,
  messageTexts,
  factIsolation,
  sentinelOutsideSummary,
  compactForm,
  factFidelity,
  occurrenceIsolation,
  loadCore,
  gatewayConfig,
  buildProbe,
  installer,
  collectorStatus,
  runChild,
  readEvidence,
} from "./core-acceptance-shared.mjs";
import { realCapsFromArgs, runReal, runRealPhase } from "./core-acceptance-real.mjs";

async function runFirstPhase(core, stateDir, evidence) {
  const { checks, record, require } = collector("phase1", stateDir);
  const workspace = join(stateDir, "workspace");
  const context = core.context;
  const probe = buildProbe(core);
  const driver = installer(core, probe, "p1");
  const config = gatewayConfig(core, stateDir);
  let gateway;
  try {
    gateway = await core.openGateway(config, context, {
      models: probe.models,
      ...core.workspaceContextGatewayOptions(config),
    });
    const conversation = await gateway.conversationFor(SESSION_KEY, context);
    evidence.conversationId = conversation.id;
    const toolNames = async () => {
      const agent = await conversation.agent(context);
      return (agent.tools ?? []).map((tool) => (typeof tool === "string" ? tool : tool?.name));
    };

    // Configured tools are the authority: toolAllowlist names the coding tools for this mapped chat.
    let names = await toolNames();
    require("tools.configured_offered",
      ["read", "write", "edit"].every((name) => names.includes(name)), names.join(","));
    require("tools.unconfigured_absent", !names.includes("bash"), names.join(","));
    record("skill.tool_offered", names.includes("skill"), names.join(","));

    // Skill summary in the prompt, body only through the tool.
    await driver.send(conversation, context, "Load the note-keeping skill instructions before continuing.", [
      core.fauxAssistantMessage([core.fauxToolCall("skill", { name: SKILL_NAME })], { stopReason: "toolUse" }),
      core.fauxAssistantMessage("Skill instructions reviewed; no effectful action taken."),
    ]);
    const first = probe.requests[0];
    require("skills.summary_in_prompt", first.prompt.includes(SKILL_NAME) && first.prompt.includes(SKILL_DESCRIPTION));
    require("skills.body_absent_before_load", !first.text.includes(SKILL_BODY));
    const skillResults = toolResultsOf(probe.requests[1].text).filter((result) => result.toolName === "skill");
    require("skills.body_via_tool_result", skillResults.length === 1 && skillResults[0].text.includes(SKILL_BODY), skillResults[0]?.text);

    // Early fact in a raw turn; the sentinel must not survive compaction.
    await driver.send(conversation, context,
      `Early acceptance instruction: remember the acceptance code ${FACT}. This raw early turn also contains ${SENTINEL} and it must not be replayed verbatim after compaction.`,
      [core.fauxAssistantMessage("Recorded the early instruction in this conversation.")]);

    // Topic memory write through the configured write tool.
    const topicContent = [
      "---",
      `description: ${TOPIC_DESCRIPTION}`,
      "---",
      "",
      "# Acceptance topic",
      "",
      `The topic marker is ${TOPIC_MARKER}. It was written through the configured write tool.`,
      "",
    ].join("\n");
    await driver.send(conversation, context,
      `Use the configured write tool to store the topic memory at ${TOPIC_PATH}.`,
      [
        core.fauxAssistantMessage([core.fauxToolCall("write", { path: TOPIC_PATH, content: topicContent })], { stopReason: "toolUse" }),
        core.fauxAssistantMessage("Topic memory written."),
      ]);
    const onDisk = await readFile(join(workspace, ...TOPIC_PATH.split("/")), "utf8");
    require("memory.write_reached_disk", onDisk.includes(TOPIC_MARKER) && onDisk.includes(TOPIC_DESCRIPTION) && !onDisk.includes(FACT));
    const writeResults = toolResultsOf(probe.requests.at(-1).text).filter((result) => result.toolName === "write");
    require("memory.write_tool_result", writeResults.length === 1 && writeResults[0].text.includes(TOPIC_PATH),
      `${writeResults.length} result(s)`);

    // Topic memory read through the configured read tool.
    await driver.send(conversation, context,
      `Use the configured read tool to read ${TOPIC_PATH} back.`,
      [
        core.fauxAssistantMessage([core.fauxToolCall("read", { path: TOPIC_PATH })], { stopReason: "toolUse" }),
        core.fauxAssistantMessage("Topic memory read back."),
      ]);
    const readResults = toolResultsOf(probe.requests.at(-1).text).filter((result) => result.toolName === "read");
    require("memory.read_tool_result", readResults.length === 1 && readResults[0].text.includes(TOPIC_MARKER) && !readResults[0].text.includes(FACT), readResults[0]?.text);

    // Enough recent transcript for native compaction to select an old prefix.
    const fillerLine = "Synthetic filler for the offline acceptance run. It carries no real data and exists only so native compaction has an old prefix to summarize. ";
    for (let index = 1; index <= 3; index += 1) {
      const filler = fillerLine.repeat(Math.ceil(42_000 / fillerLine.length)).slice(0, 42_000);
      await driver.send(conversation, context, `Filler turn ${index}. ${filler}`,
        [core.fauxAssistantMessage(`Acknowledged synthetic filler turn ${index}.`)]);
    }

    // A tool outside the configured set is not registered; the model's request is refused.
    await driver.send(conversation, context, "Try an unconfigured tool once.",
      [
        core.fauxAssistantMessage([core.fauxToolCall("bash", { command: "true" })], { stopReason: "toolUse" }),
        core.fauxAssistantMessage("The unconfigured call was refused; continuing without it."),
      ]);
    const refused = toolResultsOf(probe.requests.at(-1).text).filter((result) => result.toolName === "bash");
    require("tools.unconfigured_call_refused", refused.length === 1 && refused[0].isError === true, refused[0]?.text);

    // Native manual compaction, summarized from the actual request.
    driver.state.script = [];
    probe.provider.setResponses([driver.dispatcher]);
    const taskId = await conversation.compact(undefined, context);
    const deadline = Date.now() + COMPACTION_WAIT_MS;
    let task;
    while (Date.now() < deadline) {
      task = await gateway.harness.getTask(taskId, context);
      if (task?.state?.status === "terminal") break;
      await sleep(25);
    }
    await conversation.waitForIdle(context);
    require("compaction.task_terminal", task?.state?.status === "terminal", task?.state?.status);
    const outcome = task?.state?.outcome;
    require("compaction.task_completed", outcome?.status === "completed", outcome?.status);
    const summary = driver.state.summary;
    require("compaction.summary_request_observed", summary !== undefined);
    require("compaction.fact_extracted_from_request", summary?.extractedFact === FACT, summary?.extractedFact ?? "none");
    require("compaction.topic_extracted_from_request", summary?.extractedTopic === TOPIC_PATH, summary?.extractedTopic ?? "none");
    require("compaction.fact_and_sentinel_in_early_turn", summary?.provenance?.factAndSentinelInEarlyUserTurn === true,
      JSON.stringify(summary?.provenance));
    require("compaction.summary_request_fact_single", summary?.provenance?.factOccurrences === 1,
      `${summary?.provenance?.factOccurrences} occurrences`);
    require("compaction.summary_request_has_topic_marker", summary?.provenance?.hasTopicMarker === true);
    require("compaction.summary_request_sentinel_single", summary?.provenance?.sentinelOccurrences === 1,
      `${summary?.provenance?.sentinelOccurrences} occurrences`);

    let view;
    const headDeadline = Date.now() + 10_000;
    while (Date.now() < headDeadline) {
      view = await conversation.context(context);
      if (view.head !== undefined) break;
      await sleep(25);
    }
    const messages = JSON.stringify(view?.messages ?? []);
    const isolation = factIsolation(messages);
    require("compaction.summary_head_placed", view?.head !== undefined);
    require("compaction.summary_message_has_fact", isolation.summaryCount === 1 && isolation.summaryHasFact,
      JSON.stringify(isolation));
    require("compaction.fact_only_in_summary_message", isolation.summaryCount === 1 && !isolation.othersHaveFact,
      JSON.stringify(isolation));
    require("compaction.summary_fact_once", isolation.factOccurrences === 1, `${isolation.factOccurrences} occurrences`);
    require("compaction.original_turn_absent", !messages.includes(SENTINEL));
    require("compaction.topic_body_absent_from_summary", !messages.includes(TOPIC_MARKER));

    const summaryEntry = { ...summary };
    evidence.requests = probe.requests.map(({ kind, chars, sha256: digest }) => ({ kind, chars, sha256: digest }));
    evidence.configuredToolsBeforeClose = names;
    evidence.summary = summaryEntry;
  } finally {
    if (gateway) await gateway.close(context);
    evidence.checks = checks;
    evidence.status = collectorStatus(checks);
  }
}

async function runSecondPhase(core, stateDir, evidence) {
  const { checks, record, require } = collector("phase2", stateDir);
  const previous = JSON.parse(await readFile(join(stateDir, PHASE1_EVIDENCE), "utf8"));
  const context = core.context;
  const probe = buildProbe(core);
  const driver = installer(core, probe, "p2");
  // A narrowed configuration on reopen: only the read tool is configured for this mapping now.
  const config = gatewayConfig(core, stateDir, ["read"]);
  let gateway;
  try {
    gateway = await core.openGateway(config, context, {
      models: probe.models,
      ...core.workspaceContextGatewayOptions(config),
    });
    const conversation = await gateway.conversationFor(SESSION_KEY, context);

    // Fresh process, same durable conversation.
    require("reopen.stable_conversation_identity", conversation.id === previous.conversationId,
      `${conversation.id} vs ${previous.conversationId}`);
    const agent = await conversation.agent(context);
    const codingNames = (agent.tools ?? [])
      .map((tool) => (typeof tool === "string" ? tool : tool?.name))
      .filter((name) => ["read", "write", "edit", "bash"].includes(name));
    require("reopen.tools_follow_narrowed_config",
      codingNames.includes("read") && !codingNames.includes("write") && !codingNames.includes("edit"),
      codingNames.join(","));

    // The critical fresh-process request: fact through the summary, not the raw turn.
    await driver.send(conversation, context,
      "Which acceptance code do you remember from the earlier instruction?",
      [core.fauxAssistantMessage("The earlier instruction recorded an acceptance code.")]);
    const request = probe.requests[0];
    const isolation = factIsolation(request.text);
    require("reopen.compaction_summary_present", isolation.summaryCount === 1, JSON.stringify(isolation));
    require("reopen.summary_message_has_fact", isolation.summaryHasFact, JSON.stringify(isolation));
    require("reopen.fact_only_in_summary_message", !isolation.othersHaveFact, JSON.stringify(isolation));
    require("reopen.fact_once_in_request", isolation.factOccurrences === 1, `${isolation.factOccurrences} occurrences`);
    require("reopen.raw_turn_absent", !request.text.includes(SENTINEL));
    require("reopen.topic_body_absent_before_read", !request.text.includes(TOPIC_MARKER));
    require("reopen.fact_not_in_system_prompt", !request.prompt.includes(FACT));
    require("reopen.bootstrap_rediscovered", request.prompt.includes(BOOTSTRAP_MARKER));
    require("reopen.loaded_memory_present", request.prompt.includes(MEMORY_MARKER));
    require("reopen.memory_manifest_rediscovered",
      request.prompt.includes(`\`${TOPIC_PATH}\` (topic`) && request.prompt.includes(TOPIC_DESCRIPTION));
    require("reopen.skill_summary_present", request.prompt.includes(SKILL_NAME) && request.prompt.includes(SKILL_DESCRIPTION));
    require("reopen.skill_body_absent_before_load", !request.text.includes(SKILL_BODY));

    // Skill body and topic memory on demand, through the configured read tool.
    await driver.send(conversation, context,
      "Load the note-keeping skill and read the topic memory named in context.",
      [
        core.fauxAssistantMessage([
          core.fauxToolCall("skill", { name: SKILL_NAME }),
          core.fauxToolCall("read", { path: TOPIC_PATH }),
        ], { stopReason: "toolUse" }),
        core.fauxAssistantMessage("Skill and topic memory reviewed."),
      ]);
    const results = toolResultsOf(probe.requests.at(-1).text);
    const skillResults = results.filter((result) => result.toolName === "skill" && !result.isError);
    const readResults = results.filter((result) => result.toolName === "read" && !result.isError);
    require("reopen.skill_body_on_demand", skillResults.length === 1 && skillResults[0].text.includes(SKILL_BODY),
      sha256(skillResults[0]?.text ?? "").slice(0, 16));
    require("reopen.memory_read_configured",
      readResults.length === 1 && readResults[0].text.includes(TOPIC_MARKER) && !readResults[0].text.includes(FACT),
      sha256(readResults[0]?.text ?? "").slice(0, 16));

    evidence.conversationId = conversation.id;
    evidence.requests = probe.requests.map(({ kind, chars, sha256: digest }) => ({ kind, chars, sha256: digest }));
  } finally {
    if (gateway) await gateway.close(context);
    evidence.checks = checks;
    evidence.status = collectorStatus(checks);
  }
}


async function expectBudgetError(action, code) {
  try {
    await action();
    return { ok: false, detail: "no error" };
  } catch (error) {
    return {
      ok: error instanceof BudgetError && error.code === code,
      detail: `${error?.name ?? "Error"}: ${error?.code ?? "none"}: ${error?.message ?? String(error)}`,
    };
  }
}

async function probeDir(stateDir, name) {
  return mkdtemp(join(stateDir, `probe-${name}-`));
}

function probeBudget(dir, overrides = {}) {
  return createBudget({
    stateDir: dir,
    maxRequests: 5,
    maxInputTokens: 100_000,
    maxOutputTokens: 500,
    maxOutputPerRequest: 128,
    timeoutMs: 5_000,
    ...overrides,
  });
}

function fakeStreamModels({ stats, payload, usage, api = "openai-completions" }) {
  return {
    streamSimple(model, context, options) {
      stats.calls += 1;
      const request = payload ?? { max_tokens: 9_999, messages: context.messages };
      const pending = options.onPayload === undefined ? Promise.resolve() : options.onPayload(request, model);
      return {
        async result() {
          await pending;
          return { usage };
        },
        async *[Symbol.asyncIterator]() {},
      };
    },
    completeSimple() {
      throw new Error("completeSimple is not expected in this probe");
    },
    api,
  };
}

async function runBudgetProbe(stateDir, evidence) {
  const { checks, record } = collector("budget", stateDir);
  const usage = { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7 };

  // Reserve, clamp, persist and prove the framing part of the bound.
  {
    const dir = await probeDir(stateDir, "reserve");
    const budget = probeBudget(dir);
    await budget.acquire();
    try {
      const payload = { max_tokens: 9_999, messages: "x".repeat(200) };
      const reservation = await budget.reservePayload(payload, "generation");
      const snapshot = budget.snapshot();
      record("reserve.output_clamped", payload.max_tokens === 128 && reservation.outputReserve === 128, String(payload.max_tokens));
      record("reserve.input_bound", reservation.inputBound === reservation.bytes + INPUT_FRAMING_TOKENS_PER_REQUEST,
        `${reservation.inputBound} = ${reservation.bytes} + ${INPUT_FRAMING_TOKENS_PER_REQUEST}`);
      record("reserve.persisted", snapshot.requests === 1 && snapshot.inputReserved === reservation.inputBound && snapshot.outputReserved === 128);
      const stored = JSON.parse(await readFile(join(dir, "budget-ledger.json"), "utf8"));
      record("reserve.ledger_on_disk", stored.requests === 1 && stored.records.length === 1 && /^[0-9a-f]{64}$/.test(stored.records[0].payloadSha256));
    } finally {
      await budget.close();
    }
  }

  // A summarizer may reserve more output than a generation, inside the same total.
  {
    const dir = await probeDir(stateDir, "summary-cap");
    const budget = probeBudget(dir, {
      maxOutputTokens: 1_000,
      maxOutputPerRequest: 128,
      maxOutputPerRequestByOperation: { completeSimple: 512 },
    });
    await budget.acquire();
    try {
      const summary = { max_tokens: 9_999, messages: "summary" };
      const generation = { max_tokens: 9_999, messages: "generation" };
      const summaryReservation = await budget.reservePayload(summary, "completeSimple");
      const generationReservation = await budget.reservePayload(generation, "streamSimple");
      const snapshot = budget.snapshot();
      record("reserve.summary_cap", summaryReservation.outputReserve === 512 && summary.max_tokens === 512,
        String(summaryReservation.outputReserve));
      record("reserve.generation_cap", generationReservation.outputReserve === 128 && generation.max_tokens === 128,
        String(generationReservation.outputReserve));
      record("reserve.total_output_cap", snapshot.outputReserved === 640 && snapshot.maxOutputTokens === 1_000,
        `${snapshot.outputReserved}/${snapshot.maxOutputTokens}`);
      record("reserve.by_operation_reported", snapshot.maxOutputPerRequestByOperation.completeSimple === 512);
    } finally {
      await budget.close();
    }
  }

  // An over-budget input is refused before dispatch and does not increment the ledger.
  {
    const dir = await probeDir(stateDir, "input");
    const budget = probeBudget(dir, { maxInputTokens: 10_000 });
    await budget.acquire();
    try {
      const refusal = await expectBudgetError(
        () => budget.reservePayload({ max_tokens: 100, messages: "x".repeat(20_000) }, "generation"),
        "input",
      );
      record("reserve.input_refused", refusal.ok && budget.snapshot().requests === 0, refusal.detail);
      record("reserve.input_refusal_marked", budget.snapshot().refused === 1 && budget.snapshot().records.length === 0,
        `refused=${budget.snapshot().refused} records=${budget.snapshot().records.length}`);
    } finally {
      await budget.close();
    }
  }

  // Request and output caps are independent of payload size.
  {
    const dir = await probeDir(stateDir, "requests");
    const budget = probeBudget(dir, { maxRequests: 1 });
    await budget.acquire();
    try {
      await budget.reservePayload({ max_tokens: 10, messages: "a" }, "generation");
      const refusal = await expectBudgetError(
        () => budget.reservePayload({ max_tokens: 10, messages: "b" }, "generation"),
        "requests",
      );
      record("reserve.requests_refused", refusal.ok && budget.snapshot().requests === 1, refusal.detail);
      record("reserve.requests_refusal_marked", budget.snapshot().refused === 1 && budget.snapshot().records.length === 1,
        `refused=${budget.snapshot().refused} records=${budget.snapshot().records.length}`);
    } finally {
      await budget.close();
    }
  }
  {
    const dir = await probeDir(stateDir, "output");
    const budget = probeBudget(dir, { maxOutputTokens: 10, maxOutputPerRequest: 100 });
    await budget.acquire();
    try {
      await budget.reservePayload({ max_tokens: 100, messages: "a" }, "generation");
      const refusal = await expectBudgetError(
        () => budget.reservePayload({ max_tokens: 100, messages: "b" }, "generation"),
        "output",
      );
      record("reserve.output_refused", refusal.ok && budget.snapshot().outputReserved === 10, refusal.detail);
      record("reserve.output_refusal_marked", budget.snapshot().refused === 1 && budget.snapshot().records.length === 1,
        `refused=${budget.snapshot().refused} records=${budget.snapshot().records.length}`);
    } finally {
      await budget.close();
    }
  }

  // A ledger is shared across processes and a second concurrent owner is refused.
  {
    const dir = await probeDir(stateDir, "reload");
    const first = probeBudget(dir);
    await first.acquire();
    const reservation = await first.reservePayload({ max_tokens: 50, messages: "reload" }, "generation");
    await first.recordUsage(usage, { index: reservation.index });
    const before = first.snapshot();
    await first.close();

    const second = probeBudget(dir);
    await second.acquire();
    try {
      const after = second.snapshot();
      record("ledger.reload", after.requests === before.requests
        && after.inputReserved === before.inputReserved
        && after.outputReserved === before.outputReserved
        && after.inputActual === before.inputActual
        && after.outputActual === before.outputActual);
      const third = probeBudget(dir);
      const refusal = await expectBudgetError(() => third.acquire(), "locked");
      record("ledger.lock_refused", refusal.ok, refusal.detail);
    } finally {
      await second.close();
    }
  }

  // A damaged ledger fails closed.
  {
    const dir = await probeDir(stateDir, "malformed");
    await writeFile(join(dir, "budget-ledger.json"), "{not json", "utf8");
    const budget = probeBudget(dir);
    const refusal = await expectBudgetError(() => budget.acquire(), "ledger");
    record("ledger.malformed_refused", refusal.ok, refusal.detail);
  }

  // Reported usage is recorded, and a reservation breach is a hard failure.
  {
    const dir = await probeDir(stateDir, "usage");
    const budget = probeBudget(dir);
    await budget.acquire();
    try {
      const reservation = await budget.reservePayload({ max_tokens: 10, messages: "usage" }, "generation");
      await budget.recordUsage(usage, { index: reservation.index });
      const snapshot = budget.snapshot();
      record("usage.recorded", snapshot.inputActual === 5 && snapshot.outputActual === 2 && snapshot.records[0].usage?.totalTokens === 7);
      const refusal = await expectBudgetError(
        () => budget.recordUsage({ input: 10_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10_000_000 }, { index: reservation.index }),
        "violated",
      );
      record("usage.overrun_refused", refusal.ok && budget.snapshot().violation !== null, refusal.detail);
    } finally {
      await budget.close();
    }
  }

  // The wrapper reserves from the exact adapter payload and records the result.
  {
    const dir = await probeDir(stateDir, "wrapper");
    const budget = probeBudget(dir);
    await budget.acquire();
    try {
      const stats = { calls: 0 };
      let observed;
      const inner = fakeStreamModels({ stats, usage });
      const original = inner.streamSimple.bind(inner);
      inner.streamSimple = (model, context, options) => {
        // Keep the request object so the probe can read the clamp applied by the gate.
        const wrapped = { ...options, onPayload: async (payload, payloadModel) => {
          observed = payload;
          return options.onPayload(payload, payloadModel);
        } };
        return original(model, context, wrapped);
      };
      const wrapped = wrapModels(inner, budget);
      const events = wrapped.streamSimple(
        { api: "openai-completions", provider: "fake", id: "fake", maxTokens: 9_999 },
        { messages: [] },
        {},
      );
      await events.result();
      const snapshot = budget.snapshot();
      record("wrapper.payload_clamped", observed?.max_tokens === 128, String(observed?.max_tokens));
      record("wrapper.reserved_once", snapshot.requests === 1 && stats.calls === 1, `${snapshot.requests}/${stats.calls}`);
      record("wrapper.usage_recorded", snapshot.inputActual === 5 && snapshot.outputActual === 2);
    } finally {
      await budget.close();
    }
  }

  // An API without a pre-dispatch hook is refused; the faux probe opts in explicitly.
  {
    const dir = await probeDir(stateDir, "unbounded");
    const budget = probeBudget(dir);
    await budget.acquire();
    try {
      const stats = { calls: 0 };
      const wrapped = wrapModels(fakeStreamModels({ stats, usage, api: "faux" }), budget);
      const refusal = await expectBudgetError(
        () => wrapped.streamSimple({ api: "faux", provider: "fake", id: "fake", maxTokens: 9_999 }, { messages: [] }, {}),
        "unbounded",
      );
      record("wrapper.unbounded_refused", refusal.ok && stats.calls === 0, refusal.detail);
      record("wrapper.unbounded_not_reserved", budget.snapshot().requests === 0);
    } finally {
      await budget.close();
    }
  }
  {
    const dir = await probeDir(stateDir, "unobserved");
    const budget = probeBudget(dir);
    await budget.acquire();
    try {
      const stats = { calls: 0 };
      const wrapped = wrapModels(fakeStreamModels({ stats, usage, api: "faux" }), budget, { allowUnobserved: true });
      const events = wrapped.streamSimple({ api: "faux", provider: "fake", id: "fake", maxTokens: 9_999 }, { messages: [] }, {});
      await events.result();
      const snapshot = budget.snapshot();
      record("wrapper.unobserved_probe_reserved", stats.calls === 1 && snapshot.requests === 1 && snapshot.records[0].kind === "streamSimple");
    } finally {
      await budget.close();
    }
  }

  // A provider that never calls onPayload must fail closed, not hang.
  {
    const dir = await probeDir(stateDir, "unobserved-race");
    const budget = probeBudget(dir, { timeoutMs: 25 });
    await budget.acquire();
    try {
      const stats = { calls: 0 };
      const inner = {
        streamSimple() {
          stats.calls += 1;
          return {
            result: () => new Promise(() => {}),
            async *[Symbol.asyncIterator]() {},
          };
        },
      };
      const wrapped = wrapModels(inner, budget);
      const controller = new AbortController();
      controller.abort();
      const preAborted = await Promise.race([
        wrapped.streamSimple(
          { api: "openai-completions", provider: "fake", id: "fake", maxTokens: 9_999 },
          { messages: [] },
          { signal: controller.signal },
        ).result().then(() => "resolved", (error) => error),
        sleep(500).then(() => "test-timeout"),
      ]);
      record("wrapper.preaborted_unobserved",
        preAborted instanceof BudgetError && preAborted.code === "unobserved", String(preAborted));

      const timedOut = await Promise.race([
        wrapped.streamSimple(
          { api: "openai-completions", provider: "fake", id: "fake", maxTokens: 9_999 },
          { messages: [] },
          {},
        ).result().then(() => "resolved", (error) => error),
        sleep(1_000).then(() => "test-timeout"),
      ]);
      record("wrapper.unobserved_timeout",
        timedOut instanceof BudgetError && timedOut.code === "unobserved", String(timedOut));
      record("wrapper.unobserved_not_reserved", budget.snapshot().requests === 0, String(budget.snapshot().requests));
    } finally {
      await budget.close();
    }
  }

  // A budget refusal must stop before the adapter's dispatch point.
  {
    const dir = await probeDir(stateDir, "refused-dispatch");
    const budget = probeBudget(dir, { maxInputTokens: 10_000 });
    await budget.acquire();
    try {
      const stats = { calls: 0, dispatched: 0 };
      const inner = {
        streamSimple(model, context, options) {
          stats.calls += 1;
          const pending = (async () => {
            await options.onPayload({ max_tokens: 10, messages: "x".repeat(20_000) }, model);
            stats.dispatched += 1;
          })();
          // The wrapper may reject before calling result(), so keep this rejection handled.
          pending.catch(() => undefined);
          return {
            async result() {
              await pending;
              return { usage };
            },
            async *[Symbol.asyncIterator]() {},
          };
        },
      };
      const wrapped = wrapModels(inner, budget);
      const outcome = await wrapped.streamSimple(
        { api: "openai-completions", provider: "fake", id: "fake", maxTokens: 9_999 },
        { messages: [] },
        {},
      ).result().then(() => "resolved", (error) => error);
      record("wrapper.budget_refusal_no_dispatch",
        outcome instanceof BudgetError && outcome.code === "input" && stats.calls === 1 && stats.dispatched === 0,
        `${String(outcome)} calls=${stats.calls} dispatched=${stats.dispatched}`);
      record("wrapper.budget_refusal_marked",
        budget.snapshot().refused === 1 && budget.snapshot().requests === 0,
        `refused=${budget.snapshot().refused} requests=${budget.snapshot().requests}`);
    } finally {
      await budget.close();
    }
  }

  // Unguarded stream/deferred/catalog methods must not dispatch.
  {
    const dir = await probeDir(stateDir, "unguarded");
    const budget = probeBudget(dir);
    await budget.acquire();
    try {
      const stats = { calls: 0 };
      const wrapped = wrapModels(fakeStreamModels({ stats, usage }), budget);
      const methods = ["stream", "complete", "streamDeferred", "fetchDeferred", "cancelDeferred", "generateImages", "classify", "refresh"];
      const failed = [];
      for (const method of methods) {
        const refusal = await expectBudgetError(() => wrapped[method](), "unbounded");
        if (!refusal.ok) failed.push(method);
      }
      record("wrapper.unsupported_dispatch_refused", failed.length === 0 && stats.calls === 0,
        failed.length === 0 ? `${methods.length} methods` : `failed: ${failed.join(",")}`);
    } finally {
      await budget.close();
    }
  }

  // One real Gateway turn over the wrapped faux Models: Durable must consume the
  // proxied event stream and the reservation must land before the response.
  {
    const dir = await probeDir(stateDir, "gateway");
    await generateWorkspace(dir);
    const core = await loadCore();
    const probe = buildProbe(core);
    const budget = probeBudget(dir, { maxOutputPerRequest: 64 });
    await budget.acquire();
    let gateway;
    try {
      const config = gatewayConfig(core, dir);
      gateway = await core.openGateway(config, core.context, {
        models: wrapModels(probe.models, budget, { allowUnobserved: true }),
        ...core.workspaceContextGatewayOptions(config),
      });
      const conversation = await gateway.conversationFor("core-acceptance:budget", core.context);
      probe.provider.setResponses([core.fauxAssistantMessage("Budget probe acknowledged.")]);
      const submission = await conversation.submit({ type: "input", content: "Budget probe turn.", requestId: "budget-1" }, core.context);
      const settled = await submission.wait(core.context);
      await conversation.waitForIdle(core.context);
      const snapshot = budget.snapshot();
      record("gateway.turn_completed", settled?.status === "done", settled?.status);
      record("gateway.request_reserved", snapshot.requests === 1 && snapshot.outputReserved === 64,
        `${snapshot.requests}/${snapshot.outputReserved}`);
      record("gateway.usage_recorded", snapshot.inputActual > 0 && snapshot.outputActual > 0
        && snapshot.records[0].usage?.totalTokens === snapshot.inputActual + snapshot.outputActual,
        `${snapshot.inputActual}/${snapshot.outputActual}`);
    } finally {
      if (gateway) await gateway.close(core.context);
      await budget.close();
    }
  }

  evidence.checks = checks;
  evidence.status = collectorStatus(checks);
  evidence.limits = { framingTokensPerRequest: INPUT_FRAMING_TOKENS_PER_REQUEST };
}


async function runPhase(phase, stateDir, mode, options) {
  if (mode === "real" || mode === "real-rehearsal") {
    await runRealPhase(phase, stateDir, {
      live: mode === "real",
      rehearsal: mode === "real-rehearsal",
      caps: options.caps,
      apiKeyEnv: options.apiKeyEnv,
    });
    return;
  }
  const evidencePath = join(
    stateDir,
    phase === "first" ? PHASE1_EVIDENCE : phase === "reopen" ? PHASE2_EVIDENCE : BUDGET_EVIDENCE,
  );
  const evidence = {
    phase,
    mode: "offline-synthetic",
    provider: { kind: "faux", model: `${PROVIDER}/${MODEL_ID}` },
    checks: [],
    status: "fail",
  };
  try {
    if (phase === "budget") {
      await runBudgetProbe(stateDir, evidence);
    } else {
      const core = await loadCore();
      if (phase === "first") await runFirstPhase(core, stateDir, evidence);
      else if (phase === "reopen") await runSecondPhase(core, stateDir, evidence);
      else throw new Error(`unknown phase ${phase}`);
    }
  } catch (error) {
    evidence.checks.push({
      id: `${phase === "first" ? "phase1" : phase === "reopen" ? "phase2" : "budget"}.run_failed`,
      status: "fail",
      detail: redact(error?.message ?? String(error), stateDir),
    });
    evidence.status = "fail";
    evidence.error = redact(error?.stack ?? String(error), stateDir).split("\n").slice(0, 6).join("\n");
  }
  evidence.status = collectorStatus(evidence.checks);
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  process.exit(evidence.status === "pass" ? 0 : 1);
}

async function runOffline() {
  const started = Date.now();
  const checks = [];
  const record = (id, ok, detail) => {
    checks.push({ id: `runner.${id}`, status: ok ? "pass" : "fail", ...(detail === undefined ? {} : { detail }) });
    return ok;
  };
  let stateDir;
  const phases = {};
  try {
    stateDir = await mkdtemp(join(tmpdir(), "nanobot-core-acceptance-"));
    const workspace = await generateWorkspace(stateDir);
    const generated = await Promise.all([
      access(join(workspace, "AGENTS.md")),
      access(join(workspace, "memory", "MEMORY.md")),
      access(join(workspace, "skills", "note-keeping", "SKILL.md")),
    ]).then(() => true, () => false);
    record("synthetic_workspace_generated", generated);

    const first = await runChild([SCRIPT, "--phase=first", `--state=${stateDir}`], ROOT);
    phases.first = { exitCode: first.code, signal: first.signal, timedOut: first.timedOut, durationMs: first.durationMs };
    record("phase1_process", first.code === 0 && !first.timedOut,
      first.code === 0 && !first.timedOut
        ? undefined
        : redact(first.error?.message ?? first.stderr.split("\n").slice(-4).join(" "), stateDir));
    const firstEvidence = await readEvidence(stateDir, PHASE1_EVIDENCE);
    record("phase1_evidence", firstEvidence !== undefined && firstEvidence.status === "pass");

    // Independent check of the actual write, outside the child's claims.
    let topicOnDisk = "";
    try {
      topicOnDisk = await readFile(join(workspace, "memory", "topics", "acceptance.md"), "utf8");
    } catch {
      topicOnDisk = "";
    }
    record("memory_write_on_disk",
      topicOnDisk.includes(TOPIC_MARKER) && topicOnDisk.includes(TOPIC_DESCRIPTION) && !topicOnDisk.includes(FACT));

    const second = await runChild([SCRIPT, "--phase=reopen", `--state=${stateDir}`], ROOT);
    phases.reopen = { exitCode: second.code, signal: second.signal, timedOut: second.timedOut, durationMs: second.durationMs };
    record("phase2_process", second.code === 0 && !second.timedOut,
      second.code === 0 && !second.timedOut
        ? undefined
        : redact(second.error?.message ?? second.stderr.split("\n").slice(-4).join(" "), stateDir));
    const secondEvidence = await readEvidence(stateDir, PHASE2_EVIDENCE);
    record("phase2_evidence", secondEvidence !== undefined && secondEvidence.status === "pass");

    // Offline self-probe of the real-run budget guard. No provider network call.
    const budget = await runChild([SCRIPT, "--phase=budget", `--state=${stateDir}`], ROOT);
    phases.budget = { exitCode: budget.code, signal: budget.signal, timedOut: budget.timedOut, durationMs: budget.durationMs };
    record("budget_process", budget.code === 0 && !budget.timedOut,
      budget.code === 0 && !budget.timedOut
        ? undefined
        : redact(budget.error?.message ?? budget.stderr.split("\n").slice(-4).join(" "), stateDir));
    const budgetEvidence = await readEvidence(stateDir, BUDGET_EVIDENCE);
    record("budget_evidence", budgetEvidence !== undefined && budgetEvidence.status === "pass");

    const childChecks = [...(firstEvidence?.checks ?? []), ...(secondEvidence?.checks ?? []), ...(budgetEvidence?.checks ?? [])];
    checks.push(...childChecks);
    const allPass = checks.length > 0 && checks.every((check) => check.status === "pass");
    const report = {
      runner: "core-acceptance",
      version: 1,
      status: allPass ? "pass" : "fail",
      mode: "offline-synthetic",
      provider: { kind: "faux", model: `${PROVIDER}/${MODEL_ID}`, network: false },
      notRun: NOT_RUN,
      budgetGuard: {
        status: budgetEvidence?.status ?? "missing",
        counts: counts(budgetEvidence?.checks ?? []),
        framingTokensPerRequest: INPUT_FRAMING_TOKENS_PER_REQUEST,
        enforcement: "reserve payload bytes + framing and clamped output limit before dispatch; persisted ledger and exclusive lock",
        realMode: "not run here: real mode is opt-in (--mode=real), owner-authorized per run under the 20-request/600000-input-token cap, and gated by the offline rehearsal (see ACCEPTANCE.md)",
      },
      limits: { childTimeoutMs: CHILD_TIMEOUT_MS, compactionWaitMs: COMPACTION_WAIT_MS, budgetFramingTokensPerRequest: INPUT_FRAMING_TOKENS_PER_REQUEST },
      durationMs: Date.now() - started,
      checks,
      counts: counts(checks),
      phases,
    };
    const text = `${JSON.stringify(report, null, 2)}\n`;
    const output = argValue("--output=");
    if (output !== undefined) {
      try {
        await writeFile(resolve(output), text, { flag: "wx" });
      } catch (error) {
        if (error?.code === "EEXIST") {
          process.stderr.write(`core-acceptance: refusing to overwrite existing output ${resolve(output)}\n`);
          return 2;
        }
        throw error;
      }
    }
    process.stdout.write(text);
    return allPass ? 0 : 1;
  } catch (error) {
    process.stderr.write(`core-acceptance: ${error?.message ?? String(error)}\n`);
    return 1;
  } finally {
    if (stateDir !== undefined) await rm(stateDir, { recursive: true, force: true });
  }
}

const phase = argValue("--phase=");
const stateDir = argValue("--state=");
const mode = argValue("--mode=") ?? "offline-synthetic";
if (phase === undefined) {
  if (mode === "offline-synthetic") process.exit(await runOffline());
  if (mode === "real-rehearsal") process.exit(await runReal({ live: false }));
  if (mode === "real") process.exit(await runReal({ live: true }));
  process.stderr.write(`core-acceptance: unknown --mode=${mode}\n`);
  process.exit(2);
}
if (stateDir === undefined) {
  process.stderr.write("core-acceptance: --phase requires --state\n");
  process.exit(2);
}
await runPhase(phase, stateDir, mode, {
  caps: realCapsFromArgs(),
  apiKeyEnv: argValue("--api-key-env="),
});

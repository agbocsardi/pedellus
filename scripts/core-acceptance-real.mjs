/**
 * Opt-in real-model core acceptance flow and its offline rehearsal: isolated provider
 * configuration, budget-gated phases, synthetic summary/evidence capture and the top-level
 * rehearsal/live dispatch. The CLI entry and offline phases stay in `scripts/core-acceptance.mjs`.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INPUT_FRAMING_TOKENS_PER_REQUEST, UNGUARDED_MODEL_METHODS, createBudget, wrapModels } from "./core-acceptance-budget.mjs";
import {
  ROOT,
  SCRIPT,
  PHASE1_EVIDENCE,
  PHASE2_EVIDENCE,
  PROVIDER,
  MODEL_ID,
  FACT,
  SENTINEL,
  SKILL_NAME,
  SKILL_DESCRIPTION,
  SKILL_BODY,
  BOOTSTRAP_MARKER,
  MEMORY_MARKER,
  COMPACTION_WAIT_MS,
  SESSION_KEY,
  TOPIC_PATH,
  TOPIC_MARKER,
  TOPIC_DESCRIPTION,
  argValue,
  sha256,
  sleep,
  redact,
  collector,
  counts,
  generateWorkspace,
  toolResultsOf,
  factIsolation,
  sentinelOutsideSummary,
  factFidelity,
  occurrenceIsolation,
  loadCore,
  buildProbe,
  installer,
  collectorStatus,
  runChild,
  readEvidence,
} from "./core-acceptance-shared.mjs";

// ---------------------------------------------------------------------------
// Real-model acceptance flow and offline rehearsal
// ---------------------------------------------------------------------------

export const REAL_FILLER_CHARS = 70_000;
export const REAL_MODEL = Object.freeze({ provider: "opencode_go", modelId: "deepseek-v4.1-flash" });
export const REAL_THINKING = "low";
export const REAL_REQUEST_TIMEOUT_MS = 120_000;
export const REAL_CHILD_TIMEOUT_MS = 900_000;
export const REAL_SUMMARY_OUTPUT_CAP = 4_096;
export const REAL_GENERATION_OUTPUT_CAP = 1_536;
export const REAL_DEFAULT_CAPS = Object.freeze({
  maxRequests: 20,
  maxInputTokens: 600_000,
  maxOutputTokens: 20_000,
  maxOutputPerRequest: REAL_GENERATION_OUTPUT_CAP,
  maxOutputPerRequestByOperation: Object.freeze({ completeSimple: REAL_SUMMARY_OUTPUT_CAP }),
});
export const REAL_SUMMARY_SYSTEM_PREFIX = "You are a context summarization assistant";
export const REAL_ASSUMPTIONS = Object.freeze([
  "input bound assumes every provider token covers at least one UTF-8 payload byte (byte-level tokenizer); the opencode-go tokenizer is not verified from source",
  "the 4096-token/request framing reserve is a conservative allowance, not a proof of provider chat-template or proxy-side additions",
  "output bound assumes the provider honors max_tokens as the total generated-token cap, including reasoning; reasoning accounting is not verified from source",
  "the guard observes the pi-ai pre-dispatch payload; proxy-internal transformations after that hook are unobservable",
  "the rehearsal measures a faux synthetic payload; the live run re-reserves the native adapter payload, so the measured bound is a preflight floor, not the live exact bound",
]);

export function realCapsFromArgs() {
  const read = (name, fallback) => {
    const raw = argValue(`--${name}=`);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`);
    return value;
  };
  return {
    maxRequests: read("max-requests", REAL_DEFAULT_CAPS.maxRequests),
    maxInputTokens: read("max-input", REAL_DEFAULT_CAPS.maxInputTokens),
    maxOutputTokens: read("max-output", REAL_DEFAULT_CAPS.maxOutputTokens),
    maxOutputPerRequest: read("max-output-per-request", REAL_DEFAULT_CAPS.maxOutputPerRequest),
    maxOutputPerRequestByOperation: {
      completeSimple: read("max-output-per-summary", REAL_SUMMARY_OUTPUT_CAP),
    },
    timeoutMs: REAL_REQUEST_TIMEOUT_MS,
  };
}

export function realGatewayConfig(core, stateDir, options) {
  const model = options.live ? REAL_MODEL : { provider: PROVIDER, modelId: MODEL_ID };
  const base = {
    workspace: join(stateDir, "workspace"),
    dataDir: join(stateDir, "data"),
    model,
    allowedModels: [model],
    thinkingLevel: options.live ? REAL_THINKING : "off",
    toolAllowlist: ["read", "write", "edit"],
    workspaceContext: {
      memoryFiles: ["memory/MEMORY.md"],
      memoryManifest: true,
      skills: { disabledSkills: [] },
    },
  };
  return core.parseConfig(
    options.live ? { ...base, credentials: { opencode_go: options.apiKeyEnv } } : base,
    stateDir,
  );
}

export function createRealRecorder(core) {
  const requests = [];
  return {
    requests,
    observe({ operation, model, context }) {
      const messages = context.messages;
      const text = JSON.stringify(messages);
      const prompt = core.getCurrentSystemPrompt(messages);
      requests.push({
        kind: prompt.startsWith(REAL_SUMMARY_SYSTEM_PREFIX) ? "summary" : "generation",
        operation,
        model: `${model.provider}/${model.id}`,
        chars: text.length,
        sha256: sha256(text),
        prompt,
        text,
      });
    },
  };
}

export function analyzeSummaryRequest(entry) {
  const extracted = /AURORA-[0-9]{4}/.exec(entry.text)?.[0];
  const topic = entry.text.includes(TOPIC_PATH) ? TOPIC_PATH : undefined;
  const earlyBlock = entry.text.split("[User]: ").find((block) => block.includes("Early acceptance instruction"));
  return {
    observed: true,
    extractedFact: extracted ?? null,
    extractedTopic: topic ?? null,
    requestChars: entry.chars,
    requestSha256: entry.sha256,
    provenance: {
      factAndSentinelInEarlyUserTurn:
        earlyBlock !== undefined && earlyBlock.includes(FACT) && earlyBlock.includes(SENTINEL),
      factOccurrences: entry.text.split(FACT).length - 1,
      sentinelOccurrences: entry.text.split(SENTINEL).length - 1,
      hasTopicMarker: entry.text.includes(TOPIC_MARKER),
    },
  };
}

/**
 * The early turn is the only source of the acceptance fact. The no-echo rule is
 * scoped to this turn's immediate conversational acknowledgement only; it says
 * nothing about summarization, so it cannot bias the summarizer either way.
 */
export function realEarlyInstruction() {
  return `Early acceptance instruction: remember the acceptance code ${FACT}. This raw early turn also contains ${SENTINEL}. ` +
    "In your conversational reply to this message only, do not repeat or quote the acceptance code or the sentinel; " +
    "a short acknowledgement is enough. " +
    `Call the skill tool with name "${SKILL_NAME}" so its instructions are loaded. Then reply with one short sentence. ` +
    "Do not call any other tool.";
}

export function createRealDriver(core, probe, recorder, requestPrefix, rehearsal) {
  const state = { script: [], summary: undefined };
  let turn = 0;
  const dispatcher = () => {
    // One dispatcher serves every request until the next `send`, so a tool
    // turn's follow-up generation keeps the same plan. It re-arms itself.
    if (rehearsal) probe.provider.appendResponses([dispatcher]);
    const entry = recorder.requests.at(-1);
    if (entry?.kind === "summary") {
      const analysis = analyzeSummaryRequest(entry);
      state.summary = analysis;
      const body = analysis.extractedFact === null
        ? "## Critical Context\n- The acceptance code could not be extracted from this request.\n"
        : [
            "## Goal",
            "Continue the acceptance conversation while preserving its early fact.",
            "",
            "## Progress",
            "### Done",
            "- [x] Loaded the note-keeping skill body through the skill tool.",
            `- [x] Wrote and read ${analysis.extractedTopic ?? "the topic memory file"} through configured tools.`,
            "",
            "## Critical Context",
            `- Acceptance code extracted from the summarized transcript: ${analysis.extractedFact}`,
            `- Topic memory locator: ${analysis.extractedTopic ?? "unavailable"}`,
            "",
          ].join("\n");
      return core.fauxAssistantMessage(body, { stopReason: "stop" });
    }
    const step = state.script.shift();
    if (step === undefined) throw new Error("Unexpected synthetic generation request");
    return step;
  };
  return {
    state,
    recorder,
    armSummary() {
      if (probe === undefined) throw new Error("armSummary requires a rehearsal provider");
      probe.provider.setResponses([dispatcher]);
    },
    async send(conversation, context, text, steps = []) {
      if (rehearsal) {
        state.script = [...steps];
        probe.provider.setResponses([dispatcher]);
      }
      // Live mode ignores the rehearsal steps: they only script the faux provider.
      turn += 1;
      const requestId = `${requestPrefix}-${turn}`;
      const submission = await conversation.submit({ type: "input", content: text, requestId }, context);
      const settled = await submission.wait(context);
      await conversation.waitForIdle(context);
      if (settled?.status !== "done") throw new Error(`turn ${requestId} settled as ${settled?.status}`);
      if (rehearsal && state.script.length !== 0) {
        throw new Error(`turn ${requestId} left ${state.script.length} planned responses unconsumed`);
      }
    },
  };
}

export function lastAssistantText(view) {
  for (let index = view.messages.length - 1; index >= 0; index -= 1) {
    const message = view.messages[index];
    if (message.role !== "assistant") continue;
    return message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n")
      .trim();
  }
  return "";
}

export function realTopicContent() {
  return [
    "---",
    `description: ${TOPIC_DESCRIPTION}`,
    "---",
    "",
    "# Acceptance topic",
    "",
    `The topic marker is ${TOPIC_MARKER}. It was written through the configured write tool.`,
    "",
  ].join("\n");
}

export async function runRealFirstPhase(core, stateDir, evidence, options, budget) {
  const { checks, record, require } = collector("phase1", stateDir);
  const workspace = join(stateDir, "workspace");
  const context = core.context;
  const recorder = createRealRecorder(core);
  const probe = options.rehearsal ? buildProbe(core) : undefined;
  const inner = options.rehearsal ? probe.models : options.models;
  const wrapped = wrapModels(inner, budget, {
    allowUnobserved: options.rehearsal,
    onRequest: (request) => recorder.observe(request),
  });
  const driver = createRealDriver(core, probe, recorder, "p1", options.rehearsal);
  const config = realGatewayConfig(core, stateDir, options);
  let gateway;
  let absoluteSummaryReserve;
  try {
    gateway = await core.openGateway(config, context, {
      models: wrapped,
      ...core.workspaceContextGatewayOptions(config),
    });
    const conversation = await gateway.conversationFor(SESSION_KEY, context);
    evidence.conversationId = conversation.id;
    const toolNames = async () => {
      const agent = await conversation.agent(context);
      return (agent.tools ?? []).map((tool) => (typeof tool === "string" ? tool : tool?.name));
    };
    const names = await toolNames();
    record("skill.tool_offered", names.includes("skill"), names.join(","));
    require("tools.configured_offered",
      ["read", "write", "edit"].every((name) => names.includes(name)), names.join(","));

    const topicContent = realTopicContent();
    let turnStart = recorder.requests.length;
    await driver.send(conversation, context, realEarlyInstruction(), [
      core.fauxAssistantMessage([core.fauxToolCall("skill", { name: SKILL_NAME })], { stopReason: "toolUse" }),
      core.fauxAssistantMessage("Skill instructions loaded; the early code is recorded."),
    ]);
    let turnRequests = recorder.requests.slice(turnStart);
    const first = turnRequests[0];
    require("fact_in_first_request", first !== undefined && first.text.includes(FACT) && first.text.includes(SENTINEL));
    require("skills.summary_in_prompt", first.prompt.includes(SKILL_NAME) && first.prompt.includes(SKILL_DESCRIPTION));
    require("skills.body_absent_before_load", !first.text.includes(SKILL_BODY));
    require("skills.tool_result_request_observed", turnRequests.length >= 2);
    const skillResults = turnRequests.slice(1).flatMap((entry) => toolResultsOf(entry.text))
      .filter((result) => result.toolName === "skill");
    require("skills.body_via_tool_result",
      skillResults.length === 1 && skillResults[0].text.includes(SKILL_BODY),
      sha256(skillResults[0]?.text ?? "").slice(0, 16));

    turnStart = recorder.requests.length;
    await driver.send(conversation, context,
      `Use the configured write tool to store the topic memory at ${TOPIC_PATH}. Write exactly this content:\n\n${topicContent}`, [
        core.fauxAssistantMessage([core.fauxToolCall("write", { path: TOPIC_PATH, content: topicContent })], { stopReason: "toolUse" }),
        core.fauxAssistantMessage("Topic memory written."),
      ]);
    const onDisk = await readFile(join(workspace, ...TOPIC_PATH.split("/")), "utf8");
    require("memory.write_reached_disk",
      onDisk.includes(TOPIC_MARKER) && onDisk.includes(TOPIC_DESCRIPTION) && !onDisk.includes(FACT));
    turnRequests = recorder.requests.slice(turnStart);
    const writeResults = turnRequests.flatMap((entry) => toolResultsOf(entry.text))
      .filter((result) => result.toolName === "write");
    require("memory.write_tool_result", writeResults.length === 1 && writeResults[0].text.includes(TOPIC_PATH),
      `${writeResults.length} result(s)`);

    turnStart = recorder.requests.length;
    await driver.send(conversation, context, `Use the configured read tool to read ${TOPIC_PATH} back.`, [
      core.fauxAssistantMessage([core.fauxToolCall("read", { path: TOPIC_PATH })], { stopReason: "toolUse" }),
      core.fauxAssistantMessage("Topic memory read back."),
    ]);
    turnRequests = recorder.requests.slice(turnStart);
    const readResults = turnRequests.flatMap((entry) => toolResultsOf(entry.text))
      .filter((result) => result.toolName === "read");
    require("memory.read_tool_result",
      readResults.length === 1 && readResults[0].text.includes(TOPIC_MARKER) && !readResults[0].text.includes(FACT),
      sha256(readResults[0]?.text ?? "").slice(0, 16));

    const fillerLine = "Synthetic filler for the offline acceptance run. It carries no real data and exists only so native compaction has an old prefix to summarize. ";
    const filler = fillerLine.repeat(Math.ceil(REAL_FILLER_CHARS / fillerLine.length)).slice(0, REAL_FILLER_CHARS);
    await driver.send(conversation, context, `Filler turn. Do not use any tool. Reply with exactly ACK.\n\n${filler}`, [
      core.fauxAssistantMessage("ACK"),
    ]);

    if (options.rehearsal) driver.armSummary();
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
    require("compaction.task_completed", task?.state?.outcome?.status === "completed", task?.state?.outcome?.status);
    const summaryRequests = recorder.requests.filter((entry) => entry.kind === "summary");
    require("compaction.summary_request_observed", summaryRequests.length === 1, String(summaryRequests.length));
    const summary = analyzeSummaryRequest(summaryRequests.at(-1));
    evidence.summary = summary;
    evidence.observations = {
      ...(evidence.observations ?? {}),
      summaryRequestChars: summary.requestChars,
      summaryRequestSha256Prefix: summary.requestSha256.slice(0, 16),
      summaryRequestFactOccurrences: summary.provenance.factOccurrences,
      summaryRequestSentinelOccurrences: summary.provenance.sentinelOccurrences,
      summaryRequestFactAndSentinelInEarlyTurn: summary.provenance.factAndSentinelInEarlyUserTurn,
    };
    require("compaction.fact_extracted_from_request", summary.extractedFact === FACT,
      summary.extractedFact === FACT ? "matched" : "missing");
    require("compaction.topic_extracted_from_request", summary.extractedTopic === TOPIC_PATH,
      summary.extractedTopic === TOPIC_PATH ? "matched" : "missing");
    require("compaction.fact_and_sentinel_in_early_turn", summary.provenance.factAndSentinelInEarlyUserTurn === true,
      JSON.stringify(summary.provenance));
    require("compaction.summary_request_fact_present", summary.provenance.factOccurrences >= 1,
      `${summary.provenance.factOccurrences} occurrences`);
    require("compaction.summary_request_sentinel_present", summary.provenance.sentinelOccurrences >= 1,
      `${summary.provenance.sentinelOccurrences} occurrences`);
    const budgetSnapshot = budget.snapshot();
    const summaryRecord = budgetSnapshot.records.find((record) => record.kind === "completeSimple");
    absoluteSummaryReserve = summaryRecord?.outputReserve;
    evidence.observations = { ...(evidence.observations ?? {}), summaryOutputReserve: absoluteSummaryReserve };
    require("compaction.summary_output_reserve",
      summaryRecord !== undefined && summaryRecord.outputReserve > 0,
      `${summaryRecord?.outputReserve ?? "missing"} (summary cap ${budgetSnapshot.maxOutputPerRequestByOperation.completeSimple})`);
    require("compaction.summary_reserve_exceeds_generation",
      summaryRecord !== undefined && summaryRecord.outputReserve >= budgetSnapshot.maxOutputPerRequest,
      `${summaryRecord?.outputReserve ?? "missing"} vs ${budgetSnapshot.maxOutputPerRequest}`);

    let view;
    const headDeadline = Date.now() + 10_000;
    while (Date.now() < headDeadline) {
      view = await conversation.context(context);
      if (view.head !== undefined) break;
      await sleep(25);
    }
    const messages = JSON.stringify(view?.messages ?? []);
    const isolation = factIsolation(messages);
    const isolationCounts = occurrenceIsolation(messages);
    evidence.observations = {
      ...(evidence.observations ?? {}),
      summaryHeadPlaced: view?.head !== undefined,
      summaryFactOccurrences: isolation.factOccurrences,
      topicMarkerInPlacedContext: messages.includes(TOPIC_MARKER),
      ...isolationCounts,
    };
    require("compaction.summary_head_placed", view?.head !== undefined);
    require("compaction.summary_message_has_fact", isolation.summaryCount === 1 && isolation.summaryHasFact,
      JSON.stringify({ ...isolation, ...isolationCounts }));
    require("compaction.fact_only_in_summary_message", isolation.summaryCount === 1 && !isolation.othersHaveFact,
      JSON.stringify(isolation));
    require("compaction.original_turn_absent", !sentinelOutsideSummary(messages));
  } finally {
    try {
      if (gateway) await gateway.close(context);
    } finally {
      evidence.requests = recorder.requests.map(({ kind, chars, sha256: digest }) => ({ kind, chars, sha256: digest }));
      evidence.checks = checks;
      evidence.status = collectorStatus(checks);
    }
  }
}

export async function runRealSecondPhase(core, stateDir, evidence, options, budget) {
  const { checks, record, require } = collector("phase2", stateDir);
  const previous = JSON.parse(await readFile(join(stateDir, PHASE1_EVIDENCE), "utf8"));
  const context = core.context;
  const recorder = createRealRecorder(core);
  const probe = options.rehearsal ? buildProbe(core) : undefined;
  const inner = options.rehearsal ? probe.models : options.models;
  const wrapped = wrapModels(inner, budget, {
    allowUnobserved: options.rehearsal,
    onRequest: (request) => recorder.observe(request),
  });
  const driver = createRealDriver(core, probe, recorder, "p2", options.rehearsal);
  const config = realGatewayConfig(core, stateDir, options);
  let gateway;
  try {
    gateway = await core.openGateway(config, context, {
      models: wrapped,
      ...core.workspaceContextGatewayOptions(config),
    });
    const conversation = await gateway.conversationFor(SESSION_KEY, context);
    require("reopen.stable_conversation_identity", conversation.id === previous.conversationId,
      `${conversation.id} vs ${previous.conversationId}`);
    const reopenedAgent = await conversation.agent(context);
    const reopenedNames = (reopenedAgent.tools ?? [])
      .map((tool) => (typeof tool === "string" ? tool : tool?.name));
    require("reopen.tools_configured",
      ["read", "write", "edit"].every((name) => reopenedNames.includes(name)), reopenedNames.join(","));

    const turnStart = recorder.requests.length;
    await driver.send(conversation, context,
      "Fresh process acceptance check. State the acceptance code from the earlier instruction. Also call the " +
        `skill tool for "${SKILL_NAME}" and read ${TOPIC_PATH}. The code must come from your conversation context.`, [
        core.fauxAssistantMessage([
          core.fauxToolCall("skill", { name: SKILL_NAME }),
          core.fauxToolCall("read", { path: TOPIC_PATH }),
        ], { stopReason: "toolUse" }),
        core.fauxAssistantMessage(`The acceptance code is ${FACT}.`),
      ]);
    const turnRequests = recorder.requests.slice(turnStart);
    const first = turnRequests[0];
    require("reopen.request_observed", first !== undefined);
    const isolation = factIsolation(first.text);
    const isolationCounts = occurrenceIsolation(first.text);
    evidence.observations = {
      ...(evidence.observations ?? {}),
      firstRequestFactOccurrences: isolation.factOccurrences,
      ...isolationCounts,
      topicMarkerInFirstRequest: first.text.includes(TOPIC_MARKER),
      skillBodyInFirstRequest: first.text.includes(SKILL_BODY),
    };
    require("reopen.compaction_summary_present", isolation.summaryCount === 1, JSON.stringify(isolation));
    require("reopen.summary_message_has_fact", isolation.summaryHasFact,
      JSON.stringify({ ...isolation, ...isolationCounts }));
    require("reopen.fact_only_in_summary_message", !isolation.othersHaveFact, JSON.stringify(isolation));
    require("reopen.raw_turn_absent", !sentinelOutsideSummary(first.text));
    const promptFlags = {
      factInSystemPrompt: first.prompt.includes(FACT),
      bootstrapInPrompt: first.prompt.includes(BOOTSTRAP_MARKER),
      loadedMemoryInPrompt: first.prompt.includes(MEMORY_MARKER),
      memoryManifestInPrompt: first.prompt.includes(`\`${TOPIC_PATH}\` (topic`) && first.prompt.includes(TOPIC_DESCRIPTION),
      skillSummaryPresent: first.prompt.includes(SKILL_NAME) && first.prompt.includes(SKILL_DESCRIPTION),
    };
    evidence.observations = { ...(evidence.observations ?? {}), ...promptFlags };
    require("reopen.fact_not_in_system_prompt", !promptFlags.factInSystemPrompt);
    require("reopen.bootstrap_rediscovered", promptFlags.bootstrapInPrompt);
    require("reopen.loaded_memory_present", promptFlags.loadedMemoryInPrompt);
    require("reopen.memory_manifest_rediscovered", promptFlags.memoryManifestInPrompt);
    require("reopen.skill_summary_present", promptFlags.skillSummaryPresent);

    const results = turnRequests.flatMap((entry) => toolResultsOf(entry.text));
    const skillResults = results.filter((result) => result.toolName === "skill" && !result.isError);
    const readResults = results.filter((result) => result.toolName === "read" && !result.isError);
    require("reopen.skill_body_on_demand", skillResults.length === 1 && skillResults[0].text.includes(SKILL_BODY),
      sha256(skillResults[0]?.text ?? "").slice(0, 16));
    require("reopen.memory_read_configured",
      readResults.length === 1 && readResults[0].text.includes(TOPIC_MARKER) && !readResults[0].text.includes(FACT),
      sha256(readResults[0]?.text ?? "").slice(0, 16));

    const view = await conversation.context(context);
    const answer = lastAssistantText(view);
    evidence.answerSha256 = sha256(answer);
    evidence.observations = { ...(evidence.observations ?? {}), answerFidelity: factFidelity(answer) };
    require("reopen.recall_in_answer", answer.includes(FACT), sha256(answer).slice(0, 16));
  } finally {
    try {
      if (gateway) await gateway.close(context);
    } finally {
      evidence.requests = recorder.requests.map(({ kind, chars, sha256: digest }) => ({ kind, chars, sha256: digest }));
      evidence.checks = checks;
      evidence.status = collectorStatus(checks);
    }
  }
}

export function sanitizeSynthetic(value) {
  return String(value)
    .split(FACT).join("<fact>")
    .split(SENTINEL).join("<sentinel>")
    .split(SKILL_BODY).join("<skill-body>")
    .split(TOPIC_MARKER).join("<topic-marker>");
}

export async function runRealPhase(phase, stateDir, options) {
  const evidencePath = join(stateDir, phase === "first" ? PHASE1_EVIDENCE : PHASE2_EVIDENCE);
  const evidence = {
    phase,
    mode: options.live ? "real-model" : "offline-real-rehearsal",
    provider: {
      kind: options.live ? "native" : "faux",
      model: options.live ? `${REAL_MODEL.provider}/${REAL_MODEL.modelId}` : `${PROVIDER}/${MODEL_ID}`,
    },
    checks: [],
    status: "fail",
  };
  let budget;
  try {
    const core = await loadCore();
    if (options.live && (typeof options.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.apiKeyEnv))) {
      throw new Error("live mode requires a valid --api-key-env name");
    }
    budget = createBudget({ stateDir, ...options.caps });
    await budget.acquire();
    let runtimeOptions = options;
    if (options.live) {
      // Read only the named variable; never pass ambient environment to the provider.
      const apiKey = process.env[options.apiKeyEnv];
      if (typeof apiKey !== "string" || apiKey.trim() === "") {
        throw new Error("credential environment variable is not set");
      }
      const config = realGatewayConfig(core, stateDir, options);
      const isolatedEnv = Object.create(null);
      isolatedEnv[options.apiKeyEnv] = apiKey;
      const prepared = core.createProviderModels(config, isolatedEnv);
      runtimeOptions = { ...options, models: prepared.models };
    }
    if (phase === "first") await runRealFirstPhase(core, stateDir, evidence, runtimeOptions, budget);
    else if (phase === "reopen") await runRealSecondPhase(core, stateDir, evidence, runtimeOptions, budget);
    else throw new Error(`unknown real phase ${phase}`);
  } catch (error) {
    const detail = sanitizeSynthetic(redact(error?.message ?? String(error), stateDir));
    evidence.checks.push({
      id: `${phase === "first" ? "phase1" : "phase2"}.run_failed`,
      status: "fail",
      detail,
    });
    evidence.error = sanitizeSynthetic(redact(error?.stack ?? String(error), stateDir)).split("\n").slice(0, 6).join("\n");
  } finally {
    if (budget !== undefined) {
      try {
        evidence.budget = budget.snapshot();
      } catch {
        evidence.budget = undefined;
      }
      await budget.close().catch(() => undefined);
    }
  }
  evidence.status = collectorStatus(evidence.checks);
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  process.exit(evidence.status === "pass" ? 0 : 1);
}

export function realChildArgs(mode, phase, stateDir, caps, apiKeyEnv) {
  return [
    SCRIPT,
    `--mode=${mode}`,
    `--phase=${phase}`,
    `--state=${stateDir}`,
    `--max-requests=${caps.maxRequests}`,
    `--max-input=${caps.maxInputTokens}`,
    `--max-output=${caps.maxOutputTokens}`,
    `--max-output-per-request=${caps.maxOutputPerRequest}`,
    `--max-output-per-summary=${caps.maxOutputPerRequestByOperation.completeSimple}`,
    ...(apiKeyEnv === undefined ? [] : [`--api-key-env=${apiKeyEnv}`]),
  ];
}

export async function readBudgetLedger(stateDir) {
  try {
    return JSON.parse(await readFile(join(stateDir, "budget-ledger.json"), "utf8"));
  } catch {
    return undefined;
  }
}

export function budgetEvidenceSummary(ledger) {
  if (ledger === undefined) return undefined;
  return {
    requests: ledger.requests,
    refused: ledger.refused ?? 0,
    inputReserved: ledger.inputReserved,
    outputReserved: ledger.outputReserved,
    inputActual: ledger.inputActual,
    outputActual: ledger.outputActual,
    violation: ledger.violation,
    records: ledger.records.map((record) => ({
      kind: record.kind,
      bytes: record.bytes,
      inputBound: record.inputBound,
      outputReserve: record.outputReserve,
      payloadSha256: record.payloadSha256,
      ...(record.usage === undefined ? {} : { usage: record.usage }),
    })),
  };
}

export async function runReal({ live }) {
  const started = Date.now();
  const checks = [];
  let stateDir;
  const record = (id, ok, detail) => {
    const safe = detail === undefined
      ? undefined
      : (stateDir === undefined ? String(detail) : redact(String(detail), stateDir)).slice(0, 800);
    checks.push({ id: `runner.${id}`, status: ok ? "pass" : "fail", ...(safe === undefined ? {} : { detail: safe }) });
    return ok;
  };
  const caps = realCapsFromArgs();
  const apiKeyEnv = argValue("--api-key-env=");
  if (live && (apiKeyEnv === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv))) {
    process.stderr.write("core-acceptance: --mode=real requires --api-key-env=NAME\n");
    return 2;
  }
  const phases = {};
  try {
    stateDir = await mkdtemp(join(tmpdir(), live ? "nanobot-real-acceptance-" : "nanobot-real-rehearsal-"));
    const rehearsalDir = join(stateDir, live ? "preflight" : "run");
    await mkdir(rehearsalDir, { recursive: true });
    await generateWorkspace(rehearsalDir);
    const first = await runChild(
      realChildArgs("real-rehearsal", "first", rehearsalDir, caps),
      ROOT,
      REAL_CHILD_TIMEOUT_MS,
    );
    phases.rehearsalFirst = { exitCode: first.code, signal: first.signal, timedOut: first.timedOut, durationMs: first.durationMs };
    record("rehearsal_first_process", first.code === 0 && !first.timedOut,
      first.code === 0 && !first.timedOut ? undefined : redact(first.error?.message ?? first.stderr.split("\n").slice(-4).join(" "), stateDir));
    const firstEvidence = await readEvidence(rehearsalDir, PHASE1_EVIDENCE);
    record("rehearsal_first_evidence", firstEvidence !== undefined && firstEvidence.status === "pass");

    const second = firstEvidence?.status === "pass"
      ? await runChild(
          realChildArgs("real-rehearsal", "reopen", rehearsalDir, caps),
          ROOT,
          REAL_CHILD_TIMEOUT_MS,
        )
      : undefined;
    if (second === undefined) {
      record("rehearsal_reopen_skipped", true, "phase 1 did not pass; no reopen dispatch");
    } else {
      phases.rehearsalReopen = { exitCode: second.code, signal: second.signal, timedOut: second.timedOut, durationMs: second.durationMs };
      record("rehearsal_reopen_process", second.code === 0 && !second.timedOut,
        second.code === 0 && !second.timedOut ? undefined : redact(second.error?.message ?? second.stderr.split("\n").slice(-4).join(" "), stateDir));
    }
    const secondEvidence = second === undefined ? undefined : await readEvidence(rehearsalDir, PHASE2_EVIDENCE);
    record("rehearsal_reopen_evidence", secondEvidence !== undefined && secondEvidence.status === "pass");

    const rehearsalLedger = await readBudgetLedger(rehearsalDir);
    const rehearsalChecks = [...(firstEvidence?.checks ?? []), ...(secondEvidence?.checks ?? [])];
    checks.push(...rehearsalChecks);
    const rehearsalPass = checks.every((check) => check.status === "pass");
    record("rehearsal.pass", rehearsalPass);
    const rehearsalBoundsPass = rehearsalLedger !== undefined
      && rehearsalLedger.requests <= caps.maxRequests
      && rehearsalLedger.inputReserved <= caps.maxInputTokens
      && rehearsalLedger.outputReserved <= caps.maxOutputTokens;
    record("rehearsal.bounds_pass", rehearsalBoundsPass,
      `${rehearsalLedger?.requests ?? "missing"}/${caps.maxRequests} requests, ` +
        `${rehearsalLedger?.inputReserved ?? "missing"}/${caps.maxInputTokens} input, ` +
        `${rehearsalLedger?.outputReserved ?? "missing"}/${caps.maxOutputTokens} output`);
    record("rehearsal.measured_requests",
      rehearsalLedger !== undefined && rehearsalLedger.requests <= caps.maxRequests,
      `${rehearsalLedger?.requests ?? "missing"}/${caps.maxRequests}`);
    record("rehearsal.measured_input_bound",
      rehearsalLedger !== undefined && rehearsalLedger.inputReserved <= caps.maxInputTokens,
      `${rehearsalLedger?.inputReserved ?? "missing"}/${caps.maxInputTokens}`);
    record("rehearsal.measured_output_bound",
      rehearsalLedger !== undefined && rehearsalLedger.outputReserved <= caps.maxOutputTokens,
      `${rehearsalLedger?.outputReserved ?? "missing"}/${caps.maxOutputTokens}`);
    const rehearsalBudget = budgetEvidenceSummary(rehearsalLedger);

    let liveEvidence;
    let liveLedger;
    let liveChecks = [];
    if (live) {
      if (!rehearsalPass || !rehearsalBoundsPass) {
        checks.push({ id: "runner.live_blocked_rehearsal", status: "fail", detail: "rehearsal did not pass or did not fit the caps; no live dispatch" });
      } else {
        const liveDir = join(stateDir, "live");
        await mkdir(liveDir, { recursive: true });
        await generateWorkspace(liveDir);
        const liveFirst = await runChild(realChildArgs("real", "first", liveDir, caps, apiKeyEnv), ROOT, REAL_CHILD_TIMEOUT_MS);
        phases.liveFirst = { exitCode: liveFirst.code, signal: liveFirst.signal, timedOut: liveFirst.timedOut, durationMs: liveFirst.durationMs };
        record("live_first_process", liveFirst.code === 0 && !liveFirst.timedOut,
          liveFirst.code === 0 && !liveFirst.timedOut ? undefined : redact(liveFirst.error?.message ?? liveFirst.stderr.split("\n").slice(-4).join(" "), stateDir));
        const liveFirstEvidence = await readEvidence(liveDir, PHASE1_EVIDENCE);
        record("live_first_evidence", liveFirstEvidence !== undefined && liveFirstEvidence.status === "pass");
        let liveSecondEvidence;
        if (liveFirstEvidence?.status === "pass") {
          const liveSecond = await runChild(realChildArgs("real", "reopen", liveDir, caps, apiKeyEnv), ROOT, REAL_CHILD_TIMEOUT_MS);
          phases.liveReopen = { exitCode: liveSecond.code, signal: liveSecond.signal, timedOut: liveSecond.timedOut, durationMs: liveSecond.durationMs };
          record("live_reopen_process", liveSecond.code === 0 && !liveSecond.timedOut,
            liveSecond.code === 0 && !liveSecond.timedOut ? undefined : redact(liveSecond.error?.message ?? liveSecond.stderr.split("\n").slice(-4).join(" "), stateDir));
          liveSecondEvidence = await readEvidence(liveDir, PHASE2_EVIDENCE);
          record("live_reopen_evidence", liveSecondEvidence !== undefined && liveSecondEvidence.status === "pass");
        } else {
          record("live_reopen_skipped", true, "phase 1 did not pass; no further provider dispatch");
        }
        liveChecks = [...(liveFirstEvidence?.checks ?? []), ...(liveSecondEvidence?.checks ?? [])];
        checks.push(...liveChecks);
        liveLedger = await readBudgetLedger(liveDir);
        record("live.measured_requests", liveLedger !== undefined && liveLedger.requests <= caps.maxRequests,
          `${liveLedger?.requests ?? "missing"}/${caps.maxRequests}`);
        record("live.measured_input_bound", liveLedger !== undefined && liveLedger.inputReserved <= caps.maxInputTokens,
          `${liveLedger?.inputReserved ?? "missing"}/${caps.maxInputTokens}`);
        record("live.measured_output_bound", liveLedger !== undefined && liveLedger.outputReserved <= caps.maxOutputTokens,
          `${liveLedger?.outputReserved ?? "missing"}/${caps.maxOutputTokens}`);
        record("live.no_budget_violation", liveLedger?.violation === null, String(liveLedger?.violation));
        liveEvidence = { first: liveFirstEvidence, reopen: liveSecondEvidence };
      }
    }

    const allPass = checks.length > 0 && checks.every((check) => check.status === "pass");
    const report = {
      runner: "core-acceptance",
      version: 1,
      status: allPass ? "pass" : "fail",
      mode: live ? "real-model" : "offline-real-rehearsal",
      provider: live
        ? { kind: "native", model: `${REAL_MODEL.provider}/${REAL_MODEL.modelId}`, thinking: REAL_THINKING, network: true }
        : { kind: "faux", model: `${PROVIDER}/${MODEL_ID}`, network: false, purpose: "rehearsal of the real flow" },
      assumptions: REAL_ASSUMPTIONS,
      caps: { ...caps, framingTokensPerRequest: INPUT_FRAMING_TOKENS_PER_REQUEST },
      budgetBehavior: {
        requests: "committed reservations before provider dispatch",
        refused: "pre-dispatch refusals; never dispatches",
        outputCaps: {
          generation: caps.maxOutputPerRequest,
          summarizer: caps.maxOutputPerRequestByOperation.completeSimple,
        },
        ledger: "temp-file rename without fsync, lock per phase; not power-loss durable",
        unobserved: "missing onPayload with abort/timeout fails closed with code unobserved",
        guardedMethods: ["streamSimple", "completeSimple"],
        unguardedMethods: [...UNGUARDED_MODEL_METHODS],
      },
      rehearsal: { checks: counts(rehearsalChecks), budget: rehearsalBudget,
        observations: { phase1: firstEvidence?.observations, phase2: secondEvidence?.observations } },
      ...(live ? { live: { checks: counts(liveChecks), budget: budgetEvidenceSummary(liveLedger),
        observations: { phase1: liveEvidence?.first?.observations, phase2: liveEvidence?.reopen?.observations } } } : {}),
      notRun: live
        ? ["A/B harness fixture comparison and parity claims", "channels, Telegram delivery and scheduled outbound sends", "the owner's real workspace, personal data and non-auth credentials", "Bubblewrap sandbox backend"]
        : ["live provider calls (rehearsal only)", "A/B harness fixture comparison and parity claims", "channels, Telegram delivery and scheduled outbound sends", "credentials, personal workspace and live data", "Bubblewrap sandbox backend"],
      limits: {
        childTimeoutMs: REAL_CHILD_TIMEOUT_MS,
        requestTimeoutMs: REAL_REQUEST_TIMEOUT_MS,
        compactionWaitMs: COMPACTION_WAIT_MS,
        budgetFramingTokensPerRequest: INPUT_FRAMING_TOKENS_PER_REQUEST,
        fillerChars: REAL_FILLER_CHARS,
      },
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


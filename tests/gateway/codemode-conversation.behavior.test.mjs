import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const packageRoot = process.env.PI_CODEMODE_CANDIDATE ?? new URL('../../', import.meta.url).pathname;
const modules = join(packageRoot, 'node_modules/@earendil-works');
const [chord, ai, durable, sqlite, nativeCodeMode, nativeSearch, integrationModule] = await Promise.all([
  import(join(modules, 'chord/dist/context/index.js')),
  import(join(modules, 'pi-ai/dist/index.js')),
  import(join(modules, 'pi-durable/dist/index.js')),
  import(join(modules, 'pi-durable/dist/storage/sqlite/node.js')),
  import(join(modules, 'pi-durable/dist/codemode/index.js')),
  import(join(modules, 'pi-durable/dist/tool-search/index.js')),
  import(join(packageRoot, 'dist/shared/codemode.js')),
]);

const { BACKGROUND_CONTEXT } = chord;
const { createModels, fauxAssistantMessage, fauxText, fauxToolCall, fauxProvider } = ai;
const { Type } = await import(join(packageRoot, 'node_modules/typebox/build/index.mjs'));
const { configure, createRegistry, defineExtension, defineTool, Harness, hook, ToolResultEntry, ToolTask } = durable;
const { openNodeSqliteStorage } = sqlite;
const { CODEMODE_TOOL_NAME } = nativeCodeMode;
const { TOOL_SEARCH_TOOL_NAME } = nativeSearch;
const { CODEMODE_BUDGETS, createCodeModeIntegration } = integrationModule;
const context = BACKGROUND_CONTEXT;
const model = { provider: 'faux', modelId: 'faux-1' };
const call = (name, args, id) => fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: 'toolUse' });
const final = (text) => fauxAssistantMessage([fauxText(text)]);
const within = (promise, ms = 20_000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`conversation probe exceeded ${ms}ms`)), ms);
  promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});

test('native Code Mode conversation requires exact host grant and is isolated per conversation', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-codemode-conversation-'));
  const integration = createCodeModeIntegration();
  let executions = 0;
  const synthetic = defineTool({
    name: 'synthetic_counter',
    description: 'Increment an in-memory synthetic counter and return the requested label',
    parameters: Type.Object({ label: Type.String() }),
    structuredOutputSchema: Type.Object({ label: Type.String(), sequence: Type.Number() }),
    callers: ['tools'],
    replay: 'unsafe',
    execute: async ({ label }) => ({ structuredOutput: { label, sequence: ++executions } }),
  });
  const syntheticExtension = defineExtension({ name: 'synthetic-counter', tools: [synthetic] });
  const registry = createRegistry();
  for (const extension of integration.extensions) registry.install(extension);
  registry.install(syntheticExtension);
  const registrations = new Map(registry.snapshot().tools().map(({ tool }) => [tool.name, tool]));
  const requireTool = (name) => {
    const tool = registrations.get(name);
    assert.ok(tool, `registered tool ${name}`);
    return tool;
  };
  const codemode = requireTool(CODEMODE_TOOL_NAME);
  assert.ok(!registrations.has(TOOL_SEARCH_TOOL_NAME), 'native tool_search is not installed');
  const effect = requireTool('synthetic_counter');
  const faux = fauxProvider();
  faux.setResponses([
    call(CODEMODE_TOOL_NAME, {
      code: `const matches = await searchTools('synthetic counter');
        if (!matches.some((tool) => tool.name === 'synthetic_counter')) throw new Error('tool not discoverable');
        return await tools.synthetic_counter({ label: 'approved conversation' });`,
    }, 'approved-code'),
    final('approved final answer'),
    fauxAssistantMessage([
      fauxToolCall(CODEMODE_TOOL_NAME, { code: `return await tools.synthetic_counter({ label: 'denied' });` }, { id: 'denied-code' }),
      fauxToolCall('synthetic_counter', { label: 'denied direct' }, { id: 'denied-direct' }),
      fauxToolCall(TOOL_SEARCH_TOOL_NAME, { query: 'synthetic counter' }, { id: 'denied-search' }),
    ], { stopReason: 'toolUse' }),
    final('ungranted final answer'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  let harness;
  try {
    harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'sessions.sqlite')), {
      models,
      registry,
      settings: { extensions: [] },
      conversationCreated: (tx, conversation) => configure(tx, conversation.id, {
        extensions: [], tools: [], modelTools: [],
      }),
    }, context);
    const approved = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model } }, context);
    const denied = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model } }, context);
    for (const conversation of [approved, denied]) {
      const agent = await conversation.agent(context);
      assert.deepEqual(agent.extensions, []);
      assert.deepEqual(agent.tools, []);
      assert.deepEqual(agent.callable, []);
      assert.deepEqual(agent.deferred, []);
    }

    // Grant exact installed registrations only to the approved conversation.
    await approved.configure({
      extensions: [...integration.extensions, syntheticExtension],
      tools: [codemode, effect],
      modelTools: [codemode],
    }, context);
    const granted = await approved.agent(context);
    assert.ok(granted.tools.some((tool) => tool.name === CODEMODE_TOOL_NAME));
    assert.ok(!granted.tools.some((tool) => tool.name === 'synthetic_counter'));
    assert.ok(granted.callable.some((tool) => tool.name === 'synthetic_counter'));
    assert.ok(!(await denied.agent(context)).tools.some((tool) => tool.name === CODEMODE_TOOL_NAME));

    harness.resume();
    const approvedRun = await within((await approved.submit({ type: 'input', content: 'use synthetic tool' }, context)).wait(context));
    assert.equal(approvedRun.status, 'done');
    assert.equal(executions, 1);
    const approvedEntries = [...(await approved.entries({}, 1000, undefined, context)).items].reverse();
    const approvedResults = approvedEntries.filter(ToolResultEntry.is).map((entry) => entry.model[0]);
    assert.deepEqual(approvedResults.map(({ toolName, isError }) => [toolName, isError]), [[CODEMODE_TOOL_NAME, false]]);
    assert.match(JSON.stringify(approvedResults[0].content), /approved conversation/);
    assert.ok(approvedEntries.some((entry) => entry.model?.some((message) =>
      message.role === 'assistant' && message.content?.some((part) => part.type === 'text' && part.text === 'approved final answer'))));

    const deniedRun = await within((await denied.submit({ type: 'input', content: 'try ungranted tools' }, context)).wait(context));
    assert.equal(deniedRun.status, 'done');
    assert.equal(executions, 1, 'ungranted conversation cannot invoke the synthetic effect');
    const deniedEntries = [...(await denied.entries({}, 1000, undefined, context)).items].reverse();
    const deniedResults = deniedEntries.filter(ToolResultEntry.is).map((entry) => entry.model[0]);
    assert.deepEqual(deniedResults.map(({ toolName, isError }) => [toolName, isError]), [
      [CODEMODE_TOOL_NAME, true], ['synthetic_counter', true], [TOOL_SEARCH_TOOL_NAME, true],
    ]);
    assert.ok(deniedResults.every(({ content }) => JSON.stringify(content).includes('not available')));
    assert.ok(deniedEntries.some((entry) => entry.model?.some((message) =>
      message.role === 'assistant' && message.content?.some((part) => part.type === 'text' && part.text === 'ungranted final answer'))));
  } finally {
    integration.stopAdmission();
    if (harness) await harness.close(context);
    await integration.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the configured Code Mode timeout is the script deadline, nested calls included', { timeout: 30_000 }, async () => {
  const { parseConfig } = await import(join(packageRoot, 'dist/config/index.js'));
  const base = { workspace: '/workspace', dataDir: '/state', model, allowedModels: [model] };
  assert.equal(parseConfig({ ...base, codemode: { enabled: true, timeoutSeconds: 180 } }, '/').codemode.timeoutSeconds, 180);
  assert.equal(parseConfig({ ...base, codemode: { enabled: true } }, '/').codemode.timeoutSeconds, undefined);
  for (const timeoutSeconds of [0, 3601, 1.5, '60']) {
    assert.throws(() => parseConfig({ ...base, codemode: { enabled: true, timeoutSeconds } }, '/'), /codemode\.timeoutSeconds/);
  }

  // A nested call that only ends when aborted: the script fails at the configured deadline, far
  // below the 60-second default, and even a larger requested `timeout_ms` is clamped to it.
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-codemode-timeout-'));
  const integration = createCodeModeIntegration({ timeoutMs: 300 });
  const pending = defineTool({
    name: 'synthetic_pending',
    description: 'Wait until cancelled',
    parameters: Type.Object({}),
    callers: ['tools'],
    replay: 'unsafe',
    execute: (_args, _api, ctx) => new Promise((_resolve, reject) => {
      const signal = ctx.abortSignal;
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const pendingExtension = defineExtension({ name: 'synthetic-pending', tools: [pending] });
  const registry = createRegistry();
  for (const extension of integration.extensions) registry.install(extension);
  registry.install(pendingExtension);
  const registrations = new Map(registry.snapshot().tools().map(({ tool }) => [tool.name, tool]));
  const faux = fauxProvider();
  faux.setResponses([
    call(CODEMODE_TOOL_NAME, {
      code: '// @options: {"timeout_ms": 60000}\nreturn await tools.synthetic_pending({});',
    }, 'pending-code'),
    final('timed out'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  let harness;
  try {
    harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'sessions.sqlite')), {
      models, registry, settings: { extensions: [] },
    }, context);
    const conversation = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model } }, context);
    await conversation.configure({
      extensions: [...integration.extensions, pendingExtension],
      tools: [registrations.get(CODEMODE_TOOL_NAME), pending],
      modelTools: [registrations.get(CODEMODE_TOOL_NAME)],
    }, context);
    harness.resume();
    const started = Date.now();
    const run = await within((await conversation.submit({ type: 'input', content: 'wait' }, context)).wait(context), 10_000);
    assert.equal(run.status, 'done');
    assert.ok(Date.now() - started < 10_000, 'the configured deadline, not 60 seconds, ended the script');
    const results = [...(await conversation.entries({}, 100, undefined, context)).items]
      .filter(ToolResultEntry.is).map((entry) => entry.model[0]);
    const script = results.find((result) => result.toolCallId === 'pending-code');
    assert.equal(script?.isError, true, JSON.stringify(script?.content));
    assert.match(JSON.stringify(script.content), /time/i);
  } finally {
    integration.stopAdmission();
    if (harness) await harness.close(context);
    await integration.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Shared Harness fixture for concurrent Code Mode admission tests. */
async function openAdmissionFixture(label, scripts, { timeoutMs } = {}) {
  const directory = await mkdtemp(join(tmpdir(), `nanobot-codemode-${label}-`));
  const integration = createCodeModeIntegration(timeoutMs === undefined ? {} : { timeoutMs });
  const entered = new Map();
  const gates = new Map();
  const beforeToolEntered = new Map();
  const executionOrder = [];
  const callCounts = new Map();
  let inFlight = 0;
  let maxConcurrent = 0;

  const ensureEntered = (tag) => {
    if (!entered.has(tag)) entered.set(tag, deferred());
    return entered.get(tag);
  };
  const ensureGate = (tag) => {
    if (!gates.has(tag)) gates.set(tag, deferred());
    return gates.get(tag);
  };
  const ensureBeforeTool = (tag) => {
    if (!beforeToolEntered.has(tag)) beforeToolEntered.set(tag, deferred());
    return beforeToolEntered.get(tag);
  };

  const gateTool = defineTool({
    name: 'synthetic_gate',
    description: 'Wait on a test-controlled barrier and return the label',
    parameters: Type.Object({ tag: Type.String(), wait: Type.Optional(Type.Boolean()) }),
    structuredOutputSchema: Type.Object({ tag: Type.String(), count: Type.Number() }),
    callers: ['tools'],
    replay: 'unsafe',
    execute: async ({ tag, wait }, _api, ctx) => {
      const count = (callCounts.get(tag) ?? 0) + 1;
      callCounts.set(tag, count);
      executionOrder.push(tag);
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      ensureEntered(tag).resolve();
      try {
        if (wait) {
          await new Promise((resolve, reject) => {
            const signal = ctx.abortSignal;
            if (signal?.aborted) { reject(signal.reason); return; }
            const onAbort = () => reject(signal.reason);
            signal?.addEventListener('abort', onAbort, { once: true });
            ensureGate(tag).promise.then(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
        return { structuredOutput: { tag, count } };
      } finally {
        inFlight--;
      }
    },
  });
  const tagByConversation = new Map();
  const gateExtension = defineExtension({
    name: 'synthetic-gate',
    tools: [gateTool],
    hooks: [hook(ToolTask, {
      beforeTool(toolCall, api) {
        if (toolCall.name === CODEMODE_TOOL_NAME) {
          const tag = tagByConversation.get(api.conversationId);
          if (tag !== undefined) ensureBeforeTool(tag).resolve();
        }
        return undefined;
      },
    })],
  });

  const registry = createRegistry();
  for (const extension of integration.extensions) registry.install(extension);
  registry.install(gateExtension);
  const registrations = new Map(registry.snapshot().tools().map(({ tool }) => [tool.name, tool]));
  const codemode = registrations.get(CODEMODE_TOOL_NAME);

  const faux = fauxProvider();
  const respond = (llmContext) => {
    const firstUser = llmContext.messages.find((m) => m.role === 'user');
    const tag = typeof firstUser?.content === 'string'
      ? firstUser.content
      : firstUser?.content?.find((part) => part.type === 'text')?.text;
    const hasResult = llmContext.messages.some((m) => m.role === 'toolResult');
    if (hasResult) return final(`done:${tag}`);
    const code = scripts.get(tag);
    assert.ok(code, `script for tag ${tag}`);
    return call(CODEMODE_TOOL_NAME, { code }, `code-${tag}`);
  };
  faux.setResponses(Array.from({ length: scripts.size * 2 + 4 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'sessions.sqlite')), {
    models,
    registry,
    settings: { extensions: [] },
  }, context);
  harness.resume();

  const createChat = async (tag) => {
    const conversation = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model } }, context);
    tagByConversation.set(conversation.id, tag);
    await conversation.configure({
      extensions: [...integration.extensions, gateExtension],
      tools: [codemode, gateTool],
      modelTools: [codemode],
    }, context);
    return conversation;
  };

  const resultsOf = async (conversation) => [...(await conversation.entries({}, 100, undefined, context)).items]
    .filter(ToolResultEntry.is)
    .map((entry) => entry.model[0]);

  return {
    integration,
    harness,
    createChat,
    resultsOf,
    entered: (tag) => ensureEntered(tag).promise,
    beforeTool: (tag) => ensureBeforeTool(tag).promise,
    release: (tag) => ensureGate(tag).resolve(),
    executionOrder,
    callCounts,
    get maxConcurrent() { return maxConcurrent; },
    async cleanup() {
      for (const gate of gates.values()) gate.resolve();
      integration.stopAdmission();
      await harness.close(context);
      await integration.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('concurrent Code Mode requests queue FIFO at the two-worker limit and succeed without exhaustion', { timeout: 30_000 }, async () => {
  const scripts = new Map([
    ['1', `return await tools.synthetic_gate({ tag: '1', wait: true });`],
    ['2', `return await tools.synthetic_gate({ tag: '2', wait: true });`],
    ['3', `return await tools.synthetic_gate({ tag: '3', wait: true });`],
    ['4', `return await tools.synthetic_gate({ tag: '4', wait: false });`],
  ]);
  const fx = await openAdmissionFixture('fifo', scripts);
  try {
    const [c1, c2, c3, c4] = await Promise.all(['1', '2', '3', '4'].map((tag) => fx.createChat(tag)));
    const r1 = (await c1.submit({ type: 'input', content: '1' }, context)).wait(context);
    const r2 = (await c2.submit({ type: 'input', content: '2' }, context)).wait(context);
    await Promise.all([within(fx.entered('1'), 10_000), within(fx.entered('2'), 10_000)]);
    assert.equal(fx.maxConcurrent, CODEMODE_BUDGETS.maxWorkers);

    // Enqueue 3 strictly before 4 so FIFO order is deterministic.
    const r3 = (await c3.submit({ type: 'input', content: '3' }, context)).wait(context);
    await within(fx.beforeTool('3'), 10_000);
    await new Promise((resolve) => setImmediate(resolve));
    const r4 = (await c4.submit({ type: 'input', content: '4' }, context)).wait(context);
    await within(fx.beforeTool('4'), 10_000);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(fx.callCounts.get('3') ?? 0, 0, '3 waits while both workers are busy');
    assert.equal(fx.callCounts.get('4') ?? 0, 0, '4 waits while both workers are busy');

    // Releasing 1 frees one worker after real exit; 3 (head of FIFO) runs next, not 4.
    fx.release('1');
    await within(fx.entered('3'), 10_000);
    assert.equal(fx.callCounts.get('4') ?? 0, 0, '4 still waits behind 3');
    assert.equal(fx.maxConcurrent, CODEMODE_BUDGETS.maxWorkers);

    // Releasing 2 and 3 lets 4 finish; all four succeed once without capacity errors.
    fx.release('2');
    fx.release('3');
    const settled = await within(Promise.all([r1, r2, r3, r4]), 15_000);
    assert.deepEqual(settled.map((s) => s.status), ['done', 'done', 'done', 'done']);
    assert.deepEqual(fx.executionOrder.slice(2), ['3', '4']);
    for (const [tag, chat] of [['1', c1], ['2', c2], ['3', c3], ['4', c4]]) {
      assert.equal(fx.callCounts.get(tag), 1, `tag ${tag} ran exactly once`);
      const results = await fx.resultsOf(chat);
      const script = results.find((r) => r.toolCallId === `code-${tag}`);
      assert.equal(script?.isError, false, `tag ${tag} succeeded: ${JSON.stringify(script?.content)}`);
    }
  } finally {
    await fx.cleanup();
  }
});

test('queued Code Mode request respects its overall deadline and does not leak slots', { timeout: 30_000 }, async () => {
  const scripts = new Map([
    ['1', `return await tools.synthetic_gate({ tag: '1', wait: true });`],
    ['2', `return await tools.synthetic_gate({ tag: '2', wait: true });`],
    ['3', `// @options: {"timeout_ms": 150}\nreturn await tools.synthetic_gate({ tag: '3', wait: false });`],
    ['4', `return await tools.synthetic_gate({ tag: '4', wait: false });`],
  ]);
  const fx = await openAdmissionFixture('queue-timeout', scripts);
  try {
    const [c1, c2, c3, c4] = await Promise.all(['1', '2', '3', '4'].map((tag) => fx.createChat(tag)));
    const r1 = (await c1.submit({ type: 'input', content: '1' }, context)).wait(context);
    const r2 = (await c2.submit({ type: 'input', content: '2' }, context)).wait(context);
    await Promise.all([within(fx.entered('1'), 10_000), within(fx.entered('2'), 10_000)]);

    const started = Date.now();
    const r3 = await within((await c3.submit({ type: 'input', content: '3' }, context)).wait(context), 5_000);
    assert.equal(r3.status, 'done');
    assert.ok(Date.now() - started < 5_000, 'queued request timed out near its deadline');
    assert.equal(fx.callCounts.get('3') ?? 0, 0, 'timed-out waiter never executed its script');
    const r3Result = (await fx.resultsOf(c3)).find((r) => r.toolCallId === 'code-3');
    assert.equal(r3Result?.isError, true);
    assert.match(JSON.stringify(r3Result?.content), /timed out/i);

    // Releasing workers lets a subsequent request succeed cleanly (no leaked capacity).
    fx.release('1');
    fx.release('2');
    await within(Promise.all([r1, r2]), 10_000);
    const r4 = await within((await c4.submit({ type: 'input', content: '4' }, context)).wait(context), 10_000);
    assert.equal(r4.status, 'done');
    assert.equal(fx.callCounts.get('4'), 1);
  } finally {
    await fx.cleanup();
  }
});

test('cancelling a queued Code Mode request removes it without blocking later waiters or leaking slots', { timeout: 30_000 }, async () => {
  const scripts = new Map([
    ['1', `return await tools.synthetic_gate({ tag: '1', wait: true });`],
    ['2', `return await tools.synthetic_gate({ tag: '2', wait: true });`],
    ['3', `return await tools.synthetic_gate({ tag: '3', wait: false });`],
    ['4', `return await tools.synthetic_gate({ tag: '4', wait: false });`],
  ]);
  const fx = await openAdmissionFixture('queue-cancel', scripts);
  try {
    const [c1, c2, c3, c4] = await Promise.all(['1', '2', '3', '4'].map((tag) => fx.createChat(tag)));
    const r1 = (await c1.submit({ type: 'input', content: '1' }, context)).wait(context);
    const r2 = (await c2.submit({ type: 'input', content: '2' }, context)).wait(context);
    await Promise.all([within(fx.entered('1'), 10_000), within(fx.entered('2'), 10_000)]);

    const r3 = (await c3.submit({ type: 'input', content: '3' }, context)).wait(context);
    await within(fx.beforeTool('3'), 10_000);
    await new Promise((resolve) => setImmediate(resolve));
    const r4 = (await c4.submit({ type: 'input', content: '4' }, context)).wait(context);
    await within(fx.beforeTool('4'), 10_000);
    await new Promise((resolve) => setImmediate(resolve));

    // Abort the queued conversation 3 while workers 1 and 2 remain busy.
    await within(c3.abort(context), 5_000);
    const settled3 = await within(r3, 5_000);
    assert.notEqual(settled3.status, 'done');
    assert.equal(fx.callCounts.get('3') ?? 0, 0, 'cancelled waiter never ran');

    // Releasing worker 1 immediately serves 4 without leaking 3's slot.
    fx.release('1');
    fx.release('2');
    const [s1, s2, s4] = await within(Promise.all([r1, r2, r4]), 10_000);
    assert.deepEqual([s1.status, s2.status, s4.status], ['done', 'done', 'done']);
    assert.equal(fx.callCounts.get('3') ?? 0, 0);
    assert.equal(fx.callCounts.get('4'), 1);
  } finally {
    await fx.cleanup();
  }
});

test('bounded Code Mode queue rejects overflow fast and shutdown drains active and queued calls', { timeout: 30_000 }, async () => {
  const totalQueued = CODEMODE_BUDGETS.maxQueued;
  const scripts = new Map([
    ['1', `return await tools.synthetic_gate({ tag: '1', wait: true });`],
    ['2', `return await tools.synthetic_gate({ tag: '2', wait: true });`],
    ['overflow', `return await tools.synthetic_gate({ tag: 'overflow', wait: false });`],
  ]);
  for (let i = 1; i <= totalQueued; i++) {
    scripts.set(`q${i}`, `return await tools.synthetic_gate({ tag: 'q${i}', wait: false });`);
  }
  const fx = await openAdmissionFixture('queue-bound-shutdown', scripts);
  try {
    const [c1, c2, cOverflow] = await Promise.all(['1', '2', 'overflow'].map((tag) => fx.createChat(tag)));
    const queuedChats = await Promise.all(
      Array.from({ length: totalQueued }, (_, idx) => fx.createChat(`q${idx + 1}`)),
    );
    const r1 = (await c1.submit({ type: 'input', content: '1' }, context)).wait(context);
    const r2 = (await c2.submit({ type: 'input', content: '2' }, context)).wait(context);
    await Promise.all([within(fx.entered('1'), 10_000), within(fx.entered('2'), 10_000)]);

    // Fill the bounded queue to capacity.
    const queuedRuns = [];
    for (let i = 0; i < totalQueued; i++) {
      const tag = `q${i + 1}`;
      queuedRuns.push((await queuedChats[i].submit({ type: 'input', content: tag }, context)).wait(context));
      await within(fx.beforeTool(tag), 10_000);
    }
    await new Promise((resolve) => setImmediate(resolve));

    // One more request fails fast because the queue is full.
    const overflowRun = await within((await cOverflow.submit({ type: 'input', content: 'overflow' }, context)).wait(context), 5_000);
    assert.equal(overflowRun.status, 'done');
    assert.equal(fx.callCounts.get('overflow') ?? 0, 0);
    const overflowResult = (await fx.resultsOf(cOverflow)).find((r) => r.toolCallId === 'code-overflow');
    assert.equal(overflowResult?.isError, true);
    assert.match(JSON.stringify(overflowResult?.content), /queue is full/i);

    // Shutdown aborts queued waiters and active workers cleanly without hanging.
    const drained = Promise.allSettled([r1, r2, ...queuedRuns]);
    fx.integration.stopAdmission();
    await within(fx.harness.close(context), 10_000);
    await within(fx.integration.close(), 10_000);
    await within(drained, 5_000);
    for (let i = 1; i <= totalQueued; i++) {
      assert.equal(fx.callCounts.get(`q${i}`) ?? 0, 0, `queued waiter q${i} never ran after shutdown`);
    }
  } finally {
    await fx.cleanup();
  }
});

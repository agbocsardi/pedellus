// Configurable memory-digestion bounds: batch size, tool-call budget, run deadline and the write
// budget. These checks run the real Gateway over a faux provider and a disposable synthetic
// workspace. They cover config validation and plumbing into the accepted task, the native call-time
// tool-call cap (refused calls included), the changed-file and changed-text refusals before a
// mutation, budget persistence across a replay/reopen, no parallel overshoot, and the one native
// parked-task retry an ordinary start performs.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL('../../', import.meta.url).pathname;
const modules = join(packageRoot, 'node_modules/@earendil-works');
const [
  { parseConfig },
  { openGateway },
  {
    createMemoryDigest,
    MEMORY_DIGEST_RESULT_ENTRY_KIND,
  },
  { createDigestSource, DigestCursorDoc },
  { DIGEST_RUN_LIMITS_DEFAULT, digestRunLimitsFrom, validateDigestRunLimits },
  { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall },
  { BACKGROUND_CONTEXT },
] = await Promise.all([
  import(new URL('../../dist/config/index.js', import.meta.url).href),
  import(new URL('../../dist/gateway/index.js', import.meta.url).href),
  import(new URL('../../dist/history/digest/memory-digest.js', import.meta.url).href),
  import(new URL('../../dist/history/digest/digestion.js', import.meta.url).href),
  import(new URL('../../dist/history/digest/digest-limits.js', import.meta.url).href),
  import(`${modules}/pi-ai/dist/index.js`),
  import(`${modules}/chord/dist/context/index.js`),
]);

const context = BACKGROUND_CONTEXT;
const WAIT_MS = 15_000;
const SESSION = 'cli:memory-digest-bounds';
const PROVIDER = 'digest-bounds-faux';
const MODEL = { provider: PROVIDER, modelId: 'synthetic' };

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function within(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function user(text) {
  return { kind: 'pi.user', model: [{ role: 'user', content: text, timestamp: 1_000 }] };
}

function assistant(text) {
  return { kind: 'pi.assistant', model: [fauxAssistantMessage(text)] };
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  return (Array.isArray(message?.content) ? message.content : [])
    .flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    .join('');
}

function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return messageText(message);
  }
  return '';
}

function transcriptText(messages) {
  return JSON.stringify(messages);
}

async function fixtureWorkspace() {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-digest-bounds-'));
  const workspace = join(directory, 'workspace');
  const dataDir = join(directory, 'state');
  await mkdir(workspace, { recursive: true });
  return { directory, workspace, dataDir };
}

function digestConfig(fixture, overrides = {}) {
  const { digest, ...rest } = overrides;
  return parseConfig({
    workspace: fixture.workspace,
    dataDir: fixture.dataDir,
    model: MODEL,
    allowedModels: [MODEL],
    toolAllowlist: ['read', 'write', 'edit'],
    // An explicit background model is required; the foreground conversation's is never inherited.
    digest: { model: MODEL, ...(digest ?? {}) },
    episodeSummary: { enabled: false },
    ...rest,
  }, fixture.directory);
}

async function openStore(fixture, script, overrides = {}, openOptions = {}) {
  const faux = fauxProvider({
    provider: PROVIDER,
    models: [{ id: MODEL.modelId, name: 'Synthetic digest model' }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const calls = [];
  const dispatcher = (request, options, _state, model) => {
    faux.appendResponses([dispatcher]);
    const input = lastUserText(request.messages);
    calls.push(input);
    if (input.startsWith('[internal memory digest result]')) {
      return fauxAssistantMessage('Digest result noted.');
    }
    return script(request, options, model);
  };
  faux.setResponses([dispatcher]);
  const config = digestConfig(fixture, overrides);
  const gateway = await openGateway(config, context, { models, ...openOptions });
  return { faux, models, config, calls, gateway };
}

async function closedEpisode(harness, conversationId, drafts) {
  await harness.commit(async (tx) => {
    for (const draft of drafts) await tx.appendEntry(conversationId, draft);
  }, context);
  const conversation = await harness.conversation(conversationId, context);
  assert.ok(conversation !== undefined);
  await conversation.reset(undefined, context);
}

async function cursorDoc(harness, conversationId) {
  return harness.snapshot(DigestCursorDoc, conversationId, context);
}

async function taskOf(harness, taskId) {
  return harness.getTask(taskId, context);
}

async function settleTask(harness, taskId) {
  await waitFor(async () => (await taskOf(harness, taskId))?.state.status === 'terminal', `task ${taskId} terminal`);
  return taskOf(harness, taskId);
}

async function targetOf(harness, taskId) {
  return harness.commit(async (tx) => {
    const page = await tx.scanConversations({ ownerTaskId: taskId }, 5);
    return page.items.find((conversation) => conversation.owner?.taskId === taskId);
  }, context);
}

async function toolResults(harness, conversationId) {
  const conversation = await harness.conversation(conversationId, context);
  assert.ok(conversation !== undefined);
  const entries = (await conversation.entries({ order: 'ascending' }, 300, undefined, context)).items;
  return entries
    .flatMap((entry) => (entry.model ?? []))
    .filter((message) => message.role === 'toolResult')
    .map((message) => ({ name: message.toolName, text: messageText(message), isError: message.isError === true }));
}

async function startDigest(gateway) {
  const origin = await gateway.conversationFor(SESSION, context);
  return gateway.memoryDigest.start({
    id: origin.id,
    commit: (change, ctx) => origin.commit(change, ctx),
  }, context);
}

function toolRead(path, id) {
  return fauxAssistantMessage([fauxToolCall('read', { path }, { id })], { stopReason: 'toolUse' });
}

function toolWrite(path, content, id) {
  return fauxAssistantMessage([fauxToolCall('write', { path, content }, { id })], { stopReason: 'toolUse' });
}

function toolEdit(path, oldText, newText, id) {
  return fauxAssistantMessage([fauxToolCall('edit', { path, edits: [{ oldText, newText }] }, { id })], { stopReason: 'toolUse' });
}

test('digest config validates its episode ceiling and positive integer bounds without starting work', () => {
  const fixture = { directory: tmpdir(), workspace: join(tmpdir(), 'digest-config-ws'), dataDir: join(tmpdir(), 'digest-config-data') };
  const base = { workspace: fixture.workspace, dataDir: fixture.dataDir, model: MODEL, toolAllowlist: [] };
  assert.equal(parseConfig(base, fixture.directory).digest, undefined, 'absent config keeps the defaults');
  // One ordinary closed episode fits these defaults, so it is digested in one pass: the character
  // bound is the real limit and the entry cap only stops floods of tiny or evidence-free entries.
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.charsPerBatch, 200_000);
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.entriesPerBatch, 2_000);
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.maxToolCalls, 24);
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.maxRequests, 12);
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.maxInputTokens, 500_000);
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.runTimeoutMs, 600_000);
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.maxChangedFiles, 8);
  assert.equal(DIGEST_RUN_LIMITS_DEFAULT.maxDiffChars, 32_000);
  const partial = parseConfig({
    ...base,
    digest: { entriesPerBatch: 4, maxToolCalls: 3, runTimeoutSeconds: 60 },
  }, fixture.directory);
  assert.deepEqual({ ...partial.digest }, { entriesPerBatch: 4, maxToolCalls: 3, runTimeoutSeconds: 60 });
  // Every field is overridable, wider or narrower, without touching the others.
  const wider = parseConfig({
    ...base,
    digest: { entriesPerBatch: 5_000, charsPerBatch: 400_000 },
  }, fixture.directory);
  assert.deepEqual({ ...wider.digest }, { entriesPerBatch: 5_000, charsPerBatch: 400_000 });
  assert.deepEqual(
    { ...digestRunLimitsFrom({ ...DIGEST_RUN_LIMITS_DEFAULT, ...wider.digest }) },
    { ...DIGEST_RUN_LIMITS_DEFAULT, entriesPerBatch: 5_000, charsPerBatch: 400_000 },
    'a capture keeps the accepted override, not the defaults',
  );
  const minimum = parseConfig({ ...base, digest: { charsPerBatch: 2 } }, fixture.directory);
  assert.equal(minimum.digest.charsPerBatch, 2, '2 UTF-16 units is the smallest usable character bound');
  assert.equal(digestRunLimitsFrom({ ...DIGEST_RUN_LIMITS_DEFAULT, charsPerBatch: 1 }), undefined);
  assert.equal(digestRunLimitsFrom({ ...DIGEST_RUN_LIMITS_DEFAULT, charsPerBatch: 2 }).charsPerBatch, 2);
  // Two entries is the smallest batch that can always advance past a non-evidence entry such as an
  // episode's opening reset marker; one would refuse its own acknowledgement and wedge the cursor.
  assert.throws(
    () => parseConfig({ ...base, digest: { entriesPerBatch: 1 } }, fixture.directory),
    /digest.entriesPerBatch must be an integer of at least 2/,
  );
  assert.equal(parseConfig({ ...base, digest: { entriesPerBatch: 2 } }, fixture.directory).digest.entriesPerBatch, 2);
  assert.equal(digestRunLimitsFrom({ ...DIGEST_RUN_LIMITS_DEFAULT, entriesPerBatch: 1 }), undefined);
  assert.equal(digestRunLimitsFrom({ ...DIGEST_RUN_LIMITS_DEFAULT, entriesPerBatch: 2 }).entriesPerBatch, 2);
  assert.throws(
    () => validateDigestRunLimits({ ...DIGEST_RUN_LIMITS_DEFAULT, entriesPerBatch: 1 }),
    /entriesPerBatch must be an integer of at least 2/,
  );
  assert.doesNotThrow(() => validateDigestRunLimits({ ...DIGEST_RUN_LIMITS_DEFAULT, entriesPerBatch: 2 }));
  for (const bad of [
    { enabled: true },
    { intervalSeconds: 60 },
    { entriesPerBatch: 0 },
    { entriesPerBatch: 1 },
    { charsPerBatch: 1 },
    { charsPerBatch: -1 },
    { maxToolCalls: 1.5 },
    { episodesPerRun: 0 },
    { episodesPerRun: 1.5 },
    { maxChangedFiles: '8' },
    { maxDiffChars: null },
    { runTimeoutSeconds: 0 },
  ]) {
    assert.throws(
      () => parseConfig({ ...base, digest: bad }, fixture.directory),
      (error) => error instanceof Error && /digest/.test(error.message),
      `digest ${JSON.stringify(bad)} must be rejected`,
    );
  }
});

test('configured batch bounds reach the source and are captured in the accepted task', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const store = await openStore(fixture, () => fauxAssistantMessage('No durable fact in this batch.'), {
    digest: {
      entriesPerBatch: 2,
      charsPerBatch: 40,
      maxToolCalls: 4,
      runTimeoutSeconds: 120,
      maxChangedFiles: 1,
      maxDiffChars: 1_000,
    },
  });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [
    user('A'.repeat(30)),
    user('B'.repeat(30)),
    user('C'.repeat(30)),
  ]);

  // The source honours a batch bound at read and at re-derivation; a different bound set is rejected
  // instead of silently producing a wider chunk.
  const source = createDigestSource({
    harness: store.gateway.harness,
    sessions: async () => [{ sessionKey: SESSION, conversationId: origin.id }],
    limits: { entriesPerBatch: 2, charsPerBatch: 5 },
  });
  const configured = await source.readClosed(context);
  assert.equal(configured.status, 'batch');
  assert.equal(configured.entries.length, 1);
  assert.equal(configured.entries[0].text.length, 5);
  const ref = {
    sessionKey: configured.sessionKey,
    conversationId: configured.conversationId,
    episodeStartEntryId: configured.episodeStartEntryId,
    episodeEndEntryId: configured.episodeEndEntryId,
    firstEntryId: configured.firstEntryId,
    firstItemIndex: configured.firstItemIndex,
    firstTextStart: configured.firstTextStart,
    throughEntryId: configured.throughEntryId,
    throughItemIndex: configured.throughItemIndex,
    throughChars: configured.throughChars,
    complete: configured.complete,
    cursor: configured.cursor,
  };
  const replayed = await source.readBatch(ref, context, { entriesPerBatch: 2, charsPerBatch: 5 });
  assert.deepEqual(replayed.entries, configured.entries);
  await assert.rejects(
    source.readBatch(ref, context, { ...DIGEST_RUN_LIMITS_DEFAULT }),
    /no longer matches/,
  );

  // A new start uses the configured batch and records every accepted bound in the task input.
  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  // The range holds the turns closed before the still-unanswered last owner message; the configured
  // 2-entry/40-character bounds cut it at the character limit (one 30-character turn plus 10).
  assert.equal(started.evidenceEntries, 2, 'the first range is split by the configured bounds');
  const task = await taskOf(store.gateway.harness, started.taskId);
  assert.deepEqual({ ...task.input.limits }, {
    entriesPerBatch: 2,
    charsPerBatch: 40,
    maxToolCalls: 4,
    maxRequests: 12,
    maxInputTokens: 500_000,
    runTimeoutMs: 120_000,
    maxChangedFiles: 1,
    maxDiffChars: 1_000,
    spendingAdmissionOnly: true,
  });
  assert.equal((await settleTask(store.gateway.harness, started.taskId)).state.outcome.result.outcome, 'digested');
});

test('exact tool-call and changed-file bounds admit one clean run and stay silent', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeFile(join(fixture.workspace, 'SOUL.md'), 'owner rules\n', 'utf8');
  const store = await openStore(fixture, (request) => {
    const text = transcriptText(request.messages);
    if (!text.includes('read-soul')) return toolRead('SOUL.md', 'read-soul');
    if (!text.includes('write-one')) return toolWrite('memory/one.md', '- ADDED-FACT-19\n', 'write-one');
    return fauxAssistantMessage('Recorded the fact in memory/one.md.');
  }, { digest: { maxToolCalls: 2, maxChangedFiles: 1, maxDiffChars: 1_000 } });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('ADDED-FACT-19'), assistant('Noted.')]);

  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'completed', JSON.stringify(task.state.outcome));
  assert.equal(task.state.outcome.result.outcome, 'digested');
  assert.match(await readFile(join(fixture.workspace, 'memory/one.md'), 'utf8'), /ADDED-FACT-19/);
  assert.ok((await cursorDoc(store.gateway.harness, origin.id)).nextEntryId > started.throughEntryId);
  // A successful run notifies nobody: only the two digest requests reached the provider.
  const originHandle = await store.gateway.harness.conversation(origin.id, context);
  const notices = (await originHandle.entries({ order: 'ascending' }, 100, undefined, context)).items
    .filter((entry) => entry.kind === MEMORY_DIGEST_RESULT_ENTRY_KIND);
  assert.deepEqual(notices, []);
  await originHandle.waitForIdle(context);
  assert.equal(store.calls.length, 3, 'two tool rounds and the answer are the only requests');
  assert.equal(task.state.outcome.result.model, `${PROVIDER}/${MODEL.modelId}`,
    'the outcome names the explicit background model');
  assert.equal(task.state.outcome.result.requests, 3, 'every committed response is counted as a request');
  assert.ok(task.state.outcome.result.inputTokens > 0, 'actual input tokens are recorded');
  assert.ok(task.state.outcome.result.changedFiles >= 1, 'reserved writes are recorded');
});

test('the tool-call cap counts a refused call and fails the batch without a cursor move', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeFile(join(fixture.workspace, 'SOUL.md'), 'owner rules\n', 'utf8');
  await writeFile(join(fixture.workspace, 'AGENTS.md'), 'AGENT-RULES-KEEP\n', 'utf8');
  const store = await openStore(fixture, (request) => {
    const text = transcriptText(request.messages);
    if (!text.includes('read-first')) return toolRead('SOUL.md', 'read-first');
    if (!text.includes('write-first')) return toolWrite('memory/first.md', '- first fact\n', 'write-first');
    if (!text.includes('write-over-budget')) return toolWrite('memory/ok.md', '- fact\n', 'write-over-budget');
    return fauxAssistantMessage('The last write was blocked.');
  }, { digest: { maxToolCalls: 2 } });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('A durable fact.'), assistant('Noted.')]);

  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'failed');
  assert.match(task.state.outcome.error.message, /tool call failed/);
  assert.equal(task.state.outcome.result.consumed, false);
  assert.equal(await cursorDoc(store.gateway.harness, origin.id), undefined, 'a refused budget writes no cursor');
  assert.equal(await readFile(join(fixture.workspace, 'AGENTS.md'), 'utf8'), 'AGENT-RULES-KEEP\n');
  assert.equal(await exists(join(fixture.workspace, 'memory/ok.md')), false, 'the over-budget mutation never ran');
  const target = await targetOf(store.gateway.harness, started.taskId);
  const results = await toolResults(store.gateway.harness, target.id);
  assert.deepEqual(results.map((result) => [result.name, result.isError]), [
    ['read', false],
    ['write', false],
    ['write', true],
  ]);
  assert.match(results[2].text, /tool-call budget/, 'the refused call still used one of the two calls');
});

test('changed-file and changed-text bounds refuse before mutation, including repeated file edits', { timeout: 40_000 }, async (t) => {
  const filesFixture = await fixtureWorkspace();
  const diffFixture = await fixtureWorkspace();
  t.after(() => rm(filesFixture.directory, { recursive: true, force: true }));
  t.after(() => rm(diffFixture.directory, { recursive: true, force: true }));
  const filesStore = await openStore(filesFixture, (request) => {
    const text = transcriptText(request.messages);
    if (!text.includes('write-a')) return toolWrite('memory/a.md', '- a\n', 'write-a');
    if (!text.includes('write-b')) return toolWrite('memory/b.md', '- b\n', 'write-b');
    return fauxAssistantMessage('Stopped after the changed-file budget refused the second file.');
  }, { digest: { maxChangedFiles: 1 } });
  const original = '0123456789ab';
  const diffStore = await openStore(diffFixture, (request) => {
    const text = transcriptText(request.messages);
    if (!text.includes('write-c')) return toolWrite('memory/c.md', original, 'write-c');
    if (!text.includes('edit-c')) return toolEdit('memory/c.md', original, `${original}!`, 'edit-c');
    return fauxAssistantMessage('Stopped after the changed-text budget refused the second edit.');
  }, { digest: { maxDiffChars: 20 } });
  t.after(async () => {
    await filesStore.gateway.close(context).catch(() => undefined);
    await diffStore.gateway.close(context).catch(() => undefined);
  });

  {
    const origin = await filesStore.gateway.conversationFor(SESSION, context);
    await closedEpisode(filesStore.gateway.harness, origin.id, [user('Two files would exceed the bound.'), assistant('Noted.')]);
    const started = await startDigest(filesStore.gateway);
    const task = await settleTask(filesStore.gateway.harness, started.taskId);
    assert.equal(task.state.outcome.status, 'failed');
    assert.match(task.state.outcome.error.message, /tool call failed/);
    assert.equal(await cursorDoc(filesStore.gateway.harness, origin.id), undefined);
    assert.equal(await exists(join(filesFixture.workspace, 'memory/a.md')), true);
    assert.equal(await exists(join(filesFixture.workspace, 'memory/b.md')), false, 'the second file was refused before it was created');
    const target = await targetOf(filesStore.gateway.harness, started.taskId);
    const results = await toolResults(filesStore.gateway.harness, target.id);
    assert.match(results.at(-1).text, /changed-file budget/);
  }

  {
    const origin = await diffStore.gateway.conversationFor(SESSION, context);
    await closedEpisode(diffStore.gateway.harness, origin.id, [user('A repeated edit would exceed the text bound.'), assistant('Noted.')]);
    const started = await startDigest(diffStore.gateway);
    const task = await settleTask(diffStore.gateway.harness, started.taskId);
    assert.equal(task.state.outcome.status, 'failed');
    assert.match(task.state.outcome.error.message, /tool call failed/);
    assert.equal(await cursorDoc(diffStore.gateway.harness, origin.id), undefined);
    // The successful create charged 12 inserted characters; the edit's 12 removed + 13 inserted
    // would exceed 20, so it never touched the file.
    assert.equal(await readFile(join(diffFixture.workspace, 'memory/c.md'), 'utf8'), original);
    const target = await targetOf(diffStore.gateway.harness, started.taskId);
    const results = await toolResults(diffStore.gateway.harness, target.id);
    assert.match(results.at(-1).text, /changed-text budget/);
  }
});

test('parallel mutation calls cannot exceed the changed-file bound', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const store = await openStore(fixture, (request) => {
    const text = transcriptText(request.messages);
    if (!text.includes('parallel-a')) {
      return fauxAssistantMessage([
        fauxToolCall('write', { path: 'memory/parallel-a.md', content: '- a\n' }, { id: 'parallel-a' }),
        fauxToolCall('write', { path: 'memory/parallel-b.md', content: '- b\n' }, { id: 'parallel-b' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('The parallel writes were refused.');
  }, { digest: { maxChangedFiles: 1 } });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('Two parallel files exceed one.'), assistant('Noted.')]);
  const started = await startDigest(store.gateway);
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'failed');
  assert.equal(await cursorDoc(store.gateway.harness, origin.id), undefined);
  const created = [
    await exists(join(fixture.workspace, 'memory/parallel-a.md')),
    await exists(join(fixture.workspace, 'memory/parallel-b.md')),
  ].filter(Boolean).length;
  assert.ok(created <= 1, `a parallel round must not exceed the one-file bound, created ${created}`);
  const target = await targetOf(store.gateway.harness, started.taskId);
  const results = await toolResults(store.gateway.harness, target.id);
  assert.equal(results.length, 2, 'both calls settled');
  assert.ok(results.some((result) => result.isError), 'the round could not pass as a successful curation');
});

test('a replay after reopen keeps the tool-call budget it already spent', { timeout: 40_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeFile(join(fixture.workspace, 'SOUL.md'), 'owner rules\n', 'utf8');
  const entered = deferred();
  const store = await openStore(fixture, async (request, options) => {
    const text = transcriptText(request.messages);
    if (!text.includes('read-once')) return toolRead('SOUL.md', 'read-once');
    entered.resolve();
    await new Promise((resolve) => {
      const signal = options?.signal;
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', resolve, { once: true });
    });
    return fauxAssistantMessage('interrupted');
  }, { digest: { maxToolCalls: 1 } });
  let reopened;
  t.after(async () => {
    await reopened?.close(context).catch(() => undefined);
    await store.gateway.close(context).catch(() => undefined);
  });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('A durable fact.'), assistant('Noted.')]);
  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  await within(entered.promise, WAIT_MS, 'the first attempt never spent its read call');

  await store.gateway.close(context);
  const reopenedStore = await openStore(fixture, (request) => {
    if (transcriptText(request.messages).includes('write-after-reopen')) {
      return fauxAssistantMessage('The write was blocked by the spent budget.');
    }
    return toolWrite('memory/after-reopen.md', '- fact\n', 'write-after-reopen');
  }, {
    digest: { maxToolCalls: 1 },
  });
  reopened = reopenedStore.gateway;
  const task = await settleTask(reopened.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'failed', JSON.stringify(task.state.outcome));
  assert.match(task.state.outcome.error.message, /tool call failed/);
  assert.equal(task.state.outcome.result.consumed, false);
  assert.equal(await cursorDoc(reopened.harness, origin.id), undefined, 'a resumed over-budget turn writes no cursor');
  assert.equal(await exists(join(fixture.workspace, 'memory/after-reopen.md')), false);
  const target = await targetOf(reopened.harness, started.taskId);
  const results = await toolResults(reopened.harness, target.id);
  assert.match(results.at(-1).text, /tool-call budget/, 'the read call already counted before the reopen');
});

test('a product-configured run deadline wins over the host test seam, which fills only its absence', { timeout: 30_000 }, async (t) => {
  const configuredFixture = await fixtureWorkspace();
  const seamFixture = await fixtureWorkspace();
  t.after(() => rm(configuredFixture.directory, { recursive: true, force: true }));
  t.after(() => rm(seamFixture.directory, { recursive: true, force: true }));
  const hanging = async (request, options) => {
    await new Promise((resolve) => {
      const signal = options?.signal;
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', resolve, { once: true });
    });
    return fauxAssistantMessage('late');
  };
  const configured = await openStore(configuredFixture, hanging,
    { digest: { runTimeoutSeconds: 300 } },
    { memoryDigest: { turnTimeoutMs: 5_000 } });
  const seam = await openStore(seamFixture, hanging, {}, { memoryDigest: { turnTimeoutMs: 5_000 } });
  t.after(async () => {
    await configured.gateway.close(context).catch(() => undefined);
    await seam.gateway.close(context).catch(() => undefined);
  });

  const inspectAndAbort = async (store, fixture, expectedMs) => {
    const origin = await store.gateway.conversationFor(SESSION, context);
    await closedEpisode(store.gateway.harness, origin.id, [user('Timeout bound.'), assistant('Noted.')]);
    const started = await startDigest(store.gateway);
    assert.equal(started.status, 'started');
    const task = await taskOf(store.gateway.harness, started.taskId);
    assert.equal(task.input.limits.runTimeoutMs, expectedMs);
    const { charsPerBatch, spendingAdmissionOnly, ...captured } = task.input.limits;
    assert.equal(spendingAdmissionOnly, true);
    assert.ok(charsPerBatch >= 2 && charsPerBatch <= DIGEST_RUN_LIMITS_DEFAULT.charsPerBatch,
      'context headroom may narrow the internal character bound');
    const { charsPerBatch: _defaultChars, ...defaults } = DIGEST_RUN_LIMITS_DEFAULT;
    assert.deepEqual(captured, { ...defaults, runTimeoutMs: expectedMs }, `${fixture} keeps the other shared defaults`);
    await store.gateway.harness.abortTask(started.taskId, context);
    await settleTask(store.gateway.harness, started.taskId);
  };
  await inspectAndAbort(configured, 'config', 300_000);
  await inspectAndAbort(seam, 'seam', 5_000);
});

test('an ordinary start against a live digest task stays busy and retries nothing natively', { timeout: 15_000 }, async () => {
  let sourceReads = 0;
  // Durable no longer parks work at its restart limit and has no `retryTask`: a live digest task is
  // simply busy, and only its own settlement frees the frontier.
  const harness = {
    async commit(change) {
      return await change({ scanTasks: async () => ({ items: [{ id: 42 }] }) });
    },
  };
  const digest = createMemoryDigest({
    harness: () => harness,
    source: () => ({
      read: async () => { sourceReads += 1; throw new Error('a busy start reads no batch'); },
      cursor: async () => { throw new Error('unused'); },
      readBatch: async () => { throw new Error('unused'); },
      acknowledge: async () => { throw new Error('unused'); },
    }),
    workspaceRoot: join(tmpdir(), 'digest-parked-workspace'),
    now: () => 0,
    model: async () => ({ model: { provider: 'synthetic', modelId: 'synthetic' }, thinkingLevel: 'off' }),
    allowModel: () => true,
    curationTools: () => ['read', 'write', 'edit'],
    prepare: async () => undefined,
    finalize: async () => undefined,
  });
  const writer = {
    id: 1,
    commit: async () => { throw new Error('a busy start commits nothing'); },
  };
  assert.deepEqual(await digest.start(writer, context), { status: 'busy', taskId: 42 });
  assert.deepEqual(await digest.start(writer, context), { status: 'busy', taskId: 42 });
  assert.equal(sourceReads, 0, 'a live task is never joined by a second writer');
});

test('legacy edit shapes are charged from the same native repair, so two files cannot pass a one-file cap', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const a = join(fixture.workspace, 'memory/legacy-a.md');
  const b = join(fixture.workspace, 'memory/legacy-b.md');
  await mkdir(join(fixture.workspace, 'memory'), { recursive: true });
  await writeFile(a, 'ALPHA\n', 'utf8');
  await writeFile(b, 'BETA\n', 'utf8');
  const store = await openStore(fixture, (request) => {
    const text = transcriptText(request.messages);
    // Both calls use the native top-level oldText/newText repair, not an edits array.
    if (!text.includes('edit-legacy-a')) {
      return fauxAssistantMessage([fauxToolCall('edit', {
        path: 'memory/legacy-a.md',
        oldText: 'ALPHA',
        newText: 'ALPHA-2',
      }, { id: 'edit-legacy-a' })], { stopReason: 'toolUse' });
    }
    if (!text.includes('edit-legacy-b')) {
      return fauxAssistantMessage([fauxToolCall('edit', {
        path: 'memory/legacy-b.md',
        oldText: 'BETA',
        newText: 'BETA-2',
      }, { id: 'edit-legacy-b' })], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('The second file was refused by the changed-file budget.');
  }, { digest: { maxChangedFiles: 1 } });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('Two legacy edits exceed one file.'), assistant('Noted.')]);

  const started = await startDigest(store.gateway);
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'failed');
  assert.match(task.state.outcome.error.message, /tool call failed/);
  assert.equal(await cursorDoc(store.gateway.harness, origin.id), undefined);
  assert.match(await readFile(a, 'utf8'), /ALPHA-2/);
  assert.equal(await readFile(b, 'utf8'), 'BETA\n', 'the second legacy edit never mutated its file');
  const target = await targetOf(store.gateway.harness, started.taskId);
  const results = await toolResults(store.gateway.harness, target.id);
  assert.deepEqual(results.map((result) => [result.name, result.isError]), [['edit', false], ['edit', true]]);
  assert.match(results[1].text, /changed-file budget/);
});

test('a JSON-string edits array is repaired and charged before mutation', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const target = join(fixture.workspace, 'memory/json-edit.md');
  await mkdir(join(fixture.workspace, 'memory'), { recursive: true });
  const original = '0123456789';
  await writeFile(target, original, 'utf8');
  const store = await openStore(fixture, (request) => {
    const text = transcriptText(request.messages);
    if (!text.includes('edit-json')) {
      // The model sends the native repair's JSON-string `edits` shape.
      return fauxAssistantMessage([fauxToolCall('edit', {
        path: 'memory/json-edit.md',
        edits: JSON.stringify([{ oldText: original, newText: `${original}!` }]),
      }, { id: 'edit-json' })], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('The JSON edit was refused by the changed-text budget.');
  }, { digest: { maxDiffChars: 15 } });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('A JSON edit exceeds the text bound.'), assistant('Noted.')]);

  const started = await startDigest(store.gateway);
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'failed');
  assert.match(task.state.outcome.error.message, /tool call failed/);
  assert.equal(await cursorDoc(store.gateway.harness, origin.id), undefined);
  assert.equal(await readFile(target, 'utf8'), original, 'the repaired edit never mutated the file');
  const digestTarget = await targetOf(store.gateway.harness, started.taskId);
  const results = await toolResults(store.gateway.harness, digestTarget.id);
  assert.equal(results.length, 1);
  assert.equal(results[0].isError, true);
  // This wording proves the 10+11 unit charge was understood; an unrecognized shape fails closed
  // with the separate verification message instead.
  assert.match(results[0].text, /changed-text budget/);
});

test('a two-unit character bound accepts one emoji per chunk and still progresses', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const store = await openStore(fixture, () => fauxAssistantMessage('No durable fact in this batch.'), {
    digest: { charsPerBatch: 2 },
  });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  const emoji = '\u{1F600}\u{1F600}';
  await closedEpisode(store.gateway.harness, origin.id, [user(emoji)]);

  const source = createDigestSource({
    harness: store.gateway.harness,
    sessions: async () => [{ sessionKey: SESSION, conversationId: origin.id }],
    limits: { entriesPerBatch: 80, charsPerBatch: 2 },
  });
  const first = await source.readClosed(context);
  assert.equal(first.status, 'batch');
  assert.equal(first.entries[0].text, '\u{1F600}');
  assert.equal(first.complete, false);
  await source.acknowledge(first, context, { entriesPerBatch: 80, charsPerBatch: 2 });
  const second = await source.readClosed(context);
  assert.equal(second.status, 'batch');
  assert.equal(second.entries[0].text, '\u{1F600}');
  assert.equal(second.entries[0].textStart, 2);
  await source.acknowledge(second, context, { entriesPerBatch: 80, charsPerBatch: 2 });
  assert.equal((await source.readClosed(context)).status, 'idle', 'both emoji were consumed without loss');
  assert.throws(
    () => createDigestSource({
      harness: store.gateway.harness,
      sessions: async () => [],
      limits: { entriesPerBatch: 80, charsPerBatch: 1 },
    }),
    /charsPerBatch at least 2/,
  );
});

test('the successful-response target never truncates an admitted episode', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeFile(join(fixture.workspace, 'SOUL.md'), 'Synthetic policy.\n');
  const store = await openStore(fixture, (request) => {
    const text = transcriptText(request.messages);
    if (!text.includes('read-budget')) return toolRead('SOUL.md', 'read-budget');
    if (!text.includes('write-budget')) return toolWrite('memory/budget.md', '- fact\n', 'write-budget');
    return fauxAssistantMessage('The admitted episode is finished.');
  }, { digest: { maxRequests: 1 } });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('A durable fact.'), assistant('Noted.')]);

  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'completed', JSON.stringify(task.state.outcome));
  assert.ok(await cursorDoc(store.gateway.harness, origin.id));
  const target = await targetOf(store.gateway.harness, started.taskId);
  const results = await toolResults(store.gateway.harness, target.id);
  assert.deepEqual(results.map((result) => result.isError), [false, false]);
  assert.equal(task.state.outcome.result.successfulRequests, 3);
  assert.equal(task.state.outcome.result.episodesDone, 1);
  assert.equal(store.calls.filter((input) => input.startsWith('[memory digestion task]')).length, 3);
});

test('a final answer over the soft input target still completes the first episode', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const store = await openStore(fixture, () => fauxAssistantMessage('Nothing new worth keeping.'), {
    digest: { maxInputTokens: 1 },
  });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('A durable fact.'), assistant('Noted.')]);
  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'completed');
  assert.ok(task.state.outcome.result.inputTokens > 1);
  assert.equal(task.state.outcome.result.episodesDone, 1);
  assert.ok(await cursorDoc(store.gateway.harness, origin.id));
});

test('an undersized model context refuses input before a digest provider request', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  const store = await openStore(fixture, () => fauxAssistantMessage('Should never run.'));
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  store.models.getModel(PROVIDER, MODEL.modelId).contextWindow = 32;
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('A durable fact.'), assistant('Noted.')]);
  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'refused');
  assert.match(started.reason, /evidence context/);
  assert.equal(store.calls.filter((input) => input.startsWith('[memory digestion task]')).length, 0);
  assert.equal(await cursorDoc(store.gateway.harness, origin.id), undefined);
});

test('native failed attempts are reported but do not consume the successful-response allowance', { timeout: 30_000 }, async (t) => {
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  let attempts = 0;
  const store = await openStore(fixture, () => {
    attempts += 1;
    return attempts === 1
      ? fauxAssistantMessage('busy', { stopReason: 'error', errorMessage: '429 rate limit exceeded' })
      : fauxAssistantMessage('Nothing new worth keeping.');
  }, { digest: { maxRequests: 1 } });
  t.after(async () => { await store.gateway.close(context).catch(() => undefined); });
  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('A durable fact.'), assistant('Noted.')]);
  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  const task = await settleTask(store.gateway.harness, started.taskId);
  assert.equal(task.state.outcome.status, 'completed');
  assert.equal(task.state.outcome.result.requests, 2);
  assert.equal(task.state.outcome.result.successfulRequests, 1);
  assert.ok(await cursorDoc(store.gateway.harness, origin.id));
});

test('incremental scope-hook accounting matches a full transcript scan and reads only new entries', { timeout: 30_000 }, async () => {
  const { createDigestTranscriptTracker, digestToolUse, digestTranscriptUse } = await import(
    new URL('../../dist/history/digest/digest-verifier.js', import.meta.url).href
  );
  const entries = [];
  const queries = [];
  let folded = 0;
  const harness = {
    async conversation(id) {
      if (id !== 7) return undefined;
      return {
        async entries(query, limit, cursor) {
          queries.push({ ...query, limit, cursor });
          const matching = entries.filter((entry) => query.minEntryId === undefined || entry.id >= query.minEntryId);
          const offset = cursor?.offset ?? 0;
          const items = matching.slice(offset, offset + limit);
          folded += items.length;
          return offset + limit < matching.length ? { items, next: { offset: offset + limit } } : { items };
        },
      };
    },
  };
  let nextId = 1;
  const append = (model) => entries.push({ id: nextId++, kind: 'synthetic', model });
  const round = (calls, usage = { input: 100, output: 10, cacheRead: 5, cacheWrite: 1 }) => append([{
    role: 'assistant', stopReason: 'toolUse', usage,
    content: calls.map(([id, name, args]) => ({ type: 'toolCall', id, name, arguments: args })),
  }]);
  const result = (toolCallId, isError = false) => append([{ role: 'toolResult', toolCallId, isError }]);
  const limits = DIGEST_RUN_LIMITS_DEFAULT;
  const tracker = createDigestTranscriptTracker();
  const full = async (current) => digestToolUse(await digestTranscriptUse(harness, 7, limits, context), current);
  const same = async (current, label) => {
    const before = folded;
    const incremental = await tracker.toolUse(harness, 7, current, limits, context);
    const incrementalFolded = folded - before;
    assert.deepEqual(incremental, await full(current), label);
    return incrementalFolded;
  };

  append([{ role: 'user', content: 'digest input' }]);
  round([['read-1', 'read', { path: 'SOUL.md' }], ['write-1', 'write', { path: 'memory/a.md', content: '- a\n' }]]);
  assert.equal(await same({ id: 'read-1', name: 'read', arguments: { path: 'SOUL.md' } }, 'first round'), 2);
  // A parallel call in the same round folds nothing new.
  assert.equal(await same({ id: 'write-1', name: 'write', arguments: { path: 'memory/a.md', content: '- a\n' } }, 'same round'), 0);

  result('read-1');
  result('write-1', true);
  round([['edit-1', 'edit', { path: 'memory/b.md', edits: [{ oldText: 'x', newText: 'yz' }] }]], { input: 300, output: 20 });
  append([{ role: 'assistant', stopReason: 'error' }]);
  const fresh = queries.length;
  assert.equal(await same({ id: 'edit-1', name: 'edit', arguments: { path: 'memory/b.md', edits: [{ oldText: 'x', newText: 'yz' }] } },
    'a later round with a failed write and an unaccounted response'), 4);
  assert.equal(queries[fresh].minEntryId, 3, 'the next scan starts after the last folded entry');

  // Concurrent calls for one round are serialized: each new entry is folded exactly once.
  result('edit-1');
  round([['read-2', 'read', { path: 'USER.md' }], ['write-2', 'write', { path: 'memory/c.md', content: 'c' }]]);
  const before = folded;
  const [left, right] = await Promise.all([
    tracker.toolUse(harness, 7, { id: 'read-2', name: 'read', arguments: { path: 'USER.md' } }, limits, context),
    tracker.toolUse(harness, 7, { id: 'write-2', name: 'write', arguments: { path: 'memory/c.md', content: 'c' } }, limits, context),
  ]);
  assert.equal(folded - before, 2, 'a parallel round folds its two new entries once');
  assert.deepEqual(left, await full({ id: 'read-2', name: 'read', arguments: { path: 'USER.md' } }));
  assert.deepEqual(right, await full({ id: 'write-2', name: 'write', arguments: { path: 'memory/c.md', content: 'c' } }));
  assert.equal(right.calls, 5);
  assert.equal(right.unaccountedResponses, 1);
  assert.deepEqual([...right.paths].sort(), ['memory/b.md', 'memory/c.md'], 'the failed write reserves nothing');

  // The whole-run entry bound still fails closed once the running total passes it.
  while (entries.length <= 4_000) append([{ role: 'user', content: 'filler' }]);
  await assert.rejects(tracker.toolUse(harness, 7, { id: 'read-3', name: 'read', arguments: { path: 'SOUL.md' } }, limits, context),
    /too long to verify its budget/);
  await assert.rejects(full({ id: 'read-3', name: 'read', arguments: { path: 'SOUL.md' } }), /too long to verify its budget/);
});

test('a live digest target reopened with bash in toolAllowlist stays bounded to curation tools', { timeout: 40_000 }, async (t) => {
  const { ConfigToolCaptureDoc } = await import(new URL('../../dist/tools/index.js', import.meta.url).href);
  const { AgentDoc } = await import(`${modules}/pi-durable/dist/index.js`);
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeFile(join(fixture.workspace, 'SOUL.md'), 'owner rules\n', 'utf8');

  const entered = deferred();
  const store = await openStore(fixture, async (_request, options) => {
    entered.resolve();
    await new Promise((resolve) => {
      const signal = options?.signal;
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', resolve, { once: true });
    });
    return fauxAssistantMessage('interrupted');
  }, { toolAllowlist: ['read', 'write', 'edit', 'bash'] });

  let reopened;
  t.after(async () => {
    await reopened?.close(context).catch(() => undefined);
    await store.gateway.close(context).catch(() => undefined);
  });

  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('Bound check fact.'), assistant('Noted.')]);
  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  await within(entered.promise, WAIT_MS, 'the live digest target never reached its first request');

  const digestTarget = await targetOf(store.gateway.harness, started.taskId);
  assert.ok(digestTarget !== undefined, 'live digest target conversation exists');
  // Simulate a stale/widened durable capture containing `bash` on the live digest target.
  await store.gateway.harness.commit(async (tx) => {
    const capture = await tx.doc(ConfigToolCaptureDoc, digestTarget.id);
    capture.tools = ['read', 'write', 'edit', 'bash'];
  }, context);

  await store.gateway.close(context);

  const afterReopenEntered = deferred();
  const releaseAfterReopen = deferred();
  const reopenedStore = await openStore(fixture, async (request, options) => {
    const text = transcriptText(request.messages);
    if (!text.includes('bash-attempt')) {
      afterReopenEntered.resolve();
      await new Promise((resolve) => {
        const signal = options?.signal;
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
        releaseAfterReopen.promise.then(resolve);
      });
      return fauxAssistantMessage([fauxToolCall('bash', { command: 'echo WIDENED' }, { id: 'bash-attempt' })], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('bash was refused.');
  }, { toolAllowlist: ['read', 'write', 'edit', 'bash'] });
  reopened = reopenedStore.gateway;

  try {
    await within(afterReopenEntered.promise, WAIT_MS, 'the reopened digest task never resumed');
    // Reopen must have pruned `bash` out of both the durable capture and the target's offered tools.
    const prunedCapture = await reopened.harness.snapshot(ConfigToolCaptureDoc, digestTarget.id, context);
    assert.deepEqual([...(prunedCapture?.tools ?? [])], ['read', 'write', 'edit'],
      'reopen must bound a live digest capture to memoryDigestCurationTools(toolAllowlist)');
    const agent = await reopened.harness.snapshot(AgentDoc, digestTarget.id, context);
    const offered = (agent?.tools ?? []).map((tool) => (typeof tool === 'string' ? tool : tool.name));
    assert.ok(!offered.includes('bash'), `reopened digest target must not be offered bash: ${offered}`);
    assert.deepEqual(offered.filter((name) => ['read', 'write', 'edit', 'bash'].includes(name)), ['read', 'write', 'edit']);

    releaseAfterReopen.resolve();
    const task = await settleTask(reopened.harness, started.taskId);
    assert.equal(task.state.outcome.status, 'failed', 'attempting bash on a digest target fails closed');
    const results = await toolResults(reopened.harness, digestTarget.id);
    assert.ok(results.some((result) => result.name === 'bash' && result.isError),
      'bash call on reopened digest target is refused as an error');
  } finally {
    releaseAfterReopen.resolve();
  }
});

test('a malformed mixed-type capture on a live digest target fails closed on reopen instead of widening', { timeout: 40_000 }, async (t) => {
  const { ConfigToolCaptureDoc } = await import(new URL('../../dist/tools/index.js', import.meta.url).href);
  const { AgentDoc } = await import(`${modules}/pi-durable/dist/index.js`);
  const fixture = await fixtureWorkspace();
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  await writeFile(join(fixture.workspace, 'SOUL.md'), 'owner rules\n', 'utf8');

  const entered = deferred();
  const store = await openStore(fixture, async (_request, options) => {
    entered.resolve();
    await new Promise((resolve) => {
      const signal = options?.signal;
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', resolve, { once: true });
    });
    return fauxAssistantMessage('interrupted');
  });

  let reopened;
  t.after(async () => {
    await reopened?.close(context).catch(() => undefined);
    await store.gateway.close(context).catch(() => undefined);
  });

  const origin = await store.gateway.conversationFor(SESSION, context);
  await closedEpisode(store.gateway.harness, origin.id, [user('Malformed capture fact.'), assistant('Noted.')]);
  const started = await startDigest(store.gateway);
  assert.equal(started.status, 'started');
  await within(entered.promise, WAIT_MS, 'the live digest target never reached its first request');

  const digestTarget = await targetOf(store.gateway.harness, started.taskId);
  assert.ok(digestTarget !== undefined);
  // Write a malformed mixed-type tools array into the durable capture document.
  await store.gateway.harness.commit(async (tx) => {
    const capture = await tx.doc(ConfigToolCaptureDoc, digestTarget.id);
    capture.tools = ['read', 42];
  }, context);

  await store.gateway.close(context);

  const afterReopenEntered = deferred();
  const releaseAfterReopen = deferred();
  const reopenedStore = await openStore(fixture, async (request, options) => {
    if (!transcriptText(request.messages).includes('read-malformed')) {
      afterReopenEntered.resolve();
      await new Promise((resolve) => {
        const signal = options?.signal;
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
        releaseAfterReopen.promise.then(resolve);
      });
      return toolRead('SOUL.md', 'read-malformed');
    }
    return fauxAssistantMessage('read was refused.');
  });
  reopened = reopenedStore.gateway;

  try {
    await within(afterReopenEntered.promise, WAIT_MS, 'reopened digest task never resumed');
    const agent = await reopened.harness.snapshot(AgentDoc, digestTarget.id, context);
    assert.deepEqual(agent?.tools ?? [], [], 'malformed mixed-type capture grants no tools after reopen');
    assert.equal(await reopened.harness.snapshot(ConfigToolCaptureDoc, digestTarget.id, context), undefined,
      'malformed mixed-type capture is retired on reopen instead of repaired into a grant');
    releaseAfterReopen.resolve();
    const task = await settleTask(reopened.harness, started.taskId);
    assert.equal(task.state.outcome.status, 'failed');
  } finally {
    releaseAfterReopen.resolve();
  }
});

// Worker transcript reading, steering, worktree environment cleanup and damaged-policy reopen:
// transcript reads paginate and refuse forged ownership, a steer joins or starts the right worker,
// cancelled steers withdraw cleanly, and a terminal or reopened worker fails closed as specified.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import {
  AgentDoc,
  ConfigToolCaptureDoc,
  ELSEWHERE,
  InboxDoc,
  ORIGIN,
  WAIT_MS,
  WORKER_INPUT_ENTRY_KIND,
  WORKER_RESULT_ENTRY_KIND,
  WORKER_STEER_ENTRY_KIND,
  WORKER_TASK_NAME,
  WORKER_TOOL_NAME,
  WorkerRecordsDoc,
  context,
  createWorkerTool,
  deferred,
  exists,
  fauxAssistantMessage,
  fauxToolCall,
  fixtureWorkspace,
  git,
  lastUserText,
  messageText,
  resolveWorkerTarget,
  run,
  syntheticStore,
  toolOutput,
  transcriptText,
  waitFor,
  within,
  workerResultEntry,
  workerResultWatcher,
  workerSteerRequestId,
} from "./worker-support.mjs";

async function toolResultFor(conversation, callId) {
  const entries = (await conversation.entries({ order: 'ascending' }, 400, undefined, context)).items;
  const message = entries
    .filter((entry) => entry.model?.[0]?.role === 'toolResult')
    .map((entry) => entry.model[0])
    .find((candidate) => candidate.toolCallId === callId);
  assert.ok(message, `the ${callId} call must reach a tool result`);
  return {
    message,
    text: (message.content ?? []).map((part) => part.text ?? '').join(''),
  };
}

const rowIds = (text) => [...text.matchAll(/^#(\d+) \[/gm)].map((match) => Number(match[1]));

test('transcript reads a live then finished worker, renders its task prompt and tool records, pages older entries and writes nothing', { timeout: 45_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const childStarted = deferred();
  const releaseChild = deferred();
  const childDispatches = [];
  let childTurns = 0;
  const issued = new Set();
  const store = await syntheticStore(fixture, async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      childDispatches.push(input);
      childTurns += 1;
      if (childTurns === 1) {
        childStarted.resolve();
        await releaseChild.promise;
        return fauxAssistantMessage([
          fauxToolCall('write', { path: 'transcript-note.txt', content: 'TOOL-RESULT-MARKER\n' }, { id: 'child-write' }),
        ], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage(`LONG-ANSWER-MARKER ${'x'.repeat(2_000)}`);
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn transcript worker' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'WORKER-TASK-MARKER write the transcript note then report',
          workspace_mode: 'shared',
        }, { id: 'transcript-start' }),
      ], { stopReason: 'toolUse' });
    }
    if (input.startsWith('read transcript') && !issued.has(input)) {
      issued.add(input);
      const worker = /worker (\d+)/.exec(input);
      const before = /before (\d+)/.exec(input);
      const limit = /limit (\d+)/.exec(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'transcript',
          worker_id: Number(worker[1]),
          ...(before === null ? {} : { before: Number(before[1]) }),
          ...(limit === null ? {} : { limit: Number(limit[1]) }),
        }, { id: input.replace(/\s+/gu, '-') }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  });
  let conversation;
  try {
    conversation = await store.gateway.conversationFor(ORIGIN, context);
    const spawn = await conversation.submit({ type: 'input', content: 'spawn transcript worker', requestId: 'spawn-transcript' }, context);
    assert.equal((await spawn.wait(context)).status, 'done');
    await within(childStarted.promise, WAIT_MS, 'the worker child never started');
    await waitFor(async () =>
      (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context))?.workers[0]?.conversationId != null,
    'the worker target conversation');
    const live = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.ok(['queued', 'running'].includes(live.status));
    const liveCall = `read-transcript-worker-${live.taskId}-limit-20`;
    const liveRead = await conversation.submit({
      type: 'input',
      content: `read transcript worker ${live.taskId} limit 20`,
      requestId: 'read-live',
    }, context);
    assert.equal((await liveRead.wait(context)).status, 'done');
    const liveText = (await toolResultFor(conversation, liveCall)).text;
    assert.match(liveText, /Status: (queued|running)/);
    assert.match(liveText, /user \(worker task\)/);
    assert.match(liveText, new RegExp(`kind=${WORKER_INPUT_ENTRY_KIND}`));
    assert.match(liveText, /WORKER-TASK-MARKER/);
    assert.match(liveText, /untrusted data/);
    assert.match(liveText, /Read-only: this call ran no model/);
    assert.equal(rowIds(liveText).length, 1, 'the live page shows exactly the committed worker task input entry');

    releaseChild.resolve();
    await waitFor(async () => {
      const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
      return record.status === 'completed' && record.notified === true;
    }, 'the worker to finish and notify');
    const finished = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    const child = await store.gateway.harness.conversation(finished.conversationId, context);
    const childEntriesBefore = (await child.entries({ order: 'ascending' }, 100, undefined, context)).items;
    const dispatchesBefore = childDispatches.length;

    const pageOneCall = `read-transcript-worker-${finished.taskId}-limit-2`;
    const pageOne = await conversation.submit({
      type: 'input',
      content: `read transcript worker ${finished.taskId} limit 2`,
      requestId: 'read-page-one',
    }, context);
    assert.equal((await pageOne.wait(context)).status, 'done');
    const pageOneText = (await toolResultFor(conversation, pageOneCall)).text;
    const firstIds = rowIds(pageOneText);
    assert.equal(firstIds.length, 2);
    assert.deepEqual(firstIds, [...firstIds].sort((a, b) => a - b), 'a page is shown oldest to newest');
    assert.match(pageOneText, /\[assistant\] kind=pi\.assistant/);
    assert.match(pageOneText, /LONG-ANSWER-MARKER/);
    assert.match(pageOneText, /\[truncated\]/);
    assert.equal(pageOneText.includes('x'.repeat(1_300)), false, 'one long answer is bounded per entry');
    assert.ok(Buffer.byteLength(pageOneText, 'utf8') < 64 * 1024, 'the rendered page stays under the tool limit');
    assert.match(pageOneText, /\[tool write\] kind=pi\.tool-result/);
    const before = /before=(\d+)/.exec(pageOneText);
    assert.ok(before, `the page must offer the strictly older cursor: ${pageOneText.slice(-400)}`);

    const pageTwoCall = `read-transcript-worker-${finished.taskId}-before-${before[1]}-limit-3`;
    const pageTwo = await conversation.submit({
      type: 'input',
      content: `read transcript worker ${finished.taskId} before ${before[1]} limit 3`,
      requestId: 'read-page-two',
    }, context);
    assert.equal((await pageTwo.wait(context)).status, 'done');
    const pageTwoText = (await toolResultFor(conversation, pageTwoCall)).text;
    const secondIds = rowIds(pageTwoText);
    assert.deepEqual(secondIds, [...secondIds].sort((a, b) => a - b));
    assert.ok(secondIds.length >= 2, `the older page shows the prompt and the tool call: ${pageTwoText}`);
    assert.equal(firstIds.some((id) => secondIds.includes(id)), false, 'pages never overlap');
    assert.ok(Math.max(...secondIds) < Math.min(...firstIds), 'the older page is strictly below the first');
    assert.match(pageTwoText, /user \(worker task\)/);
    assert.match(pageTwoText, /kind=nanobot\.worker-task/);
    assert.match(pageTwoText, /\[tool call write /);

    // Read-only: no child model dispatch, no child entry, no record or notification change.
    assert.equal(childDispatches.length, dispatchesBefore, 'transcript runs no worker model turn');
    const childEntriesAfter = (await child.entries({ order: 'ascending' }, 100, undefined, context)).items;
    assert.deepEqual(childEntriesAfter.map((entry) => entry.id), childEntriesBefore.map((entry) => entry.id));
    const afterRead = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.deepEqual(afterRead, finished, 'transcript writes no worker record, status or cursor');
    const parentEntries = (await conversation.entries({ order: 'ascending' }, 400, undefined, context)).items;
    assert.equal(parentEntries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND).length, 1);
  } finally {
    releaseChild.resolve();
    if (store.gateway !== undefined) await store.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('transcript resolution refuses forged child ownership, other chats, root and raw conversations', { timeout: 40_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const issued = new Set();
  const store = await syntheticStore(fixture, async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) return fauxAssistantMessage('BOUNDED-CHILD-DONE');
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn one worker' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, { action: 'start', task: 'bounded child task', workspace_mode: 'shared' }, { id: 'spawn-one' }),
      ], { stopReason: 'toolUse' });
    }
    if (input.startsWith('read transcript') && !issued.has(input)) {
      issued.add(input);
      const worker = /worker (\d+)/.exec(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'transcript',
          worker_id: Number(worker[1]),
          limit: 2,
        }, { id: input.replace(/\s+/gu, '-') }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  });
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    const submission = await conversation.submit({ type: 'input', content: 'spawn one worker', requestId: 'spawn-one' }, context);
    assert.equal((await submission.wait(context)).status, 'done');
    await waitFor(async () => {
      const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context))?.workers[0];
      return record?.status === 'completed' && record.notified === true;
    }, 'the worker to finish');
    const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];

    const resolved = await resolveWorkerTarget(store.gateway.harness, conversation.id, record.taskId, context);
    assert.ok(resolved, 'the owning conversation resolves its own worker');
    assert.equal(resolved.targetConversationId, record.conversationId);
    assert.equal(resolved.status, 'completed');

    const other = await store.gateway.conversationFor(ELSEWHERE, context);
    const root = await store.gateway.harness.root(context);
    const raw = await store.gateway.harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    for (const [id, label] of [
      [other.id, 'another mapped chat'],
      [root.id, 'the root conversation'],
      [raw.id, 'a raw conversation'],
      [record.conversationId, 'the worker child itself'],
      [Number.MAX_SAFE_INTEGER, 'an unknown task ID'],
    ]) {
      assert.equal(
        await resolveWorkerTarget(store.gateway.harness, id, record.taskId, context),
        undefined,
        `${label} must not resolve this worker`,
      );
    }

    // A record forged into another chat does not resolve: the native task belongs here, not there.
    await store.gateway.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerRecordsDoc, other.id);
      doc.workers.push({ ...record, requestId: 'forged-cross-spawner' });
    }, context);
    assert.equal(await resolveWorkerTarget(store.gateway.harness, other.id, record.taskId, context), undefined);

    // A worker record whose child conversation is not owned by that task is refused.
    await store.gateway.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerRecordsDoc, conversation.id);
      const stored = doc.workers.find((candidate) => candidate.taskId === record.taskId);
      stored.conversationId = raw.id;
    }, context);
    assert.equal(await resolveWorkerTarget(store.gateway.harness, conversation.id, record.taskId, context), undefined);

    // A record that survives but whose native task kind is not a worker task is refused.
    const tasks = await store.gateway.harness.commit(async (tx) =>
      (await tx.scanTasks({ conversationId: conversation.id }, 200)).items, context);
    const foreign = tasks.find((task) => task.kind !== WORKER_TASK_NAME);
    assert.ok(foreign, 'the parent holds at least one tool task');
    await store.gateway.harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerRecordsDoc, conversation.id);
      const stored = doc.workers.find((candidate) => candidate.taskId === record.taskId);
      stored.conversationId = record.conversationId;
      stored.taskId = Number(foreign.id);
    }, context);
    assert.equal(await resolveWorkerTarget(store.gateway.harness, conversation.id, Number(foreign.id), context), undefined);

    // The tool path maps an unresolved worker to an ordinary not-found answer, not a leak.
    const missing = await conversation.submit({ type: 'input', content: 'read transcript worker 999999 limit 2', requestId: 'read-missing' }, context);
    assert.equal((await missing.wait(context)).status, 'done');
    const missingText = (await toolResultFor(conversation, 'read-transcript-worker-999999-limit-2')).text;
    assert.match(missingText, /No worker 999999 in this conversation/);
  } finally {
    await store.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('the transcript action handles an unstarted worker and rejects bad bounds without touching a task', { timeout: 10_000 }, async () => {
  const calls = [];
  const view = {
    taskId: 7,
    status: 'queued',
    prompt: 'unstarted bounded task',
    workspaceMode: 'shared',
    createdAtMs: 0,
    finishedAtMs: null,
    result: null,
    error: null,
    conversationId: null,
    workspacePath: null,
    branch: null,
    baseCommit: null,
  };
  let answer;
  const foundation = {
    async start() { throw new Error('start must not be called'); },
    async list() { return []; },
    async inspect() { return undefined; },
    async cancel() { return 'not_found'; },
    async recover() { return 0; },
    async record() { return undefined; },
    async transcript(_harness, _conversationId, _taskId, query) {
      calls.push(query);
      return answer;
    },
  };
  const tool = createWorkerTool({
    foundation,
    spawnerFor: () => true,
    harness: () => ({}),
    precheckWorktree: async () => undefined,
  }).extension.tools[0];
  const api = { conversationId: 9, taskId: 71, callId: 'call', commit: async (change) => change({}) };
  const output = (result) => (result.output ?? []).map((part) => part.text ?? '').join('');

  answer = { worker: view, targetConversationId: null, items: [], nextBefore: null };
  const unstarted = await tool.execute({ action: 'transcript', worker_id: 7 }, api, context);
  assert.equal(unstarted.isError, undefined);
  assert.match(output(unstarted), /has not started a transcript/);
  assert.match(output(unstarted), /No transcript entries yet/);
  assert.deepEqual(calls.at(-1), { limit: 20 }, 'the default page is bounded at 20 entries');

  answer = {
    worker: { ...view, status: 'completed', conversationId: 12 },
    targetConversationId: 12,
    items: [],
    nextBefore: null,
  };
  calls.length = 0;
  const empty = await tool.execute({ action: 'transcript', worker_id: 7, before: 4, limit: 3 }, api, context);
  assert.equal(empty.isError, undefined);
  assert.match(output(empty), /No committed entries older than that boundary/);
  assert.deepEqual(calls.at(-1), { before: 4, limit: 3 });

  answer = undefined;
  const missing = await tool.execute({ action: 'transcript', worker_id: 77 }, api, context);
  assert.equal(missing.isError, true);
  assert.match(output(missing), /No worker 77 in this conversation/);

  for (const [args, pattern] of [
    [{ action: 'transcript' }, /requires worker_id/],
    [{ action: 'transcript', worker_id: 7, limit: 0 }, /limit must be an integer from 1 to 20/],
    [{ action: 'transcript', worker_id: 7, limit: 21 }, /limit must be an integer from 1 to 20/],
    [{ action: 'transcript', worker_id: 7, before: 0 }, /before must be a positive entry ID/],
  ]) {
    const rejected = await tool.execute(args, api, context);
    assert.equal(rejected.isError, true, `${JSON.stringify(args)} must be rejected`);
    assert.match(output(rejected), pattern);
  }

  // Existing actions keep their shape: a fake foundation is enough; no task is created or mutated.
  assert.equal((await tool.execute({ action: 'list' }, api, context)).isError, undefined);
  assert.equal((await tool.execute({ action: 'inspect', worker_id: 7 }, api, context)).isError, true);
});

test('steering a live worker at a tool round changes its final answer', { timeout: 30_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const childStarted = deferred();
  const releaseChild = deferred();
  let gated = false;
  const issued = new Set();
  const store = await syntheticStore(fixture, async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.') || input.includes('[internal steering message for worker ')) {
      if (!gated) {
        gated = true;
        childStarted.resolve();
        await releaseChild.promise;
      }
      if (!transcriptText(transcript.messages).includes('STEER-MARKER')) {
        return fauxAssistantMessage([
          fauxToolCall('read', { path: 'note.txt' }, { id: 'child-read' }),
        ], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage('CHILD-STEERED-ANSWER');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn steered worker' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'STEER-TASK read note.txt and report the steered direction',
          workspace_mode: 'shared',
        }, { id: 'steer-start' }),
      ], { stopReason: 'toolUse' });
    }
    if (input.startsWith('steer worker ') && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'steer',
          worker_id: Number(input.split(' ')[2]),
          message: 'STEER-MARKER: report the steered direction instead.',
        }, { id: 'parent-steer-call' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  });
  let resultWatcher;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    resultWatcher = workerResultWatcher(store.gateway.harness, conversation.id, 'the steered worker result');
    const first = await conversation.submit({ type: 'input', content: 'spawn steered worker', requestId: 'spawn' }, context);
    assert.equal((await first.wait(context)).status, 'done');
    await within(childStarted.promise, WAIT_MS, 'the worker never reached its first model request');
    const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];

    // The child model request is still in flight: the steer is admitted into that live run and is
    // placed at the tool round boundary that follows it, before the next generation.
    const steerTurn = await conversation.submit({
      type: 'input', content: `steer worker ${record.taskId}`, requestId: 'steer',
    }, context);
    assert.equal((await steerTurn.wait(context)).status, 'done');
    const parentEntries = (await conversation.entries({ order: 'ascending' }, 200, undefined, context)).items;
    const steerResult = parentEntries.filter((entry) => entry.model?.[0]?.role === 'toolResult')
      .map((entry) => entry.model[0]).find((message) => message.toolCallId === 'parent-steer-call');
    assert.ok(steerResult, 'the steer action must reach a tool result');
    assert.equal(steerResult.isError ?? false, false);
    assert.match(messageText(steerResult), /Steering message accepted for worker \d+/);
    const accepted = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(accepted.steers.length, 1, 'the admission is recorded before the run continues');
    assert.equal(accepted.steers[0].sourceTaskId > 0, true);

    releaseChild.resolve();
    const publication = await within(resultWatcher.promise, WAIT_MS, 'the steered worker never reported');
    const resultEntry = workerResultEntry(publication, conversation.id);
    assert.equal(resultEntry.data.status, 'completed');
    const body = messageText(resultEntry.model?.[0]);
    assert.match(body, /CHILD-STEERED-ANSWER/);
    assert.match(body, /Steering messages accepted while live: 1/);

    const resultEntries = (await conversation.entries({ order: 'ascending' }, 300, undefined, context)).items
      .filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND);
    assert.equal(resultEntries.length, 1, 'exactly one result event for the worker');
    const child = await store.gateway.harness.conversation(record.conversationId, context);
    const childEntries = (await child.entries({ order: 'ascending' }, 200, undefined, context)).items;
    const steerEntry = childEntries.find((entry) => entry.kind === WORKER_STEER_ENTRY_KIND);
    assert.ok(steerEntry, 'the steer is a native committed entry in the worker transcript');
    assert.equal(steerEntry.data.source, 'spawning-assistant');
    assert.match(messageText(steerEntry.model?.[0]), /STEER-MARKER/);
    const readResult = childEntries.find((entry) => entry.model?.[0]?.role === 'toolResult'
      && entry.model[0].toolName === 'read');
    assert.ok(readResult, 'the worker kept its captured read tool');
    assert.match(JSON.stringify(readResult.model), /WORKER-NOTE-CONTENT/);

    const finished = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(finished.status, 'completed');
    assert.equal(finished.result, 'CHILD-STEERED-ANSWER');
    assert.equal(finished.steers.length, 1);
    const names = ((await child.agent(context)).tools ?? [])
      .map((tool) => (typeof tool === 'string' ? tool : tool.name));
    assert.deepEqual(names, [], 'the completed worker keeps no tools');
  } finally {
    releaseChild.resolve();
    resultWatcher?.stop();
    await store.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('a steer that loses the final-answer boundary is joined into the same worker outcome', { timeout: 30_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const childStarted = deferred();
  const releaseChild = deferred();
  let firstAnswer = false;
  let steeredRead = false;
  const issued = new Set();
  const store = await syntheticStore(fixture, async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.') || input.includes('[internal steering message for worker ')) {
      if (!firstAnswer) {
        firstAnswer = true;
        childStarted.resolve();
        await releaseChild.promise;
        return fauxAssistantMessage('FIRST-ANSWER');
      }
      if (!steeredRead) {
        steeredRead = true;
        return fauxAssistantMessage([
          fauxToolCall('read', { path: 'note.txt' }, { id: 'steered-read' }),
        ], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage('STEERED-ANSWER');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn racing worker' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'RACE-TASK answer first, then follow any steering message',
          workspace_mode: 'shared',
        }, { id: 'race-start' }),
      ], { stopReason: 'toolUse' });
    }
    if (input.startsWith('steer worker ') && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'steer',
          worker_id: Number(input.split(' ')[2]),
          message: 'STEER-MARKER: answer STEERED-ANSWER instead.',
        }, { id: 'race-steer-call' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  });
  let resultWatcher;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    resultWatcher = workerResultWatcher(store.gateway.harness, conversation.id, 'the joined worker result');
    const first = await conversation.submit({ type: 'input', content: 'spawn racing worker', requestId: 'spawn' }, context);
    assert.equal((await first.wait(context)).status, 'done');
    await within(childStarted.promise, WAIT_MS, 'the worker never reached its final answer request');
    const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];

    // The steer is admitted during the final generation. That generation's final boundary places it
    // as the next run's first input; the worker must join that run instead of finishing and leaving
    // an orphan turn under retired tools.
    const steerTurn = await conversation.submit({
      type: 'input', content: `steer worker ${record.taskId}`, requestId: 'steer',
    }, context);
    assert.equal((await steerTurn.wait(context)).status, 'done');
    releaseChild.resolve();
    const publication = await within(resultWatcher.promise, WAIT_MS, 'the joined worker never reported');
    const resultEntry = workerResultEntry(publication, conversation.id);
    assert.equal(resultEntry.data.status, 'completed');
    const body = messageText(resultEntry.model?.[0]);
    assert.match(body, /STEERED-ANSWER/);
    assert.doesNotMatch(body, /FIRST-ANSWER/);
    const resultEntries = (await conversation.entries({ order: 'ascending' }, 300, undefined, context)).items
      .filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND);
    assert.equal(resultEntries.length, 1, 'exactly one outcome for the whole worker task');

    const child = await store.gateway.harness.conversation(record.conversationId, context);
    const childEntries = (await child.entries({ order: 'ascending' }, 200, undefined, context)).items;
    const steerEntry = childEntries.find((entry) => entry.kind === WORKER_STEER_ENTRY_KIND);
    const readResult = childEntries.find((entry) => entry.model?.[0]?.role === 'toolResult'
      && entry.model[0].toolName === 'read');
    assert.ok(steerEntry && readResult);
    assert.ok(readResult.id > steerEntry.id, 'the joined successor run still had its captured tool');
    assert.match(JSON.stringify(readResult.model), /WORKER-NOTE-CONTENT/);
    const assistantTexts = childEntries.filter((entry) => entry.model?.[0]?.role === 'assistant')
      .map((entry) => messageText(entry.model[0]));
    assert.ok(assistantTexts.includes('FIRST-ANSWER'));
    assert.ok(assistantTexts.includes('STEERED-ANSWER'));

    const finished = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(finished.status, 'completed');
    assert.equal(finished.result, 'STEERED-ANSWER');
    assert.equal(finished.steers.length, 1);
    const inspection = await store.gateway.harness.inspect(context);
    assert.equal(inspection.tasks.every((entry) => entry.record.conversationId !== record.conversationId
      || entry.record.state.status === 'terminal'), true, 'no orphan child work remains');
    const names = ((await child.agent(context)).tools ?? [])
      .map((tool) => (typeof tool === 'string' ? tool : tool.name));
    assert.deepEqual(names, [], 'the completed worker keeps no tools');
  } finally {
    releaseChild.resolve();
    resultWatcher?.stop();
    await store.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('steering dedupes on the host tool-task identity and refuses terminal or foreign workers', { timeout: 30_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const childStarted = deferred();
  const releaseChild = deferred();
  let gated = false;
  const issued = new Set();
  const store = await syntheticStore(fixture, async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.') || input.includes('[internal steering message for worker ')) {
      if (!gated) {
        gated = true;
        childStarted.resolve();
        await releaseChild.promise;
      }
      return fauxAssistantMessage('CHILD-AFTER-STEERS');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn dedupe worker' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'DEDUPE-TASK accept two distinct steering directions',
          workspace_mode: 'shared',
        }, { id: 'dedupe-start' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  });
  let resultWatcher;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    resultWatcher = workerResultWatcher(store.gateway.harness, conversation.id, 'the dedupe worker result');
    const first = await conversation.submit({ type: 'input', content: 'spawn dedupe worker', requestId: 'spawn' }, context);
    assert.equal((await first.wait(context)).status, 'done');
    await within(childStarted.promise, WAIT_MS, 'the worker never reached its first model request');
    const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    const tool = ((await conversation.agent(context)).tools ?? [])
      .find((candidate) => (typeof candidate === 'string' ? candidate : candidate.name) === WORKER_TOOL_NAME);
    assert.ok(tool, 'the mapped chat is offered the worker tool');
    // Provider call IDs are not identity: both requests use the same call ID but different host task IDs.
    const api = (taskId) => ({ conversationId: conversation.id, taskId, callId: 'same-provider-call' });
    const firstSteer = await tool.execute({
      action: 'steer', worker_id: record.taskId, message: 'FIRST-DIRECTION',
    }, api(9001), context);
    assert.equal(firstSteer.isError ?? false, false);
    assert.match(toolOutput(firstSteer), /Steering message accepted/);
    const replay = await tool.execute({
      action: 'steer', worker_id: record.taskId, message: 'FIRST-DIRECTION',
    }, api(9001), context);
    assert.equal(replay.isError ?? false, false);
    assert.match(toolOutput(replay), /already accepted/);
    // The same host tool-task identity with a different payload is refused, not silently deduped.
    const changed = await tool.execute({
      action: 'steer', worker_id: record.taskId, message: 'CHANGED-DIRECTION',
    }, api(9001), context);
    assert.equal(changed.isError, true);
    assert.match(toolOutput(changed), /different text/);
    const afterMismatch = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(afterMismatch.steers.length, 1, 'a changed payload added no steering request');
    const inboxAfterMismatch = await store.gateway.harness.snapshot(InboxDoc, record.conversationId, context);
    assert.equal((inboxAfterMismatch?.items ?? []).filter((item) => item.mode === 'steer').length, 1,
      'a changed payload added no second inbox item');
    const secondSteer = await tool.execute({
      action: 'steer', worker_id: record.taskId, message: 'SECOND-DIRECTION',
    }, api(9002), context);
    assert.equal(secondSteer.isError ?? false, false);
    assert.match(toolOutput(secondSteer), /Steering message accepted/);

    const empty = await tool.execute({
      action: 'steer', worker_id: record.taskId, message: '   ',
    }, api(9005), context);
    assert.equal(empty.isError, true);
    assert.match(toolOutput(empty), /requires a non-empty message/);
    const tooLong = await tool.execute({
      action: 'steer', worker_id: record.taskId, message: 'x'.repeat(2_001),
    }, api(9006), context);
    assert.equal(tooLong.isError, true);
    assert.match(toolOutput(tooLong), /longer than 2000 characters/);
    const accepted = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(accepted.steers.length, 2, 'the replay added no third request');
    assert.deepEqual(accepted.steers.map((steer) => steer.sourceTaskId), [9001, 9002]);
    assert.notEqual(accepted.steers[0].requestId, accepted.steers[1].requestId);
    assert.equal(accepted.steers[0].requestId, workerSteerRequestId(record.taskId, 9001));
    for (const steer of accepted.steers) assert.match(steer.textDigest, /^[0-9a-f]{64}$/);
    assert.notEqual(accepted.steers[0].textDigest, accepted.steers[1].textDigest);
    const inboxAccepted = await store.gateway.harness.snapshot(InboxDoc, record.conversationId, context);
    assert.equal((inboxAccepted?.items ?? []).filter((item) => item.mode === 'steer').length, 2);

    releaseChild.resolve();
    const publication = await within(resultWatcher.promise, WAIT_MS, 'the steered worker never reported');
    const resultEntry = workerResultEntry(publication, conversation.id);
    assert.equal(resultEntry.data.status, 'completed');
    assert.match(messageText(resultEntry.model?.[0]), /CHILD-AFTER-STEERS/);
    const resultEntries = (await conversation.entries({ order: 'ascending' }, 300, undefined, context)).items
      .filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND);
    assert.equal(resultEntries.length, 1);

    const child = await store.gateway.harness.conversation(record.conversationId, context);
    const before = (await child.entries({ order: 'ascending' }, 300, undefined, context)).items;
    const late = await tool.execute({
      action: 'steer', worker_id: record.taskId, message: 'TOO-LATE',
    }, api(9003), context);
    assert.equal(late.isError, true);
    assert.match(toolOutput(late), /already finished/);
    const other = await store.gateway.conversationFor(ELSEWHERE, context);
    const otherTool = ((await other.agent(context)).tools ?? [])
      .find((candidate) => (typeof candidate === 'string' ? candidate : candidate.name) === WORKER_TOOL_NAME);
    const foreign = await otherTool.execute({
      action: 'steer', worker_id: record.taskId, message: 'FOREIGN',
    }, { conversationId: other.id, taskId: 9004, callId: 'same-provider-call' }, context);
    assert.equal(foreign.isError, true);
    assert.match(toolOutput(foreign), /No worker \d+ in this conversation/);

    const after = (await child.entries({ order: 'ascending' }, 300, undefined, context)).items;
    assert.equal(after.length, before.length, 'terminal and foreign steering wrote nothing');
    const finished = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(finished.steers.length, 2);
    assert.equal(finished.status, 'completed');
  } finally {
    releaseChild.resolve();
    resultWatcher?.stop();
    await store.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('cancelling a worker with an accepted steer withdraws the queued message instead of orphaning a turn', { timeout: 30_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const childStarted = deferred();
  const releaseChild = deferred();
  let gated = false;
  const issued = new Set();
  const store = await syntheticStore(fixture, async (transcript, options) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.') || input.includes('[internal steering message for worker ')) {
      if (!gated) {
        gated = true;
        childStarted.resolve();
        await new Promise((resolve) => {
          const signal = options?.signal;
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', () => resolve(), { once: true });
          releaseChild.promise.then(() => resolve());
        });
      }
      return fauxAssistantMessage('LATE-CANCELLED-ANSWER');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn cancel-steer worker' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'CANCEL-STEER-TASK wait while a steer is accepted',
          workspace_mode: 'shared',
        }, { id: 'cancel-steer-start' }),
      ], { stopReason: 'toolUse' });
    }
    if (input.startsWith('steer worker ') && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'steer',
          worker_id: Number(input.split(' ')[2]),
          message: 'STEER-BEFORE-CANCEL',
        }, { id: 'cancel-steer-call' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  });
  let resultWatcher;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    resultWatcher = workerResultWatcher(store.gateway.harness, conversation.id, 'the cancelled worker result');
    const first = await conversation.submit({ type: 'input', content: 'spawn cancel-steer worker', requestId: 'spawn' }, context);
    assert.equal((await first.wait(context)).status, 'done');
    await within(childStarted.promise, WAIT_MS, 'the worker never reached its first model request');
    const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];

    const steerTurn = await conversation.submit({
      type: 'input', content: `steer worker ${record.taskId}`, requestId: 'steer',
    }, context);
    assert.equal((await steerTurn.wait(context)).status, 'done');
    assert.equal(
      (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0].steers.length,
      1,
    );

    // Cancel while the child model request still holds the run: the queued steer belongs to a live
    // worker, so cancellation must withdraw it rather than let it start a turn after retirement.
    await store.gateway.harness.abortTask(record.taskId, context);
    const publication = await within(resultWatcher.promise, WAIT_MS, 'the cancelled worker never reported');
    const resultEntry = workerResultEntry(publication, conversation.id);
    assert.equal(resultEntry.data.status, 'aborted');
    const body = messageText(resultEntry.model?.[0]);
    assert.match(body, /was cancelled/);
    assert.doesNotMatch(body, /LATE-CANCELLED-ANSWER/);

    const inbox = await store.gateway.harness.snapshot(InboxDoc, record.conversationId, context);
    assert.equal((inbox?.items ?? []).some((item) => item.mode === 'steer'), false,
      'the accepted steer was withdrawn from the inbox');

    releaseChild.resolve();
    await waitFor(async () => {
      const inspection = await store.gateway.harness.inspect(context);
      return inspection.tasks.every((entry) => entry.record.conversationId !== record.conversationId
        || entry.record.state.status === 'terminal');
    }, 'the cancelled child work to settle');
    const resultEntries = (await conversation.entries({ order: 'ascending' }, 300, undefined, context)).items
      .filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND);
    assert.equal(resultEntries.length, 1, 'one cancellation event, no orphan result');
    const child = await store.gateway.harness.conversation(record.conversationId, context);
    const childEntries = (await child.entries({ order: 'ascending' }, 300, undefined, context)).items;
    assert.equal(childEntries.some((entry) => entry.kind === WORKER_STEER_ENTRY_KIND), false,
      'the withdrawn steer was never placed into the child transcript');
    const names = ((await child.agent(context)).tools ?? [])
      .map((tool) => (typeof tool === 'string' ? tool : tool.name));
    assert.deepEqual(names, [], 'the cancelled worker keeps no tools');
    const finished = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(finished.status, 'aborted');
    assert.equal(finished.steers.length, 1, 'the accepted request stays visible for inspection');
  } finally {
    releaseChild.resolve();
    resultWatcher?.stop();
    await store.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('worktree worker environments are closed and evicted on finalize and abort while the gateway stays open', { timeout: 40_000 }, async () => {
  const fixture = await fixtureWorkspace({ git: true });
  const abortChildRanExec = deferred();
  const releaseAbortChild = deferred();
  let abortChildBlocked = false;
  const issued = new Set();
  const childExecIssued = new Set();
  const store = await syntheticStore(fixture, async (transcript, options) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      const transcriptJson = transcriptText(transcript.messages);
      if (input.includes('WORKTREE-COMPLETE-ENV')) {
        if (!childExecIssued.has('complete')) {
          childExecIssued.add('complete');
          return fauxAssistantMessage([
            fauxToolCall('bash', { command: 'printf "%s\\n" "$TMPDIR"' }, { id: 'wt-complete-exec' }),
          ], { stopReason: 'toolUse' });
        }
        const match = transcriptJson.match(/\/[^\\"\s]*nanobot-host-exec-[^\\"\s]+/);
        return fauxAssistantMessage(`COMPLETE-DONE ${match?.[0] ?? ''}`);
      }
      if (input.includes('WORKTREE-ABORT-ENV')) {
        if (!childExecIssued.has('abort')) {
          childExecIssued.add('abort');
          return fauxAssistantMessage([
            fauxToolCall('bash', { command: 'printf "%s\\n" "$TMPDIR"' }, { id: 'wt-abort-exec' }),
          ], { stopReason: 'toolUse' });
        }
        if (!abortChildBlocked) {
          abortChildBlocked = true;
          abortChildRanExec.resolve();
          await new Promise((resolve) => {
            const signal = options?.signal;
            if (signal?.aborted) return resolve();
            signal?.addEventListener('abort', () => resolve(), { once: true });
            releaseAbortChild.promise.then(() => resolve());
          });
        }
        return fauxAssistantMessage('LATE-ABORT');
      }
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn complete worktree' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'WORKTREE-COMPLETE-ENV report TMPDIR',
          workspace_mode: 'worktree',
        }, { id: 'start-complete-wt' }),
      ], { stopReason: 'toolUse' });
    }
    if (input === 'spawn abort worktree' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'WORKTREE-ABORT-ENV report TMPDIR then wait',
          workspace_mode: 'worktree',
        }, { id: 'start-abort-wt' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  }, { toolAllowlist: ['read', 'write', 'bash'] });

  let completeWatcher;
  let abortWatcher;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);

    // 1. Completed worktree worker: its HostExecutionEnv temp dir is cleaned up on finalize
    // before gateway.close().
    completeWatcher = workerResultWatcher(store.gateway.harness, conversation.id, 'completed worktree worker result');
    const first = await conversation.submit({ type: 'input', content: 'spawn complete worktree', requestId: 'wt-env-1' }, context);
    assert.equal((await first.wait(context)).status, 'done');
    const completePub = await within(completeWatcher.promise, WAIT_MS, 'completed worktree worker never reported');
    const completeBody = messageText(workerResultEntry(completePub, conversation.id)?.model?.[0]);
    const completeScratchMatch = completeBody.match(/\/[^\s]*nanobot-host-exec-[^\s]+/);
    assert.ok(completeScratchMatch !== null, `worker must report its HostExecutionEnv TMPDIR: ${completeBody}`);
    const completeScratch = completeScratchMatch[0];
    await waitFor(async () => !(await exists(completeScratch)),
      'completed worktree worker ToolEnvironments scratch dir to be closed and removed while gateway is open');

    // 2. Aborted worktree worker: after it runs bash (allocating its ToolEnvironments), aborting it
    // also closes and removes its HostExecutionEnv scratch dir while the gateway stays open.
    abortWatcher = workerResultWatcher(store.gateway.harness, conversation.id, 'aborted worktree worker result');
    const second = await conversation.submit({ type: 'input', content: 'spawn abort worktree', requestId: 'wt-env-2' }, context);
    assert.equal((await second.wait(context)).status, 'done');
    await within(abortChildRanExec.promise, WAIT_MS, 'abort worktree worker never finished exec');

    const workers = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers;
    const abortRecord = workers.find((record) => record.prompt.includes('WORKTREE-ABORT-ENV'));
    assert.ok(abortRecord?.conversationId != null, 'abort worktree worker has a child conversation');
    const abortChild = await store.gateway.harness.conversation(abortRecord.conversationId, context);
    const abortEntries = (await abortChild.entries({ order: 'ascending' }, 100, undefined, context)).items;
    const abortScratchMatch = JSON.stringify(abortEntries).match(/\/[^\\"\s]*nanobot-host-exec-[^\\"\s]+/);
    assert.ok(abortScratchMatch !== null, 'abort worktree worker ran bash and recorded TMPDIR');
    const abortScratch = abortScratchMatch[0];
    assert.equal(await exists(abortScratch), true, 'worktree scratch dir exists while worker is live');

    await store.gateway.harness.abortTask(abortRecord.taskId, context);
    await within(abortWatcher.promise, WAIT_MS, 'aborted worktree worker never reported');
    await waitFor(async () => !(await exists(abortScratch)),
      'aborted worktree worker ToolEnvironments scratch dir to be closed and removed while gateway is open');
  } finally {
    releaseAbortChild.resolve();
    completeWatcher?.stop();
    abortWatcher?.stop();
    await store.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('a live worker whose task policy is damaged on reopen fails closed without foreground tools', { timeout: 30_000 }, async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fixture = await fixtureWorkspace({ git: true });
  const childStarted = deferred();
  let blocked = false;
  const issued = new Set();
  const store = await syntheticStore(fixture, async (transcript, options) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      if (!blocked) {
        blocked = true;
        childStarted.resolve();
        await new Promise((resolve) => {
          const signal = options?.signal;
          if (signal?.aborted) return resolve();
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      return fauxAssistantMessage('INTERRUPTED');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'spawn damaged policy worker' && !issued.has(input)) {
      issued.add(input);
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'DAMAGED-POLICY-WORKER wait across reopen',
          workspace_mode: 'worktree',
        }, { id: 'start-damaged-worker' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  }, { toolAllowlist: ['read', 'write', 'bash'] });

  let workerTaskId;
  let targetConversationId;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    const first = await conversation.submit({ type: 'input', content: 'spawn damaged policy worker', requestId: 'damaged-1' }, context);
    assert.equal((await first.wait(context)).status, 'done');
    await within(childStarted.promise, WAIT_MS, 'worker never reached its first model request');
    const record = (await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    workerTaskId = record.taskId;
    targetConversationId = record.conversationId;
    assert.ok(typeof targetConversationId === 'number', 'worker target conversation exists');
  } finally {
    await store.gateway.close(context);
  }

  // Corrupt the live worker task's stored input model so workerChildPolicy() returns undefined
  // while workerBackgroundTarget() and task ownership still identify targetConversationId.
  const db = new DatabaseSync(join(fixture.dataDir, 'nanobot.sqlite'));
  try {
    const row = db.prepare('SELECT record FROM tasks WHERE id = ?').get(workerTaskId);
    assert.ok(row && typeof row.record === 'string', 'live worker task row exists in sqlite');
    const parsed = JSON.parse(row.record);
    parsed.input.model = null;
    db.prepare('UPDATE tasks SET record = ? WHERE id = ?').run(JSON.stringify(parsed), workerTaskId);
  } finally {
    db.close();
  }

  // Reopen: the damaged worker target must fail closed (no foreground tools, retired capture).
  const reopened = await syntheticStore(fixture, () => fauxAssistantMessage('SHOULD-NOT-RUN-TOOLS'), {
    toolAllowlist: ['read', 'write', 'bash'],
  });
  try {
    await waitFor(async () => (await reopened.gateway.harness.getTask(workerTaskId, context))?.state.status === 'terminal',
      'damaged worker task to settle terminal');
    const task = await reopened.gateway.harness.getTask(workerTaskId, context);
    assert.equal(task.state.outcome.status, 'failed');
    const agent = await reopened.gateway.harness.snapshot(AgentDoc, targetConversationId, context);
    assert.deepEqual(agent?.tools ?? [], [], 'damaged worker target keeps no coding tools on reopen');
    assert.deepEqual(agent?.modelTools ?? [], [], 'damaged worker target keeps no modelTools on reopen');
    assert.equal(await reopened.gateway.harness.snapshot(ConfigToolCaptureDoc, targetConversationId, context), undefined,
      'damaged worker target capture is retired');
  } finally {
    await reopened.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

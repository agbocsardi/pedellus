// Background worker result withdrawal, legacy notification recovery, suppression proof and the
// active-worker bound: withdrawn or held results stay unnotified until an explicit safe delivery,
// unresolved waits never advance, and capacity bounds refuse instead of queueing.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  InterruptedRunReportsDoc,
  ORIGIN,
  WAIT_MS,
  WORKER_RESULT_ENTRY_KIND,
  WORKER_TASK_NAME,
  WORKER_TOOL_NAME,
  WorkerRecordsDoc,
  addInterruptedRunReport,
  context,
  createWorkerFoundation,
  deferred,
  fauxAssistantMessage,
  fauxToolCall,
  fixtureWorkspace,
  lastUserText,
  syntheticStore,
  waitFor,
  waitForTurnAnswer,
  within,
  workerResultRequestId,
  workerTask,
} from "./worker-support.mjs";

test('a foreign input holding the result request ID never marks the worker notified', { timeout: 30_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const release = deferred();
  const dispatcher = async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      await release.promise;
      return fauxAssistantMessage('COLLIDED-RESULT');
    }
    if (input === 'spawn one' && !dispatcher.issued) {
      dispatcher.issued = true;
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, { action: 'start', task: 'collide', workspace_mode: 'shared' }, { id: 'collide-start' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  };
  const store = await syntheticStore(fixture, dispatcher);
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    const submission = await conversation.submit({ type: 'input', content: 'spawn one', requestId: 'spawn' }, context);
    assert.equal((await submission.wait(context)).status, 'done');
    const records = await store.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context);
    const taskId = records.workers[0].taskId;
    // An unrelated input already occupies the result request ID before the worker finishes.
    const foreign = await conversation.submit(
      { type: 'input', content: 'foreign input', requestId: workerResultRequestId(taskId) }, context);
    assert.equal((await foreign.wait(context)).status, 'done');
    release.resolve();
    const task = await store.gateway.harness.getTask(taskId, context);
    assert.ok(task);
    await waitFor(async () =>
      (await store.gateway.harness.getTask(taskId, context))?.state.status === 'terminal',
    'the worker terminal state');
  } finally {
    release.resolve();
    await store.gateway.close(context);
  }
  // Reopen recovery is awaited by open and retries the same request ID, still without proof.
  const reopened = await syntheticStore(fixture, dispatcher);
  try {
    const conversation = await reopened.gateway.conversationFor(ORIGIN, context);
    const record = (await reopened.gateway.harness.snapshot(WorkerRecordsDoc, conversation.id, context)).workers[0];
    assert.equal(record.status, 'completed');
    assert.equal(record.notified, false, 'a deduplicated foreign submission is not this worker\'s admission');
    const entries = (await conversation.entries({ order: 'ascending' }, 200, undefined, context)).items;
    assert.equal(entries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND).length, 0);
  } finally {
    await reopened.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

async function stopWithdrawalScenario({ foreignNextAttempt }) {
  const fixture = await fixtureWorkspace();
  const releaseWorker = deferred();
  const releaseParent = deferred();
  const busyStarted = deferred();
  const dispatcher = async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      await releaseWorker.promise;
      return fauxAssistantMessage('WITHDRAWN-RESULT');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'busy') {
      busyStarted.resolve();
      await releaseParent.promise;
      return fauxAssistantMessage('busy done');
    }
    if (input === 'spawn one' && !dispatcher.issued) {
      dispatcher.issued = true;
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, { action: 'start', task: 'withdraw me', workspace_mode: 'shared' }, { id: 'withdraw-start' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  };
  const recordOf = async (harness, conversationId) =>
    (await harness.snapshot(WorkerRecordsDoc, conversationId, context))?.workers[0];
  const submissionOf = (harness, conversationId, requestId) =>
    harness.commit((tx) => tx.submissionByRequest(conversationId, requestId), context);
  const store = await syntheticStore(fixture, dispatcher);
  let conversationId;
  let taskId;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    conversationId = conversation.id;
    const spawn = await conversation.submit({ type: 'input', content: 'spawn one', requestId: 'spawn' }, context);
    assert.equal((await spawn.wait(context)).status, 'done');
    taskId = (await recordOf(store.gateway.harness, conversationId)).taskId;
    // Keep the parent busy so the result event queues behind its run.
    await conversation.submit({ type: 'input', content: 'busy', requestId: 'busy' }, context);
    await within(busyStarted.promise, WAIT_MS, 'the busy parent run');
    releaseWorker.resolve();
    await waitFor(async () => (await recordOf(store.gateway.harness, conversationId))?.resultSubmissionId !== undefined,
      'the queued result confirmed as ours');
    const queued = await recordOf(store.gateway.harness, conversationId);
    assert.equal(queued.status, 'completed');
    assert.equal(queued.notified, false, 'a queued result is not delivered yet');
    assert.equal((await submissionOf(store.gateway.harness, conversationId, workerResultRequestId(taskId))).status, 'queued');
    if (foreignNextAttempt) {
      // An unrelated input already holds the request ID the redelivery would use; the same Stop
      // withdraws it too, so it settles unanswered without an entry, like a withdrawn result.
      await conversation.submit(
        { type: 'input', content: 'foreign next attempt', requestId: workerResultRequestId(taskId, 1) }, context);
    }
    // Owner Stop: withdraws queued inputs, including the result event.
    const stopping = conversation.abort(context);
    releaseParent.resolve();
    await stopping;
    await waitFor(async () =>
      (await submissionOf(store.gateway.harness, conversationId, workerResultRequestId(taskId)))?.status === 'unanswered',
    'the Stop withdrawal');
    if (foreignNextAttempt) {
      assert.equal((await submissionOf(store.gateway.harness, conversationId, workerResultRequestId(taskId, 1)))?.status,
        'unanswered');
    }
    const withdrawn = await recordOf(store.gateway.harness, conversationId);
    assert.equal(withdrawn.notified, false, 'a withdrawn result must not count as delivered');
    const entries = (await conversation.entries({ order: 'ascending' }, 200, undefined, context)).items;
    assert.equal(entries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND).length, 0,
      'nothing is redelivered live right after the Stop');
  } finally {
    releaseWorker.resolve();
    releaseParent.resolve();
    await store.gateway.close(context);
  }
  for (let round = 0; round < 2; round += 1) {
    const reopened = await syntheticStore(fixture, dispatcher);
    try {
      if (foreignNextAttempt) {
        // Reopen recovery is awaited by open: the foreign holder is unproven, so it is held.
        const held = await recordOf(reopened.gateway.harness, conversationId);
        assert.equal(held.notified, false);
        assert.equal(held.resultHeld, true, 'a foreign input at the next attempt is held, not claimed');
        assert.equal(held.resultAttempt, 1, 'the attempt never advances past an unproven holder');
        assert.equal(held.resultSubmissionId, undefined, 'the foreign submission is never recorded as ours');
        const conversation = await reopened.gateway.harness.conversation(conversationId, context);
        const entries = (await conversation.entries({ order: 'ascending' }, 200, undefined, context)).items;
        assert.equal(entries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND).length, 0);
        continue;
      }
      await waitFor(async () => (await recordOf(reopened.gateway.harness, conversationId))?.notified === true,
        'the redelivered result');
      const conversation = await reopened.gateway.harness.conversation(conversationId, context);
      const entries = (await conversation.entries({ order: 'ascending' }, 200, undefined, context)).items;
      const results = entries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND);
      assert.equal(results.length, 1, `exactly one delivered result after reopen ${round + 1}`);
      assert.equal(results[0].data.taskId, taskId);
      const redelivery = await submissionOf(reopened.gateway.harness, conversationId, workerResultRequestId(taskId, 1));
      assert.equal(redelivery?.entry, results[0].id);
    } finally {
      await reopened.gateway.close(context);
    }
  }
  await rm(fixture.directory, { recursive: true, force: true });
}

test('a queued result withdrawn by Stop stays unnotified and is redelivered once on reopen', { timeout: 40_000 },
  () => stopWithdrawalScenario({ foreignNextAttempt: false }));

test('a foreign input at the next attempt\'s request ID is held, never claimed or advanced past', { timeout: 40_000 },
  () => stopWithdrawalScenario({ foreignNextAttempt: true }));

test('a commit that fails after admission rolls the admission back with it', async () => {
  const fixture = await fixtureWorkspace();
  const store = await syntheticStore(fixture, async () => fauxAssistantMessage('ok'));
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    const harness = store.gateway.harness;
    // The admission and any later failure are one commit: the callback throwing after
    // `submit(tx, ...)` must leave no submission behind.
    await assert.rejects(
      harness.commit(async (tx) => {
        await conversation.submit(tx, {
          type: 'input',
          content: 'rollback probe',
          requestId: 'rollback-probe',
        });
        throw new Error('synthetic post-admission failure');
      }, context),
      /synthetic post-admission failure/,
    );
    const admitted = await harness.commit(
      (tx) => tx.submissionByRequest(conversation.id, 'rollback-probe'),
      context,
    );
    assert.equal(admitted, undefined, 'a failed commit leaves no admission behind');
  } finally {
    await store.gateway.close(context);
  }
  await rm(fixture.directory, { recursive: true, force: true });
});

test('a legacy row notified on queue admission is downgraded and delivered exactly once', { timeout: 40_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const releaseWorker = deferred();
  const releaseParent = deferred();
  const busyStarted = deferred();
  const dispatcher = async (transcript, options) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      await releaseWorker.promise;
      return fauxAssistantMessage('LEGACY-CHILD-DONE');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'busy fail') {
      // The parent's run fails (Durable keeps its input and leaves the conversation idle), so the
      // queued result is never placed before the store closes. Retries within that failed run keep
      // failing; only a later boundary that replays the kept input is answered.
      if (dispatcher.busySignal !== undefined && dispatcher.busySignal !== options?.signal) {
        return fauxAssistantMessage('ok');
      }
      dispatcher.busySignal = options?.signal;
      busyStarted.resolve();
      await releaseParent.promise;
      throw new Error('synthetic busy failure');
    }
    if (input === 'spawn legacy' && !dispatcher.issued) {
      dispatcher.issued = true;
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, { action: 'start', task: 'legacy queued one', workspace_mode: 'shared' }, { id: 'legacy-start' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  };
  const recordOf = async (harness, conversationId) =>
    (await harness.snapshot(WorkerRecordsDoc, conversationId, context))?.workers[0];
  const submissionOf = (harness, conversationId, requestId) =>
    harness.commit((tx) => tx.submissionByRequest(conversationId, requestId), context);
  const tamper = (harness, conversationId, taskId) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerRecordsDoc, conversationId);
      const record = doc.workers.find((candidate) => candidate.taskId === taskId);
      if (record === undefined) return;
      // The pre-atomic shape: queue admission marked notified, ownership was never recorded.
      record.notified = true;
      delete record.resultSubmissionId;
      delete record.resultAttempt;
    }, context);
  const store = await syntheticStore(fixture, dispatcher);
  let conversationId;
  let taskId;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    conversationId = conversation.id;
    const spawn = await conversation.submit({ type: 'input', content: 'spawn legacy', requestId: 'spawn' }, context);
    assert.equal((await spawn.wait(context)).status, 'done');
    taskId = (await recordOf(store.gateway.harness, conversationId)).taskId;
    await conversation.submit({ type: 'input', content: 'busy fail', requestId: 'busy' }, context);
    await within(busyStarted.promise, WAIT_MS, 'the busy parent run');
    releaseWorker.resolve();
    await waitFor(async () => (await recordOf(store.gateway.harness, conversationId))?.resultSubmissionId !== undefined,
      'the queued result confirmed as ours');
    // Let the busy run fail: the conversation goes idle with the result still queued, so the
    // store closes cleanly and the reopen pass meets the legacy row as queued, never placed.
    releaseParent.resolve();
    await conversation.waitForIdle(context);
    await tamper(store.gateway.harness, conversationId, taskId);
  } finally {
    releaseWorker.resolve();
    releaseParent.resolve();
    await store.gateway.close(context);
  }
  const reopened = await syntheticStore(fixture, dispatcher);
  try {
    // The reopen pass reconciles the legacy row: queued is not delivered, so it is downgraded
    // back to pending with recorded ownership instead of being trusted or resubmitted.
    await waitFor(async () => {
      const record = await recordOf(reopened.gateway.harness, conversationId);
      return record?.notified === false && record?.resultSubmissionId !== undefined;
    }, 'the legacy downgrade to pending');
    assert.equal(
      (await submissionOf(reopened.gateway.harness, conversationId, workerResultRequestId(taskId))).status,
      'queued',
      'the downgrade reuses the queued admission, never a new request ID',
    );
    assert.equal(
      await submissionOf(reopened.gateway.harness, conversationId, workerResultRequestId(taskId, 1)),
      undefined,
    );
    // A new parent turn places and answers the queued result; delivery is confirmed once.
    const conversation = await reopened.gateway.conversationFor(ORIGIN, context);
    const go = await conversation.submit({ type: 'input', content: 'go', requestId: 'go' }, context);
    await go.wait(context);
    await waitFor(async () => (await recordOf(reopened.gateway.harness, conversationId))?.notified === true,
      'the delivered legacy result');
    const harness = reopened.gateway.harness;
    const entries = (await harness.conversation(conversationId, context)
      .then((target) => target.entries({ order: 'ascending' }, 200, undefined, context))).items;
    assert.equal(entries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND).length, 1,
      'exactly one delivered result');
  } finally {
    await reopened.gateway.close(context);
  }
  await rm(fixture.directory, { recursive: true, force: true });
});

test('a legacy row withdrawn without ownership proof is held, never redelivered', { timeout: 40_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const releaseWorker = deferred();
  const releaseParent = deferred();
  const busyStarted = deferred();
  const dispatcher = async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      await releaseWorker.promise;
      return fauxAssistantMessage('HELD-CHILD-DONE');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('noted');
    if (input === 'busy') {
      busyStarted.resolve();
      await releaseParent.promise;
      return fauxAssistantMessage('busy done');
    }
    if (input === 'spawn held' && !dispatcher.issued) {
      dispatcher.issued = true;
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, { action: 'start', task: 'held withdrawn one', workspace_mode: 'shared' }, { id: 'held-start' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  };
  const recordOf = async (harness, conversationId) =>
    (await harness.snapshot(WorkerRecordsDoc, conversationId, context))?.workers[0];
  const submissionOf = (harness, conversationId, requestId) =>
    harness.commit((tx) => tx.submissionByRequest(conversationId, requestId), context);
  const tamper = (harness, conversationId, taskId) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(WorkerRecordsDoc, conversationId);
      const record = doc.workers.find((candidate) => candidate.taskId === taskId);
      if (record === undefined) return;
      // The legacy stranding shape: queue admission marked notified, then a Stop withdrew the
      // still-queued input before any ownership was ever recorded.
      record.notified = true;
      delete record.resultSubmissionId;
      delete record.resultAttempt;
    }, context);
  const store = await syntheticStore(fixture, dispatcher);
  let conversationId;
  let taskId;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    conversationId = conversation.id;
    const spawn = await conversation.submit({ type: 'input', content: 'spawn held', requestId: 'spawn' }, context);
    assert.equal((await spawn.wait(context)).status, 'done');
    taskId = (await recordOf(store.gateway.harness, conversationId)).taskId;
    await conversation.submit({ type: 'input', content: 'busy', requestId: 'busy' }, context);
    await within(busyStarted.promise, WAIT_MS, 'the busy parent run');
    releaseWorker.resolve();
    await waitFor(async () => (await recordOf(store.gateway.harness, conversationId))?.resultSubmissionId !== undefined,
      'the queued result confirmed as ours');
    const stopping = conversation.abort(context);
    releaseParent.resolve();
    await stopping;
    await waitFor(async () =>
      (await submissionOf(store.gateway.harness, conversationId, workerResultRequestId(taskId)))?.status === 'unanswered',
    'the Stop withdrawal');
    await tamper(store.gateway.harness, conversationId, taskId);
  } finally {
    releaseWorker.resolve();
    releaseParent.resolve();
    await store.gateway.close(context);
  }
  for (let round = 0; round < 2; round += 1) {
    const reopened = await syntheticStore(fixture, dispatcher);
    try {
      // The reopen pass holds the unprovable row instead of trusting its legacy claim or
      // resubmitting under a fresh attempt: an unknown outcome is never replayed.
      await waitFor(async () => (await recordOf(reopened.gateway.harness, conversationId))?.resultHeld === true,
        `the held legacy row after reopen ${round + 1}`);
      const record = await recordOf(reopened.gateway.harness, conversationId);
      assert.equal(record.resultAttempt, undefined, 'a held row never moves to a redelivery attempt');
      assert.equal(
        await submissionOf(reopened.gateway.harness, conversationId, workerResultRequestId(taskId, 1)),
        undefined,
        'nothing is ever resubmitted for a held row',
      );
      assert.equal(
        (await submissionOf(reopened.gateway.harness, conversationId, workerResultRequestId(taskId))).status,
        'unanswered',
      );
      const harness = reopened.gateway.harness;
      const entries = (await harness.conversation(conversationId, context)
        .then((target) => target.entries({ order: 'ascending' }, 200, undefined, context))).items;
      assert.equal(entries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND).length, 0,
        'no result event is ever placed for a held row');
    } finally {
      await reopened.gateway.close(context);
    }
  }
  await rm(fixture.directory, { recursive: true, force: true });
});

test('a turn wait reconciles a withdrawal that lost the race to placement or an answer', async () => {
  const fakeSubmission = ({ statuses, abort, settleOnWait }) => {
    let reads = 0;
    let waits = 0;
    return {
      aborts: 0,
      wait() {
        waits += 1;
        return settleOnWait !== undefined && waits > 1 ? Promise.resolve(settleOnWait) : new Promise(() => {});
      },
      async status() { return statuses[Math.min(reads++, statuses.length - 1)]; },
      async abort() {
        this.aborts += 1;
        if (abort === 'reject') throw new Error('withdrawal outcome unknown');
        return abort;
      },
    };
  };
  const idle = { waitForIdle: async () => {} };
  const queued = { type: 'input', id: 1, status: 'queued' };
  const placed = { type: 'input', id: 1, status: 'placed', entry: 5 };
  const done = { type: 'input', id: 1, status: 'done', entry: 5, answer: 6 };

  // Answered between the status read and the abort: the fresh settlement wins.
  const answered = fakeSubmission({ statuses: [queued, done], abort: 'settled' });
  assert.deepEqual(await waitForTurnAnswer(answered, idle, context), { kind: 'settled', record: done });

  // Placed by a successor run first: wait for that run instead of reporting it unanswered.
  const raced = fakeSubmission({ statuses: [queued, placed], abort: 'already_placed', settleOnWait: done });
  assert.deepEqual(await waitForTurnAnswer(raced, idle, context), { kind: 'settled', record: done });

  // A confirmed withdrawal is the only `ended` outcome for a queued input.
  const withdrawn = fakeSubmission({ statuses: [queued], abort: 'aborted' });
  assert.deepEqual(await waitForTurnAnswer(withdrawn, idle, context), { kind: 'ended', record: queued });

  // A rejected withdrawal is unresolved, never a reported failure: the input may still run.
  const abortFailed = fakeSubmission({ statuses: [queued], abort: 'reject' });
  assert.equal((await waitForTurnAnswer(abortFailed, idle, context)).kind, 'unresolved');
  assert.equal(abortFailed.aborts, 1);

  // Still queued after every bounded re-wait: unresolved, not a withdrawal and not a failure.
  const persistent = fakeSubmission({ statuses: [queued], abort: 'already_placed' });
  assert.equal((await waitForTurnAnswer(persistent, idle, context)).kind, 'unresolved');

  // A placed input that never settles is bounded, not waited on forever, and never aborted.
  const stuck = fakeSubmission({ statuses: [placed], abort: 'already_placed' });
  assert.equal((await waitForTurnAnswer(stuck, idle, context)).kind, 'unresolved');
  assert.equal(stuck.aborts, 0, 'a placed input is never aborted');
});

test('a faulted withdrawal or status read stays unresolved; only the caller\'s cancellation throws', async () => {
  const fault = () => Promise.reject(new Error('synthetic storage fault'));
  const idle = { waitForIdle: async () => {} };
  const queued = { type: 'input', id: 1, status: 'queued' };
  let reads = 0;
  // Abort rejects and so does the follow-up status read: no proof either way.
  const doubleFault = {
    wait: () => new Promise(() => {}),
    status: () => (reads++ === 0 ? Promise.resolve(queued) : fault()),
    abort: fault,
  };
  assert.deepEqual(await waitForTurnAnswer(doubleFault, idle, context), { kind: 'unresolved', record: queued });
  // The very first status read after idle faults: still admitted, still unknown.
  const unreadable = { wait: () => new Promise(() => {}), status: fault, abort: fault };
  assert.deepEqual(await waitForTurnAnswer(unreadable, idle, context), { kind: 'unresolved', record: undefined });
  // The wait itself faults without a cancellation: unknown, never a failure receipt.
  const brokenWait = { wait: fault, status: fault, abort: fault };
  assert.equal((await waitForTurnAnswer(brokenWait, { waitForIdle: () => new Promise(() => {}) }, context)).kind,
    'unresolved');
  // The caller's own cancellation still propagates, even if the underlying calls would resolve.
  const cancelled = Object.create(context, { abortSignal: { value: AbortSignal.abort() } });
  await assert.rejects(waitForTurnAnswer(brokenWait, { waitForIdle: () => new Promise(() => {}) }, cancelled),
    { name: 'AbortError' });
  const answered = { type: 'input', id: 1, status: 'answered', answerEntryId: 2 };
  await assert.rejects(
    waitForTurnAnswer({ wait: async () => answered, status: async () => answered, abort: async () => 'already_placed' }, idle, cancelled),
    { name: 'AbortError' },
  );
});

test('list and inspect show an unresolved worker as orphaned, and a real cancellation as aborted', async () => {
  const foundation = createWorkerFoundation({
    now: () => 0,
    maxConcurrent: 1,
    allowModel: () => true,
    spawnModel: async () => { throw new Error('unused'); },
    workspace: {},
    prepare: async () => {},
    finalize: async () => ({ result: null, error: null }),
    trackWorkspace: () => {},
    commit: async () => { throw new Error('unused'); },
  });
  const row = (taskId, status) => ({
    taskId, requestId: `tool:${taskId}`, prompt: 'synthetic', workspaceMode: 'shared', createdAtMs: 0,
    finishedAtMs: 1, status, result: null, error: null, conversationId: null, workspacePath: null,
    branch: null, baseCommit: null, notified: false,
  });
  const harness = {
    // An unresolved turn and an owner cancellation both end natively `aborted`.
    snapshot: async () => ({ workers: [row(7, 'orphaned'), row(8, 'aborted')] }),
    getTask: async (id) => ({ id, kind: WORKER_TASK_NAME, conversationId: 3,
      state: { status: 'terminal', outcome: { status: 'aborted', reason: 'x' } } }),
  };
  const listed = await foundation.list(harness, 3, context);
  assert.deepEqual(listed.map((view) => [view.taskId, view.status]), [[7, 'orphaned'], [8, 'aborted']]);
  assert.equal((await foundation.inspect(harness, 3, 7, context)).status, 'orphaned');
  assert.equal((await foundation.inspect(harness, 3, 8, context)).status, 'aborted');
  assert.deepEqual(listed.map((view) => workerTask(view).state), ['failed', 'cancelled'],
    'the app Tasks view never labels an unresolved worker cancelled');
});

test('a cancelled worker whose report startup suppressed keeps evictable suppression proof', { timeout: 30_000 }, async () => {
  const fixture = await fixtureWorkspace();
  const childStarted = deferred();
  const dispatcher = async (transcript, options) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      childStarted.resolve();
      await new Promise((resolve) => {
        if (options?.signal?.aborted) return resolve();
        options?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return fauxAssistantMessage('CANCELLED-CHILD');
    }
    if (input === 'spawn one' && !dispatcher.issued) {
      dispatcher.issued = true;
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, { action: 'start', task: 'suppress me', workspace_mode: 'shared' }, { id: 'suppress-start' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('ok');
  };
  const recordOf = async (harness, conversationId) =>
    (await harness.snapshot(WorkerRecordsDoc, conversationId, context))?.workers[0];
  const store = await syntheticStore(fixture, dispatcher);
  let conversationId;
  try {
    const conversation = await store.gateway.conversationFor(ORIGIN, context);
    conversationId = conversation.id;
    const spawn = await conversation.submit({ type: 'input', content: 'spawn one', requestId: 'spawn' }, context);
    assert.equal((await spawn.wait(context)).status, 'done');
    await within(childStarted.promise, WAIT_MS, 'the worker child turn');
    const live = await recordOf(store.gateway.harness, conversationId);
    assert.ok(live.conversationId !== null);
    // Startup recovery recorded this exact run as interrupted before cancelling it.
    await store.gateway.harness.commit(async (tx) => {
      addInterruptedRunReport(await tx.doc(InterruptedRunReportsDoc), {
        runTaskId: live.taskId, targetConversationId: live.conversationId, recordedAtMs: 0,
      });
      return undefined;
    }, context);
    await store.gateway.harness.abortTask(live.taskId, context);
    await waitFor(async () => (await recordOf(store.gateway.harness, conversationId))?.status === 'aborted',
      'the cancellation commit');
    const cancelled = await recordOf(store.gateway.harness, conversationId);
    assert.equal(cancelled.notified, true);
    assert.equal(cancelled.resultSuppressed, true, 'the abort path persists suppression proof');
  } finally {
    await store.gateway.close(context);
  }
  const reopened = await syntheticStore(fixture, dispatcher);
  try {
    const record = await recordOf(reopened.gateway.harness, conversationId);
    assert.equal(record.notified, true);
    assert.notEqual(record.resultHeld, true, 'a deliberately suppressed row is never held as ambiguous');
    const conversation = await reopened.gateway.harness.conversation(conversationId, context);
    const entries = (await conversation.entries({ order: 'ascending' }, 200, undefined, context)).items;
    assert.equal(entries.filter((entry) => entry.kind === WORKER_RESULT_ENTRY_KIND).length, 0);
  } finally {
    await reopened.gateway.close(context);
    await rm(fixture.directory, { recursive: true, force: true });
  }
});


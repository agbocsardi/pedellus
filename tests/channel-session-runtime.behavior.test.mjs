// Shared channel session-runtime primitives: in-flight/cycle/held delivery tracking, the flush
// submission path a control uses for the inputs it must place first, and the durable commits of one
// mutating control over a channel's own state document.
//
// No channel, transport, provider or gateway is started: the delivery tracker is pure state, the
// ledger commits against an in-memory document, and the submission path uses a synthetic gateway.
// The checks cover the bounded failure counting, the exact refusal to double-start a delivery, the
// abort-free outcome commits (so a shutdown still reports truthfully), the notice bounds, and that a
// flushed input is submitted exactly as the normal delivery path submits it.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL('../', import.meta.url).pathname;
const modules = join(packageRoot, 'node_modules/@earendil-works');
const [
  { DeliveryTracker, MAX_DELIVERY_FAILURES, createChannelControlLedger, submitFlushedOwnerInput },
  { BACKGROUND_CONTEXT, withCancel },
] = await Promise.all([
  import(new URL('../dist/channels/session-runtime.js', import.meta.url).href),
  import(`${modules}/chord/dist/context/index.js`),
]);

// ── DeliveryTracker ──────────────────────────────────────────────────────────

test('a delivery is started once at a time and finished explicitly', () => {
  const tracker = new DeliveryTracker();
  assert.equal(tracker.activeCount, 0);
  assert.equal(tracker.canDeliver('a'), true);

  assert.equal(tracker.start('a'), true);
  // A second dispatch of the same key must not double-send it.
  assert.equal(tracker.start('a'), false);
  assert.equal(tracker.isActive('a'), true);
  assert.equal(tracker.activeCount, 1);
  assert.equal(tracker.canDeliver('a'), false);
  // Another key is independent.
  assert.equal(tracker.canDeliver('b'), true);

  tracker.finish('a');
  assert.equal(tracker.isActive('a'), false);
  assert.equal(tracker.activeCount, 0);
  assert.equal(tracker.canDeliver('a'), true);
  tracker.finish('a');
  assert.equal(tracker.activeCount, 0);
});

test('failures skip the rest of the cycle and hold at the bound', () => {
  const tracker = new DeliveryTracker(3);
  assert.deepEqual(tracker.recordFailure('a'), { count: 1, held: false });
  assert.equal(tracker.isSkippedThisCycle('a'), true);
  assert.equal(tracker.canDeliver('a'), false);
  assert.equal(tracker.canDeliver('b'), true);
  assert.deepEqual(tracker.recordFailure('a'), { count: 2, held: false });

  // A new cycle retries, but the consecutive count survives it.
  tracker.resetCycle();
  assert.equal(tracker.isSkippedThisCycle('a'), false);
  assert.equal(tracker.failureCount('a'), 2);
  assert.deepEqual(tracker.recordFailure('a'), { count: 3, held: true });
  assert.equal(tracker.isHeld('a'), true);

  // Held is not a cycle property: a new cycle never retries it.
  tracker.resetCycle();
  assert.equal(tracker.isSkippedThisCycle('a'), false);
  assert.equal(tracker.isHeld('a'), true);
  assert.equal(tracker.canDeliver('a'), false);

  // The count stays bounded instead of growing with every later failure.
  assert.deepEqual(tracker.recordFailure('a'), { count: 3, held: true });

  // A delivered key forgets every failure.
  tracker.recordSuccess('a');
  assert.equal(tracker.failureCount('a'), 0);
  assert.equal(tracker.isHeld('a'), false);
  assert.equal(tracker.isSkippedThisCycle('a'), false);
  assert.equal(tracker.canDeliver('a'), true);
});

test('the default bound is the shared maximum and holds on the tenth failure', () => {
  assert.equal(MAX_DELIVERY_FAILURES, 10);
  const tracker = new DeliveryTracker();
  for (let attempt = 1; attempt < MAX_DELIVERY_FAILURES; attempt += 1) {
    assert.equal(tracker.recordFailure('a').held, false);
    tracker.resetCycle();
  }
  assert.equal(tracker.failureCount('a'), MAX_DELIVERY_FAILURES - 1);
  assert.deepEqual(tracker.recordFailure('a'), { count: MAX_DELIVERY_FAILURES, held: true });
  assert.equal(tracker.isHeld('a'), true);
});

test('a bound that would hold a delivery before its first attempt is rejected', () => {
  assert.throws(() => new DeliveryTracker(0), RangeError);
  assert.throws(() => new DeliveryTracker(-1), RangeError);
  assert.throws(() => new DeliveryTracker(1.5), RangeError);
  assert.equal(new DeliveryTracker(1).isHeld('a'), false);
});

test('failures are forgotten for withdrawn keys and pruned for keys no longer pending', () => {
  const tracker = new DeliveryTracker();
  tracker.recordFailure('withdrawn');
  tracker.recordFailure('live');
  tracker.recordFailure('gone');

  tracker.forget('withdrawn');
  assert.equal(tracker.failureCount('withdrawn'), 0);
  assert.equal(tracker.isSkippedThisCycle('withdrawn'), false);

  tracker.pruneFailures(new Set(['live']));
  assert.equal(tracker.failureCount('gone'), 0);
  assert.equal(tracker.failureCount('live'), 1);
  // Pruning says nothing about the current cycle or about in-flight keys.
  assert.equal(tracker.isSkippedThisCycle('gone'), true);
});

// ── createChannelControlLedger ──────────────────────────────────────────────

/** One channel-shaped state document: terminal control records and queued notices. */
const emptyDoc = () => ({ controls: [], pending: [], prunes: 0 });

/** A ledger over an in-memory document whose commits are only visible when they do not throw. */
const harness = (overrides = {}) => {
  const { adapterContext: adapterOverride, onPrune: pruneOverride, ...rest } = overrides;
  const adapter = adapterOverride ?? BACKGROUND_CONTEXT;
  const contexts = [];
  const refused = [];
  const state = { current: emptyDoc() };
  const findEntry = (doc, key) => doc.controls.find((entry) => entry.key === key);
  const ledger = createChannelControlLedger({
    ...rest,
    readState: () => state.current,
    mutateState: async (mutate, context) => {
      contexts.push(context);
      // Commit a copy, so a throwing mutation changes nothing.
      const next = structuredClone(state.current);
      mutate(next);
      state.current = next;
    },
    adapterContext: adapter,
    findEntry,
    countUnresolved: (doc) => doc.controls.filter((entry) =>
      entry.status === 'admitted' || entry.status === 'unconfirmed').length,
    onAdmit(doc, record, ackText) {
      if (!doc.controls.some((entry) => entry.key === record.key)) {
        doc.controls.push({ key: record.key, command: record.command, status: 'admitted' });
      }
      if (!doc.pending.some((entry) => entry.key === record.key)) {
        doc.pending.push({ key: record.key, text: ackText, hold: true });
      }
    },
    onApplied(doc, record) {
      const entry = findEntry(doc, record.key);
      if (entry !== undefined) entry.status = 'applied';
    },
    onSettleNotice(doc, key, text, lateRecord) {
      const notice = doc.pending.find((item) => item.key === key && item.hold === true);
      if (notice !== undefined) {
        if (text !== undefined) notice.text = text;
        delete notice.hold;
        return;
      }
      if (lateRecord === undefined || text === undefined) return;
      doc.pending.push({ key: `late:${lateRecord.key}`, text });
    },
    // `onPrune: false` exercises the channel that prunes only in its own callbacks.
    onPrune: pruneOverride === false ? undefined : pruneOverride ?? ((doc) => { doc.prunes += 1; }),
    onRefuse: async (record, text) => { refused.push({ key: record.key, text }); },
  });
  return { ledger, state, contexts, refused, adapter };
};

const RECORD = { key: 'c1', scope: 's1', command: 'new' };
const notice = (state, key) => state.current.pending.find((item) => item.key === key);

test('admission and the applied record commit in the adapter context', async () => {
  const { ledger, state, contexts, adapter } = harness();
  assert.equal(ledger.status(RECORD.key), undefined);
  assert.equal(ledger.unresolved(), 0);

  await ledger.admit(RECORD, 'Context reset.');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0], adapter);
  assert.equal(ledger.status(RECORD.key), 'admitted');
  assert.equal(ledger.unresolved(), 1);
  assert.deepEqual(notice(state, RECORD.key), { key: RECORD.key, text: 'Context reset.', hold: true });
  assert.equal(state.current.prunes, 1);

  await ledger.markApplied(RECORD);
  assert.equal(contexts.at(-1), adapter);
  assert.equal(ledger.status(RECORD.key), 'applied');
  assert.equal(ledger.unresolved(), 0);
  assert.equal(state.current.prunes, 2);
});

test('an admission commit that throws leaves nothing admitted', async () => {
  const adapter = BACKGROUND_CONTEXT;
  const state = { current: emptyDoc() };
  const ledger = createChannelControlLedger({
    readState: () => state.current,
    mutateState: async () => { throw new Error('queue full'); },
    adapterContext: adapter,
    findEntry: (doc, key) => doc.controls.find((entry) => entry.key === key),
    countUnresolved: (doc) => doc.controls.length,
    onAdmit: (doc, record) => { doc.controls.push({ key: record.key, status: 'admitted' }); },
    onApplied: () => {},
    onSettleNotice: () => {},
    onRefuse: async () => {},
  });
  await assert.rejects(() => ledger.admit(RECORD, 'Context reset.'), /queue full/u);
  assert.equal(ledger.status(RECORD.key), undefined);
  assert.deepEqual(state.current, emptyDoc());
});

test('outcome commits do not inherit the adapter abort signal', async () => {
  const scope = withCancel(BACKGROUND_CONTEXT);
  const { ledger, state, contexts, adapter } = harness({ adapterContext: scope.context });
  await ledger.admit(RECORD, 'Context reset.');
  scope.cancel();
  assert.equal(adapter.abortSignal.aborted, true);

  await ledger.release(RECORD.key, 'Context reset.');
  assert.equal(state.current.prunes, 1);
  await ledger.markRefused(RECORD, 'Reset refused.', false);
  await ledger.markUnconfirmed('c2', 'Command interrupted.', undefined);
  await ledger.publishLate(RECORD, 'Restarted.');

  // Every outcome commit ran on a context that retains the adapter's values but no cancellation.
  for (const context of contexts.slice(1)) {
    assert.equal(context.abortSignal, undefined);
  }
});

test('an outcome rewrites the held acknowledgement and bounds it', async () => {
  const { ledger, state } = harness({ maxNoticeChars: 12 });
  await ledger.admit(RECORD, 'Context reset.');

  // A release without text leaves the acknowledgement as it was written.
  await ledger.release(RECORD.key);
  assert.deepEqual(notice(state, RECORD.key), { key: RECORD.key, text: 'Context reset.' });
  // No control record is retired by a plain release.
  assert.equal(state.current.controls[0].status, 'admitted');
  assert.equal(state.current.prunes, 1);

  // A release with an outcome rewrites it, bounded to this channel's notice bound.
  await ledger.admit({ ...RECORD, key: 'c2' }, 'Model change pending.');
  await ledger.release('c2', 'Applied: the reset landed with a long explanation.');
  assert.deepEqual(notice(state, 'c2'), { key: 'c2', text: 'Applied: the' });
  // Releasing an already released acknowledgement rewrites nothing.
  await ledger.release(RECORD.key, 'Applied: the reset landed with a long explanation.');
  assert.deepEqual(notice(state, RECORD.key), { key: RECORD.key, text: 'Context reset.' });
});

test('a refusal records the outcome and queues a late notice only when asked', async () => {
  const { ledger, state } = harness({ maxNoticeChars: 10, maxLateControlChars: 20 });
  await ledger.admit(RECORD, 'Context reset.');
  await ledger.markRefused(RECORD, 'Reset refused: chat busy.', false);
  assert.equal(ledger.status(RECORD.key), 'refused');
  assert.equal(notice(state, RECORD.key).text, 'Reset refu');
  assert.equal(state.current.prunes, 2);

  // The acknowledgement is gone: without `late` the refusal text is not queued again.
  await ledger.markRefused(RECORD, 'Reset refused: chat busy.', false);
  assert.equal(state.current.pending.length, 1);

  // With `late` the text is never dropped; it becomes one fresh notice instead.
  await ledger.markRefused(RECORD, 'Reset refused: chat busy after all.', true);
  assert.equal(state.current.pending.length, 2);
  assert.deepEqual(notice(state, `late:${RECORD.key}`), {
    key: `late:${RECORD.key}`, text: 'Reset refu',
  });
});

test('skipThisCycle defers a key without incrementing its failure count', () => {
  const tracker = new DeliveryTracker(2);
  tracker.skipThisCycle('m1');
  assert.equal(tracker.isSkippedThisCycle('m1'), true);
  assert.equal(tracker.failureCount('m1'), 0);
  assert.equal(tracker.isHeld('m1'), false);
  assert.equal(tracker.canDeliver('m1'), false);
  tracker.resetCycle();
  assert.equal(tracker.canDeliver('m1'), true);
});

test('onSettled fires after outcome commits so timer-driven release drains', async () => {
  let settled = 0;
  const { ledger } = harness({ onSettled: () => { settled += 1; } });
  await ledger.admit(RECORD, 'Working.');
  assert.equal(settled, 0);
  await ledger.release(RECORD.key, 'Still working.');
  await ledger.publishLate(RECORD, 'Done.');
  assert.equal(settled, 2);
});

test('an interrupted control is recorded unconfirmed and reported once', async () => {
  const { ledger, state } = harness();
  await ledger.admit(RECORD, 'Context reset.');
  await ledger.markUnconfirmed(RECORD.key, 'Command interrupted; outcome unknown.');
  assert.equal(ledger.status(RECORD.key), 'unconfirmed');
  assert.equal(ledger.unresolved(), 1);
  assert.deepEqual(notice(state, RECORD.key), {
    key: RECORD.key, text: 'Command interrupted; outcome unknown.',
  });

  // A late interruption report reaches the owner through a fresh notice instead.
  await ledger.markUnconfirmed('c2', 'Command interrupted.', RECORD);
  assert.deepEqual(notice(state, 'late:c1'), { key: 'late:c1', text: 'Command interrupted.' });
});

test('a late outcome replaces a queued acknowledgement or queues its own', async () => {
  const { ledger, state } = harness({ maxLateControlChars: 8 });
  await ledger.admit(RECORD, 'Restart requested; checking active work.');

  // Still queued: the late outcome becomes that acknowledgement.
  await ledger.publishLate(RECORD, 'Restarted successfully.');
  assert.deepEqual(notice(state, RECORD.key), { key: RECORD.key, text: 'Restarte' });

  // Already delivered: a late outcome is queued as one fresh notice, not dropped.
  await ledger.publishLate(RECORD, 'Restarted successfully.');
  assert.deepEqual(notice(state, `late:${RECORD.key}`), { key: `late:${RECORD.key}`, text: 'Restarte' });
});

test('a control that was not admitted is refused through the channel own notice path', async () => {
  const { ledger, state, refused, contexts } = harness({ onPrune: false });
  await ledger.refuse(RECORD, 'Previous command pending.');
  assert.deepEqual(refused, [{ key: RECORD.key, text: 'Previous command pending.' }]);
  // The channel's own admission path owns that commit, not this ledger.
  assert.equal(contexts.length, 0);
  assert.equal(state.current.pending.length, 0);
  // Without onPrune nothing counts the ledger's own commits.
  assert.equal(state.current.prunes, 0);
});

// ── submitFlushedOwnerInput ─────────────────────────────────────────────────

test('a flushed input is submitted exactly as the normal delivery path submits it', async () => {
  const content = Object.freeze([{ type: 'text', text: 'hi' }]);
  const submission = { id: 7 };
  const calls = [];
  const conversation = {
    id: 'conversation-1',
    async submit(draft, context) {
      calls.push({ step: 'submit', draft, context });
      return submission;
    },
  };
  const gateway = {
    async conversationFor(sessionKey, context) {
      calls.push({ step: 'conversationFor', sessionKey, context });
      return conversation;
    },
    async beforeOwnerInput(sessionKey, conversationId, prepared, context) {
      calls.push({ step: 'beforeOwnerInput', sessionKey, conversationId, prepared, context });
    },
  };
  const earlySubmissions = new Map();
  const result = await submitFlushedOwnerInput({
    gateway,
    context: BACKGROUND_CONTEXT,
    sessionKey: 'telegram:1',
    content,
    requestId: 'request-1',
    key: 9,
    earlySubmissions,
    async resolveWhenBusy(input) {
      calls.push({ step: 'resolveWhenBusy', conversation: input });
      return 'steer';
    },
  });

  assert.equal(result, submission);
  assert.equal(earlySubmissions.get(9), submission);
  assert.deepEqual(calls.map((call) => call.step), [
    'conversationFor', 'beforeOwnerInput', 'resolveWhenBusy', 'submit',
  ]);
  assert.equal(calls[0].sessionKey, 'telegram:1');
  assert.equal(calls[0].context, BACKGROUND_CONTEXT);
  // The idle rollover is decided on the same conversation, under the same session key.
  assert.equal(calls[1].sessionKey, 'telegram:1');
  assert.equal(calls[1].conversationId, 'conversation-1');
  assert.equal(calls[1].prepared, content);
  assert.equal(calls[2].conversation, conversation);
  // A readonly array is submitted as a fresh mutable one, with this channel's own request ID.
  const { draft } = calls[3];
  assert.deepEqual(draft, { type: 'input', content: [{ type: 'text', text: 'hi' }], requestId: 'request-1', whenBusy: 'steer' });
  assert.notEqual(draft.content, content);
  assert.equal(calls[3].context, BACKGROUND_CONTEXT);
});

test('a text input stays text and a host without an idle rollover still submits', async () => {
  const submission = { id: 1 };
  const seen = [];
  const result = await submitFlushedOwnerInput({
    gateway: {
      conversationFor: async () => ({
        id: 'conversation-2',
        submit: async (draft) => {
          seen.push(draft);
          return submission;
        },
      }),
    },
    context: BACKGROUND_CONTEXT,
    sessionKey: 'discord:2',
    content: 'hello',
    requestId: 'request-2',
    key: 'k2',
    earlySubmissions: new Map(),
    resolveWhenBusy: async () => 'followUp',
  });
  assert.equal(result, submission);
  assert.deepEqual(seen, [{ type: 'input', content: 'hello', requestId: 'request-2', whenBusy: 'followUp' }]);
});

test('a submission that never admitted is not remembered for the normal path', async () => {
  const earlySubmissions = new Map();
  await assert.rejects(() => submitFlushedOwnerInput({
    gateway: {
      conversationFor: async () => ({
        id: 'conversation-3',
        submit: async () => { throw new Error('conversation busy'); },
      }),
    },
    context: BACKGROUND_CONTEXT,
    sessionKey: 'app:3',
    content: 'hello',
    requestId: 'request-3',
    key: 'k3',
    earlySubmissions,
    resolveWhenBusy: async () => 'followUp',
  }), /conversation busy/u);
  assert.equal(earlySubmissions.size, 0);
});

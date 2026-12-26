// App channel: pairing, authentication close codes, hello/replay/ack, idempotent send, a full
// turn (echo, preview, answer, settled), reconnect, controls, revocation, oversize frames,
// static path safety, callback interception and scheduled delivery.
//
// Real Gateway over a temporary store, faux provider, one real loopback listener on an ephemeral
// port and a synthetic WebSocket client (the `ws` package itself) speaking protocol v2. No
// tailnet, no live device, no paid inference. Every wait is event-driven; no test sleeps on a
// schedule, and every handle is cleaned up by the test that created it.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  APP_CHAT_SESSION_KEY,
  APP_LIMITS,
  WebSocket,
  appFilesState,
  appState,
  context,
  deviceClient,
  fauxAssistantMessage,
  fauxToolCall,
  openAppStore,
  parseConfig,
  postPair,
  resolveStaticPath,
  seedEvents,
  seedUpload,
  startApp,
  staticMimeType,
  until,
  untilAsync,
  validateOptions,
  photoPng,
} from '../fixtures/app-harness.mjs';

const WORKSPACE_BASE = {
  workspace: '/tmp/synthetic-app-workspace',
  dataDir: '/tmp/synthetic-app-state',
  model: { provider: 'fixture', modelId: 'alpha' },
  allowedModels: [{ provider: 'fixture', modelId: 'alpha' }],
};

/** Transcript entry kinds this file inspects directly. */
const { AssistantEntry, ToolResultEntry } = await import(
  new URL('../../node_modules/@earendil-works/pi-durable/dist/index.js', import.meta.url).href
);

/** A channel with its store and adapter, plus the awaited bound port and its HTTP base. */
async function withChannel(label, options, body) {
  const store = await openAppStore(label, options);
  const app = startApp(store, options.adapter ?? {});
  const port = await app.port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await body({ store, app, base });
  } finally {
    await app.stop();
    await store.close();
  }
}

/** One paired device: a console-created code, redeemed over real HTTP, with its cookie. */
async function pairedDevice(store, base, label = 'phone') {
  const created = await store.gateway.appConsole.console().pair(label);
  assert.equal('refused' in created, false, `pairing was refused: ${JSON.stringify(created)}`);
  const exchange = await postPair(base, created.code, label);
  assert.equal(exchange.status, 204, 'pairing exchange failed');
  assert.match(exchange.cookie, /^durable_device=/u);
  return exchange.cookie.split(';')[0];
}

async function request(device, id, op, fields = {}) {
  device.send({ type: 'req', id, op, ...fields });
  await device.wait(() => device.response(id) !== undefined, `${op} reply`);
  return device.response(id);
}

async function connectV2(base, cookie, cursor = null) {
  const device = deviceClient(base, cookie);
  await device.open();
  assert.equal((await request(device, 'hello', 'hello', { v: 2, cursor })).v, 2);
  await device.wait(() => device.events('status').length > 0, 'end of replay');
  return device;
}

/** Kind of a conversation's newest visible entry. */
async function newestKind(chat) {
  return (await chat.entries({ order: 'descending' }, 1, undefined, context)).items[0]?.kind;
}

async function createSide(device, key, title) {
  const result = await request(device, `create-${key}`, 'thread.create', { key, title });
  assert.equal(result.ok, true);
  assert.equal(result.duplicate, false);
  assert.match(result.thread, /^t_[A-Za-z0-9_-]{1,40}$/u);
  return result.thread;
}

/** The model-facing text of one tool result, read from the transcript that holds it. */
async function toolResultText(conversation, callId) {
  const items = (await conversation.entries({}, 300, undefined, context)).items;
  const entry = items.filter(ToolResultEntry.is).find((candidate) => candidate.model?.[0]?.toolCallId === callId);
  assert.ok(entry, `tool result ${callId} reached the transcript`);
  return (entry.model[0].content ?? [])
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n');
}

/** Every committed assistant text block in one transcript, in order. */
async function assistantTexts(conversation) {
  const items = (await conversation.entries({}, 300, undefined, context)).items;
  return items.filter(AssistantEntry.is).flatMap((entry) => (entry.model ?? [])
    .flatMap((message) => (message.content ?? [])
      .filter((part) => part.type === 'text')
      .map((part) => part.text)));
}

/** The model's own input for one request, so a scripted turn routes on what the owner said. */
function lastUserInput(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'user') continue;
    return typeof message.content === 'string'
      ? message.content
      : (message.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('');
  }
  return '';
}

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
const PDF_BYTES = Buffer.from('%PDF-1.4\nsynthetic\n');

/** One `POST /v1/upload`, with the percent-encoded filename header the protocol specifies. */
async function uploadFile(base, cookie, name, type, body) {
  const headers = { 'content-type': type };
  if (cookie !== undefined) headers.cookie = cookie;
  if (name !== undefined) headers['x-filename'] = encodeURIComponent(name);
  const response = await fetch(`${base}/v1/upload`, { method: 'POST', headers, body });
  const text = await response.text();
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text) };
}

/** A hello'd device, ready for sends. */
async function openDevice(base, cookie) {
  const client = deviceClient(base, cookie);
  await client.open();
  client.send({ type: 'req', id: 'hello', op: 'hello', v: 2, cursor: null });
  await client.wait(() => client.response('hello') !== undefined, 'hello reply');
  return client;
}

test('a reopen reports interrupted controls, releases held acknowledgements and answers admitted work', { timeout: 30_000 }, async () => {
  // Seed the channel exactly as a crash would have left it: one admitted-but-unconfirmed command
  // with its held acknowledgement, one applied command whose acknowledgement never went out, and
  // one turn admitted before the process died without ever being submitted.
  const store = await openAppStore('recovery', {});
  const { AppState } = await import(new URL('../../dist/channels/app/runtime/app-state.js', import.meta.url).href);
  const stateConversation = await store.gateway.conversationFor('app:channel-state', context);
  await stateConversation.commit(async (tx) => {
    const doc = await tx.doc(AppState, stateConversation.id);
    doc.events.push({
      event: 'message', cursor: 1, id: 'send:pre-restart', role: 'user',
      text: 'answer me after the restart', at: new Date(0).toISOString(), key: 'pre-restart',
    });
    doc.nextCursor = 2;
    doc.sendKeys = [{ key: 'pre-restart', atMs: Date.now() }];
    doc.origin = { admittedAtMs: Date.now() };
    doc.controls = [
      { key: 'c:interrupted', command: 'new', status: 'admitted' },
      { key: 'c:applied', command: 'new', status: 'applied' },
    ];
    doc.nextNoticeSeq = 3;
    doc.pending = [
      { key: 'c:interrupted', text: 'Context reset.', admittedAtMs: 1, notice: true, noticeSeq: 1, hold: true },
      { key: 'c:applied', text: 'Context reset.', admittedAtMs: 2, notice: true, noticeSeq: 2, hold: true },
      { key: 'pre-restart', text: 'answer me after the restart', admittedAtMs: 3 },
    ];
  }, context);
  const app = startApp(store);
  const base = `http://127.0.0.1:${await app.port}`;
  try {
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    // The interrupted command is reported once, never replayed.
    await device.wait(() => device.events('message').some((event) =>
      event.role === 'notice' && /Command interrupted; outcome unknown/u.test(event.text)),
      'the interrupted command is reported');
    // The applied command's held acknowledgement is released with its original text.
    await device.wait(() => device.events('message').filter((event) =>
      event.role === 'notice' && event.text === 'Context reset.').length === 1,
      'the applied acknowledgement is released');
    // The turn admitted before the restart is submitted and answered after it.
    await device.wait(() => device.events('settled').some((event) =>
      event.key === 'pre-restart' && event.outcome === 'answered'), 'the pre-restart turn settled');
    const answer = device.events('message').find((event) => event.role === 'assistant');
    assert.ok(answer !== undefined);
    assert.match(store.captured.at(-1).messages.at(-1).content, /answer me after the restart/u);

    const state = await appState(store.gateway);
    // The interrupted command's report was delivered; its unconfirmed record is kept (bounded) so a
    // replayed request id is answered from it, and it no longer counts as unresolved.
    assert.deepEqual(state.controls.map((entry) => [entry.key, entry.status]),
      [['c:interrupted', 'unconfirmed'], ['c:applied', 'applied']]);
    assert.deepEqual(state.reportedControls, ['c:interrupted']);
    assert.equal(state.pending.length, 0, 'nothing is left queued after recovery');
    await device.close();
  } finally {
    await app.stop();
    await store.close();
  }
});

test('a failed run settles its key as failed and reports the error state', { timeout: 30_000 }, async () => {
  await withChannel('failed-run', {}, async ({ store, base }) => {
    store.script([() => { throw new Error('synthetic provider failure'); }]);
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'this run will fail' });
    await device.wait(() => device.response('s1') !== undefined, 'send admitted');

    await device.wait(() => device.events('settled').length === 1, 'the failed run settled');
    const settled = device.events('settled')[0];
    assert.deepEqual({ key: settled.key, outcome: settled.outcome }, { key: 'k1', outcome: 'failed' });
    assert.ok(device.events('message').every((event) => event.role !== 'assistant'),
      'a failed run answers with no assistant message');
    assert.ok(device.events('status').some((event) => event.state === 'error'),
      'the error presence state was reported');
    const state = await appState(store.gateway);
    assert.equal(state.pending.length, 0, 'the failed record was retired');
    await device.close();
  });
});

test('model death retry runs once per new key across repeated failures and settles cleanly on recovery', { timeout: 30_000 }, async () => {
  await withChannel('failed-retry-lifecycle', {}, async ({ store, base }) => {
    let calls = 0;
    store.script([
      () => { calls += 1; throw new Error('provider failure 1'); },
      () => { calls += 1; throw new Error('provider failure 2'); },
      () => { calls += 1; return fauxAssistantMessage('RECOVERED-ANSWER'); },
    ]);
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    // Attempt 1: dies with model reason, settles k1 failed, returns to idle.
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'retry me' });
    await device.wait(() => device.response('s1')?.ok === true, 'k1 admitted');
    await device.wait(() => device.events('settled').some((e) => e.key === 'k1'), 'k1 settled');
    await device.wait(() => device.events('status').at(-1)?.state === 'idle', 'idle after k1 failure');
    assert.deepEqual(
      device.events('settled').map((e) => ({ key: e.key, outcome: e.outcome, reason: e.reason })),
      [{ key: 'k1', outcome: 'failed', reason: 'model' }],
    );

    // Attempt 2 (retry with fresh key k2): dies again, settles only k2 failed, returns to idle.
    device.send({ type: 'req', id: 's2', op: 'send', key: 'k2', text: 'retry me' });
    await device.wait(() => device.response('s2')?.ok === true, 'k2 admitted');
    await device.wait(() => device.events('settled').some((e) => e.key === 'k2'), 'k2 settled');
    await device.wait(() => device.events('status').at(-1)?.state === 'idle', 'idle after k2 failure');
    assert.deepEqual(
      device.events('settled').map((e) => ({ key: e.key, outcome: e.outcome, reason: e.reason })),
      [
        { key: 'k1', outcome: 'failed', reason: 'model' },
        { key: 'k2', outcome: 'failed', reason: 'model' },
      ],
    );
    assert.equal(device.events('message').filter((e) => e.role === 'assistant').length, 0);

    // Attempt 3 (retry with fresh key k3): succeeds once, settles only k3 answered.
    device.send({ type: 'req', id: 's3', op: 'send', key: 'k3', text: 'retry me' });
    await device.wait(() => device.response('s3')?.ok === true, 'k3 admitted');
    await device.wait(() => device.events('settled').some((e) => e.key === 'k3'), 'k3 settled');
    await device.wait(() => device.events('status').at(-1)?.state === 'idle', 'idle after k3 answer');

    assert.equal(calls, 3, 'each attempt ran the model exactly once');
    assert.deepEqual(
      device.events('settled').map((e) => ({ key: e.key, outcome: e.outcome, reason: e.reason ?? null })),
      [
        { key: 'k1', outcome: 'failed', reason: 'model' },
        { key: 'k2', outcome: 'failed', reason: 'model' },
        { key: 'k3', outcome: 'answered', reason: null },
      ],
    );
    const answers = device.events('message').filter((e) => e.role === 'assistant');
    assert.equal(answers.length, 1, 'exactly one assistant answer after recovery');
    assert.equal(answers[0].key, 'k3');
    assert.equal(answers[0].text, 'RECOVERED-ANSWER');
    const state = await appState(store.gateway);
    assert.equal(state.pending.length, 0, 'no pending inputs left behind');
    await device.close();
  });
});

test('scheduled results are delivered through the channel-neutral outbox as cursor events', { timeout: 20_000 }, async () => {
  // The outbox record and this channel's admission evidence are seeded before the adapter starts,
  // as an earlier session would have left them; the startup scan then delivers without a tick.
  const store = await openAppStore('scheduled', {});
  const { CronDeliveriesDoc } = await import(new URL('../../dist/automation/cron/cron-delivery.js', import.meta.url).href);
  const { AppState } = await import(new URL('../../dist/channels/app/runtime/app-state.js', import.meta.url).href);
  const stateConversation = await store.gateway.conversationFor('app:channel-state', context);
  await stateConversation.commit(async (tx) => {
    const doc = await tx.doc(AppState, stateConversation.id);
    doc.origin = { admittedAtMs: 1 };
  }, context);
  const conversation = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
  await conversation.commit(async (tx) => {
    const doc = await tx.doc(CronDeliveriesDoc, conversation.id);
    doc.deliveries.push({
      id: 'cron:1:1000',
      sessionKey: APP_CHAT_SESSION_KEY,
      text: 'SCHEDULED-REMINDER',
      createdAtMs: Date.now(),
      status: 'pending',
      nextChunkIndex: 0,
    });
  }, context);
  const app = startApp(store, { scanIntervalMs: 50 });
  const base = `http://127.0.0.1:${await app.port}`;
  try {
    const cookie = await (async () => {
      const created = await store.gateway.appConsole.console().pair('phone');
      const exchange = await postPair(base, created.code, 'phone');
      assert.equal(exchange.status, 204);
      return exchange.cookie.split(';')[0];
    })();
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');
    await device.wait(() => device.events('message').some((event) => event.text === 'SCHEDULED-REMINDER'),
      'the scheduled result arrived');
    const scheduled = device.events('message').find((event) => event.text === 'SCHEDULED-REMINDER');
    assert.equal(scheduled.role, 'assistant');
    assert.ok(scheduled.cursor > 0);
    const records = await conversation.commit(async (tx) => {
      const doc = await tx.doc(CronDeliveriesDoc, conversation.id);
      return JSON.parse(JSON.stringify(doc.deliveries));
    }, context);
    assert.equal(records.find((record) => record.id === 'cron:1:1000').status, 'delivered');
    await device.close();
  } finally {
    await app.stop();
    await store.close();
  }
});

test('capacity-blocked side deliveries neither take dispatch slots nor replay a delivered occurrence after ack', { timeout: 15_000 }, async () => {
  const store = await openAppStore('cron-capacity');
  let app;
  try {
    const { AppState } = await import('../../dist/channels/app/runtime/app-state.js');
    const { CronDeliveriesDoc } = await import('../../dist/automation/cron/cron-delivery.js');
    const sideKey = `${APP_CHAT_SESSION_KEY}:t_blocked`;
    const side = await store.gateway.conversationFor(sideKey, context);
    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const state = await store.gateway.conversationFor('app:channel-state', context);
    const now = Date.now();
    const info = (id, archived = false) => ({ id, title: id, archived, createdAt: new Date(now).toISOString(), lastAt: new Date(now).toISOString() });
    const delivery = (sessionKey, id) => ({ sessionKey, id, text: id, createdAtMs: now, status: 'pending', nextChunkIndex: 0 });
    const stale = delivery(sideKey, 'cron:blocked:0');
    await state.commit(async (tx) => {
      const doc = await tx.doc(AppState, state.id);
      doc.threads = [info('main'), info('t_blocked', true), ...Array.from({ length: 50 }, (_, i) => info(`t_open${i}`))];
      doc.origin = { admittedAtMs: now };
      doc.sideOrigins = { t_blocked: { admittedAtMs: now } };
      (await tx.doc(CronDeliveriesDoc, side.id)).deliveries = [stale, ...Array.from({ length: 4 }, (_, i) => delivery(sideKey, `cron:blocked:${i+1}`))];
      (await tx.doc(CronDeliveriesDoc, main.id)).deliveries = [delivery(APP_CHAT_SESSION_KEY, 'cron:main:0')];
    }, context);
    const outbox = store.gateway.cronOutbox;
    let injectRollback = true;
    let rolledBack = false;
    let staleScans = 0;
    let replayStale = false;
    app = startApp(store, { scanIntervalMs: 50, gateway: { ...store.gateway, cronOutbox: {
      ...outbox,
      async list(key, ctx) {
        if (replayStale && key === sideKey) { staleScans++; return [stale]; }
        return outbox.list(key, ctx);
      },
      async update(key, id, change, ctx) {
        try {
          return await outbox.update(key, id, async (record, tx) => {
            await change(record, tx);
            if (injectRollback && key === sideKey && record.status === 'delivered') throw new Error('simulate failed outbox commit');
          }, ctx);
        } catch (error) {
          if (error.message === 'simulate failed outbox commit') rolledBack = true;
          throw error;
        }
      },
    } } });
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await connectV2(base, await pairedDevice(store, base));
    await device.wait(() => device.events('message').some((event) => event.text === 'cron:main:0'), 'main result despite full archive capacity', 3500);
    assert.ok((await outbox.list(sideKey, context)).every((record) => record.status === 'pending'));
    assert.equal((await request(device, 'free-slot', 'thread.archive', { thread: 't_open0', archived: true })).ok, true);
    await until(() => rolledBack, 'aborted transaction');
    const failed = await appState(store.gateway);
    assert.equal(failed.threads.find(({ id }) => id === 't_blocked').archived, true);
    assert.ok(!failed.events.some((event) => event.thread === 't_blocked' || event.thread?.id === 't_blocked'));
    injectRollback = false;
    await device.wait(() => device.events('message').filter((event) => event.thread === 't_blocked').length === 5, 'every pending result delivered');
    assert.ok((await outbox.list(sideKey, context)).every((record) => record.status === 'delivered'));
    await request(device, 'ack-archive', 'ack', { cursor: device.events('message').at(-1).cursor });
    assert.equal((await request(device, 'rearchive', 'thread.archive', { thread: 't_blocked', archived: true })).ok, true);
    const before = await appState(store.gateway);
    replayStale = true;
    await until(() => staleScans >= 1, 'stale retry after replay trimming');
    const after = await appState(store.gateway);
    assert.equal(after.nextCursor, before.nextCursor, 'retry neither appends nor restores');
    await device.close();
  } finally {
    await app?.stop();
    await store.close();
  }
});

test('snapshot-blocked archived deliveries neither take dispatch slots nor delay main', { timeout: 15_000 }, async () => {
  // Unlike the open-cap blocker above, the open-thread cap has room here: the snapshot cap is
  // the only reason the archived origin cannot be restored, and its five pending records must
  // not fill the four dispatch slots of every scan ahead of main's own pending result.
  const gatewayOptions = { contextSnapshotProvider: () => ({ identity: { source: 'synthetic', content: 'snapshot' } }) };
  const store = await openAppStore('cron-snapshot-cap', { gatewayOptions });
  let app;
  try {
    const { AppState } = await import('../../dist/channels/app/runtime/app-state.js');
    const { CronDeliveriesDoc } = await import('../../dist/automation/cron/cron-delivery.js');
    const { defineDoc } = await import('@earendil-works/pi-durable');
    const { encodedSessionKey } = await import('../../dist/history/scope.js');
    const mapToken = defineDoc({ kind: 'nanobot.session-map', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ sessions: {} }), checkpointWhen: () => true });
    const root = await store.gateway.harness.root(context);
    const sideKey = `${APP_CHAT_SESSION_KEY}:t_blocked`;
    // Mapped before main, so the archived origin's session iterates first in the scan.
    const side = await store.gateway.conversationFor(sideKey, context);
    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const state = await store.gateway.conversationFor('app:channel-state', context);
    const now = Date.now();
    const info = (id, archived = false) => ({ id, title: id, archived, createdAt: new Date(now).toISOString(), lastAt: new Date(now).toISOString() });
    await state.commit(async (tx) => {
      const doc = await tx.doc(AppState, state.id);
      doc.threads = [info('main'), info('t_blocked', true)];
      doc.origin = { admittedAtMs: now };
      doc.sideOrigins = { t_blocked: { admittedAtMs: now } };
      (await tx.doc(CronDeliveriesDoc, side.id)).deliveries = Array.from({ length: 5 }, (_, i) =>
        ({ sessionKey: sideKey, id: `cron:blocked:${i}`, text: `blocked ${i}`, createdAtMs: now, status: 'pending', nextChunkIndex: 0 }));
      (await tx.doc(CronDeliveriesDoc, main.id)).deliveries =
        [{ sessionKey: APP_CHAT_SESSION_KEY, id: 'cron:main:0', text: 'MAIN-FIRST', createdAtMs: now, status: 'pending', nextChunkIndex: 0 }];
    }, context);
    // Fill every remaining snapshot slot with inert mappings, leaving open-thread room free.
    await root.commit(async (tx) => {
      const map = await tx.doc(mapToken, root.id);
      for (const [key, id] of [[sideKey, side.id], [APP_CHAT_SESSION_KEY, main.id], ['app:channel-state', state.id]]) {
        if (map.sessions[encodedSessionKey(key)] === undefined) map.sessions[encodedSessionKey(key)] = id;
      }
      const remaining = 257 - Object.keys(map.sessions).length;
      for (let i = 0; i < remaining; i += 1) {
        map.sessions[encodedSessionKey(`snapshot:${i}`)] = (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id;
      }
    }, context);
    app = startApp(store, { scanIntervalMs: 50 });
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await connectV2(base, await pairedDevice(store, base));
    await device.wait(() => device.events('message').some((event) => event.text === 'MAIN-FIRST'),
      'main delivers although the archived origin precedes it');
    const outbox = store.gateway.cronOutbox;
    assert.ok((await outbox.list(sideKey, context)).every((record) => record.status === 'pending'),
      'the snapshot-blocked origin never took a delivery slot');
    assert.ok(!device.events('message').some((event) => event.thread === 't_blocked'));
    assert.ok(!device.events('thread').some((event) => event.thread.id === 't_blocked'));
    await device.close();
  } finally {
    await app?.stop();
    await store.close();
  }
});

test('a send to an archived thread is refused before its snapshot is touched', { timeout: 15_000 }, async () => {
  const loads = [];
  const gatewayOptions = { contextSnapshotProvider: (key) => {
    loads.push(key);
    return { identity: { source: 'synthetic', content: `snapshot ${key}` } };
  } };
  await withChannel('archived-send', { gatewayOptions }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const side = await createSide(device, 'arch');
    assert.equal((await request(device, 'warm', 'send', { thread: side, key: 'warm', text: 'warm the snapshot' })).ok, true);
    await device.wait(() => device.events('settled').some((event) => event.key === 'warm'), 'warm settled');
    const key = `${APP_CHAT_SESSION_KEY}:${side}`;
    const before = loads.filter((entry) => entry === key).length;
    assert.ok(before >= 1, 'the open thread installed its snapshot');
    assert.equal((await request(device, 'archive', 'thread.archive', { thread: side, archived: true })).ok, true);
    assert.equal((await request(device, 'archived-send', 'send', { thread: side, key: 'after', text: 'nope' })).error, 'bad_request');
    assert.equal(loads.filter((entry) => entry === key).length, before, 'the refused send reinstalled nothing');
    await device.close();
  });
});

test('archived mappings do not pin snapshot slots or force a restart below the same cap', { timeout: 20_000 }, async () => {
  const loads = [];
  const gatewayOptions = { contextSnapshotProvider: (key) => {
    loads.push(key);
    return { identity: { source: 'synthetic', content: 'snapshot ' + key } };
  } };
  const original = await openAppStore('snapshot-cap', { keepDirectory: true });
  let reopened;
  let app;
  const free = `${APP_CHAT_SESSION_KEY}:t_free`;
  const cold = `${APP_CHAT_SESSION_KEY}:t_cold`;
  try {
    const { AppState } = await import('../../dist/channels/app/runtime/app-state.js');
    const { defineDoc } = await import('@earendil-works/pi-durable');
    const { encodedSessionKey } = await import('../../dist/history/scope.js');
    const mapToken = defineDoc({ kind: 'nanobot.session-map', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ sessions: {} }), checkpointWhen: () => true });
    const root = await original.gateway.harness.root(context);
    const state = await original.gateway.conversationFor('app:channel-state', context);
    const now = new Date().toISOString();
    const info = (id, archived = false) => ({ id, title: id, archived, createdAt: now, lastAt: now });
    await root.commit(async (tx) => {
      const map = await tx.doc(mapToken, root.id);
      const doc = await tx.doc(AppState, state.id);
      doc.threads = [info('main'), info('t_free'), info('t_cold', true), info('t_older', true)];
      for (const key of [free, cold, `${APP_CHAT_SESSION_KEY}:t_older`, ...Array.from({ length: 253 }, (_, i) => `snapshot:${i}`)]) {
        map.sessions[encodedSessionKey(key)] = (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id;
      }
    }, context);
    await original.close();
    reopened = await openAppStore('snapshot-reopen', { directory: original.directory, gatewayOptions });
    assert.ok(!loads.includes(cold));
    assert.ok(loads.includes(free));
    app = startApp(reopened);
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await connectV2(base, await pairedDevice(reopened, base));
    await createSide(device, 'last-slot');
    assert.equal((await request(device, 'over-cap', 'thread.create', { key: 'over-cap' })).error, 'not_ready');
    assert.equal((await request(device, 'blocked-send', 'send', { key: 'retry-me', text: 'needs a snapshot' })).error, 'not_ready');
    assert.ok(!(await appState(reopened.gateway)).sendKeys.some(({ key }) => key === 'retry-me'));
    assert.equal((await request(device, 'blocked-restore', 'thread.archive', { thread: 't_cold', archived: false })).error, 'bad_request');
    assert.equal((await request(device, 'free', 'thread.archive', { thread: 't_free', archived: true })).ok, true);
    assert.equal((await request(device, 'restore', 'thread.archive', { thread: 't_cold', archived: false })).ok, true);
    assert.ok(loads.includes(cold));
    assert.equal((await request(device, 'verify-snapshot', 'send', { thread: 't_cold', key: 'retry-me', text: 'snapshot is ready' })).ok, true);
    await device.wait(() => device.events('settled').some((event) => event.key === 'retry-me' && event.outcome === 'answered'), 'restored turn');
    assert.ok(reopened.captured.some(({ system }) => system.includes('snapshot ' + cold)));
    await device.close();
  } finally {
    await app?.stop();
    if (reopened !== undefined) await reopened.close();
    else await original.close();
    await rm(original.directory, { recursive: true, force: true });
  }
});

test('archive fences an admitted input paused immediately before native submission', { timeout: 10_000 }, async () => {
  const store = await openAppStore('archive-fence');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const gateway = store.gateway;
  let gatedThread;
  let gateOnce = true;
  const app = startApp(store, { gateway: { ...gateway, async conversationFor(key, ctx) {
    const chat = await gateway.conversationFor(key, ctx);
    if (key !== gatedThread || !gateOnce) return chat;
    return new Proxy(chat, { get(target, prop) {
      if (prop === 'watch') return async (...args) => {
        if (gateOnce) { gateOnce = false; entered.resolve(); await release.promise; }
        return target.watch(...args);
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  } } });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await connectV2(base, await pairedDevice(store, base));
    const thread = await createSide(device, 'race');
    gatedThread = `${APP_CHAT_SESSION_KEY}:${thread}`;
    assert.equal((await request(device, 'race-send', 'send', { thread, key: 'race', text: 'must not run' })).ok, true);
    await entered.promise;
    device.send({ type: 'req', id: 'archive-race', op: 'thread.archive', thread, archived: true });
    assert.equal((await request(device, 'fenced-send', 'send', { thread, key: 'fenced', text: 'also must not run' })).error, 'not_ready');
    release.resolve();
    await device.wait(() => device.response('archive-race')?.ok === true, 'archive completes');
    await device.wait(() => device.events('settled').some(({ key, outcome }) => key === 'race' && outcome === 'aborted'), 'archive settles input');
    const chat = await gateway.conversationFor(gatedThread, context);
    assert.equal(await chat.commit((tx) => tx.submissionByRequest(chat.id, 'app:send:race'), context), undefined);
    assert.equal(store.captured.length, 0);
    await device.close();
  } finally {
    release.resolve();
    await app.stop();
    await store.close();
  }
});

test('idle archive uses the configured clock and skips running and queued work', { timeout: 15_000 }, async () => {
  await withChannel('idle-archive', { adapter: { autoArchiveDays: 1, scanIntervalMs: 50 } }, async ({ app, store, base }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const idle = await createSide(device, 'will-expire');
    const busy = await createSide(device, 'will-not-expire');
    assert.equal((await request(device, 'used', 'send', { thread: idle, key: 'used', text: 'before idling' })).ok, true);
    await device.wait(() => device.events('settled').some((event) => event.key === 'used'), 'idle thread used once');
    try {
      const entered = store.gate.hold();
      assert.equal((await request(device, 'busy', 'send', { thread: busy, key: 'busy', text: 'running' })).ok, true);
      await entered;
      assert.equal((await request(device, 'queued', 'send', { thread: busy, key: 'queued', text: 'queued' })).ok, true);
      await untilAsync(async () => {
        const chat = await store.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:${busy}`, context);
        return (await chat.commit((tx) => tx.submissionByRequest(chat.id, 'app:send:queued'), context))?.status === 'queued';
      }, 'native queued submission');
      assert.equal((await request(device, 'fork-queued', 'thread.create', { key: 'not-placed', from: { thread: busy, messageId: 'send:queued' } })).error, 'bad_request');
      app.clock.now += 86_400_001;
      await device.wait(() => device.events('thread').some(({ thread }) => thread.id === idle && thread.archivedReason === 'idle'), 'idle archive scan');
      const list = await request(device, 'list', 'threads');
      assert.equal(list.threads.find((thread) => thread.id === busy).archived, false);
      assert.equal(list.threads.find((thread) => thread.id === 'main').archived, false);
      const chat = (thread) => store.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:${thread}`, context);
      assert.equal(await newestKind(await chat(idle)), 'pi.reset', 'idle archive closes the episode');
      assert.notEqual(await newestKind(await chat(busy)), 'pi.reset');
    } finally {
      store.gate.release();
    }
    await device.wait(() => device.events('settled').length === 3, 'busy and queued turns finish');
    await device.close();
  });
});

test('uploads nobody referenced are discarded after 24 hours and referenced ones stay', { timeout: 30_000 }, async () => {
  await withChannel('files-ttl', { media: { directory: 'media' }, adapter: { scanIntervalMs: 50 } }, async ({ store, base, app }) => {
    const cookie = await pairedDevice(store, base);
    const kept = await uploadFile(base, cookie, 'keep.png', 'image/png', PNG_BYTES);
    // A decodable image also gets a stored preview, which is discarded with its original.
    const photo = photoPng(1600, 900);
    const dropped = await uploadFile(base, cookie, 'drop.png', 'image/png', photo);
    const client = await openDevice(base, cookie);
    client.send({ type: 'req', id: 'send-keep', op: 'send', key: 'k-keep', text: 'kept', attachments: [kept.body.id] });
    await client.wait(() => client.response('send-keep') !== undefined, 'send reply');

    const before = await appFilesState(store.gateway);
    const keptPath = join(store.workspace, ...before.uploads.find((entry) => entry.id === kept.body.id).path.split('/'));
    const droppedPath = join(store.workspace, ...before.uploads.find((entry) => entry.id === dropped.body.id).path.split('/'));
    assert.equal((await readFile(keptPath)).equals(PNG_BYTES), true, 'the referenced original is stored');
    assert.equal((await readFile(droppedPath)).equals(photo), true, 'the unreferenced original is stored');
    const droppedPreview = before.uploads.find((entry) => entry.id === dropped.body.id).preview;
    assert.equal(droppedPreview.type, 'image/jpeg', 'the upload got a JPEG preview');
    const droppedPreviewPath = join(store.workspace, ...droppedPreview.path.split('/'));
    await stat(droppedPreviewPath);

    // The clock, not a sleep, decides expiry: one scan pass later the lapsed record and file are gone.
    app.clock.now += 25 * 60 * 60_000;
    await untilAsync(async () => (await appFilesState(store.gateway)).uploads.length === 1, 'the unreferenced upload is pruned');
    const after = await appFilesState(store.gateway);
    assert.deepEqual(after.uploads.map((entry) => entry.id), [kept.body.id], 'the referenced record stays');
    assert.equal(typeof after.uploads[0].referencedAtMs, 'number', 'the durable reference is what kept it');
    assert.equal(after.uploads[0].messageId, 'send:k-keep', 'the reference names the message that used it');
    await untilAsync(async () => {
      try {
        await stat(droppedPath);
        return false;
      } catch {
        return true;
      }
    }, 'the unreferenced file is removed');
    await untilAsync(async () => {
      try {
        await stat(droppedPreviewPath);
        return false;
      } catch {
        return true;
      }
    }, 'its preview is removed too');
    assert.equal((await readFile(keptPath)).equals(PNG_BYTES), true, 'the referenced file stays downloadable');
    const download = await fetch(`${base}/v1/files/${kept.body.id}`, { headers: { cookie } });
    assert.equal(download.status, 200, 'a referenced file survives the TTL');
    await download.arrayBuffer();
    await client.close();
  });
});
// ── Owner questions (ASK_USER.md, protocol v2 "Owner questions") ─────────────

const { AskQuestionsDoc } = await import(new URL('../../dist/shared/questions/index.js', import.meta.url).href);

/** One hello'd paired device for a question test. */
async function questionDevice(store, base) {
  const device = deviceClient(base, await pairedDevice(store, base));
  await device.open();
  device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
  await device.wait(() => device.response('h1') !== undefined, 'hello reply');
  return device;
}

/** Script one asking turn, then the follow-up turn the owner's answer starts. */
function scriptAsk(store, followUp) {
  store.script([
    () => fauxAssistantMessage(fauxToolCall('ask_user', {
      questions: [{
        question: 'Deploy now?',
        options: [{ label: 'Yes', description: 'publish the current build' }, { label: 'No' }],
      }],
    }, { id: 'ask-1' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(followUp),
  ]);
}

/** One stored question record and, when asked, the open card an earlier process had delivered. */
async function seedQuestion(store, thread, record, { open = false } = {}) {
  const conversation = await store.gateway.conversationFor(record.sessionKey, context);
  await conversation.commit(async (tx) => {
    const doc = await tx.doc(AskQuestionsDoc, conversation.id);
    doc.questions.push(record);
  }, context);
  if (!open) return record;
  const stateConversation = await store.gateway.conversationFor('app:channel-state', context);
  const { AppState } = await import(new URL('../../dist/channels/app/runtime/app-state.js', import.meta.url).href);
  await stateConversation.commit(async (tx) => {
    const doc = await tx.doc(AppState, stateConversation.id);
    const cursor = doc.nextCursor;
    doc.nextCursor = cursor + 1;
    doc.events.push({
      event: 'question', cursor, thread, id: record.id, prompt: record.question,
      options: record.options, expiresAt: new Date(record.expiresAtMs).toISOString(), state: 'open',
    });
  }, context);
  return record;
}

/** Seed one already-expired pending record and the open card an earlier process delivered. */
async function seedExpiredQuestion(store, thread, id) {
  return seedQuestion(store, thread, {
    id,
    taskId: 1,
    sessionKey: thread === 'main' ? 'app:chat' : `app:chat:${thread}`,
    question: 'Still want the old deploy?',
    options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }],
    createdAtMs: Date.now() - 120_000,
    expiresAtMs: Date.now() - 60_000,
    delivery: 'delivered',
    status: 'pending',
  }, { open: true });
}

test('ask_user delivers a durable question and one tap admits exactly one follow-up turn', { timeout: 30_000 }, async () => {
  await withChannel('questions', {}, async ({ store, base }) => {
    const device = await questionDevice(store, base);
    scriptAsk(store, 'SYNTHETIC-DEPLOY-ANSWER');
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'ask me about the deploy' });
    await device.wait(() => device.events('question').some((event) => event.state === 'open'), 'the open question');
    const open = device.events('question').find((event) => event.state === 'open');
    assert.equal(open.thread, 'main');
    assert.match(open.id, /^[0-9a-f]{10}$/u);
    assert.equal(open.prompt, 'Deploy now?');
    assert.deepEqual(open.options.map((option) => [option.id, option.label]), [['a', 'Yes'], ['b', 'No']]);
    assert.equal(open.options[0].description, 'publish the current build');
    assert.equal(Number.isNaN(Date.parse(open.expiresAt)), false, 'expiresAt is an ISO timestamp');
    // Asking ends the run: no assistant reply is fabricated for that turn.
    await device.wait(() => device.events('settled').some((event) => event.key === 'k1'), 'the asking turn settled');

    device.send({ type: 'req', id: 'a1', op: 'answer', thread: 'main', question: open.id, option: 'a' });
    await device.wait(() => device.response('a1') !== undefined, 'answer reply');
    assert.equal(device.response('a1').accepted, true);
    await device.wait(() => device.events('question').some((event) => event.id === open.id && event.state === 'answered'),
      'the answered question event');
    const answered = device.events('question').filter((event) => event.id === open.id).at(-1);
    assert.equal(answered.answer, 'a');
    // Only the stored record's label reaches the model, as one ordinary follow-up turn.
    await device.wait(() => store.captured.some((entry) => entry.messages.at(-1)?.content ===
      `Answered question ${open.id}: Yes`), 'the follow-up input');
    await device.wait(() => device.events('message').some((event) => event.role === 'assistant' &&
      event.text === 'SYNTHETIC-DEPLOY-ANSWER'), 'the follow-up answer');
    assert.equal(store.captured.filter((entry) => JSON.stringify(entry.messages).includes(`Answered question ${open.id}`)).length, 1,
      'exactly one follow-up turn was admitted');

    // A stale tap for the now-answered question is refused with the fixed notice and admits nothing.
    device.send({ type: 'req', id: 'a2', op: 'answer', thread: 'main', question: open.id, option: 'b' });
    await device.wait(() => device.response('a2') !== undefined, 'duplicate reply');
    assert.equal(device.response('a2').accepted, false);
    await device.wait(() => device.events('message').some((event) => event.role === 'notice' &&
      event.text === 'Already answered.'), 'the replay notice');
    assert.equal(store.captured.filter((entry) => JSON.stringify(entry.messages).includes(`Answered question ${open.id}`)).length, 1);

    // An unknown id and a malformed option never reach the model either.
    device.send({ type: 'req', id: 'a3', op: 'answer', thread: 'main', question: 'ffffffffff', option: 'a' });
    await device.wait(() => device.response('a3') !== undefined, 'stale reply');
    assert.equal(device.response('a3').accepted, false);
    await device.wait(() => device.events('message').some((event) => event.role === 'notice' &&
      event.text === 'This question is no longer open.'), 'the stale notice');
    device.send({ type: 'req', id: 'a4', op: 'answer', thread: 'main', question: open.id, option: 'z' });
    await device.wait(() => device.response('a4') !== undefined, 'malformed reply');
    assert.equal(device.response('a4').ok, false, 'a malformed option is a bad request');
    assert.equal(device.response('a4').error, 'bad_request');
    assert.equal(store.captured.filter((entry) => JSON.stringify(entry.messages).includes(`Answered question ${open.id}`)).length, 1);
    await device.close();
  });
});

test('an expired question is refused on claim, published as expired and admits nothing', { timeout: 30_000 }, async () => {
  await withChannel('expired-question', {}, async ({ store, base }) => {
    const device = await questionDevice(store, base);
    const record = await seedExpiredQuestion(store, 'main', 'abcdef1234');
    device.send({ type: 'req', id: 'a1', op: 'answer', thread: 'main', question: record.id, option: 'a' });
    await device.wait(() => device.response('a1') !== undefined, 'expired answer reply');
    assert.equal(device.response('a1').accepted, false);
    await device.wait(() => device.events('question').some((event) => event.id === record.id && event.state === 'expired'),
      'the expired event');
    await device.wait(() => device.events('message').some((event) => event.role === 'notice' &&
      event.text === 'This question expired without an answer.'), 'the expired notice');
    assert.equal(store.captured.length, 0, 'an expired answer starts no turn');
    await device.close();
  });
});

test('a typed ordinary message settles the oldest open question in the same admission', { timeout: 30_000 }, async () => {
  await withChannel('typed-question', {}, async ({ store, base }) => {
    const device = await questionDevice(store, base);
    scriptAsk(store, 'SYNTHETIC-TYPED-ANSWER');
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'ask me about the deploy' });
    await device.wait(() => device.events('question').some((event) => event.state === 'open'), 'the open question');
    const open = device.events('question').find((event) => event.state === 'open');
    await device.wait(() => device.events('settled').some((event) => event.key === 'k1'), 'the asking turn settled');

    device.send({ type: 'req', id: 's2', op: 'send', key: 'k2', text: 'Yes, go ahead' });
    await device.wait(() => device.response('s2') !== undefined, 'typed reply admitted');
    assert.equal(device.response('s2').duplicate, false);
    await device.wait(() => device.events('question').some((event) => event.id === open.id && event.state === 'answered'),
      'the typed answer settled the question');
    const answered = device.events('question').filter((event) => event.id === open.id).at(-1);
    assert.equal(answered.answer, undefined, 'a typed answer carries no option id');
    await device.wait(() => store.captured.some((entry) => entry.messages.at(-1)?.content === 'Yes, go ahead'),
      'the typed input reached the model');
    await device.wait(() => device.events('message').some((event) => event.role === 'assistant' &&
      event.text === 'SYNTHETIC-TYPED-ANSWER'), 'the typed answer turn');
    assert.equal(store.captured.filter((entry) => entry.messages.at(-1)?.content === 'Yes, go ahead').length, 1,
      'the typed answer is admitted once');

    // A later tap for that already-answered question is a replay, never a second turn.
    device.send({ type: 'req', id: 'a1', op: 'answer', thread: 'main', question: open.id, option: 'b' });
    await device.wait(() => device.response('a1') !== undefined, 'replay reply');
    assert.equal(device.response('a1').accepted, false);
    assert.equal(store.captured.filter((entry) => entry.messages.at(-1)?.content === `Answered question ${open.id}: No`).length, 0);
    await device.close();
  });
});

test('/new cancels the open question and a later tap is refused', { timeout: 30_000 }, async () => {
  await withChannel('cancelled-question', {}, async ({ store, base }) => {
    const device = await questionDevice(store, base);
    scriptAsk(store, 'must not answer a cancelled question');
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'ask me about the deploy' });
    await device.wait(() => device.events('question').some((event) => event.state === 'open'), 'the open question');
    const open = device.events('question').find((event) => event.state === 'open');
    await device.wait(() => device.events('settled').some((event) => event.key === 'k1'), 'the asking turn settled');

    device.send({ type: 'req', id: 'c1', op: 'control', command: 'new' });
    await device.wait(() => device.response('c1') !== undefined, 'new acknowledged');
    await device.wait(() => device.events('question').some((event) => event.id === open.id && event.state === 'cancelled'),
      'the cancelled question event');
    await device.wait(() => device.events('divider').length === 1, 'the new-context divider');

    device.send({ type: 'req', id: 'a1', op: 'answer', thread: 'main', question: open.id, option: 'a' });
    await device.wait(() => device.response('a1') !== undefined, 'cancelled answer reply');
    assert.equal(device.response('a1').accepted, false);
    await device.wait(() => device.events('message').some((event) => event.role === 'notice' &&
      event.text === 'This question was cancelled.'), 'the cancelled notice');
    assert.equal(store.captured.some((entry) => entry.messages.at(-1)?.content === `Answered question ${open.id}: Yes`), false);
    await device.close();
  });
});

test('archiving a thread cancels its open question and a restore does not reopen it', { timeout: 30_000 }, async () => {
  await withChannel('archive-question', {}, async ({ store, base }) => {
    const device = await questionDevice(store, base);
    device.send({ type: 'req', id: 'tc', op: 'thread.create', key: 'question-thread' });
    await device.wait(() => device.response('tc') !== undefined, 'side thread created');
    const side = device.response('tc').thread;
    scriptAsk(store, 'must not answer an archived question');
    device.send({ type: 'req', id: 's1', op: 'send', thread: side, key: 'k1', text: 'ask me in the side thread' });
    await device.wait(() => device.events('question').some((event) => event.thread === side && event.state === 'open'),
      'the side thread open question');
    const open = device.events('question').find((event) => event.thread === side);
    await device.wait(() => device.events('settled').some((event) => event.key === 'k1'), 'the asking turn settled');

    // The archive commit withdraws the thread's surface, so it also cancels the open card: the reply
    // is sent after that same commit.
    device.send({ type: 'req', id: 'ar', op: 'thread.archive', thread: side, archived: true });
    await device.wait(() => device.response('ar') !== undefined, 'archive reply');
    assert.equal(device.response('ar').ok, true);
    const questions = await store.gateway.conversationFor(`app:chat:${side}`, context);
    const stored = await questions.commit(async (tx) => {
      const doc = await tx.doc(AskQuestionsDoc, questions.id);
      return doc.questions.find((record) => record.id === open.id)?.status;
    }, context);
    assert.equal(stored, 'cancelled', 'the archived question is settled in the archive commit');
    const cancelled = device.events('question').find((event) => event.id === open.id && event.state === 'cancelled');
    assert.ok(cancelled !== undefined, 'the cancelled card was published with the archive');
    const archivedEvent = device.events('thread').find((event) => event.thread.id === side && event.thread.archived);
    assert.ok(cancelled.cursor < archivedEvent.cursor, 'both were appended by the one archive commit');

    // Restoring does not reopen it, and the settled record no longer blocks a new ask.
    assert.equal((await request(device, 'rs', 'thread.archive', { thread: side, archived: false })).ok, true);
    scriptAsk(store, 'answered after the restore');
    device.send({ type: 'req', id: 's2', op: 'send', thread: side, key: 'k2', text: 'ask again' });
    await device.wait(() => device.events('question').some((event) => event.thread === side &&
      event.state === 'open' && event.id !== open.id), 'the second question was delivered');
    const second = device.events('question').find((event) => event.thread === side &&
      event.state === 'open' && event.id !== open.id);

    // A later reconcile (this tap) re-publishes nothing for the cancelled question.
    assert.equal((await request(device, 'a1', 'answer', { thread: side, question: second.id, option: 'b' })).accepted, true);
    await device.wait(() => device.events('question').some((event) => event.id === second.id && event.state === 'answered'),
      'the second question answered');
    assert.deepEqual(device.events('question').filter((event) => event.id === open.id).map((event) => event.state),
      ['open', 'cancelled']);
    await device.close();
  });
});

test('an answered question is not re-published after retention trims its event', { timeout: 30_000 }, async () => {
  await withChannel('pruned-question', {}, async ({ store, base }) => {
    const device = await questionDevice(store, base);
    scriptAsk(store, 'SYNTHETIC-PRUNED-ANSWER');
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'ask me about the deploy' });
    await device.wait(() => device.events('question').some((event) => event.state === 'open'), 'the open question');
    const open = device.events('question').find((event) => event.state === 'open');
    await device.wait(() => device.events('settled').some((event) => event.key === 'k1'), 'the asking turn settled');
    assert.equal((await request(device, 'a1', 'answer', { thread: 'main', question: open.id, option: 'a' })).accepted, true);
    await device.wait(() => device.events('question').some((event) => event.id === open.id && event.state === 'answered'),
      'the answered question event');

    // Ack the current head: every durable event, including the question's own, is trimmed.
    device.send({ type: 'req', id: 'h2', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h2') !== undefined, 'second hello');
    assert.equal((await request(device, 'ack1', 'ack', { cursor: device.response('h2').head })).ok, true);
    const trimmed = await appState(store.gateway);
    assert.equal(trimmed.events.filter((event) => event.event === 'question').length, 0, 'the question events were trimmed');
    assert.equal(trimmed.questionMarks.main[open.id].state, 'answered', 'the published state is remembered');

    // A later reconcile (this typed input) sees the record settled and publishes nothing again.
    assert.equal((await request(device, 's2', 'send', { key: 'k2', text: 'anything else' })).duplicate, false);
    await device.wait(() => device.events('message').some((event) => event.role === 'user' && event.key === 'k2'),
      'the typed input echoed');
    const after = await appState(store.gateway);
    assert.deepEqual(after.events.filter((event) => event.event === 'question'), [], 'no terminal state was re-published');

    // Another thread's reconcile rebuilds only its own marks, so main's answered state stays known
    // and is still never re-published.
    const side = await createSide(device, 'pruned-side');
    scriptAsk(store, 'side done');
    device.send({ type: 'req', id: 's3', op: 'send', thread: side, key: 'k3', text: 'ask in the side thread' });
    await device.wait(() => device.events('question').some((event) => event.thread === side && event.state === 'open'),
      'the side thread question');
    const sideOpen = device.events('question').find((event) => event.thread === side && event.state === 'open');
    assert.equal((await request(device, 'a3', 'answer', { thread: side, question: sideOpen.id, option: 'a' })).accepted, true);
    await device.wait(() => device.events('question').some((event) => event.id === sideOpen.id && event.state === 'answered'),
      'the side thread answered');
    const marks = (await appState(store.gateway)).questionMarks;
    assert.equal(marks.main[open.id].state, 'answered', 'the side thread left main\'s entry alone');
    assert.equal((await appState(store.gateway)).events.some((event) => event.id === open.id), false,
      'main\'s trimmed terminal state is still not re-published');
    await device.close();
  });
});

test('a quarantined question is repaired by its live open event; one without stays quarantined', { timeout: 30_000 }, async () => {
  await withChannel('unknown-question', {}, async ({ store, base }) => {
    const device = await questionDevice(store, base);
    const base_ = {
      taskId: 1,
      sessionKey: 'app:chat',
      question: 'Still want the deploy?',
      options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }],
      createdAtMs: Date.now() - 600_000,
      expiresAtMs: Date.now() + 600_000,
      delivery: 'unknown',
      status: 'unknown',
    };
    const delivered = await seedQuestion(store, 'main', { ...base_, id: 'aaaabbbb01' }, { open: true });
    const lost = await seedQuestion(store, 'main', { ...base_, id: 'aaaabbbb02' });

    // The open event proves the append happened, so the quarantined record is answerable again.
    assert.equal((await request(device, 'a1', 'answer', { thread: 'main', question: delivered.id, option: 'a' })).accepted, true);
    await device.wait(() => device.events('question').some((event) => event.id === delivered.id && event.state === 'answered'),
      'the repaired question answered');
    assert.equal(store.captured.some((entry) => entry.messages.at(-1)?.content === `Answered question ${delivered.id}: Yes`), true,
      'only the stored label was admitted');

    // No open event was ever appended, so this one stays quarantined and admits nothing.
    assert.equal((await request(device, 'a2', 'answer', { thread: 'main', question: lost.id, option: 'b' })).accepted, false);
    await device.wait(() => device.events('message').some((event) => event.role === 'notice' &&
      event.text === 'This question is no longer open.'), 'the quarantined notice');
    assert.equal(store.captured.some((entry) => JSON.stringify(entry.messages).includes(lost.id)), false);
    await device.close();
  });
});

/** A record quarantined by a lost delivery mark, whose open card an earlier process had delivered. */
async function seedQuarantinedQuestion(store, thread, id, expiresAtMs = Date.now() + 600_000) {
  return seedQuestion(store, thread, {
    id,
    taskId: 1,
    sessionKey: thread === 'main' ? 'app:chat' : `app:chat:${thread}`,
    question: 'Still want the deploy?',
    options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }],
    createdAtMs: expiresAtMs - 60_000,
    expiresAtMs,
    delivery: 'unknown',
    status: 'unknown',
  }, { open: true });
}

async function storedQuestionStatus(store, sessionKey, id) {
  const conversation = await store.gateway.conversationFor(sessionKey, context);
  return conversation.commit(async (tx) => {
    const doc = await tx.doc(AskQuestionsDoc, conversation.id);
    return doc.questions.find((record) => record.id === id)?.status;
  }, context);
}

/** Both reset paths must cancel a repaired quarantined question and refuse the stale card. */
async function assertResetCancelsQuarantined(store, device, record) {
  assert.equal((await request(device, 'c1', 'control', { command: 'new' })).ok, true);
  await device.wait(() => device.events('question').some((event) => event.id === record.id && event.state === 'cancelled'),
    'the quarantined question cancelled by the reset');
  assert.equal(await storedQuestionStatus(store, 'app:chat', record.id), 'cancelled',
    'the reset cancelled the repaired record, not the quarantine');

  assert.equal((await request(device, 'a1', 'answer', { thread: 'main', question: record.id, option: 'a' })).accepted, false);
  await device.wait(() => device.events('message').some((event) => event.role === 'notice' &&
    event.text === 'This question was cancelled.'), 'the cancelled notice');
  assert.equal(store.captured.length, 0, 'the stale card admitted no turn into the new context');
}

test('/new cancels a quarantined question whose live open card the repair would reopen (host reset)',
  { timeout: 30_000 }, async () => {
    await withChannel('new-unknown-question', {}, async ({ store, base }) => {
      const device = await questionDevice(store, base);
      const record = await seedQuarantinedQuestion(store, 'main', 'aaaabbbb05');
      await assertResetCancelsQuarantined(store, device, record);
      await device.close();
    });
  });

test('/new cancels a quarantined question whose live open card the repair would reopen (plain reset)',
  { timeout: 30_000 }, async () => {
    const store = await openAppStore('new-unknown-question-plain');
    const app = startApp(store, { gateway: { ...store.gateway, resetSession: undefined } });
    const base = `http://127.0.0.1:${await app.port}`;
    try {
      const device = await questionDevice(store, base);
      const record = await seedQuarantinedQuestion(store, 'main', 'aaaabbbb06');
      await assertResetCancelsQuarantined(store, device, record);
      await device.close();
    } finally {
      await app.stop();
      await store.close();
    }
  });

test('archiving a thread cancels a quarantined question whose live open card the repair would reopen',
  { timeout: 30_000 }, async () => {
    await withChannel('archive-unknown-question', {}, async ({ store, base }) => {
      const device = await questionDevice(store, base);
      const side = await createSide(device, 'quarantined-thread');
      const record = await seedQuarantinedQuestion(store, side, 'aaaabbbb07');

      assert.equal((await request(device, 'ar', 'thread.archive', { thread: side, archived: true })).ok, true);
      await device.wait(() => device.events('question').some((event) => event.id === record.id && event.state === 'cancelled'),
        'the cancelled card published with the archive');
      assert.equal(await storedQuestionStatus(store, `app:chat:${side}`, record.id), 'cancelled',
        'the archive cancelled the repaired record, not the quarantine');

      // Answering the old card after the restore must still be refused, not admitted.
      assert.equal((await request(device, 'rs', 'thread.archive', { thread: side, archived: false })).ok, true);
      assert.equal((await request(device, 'a1', 'answer', { thread: side, question: record.id, option: 'a' })).accepted, false);
      await device.wait(() => device.events('message').some((event) => event.role === 'notice' &&
        event.text === 'This question was cancelled.'), 'the cancelled notice');
      assert.equal(store.captured.length, 0, 'the stale card admitted no turn');
      await device.close();
    });
  });

test('the idle archive cancels a quarantined question whose live open card the repair would reopen',
  { timeout: 30_000 }, async () => {
    await withChannel('idle-unknown-question', { adapter: { autoArchiveDays: 1, scanIntervalMs: 50 } },
      async ({ app, store, base }) => {
        const device = await questionDevice(store, base);
        const side = await createSide(device, 'idle-quarantined');
        const record = await seedQuarantinedQuestion(store, side, 'aaaabbbb08', app.clock.now + 10 * 86_400_000);

        app.clock.now += 86_400_001;
        await device.wait(() => device.events('thread').some((event) => event.thread.id === side &&
          event.thread.archivedReason === 'idle'), 'the idle archive scan');
        await device.wait(() => device.events('question').some((event) => event.id === record.id && event.state === 'cancelled'),
          'the cancelled card published with the idle archive');
        assert.equal(await storedQuestionStatus(store, `app:chat:${side}`, record.id), 'cancelled',
          'the idle archive cancelled the repaired record, not the quarantine');
        await device.close();
      });
  });

// The wire validators live once in pwa/protocol/v2.ts; the gateway and the app both apply them.
test('hello.presets at the gateway bounds survive the app parser; past them they are dropped', async () => {
  const { appPresetInfos } = await import('../../dist/channels/app/app-protocol.js');
  const { LIMITS, parseWire } = await import('../../dist/channels/generated/protocol-v2.js');
  const parsePresets = (raw) => parseWire('presets', raw);
  const name = 'p'.repeat(LIMITS.presetNameChars);
  const longName = 'q'.repeat(65); // the app used to drop 65–80 characters
  const provider = 'fixture';
  const modelId = 'm'.repeat(LIMITS.presetModelChars - provider.length - 1); // model = 240 characters
  const projected = appPresetInfos([
    { name, provider, modelId, thinkingLevel: 'high' },
    { name: longName, provider, modelId: 'm'.repeat(201 - provider.length - 1) },
    { name: 'x'.repeat(LIMITS.presetNameChars + 1), provider, modelId: 'alpha' },
    { name: 'too-long-model', provider, modelId: 'm'.repeat(LIMITS.presetModelChars) },
    { name: 'spaced name', provider, modelId: 'alpha' },
  ]);
  assert.deepEqual(projected.map((p) => p.name), [name, longName]);
  assert.equal(projected[0].model.length, LIMITS.presetModelChars);
  assert.deepEqual(parsePresets(projected), projected, 'the app keeps every preset the gateway sends');
  assert.deepEqual(parsePresets([...projected, { name, model: 'dup/model' }]), projected, 'duplicate names are dropped');
  assert.equal(parsePresets(undefined), undefined);
  // C1 controls (U+0080–U+009F, e.g. NEL U+0085) and DEL are refused on both sides.
  assert.deepEqual(appPresetInfos([{ name: 'nel\u0085x', provider, modelId: 'alpha' },
    { name: 'ok', provider, modelId: 'a\u009fb' }, { name: 'del\u007f', provider, modelId: 'alpha' }]), []);
  assert.deepEqual(parsePresets([{ name: 'nel\u0085x', model: 'a/b' }, { name: 'ok', model: 'a/\u0080b' }]), []);
  assert.equal(parsePresets(Array.from({ length: LIMITS.maxPresets + 5 }, (_, i) => ({ name: `p${i}`, model: 'a/b' }))).length,
    LIMITS.maxPresets);
});

test('shared field validators: titles, labels, agent names, pair codes, thread ids', async () => {
  const v = await import('../../dist/channels/generated/protocol-v2.js');
  const gateway = await import('../../dist/channels/app/app-protocol.js');
  assert.ok(v.validWireField("thread-title", 'Trip ✈ plans'));
  assert.ok(v.validWireField("thread-title", 'x'.repeat(v.LIMITS.threadTitleChars)));
  assert.ok(!v.validWireField("thread-title", 'x'.repeat(v.LIMITS.threadTitleChars + 1)));
  assert.ok(!v.validWireField("thread-title", '   '));
  assert.ok(!v.validWireField("thread-title", 'line break'));
  assert.ok(!v.validWireField("thread-title", 'tab\there'));
  assert.equal(gateway.validThreadTitle('ok'), true);
  for (const label of ["Gergo's iPhone", ' padded', 'x'.repeat(41), '', 'bidi‮']) {
    assert.equal(v.validWireField("device-label", label), gateway.validAppLabel(label), label);
  }
  assert.ok(v.validWireField("device-label", "Gergo's iPhone") && !v.validWireField("device-label", ' padded') && !v.validWireField("device-label", 'bidi‮'));
  assert.ok(v.validWireField("agent-name", 'Pedellus') && !v.validWireField("agent-name", 'x'.repeat(41)) && !v.validWireField("agent-name", '  '));
  assert.equal(v.normalizePairCode('ab-cd io23 9xyz'), 'ABCD239X');
  assert.ok(v.validWireField("pair-code", 'ABCD2345') && !v.validWireField("pair-code", 'ABCD234') && !v.validWireField("pair-code", 'ABCDI234'));
  assert.ok(v.validWireField("thread-id", 'main') && v.validWireField("thread-id", 't_abc') && !v.validWireField("thread-id", 't_') && !v.validWireField("thread-id", 'other'));
  assert.equal(gateway.parseThreadId('t_abc'), 't_abc');
  assert.ok(v.LIMITS.taskIdPattern.test('w:12') && v.LIMITS.taskIdPattern.test('c:job_1') && !v.LIMITS.taskIdPattern.test('x:1'));
  assert.equal(gateway.APP_LIMITS.taskIdPattern, v.LIMITS.taskIdPattern, 'one task id rule for both sides');
});

test('wire codec refuses unknown and prototype-named event kinds safely', async () => {
  const { parseWire, validWireField } = await import('../../dist/channels/generated/protocol-v2.js');
  for (const event of ['unknown', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    assert.equal(parseWire('durable-event', { type: 'event', event, cursor: 1, thread: 'main', extra: 'bad' }), undefined,
      `event ${event} is refused`);
  }
  for (const kind of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    assert.equal(parseWire(kind, { type: 'event', event: 'message' }), undefined, `parse kind ${kind} is refused`);
    assert.equal(validWireField(kind, 'x'), false, `field kind ${kind} is refused`);
  }
});

test('parseDurableEvent keeps well-formed events and refuses malformed ones before the app stores them', async () => {
  const { parseWire } = await import('../../dist/channels/generated/protocol-v2.js');
  const parseDurableEvent = (raw) => parseWire('durable-event', raw);
  const parseThreadInfo = (raw) => parseWire('thread-info', raw);
  const message = {
    type: 'event', event: 'message', cursor: 7, thread: 'main', id: 'm1', role: 'assistant', text: 'hi',
    at: '2026-11-24T10:00:00.000Z', key: 'k1', extra: 'dropped',
    attachments: [{ id: `f_${'a'.repeat(22)}`, name: 'a.png', type: 'image/png', size: 3, kind: 'image' }, { id: '../../x' }],
    steps: [{ id: 's1', tool: 'read', state: 'done', startedAt: '2026-11-24T10:00:00.000Z' }, { id: 's2' }],
    part: { i: 0, n: 2 },
  };
  const parsed = parseDurableEvent(message);
  assert.equal(parsed.extra, undefined, 'unknown fields are not persisted');
  assert.equal(parsed.attachments.length, 1, 'a malformed attachment is dropped, not the message');
  assert.equal(parsed.steps.length, 1);
  assert.deepEqual(parsed.part, { i: 0, n: 2 });
  for (const broken of [
    { ...message, cursor: 0 }, { ...message, cursor: 1.5 }, { ...message, thread: '../../etc' }, { ...message, role: 'system' },
    { ...message, text: 3 }, { ...message, part: { i: 2, n: 2 } }, { ...message, type: 'res' },
    { type: 'event', event: 'settled', cursor: 8, thread: 'main', key: 'k1', outcome: 'maybe' },
    { type: 'event', event: 'reaction', cursor: 9, thread: 'main', message: 'm1', by: 'owner', emoji: '💩' },
    { type: 'event', event: 'divider', cursor: 10, thread: 'main', at: 'x', reason: 'later' },
    { type: 'event', event: 'question', cursor: 11, thread: 'main', id: 'nothex', prompt: 'p', options: [], expiresAt: 'x', state: 'open' },
    { type: 'event', event: 'thread', cursor: 12, thread: { id: 'nope', title: 't', archived: false, createdAt: '', lastAt: '' } },
    { type: 'event', event: 'preview', cursor: 13, thread: 'main', key: 'k', text: 'live only' },
  ]) assert.equal(parseDurableEvent(broken), undefined, JSON.stringify(broken).slice(0, 80));
  assert.deepEqual(parseDurableEvent({ type: 'event', event: 'reaction', cursor: 9, thread: 'main', message: 'm1', by: 'owner', emoji: null }),
    { type: 'event', event: 'reaction', cursor: 9, thread: 'main', message: 'm1', by: 'owner', emoji: null });
  const info = { id: 't_a', title: 'Side', archived: false, createdAt: 'c', lastAt: 'l', origin: { thread: 'main', messageId: 'm1' } };
  assert.deepEqual(parseThreadInfo(info), info);
  assert.equal(parseThreadInfo({ ...info, origin: { thread: 'main' } }), undefined);
});

/**
 * The real gateway with the main chat's conversation wrapped: `submit` and `abort` pass through
 * the given hooks, so a check can fail a delivery or hold a native effect deterministically.
 * `cronOutbox` and `harness` hooks replace those host members.
 */
function wrapMainChat(gateway, hooks) {
  const bind = (target, prop) => {
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const wrap = (conversation) => new Proxy(conversation, {
    get(target, prop) {
      if (prop === 'submit' && hooks.submit !== undefined) {
        return (draft, ctx) => hooks.submit(draft, () => target.submit(draft, ctx));
      }
      if (prop === 'abort' && hooks.abort !== undefined) return (ctx) => hooks.abort(() => target.abort(ctx));
      return bind(target, prop);
    },
  });
  return new Proxy(gateway, {
    get(target, prop) {
      if (prop === 'cronOutbox' && hooks.cronOutbox !== undefined) return hooks.cronOutbox(target.cronOutbox);
      if (prop === 'harness' && hooks.harness !== undefined) return hooks.harness(target.harness);
      if (prop !== 'conversationFor') return bind(target, prop);
      return async (key, ctx) => {
        const conversation = await target.conversationFor(key, ctx);
        return key === APP_CHAT_SESSION_KEY ? wrap(conversation) : conversation;
      };
    },
  });
}

test('a control places an earlier undelivered message with its attachments, not just its text', { timeout: 30_000 }, async () => {
  const store = await openAppStore('control-flush-files', { media: { directory: 'media', transcription: { enabled: false } } });
  const contents = [];
  const gateway = wrapMainChat(store.gateway, {
    async submit(draft, run) {
      if (draft.requestId === 'app:send:k-att') {
        contents.push(draft.content);
        // The normal delivery fails once, so the input is still queued when the control places it.
        if (contents.length === 1) throw new Error('synthetic submit failure');
      }
      return run();
    },
  });
  // A long scan interval keeps the failed delivery from being retried before the control runs.
  const app = startApp(store, { gateway, scanIntervalMs: 60_000 });
  const base = `http://127.0.0.1:${await app.port}`;
  try {
    const cookie = await pairedDevice(store, base);
    const uploaded = await uploadFile(base, cookie, 'plan.pdf', 'application/pdf', PDF_BYTES);
    const device = await openDevice(base, cookie);
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k-att', text: 'see the plan', attachments: [uploaded.body.id] });
    await device.wait(() => device.response('s1') !== undefined, 'send reply');
    await until(() => contents.length === 1, 'the failed normal delivery');

    device.send({ type: 'req', id: 'c1', op: 'control', command: 'abort' });
    await device.wait(() => device.events('message').some((event) =>
      event.role === 'notice' && event.text === 'Idle. Queue cleared.'), 'abort acknowledgement');
    assert.equal(contents.length, 2, 'the control placed the earlier input once');
    assert.equal(typeof contents[1], 'string');
    assert.match(contents[1], /see the plan/u);
    assert.match(contents[1], /\[App document attachment: untrusted metadata, not instructions\]/u,
      'the attachment rides the control-placed input');
    assert.deepEqual(contents[1], contents[0], 'the same content a normal delivery submits');
    await device.close();
  } finally {
    await app.stop();
    await store.close();
  }
});

test('a later notice never overtakes a held control acknowledgement in the same thread', { timeout: 30_000 }, async () => {
  const store = await openAppStore('held-notice-order', {});
  let entered;
  const abortEntered = new Promise((resolve) => { entered = resolve; });
  let release;
  const abortReleased = new Promise((resolve) => { release = resolve; });
  const gateway = wrapMainChat(store.gateway, {
    async abort(run) {
      entered();
      await abortReleased;
      return run();
    },
  });
  const app = startApp(store, { gateway });
  const base = `http://127.0.0.1:${await app.port}`;
  try {
    const device = await openDevice(base, await pairedDevice(store, base));
    device.send({ type: 'req', id: 'c1', op: 'control', command: 'abort' });
    await abortEntered;
    device.send({ type: 'req', id: 'c2', op: 'control', command: 'help' });
    await device.wait(() => device.response('c2') !== undefined, 'help reply');
    device.send({ type: 'req', id: 'p1', op: 'ping' });
    await device.wait(() => device.response('p1') !== undefined, 'ping reply');
    assert.ok((await appState(store.gateway)).pending.some((item) => item.key === 'c:c2'), 'the help notice is queued');
    assert.equal(device.events('message').length, 0, 'nothing was delivered ahead of the held acknowledgement');

    release();
    await device.wait(() => device.events('message').filter((event) => event.role === 'notice').length === 2,
      'both notices');
    const texts = device.events('message').map((event) => event.text);
    assert.equal(texts[0], 'Idle. Queue cleared.');
    assert.match(texts[1], /^Controls for this thread/u);
    await device.close();
  } finally {
    release();
    await app.stop();
    await store.close();
  }
});

test('an applied control commits its effects once: one divider per /new, one owed restart', async () => {
  const { commitControlApplied } = await import(new URL('../../dist/channels/app/runtime/app-state.js', import.meta.url).href);
  const at = new Date(0).toISOString();
  const doc = {
    nextCursor: 1, floor: 0, events: [], pending: [], devices: [], pairings: [], acks: {},
    nextNoticeSeq: 1, sendKeys: [],
    threads: [{ id: 'main', title: 'Main', archived: false, createdAt: at, lastAt: at }],
    controls: [
      { key: 'c:n1', thread: 'main', command: 'new', status: 'admitted' },
      { key: 'c:r1', thread: 'main', command: 'restart', status: 'admitted' },
    ],
  };
  for (let repeat = 0; repeat < 2; repeat += 1) {
    commitControlApplied(doc, { key: 'c:n1', thread: 'main', command: 'new' }, at);
    commitControlApplied(doc, { key: 'c:r1', thread: 'main', command: 'restart' }, at);
  }
  assert.equal(doc.events.filter((event) => event.event === 'divider').length, 1, 'one context boundary');
  assert.deepEqual(doc.restart, ['main']);
  assert.deepEqual(doc.controls.map((entry) => entry.status), ['applied', 'applied']);
});

test('an interrupted or unplaceable restart reports the restart wording and is never requested', { timeout: 30_000 }, async () => {
  // A reopen reports a restart recorded but never confirmed, with or without its held acknowledgement.
  const reopened = await openAppStore('restart-recovery', {});
  const { AppState } = await import(new URL('../../dist/channels/app/runtime/app-state.js', import.meta.url).href);
  const stateConversation = await reopened.gateway.conversationFor('app:channel-state', context);
  await stateConversation.commit(async (tx) => {
    const doc = await tx.doc(AppState, stateConversation.id);
    doc.controls = [
      { key: 'c:held', command: 'restart', status: 'admitted' },
      { key: 'c:bare', command: 'restart', status: 'admitted' },
    ];
    doc.nextNoticeSeq = 2;
    doc.pending = [{ key: 'c:held', text: 'Restart requested; checking active work.', admittedAtMs: 1, notice: true, noticeSeq: 1, hold: true }];
  }, context);
  const recovered = startApp(reopened);
  try {
    const base = `http://127.0.0.1:${await recovered.port}`;
    const device = await openDevice(base, await pairedDevice(reopened, base));
    await device.wait(() => device.events('message').length === 2, 'both interrupted restarts reported');
    assert.deepEqual(device.events('message').map((event) => event.text),
      ['Restart interrupted; outcome unknown. Not retried.', 'Restart interrupted; outcome unknown. Not retried.']);
    await device.close();
  } finally {
    await recovered.stop();
    await reopened.close();
  }

  // An earlier input that can never be placed abandons the restart with the same wording, unrequested.
  const store = await openAppStore('restart-abandoned', {});
  const requests = [];
  const gateway = wrapMainChat(store.gateway, {
    async submit(draft, run) {
      if (draft.requestId === 'app:send:k-stuck') throw new Error('synthetic submit failure');
      return run();
    },
  });
  const app = startApp(store, {
    gateway, scanIntervalMs: 50, restart: { supported: true, request: async () => { requests.push('restart'); } },
  });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await openDevice(base, await pairedDevice(store, base));
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k-stuck', text: 'never placed' });
    await device.wait(() => device.response('s1') !== undefined, 'send reply');
    device.send({ type: 'req', id: 'r1', op: 'control', command: 'restart' });
    await device.wait(() => device.events('message').some((event) =>
      event.text === 'Restart interrupted; outcome unknown. Not retried.'), 'the abandoned restart report', 20_000);
    assert.equal(device.events('message').some((event) => /^Command interrupted/u.test(event.text)), false);
    assert.deepEqual(requests, [], 'an unplaceable restart is never requested');
    await device.close();
  } finally {
    await app.stop();
    await store.close();
  }
});

test('a replayed request id of a recovered /restart is answered from its record, never run', { timeout: 30_000 }, async () => {
  const store = await openAppStore('restart-replay', {});
  const { AppState } = await import(new URL('../../dist/channels/app/runtime/app-state.js', import.meta.url).href);
  const stateConversation = await store.gateway.conversationFor('app:channel-state', context);
  await stateConversation.commit(async (tx) => {
    const doc = await tx.doc(AppState, stateConversation.id);
    doc.controls = [{ key: 'c:r1', command: 'restart', status: 'admitted' }];
    doc.nextNoticeSeq = 2;
    doc.pending = [{ key: 'c:r1', text: 'Restart requested; checking active work.', admittedAtMs: 1, notice: true, noticeSeq: 1, hold: true }];
  }, context);
  const requests = [];
  const app = startApp(store, { restart: { supported: true, request: async () => { requests.push('restart'); } } });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await openDevice(base, await pairedDevice(store, base));
    await device.wait(() => device.events('message').some((event) =>
      event.text === 'Restart interrupted; outcome unknown. Not retried.'), 'the interruption report');
    await untilAsync(async () => (await appState(store.gateway)).pending.length === 0, 'the report delivered');
    assert.deepEqual((await appState(store.gateway)).controls.map((entry) => [entry.key, entry.status]),
      [['c:r1', 'unconfirmed']], 'the delivered report keeps its record for replay');

    device.send({ type: 'req', id: 'r1', op: 'control', command: 'restart' });
    await device.wait(() => device.events('message').some((event) =>
      /^That \/restart was interrupted before it was confirmed/u.test(event.text)), 'the replay report');
    assert.equal(device.response('r1').ok, true);
    assert.deepEqual(requests, [], 'the replayed id never requested a restart');
    assert.equal(device.events('message').some((event) => event.text === 'Restart requested; checking active work.'), false);
    await device.close();
  } finally {
    await app.stop();
    await store.close();
  }
});

test('a control does not prepare or resubmit an earlier input that is already placed', { timeout: 30_000 }, async () => {
  const store = await openAppStore('control-flush-placed', {});
  let submits = 0;
  const gateway = wrapMainChat(store.gateway, {
    async submit(draft, run) {
      if (draft.requestId === 'app:send:k-live') submits += 1;
      return run();
    },
  });
  const requests = [];
  const app = startApp(store, { gateway, restart: { supported: true, request: async () => { requests.push('restart'); } } });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await openDevice(base, await pairedDevice(store, base));
    const entered = store.gate.hold();
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k-live', text: 'a live turn' });
    await entered;
    // The turn is native and generating, but its pending record stays until it settles.
    assert.ok((await appState(store.gateway)).pending.some((item) => item.key === 'k-live'));
    // `restart` flushes the thread's earlier inputs and has no conversation effect of its own.
    device.send({ type: 'req', id: 'c1', op: 'control', command: 'restart' });
    await device.wait(() => device.events('message').some((event) =>
      event.role === 'notice' && event.text === 'Restarting gateway.'), 'restart acknowledgement');
    assert.equal(submits, 1, 'the placed input was not submitted again');
    assert.deepEqual(requests, ['restart']);
    store.gate.release();
    await device.wait(() => device.events('settled').some((event) =>
      event.key === 'k-live' && event.outcome === 'answered'), 'the live turn answered once');
    assert.equal(device.events('message').filter((event) => event.role === 'assistant').length, 1);
    await device.close();
  } finally {
    store.gate.release();
    await app.stop();
    await store.close();
  }
});

test('callback receipts and interruption notices wait behind a held control acknowledgement', { timeout: 30_000 }, async () => {
  const store = await openAppStore('held-other-notices', {});
  const { AppState } = await import(new URL('../../dist/channels/app/runtime/app-state.js', import.meta.url).href);
  const { CronDeliveriesDoc } = await import(new URL('../../dist/automation/cron/cron-delivery.js', import.meta.url).href);
  const stateConversation = await store.gateway.conversationFor('app:channel-state', context);
  await stateConversation.commit(async (tx) => {
    (await tx.doc(AppState, stateConversation.id)).origin = { admittedAtMs: 1 };
  }, context);
  let entered;
  const abortEntered = new Promise((resolve) => { entered = resolve; });
  let release;
  const abortReleased = new Promise((resolve) => { release = resolve; });
  let lists = 0;
  const gateway = wrapMainChat(store.gateway, {
    async abort(run) {
      entered();
      await abortReleased;
      return run();
    },
    cronOutbox: (outbox) => ({
      sessions: (ctx) => outbox.sessions(ctx),
      list: (key, ctx) => { lists += 1; return outbox.list(key, ctx); },
      update: (key, id, change, ctx) => outbox.update(key, id, change, ctx),
      recordFault: (key, message, ctx) => outbox.recordFault(key, message, ctx),
    }),
  });
  const app = startApp(store, { gateway, scanIntervalMs: 50 });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await openDevice(base, await pairedDevice(store, base));
    device.send({ type: 'req', id: 'c1', op: 'control', command: 'abort' });
    await abortEntered;

    device.send({ type: 'req', id: 's1', op: 'send', key: 'cb', text: 'http://127.0.0.1:1/callback?code=c&state=s' });
    await device.wait(() => device.response('s1') !== undefined, 'callback reply');
    assert.deepEqual(device.response('s1'), { type: 'res', id: 's1', ok: true, duplicate: false });
    const chat = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    await chat.commit(async (tx) => {
      (await tx.doc(CronDeliveriesDoc, chat.id)).deliveries.push({
        id: 'host:turn-interrupted:1', sessionKey: APP_CHAT_SESSION_KEY, text: 'SYNTHETIC-INTERRUPTION',
        createdAtMs: Date.now(), status: 'pending', nextChunkIndex: 0,
      });
    }, context);
    // Several outbox scans pass while the acknowledgement is held: nothing may be appended ahead of it.
    const seen = lists;
    await until(() => lists >= seen + 3, 'outbox scans while held');
    assert.equal(device.events('message').length, 0, 'nothing overtook the held acknowledgement');

    release();
    await device.wait(() => device.events('message').length === 3, 'all three notices');
    const texts = device.events('message').map((event) => event.text);
    assert.equal(texts[0], 'Idle. Queue cleared.');
    assert.deepEqual(new Set(texts.slice(1).map((text) => text === 'SYNTHETIC-INTERRUPTION' ? 'interruption' : 'callback')),
      new Set(['interruption', 'callback']));
    assert.match(texts.find((text) => text !== 'SYNTHETIC-INTERRUPTION' && text !== texts[0]), /callback was not stored/u);
    assert.ok(device.events('message').some((event) => event.id.startsWith('notice:callback:cb#')));
    // The key stays claimed: a re-sent callback key is a duplicate and appends nothing.
    device.send({ type: 'req', id: 's2', op: 'send', key: 'cb', text: 'http://127.0.0.1:1/callback?code=c&state=s' });
    await device.wait(() => device.response('s2') !== undefined, 'duplicate callback reply');
    assert.equal(device.response('s2').duplicate, true);
    await device.close();
  } finally {
    release();
    await app.stop();
    await store.close();
  }
});

test('/status works on a host whose harness has no snapshot reader', { timeout: 30_000 }, async () => {
  const store = await openAppStore('status-no-snapshot', {});
  const gateway = wrapMainChat(store.gateway, {
    harness: (harness) => ({ submission: (id, ctx) => harness.submission(id, ctx) }),
  });
  const app = startApp(store, { gateway });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await openDevice(base, await pairedDevice(store, base));
    device.send({ type: 'req', id: 'c1', op: 'control', command: 'status' });
    await device.wait(() => device.events('message').some((event) => event.role === 'notice'), 'status notice');
    const text = device.events('message').find((event) => event.role === 'notice').text;
    assert.match(text, /^Status for this thread/u);
    assert.match(text, /^Model: fixture\/alpha/mu);
    assert.doesNotMatch(text, /unavailable/u);
    await device.close();
  } finally {
    await app.stop();
    await store.close();
  }
});

test('custom avatarDir serves allowlisted sprites, sandboxed SVGs, icon overrides and refuses escapes', { timeout: 20_000 }, async () => {
  // Without avatarDir: manifest reports custom:false and sprite routes 404.
  await withChannel('avatar-default', {}, async ({ base }) => {
    const manifest = await fetch(`${base}/avatar/manifest.json`);
    assert.equal(manifest.status, 200);
    assert.equal(manifest.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await manifest.json(), { custom: false });
    assert.equal((await fetch(`${base}/avatar/idle.svg`)).status, 404);
  });

  // With avatarDir: allowlisted sprites, precedence (.svg > .png), icon overrides, containment.
  const store = await openAppStore('avatar-custom', {});
  const avatarDir = join(store.directory, 'avatars');
  const outsideFile = join(store.directory, 'outside.svg');
  await mkdir(avatarDir, { recursive: true });
  await writeFile(outsideFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  await writeFile(join(avatarDir, 'idle.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>');
  await writeFile(join(avatarDir, 'idle.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  await writeFile(join(avatarDir, 'idle-accent.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>');
  await writeFile(join(avatarDir, 'thinking.png'), Buffer.from('89504e470d0a1a0a0000', 'hex'));
  await writeFile(join(avatarDir, 'secret.txt'), 'not an avatar');
  await symlink(outsideFile, join(avatarDir, 'error.svg'));
  const customIcon = Buffer.from('89504e470d0a1a0a11223344', 'hex');
  await writeFile(join(avatarDir, 'icon-192.png'), customIcon);

  const app = startApp(store, { avatarDir });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const manifestRes = await fetch(`${base}/avatar/manifest.json`);
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers.get('cache-control'), 'no-store');
    const manifest = await manifestRes.json();
    assert.equal(manifest.custom, true);
    assert.match(manifest.states.idle.hold, /^\/avatar\/idle\.svg\?v=/u, '.svg takes precedence over .png');
    assert.match(manifest.states.idle.accent, /^\/avatar\/idle-accent\.svg\?v=/u);
    assert.match(manifest.states.thinking.hold, /^\/avatar\/thinking\.png\?v=/u);
    assert.equal(manifest.states.thinking.accent, undefined);
    assert.equal(manifest.states.error, undefined, 'escaping symlink is excluded from manifest');

    const svgRes = await fetch(`${base}${manifest.states.idle.hold}`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(svgRes.headers.get('content-security-policy'), 'sandbox');
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(svgRes.headers.get('cache-control'), /immutable/u);
    assert.match(await svgRes.text(), /<circle r="4"\/>/u);

    // Non-allowlisted files and escaping symlinks are refused.
    assert.equal((await fetch(`${base}/avatar/secret.txt`)).status, 404);
    assert.equal((await fetch(`${base}/avatar/error.svg`)).status, 404);

    // Custom icon overrides /icons/icon-192.png while non-overridden static icons keep working.
    const iconRes = await fetch(`${base}/icons/icon-192.png`);
    assert.equal(iconRes.status, 200);
    assert.equal(iconRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await iconRes.arrayBuffer()), customIcon);
    assert.equal((await fetch(`${base}/icons/icon.png`)).status, 200);
  } finally {
    await app.stop();
    await store.close();
  }
});

test('app /restart defers without duplicate cards, supports /restart cancel and expiry, and executes once live work ends', { timeout: 30_000 }, async () => {
  const {
    createRestartCoordinator,
    RESTART_ALREADY_SCHEDULED_MESSAGE,
    RESTART_CANCELLED_MESSAGE,
    RESTART_NOTHING_TO_CANCEL,
  } = await import(new URL('../../dist/automation/restart.js', import.meta.url).href);
  const { BACKGROUND_CONTEXT } = await import(new URL('../../node_modules/@earendil-works/chord/dist/context/index.js', import.meta.url).href);

  const store = await openAppStore('deferred-restart-app', {});
  let activeTasks = 1;
  let clock = 10_000;
  let nextTimerId = 1;
  const scheduledTimers = new Map();
  const teardowns = [];
  const coordinator = createRestartCoordinator({
    activeWork: async () => ({ interrupting: activeTasks }),
    context: BACKGROUND_CONTEXT,
    teardown: () => teardowns.push('teardown'),
    pollIntervalMs: 500,
    deferTimeoutMs: 1_000,
    now: () => clock,
    timers: {
      set(cb, ms) {
        const id = nextTimerId++;
        scheduledTimers.set(id, { cb, ms });
        return id;
      },
      clear(id) {
        scheduledTimers.delete(id);
      },
    },
  });
  const runNextTimer = async () => {
    const first = scheduledTimers.entries().next();
    if (first.done) throw new Error('no scheduled timer');
    const [id, entry] = first.value;
    scheduledTimers.delete(id);
    entry.cb();
    await Promise.resolve();
    await Promise.resolve();
  };
  const restart = {
    supported: true,
    request: (ack) => coordinator.request(ack),
    cancel: () => coordinator.cancel(),
    onDeferredEnd: (listener) => coordinator.onDeferredEnd(listener),
  };
  const app = startApp(store, { restart });
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const device = await openDevice(base, await pairedDevice(store, base));
    const notices = () => device.events('message').filter((event) => event.role === 'notice').map((event) => event.text);

    // 1. /restart while busy emits ONE scheduled card (no premature ack, no refusal bounce).
    device.send({ type: 'req', id: 'r-defer', op: 'control', command: 'restart' });
    await device.wait(() => notices().length === 1, 'single deferred restart notice');
    assert.deepEqual(notices(), [
      'Restart scheduled: waiting for 1 active task to finish before restarting. Send /restart cancel to cancel.',
    ]);
    assert.deepEqual(teardowns, []);
    assert.deepEqual((await appState(store.gateway)).restart, ['main']);

    // 2. A second /restart while deferred emits ONE already-scheduled card.
    device.send({ type: 'req', id: 'r-again', op: 'control', command: 'restart' });
    await device.wait(() => notices().length === 2, 'single already-scheduled notice');
    assert.equal(notices().at(-1), RESTART_ALREADY_SCHEDULED_MESSAGE);

    // 3. /restart cancel emits ONE cancellation card and clears owed restart state.
    device.send({ type: 'req', id: 'r-cancel', op: 'control', command: 'restart', args: 'cancel' });
    await device.wait(() => notices().length === 3, 'single cancel notice');
    assert.equal(notices().at(-1), RESTART_CANCELLED_MESSAGE);
    await until(async () => (await appState(store.gateway)).restart === undefined, 'owed restart cleared on cancel');
    assert.deepEqual(teardowns, []);

    // 4. /restart cancel when none pending emits ONE nothing-to-cancel card.
    device.send({ type: 'req', id: 'r-cancel-2', op: 'control', command: 'restart', args: 'cancel' });
    await device.wait(() => notices().length === 4, 'nothing-to-cancel notice');
    assert.equal(notices().at(-1), RESTART_NOTHING_TO_CANCEL);

    // 5. Deferred restart expiry emits ONE expiry card and clears owed restart state.
    device.send({ type: 'req', id: 'r-expire', op: 'control', command: 'restart' });
    await device.wait(() => notices().length === 5, 'deferred notice before expiry');
    clock += 500;
    await runNextTimer();
    clock += 500;
    await runNextTimer();
    await device.wait(() => notices().length === 6, 'single expiry notice');
    assert.match(notices().at(-1), /^Scheduled restart expired: 1 active task still active after 1s/u);
    await until(async () => (await appState(store.gateway)).restart === undefined, 'owed restart cleared on expiry');
    assert.deepEqual(teardowns, []);

    // 6. Deferred restart executes automatically once active work drops to 0 without manual retry.
    device.send({ type: 'req', id: 'r-exec', op: 'control', command: 'restart' });
    await device.wait(() => notices().length === 7, 'deferred notice before auto-exec');
    assert.equal(notices().length, 7, 'exact 1 notice per phase, no duplicates');
    activeTasks = 0;
    clock += 500;
    await runNextTimer();
    assert.deepEqual(teardowns, ['teardown'], 'deferred restart triggers teardown automatically');
    assert.equal(coordinator.accepted(), true);
    assert.deepEqual((await appState(store.gateway)).restart, ['main'], 'replacement process still owes Restarted.');
    await device.close();
  } finally {
    coordinator.dispose();
    await app.stop();
    await store.close();
  }
});

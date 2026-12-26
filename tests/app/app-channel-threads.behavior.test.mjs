// App side threads and forks: durable thread registry, concurrent side turns, recovery of an
// interrupted side turn, cron jobs created from/acting on a side thread, fork admission through an
// anchor, and refusal of a stored map that aliases Main to a side thread. Real Gateway and loopback
// protocol v2 client over a temporary store and faux provider.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  APP_CHAT_SESSION_KEY,
  APP_LIMITS,
  context,
  deviceClient,
  fauxAssistantMessage,
  fauxToolCall,
  openAppStore,
  parseConfig,
  postPair,
  startApp,
  until,
  untilAsync,
} from '../fixtures/app-harness.mjs';

/** Transcript entry kinds this file inspects directly. */
const { AssistantEntry, ToolResultEntry } = await import(
  new URL('../../node_modules/@earendil-works/pi-durable/dist/index.js', import.meta.url).href
);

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

test('the hello reply carries the configured agent display name', { timeout: 15_000 }, async () => {
  await withChannel('agent-name', { appBlock: { agentName: 'Work Bench' } }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    assert.equal(device.response('hello').agent, 'Work Bench');
    await device.close();
  });
});

test('thread registry is durable, creation is idempotent, and only open side threads count', { timeout: 15_000 }, async () => {
  await withChannel('registry', {}, async ({ base, store, app }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    for (const [i, title] of ['', 'x'.repeat(81), 'line\nbreak'].entries()) {
      assert.equal((await request(device, `invalid-${i}`, 'thread.create', { key: 'first', title })).error, 'bad_request');
    }
    const side = await createSide(device, 'first');
    app.clock.now += 1_000;
    assert.equal((await request(device, 'rename', 'thread.rename', { thread: side, title: 'Research' })).ok, true);
    assert.equal((await request(device, 'rename-main', 'thread.rename', { thread: 'main', title: 'Invalid' })).error, 'bad_request');
    for (let i = 1; i < 50; i++) await createSide(device, `fill-${i}`);
    const retry = await request(device, 'retry', 'thread.create', { key: 'first', title: 'Not a rename' });
    assert.deepEqual([retry.thread, retry.duplicate], [side, true]);
    assert.equal((await request(device, 'over-limit', 'thread.create', { key: 'overflow' })).error, 'bad_request');

    assert.equal((await request(device, 'archive', 'thread.archive', { thread: side, archived: true })).ok, true);
    assert.equal((await request(device, 'archived-send', 'send', { thread: side, key: 'refused', text: 'No' })).error, 'bad_request');
    assert.equal((await request(device, 'archived-status', 'control', { thread: side, command: 'status' })).error, 'bad_request');
    const replacement = await createSide(device, 'overflow');
    assert.equal((await request(device, 'restore-full', 'thread.archive', { thread: side, archived: false })).error, 'bad_request');
    assert.equal((await request(device, 'archive-spare', 'thread.archive', { thread: replacement, archived: true })).ok, true);
    app.clock.now += 1_000;
    assert.equal((await request(device, 'restore', 'thread.archive', { thread: side, archived: false })).ok, true);
    const matches = await request(device, 'search', 'threads', { query: 'sEaRc' });
    assert.deepEqual(matches.threads.map(({ id }) => id), [side]);
    for (const [i, query] of ['', 'x'.repeat(81), null].entries()) {
      assert.equal((await request(device, `bad-search-${i}`, 'threads', { query })).error, 'bad_request');
    }
    const { threads } = await request(device, 'list', 'threads');
    assert.equal(threads.length, 52);
    assert.equal(threads[0].id, side);
    assert.equal(threads.find((thread) => thread.id === 'main').archived, false);
    assert.equal(threads.find((thread) => thread.id === replacement).archivedReason, 'manual');
    assert.equal(threads.find((thread) => thread.id === side).archivedReason, undefined);
    assert.deepEqual(device.events('thread').filter((event) => event.thread.id === side)
      .map(({ thread }) => [thread.title, thread.archived]),
    [['New thread', false], ['Research', false], ['Research', true], ['Research', false]]);
    await device.close();
  });
});

test('threads lists only the 200 most recently active archives without deleting older ones', { timeout: 15_000 }, async () => {
  const store = await openAppStore('archive-list');
  const { AppState } = await import('../../dist/channels/app/runtime/app-state.js');
  try {
    // Seed the full registry before the listener takes its in-memory snapshot.
    const state = await store.gateway.conversationFor('app:channel-state', context);
    const entry = (id, index, archived) => ({
      id, title: '😀'.repeat(80), archived,
      createdAt: new Date(0).toISOString(), lastAt: new Date(index * 1_000).toISOString(),
    });
    await state.commit(async (tx) => {
      const doc = await tx.doc(AppState, state.id);
      doc.threads = [entry('main', 0, false),
        ...Array.from({ length: 202 }, (_, i) => entry(`t_archive_${i}`, i + 1, true)),
        ...Array.from({ length: 49 }, (_, i) => entry(`t_open_${i}`, i + 1, false))];
    }, context);
    const reopened = startApp(store, { now: 300_000 });
    try {
      const base = `http://127.0.0.1:${await reopened.port}`;
      const device = await connectV2(base, await pairedDevice(store, base));
      const list = await request(device, 'list', 'threads');
      assert.ok(Buffer.byteLength(JSON.stringify(list)) <= APP_LIMITS.frameBytes);
      assert.equal(list.threads.filter((thread) => !thread.archived).length, 50);
      assert.equal(list.threads.at(-1).id, 'main');
      assert.deepEqual(list.threads.filter((thread) => thread.archived).map((thread) => thread.id),
        Array.from({ length: 200 }, (_, i) => `t_archive_${201 - i}`));
      const search = await request(device, 'search', 'threads', { query: '😀' });
      assert.equal(search.threads.length, 200);
      assert.equal(search.threads[0].id, 't_archive_201');
      assert.equal((await request(device, 'restore-old', 'thread.archive', { thread: 't_archive_0', archived: false })).ok, true);
      await device.close();
    } finally {
      await reopened.stop();
    }
  } finally {
    await store.close();
  }
});

test('threads run concurrently, replay through one cursor, and archive aborts only its own turn', { timeout: 20_000 }, async () => {
  await withChannel('parallel', { streamTokensPerSecond: 40, cron: true }, async ({ base, store }) => {
    const answer = (label) => fauxAssistantMessage(label.repeat(50));
    store.script([() => answer('Main reply. '), () => answer('Side reply. '),
      () => answer('Never delivered. '), () => fauxAssistantMessage('Main survived.')]);
    const cookie = await pairedDevice(store, base);
    const device = await connectV2(base, cookie);
    const side = await createSide(device, 'parallel');
    const idle = await createSide(device, 'idle');
    assert.equal((await request(device, 'main', 'send', { key: 'for-main', text: 'main input' })).ok, true);
    await until(() => store.captured.length === 1, 'main model request');
    assert.equal((await request(device, 'side', 'send', { thread: side, key: 'for-side', text: 'side input' })).ok, true);
    await until(() => store.captured.length === 2, 'simultaneous side model request');
    assert.equal(device.events('settled').length, 0, 'both providers started before either turn settled');
    const mainChat = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const sideChat = await store.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:${side}`, context);
    assert.notEqual(sideChat.id, mainChat.id);
    const tools = async (chat) => (await chat.agent(context)).tools.map((tool) => tool.name);
    assert.deepEqual(await tools(sideChat), await tools(mainChat));
    assert.ok((await tools(sideChat)).includes('cron'));
    assert.deepEqual(store.captured[1].messages.filter((message) => message.role === 'user').map((message) => message.content), ['side input']);
    assert.equal((await request(device, 'duplicate', 'send', { thread: side, key: 'for-main', text: 'retry' })).duplicate, true);

    const replay = await connectV2(base, await pairedDevice(store, base, 'second'));
    await replay.wait(() => replay.events('status').some((event) => event.thread === side), 'side status after replay');
    assert.equal(replay.events('status').some((event) => event.thread === idle), false);
    const firstStatus = replay.frames.findIndex((frame) => frame.event === 'status');
    assert.deepEqual(replay.frames.slice(1, firstStatus).map((event) => event.cursor), [1, 2, 3, 4]);
    for (const receiver of [device, replay]) {
      await receiver.wait(() => receiver.events('settled').length === 2, 'both turns settled');
      for (const [key, thread, label] of [['for-main', 'main', 'Main'], ['for-side', side, 'Side']]) {
        assert.equal(receiver.events('settled').find((event) => event.key === key).thread, thread);
        assert.equal(receiver.events('message').find((event) => event.key === key && event.role === 'user').thread, thread);
        const reply = receiver.events('message').find((event) => event.key === key && event.role === 'assistant');
        assert.equal(reply.thread, thread);
        assert.ok(reply.text.startsWith(label));
        assert.ok(receiver.events('preview').some((event) => event.thread === thread && event.key === key));
      }
    }
    const aborting = await request(device, 'abortable', 'send', { thread: side, key: 'abort-me', text: 'stop me' });
    assert.equal(aborting.ok, true);
    await until(() => store.captured.length === 3, 'abortable side turn started');
    assert.equal((await request(device, 'keep-running', 'send', { key: 'keep-running', text: 'Keep this main turn' })).ok, true);
    await until(() => store.captured.length === 4, 'main turn started before side archive');
    assert.equal((await request(device, 'archive', 'thread.archive', { thread: side, archived: true })).ok, true);
    await device.wait(() => device.events('settled').some((event) => event.key === 'abort-me'), 'archived turn settled');
    const ended = device.events('settled').find((event) => event.key === 'abort-me');
    assert.deepEqual([ended.thread, ended.outcome], [side, 'aborted']);
    assert.equal(await newestKind(sideChat), 'pi.reset', 'archive closes the side episode');
    assert.notEqual(await newestKind(mainChat), 'pi.reset', 'archive leaves Main\'s episode open');
    assert.equal((await request(device, 'restore', 'thread.archive', { thread: side, archived: false })).ok, true);
    assert.equal((await request(device, 'side-reset', 'control', { thread: side, command: 'new' })).ok, true);
    await device.wait(() => device.events('message').some((event) => event.text === 'Context reset.' && event.thread === side), 'side reset notice');
    assert.deepEqual(device.events('divider').map((event) => event.thread), [side]);
    await device.wait(() => device.events('settled').some((event) => event.key === 'keep-running' && event.outcome === 'answered'), 'main survives side archive and reset');
    await replay.close();
    await device.close();
  });
});

test('a reopened gateway recovers an interrupted side turn and routes its notice to that side', { timeout: 20_000 }, async () => {
  const gatewayOptions = { contextSnapshotProvider: () => ({ identity: { source: 'synthetic', content: 'pinned' } }) };
  const original = await openAppStore('side-restart', { gatewayOptions, keepDirectory: true, streamTokensPerSecond: 40 });
  original.setAnswer('Unfinished answer. '.repeat(100));
  const app = startApp(original);
  let reopened;
  let nextApp;
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const cookie = await pairedDevice(original, base);
    const device = await connectV2(base, cookie);
    const side = await createSide(device, 'interrupted');
    assert.equal((await request(device, 'turn', 'send', { thread: side, key: 'interrupted-turn', text: 'interrupted input' })).ok, true);
    await device.wait(() => device.events('preview').some((event) => event.thread === side), 'side turn reached streaming');
    await app.stop();
    await original.close();
    reopened = await openAppStore('reopened', { directory: original.directory, gatewayOptions });
    nextApp = startApp(reopened);
    const after = await connectV2(`http://127.0.0.1:${await nextApp.port}`, cookie);
    await after.wait(() => after.events('message').some((event) => event.role === 'notice' && /interrupted/iu.test(event.text)) &&
      after.events('settled').some((event) => event.key === 'interrupted-turn'), 'recovery notice and settlement');
    const events = after.events('message');
    assert.deepEqual(events.map((event) => [event.thread, event.role]), [[side, 'user'], [side, 'notice']]);
    assert.equal(after.events('settled')[0].thread, side);
    const retry = await request(after, 'create-retry', 'thread.create', { key: 'interrupted' });
    assert.deepEqual([retry.thread, retry.duplicate], [side, true]);
    assert.equal(reopened.captured.length, 0, 'recovery did not retry inference');
    await after.close();
  } finally {
    await nextApp?.stop();
    await reopened?.close();
    await app.stop();
    await original.close();
    await rm(original.directory, { recursive: true, force: true });
  }
});

test('a cron job created in an app side thread is placed in Main, runs there and delivers there', { timeout: 30_000 }, async () => {
  const { CronJobsDoc } = await import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href);
  const { CronDeliveriesDoc } = await import(new URL('../../dist/automation/cron/cron-delivery.js', import.meta.url).href);
  await withChannel('side-cron', { cron: true }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const side = await createSide(device, 'cron');
    // The scheduled run's model call is held behind a gate this test arms *while the side turn
    // produces its last reply*, before the turn settles and long before the archive. The run can
    // therefore neither settle nor deliver until the test releases it, so the order this test checks
    // is enforced rather than raced against a wall clock.
    let runEntered;
    store.script([
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'add', message: 'test reminder', after_seconds: 1,
      }, { id: 'add-reminder' })], { stopReason: 'toolUse' }),
      () => {
        runEntered = store.gate.hold();
        return fauxAssistantMessage('Reminder scheduled in Main.');
      },
      () => fauxAssistantMessage('SIDE-CRON-RESULT'),
    ]);
    assert.equal((await request(device, 'add-job', 'send', { thread: side, key: 'add-job', text: 'Add a reminder' })).ok, true);
    await device.wait(() => device.events('settled').some((event) => event.key === 'add-job'), 'cron tool turn settled');

    // The job is Main's: its document and session key live there, the side thread holds no job, and
    // the model-facing receipt names the chat the job was added to.
    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const sideChat = await store.gateway.conversationFor(`app:chat:${side}`, context);
    const jobs = await store.gateway.harness.snapshot(CronJobsDoc, main.id, context);
    assert.equal(jobs.jobs.length, 1, 'one job in Main\'s document');
    assert.equal(jobs.jobs[0].owner.sessionKey, APP_CHAT_SESSION_KEY);
    assert.equal(jobs.jobs[0].lastOutcome, null, 'nothing has run yet: its model call is held');
    const timer = await store.gateway.harness.getTask(jobs.jobs[0].timerTaskId, context);
    assert.ok(Number.isSafeInteger(timer.input.scheduledAtMs), 'the job has an armed occurrence');
    const sideJobs = await store.gateway.harness.snapshot(CronJobsDoc, sideChat.id, context);
    assert.equal(sideJobs?.jobs.length ?? 0, 0, 'the side thread owns no cron job');
    assert.match(await toolResultText(sideChat, 'add-reminder'), /^Scheduled in Main\./u);

    // Archiving the side thread touches nothing about the job or its target. The gate is released in
    // the same block's `finally`, so a failed assertion can never leave a held model call behind.
    let archived;
    try {
      assert.equal((await request(device, 'archive-cron', 'thread.archive', { thread: side, archived: true })).ok, true);
      archived = device.events('thread').filter((event) => event.thread.id === side);
      assert.deepEqual(archived.map((event) => event.thread.archived), [false, true]);
      const afterArchive = (await store.gateway.harness.snapshot(CronJobsDoc, main.id, context)).jobs;
      assert.deepEqual(afterArchive.map((job) => [job.id, job.cancelledAtMs]), [[jobs.jobs[0].id, null]],
        'the archive neither cancels nor duplicates the job');
      // The run exists behind the gate before it is released, so the delivery below is its work.
      await untilAsync(() => runEntered !== undefined, 'the scheduled run reached its model call', 20_000);
    } finally {
      store.gate.release();
    }

    // The run settles in its own automation conversation and its result waits in Main's outbox: the
    // app channel never appends into a chat without its own admission evidence. One Main message
    // releases it, in Main.
    await untilAsync(async () => {
      const doc = await store.gateway.harness.snapshot(CronDeliveriesDoc, main.id, context);
      return doc?.deliveries?.some((record) => record.id.startsWith('cron:')) === true;
    }, 'the scheduled result was admitted to Main\'s outbox', 20_000);
    assert.equal(device.events('message').some((event) => event.text === 'SIDE-CRON-RESULT'), false,
      'nothing is delivered before Main has admission evidence');
    assert.equal((await request(device, 'main-input', 'send', { key: 'main-input', text: 'hello main' })).ok, true);
    await device.wait(() => device.events('message').some((event) => event.text === 'SIDE-CRON-RESULT'), 'scheduled result in Main');
    const result = device.events('message').find((event) => event.text === 'SIDE-CRON-RESULT');
    assert.deepEqual([result.thread, result.role, result.key], ['main', 'assistant', undefined]);
    assert.ok(result.id.startsWith('outbox:'));
    // Delivering into Main never reopens or restores the archived side thread that scheduled it, and
    // the delivery provably follows the archive in the one durable cursor stream.
    assert.ok(archived[1].cursor < result.cursor, 'the delivery follows the archive');
    assert.deepEqual(device.events('thread').filter((event) => event.thread.id === side)
      .map((event) => event.thread.archived), [false, true]);
    await device.close();
  });
});

test('an origin-mode cron job created in a side thread answers in Main\'s transcript', { timeout: 25_000 }, async () => {
  const { CronJobsDoc } = await import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href);
  await withChannel('side-cron-origin', { cron: true }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const side = await createSide(device, 'cron-origin');
    store.script([
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'add', message: 'origin reminder', isolated: false, after_seconds: 1,
      }, { id: 'add-origin' })], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('Origin reminder scheduled in Main.'),
      () => fauxAssistantMessage('MAIN-ORIGIN-ANSWER'),
    ]);
    assert.equal((await request(device, 'add-origin-job', 'send',
      { thread: side, key: 'add-origin-job', text: 'Add a reminder that answers here' })).ok, true);
    await device.wait(() => device.events('settled').some((event) => event.key === 'add-origin-job'), 'origin add settled');

    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const sideChat = await store.gateway.conversationFor(`app:chat:${side}`, context);
    const [job] = (await store.gateway.harness.snapshot(CronJobsDoc, main.id, context)).jobs;
    assert.equal(job.mode, 'origin', 'the request\'s origin mode survives the redirect');
    assert.equal(job.owner.sessionKey, APP_CHAT_SESSION_KEY);

    // An origin-mode occurrence answers in its origin conversation, which after the redirect is Main:
    // its committed answer is an assistant entry in Main's transcript and never in the side thread.
    await untilAsync(async () => (await assistantTexts(main)).includes('MAIN-ORIGIN-ANSWER'),
      'the origin run\'s answer is committed in Main', 20_000);
    assert.equal((await assistantTexts(sideChat)).includes('MAIN-ORIGIN-ANSWER'), false,
      'the commit never lands in the side thread that scheduled it');
    await device.close();
  });
});

test('cron list from an app side thread and from Main both report Main\'s job', { timeout: 25_000 }, async () => {
  const { CronJobsDoc } = await import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href);
  await withChannel('side-cron-list', { cron: true }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const side = await createSide(device, 'cron-list');
    let added = false;
    const listed = new Set();
    // Route on the owner's own input, one scripted reply per turn, so a turn never consumes another
    // turn's step and no list call repeats inside a turn.
    store.script(Array.from({ length: 8 }, () => (request) => {
      const input = lastUserInput(request.messages);
      if (input.includes('add standup') && !added) {
        added = true;
        return fauxAssistantMessage([fauxToolCall('cron', {
          action: 'add', message: 'standup reminder', name: 'Standup', every_seconds: 3600,
        }, { id: 'side-add' })], { stopReason: 'toolUse' });
      }
      if (input.includes('which jobs') && !listed.has('side-list')) {
        listed.add('side-list');
        return fauxAssistantMessage([fauxToolCall('cron', { action: 'list' }, { id: 'side-list' })], { stopReason: 'toolUse' });
      }
      if (input.includes('jobs in main') && !listed.has('main-list')) {
        listed.add('main-list');
        return fauxAssistantMessage([fauxToolCall('cron', { action: 'list' }, { id: 'main-list' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage('synthetic reply');
    }));
    const turn = async (fields, key, text) => {
      assert.equal((await request(device, key, 'send', { ...fields, key, text })).ok, true);
      await device.wait(() => device.events('settled').some((event) => event.key === key), `${key} settled`);
    };
    await turn({ thread: side }, 'add-standup', 'add standup');
    await turn({ thread: side }, 'which-jobs', 'which jobs');
    // Main's own model-facing list, in Main, not just a document read behind the tool.
    await turn({}, 'main-jobs', 'jobs in main');

    // The job exists once, in Main. The add receipt and both list results are the model-facing text
    // in the transcripts that hold them, so neither thread's read can pass on a stray document.
    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const sideChat = await store.gateway.conversationFor(`app:chat:${side}`, context);
    const jobs = await store.gateway.harness.snapshot(CronJobsDoc, main.id, context);
    assert.deepEqual(jobs.jobs.map((job) => job.name), ['Standup']);
    assert.equal(jobs.jobs[0].owner.sessionKey, APP_CHAT_SESSION_KEY);
    const jobId = jobs.jobs[0].id;
    const sideJobs = await store.gateway.harness.snapshot(CronJobsDoc, sideChat.id, context);
    assert.equal(sideJobs?.jobs.length ?? 0, 0, 'the side thread holds no job of its own');

    assert.match(await toolResultText(sideChat, 'side-add'), /^Scheduled in Main\./u);
    const sideList = await toolResultText(sideChat, 'side-list');
    assert.ok(sideList.includes(jobId), 'the side thread\'s list names Main\'s job');
    assert.match(sideList, /Standup/u);
    const mainList = await toolResultText(main, 'main-list');
    assert.ok(mainList.includes(jobId), 'Main\'s list names its own job');
    assert.match(mainList, /Standup/u);
    await device.close();
  });
});

test('cron remove in an app side thread cancels Main\'s job', { timeout: 25_000 }, async () => {
  const { CronJobsDoc } = await import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href);
  await withChannel('side-cron-remove', { cron: true }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const side = await createSide(device, 'cron-remove');
    const sideChat = await store.gateway.conversationFor(`app:chat:${side}`, context);
    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const turn = async (key, text) => {
      assert.equal((await request(device, key, 'send', { thread: side, key, text })).ok, true);
      await device.wait(() => device.events('settled').some((event) => event.key === key), `${key} settled`);
    };
    store.script([
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'add', message: 'cancel me', name: 'Cancel me', every_seconds: 3600,
      }, { id: 'remove-add' })], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('Added.'),
    ]);
    await turn('add-to-cancel', 'add a job to cancel');
    const [job] = (await store.gateway.harness.snapshot(CronJobsDoc, main.id, context)).jobs;
    assert.equal(job.cancelledAtMs, null);

    // The side thread's model-facing `cron remove` addresses Main's job, by the job ID Main's own
    // `cron list` reports, and never an app task id.
    store.script([
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'remove', job_id: job.id,
      }, { id: 'remove-call' })], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('Cancelled.'),
    ]);
    await turn('remove-job', 'cancel that job');

    const [cancelled] = (await store.gateway.harness.snapshot(CronJobsDoc, main.id, context)).jobs;
    assert.equal(cancelled.id, job.id);
    assert.notEqual(cancelled.cancelledAtMs, null, 'Main\'s job is cancelled');
    assert.match(await toolResultText(sideChat, 'remove-call'),
      new RegExp(`^Cancelled ${job.id} \\(Cancel me\\)\\.`, 'u'));
    assert.equal((await store.gateway.harness.snapshot(CronJobsDoc, sideChat.id, context))?.jobs.length ?? 0, 0,
      'the side thread still holds no job of its own');
    await device.close();
  });
});

test('two app side threads that reuse one provider tool-call id schedule two jobs', { timeout: 25_000 }, async () => {
  const { CronJobsDoc } = await import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href);
  await withChannel('side-cron-ids', { cron: true }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const first = await createSide(device, 'first-thread');
    const second = await createSide(device, 'second-thread');
    // Both threads' model replies carry the same provider call ID, as a provider may reuse one.
    const added = new Set();
    store.script(Array.from({ length: 8 }, () => (request) => {
      const input = lastUserInput(request.messages);
      if (input.includes('first reminder') && !added.has('first')) {
        added.add('first');
        return fauxAssistantMessage([fauxToolCall('cron', {
          action: 'add', message: 'first reminder', every_seconds: 3600,
        }, { id: 'add-reused' })], { stopReason: 'toolUse' });
      }
      if (input.includes('second reminder') && !added.has('second')) {
        added.add('second');
        return fauxAssistantMessage([fauxToolCall('cron', {
          action: 'add', message: 'second reminder', every_seconds: 3600,
        }, { id: 'add-reused' })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage('synthetic reply');
    }));
    const turn = async (thread, key, text) => {
      assert.equal((await request(device, key, 'send', { thread, key, text })).ok, true);
      await device.wait(() => device.events('settled').some((event) => event.key === key), `${key} settled`);
    };
    await turn(first, 'add-first', 'first reminder');
    await turn(second, 'add-second', 'second reminder');

    // Both threads' jobs live in Main's one document, so the idempotency identity must be the host's
    // own invocation and not the provider ID the two threads share.
    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const jobs = (await store.gateway.harness.snapshot(CronJobsDoc, main.id, context)).jobs;
    assert.deepEqual(jobs.map((job) => job.message).sort(), ['first reminder', 'second reminder']);
    assert.equal(new Set(jobs.map((job) => job.idempotencyKey)).size, 2, 'two distinct requests, two keys');
    const firstChat = await store.gateway.conversationFor(`app:chat:${first}`, context);
    const secondChat = await store.gateway.conversationFor(`app:chat:${second}`, context);
    assert.match(await toolResultText(firstChat, 'add-reused'), /^Scheduled in Main\./u);
    assert.match(await toolResultText(secondChat, 'add-reused'), /^Scheduled in Main\./u);
    await device.close();
  });
});

test('a replayed side-thread add from before the redirect reports only the job it already committed', { timeout: 20_000 }, async () => {
  const { CronJobsDoc } = await import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href);
  await withChannel('side-cron-legacy', { cron: true }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const side = await createSide(device, 'legacy');
    // An earlier build committed these jobs in the side thread's own document, keyed by the provider
    // call ID, and never committed their tool results. Nothing migrates them.
    const matching = await store.gateway.cronOperator.create(`app:chat:${side}`, {
      message: 'legacy reminder', name: 'Legacy',
      schedule: { kind: 'every', everyMs: 3_600_000 },
      idempotencyKey: 'tool:add-legacy',
    }, context);
    assert.equal(matching.status, 'scheduled');
    // The same call ID, but a different request: the old build could also leave this behind.
    const differing = await store.gateway.cronOperator.create(`app:chat:${side}`, {
      message: 'a different reminder', name: 'Different',
      schedule: { kind: 'every', everyMs: 3_600_000 },
      idempotencyKey: 'tool:add-other',
    }, context);
    assert.equal(differing.status, 'scheduled');
    const turn = async (key, text) => {
      assert.equal((await request(device, key, 'send', { thread: side, key, text })).ok, true);
      await device.wait(() => device.events('settled').some((event) => event.key === key), `${key} settled`);
    };

    store.script([
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'add', message: 'legacy reminder', name: 'Legacy', every_seconds: 3600,
      }, { id: 'add-legacy' })], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('Recovered reply.'),
    ]);
    await turn('replay-add', 'Add a legacy reminder');
    store.script([
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'add', message: 'legacy reminder', name: 'Legacy', every_seconds: 3600,
      }, { id: 'add-other' })], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('Refused reply.'),
    ]);
    await turn('replay-different', 'Add it again, reusing a call');

    // The replay of the matching request reports that job; the replay of a key whose job differs
    // claims nothing about it. Neither adds anything anywhere.
    const main = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const sideChat = await store.gateway.conversationFor(`app:chat:${side}`, context);
    const receipt = await toolResultText(sideChat, 'add-legacy');
    assert.ok(receipt.includes(matching.jobId), 'the receipt names the job already committed');
    assert.match(receipt, /stays in this conversation/u);
    assert.equal(receipt.includes('Scheduled in Main.'), false, 'nothing claims a Main placement');
    assert.equal(await toolResultText(sideChat, 'add-other'),
      'An earlier job with this call already exists in this conversation, so nothing new was ' +
      'scheduled. It was not added to Main.');
    const mainJobs = await store.gateway.harness.snapshot(CronJobsDoc, main.id, context);
    assert.deepEqual(mainJobs?.jobs ?? [], [], 'Main gained no duplicate');
    const sideJobs = (await store.gateway.harness.snapshot(CronJobsDoc, sideChat.id, context)).jobs;
    assert.deepEqual(sideJobs.map((job) => job.id), [matching.jobId, differing.jobId],
      'the legacy jobs stay where they are');
    await device.close();
  });
});

test('a stored map that aliases Main to a side thread is refused without adopting the alias', { timeout: 20_000 }, async () => {
  const { CronJobsDoc } = await import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href);
  const { SessionMap } = await import(new URL('../../dist/history/scope.js', import.meta.url).href);
  const { encodedSessionKey } = await import(new URL('../../dist/history/scope.js', import.meta.url).href);
  await withChannel('side-cron-alias', { cron: true }, async ({ base, store }) => {
    const device = await connectV2(base, await pairedDevice(store, base));
    const side = await createSide(device, 'aliased');
    const sideChat = await store.gateway.conversationFor(`app:chat:${side}`, context);
    // A damaged map: Main's key names this side thread's conversation. Resolving it through the
    // ordinary admission would register this side thread under Main's key for good.
    const root = await store.gateway.harness.root(context);
    await root.commit(async (tx) => {
      const map = await tx.doc(SessionMap, root.id);
      map.sessions[encodedSessionKey(APP_CHAT_SESSION_KEY)] = sideChat.id;
    }, context);
    store.script([
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'add', message: 'first aliased reminder', every_seconds: 3600,
      }, { id: 'alias-add-1' })], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('First refused.'),
      () => fauxAssistantMessage([fauxToolCall('cron', {
        action: 'add', message: 'second aliased reminder', every_seconds: 3600,
      }, { id: 'alias-add-2' })], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('Second refused.'),
    ]);
    const turn = async (key, text) => {
      assert.equal((await request(device, key, 'send', { thread: side, key, text })).ok, true);
      await device.wait(() => device.events('settled').some((event) => event.key === key), `${key} settled`);
    };
    await turn('alias-first', 'Add an aliased reminder');
    // The second call is the regression test: a refusal that had already registered the side thread
    // as Main would make this one succeed and place a job in the side thread's own document.
    await turn('alias-second', 'Add another aliased reminder');

    const refusal = 'Could not verify or schedule this job. Check Main\'s cron list before retrying.';
    // The alias never became Main: the same key still refuses, which it could not do if the first
    // resolution had registered this side thread under `app:chat`.
    await assert.rejects(store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context), /aliases another session/u);
    assert.deepEqual(
      (await store.gateway.harness.snapshot(CronJobsDoc, sideChat.id, context))?.jobs ?? [],
      [], 'nothing was scheduled in the aliased conversation',
    );
    assert.equal(await toolResultText(sideChat, 'alias-add-1'), refusal);
    assert.equal(await toolResultText(sideChat, 'alias-add-2'), refusal);
    await device.close();
  });
});

test('a registered app fork inherits only the prefix through its anchor and reopens as chat', { timeout: 20_000 }, async () => {
  const gatewayOptions = { contextSnapshotProvider: () => ({ identity: { source: 'synthetic', content: 'app context' } }) };
  const original = await openAppStore('fork-side', { gatewayOptions, cron: true, keepDirectory: true });
  const app = startApp(original);
  let reopened;
  let nextApp;
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const cookie = await pairedDevice(original, base);
    const device = await connectV2(base, cookie);
    original.setAnswer('committed anchor answer');
    const send = async (key, text) => {
      assert.equal((await request(device, key, 'send', { key, text })).ok, true);
      await device.wait(() => device.events('settled').some((event) => event.key === key), `${key} settled`);
    };
    await send('anchor', 'context before fork');
    const answer = device.events('message').find((event) => event.role === 'assistant' && event.key === 'anchor');
    await send('too-late', 'context after fork point');
    const main = await original.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
    const { defineDoc } = await import('@earendil-works/pi-durable');
    const { encodedSessionKey } = await import('../../dist/history/scope.js');
    const mapToken = defineDoc({ kind: 'nanobot.session-map', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ sessions: {} }), checkpointWhen: () => true });
    const root = await original.gateway.harness.root(context);
    const outside = await original.gateway.conversationFor('not-app', context);
    const other = await outside.submit({ type: 'input', content: 'non-app chat' }, context);
    const otherResult = await other.wait(context);
    const nativeFork = await outside.fork(otherResult.answer, { ownership: { kind: 'ownerless' } }, context);
    await root.commit(async (tx) => {
      const map = await tx.doc(mapToken, root.id);
      map.sessions[encodedSessionKey(`${APP_CHAT_SESSION_KEY}:t_unregistered`)] = nativeFork.id;
    }, context);
    await assert.rejects(original.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:t_unregistered`, context), /forked conversation/u);
    assert.deepEqual((await nativeFork.agent(context)).tools, []);
    const rawAppFork = await main.fork(Number(answer.id.split(':').at(-1)), { ownership: { kind: 'ownerless' } }, context);
    await root.commit(async (tx) => {
      const map = await tx.doc(mapToken, root.id);
      map.sessions[encodedSessionKey(`${APP_CHAT_SESSION_KEY}:t_raw_app`)] = rawAppFork.id;
    }, context);
    await assert.rejects(original.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:t_raw_app`, context), /forked conversation/u);

    for (const [i, from] of [null, { thread: 't_unknown', messageId: answer.id },
      { thread: 'main', messageId: 'answer:12345' }, { thread: 'main', messageId: `answer:${otherResult.answer}` }].entries()) {
      assert.equal((await request(device, `invalid-${i}`, 'thread.create', { key: 'invalid', from })).error, 'bad_request');
    }
    // Acknowledging and trimming the echo must not invalidate a committed app answer.
    assert.equal((await request(device, 'ack', 'ack', { cursor: device.events('settled').at(-1).cursor })).ok, true);
    const from = { thread: 'main', messageId: answer.id };
    const result = await request(device, 'fork', 'thread.create', { key: 'fork', from, title: 'Branch' });
    assert.equal(result.ok, true, JSON.stringify(result));
    const child = result.thread;
    const replay = await request(device, 'fork-again', 'thread.create', { key: 'fork', from });
    assert.deepEqual([replay.thread, replay.duplicate], [child, true]);
    assert.deepEqual((await request(device, 'list', 'threads')).threads.find((entry) => entry.id === child).origin, from);
    const childKey = `${APP_CHAT_SESSION_KEY}:${child}`;
    const childChat = await original.gateway.conversationFor(childKey, context);
    await root.commit(async (tx) => {
      const map = await tx.doc(mapToken, root.id);
      map.sessions[encodedSessionKey('foreign-alias')] = childChat.id;
    }, context);
    await assert.rejects(original.gateway.conversationFor('foreign-alias', context), /forked conversation/u);
    await root.commit(async (tx) => {
      const map = await tx.doc(mapToken, root.id);
      delete map.sessions[encodedSessionKey('foreign-alias')];
    }, context);
    assert.equal((await request(device, 'child-before-reopen', 'send', { thread: child, key: 'child-anchor', text: 'child prefix' })).ok, true);
    await device.wait(() => device.events('settled').some((event) => event.key === 'child-anchor'), 'child anchor settled');
    const nestedFrom = { thread: child, messageId: 'send:child-anchor' };
    await request(device, 'archive-child', 'thread.archive', { thread: child, archived: true });
    assert.equal((await request(device, 'no-archived-forks', 'thread.create', { key: 'archived-fork', from: nestedFrom })).error, 'bad_request');
    await request(device, 'restore-child', 'thread.archive', { thread: child, archived: false });
    const nested = await request(device, 'fork-side', 'thread.create', { key: 'fork-side', from: nestedFrom });
    assert.equal(nested.ok, true);
    assert.equal(device.events('message').filter((event) => event.thread === child).some((event) => event.key === 'anchor'), false);

    const wrong = await request(device, 'fork-wrong', 'thread.create', { key: 'fork-wrong', from });
    assert.equal(wrong.ok, true);
    const wrongChat = await original.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:${wrong.thread}`, context);
    const { AppState } = await import('../../dist/channels/app/runtime/app-state.js');
    const appDoc = await original.gateway.conversationFor('app:channel-state', context);
    await main.reset(undefined, context);
    const resetAt = await main.commit((tx) => tx.latestEntryId(main.id), context);
    const resetFork = await main.fork(resetAt, { ownership: { kind: 'ownerless' } }, context);
    await root.commit(async (tx) => {
      const map = await tx.doc(mapToken, root.id);
      map.sessions[encodedSessionKey(`${APP_CHAT_SESSION_KEY}:t_reset`)] = resetFork.id;
      const doc = await tx.doc(AppState, appDoc.id);
      // Preserve round-2 enrollments even though their source key was not stored separately.
      delete doc.forks[`c${childChat.id}`].parentThread;
      const wrongId = 'send:too-late';
      doc.threads.find((entry) => entry.id === wrong.thread).origin.messageId = wrongId;
      doc.forks[`c${wrongChat.id}`].messageId = wrongId;
      const resetMessage = `answer:${resetAt}`;
      const timestamp = new Date().toISOString();
      doc.threads.push({ id: 't_reset', title: 'reset fork', origin: { thread: 'main', messageId: resetMessage }, archived: false, createdAt: timestamp, lastAt: timestamp });
      doc.forks[`c${resetFork.id}`] = { thread: 't_reset', parentThread: 'main', at: resetAt, messageId: resetMessage };
      doc.answerAnchors[resetMessage] = { thread: 'main', at: resetAt };
    }, context);
    await app.stop();
    await original.close();
    reopened = await openAppStore('fork-reopen', { directory: original.directory, cron: true, gatewayOptions });
    nextApp = startApp(reopened);
    const next = await connectV2(`http://127.0.0.1:${await nextApp.port}`, cookie);
    await assert.rejects(reopened.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:${wrong.thread}`, context), /forked conversation/u);
    await assert.rejects(reopened.gateway.conversationFor(`${APP_CHAT_SESSION_KEY}:t_reset`, context), /forked conversation/u);
    assert.equal((await request(next, 'send-child', 'send', { thread: nested.thread, key: 'child', text: 'side continuation' })).ok, true);
    await next.wait(() => next.events('settled').some((event) => event.key === 'child' && event.outcome === 'answered'), 'child answer');
    const frame = reopened.captured[0];
    assert.deepEqual(frame.messages.filter((message) => message.role === 'user').map((message) => message.content),
      ['context before fork', 'child prefix', 'side continuation']);
    assert.deepEqual(next.events('message').filter((event) => event.thread === nested.thread).map((event) => event.key), ['child', 'child']);
    assert.ok(frame.messages.some((message) => message.role === 'assistant' && message.content.some((part) => part.text === 'committed anchor answer')));
    const tools = async (key) => (await (await reopened.gateway.conversationFor(key, context)).agent(context)).tools.map((tool) => tool.name);
    assert.deepEqual(await tools(`${APP_CHAT_SESSION_KEY}:${nested.thread}`), await tools(APP_CHAT_SESSION_KEY));
    assert.ok((await tools(`${APP_CHAT_SESSION_KEY}:${nested.thread}`)).includes('cron'));
    await next.close();
  } finally {
    await nextApp?.stop();
    await reopened?.close();
    await app.stop();
    await original.close();
    await rm(original.directory, { recursive: true, force: true });
  }
});


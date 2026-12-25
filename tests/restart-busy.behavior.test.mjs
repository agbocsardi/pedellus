// Busy-restart protection: one host gate refuses `/restart` while live work would be interrupted.
//
// A refused restart must acknowledge nothing, tear nothing down and promise nothing, so the owner can
// finish or abort the work and ask again in the same process. A sleeping native timer is an armed
// schedule, not active work, so a configured cron job never keeps the gateway permanently busy.
// These checks use the real Gateway, a faux provider, a temporary workspace and the real private
// socket; no live runtime, store, configuration, credential or service is touched.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';

const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL('../', import.meta.url).pathname;
const modules = join(packageRoot, 'node_modules/@earendil-works');
const [
  { parseConfig },
  { openGateway },
  { renderBackgroundStatus },
  { CronJobsDoc },
  { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall },
  { BACKGROUND_CONTEXT },
  { prepareDataDirectory },
  { gatewaySocketPath, serveLocalGateway },
  { connectLocalGateway },
  { runTerminalConversation },
  {
    createRestartCoordinator,
    renderRestartDeferredMessage,
    renderRestartExpiredMessage,
    RESTART_ALREADY_SCHEDULED_MESSAGE,
    RESTART_BUSY_MESSAGE,
    RESTART_CANCELLED_MESSAGE,
    RESTART_NOTHING_TO_CANCEL,
    RestartBusyError,
  },
] = await Promise.all([
  import(new URL('../dist/config.js', import.meta.url).href),
  import(new URL('../dist/runtime.js', import.meta.url).href),
  import(new URL('../dist/background-status.js', import.meta.url).href),
  import(new URL('../dist/automation/cron.js', import.meta.url).href),
  import(`${modules}/pi-ai/dist/index.js`),
  import(`${modules}/chord/dist/context/index.js`),
  import(new URL('../dist/store.js', import.meta.url).href),
  import(new URL('../dist/local/server.js', import.meta.url).href),
  import(new URL('../dist/local/client.js', import.meta.url).href),
  import(new URL('../dist/terminal/index.js', import.meta.url).href),
  import(new URL('../dist/restart.js', import.meta.url).href),
]);

const context = BACKGROUND_CONTEXT;
const WAIT_MS = 15_000;
const PROVIDER = 'restart-fixture';
const MODEL = { provider: PROVIDER, modelId: 'synthetic' };
const SESSION = 'cli:restart-busy';
const RESTART_LINE = /^Restart: blocked by (\d+) active tasks? gateway-wide; finish or abort that work first$/m;

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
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
    if (message.role !== 'user') continue;
    return messageText(message);
  }
  return '';
}

async function fixtureWorkspace(label) {
  const directory = await mkdtemp(join(tmpdir(), `nanobot-restart-busy-${label}-`));
  const workspace = join(directory, 'workspace');
  const dataDir = join(directory, 'state');
  await mkdir(workspace, { recursive: true });
  return { directory, workspace, dataDir };
}

/** Real Gateway over a faux dispatcher; every model request is recorded. */
async function syntheticGateway(label, script, overrides = {}) {
  const fixture = await fixtureWorkspace(label);
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: MODEL.modelId, name: 'Synthetic restart model' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const calls = [];
  const dispatcher = (request, options) => {
    faux.appendResponses([dispatcher]);
    calls.push(lastUserText(request.messages));
    return script(request, options);
  };
  faux.setResponses([dispatcher]);
  const config = parseConfig({
    workspace: fixture.workspace,
    dataDir: fixture.dataDir,
    model: MODEL,
    allowedModels: [MODEL],
    toolAllowlist: ['read', 'write', 'edit'],
    episodeSummary: { enabled: false },
    ...overrides,
  }, fixture.directory);
  const gateway = await openGateway(config, context, { models });
  return { ...fixture, config, gateway, calls, faux };
}

async function cleanup(store, extra = async () => undefined) {
  try { await extra(); } catch { /* the test already reported its own failure */ }
  await store.gateway.close(context).catch(() => undefined);
  await rm(store.directory, { recursive: true, force: true });
}

function outputCapture() {
  const chunks = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { output, text: () => chunks.join('') };
}

function manualTimers() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    timers: {
      set(callback, ms) {
        const id = nextId++;
        scheduled.set(id, { callback, ms });
        return id;
      },
      clear(id) {
        scheduled.delete(id);
      },
    },
    size: () => scheduled.size,
    async runNext() {
      const first = scheduled.entries().next();
      if (first.done) throw new Error('no scheduled restart timer');
      const [id, entry] = first.value;
      scheduled.delete(id);
      entry.callback();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test('a busy restart is deferred and executes automatically once live work finishes', async () => {
  const events = [];
  let active = { interrupting: 2 };
  let clock = 1_000;
  const manual = manualTimers();
  const coordinator = createRestartCoordinator({
    activeWork: async () => active,
    context,
    teardown: () => events.push('teardown'),
    pollIntervalMs: 500,
    deferTimeoutMs: 5_000,
    now: () => clock,
    timers: manual.timers,
  });

  const first = await coordinator.request(async (outcome) => { events.push(`ack:${outcome.status}`); });
  assert.equal(first.status, 'deferred');
  assert.equal(first.activeTasks, 2);
  assert.equal(first.alreadyPending, undefined);
  assert.deepEqual(events, ['ack:deferred'], 'a deferred restart acknowledges once and does not tear down yet');
  assert.equal(coordinator.accepted(), false, 'a deferred restart is not tearing down yet');
  assert.equal(coordinator.state().status, 'deferred');
  assert.equal(manual.size(), 1, 'a single bounded poll timer is armed');

  // A second request while deferred reports alreadyPending without arming a second timer or tearing down.
  const second = await coordinator.request(async (outcome) => { events.push(`ack2:${outcome.status}:${outcome.alreadyPending}`); });
  assert.equal(second.status, 'deferred');
  assert.equal(second.alreadyPending, true);
  assert.equal(manual.size(), 1);
  assert.equal(coordinator.accepted(), false);

  // Poll while still busy: stays deferred and updates active count.
  clock += 500;
  active = { interrupting: 1 };
  await manual.runNext();
  assert.equal(coordinator.state().status, 'deferred');
  assert.equal(coordinator.state().activeTasks, 1);
  assert.equal(coordinator.accepted(), false);

  // Live work finishes: next poll executes teardown automatically without manual retry.
  clock += 500;
  active = { interrupting: 0 };
  await manual.runNext();
  assert.deepEqual(events, ['ack:deferred', 'ack2:deferred:true', 'teardown']);
  assert.equal(coordinator.accepted(), true);
  assert.equal(coordinator.state().status, 'restarting');
  assert.equal(manual.size(), 0);

  // A request after teardown started refuses without another ack or teardown.
  await assert.rejects(coordinator.request(async () => { events.push('again'); }), /already in progress/);
  assert.deepEqual(events, ['ack:deferred', 'ack2:deferred:true', 'teardown']);
});

test('a deferred restart can be cancelled cleanly and re-requested later', async () => {
  const events = [];
  const ended = [];
  let active = { interrupting: 1 };
  let clock = 1_000;
  const manual = manualTimers();
  const coordinator = createRestartCoordinator({
    activeWork: async () => active,
    context,
    teardown: () => events.push('teardown'),
    pollIntervalMs: 500,
    deferTimeoutMs: 5_000,
    now: () => clock,
    timers: manual.timers,
  });
  coordinator.onDeferredEnd((end) => ended.push(end));

  assert.equal(coordinator.cancel(), false, 'cancelling when idle is a no-op');
  const deferredOutcome = await coordinator.request();
  assert.equal(deferredOutcome.status, 'deferred');
  assert.equal(manual.size(), 1);

  assert.equal(coordinator.cancel(), true, 'cancelling a deferred restart succeeds');
  assert.equal(manual.size(), 0, 'cancellation clears the poll timer');
  assert.equal(coordinator.state().status, 'idle');
  assert.equal(coordinator.accepted(), false);
  assert.deepEqual(ended, [{ reason: 'cancelled' }]);
  assert.deepEqual(events, [], 'cancellation tears nothing down');

  // Once work finishes, a fresh /restart executes immediately.
  active = { interrupting: 0 };
  const immediate = await coordinator.request(async () => { events.push('ack'); });
  assert.equal(immediate.status, 'restarting');
  assert.deepEqual(events, ['ack', 'teardown']);
  assert.equal(coordinator.accepted(), true);
});

test('a deferred restart expires cleanly when live work exceeds the timeout bound', async () => {
  const events = [];
  const ended = [];
  let active = { interrupting: 2 };
  let clock = 1_000;
  const manual = manualTimers();
  const coordinator = createRestartCoordinator({
    activeWork: async () => active,
    context,
    teardown: () => events.push('teardown'),
    pollIntervalMs: 500,
    deferTimeoutMs: 1_000,
    now: () => clock,
    timers: manual.timers,
  });
  coordinator.onDeferredEnd((end) => ended.push(end));

  const outcome = await coordinator.request();
  assert.equal(outcome.status, 'deferred');
  clock += 500;
  await manual.runNext();
  assert.equal(coordinator.state().status, 'deferred');

  clock += 500;
  await manual.runNext();
  assert.equal(coordinator.state().status, 'idle');
  assert.equal(coordinator.accepted(), false);
  assert.equal(manual.size(), 0);
  assert.deepEqual(events, [], 'an expired deferred restart tears nothing down');
  assert.deepEqual(ended, [{ reason: 'expired', activeTasks: 2, timeoutMs: 1_000 }]);
  assert.match(renderRestartExpiredMessage(2, 1_000), /2 active tasks still active.*nothing was restarted/i);

  // Expiry leaves the coordinator reusable once work finishes.
  active = { interrupting: 0 };
  await coordinator.request(async () => { events.push('ack'); });
  assert.deepEqual(events, ['ack', 'teardown']);
  assert.equal(coordinator.accepted(), true);
});

test('concurrent restart checks do not acknowledge or tear down twice', { timeout: 5_000 }, async () => {
  const inspected = deferred();
  const events = [];
  const coordinator = createRestartCoordinator({
    activeWork: () => inspected.promise,
    context,
    teardown: () => events.push('teardown'),
  });
  const first = coordinator.request(async () => { events.push('ack'); });
  try {
    await assert.rejects(coordinator.request(), /already in progress/);
    assert.equal(coordinator.accepted(), false, 'inspection is not acceptance');
  } finally {
    inspected.resolve({ interrupting: 0 });
    await first;
  }
  assert.deepEqual(events, ['ack', 'teardown']);
});

test('a live generation blocks a restart, an armed timer does not, and idle succeeds', { timeout: 60_000 }, async (t) => {
  const entered = deferred();
  const release = deferred();
  let issued = false;
  const store = await syntheticGateway('gateway', async (request, options) => {
    const input = lastUserText(request.messages);
    if (input === 'schedule the reminder' && !issued) {
      issued = true;
      return fauxAssistantMessage([
        fauxToolCall('cron', {
          action: 'add',
          message: 'deliver the reminder',
          name: 'restart timer',
          at: new Date(Date.now() + 3_600_000).toISOString(),
        }, { id: 'cron-add' }),
      ], { stopReason: 'toolUse' });
    }
    if (input !== 'hold this turn') return fauxAssistantMessage('IDLE-RESULT');
    entered.resolve();
    await new Promise((resolve) => {
      const abort = () => resolve();
      if (options?.signal?.aborted) return abort();
      options.signal?.addEventListener('abort', abort, { once: true });
      release.promise.then(() => {
        options.signal?.removeEventListener('abort', abort);
        resolve();
      });
    });
    return fauxAssistantMessage('HELD-RESULT');
  }, { cron: { enabled: true } });
  t.after(() => cleanup(store, () => release.resolve()));

  const origin = await store.gateway.conversationFor(SESSION, context);
  const harness = store.gateway.harness;
  const events = [];
  const coordinator = createRestartCoordinator({
    activeWork: (ctx) => store.gateway.activeWork(ctx),
    context,
    teardown: () => events.push('teardown'),
    pollIntervalMs: 25,
  });
  t.after(() => coordinator.dispose());

  // One generation is genuinely in flight: the restart defers rather than interrupting or bouncing.
  const submission = await origin.submit({ type: 'input', content: 'hold this turn' }, context);
  await waitFor(() => store.calls.includes('hold this turn'), 'the held generation');
  await entered.promise;
  const busy = await store.gateway.activeWork(context);
  assert.ok(busy.interrupting >= 1, 'a running generation is active work');
  const busyStatus = await store.gateway.backgroundStatus(SESSION, context);
  assert.equal(busyStatus.active.interrupting, busy.interrupting, 'status reports the same active count');
  const busyText = renderBackgroundStatus(busyStatus).join('\n');
  assert.match(busyText, RESTART_LINE);
  assert.equal(JSON.stringify(busyStatus).includes('hold this turn'), false,
    'the status carries a count, never the turn text');

  const deferredOutcome = await coordinator.request(async (outcome) => { events.push(`ack:${outcome.status}`); });
  assert.equal(deferredOutcome.status, 'deferred');
  assert.deepEqual(events, ['ack:deferred'], 'deferred restart acknowledges without tearing down');
  assert.equal(coordinator.accepted(), false);
  // Cancel so we can also verify armed cron timer behavior before letting a restart execute.
  assert.equal(coordinator.cancel(), true);

  // Idle again: nothing is active and the same gate may restart.
  release.resolve();
  assert.equal((await submission.wait(context)).status, 'done');
  await origin.waitForIdle(context);
  await waitFor(async () => (await store.gateway.activeWork(context)).interrupting === 0, 'idle active work');
  const idleStatus = await store.gateway.backgroundStatus(SESSION, context);
  assert.deepEqual(idleStatus.active, { interrupting: 0 });
  assert.doesNotMatch(renderBackgroundStatus(idleStatus).join('\n'), /^Restart:/m);

  // An armed cron timer is sleeping, not active: it must not keep the gateway permanently busy.
  const scheduling = await origin.submit({ type: 'input', content: 'schedule the reminder' }, context);
  assert.equal((await scheduling.wait(context)).status, 'done');
  await origin.waitForIdle(context);
  const jobs = async () => (await harness.snapshot(CronJobsDoc, origin.id, context))?.jobs ?? [];
  await waitFor(async () => {
    const [job] = await jobs();
    if (job?.timerTaskId === null || job?.timerTaskId === undefined) return false;
    return (await harness.getTask(job.timerTaskId, context))?.state.status === 'sleeping';
  }, 'the armed sleeping timer');
  const timerStatus = await store.gateway.backgroundStatus(SESSION, context);
  assert.equal(timerStatus.cron.scheduled, 1, 'the job is scheduled');
  assert.deepEqual(timerStatus.active, { interrupting: 0 }, 'a sleeping timer is not active work');
  assert.doesNotMatch(renderBackgroundStatus(timerStatus).join('\n'), /^Restart:/m);

  await coordinator.request(async () => { events.push('ack'); });
  assert.deepEqual(events, ['ack:deferred', 'ack', 'teardown'], 'an armed timer does not block the restart');
  assert.equal(coordinator.accepted(), true);
  assert.equal(store.calls.includes('deliver the reminder'), false, 'nothing fired a model call');
});

test('the local CLI /restart defers while live work runs, supports /restart cancel, and executes automatically when work finishes', { timeout: 60_000 }, async (t) => {
  const entered = deferred();
  const release = deferred();
  const store = await syntheticGateway('socket', async (_request, options) => {
    entered.resolve();
    await new Promise((resolve) => {
      const abort = () => resolve();
      if (options?.signal?.aborted) return abort();
      options.signal?.addEventListener('abort', abort, { once: true });
      release.promise.then(() => {
        options.signal?.removeEventListener('abort', abort);
        resolve();
      });
    });
    return fauxAssistantMessage('HELD-RESULT');
  });
  const prepared = await prepareDataDirectory(store.config);
  const socketPath = gatewaySocketPath(prepared.canonicalDataDir);
  const events = [];
  const coordinator = createRestartCoordinator({
    activeWork: (ctx) => store.gateway.activeWork(ctx),
    context,
    teardown: () => events.push('teardown'),
    pollIntervalMs: 25,
  });
  const server = await serveLocalGateway({
    socketPath,
    gateway: store.gateway,
    context,
    tools: ['read', 'write', 'edit'],
    contextRefresh: false,
    presets: false,
    restart: {
      supported: true,
      request: (acknowledge) => coordinator.request(acknowledge),
      cancel: () => coordinator.cancel(),
    },
  });
  const client = await connectLocalGateway({ socketPath, conversation: 'restart-busy', context });
  t.after(() => cleanup(store, async () => {
    coordinator.dispose();
    release.resolve();
    await client.close();
    await server.close();
  }));

  const origin = await store.gateway.conversationFor(SESSION, context);
  const submission = await origin.submit({ type: 'input', content: 'hold this turn' }, context);
  await entered.promise;

  // First: /restart defers without bouncing or disconnecting; /restart cancel cancels it cleanly.
  const cancelled = outputCapture();
  await runTerminalConversation(client, context, {
    input: (async function* () { yield '/restart'; yield '/restart cancel'; yield '/restart cancel'; })(),
    output: cancelled.output,
    restart: (opts) => client.restart(context, opts),
  });
  assert.match(cancelled.text(), /Restart scheduled: waiting for 1 active task to finish before restarting/);
  assert.match(cancelled.text(), new RegExp(RESTART_CANCELLED_MESSAGE.replace('.', '\\.')));
  assert.match(cancelled.text(), new RegExp(RESTART_NOTHING_TO_CANCEL.replace('.', '\\.')));
  assert.deepEqual(events, [], 'cancelled deferred restart tore nothing down');
  assert.equal(coordinator.accepted(), false);

  // Second: /restart defers, and when the live turn completes it tears down automatically without manual retry.
  const scheduled = outputCapture();
  await runTerminalConversation(client, context, {
    input: (async function* () { yield '/restart'; })(),
    output: scheduled.output,
    restart: (opts) => client.restart(context, opts),
  });
  assert.equal(scheduled.text().trim(), renderRestartDeferredMessage(1));
  assert.deepEqual(events, [], 'still waiting while the generation is live');
  assert.equal(coordinator.accepted(), false);

  release.resolve();
  assert.equal((await submission.wait(context)).status, 'done');
  await origin.waitForIdle(context);
  await waitFor(() => events.includes('teardown'), 'deferred restart executes automatically after live work finishes');
  assert.deepEqual(events, ['teardown'], 'teardown runs exactly once');
  assert.equal(coordinator.accepted(), true);
});

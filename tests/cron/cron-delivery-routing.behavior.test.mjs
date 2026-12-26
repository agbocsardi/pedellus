// Opt-in per-job cron delivery routes (docs/CRON.md, "Delivery routes"). The probe runner is driven
// with local `node -e` commands only: no network and no device is ever probed. The gateway cases use
// a faux provider and never start a channel, so a routed record is asserted in the outbox it lands in
// and nothing is sent anywhere.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL('../../', import.meta.url).pathname;
const modules = join(packageRoot, 'node_modules/@earendil-works');
const [
  { parseConfig },
  { openGateway },
  { CronJobsDoc },
  { CronDeliveriesDoc, CronDeliveryFaultsDoc },
  { runCronRouteProbe, cronRouteRefusal },
  { BACKGROUND_CONTEXT },
  { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall },
] = await Promise.all([
  import(new URL('../../dist/config/index.js', import.meta.url).href),
  import(new URL('../../dist/gateway/index.js', import.meta.url).href),
  import(new URL('../../dist/automation/cron/cron.js', import.meta.url).href),
  import(new URL('../../dist/automation/cron/cron-delivery.js', import.meta.url).href),
  import(new URL('../../dist/gateway/hosts/cron-router.js', import.meta.url).href),
  import(`${modules}/chord/dist/context/index.js`),
  import(`${modules}/pi-ai/dist/index.js`),
]);

const context = BACKGROUND_CONTEXT;
const WAIT_MS = 15_000;
const APP = 'app:chat';
const TELEGRAM = 'telegram:111:chat:501';
const node = (script) => [process.execPath, '-e', script];

const ROUTES = {
  up: { origins: [APP], target: TELEGRAM, probe: { command: node('process.exit(0)'), timeoutMs: 5_000 } },
  down: { origins: [APP], target: TELEGRAM, probe: { command: node('process.exit(3)'), timeoutMs: 5_000 } },
  slow: { origins: [APP], target: TELEGRAM, probe: { command: node('setTimeout(() => {}, 20000)'), timeoutMs: 200 } },
  broken: { origins: [APP], target: TELEGRAM, probe: { command: ['/nonexistent/pedellus-probe'], timeoutMs: 1_000 } },
  urgent: { origins: [APP], target: TELEGRAM },
  'other-origin': { origins: ['app:chat:elsewhere'], target: TELEGRAM, probe: { command: node('process.exit(0)') } },
};

const base = (directory) => ({
  workspace: join(directory, 'workspace'),
  dataDir: join(directory, 'state'),
  model: { provider: 'cron-route', modelId: 'synthetic' },
  allowedModels: [{ provider: 'cron-route', modelId: 'synthetic' }],
  toolAllowlist: [],
  telegram: { tokenEnv: 'SYNTHETIC_TELEGRAM_TOKEN', allowFrom: ['501'] },
  app: { port: 43191, staticRoot: join(directory, 'static') },
});

test('route config is strict, optional and limited to enabled channels', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-cron-route-config-'));
  try {
    const raw = base(directory);
    assert.equal(parseConfig({ ...raw, cron: { enabled: true } }, directory).cron.routes, undefined);
    const parsed = parseConfig({ ...raw, cron: { enabled: true, routes: ROUTES } }, directory).cron.routes;
    assert.equal(parsed.urgent.probe, undefined);
    assert.equal(parsed['other-origin'].probe.timeoutMs, 5_000, 'default timeout');
    const bad = (routes) => () => parseConfig({ ...raw, cron: { enabled: true, routes } }, directory);
    assert.throws(bad({ x: { origins: [APP], target: APP } }), /must differ from its origins/);
    assert.throws(bad({ x: { origins: [], target: TELEGRAM } }), /origins must list/);
    assert.throws(bad({ x: { origins: [APP], target: 'telegram:1:channel-state' } }), /chat session key/);
    assert.throws(bad({ x: { origins: [APP], target: TELEGRAM, probe: { command: [] } } }), /probe.command/);
    assert.throws(bad({ x: { origins: [APP], target: TELEGRAM, probe: { command: ['a'], timeoutMs: 60_000 } } }), /timeoutMs/);
    assert.throws(bad({ x: { origins: [APP], target: TELEGRAM, extra: 1 } }), /not a recognized option/);
    assert.throws(bad({ 'bad name': { origins: [APP], target: TELEGRAM } }), /names must be/);

    // A route may not name a chat of a channel this configuration does not enable.
    await mkdir(raw.workspace, { recursive: true });
    const { telegram: _telegram, ...noTelegram } = raw;
    const config = parseConfig({ ...noTelegram, cron: { enabled: true, routes: { urgent: ROUTES.urgent } } }, directory);
    await assert.rejects(openGateway(config, context, { models: createModels() }), /only name chats of enabled channels/);

    assert.equal(cronRouteRefusal(parsed, { name: 'urgent', mode: 'direct' }, APP), undefined);
    assert.match(cronRouteRefusal(parsed, { name: 'urgent', mode: 'probe' }, APP), /no reachability probe/);
    assert.match(cronRouteRefusal(parsed, { name: 'other-origin', mode: 'probe' }, APP), /may not use/);
    assert.match(cronRouteRefusal(parsed, { name: 'missing', mode: 'direct' }, APP), /configured delivery route/);
    assert.match(cronRouteRefusal(undefined, { name: 'up', mode: 'direct' }, APP), /configured delivery route/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the probe is bounded, shell-free and sees no gateway secrets', { timeout: 10_000 }, async () => {
  const signal = new AbortController().signal;
  assert.equal(await runCronRouteProbe({ command: node('process.exit(0)'), timeoutMs: 5_000 }, signal), 'reachable');
  assert.equal(await runCronRouteProbe({ command: node('process.exit(2)'), timeoutMs: 5_000 }, signal), 'unreachable');
  assert.equal(await runCronRouteProbe({ command: ['/nonexistent/pedellus-probe'], timeoutMs: 1_000 }, signal), 'probe failed');
  const started = Date.now();
  assert.equal(await runCronRouteProbe({ command: node('setTimeout(() => {}, 20000)'), timeoutMs: 200 }, signal), 'timeout');
  assert.ok(Date.now() - started < 3_000, 'the deadline kills the probe');
  // Arguments are passed verbatim, never through a shell.
  assert.equal(await runCronRouteProbe({ command: node('process.exit(process.argv[1] === "$(false);x" ? 0 : 1)').concat('$(false);x'), timeoutMs: 5_000 }, signal), 'reachable');
  process.env.PEDELLUS_ROUTE_TEST_SECRET = 'not-for-probes';
  try {
    assert.equal(await runCronRouteProbe({ command: node('process.exit(process.env.PEDELLUS_ROUTE_TEST_SECRET === undefined ? 0 : 1)'), timeoutMs: 5_000 }, signal), 'reachable');
  } finally {
    delete process.env.PEDELLUS_ROUTE_TEST_SECRET;
  }
  const aborted = new AbortController();
  const pending = runCronRouteProbe({ command: node('setTimeout(() => {}, 20000)'), timeoutMs: 20_000 }, aborted.signal);
  aborted.abort();
  assert.equal(await pending, 'probe failed', 'closing the gateway kills an in-flight probe');
});

/** Resolve once `check()` holds, re-checking after every commit; bounded, no sleeps. */
async function waitFor(harness, check, label) {
  if (await check()) return;
  await new Promise((resolve, reject) => {
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      observer.detach();
      if (error === undefined) resolve(); else reject(error);
    };
    const timer = setTimeout(() => finish(new Error(`timed out waiting for ${label}`)), WAIT_MS);
    const observer = harness.observeCommits({
      advance: () => { check().then((ok) => { if (ok) finish(); }, finish); },
      end: () => {},
    });
    check().then((ok) => { if (ok) finish(); }, finish);
  });
}

const textOf = (message) => typeof message?.content === 'string'
  ? message.content
  : (message?.content ?? []).map((part) => part.text ?? '').join('');

/** Answers by transcript: the owner's request schedules every case, a tool result acknowledges, an occurrence answers. */
function responder(calls) {
  return (transcript) => {
    const last = transcript.messages.at(-1);
    if (last?.role === 'toolResult') return fauxAssistantMessage('Scheduled.');
    const text = textOf(last);
    if (text.includes('schedule the routing cases')) {
      return fauxAssistantMessage(calls.map((args, index) => fauxToolCall('cron', { action: 'add', after_seconds: 1, ...args }, { id: `route-call-${index}` })), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage(`Reminder: ${text}`);
  };
}

async function open(directory, routes) {
  const faux = fauxProvider({ provider: 'cron-route', models: [{ id: 'synthetic', name: 'Synthetic' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const config = parseConfig({ ...base(directory), cron: { enabled: true, ...(routes === undefined ? {} : { routes }) } }, directory);
  const gateway = await openGateway(config, context, { models });
  return { gateway, faux };
}

const deliveries = async (gateway, conversationId) =>
  (await gateway.harness.snapshot(CronDeliveriesDoc, conversationId, context))?.deliveries ?? [];

test('routed results are decided once: reachable stays, unreachable/timeout/failed/direct move to the target', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nanobot-cron-route-'));
  await mkdir(join(directory, 'workspace'));
  let gateway;
  try {
    let faux;
    ({ gateway, faux } = await open(directory, ROUTES));
    const app = await gateway.conversationFor(APP, context);
    const telegram = await gateway.conversationFor(TELEGRAM, context);
    const calls = [
      { message: 'ROUTE-UP', route: 'up' },
      { message: 'ROUTE-DOWN', route: 'down', route_mode: 'probe' },
      { message: 'ROUTE-SLOW', route: 'slow' },
      { message: 'ROUTE-BROKEN', route: 'broken' },
      { message: 'ROUTE-URGENT', route: 'urgent', route_mode: 'direct' },
      { message: 'ROUTE-NONE' },
      { message: 'ROUTE-SILENT', route: 'down', silent: true },
      // Refused at add: nothing is scheduled for these.
      { message: 'REFUSED-NO-PROBE', route: 'urgent' },
      { message: 'REFUSED-ORIGIN', route: 'other-origin' },
      { message: 'REFUSED-UNKNOWN', route: 'missing', route_mode: 'direct' },
      { message: 'REFUSED-MODE', route_mode: 'direct' },
    ];
    faux.setResponses(Array.from({ length: 30 }, () => responder(calls)));
    const submission = await app.submit({ type: 'input', content: 'schedule the routing cases', requestId: 'route-request' }, context);
    assert.equal((await submission.wait(context)).status, 'done');
    await app.waitForIdle(context);

    const jobs = (await gateway.harness.snapshot(CronJobsDoc, app.id, context)).jobs;
    assert.deepEqual(jobs.map((job) => job.message).sort(),
      ['ROUTE-BROKEN', 'ROUTE-DOWN', 'ROUTE-NONE', 'ROUTE-SILENT', 'ROUTE-SLOW', 'ROUTE-UP', 'ROUTE-URGENT']);
    const byMessage = Object.fromEntries(jobs.map((job) => [job.message, job]));
    assert.deepEqual(byMessage['ROUTE-UP'].route, { name: 'up', mode: 'probe' });
    assert.deepEqual(byMessage['ROUTE-URGENT'].route, { name: 'urgent', mode: 'direct' });
    assert.equal(Object.hasOwn(byMessage['ROUTE-NONE'], 'route'), false, 'an unrouted job keeps the historical shape');

    const recordOf = (records, message) => records.find((record) => record.id.startsWith(`cron:${byMessage[message].id}:`));
    // Six results (the silent success queues nothing), each decided out of `routing`.
    await waitFor(gateway.harness, async () => {
      const records = await deliveries(gateway, app.id);
      return records.length === 6 && records.every((record) => record.status !== 'routing');
    }, 'every routed result decided');

    const origin = await deliveries(gateway, app.id);
    const target = await deliveries(gateway, telegram.id);
    const up = recordOf(origin, 'ROUTE-UP');
    assert.equal(up.status, 'pending');
    assert.equal(up.routed.to, 'origin');
    assert.equal(up.routed.reason, 'reachable');
    assert.equal(recordOf(target, 'ROUTE-UP'), undefined, 'a reachable origin is never also sent to the target');
    for (const [message, reason] of [['ROUTE-DOWN', 'unreachable'], ['ROUTE-SLOW', 'timeout'], ['ROUTE-BROKEN', 'probe failed'], ['ROUTE-URGENT', 'direct']]) {
      const moved = recordOf(origin, message);
      assert.equal(moved.status, 'rerouted', message);
      assert.deepEqual({ to: moved.routed.to, reason: moved.routed.reason, sessionKey: moved.routed.sessionKey },
        { to: 'target', reason, sessionKey: TELEGRAM }, message);
      const copy = recordOf(target, message);
      assert.equal(copy.status, 'pending', message);
      assert.equal(copy.sessionKey, TELEGRAM);
      assert.equal(copy.reroutedFrom, APP);
      assert.equal(copy.text, moved.text, 'the full text moves');
      assert.equal(copy.text, `Reminder: ${message}`);
    }
    const plain = recordOf(origin, 'ROUTE-NONE');
    assert.equal(plain.status, 'pending');
    assert.equal(plain.routed, undefined);
    assert.equal(plain.route, undefined);
    assert.equal(recordOf(origin, 'ROUTE-SILENT'), undefined, 'a silent success is never queued or routed');
    assert.equal(target.length, 4);

    for (const job of jobs) {
      if (job.timerTaskId !== null) {
        await gateway.harness.abortTask(job.timerTaskId, context);
        await gateway.harness.waitForTask(job.timerTaskId, context);
      }
    }
    await gateway.close(context);
    gateway = undefined;

    // A restart neither re-decides a decided record nor duplicates a target copy. An undecided
    // record left behind (a crash before the decision commit) is decided exactly once; one whose
    // route is no longer configured falls back to its origin with a recorded fault.
    // The same reopen covers a target that was never mapped and a probe the configuration dropped
    // after a job chose probe mode.
    const { up: _up, ...withoutUp } = ROUTES;
    ({ gateway } = await open(directory, {
      ...withoutUp,
      slow: { origins: [APP], target: TELEGRAM },
      unmapped: { origins: [APP], target: 'telegram:111:chat:777' },
    }));
    const jobId = byMessage['ROUTE-UP'].id;
    const routing = (at, text, route) =>
      ({ id: `cron:${jobId}:${at}`, sessionKey: APP, text, createdAtMs: at, status: 'routing', nextChunkIndex: 0, route });
    await gateway.harness.commit(async (tx) => {
      const doc = await tx.doc(CronDeliveriesDoc, app.id);
      doc.deliveries.push(
        routing(1, 'Left behind', { name: 'down', mode: 'probe' }),
        routing(2, 'Route gone', { name: 'up', mode: 'probe' }),
        routing(3, 'Never mapped', { name: 'unmapped', mode: 'direct' }),
        routing(4, 'Probe dropped', { name: 'slow', mode: 'probe' }),
      );
    }, context);
    await waitFor(gateway.harness, async () => (await deliveries(gateway, app.id)).every((record) => record.status !== 'routing'), 'reopened routing decided');
    const reopenedOrigin = await deliveries(gateway, app.id);
    const reopenedTarget = await deliveries(gateway, telegram.id);
    assert.equal(reopenedOrigin.find((record) => record.id === `cron:${jobId}:1`).status, 'rerouted');
    assert.equal(reopenedTarget.filter((record) => record.id === `cron:${jobId}:1`).length, 1);
    const gone = reopenedOrigin.find((record) => record.id === `cron:${jobId}:2`);
    assert.equal(gone.status, 'pending');
    assert.equal(gone.routed.reason, 'route unavailable');
    assert.equal(reopenedTarget.some((record) => record.id === `cron:${jobId}:2`), false);
    const faults = (await gateway.harness.snapshot(CronDeliveryFaultsDoc, app.id, context)).faults;
    const faulted = (at, message) => faults.some((fault) => fault.jobId === jobId && fault.scheduledAtMs === at && fault.message === message);
    assert.ok(faulted(2, 'delivery route is no longer configured; returned to origin'));
    const unmapped = reopenedOrigin.find((record) => record.id === `cron:${jobId}:3`);
    assert.equal(unmapped.status, 'pending');
    assert.equal(unmapped.routed.reason, 'route unavailable');
    assert.ok(faulted(3, 'delivery route target is not a mapped chat; returned to origin'));
    const dropped = reopenedOrigin.find((record) => record.id === `cron:${jobId}:4`);
    assert.equal(dropped.status, 'rerouted');
    assert.equal(dropped.routed.reason, 'probe failed');
    assert.ok(faulted(4, 'delivery route has no probe any more; sent to its target'));
    assert.equal(reopenedTarget.length, 6, 'earlier copies are untouched and none is duplicated');
    for (const record of origin) {
      assert.equal(reopenedOrigin.find((entry) => entry.id === record.id).status, record.status, 'no decided record changes');
    }
    await gateway.close(context);
    gateway = undefined;

    // With every route removed no router interval runs, but a record an earlier configuration left
    // in `routing` is still returned to its origin once at open instead of being stranded.
    ({ gateway } = await open(directory, undefined));
    await gateway.harness.commit(async (tx) => {
      (await tx.doc(CronDeliveriesDoc, app.id)).deliveries.push(routing(5, 'No routes left', { name: 'down', mode: 'probe' }));
    }, context);
    await gateway.close(context);
    gateway = undefined;
    ({ gateway } = await open(directory, undefined));
    await waitFor(gateway.harness, async () =>
      (await deliveries(gateway, app.id)).find((record) => record.id === `cron:${jobId}:5`)?.status === 'pending', 'stranded record returned');
    const stranded = (await deliveries(gateway, app.id)).find((record) => record.id === `cron:${jobId}:5`);
    assert.equal(stranded.routed.reason, 'route unavailable');
    assert.equal((await deliveries(gateway, telegram.id)).length, 6, 'nothing new reaches the target');
  } finally {
    if (gateway !== undefined) await gateway.close(context).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

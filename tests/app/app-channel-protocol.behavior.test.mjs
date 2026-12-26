// App channel protocol basics: pairing, authentication close codes, hello/replay/ack, idempotent
// send, a full turn (echo, preview, answer, settled), reconnect, controls, revocation and oversize
// frames over the real loopback listener with a synthetic client.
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

test('the app config block is opt-in, strict and loopback-only', { timeout: 10_000 }, () => {
  const parsed = parseConfig({
    ...WORKSPACE_BASE,
    app: { port: 43190, staticRoot: '/tmp/synthetic-pwa' },
  }, '/tmp/synthetic');
  assert.deepEqual(parsed.app, { port: 43190, staticRoot: '/tmp/synthetic-pwa', autoArchiveDays: 14, agentName: 'Pedellus' });
  for (const autoArchiveDays of [0, -1, 1.5, '14', null]) {
    assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 43190, staticRoot: '/p', autoArchiveDays } }, '/tmp'), /app\.autoArchiveDays/u);
  }
  assert.equal(parseConfig({ ...WORKSPACE_BASE, app: { port: 43190, staticRoot: '/p', agentName: 'Work Bench' } }, '/tmp').app.agentName, 'Work Bench');
  for (const agentName of ['', 'x'.repeat(41), 'bad\nname', 7]) {
    assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 43190, staticRoot: '/p', agentName } }, '/tmp'), /app\.agentName/u);
  }
  assert.equal(parseConfig({ ...WORKSPACE_BASE, app: { port: 43190, staticRoot: '/p', avatarDir: '/srv//avatars/../avatars/' } }, '/tmp').app.avatarDir, '/srv/avatars');
  for (const avatarDir of ['', '   ', 'avatars', 7]) {
    assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 43190, staticRoot: '/p', avatarDir } }, '/tmp'), /app\.avatarDir/u);
  }
  // Absent stays absent: nothing about the app channel is configured or loaded.
  assert.equal(parseConfig({ ...WORKSPACE_BASE }, '/tmp/synthetic').app, undefined);

  assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 43190, staticRoot: '/p', host: '0.0.0.0' } }, '/tmp'),
    /not a recognized option/u, 'no other bind is configurable');
  assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { staticRoot: '/p' } }, '/tmp'), /app\.port/u);
  assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 0, staticRoot: '/p' } }, '/tmp'), /app\.port/u);
  assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 43190 } }, '/tmp'), /app\.staticRoot/u);
  assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 43190, staticRoot: 'pwa' } }, '/tmp'), /absolute/u);
  assert.throws(() => parseConfig({ ...WORKSPACE_BASE, app: { port: 70000, staticRoot: '/p' } }, '/tmp'), /app\.port/u);

  // The adapter itself may take an ephemeral port (offline checks); the config never may.
  assert.doesNotThrow(() => validateOptions({ port: 0, staticRoot: '/p', avatarDir: '/avatars' }));
  assert.throws(() => validateOptions({ port: 70000, staticRoot: '/p' }), /port/u);
  assert.throws(() => validateOptions({ port: 43190, staticRoot: 'pwa' }), /absolute/u);
  assert.throws(() => validateOptions({ port: 43190, staticRoot: '/p', avatarDir: 'avatars' }), /avatarDir/u);
});

test('static files are served with safe paths, correct types and no-store for sw.js', { timeout: 15_000 }, async () => {
  await withChannel('static', {}, async ({ base }) => {
    const index = await fetch(`${base}/`);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await index.text(), /synthetic app/u);

    const sw = await fetch(`${base}/sw.js`);
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get('cache-control'), 'no-store');
    assert.equal(sw.headers.get('content-type'), 'text/javascript; charset=utf-8');

    assert.equal((await fetch(`${base}/style.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal((await fetch(`${base}/icons/icon.png`)).headers.get('content-type'), 'image/png');
    assert.equal((await fetch(`${base}/manifest.webmanifest`)).status, 200);
    assert.equal((await fetch(`${base}/missing.js`)).status, 404);

    // Undici (like a browser) normalizes dot segments before sending, so traversal never reaches
    // the server through fetch; the unnormalized forms are refused by `resolveStaticPath` below.
    assert.equal((await fetch(`${base}/../etc/passwd`)).status, 404);
    assert.equal((await fetch(`${base}/%2e%2e/etc/passwd`)).status, 404);
    assert.equal((await fetch(`${base}/icons/../app.js`)).status, 200);
    assert.equal((await fetch(`${base}//app.js`)).status, 400, 'an empty segment is refused');
    assert.equal((await fetch(`${base}/icons/`)).status, 400, 'directories are not listed');

    // The raw unnormalized forms a hostile client could write are refused before any fs call.
    assert.equal(resolveStaticPath('/../etc/passwd'), undefined);
    assert.equal(resolveStaticPath('/icons/../app.js'), undefined);
    assert.equal(resolveStaticPath('/%2e%2e/etc/passwd'), undefined);
    assert.equal(resolveStaticPath('//app.js'), undefined);
    assert.equal(resolveStaticPath('/a%2f..%2f..%2fetc'), undefined, 'an encoded separator is not structure');
    assert.deepEqual(resolveStaticPath('/'), { segments: [] });
    assert.deepEqual(resolveStaticPath('/icons/icon.png'), { segments: ['icons', 'icon.png'] });
    assert.equal(resolveStaticPath('/x?query=1').segments[0], 'x');
    assert.equal(staticMimeType('sw.js'), 'text/javascript; charset=utf-8');
    assert.equal(staticMimeType('unknown.bin'), 'application/octet-stream');

    const head = await fetch(`${base}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal((await fetch(`${base}/`, { method: 'PUT' })).status, 405);
  });
});

test('pairing creates one single-use code that redeems into a hashed device', { timeout: 15_000 }, async () => {
  await withChannel('pairing', {}, async ({ store, app, base }) => {
    const created = await store.gateway.appConsole.console().pair('phone');
    assert.equal('refused' in created, false);
    assert.match(created.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/u);
    assert.ok(created.expiresAtMs > app.clock.now);

    // Input is case-insensitive; the cookie carries exactly the protocol's attributes.
    const exchange = await postPair(base, created.code.toLowerCase(), 'phone');
    assert.equal(exchange.status, 204);
    assert.match(exchange.cookie, /HttpOnly; Secure; SameSite=Strict; Path=\/v1; Max-Age=34560000$/u);

    const devices = await store.gateway.appConsole.console().devices();
    assert.deepEqual(devices.map((device) => device.label), ['phone']);
    // The token exists only in the cookie: the durable record holds its hash.
    const state = await appState(store.gateway);
    assert.equal(state.devices.length, 1);
    assert.match(state.devices[0].tokenHash, /^[0-9a-f]{64}$/u);
    assert.equal(state.devices[0].tokenHash.includes(exchange.cookie.split('=')[1]), false);

    // Single use: the same code never redeems again.
    assert.equal((await postPair(base, created.code, 'phone')).status, 401);
    // A labelled code answers only to its own label.
    const labelled = await store.gateway.appConsole.console().pair('tablet');
    assert.equal((await postPair(base, labelled.code, 'other')).status, 401);
    assert.equal((await postPair(base, labelled.code, 'tablet')).status, 204);
  });
});

test('malformed bodies and bad codes are refused with fixed errors', { timeout: 15_000 }, async () => {
  await withChannel('bad-codes', {}, async ({ base }) => {
    const malformed = await fetch(`${base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"code": ',
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: 'bad_request' });

    assert.equal((await postPair(base, 'ABCD234', 'phone')).status, 400);
    assert.equal((await postPair(base, 'ABCD23I5', 'phone')).status, 400, 'the alphabet excludes I');
    assert.equal((await postPair(base, 'ABCD23O5', 'phone')).status, 400, 'the alphabet excludes O');
    assert.equal((await postPair(base, 'ABCD2345', ' phone')).status, 400, 'a label never starts or ends with a space');
    assert.equal((await postPair(base, 'ABCD2345', 'phone')).status, 401);
    const invalid = await postPair(base, 'ABCD2345', 'phone');
    assert.deepEqual(invalid.body, { error: 'invalid_code' });

    const oversized = await fetch(`${base}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"code":"${'x'.repeat(300_000)}"}`,
    });
    assert.equal(oversized.status, 400);
  });
});

test('an expired code is refused and five failures rate-limit the next minute', { timeout: 15_000 }, async () => {
  await withChannel('expiry-rate', {}, async ({ store, app, base }) => {
    const created = await store.gateway.appConsole.console().pair('phone');
    app.clock.now += APP_LIMITS.pairTtlMs + 1_000;
    assert.equal((await postPair(base, created.code, 'phone')).status, 401, 'an expired code must not redeem');

    const fresh = await store.gateway.appConsole.console().pair('tablet');
    for (let attempt = 0; attempt < APP_LIMITS.pairRateMax; attempt += 1) {
      assert.equal((await postPair(base, 'ZZZZ9999', `bad${attempt}`)).status, 401);
    }
    // More than five failures inside one minute: the next attempt is refused without consuming.
    const limited = await postPair(base, fresh.code, 'tablet');
    assert.equal(limited.status, 429);
    assert.deepEqual(limited.body, { error: 'rate_limited' });
    // The window is rolling: once it passes, the same still-unused code redeems.
    app.clock.now += APP_LIMITS.pairRateWindowMs + 1_000;
    assert.equal((await postPair(base, fresh.code, 'tablet')).status, 204);
    assert.equal((await store.gateway.appConsole.console().devices()).length, 1);
  });
});

test('unauthenticated and revoked streams complete the upgrade then close 4401', { timeout: 15_000 }, async () => {
  await withChannel('auth-codes', {}, async ({ store, base }) => {
    const anonymous = deviceClient(base, undefined);
    await until(() => anonymous.closed.code !== undefined, 'unpaired close');
    assert.equal(anonymous.closed.code, 4401);
    await anonymous.close();

    const forged = deviceClient(base, 'durable_device=forged-token');
    await until(() => forged.closed.code !== undefined, 'unknown token close');
    assert.equal(forged.closed.code, 4401);
    await forged.close();

    const cookie = await pairedDevice(store, base, 'phone');
    const live = deviceClient(base, cookie);
    await live.open();
    live.send({ type: 'req', id: 'r1', op: 'hello', v: 2, cursor: null });
    await live.wait(() => live.response('r1') !== undefined, 'hello reply');

    // The same device opening a newer stream replaces the old one.
    const newer = deviceClient(base, cookie);
    await newer.open();
    await until(() => live.closed.code !== undefined, 'the older stream is replaced');
    assert.equal(live.closed.code, 4409);
    newer.send({ type: 'req', id: 'r1', op: 'hello', v: 2, cursor: null });
    await newer.wait(() => newer.response('r1') !== undefined, 'the newer stream answers');

    assert.equal(await store.gateway.appConsole.console().revoke('phone'), 'revoked');
    assert.equal(await store.gateway.appConsole.console().revoke('phone'), 'missing');
    const revoked = deviceClient(base, cookie);
    await until(() => revoked.closed.code !== undefined, 'revoked token close');
    assert.equal(revoked.closed.code, 4401);
    await revoked.close();
  });
});

test('hello replays the durable log in bounded batches, answers later hellos and trims on ack', { timeout: 20_000 }, async () => {
  // Seed the log before the adapter starts, exactly as an earlier session of this channel would
  // have left it; the adapter then serves it from its own recovery snapshot.
  const store = await openAppStore('replay', {});
  await seedEvents(store.gateway, 600);
  const app = startApp(store);
  const base = `http://127.0.0.1:${await app.port}`;
  try {
    const cookie = await pairedDevice(store, base, 'phone');
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.events('message').length >= APP_LIMITS.replayBatch, 'first replay batch');
    const hello = device.response('h1');
    assert.equal(hello.ok, true);
    assert.equal(hello.v, 2);
    assert.equal(hello.agent, 'Pedellus');
    assert.equal(hello.device, 'phone');
    assert.equal(hello.head, 600);
    assert.equal(device.events('message').length, APP_LIMITS.replayBatch, 'replay is bounded at 500');
    assert.equal(device.events('message')[0].cursor, 1, 'replay is oldest first');
    assert.equal(device.events('message')[0].text, 'seeded event 1');

    // A later hello on the same open stream is answered normally and replays the next batch.
    device.send({ type: 'req', id: 'h2', op: 'hello', v: 2, cursor: 500 });
    await device.wait(() => device.response('h2') !== undefined && device.events('message').length >= 600,
      'the continued batch');
    assert.equal(device.response('h2').ok, true);
    assert.equal(device.events('message').length, 600);
    assert.equal(device.events('message').at(-1).cursor, 600);

    // The acknowledged prefix is trimmed durably; a replay from below the floor repeats nothing.
    device.send({ type: 'req', id: 'a1', op: 'ack', cursor: 600 });
    await device.wait(() => device.response('a1') !== undefined, 'ack reply');
    const state = await appState(store.gateway);
    const deviceId = Object.keys(state.acks)[0];
    assert.equal(state.acks[deviceId], 600);
    assert.equal(state.events.length, 0, 'acked events were trimmed');
    device.send({ type: 'req', id: 'h3', op: 'hello', v: 2, cursor: 1 });
    await device.wait(() => device.response('h3') !== undefined, 'post-ack hello');
    assert.equal(device.events('message').length, 600, 'the trimmed prefix did not replay again');
    await device.close();
  } finally {
    await app.stop();
    await store.close();
  }
});

test('send is idempotent by key: one echo, one turn, one settlement', { timeout: 20_000 }, async () => {
  await withChannel('idempotent', {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'hello there' });
    await device.wait(() => device.response('s1') !== undefined, 'first send reply');
    assert.deepEqual(device.response('s1').duplicate, false);
    device.send({ type: 'req', id: 's2', op: 'send', key: 'k1', text: 'hello there' });
    await device.wait(() => device.response('s2') !== undefined, 'duplicate send reply');
    assert.deepEqual(device.response('s2').duplicate, true, 'a repeated key admits nothing');

    await device.wait(() => device.events('settled').length === 1, 'the one turn settled');
    assert.equal(store.captured.length, 1, 'a duplicate key became a second turn');
    const users = device.events('message').filter((event) => event.role === 'user');
    assert.equal(users.length, 1);
    assert.equal(users[0].key, 'k1');
    const settled = device.events('settled')[0];
    assert.deepEqual({ key: settled.key, outcome: settled.outcome }, { key: 'k1', outcome: 'answered' });
    assert.match(store.captured[0].messages.at(-1).content, /hello there/u);

    // A malformed send is a fixed reply, never a turn; an over-bound text is `too_large`.
    device.send({ type: 'req', id: 's3', op: 'send', key: 'k2', text: '' });
    await device.wait(() => device.response('s3') !== undefined, 'empty send reply');
    assert.equal(device.response('s3').error, 'bad_request');
    device.send({ type: 'req', id: 's4', op: 'send', key: 'bad key!', text: 'x' });
    await device.wait(() => device.response('s4') !== undefined, 'bad key reply');
    assert.equal(device.response('s4').error, 'bad_request');
    device.send({ type: 'req', id: 's5', op: 'send', key: 'k3', text: 'x'.repeat(16_001) });
    await device.wait(() => device.response('s5') !== undefined, 'over-bound send reply');
    assert.equal(device.response('s5').ok, false);
    assert.equal(device.response('s5').error, 'too_large');
    await device.close();
  });
});

test('an interrupted send acknowledgement leaves the durable echo as the receipt and a resend is duplicate', { timeout: 30_000 }, async () => {
  await withChannel('interrupted-ack', {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const first = deviceClient(base, cookie);
    await first.open();
    first.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await first.wait(() => first.response('h1') !== undefined, 'hello reply');

    // The ordinary receipt boundary: the send reply admits the key and the durable echo follows.
    first.send({ type: 'req', id: 's0', op: 'send', key: 'visible-ack', text: 'ordinary send' });
    await first.wait(() => first.response('s0') !== undefined, 'ordinary send reply');
    assert.deepEqual(first.response('s0'), { type: 'res', id: 's0', ok: true, duplicate: false });
    await first.wait(() => first.events('message').some((event) => event.role === 'user' && event.key === 'visible-ack') &&
      first.events('settled').some((event) => event.key === 'visible-ack' && event.outcome === 'answered'),
      'ordinary echo and settlement');

    // Pause the client's inbound socket so the gateway can commit acceptance and write the echo and
    // the ok reply while this client reads neither. The connection is then dropped hard.
    first.socket._socket.pause();
    first.send({ type: 'req', id: 's1', op: 'send', key: 'dropped-ack', text: 'accepted before the ack was read' });
    await untilAsync(async () => {
      const state = await appState(store.gateway);
      return state.sendKeys.some((entry) => entry.key === 'dropped-ack') &&
        state.events.filter((event) => event.event === 'message' && event.id === 'send:dropped-ack').length === 1;
    }, 'server accepted the send durably');
    assert.equal(first.response('s1'), undefined, 'the interrupted client never read the ok reply');
    assert.equal(first.events('message').some((event) => event.key === 'dropped-ack'), false,
      'the interrupted client also missed the durable echo on the dead stream');
    first.socket.terminate();
    await first.wait(() => first.closed.code !== undefined, 'interrupted stream closed');

    // The turn settles while the original client is gone; its settlement is durable in the log.
    await untilAsync(async () => {
      const state = await appState(store.gateway);
      return state.pending.length === 0 &&
        state.events.some((event) => event.event === 'settled' && event.key === 'dropped-ack' && event.outcome === 'answered');
    }, 'interrupted send settled');
    assert.equal(store.captured.length, 2, 'each admitted key ran exactly one turn');

    // A reconnect replays the durable echo and the terminal settlement without any send reply.
    const second = deviceClient(base, cookie);
    await second.open();
    second.send({ type: 'req', id: 'h2', op: 'hello', v: 2, cursor: null });
    await second.wait(() => second.response('h2') !== undefined, 'reconnect hello reply');
    await second.wait(() => second.events('message').some((event) => event.role === 'user' && event.key === 'dropped-ack') &&
      second.events('settled').some((event) => event.key === 'dropped-ack'), 'replayed echo and settlement');
    assert.equal(second.events('message').filter((event) => event.role === 'user' && event.key === 'dropped-ack').length, 1,
      'the durable echo is the receipt boundary');
    const droppedSettled = second.events('settled').filter((event) => event.key === 'dropped-ack');
    assert.equal(droppedSettled.length, 1, 'one terminal settlement');
    assert.equal(droppedSettled[0].outcome, 'answered');

    // The client did not observe admission, so it resends under the same key: duplicate true,
    // no second echo, no second pending record, no second turn.
    second.send({ type: 'req', id: 's2', op: 'send', key: 'dropped-ack', text: 'accepted before the ack was read' });
    await second.wait(() => second.response('s2') !== undefined, 'resend reply');
    assert.deepEqual(second.response('s2'), { type: 'res', id: 's2', ok: true, duplicate: true });
    await second.wait(() => second.events('message').filter((event) => event.role === 'user' && event.key === 'dropped-ack').length === 1 &&
      second.events('settled').filter((event) => event.key === 'dropped-ack').length === 1, 'resend admitted nothing');
    const finalState = await appState(store.gateway);
    assert.equal(finalState.events.filter((event) => event.event === 'message' && event.id === 'send:dropped-ack').length, 1);
    assert.equal(finalState.events.filter((event) => event.event === 'settled' && event.key === 'dropped-ack').length, 1);
    assert.equal(finalState.sendKeys.filter((entry) => entry.key === 'dropped-ack').length, 1);
    assert.equal(store.captured.length, 2, 'the resend started no second model turn');
    await second.close();
  });
});

test('a full turn echoes, previews, answers and settles in protocol order', { timeout: 30_000 }, async () => {
  await withChannel('full-turn', { streamTokensPerSecond: 40 }, async ({ store, base }) => {
    store.setAnswer(Array.from({ length: 24 }, (_, index) => `answer line ${index}`).join(' '));
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'stream me an answer' });
    await device.wait(() => device.response('s1') !== undefined, 'send admitted');
    // The answer streams slowly, so at least one preview and one thinking status must appear.
    await device.wait(() => device.events('preview').length > 0 && device.events('settled').length === 1,
      'preview and settlement');

    const order = device.frames.filter((frame) => frame.type === 'event').map((frame) => frame.event);
    // The hello replay always ends with the current presence state; the echo comes after it.
    assert.equal(order[0], 'status', 'hello ends with the presence state');
    assert.equal(device.events('status')[0].state, 'idle', 'an unknown presence is idle');
    assert.equal(order[1], 'message', 'the admission echo comes next');
    assert.ok(order.includes('preview'), 'a preview arrived while the turn ran');
    assert.ok(device.events('preview').every((event) => event.key === 'k1'));
    assert.ok(device.events('status').some((event) => event.state === 'thinking'),
      'generation was reported as thinking');

    const answered = device.events('message').find((event) => event.role === 'assistant');
    assert.ok(answered !== undefined);
    assert.equal(answered.key, 'k1');
    assert.match(answered.text, /answer line 23/u);
    const settled = device.events('settled')[0];
    assert.deepEqual({ key: settled.key, outcome: settled.outcome }, { key: 'k1', outcome: 'answered' });
    const state = await appState(store.gateway);
    assert.equal(state.pending.length, 0, 'the settled turn left no pending record');
    await device.close();
  });
});

test('a reconnect replays exactly what was missed', { timeout: 30_000 }, async () => {
  await withChannel('reconnect', {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const first = deviceClient(base, cookie);
    await first.open();
    first.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await first.wait(() => first.response('h1') !== undefined, 'hello reply');
    // Hold the provider call so the socket dies while the turn is genuinely running.
    const entered = store.gate.hold();
    first.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'answer while I am away' });
    await entered;
    await first.wait(() => first.events('message').some((event) => event.role === 'user'), 'the echo is durable');
    const echo = first.events('message').find((event) => event.role === 'user');
    await first.close();

    store.gate.release();
    await untilAsync(async () => (await appState(store.gateway)).pending.length === 0, 'the turn settled');

    const second = deviceClient(base, cookie);
    await second.open();
    second.send({ type: 'req', id: 'h2', op: 'hello', v: 2, cursor: echo.cursor });
    await second.wait(() => second.events('settled').length === 1, 'the missed events replayed');
    assert.equal(second.events('message').length, 1, 'only events after the cursor replayed');
    assert.equal(second.events('message')[0].role, 'assistant');
    assert.equal(second.events('settled')[0].key, 'k1');
    // The durable log is the source of truth: the reconnect duplicated nothing.
    const state = await appState(store.gateway);
    assert.equal(state.events.filter((event) => event.event === 'message' && event.role === 'assistant').length, 1);
    await second.close();
  });
});

test('controls map to the owner operations and reply with fixed results', { timeout: 30_000 }, async () => {
  await withChannel('controls', {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    device.send({ type: 'req', id: 'c1', op: 'control', command: 'status' });
    await device.wait(() => device.response('c1') !== undefined, 'status control reply');
    await device.wait(() => device.events('message').some((event) =>
      event.role === 'notice' && /Status for this thread/u.test(event.text)), 'status notice');
    const statusNotice = device.events('message').find((event) => event.role === 'notice');
    assert.match(statusNotice.text, /Model: fixture\/alpha/u);
    assert.match(statusNotice.text, /Only this thread's own records were read/u);

    device.send({ type: 'req', id: 'c2', op: 'control', command: 'new' });
    await device.wait(() => device.response('c2') !== undefined, 'new control reply');
    await device.wait(() => device.events('divider').length === 1, 'the new context boundary');
    await device.wait(() => device.events('message').some((event) =>
      event.role === 'notice' && event.text === 'Context reset.'), 'the applied acknowledgement');

    device.send({ type: 'req', id: 'c3', op: 'control', command: 'abort' });
    await device.wait(() => device.events('message').some((event) =>
      event.role === 'notice' && event.text === 'Idle. Queue cleared.'), 'abort acknowledgement on an idle chat');

    // A replayed command id reports its recorded outcome instead of running twice.
    device.send({ type: 'req', id: 'c2', op: 'control', command: 'new' });
    await device.wait(() => {
      const notices = device.events('message').filter((event) => event.role === 'notice');
      return /already applied/u.test(notices.at(-1)?.text ?? '');
    }, 'the replay reports');
    assert.equal(device.events('divider').length, 1, 'no second boundary was recorded');

    // A name hello did not list is `unsupported`; a malformed frame is still `bad_request`.
    device.send({ type: 'req', id: 'c4', op: 'control', command: 'reload' });
    await device.wait(() => device.response('c4') !== undefined, 'unlisted command reply');
    assert.equal(device.response('c4').error, 'unsupported');
    device.send({ type: 'req', id: 'c5', op: 'control', command: 'nonsense' });
    await device.wait(() => device.response('c5') !== undefined, 'unknown command reply');
    assert.equal(device.response('c5').error, 'unsupported');
    device.send({ type: 'req', id: 'c6', op: 'control', command: 'status', args: 'x'.repeat(1_001) });
    await device.wait(() => device.response('c6') !== undefined, 'oversize args reply');
    assert.equal(device.response('c6').error, 'bad_request');
    await device.close();
  });
});

const PRESETS = {
  fast: { provider: 'fixture', modelId: 'alpha', thinkingLevel: 'off' },
  deep: { provider: 'fixture', modelId: 'beta', thinkingLevel: 'high' },
};

test('hello lists the app command catalogue and control routes args to the owner commands', { timeout: 30_000 }, async () => {
  const requests = [];
  const restart = { supported: true, request: async () => { requests.push('restart'); } };
  const rawConfig = (raw) => {
    const { model: _model, allowedModels: _allowed, ...rest } = raw;
    return parseConfig({ ...rest, modelPresets: PRESETS, modelPreset: 'fast', digest: { preset: 'fast' } }, '/tmp');
  };
  await withChannel('commands', { rawConfig, adapter: { restart } }, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');
    const commands = device.response('h1').commands;
    assert.deepEqual(commands.map((command) => command.name),
      ['new', 'abort', 'stop', 'status', 'model', 'digest', 'restart', 'help']);
    const model = commands.find((command) => command.name === 'model');
    assert.equal(model.args, '[preset]');
    assert.match(model.usage, /^Usage: \/model /u);
    for (const command of commands) {
      assert.match(command.name, /^[a-z][a-z0-9_-]{0,22}$/u);
      assert.equal(typeof command.summary, 'string');
    }

    const notices = () => device.events('message').filter((event) => event.role === 'notice').map((event) => event.text);
    const lastNotice = async (id, frame, label) => {
      const before = notices().length;
      device.send({ type: 'req', id, op: 'control', ...frame });
      await device.wait(() => device.response(id) !== undefined && notices().length > before, label);
      assert.equal(device.response(id).ok, true);
      return notices().at(-1);
    };

    // Presets come from the host, not a conversation: the first hello on a fresh gateway (main unmapped)
    // already lists them and reports the default for main. Model events never consume a cursor.
    const presetList = [
      { name: 'fast', model: 'fixture/alpha', thinking: 'off' },
      { name: 'deep', model: 'fixture/beta', thinking: 'high' },
    ];
    assert.deepEqual(device.response('h1').presets, presetList);
    await device.wait(() => device.events('model').length === 1, 'model event after first replay');
    assert.deepEqual(device.events('model')[0], { type: 'event', event: 'model', thread: 'main', preset: 'fast' });
    device.send({ type: 'req', id: 'h2', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.events('model').length === 2, 'model event after second hello');
    assert.equal(device.response('h2').head, device.response('h1').head, 'model events consume no cursor');

    assert.match(await lastNotice('m1', { command: 'model' }, 'preset listing'),
      /\* fast — fixture alpha \[thinking: off\] \(default\)/u);
    assert.equal(await lastNotice('m2', { command: 'model', args: 'deep' }, 'preset applied'),
      'Model set to preset deep: fixture/beta (thinking: high) for this thread.');
    await device.wait(() => device.events('model').length === 3, 'model event after switch');
    assert.equal(device.events('model')[2].preset, 'deep');
    // Only the applied control's own push names the request that caused it; hello and thread.create
    // snapshots never do (event[0] above is deep-equal without a request field).
    assert.equal(device.events('model')[2].request, 'm2', 'the applied control names its own request');
    // Status names the host selection with its preset, for this thread only.
    assert.match(await lastNotice('st', { command: 'status' }, 'status with preset'),
      /^Model: fixture\/beta \(thinking: high\) — preset deep$/mu);
    assert.equal((await appState(store.gateway)).events.some((event) => event.event === 'model'), false, 'model is never durable');
    const state = await appState(store.gateway);
    assert.deepEqual([state.controls.at(-1).command, state.controls.at(-1).option, state.controls.at(-1).status],
      ['model', 'deep', 'applied']);
    const modelEvents = () => device.events('model').length;
    device.send({ type: 'req', id: 'tc', op: 'thread.create', key: 'model-thread' });
    await device.wait(() => modelEvents() === 4, 'model event for the new thread');
    const sideA = device.response('tc').thread;
    assert.deepEqual(device.events('model')[3], { type: 'event', event: 'model', thread: sideA, preset: 'fast' });
    const before = modelEvents();
    assert.match(await lastNotice('m3', { command: 'model', args: 'nope' }, 'unknown preset'),
      /^Unknown model preset nope: nothing was changed\./u);
    assert.equal(modelEvents(), before, 'a refused preset change emits no model event');

    // Bad arguments answer with the catalogue's usage line and no effect.
    assert.match(await lastNotice('u1', { command: 'model', args: 'a b' }, 'model usage'), /^Usage: \/model .*Nothing was sent/u);
    // The control reuses the shared preset-token validator: a name hello cannot advertise — a C1
    // control (e.g. NEL) or DEL — is usage, not an unknown-but-acceptable preset.
    assert.match(await lastNotice('u1c', { command: 'model', args: 'bad\u0085name' }, 'model usage for a C1 name'),
      /^Usage: \/model .*Nothing was sent/u);
    assert.match(await lastNotice('u1d', { command: 'model', args: 'del\u007fname' }, 'model usage for a DEL name'),
      /^Usage: \/model .*Nothing was sent/u);
    assert.match(await lastNotice('u2', { command: 'new', args: 'now' }, 'new usage'), /^Usage: \/new \(no arguments\)\./u);
    assert.match(await lastNotice('u3', { command: 'digest', args: 'later' }, 'digest usage'), /^Usage: \/digest /u);
    assert.equal(device.events('divider').length, 0, 'a usage refusal reset nothing');

    assert.match(await lastNotice('p1', { command: 'help' }, 'help listing'), /^Controls for this thread[\s\S]*\/model \[preset\]/u);
    assert.match(await lastNotice('p2', { command: 'help', args: 'restart' }, 'help detail'), /^Usage: \/restart \[cancel\]\n/u);
    assert.match(await lastNotice('d1', { command: 'digest', args: 'status' }, 'digest status'), /\S/u);

    // `new` leaves the selection alone; an archived thread gets no model event on a later hello. A thread
    // opened after the archived one proves the event pass finished without it.
    assert.equal(await lastNotice('n1', { command: 'new' }, 'new notice'), 'Context reset.');
    device.send({ type: 'req', id: 'tb', op: 'thread.create', key: 'model-thread-b' });
    await device.wait(() => device.response('tb') !== undefined, 'second thread created');
    const sideB = device.response('tb').thread;
    await device.wait(() => device.events('model').some((event) => event.thread === sideB), 'model event for the second thread');
    device.send({ type: 'req', id: 'ar', op: 'thread.archive', thread: sideA, archived: true });
    await device.wait(() => device.response('ar') !== undefined, 'archive reply');
    assert.equal(device.response('ar').ok, true);
    const seen = modelEvents();
    device.send({ type: 'req', id: 'h3', op: 'hello', v: 2, cursor: null });
    await device.wait(() => modelEvents() >= seen + 2, 'model events after the third hello');
    const latest = device.events('model').slice(seen);
    assert.deepEqual(latest.map((event) => [event.thread, event.preset]), [['main', 'deep'], [sideB, 'fast']]);

    // Restart: durable acknowledgement first, then exactly one host request; a second is not re-requested.
    assert.equal(await lastNotice('r1', { command: 'restart' }, 'restart ack'), 'Restarting gateway.');
    await until(() => requests.length === 1, 'restart requested once');
    assert.deepEqual((await appState(store.gateway)).restart, ['main']);
    assert.match(await lastNotice('r2', { command: 'restart' }, 'second restart'), /already requested/u);
    assert.equal(requests.length, 1);
    await device.close();
  });
});

test('a non-hello first request is a protocol violation and closes 4400', { timeout: 15_000 }, async () => {
  await withChannel('violations', {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'r1', op: 'ping' });
    await device.wait(() => device.closed.code !== undefined, 'non-hello first close');
    assert.equal(device.closed.code, 4400);
    await device.close();
  });
});

test('early sends, bad json, wrong versions and oversize frames close with fixed codes', { timeout: 20_000 }, async () => {
  await withChannel('frames', {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);

    const early = deviceClient(base, cookie);
    await early.open();
    early.send({ type: 'req', id: 'r1', op: 'send', key: 'k', text: 'too early' });
    await early.wait(() => early.closed.code !== undefined, 'send before hello close');
    assert.equal(early.closed.code, 4400);
    await early.close();

    const wrongVersion = deviceClient(base, cookie);
    await wrongVersion.open();
    wrongVersion.send({ type: 'req', id: 'r1', op: 'hello', v: 1, cursor: null });
    await wrongVersion.wait(() => wrongVersion.closed.code !== undefined, 'wrong version close');
    assert.equal(wrongVersion.closed.code, 4426);
    await wrongVersion.close();

    const badJson = deviceClient(base, cookie);
    await badJson.open();
    badJson.send('{not json');
    await badJson.wait(() => badJson.closed.code !== undefined, 'bad json close');
    assert.equal(badJson.closed.code, 4400);
    await badJson.close();

    const oversize = deviceClient(base, cookie);
    await oversize.open();
    oversize.send({ type: 'req', id: 'r1', op: 'hello', v: 2, cursor: null });
    await oversize.wait(() => oversize.response('r1') !== undefined, 'hello reply');
    oversize.send(JSON.stringify({ type: 'req', id: 'r2', op: 'send', key: 'big', text: 'x'.repeat(300_000) }));
    await oversize.wait(() => oversize.closed.code !== undefined, 'oversize frame close');
    assert.equal(oversize.closed.code, 4400);
    await oversize.close();
  });
});

test('the console refuses duplicate labels, lists devices and revokes exactly by label', { timeout: 15_000 }, async () => {
  await withChannel('console', {}, async ({ store, app }) => {
    const console = store.gateway.appConsole.console();
    const first = await console.pair('phone');
    assert.equal('refused' in first, false);
    const reused = await console.pair('phone');
    assert.deepEqual(reused, { refused: 'label-in-use' });

    const unnamed = await console.pair();
    assert.equal('refused' in unnamed, false, 'an omitted label lets the device name itself');
    const base = `http://127.0.0.1:${await app.port}`;
    assert.equal((await postPair(base, unnamed.code, 'My iPhone')).status, 204,
      'an unlabelled code accepts whatever valid label the device sends');

    const devices = await console.devices();
    assert.equal(devices.length, 1);
    assert.equal(devices[0].label, 'My iPhone');
    const second = await console.pair();
    assert.equal((await postPair(base, second.code, 'My iPhone')).status, 401,
      'a label an active device already uses is still refused at redemption');
    assert.equal(await console.revoke('no-such-device'), 'missing');
    assert.equal(await console.revoke('My iPhone'), 'revoked');
    assert.deepEqual((await console.devices()).map((device) => device.revokedAtMs === undefined ? 'active' : 'revoked'),
      ['revoked']);
  });
});

test('a callback-shaped send is consumed before admission and never stored', { timeout: 20_000 }, async () => {
  await withChannel('callback', {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');
    const callback = 'https://example.mcp/redirect?state=abc&code=secret-code';
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: callback });
    await device.wait(() => device.response('s1') !== undefined, 'callback send reply');
    assert.equal(device.response('s1').ok, true);
    await device.wait(() => device.events('message').some((event) => event.role === 'notice'), 'the refusal notice');
    assert.equal(device.events('message').filter((event) => event.role === 'user').length, 0,
      'the callback never reached the model');
    const state = await appState(store.gateway);
    assert.equal(JSON.stringify(state).includes('secret-code'), false, 'the callback text is never stored');
    assert.equal(store.captured.length, 0);
    await device.close();
  });
});

test('a steering owner message joins the tool round and the pair is answered once', { timeout: 30_000 }, async () => {
  await withChannel('steer', {
    followUpMode: 'steer',
    tools: ['read'],
    files: { 'note.md': 'synthetic note\n' },
    adapter: { followUpMode: 'steer' },
  }, async ({ store, base }) => {
    // The first response opens a tool round, so the steered sibling has a boundary to join — the
    // same shape the Telegram and Discord steer checks use.
    store.script([
      () => fauxAssistantMessage(fauxToolCall('read', { path: 'note.md' }, { id: 'call-1' }), { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('SHARED-STEER-ANSWER'),
    ]);
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    const entered = store.gate.hold();
    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'the first steering message' });
    await entered;
    device.send({ type: 'req', id: 's2', op: 'send', key: 'k2', text: 'the second steering message' });
    await device.wait(() => device.response('s2') !== undefined, 'the second send admitted');
    assert.deepEqual(device.response('s2').duplicate, false);
    store.gate.release();

    // Both keys are consumed by one run: one assistant answer, one settled per key, no second turn.
    await device.wait(() => device.events('settled').length === 2, 'both keys settled');
    const answered = device.events('message').filter((event) => event.role === 'assistant');
    assert.equal(answered.length, 1, 'the steered sibling must not answer again');
    assert.equal(answered[0].text, 'SHARED-STEER-ANSWER');
    assert.equal(answered[0].key, 'k1', 'the answer is attributed to the run\'s first input');
    const settled = device.events('settled').map((event) => [event.key, event.outcome]);
    assert.deepEqual(settled, [['k1', 'answered'], ['k2', 'answered']]);
    const texts = store.captured.at(-1).messages.filter((message) => message.role === 'user').map((message) =>
      typeof message.content === 'string' ? message.content
        : message.content.filter((part) => part.type === 'text').map((part) => part.text).join(''));
    assert.ok(texts.some((text) => text.includes('first steering message')));
    assert.ok(texts.some((text) => text.includes('second steering message')), 'the steer joined the same run');
    const state = await appState(store.gateway);
    assert.equal(state.pending.length, 0, 'the shared answer retired both records');
    await device.close();
  });
});

test('a turn with tools streams activity steps and the answer carries them', { timeout: 30_000 }, async () => {
  // The arguments of both calls are planted canaries: they must stay in the transcript and never
  // reach app channel state or an activity frame (APP.md, secrets never reach channel state).
  const SECRET = 'CANARY-ARG-NOT-IN-APP';
  await withChannel('activity', { tools: ['bash'] }, async ({ store, base }) => {
    store.script([
      () => fauxAssistantMessage([
        // The slow call keeps a step `running` long enough for one activity frame to show it.
        fauxToolCall('bash', { command: `printf ${SECRET} > /dev/null; sleep 0.4` }, { id: 'call-run' }),
        fauxToolCall('bash', { command: `exit 3 # ${SECRET}` }, { id: 'call-fail' }),
      ], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('TOOL-ANSWER'),
      () => fauxAssistantMessage('PLAIN-ANSWER'),
    ]);
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'use two tools' });
    await device.wait(() => device.events('settled').length === 1, 'the tool turn settled');

    const activity = device.events('activity');
    assert.ok(activity.length > 0, 'the turn published activity events');
    assert.ok(activity.every((event) => event.key === 'k1' && Array.isArray(event.steps)));
    assert.ok(activity.some((event) => event.steps.some((step) => step.state === 'running')),
      'a tool call was reported while it ran');
    const last = activity.at(-1);
    assert.deepEqual(last.steps.map((step) => [step.tool, step.state]), [['bash', 'done'], ['bash', 'failed']],
      'a failed tool result is a failed step');
    for (const step of last.steps) {
      assert.deepEqual(Object.keys(step).sort(), ['endedAt', 'id', 'startedAt', 'state', 'tool']);
      assert.ok(Number.isFinite(Date.parse(step.startedAt)) && Number.isFinite(Date.parse(step.endedAt)));
    }

    const answered = device.events('message').find((event) => event.role === 'assistant');
    assert.equal(answered.text, 'TOOL-ANSWER');
    assert.deepEqual(answered.steps, last.steps, 'the answer carries the same step list as the last activity');
    assert.equal(answered.omitted, undefined);

    // Nothing a tool was handed or returned is anywhere in the app channel's durable log or frames.
    for (const frame of device.frames) assert.equal(JSON.stringify(frame).includes(SECRET), false);
    const state = await appState(store.gateway);
    assert.equal(JSON.stringify(state).includes(SECRET), false);
    assert.equal(JSON.stringify(state).includes('exit 3'), false);

    // A later turn without tools carries no steps at all.
    device.send({ type: 'req', id: 's2', op: 'send', key: 'k2', text: 'answer without tools' });
    await device.wait(() => device.events('settled').some((event) => event.key === 'k2'), 'the plain turn settled');
    const plain = device.events('message').filter((event) => event.role === 'assistant').at(-1);
    assert.equal(plain.text, 'PLAIN-ANSWER');
    assert.equal('steps' in plain, false);
    assert.equal('omitted' in plain, false);
    await device.close();
  });
});

test('a turn with more tools than the wire allows keeps the bound and counts the omitted', { timeout: 60_000 }, async () => {
  await withChannel('activity-bound', { tools: ['bash'] }, async ({ store, base }) => {
    const calls = Array.from({ length: 52 }, (_, index) =>
      fauxToolCall('bash', { command: 'true' }, { id: `call-${index}` }));
    store.script([
      () => fauxAssistantMessage(calls, { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('MANY-ANSWER'),
    ]);
    const cookie = await pairedDevice(store, base);
    const device = deviceClient(base, cookie);
    await device.open();
    device.send({ type: 'req', id: 'h1', op: 'hello', v: 2, cursor: null });
    await device.wait(() => device.response('h1') !== undefined, 'hello reply');

    device.send({ type: 'req', id: 's1', op: 'send', key: 'k1', text: 'use many tools' });
    await device.wait(() => device.events('settled').length === 1, 'the long tool turn settled');

    const answered = device.events('message').find((event) => event.role === 'assistant');
    assert.equal(answered.steps.length, APP_LIMITS.maxActivitySteps);
    assert.equal(answered.omitted, 52 - APP_LIMITS.maxActivitySteps);
    assert.equal(answered.steps[0].id, 's1', 'the first steps are kept');
    assert.equal(answered.steps.at(-1).id, 's52', 'the newest step is kept');
    assert.equal(answered.steps.at(-2).id, `s${APP_LIMITS.maxActivitySteps - 1}`);
    assert.equal(new Set(answered.steps.map((step) => step.id)).size, APP_LIMITS.maxActivitySteps);
    const activity = device.events('activity').at(-1);
    assert.deepEqual(activity.steps, answered.steps, 'the last activity event matches the answer');
    assert.equal(activity.omitted, answered.omitted);
    await device.close();
  });
});


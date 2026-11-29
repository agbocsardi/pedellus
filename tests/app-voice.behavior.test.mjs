// Voice calls (docs/VOICE.md): config, speech shaping, WAV reading, and one real call through the
// gateway against a local fake of Mistral's realtime STT and TTS sockets.
//
// Real Gateway over a temporary store, faux model provider, real loopback listener, `ws` clients.
// No network, no paid provider; every wait is event-driven and every handle is closed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

import {
  WebSocket,
  appState,
  openAppStore,
  parseConfig,
  postPair,
  startApp,
  until,
  userTexts,
} from './fixtures/app-harness.mjs';

const { SpeechSegmenter, speakable } = await import(new URL('../dist/channels/voice-speech.js', import.meta.url).href);
const { WavStream } = await import(new URL('../dist/channels/voice-mistral.js', import.meta.url).href);

const BASE = {
  workspace: '/tmp/synthetic-voice-workspace',
  dataDir: '/tmp/synthetic-voice-state',
  model: { provider: 'fixture', modelId: 'alpha' },
  allowedModels: [{ provider: 'fixture', modelId: 'alpha' }],
};
const API_KEY = 'synthetic-voice-key';

test('app.voice is opt-in with documented defaults and strict bounds', () => {
  const app = (voice) => parseConfig({ ...BASE, app: { port: 43190, staticRoot: '/p', voice } }, '/tmp').app;
  assert.equal(parseConfig({ ...BASE, app: { port: 43190, staticRoot: '/p' } }, '/tmp').app.voice, undefined);
  assert.deepEqual(app({ apiKeyEnv: 'MISTRAL_API_KEY' }).voice, {
    apiKeyEnv: 'MISTRAL_API_KEY',
    sttModel: 'voxtral-mini-transcribe-realtime-3-0',
    ttsModel: 'voxtral-mini-tts-3-0',
    voice: 'voice_447',
    streamingDelayMs: 480,
    maxCallMinutes: 60,
  });
  assert.throws(() => app({}), /app\.voice\.apiKeyEnv/u);
  assert.throws(() => app({ apiKeyEnv: 'sk-literal-key!' }), /environment variable name/u);
  for (const streamingDelayMs of [0, 100, 1280, 2400.5]) {
    assert.throws(() => app({ apiKeyEnv: 'K', streamingDelayMs }), /streamingDelayMs/u);
  }
  assert.equal(app({ apiKeyEnv: 'K', streamingDelayMs: 2400 }).voice.streamingDelayMs, 2400);
  assert.throws(() => app({ apiKeyEnv: 'K', voice: 'a b' }), /app\.voice\.voice/u);
  assert.throws(() => app({ apiKeyEnv: 'K', language: 'hu' }), /not a recognized option/u);
});

test('speech shaping speaks whole sentences without markdown, code or URLs', () => {
  const segmenter = new SpeechSegmenter();
  assert.deepEqual(segmenter.update('Let me **check** th'), []);
  assert.deepEqual(segmenter.update('Let me **check** that. It'), ['Let me check that.']);
  assert.deepEqual(segmenter.update('Let me **check** that. It is at [the docs](https://x.example/a).\n'),
    ['It is at the docs.']);
  const fenced = 'Let me **check** that. It is at [the docs](https://x.example/a).\n```js\nconst a = 1;\n```\n1. First `step`\n- see https://y.example now';
  assert.deepEqual(segmenter.update(fenced), ["I've put the code in the chat.", 'First step']);
  assert.deepEqual(segmenter.update(fenced, true), ['see a link now']);
  assert.equal(speakable('| --- | --- |'), '');
  assert.equal(speakable('| a | b |'), 'a, b');
  assert.equal(speakable('## 🎉 Done!'), 'Done!');
});

test('a WAV stream is read across chunk boundaries, one header per generation', () => {
  const wav = new WavStream();
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0]);
  const whole = Buffer.concat([wavHeader(24_000), pcm]);
  assert.equal(wav.push(whole.subarray(0, 30)), undefined, 'an incomplete header yields nothing');
  const first = wav.push(whole.subarray(30, 45));
  assert.equal(first.sampleRate, 24_000);
  const second = wav.push(whole.subarray(45));
  assert.deepEqual(Buffer.concat([first.pcm, second.pcm]), pcm, 'an odd split carries the half sample');
  wav.reset();
  assert.equal(wav.push(Buffer.concat([wavHeader(22_050), pcm])).sampleRate, 22_050);
  assert.throws(() => new WavStream().push(Buffer.from('NOTAWAVEFILE....')), /not a WAV/u);
});

test('/v1/voice refuses without a cookie and closes 4404 when voice is not configured', { timeout: 20_000 }, async () => {
  await withVoiceChannel('voice-off', { configured: false }, async ({ base, cookie }) => {
    const anonymous = await voiceClient(base, undefined);
    await anonymous.waitClosed();
    assert.equal(anonymous.closedCode(), 4401);
    const unconfigured = await voiceClient(base, cookie);
    await unconfigured.waitClosed();
    assert.equal(unconfigured.closedCode(), 4404);
  });
});

test('a call admits spoken turns as owner sends and speaks the answer, and a barge-in stops it', { timeout: 30_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['What is ', 'the weather?'], ['Actually, ', 'never mind.']] });
  try {
    await withVoiceChannel('voice-call', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie }) => {
      store.setAnswer('It is **sunny** today. See https://weather.example for more.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      assert.equal(fake.authorizations.every((value) => value === `Bearer ${API_KEY}`), true);
      assert.equal(fake.authorizations.length, 2, 'one STT and one TTS session');

      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'first utterance admitted');
      assert.equal(call.frames.find((frame) => frame.type === 'heard' && frame.final).text, 'What is the weather?');

      // The answer is spoken sentence by sentence, cleaned, and its audio reaches the app.
      await until(() => fake.spoken.length >= 2, 'both sentences spoken');
      assert.deepEqual(fake.spoken.slice(0, 2), ['It is sunny today.', 'See a link for more.']);
      await call.waitFor((frame) => frame.type === 'format' && frame.sampleRate === 24_000, 'audio format');
      await until(() => call.audio.length > 0, 'agent audio');

      // The echo keeps the owner's exact words; only the model-facing input carries the framing.
      const state = await appState(store.gateway);
      assert.ok(state.events.some((event) => event.event === 'message' && event.role === 'user' &&
        event.text === 'What is the weather?'));
      const firstInput = userTexts(store.captured).at(-1);
      assert.match(firstInput, /^\[Voice call: the owner said this aloud/u);
      assert.match(firstInput, /What is the weather\?$/u);
      assert.doesNotMatch(firstInput, /interrupted/u);

      // Speaking again before the app reported its playback drained is a barge-in.
      store.setAnswer('Okay.');
      const ttsSessions = fake.ttsSessions;
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'stop', 'stop');
      await until(() => fake.ttsSessions > ttsSessions, 'a fresh speech session after the barge-in');
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Actually, never mind.',
        'second utterance admitted');
      await until(() => userTexts(store.captured).length >= 2, 'second model input');
      assert.match(userTexts(store.captured).at(-1), /interrupted your previous spoken reply/u);
      await until(() => fake.spoken.includes('Okay.'), 'the next answer is spoken on the fresh session');

      call.send({ type: 'end' });
      await call.waitClosed();
      assert.equal(call.closedCode(), 1000);
      const serialized = JSON.stringify(call.frames);
      assert.equal(serialized.includes(API_KEY), false, 'the key never reaches the app');
    });
  } finally {
    await fake.close();
  }
});

/** A channel with one paired device; `configured` adds `app.voice` pointed at the fake. */
async function withVoiceChannel(label, { configured, baseUrl }, body) {
  const store = await openAppStore(label, {
    appBlock: configured ? { voice: { apiKeyEnv: 'SYNTHETIC_VOICE_KEY', streamingDelayMs: 80 } } : {},
  });
  const app = startApp(store, configured ? {
    voice: store.config.app.voice,
    voiceProvider: { baseUrl, env: { SYNTHETIC_VOICE_KEY: API_KEY } },
  } : {});
  try {
    const base = `http://127.0.0.1:${await app.port}`;
    const created = await store.gateway.appConsole.console().pair('phone');
    const exchange = await postPair(base, created.code, 'phone');
    assert.equal(exchange.status, 204);
    await body({ store, base, cookie: exchange.cookie.split(';')[0] });
  } finally {
    await app.stop();
    await store.close();
  }
}

/** One `/v1/voice` client; `cookie` absent connects unauthenticated. */
async function voiceClient(base, cookie) {
  const socket = new WebSocket(`${base.replace(/^http/u, 'ws')}/v1/voice`,
    cookie === undefined ? {} : { headers: { cookie } });
  const frames = [];
  const audio = [];
  let closed;
  socket.on('message', (data, isBinary) => {
    if (isBinary) audio.push(data);
    else frames.push(JSON.parse(data.toString()));
  });
  const closing = new Promise((resolve) => socket.on('close', (code) => { closed = code; resolve(); }));
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return {
    frames,
    audio,
    closedCode: () => closed,
    send: (frame) => socket.send(JSON.stringify(frame)),
    sendAudio: (pcm) => socket.send(pcm, { binary: true }),
    waitFor: (predicate, label) => until(() => frames.some(predicate) || closed !== undefined, label)
      .then(() => assert.ok(frames.some(predicate), `${label}: the call closed ${closed}`)),
    waitClosed: () => closing,
  };
}

/** A minimal fake of both Mistral realtime sockets, following the documented session protocol. */
async function fakeMistral({ utterances }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const fake = {
    url: `ws://127.0.0.1:${server.address().port}`,
    authorizations: [],
    spoken: [],
    ttsSessions: 0,
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  let utterance = 0;
  server.on('connection', (ws, request) => {
    fake.authorizations.push(request.headers.authorization);
    const tts = request.url.startsWith('/v1/audio/speech/realtime');
    if (tts) fake.ttsSessions += 1;
    ws.send(JSON.stringify({ type: 'session.created', session: {} }));
    let pending = '';
    ws.on('message', (data) => {
      const message = JSON.parse(data.toString());
      const send = (value) => ws.send(JSON.stringify(value));
      if (message.type === 'session.update') return send({ type: 'session.updated', session: message.session });
      if (!tts && message.type === 'input_audio.append') {
        // Each audio frame the gateway relays is one whole scripted utterance.
        const parts = utterances[utterance++] ?? [];
        send({ type: 'turn.start', time_s: 0 });
        for (const text of parts) send({ type: 'transcription.text.delta', text });
        send({ type: 'turn.end', time_s: 1, end_reason: 'threshold' });
      }
      if (tts && message.type === 'input_text.append') pending += message.text;
      if (tts && message.type === 'input_text.flush') {
        fake.spoken.push(pending);
        pending = '';
        const wav = Buffer.concat([wavHeader(24_000), Buffer.alloc(480)]);
        send({ type: 'speech.audio.delta', audio_data: wav.subarray(0, 20).toString('base64') });
        send({ type: 'speech.audio.delta', audio_data: wav.subarray(20).toString('base64') });
        send({ type: 'speech.audio.done', usage: {} });
      }
    });
  });
  return fake;
}

/** A streaming-style mono 16-bit WAV header with an unknown data size. */
function wavHeader(sampleRate) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(0xFFFFFFFF, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(0xFFFFFFFF, 40);
  return header;
}

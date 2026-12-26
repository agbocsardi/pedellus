// Voice calls (docs/VOICE.md): config, speech shaping, WAV reading, and one real call through the
// gateway against a local fake of Mistral's realtime STT and TTS sockets.
//
// Real Gateway over a temporary store, faux model provider, real loopback listener, `ws` clients.
// No network, no paid provider; every wait is event-driven and every handle is closed.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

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
  startApp,
  until,
  untilAsync,
  userTexts,
} from '../fixtures/app-harness.mjs';

const { SpeechSegmenter, speakable } = await import(new URL('../../dist/channels/voice-speech.js', import.meta.url).href);
const { MistralTts, WavStream } = await import(new URL('../../dist/channels/voice-mistral.js', import.meta.url).href);
const { createVoiceCalls, ACK_FILLERS, PROGRESS_FILLERS } = await import(
  new URL('../../dist/channels/app/runtime/app-voice.js', import.meta.url).href
);
const FILLERS = [...ACK_FILLERS, PROGRESS_FILLERS.web, PROGRESS_FILLERS.memory, ...PROGRESS_FILLERS.other];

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

test('app.voice.preset must name a listable configured model preset', () => {
  const { model: _model, allowedModels: _allowed, ...rest } = BASE;
  const named = { ...rest, modelPresets: { deep: BASE.model, quick: BASE.model }, modelPreset: 'deep' };
  const app = (raw, voice) => parseConfig({ ...raw, app: { port: 43190, staticRoot: '/p', voice } }, '/tmp').app;
  assert.equal(app(named, { apiKeyEnv: 'K', preset: 'quick' }).voice.preset, 'quick');
  assert.equal(Object.hasOwn(app(named, { apiKeyEnv: 'K' }).voice, 'preset'), false);
  assert.throws(() => app(named, { apiKeyEnv: 'K', preset: 'slow' }), /app\.voice\.preset must name an entry in modelPresets/u);
  assert.throws(() => app(named, { apiKeyEnv: 'K', preset: 'default' }), /reserved name/u);
  assert.throws(() => app(BASE, { apiKeyEnv: 'K', preset: 'quick' }), /app\.voice\.preset requires named modelPresets/u);
  assert.equal(app(named, { apiKeyEnv: 'K', summaryPreset: 'quick' }).voice.summaryPreset, 'quick');
  assert.throws(() => app(named, { apiKeyEnv: 'K', summaryPreset: 'slow' }), /app\.voice\.summaryPreset must name an entry/u);
  assert.throws(() => app(BASE, { apiKeyEnv: 'K', summaryPreset: 'quick' }), /app\.voice\.summaryPreset requires named modelPresets/u);
  const overflow = { ...named, modelPresets: Object.fromEntries(Array.from({ length: 51 }, (_, i) =>
    [i === 0 ? 'deep' : `preset_${i}`, BASE.model])) };
  assert.throws(() => app(overflow, { apiKeyEnv: 'K', preset: 'preset_50' }), /must be listable/u);
  assert.equal(app(overflow, { apiKeyEnv: 'K', summaryPreset: 'preset_50' }).voice.summaryPreset, 'preset_50');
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

  // A tilde fence is closed only by a tilde fence at least as long; a blank line before a fence
  // does not let its own opening line close it.
  const tilde = new SpeechSegmenter();
  const tildeText = 'Here.\n~~~~\n```\nnot spoken\n~~~\nstill code\n~~~~\nAfter it.\n\n```\nsecret()\n```\nEnd.';
  assert.deepEqual(tilde.update(tildeText, true), ['Here.', "I've put the code in the chat.", 'After it.', 'End.']);

  // A fence inside a blockquote or a list item is code too, however deeply it is nested.
  const quoted = new SpeechSegmenter();
  assert.deepEqual(quoted.update('> Run this:\n> ```js\n> const secret = 1;\n> ```\n> Then wait.\n', true),
    ['Run this:', "I've put the code in the chat.", 'Then wait.']);
  const listed = new SpeechSegmenter();
  assert.deepEqual(listed.update('1. ```sh\n   rm -rf secret\n   ```\n- > ~~~\n  > hidden()\n  > ~~~\n- Done.', true),
    ["I've put the code in the chat.", 'Done.']);
  // A blank line before a list item's fence ends the line; it does not join the fence to prose.
  const spaced = new SpeechSegmenter();
  assert.deepEqual(spaced.update('Run it:\n\n- ```sh\nrm -rf secret\n```\nDone.', true),
    ['Run it:', "I've put the code in the chat.", 'Done.']);
  // A configured pace starts every generation until the reply sets its own.
  const paced = new SpeechSegmenter('fast');
  assert.deepEqual(paced.update('Hi there. [pace=slow] Now slow. And still.', true),
    ['[pace=fast] Hi there.', '[pace=slow] Now slow.', '[pace=slow] And still.']);
});

test('voice tags stay whole, carry through a generation and unknown ones are dropped', () => {
  const segmenter = new SpeechSegmenter();
  assert.deepEqual(segmenter.update('[emotion=sad][pace=slow] Sorry. It broke. [emotion=hopeful] But [mood=x]it'),
    ['[emotion=sad][pace=slow] Sorry.', '[emotion=sad][pace=slow] It broke.']);
  // A tag-only line is not a sentence: its sound joins the next one; a trailing sound stays put.
  assert.deepEqual(segmenter.update('[emotion=sad][pace=slow] Sorry. It broke. [emotion=hopeful] But [mood=x]it works. Ha. [laugh] [emotion=ecstatic] [Note]\n[sigh]\nFine.', true),
    ['[pace=slow][emotion=hopeful] But it works.', '[emotion=hopeful][pace=slow] Ha. [laugh]',
      '[emotion=hopeful][pace=slow] [Note]', '[emotion=hopeful][pace=slow][sigh] Fine.']);
  assert.equal(speakable('[laugh]'), '', 'a sound alone has nothing to say');
  assert.equal(speakable('So [Emotion=Happy] *glad* [pace=warp]!'), 'So [emotion=happy] glad !');
  // A run-on chunk is never cut inside a tag, even one with a space in it.
  const long = new SpeechSegmenter();
  const words = `${'word '.repeat(53)}x [throat clearing] more`;
  const first = long.update(words);
  assert.equal(first.length, 1);
  assert.ok(first[0].endsWith(' x'), first[0]);
  assert.deepEqual(long.update(words, true), ['[throat clearing] more']);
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
  // A header that never completes is bounded instead of accumulating.
  const endless = new WavStream();
  const opening = Buffer.alloc(20);
  opening.write('RIFF', 0, 'ascii');
  opening.write('WAVE', 8, 'ascii');
  opening.write('LIST', 12, 'ascii');
  opening.writeUInt32LE(0x7FFFFFFF, 16);
  assert.equal(endless.push(opening), undefined);
  assert.throws(() => { for (let i = 0; i < 100; i += 1) endless.push(Buffer.alloc(1024)); }, /header too long/u);
  // The bound holds for a header that completes in one oversized chunk.
  const padding = Buffer.alloc(8 + 70_000);
  padding.write('LIST', 0, 'ascii');
  padding.writeUInt32LE(70_000, 4);
  const padded = Buffer.concat([wavHeader(24_000).subarray(0, 12), padding, wavHeader(24_000).subarray(12), pcm]);
  assert.throws(() => new WavStream().push(padded), /header too long/u);
  // A generation that ends inside its header is reported; an empty or complete one is not.
  const truncated = new WavStream();
  assert.equal(truncated.reset(), true, 'nothing begun');
  truncated.push(wavHeader(24_000).subarray(0, 30));
  assert.equal(truncated.reset(), false, 'a header begun and never completed');
  truncated.push(whole);
  assert.equal(truncated.reset(), true, 'a whole generation');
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

test('a call admits spoken turns as owner sends and speaks the answer, and a barge-in stops it', { timeout: 30_000 }, async (t) => {
  const fake = await fakeMistral({ utterances: [['What is ', 'the weather?'], ['Actually, ', 'never mind.'], ['Stop', ' the music.'], ['Thanks.']] });
  const journal = collectJournal(t);
  try {
    await withVoiceChannel('voice-call', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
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
      assert.match(firstInput, /no emoji or kaomoji/u);
      assert.match(firstInput, /\[emotion=X\] and\/or \[pace=Y\].*Emotions: amused,.*Sounds: um,/u);

      // Speaking over the agent's audio no longer cuts it off: the fragment is dropped whole.
      store.setAnswer('Okay.');
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => journal.of('app.voice.utterance_dropped').length === 1, 'the overlap dropped');
      assert.deepEqual(journal.of('app.voice.utterance_dropped')[0].attributes, { reason: 'during_playback' });
      assert.equal(call.frames.some((frame) => frame.type === 'stop'), false, 'no barge-in on stray words');
      assert.equal(call.frames.filter((frame) => frame.type === 'heard' && frame.final).length, 1,
        'and it is never admitted');
      assert.equal(JSON.stringify(call.frames).includes('never mind'), false, 'nor captioned');

      // A bare "stop" over the agent is the one spoken barge-in: it cuts the reply off and is
      // never a turn itself.
      const ttsSessions = fake.ttsSessions;
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'stop', 'stop');
      await until(() => journal.of('app.voice.interrupted').length === 1, 'the keyword barge-in journaled');
      assert.deepEqual(journal.of('app.voice.interrupted')[0].attributes, { reason: 'keyword' });
      await until(() => fake.ttsSessions > ttsSessions, 'a fresh speech session after the barge-in');
      assert.equal(call.frames.filter((frame) => frame.type === 'heard' && frame.final).length, 1,
        '"stop" is never admitted');

      // The app's drain answering the `stop` arms no echo tail (nothing played out), so speech
      // right after it is an ordinary turn, marked as following the interrupted reply.
      call.send({ type: 'idle', frames: call.audio.length });
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Thanks.',
        'quiet utterance admitted');
      await until(() => userTexts(store.captured).length >= 2, 'second model input');
      // "stop" acted on the partial "Stop", before its turn ended: the words after it were not
      // dropped as a second overlap (the barge-in was already taken), nor admitted.
      assert.equal(journal.of('app.voice.utterance_dropped').length, 1);
      assert.equal(JSON.stringify(call.frames).includes('the music'), false);
      assert.match(userTexts(store.captured).at(-1), /interrupted your previous spoken reply/u);
      await until(() => fake.spoken.includes('Okay.'), 'the next answer is spoken on the fresh session');
      assert.equal(journal.of('app.voice.utterance_dropped').length, 1, 'a quiet utterance is not dropped');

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

const handbackStore = {
  rawConfig(raw) {
    const { model, allowedModels: _allowed, ...rest } = raw;
    return parseConfig({ ...rest, modelPresets: { chat: model, recap: { ...model, modelId: 'beta' } }, modelPreset: 'chat' }, '/tmp');
  },
};
const isHandback = (event) => event.role === 'notice' && event.id.startsWith('notice:voice-handback:');
const isSummaryRequest = (request) => request.system.startsWith('Write a brief plain-text record of this voice call:');

async function handbackRequest(device, id, op, fields = {}) {
  device.send({ type: 'req', id, op, ...fields });
  await device.wait(() => device.response(id) !== undefined, `${op} reply`);
  const response = device.response(id);
  assert.equal(response.ok, true, JSON.stringify(response));
  return response;
}

async function createCallFork(device) {
  await handbackRequest(device, 'hello', 'hello', { v: 2, cursor: null });
  await handbackRequest(device, 'anchor', 'send', { key: 'anchor', text: 'Before the call: inherited history.' });
  const answer = () => device.events('message').find((event) => event.role === 'assistant' && event.key === 'anchor');
  await device.wait(answer, 'committed fork anchor');
  return (await handbackRequest(device, 'fork', 'thread.create', {
    key: 'fork', title: '📞 Project call', from: { thread: 'main', messageId: answer().id },
  })).thread;
}

test('handback waits for the call answer and returns to the recorded source with one passive note', { timeout: 30_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['What should we ship?']] });
  try {
    await withVoiceChannel('handback', {
      configured: true, baseUrl: fake.url, voice: { summaryPreset: 'recap' }, store: handbackStore,
    }, async ({ store, base, cookie }) => {
      const device = deviceClient(base, cookie);
      await device.open();
      let call;
      try {
        const thread = await createCallFork(device);
        const decoy = (await handbackRequest(device, 'decoy', 'thread.create', { key: 'decoy' })).thread;
        const empty = await voiceClient(base, cookie);
        try {
          empty.send({ type: 'start', thread });
          await empty.waitFor(({ type }) => type === 'ready', 'empty call ready');
          empty.send({ type: 'end' });
          await empty.waitClosed();
        } finally {
          empty.terminate();
        }

        store.script([
          () => fauxAssistantMessage('[emotion=calm] Ship the small release. [sigh]'),
          () => fauxAssistantMessage('Owner asked what to ship. Ship the small release.'),
        ]);
        const entered = store.gate.hold();
        call = await voiceClient(base, cookie);
        call.send({ type: 'start', thread, sourceThread: decoy, from: { thread: decoy } });
        await call.waitFor(({ type }) => type === 'ready', 'call ready');
        call.sendAudio(Buffer.alloc(3_200));
        await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'admitted speech');
        await entered;
        call.send({ type: 'end', thread: decoy, sourceThread: decoy });
        await call.waitClosed();
        assert.equal(store.captured.filter(isSummaryRequest).length, 0, 'still waiting on the call turn');
        store.gate.release();
        await device.wait(() => device.events('message').some(isHandback), 'handback notice');
        const notices = device.events('message').filter(isHandback);
        assert.deepEqual(notices.map(({ thread, text }) => [thread, text]), [
          ['main', '📞 Call in “📞 Project call” (under 1 min): Owner asked what to ship. Ship the small release.'],
        ]);
        const summaries = store.captured.filter(isSummaryRequest);
        assert.equal(summaries.length, 1);
        assert.deepEqual(summaries[0].tools, []);
        const transcript = userTexts(summaries)[0];
        assert.match(transcript, /User: What should we ship\?[\s\S]*Assistant: Ship the small release\./u);
        assert.doesNotMatch(transcript, /inherited history|Voice call:|\[emotion=|\[sigh\]/u);
        assert.equal(store.captured.length, 3, 'the notice does not start a turn');
        for (const [key, text] of [['first', 'Continue where we left off.'], ['second', 'One more thing.']]) {
          await handbackRequest(device, key, 'send', { key, text });
          await device.wait(() => device.events('settled').some((event) => event.key === key), 'source reply settled');
          const modelText = userTexts(store.captured).at(-1);
          if (key === 'first') {
            assert.match(modelText, /Automatic summary of a voice call in thread "📞 Project call"/u);
            assert.match(modelText, /Owner asked what to ship\. Ship the small release\./u);
            assert.equal(device.events('message').find((event) => event.role === 'user' && event.key === key).text, text);
          } else assert.equal(modelText, text);
        }
        assert.equal((await appState(store.gateway)).events.filter(isHandback).length, 1);
      } finally {
        store.gate.release();
        call?.terminate();
        await device.close();
      }
    });
  } finally {
    await fake.close();
  }
});

test('quiet cron/native outputs and attachment enrichment never cross into voice handback', { timeout: 30_000 }, async () => {
  const { createCronFoundation, CronJobsDoc } = await import('../../dist/automation/cron/cron.js');
  const { cronOwnerFor } = await import('../../dist/automation/cron/operator-types.js');
  const fake = await fakeMistral({ utterances: [['Begin call [breath]']] });
  try {
    await withVoiceChannel('provenance', {
      configured: true, baseUrl: fake.url, voice: { summaryPreset: 'recap' }, store: { ...handbackStore, cron: true },
      async media({ directory, workspace }) {
        const uvPath = join(directory, 'synthetic-uv');
        await writeFile(uvPath, '#!/bin/sh\nprintf "%s" "PRIVATE-LOCAL-TRANSCRIPT"\n', { mode: 0o700 });
        return { workspace, directory: 'media', transcription: { uvPath } };
      },
    }, async ({ store, base, cookie }) => {
      const device = deviceClient(base, cookie);
      await device.open();
      let call;
      try {
        const thread = await createCallFork(device);
        const session = `app:chat:${thread}`;
        const conversation = await store.gateway.conversationFor(session, context);
        store.script([
          () => fauxAssistantMessage('First owner answer.'),
          () => fauxAssistantMessage('PRIVATE-CRON-OUTPUT.'),
          () => fauxAssistantMessage('PRIVATE-NATIVE-OUTPUT.'),
          () => fauxAssistantMessage('Last owner answer.'),
          () => fauxAssistantMessage('Call complete.'),
        ]);
        call = await voiceClient(base, cookie);
        call.send({ type: 'start', thread });
        await call.waitFor((frame) => frame.type === 'ready', 'call ready');
        call.sendAudio(Buffer.alloc(3_200));
        await device.wait(() => device.events('message').some((event) => event.text === 'First owner answer.'), 'spoken owner answer');

        // Schedule directly through the same foundation used by the live gateway, on the call
        // thread rather than the app cron tool's usual redirect to Main.
        const receipt = await createCronFoundation({}).schedule(cronOwnerFor(session), conversation, {
          mode: 'origin', silent: true, message: 'PRIVATE-CRON-INPUT', idempotencyKey: 'voice-provenance',
          schedule: { kind: 'after', afterMs: 50 },
        }, context);
        await untilAsync(async () => (await store.gateway.harness.snapshot(CronJobsDoc, conversation.id, context))
          .jobs.find((job) => job.id === receipt.jobId)?.lastOutcome?.status === 'ok', 'quiet cron run completed');
        assert.deepEqual(await store.gateway.cronOutbox.list(session, context), []);
        const native = await conversation.submit({ type: 'input', content: 'PRIVATE-NATIVE-INPUT' }, context);
        assert.equal((await native.wait(context)).status, 'done');

        const upload = await fetch(`${base}/v1/upload`, {
          method: 'POST', headers: { cookie, 'content-type': 'audio/wav', 'x-filename': 'PRIVATE-NAME.wav' },
          body: Buffer.concat([wavHeader(16_000), Buffer.alloc(320)]),
        });
        assert.equal(upload.status, 201);
        const { id } = await upload.json();
        const attachment = (await appFilesState(store.gateway)).uploads.find((item) => item.id === id);
        await handbackRequest(device, 'typed', 'send', { thread, key: 'typed', text: 'Only my typed body.', attachments: [id] });
        await device.wait(() => device.events('settled').some((event) => event.key === 'typed'), 'attachment send settled');
        await until(() => fake.spoken.includes('Last owner answer.'), 'next owner answer spoken');
        assert.deepEqual(fake.spoken, ['First owner answer.', 'Last owner answer.']);
        const prompt = userTexts(store.captured).at(-1);
        for (const value of ['PRIVATE-NAME.wav', attachment.path, 'PRIVATE-LOCAL-TRANSCRIPT']) assert.ok(prompt.includes(value));

        // Acknowledge and prune the original durable echo before hang-up. The call has already
        // captured the original body by exact committed submission identity, not by text matching.
        const cursor = Math.max(...device.events('message').map((event) => event.cursor));
        await handbackRequest(device, 'ack', 'ack', { cursor });
        assert.ok((await appState(store.gateway)).floor >= cursor);
        call.send({ type: 'end' });
        await call.waitClosed();
        await device.wait(() => device.events('message').some(isHandback), 'handback delivered');
        const summaries = store.captured.filter(isSummaryRequest);
        assert.equal(summaries.length, 1);
        const excerpt = userTexts(summaries)[0];
        assert.match(excerpt, /User: Begin call\s+Assistant: First owner answer\.\s+User: Only my typed body\.\s+Assistant: Last owner answer\./u);
        assert.doesNotMatch(excerpt, /PRIVATE-|Voice call:|\[breath\]/u);
        assert.equal(excerpt.includes(attachment.path), false);
      } finally {
        call?.terminate();
        await device.close();
      }
    });
  } finally {
    await fake.close();
  }
});

test('a tapped ask_user answer is recap evidence and never suppresses the call summary', { timeout: 30_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['Should we deploy tonight?']] });
  try {
    await withVoiceChannel('answer-recap', {
      configured: true, baseUrl: fake.url, voice: { summaryPreset: 'recap' }, store: handbackStore,
    }, async ({ store, base, cookie }) => {
      const device = deviceClient(base, cookie);
      await device.open();
      let call;
      try {
        const thread = await createCallFork(device);
        // The call asks, the owner taps an option, and the tapped label becomes an owner turn.
        store.script([
          () => fauxAssistantMessage(fauxToolCall('ask_user', {
            questions: [{ question: 'Deploy now?', options: [{ label: 'Yes, deploy.' }, { label: 'No' }] }],
          }, { id: 'ask-1' }), { stopReason: 'toolUse' }),
          () => fauxAssistantMessage('Deploying the release now.'),
          () => fauxAssistantMessage('The owner approved the deploy of the release.'),
        ]);
        call = await voiceClient(base, cookie);
        call.send({ type: 'start', thread });
        await call.waitFor(({ type }) => type === 'ready', 'call ready');
        call.sendAudio(Buffer.alloc(3_200));
        await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'admitted speech');
        await device.wait(() => device.events('question').some((event) => event.thread === thread && event.state === 'open'),
          'the open question on the call thread');
        const open = device.events('question').find((event) => event.thread === thread && event.state === 'open');
        await handbackRequest(device, 'tap', 'answer', { thread, question: open.id, option: 'a' });
        await device.wait(() => device.events('question').some((event) => event.id === open.id && event.state === 'answered'),
          'the answered question event');
        await until(() => fake.spoken.includes('Deploying the release now.'), 'the follow-up answer is spoken');
        call.send({ type: 'end' });
        await call.waitClosed();
        await device.wait(() => device.events('message').some(isHandback), 'handback notice');
        // The tapped label is the answer turn's original body, so the transcript stays complete.
        const summaries = store.captured.filter(isSummaryRequest);
        assert.equal(summaries.length, 1);
        const transcript = userTexts(summaries)[0];
        assert.match(transcript, /User: Should we deploy tonight\?/u);
        assert.match(transcript, new RegExp(`User: Answered question ${open.id}: Yes, deploy\.`), 'the tapped label is recap evidence');
        assert.match(transcript, /Assistant: Deploying the release now\./u);
        assert.equal(device.events('message').some((event) => isHandback(event) && /summary unavailable/u.test(event.text)), false);
      } finally {
        call?.terminate();
        await device.close();
      }
    });
  } finally {
    await fake.close();
  }
});

test('handback is unavailable when a placed owner input has no proven original body', { timeout: 20_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['Later spoken input.']] });
  const entering = Promise.withResolvers();
  const release = Promise.withResolvers();
  const missing = 'Pre-call input with a pruned echo.';
  try {
    await withVoiceChannel('missing-original', {
      configured: true, baseUrl: fake.url, voice: { summaryPreset: 'recap' }, store: handbackStore,
      gateway: (gateway) => ({
        ...gateway,
        async beforeOwnerInput(session, id, content, ctx) {
          if (content === missing) {
            entering.resolve();
            await release.promise;
          }
          return gateway.beforeOwnerInput(session, id, content, ctx);
        },
      }),
    }, async ({ store, base, cookie, timers }) => {
      const device = deviceClient(base, cookie);
      await device.open();
      let call;
      try {
        const thread = await createCallFork(device);
        await handbackRequest(device, 'queued', 'send', { thread, key: 'queued', text: missing });
        await entering.promise;
        const echo = () => device.events('message').find((event) => event.key === 'queued');
        await device.wait(echo, 'queued send echoed');
        await handbackRequest(device, 'ack', 'ack', { cursor: echo().cursor });
        assert.equal((await appState(store.gateway)).events.some((event) => event.id === 'send:queued'), false);
        store.setAnswer('Noted.');
        call = await voiceClient(base, cookie);
        call.send({ type: 'start', thread });
        await call.waitFor((frame) => frame.type === 'ready', 'call ready before input placement');
        release.resolve();
        // The pre-call input's answer is spoken first: wait for playback to drain (and its echo
        // tail to pass) so the spoken input below is an ordinary turn, not an overlap.
        await until(() => call.audio.length >= 1, 'the placed answer spoken');
        call.send({ type: 'idle', frames: call.audio.length });
        await until(() => timers.pending(80).length === 1, 'the echo tail armed');
        timers.fire(80);
        call.sendAudio(Buffer.alloc(3_200));
        await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'admitted spoken input');
        call.send({ type: 'end' });
        await call.waitClosed();
        await device.wait(() => device.events('message').some(isHandback), 'unavailable notice');
        assert.match(device.events('message').find(isHandback).text, /summary unavailable/u);
        assert.equal(store.captured.filter(isSummaryRequest).length, 0);
      } finally {
        release.resolve();
        call?.terminate();
        await device.close();
      }
    });
  } finally {
    release.resolve();
    await fake.close();
  }
});

for (const summaryEnabled of [true, false]) {
  test(`socket close hands back honestly when ${summaryEnabled ? 'the model fails' : 'summaries are disabled'}`,
    { timeout: 30_000 }, async () => {
      const fake = await fakeMistral({ utterances: [['Hello from the call.']] });
      try {
        await withVoiceChannel(`handback-fallback-${summaryEnabled}`, {
          configured: true, baseUrl: fake.url, voice: summaryEnabled ? { summaryPreset: 'recap' } : {}, store: handbackStore,
        }, async ({ store, base, cookie }) => {
          const device = deviceClient(base, cookie);
          await device.open();
          let call;
          try {
            const thread = await createCallFork(device);
            store.script([
              () => fauxAssistantMessage('Hello.'),
              () => ({ ...fauxAssistantMessage('DO NOT PUBLISH'), stopReason: 'error' }),
            ]);
            call = await voiceClient(base, cookie);
            call.send({ type: 'start', thread });
            await call.waitFor(({ type }) => type === 'ready', 'call ready');
            call.sendAudio(Buffer.alloc(3_200));
            await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'admitted speech');
            call.terminate();
            await call.waitClosed();
            await device.wait(() => device.events('message').some(isHandback), 'fallback notice');
            const notice = device.events('message').find(isHandback);
            assert.equal(notice.thread, 'main');
            const tail = summaryEnabled ? 'summary unavailable' : 'see the call thread';
            assert.equal(notice.text, `📞 Call ended in “📞 Project call” (under 1 min); ${tail}.`);
            assert.equal(store.captured.filter(isSummaryRequest).length, summaryEnabled ? 1 : 0);
            assert.equal((await appState(store.gateway)).callSummaries, undefined);
          } finally {
            call?.terminate();
            await device.close();
          }
        });
      } finally {
        await fake.close();
      }
    });
}

test('a call speaks text before a tool call, repeats equal replies, drops a callback and bounds captions', { timeout: 30_000 }, async () => {
  const callback = 'https://login.example/cb?state=s1&code=SECRET-CODE';
  const long = `Say ${'€ '.repeat(1_500)}end`;
  const fake = await fakeMistral({
    utterances: [['Check ', 'the note.'], [callback.slice(0, 30), callback.slice(30)], ['Thanks.'], [long]],
  });
  try {
    await withVoiceChannel('voice-tools', {
      configured: true, baseUrl: fake.url, store: { tools: ['read'], files: { 'note.md': 'synthetic note\n' } },
    }, async ({ store, base, cookie, timers }) => {
      store.script([
        () => fauxAssistantMessage([
          { type: 'text', text: 'Let me check.' },
          fauxToolCall('read', { path: 'note.md' }, { id: 'call-1' }),
        ], { stopReason: 'toolUse' }),
        () => fauxAssistantMessage('Okay.'),
      ]);
      store.setAnswer('Okay.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');

      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'first utterance admitted');
      await until(() => fake.spoken.includes('Okay.'), 'the answer after the tool');
      assert.deepEqual(fake.spoken, ['Let me check.', 'Okay.'], 'the sentence before the tool call is spoken first');
      await until(() => call.audio.length >= 2, 'agent audio');
      call.send({ type: 'idle', frames: call.audio.length });
      await until(() => timers.pending(80).length === 1, 'the echo tail armed');
      timers.fire(80);

      // The callback-shaped utterance is closed by the next turn's start and dropped whole.
      call.sendAudio(Buffer.alloc(3_200));
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Thanks.', 'third utterance');
      // A second, separate "Okay." is a new generation and is spoken again.
      await until(() => fake.spoken.filter((text) => text === 'Okay.').length === 2, 'the repeated reply');
      await until(() => call.audio.length >= 3, 'agent audio');
      call.send({ type: 'idle', frames: call.audio.length });
      await until(() => timers.pending(80).length === 1, 'the echo tail armed again');
      timers.fire(80);

      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text.endsWith('end'), 'long utterance');
      for (const frame of call.frames) {
        assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 4_096, `${frame.type} fits the wire bound`);
      }

      const serialized = JSON.stringify(call.frames);
      assert.equal(serialized.includes('SECRET-CODE') || serialized.includes('login.example'), false,
        'no caption of the callback');
      const state = await appState(store.gateway);
      assert.equal(JSON.stringify(state.events).includes('SECRET-CODE'), false, 'no echo of the callback');
      assert.equal(userTexts(store.captured).some((text) => text.includes('SECRET-CODE')), false, 'no model input');
      assert.equal(call.frames.filter((frame) => frame.type === 'heard' && frame.final).length, 3);
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

test('a dead speech session is replaced, a receive error closes only its socket, and a revoke ends the call', { timeout: 30_000 }, async (t) => {
  const fake = await fakeMistral({ utterances: [['Hello.'], ['Again.']], badAudioFlushes: 1 });
  const journal = collectJournal(t);
  try {
    await withVoiceChannel('voice-failures', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie }) => {
      // An oversized frame is a receive error on the gateway's socket: it closes, nothing crashes.
      const oversized = await voiceClient(base, cookie);
      oversized.sendAudio(Buffer.alloc(APP_LIMITS.frameBytes * 8 + 1));
      await oversized.waitClosed();
      assert.equal(oversized.closedCode(), 1009);

      store.setAnswer('Okay.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      const sessions = fake.ttsSessions;
      // The first answer gets malformed audio: that session is failed and dropped, not kept.
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => fake.spoken.length >= 1, 'first answer sent for speech');
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => fake.spoken.length >= 2, 'second answer spoken');
      assert.ok(fake.ttsSessions > sessions, 'a fresh speech session for the next answer');
      // The dropped session's lost sentences are counted, never named.
      const dropped = journal.of('app.voice.tts_dropped');
      assert.equal(dropped.length, 1);
      assert.equal(typeof dropped[0].attributes['sentences.in_flight'], 'number');
      assert.equal(typeof dropped[0].attributes['sentences.queued'], 'number');
      assert.equal(journal.lines().join('\n').includes('Okay.'), false, 'no spoken text in a diagnostic');
      await until(() => call.audio.length >= 1, 'audio from the fresh session');

      assert.equal(await store.gateway.appConsole.console().revoke('phone'), 'revoked');
      await call.waitClosed();
      assert.equal(call.closedCode(), 4401);
    });
  } finally {
    await fake.close();
  }
});

test('TTS checks the outbound frame budget before sending the append or flush', { timeout: 10_000 }, async () => {
  const fake = await fakeMistral({ utterances: [] });
  let tts;
  try {
    tts = await MistralTts.open({ baseUrl: fake.url, apiKey: API_KEY }, { model: 'tts', voice: 'v' }, {
      onAudio() {}, onDone() {}, onFailure() {},
    });
    assert.equal(tts.speak('x'.repeat(1024 * 1024)), 'limit');
    assert.equal(tts.speak('Still in order.'), 'sent');
    await until(() => fake.spoken.length > 0, 'bounded speech sent');
    assert.deepEqual(fake.spoken, ['Still in order.']);
  } finally {
    tts?.close();
    await fake.close();
  }
});

for (const saturated of [false, true]) {
  test(`stalled synthesis ends honestly on ${saturated ? 'the outstanding sentence cap' : 'the completion deadline'}`,
    { timeout: 20_000 }, async () => {
      const fake = await fakeMistral({ utterances: [['First.'], ['More.']], stallSpeech: true });
      try {
        await withVoiceChannel('tts-stall', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
          const call = await voiceClient(base, cookie);
          try {
            store.script([
              () => fauxAssistantMessage('Never completed.'),
              () => fauxAssistantMessage(Array.from({ length: 32 }, (_, i) => `Sentence ${i} continues.`).join(' ')),
            ]);
            call.send({ type: 'start', thread: 'main' });
            await call.waitFor((frame) => frame.type === 'ready', 'call ready');
            call.sendAudio(Buffer.alloc(3_200));
            await until(() => fake.spoken.length === 1, 'first pending synthesis');
            if (saturated) call.sendAudio(Buffer.alloc(3_200));
            else assert.equal(timers.fire(20_000), 1);
            await call.waitFor((frame) => frame.type === 'error' && frame.error === (saturated ? 'limit' : 'provider'), 'synthesis failure');
            await call.waitClosed();
            assert.equal(timers.pending(20_000).length, 0);
            assert.deepEqual(fake.spoken, ['Never completed.']);
          } finally {
            call.terminate();
          }
        });
      } finally {
        await fake.close();
      }
    });
}

test('a stale idle arms no echo tail, "stop" still interrupts, and a miscounted idle or bad audio is a protocol close', { timeout: 30_000 }, async (t) => {
  const fake = await fakeMistral({ utterances: [['Hi.'], ['Wait.'], ['stop'], ['Third.']] });
  const journal = collectJournal(t);
  try {
    await withVoiceChannel('voice-idle', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
      // Audio before `ready` (here: before `start`) breaks the contract.
      const early = await voiceClient(base, cookie);
      early.sendAudio(Buffer.alloc(3_200));
      await early.waitClosed();
      assert.equal(early.closedCode(), 4400);

      store.setAnswer('Okay.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => call.audio.length >= 1, 'agent audio');
      // An idle that predates the frame just received says nothing about it: playback goes on, so
      // the next fragment is an overlap and is dropped rather than barging in.
      call.send({ type: 'idle', frames: call.audio.length - 1 });
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => journal.of('app.voice.utterance_dropped').length === 1, 'the overlap dropped');
      assert.deepEqual(journal.of('app.voice.utterance_dropped')[0].attributes, { reason: 'during_playback' });
      assert.equal(call.frames.some((frame) => frame.type === 'stop'), false, 'a stray word does not barge in');
      assert.equal(fake.spoken.filter((text) => text === 'Okay.').length, 1, 'and the answer is not spoken twice');

      // "stop", though, still cuts the audible answer off, stale idle or not.
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'stop', 'barge-in despite the stale idle');
      assert.deepEqual(journal.of('app.voice.interrupted').map((event) => event.attributes.reason), ['keyword']);

      // The drain answering the barge-in arms no echo tail: the next utterance is an ordinary
      // turn, marked as following the interrupted reply.
      call.send({ type: 'idle', frames: call.audio.length });
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Third.', 'third utterance');
      await until(() => userTexts(store.captured).length >= 2, 'third model input');
      assert.match(userTexts(store.captured).at(-1), /interrupted/u);
      assert.equal(call.frames.filter((frame) => frame.type === 'stop').length, 1);
      assert.equal(journal.of('app.voice.utterance_dropped').length, 1, 'only the overlap was dropped');

      // Odd-length audio is not whole 16-bit samples.
      call.sendAudio(Buffer.alloc(3_201));
      await call.waitClosed();
      assert.equal(call.closedCode(), 4400);

      const counted = await voiceClient(base, cookie);
      counted.send({ type: 'start', thread: 'main' });
      await counted.waitFor((frame) => frame.type === 'ready', 'ready');
      counted.send({ type: 'idle', frames: 1 });
      await counted.waitClosed();
      assert.equal(counted.closedCode(), 4400, 'an idle counting audio never sent');
    });
  } finally {
    await fake.close();
  }
});

test('the interrupt button cuts the reply off through the same barge-in as a spoken "stop"', { timeout: 30_000 }, async (t) => {
  const fake = await fakeMistral({ utterances: [['Start.'], ['Again.']] });
  const journal = collectJournal(t);
  try {
    await withVoiceChannel('voice-interrupt', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
      store.setAnswer('Okay.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'utterance admitted');
      await until(() => call.audio.length >= 1, 'agent audio');

      // The tap while the answer plays is a barge-in, journalled as the button rather than a word.
      const sessions = fake.ttsSessions;
      call.send({ type: 'interrupt' });
      await call.waitFor((frame) => frame.type === 'stop', 'stop');
      await until(() => journal.of('app.voice.interrupted').length === 1, 'the button barge-in journaled');
      assert.deepEqual(journal.of('app.voice.interrupted')[0].attributes, { reason: 'button' });
      await until(() => fake.ttsSessions > sessions, 'a fresh speech session after it');

      // The app's drain answering the `stop` played nothing out: no echo tail, so a question
      // asked right away is a turn. A tap with nothing playing does nothing at all.
      call.send({ type: 'idle', frames: call.audio.length });
      call.send({ type: 'interrupt' });
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Again.', 'the next turn');
      await until(() => userTexts(store.captured).length >= 2, 'the next model input');
      assert.match(userTexts(store.captured).at(-1), /interrupted your previous spoken reply/u);
      assert.equal(call.frames.filter((frame) => frame.type === 'stop').length, 1, 'a quiet tap stops nothing');
      assert.equal(journal.of('app.voice.interrupted').length, 1, 'and is not journalled');
      assert.equal(timers.pending(80).length, 0, 'no echo tail after a barge-in drain');
      assert.equal(journal.of('app.voice.speech_played').length, 0, 'a cut-off reply is not reported as played');
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

test('speech inside the playback echo tail is dropped, and a quiet "stop" is an ordinary turn', { timeout: 30_000 }, async (t) => {
  const fake = await fakeMistral({ utterances: [['First.'], ['Echo.'], ['Stop.']] });
  const journal = collectJournal(t);
  try {
    await withVoiceChannel('voice-echo', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
      store.setAnswer('Noted.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'first utterance admitted');
      await until(() => call.audio.length >= 1, 'agent audio');

      // The app reported the drain; for one streaming delay the room may still echo it.
      call.send({ type: 'idle', frames: call.audio.length });
      await until(() => timers.pending(80).length === 1, 'the echo tail armed');
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => journal.of('app.voice.utterance_dropped').length === 1, 'the tail fragment dropped');
      assert.deepEqual(journal.of('app.voice.utterance_dropped')[0].attributes, { reason: 'during_playback' });
      assert.equal(JSON.stringify(call.frames).includes('Echo'), false, 'and never captioned');

      // Past the tail the owner is plainly talking: a bare "stop" is then an ordinary turn.
      timers.fire(80);
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Stop.', 'quiet stop admitted');
      await until(() => userTexts(store.captured).length >= 2, 'its model input');
      assert.doesNotMatch(userTexts(store.captured).at(-1), /interrupted/u);
      assert.equal(call.frames.some((frame) => frame.type === 'stop'), false, 'no barge-in on a quiet stop');
      assert.equal(journal.of('app.voice.interrupted').length, 0);
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

test('voice diagnostics are content-free and report one generation per reply', { timeout: 30_000 }, async (t) => {
  const fake = await fakeMistral({ utterances: [['Private words here.']] });
  const journal = collectJournal(t);
  try {
    await withVoiceChannel('voice-journal', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie }) => {
      store.setAnswer('A spoken answer.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => journal.of('app.voice.speech_started').length === 1, 'first audio reported');
      await until(() => call.audio.length >= 1, 'agent audio');
      call.send({ type: 'idle', frames: call.audio.length });
      await until(() => journal.of('app.voice.speech_played').length === 1, 'playback reported');

      const opened = journal.of('app.voice.tts_opened');
      assert.equal(opened.length, 1, 'one handshake for one reply');
      assert.equal(typeof opened[0].attributes['handshake.ms'], 'number');
      assert.equal(typeof journal.of('app.voice.speech_started')[0].attributes['elapsed.ms'], 'number');
      const played = journal.of('app.voice.speech_played')[0].attributes;
      assert.equal(typeof played['elapsed.ms'], 'number');
      assert.equal(played.frames, 1, 'one audio frame for the one spoken sentence');
      // Numbers and fixed names only: no transcript, no answer text, no audio, no provider payload.
      const lines = journal.lines().join('\n');
      for (const secret of ['Private words here', 'A spoken answer']) assert.equal(lines.includes(secret), false, secret);
      assert.equal(/audio_data|input_text|speech\.audio|NOTAWAVEFILE/u.test(lines), false, 'no provider payload');
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

test('overlong and long callback-shaped utterances are dropped whole, and captions are neither resent nor overwritten', { timeout: 30_000 }, async () => {
  // Over the callback check's own length bound but within the send bound.
  const longCallback = `https://login.example/cb?state=s1&code=LONG-SECRET&pad=${'a'.repeat(9_000)}`;
  const overlong = Array.from({ length: 30 }, (_, i) => `word${i % 10} `.repeat(100));
  // Blank deltas count toward the bound too: they cannot grow an utterance past it.
  const padded = ['Padded', ...Array.from({ length: 20 }, () => ' '.repeat(1_000))];
  const fake = await fakeMistral({
    utterances: [[longCallback.slice(0, 40), longCallback.slice(40)], overlong, padded, ['Hello', ' ', '', 'there.'],
      ['Alpha.'], ['Beta', ' words.']],
  });
  try {
    await withVoiceChannel('voice-long', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
      store.setAnswer('Okay.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      // Each frame is one scripted utterance; the next one's turn start closes the previous.
      for (let i = 0; i < 4; i += 1) call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final, 'an utterance admitted');
      const finals = call.frames.filter((frame) => frame.type === 'heard' && frame.final);
      assert.deepEqual(finals.map((frame) => frame.text), ['Hello there.'], 'only the ordinary utterance is admitted');
      const serialized = JSON.stringify(call.frames);
      assert.equal(serialized.includes('LONG-SECRET') || serialized.includes('login.example'), false, 'no caption');
      assert.equal(userTexts(store.captured).some((text) =>
        text.includes('LONG-SECRET') || text.includes('word9') || text.includes('Padded')), false,
      'no dropped utterance reaches the model');
      const state = await appState(store.gateway);
      assert.equal(JSON.stringify(state.events).includes('LONG-SECRET'), false, 'no echo');
      // Whitespace deltas leave the caption unchanged, so it is sent once.
      const hello = call.frames.filter((frame) => frame.type === 'heard' && !frame.final && frame.text.startsWith('Hello'));
      assert.deepEqual(hello.map((frame) => frame.text), ['Hello', 'Hello there.']);

      // The next utterance's words arrive while this one is still being admitted: its own
      // final caption must not overwrite them. Playback of the answer drained first, and its echo
      // tail passed, so these two are ordinary speech and not an overlap.
      await until(() => call.audio.length >= 1, 'the answer audio');
      call.send({ type: 'idle', frames: call.audio.length });
      await until(() => timers.pending(80).length === 1, 'the echo tail armed');
      timers.fire(80);
      const seen = call.frames.length;
      call.sendAudio(Buffer.alloc(3_200));
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Beta words.', 'beta admitted');
      const captions = call.frames.slice(seen).filter((frame) => frame.type === 'heard');
      const firstBeta = captions.findIndex((frame) => frame.text.startsWith('Beta'));
      assert.ok(firstBeta >= 0);
      assert.equal(captions.slice(firstBeta).some((frame) => frame.text === 'Alpha.'), false,
        'no caption of the earlier utterance after the later one');
      await untilAsync(async () => (await appState(store.gateway)).events.some((event) =>
        event.event === 'message' && event.role === 'user' && event.text === 'Alpha.'), 'alpha admitted');
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

test('an app that stops reading its captions is cut off at the shared outbound budget', { timeout: 60_000 }, async (t) => {
  const ended = [];
  t.mock.method(console, 'info', (line) => {
    const text = String(line);
    if (!text.startsWith('pedellus journal: ')) return;
    const event = JSON.parse(text.slice('pedellus journal: '.length));
    if (event.event === 'app.voice.ended') ended.push(event.attributes?.reason);
  });
  // Overlong utterances are dropped whole, so nothing reaches the model: only captions flow, each
  // ending with a distinct token so even truncated captions past maxTextFrameBytes are never
  // deduplicated away and reliably fill Linux's larger loopback buffers plus the 4 MiB outbound cap.
  const utterance = Array.from({ length: 1_100 }, (_, i) => `${String(i).padStart(4, '0')}abcdefghij `);
  // Speech is silent, so only text can fill the socket.
  const fake = await fakeMistral({ utterances: Array.from({ length: 12 }, () => utterance), silentSpeech: true });
  try {
    await withVoiceChannel('voice-budget', { configured: true, baseUrl: fake.url }, async ({ base, cookie }) => {
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      // The app stops reading: nothing more leaves the kernel's receive buffer.
      call.pauseReading();
      for (let i = 0; i < 12; i += 1) call.sendAudio(Buffer.alloc(3_200));
      await until(() => ended.length >= 1, 'the call ended', 45_000);
      assert.deepEqual(ended, ['limit'], 'ended on the outbound budget');
      await until(() => fake.sttClosed >= 1, 'its transcription session closed with it');
      call.terminate();
    });
  } finally {
    await fake.close();
  }
});

test('a call speaks committed answers once, in entry order, and none from before it was ready', { timeout: 30_000 }, async () => {
  const fake = await fakeMistral({ utterances: [] });
  const frames = [];
  const handlers = {};
  const timers = manualTimers();
  let audioFrames = 0;
  const calls = createVoiceCalls({
    config: {
      apiKeyEnv: 'SYNTHETIC_VOICE_KEY', sttModel: 'stt', ttsModel: 'tts', voice: 'v', streamingDelayMs: 80, maxCallMinutes: 1,
    },
    // Entry 5 is the newest transcript entry when the call becomes ready.
    host: { threadOpen: () => true, admit: async () => true, watermark: async () => 5 },
    baseUrl: fake.url,
    env: { SYNTHETIC_VOICE_KEY: API_KEY },
    schedule: timers.schedule,
  });
  try {
    calls.onSocket({
      deviceId: 'device-1',
      sendText: (text) => { frames.push(JSON.parse(text)); return true; },
      sendAudio: () => { audioFrames += 1; return true; },
      close: () => undefined,
      isOpen: () => true,
    }, {
      onText: (handler) => { handlers.text = handler; },
      onAudio: (handler) => { handlers.audio = handler; },
      onClosed: (handler) => { handlers.closed = handler; },
    });
    handlers.text(JSON.stringify({ type: 'start', thread: 'main' }));
    await until(() => frames.some((frame) => frame.type === 'ready'), 'ready');
    // Answers committed before the call was ready are never spoken, from any tap.
    calls.final('main', 3, 1, 'Old answer.');
    calls.final('main', 5, 3, 'Older answer.');

    // Run A (after entry 5) streams; its last sentence is held back until its entry commits.
    calls.live('main', 5, 'First one. Second');
    await until(() => fake.spoken.length >= 1, 'first sentence');
    // A later frame offers A's committed entry 9 before the next generation's partial.
    calls.final('main', 9, 5, 'First one. Second one.');
    calls.live('main', 9, 'Next answer. ');
    // The late settlement tap is an idempotent fallback.
    calls.final('main', 9, 5, 'First one. Second one.');
    await until(() => fake.spoken.length >= 3, 'all sentences');
    assert.deepEqual(fake.spoken, ['First one.', 'Second one.', 'Next answer.']);

    // A partial after an entry the call has not finished is not spoken ahead of that entry.
    calls.live('main', 12, 'Too early. ');
    // The speech socket gets the tags; each sentence restates the generation's emotion and pace,
    // and a new generation starts plain.
    calls.final('main', 12, 9, 'Next answer. [emotion=sad][pace=slow] Sorry. Truly.');
    calls.live('main', 12, 'Fresh start. ');
    // An aborted attempt finishes its generation unspoken; the one after it is spoken.
    calls.final('main', 14, 12, 'Fresh start. Cut off.', true);
    calls.live('main', 14, 'After it. ');
    await until(() => fake.spoken.length >= 7, 'tagged sentences');
    assert.deepEqual(fake.spoken.slice(3),
      ['[emotion=sad][pace=slow] Sorry.', '[emotion=sad][pace=slow] Truly.', 'Fresh start.', 'After it.']);

    // A silent tool step gets one progress line by tool family, at most every 9 s; an owner
    // question waits on the owner, so it gets none.
    await until(() => audioFrames >= 7, 'all audio sent');
    handlers.text(JSON.stringify({ type: 'idle', frames: audioFrames }));
    calls.working('main', 'ask_user');
    assert.equal(timers.pending(4_500).length, 0);
    calls.working('main', 'web_search');
    await until(() => timers.pending(4_500).length === 1, 'progress armed');
    timers.fire(4_500);
    await until(() => fake.spoken.length >= 8, 'progress line');
    assert.equal(fake.spoken[7], 'Looking that up.');
    calls.working('main', 'memory_search');
    await until(() => audioFrames >= 8, 'progress audio');
    handlers.text(JSON.stringify({ type: 'idle', frames: audioFrames }));
    assert.equal(timers.pending(4_500).length, 0, 'held after a line');
    timers.fire(9_000);
    assert.equal(timers.pending(4_500).length, 1);
    timers.fire(4_500);
    await until(() => fake.spoken.length >= 9, 'second progress line');
    assert.equal(fake.spoken[8], 'Checking my notes.');
    calls.working('main', undefined);
    timers.fire(9_000);
    assert.equal(timers.pending(4_500).length, 0, 'none outside a tool step');
  } finally {
    calls.close();
    await fake.close();
  }
});

test('a fast reply with no partials is spoken before the steered input after it', { timeout: 30_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['First question.'], ['Second question.']] });
  // The first input's settlement is held until the second answer was spoken, so only the run's
  // committed entries can put the first answer first.
  const firstSettled = Promise.withResolvers();
  try {
    await withVoiceChannel('voice-order', {
      configured: true, baseUrl: fake.url, gateway: (gateway) => holdFirstSettlement(gateway, firstSettled.promise),
    }, async ({ store, base, cookie }) => {
      // Both replies come back whole (the faux provider streams instantly), so no live partial
      // of either is ever committed.
      store.script([() => fauxAssistantMessage('First answer.'), () => fauxAssistantMessage('Second answer.')]);
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');

      const entered = store.gate.hold();
      call.sendAudio(Buffer.alloc(3_200));
      await entered;
      // The second utterance arrives while the first is generating and steers into its run.
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Second question.',
        'second utterance admitted');
      const chat = await store.gateway.conversationFor(APP_CHAT_SESSION_KEY, context);
      const second = (await appState(store.gateway)).pending.find((item) => item.text.endsWith('Second question.'));
      await untilAsync(async () =>
        (await chat.commit((tx) => tx.submissionByRequest(chat.id, `app:send:${second.key}`), context)) !== undefined,
      'the second input submitted');
      store.gate.release();

      await until(() => fake.spoken.includes('Second answer.'), 'the second answer spoken');
      firstSettled.resolve();
      await untilAsync(async () => (await appState(store.gateway)).pending.length === 0, 'both inputs settled');
      assert.deepEqual(fake.spoken, ['First answer.', 'Second answer.']);
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    firstSettled.resolve();
    await fake.close();
  }
});

test('hello reports the call preset and its model control confirms an effective alias', { timeout: 20_000 }, async () => {
  const rawConfig = (raw) => {
    const { model: _model, allowedModels: _allowed, ...rest } = raw;
    return parseConfig({
      ...rest,
      modelPresets: {
        deep: { provider: 'fixture', modelId: 'alpha' },
        earlierAlias: { provider: 'fixture', modelId: 'beta', thinkingLevel: 'off' },
        quick: { provider: 'fixture', modelId: 'beta' },
      },
      modelPreset: 'deep',
    }, '/tmp');
  };
  await withVoiceChannel('voice-hello', {
    configured: true, baseUrl: 'ws://127.0.0.1:9', voice: { preset: 'quick' }, store: { rawConfig },
  }, async ({ store, base, cookie }) => {
    const device = deviceClient(base, cookie);
    await device.open();
    try {
      const hello = await handbackRequest(device, 'h1', 'hello', { v: 2, cursor: null });
      assert.equal(hello.voice, true);
      assert.equal(hello.voicePreset, 'quick');
      const { thread } = await handbackRequest(device, 'create', 'thread.create', { key: 'preset-thread' });
      await device.wait(() => device.events('model').some((event) => event.thread === thread && event.preset === 'deep'), 'initial model');
      await handbackRequest(device, 'switch', 'control', { thread, command: 'model', args: 'quick' });
      await device.wait(() => device.events('model').some((event) => event.thread === thread && event.preset === 'quick'),
        'confirmation under the requested alias');
      // The confirmation is this control's own push: it carries the control's request id, so the
      // app can never be satisfied by a snapshot or another device's event naming the same preset.
      assert.equal(device.events('model').find((event) => event.thread === thread && event.preset === 'quick').request, 'switch');
      assert.deepEqual(await store.gateway.selectedModel(`app:chat:${thread}`, context),
        { provider: 'fixture', modelId: 'beta', thinkingLevel: 'off' });
    } finally {
      await device.close();
    }
  });
});

test('a guarded call fork cannot cross a committed New context while an explicit history fork can', { timeout: 20_000 }, async () => {
  await withVoiceChannel('call-context', { configured: false }, async ({ base, cookie }) => {
    const device = deviceClient(base, cookie);
    await device.open();
    try {
      await createCallFork(device);
      const from = { thread: 'main', messageId: device.events('message').find((event) => event.key === 'anchor' && event.role === 'assistant').id };
      await handbackRequest(device, 'new', 'control', { command: 'new' });
      await device.wait(() => device.events('divider').some((event) => event.reason === 'new'), 'New context applied');
      device.send({ type: 'req', id: 'old-call', op: 'thread.create', key: 'old-call', from, requireActiveContext: true });
      await device.wait(() => device.response('old-call') !== undefined, 'stale call fork refused');
      assert.equal(device.response('old-call').error, 'bad_request');
      await handbackRequest(device, 'history-fork', 'thread.create', { key: 'history-fork', from });
      await handbackRequest(device, 'fresh', 'send', { key: 'fresh', text: 'A fresh example.' });
      const fresh = () => device.events('message').find((event) => event.key === 'fresh' && event.role === 'assistant');
      await device.wait(fresh, 'fresh answer');
      await handbackRequest(device, 'fresh-call', 'thread.create', {
        key: 'fresh-call', from: { thread: 'main', messageId: fresh().id }, requireActiveContext: true,
      });
    } finally {
      await device.close();
    }
  });
});

test('a slow answer gets one spoken acknowledgement, a fast one none, and no filler is written anywhere', { timeout: 30_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['Slow question.'], ['Fast question.']] });
  try {
    await withVoiceChannel('voice-ack', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
      store.setAnswer('Okay.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');

      const entered = store.gate.hold();
      call.sendAudio(Buffer.alloc(3_200));
      await entered;
      await until(() => timers.pending(1_200).length === 1, 'the acknowledgement armed');
      timers.fire(1_200);
      await until(() => fake.spoken.length === 1, 'the acknowledgement spoken');
      assert.ok(ACK_FILLERS.includes(fake.spoken[0]), fake.spoken[0]);
      assert.equal(timers.fire(1_200), 0, 'at most one per utterance');
      store.gate.release();
      await until(() => fake.spoken.includes('Okay.'), 'the answer after it');
      await until(() => call.audio.length >= 2, 'both played');
      call.send({ type: 'idle', frames: call.audio.length });
      await until(() => timers.pending(80).length === 1, 'the echo tail armed');
      timers.fire(80);

      store.setAnswer('Fine.');
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.final && frame.text === 'Fast question.', 'admitted');
      await until(() => fake.spoken.includes('Fine.'), 'the fast answer');
      assert.equal(timers.pending(1_200).length, 0, 'no acknowledgement once the answer is heard');
      assert.equal(fake.spoken.length, 3);

      // Speech only: not in the transcript the model reads, the channel state, or a call frame.
      const written = JSON.stringify(await appState(store.gateway)) +
        JSON.stringify(store.captured.map((request) => request.messages)) + JSON.stringify(call.frames);
      for (const line of FILLERS) assert.equal(written.includes(line), false, line);
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

test('the owner talking again cancels a pending acknowledgement', { timeout: 30_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['First.'], ['Second.']] });
  try {
    await withVoiceChannel('voice-ack-cancel', { configured: true, baseUrl: fake.url }, async ({ store, base, cookie, timers }) => {
      store.setAnswer('Okay.');
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      const entered = store.gate.hold();
      call.sendAudio(Buffer.alloc(3_200));
      await entered;
      await until(() => timers.pending(1_200).length === 1, 'the acknowledgement armed');
      const [first] = timers.pending(1_200);
      call.sendAudio(Buffer.alloc(3_200));
      await call.waitFor((frame) => frame.type === 'heard' && frame.text === 'Second.', 'the next words');
      assert.equal(first.live, false, 'cancelled by the owner talking');
      store.gate.release();
      await until(() => fake.spoken.includes('Okay.'), 'the answer');
      timers.fire(1_200);
      assert.equal(fake.spoken.some((text) => FILLERS.includes(text)), false);
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

test('a silent tool step gets a progress line, and the answer after it follows', { timeout: 40_000 }, async () => {
  const fake = await fakeMistral({ utterances: [['Look it up.']] });
  try {
    await withVoiceChannel('voice-progress', {
      configured: true, baseUrl: fake.url, store: { tools: ['bash'] },
    }, async ({ store, base, cookie, timers }) => {
      // The tool step lasts until the check creates `release` (bounded at 20 s either way).
      const release = join(store.workspace, 'release');
      const wait = `for i in $(seq 1 400); do [ -e '${release}' ] && exit 0; sleep 0.05; done; exit 1`;
      store.script([
        () => fauxAssistantMessage([
          { type: 'text', text: 'Let me look.' },
          fauxToolCall('bash', { command: wait }, { id: 'call-1' }),
        ], { stopReason: 'toolUse' }),
        () => fauxAssistantMessage('Found it.'),
      ]);
      const call = await voiceClient(base, cookie);
      call.send({ type: 'start', thread: 'main' });
      await call.waitFor((frame) => frame.type === 'ready', 'ready');
      call.sendAudio(Buffer.alloc(3_200));
      await until(() => fake.spoken.includes('Let me look.'), 'the line before the tool');
      await until(() => call.audio.length >= 1, 'its audio');
      call.send({ type: 'idle', frames: call.audio.length });
      await until(() => timers.pending(4_500).length === 1, 'progress armed in the tool step');
      timers.fire(4_500);
      await until(() => fake.spoken.length === 2, 'the progress line');
      assert.equal(fake.spoken[1], 'Still on it.');
      assert.equal(timers.pending(9_000).length, 1, 'the next one waits');
      await writeFile(release, '');
      await until(() => fake.spoken.includes('Found it.'), 'the answer');
      assert.deepEqual(fake.spoken, ['Let me look.', 'Still on it.', 'Found it.']);
      await until(() => timers.pending(4_500).length === 0, 'no progress line after the step');
      call.send({ type: 'end' });
      await call.waitClosed();
    });
  } finally {
    await fake.close();
  }
});

/** `gateway` whose main chat's first submission settles only once `release` resolves. */
function holdFirstSettlement(gateway, release) {
  const bind = (target, prop) => {
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  let first = true;
  const held = (submission) => new Proxy(submission, {
    get: (target, prop) => prop !== 'wait' ? bind(target, prop) : async (ctx) => {
      const settled = await target.wait(ctx);
      await release;
      return settled;
    },
  });
  const chat = (conversation) => new Proxy(conversation, {
    get: (target, prop) => prop !== 'submit' ? bind(target, prop) : async (draft, ctx) => {
      const submission = await target.submit(draft, ctx);
      if (!first) return submission;
      first = false;
      return held(submission);
    },
  });
  return new Proxy(gateway, {
    get: (target, prop) => prop !== 'conversationFor' ? bind(target, prop) : async (key, ctx) => {
      const conversation = await target.conversationFor(key, ctx);
      return key === APP_CHAT_SESSION_KEY ? chat(conversation) : conversation;
    },
  });
}

/**
 * Journal events from the gateway's `console.info` lines (docs/VOICE.md, Diagnostics), so a check
 * waits on a diagnostic instead of on elapsed time.
 */
function collectJournal(t) {
  const events = [];
  t.mock.method(console, 'info', (line) => {
    const text = String(line);
    if (!text.startsWith('pedellus journal: ')) return;
    events.push(JSON.parse(text.slice('pedellus journal: '.length)));
  });
  return { events, lines: () => events.map((event) => JSON.stringify(event)), of: (name) => events.filter((event) => event.event === name) };
}

/**
 * Filler timers driven by hand: nothing fires unless a check fires it, so a filler is never spoken
 * by accident and never depends on how fast the machine is.
 */
function manualTimers() {
  const timers = [];
  return {
    timers,
    schedule(run, ms) {
      const timer = { run, ms, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
    pending: (ms) => timers.filter((timer) => timer.live && timer.ms === ms),
    /** Run every live timer of `ms` now; returns how many ran. */
    fire(ms) {
      const due = timers.filter((timer) => timer.live && timer.ms === ms);
      for (const timer of due) {
        timer.live = false;
        timer.run();
      }
      return due.length;
    },
  };
}

/**
 * A channel with one paired device; `configured` adds `app.voice` pointed at the fake (plus
 * `voice` fields), `gateway` wraps the gateway the adapter runs on. Filler timers are manual.
 */
async function withVoiceChannel(label, { configured, baseUrl, voice = {}, store: storeOptions = {}, gateway, media }, body) {
  const store = await openAppStore(label, {
    ...storeOptions,
    appBlock: configured ? { voice: { apiKeyEnv: 'SYNTHETIC_VOICE_KEY', streamingDelayMs: 80, ...voice } } : {},
  });
  const timers = manualTimers();
  let app;
  try {
    app = startApp(store, {
      ...(media === undefined ? {} : { media: await media(store) }),
      ...(configured ? {
        voice: store.config.app.voice,
        voiceProvider: { baseUrl, env: { SYNTHETIC_VOICE_KEY: API_KEY }, schedule: timers.schedule },
      } : {}),
      ...(gateway === undefined ? {} : { gateway: gateway(store.gateway) }),
    });
    const base = `http://127.0.0.1:${await app.port}`;
    const created = await store.gateway.appConsole.console().pair('phone');
    const exchange = await postPair(base, created.code, 'phone');
    assert.equal(exchange.status, 204);
    await body({ store, base, cookie: exchange.cookie.split(';')[0], timers });
  } finally {
    await app?.stop();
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
    // `ws` keeps its TCP socket private; pausing it is the only way to model an app that stops reading.
    pauseReading: () => socket._socket.pause(),
    terminate: () => socket.terminate(),
    waitFor: (predicate, label) => until(() => frames.some(predicate) || closed !== undefined, label)
      .then(() => assert.ok(frames.some(predicate), `${label}: the call closed ${closed}`)),
    waitClosed: () => closing,
  };
}

/** A minimal fake of both Mistral realtime sockets, following the documented session protocol. */
async function fakeMistral({ utterances, badAudioFlushes = 0, silentSpeech = false, stallSpeech = false }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const fake = {
    url: `ws://127.0.0.1:${server.address().port}`,
    authorizations: [],
    spoken: [],
    ttsSessions: 0,
    sttClosed: 0,
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  let utterance = 0;
  let flushes = 0;
  server.on('connection', (ws, request) => {
    fake.authorizations.push(request.headers.authorization);
    const tts = request.url.startsWith('/v1/audio/speech/realtime');
    if (tts) fake.ttsSessions += 1;
    else ws.on('close', () => { fake.sttClosed += 1; });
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
        if (stallSpeech) return;
        if (silentSpeech) return send({ type: 'speech.audio.done', usage: {} });
        if (flushes++ < badAudioFlushes) {
          return send({ type: 'speech.audio.delta', audio_data: Buffer.from('NOTAWAVEFILE....').toString('base64') });
        }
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

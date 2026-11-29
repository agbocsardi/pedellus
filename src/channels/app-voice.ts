/**
 * Voice calls on the app channel (docs/VOICE.md).
 *
 * One call at a time. A call relays the app's microphone to Mistral's realtime transcription,
 * admits each finished utterance through the adapter's ordinary owner-send path, and speaks the
 * thread's live answer through Mistral's realtime speech. It holds no authority of its own: the
 * only thing it can do to the agent is what a typed `send` from the same device can do.
 */

import { randomBytes } from "node:crypto";
import type { AppVoiceConfig } from "../config.js";
import { looksLikeOAuthCallback } from "../mcp/surface.js";
import { journalEvent } from "../observability.js";
import type { AppVoiceHooks, AppVoiceSocket } from "./app-listener.js";
import { APP_CLOSE, APP_LIMITS } from "./app-protocol.js";
import { VOICE, type VoiceError, type VoiceServerFrame } from "./generated/protocol-v2.js";
import {
  MISTRAL_REALTIME_BASE,
  MistralStt,
  MistralTts,
  type MistralConnection,
} from "./voice-mistral.js";
import { SpeechSegmenter } from "./voice-speech.js";

/** Extra wait after `turn.end` beyond the streaming delay, for the turn's last text deltas. */
const TURN_TEXT_GRACE_MS = 200;
/** A socket that has not sent `start` within this long is closed as a protocol violation. */
const START_DEADLINE_MS = 10_000;

/** What the adapter offers a call: exactly the owner-send admission of one device. */
export interface VoiceCallHost {
  /** Whether `thread` is an open thread that can take a send now. */
  threadOpen(thread: string): boolean;
  /**
   * Admit one utterance as an owner send from `deviceId`; `false` when it was refused, including
   * when the device is no longer live at the admission commit.
   */
  admit(utterance: {
    readonly deviceId: string;
    readonly thread: string;
    readonly key: string;
    readonly text: string;
    readonly interrupted: boolean;
  }): Promise<boolean>;
}

export interface VoiceCallOptions {
  readonly config: AppVoiceConfig;
  readonly host: VoiceCallHost;
  /** Provider origin; tests point it at a local fake. */
  readonly baseUrl?: string;
  /** Where `config.apiKeyEnv` is read at call start; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * The delivery's taps identify a generation by Durable's transcript, not by its text: every
 * generation ends by committing one assistant entry (its answer, a tool-calling answer, or an
 * aborted or failed attempt), and entry ids are store-wide and increasing. So a generation is named
 * by the newest assistant entry before it (`after`, `-1` for none), and it is finished, at most
 * once, by its own committed entry (`entry`).
 */
export interface VoiceCalls {
  onSocket(socket: AppVoiceSocket, hooks: AppVoiceHooks): void;
  /** Whether a call is listening on `thread`, so the adapter can skip work for the taps. */
  listening(thread: string): boolean;
  /** The committed partial text of the live generation after assistant entry `after`. */
  live(thread: string, after: number, text: string): void;
  /** The committed text of the generation after `after`: its answer, or its text before a tool call. */
  final(thread: string, entry: number, after: number, text: string): void;
  /** End the call of a revoked device. */
  closeDevice(deviceId: string): void;
  /** End any call; the adapter is stopping. */
  close(): void;
}

/** The model-facing prefix of every spoken utterance; the durable echo keeps the owner's words. */
export function voiceInputPrefix(interrupted: boolean): string {
  return "[Voice call: the owner said this aloud; it was transcribed automatically and may contain " +
    "recognition errors. Your reply is read aloud by text-to-speech: answer in brief, natural spoken " +
    "sentences with no markdown, lists, tables, code or URLs (the written chat keeps anything they " +
    "need to read). Before slow tool work, first say one short sentence about what you are doing." +
    (interrupted ? " The owner interrupted your previous spoken reply, so they did not hear all of it." : "") +
    "]";
}

interface Generation {
  /** The newest assistant entry before this generation; the generation's identity. */
  readonly after: number;
  readonly segmenter: SpeechSegmenter;
  /** Barged in on: nothing more of it is spoken. */
  muted: boolean;
  /** Its committed entry was fed; later frames of it are stale. */
  done: boolean;
}

interface Call {
  readonly socket: AppVoiceSocket;
  readonly id: string;
  /** Aborted when the call ends, giving up any provider handshake still pending. */
  readonly abort: AbortController;
  thread?: string;
  ready: boolean;
  ended: boolean;
  stt?: MistralStt;
  /** The speech session in use, opened lazily; replaced after a barge-in. */
  tts?: Promise<MistralTts> | undefined;
  /** Serializes sentences so they are spoken in order even while a session opens. */
  speech: Promise<void>;
  /** Bumped by every barge-in: a sentence queued under an older epoch is never spoken. */
  epoch: number;
  connection?: MistralConnection;
  /** Text of the utterance being heard. */
  heard: string;
  finalizeTimer?: ReturnType<typeof setTimeout> | undefined;
  startTimer?: ReturnType<typeof setTimeout>;
  turns: number;
  /** Agent audio was sent and the app has not reported its playback drained since. */
  audible: boolean;
  interruptedNext: boolean;
  generation?: Generation;
  /** The newest assistant entry already finished; anything at or before it is stale. */
  finishedThrough: number;
  sampleRate?: number;
  limitTimer?: ReturnType<typeof setTimeout>;
}

/** A caption could be the start of a URL: it is withheld until the utterance is checked whole. */
function urlShaped(text: string): boolean {
  if (/\s/u.test(text)) return false;
  return /^https?:\/\//iu.test(text) || "https://".startsWith(text.slice(0, 8).toLowerCase()) ||
    "http://".startsWith(text.slice(0, 7).toLowerCase());
}

/**
 * One `heard` frame within the wire bound: a long utterance shows its newest words, cut at a code
 * point, so the serialized frame never exceeds `VOICE.maxTextFrameBytes`.
 */
function heardFrame(text: string, final: boolean): string {
  let shown = text;
  let frame = JSON.stringify({ type: "heard", text: shown, final } satisfies VoiceServerFrame);
  for (let bytes = Buffer.byteLength(frame); bytes > VOICE.maxTextFrameBytes && shown.length > 0;
    bytes = Buffer.byteLength(frame)) {
    const excessUnits = Math.ceil((bytes - VOICE.maxTextFrameBytes) * shown.length / bytes);
    shown = shown.slice(Math.max(16, excessUnits));
    if (/^[\uDC00-\uDFFF]/u.test(shown)) shown = shown.slice(1);
    frame = JSON.stringify({ type: "heard", text: `…${shown}`, final } satisfies VoiceServerFrame);
  }
  return frame;
}

export function createVoiceCalls(options: VoiceCallOptions): VoiceCalls {
  const { config, host } = options;
  const baseUrl = options.baseUrl ?? MISTRAL_REALTIME_BASE;
  let current: Call | undefined;

  const send = (call: Call, frame: VoiceServerFrame): void => {
    if (!call.ended) call.socket.sendText(JSON.stringify(frame));
  };

  const end = (call: Call, error?: VoiceError, code: number = 1000): void => {
    if (call.ended) return;
    if (error !== undefined) send(call, { type: "error", error });
    call.ended = true;
    if (current === call) current = undefined;
    if (call.finalizeTimer !== undefined) clearTimeout(call.finalizeTimer);
    if (call.limitTimer !== undefined) clearTimeout(call.limitTimer);
    if (call.startTimer !== undefined) clearTimeout(call.startTimer);
    call.abort.abort();
    call.stt?.close();
    void call.tts?.then((tts) => tts.close(), () => undefined);
    call.socket.close(code);
    journalEvent("app.voice.ended", error === undefined ? {} : { reason: error });
  };

  const openTts = (call: Call): Promise<MistralTts> => {
    const opening = MistralTts.open(call.connection!, { model: config.ttsModel, voice: config.voice }, {
      onAudio(pcm, sampleRate) {
        if (call.ended || call.tts !== opening) return;
        if (call.sampleRate !== sampleRate) {
          call.sampleRate = sampleRate;
          send(call, { type: "format", sampleRate });
        }
        call.audible = true;
        // An app that stops reading its audio ends the call rather than growing a buffer.
        if (!call.socket.sendAudio(pcm)) end(call, "limit");
      },
      // An established speech session that drops (an idle close included) is only discarded: the
      // next sentence opens a new one, and only a failed open ends the call.
      onFailure() {
        if (call.tts === opening) call.tts = undefined;
      },
    });
    call.tts = opening;
    opening.catch(() => {
      if (call.tts === opening) end(call, "provider");
    });
    return opening;
  };

  const speak = (call: Call, sentence: string): void => {
    const epoch = call.epoch;
    call.speech = call.speech.then(async () => {
      if (call.ended || call.epoch !== epoch) return;
      const tts = await (call.tts ?? openTts(call));
      // A barge-in while the session opened drops this sentence too.
      if (!call.ended && call.epoch === epoch) tts.speak(sentence);
    }).catch(() => undefined);
  };

  /** The owner started talking over the agent: silence it and drop the rest of its generation. */
  const bargeIn = (call: Call): void => {
    if (!call.audible) return;
    call.audible = false;
    call.interruptedNext = true;
    call.epoch += 1;
    if (call.generation !== undefined) call.generation.muted = true;
    const stale = call.tts;
    call.tts = undefined;
    void stale?.then((tts) => tts.close(), () => undefined);
    send(call, { type: "stop" });
    // A fresh session is opened now so the next answer does not wait for the handshake. It is
    // queued behind every older sentence (each of which now returns without opening anything),
    // and every newer sentence finds it in `call.tts`, so it is the one replacement.
    call.speech = call.speech.then(() => {
      if (!call.ended && call.tts === undefined) void openTts(call).catch(() => undefined);
    });
  };

  const finalize = async (call: Call): Promise<void> => {
    if (call.finalizeTimer !== undefined) {
      clearTimeout(call.finalizeTimer);
      call.finalizeTimer = undefined;
    }
    const text = call.heard.trim().slice(0, APP_LIMITS.sendTextChars);
    call.heard = "";
    if (text === "" || call.ended || call.thread === undefined) return;
    // A callback-shaped utterance is dropped whole, as a typed one never becomes a turn: no echo,
    // no model input, no caption. (A spoken URL is implausible; the check keeps the invariant.)
    if (looksLikeOAuthCallback(text)) {
      journalEvent("app.voice.utterance_dropped", { reason: "callback" });
      return;
    }
    const key = `v_${call.id}_${call.turns++}`;
    const interrupted = call.interruptedNext;
    call.interruptedNext = false;
    let admitted = false;
    try {
      admitted = await host.admit({ deviceId: call.socket.deviceId, thread: call.thread, key, text, interrupted });
    } catch (error) {
      journalEvent("app.voice.admit_failed", {}, error);
    }
    if (!admitted) return end(call, "thread");
    if (!call.ended) call.socket.sendText(heardFrame(text, true));
  };

  const start = async (call: Call, thread: string): Promise<void> => {
    if (!APP_LIMITS.threadIdPattern.test(thread) || !host.threadOpen(thread)) return end(call, "thread");
    call.thread = thread;
    const apiKey = (options.env ?? process.env)[config.apiKeyEnv];
    if (apiKey === undefined || apiKey === "") return end(call, "unavailable");
    call.connection = { baseUrl, apiKey, signal: call.abort.signal };
    const sttOpening = MistralStt.open(call.connection, {
      model: config.sttModel, streamingDelayMs: config.streamingDelayMs, sampleRate: VOICE.inputSampleRate,
    }, {
      onTurnStart() {
        // A new turn closes the previous turn's text (Mistral's turn guidance).
        if (call.finalizeTimer !== undefined) void finalize(call);
      },
      onTurnEnd() {
        if (call.ended) return;
        if (call.finalizeTimer !== undefined) clearTimeout(call.finalizeTimer);
        call.finalizeTimer = setTimeout(() => void finalize(call), config.streamingDelayMs + TURN_TEXT_GRACE_MS);
        call.finalizeTimer.unref?.();
      },
      onText(text) {
        if (call.ended) return;
        const fresh = call.heard.trim() === "";
        call.heard = (call.heard + text).slice(0, APP_LIMITS.sendTextChars);
        const shown = call.heard.trim();
        if (shown === "") return;
        if (fresh) bargeIn(call);
        if (!urlShaped(shown)) call.socket.sendText(heardFrame(shown, false));
      },
      onFailure() { end(call, "provider"); },
    });
    // Both sessions open in parallel; whichever succeeded is closed if the other failed. A hang-up
    // meanwhile aborts both handshakes through the call's signal.
    const ttsOpening = openTts(call);
    try {
      call.stt = await sttOpening;
      await ttsOpening;
    } catch {
      void sttOpening.then((stt) => stt.close(), () => undefined);
      return end(call, "provider");
    }
    // A hang-up after the sessions opened found no transcription session to close.
    if (call.ended) {
      call.stt.close();
      return;
    }
    call.ready = true;
    call.limitTimer = setTimeout(() => end(call, "limit"), config.maxCallMinutes * 60_000);
    call.limitTimer.unref?.();
    journalEvent("app.voice.started", {});
    send(call, { type: "ready" });
  };

  const onText = (call: Call, text: string): void => {
    let frame: { readonly type?: unknown; readonly thread?: unknown };
    try {
      frame = JSON.parse(text) as typeof frame;
    } catch {
      return end(call, undefined, APP_CLOSE.protocol);
    }
    if (frame === null || typeof frame !== "object") return end(call, undefined, APP_CLOSE.protocol);
    if (frame.type === "start" && call.thread === undefined && typeof frame.thread === "string") {
      if (call.startTimer !== undefined) clearTimeout(call.startTimer);
      void start(call, frame.thread).catch(() => end(call, "provider"));
    } else if (frame.type === "idle" && call.thread !== undefined) {
      call.audible = false;
    } else if (frame.type === "end") {
      end(call);
    } else {
      end(call, undefined, APP_CLOSE.protocol);
    }
  };

  /** The ready call on `thread`, if any. */
  const callOn = (thread: string): Call | undefined => {
    const call = current;
    return call !== undefined && call.ready && !call.ended && call.thread === thread ? call : undefined;
  };

  /** A frame or entry of a generation older than one already finished or in progress. */
  const stale = (call: Call, after: number): boolean =>
    after < call.finishedThrough || (call.generation !== undefined && after < call.generation.after);

  /** The generation after `after`, started fresh when it is not the one in progress. */
  const generationAfter = (call: Call, after: number): Generation => {
    if (call.generation?.after !== after) {
      call.generation = { after, segmenter: new SpeechSegmenter(), muted: false, done: false };
    }
    return call.generation;
  };

  const speakAll = (call: Call, generation: Generation, sentences: readonly string[]): void => {
    if (generation.muted) return;
    for (const sentence of sentences) speak(call, sentence);
  };

  return {
    onSocket(socket, hooks) {
      const call: Call = {
        socket, id: randomBytes(9).toString("base64url"), abort: new AbortController(), ready: false, ended: false,
        speech: Promise.resolve(), epoch: 0, heard: "", turns: 0, audible: false, interruptedNext: false,
        finishedThrough: -1,
      };
      // One call per gateway: the newer one wins, like a second stream for the same device.
      if (current !== undefined) end(current, undefined, APP_CLOSE.replaced);
      current = call;
      call.startTimer = setTimeout(() => {
        if (call.thread === undefined) end(call, undefined, APP_CLOSE.protocol);
      }, START_DEADLINE_MS);
      call.startTimer.unref?.();
      hooks.onText((text) => {
        if (!call.ended) onText(call, text);
      });
      hooks.onAudio((pcm) => {
        if (call.ready && !call.ended) call.stt?.append(pcm);
      });
      hooks.onClosed(() => end(call));
    },
    listening(thread) {
      return callOn(thread) !== undefined;
    },
    live(thread, after, text) {
      const call = callOn(thread);
      if (call === undefined || text === "" || stale(call, after)) return;
      const generation = generationAfter(call, after);
      if (generation.done) return;
      speakAll(call, generation, generation.segmenter.update(text, false));
    },
    final(thread, entry, after, text) {
      const call = callOn(thread);
      // Each entry is finished at most once: a steered sibling's or a late delivery's copy is stale.
      if (call === undefined || entry <= call.finishedThrough || stale(call, after)) return;
      call.finishedThrough = entry;
      const generation = generationAfter(call, after);
      if (generation.done) return;
      generation.done = true;
      speakAll(call, generation, generation.segmenter.update(text, true));
    },
    closeDevice(deviceId) {
      if (current !== undefined && current.socket.deviceId === deviceId) {
        end(current, undefined, APP_CLOSE.unauthorized);
      }
    },
    close() {
      if (current !== undefined) end(current, undefined, 1001);
    },
  };
}

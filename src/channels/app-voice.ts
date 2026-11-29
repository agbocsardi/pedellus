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

/** What the adapter offers a call: exactly the owner-send admission of one device. */
export interface VoiceCallHost {
  /** Whether `thread` is an open thread that can take a send now. */
  threadOpen(thread: string): boolean;
  /** Admit one utterance as an owner send from `deviceId`; `false` when it was refused. */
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

export interface VoiceCalls {
  onSocket(socket: AppVoiceSocket, hooks: AppVoiceHooks): void;
  /** The committed text of the live generation of the run that owns `thread`'s preview. */
  live(thread: string, text: string): void;
  /** The settled answer text of a run in `thread`. */
  answer(thread: string, text: string): void;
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

interface Call {
  readonly socket: AppVoiceSocket;
  readonly id: string;
  thread?: string;
  ready: boolean;
  ended: boolean;
  stt?: MistralStt;
  /** The speech session in use, opened lazily; replaced after a barge-in. */
  tts?: Promise<MistralTts> | undefined;
  /** Serializes sentences so they are spoken in order even while a session opens. */
  speech: Promise<void>;
  connection?: MistralConnection;
  /** Text of the utterance being heard. */
  heard: string;
  finalizeTimer?: ReturnType<typeof setTimeout> | undefined;
  turns: number;
  /** Agent audio was sent and the app has not reported its playback drained since. */
  audible: boolean;
  interruptedNext: boolean;
  generation?: { text: string; readonly segmenter: SpeechSegmenter; muted: boolean };
  sampleRate?: number;
  limitTimer?: ReturnType<typeof setTimeout>;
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
        call.socket.sendAudio(pcm);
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
    call.speech = call.speech.then(async () => {
      if (call.ended) return;
      const tts = await (call.tts ?? openTts(call));
      if (!call.ended) tts.speak(sentence);
    }).catch(() => undefined);
  };

  /** The owner started talking over the agent: silence it and drop the rest of its generation. */
  const bargeIn = (call: Call): void => {
    if (!call.audible) return;
    call.audible = false;
    call.interruptedNext = true;
    if (call.generation !== undefined) call.generation.muted = true;
    const stale = call.tts;
    call.tts = undefined;
    void stale?.then((tts) => tts.close(), () => undefined);
    send(call, { type: "stop" });
    // A fresh session is opened now so the next answer does not wait for the handshake.
    call.speech = call.speech.then(() => { if (!call.ended) void openTts(call).catch(() => undefined); });
  };

  const finalize = async (call: Call): Promise<void> => {
    if (call.finalizeTimer !== undefined) {
      clearTimeout(call.finalizeTimer);
      call.finalizeTimer = undefined;
    }
    const text = call.heard.trim().slice(0, APP_LIMITS.sendTextChars);
    call.heard = "";
    if (text === "" || call.ended || call.thread === undefined) return;
    const key = `v_${call.id}_${call.turns++}`;
    const interrupted = call.interruptedNext;
    call.interruptedNext = false;
    send(call, { type: "heard", text, final: true });
    let admitted = false;
    try {
      admitted = await host.admit({ deviceId: call.socket.deviceId, thread: call.thread, key, text, interrupted });
    } catch (error) {
      journalEvent("app.voice.admit_failed", {}, error);
    }
    if (!admitted) end(call, "thread");
  };

  const start = async (call: Call, thread: string): Promise<void> => {
    if (!APP_LIMITS.threadIdPattern.test(thread) || !host.threadOpen(thread)) return end(call, "thread");
    call.thread = thread;
    const apiKey = (options.env ?? process.env)[config.apiKeyEnv];
    if (apiKey === undefined || apiKey === "") return end(call, "unavailable");
    call.connection = { baseUrl, apiKey };
    const sttOpening = MistralStt.open(call.connection, {
      model: config.sttModel, streamingDelayMs: config.streamingDelayMs, sampleRate: VOICE.inputSampleRate,
    }, {
      onTurnStart() {
        // A new turn closes the previous turn's text (Mistral's turn guidance).
        if (call.finalizeTimer !== undefined) void finalize(call);
      },
      onTurnEnd() {
        if (call.finalizeTimer !== undefined) clearTimeout(call.finalizeTimer);
        call.finalizeTimer = setTimeout(() => void finalize(call), config.streamingDelayMs + TURN_TEXT_GRACE_MS);
        call.finalizeTimer.unref?.();
      },
      onText(text) {
        if (call.ended) return;
        const fresh = call.heard.trim() === "";
        call.heard = (call.heard + text).slice(0, APP_LIMITS.sendTextChars);
        if (call.heard.trim() === "") return;
        if (fresh) bargeIn(call);
        send(call, { type: "heard", text: call.heard.trim(), final: false });
      },
      onFailure() { end(call, "provider"); },
    });
    // Both sessions open in parallel; whichever succeeded is closed if the other failed.
    const ttsOpening = openTts(call);
    try {
      call.stt = await sttOpening;
      await ttsOpening;
    } catch {
      void sttOpening.then((stt) => stt.close(), () => undefined);
      return end(call, "provider");
    }
    // A hang-up while the sessions opened found no transcription session to close.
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
      void start(call, frame.thread).catch(() => end(call, "provider"));
    } else if (frame.type === "idle" && call.thread !== undefined) {
      call.audible = false;
    } else if (frame.type === "end") {
      end(call);
    } else {
      end(call, undefined, APP_CLOSE.protocol);
    }
  };

  const feed = (thread: string, text: string, final: boolean): void => {
    const call = current;
    if (call === undefined || !call.ready || call.ended || call.thread !== thread || text === "") return;
    // A generation's text only grows; text that does not extend the last one is a new generation.
    if (call.generation === undefined || !text.startsWith(call.generation.text)) {
      call.generation = { text: "", segmenter: new SpeechSegmenter(), muted: false };
    }
    const generation = call.generation;
    generation.text = text;
    const sentences = generation.segmenter.update(text, final);
    if (generation.muted) return;
    for (const sentence of sentences) speak(call, sentence);
  };

  return {
    onSocket(socket, hooks) {
      const call: Call = {
        socket, id: randomBytes(9).toString("base64url"), ready: false, ended: false,
        speech: Promise.resolve(), heard: "", turns: 0, audible: false, interruptedNext: false,
      };
      // One call per gateway: the newer one wins, like a second stream for the same device.
      if (current !== undefined) end(current, undefined, APP_CLOSE.replaced);
      current = call;
      hooks.onText((text) => onText(call, text));
      hooks.onAudio((pcm) => {
        if (call.ready && !call.ended) call.stt?.append(pcm);
      });
      hooks.onClosed(() => end(call));
    },
    live(thread, text) {
      feed(thread, text, false);
    },
    answer(thread, text) {
      feed(thread, text, true);
    },
    close() {
      if (current !== undefined) end(current, undefined, 1001);
    },
  };
}

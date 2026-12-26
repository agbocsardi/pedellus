import type { AppVoiceConfig } from "../../../types/config.js";
/**
 * Voice calls on the app channel (docs/VOICE.md).
 *
 * One call at a time. A call relays the app's microphone to Mistral's realtime transcription,
 * admits each finished utterance through the adapter's ordinary owner-send path, and speaks the
 * thread's live answer through Mistral's realtime speech. It holds no authority of its own: the
 * only thing it can do to the agent is what a typed `send` from the same device can do.
 */

import { randomBytes } from "node:crypto";

import { looksLikeOAuthCallback, OAUTH_CALLBACK_MAX_CHARS } from "../../../integrations/mcp/surface.js";
import { journalEvent } from "../../../shared/diagnostics/observability.js";
import type { AppVoiceHooks, AppVoiceSocket } from "../app-listener.js";
import { APP_CLOSE, APP_LIMITS } from "../app-protocol.js";
import { VOICE, type VoiceError, type VoiceServerFrame } from "../../generated/protocol-v2.js";
import {
  MISTRAL_REALTIME_BASE,
  MistralStt,
  MistralTts,
  type MistralConnection,
} from "../../voice-mistral.js";
import { SPEECH_EMOTIONS, SPEECH_PACES, SPEECH_SOUNDS, SpeechSegmenter } from "../../voice-speech.js";

/** Extra wait after `turn.end` beyond the streaming delay, for the turn's last text deltas. */
const TURN_TEXT_GRACE_MS = 200;
/** A socket that has not sent `start` within this long is closed as a protocol violation. */
const START_DEADLINE_MS = 10_000;
/** An admitted utterance with nothing of its answer spoken this long after gets one acknowledgement. */
const ACK_AFTER_MS = 1_200;
/** Silence during a tool step this long gets one progress line. */
const PROGRESS_AFTER_MS = 4_500;
/** A progress line is spoken at most this often. */
const PROGRESS_EVERY_MS = 9_000;
/** Unsent plus unacknowledged sentences, and the longest synthesis may go without a completion. */
const MAX_TTS_OUTSTANDING = 32;
const TTS_COMPLETION_MS = 20_000;

/** Spoken acknowledgements (VOICE.md, Fillers): never the model's words, never in the transcript. */
export const ACK_FILLERS: readonly string[] = [
  "[um] Let me think.", "Hmm, one sec.", "[breath] Okay, let me see.", "Give me a second.", "[uh] Right, let me check.",
];
/** Progress lines for a tool step, by tool family; any other tool gets a generic line. */
export const PROGRESS_FILLERS = {
  web: "Looking that up.",
  memory: "Checking my notes.",
  other: ["Still on it.", "Working on it."],
} as const;

/** The progress line for `tool`, never `last` when there is another to say. */
function progressLine(tool: string, last: string | undefined): string {
  if (tool.startsWith("web_")) return PROGRESS_FILLERS.web;
  if (tool.startsWith("memory_")) return PROGRESS_FILLERS.memory;
  return PROGRESS_FILLERS.other.find((line) => line !== last) ?? PROGRESS_FILLERS.other[0];
}

/** A random acknowledgement other than `last`. */
function ackLine(last: string | undefined): string {
  const choices = ACK_FILLERS.filter((line) => line !== last);
  return choices[Math.floor(Math.random() * choices.length)]!;
}

/** Start a filler or synthesis watchdog timer; returns its cancel. */
export type VoiceSchedule = (run: () => void, ms: number) => () => void;

const realSchedule: VoiceSchedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

export interface VoiceHangup {
  readonly id: string;
  readonly thread: string;
  readonly durationMs: number;
  /** Known at hang-up, even if another admission is stuck past the handback deadline. */
  readonly alreadyAdmitted: boolean;
  /** True only if a spoken send committed, including one racing the hang-up. */
  readonly admitted: Promise<boolean>;
  readonly pendingKeys: readonly string[];
}

/** What the adapter offers a call: owner-send admission and notification of a hang-up. */
export interface VoiceCallHost {
  /** Whether `thread` is an open thread that can take a send now. */
  threadOpen(thread: string): boolean;
  /** The newest transcript entry of `thread`'s conversation (`-1` for none); read once, at `ready`. */
  watermark(thread: string, callId: string, signal: AbortSignal): Promise<number>;
  /** Release this call's live provenance feed, unless hang-up already retained it for recap. */
  finished?(callId: string): void;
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
  hangup?(call: VoiceHangup): void;
}

export interface VoiceCallOptions {
  readonly config: AppVoiceConfig;
  readonly host: VoiceCallHost;
  /** Provider origin; tests point it at a local fake. */
  readonly baseUrl?: string;
  /** Where `config.apiKeyEnv` is read at call start; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Filler and watchdog timers; tests drive them by hand. Defaults to unref'd `setTimeout`. */
  readonly schedule?: VoiceSchedule;
}

/**
 * The proven call feed identifies a generation by the preceding assistant entry (`after`, `-1`
 * for none), not by its text. Its own committed entry (`entry`) finishes it once. An unproven or
 * failed entry advances the cursor silently, and a generation that ends without an entry is
 * reset explicitly. Committed entries are offered before the next live frame to preserve order.
 */
export interface VoiceCalls {
  onSocket(socket: AppVoiceSocket, hooks: AppVoiceHooks): void;
  /** Discard a generation that ended without committing an assistant entry. */
  resetGeneration(thread: string): void;
  /** The committed partial text of the live generation after assistant entry `after`. */
  live(thread: string, after: number, text: string): void;
  /**
   * Committed assistant entry `entry`, the end of the generation after `after`: its answer, or its
   * text before a tool call. Offered in entry order; one at or below the watermark, or already
   * finished, is ignored. A `broken` one (an aborted or failed attempt) finishes it unspoken.
   */
  final(thread: string, entry: number, after: number, text: string, broken?: boolean): void;
  /**
   * The thread's run is in a tool step (or waiting between generations) running `tool` (`""` when
   * no running tool is known), or not (`undefined`): it drives the spoken progress line.
   */
  working(thread: string, tool: string | undefined): void;
  /** End the call of a revoked device. */
  closeDevice(deviceId: string): void;
  /** End any call; the adapter is stopping. */
  close(): void;
}

/** Mistral's inline speech tags, taught in every spoken utterance's prefix. */
const SPEECH_TAGS_GUIDE = " Sparingly, where the words alone do not carry the feeling, you may add inline voice " +
  "tags (hidden in the chat): [emotion=X] and/or [pace=Y] before the words they apply to, lasting until " +
  "changed (e.g. [emotion=calm][pace=slow]), and one-off sounds like [laugh] where they happen. " +
  `Emotions: ${[...SPEECH_EMOTIONS].join(", ")}. Paces: ${[...SPEECH_PACES].join(", ")}. ` +
  `Sounds: ${[...SPEECH_SOUNDS].join(", ")}.`;

/** The model-facing prefix of every spoken utterance; the durable echo keeps the owner's words. */
export function voiceInputPrefix(interrupted: boolean): string {
  return "[Voice call: the owner said this aloud; it was transcribed automatically and may contain " +
    "recognition errors. Your reply is read aloud by text-to-speech: answer in brief, natural spoken " +
    "sentences with no markdown, lists, tables, code or URLs (the written chat keeps anything they " +
    "need to read), and no emoji or kaomoji, even where your usual style uses them. Before any tool call, first write one short spoken line saying what you are about " +
    "to do (it may start with a sound like [um] or [breath]), so the owner is not left in silence." +
    SPEECH_TAGS_GUIDE +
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
  /** When its first answer sentence was queued (`undefined` for a generation that never spoke). */
  queuedAt?: number | undefined;
  /** When its first audio frame left for the app; also the start of the playback diagnostic. */
  firstAudioAt?: number | undefined;
  /** Audio frames sent to the app while this was the live generation (a filler's included). */
  audioFrames: number;
  /** Its playback-complete drain was journalled; it is not reported again. */
  reported: boolean;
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
  /** Text of the utterance being heard, whitespace included. */
  heard: string;
  /**
   * Its first words arrived over agent audio or the playback echo tail: it never barges in on them
   * and is never captioned; it barges in as soon as it says nothing but "stop", and at its end it
   * is dropped.
   */
  overlapped: boolean;
  /** This overlapped utterance already took its "stop": the barge-in is not repeated at its end. */
  stopTaken: boolean;
  /** Index of the utterance being heard; bumped when one is finalized. */
  utterance: number;
  /** The utterance whose caption the app shows; an older one's final caption is not sent over it. */
  captioned: number;
  /** The utterance outgrew the send bound: it is dropped whole when it ends, never cut. */
  heardOverflow: boolean;
  /** The last `heard` frame sent; an unchanged caption is not sent again. */
  caption?: string;
  finalizeTimer?: ReturnType<typeof setTimeout> | undefined;
  startTimer?: ReturnType<typeof setTimeout>;
  turns: number;
  readyAt: number;
  admitted: boolean;
  readonly admissions: Map<string, Promise<boolean>>;
  /** Agent audio was sent and the app has not reported its playback drained since. */
  audible: boolean;
  /** Playback drained less than the echo tail ago: an utterance starting now is still overlapped. */
  echoTail: boolean;
  /** The pending echo-tail deadline; cleared by new audio, another drain, or the end of the call. */
  cancelEcho?: (() => void) | undefined;
  /** Binary audio frames sent to the app; an `idle` counting fewer predates some of them. */
  sentFrames: number;
  interruptedNext: boolean;
  generation?: Generation | undefined;
  /** The newest transcript entry when the call became ready; no entry at or below it is spoken. */
  watermark: number;
  /** The newest assistant entry already finished; anything at or before it is stale. */
  finishedThrough: number;
  sampleRate?: number;
  limitTimer?: ReturnType<typeof setTimeout>;
  /** Sentences waiting in `speech`, and ones handed to the current speech session not yet done. */
  queued: number;
  inFlight: number;
  cancelSynthesis?: (() => void) | undefined;
  /** Answer sentences queued so far; a filler queued before a newer one is dropped. */
  answerSentences: number;
  /** The running tool step's tool (`""` unknown), `undefined` outside a tool step. */
  tool?: string | undefined;
  lastFiller?: string;
  cancelAck?: (() => void) | undefined;
  cancelProgress?: (() => void) | undefined;
  /** A progress line was spoken within `PROGRESS_EVERY_MS`; cancels that hold. */
  progressHold?: (() => void) | undefined;
}

/** A caption could be the start of a URL: it is withheld until the utterance is checked whole. */
function urlShaped(text: string): boolean {
  if (/\s/u.test(text)) return false;
  return /^https?:\/\//iu.test(text) || "https://".startsWith(text.slice(0, 8).toLowerCase()) ||
    "http://".startsWith(text.slice(0, 7).toLowerCase());
}

/**
 * An utterance that says nothing but the barge-in word: "stop", "Stop.", "stop stop!". Punctuation
 * and whitespace (including a comma or hyphen between repeats) are ignored; any other word makes
 * it ordinary speech.
 */
function saysStop(text: string): boolean {
  const words = text.toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim();
  if (words === "") return false;
  return words.split(" ").every((word) => word === "stop");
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
  const schedule = options.schedule ?? realSchedule;
  let current: Call | undefined;

  /** An app that stops reading its socket ends the call rather than growing a buffer. */
  const sendText = (call: Call, text: string): void => {
    if (!call.ended && !call.socket.sendText(text)) end(call, "limit");
  };
  const send = (call: Call, frame: VoiceServerFrame): void => sendText(call, JSON.stringify(frame));
  /** One `heard` frame, unless it repeats the last one (a delta can leave the caption unchanged). */
  const caption = (call: Call, frame: string): void => {
    if (frame === call.caption) return;
    call.caption = frame;
    sendText(call, frame);
  };

  const end = (call: Call, error?: VoiceError, code: number = 1000): void => {
    if (call.ended) return;
    call.ended = true;
    // Best effort: a socket over its budget is terminated already and takes nothing more.
    if (error !== undefined) call.socket.sendText(JSON.stringify({ type: "error", error } satisfies VoiceServerFrame));
    if (current === call) current = undefined;
    if (call.finalizeTimer !== undefined) clearTimeout(call.finalizeTimer);
    if (call.limitTimer !== undefined) clearTimeout(call.limitTimer);
    if (call.startTimer !== undefined) clearTimeout(call.startTimer);
    call.cancelAck?.();
    call.cancelProgress?.();
    call.progressHold?.();
    call.cancelEcho?.();
    call.cancelEcho = undefined;
    clearSynthesis(call);
    call.abort.abort();
    host.finished?.(call.id);
    call.stt?.close();
    void call.tts?.then((tts) => tts.close(), () => undefined);
    call.socket.close(code);
    journalEvent("app.voice.ended", error === undefined ? {} : { reason: error });
  };

  const hangup = (call: Call): void => {
    if (!call.ended && call.ready && call.thread !== undefined && (call.admitted || call.admissions.size > 0)) {
      host.hangup?.({
        id: call.id, thread: call.thread, durationMs: performance.now() - call.readyAt,
        alreadyAdmitted: call.admitted,
        admitted: Promise.all(call.admissions.values()).then((results) => call.admitted || results.includes(true)),
        pendingKeys: [...call.admissions.keys()],
      });
    }
    end(call);
  };

  const clearSynthesis = (call: Call): void => {
    call.cancelSynthesis?.();
    call.cancelSynthesis = undefined;
  };
  const watchSynthesis = (call: Call): void => {
    if (call.inFlight > 0 && call.cancelSynthesis === undefined) {
      call.cancelSynthesis = schedule(() => end(call, "provider"), TTS_COMPLETION_MS);
    }
  };

  const openTts = (call: Call): Promise<MistralTts> => {
    const openingAt = performance.now();
    // Whether the handshake completed: only a session that was established "drops".
    let established = false;
    const opening = MistralTts.open(call.connection!, { model: config.ttsModel, voice: config.voice }, {
      onAudio(pcm, sampleRate) {
        if (call.ended || call.tts !== opening) return;
        if (call.sampleRate !== sampleRate) {
          call.sampleRate = sampleRate;
          send(call, { type: "format", sampleRate });
          if (call.ended) return;
        }
        if (!call.socket.sendAudio(pcm)) return end(call, "limit");
        call.sentFrames += 1;
        call.audible = true;
        // Audio is playing again: the previous drain's echo tail is over.
        call.cancelEcho?.();
        call.cancelEcho = undefined;
        call.echoTail = false;
        const generation = call.generation;
        if (generation !== undefined) {
          generation.audioFrames += 1;
          if (generation.firstAudioAt === undefined && generation.queuedAt !== undefined) {
            generation.firstAudioAt = performance.now();
            journalEvent("app.voice.speech_started", {
              "elapsed.ms": Math.round(generation.firstAudioAt - generation.queuedAt),
            });
          }
        }
        syncProgress(call);
      },
      onDone() {
        if (call.ended || call.tts !== opening) return;
        if (call.inFlight > 0) {
          call.inFlight -= 1;
          clearSynthesis(call);
          watchSynthesis(call);
        }
        syncProgress(call);
      },
      // An established speech session that drops (an idle close included) is only discarded: the
      // next sentence opens a new one, and only a failed open ends the call. The sentences it was
      // holding are lost with it, so their counts go out; never any of their text.
      onFailure() {
        if (call.tts !== opening) return;
        if (established) {
          journalEvent("app.voice.tts_dropped", {
            "sentences.queued": call.queued, "sentences.in_flight": call.inFlight,
          });
        }
        call.tts = undefined;
        call.inFlight = 0;
        clearSynthesis(call);
        syncProgress(call);
      },
    });
    call.tts = opening;
    call.inFlight = 0;
    opening.then(() => {
      established = true;
      journalEvent("app.voice.tts_opened", { "handshake.ms": Math.round(performance.now() - openingAt) });
    }, () => {
      if (call.tts === opening) end(call, "provider");
    });
    return opening;
  };

  /**
   * Queue one sentence for speech. A `filler` is dropped when an answer sentence was queued after
   * it, so it never delays the model's own words; a barge-in drops either.
   */
  const speak = (call: Call, sentence: string, filler = false): void => {
    if (call.ended) return;
    if (call.queued + call.inFlight >= MAX_TTS_OUTSTANDING) return end(call, "limit");
    const epoch = call.epoch;
    if (!filler) {
      call.answerSentences += 1;
      // The answer is being heard: no acknowledgement is needed any more.
      call.cancelAck?.();
      call.cancelAck = undefined;
      // The generation's speaking latency is measured from its first answer sentence.
      if (call.generation !== undefined && call.generation.queuedAt === undefined) {
        call.generation.queuedAt = performance.now();
      }
    }
    const answers = call.answerSentences;
    call.queued += 1;
    syncProgress(call);
    call.speech = call.speech.then(async () => {
      const live = () => !call.ended && call.epoch === epoch && (!filler || call.answerSentences === answers);
      if (!live()) return;
      const session = call.tts ?? openTts(call);
      const tts = await session;
      // A barge-in while the session opened drops this sentence too.
      if (!live() || call.tts !== session) return;
      const sent = tts.speak(sentence);
      if (sent === "limit") return end(call, "limit");
      if (sent === "sent") {
        call.inFlight += 1;
        watchSynthesis(call);
      }
    }).catch(() => {
      if (call.epoch === epoch && !call.ended) end(call, "provider");
    }).finally(() => {
      call.queued -= 1;
      syncProgress(call);
    });
  };

  /** Nothing of the agent is playing or waiting to be spoken. */
  const quiet = (call: Call): boolean => !call.audible && call.queued === 0 && call.inFlight === 0;
  /**
   * The owner is mid-utterance: no filler talks over them. Speech heard over agent audio is echo or
   * a misrecognition, not the owner talking, so it neither cancels a filler nor holds one back.
   */
  const ownerTalking = (call: Call): boolean => !call.overlapped && /\S/u.test(call.heard);

  const filler = (call: Call, line: string): void => {
    call.lastFiller = line;
    speak(call, (config.pace === undefined ? "" : `[pace=${config.pace}]`) + line, true);
  };

  /**
   * One acknowledgement for the utterance just admitted, unless an answer sentence was queued since
   * `answers` (the count when admission began, so a reply faster than the admission still counts).
   */
  const armAck = (call: Call, answers: number): void => {
    call.cancelAck?.();
    call.cancelAck = undefined;
    if (call.ended || call.answerSentences !== answers) return;
    call.cancelAck = schedule(() => {
      call.cancelAck = undefined;
      if (call.ended || call.answerSentences !== answers || !quiet(call) || ownerTalking(call)) return;
      filler(call, ackLine(call.lastFiller));
    }, ACK_AFTER_MS);
  };

  /** Arm the progress line while a tool step is silent; disarm on anything else. */
  const syncProgress = (call: Call): void => {
    const want = call.ready && !call.ended && call.tool !== undefined && call.progressHold === undefined &&
      quiet(call) && !ownerTalking(call);
    if (!want) {
      call.cancelProgress?.();
      call.cancelProgress = undefined;
      return;
    }
    if (call.cancelProgress !== undefined) return;
    call.cancelProgress = schedule(() => {
      call.cancelProgress = undefined;
      const tool = call.tool;
      if (call.ended || tool === undefined || !quiet(call) || ownerTalking(call)) return;
      call.progressHold = schedule(() => {
        call.progressHold = undefined;
        syncProgress(call);
      }, PROGRESS_EVERY_MS);
      filler(call, progressLine(tool, call.lastFiller));
    }, PROGRESS_AFTER_MS);
  };

  /**
   * The agent's audio is cut off: silence it and drop the rest of its generation. `false` when
   * nothing was playing, which is the whole of a barge-in then.
   */
  const bargeIn = (call: Call): boolean => {
    if (!call.audible) return false;
    call.audible = false;
    call.interruptedNext = true;
    call.epoch += 1;
    if (call.generation !== undefined) call.generation.muted = true;
    const stale = call.tts;
    call.tts = undefined;
    call.inFlight = 0;
    clearSynthesis(call);
    void stale?.then((tts) => tts.close(), () => undefined);
    send(call, { type: "stop" });
    // A fresh session is opened now so the next answer does not wait for the handshake. It is
    // queued behind every older sentence (each of which now returns without opening anything),
    // and every newer sentence finds it in `call.tts`, so it is the one replacement.
    call.speech = call.speech.then(() => {
      if (!call.ended && call.tts === undefined) void openTts(call).catch(() => undefined);
    });
    return true;
  };

  const finalize = async (call: Call): Promise<void> => {
    if (call.finalizeTimer !== undefined) {
      clearTimeout(call.finalizeTimer);
      call.finalizeTimer = undefined;
    }
    const text = call.heard.trim();
    const overflowed = call.heardOverflow;
    const overlapped = call.overlapped;
    const stopTaken = call.stopTaken;
    const utterance = call.utterance++;
    call.heard = "";
    call.heardOverflow = false;
    call.overlapped = false;
    call.stopTaken = false;
    syncProgress(call);
    if (call.ended || !call.ready || call.thread === undefined) return;
    // Cutting an utterance could change what it is (a long URL cut short), so it is dropped whole.
    if (overflowed) {
      journalEvent("app.voice.utterance_dropped", { reason: "too_long" });
      return;
    }
    if (text === "") return;
    // Heard over the agent's own audio: the one spoken barge-in is "stop", and nothing else is a
    // turn. Either way it is never admitted, captioned or sent to the model.
    if (overlapped) {
      if (stopTaken) return;
      if (saysStop(text)) {
        if (bargeIn(call)) journalEvent("app.voice.interrupted", { reason: "keyword" });
      } else journalEvent("app.voice.utterance_dropped", { reason: "during_playback" });
      return;
    }
    // A callback-shaped utterance is dropped whole, as a typed one never becomes a turn: no echo,
    // no model input, no caption. (A spoken URL is implausible; the check keeps the invariant.)
    // A URL-shaped one too long for the check to classify is dropped the same way.
    if (looksLikeOAuthCallback(text) || (text.length > OAUTH_CALLBACK_MAX_CHARS && urlShaped(text))) {
      journalEvent("app.voice.utterance_dropped", { reason: "callback" });
      return;
    }
    const key = `v_${call.id}_${call.turns++}`;
    const interrupted = call.interruptedNext;
    call.interruptedNext = false;
    const answers = call.answerSentences;
    const thread = call.thread;
    const admission = (async () => host.admit({ deviceId: call.socket.deviceId, thread, key, text, interrupted }))()
      .catch((error: unknown) => {
        journalEvent("app.voice.admit_failed", {}, error);
        return false;
      });
    call.admissions.set(key, admission);
    const admitted = await admission;
    call.admissions.delete(key);
    if (!admitted) return end(call, "thread");
    call.admitted = true;
    armAck(call, answers);
    // The next utterance may be captioned already (its words arrived while this one was admitted).
    if (call.captioned > utterance) return;
    call.captioned = utterance;
    caption(call, heardFrame(text, true));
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
        if (call.ended || call.heardOverflow) return;
        // Past the send bound (whitespace included, so blank deltas cannot grow it either) the
        // utterance is only waited out: no more text, no more captions.
        if (call.heard.length + text.length > APP_LIMITS.sendTextChars) {
          call.heardOverflow = true;
          call.heard = "";
          return;
        }
        const fresh = !/\S/u.test(call.heard);
        call.heard += text;
        // Only whitespace: the caption is unchanged.
        if (!/\S/u.test(text)) return;
        if (fresh) {
          // Decided once, at the first words: they arrived over agent audio, or within the echo tail
          // after the app reported its playback drained. Such an utterance never barges in on them;
          // `finalize` drops it, or takes a bare "stop" as the barge-in.
          call.overlapped = call.audible || call.echoTail;
        }
        // An overlapped utterance is never captioned live, and never cancels a filler: it is echo
        // or a misrecognition, not the owner taking a turn.
        if (call.overlapped) {
          // "stop" acts on the partial transcript, not after the turn ends: waiting for the
          // recognizer's end of turn made the spoken barge-in feel seconds slow.
          if (!call.stopTaken && saysStop(call.heard)) {
            call.stopTaken = true;
            if (bargeIn(call)) journalEvent("app.voice.interrupted", { reason: "keyword" });
          }
          return;
        }
        if (fresh) {
          // The owner is talking again: no filler for the previous utterance talks over them.
          call.cancelAck?.();
          call.cancelAck = undefined;
          syncProgress(call);
        }
        const shown = call.heard.trim();
        if (urlShaped(shown)) return;
        call.captioned = call.utterance;
        caption(call, heardFrame(shown, false));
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
    let watermark: number;
    try {
      watermark = await host.watermark(thread, call.id, call.abort.signal);
    } catch {
      call.stt.close();
      return end(call, "thread");
    }
    // A hang-up after the sessions opened found no transcription session to close.
    if (call.ended) {
      call.stt.close();
      return;
    }
    call.watermark = watermark;
    call.readyAt = performance.now();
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
    } else if (frame.type === "interrupt") {
      // The app's interrupt button: the same barge-in, and a no-op when nothing is playing.
      if (bargeIn(call)) journalEvent("app.voice.interrupted", { reason: "button" });
    } else if (frame.type === "idle" && call.thread !== undefined) {
      const frames = (frame as { readonly frames?: unknown }).frames;
      if (typeof frames !== "number" || !Number.isSafeInteger(frames) || frames < 0 || frames > call.sentFrames) {
        return end(call, undefined, APP_CLOSE.protocol);
      }
      // A drain that predates audio sent since then says nothing about what is playing now.
      if (frames === call.sentFrames) {
        // Already silent: the drain that answers a barge-in's `stop`, or a repeat. Nothing played
        // out, so no echo tail; the owner's next words after an interrupt are a turn.
        const played = call.audible;
        call.audible = false;
        if (played) {
          // The room may still echo what just played: for one streaming delay, an utterance that
          // starts now is still an overlap, not the owner taking a turn.
          call.cancelEcho?.();
          call.echoTail = true;
          call.cancelEcho = schedule(() => {
            call.cancelEcho = undefined;
            call.echoTail = false;
          }, config.streamingDelayMs);
        }
        // Playback complete: the generation's entry was fed and nothing of it is left to speak. A
        // drain between its sentences, or after a barge-in muted it, is not a completion.
        const generation = call.generation;
        if (played && generation !== undefined && generation.firstAudioAt !== undefined && !generation.reported &&
          generation.done && !generation.muted && call.queued === 0 && call.inFlight === 0) {
          generation.reported = true;
          journalEvent("app.voice.speech_played", {
            "elapsed.ms": Math.round(performance.now() - generation.firstAudioAt),
            frames: generation.audioFrames,
          });
        }
        syncProgress(call);
      }
    } else if (frame.type === "end") {
      hangup(call);
    } else {
      end(call, undefined, APP_CLOSE.protocol);
    }
  };

  /** The ready call on `thread`, if any. */
  const callOn = (thread: string): Call | undefined => {
    const call = current;
    return call !== undefined && call.ready && !call.ended && call.thread === thread ? call : undefined;
  };

  /**
   * A live frame of a generation older than one already finished or in progress, or of one after an
   * entry newer than the watermark that was never finished (its answer must be spoken first).
   */
  const stale = (call: Call, after: number): boolean =>
    after < call.finishedThrough || (call.generation !== undefined && after < call.generation.after) ||
    (after > call.finishedThrough && after > call.watermark);

  /** The generation after `after`, started fresh when it is not the one in progress. */
  const generationAfter = (call: Call, after: number): Generation => {
    if (call.generation?.after !== after) {
      call.generation = {
        after, segmenter: new SpeechSegmenter(config.pace), muted: false, done: false, audioFrames: 0, reported: false,
      };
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
        speech: Promise.resolve(), epoch: 0, heard: "", heardOverflow: false, turns: 0, audible: false,
        echoTail: false, overlapped: false, stopTaken: false,
        utterance: 0, captioned: -1, sentFrames: 0, interruptedNext: false, watermark: -1, finishedThrough: -1,
        readyAt: 0, admitted: false, admissions: new Map(),
        queued: 0, inFlight: 0, answerSentences: 0,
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
        if (call.ended) return;
        // Audio before `ready`, or not whole 16-bit samples, breaks the contract.
        if (!call.ready || pcm.length % 2 !== 0) return end(call, undefined, APP_CLOSE.protocol);
        call.stt?.append(pcm);
      });
      hooks.onClosed((fromPeer) => fromPeer ? hangup(call) : end(call));
    },
    resetGeneration(thread) {
      const call = callOn(thread);
      if (call !== undefined) call.generation = undefined;
    },
    live(thread, after, text) {
      const call = callOn(thread);
      if (call === undefined || text === "" || stale(call, after)) return;
      const generation = generationAfter(call, after);
      if (generation.done) return;
      speakAll(call, generation, generation.segmenter.update(text, false));
    },
    final(thread, entry, after, text, broken = false) {
      const call = callOn(thread);
      // Each entry is finished at most once: a steered sibling's or a late delivery's copy is stale,
      // and one committed before the call became ready is never spoken.
      if (call === undefined || entry <= call.watermark || entry <= call.finishedThrough) return;
      call.finishedThrough = entry;
      if (broken) return;
      const generation = generationAfter(call, after);
      if (generation.done) return;
      generation.done = true;
      speakAll(call, generation, generation.segmenter.update(text, true));
    },
    working(thread, tool) {
      const call = callOn(thread);
      if (call === undefined) return;
      // An owner question waits on the owner, not on work: "still on it" would mislead.
      const next = tool === "ask_user" ? undefined : tool;
      if (call.tool === next) return;
      call.tool = next;
      syncProgress(call);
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

import { CLOSE, VOICE, type ThreadId, type VoiceClientFrame, type VoiceServerFrame } from "../protocol";

/**
 * One voice call: `GET /v1/voice`, a WebSocket besides the stream (protocol v2, Voice calls;
 * design in ../../../docs/VOICE.md). The app captures the microphone as 16 kHz PCM and sends it
 * as binary frames, and plays the gateway's PCM back as it arrives. Nothing here is durable and
 * nothing here is a message: the utterance reaches the chat as an ordinary `send` from the
 * gateway's own admission.
 *
 * Framework-free on purpose: React drives it through `subscribe`/`getSnapshot`, and the call
 * itself owns every resource it opened (microphone, contexts, socket, wake lock).
 */

/** Why a call ended badly; the call screen turns one of these into a line of text. */
export type VoiceFailure =
  | "unavailable" // the gateway has no `app.voice` (error frame `unavailable`, or close 4404)
  | "provider" // the speech provider failed
  | "thread" // the gateway refused the call on this thread
  | "limit" // the call's duration or output budget was exhausted
  | "replaced" // close 4409: a newer call took over
  | "unpaired" // close 4401: this device is not paired
  | "protocol" // close 4400: a frame broke the contract
  | "microphone" // the microphone was refused or unavailable
  | "micLost" // the microphone track ended mid-call (unplugged, revoked, taken by another app)
  | "audio" // the local audio could not start: the context, its worklet or the capture itself
  | "playback" // agent audio piled up faster than it could play (or the audio context stalled)
  | "network" // the socket failed or closed without saying why
  | "unsupported" // no WebSocket, no AudioWorklet, or no secure context to run one
  | "callThread" // the call's own thread could not be created or switched to its preset
  | "threadLimit" // every side thread slot is taken, so the call has no thread of its own
  | "noForkPoint"; // the current episode has no answer after New context

export type VoicePhase = "connecting" | "listening" | "speaking" | "ended";

export type VoiceSnapshot = {
  phase: VoicePhase;
  /** The gateway's caption of what it heard from the owner, latest first. */
  caption: string;
  /** True once that caption was admitted as a message. */
  captionFinal: boolean;
  muted: boolean;
  /** Set when the call ended with a problem; `null` otherwise. */
  failure: VoiceFailure | null;
};

/** Until the gateway announces its own rate (VOICE.md documents no default; this is TTS PCM). */
const DEFAULT_OUTPUT_RATE = 24_000;
/** Playback starts this far ahead after an empty queue, so the chunks behind it never gap. */
const SCHEDULE_LEAD_S = 0.06;
/**
 * The most agent audio that may wait to be played. Speech arriving faster than realtime, or a
 * context that stopped running, would otherwise queue buffers without end (the gateway's socket
 * budget only sees unread frames, and these were read): past it the call ends.
 */
const MAX_QUEUED_S = 30;
/** Worklet chunk: 100 ms of input, i.e. 1600 samples and the 3200 bytes the gateway expects. */
const CAPTURE_CHUNK = 1_600;
/**
 * Microphone audio the socket may hold unsent: 1 s. Past it the uplink is stalled and newer
 * frames are dropped rather than queued, so the gateway never hears stale speech and an `end`
 * never waits behind seconds of audio. Dropping (not ending the call) keeps a brief network
 * hiccup from hanging up; the caption shows the owner what was actually heard.
 */
const MAX_UPLINK_BYTES = VOICE.inputSampleRate * 2;
/**
 * The bound on local audio setup once microphone permission is granted: the worklet load and
 * the context resume. Permission was the owner's part; nothing after it may wait on the engine
 * indefinitely, or a stalled setup would hold the microphone open until a manual hang-up.
 */
const LOCAL_SETUP_MS = 10_000;

/**
 * The capture worklet, as an inline module through a Blob URL. It downmixes to mono and
 * resamples the context rate (48 kHz on most devices) to 16 kHz by linear interpolation, then
 * posts 3200-byte Int16 chunks tagged with the mute epoch they were collected in. Nothing is
 * emitted while muted, and every mute change drops the half-collected chunk, so no frame ever
 * mixes audio from both sides of a change.
 *
 * A Blob module is allowed here: the app page carries no Content-Security-Policy (index.html
 * has none, vite.config.ts and sw.ts add none, and the gateway serves `dist/` without one), so
 * `worker-src`/`script-src` never have to name blob:. An AudioWorklet still needs a secure
 * context, which the app always has — localhost in development, HTTPS behind Tailscale.
 */
const CAPTURE_MODULE = `
const OUT_RATE = ${VOICE.inputSampleRate};
const CHUNK = ${CAPTURE_CHUNK};

class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const initial = (options && options.processorOptions) || {};
    this.step = sampleRate / OUT_RATE;
    this.pos = 0;
    this.tail = 0;
    this.muted = initial.muted === true;
    this.epoch = initial.epoch | 0;
    this.mix = new Float32Array(0);
    this.chunk = new Float32Array(CHUNK);
    this.filled = 0;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data || typeof data.mute !== "boolean") return;
      this.muted = data.mute;
      this.epoch = data.epoch | 0;
      this.pos = 0;
      this.filled = 0;
    };
  }

  sample(value) {
    this.chunk[this.filled++] = value;
    if (this.filled < CHUNK) return;
    const pcm = new Int16Array(CHUNK);
    for (let i = 0; i < CHUNK; i++) {
      const v = this.chunk[i];
      pcm[i] = v <= -1 ? -32768 : v >= 1 ? 32767 : (v * 32768) | 0;
    }
    this.filled = 0;
    this.port.postMessage({ epoch: this.epoch, pcm }, [pcm.buffer]);
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0].length) return true;
    const frames = input[0].length;
    if (this.mix.length !== frames) this.mix = new Float32Array(frames);
    else this.mix.fill(0);
    for (let c = 0; c < input.length; c++) {
      const channel = input[c];
      for (let i = 0; i < frames; i++) this.mix[i] += channel[i];
    }
    const mix = this.mix;
    if (input.length > 1) for (let i = 0; i < frames; i++) mix[i] /= input.length;
    if (!this.muted) {
      // Positions run in input samples; the previous block's last sample covers the one
      // interval that straddles the boundary, so the stream stays continuous.
      let pos = this.pos;
      while (pos < frames - 1) {
        const k = Math.floor(pos);
        const a = k < 0 ? this.tail : mix[k];
        this.sample(a + (mix[k + 1] - a) * (pos - k));
        pos += this.step;
      }
      this.pos = pos - frames;
    } else {
      // Muted: keep nothing, so unmuting starts a whole chunk.
      this.pos = 0;
      this.filled = 0;
    }
    this.tail = mix[frames - 1];
    return true;
  }
}

registerProcessor("voice-capture", VoiceCaptureProcessor);
`;

const stopTracks = (stream: MediaStream) => {
  for (const track of stream.getTracks()) {
    track.onended = null;
    track.stop();
  }
};

export class VoiceCall {
  /** The call's own thread, set once by `attach`; `null` while it is being opened. */
  private callThread: ThreadId | null = null;

  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private output: GainNode | null = null;
  private capture: { source: MediaStreamAudioSourceNode; node: AudioWorkletNode; silent: GainNode } | null = null;
  private stream: MediaStream | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  /** Chunks scheduled and not yet finished; each leaves as it ends. */
  private sources = new Set<AudioBufferSourceNode>();
  private listeners = new Set<() => void>();
  private snapshot: VoiceSnapshot = { phase: "connecting", caption: "", captionFinal: false, muted: false, failure: null };
  /** The rate of the audio being received; only a `format` frame changes it. */
  private rate = DEFAULT_OUTPUT_RATE;
  /** When the next chunk should play; 0 when the queue is empty. */
  private nextTime = 0;
  /** Something played since the last `idle`, so a drain is worth reporting. */
  private played = false;
  /** Binary audio frames received on this call; `idle` reports it so a stale drain is ignored. */
  private framesReceived = 0;
  /** The gateway said `ready`: frames may be sent from here on. */
  private ready = false;
  /** The microphone is captured and the audio context runs: the call can hear and be heard. */
  private local = false;
  /** Bumped on every mute change; a captured frame from an older epoch is dropped. */
  private muteEpoch = 0;
  private started = false;
  private readonly setup = new AbortController();
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  /** The local-setup deadline: set once permission is granted, cleared when setup settles. */
  private setupTimer: ReturnType<typeof setTimeout> | undefined;
  get setupSignal(): AbortSignal { return this.setup.signal; }
  /** Finished, for whatever reason: every method becomes a no-op. */
  private closed = false;
  /** The `error` frame's reason, kept until the close that follows it. */
  private failure: VoiceFailure | null = null;
  /** The thread the call talks on; a call never moves threads once attached. */
  get thread(): ThreadId | null { return this.callThread; }

  /** Ended, for whatever reason. */
  get ended(): boolean { return this.closed; }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): VoiceSnapshot => this.snapshot;

  /**
   * Bring up the local side. Call it straight from the tap that asked for it: iOS needs that
   * gesture for the microphone prompt (the voice-note recorder works the same way) and to let the
   * audio contexts run. Resolves once the microphone and context run, or the call ended; nothing
   * talks to the gateway until `attach`. Every refusal ends the call honestly.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (typeof AudioWorkletNode === "undefined" || typeof navigator.mediaDevices?.getUserMedia !== "function" ||
        typeof WebSocket === "undefined") {
      this.finish("unsupported");
      return;
    }
    // Both sides of the audio context first, while the gesture is still on: the microphone
    // prompt below may take as long as the owner does.
    this.holdScreen();
    document.addEventListener("visibilitychange", this.onHide);
    let ctx: AudioContext;
    try {
      ctx = new AudioContext();
    } catch {
      this.finish("unsupported");
      return;
    }
    this.ctx = ctx;
    // Asked inside the gesture (iOS), awaited once the microphone is in.
    const resumed = ctx.resume().then(() => true, () => false);
    this.output = ctx.createGain();
    this.output.connect(ctx.destination);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch {
      this.finish("microphone");
      return;
    }
    // The call may have ended behind the prompt (hang up, a failed socket, the page hidden).
    if (this.closed) {
      stopTracks(stream);
      return;
    }
    this.stream = stream;
    for (const track of stream.getAudioTracks()) track.onended = () => this.finish("micLost");
    // Permission was the owner's part; everything after it is the engine's, so it is bounded. A
    // stalled worklet load or context resume ends the call instead of holding the microphone open,
    // and a late resolution finds the call already ended (`closed` guards every step after it).
    // The call ending first (hang up, hidden page, a dead socket) settles this wait too, so no
    // `start()` promise is left pending forever on a path that never resolves.
    const stalled = new Promise<never>((_, reject) => {
      this.setupTimer = setTimeout(() => reject(new Error("local audio setup stalled")), LOCAL_SETUP_MS);
    });
    const ended = new Promise<never>((_, reject) => {
      if (this.setup.signal.aborted) reject(new Error("the call ended during setup"));
      else this.setup.signal.addEventListener("abort", () => reject(new Error("the call ended during setup")), { once: true });
    });
    try {
      const running = await Promise.race([
        Promise.all([this.startCapture(ctx, stream), resumed]).then(([, resumedOk]) => resumedOk),
        stalled,
        ended,
      ]);
      if (this.closed) return;
      if (!running) {
        this.finish("audio");
        return;
      }
    } catch {
      // A capture error reads the same to the owner as a stalled one: the local audio could not
      // come up. `unsupported` stays for the capability checks before the permission prompt.
      if (!this.closed) this.finish("audio");
      return;
    } finally {
      clearTimeout(this.setupTimer);
      this.setupTimer = undefined;
    }
    this.local = true;
    this.settle();
  }

  /** Start talking on `thread`, the call's own thread, once it exists. Only the first call counts. */
  attach(thread: ThreadId) {
    if (this.closed || this.callThread !== null) return;
    this.callThread = thread;
    this.openSocket();
  }

  /** The call could not get a thread of its own: end it before anything reached the gateway. */
  fail(failure: "callThread" | "threadLimit" | "noForkPoint") {
    if (!this.closed) this.finish(failure);
  }

  /** The mute button: the microphone stays open (and permission granted), nothing is sent. */
  setMuted(muted: boolean) {
    if (this.closed || this.snapshot.muted === muted) return;
    this.muteEpoch++;
    this.publish({ muted });
    this.capture?.node.port.postMessage({ mute: muted, epoch: this.muteEpoch });
  }

  /** Hang up from the app. The ended state stays readable until the caller drops the call. */
  hangUp() {
    if (this.closed) return;
    this.send({ type: "end" });
    this.finish(null);
  }

  /** Drop the call without a further frame; the socket's close is the hang-up. */
  dispose() {
    if (!this.closed) this.finish(null);
  }

  /**
   * The interrupt button: cut the agent off mid-answer. Local playback stops at once and the
   * gateway is told, so it drops the rest of that reply exactly as for a spoken barge-in. The
   * button only exists while audio plays, so there is nothing to do once the queue has drained.
   */
  interrupt() {
    if (this.closed || this.snapshot.phase !== "speaking") return;
    this.send({ type: "interrupt" });
    this.stopPlayback();
  }

  // -- audio out ---------------------------------------------------------

  private onAudio(data: ArrayBuffer) {
    const ctx = this.ctx;
    const output = this.output;
    if (!ctx || !output || this.closed) return;
    const samples = Math.floor(data.byteLength / 2);
    if (samples < 1) return;
    const pcm = new Int16Array(data, 0, samples);
    const buffer = ctx.createBuffer(1, samples, this.rate);
    const out = buffer.getChannelData(0);
    for (let i = 0; i < samples; i++) out[i] = pcm[i] / 32_768;

    // Back to back while the queue runs; the lead only after it ran dry (start or underrun),
    // so arrival jitter never turns into gaps between chunks.
    const now = ctx.currentTime;
    const at = this.nextTime > now ? this.nextTime : now + SCHEDULE_LEAD_S;
    if (at + buffer.duration - now > MAX_QUEUED_S) {
      this.send({ type: "end" });
      this.finish("playback");
      return;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(output);
    this.nextTime = at + buffer.duration;
    this.sources.add(source);
    this.played = true;
    if (this.snapshot.phase !== "speaking") this.publish({ phase: "speaking" });
    source.onended = () => {
      this.sources.delete(source);
      source.disconnect();
      if (!this.sources.size) this.drained();
    };
    source.start(at);
  }

  /** Barge-in: the gateway says `stop` and everything queued or playing goes at once. */
  private stopPlayback() {
    this.clearSources();
    this.publish({ phase: this.restPhase() });
    // The queue is empty either way, so this is the same drain the gateway is waiting for:
    // the next utterance must not be read as a barge-in on audio that is gone.
    this.reportIdle();
  }

  private clearSources() {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // never started, or already stopped
      }
      source.disconnect();
    }
    this.sources.clear();
    this.nextTime = 0;
  }

  /** The last chunk finished (or was stopped): tell the gateway, once, and go quiet. */
  private drained() {
    this.nextTime = 0;
    if (this.closed) return;
    if (this.snapshot.phase === "speaking") this.publish({ phase: this.restPhase() });
    this.reportIdle();
  }

  private reportIdle() {
    if (!this.played) return;
    this.played = false;
    this.send({ type: "idle", frames: this.framesReceived });
  }

  // -- capture -----------------------------------------------------------

  private async startCapture(ctx: AudioContext, stream: MediaStream) {
    const url = URL.createObjectURL(new Blob([CAPTURE_MODULE], { type: "application/javascript" }));
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (this.closed) return;
    const source = ctx.createMediaStreamSource(stream);
    // An output (and an inaudible sink) keeps the node pulled on every engine; a processor
    // with no outputs is not guaranteed to run in Safari.
    // Born in the current mute state: the button may have been pressed while this loaded.
    const node = new AudioWorkletNode(ctx, "voice-capture", {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit",
      processorOptions: { muted: this.snapshot.muted, epoch: this.muteEpoch },
    });
    const silent = ctx.createGain();
    silent.gain.value = 0;
    node.port.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as { epoch?: unknown; pcm?: unknown } | null;
      // A frame posted before the worklet saw the latest mute change is from the wrong side of it.
      if (data?.epoch !== this.muteEpoch || !(data.pcm instanceof Int16Array)) return;
      this.sendAudio(data.pcm.buffer as ArrayBuffer);
    };
    source.connect(node);
    node.connect(silent);
    silent.connect(ctx.destination);
    this.capture = { source, node, silent };
  }

  /** One 100 ms chunk of PCM s16le mono 16 kHz; only after `ready`, never while muted. */
  private sendAudio(buffer: ArrayBuffer) {
    const ws = this.ws;
    if (!this.ready || this.snapshot.muted || this.closed) return;
    if (!ws || ws.readyState !== WebSocket.OPEN || buffer.byteLength === 0) return;
    if (ws.bufferedAmount + buffer.byteLength > MAX_UPLINK_BYTES) return;
    // The worklet emits exactly one 3200-byte frame; a larger one is split rather than
    // refused, because the gateway bounds a frame at VOICE.maxAudioFrameBytes.
    for (let offset = 0; offset < buffer.byteLength; offset += VOICE.maxAudioFrameBytes) {
      ws.send(buffer.slice(offset, offset + VOICE.maxAudioFrameBytes));
    }
  }

  // -- socket ------------------------------------------------------------

  private openSocket() {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${scheme}//${location.host}/v1/voice`);
    } catch {
      this.finish("network");
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    // Also bound connecting/handshakes when no close or ready frame ever reaches the browser.
    this.readyTimer = setTimeout(() => this.finish("network"), 15_000);
    ws.onopen = () => { if (this.callThread !== null) this.send({ type: "start", thread: this.callThread }); };
    ws.onmessage = (event: MessageEvent<unknown>) => {
      if (typeof event.data === "string") this.onFrame(event.data);
      else if (event.data instanceof ArrayBuffer) {
        // Counted on arrival, played or not: `idle` says how much audio the drain covers.
        this.framesReceived++;
        this.onAudio(event.data);
      }
    };
    // A failed socket is followed by its close, which carries the reason.
    ws.onerror = () => {};
    ws.onclose = (event: CloseEvent) => this.onClose(event.code);
  }

  private send(frame: VoiceClientFrame) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame));
  }

  private onFrame(raw: string) {
    if (this.closed || raw.length > VOICE.maxTextFrameBytes * 8) return;
    let frame: VoiceServerFrame;
    try {
      frame = JSON.parse(raw) as VoiceServerFrame;
    } catch {
      return; // a malformed frame is the gateway's bug; the call itself lives on
    }
    if (!frame || typeof frame !== "object") return;
    switch (frame.type) {
      case "ready":
        clearTimeout(this.readyTimer);
        this.ready = true;
        this.settle();
        return;
      case "heard":
        if (typeof frame.text === "string") this.publish({ caption: frame.text, captionFinal: frame.final === true });
        return;
      case "format":
        // Out-of-range rates are refused rather than fed to an AudioBuffer.
        if (Number.isFinite(frame.sampleRate) && frame.sampleRate >= 8_000 && frame.sampleRate <= 48_000) {
          this.rate = frame.sampleRate;
        }
        return;
      case "stop":
        this.stopPlayback();
        return;
      case "error":
        this.failure = errorOf(frame.error);
        return;
      default:
        return; // an unknown frame type is ignored, never fatal
    }
  }

  private onClose(code: number) {
    if (this.closed) return;
    this.finish(this.failure ?? closeFailure(code));
  }

  // -- state and cleanup -------------------------------------------------

  /** Listening needs both ends: the gateway's `ready` and a running microphone and context. */
  private restPhase(): VoicePhase {
    return this.ready && this.local ? "listening" : "connecting";
  }

  /** Leave `connecting` once both ends are up; a call already speaking stays speaking. */
  private settle() {
    if (this.snapshot.phase === "connecting") this.publish({ phase: this.restPhase() });
  }

  private publish(patch: Partial<VoiceSnapshot>) {
    const next = { ...this.snapshot, ...patch };
    const prev = this.snapshot;
    if (next.phase === prev.phase && next.failure === prev.failure && next.caption === prev.caption
      && next.captionFinal === prev.captionFinal && next.muted === prev.muted) return;
    this.snapshot = Object.freeze(next);
    for (const listener of this.listeners) listener();
  }

  /** End the call once: publish the outcome, then let go of everything it opened. */
  private finish(failure: VoiceFailure | null) {
    if (this.closed) return;
    this.closed = true;
    this.setup.abort();
    this.publish({ phase: "ended", failure: failure ?? this.failure });
    this.cleanup();
  }

  private cleanup() {
    clearTimeout(this.readyTimer);
    clearTimeout(this.setupTimer);
    this.setupTimer = undefined;
    this.clearSources();
    this.muteEpoch++;
    this.capture?.node.port.postMessage({ mute: true, epoch: this.muteEpoch });
    const capture = this.capture;
    this.capture = null;
    if (capture) {
      capture.node.port.onmessage = null;
      for (const node of [capture.source, capture.node, capture.silent]) {
        try {
          node.disconnect();
        } catch {
          // already disconnected
        }
      }
    }
    if (this.stream) stopTracks(this.stream);
    this.stream = null;
    if (this.ctx) void this.ctx.close().catch(() => {});
    this.ctx = null;
    this.output = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    if (ws && ws.readyState <= WebSocket.OPEN) {
      try {
        ws.close(1000);
      } catch {
        // already closing
      }
    }
    if (this.wakeLock) void this.wakeLock.release().catch(() => {});
    this.wakeLock = null;
    document.removeEventListener("visibilitychange", this.onHide);
  }

  // iOS suspends the microphone and playback in a backgrounded app, so a call cannot go on
  // there: end it rather than hold a silent call against the time limit.
  private onHide = () => {
    if (document.hidden && !this.closed) this.finish(null);
  };

  /** Auto-lock would background the app and end the call: keep the screen on while it lasts. */
  private holdScreen() {
    if (!("wakeLock" in navigator)) return;
    navigator.wakeLock.request("screen").then((lock) => {
      // Released already if the call ended while the request was in flight.
      if (this.closed) void lock.release().catch(() => {});
      else this.wakeLock = lock;
    }, () => {});
  }
}

/** The `error` frame's reason, and anything unrecognised as a plain provider failure. */
function errorOf(error: unknown): VoiceFailure {
  switch (error) {
    case "unavailable":
    case "provider":
    case "thread":
    case "limit":
      return error;
    default:
      return "provider";
  }
}

/** A close code without an `error` frame: the 44xx ones are the contract, 1000 is a plain end. */
function closeFailure(code: number): VoiceFailure | null {
  switch (code) {
    case CLOSE.unauthorized:
      return "unpaired";
    case CLOSE.protocol:
      return "protocol";
    case VOICE.notConfigured:
      return "unavailable";
    case CLOSE.replaced:
      return "replaced";
    case 1000:
    case 1005: // no status received
      return null;
    default:
      return "network";
  }
}

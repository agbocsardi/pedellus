/**
 * Mistral realtime speech clients over raw WebSockets (docs/VOICE.md).
 *
 * Both follow Mistral's documented session protocol: the server sends `session.created`, the
 * client sends one `session.update`, and the server confirms with `session.updated`. Audio travels
 * as base64 inside JSON text frames in both directions. The API key only ever goes into the
 * upgrade request's `Authorization` header; provider error text is never forwarded or logged, so
 * every failure surfaces as one fixed `VoiceProviderError`.
 */

import WebSocket from "ws";

export const MISTRAL_REALTIME_BASE = "wss://api.mistral.ai";
/** A session that is not configured within this long counts as a provider failure. */
const SESSION_SETUP_MS = 10_000;

/** One fixed failure kind: the provider's own text never leaves this module. */
export class VoiceProviderError extends Error {
  constructor(readonly stage: "connect" | "session" | "stream") {
    super(`voice provider ${stage} failed`);
    this.name = "VoiceProviderError";
  }
}

export interface MistralConnection {
  /** `wss://` origin; tests point it at a local fake. */
  readonly baseUrl: string;
  readonly apiKey: string;
}

type Message = { readonly type?: unknown; readonly [key: string]: unknown };

/** One configured realtime session: `session.created` → `session.update` → `session.updated`. */
async function openSession(
  connection: MistralConnection,
  path: string,
  session: Record<string, unknown>,
  onMessage: (message: Message) => void,
  onFailure: (error: VoiceProviderError) => void,
): Promise<WebSocket> {
  const ws = new WebSocket(`${connection.baseUrl}${path}`, {
    headers: { authorization: `Bearer ${connection.apiKey}` },
    handshakeTimeout: SESSION_SETUP_MS,
  });
  let configured = false;
  return await new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(() => fail(new VoiceProviderError("session")), SESSION_SETUP_MS);
    timer.unref?.();
    let settled = false;
    const fail = (error: VoiceProviderError): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        ws.terminate();
        reject(error);
      } else onFailure(error);
    };
    ws.on("error", () => fail(new VoiceProviderError(configured ? "stream" : "connect")));
    ws.on("close", () => {
      if (!settled) fail(new VoiceProviderError("connect"));
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let message: Message;
      try {
        message = JSON.parse(data.toString()) as Message;
      } catch {
        fail(new VoiceProviderError(configured ? "stream" : "session"));
        return;
      }
      if (message === null || typeof message !== "object") return;
      if (message.type === "error") {
        fail(new VoiceProviderError(configured ? "stream" : "session"));
        return;
      }
      if (!configured) {
        if (message.type === "session.created") {
          ws.send(JSON.stringify({ type: "session.update", session }));
        } else if (message.type === "session.updated") {
          configured = true;
          settled = true;
          clearTimeout(timer);
          resolve(ws);
        }
        return;
      }
      onMessage(message);
    });
  });
}

export interface SttEvents {
  /** `turn.start`: the speaker began a turn. */
  onTurnStart(): void;
  /** `turn.end`: the turn ended; its last text may still follow within the streaming delay. */
  onTurnEnd(): void;
  /** One append-only `transcription.text.delta`. */
  onText(text: string): void;
  /** The session failed after it was configured; it is closed already. */
  onFailure(error: VoiceProviderError): void;
}

export interface SttOptions {
  readonly model: string;
  readonly streamingDelayMs: number;
  readonly sampleRate: number;
}

/** Realtime transcription with Mistral's turn detection, English only. */
export class MistralStt {
  private constructor(private readonly ws: WebSocket) {}

  static async open(connection: MistralConnection, options: SttOptions, events: SttEvents): Promise<MistralStt> {
    let closed = false;
    const failure = (error: VoiceProviderError): void => {
      if (closed) return;
      closed = true;
      events.onFailure(error);
    };
    const ws = await openSession(
      connection,
      `/v1/audio/transcriptions/realtime?model=${encodeURIComponent(options.model)}`,
      {
        audio_format: { encoding: "pcm_s16le", sample_rate: options.sampleRate },
        target_streaming_delay_ms: options.streamingDelayMs,
        language: "en",
        turn_detection: {},
      },
      (message) => {
        if (message.type === "turn.start") events.onTurnStart();
        else if (message.type === "turn.end") events.onTurnEnd();
        else if (message.type === "transcription.text.delta" && typeof message.text === "string") {
          events.onText(message.text);
        }
      },
      failure,
    );
    ws.on("close", () => failure(new VoiceProviderError("stream")));
    const stt = new MistralStt(ws);
    stt.#markClosed = () => { closed = true; };
    return stt;
  }

  #markClosed: () => void = () => undefined;

  /** One chunk of PCM s16le mono at the configured rate. */
  append(pcm: Buffer): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "input_audio.append", audio: pcm.toString("base64") }));
  }

  close(): void {
    this.#markClosed();
    this.ws.terminate();
  }
}

export interface TtsEvents {
  /** PCM s16le mono samples of the current generation, at `sampleRate`. */
  onAudio(pcm: Buffer, sampleRate: number): void;
  onFailure(error: VoiceProviderError): void;
}

export interface TtsOptions {
  readonly model: string;
  readonly voice: string;
}

/**
 * Realtime speech: each `speak` is one generation (`input_text.append` + `input_text.flush`).
 * Mistral does not document its PCM sample format, so WAV is requested and every generation's
 * own header decides how its samples are read. There is no documented cancel: `close` is the stop.
 */
export class MistralTts {
  readonly #wav = new WavStream();

  private constructor(private readonly ws: WebSocket) {}

  static async open(connection: MistralConnection, options: TtsOptions, events: TtsEvents): Promise<MistralTts> {
    let closed = false;
    const failure = (error: VoiceProviderError): void => {
      if (closed) return;
      closed = true;
      events.onFailure(error);
    };
    let tts: MistralTts | undefined;
    const pending: Message[] = [];
    const handle = (message: Message): void => {
      if (tts === undefined) {
        pending.push(message);
        return;
      }
      if (message.type === "speech.audio.delta" && typeof message.audio_data === "string") {
        try {
          const chunk = tts.#wav.push(Buffer.from(message.audio_data, "base64"));
          if (chunk !== undefined && chunk.pcm.length > 0) events.onAudio(chunk.pcm, chunk.sampleRate);
        } catch {
          tts.close();
          failure(new VoiceProviderError("stream"));
        }
      } else if (message.type === "speech.audio.done") {
        tts.#wav.reset();
      }
    };
    const ws = await openSession(
      connection,
      `/v1/audio/speech/realtime?model=${encodeURIComponent(options.model)}`,
      { voice: options.voice, response_format: "wav", streaming_mode: "responsive" },
      handle,
      failure,
    );
    tts = new MistralTts(ws);
    const opened = tts;
    opened.#markClosed = () => { closed = true; };
    ws.on("close", () => failure(new VoiceProviderError("stream")));
    for (const message of pending.splice(0)) handle(message);
    return opened;
  }

  #markClosed: () => void = () => undefined;

  /** Speak one sentence as its own generation. */
  speak(text: string): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "input_text.append", text }));
    this.ws.send(JSON.stringify({ type: "input_text.flush" }));
  }

  close(): void {
    this.#markClosed();
    this.ws.terminate();
  }
}

/** A WAV stream with one header per generation, read into PCM s16le mono. */
export class WavStream {
  #header: Buffer = Buffer.alloc(0);
  #format: { readonly sampleRate: number; readonly bits: 16 | 32; readonly float: boolean } | undefined;
  #inData = false;
  #carry: Buffer = Buffer.alloc(0);

  reset(): void {
    this.#header = Buffer.alloc(0);
    this.#format = undefined;
    this.#inData = false;
    this.#carry = Buffer.alloc(0);
  }

  /** The samples this chunk completes, or `undefined` while the header is still incomplete. */
  push(chunk: Buffer): { readonly pcm: Buffer; readonly sampleRate: number } | undefined {
    let data = chunk;
    if (!this.#inData) {
      this.#header = Buffer.concat([this.#header, chunk]);
      const parsed = this.#parseHeader();
      if (parsed === undefined) return undefined;
      data = this.#header.subarray(parsed);
      this.#header = Buffer.alloc(0);
      this.#inData = true;
    }
    const format = this.#format!;
    const width = format.bits / 8;
    const bytes = Buffer.concat([this.#carry, data]);
    const usable = bytes.length - (bytes.length % width);
    this.#carry = Buffer.from(bytes.subarray(usable));
    if (format.bits === 16 && !format.float) return { pcm: Buffer.from(bytes.subarray(0, usable)), sampleRate: format.sampleRate };
    const out = Buffer.alloc((usable / width) * 2);
    for (let i = 0; i < usable / width; i += 1) {
      const sample = format.float ? bytes.readFloatLE(i * 4) : bytes.readInt32LE(i * 4) / 2_147_483_648;
      out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), i * 2);
    }
    return { pcm: out, sampleRate: format.sampleRate };
  }

  /** Offset of the first sample once `RIFF…WAVE`, `fmt ` and the `data` chunk header are read. */
  #parseHeader(): number | undefined {
    const header = this.#header;
    if (header.length < 12) return undefined;
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("not a WAV stream");
    }
    let offset = 12;
    while (offset + 8 <= header.length) {
      const id = header.toString("ascii", offset, offset + 4);
      const size = header.readUInt32LE(offset + 4);
      if (id === "data") {
        if (this.#format === undefined) throw new Error("WAV data before fmt");
        return offset + 8;
      }
      if (offset + 8 + size > header.length) return undefined;
      if (id === "fmt ") {
        const tag = header.readUInt16LE(offset + 8);
        const channels = header.readUInt16LE(offset + 10);
        const sampleRate = header.readUInt32LE(offset + 12);
        const bits = header.readUInt16LE(offset + 22);
        const float = tag === 3;
        // WAVE_FORMAT_EXTENSIBLE is accepted only as 16-bit, where its subformat can only be PCM.
        if (channels !== 1 || !(tag === 1 || tag === 3 || (tag === 0xFFFE && bits === 16)) ||
            !(bits === 16 || bits === 32) || (float && bits !== 32) || sampleRate < 8_000 || sampleRate > 48_000) {
          throw new Error("unsupported WAV format");
        }
        this.#format = { sampleRate, bits, float };
      }
      offset += 8 + size + (size % 2);
    }
    return undefined;
  }
}

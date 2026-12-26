/**
 * The `app` channel's loopback HTTP+WebSocket listener: static file serving, the one-time pairing
 * endpoint, the upload endpoint, the download endpoint and the authenticated device stream.
 *
 * This module owns transport mechanics only — sockets, bodies, cookies, MIME types and path safety.
 * Every authority decision (pairing redemption, token authentication, frame semantics) is delegated
 * to the adapter's host, so no policy lives here. The bind address is fixed to 127.0.0.1: the
 * listener is published with `tailscale serve`, never exposed directly.
 *
 * Tailscale identity headers are ignored by construction: nothing here reads them, and the device
 * cookie is the only authentication.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { realpath, stat, open } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { WebSocketServer, WebSocket, type WebSocket as WebSocketType } from "ws";
import { journalEvent } from "../../shared/diagnostics/observability.js";
import {
  APP_CLOSE,
  APP_LIMITS,
  resolveStaticPath,
  staticMimeType,
} from "./app-protocol.js";
import { askHttpResponse, type AppAskOutcome } from "./app-shortcuts.js";
import { VOICE, type AttachmentInfo } from "../generated/protocol-v2.js";

/** A refused upload body is read at most this far before the connection is dropped. */
const REFUSED_BODY_DRAIN_BYTES = 64 * 1024;

/**
 * Text and audio queued on a voice socket beyond this means the app stopped reading (over a
 * minute of audio at 24 kHz); one budget covers both, so captions cannot grow it either.
 */
const VOICE_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

const HOST = "127.0.0.1";
const NOT_FOUND_BODY = JSON.stringify({ error: "not_found" });
const PAIR_ERRORS: Readonly<Record<string, [number, string]>> = Object.freeze({
  "bad-request": [400, JSON.stringify({ error: "bad_request" })],
  invalid: [401, JSON.stringify({ error: "invalid_code" })],
  "rate-limited": [429, JSON.stringify({ error: "rate_limited" })],
});
/** A downloaded original's immutable, non-executable headers (protocol v2, Files). */
const FILE_HEADERS = Object.freeze({
  "x-content-type-options": "nosniff",
  "content-security-policy": "sandbox",
  "cache-control": "private, max-age=31536000, immutable",
});
/**
 * The one policy an agent artifact is rendered under (`?view=artifact`), exactly as protocol v2
 * states it: scripts run at an opaque origin with no network, so agent HTML cannot reach `/v1`, the
 * cookie or the app.
 */
export const ARTIFACT_PREVIEW_CSP = "sandbox allow-scripts; default-src 'none'; script-src " +
  "'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; " +
  "frame-ancestors 'self'";
/** Fixed upload replies; `201` carries only the new id. */
const UPLOAD_ERRORS: Readonly<Record<Exclude<AppUploadOutcome["status"], "created">, [number, string]>> = Object.freeze({
  "bad-request": [400, JSON.stringify({ error: "bad_request" })],
  unsupported: [400, JSON.stringify({ error: "unsupported" })],
  "rate-limited": [429, JSON.stringify({ error: "rate_limited" })],
  "too-large": [413, JSON.stringify({ error: "too_large" })],
  internal: [500, JSON.stringify({ error: "internal" })],
});
/** States the PWA avatar supports, and the allowlisted sprite / icon names for `app.avatarDir`. */
const AVATAR_STATES = ["idle", "queued", "thinking", "tool", "error", "offline"] as const;
const AVATAR_EXTENSIONS = [".svg", ".png", ".webp"] as const;
const AVATAR_SPRITE_PATTERN = /^(idle|queued|thinking|tool|error|offline)(-accent)?\.(svg|png|webp)$/u;
const AVATAR_ICON_NAMES = new Set(["apple-touch-icon-180.png", "icon-192.png", "icon-512.png"]);
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** One live authenticated device stream, handed to the adapter after the upgrade completed. */
export interface AppDeviceSession {
  readonly deviceId: string;
  readonly label: string;
  /** Send one already-JSON-encoded frame; a dead socket swallows the write. */
  send(text: string): void;
  /** Close with a protocol close code; the socket is gone afterwards. */
  close(code: number, reason?: string): void;
  isOpen(): boolean;
}

/** One live authenticated voice call socket (docs/VOICE.md); binary frames carry audio. */
export interface AppVoiceSocket {
  readonly deviceId: string;
  /**
   * `false` when the frame would overflow the socket's outbound budget (the app is not reading
   * what was already sent): nothing is sent and the socket is terminated.
   */
  sendText(text: string): boolean;
  /** As `sendText`, for one binary audio frame. */
  sendAudio(pcm: Buffer): boolean;
  close(code: number, reason?: string): void;
  isOpen(): boolean;
}

/** Registration hooks the voice call attaches to its socket. */
export interface AppVoiceHooks {
  onText(handler: (frame: string) => void): void;
  onAudio(handler: (pcm: Buffer) => void): void;
  onClosed(handler: (fromPeer: boolean) => void): void;
}

/** The authority surface the adapter implements behind the listener. */
export interface AppListenerHost {
  /** Redeem one pairing code from `POST /v1/pair`; the host owns expiry, single use and the rate limit. */
  pairRedeem(code: string, label: string): Promise<
    | { readonly status: "created"; readonly token: string }
    | { readonly status: "bad-request" }
    | { readonly status: "invalid" }
    | { readonly status: "rate-limited" }
  >;
  /** Resolve one cookie token to its live device, or `undefined` when unknown or revoked. */
  authenticate(token: string): Promise<{ readonly deviceId: string; readonly label: string } | undefined>;
  /** One authenticated stream was opened; the adapter owns its frames from here on. */
  onSocket(session: AppDeviceSession, hooks: AppSessionHooks): void;
  /** One authenticated voice socket; absent when `app.voice` is not configured (closes 4404). */
  onVoiceSocket?(socket: AppVoiceSocket, hooks: AppVoiceHooks): void;
  /** Admit one uploaded original; transport bounds stay here, every policy decision there. */
  upload(device: AppUploadDevice, request: AppUploadStream): Promise<AppUploadOutcome>;
  /** Resolve one file a durable message references, for `GET /v1/files/<id>`. */
  download(device: AppUploadDevice, id: string): Promise<AppDownloadTarget | undefined>;
  /**
   * `POST /v1/ask` for one shortcut token: admit the request like an owner `send` and wait briefly
   * for its outcome. A shortcut token authenticates nothing else, so it never reaches the methods
   * above.
   */
  ask(token: string, request: unknown, signal: AbortSignal): Promise<AppAskOutcome>;
}

/** Fixed per-upload outcomes; every one is a wire status the protocol already defines. */
export type AppUploadOutcome =
  | { readonly status: "created"; readonly id: string }
  | { readonly status: "bad-request" | "unsupported" | "rate-limited" | "too-large" | "internal" };

/** The listener's hard byte cap was exceeded while streaming one upload body. */
export class AppUploadTooLarge extends Error {
  constructor() {
    super("app upload exceeds the size bound");
    this.name = "AppUploadTooLarge";
  }
}

/** The authenticated device an upload or download is attributed to. */
export type AppUploadDevice = { readonly deviceId: string; readonly label: string };

/** One downloadable original, already resolved inside the host's media root. */
export type AppDownloadTarget = {
  readonly absolutePath: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly name: string;
  /** Only an `artifact` may be served inline as a sandboxed preview (`?view=artifact`). */
  readonly kind: AttachmentInfo["kind"];
  /** An image's smaller display copy (`?view=preview`), resolved inside the same media root. */
  readonly preview?: { readonly absolutePath: string; readonly bytes: number; readonly mimeType: string };
};

/** One upload body as the listener hands it over: already hard-capped, lazily consumed. */
export type AppUploadStream = {
  /** The decoded `X-Filename`; untrusted display metadata, never a path. */
  readonly name: string;
  readonly mimeType: string | undefined;
  readonly body: AsyncIterable<Uint8Array>;
  readonly signal: AbortSignal;
};

/** Registration hooks the adapter attaches to one live session. */
export interface AppSessionHooks {
  onFrame(handler: (frame: string) => void): void;
  onClosed(handler: () => void): void;
}

export interface AppListener {
  /** The bound port (the requested one, or the ephemeral one when 0 was requested). */
  readonly port: number;
  close(): Promise<void>;
}

/** The exact byte length of one received frame, across ws's possible data shapes. */
function frameBytes(data: import("ws").RawData): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.length, 0);
  return data.byteLength;
}

/** The `Authorization: Bearer <token>` value; the scheme is case-insensitive. */
function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  return /^Bearer +(\S+) *$/iu.exec(header)?.[1];
}

/** Fixed-cookie extraction: the only header that authenticates a stream. */
function deviceCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const equals = trimmed.indexOf("=");
    if (equals <= 0) continue;
    if (trimmed.slice(0, equals) !== APP_LIMITS.cookieName) continue;
    const value = trimmed.slice(equals + 1);
    return value === "" ? undefined : value;
  }
  return undefined;
}

export async function startAppListener(options: {
  readonly port: number;
  readonly staticRoot: string;
  readonly avatarDir?: string;
  readonly host: AppListenerHost;
  /** Fatal listener errors after serving started; without a handler the process would crash. */
  readonly onError?: (error: unknown) => void;
}): Promise<AppListener> {
  const staticRoot = resolve(options.staticRoot);
  let staticRootReal: string;
  try {
    staticRootReal = await realpath(staticRoot);
  } catch (cause) {
    throw new Error("app.staticRoot could not be resolved on this host", { cause });
  }
  let avatarDirReal: string | undefined;
  if (options.avatarDir !== undefined) {
    try {
      const resolvedDir = await realpath(resolve(options.avatarDir));
      if (!(await stat(resolvedDir)).isDirectory()) {
        throw new Error("not a directory");
      }
      avatarDirReal = resolvedDir;
    } catch (cause) {
      throw new Error("app.avatarDir could not be resolved on this host", { cause });
    }
  }

  const sockets = new WebSocketServer({ noServer: true, maxPayload: APP_LIMITS.frameBytes * 8 });

  const server: Server = createServer((request, response) => {
    void handleRequest(request, response).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "internal" }));
      } else response.destroy();
    });
  });

  // The upgrade is always completed for /v1/stream; an unknown or revoked cookie then closes 4401,
  // so the browser can tell an authentication failure from a network failure.
  server.on("upgrade", (request, socket, head) => {
    if (request.url === undefined || resolveStaticPath(request.url) === undefined) {
      socket.destroy();
      return;
    }
    const path = request.url.split("?", 1)[0]!;
    if (path !== "/v1/stream" && path !== "/v1/voice") {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket as never, head, (ws) => {
      // Registered before any await: a receive error (a bad frame, an oversized message) is then
      // a close like any other, never an unhandled 'error' event. The error itself is not logged.
      ws.on("error", () => ws.terminate());
      const handOff = path === "/v1/voice" ? handOffVoice : handOffStream;
      void handOff(ws, request).catch(() => undefined);
    });
  });

  async function handOffVoice(ws: WebSocketType, request: IncomingMessage): Promise<void> {
    const token = deviceCookie(request.headers.cookie);
    const device = token === undefined ? undefined : await options.host.authenticate(token);
    if (device === undefined) {
      ws.close(APP_CLOSE.unauthorized, "unpaired");
      return;
    }
    const onVoiceSocket = options.host.onVoiceSocket;
    if (onVoiceSocket === undefined) {
      ws.close(VOICE.notConfigured, "voice not configured");
      return;
    }
    let textHandler: ((frame: string) => void) | undefined;
    let audioHandler: ((pcm: Buffer) => void) | undefined;
    let closeHandler: ((fromPeer: boolean) => void) | undefined;
    let didClose = false;
    /** Closed from this side: nothing received after it reaches the call. */
    let closing = false;
    ws.on("error", () => { closing = true; });
    /** One outbound budget for text and audio; an app that stops reading is cut off at once. */
    const sendFrame = (data: string | Buffer, bytes: number): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return true;
      if (ws.bufferedAmount + bytes > VOICE_MAX_BUFFERED_BYTES) {
        closing = true;
        ws.terminate();
        return false;
      }
      ws.send(data, { binary: typeof data !== "string" });
      return true;
    };
    const voice: AppVoiceSocket = {
      deviceId: device.deviceId,
      isOpen: () => ws.readyState === WebSocket.OPEN,
      sendText: (text) => sendFrame(text, Buffer.byteLength(text)),
      sendAudio: (pcm) => sendFrame(pcm, pcm.length),
      close(code, reason) {
        closing = true;
        ws.close(code, reason);
      },
    };
    ws.on("message", (data, isBinary) => {
      if (closing) return;
      // Both frame bounds are enforced here, before the call sees a byte.
      const bytes = frameBytes(data);
      if (bytes > (isBinary ? VOICE.maxAudioFrameBytes : VOICE.maxTextFrameBytes)) {
        voice.close(APP_CLOSE.protocol, "frame too large");
        return;
      }
      if (isBinary) {
        audioHandler?.(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
      } else textHandler?.(data.toString());
    });
    ws.on("close", () => {
      didClose = true;
      closeHandler?.(!closing);
    });
    onVoiceSocket(voice, {
      onText(handler) { textHandler = handler; },
      onAudio(handler) { audioHandler = handler; },
      onClosed(handler) {
        if (didClose) handler(!closing);
        else closeHandler = handler;
      },
    });
  }

  async function handOffStream(ws: WebSocketType, request: IncomingMessage): Promise<void> {
    const token = deviceCookie(request.headers.cookie);
    const device = token === undefined ? undefined : await options.host.authenticate(token);
    if (device === undefined) {
      ws.close(APP_CLOSE.unauthorized, "unpaired");
      return;
    }
    let frameHandler: ((frame: string) => void) | undefined;
    let closeHandler: (() => void) | undefined;
    let didClose = false;
    const session: AppDeviceSession = {
      deviceId: device.deviceId,
      label: device.label,
      isOpen: () => ws.readyState === WebSocket.OPEN,
      send(text) {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(text);
      },
      close(code, reason) {
        ws.close(code, reason);
      },
    };
    ws.on("message", (data) => {
      // The frame bound is enforced here, mechanically, before any state-bearing code sees it.
      if (frameBytes(data) > APP_LIMITS.frameBytes) {
        session.close(APP_CLOSE.protocol, "frame too large");
        return;
      }
      frameHandler?.(data.toString());
    });
    ws.on("close", () => {
      didClose = true;
      closeHandler?.();
    });
    options.host.onSocket(session, {
      onFrame(handler) { frameHandler = handler; },
      onClosed(handler) {
        if (didClose) handler();
        else closeHandler = handler;
      },
    });
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const rawPath = request.url ?? "/";
    const queryIndex = rawPath.indexOf("?");
    const path = queryIndex < 0 ? rawPath : rawPath.slice(0, queryIndex);
    const query = queryIndex < 0 ? "" : rawPath.slice(queryIndex + 1);
    if (request.method === "POST" && path === "/v1/pair") {
      await pairEndpoint(request, response);
      return;
    }
    if (request.method === "POST" && path === "/v1/upload") {
      await uploadEndpoint(request, response);
      return;
    }
    if (request.method === "POST" && path === "/v1/ask") {
      await askEndpoint(request, response);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { "content-type": "application/json", allow: "GET, HEAD" });
      response.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    if (path.startsWith("/v1/files/")) {
      // `?view=artifact` asks for the sandboxed inline preview and `?view=preview` for an image's
      // smaller display copy; every other query is ignored.
      const view = new URLSearchParams(query).get("view");
      await fileEndpoint(request, response, path.slice("/v1/files/".length),
        view === "artifact" || view === "preview" ? view : undefined);
      return;
    }
    if (path === "/v1/stream" || path === "/v1/voice") {
      // A stream without an upgrade is not a usable endpoint; the static root is not searched.
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "bad_request" }));
      return;
    }
    if (path === "/avatar/manifest.json") {
      await avatarManifestEndpoint(request, response);
      return;
    }
    if (path.startsWith("/avatar/")) {
      await avatarSpriteEndpoint(request, response, path.slice("/avatar/".length), query);
      return;
    }
    if (avatarDirReal !== undefined && path.startsWith("/icons/")) {
      const iconName = path.slice("/icons/".length);
      if (AVATAR_ICON_NAMES.has(iconName) && await tryServeAvatarFile(request, response, iconName, false)) {
        return;
      }
    }
    await serveStatic(request, response);
  }

  /**
   * One upload body, hard-capped while streaming: nothing is buffered unbounded and the cap is
   * enforced against the byte count actually received, not only an advertised length.
   */
  async function* boundedUploadBody(
    request: IncomingMessage,
    maxBytes: number,
    signal: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    let total = 0;
    for await (const chunk of request) {
      const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk as string);
      total += bytes.byteLength;
      if (total > maxBytes) throw new AppUploadTooLarge();
      if (signal.aborted) throw signal.reason;
      yield bytes;
    }
  }

  /**
   * Refuse an upload before its body is usable. A small refused body is drained so the connection
   * stays healthy; an over-cap one is closed instead of being read to the end.
   */
  function refuseUpload(
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    body: string,
    drain: boolean,
  ): void {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body);
    if (drain) {
      // Read a little so the client sees the answer, but never an unbounded refused body.
      let drained = 0;
      request.on("data", (chunk: Buffer) => {
        drained += chunk.length;
        if (drained > REFUSED_BODY_DRAIN_BYTES) request.destroy();
      });
      request.resume();
    } else response.once("finish", () => request.destroy());
  }

  /** A refused JSON request: answer at once and drop any unread body instead of buffering it. */
  function refuseJson(
    request: IncomingMessage,
    response: ServerResponse,
    status: number,
    body: string,
  ): void {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(body);
    response.once("finish", () => request.destroy());
  }

  async function uploadEndpoint(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const token = deviceCookie(request.headers.cookie);
    const device = token === undefined ? undefined : await options.host.authenticate(token);
    if (device === undefined) {
      refuseUpload(request, response, 401, JSON.stringify({ error: "unauthorized" }), false);
      return;
    }
    const declared = Number(request.headers["content-length"]);
    if (Number.isSafeInteger(declared) && declared > APP_LIMITS.uploadBytes) {
      refuseUpload(request, response, ...UPLOAD_ERRORS["too-large"], false);
      return;
    }
    // `X-Filename` is percent-encoded UTF-8 and untrusted: decoded, bounded, and never a path.
    const rawName = request.headers["x-filename"];
    let name: string | undefined;
    if (typeof rawName === "string") {
      try {
        name = decodeURIComponent(rawName);
      } catch {
        name = undefined;
      }
    }
    if (name === undefined) {
      refuseUpload(request, response, ...UPLOAD_ERRORS["bad-request"], true);
      return;
    }
    const characters = Array.from(name).length;
    if (characters < 1 || characters > APP_LIMITS.uploadNameChars) {
      refuseUpload(request, response, ...UPLOAD_ERRORS["bad-request"], true);
      return;
    }
    const rawType = request.headers["content-type"];
    // A client that gives up mid-upload must abort the store's stream too.
    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded) controller.abort(new DOMException("upload closed", "AbortError"));
    });
    let outcome: AppUploadOutcome;
    try {
      outcome = await options.host.upload(device, {
        name,
        mimeType: typeof rawType === "string" ? rawType : undefined,
        body: boundedUploadBody(request, APP_LIMITS.uploadBytes, controller.signal),
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof AppUploadTooLarge) {
        refuseUpload(request, response, ...UPLOAD_ERRORS["too-large"], false);
        return;
      }
      if (controller.signal.aborted) {
        request.destroy();
        return;
      }
      throw error;
    }
    if (outcome.status === "created") {
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: outcome.id }));
      return;
    }
    // A refusal made before the body was read leaves it unread; drain it, or close if too big.
    refuseUpload(request, response, ...UPLOAD_ERRORS[outcome.status], outcome.status !== "too-large");
  }

  /**
   * The shortcut endpoint: one bearer token, one bounded JSON body, one owner message. The token is
   * read from `Authorization` only — never a cookie — so a shortcut credential cannot be mistaken
   * for a device anywhere in this listener.
   */
  async function askEndpoint(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const token = bearerToken(request.headers.authorization);
    if (token === undefined) {
      refuseJson(request, response, 401, JSON.stringify({ error: "unauthorized" }));
      return;
    }
    // The body is bounded exactly like a stream frame before anything parses it.
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      total += chunk.length;
      if (total > APP_LIMITS.frameBytes) {
        refuseJson(request, response, 413, JSON.stringify({ error: "too_large" }));
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      refuseJson(request, response, 400, JSON.stringify({ error: "bad_request" }));
      return;
    }
    // A client that gives up while the turn runs stops its wait; nothing else changes.
    const controller = new AbortController();
    response.on("close", () => {
      if (!response.writableEnded) controller.abort(new DOMException("ask closed", "AbortError"));
    });
    const outcome = await options.host.ask(token, body, controller.signal);
    const reply = askHttpResponse(outcome);
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(reply.body);
  }

  /** One file a durable message references; every other id is a plain 404. */
  async function fileEndpoint(
    request: IncomingMessage, response: ServerResponse, rawId: string, view: "artifact" | "preview" | undefined,
  ): Promise<void> {
    const token = deviceCookie(request.headers.cookie);
    const device = token === undefined ? undefined : await options.host.authenticate(token);
    if (device === undefined) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    let id: string | undefined;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      id = undefined;
    }
    // The shape is checked before any state is read, so a malformed id is never looked up.
    const file = id === undefined || rawId.includes("/") || !APP_LIMITS.uploadIdPattern.test(id)
      ? undefined
      : await options.host.download(device, id);
    if (file === undefined) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(NOT_FOUND_BODY);
      return;
    }
    // An image's display preview is a separate stored copy, inline like any image; a record without
    // one serves its original as usual.
    const shown = view === "preview" && file.preview !== undefined
      ? { ...file, ...file.preview }
      : file;
    // An artifact preview is inline under its own sandbox policy; every other download — including
    // an artifact without `view=artifact` — keeps the fixed download headers and disposition.
    const preview = view === "artifact" && file.kind === "artifact";
    response.writeHead(200, preview
      ? {
          ...FILE_HEADERS,
          "content-security-policy": ARTIFACT_PREVIEW_CSP,
          "content-disposition": "inline",
          "content-type": file.mimeType,
          "content-length": file.bytes,
        }
      : {
          ...FILE_HEADERS,
          "content-type": shown.mimeType,
          "content-length": shown.bytes,
          "content-disposition": fileDisposition(shown.mimeType, file.name),
        });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    // The host's store resolved this path inside the media root and refused symlinks; read only.
    const stream = createReadStream(shown.absolutePath);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  }

  async function pairEndpoint(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      total += chunk.length;
      if (total > APP_LIMITS.frameBytes) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "bad_request" }));
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
    let body: { code?: unknown; label?: unknown };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { code?: unknown; label?: unknown };
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "bad_request" }));
      return;
    }
    const code = body.code;
    const label = body.label;
    if (typeof code !== "string" || code.length === 0 || code.length > 64 ||
        typeof label !== "string" || label.length === 0 || label.length > 200) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "bad_request" }));
      return;
    }
    const result = await options.host.pairRedeem(code, label);
    if (result.status !== "created") {
      const [status, text] = PAIR_ERRORS[result.status]!;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(text);
      return;
    }
    // Exactly the protocol's cookie attributes. `Max-Age=34560000` (400 days) is required by v1:
    // iOS drops session cookies when a home-screen app closes, so without it every suspension
    // would force a re-pairing.
    response.setHeader(
      "set-cookie",
      `${APP_LIMITS.cookieName}=${result.token}; HttpOnly; Secure; SameSite=Strict; Path=/v1; Max-Age=34560000`,
    );
    response.writeHead(204);
    response.end();
  }

  /**
   * `inline` only for the media types a browser renders safely under the sandbox policy; every
   * other stored type downloads, with an RFC 5987 `filename*` instead of a raw header value.
   */
  function fileDisposition(mimeType: string, name: string): string {
    // SVG is markup, not a picture: it always downloads, whatever the sandbox policy does.
    if (mimeType !== "image/svg+xml" && (mimeType.startsWith("image/") || mimeType.startsWith("audio/"))) return "inline";
    const encoded = encodeURIComponent(name).replace(/['()*]/gu,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename*=UTF-8''${encoded}`;
  }

  /** Resolve one allowlisted filename inside `avatarDirReal`, refusing symlinks outside it. */
  async function resolveAvatarFile(
    name: string,
  ): Promise<{ readonly real: string; readonly size: number; readonly mtimeMs: number } | undefined> {
    if (avatarDirReal === undefined) return undefined;
    try {
      const real = await realpath(join(avatarDirReal, name));
      if (!real.startsWith(`${avatarDirReal}${sep}`)) return undefined;
      const info = await stat(real);
      if (!info.isFile() || info.size > AVATAR_MAX_BYTES) return undefined;
      return { real, size: info.size, mtimeMs: info.mtimeMs };
    } catch {
      return undefined;
    }
  }

  /** Report which custom avatar state sprites exist in `app.avatarDir`, or `{ custom: false }`. */
  async function avatarManifestEndpoint(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const states: Record<string, { hold: string; accent?: string }> = {};
    if (avatarDirReal !== undefined) {
      for (const state of AVATAR_STATES) {
        let holdUrl: string | undefined;
        for (const ext of AVATAR_EXTENSIONS) {
          const name = `${state}${ext}`;
          const found = await resolveAvatarFile(name);
          if (found !== undefined) {
            holdUrl = `/avatar/${name}?v=${Math.trunc(found.mtimeMs)}-${found.size}`;
            break;
          }
        }
        if (holdUrl === undefined) continue;
        let accentUrl: string | undefined;
        for (const ext of AVATAR_EXTENSIONS) {
          const name = `${state}-accent${ext}`;
          const found = await resolveAvatarFile(name);
          if (found !== undefined) {
            accentUrl = `/avatar/${name}?v=${Math.trunc(found.mtimeMs)}-${found.size}`;
            break;
          }
        }
        states[state] = accentUrl === undefined ? { hold: holdUrl } : { hold: holdUrl, accent: accentUrl };
      }
    }
    const payload = Object.keys(states).length > 0
      ? JSON.stringify({ custom: true, states })
      : JSON.stringify({ custom: false });
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : payload);
  }

  /** Serve one allowlisted custom sprite or icon from `app.avatarDir`. */
  async function tryServeAvatarFile(
    request: IncomingMessage,
    response: ServerResponse,
    name: string,
    immutable: boolean,
  ): Promise<boolean> {
    const found = await resolveAvatarFile(name);
    if (found === undefined) return false;
    const handle = await open(found.real, "r");
    try {
      const headers: Record<string, string | number> = {
        "content-type": staticMimeType(name),
        "content-length": found.size,
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      };
      response.writeHead(200, headers);
      if (request.method === "HEAD") {
        response.end();
        return true;
      }
      for await (const chunk of handle.createReadStream()) {
        if (!response.write(chunk)) {
          await new Promise<void>((resolveWrite) => response.once("drain", () => resolveWrite()));
        }
      }
      response.end();
      return true;
    } finally {
      await handle.close();
    }
  }

  async function avatarSpriteEndpoint(
    request: IncomingMessage,
    response: ServerResponse,
    rawName: string,
    query: string,
  ): Promise<void> {
    let name: string | undefined;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      name = undefined;
    }
    if (name === undefined || rawName.includes("/") || !AVATAR_SPRITE_PATTERN.test(name)) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(NOT_FOUND_BODY);
      return;
    }
    const versioned = new URLSearchParams(query).has("v");
    if (!(await tryServeAvatarFile(request, response, name, versioned))) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(NOT_FOUND_BODY);
    }
  }

  async function serveStatic(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const resolved = resolveStaticPath(request.url ?? "/");
    if (resolved === undefined) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "bad_request" }));
      return;
    }
    const segments = resolved.segments.length === 0 ? ["index.html"] : resolved.segments;
    const target = join(staticRoot, ...segments);
    let real: string;
    let info;
    try {
      // Path safety is containment against the resolved root: a symlink that escapes the build
      // directory resolves outside it and is refused, like an explicit traversal.
      real = await realpath(target);
      info = await stat(real);
    } catch {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(NOT_FOUND_BODY);
      return;
    }
    if ((real !== staticRootReal && !real.startsWith(`${staticRootReal}${sep}`)) || !info.isFile()) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(NOT_FOUND_BODY);
      return;
    }
    if (info.size > 64 * 1024 * 1024) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "bad_request" }));
      return;
    }
    const handle = await open(real, "r");
    try {
      const name = segments.at(-1)!;
      const headers: Record<string, string | number> = {
        "content-type": staticMimeType(name),
        "content-length": info.size,
      };
      if (name === "sw.js") headers["cache-control"] = "no-store";
      response.writeHead(200, headers);
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      for await (const chunk of handle.createReadStream()) {
        if (!response.write(chunk)) {
          await new Promise<void>((resolveWrite) => response.once("drain", () => resolveWrite()));
        }
      }
      response.end();
    } finally {
      await handle.close();
    }
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error) => rejectListen(error);
    server.once("error", onError);
    server.listen(options.port, HOST, () => {
      server.off("error", onError);
      resolveListen();
    });
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : options.port;
  server.on("error", (error) => options.onError?.(error));
  journalEvent("app.listener.serving", { port: boundPort });
  return {
    port: boundPort,
    close() {
      return new Promise<void>((resolveClose, rejectClose) => {
        sockets.close(() => undefined);
        for (const client of sockets.clients) client.terminate();
        server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
      });
    },
  };
}

import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  ACP_JSONRPC_ERRORS,
  ACP_WIRE_LIMITS,
  AcpRpcError,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./protocol.js";

/**
 * Bidirectional newline-delimited JSON-RPC 2.0 transport over stdin/stdout for ACP.
 *
 * Protocol traffic stays exclusively on `output` (stdout); diagnostics never touch it.
 * Supports both client→agent requests/notifications and agent→client requests
 * (`session/request_permission`) + notifications (`session/update`).
 */

export interface AcpStdioHandlers {
  onRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown>;
  onNotification(method: string, params: unknown): Promise<void> | void;
  /** Invoked synchronously as soon as stdin closes or the transport shuts down, before awaiting in-flight requests. */
  onClose?(): void;
}

export interface AcpStdioTransport {
  /** Send an agent→client JSON-RPC notification (e.g. `session/update`). */
  notify(method: string, params: unknown): void;
  /** Send an agent→client JSON-RPC request (e.g. `session/request_permission`) and await the reply. */
  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
  /** Resolves when input reaches EOF or the transport is closed. */
  readonly closed: Promise<void>;
  close(): void;
}

interface PendingOutbound {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly detach: () => void;
}

export function createAcpStdioTransport(
  input: Readable,
  output: Writable,
  handlers: AcpStdioHandlers,
  signal?: AbortSignal,
): AcpStdioTransport {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let closed = false;
  let nextOutboundId = 1;
  const pendingOutbound = new Map<JsonRpcId, PendingOutbound>();
  const inflightInbound = new Set<Promise<unknown>>();

  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });

  const writeMessage = (message: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): boolean => {
    if (closed || output.destroyed || output.writableEnded) return false;
    try {
      output.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", onEnd);
    input.off("error", onEnd);
    signal?.removeEventListener("abort", shutdown);
    for (const pending of pendingOutbound.values()) {
      pending.detach();
      pending.reject(new Error("ACP stdio transport closed"));
    }
    pendingOutbound.clear();
    try { handlers.onClose?.(); } catch {}
    void Promise.allSettled([...inflightInbound]).finally(() => resolveClosed());
  };

  const handleLine = (line: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: ACP_JSONRPC_ERRORS.parseError, message: "Parse error" },
      });
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: ACP_JSONRPC_ERRORS.invalidRequest, message: "Invalid Request" },
      });
      return;
    }
    const msg = parsed as Record<string, unknown>;
    if (msg.jsonrpc !== "2.0") {
      const id = isRpcId(msg.id) ? msg.id : null;
      writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: ACP_JSONRPC_ERRORS.invalidRequest, message: "Invalid JSON-RPC version" },
      });
      return;
    }

    // Response to an agent→client request (e.g. session/request_permission).
    if (msg.method === undefined && isRpcId(msg.id) && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) {
      const pending = pendingOutbound.get(msg.id);
      if (pending === undefined) return;
      pendingOutbound.delete(msg.id);
      pending.detach();
      if (Object.hasOwn(msg, "error") && msg.error !== null && typeof msg.error === "object") {
        const err = msg.error as { code?: unknown; message?: unknown };
        const code = typeof err.code === "number" ? err.code : ACP_JSONRPC_ERRORS.internalError;
        const message = typeof err.message === "string" ? err.message : "Client request failed";
        pending.reject(new AcpRpcError(code, message));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method !== "string" || msg.method.length === 0) {
      const id = isRpcId(msg.id) ? msg.id : null;
      writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: ACP_JSONRPC_ERRORS.invalidRequest, message: "Request method must be a non-empty string" },
      });
      return;
    }

    const method = msg.method;
    const params = msg.params;

    // Notification (no `id` field).
    if (!Object.hasOwn(msg, "id") || msg.id === undefined) {
      const task = Promise.resolve()
        .then(() => handlers.onNotification(method, params))
        .catch(() => undefined);
      inflightInbound.add(task);
      void task.finally(() => inflightInbound.delete(task));
      return;
    }

    if (!isRpcId(msg.id)) {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: ACP_JSONRPC_ERRORS.invalidRequest, message: "Invalid request id" },
      });
      return;
    }
    const id = msg.id;
    const task = Promise.resolve()
      .then(() => handlers.onRequest(method, params, id))
      .then((result) => {
        writeMessage({ jsonrpc: "2.0", id, result });
      })
      .catch((error: unknown) => {
        if (error instanceof AcpRpcError) {
          writeMessage({ jsonrpc: "2.0", id, error: { code: error.code, message: error.message } });
        } else {
          writeMessage({
            jsonrpc: "2.0",
            id,
            error: { code: ACP_JSONRPC_ERRORS.internalError, message: "Internal error" },
          });
        }
      });
    inflightInbound.add(task);
    void task.finally(() => inflightInbound.delete(task));
  };

  const onData = (chunk: Buffer | string): void => {
    if (closed) return;
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (Buffer.byteLength(buffer, "utf8") > ACP_WIRE_LIMITS.maxLineBytes) {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: ACP_JSONRPC_ERRORS.invalidRequest, message: "Message exceeds transport size limit" },
      });
      shutdown();
      return;
    }
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const rawLine = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (rawLine.trim().length > 0) handleLine(rawLine);
      newline = buffer.indexOf("\n");
    }
  };

  const onEnd = (): void => {
    const tail = (buffer + decoder.end()).trim();
    buffer = "";
    if (tail.length > 0 && !closed) handleLine(tail);
    shutdown();
  };

  if (signal?.aborted) {
    shutdown();
  } else {
    signal?.addEventListener("abort", shutdown, { once: true });
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onEnd);
  }

  return {
    notify(method: string, params: unknown): void {
      writeMessage({ jsonrpc: "2.0", method, params });
    },
    request(method: string, params: unknown, reqSignal?: AbortSignal): Promise<unknown> {
      if (closed) return Promise.reject(new Error("ACP stdio transport is closed"));
      if (pendingOutbound.size >= ACP_WIRE_LIMITS.maxPendingClientRequests) {
        return Promise.reject(new Error("Too many pending ACP client requests"));
      }
      const id = `agent-${nextOutboundId++}`;
      return new Promise<unknown>((resolve, reject) => {
        const onAbort = (): void => {
          pendingOutbound.delete(id);
          reject(new Error("ACP client request cancelled"));
        };
        const detach = (): void => { reqSignal?.removeEventListener("abort", onAbort); };
        if (reqSignal?.aborted) {
          onAbort();
          return;
        }
        reqSignal?.addEventListener("abort", onAbort, { once: true });
        pendingOutbound.set(id, { resolve, reject, detach });
        if (!writeMessage({ jsonrpc: "2.0", id, method, params })) {
          pendingOutbound.delete(id);
          detach();
          reject(new Error("ACP stdio transport is closed"));
        }
      });
    },
    closed: closedPromise,
    close: shutdown,
  };
}

function isRpcId(value: unknown): value is JsonRpcId {
  return (typeof value === "string" && value.length > 0)
    || (typeof value === "number" && Number.isSafeInteger(value));
}

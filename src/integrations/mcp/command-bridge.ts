import type { McpServerConfig } from "../../types/config.js";
/**
 * Per-run MCP bridge for LLM-less cron `command` jobs.
 *
 * A command job that holds an explicit `mcpTools` grant gets one private HTTP-over-Unix-socket
 * endpoint for the lifetime of one occurrence. The socket lives in a fresh `0700` directory, every
 * request must carry that run's random bearer token, and only the job's exact granted registrations
 * are callable. The gateway's own MCP connection performs the call, so OAuth tokens and refresh stay
 * inside the gateway; the command never sees a credential. Every call is re-authorized by the host,
 * nothing is retried, and closing the bridge aborts in-flight calls and removes the socket.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@earendil-works/pi-mcp";


export const MCP_COMMAND_BRIDGE_LIMITS = Object.freeze({
  /** Exact registrations one job may hold. */
  maxGrantTools: 16,
  /** One request body (tool name plus arguments). */
  maxRequestBytes: 256 * 1024,
  /** One serialized call result returned to the command. */
  maxResultBytes: 2 * 1024 * 1024,
  /** Calls one occurrence may dispatch. */
  maxCallsPerRun: 100,
  /** Calls one occurrence may have in flight at once. */
  maxConcurrentCalls: 4,
  /** Time to receive one complete request. */
  requestTimeoutMs: 30_000,
});

/** Environment names a granted command reads its endpoint from. */
export const MCP_COMMAND_SOCKET_ENV = "PEDELLUS_MCP_SOCKET";
export const MCP_COMMAND_TOKEN_ENV = "PEDELLUS_MCP_TOKEN";
/** The one request path. */
export const MCP_COMMAND_CALL_PATH = "/v1/call";

/** Fixed refusal codes a host authorizer may return; each maps to one HTTP status. */
export type McpBridgeRefusal = "not-authorized" | "revoked" | "unavailable";

const STATUS: Readonly<Record<string, number>> = {
  "bad-request": 400,
  unauthorized: 401,
  "not-granted": 403,
  "not-authorized": 403,
  revoked: 403,
  "not-found": 404,
  "request-too-large": 413,
  "call-limit": 429,
  busy: 429,
  "call-failed": 502,
  "result-too-large": 502,
  unavailable: 503,
  closed: 503,
};

const MESSAGE: Readonly<Record<string, string>> = {
  "bad-request": "request must be a JSON object { tool, arguments? }",
  unauthorized: "missing or wrong bearer token",
  "not-granted": "tool is not granted to this job",
  "not-authorized": "the job's origin chat no longer holds this authority",
  revoked: "the job's MCP grant was revoked; reschedule explicitly",
  "not-found": `only POST ${MCP_COMMAND_CALL_PATH} is served`,
  "request-too-large": `request body exceeds ${MCP_COMMAND_BRIDGE_LIMITS.maxRequestBytes} bytes`,
  "call-limit": `this run already used ${MCP_COMMAND_BRIDGE_LIMITS.maxCallsPerRun} calls`,
  busy: `at most ${MCP_COMMAND_BRIDGE_LIMITS.maxConcurrentCalls} calls may be in flight`,
  "call-failed": "the call failed or timed out; it may or may not have run, and was not retried",
  "result-too-large": `the call ran but its result exceeds ${MCP_COMMAND_BRIDGE_LIMITS.maxResultBytes} bytes`,
  unavailable: "the MCP server or tool is not currently available; nothing was sent",
  closed: "this run's bridge is closed",
};

/** Whether the server may have performed the call, so a command never mistakes "unknown" for "not run". */
const OUTCOME: Readonly<Record<string, "not-run" | "unknown" | "ran">> = {
  "call-failed": "unknown",
  "result-too-large": "ran",
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/**
 * Identity of one configured server for a job grant: every field that decides which process or
 * origin is reached and with which credential reference. Cosmetic and tuning fields
 * (`description`, `timeoutSeconds`, `enabled`, `elicitation`) do not change it. The value is a hash
 * so the job document stores no configured names or URLs.
 */
export function mcpServerGrantKey(entry: McpServerConfig): string {
  const { description: _d, timeoutSeconds: _t, enabled: _e, ...rest } = entry as McpServerConfig & Record<string, unknown>;
  delete (rest as Record<string, unknown>).elicitation;
  return createHash("sha256").update(JSON.stringify(canonical(rest))).digest("hex").slice(0, 32);
}

export interface McpCommandBridgeOptions {
  /** The job's exact granted registration names. */
  readonly tools: readonly string[];
  /** Host re-authorization before every call; a code refuses it before anything is sent. */
  readonly authorize: (tool: string) => Promise<McpBridgeRefusal | undefined>;
  /** Perform one call through the gateway's live MCP connection. */
  readonly call: (tool: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult>;
  /** Base for the private socket directory; defaults to the OS temp directory. */
  readonly directoryBase?: string;
}

export interface McpCommandBridge {
  /** Private directory holding the socket; a sandboxed shell binds it read-only. */
  readonly directory: string;
  /** The two values added to the command's environment. */
  readonly env: Readonly<Record<string, string>>;
  /** Calls dispatched to an MCP server so far. */
  readonly calls: number;
  /** Abort in-flight calls, stop accepting connections and remove the socket. Idempotent. */
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Open one run's bridge. The caller must `close()` it when the command settles. */
export async function openMcpCommandBridge(options: McpCommandBridgeOptions): Promise<McpCommandBridge> {
  const granted = new Set(options.tools);
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  // Canonical, so a sandbox that binds it at the same path sees the same socket path.
  const directory = await realpath(await mkdtemp(join(options.directoryBase ?? tmpdir(), "pedellus-mcp-")));
  const socketPath = join(directory, "mcp.sock");
  if (Buffer.byteLength(socketPath, "utf8") > 100) {
    await rm(directory, { recursive: true, force: true });
    throw new Error("MCP bridge socket path is too long");
  }
  const shutdown = new AbortController();
  let closed = false;
  let calls = 0;
  let inFlight = 0;

  const reply = (response: ServerResponse, status: number, body: unknown): void => {
    if (response.headersSent || response.destroyed) return;
    const text = JSON.stringify(body);
    response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    response.end(text);
  };
  const refuse = (response: ServerResponse, code: string): void =>
    reply(response, STATUS[code] ?? 500, { error: code, message: MESSAGE[code] ?? code, outcome: OUTCOME[code] ?? "not-run" });

  const readBody = (request: IncomingMessage): Promise<Buffer | "too-large"> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    request.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MCP_COMMAND_BRIDGE_LIMITS.maxRequestBytes) {
        done = true;
        resolve("too-large");
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    request.on("error", (error) => {
      if (!done) {
        done = true;
        reject(error);
      }
    });
  });

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (closed) return refuse(response, "closed");
    if (request.method !== "POST" || request.url !== MCP_COMMAND_CALL_PATH) return refuse(response, "not-found");
    const presented = Buffer.from(request.headers.authorization ?? "");
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      return refuse(response, "unauthorized");
    }
    const body = await readBody(request);
    if (body === "too-large") {
      // The rest of the body is drained and discarded (bounded by the request timeout), so the
      // command reads the refusal instead of a reset connection.
      response.setHeader("connection", "close");
      return refuse(response, "request-too-large");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return refuse(response, "bad-request");
    }
    if (!isRecord(parsed) || typeof parsed.tool !== "string"
      || Object.keys(parsed).some((key) => key !== "tool" && key !== "arguments")
      || (parsed.arguments !== undefined && !isRecord(parsed.arguments))) {
      return refuse(response, "bad-request");
    }
    const tool = parsed.tool;
    const args = (parsed.arguments ?? {}) as Record<string, unknown>;
    if (!granted.has(tool)) return refuse(response, "not-granted");
    if (calls >= MCP_COMMAND_BRIDGE_LIMITS.maxCallsPerRun) return refuse(response, "call-limit");
    if (inFlight >= MCP_COMMAND_BRIDGE_LIMITS.maxConcurrentCalls) return refuse(response, "busy");
    inFlight += 1;
    try {
      let refusal: McpBridgeRefusal | undefined;
      try {
        refusal = await options.authorize(tool);
      } catch {
        refusal = "not-authorized";
      }
      if (refusal !== undefined) return refuse(response, refusal);
      if (closed) return refuse(response, "closed");
      calls += 1;
      // A command that disconnects mid-call cancels it; the outcome is still unknown, never retried.
      const disconnected = new AbortController();
      response.on("close", () => {
        if (!response.writableFinished) disconnected.abort();
      });
      let result: CallToolResult;
      try {
        result = await options.call(tool, args, AbortSignal.any([shutdown.signal, disconnected.signal]));
      } catch {
        return refuse(response, "call-failed");
      }
      const value = {
        content: Array.isArray(result.content) ? result.content : [],
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
        isError: result.isError === true,
      };
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text, "utf8") > MCP_COMMAND_BRIDGE_LIMITS.maxResultBytes) {
        return refuse(response, "result-too-large");
      }
      if (response.headersSent || response.destroyed) return;
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      response.end(text);
    } finally {
      inFlight -= 1;
    }
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      // Never echo an internal error; the fixed failure text is the whole diagnostic.
      refuse(response, "call-failed");
    });
  });
  server.requestTimeout = MCP_COMMAND_BRIDGE_LIMITS.requestTimeoutMs;
  server.headersTimeout = Math.min(10_000, MCP_COMMAND_BRIDGE_LIMITS.requestTimeoutMs);
  server.maxHeadersCount = 32;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    directory,
    env: Object.freeze({ [MCP_COMMAND_SOCKET_ENV]: socketPath, [MCP_COMMAND_TOKEN_ENV]: token }),
    get calls() {
      return calls;
    },
    close() {
      closing ??= (async () => {
        closed = true;
        shutdown.abort();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      })();
      return closing;
    },
  };
}

import type { AcpClientMcpServerSpec } from "./session-mcp.js";

/**
 * Agent Client Protocol (ACP) v1 JSON-RPC 2.0 wire types and strict validators.
 *
 * Zero external dependencies: keeps `npm ci --offline` clean and gives us exact control over
 * payload bounds, error redaction and advertised capabilities.
 */

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_JSONRPC_ERRORS = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
});

export const ACP_WIRE_LIMITS = Object.freeze({
  /** Maximum JSON-RPC line bytes over stdin/stdout (accommodates bounded base64 images). */
  maxLineBytes: 32 * 1024 * 1024,
  maxPendingClientRequests: 32,
});

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export class AcpRpcError extends Error {
  override name = "AcpRpcError";
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

export interface AcpInitializeParams {
  readonly protocolVersion: number;
  readonly clientCapabilities?: Readonly<Record<string, unknown>>;
  readonly clientInfo?: {
    readonly name?: string;
    readonly title?: string;
    readonly version?: string;
  };
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentCapabilities: {
    readonly loadSession: boolean;
    readonly promptCapabilities: {
      readonly image: boolean;
    };
    readonly mcpCapabilities?: {
      readonly http?: boolean;
    };
  };
  readonly agentInfo: {
    readonly name: string;
    readonly title: string;
    readonly version: string;
  };
  readonly authMethods: readonly unknown[];
}

export interface AcpConfigSelectOption {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: "mode" | "model" | "model_config" | "thought_level" | "other";
  readonly type: "select";
  readonly currentValue: string;
  readonly options: readonly AcpConfigSelectOption[];
}

export interface AcpSessionNewParams {
  readonly cwd?: string;
  readonly mcpServers: readonly AcpClientMcpServerSpec[];
}

export interface AcpSessionNewResult {
  readonly sessionId: string;
  readonly configOptions?: readonly AcpConfigOption[];
}

export interface AcpSessionLoadParams {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly mcpServers: readonly AcpClientMcpServerSpec[];
}

export interface AcpSessionLoadResult {
  readonly configOptions?: readonly AcpConfigOption[];
}

export type AcpPromptBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string };

export interface AcpSessionPromptParams {
  readonly sessionId: string;
  readonly prompt: readonly AcpPromptBlock[];
}

export type AcpStopReason = "end_turn" | "max_tokens" | "refusal" | "cancelled";

export interface AcpSessionPromptResult {
  readonly stopReason: AcpStopReason;
}

export interface AcpSessionCancelParams {
  readonly sessionId: string;
}

export interface AcpSetConfigOptionParams {
  readonly sessionId: string;
  readonly configId: string;
  readonly value: string;
}

export interface AcpSetConfigOptionResult {
  readonly configOptions: readonly AcpConfigOption[];
}

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export type AcpSessionUpdate =
  | {
      readonly sessionUpdate: "user_message_chunk";
      readonly content: { readonly type: "text"; readonly text: string };
    }
  | {
      readonly sessionUpdate: "agent_message_chunk";
      readonly content: { readonly type: "text"; readonly text: string };
    }
  | {
      readonly sessionUpdate: "tool_call";
      readonly toolCallId: string;
      readonly title: string;
      readonly name?: string;
      readonly kind: AcpToolKind;
      readonly status: "pending" | "in_progress" | "completed" | "failed";
    }
  | {
      readonly sessionUpdate: "tool_call_update";
      readonly toolCallId: string;
      readonly status?: "pending" | "in_progress" | "completed" | "failed";
      readonly content?: readonly {
        readonly type: "content";
        readonly content: { readonly type: "text"; readonly text: string };
      }[];
    }
  | {
      readonly sessionUpdate: "config_option_update";
      readonly configOptions: readonly AcpConfigOption[];
    };

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export interface AcpRequestPermissionParams {
  readonly sessionId: string;
  readonly toolCall: {
    readonly toolCallId: string;
    readonly title: string;
    readonly kind: AcpToolKind;
    readonly status: "pending";
  };
  readonly options: readonly AcpPermissionOption[];
}

export type AcpRequestPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, message);
  }
  return value as Record<string, unknown>;
}

function parseMcpServers(raw: unknown): readonly AcpClientMcpServerSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers must be an array");
  }
  return raw.map((entry) => {
    const obj = asRecord(entry, "mcpServers entry must be an object");
    const type = obj.type;
    if (type === "http") {
      if (typeof obj.name !== "string" || obj.name.length === 0) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers HTTP entry requires name");
      }
      if (typeof obj.url !== "string" || obj.url.length === 0) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers HTTP entry requires url");
      }
      const headersRaw = obj.headers ?? [];
      if (!Array.isArray(headersRaw)) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers headers must be an array");
      }
      const headers = headersRaw.map((h) => {
        const pair = asRecord(h, "mcpServers header must be an object");
        if (typeof pair.name !== "string" || typeof pair.value !== "string") {
          throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers header requires string name and value");
        }
        return { name: pair.name, value: pair.value };
      });
      return { type: "http", name: obj.name, url: obj.url, headers } as const;
    }
    if (type === undefined || type === "stdio") {
      if (typeof obj.name !== "string" || obj.name.length === 0) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers stdio entry requires name");
      }
      if (typeof obj.command !== "string" || obj.command.length === 0) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers stdio entry requires command");
      }
      const argsRaw = obj.args ?? [];
      if (!Array.isArray(argsRaw) || argsRaw.some((a) => typeof a !== "string")) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers args must be a string array");
      }
      const envRaw = obj.env ?? [];
      if (!Array.isArray(envRaw)) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers env must be an array");
      }
      const env = envRaw.map((e) => {
        const pair = asRecord(e, "mcpServers env entry must be an object");
        if (typeof pair.name !== "string" || typeof pair.value !== "string") {
          throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "mcpServers env entry requires string name and value");
        }
        return { name: pair.name, value: pair.value };
      });
      return { type: "stdio", name: obj.name, command: obj.command, args: argsRaw as string[], env } as const;
    }
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, `unsupported MCP transport type "${String(type)}"`);
  });
}

export function parseInitializeParams(raw: unknown): AcpInitializeParams {
  const obj = asRecord(raw, "initialize params must be an object");
  if (typeof obj.protocolVersion !== "number" || !Number.isSafeInteger(obj.protocolVersion) || obj.protocolVersion < 1) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "protocolVersion must be a positive integer");
  }
  const clientCapabilities = obj.clientCapabilities !== undefined && typeof obj.clientCapabilities === "object"
    && obj.clientCapabilities !== null && !Array.isArray(obj.clientCapabilities)
    ? obj.clientCapabilities as Record<string, unknown>
    : undefined;
  const rawInfo = obj.clientInfo !== undefined && typeof obj.clientInfo === "object"
    && obj.clientInfo !== null && !Array.isArray(obj.clientInfo)
    ? obj.clientInfo as Record<string, unknown>
    : undefined;
  return {
    protocolVersion: obj.protocolVersion,
    ...(clientCapabilities === undefined ? {} : { clientCapabilities }),
    ...(rawInfo === undefined ? {} : {
      clientInfo: {
        ...(typeof rawInfo.name === "string" ? { name: rawInfo.name } : {}),
        ...(typeof rawInfo.title === "string" ? { title: rawInfo.title } : {}),
        ...(typeof rawInfo.version === "string" ? { version: rawInfo.version } : {}),
      },
    }),
  };
}

export function parseSessionNewParams(raw: unknown): AcpSessionNewParams {
  const obj = raw === undefined ? {} : asRecord(raw, "session/new params must be an object");
  const cwd = obj.cwd === undefined ? undefined : (
    typeof obj.cwd === "string" && obj.cwd.length > 0
      ? obj.cwd
      : (() => { throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "cwd must be a non-empty string"); })()
  );
  const mcpServers = parseMcpServers(obj.mcpServers);
  return {
    ...(cwd === undefined ? {} : { cwd }),
    mcpServers,
  };
}

export function parseSessionLoadParams(raw: unknown): AcpSessionLoadParams {
  const obj = asRecord(raw, "session/load params must be an object");
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "sessionId must be a non-empty string");
  }
  const cwd = obj.cwd === undefined ? undefined : (
    typeof obj.cwd === "string" && obj.cwd.length > 0
      ? obj.cwd
      : (() => { throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "cwd must be a non-empty string"); })()
  );
  const mcpServers = parseMcpServers(obj.mcpServers);
  return {
    sessionId: obj.sessionId,
    ...(cwd === undefined ? {} : { cwd }),
    mcpServers,
  };
}

export function parseSessionPromptParams(raw: unknown): AcpSessionPromptParams {
  const obj = asRecord(raw, "session/prompt params must be an object");
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "sessionId must be a non-empty string");
  }
  if (!Array.isArray(obj.prompt) || obj.prompt.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "prompt must be a non-empty array of content blocks");
  }
  const prompt: AcpPromptBlock[] = [];
  for (const entry of obj.prompt) {
    const block = asRecord(entry, "prompt content block must be an object");
    if (block.type === "text") {
      if (typeof block.text !== "string") {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "text block requires string text");
      }
      if (block.text.length > 0) prompt.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      if (typeof block.mimeType !== "string" || block.mimeType.length === 0) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "image block requires non-empty mimeType");
      }
      if (typeof block.data !== "string" || block.data.length === 0) {
        throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "image block requires inline base64 data");
      }
      // Never dereference external `uri` fields automatically; only inline base64 `data` is accepted.
      prompt.push({ type: "image", mimeType: block.mimeType, data: block.data });
    } else {
      throw new AcpRpcError(
        ACP_JSONRPC_ERRORS.invalidParams,
        `unsupported prompt content block type "${String(block.type)}"`,
      );
    }
  }
  if (prompt.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "prompt must contain non-empty text or image content");
  }
  return { sessionId: obj.sessionId, prompt };
}

export function parseSessionCancelParams(raw: unknown): AcpSessionCancelParams {
  const obj = asRecord(raw, "session/cancel params must be an object");
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "sessionId must be a non-empty string");
  }
  return { sessionId: obj.sessionId };
}

export function parseSessionCloseParams(raw: unknown): AcpSessionCancelParams {
  const obj = asRecord(raw, "session/close params must be an object");
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "sessionId must be a non-empty string");
  }
  return { sessionId: obj.sessionId };
}

export function parseSetConfigOptionParams(raw: unknown): AcpSetConfigOptionParams {
  const obj = asRecord(raw, "session/set_config_option params must be an object");
  if (typeof obj.sessionId !== "string" || obj.sessionId.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "sessionId must be a non-empty string");
  }
  if (typeof obj.configId !== "string" || obj.configId.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "configId must be a non-empty string");
  }
  if (typeof obj.value !== "string" || obj.value.length === 0) {
    throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "value must be a non-empty string");
  }
  return { sessionId: obj.sessionId, configId: obj.configId, value: obj.value };
}

/** Map Pedellus tool names to coarse ACP presentation categories. */
export function acpToolKindFor(toolName: string): AcpToolKind {
  if (toolName === "read" || toolName === "skill") return "read";
  if (toolName === "write" || toolName === "edit") return "edit";
  if (toolName === "bash" || toolName === "codemode") return "execute";
  if (toolName.includes("search") || toolName.includes("browse") || toolName.includes("list")) return "search";
  if (toolName.includes("fetch") || toolName.includes("web")) return "fetch";
  return "other";
}

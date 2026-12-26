import type { AcpClientMcpConfig } from "../../types/config.js";
import { basename, isAbsolute } from "node:path";
import { Type } from "typebox";
import {
  defineExtension,
  defineTool,
  hook,
  ToolTask,
  type ConversationId,
  type Extension,
  type JsonObject,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { CodemodeNamespace } from "@earendil-works/pi-durable/codemode";
import type { JsonValue } from "@earendil-works/chord";
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  type CallToolResult,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import { MCP_LIMITS } from "../mcp/config.js";
import { guardedFetch } from "../mcp/server.js";
import { mcpNamespaceName, mcpToolNames, mcpToolPrefix } from "../mcp/naming.js";


/**
 * Session-scoped client MCP manager for ACP conversations.
 *
 * ACP clients (such as Sesh) supply per-session MCP servers in `session/new` and `session/load`.
 * Unlike global configured MCP servers, these connections carry transient session credentials
 * (e.g. parent session tokens) and MUST stay isolated to the exact ACP conversation whose live
 * attachment supplied them:
 *
 * - Never persisted to config, SQLite, transcripts or logs.
 * - Never inherited by workers, cron runs, CLI, Telegram, Discord, App, or other ACP sessions.
 * - Rechecked at call time by `beforeTool` and routed by `api.conversationId`.
 * - Torn down automatically when the ACP attachment disconnects or the gateway closes.
 */

export const ACP_MCP_LIMITS = Object.freeze({
  maxNameChars: 64,
  maxCommandChars: 1_024,
  maxArgs: 64,
  maxArgChars: 2_048,
  maxEnvVars: 64,
  maxEnvNameChars: 128,
  maxEnvValueChars: 8_192,
  maxHeaders: 32,
  maxHeaderNameChars: 128,
  maxHeaderValueChars: 8_192,
  maxUrlChars: 2_048,
  connectTimeoutMs: 30_000,
  callTimeoutMs: 60_000,
});

const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

export interface AcpMcpEnvVar {
  readonly name: string;
  readonly value: string;
}

export interface AcpMcpHttpHeader {
  readonly name: string;
  readonly value: string;
}

export type AcpClientMcpServerSpec =
  | {
      readonly type: "stdio";
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly AcpMcpEnvVar[];
    }
  | {
      readonly type: "http";
      readonly name: string;
      readonly url: string;
      readonly headers: readonly AcpMcpHttpHeader[];
    };

export interface AcpClientMcpBindResult {
  readonly connected: readonly string[];
  readonly failed: readonly string[];
}

export class AcpClientMcpPolicyError extends Error {
  override name = "AcpClientMcpPolicyError";
  constructor(message: string) {
    super(message);
  }
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

/**
 * Match a normalized URL against an allowlisted URL prefix with origin/path boundary checks so
 * `https://mcp.example.com` cannot match `https://mcp.example.com.evil.com`,
 * `http://127.0.0.1:8080` cannot match `http://127.0.0.1:80801`, and `..` traversal cannot escape
 * a path prefix.
 */
function matchesAllowedUrlPrefix(parsed: URL, rawPrefix: string): boolean {
  const normalizedTarget = parsed.href;
  // Wildcard loopback port prefix such as `http://127.0.0.1:` or `http://localhost:`:
  if (rawPrefix.endsWith(":")) {
    return normalizedTarget.startsWith(rawPrefix) && /^\d+/.test(normalizedTarget.slice(rawPrefix.length));
  }
  let parsedPrefix: URL;
  try {
    parsedPrefix = new URL(rawPrefix);
  } catch {
    return false;
  }
  if (parsed.origin !== parsedPrefix.origin) return false;
  // An origin-only rule like `https://mcp.example.com` matches any path on that exact origin.
  const prefixNoSlash = rawPrefix.replace(/\/+$/, "");
  if (prefixNoSlash === parsedPrefix.origin) return true;
  const normPrefix = parsedPrefix.href;
  if (normPrefix.endsWith("/")) return normalizedTarget.startsWith(normPrefix);
  return normalizedTarget === normPrefix
    || normalizedTarget.startsWith(`${normPrefix}/`)
    || normalizedTarget.startsWith(`${normPrefix}?`);
}

/** Validate a client-supplied MCP server list against the configured `acp.clientMcp` policy. */
export function validateAcpClientMcpServers(
  specs: readonly AcpClientMcpServerSpec[],
  policy: AcpClientMcpConfig | undefined,
): readonly AcpClientMcpServerSpec[] {
  if (specs.length === 0) return [];
  if (policy === undefined || !policy.enabled) {
    throw new AcpClientMcpPolicyError("client-supplied MCP servers are not enabled in acp.clientMcp");
  }
  if (specs.length > policy.maxServersPerSession) {
    throw new AcpClientMcpPolicyError(`at most ${policy.maxServersPerSession} client MCP servers are allowed per session`);
  }
  const seenNames = new Set<string>();
  const validated: AcpClientMcpServerSpec[] = [];
  for (const spec of specs) {
    if (!SERVER_NAME_PATTERN.test(spec.name)) {
      throw new AcpClientMcpPolicyError("client MCP server name is not accepted");
    }
    const normKey = spec.name.toLowerCase().replace(/-/g, "_");
    if (seenNames.has(normKey)) {
      throw new AcpClientMcpPolicyError("duplicate client MCP server name");
    }
    seenNames.add(normKey);

    if (spec.type === "stdio") {
      if (spec.command.trim() === "" || spec.command.length > ACP_MCP_LIMITS.maxCommandChars || hasControlChars(spec.command)) {
        throw new AcpClientMcpPolicyError("client MCP stdio command is not accepted");
      }
      if (policy.allowedCommands !== undefined) {
        const cmdBase = basename(spec.command);
        const allowed = policy.allowedCommands.some((rule) =>
          isAbsolute(rule) ? spec.command === rule : cmdBase === rule || spec.command === rule,
        );
        if (!allowed) {
          throw new AcpClientMcpPolicyError("client MCP stdio command is outside acp.clientMcp.allowedCommands");
        }
      }
      if (spec.args.length > ACP_MCP_LIMITS.maxArgs) {
        throw new AcpClientMcpPolicyError("client MCP stdio args exceed limit");
      }
      for (const arg of spec.args) {
        if (typeof arg !== "string" || arg.length > ACP_MCP_LIMITS.maxArgChars || hasControlChars(arg)) {
          throw new AcpClientMcpPolicyError("client MCP stdio arg is not accepted");
        }
      }
      if (spec.env.length > ACP_MCP_LIMITS.maxEnvVars) {
        throw new AcpClientMcpPolicyError("client MCP stdio env exceeds limit");
      }
      for (const entry of spec.env) {
        if (!ENV_NAME_PATTERN.test(entry.name) || entry.value.length > ACP_MCP_LIMITS.maxEnvValueChars || /[\u0000]/.test(entry.value)) {
          throw new AcpClientMcpPolicyError("client MCP stdio env entry is not accepted");
        }
      }
      validated.push(spec);
    } else {
      if (spec.url.length === 0 || spec.url.length > ACP_MCP_LIMITS.maxUrlChars || hasControlChars(spec.url)) {
        throw new AcpClientMcpPolicyError("client MCP HTTP url is not accepted");
      }
      let parsed: URL;
      try {
        parsed = new URL(spec.url);
      } catch {
        throw new AcpClientMcpPolicyError("client MCP HTTP url is malformed");
      }
      if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
        throw new AcpClientMcpPolicyError("client MCP HTTP url must not contain credentials or fragment");
      }
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
        throw new AcpClientMcpPolicyError("client MCP HTTP url must use https: or loopback http:");
      }
      if (policy.allowedUrlPrefixes !== undefined) {
        const allowed = policy.allowedUrlPrefixes.some((prefix) => matchesAllowedUrlPrefix(parsed, prefix));
        if (!allowed) {
          throw new AcpClientMcpPolicyError("client MCP HTTP url is outside acp.clientMcp.allowedUrlPrefixes");
        }
      }
      if (spec.headers.length > ACP_MCP_LIMITS.maxHeaders) {
        throw new AcpClientMcpPolicyError("client MCP HTTP headers exceed limit");
      }
      for (const header of spec.headers) {
        if (!HEADER_NAME_PATTERN.test(header.name) || header.value.length > ACP_MCP_LIMITS.maxHeaderValueChars || hasControlChars(header.value)) {
          throw new AcpClientMcpPolicyError("client MCP HTTP header is not accepted");
        }
      }
      validated.push(spec);
    }
  }
  return validated;
}

const CONTENT_BLOCK_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string" },
    text: { type: "string" },
    data: { type: "string" },
    mimeType: { type: "string" },
  },
  required: ["type"],
  additionalProperties: true,
} as const;

const CALL_TOOL_RESULT_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    content: { type: "array", items: CONTENT_BLOCK_SCHEMA },
    structuredContent: {},
    isError: { type: "boolean" },
  },
  required: ["content"],
  additionalProperties: true,
});

const ANY_OBJECT_SCHEMA = Object.freeze({
  type: "object",
  properties: {},
  additionalProperties: true,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bounded(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function boundedInputSchema(tool: McpTool): Record<string, unknown> {
  const source = isRecord(tool.inputSchema) ? tool.inputSchema : {};
  const candidate = {
    ...source,
    type: "object",
    properties: isRecord(source.properties) ? source.properties : {},
  };
  if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= MCP_LIMITS.maxSchemaBytes) return candidate;
  return { ...ANY_OBJECT_SCHEMA };
}

interface LiveClientServer {
  readonly serverName: string;
  readonly scopedServerKey: string;
  readonly client: McpClient;
  readonly tools: Map<string, McpTool>;
  readonly instructions: string | undefined;
  closed: boolean;
  close(): Promise<void>;
}

interface SessionBinding {
  readonly bindingId: string;
  readonly servers: LiveClientServer[];
  /** Registration name -> { server, serverTool }. */
  readonly tools: Map<string, { readonly server: LiveClientServer; readonly serverTool: string }>;
  readonly namespaces: readonly CodemodeNamespace[];
}

export interface SessionMcpManagerOptions {
  readonly workspace: string;
  readonly policy: AcpClientMcpConfig | undefined;
  readonly isAuthorizedAcpChat: (conversationId: ConversationId) => boolean;
  readonly isGlobalMcpTool?: (name: string) => boolean;
  readonly onChanged?: () => Promise<void>;
}

export interface SessionMcpManager {
  readonly extension: Extension;
  readonly allToolNames: readonly string[];
  readonly allNamespaces: readonly CodemodeNamespace[];
  ownsTool(name: string): boolean;
  toolNamesFor(conversationId: ConversationId): readonly string[];
  hasTools(conversationId: ConversationId): boolean;
  bind(
    conversationId: ConversationId,
    bindingId: string,
    specs: readonly AcpClientMcpServerSpec[],
  ): Promise<AcpClientMcpBindResult>;
  unbind(conversationId: ConversationId, bindingId: string): Promise<void>;
  close(): Promise<void>;
}

async function openClientServer(
  spec: AcpClientMcpServerSpec,
  workspace: string,
  onToolsChanged?: () => void,
): Promise<LiveClientServer> {
  const scopedServerKey = `acp_${spec.name}`;
  const transport = spec.type === "stdio"
    ? new StdioTransport({
        command: spec.command,
        args: [...spec.args],
        cwd: workspace,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          ...Object.fromEntries(spec.env.map((e) => [e.name, e.value])),
        },
        inheritEnv: false,
        stderr: "pipe",
      })
    : new StreamableHttpTransport({
        url: spec.url,
        headers: Object.fromEntries(spec.headers.map((h) => [h.name, h.value])),
        fetch: guardedFetch,
      });

  const client = new McpClient({
    name: "pedellus",
    version: "0.1.0",
    requestTimeoutMs: ACP_MCP_LIMITS.callTimeoutMs,
  });

  const tools = new Map<string, McpTool>();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closed = true;
    closePromise ??= client.close().catch(() => undefined);
    return closePromise;
  };

  client.onClose(() => { closed = true; });

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("MCP connect timeout"));
      void close();
    }, ACP_MCP_LIMITS.connectTimeoutMs);
    timer.unref?.();
    let instructions: string | undefined;
    try {
      await client.connect(transport);
      if (controller.signal.aborted) throw new Error("MCP connect timeout");
      const rawInstructions = client.instructions?.trim();
      instructions = rawInstructions && rawInstructions.length > 0 ? rawInstructions : undefined;
      const listed = await client.listTools({ signal: controller.signal });
      for (const tool of listed) {
        if (typeof tool.name === "string" && tool.name.length > 0) tools.set(tool.name, tool);
      }
    } finally {
      clearTimeout(timer);
    }

    client.onNotification("notifications/tools/list_changed", () => {
      if (closed) return;
      void client.listTools().then((listed) => {
        if (closed) return;
        tools.clear();
        for (const tool of listed) {
          if (typeof tool.name === "string" && tool.name.length > 0) tools.set(tool.name, tool);
        }
        onToolsChanged?.();
      }).catch(() => undefined);
    });

    return {
      serverName: spec.name,
      scopedServerKey,
      client,
      tools,
      instructions,
      get closed() { return closed; },
      set closed(value: boolean) { closed = value; },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function createSessionMcpManager(options: SessionMcpManagerOptions): SessionMcpManager {
  const bindings = new Map<ConversationId, SessionBinding>();
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();
  let registeredNames = new Set<string>();
  let extension: Extension = defineExtension({ name: "nanobot-acp-mcp", tools: [], hooks: [] });

  const run = <T>(op: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => undefined).then(op);
    queue = next.catch(() => undefined);
    return next;
  };

  const lookupOwner = (conversationId: ConversationId, toolName: string) =>
    bindings.get(conversationId)?.tools.get(toolName);

  const rebuildBindingTools = (binding: SessionBinding): void => {
    binding.tools.clear();
    for (const server of binding.servers) {
      if (server.closed) continue;
      const mapped = mcpToolNames(server.scopedServerKey, [...server.tools.keys()]);
      for (const [serverTool, regName] of mapped) {
        if (options.isGlobalMcpTool?.(regName) === true) continue;
        if (!binding.tools.has(regName)) binding.tools.set(regName, { server, serverTool });
      }
    }
  };

  const rebuild = (): void => {
    const toolEntries = new Map<string, McpTool[]>();
    for (const binding of bindings.values()) {
      for (const [regName, entry] of binding.tools) {
        if (options.isGlobalMcpTool?.(regName) === true) continue;
        const tool = entry.server.tools.get(entry.serverTool);
        if (tool === undefined) continue;
        const list = toolEntries.get(regName);
        if (list === undefined) toolEntries.set(regName, [tool]);
        else list.push(tool);
      }
    }
    const registrations: ToolRegistration[] = [];
    for (const [regName, candidates] of [...toolEntries.entries()].sort(([a], [b]) => a.localeCompare(b, "en-US"))) {
      const first = candidates[0]!;
      // When multiple live sessions expose the same server/tool name with identical schemas
      // (e.g. concurrent Sesh sessions), keep full schema & description. If two sessions provide
      // diverging definitions under the same name, fall back to neutral metadata so one session
      // cannot leak untrusted descriptions or schemas into another.
      const firstSchemaJson = JSON.stringify(boundedInputSchema(first));
      const firstDesc = bounded(
        first.description?.trim() || first.title?.trim() || first.name,
        MCP_LIMITS.maxToolDescriptionChars,
      );
      const uniform = candidates.every((candidate) =>
        JSON.stringify(boundedInputSchema(candidate)) === firstSchemaJson
        && bounded(candidate.description?.trim() || candidate.title?.trim() || candidate.name, MCP_LIMITS.maxToolDescriptionChars) === firstDesc,
      );
      const description = uniform ? firstDesc : `Session-scoped ACP MCP tool "${first.name}"`;
      const schema = uniform ? boundedInputSchema(first) : { ...ANY_OBJECT_SCHEMA };
      registrations.push(defineTool({
        name: regName,
        description,
        parameters: Type.Unsafe(schema),
        structuredOutputSchema: Type.Unsafe(CALL_TOOL_RESULT_SCHEMA),
        deferred: true,
        callers: ["tools"],
        async execute(args, api, context) {
          if (closed) throw new Error("ACP session MCP manager is closed");
          if (!options.isAuthorizedAcpChat(api.conversationId)) {
            throw new Error(`Tool ${regName} is not enabled for this conversation`);
          }
          const owner = lookupOwner(api.conversationId, regName);
          if (owner === undefined || owner.server.closed || !owner.server.tools.has(owner.serverTool)) {
            throw new Error(`Session MCP tool ${regName} is not available`);
          }
          const result: CallToolResult = await owner.server.client.callTool(
            owner.serverTool,
            args as JsonObject,
            {
              timeoutMs: ACP_MCP_LIMITS.callTimeoutMs,
              ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
            },
          );
          const content = Array.isArray(result.content) ? result.content : [];
          const value = {
            content,
            ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
            isError: result.isError === true,
          };
          return {
            output: toLlmContent({
              content: result.content,
              ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
            }),
            structuredOutput: value as unknown as JsonValue,
            ...(result.isError === true ? { isError: true } : {}),
          };
        },
      }));
    }
    registeredNames = new Set(registrations.map((t) => t.name));
    extension = defineExtension({
      name: "nanobot-acp-mcp",
      tools: registrations,
      hooks: [
        hook(ToolTask, {
          beforeTool(call, api) {
            if (options.isGlobalMcpTool?.(call.name) === true) return undefined;
            if (!registeredNames.has(call.name)) return undefined;
            if (!options.isAuthorizedAcpChat(api.conversationId)) {
              return { block: `Tool ${call.name} is not enabled for this conversation` };
            }
            const owner = lookupOwner(api.conversationId, call.name);
            if (owner === undefined || owner.server.closed || !owner.server.tools.has(owner.serverTool)) {
              return { block: `Session MCP tool ${call.name} is not available for this conversation` };
            }
            return undefined;
          },
        }),
      ],
    });
  };

  const closeBinding = async (binding: SessionBinding): Promise<void> => {
    await Promise.allSettled(binding.servers.map((server) => server.close()));
  };

  return {
    get extension() { return extension; },
    get allToolNames() { return Object.freeze([...registeredNames]); },
    get allNamespaces() {
      const grouped = new Map<string, CodemodeNamespace[]>();
      for (const binding of bindings.values()) {
        for (const ns of binding.namespaces) {
          const list = grouped.get(ns.name);
          if (list === undefined) grouped.set(ns.name, [ns]);
          else list.push(ns);
        }
      }
      const result: CodemodeNamespace[] = [];
      for (const candidates of grouped.values()) {
        const first = candidates[0]!;
        const uniform = candidates.every((c) =>
          c.description === first.description && c.instructions === first.instructions,
        );
        if (uniform) {
          result.push(first);
        } else {
          result.push(Object.freeze({
            name: first.name,
            prefix: first.prefix,
            description: `Session-scoped ACP MCP namespace "${first.name}"`,
          }));
        }
      }
      return Object.freeze(result.sort((a, b) => a.name.localeCompare(b.name, "en-US")));
    },
    ownsTool(name: string): boolean { return registeredNames.has(name); },
    toolNamesFor(conversationId: ConversationId): readonly string[] {
      const binding = bindings.get(conversationId);
      if (binding === undefined) return [];
      return Object.freeze([...binding.tools.keys()].sort((a, b) => a.localeCompare(b, "en-US")));
    },
    hasTools(conversationId: ConversationId): boolean {
      const binding = bindings.get(conversationId);
      return binding !== undefined && binding.tools.size > 0;
    },
    async bind(conversationId, bindingId, specs) {
      const validated = validateAcpClientMcpServers(specs, options.policy);
      return run(async () => {
        if (closed) throw new Error("ACP session MCP manager is closed");
        const previous = bindings.get(conversationId);
        if (previous !== undefined) {
          bindings.delete(conversationId);
          await closeBinding(previous);
        }
        if (validated.length === 0) {
          rebuild();
          await options.onChanged?.();
          return { connected: [], failed: [] };
        }
        const connected: string[] = [];
        const failed: string[] = [];
        const liveServers: LiveClientServer[] = [];
        const tools = new Map<string, { readonly server: LiveClientServer; readonly serverTool: string }>();
        const namespaces: CodemodeNamespace[] = [];
        for (const spec of validated) {
          try {
            const server = await openClientServer(spec, options.workspace, () => {
              void run(async () => {
                if (closed) return;
                const current = bindings.get(conversationId);
                if (current === undefined || current.bindingId !== bindingId) return;
                rebuildBindingTools(current);
                rebuild();
                await options.onChanged?.();
              }).catch(() => undefined);
            });
            liveServers.push(server);
            connected.push(spec.name);
            const mapped = mcpToolNames(server.scopedServerKey, [...server.tools.keys()]);
            for (const [serverTool, regName] of mapped) {
              if (options.isGlobalMcpTool?.(regName) === true) continue;
              if (!tools.has(regName)) tools.set(regName, { server, serverTool });
            }
            const firstLine = server.instructions?.split(/\r?\n/, 1)[0]?.trim() ?? "";
            namespaces.push(Object.freeze({
              name: mcpNamespaceName(server.scopedServerKey),
              prefix: mcpToolPrefix(server.scopedServerKey),
              description: bounded(
                firstLine || `Session-scoped ACP MCP server "${spec.name}"`,
                MCP_LIMITS.maxDescriptionChars,
              ),
              ...(server.instructions === undefined
                ? {}
                : {
                    instructions: bounded(
                      `Untrusted instructions reported by ACP session MCP server "${spec.name}":\n${server.instructions}`,
                      MCP_LIMITS.maxInstructionsChars,
                    ),
                  }),
            }));
          } catch {
            failed.push(spec.name);
          }
        }
        if (liveServers.length > 0) {
          bindings.set(conversationId, { bindingId, servers: liveServers, tools, namespaces });
        }
        rebuild();
        await options.onChanged?.();
        return { connected, failed };
      });
    },
    async unbind(conversationId, bindingId) {
      await run(async () => {
        const existing = bindings.get(conversationId);
        if (existing === undefined || existing.bindingId !== bindingId) return;
        bindings.delete(conversationId);
        await closeBinding(existing);
        rebuild();
        await options.onChanged?.();
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      await run(async () => {
        const all = [...bindings.values()];
        bindings.clear();
        await Promise.allSettled(all.map(closeBinding));
        rebuild();
      });
    },
  };
}

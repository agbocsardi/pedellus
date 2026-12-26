import type { McpConfig, McpServerConfig } from "../../types/config.js";
import {
  defineExtension,
  hook,
  ToolTask,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { CodemodeNamespace } from "@earendil-works/pi-durable/codemode";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import { MCP_LIMITS, mcpServerEnabled, mcpServerUsesOAuth } from "./config.js";

import type { McpElicitationHandler } from "./elicitation.js";
import { mcpNamespaceName, mcpToolNames, mcpToolPrefix, MCP_TOOL_PREFIX } from "./naming.js";
import { mcpOAuthStatePath } from "./oauth-store.js";
import { McpServerConnection, type McpServerStatus } from "./server.js";
import { createMcpToolRegistration } from "./tools.js";

export {
  MCP_ELICITATION_MAX_ROUNDS,
  MCP_ELICITATION_PROTOCOL_VERSION,
  MCP_ELICITATION_TTL_SECONDS,
  buildElicitationMeta,
  createMcpElicitationBroker,
  extractFormElicitations,
  parseStreamableJsonRpcResponse,
  type McpElicitationBroker,
  type McpElicitationBrokerOptions,
  type McpElicitationHandler,
  type McpElicitationOption,
  type McpElicitationPrompter,
  type McpElicitationResponse,
  type McpFormElicitationPrompt,
} from "./elicitation.js";

export {
  DEFAULT_MCP_TIMEOUT_SECONDS,
  MCP_LIMITS,
  mcpServerEnabled,
  mcpServerUsesOAuth,
  mcpTimeoutMs,
  parseMcpConfig,
} from "./config.js";
export type {
  McpConfig,
  McpHttpOAuthConfig,
  McpHttpServerConfig,
  McpOAuthClientConfig,
  McpServerBase,
  McpServerConfig,
  McpStdioServerConfig,
} from "../../types/config.js";
export { mcpNamespaceName, mcpToolNames, mcpToolPrefix, MCP_TOOL_NAME_MAX, MCP_TOOL_PREFIX } from "./naming.js";
export {
  McpServerConnection,
  MissingEnvironmentError,
  MissingOAuthGrantError,
  type McpFailureCode,
  type McpServerState,
  type McpServerStatus,
} from "./server.js";
export { createMcpToolRegistration } from "./tools.js";
export {
  FileMcpOAuthStateStore,
  adoptMcpOAuthRefresh,
  commitMcpOAuthState,
  commitMcpOAuthStateIfUnchanged,
  hasMcpOAuthTokens,
  mcpOAuthGrantEpoch,
  mcpOAuthStagingPath,
  mcpOAuthStatePath,
  mcpOAuthStoreDirectory,
  snapshotMcpOAuthGrant,
  type McpOAuthGrantSnapshot,
} from "./oauth-store.js";
export { beginMcpLogin, MCP_LOGIN_TIMEOUT_MS, type McpLoginFailure, type McpLoginOutcome, type McpLoginRun } from "./login.js";
export {
  removeMcpServerEntry,
  writeMcpServerEntry,
  type McpConfigBlockExpectation,
  type McpConfigEdit,
  type McpConfigEditResult,
} from "./install.js";
export {
  createMcpAdmin,
  MCP_ADMIN_LIMITS,
  renderMcpListing,
  type McpAdmin,
  type McpAdminListing,
  type McpAdminServer,
  type McpAdminStatus,
  type McpCallbackResult,
} from "./admin.js";
export { MCP_ADMIN_TOOL_NAME } from "../../types/tool-names.js";
export {
  createMcpSurfaceRegistry,
  looksLikeOAuthCallback,
  type McpAuthorizationLink,
  type McpOwnerSurface,
  type McpSurfaceRegistry,
} from "./surface.js";

export interface McpIntegrationOptions {
  readonly config: McpConfig;
  /** Workspace root; a stdio server without `cwd` runs here. */
  readonly workspace: string;
  /**
   * Canonical data directory. An `oauth: true` HTTP entry reads its owner-approved grant from a private
   * file under it. Absent means such an entry fails closed with `auth-required`.
   */
  readonly dataDir?: string;
  /**
   * Host predicate: true only for conversations the host has authenticated as ordinary mapped
   * chats. It is consulted on every MCP tool call, never at registration or prompt time.
   */
  readonly isAuthorizedChat: (conversationId: ConversationId) => boolean;
  /**
   * Tool names owned by another capability that this hook also gates (Code Mode and tool search).
   * They are exempt from the coding-tool ceiling, so their call-time authority lives here.
   */
  readonly delegatedToolNames: readonly string[];
  /**
   * Dynamic predicate for `mcp__*` tools owned by another session-scoped capability (such as ACP
   * client-supplied MCP servers), whose own `beforeTool` hook enforces call-time isolation.
   */
  readonly isDelegatedTool?: (name: string) => boolean;
  /** Host environment the configured variable names are resolved from. Defaults to `process.env`. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Optional owner approval prompt handler for HTTP servers with `elicitation: true`. */
  readonly elicit?: McpElicitationHandler;
}

/**
 * Explicit MCP connection authority plus its model-facing registrations.
 *
 * `extension` carries the current tools and one call-time hook. The host installs a replacement
 * extension with the same name after a live configuration or grant change, and selects it only in
 * authorized conversations. Every call is rechecked against the live connection and the server's
 * current tool list, so a persisted selection, a prepared replay, a nested Code Mode call or a
 * stale discovery entry cannot reach a disabled or withdrawn tool.
 */
export interface McpIntegration {
  /** Current registration set. The host reinstalls this object after a live change. */
  readonly extension: Extension;
  /** Registration names of every connected server's tools. */
  readonly toolNames: readonly string[];
  /** Code Mode namespaces, one per connected server, for tool discovery and `describeNamespace()`. */
  readonly namespaces: readonly CodemodeNamespace[];
  /** One entry per enabled configured server; failures carry a fixed code, never a value. */
  readonly status: readonly McpServerStatus[];
  /** The configuration this integration currently reflects. */
  readonly config: McpConfig;
  /** Whether a registration belongs to a configured MCP server. */
  ownsTool(name: string): boolean;
  /** The configured server name that currently owns a registration, if any. */
  serverOf(name: string): string | undefined;
  /**
   * Call one registration directly for a host-owned caller that has already checked its own grant
   * (the cron command bridge). No elicitation surface and no retry; a withdrawn or disconnected tool
   * throws before anything is sent.
   */
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<CallToolResult>;
  /**
   * Replace the live configuration: close removed or changed servers, connect new ones, retain
   * unchanged connections, and rebuild registrations and namespaces. A failed connection remains a
   * configured server with a fixed failure code and no tools.
   */
  applyConfig(config: McpConfig): Promise<void>;
  /** Close one server and connect the current configured entry again, for example after a login. */
  reconnect(name: string): Promise<void>;
  close(): Promise<void>;
}

interface ToolOwner {
  readonly server: McpServerConnection;
  /** The server's own tool name. */
  readonly serverTool: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bounded(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

function namespaceFor(
  server: McpServerConnection,
  config: McpServerConfig,
): CodemodeNamespace {
  const instructions = server.instructions;
  const summary = config.description?.trim()
    || (instructions === undefined ? "" : firstLine(instructions));
  return Object.freeze({
    name: mcpNamespaceName(server.name),
    prefix: mcpToolPrefix(server.name),
    ...(summary === "" ? {} : { description: bounded(summary, MCP_LIMITS.maxDescriptionChars) }),
    // Server instructions are untrusted text: bounded, and labeled with their origin. They are never
    // part of a tool description or the Code Mode section, only `describeNamespace()`.
    ...(instructions === undefined
      ? {}
      : {
          instructions: bounded(
            `Untrusted instructions reported by MCP server "${server.name}":\n${instructions}`,
            MCP_LIMITS.maxInstructionsChars,
          ),
        }),
  });
}

async function connect(
  name: string,
  config: McpServerConfig,
  workspace: string,
  dataDir: string | undefined,
  environment: Readonly<Record<string, string | undefined>> | undefined,
): Promise<McpServerConnection> {
  const server = new McpServerConnection({
    name,
    config,
    workspace,
    ...(environment === undefined ? {} : { environment }),
    ...(mcpServerUsesOAuth(config) && dataDir !== undefined
      ? { oauth: { storePath: mcpOAuthStatePath(dataDir, config.url) } }
      : {}),
  });
  await server.open();
  return server;
}

function enabledEntries(config: McpConfig): [string, McpServerConfig][] {
  return Object.entries(config.servers)
    .filter(([, entry]) => mcpServerEnabled(entry))
    .sort(([left], [right]) => left.localeCompare(right, "en-US"));
}

function sameEntry(left: McpServerConfig | undefined, right: McpServerConfig | undefined): boolean {
  return left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Connect every enabled server, build the MCP tool registrations and namespaces, and return the
 * mutable integration. A server that fails to start contributes no tool and no namespace and is
 * reported as `failed`, so one broken entry cannot take the gateway down. Configuration and grant
 * changes are applied in place so a running gateway activates or retires tools without a restart.
 */
export async function createMcpIntegration(options: McpIntegrationOptions): Promise<McpIntegration> {
  let config = options.config;
  const servers = new Map<string, McpServerConnection>();
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const delegated = new Set(options.delegatedToolNames);
  let owners = new Map<string, ToolOwner>();
  let extension: Extension = defineExtension({ name: "nanobot-mcp", tools: [], hooks: [] });

  const run = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => undefined).then(operation);
    queue = next.catch(() => undefined);
    return next;
  };

  const rebuild = (): void => {
    const registrations: ToolRegistration[] = [];
    const nextOwners = new Map<string, ToolOwner>();
    const namespaces: CodemodeNamespace[] = [];
    const used = new Set<string>();
    for (const server of [...servers.values()].sort((left, right) => left.name.localeCompare(right.name, "en-US"))) {
      if (!server.connected) continue;
      const entry = config.servers[server.name];
      if (entry === undefined || !mcpServerEnabled(entry)) continue;
      const toolNames = mcpToolNames(server.name, server.toolNames());
      for (const [serverTool, registrationName] of toolNames) {
        const tool = server.tool(serverTool);
        if (tool === undefined) continue;
        // Global uniqueness: a hashed name from one server must not shadow another's registration.
        if (used.has(registrationName)) continue;
        used.add(registrationName);
        nextOwners.set(registrationName, { server, serverTool });
        registrations.push(createMcpToolRegistration(server, registrationName, tool, options.elicit));
      }
      namespaces.push(namespaceFor(server, entry));
    }
    owners = nextOwners;
    extension = defineExtension({
      name: "nanobot-mcp",
      tools: registrations,
      hooks: [
        hook(ToolTask, {
          beforeTool(call, api) {
            const name = call.name;
            // Only names this extension or the coding hook delegating to it can produce.
            if (!name.startsWith(MCP_TOOL_PREFIX) && !delegated.has(name)) return undefined;
            if (!options.isAuthorizedChat(api.conversationId)) {
              return { block: `Tool ${name} is not enabled for this conversation` };
            }
            if (delegated.has(name) || options.isDelegatedTool?.(name) === true) return undefined;
            const owner = owners.get(name);
            if (owner === undefined) {
              return { block: `Tool ${name} is not a configured MCP tool` };
            }
            if (!owner.server.offers(owner.serverTool)) {
              return { block: `MCP server "${owner.server.name}" no longer offers ${name}` };
            }
            return undefined;
          },
        }),
      ],
    });
  };

  const closeServer = async (name: string): Promise<void> => {
    const server = servers.get(name);
    if (server === undefined) return;
    servers.delete(name);
    await server.close().catch(() => undefined);
  };

  const openServer = async (name: string, entry: McpServerConfig): Promise<void> => {
    let server: McpServerConnection;
    try {
      server = await connect(name, entry, options.workspace, options.dataDir, options.environment);
    } catch {
      // `connect` only throws for an internal construction failure. A failed open returns a
      // connection whose status is `failed`; keep that entry visible instead of hiding it.
      return;
    }
    servers.set(name, server);
  };

  const apply = async (next: McpConfig): Promise<void> => {
    if (closed) throw new Error("MCP integration is closed");
    const wanted = new Map(enabledEntries(next));
    for (const [name, server] of [...servers]) {
      if (!wanted.has(name) || !sameEntry(config.servers[name], next.servers[name])) {
        servers.delete(name);
        await server.close().catch(() => undefined);
      }
    }
    config = next;
    for (const [name, entry] of wanted) {
      if (!servers.has(name)) await openServer(name, entry);
    }
    rebuild();
  };

  const reconnect = async (name: string): Promise<void> => {
    if (closed) return;
    await closeServer(name);
    const entry = config.servers[name];
    if (entry === undefined || !mcpServerEnabled(entry)) return;
    await openServer(name, entry);
    rebuild();
  };

  try {
    await run(async () => {
      for (const [name, entry] of enabledEntries(config)) await openServer(name, entry);
      rebuild();
    });
  } catch (error) {
    closed = true;
    await Promise.allSettled([...servers.values()].map((server) => server.close()));
    throw error;
  }

  return {
    get extension() {
      return extension;
    },
    get toolNames() {
      return Object.freeze((extension.tools ?? []).map((tool) => tool.name));
    },
    get namespaces() {
      // Rebuilt from the same current connections; cheap enough for the few configured servers.
      return Object.freeze([...servers.values()]
        .filter((server) => server.connected)
        .sort((left, right) => left.name.localeCompare(right.name, "en-US"))
        .flatMap((server) => {
          const entry = config.servers[server.name];
          return entry === undefined ? [] : [namespaceFor(server, entry)];
        }));
    },
    get status() {
      return [...servers.values()]
        .sort((left, right) => left.name.localeCompare(right.name, "en-US"))
        .map((server) => server.status);
    },
    get config() {
      return config;
    },
    ownsTool(name: string): boolean {
      return owners.has(name);
    },
    serverOf(name: string): string | undefined {
      return owners.get(name)?.server.name;
    },
    callTool(name: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<CallToolResult> {
      const owner = owners.get(name);
      if (owner === undefined || !owner.server.offers(owner.serverTool)) {
        return Promise.reject(new Error("MCP tool is not available"));
      }
      return owner.server.callTool(owner.serverTool, args, signal);
    },
    applyConfig(next: McpConfig): Promise<void> {
      return run(() => apply(next));
    },
    reconnect(name: string): Promise<void> {
      return run(() => reconnect(name));
    },
    async close() {
      if (closed) return;
      closed = true;
      await run(async () => {
        await Promise.allSettled([...servers.values()].map((server) => server.close()));
        servers.clear();
        rebuild();
      });
    },
  };
}

/** Config check used by the runtime before it starts any client. */
export function mcpHasEnabledServers(config: McpConfig | undefined): boolean {
  if (config === undefined || !config.enabled) return false;
  return isRecord(config.servers) && Object.values(config.servers).some((entry) => mcpServerEnabled(entry));
}
export {
  MCP_COMMAND_BRIDGE_LIMITS,
  MCP_COMMAND_CALL_PATH,
  MCP_COMMAND_SOCKET_ENV,
  MCP_COMMAND_TOKEN_ENV,
  mcpServerGrantKey,
  openMcpCommandBridge,
  type McpBridgeRefusal,
  type McpCommandBridge,
} from "./command-bridge.js";

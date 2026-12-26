import type { McpHttpServerConfig, McpServerConfig } from "../../types/config.js";
import {
  McpClient,
  McpTimeoutError,
  StdioTransport,
  StreamableHttpTransport,
  type AuthProvider,
  type CallToolResult,
  type McpFetch,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import { McpOAuthProvider, adaptOAuthProvider } from "@earendil-works/pi-mcp/oauth";
import { mcpServerUsesOAuth, mcpTimeoutMs } from "./config.js";

import {
  MCP_ELICITATION_MAX_ROUNDS,
  MCP_ELICITATION_PROTOCOL_VERSION,
  buildElicitationMeta,
  extractFormElicitations,
  parseStreamableJsonRpcResponse,
  type McpElicitationPrompter,
  type McpElicitationResponse,
} from "./elicitation.js";
import { FileMcpOAuthStateStore } from "./oauth-store.js";

/**
 * One configured MCP server: connect, list tools, call a tool, close.
 *
 * The native `@earendil-works/pi-mcp` client and transports own framing, initialization, request
 * correlation, cancellation and the stdio shutdown sequence (close stdin, then SIGTERM, then
 * SIGKILL to the server's whole process group). This module adds only the host policy the gateway
 * needs: a minimal child environment, a sanitized failure value, availability at call time, and no
 * retry of a tool call.
 */
export type McpServerState = "connected" | "failed" | "closed";

/** Why a configured server is unusable. Fixed text only: no transport body, stderr or header value. */
export type McpFailureCode =
  | "start-failed"
  | "start-timeout"
  | "missing-environment"
  | "auth-required"
  | "connection-closed"
  | "closed";

export interface McpServerStatus {
  readonly name: string;
  readonly state: McpServerState;
  readonly tools: number;
  readonly failure?: McpFailureCode;
}

export interface McpServerConnectionOptions {
  readonly name: string;
  readonly config: McpServerConfig;
  /** Workspace root; a stdio server's cwd was already resolved and confined to it. */
  readonly workspace: string;
  /** Host environment the configured variable names are resolved from. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /**
   * Required exactly when the entry sets `oauth: true`: where this server's grant lives, plus the
   * redirect URI presented if an authorization attempt happens on this connection. The gateway never
   * runs an authorization flow itself; an absent or unusable grant fails the connection closed.
   */
  readonly oauth?: {
    readonly storePath: string;
    readonly redirectUrl?: string;
  };
}

/** The child environment never inherits the host's: only PATH (to find the command) and configured names. */
function childEnvironment(
  config: Extract<McpServerConfig, { command: string }>,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const child: Record<string, string> = { PATH: environment.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
  for (const [name, source] of Object.entries(config.env ?? {})) {
    const value = environment[source];
    if (value === undefined) throw new MissingEnvironmentError(source);
    child[name] = value;
  }
  return child;
}

export function headerValues(
  config: Extract<McpServerConfig, { url: string }>,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, source] of Object.entries(config.headers ?? {})) {
    const value = environment[source];
    if (value === undefined) throw new MissingEnvironmentError(source);
    headers[name] = value;
  }
  return headers;
}

export interface ResolvedOAuthClient {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scope?: string;
  readonly callbackPort?: number;
}

/**
 * Resolve configured pre-registered OAuth client credentials from the host environment.
 * Throws `MissingEnvironmentError` (carrying only the variable name) if a required variable is absent or blank.
 */
export function resolveOAuthClient(
  config: McpHttpServerConfig,
  environment: Readonly<Record<string, string | undefined>>,
): ResolvedOAuthClient {
  if (typeof config.oauth !== "object" || config.oauth === null) return {};
  const clientId = environment[config.oauth.clientIdEnv]?.trim();
  if (clientId === undefined || clientId === "") {
    throw new MissingEnvironmentError(config.oauth.clientIdEnv);
  }
  let clientSecret: string | undefined;
  if (config.oauth.clientSecretEnv !== undefined) {
    clientSecret = environment[config.oauth.clientSecretEnv]?.trim();
    if (clientSecret === undefined || clientSecret === "") {
      throw new MissingEnvironmentError(config.oauth.clientSecretEnv);
    }
  }
  return {
    clientId,
    ...(clientSecret === undefined ? {} : { clientSecret }),
    ...(config.oauth.scopes === undefined ? {} : { scope: config.oauth.scopes.join(" ") }),
    ...(config.oauth.callbackPort === undefined ? {} : { callbackPort: config.oauth.callbackPort }),
  };
}

/** A configured variable the host environment does not define. Carries the name, never a value. */
export class MissingEnvironmentError extends Error {
  constructor(readonly variable: string) {
    super(`Environment variable ${variable} is not set`);
    this.name = "MissingEnvironmentError";
  }
}

/**
 * This entry uses OAuth and has no usable stored grant. The connection fails closed instead of
 * starting a browser flow: authorization is an explicit owner action, never a side effect of a
 * gateway open or a tool call. It carries no URL, state or token.
 */
export class MissingOAuthGrantError extends Error {
  constructor() {
    super("MCP server has no stored OAuth grant");
    this.name = "MissingOAuthGrantError";
  }
}

/** Refuse redirects so a configured Authorization header cannot be forwarded to another origin. */
export const guardedFetch: McpFetch = (input, init) => fetch(input, { ...init, redirect: "error" });

function classifyStart(error: unknown): McpFailureCode {
  if (error instanceof McpTimeoutError) return "start-timeout";
  // A configured variable the host environment does not define. Only the name is configured text.
  if (error instanceof MissingEnvironmentError) return "missing-environment";
  // No stored grant, or a grant the server rejected: only an owner-approved login can change that.
  if (error instanceof MissingOAuthGrantError) return "auth-required";
  if (error instanceof Error && error.name === "McpOAuthAuthorizationRequiredError") return "auth-required";
  return "start-failed";
}

export class McpServerConnection {
  readonly name: string;
  readonly oauth: McpServerConnectionOptions["oauth"];
  readonly #config: McpServerConfig;
  readonly #workspace: string;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #timeoutMs: number;
  readonly #shutdown = new AbortController();
  #client: McpClient | undefined;
  #authProvider: AuthProvider | undefined;
  /** Memoized so `close()` (and a close during `open()`) awaits the native transport teardown. */
  #closeClient: (() => Promise<void>) | undefined;
  /** The setup currently awaiting its transport, so `close()` can wait for it to finish. */
  #opening: Promise<void> | undefined;
  /** Tools the server last reported, by the server's own tool name. */
  #tools = new Map<string, McpTool>();
  /**
   * Per-tool elicitation gate: while one call is resolving an `input_required` challenge and
   * replaying the owner's response to the server, concurrent calls to the same tool wait and
   * then re-check the server fresh so server-persisted grants (such as `ALLOW_TOOL_ALWAYS`)
   * apply without prompting on stale pre-approval challenges.
   */
  readonly #elicitationGates = new Map<string, Promise<void>>();
  #modelInstructions: string | undefined;
  #state: McpServerState = "failed";
  #failure: McpFailureCode | undefined = "start-failed";

  constructor(options: McpServerConnectionOptions) {
    this.name = options.name;
    this.oauth = options.oauth;
    this.#config = options.config;
    this.#workspace = options.workspace;
    this.#environment = options.environment ?? process.env;
    this.#timeoutMs = mcpTimeoutMs(options.config);
  }

  get status(): McpServerStatus {
    return {
      name: this.name,
      state: this.#state,
      tools: this.#tools.size,
      ...(this.#failure === undefined ? {} : { failure: this.#failure }),
    };
  }

  get connected(): boolean {
    return this.#state === "connected" && this.#client !== undefined;
  }

  /** Server instructions from initialization, trimmed and unlabeled; the integration bounds and labels them. */
  get instructions(): string | undefined {
    return this.#modelInstructions;
  }

  /** The server's own tool names, sorted. */
  toolNames(): string[] {
    return [...this.#tools.keys()].sort((left, right) => left.localeCompare(right, "en-US"));
  }

  /** One tool as the server last listed it, or undefined once it withdrew the tool. */
  tool(name: string): McpTool | undefined {
    return this.connected ? this.#tools.get(name) : undefined;
  }

  offers(tool: string): boolean {
    return this.connected && this.#tools.has(tool);
  }

  #createTransport() {
    const config = this.#config;
    if ("command" in config) {
      return new StdioTransport({
        command: config.command,
        ...(config.args === undefined ? {} : { args: config.args }),
        cwd: config.cwd ?? this.#workspace,
        env: childEnvironment(config, this.#environment),
        inheritEnv: false,
        stderr: "pipe",
      });
    }
    return new StreamableHttpTransport({
      url: config.url,
      headers: headerValues(config, this.#environment),
      ...(this.#authProvider === undefined ? {} : { authProvider: this.#authProvider }),
      fetch: guardedFetch,
    });
  }

  /**
   * Build the bearer-token provider for an OAuth-enabled entry. An absent grant fails closed here,
   * before any request: the transport would otherwise start a dynamic registration and an
   * authorization redirect that nobody asked for. With a stored grant, the native provider refreshes
   * on a 401; if the server then requires a fresh authorization, `auth-required` is reported instead
   * of opening anything.
   */
  async #prepareOAuth(): Promise<void> {
    const config = this.#config;
    if (!mcpServerUsesOAuth(config)) return;
    const oauthClient = resolveOAuthClient(config, this.#environment);
    if (this.oauth === undefined) {
      throw new MissingOAuthGrantError();
    }
    const defaultRedirect = oauthClient.callbackPort === undefined
      ? "http://127.0.0.1/oauth-callback"
      : `http://127.0.0.1:${oauthClient.callbackPort}/callback`;
    const provider = new McpOAuthProvider({
      serverUrl: config.url,
      redirectUrl: this.oauth.redirectUrl ?? defaultRedirect,
      clientMetadata: {
        client_name: "pedellus",
        ...(oauthClient.scope === undefined ? {} : { scope: oauthClient.scope }),
      },
      ...(oauthClient.clientId === undefined ? {} : { clientId: oauthClient.clientId }),
      ...(oauthClient.clientSecret === undefined ? {} : { clientSecret: oauthClient.clientSecret }),
      store: new FileMcpOAuthStateStore(this.oauth.storePath, config.url),
      onRedirect() {
        // A connect-time authorization attempt is never interactive.
        throw new MissingOAuthGrantError();
      },
    });
    let tokens;
    try {
      tokens = await provider.tokens();
    } catch {
      // A malformed or unreadable grant is not usable; the owner re-runs the login to replace it.
      throw new MissingOAuthGrantError();
    }
    if (tokens === undefined) throw new MissingOAuthGrantError();
    this.#authProvider = adaptOAuthProvider(provider);
  }

  /**
   * Connect and list tools. A failure leaves the connection `failed` with a sanitized code and no
   * client; it never throws a transport message through, so startup diagnostics carry no values.
   *
   * A close can land at any point, including during the awaited OAuth preparation; `close()` aborts and
   * then waits for this setup, and the setup rechecks the abort after every await so it never connects a
   * client the connection already reported closed.
   */
  open(): Promise<void> {
    if (this.#shutdown.signal.aborted) {
      return Promise.reject(new Error(`MCP server "${this.name}" was closed before it started`));
    }
    if (this.#opening !== undefined) {
      return Promise.reject(new Error(`MCP server "${this.name}" is already being opened`));
    }
    let opening: Promise<void>;
    opening = this.#connect().finally(() => {
      if (this.#opening === opening) this.#opening = undefined;
    });
    this.#opening = opening;
    return opening;
  }

  async #connect(): Promise<void> {
    let client: McpClient | undefined;
    let closing: Promise<void> | undefined;
    const closeClient = (): Promise<void> => {
      closing ??= client!.close().catch(() => undefined);
      return closing;
    };
    try {
      client = new McpClient({ name: "nanobot", version: "0.0.0", requestTimeoutMs: this.#timeoutMs });
      // Register the teardown before the awaited OAuth preparation: an abort during preparation must
      // close this client (so the connection owns no orphan) and must be visible to the recheck below,
      // since an abort that already fired never runs a listener added afterwards.
      this.#closeClient = closeClient;
      this.#shutdown.signal.addEventListener("abort", () => { void closeClient(); }, { once: true });
      if (this.#shutdown.signal.aborted) throw new Error("closed before it started");
      await this.#prepareOAuth();
      // Never start a connection after close(): the abort listener above already closed this client and
      // `connect` would fail on it anyway; refusing here keeps the reported state and effect the same.
      if (this.#shutdown.signal.aborted) throw new Error("closed during setup");
      const transport = this.#createTransport();
      await client.connect(transport);
      client.onNotification("notifications/tools/list_changed", () => { void this.#refreshTools(client!); });
      // A dropped connection makes every tool of this server unreachable until the gateway reopens.
      client.onClose(() => {
        if (this.#client !== client || this.#shutdown.signal.aborted) return;
        this.#client = undefined;
        this.#tools.clear();
        this.#state = "failed";
        this.#failure = "connection-closed";
      });
      const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
      if (client.connectionState !== "connected" || this.#shutdown.signal.aborted) {
        throw new Error("MCP connection closed during setup");
      }
      this.#client = client;
      this.#tools = new Map(tools.map((tool) => [tool.name, tool]));
      const instructions = client.instructions?.trim();
      this.#modelInstructions = instructions === undefined || instructions === "" ? undefined : instructions;
      this.#state = "connected";
      this.#failure = undefined;
    } catch (error) {
      this.#client = undefined;
      this.#tools = new Map();
      this.#modelInstructions = undefined;
      this.#state = this.#shutdown.signal.aborted ? "closed" : "failed";
      this.#failure = this.#state === "closed" ? "closed" : classifyStart(error);
      if (client !== undefined) await closeClient();
    }
  }

  /** A server that announced a changed tool list: withdrawn tools become unreachable from now on. */
  async #refreshTools(client: McpClient): Promise<void> {
    if (this.#client !== client || !this.connected) return;
    try {
      this.#tools = new Map((await client.listTools()).map((tool) => [tool.name, tool]));
    } catch {
      // The connection is already unusable; keep the last known set, and calls fail on their own.
    }
  }

  /**
   * Call one tool once. `signal` cancels the wait; it never causes a retry, because a dropped
   * response may mean the server already performed the call.
   *
   * When the HTTP entry enables stateless 2026-07-28 form elicitation (`elicitation: true`),
   * `tools/call` carries the 2026-07-28 request metadata headers and `_meta` capability envelope;
   * an `input_required` response pauses for owner approval via `elicit` and replays with
   * `requestState` and `inputResponses`.
   */
  async callTool(
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    elicit?: McpElicitationPrompter,
  ): Promise<CallToolResult> {
    const client = this.#client;
    if (this.#state !== "connected" || client === undefined) {
      throw new Error(`MCP server "${this.name}" is not connected`);
    }
    if (!this.#tools.has(tool)) {
      throw new Error(`MCP tool "${tool}" is no longer offered by server "${this.name}"`);
    }
    if ("url" in this.#config && this.#config.elicitation === true) {
      return this.#callToolWithElicitation(this.#config, tool, args, signal, elicit);
    }
    return client.callTool(tool, args, {
      timeoutMs: this.#timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async #postStatelessRpc(
    config: McpHttpServerConfig,
    method: string,
    toolName: string,
    params: Record<string, unknown>,
    requestId: number,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    const baseHeaders = headerValues(config, this.#environment);
    const serverUrl = new URL(config.url);
    const body = JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params });
    const onUnauthorized = this.#authProvider?.onUnauthorized?.bind(this.#authProvider);
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted || this.#shutdown.signal.aborted) {
        throw new Error(`MCP tool "${toolName}" call aborted`);
      }
      const token = await this.#authProvider?.token();
      const headers = new Headers(baseHeaders);
      headers.set("Content-Type", "application/json");
      headers.set("Accept", "application/json, text/event-stream");
      headers.set("MCP-Protocol-Version", MCP_ELICITATION_PROTOCOL_VERSION);
      headers.set("Mcp-Method", method);
      headers.set("Mcp-Name", toolName);
      if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
      const signals: AbortSignal[] = [this.#shutdown.signal, AbortSignal.timeout(this.#timeoutMs)];
      if (signal !== undefined) signals.push(signal);
      const response = await guardedFetch(config.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.any(signals),
      });
      const isInsufficientScope = response.status === 403
        && /(?:^|[\s,])error="?insufficient_scope"?/i.test(response.headers.get("www-authenticate") ?? "");
      if (attempt === 0 && onUnauthorized !== undefined && (response.status === 401 || isInsufficientScope)) {
        try {
          await onUnauthorized({ response, serverUrl, fetch: guardedFetch, ...(token === undefined ? {} : { token }) });
        } finally {
          await response.body?.cancel().catch(() => undefined);
        }
        continue;
      }
      if (!response.ok) {
        const text = (await response.text().catch(() => "")).trim().slice(0, 500);
        throw new Error(`MCP HTTP request failed with status ${response.status}${text ? `: ${text}` : ""}`);
      }
      return parseStreamableJsonRpcResponse(response, requestId);
    }
  }

  #waitForGate(gate: Promise<void>, tool: string, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.#shutdown.signal.aborted || signal?.aborted) {
        reject(new Error(`MCP tool "${tool}" call aborted`));
        return;
      }
      let done = false;
      const finish = (aborted: boolean): void => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        this.#shutdown.signal.removeEventListener("abort", onAbort);
        if (aborted) reject(new Error(`MCP tool "${tool}" call aborted`));
        else resolve();
      };
      const onAbort = (): void => finish(true);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#shutdown.signal.addEventListener("abort", onAbort, { once: true });
      void gate.then(() => finish(false));
    });
  }

  async #acquireElicitationGate(
    tool: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly release: () => void; readonly waited: boolean }> {
    const previous = this.#elicitationGates.get(tool);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const chain = (previous ?? Promise.resolve()).then(() => mine);
    this.#elicitationGates.set(tool, chain);
    let released = false;
    const cleanup = (): void => {
      if (released) return;
      released = true;
      release();
      if (this.#elicitationGates.get(tool) === chain) {
        this.#elicitationGates.delete(tool);
      }
    };
    if (previous !== undefined) {
      try {
        await this.#waitForGate(previous, tool, signal);
      } catch (error) {
        cleanup();
        throw error;
      }
    }
    return { release: cleanup, waited: previous !== undefined };
  }

  async #callToolWithElicitation(
    config: McpHttpServerConfig,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    elicit: McpElicitationPrompter | undefined,
  ): Promise<CallToolResult> {
    const meta = buildElicitationMeta();
    const initialParams = (): Record<string, unknown> => ({
      name: tool,
      arguments: args,
      _meta: meta,
    });
    const activeGate = this.#elicitationGates.get(tool);
    if (activeGate !== undefined) {
      await this.#waitForGate(activeGate, tool, signal);
    }
    let requestId = 1;
    let params = initialParams();
    const accumulatedResponses: Record<string, McpElicitationResponse> = {};
    let releaseGate: (() => void) | undefined;
    let elicitationRound = 0;
    try {
      for (;;) {
        const rpc = await this.#postStatelessRpc(config, "tools/call", tool, params, requestId, signal);
        if (rpc.error !== undefined && typeof rpc.error === "object" && rpc.error !== null) {
          const message = typeof (rpc.error as { message?: unknown }).message === "string"
            ? (rpc.error as { message: string }).message
            : "MCP tool call failed";
          throw new Error(message);
        }
        const result = rpc.result;
        const elicited = elicitationRound < MCP_ELICITATION_MAX_ROUNDS
          ? extractFormElicitations(result, this.name, tool)
          : undefined;
        if (elicited === undefined) {
          const obj = (result !== null && typeof result === "object" && !Array.isArray(result))
            ? result as Record<string, unknown>
            : {};
          return {
            content: Array.isArray(obj.content) ? obj.content : [],
            ...(obj.structuredContent === undefined ? {} : { structuredContent: obj.structuredContent }),
            ...(obj.isError === true ? { isError: true } : {}),
          } as CallToolResult;
        }
        if (releaseGate === undefined) {
          const gate = await this.#acquireElicitationGate(tool, signal);
          releaseGate = gate.release;
          if (gate.waited) {
            // Another call to this tool completed an elicitation + replay while we waited.
            // Re-issue a fresh tools/call (input_required never executes the tool) so any
            // server-persisted approval applies without prompting on a stale challenge.
            requestId += 1;
            params = initialParams();
            continue;
          }
        }
        elicitationRound += 1;
        for (const prompt of elicited.prompts) {
          accumulatedResponses[prompt.requestKey] = elicit === undefined
            ? { action: "cancel" }
            : await elicit(prompt, signal);
        }
        requestId += 1;
        params = {
          name: tool,
          arguments: args,
          ...(elicited.requestState === undefined ? {} : { requestState: elicited.requestState }),
          inputResponses: { ...accumulatedResponses },
          _meta: meta,
        };
      }
    } finally {
      releaseGate?.();
    }
  }

  /**
   * Stop new calls and close the client; the native transport tears down the server's process group.
   *
   * A setup still in progress is aborted and awaited, so a caller that awaits `close()` knows nothing of
   * this connection is left running or about to connect.
   */
  async close(): Promise<void> {
    if (this.#state !== "closed") {
      this.#state = "closed";
      this.#failure = undefined;
      this.#tools.clear();
      this.#client = undefined;
      this.#authProvider = undefined;
    }
    this.#shutdown.abort();
    await this.#opening?.catch(() => undefined);
    await this.#closeClient?.();
  }
}

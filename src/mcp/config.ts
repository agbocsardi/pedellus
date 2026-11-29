import { resolve } from "node:path";
import { isPathWithin } from "../execution/policy.js";

/**
 * Explicit MCP server configuration.
 *
 * This is a separate connection authority from `toolAllowlist`. Naming a server here only allows the
 * gateway to connect it; MCP tools still reach the model only inside authenticated mapped chat
 * conversations. `enabled` is the config-level switch: absent or false installs nothing.
 *
 * Secrets are referenced by environment variable name (`env` values, `headers` values), never by
 * value, matching `credentials` and `telegram.tokenEnv`. Values are resolved from the host
 * environment at connect time and never appear in diagnostics or documentation examples.
 */
export interface McpServerBase {
  /** Keep the entry without connecting it. Default true. */
  readonly enabled?: boolean;
  /** One line describing what the server offers; used as the Code Mode namespace summary. */
  readonly description?: string;
  /** Per-request timeout in seconds. Default 60. */
  readonly timeoutSeconds?: number;
}

/** A local server launched as one executable with its own argument vector (never a shell string). */
export interface McpStdioServerConfig extends McpServerBase {
  readonly command: string;
  readonly args?: readonly string[];
  /** Working directory; absolute or relative to the workspace, and confined to it. */
  readonly cwd?: string;
  /** Child environment: variable name -> host environment variable name that supplies its value. */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Pre-registered OAuth 2.0 client configuration for a Streamable HTTP MCP server whose provider
 * does not support dynamic client registration (for example Google Workspace MCP servers).
 *
 * Credentials are referenced by host environment variable name, never raw values.
 */
export interface McpOAuthClientConfig {
  /** Host environment variable name supplying the OAuth `client_id`. */
  readonly clientIdEnv: string;
  /** Optional host environment variable name supplying the OAuth `client_secret`. */
  readonly clientSecretEnv?: string;
  /** Optional explicit OAuth scopes (space-joined in authorization requests). */
  readonly scopes?: readonly string[];
  /** Optional fixed loopback port on `127.0.0.1` for `/callback` (1–65535). Default: ephemeral port. */
  readonly callbackPort?: number;
}

export type McpHttpOAuthConfig = boolean | McpOAuthClientConfig;

/** A remote Streamable HTTP server. Legacy HTTP+SSE is not supported. */
export interface McpHttpServerConfig extends McpServerBase {
  /** `https:` URL, or `http:` on a loopback host. */
  readonly url: string;
  /** Request headers: header name -> host environment variable name that supplies its value. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Use an OAuth bearer token from this runtime's private MCP token store instead of a configured
   * `Authorization` header. The token is obtained by an owner-approved browser login; the gateway
   * only reads it, and never prints it, at connect time. `true` uses dynamic client registration;
   * an object configures a pre-registered client via host environment variable names. `false` or
   * absent requires a static header or an unauthenticated server.
   */
  readonly oauth?: McpHttpOAuthConfig;
  /**
   * Enable stateless MCP 2026-07-28 form elicitation (MRTR) on `tools/call` for servers such as
   * Google Workspace `/mcp/v1` endpoints. Approval prompts are rendered via the chat's owner
   * question surface and replayed with `requestState` and `inputResponses`.
   */
  readonly elicitation?: boolean;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpConfig {
  /** Config-level opt-in. False installs no MCP client, no MCP tools and no product Code Mode. */
  readonly enabled: boolean;
  readonly servers: Readonly<Record<string, McpServerConfig>>;
}

/** Bounds that keep untrusted server metadata from reaching a prompt or a schema unbounded. */
export const MCP_LIMITS = Object.freeze({
  maxDescriptionChars: 200,
  maxInstructionsChars: 2_000,
  maxToolDescriptionChars: 2_000,
  maxSchemaBytes: 16 * 1024,
  maxArgs: 128,
  argMaxChars: 8 * 1024,
  defaultTimeoutSeconds: 60,
  maxTimeoutSeconds: 600,
});

export const DEFAULT_MCP_TIMEOUT_SECONDS = MCP_LIMITS.defaultTimeoutSeconds;

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SERVER_KEYS = new Set([
  "enabled",
  "description",
  "timeoutSeconds",
  "command",
  "args",
  "cwd",
  "env",
  "url",
  "headers",
  "oauth",
  "elicitation",
]);
const REJECTED_KEYS: Readonly<Record<string, string>> = Object.freeze({
  sse: 'MCP legacy SSE is not supported; use the server\'s Streamable HTTP endpoint (often "/mcp")',
  type: 'MCP entries select stdio with "command" or Streamable HTTP with "url"; "type" is not accepted',
  auth: "MCP provider sign-in is not supported; set \"oauth\": true or supply an Authorization header through an environment variable",
  exposure: "MCP tool exposure is not configurable; MCP tools are always discovered",
  toolExposure: "MCP tool exposure is not configurable; MCP tools are always discovered",
});

function object(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(`${name} must be a plain object`);
  return Object.fromEntries(Object.entries(value));
}

function nonempty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${name} must not contain control characters`);
  return value;
}

function boundedText(value: unknown, name: string, maxChars: number): string {
  const text = nonempty(value, name).trim();
  if (text.length > maxChars) throw new Error(`${name} must be at most ${maxChars} characters`);
  return text;
}

function environmentName(value: unknown, name: string): string {
  const text = nonempty(value, name);
  if (!ENVIRONMENT_NAME.test(text)) throw new Error(`${name} must name an environment variable`);
  return text;
}

function timeoutSeconds(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MCP_LIMITS.maxTimeoutSeconds) {
    throw new Error(`${name} must be an integer number of seconds from 1 to ${MCP_LIMITS.maxTimeoutSeconds}`);
  }
  return value;
}

function stringList(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
  if (value.length > MCP_LIMITS.maxArgs) throw new Error(`${name} must contain at most ${MCP_LIMITS.maxArgs} entries`);
  return value.map((entry, index) => {
    // Arguments pass verbatim to one executable; an empty argument is legitimate (`--root=`+"").
    if (typeof entry !== "string") throw new Error(`${name}[${index}] must be a string`);
    if (/[\u0000\u000a\u000d]/.test(entry)) throw new Error(`${name}[${index}] must not contain NUL or line breaks`);
    if (entry.length > MCP_LIMITS.argMaxChars) throw new Error(`${name}[${index}] is too long`);
    return entry;
  });
}

function environmentMap(value: unknown, name: string): Readonly<Record<string, string>> {
  const raw = object(value, name);
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, entry] of Object.entries(raw)) {
    if (!ENVIRONMENT_NAME.test(key)) throw new Error(`${name} key "${key}" must be an environment variable name`);
    result[key] = environmentName(entry, `${name}.${key}`);
  }
  return Object.freeze(result);
}

function headerMap(value: unknown, name: string): Readonly<Record<string, string>> {
  const raw = object(value, name);
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, entry] of Object.entries(raw)) {
    if (!HEADER_NAME.test(key)) throw new Error(`${name} key "${key}" must be an HTTP header name`);
    result[key] = environmentName(entry, `${name}.${key}`);
  }
  return Object.freeze(result);
}

const OAUTH_KEYS = new Set([
  "clientIdEnv",
  "clientSecretEnv",
  "scopes",
  "callbackPort",
]);
const REJECTED_OAUTH_KEYS: Readonly<Record<string, string>> = Object.freeze({
  clientId: 'oauth client credentials must reference host environment variable names via "clientIdEnv", never raw values',
  clientSecret: 'oauth client credentials must reference host environment variable names via "clientSecretEnv", never raw values',
  client_id: 'oauth client credentials must reference host environment variable names via "clientIdEnv", never raw values',
  client_secret: 'oauth client credentials must reference host environment variable names via "clientSecretEnv", never raw values',
});
const MAX_OAUTH_SCOPES = 64;
const MAX_OAUTH_SCOPE_CHARS = 256;

function oauthScopes(value: unknown, name: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${name} must be a non-empty array of scope strings`);
  }
  if (value.length > MAX_OAUTH_SCOPES) {
    throw new Error(`${name} must contain at most ${MAX_OAUTH_SCOPES} scopes`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const scope = nonempty(value[index], `${name}[${index}]`);
    if (/\s/.test(scope)) throw new Error(`${name}[${index}] must not contain whitespace`);
    if (scope.length > MAX_OAUTH_SCOPE_CHARS) throw new Error(`${name}[${index}] is too long`);
    if (!seen.has(scope)) {
      seen.add(scope);
      result.push(scope);
    }
  }
  return Object.freeze(result);
}

function callbackPort(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} must be an integer TCP port from 1 to 65535`);
  }
  return value;
}

function parseOAuthConfig(value: unknown, name: string): true | McpOAuthClientConfig | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a boolean or an object with "clientIdEnv"`);
  }
  const raw = object(value, name);
  for (const key of Object.keys(raw)) {
    const rejected = REJECTED_OAUTH_KEYS[key];
    if (rejected !== undefined) throw new Error(`${name}: ${rejected}`);
    if (!OAUTH_KEYS.has(key)) throw new Error(`${name} has an unsupported field: ${key}`);
  }
  const clientIdEnv = environmentName(raw.clientIdEnv, `${name}.clientIdEnv`);
  const clientSecretEnv = raw.clientSecretEnv === undefined
    ? undefined
    : environmentName(raw.clientSecretEnv, `${name}.clientSecretEnv`);
  const scopes = raw.scopes === undefined ? undefined : oauthScopes(raw.scopes, `${name}.scopes`);
  const port = raw.callbackPort === undefined ? undefined : callbackPort(raw.callbackPort, `${name}.callbackPort`);
  return Object.freeze({
    clientIdEnv,
    ...(clientSecretEnv === undefined ? {} : { clientSecretEnv }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(port === undefined ? {} : { callbackPort: port }),
  });
}

function httpUrl(value: unknown, name: string): string {
  const text = nonempty(value, name);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (url.username !== "" || url.password !== "") throw new Error(`${name} must not embed credentials`);
  if (url.hash !== "") throw new Error(`${name} must not contain a fragment`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error(`${name} must use https, or http on localhost, 127.0.0.1, or [::1]`);
  }
  return url.href;
}

/** Server names that differ only by `-`/`_` (or case) would produce the same tool namespace. */
function namespaceKey(name: string): string {
  return name.replace(/-/g, "_").toLocaleLowerCase("en-US");
}

function serverConfig(name: string, value: unknown, workspace: string): McpServerConfig {
  const raw = object(value, `mcp.servers.${name}`);
  for (const key of Object.keys(raw)) {
    const rejected = REJECTED_KEYS[key];
    if (rejected !== undefined) throw new Error(`mcp.servers.${name}: ${rejected}`);
    if (!SERVER_KEYS.has(key)) throw new Error(`mcp.servers.${name} has an unsupported field: ${key}`);
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error(`mcp.servers.${name}.enabled must be a boolean`);
  }
  const base = {
    ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
    ...(raw.description === undefined
      ? {}
      : { description: boundedText(raw.description, `mcp.servers.${name}.description`, MCP_LIMITS.maxDescriptionChars) }),
    ...(raw.timeoutSeconds === undefined
      ? {}
      : { timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `mcp.servers.${name}.timeoutSeconds`) }),
  };
  const hasCommand = raw.command !== undefined;
  const hasUrl = raw.url !== undefined;
  if (hasCommand === hasUrl) {
    throw new Error(`mcp.servers.${name} must set exactly one of "command" (stdio) or "url" (Streamable HTTP)`);
  }
  if (hasCommand) {
    for (const key of ["url", "headers", "oauth", "elicitation"]) {
      if (raw[key] !== undefined) {
        throw new Error(`mcp.servers.${name}.${key} belongs to a Streamable HTTP server`);
      }
    }
    let cwd: string | undefined;
    if (raw.cwd !== undefined) {
      const requested = nonempty(raw.cwd, `mcp.servers.${name}.cwd`);
      const resolved = resolve(workspace, requested);
      if (!isPathWithin(workspace, resolved)) {
        throw new Error(`mcp.servers.${name}.cwd must stay inside the workspace`);
      }
      cwd = resolved;
    }
    return Object.freeze({
      ...base,
      command: nonempty(raw.command, `mcp.servers.${name}.command`),
      ...(raw.args === undefined ? {} : { args: Object.freeze(stringList(raw.args, `mcp.servers.${name}.args`)) }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(raw.env === undefined ? {} : { env: environmentMap(raw.env, `mcp.servers.${name}.env`) }),
    });
  }
  for (const key of ["command", "args", "cwd", "env"]) {
    if (raw[key] !== undefined) throw new Error(`mcp.servers.${name}.${key} belongs to a stdio server`);
  }
  const url = httpUrl(raw.url, `mcp.servers.${name}.url`);
  const oauth = parseOAuthConfig(raw.oauth, `mcp.servers.${name}.oauth`);
  if (raw.elicitation !== undefined && typeof raw.elicitation !== "boolean") {
    throw new Error(`mcp.servers.${name}.elicitation must be a boolean`);
  }
  const elicitation = raw.elicitation === true;
  const headers = raw.headers === undefined
    ? undefined
    : headerMap(raw.headers, `mcp.servers.${name}.headers`);
  if (oauth !== undefined && headers !== undefined
    && Object.keys(headers).some((header) => header.toLowerCase() === "authorization")) {
    throw new Error(
      `mcp.servers.${name} selects one HTTP credential: remove the Authorization header when "oauth" is enabled`,
    );
  }
  return Object.freeze({
    ...base,
    url,
    ...(headers === undefined ? {} : { headers }),
    ...(oauth === undefined ? {} : { oauth }),
    ...(elicitation ? { elicitation: true } : {}),
  });
}

/** Validate the `mcp` config block; `workspace` resolves and confines a stdio server's working directory. */
export function parseMcpConfig(value: unknown, workspace: string): McpConfig {
  const raw = object(value, "mcp");
  for (const key of Object.keys(raw)) {
    if (key !== "enabled" && key !== "servers") throw new Error(`mcp has an unsupported field: ${key}`);
  }
  if (typeof raw.enabled !== "boolean") throw new Error("mcp.enabled must be a boolean");
  if (!raw.enabled) return Object.freeze({ enabled: false, servers: Object.freeze({}) });
  const rawServers = raw.servers === undefined ? {} : object(raw.servers, "mcp.servers");
  const servers: Record<string, McpServerConfig> = Object.create(null) as Record<string, McpServerConfig>;
  const namespaces = new Map<string, string>();
  for (const [name, entry] of Object.entries(rawServers)) {
    if (!SERVER_NAME.test(name)) {
      throw new Error("mcp.servers names may contain only letters, digits, _ and -");
    }
    const key = namespaceKey(name);
    const existing = namespaces.get(key);
    if (existing !== undefined) {
      throw new Error(`mcp.servers names "${existing}" and "${name}" would share one tool namespace`);
    }
    namespaces.set(key, name);
    servers[name] = serverConfig(name, entry, workspace);
  }
  return Object.freeze({ enabled: true, servers: Object.freeze(servers) });
}

/** Whether a server entry connects at startup. */
export function mcpServerEnabled(config: McpServerConfig): boolean {
  return config.enabled !== false;
}

/** Whether a server entry uses OAuth (dynamic registration or a pre-registered client). */
export function mcpServerUsesOAuth(
  config: McpServerConfig,
): config is McpHttpServerConfig & { readonly oauth: true | McpOAuthClientConfig } {
  return "url" in config && config.oauth !== undefined && config.oauth !== false;
}

/** Effective per-request timeout in milliseconds. */
export function mcpTimeoutMs(config: McpServerConfig): number {
  return (config.timeoutSeconds ?? DEFAULT_MCP_TIMEOUT_SECONDS) * 1_000;
}

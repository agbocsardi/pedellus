import { isAbsolute, resolve } from "node:path";

/**
 * Explicit opt-in configuration for the local ACP (Agent Client Protocol) surface.
 *
 * Config is the only authority: without `acp.enabled: true`, ACP sessions cannot attach to the
 * gateway. Client-supplied project directories (`cwd`) never replace Pedellus's permanent
 * `workspace`, and client-supplied MCP servers require explicit `acp.clientMcp.enabled: true`.
 */

export const ACP_CONFIG_LIMITS = Object.freeze({
  maxAllowedProjectRoots: 32,
  maxAllowedCommands: 32,
  maxAllowedUrlPrefixes: 32,
  maxServersPerSessionDefault: 8,
  maxServersPerSessionMax: 16,
  maxPathChars: 1_024,
  maxRuleChars: 512,
});

export interface AcpClientMcpConfig {
  /** Opt-in to accept session-scoped MCP servers passed in ACP `session/new` and `session/load`. */
  readonly enabled: boolean;
  /**
   * Optional allowlist of stdio MCP executables (exact basename or absolute path).
   * Absent allows any non-empty stdio command when `enabled` is true.
   */
  readonly allowedCommands?: readonly string[];
  /**
   * Optional allowlist of HTTP MCP URL prefixes (`https:` or loopback `http:`).
   * Absent allows any `https:` or loopback `http:` URL when `enabled` is true.
   */
  readonly allowedUrlPrefixes?: readonly string[];
  /** Maximum number of client-supplied MCP servers per ACP session (1-16, default 8). */
  readonly maxServersPerSession: number;
}

export interface AcpConfig {
  /** Master switch for the ACP local surface. */
  readonly enabled: boolean;
  /**
   * Optional directory roots under which a client-supplied `cwd` is accepted as session project
   * context. When present, any `cwd` outside these roots is rejected. Pedellus's permanent
   * configured `workspace` is never replaced.
   */
  readonly allowedProjectRoots?: readonly string[];
  /** Optional policy for client-supplied session-scoped MCP servers (e.g. Sesh orchestration MCP). */
  readonly clientMcp?: AcpClientMcpConfig;
  /**
   * Optional path to Sesh's `sessions/` directory (e.g. `~/.local/share/sesh/sessions`).
   * When configured, archiving or deleting a Sesh session automatically closes its Pedellus ACP
   * episode (`pi.reset`) so episode summaries and memory digest process it. Off by default.
   */
  readonly seshSessionsDir?: string;
  /**
   * Optional path to T3 Code's read-only state SQLite database (e.g. `~/.t3/userdata/statev2.sqlite`).
   * When configured, settling, archiving, or deleting a T3 Code thread automatically closes its
   * Pedellus ACP episode (`pi.reset`) so episode summaries and memory digest process it. Off by default.
   */
  readonly t3StateDbPath?: string;
}

const ACP_KEYS = ["enabled", "allowedProjectRoots", "clientMcp", "seshSessionsDir", "t3StateDbPath"] as const;
const ACP_CLIENT_MCP_KEYS = ["enabled", "allowedCommands", "allowedUrlPrefixes", "maxServersPerSession"] as const;

function asRecord(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], name: string): void {
  const valid = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!valid.has(key)) throw new Error(`${name} has unsupported field "${key}"`);
  }
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function parseProjectRoots(value: unknown, baseDir?: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error("acp.allowedProjectRoots must be an array");
  if (value.length > ACP_CONFIG_LIMITS.maxAllowedProjectRoots) {
    throw new Error(`acp.allowedProjectRoots accepts at most ${ACP_CONFIG_LIMITS.maxAllowedProjectRoots} entries`);
  }
  const resolved: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string" || entry.trim() === "" || entry.length > ACP_CONFIG_LIMITS.maxPathChars || hasControlChars(entry)) {
      throw new Error(`acp.allowedProjectRoots[${i}] must be a valid directory path`);
    }
    const normalized = isAbsolute(entry)
      ? resolve(entry)
      : baseDir !== undefined
        ? resolve(baseDir, entry)
        : (() => { throw new Error(`acp.allowedProjectRoots[${i}] must be an absolute directory path`); })();
    if (!resolved.includes(normalized)) resolved.push(normalized);
  }
  return Object.freeze(resolved);
}

function parseRuleList(value: unknown, field: string, maxEntries: number): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (value.length > maxEntries) throw new Error(`${field} accepts at most ${maxEntries} entries`);
  const rules: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string" || entry.trim() === "" || entry !== entry.trim()
      || entry.length > ACP_CONFIG_LIMITS.maxRuleChars || hasControlChars(entry)) {
      throw new Error(`${field}[${i}] must be a non-empty single-line string`);
    }
    if (!rules.includes(entry)) rules.push(entry);
  }
  return Object.freeze(rules);
}

function parseClientMcpConfig(value: unknown): AcpClientMcpConfig {
  const raw = asRecord(value, "acp.clientMcp");
  rejectUnknownKeys(raw, ACP_CLIENT_MCP_KEYS, "acp.clientMcp");
  if (typeof raw.enabled !== "boolean") throw new Error("acp.clientMcp.enabled must be a boolean");
  const maxServers = raw.maxServersPerSession === undefined
    ? ACP_CONFIG_LIMITS.maxServersPerSessionDefault
    : raw.maxServersPerSession;
  if (typeof maxServers !== "number" || !Number.isSafeInteger(maxServers)
    || maxServers < 1 || maxServers > ACP_CONFIG_LIMITS.maxServersPerSessionMax) {
    throw new Error(`acp.clientMcp.maxServersPerSession must be an integer from 1 to ${ACP_CONFIG_LIMITS.maxServersPerSessionMax}`);
  }
  const allowedCommands = raw.allowedCommands === undefined
    ? undefined
    : parseRuleList(raw.allowedCommands, "acp.clientMcp.allowedCommands", ACP_CONFIG_LIMITS.maxAllowedCommands);
  const allowedUrlPrefixes = raw.allowedUrlPrefixes === undefined
    ? undefined
    : parseRuleList(raw.allowedUrlPrefixes, "acp.clientMcp.allowedUrlPrefixes", ACP_CONFIG_LIMITS.maxAllowedUrlPrefixes);
  return Object.freeze({
    enabled: raw.enabled,
    maxServersPerSession: maxServers,
    ...(allowedCommands === undefined ? {} : { allowedCommands }),
    ...(allowedUrlPrefixes === undefined ? {} : { allowedUrlPrefixes }),
  });
}

export function parseAcpConfig(value: unknown, baseDir?: string): AcpConfig {
  const raw = asRecord(value, "acp");
  rejectUnknownKeys(raw, ACP_KEYS, "acp");
  if (typeof raw.enabled !== "boolean") throw new Error("acp.enabled must be a boolean");
  const allowedProjectRoots = raw.allowedProjectRoots === undefined
    ? undefined
    : parseProjectRoots(raw.allowedProjectRoots, baseDir);
  const clientMcp = raw.clientMcp === undefined ? undefined : parseClientMcpConfig(raw.clientMcp);
  let seshSessionsDir: string | undefined;
  if (raw.seshSessionsDir !== undefined) {
    if (typeof raw.seshSessionsDir !== "string" || raw.seshSessionsDir.trim() === ""
      || raw.seshSessionsDir.length > ACP_CONFIG_LIMITS.maxPathChars || hasControlChars(raw.seshSessionsDir)) {
      throw new Error("acp.seshSessionsDir must be a valid directory path");
    }
    seshSessionsDir = isAbsolute(raw.seshSessionsDir)
      ? resolve(raw.seshSessionsDir)
      : baseDir !== undefined
        ? resolve(baseDir, raw.seshSessionsDir)
        : (() => { throw new Error("acp.seshSessionsDir must be an absolute directory path"); })();
  }
  let t3StateDbPath: string | undefined;
  if (raw.t3StateDbPath !== undefined) {
    if (typeof raw.t3StateDbPath !== "string" || raw.t3StateDbPath.trim() === ""
      || raw.t3StateDbPath.length > ACP_CONFIG_LIMITS.maxPathChars || hasControlChars(raw.t3StateDbPath)) {
      throw new Error("acp.t3StateDbPath must be a valid file path");
    }
    t3StateDbPath = isAbsolute(raw.t3StateDbPath)
      ? resolve(raw.t3StateDbPath)
      : baseDir !== undefined
        ? resolve(baseDir, raw.t3StateDbPath)
        : (() => { throw new Error("acp.t3StateDbPath must be an absolute file path"); })();
  }
  return Object.freeze({
    enabled: raw.enabled,
    ...(allowedProjectRoots === undefined ? {} : { allowedProjectRoots }),
    ...(clientMcp === undefined ? {} : { clientMcp }),
    ...(seshSessionsDir === undefined ? {} : { seshSessionsDir }),
    ...(t3StateDbPath === undefined ? {} : { t3StateDbPath }),
  });
}

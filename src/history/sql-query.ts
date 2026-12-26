/**
 * Scoped, read-only SQL query engine over the derived history index (`nanobot-history-index.sqlite`)
 * and, for foreground owner chats only, read-only diagnostic views over Durable's store.
 *
 * Security model:
 * - Opens an ephemeral `:memory:` SQLite connection and ATTACHes the index (and optionally Durable)
 *   with `mode=ro`, so neither file can ever be mutated or write-locked.
 * - Populates `_scope_sessions` from the caller's host-authenticated `MemoryScope` and defines
 *   scoped `VIEW`s that omit raw `conversation_id` on chat recall surfaces and exclude unmapped,
 *   task-owned, forked, or automation conversations.
 * - Enables `PRAGMA query_only = ON`, `enableDefensive(true)`, and installs a `setAuthorizer()`
 *   callback BEFORE compiling the caller's SQL: only `SELECT`, `READ` through the approved views,
 *   and allowlisted pure SQLite functions are permitted. Writes, PRAGMAs, ATTACH, raw base tables,
 *   `sqlite_master`, and `RECURSIVE` CTEs are denied at compile time.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, constants as SQLITE } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { MemoryCoverage, MemoryScope, MemorySqlResult, SqlViewDescription } from "../memory/contracts.js";
import { hash } from "../memory/validation.js";

export const SQL_QUERY_LIMITS = Object.freeze({
  maxSqlChars: 4_000,
  defaultRows: 50,
  maxRows: 200,
  maxCellChars: 4_000,
});

type AuthorizerFn = (
  action: number,
  arg1: string | null,
  arg2: string | null,
  dbName: string | null,
  triggerOrView: string | null,
) => number;

interface AuthorizerDatabaseSync extends DatabaseSync {
  enableDefensive?: (active: boolean) => void;
  setAuthorizer?: (callback: AuthorizerFn | null) => void;
}

const SQLITE_CONST = SQLITE as unknown as {
  readonly SQLITE_OK?: number;
  readonly SQLITE_DENY?: number;
  readonly SQLITE_SELECT?: number;
  readonly SQLITE_READ?: number;
  readonly SQLITE_FUNCTION?: number;
};
const DIAGNOSTIC_VIEWS = new Set(["durable_tasks", "durable_errors"]);

const CHAT_VIEWS = new Set(["sessions", "episodes", "messages", "tools", "notes"]);
const SAFE_FUNCTIONS = new Set([
  // Aggregates
  "count", "sum", "total", "avg", "min", "max", "group_concat",
  // String & text
  "lower", "upper", "length", "octet_length", "substr", "substring", "trim", "ltrim", "rtrim",
  "replace", "instr", "like", "glob", "printf", "format", "quote", "hex", "unicode", "char",
  "concat", "concat_ws",
  // Math & numeric
  "abs", "round", "coalesce", "ifnull", "nullif", "iif", "typeof", "likelihood", "likely", "unlikely",
  // Date / time
  "date", "time", "datetime", "julianday", "unixepoch", "strftime", "timediff",
  // JSON (read-only)
  "json", "json_extract", "json_type", "json_valid", "json_array_length", "json_quote",
  "json_array", "json_object", "json_group_array", "json_group_object", "json_each", "json_tree",
]);

const EPONYMOUS_READ_TABLES = new Set(["json_each", "json_tree"]);

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/g,
  /\b(?:sk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
];

/** Scrub known configured secret values and high-confidence token patterns from returned text. */
export function redactSqlSecrets(text: string, secretValues?: readonly string[]): string {
  let out = text;
  if (secretValues !== undefined) {
    for (const secret of secretValues) {
      if (secret.length >= 8 && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function sqliteReadOnlyUri(filePath: string): string {
  const url = pathToFileURL(filePath);
  url.searchParams.set("mode", "ro");
  return url.toString();
}

function tableExists(db: DatabaseSync, schema: string, name: string): boolean {
  const row = db.prepare(`SELECT 1 AS ok FROM "${schema}".sqlite_master WHERE type = 'table' AND name = ?`).get(name) as { ok?: number } | undefined;
  return row?.ok === 1;
}

function sanitizeCell(value: unknown, secretValues?: readonly string[]): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  if (typeof value === "string") {
    const redacted = redactSqlSecrets(value, secretValues);
    const clean = redacted.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    return clean.length > SQL_QUERY_LIMITS.maxCellChars
      ? `${clean.slice(0, SQL_QUERY_LIMITS.maxCellChars - 1)}…`
      : clean;
  }
  if (value instanceof Uint8Array) return `<blob:${value.byteLength} bytes>`;
  return value;
}

function sanitizeRow(raw: Record<string, unknown>, secretValues?: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = sanitizeCell(v, secretValues);
  return out;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/u, "").trim();
}

function hasMultipleStatements(sql: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") { inBlockComment = false; i++; }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (next === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (next === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (ch === "-" && next === "-") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === ";") return true;
  }
  return false;
}

export interface RunMemorySqlOptions {
  readonly indexPath: string;
  readonly durablePath?: string;
  readonly scope: MemoryScope;
  readonly sql: string;
  readonly limit?: number;
  readonly coverage: MemoryCoverage;
  readonly freshness: Readonly<Record<string, unknown>>;
  readonly secretValues?: readonly string[];
}

export interface StoreSqlTableDescription {
  readonly name: string;
  readonly columns: readonly string[];
}

export interface StoreSqlResult {
  readonly mode: "describe" | "sql";
  readonly tables?: readonly StoreSqlTableDescription[];
  readonly columns?: readonly string[];
  readonly rows?: readonly Readonly<Record<string, unknown>>[];
  readonly rowCount?: number;
  readonly truncated?: boolean;
}

export interface RunStoreSqlOptions {
  readonly durablePath: string;
  readonly sql: string;
  readonly limit?: number;
  readonly secretValues?: readonly string[];
}

function readSchemaTables(db: DatabaseSync, schema: "main" | "durable"): StoreSqlTableDescription[] {
  const rows = db.prepare(
    `SELECT name FROM "${schema}".sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
  ).all() as { name?: unknown }[];
  const tables: StoreSqlTableDescription[] = [];
  for (const row of rows) {
    if (typeof row.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name)) continue;
    const cols = db.prepare(`PRAGMA "${schema}".table_info("${row.name}")`).all() as { name?: unknown }[];
    tables.push({
      name: row.name,
      columns: cols.flatMap((c) => (typeof c.name === "string" ? [c.name] : [])),
    });
  }
  return tables;
}

export function runMemorySqlQuery(options: RunMemorySqlOptions): MemorySqlResult {
  const rawSql = options.sql.trim();
  if (rawSql.length === 0 || rawSql.length > SQL_QUERY_LIMITS.maxSqlChars) {
    throw new TypeError(`SQL query must be non-empty and at most ${SQL_QUERY_LIMITS.maxSqlChars} characters`);
  }
  const limit = Math.min(Math.max(1, options.limit ?? SQL_QUERY_LIMITS.defaultRows), SQL_QUERY_LIMITS.maxRows);
  const isDescribe = /^describe\b/iu.test(rawSql);
  const cleanedSql = stripTrailingSemicolon(rawSql);
  if (!isDescribe) {
    if (hasMultipleStatements(cleanedSql)) {
      throw new TypeError("SQL query must contain a single SELECT statement");
    }
    if (!/^(?:select|with)\b/iu.test(cleanedSql)) {
      throw new TypeError("SQL query must be a read-only SELECT (or WITH ... SELECT) statement, or DESCRIBE");
    }
  }

  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE _scope_sessions (conversation_id INTEGER PRIMARY KEY, session TEXT NOT NULL, channel TEXT)");
    const insertScope = db.prepare("INSERT INTO _scope_sessions (conversation_id, session, channel) VALUES (?, ?, ?)");
    for (const s of options.scope.sessions) {
      insertScope.run(Number(s.conversationId), s.sessionKey, s.channel);
    }

    const hasIndexFile = options.indexPath !== ":memory:" && existsSync(options.indexPath);
    if (hasIndexFile) {
      db.prepare("ATTACH DATABASE ? AS hist").run(sqliteReadOnlyUri(options.indexPath));
    }

    const hasHistTables = hasIndexFile && tableExists(db, "hist", "history_documents") && tableExists(db, "hist", "history_conversations");
    const hasHistEpisodes = hasIndexFile && tableExists(db, "hist", "history_episodes");
    const hasHistSummaries = hasIndexFile && tableExists(db, "hist", "history_summaries");
    const hasNotesTable = hasIndexFile && tableExists(db, "hist", "notes_sections");
    const notesScopeKey = hash({
      storeId: options.scope.storeId,
      root: resolve(options.scope.workspaceRoot),
      memoryFiles: [...options.scope.memoryFiles].sort(),
    });
    db.exec("CREATE TABLE _scope_notes (scope_key TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO _scope_notes (scope_key) VALUES (?)").run(notesScopeKey);

    if (hasHistTables) {
      db.exec(`
        CREATE TEMP VIEW sessions AS
        SELECT
          s.session AS session,
          s.channel AS channel,
          COALESCE(c.indexed_entry_count, 0) AS indexed_entries,
          c.first_entry_id AS first_entry_id,
          c.indexed_entry_id AS last_entry_id,
          ${hasHistEpisodes ? "(SELECT COUNT(*) FROM hist.history_episodes e WHERE e.conversation_id = s.conversation_id)" : "0"} AS episode_count
        FROM _scope_sessions s
        LEFT JOIN hist.history_conversations c ON c.conversation_id = s.conversation_id
        WHERE EXISTS (SELECT 1 FROM hist.history_documents d WHERE d.conversation_id = s.conversation_id);
      `);
      db.exec(`
        CREATE TEMP VIEW episodes AS
        SELECT
          s.session AS session,
          s.channel AS channel,
          e.start_entry_id AS start_entry_id,
          e.reset_entry_id AS reset_entry_id,
          CASE WHEN e.start_entry_id = c.episode_start_entry_id THEN 'open' ELSE 'closed' END AS state,
          ${hasHistSummaries ? "sum.title" : "NULL"} AS summary_title,
          ${hasHistSummaries ? "sum.body" : "NULL"} AS summary_body,
          ${hasHistSummaries ? "sum.completed_at_ms" : "NULL"} AS summary_completed_at_ms
        FROM _scope_sessions s
        JOIN hist.history_conversations c ON c.conversation_id = s.conversation_id
        ${hasHistEpisodes ? "JOIN hist.history_episodes e ON e.conversation_id = s.conversation_id" : "JOIN (SELECT NULL AS conversation_id, NULL AS start_entry_id, NULL AS reset_entry_id WHERE 0) e ON 0"}
        ${hasHistSummaries ? "LEFT JOIN hist.history_summaries sum ON sum.conversation_id = e.conversation_id AND sum.start_entry_id = e.start_entry_id" : ""};
      `);
      db.exec(`
        CREATE TEMP VIEW messages AS
        SELECT
          s.session AS session,
          s.channel AS channel,
          d.entry_id AS entry_id,
          d.entry_kind AS entry_kind,
          d.role AS role,
          d.episode_start_entry_id AS episode_start,
          d.timestamp AS timestamp,
          d.part_index AS part_index,
          d.chunk_index AS chunk_index,
          d.char_start AS char_start,
          d.body_length AS body_length,
          d.truncated AS body_truncated,
          d.body AS text
        FROM _scope_sessions s
        JOIN hist.history_documents d ON d.conversation_id = s.conversation_id
        WHERE d.role IN ('user', 'assistant');
      `);
      db.exec(`
        CREATE TEMP VIEW tools AS
        SELECT
          s.session AS session,
          s.channel AS channel,
          d.entry_id AS entry_id,
          d.entry_kind AS entry_kind,
          d.tool_name AS tool_name,
          d.tool_call_id AS tool_call_id,
          d.episode_start_entry_id AS episode_start,
          d.timestamp AS timestamp,
          d.part_index AS part_index,
          d.chunk_index AS chunk_index,
          d.char_start AS char_start,
          d.body_length AS body_length,
          d.truncated AS body_truncated,
          d.body AS text
        FROM _scope_sessions s
        JOIN hist.history_documents d ON d.conversation_id = s.conversation_id
        WHERE d.role = 'tool';
      `);
    } else {
      db.exec(`
        CREATE TEMP VIEW sessions AS SELECT NULL AS session, NULL AS channel, 0 AS indexed_entries, NULL AS first_entry_id, NULL AS last_entry_id, 0 AS episode_count WHERE 0;
        CREATE TEMP VIEW episodes AS SELECT NULL AS session, NULL AS channel, NULL AS start_entry_id, NULL AS reset_entry_id, NULL AS state, NULL AS summary_title, NULL AS summary_body, NULL AS summary_completed_at_ms WHERE 0;
        CREATE TEMP VIEW messages AS SELECT NULL AS session, NULL AS channel, NULL AS entry_id, NULL AS entry_kind, NULL AS role, NULL AS episode_start, NULL AS timestamp, NULL AS part_index, NULL AS chunk_index, NULL AS char_start, NULL AS body_length, NULL AS body_truncated, NULL AS text WHERE 0;
        CREATE TEMP VIEW tools AS SELECT NULL AS session, NULL AS channel, NULL AS entry_id, NULL AS entry_kind, NULL AS tool_name, NULL AS tool_call_id, NULL AS episode_start, NULL AS timestamp, NULL AS part_index, NULL AS chunk_index, NULL AS char_start, NULL AS body_length, NULL AS body_truncated, NULL AS text WHERE 0;
      `);
    }

    if (hasNotesTable) {
      db.exec(`
        CREATE TEMP VIEW notes AS
        SELECT
          n.path AS path,
          n.description AS description,
          n.heading_path AS heading_path,
          n.section_index AS section_index,
          n.updated_at AS updated_at,
          n.body AS text
        FROM hist.notes_sections n
        JOIN _scope_notes s ON s.scope_key = n.scope_key;
      `);
    } else {
      db.exec(`
        CREATE TEMP VIEW notes AS
        SELECT NULL AS path, NULL AS description, NULL AS heading_path, 0 AS section_index, NULL AS updated_at, NULL AS text WHERE 0;
      `);
    }

    const allowedViews = new Set<string>(CHAT_VIEWS);
    let diagnosticsEnabled = false;
    let durableTables: StoreSqlTableDescription[] = [];
    const canAttachDurable = options.scope.diagnosticsAllowed === true
      && options.durablePath !== undefined
      && options.durablePath !== ":memory:"
      && existsSync(options.durablePath);
    if (canAttachDurable) {
      db.prepare("ATTACH DATABASE ? AS durable").run(sqliteReadOnlyUri(options.durablePath!));
      durableTables = readSchemaTables(db, "durable");
      diagnosticsEnabled = true;
      const hasDurableTasks = tableExists(db, "durable", "tasks");
      const hasDurableEntries = tableExists(db, "durable", "entries");
      if (hasDurableTasks) {
        allowedViews.add("durable_tasks");
        allowedViews.add("durable_errors");
        db.exec(`
          CREATE TEMP VIEW durable_tasks AS
          SELECT
            t.id AS id,
            t.conversation_id AS conversation_id,
            s.session AS session,
            t.kind AS kind,
            t.status AS status,
            t.background AS background,
            t.abort_requested AS abort_requested,
            json_extract(t.record, '$.error') AS error,
            json_extract(t.record, '$.outcome') AS outcome,
            json_extract(t.record, '$.createdAt') AS created_at_ms,
            json_extract(t.record, '$.updatedAt') AS updated_at_ms
          FROM durable.tasks t
          LEFT JOIN _scope_sessions s ON s.conversation_id = t.conversation_id;
        `);
        db.exec(`
          CREATE TEMP VIEW durable_errors AS
          SELECT
            'task' AS source,
            t.id AS id,
            t.conversation_id AS conversation_id,
            s.session AS session,
            t.kind AS kind,
            t.status AS status,
            COALESCE(json_extract(t.record, '$.error'), json_extract(t.record, '$.outcome')) AS error,
            COALESCE(json_extract(t.record, '$.updatedAt'), json_extract(t.record, '$.createdAt')) AS timestamp_ms
          FROM durable.tasks t
          LEFT JOIN _scope_sessions s ON s.conversation_id = t.conversation_id
          WHERE json_extract(t.record, '$.error') IS NOT NULL OR t.abort_requested = 1
          ${hasDurableEntries ? `
          UNION ALL
          SELECT
            'tool_result' AS source,
            e.id AS id,
            e.conversation_id AS conversation_id,
            s.session AS session,
            COALESCE(json_extract(e.record, '$.data.toolName'), json_extract(e.record, '$.kind')) AS kind,
            'error' AS status,
            substr(CAST(json_extract(e.record, '$.data.content') AS TEXT), 1, 1000) AS error,
            json_extract(e.record, '$.data.timestamp') AS timestamp_ms
          FROM durable.entries e
          LEFT JOIN _scope_sessions s ON s.conversation_id = e.conversation_id
          WHERE json_extract(e.record, '$.kind') = 'pi.tool-result'
            AND json_extract(e.record, '$.data.isError') = 1
          ` : ""};
        `);
      }
    }

    // Lock down the connection before running any user-supplied SQL or DESCRIBE sampling.
    // Raw history-index tables stay closed to the unqualified-name pseudo READ below.
    const histObjectNames = new Set<string>();
    if (hasIndexFile) {
      const histRows = db.prepare(
        "SELECT name FROM hist.sqlite_master WHERE type IN ('table', 'view')",
      ).all() as { name?: unknown }[];
      for (const row of histRows) {
        if (typeof row.name === "string") histObjectNames.add(row.name.toLowerCase());
      }
    }

    db.exec("PRAGMA query_only = ON");
    const secured = db as AuthorizerDatabaseSync;
    if (typeof secured.setAuthorizer !== "function") {
      throw new Error("SQLite authorizer is unavailable on this Node runtime; refusing SQL query");
    }
    secured.enableDefensive?.(true);
    const SQLITE_OK = SQLITE_CONST.SQLITE_OK ?? 0;
    const SQLITE_DENY = SQLITE_CONST.SQLITE_DENY ?? 1;
    const SQLITE_READ = SQLITE_CONST.SQLITE_READ ?? 20;
    const SQLITE_SELECT = SQLITE_CONST.SQLITE_SELECT ?? 21;
    const SQLITE_FUNCTION = SQLITE_CONST.SQLITE_FUNCTION ?? 31;
    secured.setAuthorizer((action, arg1, arg2, dbName, triggerOrView) => {
      if (action === SQLITE_SELECT) return SQLITE_OK;
      if (action === SQLITE_FUNCTION) {
        return typeof arg2 === "string" && SAFE_FUNCTIONS.has(arg2.toLowerCase())
          ? SQLITE_OK
          : SQLITE_DENY;
      }
      if (action === SQLITE_READ) {
        if (typeof arg1 === "string" && EPONYMOUS_READ_TABLES.has(arg1.toLowerCase())) {
          return SQLITE_OK;
        }
        // Full-store read-only access to the attached Durable SQLite database for foreground owner chats.
        if (diagnosticsEnabled && dbName === "durable") {
          return SQLITE_OK;
        }
        if (typeof triggerOrView === "string" && allowedViews.has(triggerOrView)) {
          return SQLITE_OK;
        }
        if (triggerOrView === null && typeof arg1 === "string" && allowedViews.has(arg1)) {
          return SQLITE_OK;
        }
        // SQLite emits a table-level pseudo READ (empty column, null database) while resolving an
        // unqualified table, view or CTE name. Real column reads still carry their resolved database,
        // so allow only names that are not raw history tables, SQLite internals or pragma functions;
        // unqualified durable tables are allowed only because diagnosticsEnabled attached durable
        // above, and raw history tables stay denied even when reached through an unqualified name.
        if (dbName === null && arg2 === "" && typeof arg1 === "string") {
          const name = arg1.toLowerCase();
          if (name.startsWith("sqlite_") || name.startsWith("pragma_") || histObjectNames.has(name)) {
            return SQLITE_DENY;
          }
          return SQLITE_OK;
        }
        return SQLITE_DENY;
      }
      return SQLITE_DENY;
    });

    const viewMeta: { name: string; scope: "mapped-chats" | "owner-diagnostics"; description: string; columns: readonly string[] }[] = [
      {
        name: "sessions",
        scope: "mapped-chats",
        description: "Indexed mapped chat sessions with entry bounds and episode counts",
        columns: ["session", "channel", "indexed_entries", "first_entry_id", "last_entry_id", "episode_count"],
      },
      {
        name: "episodes",
        scope: "mapped-chats",
        description: "Reset-delimited episodes and their ready summaries (if any)",
        columns: ["session", "channel", "start_entry_id", "reset_entry_id", "state", "summary_title", "summary_body", "summary_completed_at_ms"],
      },
      {
        name: "messages",
        scope: "mapped-chats",
        description: "Indexed user and assistant message chunks (text, timestamps, episode boundaries)",
        columns: ["session", "channel", "entry_id", "entry_kind", "role", "episode_start", "timestamp", "part_index", "chunk_index", "char_start", "body_length", "body_truncated", "text"],
      },
      {
        name: "tools",
        scope: "mapped-chats",
        description: "Indexed tool call arguments and tool result text chunks",
        columns: ["session", "channel", "entry_id", "entry_kind", "tool_name", "tool_call_id", "episode_start", "timestamp", "part_index", "chunk_index", "char_start", "body_length", "body_truncated", "text"],
      },
      {
        name: "notes",
        scope: "mapped-chats",
        description: "Indexed workspace Markdown note sections (path, description, heading hierarchy, last-modified date, text)",
        columns: ["path", "description", "heading_path", "section_index", "updated_at", "text"],
      },
      ...(diagnosticsEnabled ? [
        ...(allowedViews.has("durable_tasks") ? [
          {
            name: "durable_tasks",
            scope: "owner-diagnostics" as const,
            description: "Owner-only read-only view of Durable background/cron/worker tasks and status",
            columns: ["id", "conversation_id", "session", "kind", "status", "background", "abort_requested", "error", "outcome", "created_at_ms", "updated_at_ms"],
          },
          {
            name: "durable_errors",
            scope: "owner-diagnostics" as const,
            description: "Owner-only read-only view of failed/aborted Durable tasks and errored tool results",
            columns: ["source", "id", "conversation_id", "session", "kind", "status", "error", "timestamp_ms"],
          },
        ] : []),
        ...durableTables.map((table) => ({
          name: `durable.${table.name}`,
          scope: "owner-diagnostics" as const,
          description: `Raw read-only Durable event-store table (${table.name})`,
          columns: table.columns,
        })),
      ] : []),
    ];

    if (isDescribe) {
      const views: SqlViewDescription[] = viewMeta.map((meta) => {
        const orderCol = meta.name === "sessions" ? "last_entry_id DESC"
          : meta.name === "episodes" ? "start_entry_id DESC"
          : meta.name === "messages" || meta.name === "tools" ? "entry_id DESC"
          : meta.name === "notes" ? "path ASC, section_index ASC"
          : meta.columns.includes("id") ? "id DESC"
          : "rowid DESC";
        const sample = (db.prepare(`SELECT * FROM ${meta.name} ORDER BY ${orderCol} LIMIT 2`).all() as Record<string, unknown>[])
          .map((row) => sanitizeRow(row, options.secretValues));
        return { ...meta, sampleRows: sample };
      });
      return {
        mode: "describe",
        views,
        diagnosticsEnabled,
        coverage: options.coverage,
        freshness: options.freshness,
      };
    }

    let rawRows: Record<string, unknown>[];
    try {
      rawRows = db.prepare(`SELECT * FROM (${cleanedSql}) LIMIT ?`).all(limit + 1) as Record<string, unknown>[];
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "SQL query failed";
      throw new TypeError(`SQL query rejected: ${msg}`);
    }
    const truncated = rawRows.length > limit;
    const visible = (truncated ? rawRows.slice(0, limit) : rawRows).map((row) => sanitizeRow(row, options.secretValues));
    const columns = visible.length > 0 ? Object.keys(visible[0]!) : [];
    return {
      mode: "sql",
      columns,
      rows: visible,
      rowCount: visible.length,
      truncated,
      diagnosticsEnabled,
      coverage: options.coverage,
      freshness: options.freshness,
    };
  } finally {
    db.close();
  }
}

/**
 * Full-store, engine-enforced read-only SQL query directly against `nanobot.sqlite` (as `main`).
 * Used by the local owner CLI (`pedellus db query` / `pedellus db describe`).
 */
export function runStoreSqlQuery(options: RunStoreSqlOptions): StoreSqlResult {
  const rawSql = options.sql.trim();
  if (rawSql.length === 0 || rawSql.length > SQL_QUERY_LIMITS.maxSqlChars) {
    throw new TypeError(`SQL query must be non-empty and at most ${SQL_QUERY_LIMITS.maxSqlChars} characters`);
  }
  const limit = Math.min(Math.max(1, options.limit ?? SQL_QUERY_LIMITS.defaultRows), SQL_QUERY_LIMITS.maxRows);
  const isDescribe = /^describe\b/iu.test(rawSql);
  const cleanedSql = stripTrailingSemicolon(rawSql);
  if (!isDescribe) {
    if (hasMultipleStatements(cleanedSql)) {
      throw new TypeError("SQL query must contain a single SELECT statement");
    }
    if (!/^(?:select|with)\b/iu.test(cleanedSql)) {
      throw new TypeError("SQL query must be a read-only SELECT (or WITH ... SELECT) statement, or DESCRIBE");
    }
  }
  if (options.durablePath === ":memory:" || !existsSync(options.durablePath)) {
    throw new TypeError("Durable SQLite store is unavailable for read-only SQL queries");
  }

  const db = new DatabaseSync(sqliteReadOnlyUri(options.durablePath));
  try {
    const tables = isDescribe ? readSchemaTables(db, "main") : [];
    db.exec("PRAGMA query_only = ON");
    const secured = db as AuthorizerDatabaseSync;
    if (typeof secured.setAuthorizer !== "function") {
      throw new Error("SQLite authorizer is unavailable on this Node runtime; refusing SQL query");
    }
    secured.enableDefensive?.(true);
    const SQLITE_OK = SQLITE_CONST.SQLITE_OK ?? 0;
    const SQLITE_DENY = SQLITE_CONST.SQLITE_DENY ?? 1;
    const SQLITE_READ = SQLITE_CONST.SQLITE_READ ?? 20;
    const SQLITE_SELECT = SQLITE_CONST.SQLITE_SELECT ?? 21;
    const SQLITE_FUNCTION = SQLITE_CONST.SQLITE_FUNCTION ?? 31;
    secured.setAuthorizer((action, arg1, arg2, dbName) => {
      if (action === SQLITE_SELECT) return SQLITE_OK;
      if (action === SQLITE_FUNCTION) {
        return typeof arg2 === "string" && SAFE_FUNCTIONS.has(arg2.toLowerCase())
          ? SQLITE_OK
          : SQLITE_DENY;
      }
      if (action === SQLITE_READ) {
        if (dbName === "main") return SQLITE_OK;
        if (typeof arg1 === "string" && EPONYMOUS_READ_TABLES.has(arg1.toLowerCase())) return SQLITE_OK;
        // SQLite emits a table-level pseudo READ (empty column, null database) while resolving an
        // unqualified main table, view or CTE name; no other database is attached to this connection
        // and ATTACH is denied, so allow that exact shape while denying the empty temp schema.
        if (dbName === null && arg2 === "" && typeof arg1 === "string") {
          const name = arg1.toLowerCase();
          if (name === "sqlite_temp_master" || name === "sqlite_temp_schema" || name.startsWith("pragma_")) {
            return SQLITE_DENY;
          }
          return SQLITE_OK;
        }
        return SQLITE_DENY;
      }
      return SQLITE_DENY;
    });

    if (isDescribe) {
      return { mode: "describe", tables };
    }
    let rawRows: Record<string, unknown>[];
    try {
      rawRows = db.prepare(`SELECT * FROM (${cleanedSql}) LIMIT ?`).all(limit + 1) as Record<string, unknown>[];
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "SQL query failed";
      throw new TypeError(`SQL query rejected: ${msg}`);
    }
    const truncated = rawRows.length > limit;
    const visible = (truncated ? rawRows.slice(0, limit) : rawRows).map((row) => sanitizeRow(row, options.secretValues));
    const columns = visible.length > 0 ? Object.keys(visible[0]!) : [];
    return {
      mode: "sql",
      columns,
      rows: visible,
      rowCount: visible.length,
      truncated,
    };
  } finally {
    db.close();
  }
}

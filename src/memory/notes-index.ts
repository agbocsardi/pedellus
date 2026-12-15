/**
 * Disposable, rebuildable section-level FTS5 + BM25 index for workspace Markdown notes.
 *
 * Stored alongside the conversation index in `nanobot-history-index.sqlite` (or `:memory:` when
 * no file path is provided). Markdown files on disk remain authoritative: every entry is keyed by
 * `scope_key` (derived from `storeId`, canonical `workspaceRoot`, and sorted `memoryFiles`),
 * incrementally reconciled from pinned-fd file discovery, and verified against its SHA-256
 * fingerprint on `memory_read`.
 */
import { chmodSync, mkdirSync, openSync, closeSync, constants as FS } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileFtsQuery } from "../history/fts-query.js";
import { frontmatterField, unquoteFrontmatter } from "../context/fs-safe.js";

const MAX_SECTION_CHARS = 8_000;
const SNIPPET_TOKENS = 28;
const NOTES_SCHEMA_VERSION = 1;

export interface NoteSectionDraft {
  readonly sectionIndex: number;
  readonly headingPath: string;
  readonly body: string;
}

export interface ReconciledNoteFile {
  readonly path: string;
  readonly identity: string;
  readonly fingerprint: string;
  readonly description: string;
  readonly updatedAt?: string;
  readonly content: string;
}

export interface IndexedNoteHit {
  readonly sectionId: number;
  readonly path: string;
  readonly description: string;
  readonly headingPath: string;
  readonly sectionIndex: number;
  readonly updatedAt: string | null;
  readonly fingerprint: string;
  readonly excerpt: string;
  readonly score: number;
}

function splitFrontmatterBody(content: string): string {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) return content;
  const openLen = content.startsWith("---\r\n") ? 5 : 4;
  const end = content.indexOf("\n---", openLen);
  if (end === -1) return content;
  let closeEnd = end + 4;
  if (content[closeEnd] === "\r") closeEnd++;
  if (content[closeEnd] === "\n") closeEnd++;
  return content.slice(closeEnd);
}

/**
 * Split a Markdown document into section-level chunks carrying their heading hierarchy.
 * Always yields at least one section so frontmatter-only or empty notes remain searchable by path/description.
 */
export function splitMarkdownSections(content: string): NoteSectionDraft[] {
  const body = splitFrontmatterBody(content);
  const lines = body.split(/\r?\n/);
  const stack: { level: number; text: string }[] = [];
  const rawSections: { headingPath: string; lines: string[] }[] = [];
  let current: { headingPath: string; lines: string[] } = { headingPath: "", lines: [] };
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
      if (heading) {
        if (current.lines.some((l) => l.trim().length > 0) || current.headingPath.length > 0) {
          rawSections.push(current);
        }
        const level = heading[1]!.length;
        const text = heading[2]!.replace(/\s+#+\s*$/, "").trim();
        while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
        if (text.length > 0) stack.push({ level, text });
        current = { headingPath: stack.map((s) => s.text).join(" > "), lines: [] };
        continue;
      }
    }
    current.lines.push(line);
  }
  if (current.lines.some((l) => l.trim().length > 0) || current.headingPath.length > 0 || rawSections.length === 0) {
    rawSections.push(current);
  }

  const drafts: NoteSectionDraft[] = [];
  let sectionIndex = 0;
  for (const sec of rawSections) {
    const text = sec.lines.join("\n").trim();
    if (text.length <= MAX_SECTION_CHARS) {
      drafts.push({ sectionIndex: sectionIndex++, headingPath: sec.headingPath, body: text });
      continue;
    }
    for (let offset = 0; offset < text.length; offset += MAX_SECTION_CHARS) {
      let end = Math.min(text.length, offset + MAX_SECTION_CHARS);
      if (end < text.length && end > offset) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end--;
      }
      drafts.push({ sectionIndex: sectionIndex++, headingPath: sec.headingPath, body: text.slice(offset, end) });
    }
  }
  return drafts;
}

export function extractNoteDescription(content: string): string {
  const lines = content.split(/\r?\n/);
  let inHeader = false;
  let headerDescription = "";
  let firstHeading = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === 0 && line === "---") {
      inHeader = true;
      continue;
    }
    if (inHeader) {
      if (line.startsWith("---")) {
        inHeader = false;
        if (headerDescription) return headerDescription;
        continue;
      }
      const field = frontmatterField(line);
      if (field && field.key.toLowerCase() === "description") {
        headerDescription = unquoteFrontmatter(field.value);
      }
      if (!firstHeading && line.trim().startsWith("#")) {
        firstHeading = line.trim().replace(/^#+/, "").trim();
      }
      continue;
    }
    if (line.trim().startsWith("#")) {
      return line.trim().replace(/^#+/, "").trim() || "(missing description)";
    }
  }
  return headerDescription || firstHeading || "(missing description)";
}

function ensurePrivateFile(indexPath: string): void {
  if (indexPath === ":memory:") return;
  mkdirSync(dirname(indexPath), { recursive: true });
  const fd = openSync(indexPath, FS.O_CREAT | FS.O_RDWR | FS.O_NOFOLLOW, 0o600);
  closeSync(fd);
  chmodSync(indexPath, 0o600);
}

export class NotesFtsIndex {
  private readonly indexPath: string;
  private db: DatabaseSync | undefined;

  constructor(indexPath: string) {
    this.indexPath = indexPath;
  }

  private open(): DatabaseSync {
    if (this.db !== undefined) return this.db;
    ensurePrivateFile(this.indexPath);
    const db = new DatabaseSync(this.indexPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    if (this.indexPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    this.ensureSchema(db);
    this.db = db;
    return db;
  }

  private ensureSchema(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notes_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notes_files (
        scope_key TEXT NOT NULL,
        path TEXT NOT NULL,
        identity TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        description TEXT NOT NULL,
        updated_at TEXT,
        PRIMARY KEY (scope_key, path)
      );
      CREATE TABLE IF NOT EXISTS notes_sections (
        section_id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key TEXT NOT NULL,
        path TEXT NOT NULL,
        section_index INTEGER NOT NULL,
        description TEXT NOT NULL,
        heading_path TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT,
        fingerprint TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notes_sections_scope_path ON notes_sections (scope_key, path);
      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        path,
        description,
        heading_path,
        body,
        content='notes_sections',
        content_rowid='section_id',
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER IF NOT EXISTS notes_sections_ai AFTER INSERT ON notes_sections BEGIN
        INSERT INTO notes_fts(rowid, path, description, heading_path, body)
        VALUES (new.section_id, new.path, new.description, new.heading_path, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_sections_ad AFTER DELETE ON notes_sections BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, path, description, heading_path, body)
        VALUES ('delete', old.section_id, old.path, old.description, old.heading_path, old.body);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_sections_au AFTER UPDATE ON notes_sections BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, path, description, heading_path, body)
        VALUES ('delete', old.section_id, old.path, old.description, old.heading_path, old.body);
        INSERT INTO notes_fts(rowid, path, description, heading_path, body)
        VALUES (new.section_id, new.path, new.description, new.heading_path, new.body);
      END;
    `);
    const row = db.prepare("SELECT value FROM notes_meta WHERE key = 'schema_version'").get() as { value?: string } | undefined;
    if (row?.value !== String(NOTES_SCHEMA_VERSION)) {
      db.prepare("INSERT OR REPLACE INTO notes_meta (key, value) VALUES ('schema_version', ?)").run(String(NOTES_SCHEMA_VERSION));
    }
  }

  /** Return existing `(path -> identity)` map for incremental diffing. */
  existingIdentities(scopeKey: string): Map<string, string> {
    const db = this.open();
    const rows = db.prepare("SELECT path, identity FROM notes_files WHERE scope_key = ?").all(scopeKey) as { path: string; identity: string }[];
    return new Map(rows.map((r) => [r.path, r.identity]));
  }

  /** Apply incremental deletes and upserts in one atomic transaction. */
  applyChanges(scopeKey: string, removedPaths: readonly string[], updatedFiles: readonly ReconciledNoteFile[]): void {
    if (removedPaths.length === 0 && updatedFiles.length === 0) return;
    const db = this.open();
    const delFile = db.prepare("DELETE FROM notes_files WHERE scope_key = ? AND path = ?");
    const delSections = db.prepare("DELETE FROM notes_sections WHERE scope_key = ? AND path = ?");
    const upsertFile = db.prepare(`
      INSERT OR REPLACE INTO notes_files (scope_key, path, identity, fingerprint, description, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insSection = db.prepare(`
      INSERT INTO notes_sections (scope_key, path, section_index, description, heading_path, body, updated_at, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec("BEGIN");
    try {
      for (const path of removedPaths) {
        delSections.run(scopeKey, path);
        delFile.run(scopeKey, path);
      }
      for (const file of updatedFiles) {
        delSections.run(scopeKey, file.path);
        upsertFile.run(scopeKey, file.path, file.identity, file.fingerprint, file.description, file.updatedAt ?? null);
        const sections = splitMarkdownSections(file.content);
        for (const sec of sections) {
          insSection.run(
            scopeKey,
            file.path,
            sec.sectionIndex,
            file.description,
            sec.headingPath,
            sec.body,
            file.updatedAt ?? null,
            file.fingerprint,
          );
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Run FTS5 + weighted BM25 search over indexed note sections for `scopeKey`.
   * Column weights: path=2.0, description=3.0, heading_path=2.5, body=1.0.
   */
  search(
    scopeKey: string,
    queryText: string,
    options: {
      readonly pathPrefix?: string;
      readonly descriptions?: readonly string[];
      readonly order?: "relevance" | "newest" | "oldest";
      readonly offset?: number;
      readonly limit: number;
    },
  ): { readonly hits: IndexedNoteHit[]; readonly hasMore: boolean } {
    const db = this.open();
    const normalized = queryText.normalize("NFC").replace(/\s+/gu, " ").trim();
    const compiled = compileFtsQuery(normalized, { operators: true });
    if (compiled.match === undefined) return { hits: [], hasMore: false };

    const where: string[] = ["notes_fts MATCH ?", "s.scope_key = ?"];
    const params: (string | number)[] = [SNIPPET_TOKENS, SNIPPET_TOKENS, compiled.match, scopeKey];

    if (options.pathPrefix !== undefined && options.pathPrefix.length > 0) {
      const escaped = options.pathPrefix.replace(/[\\%_]/g, "\\$&");
      where.push("s.path LIKE ? ESCAPE '\\'");
      params.push(`${escaped}%`);
    }
    if (options.descriptions !== undefined && options.descriptions.length > 0) {
      const placeholders = options.descriptions.map(() => "?").join(",");
      where.push(`s.description IN (${placeholders})`);
      params.push(...options.descriptions);
    }

    const order = options.order ?? "relevance";
    const orderSql = order === "newest"
      ? "CASE WHEN s.updated_at IS NULL THEN 1 ELSE 0 END ASC, s.updated_at DESC, s.path ASC, s.section_index ASC"
      : order === "oldest"
        ? "CASE WHEN s.updated_at IS NULL THEN 1 ELSE 0 END ASC, s.updated_at ASC, s.path ASC, s.section_index ASC"
        : "bm25(notes_fts, 2.0, 3.0, 2.5, 1.0) ASC, s.path ASC, s.section_index ASC";

    const offset = options.offset ?? 0;
    params.push(options.limit + 1, offset);

    interface RawRow {
      section_id: number;
      path: string;
      description: string;
      heading_path: string;
      section_index: number;
      updated_at: string | null;
      fingerprint: string;
      body_snippet: string;
      desc_snippet: string;
      rank_score: number;
    }

    const rows = db.prepare(`
      SELECT
        s.section_id,
        s.path,
        s.description,
        s.heading_path,
        s.section_index,
        s.updated_at,
        s.fingerprint,
        snippet(notes_fts, 3, '[', ']', '…', ?) AS body_snippet,
        snippet(notes_fts, 1, '[', ']', '…', ?) AS desc_snippet,
        bm25(notes_fts, 2.0, 3.0, 2.5, 1.0) AS rank_score
      FROM notes_fts
      JOIN notes_sections s ON s.section_id = notes_fts.rowid
      WHERE ${where.join(" AND ")}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
    `).all(...params) as unknown as RawRow[];

    const hasMore = rows.length > options.limit;
    const visible = hasMore ? rows.slice(0, options.limit) : rows;
    const hits: IndexedNoteHit[] = visible.map((row) => {
      const bodyMatch = row.body_snippet && row.body_snippet.includes("[");
      const rawSnippet = bodyMatch
        ? row.body_snippet
        : (row.body_snippet || row.desc_snippet || row.description);
      const excerpt = (row.heading_path ? `${row.heading_path}: ${rawSnippet}` : rawSnippet).slice(0, 600);
      return {
        sectionId: row.section_id,
        path: row.path,
        description: row.description,
        headingPath: row.heading_path,
        sectionIndex: row.section_index,
        updatedAt: row.updated_at,
        fingerprint: row.fingerprint,
        excerpt,
        score: row.rank_score,
      };
    });
    return { hits, hasMore };
  }

  close(): void {
    if (this.db !== undefined) {
      this.db.close();
      this.db = undefined;
    }
  }
}

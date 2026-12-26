import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord";
import {
  ConversationBusy,
  LiveDoc,
  ResetEntry,
  type ConversationId,
  type EntryId,
  type Harness as HarnessType,
} from "@earendil-works/pi-durable";
import { IdleRolloverStale, type IdleRolloverReset } from "../../history/idle-rollover.js";
import type { HistoryChatSession } from "../../history/scope.js";
import { AcpSessionDoc, validExternalSessionId, validT3ThreadId } from "./project-context.js";

/**
 * External-client archive / settle / delete episode closer for ACP conversations.
 *
 * ACP sessions do not use idle rollover because each Sesh session or T3 Code thread is a dedicated
 * project/topic conversation. Instead, when `acp.seshSessionsDir` and/or `acp.t3StateDbPath` are
 * explicitly configured, archiving/deleting a Sesh session or settling/archiving/deleting a T3 Code
 * thread commits a native `pi.reset` on the corresponding `acp:<sessionId>` conversation. That
 * closes the episode cleanly so episode summaries and memory digestion process the conversation
 * without wiping context on normal restarts or idle pauses.
 */

export const SESH_ARCHIVE_LIMITS = Object.freeze({
  sweepMs: 60_000,
  maxSessionJsonBytes: 512 * 1024,
});

export interface SeshArchiveCloserOptions {
  readonly seshSessionsDir?: string;
  readonly t3StateDbPath?: string;
  readonly harness: HarnessType;
  readonly context: Context;
  readonly sessions: (context: Context) => Promise<readonly HistoryChatSession[]>;
  readonly reset: (session: HistoryChatSession, reset: IdleRolloverReset, context: Context) => Promise<void>;
  readonly report: (error: unknown) => void;
  readonly sweepMs?: number;
}

export interface SeshArchiveCloser {
  /** Run one immediate pass (e.g. right before memory digestion). Safe to call concurrently. */
  sweepNow(context?: Context): Promise<void>;
  close(): Promise<void>;
}

async function directoryExists(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function nonEmptyTimestamp(value: unknown): boolean {
  return (typeof value === "string" && value.trim().length > 0)
    || (typeof value === "number" && Number.isFinite(value) && value > 0);
}

/**
 * Inspect Sesh's read-only `session.json` for one external session ID.
 * Returns `true` when the session is archived (`info.archivedAt` / `archivedAt` is a positive
 * timestamp) or deleted (`ENOENT`), and `false` for active/stopped sessions or unreadable files.
 */
export async function isSeshSessionClosed(seshSessionsDir: string, externalSessionId: string): Promise<boolean> {
  const safeId = validExternalSessionId(externalSessionId);
  if (safeId === undefined) return false;
  const metaPath = join(seshSessionsDir, safeId, "session.json");
  let infoStat;
  try {
    infoStat = await stat(metaPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
  }
  if (!infoStat.isFile() || infoStat.size > SESH_ARCHIVE_LIMITS.maxSessionJsonBytes) return false;
  try {
    const raw = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    const info = raw !== null && typeof raw.info === "object" && raw.info !== null
      ? raw.info as Record<string, unknown>
      : undefined;
    return nonEmptyTimestamp(info?.archivedAt ?? raw?.archivedAt);
  } catch {
    return false;
  }
}

/**
 * Inspect T3 Code's read-only `statev2.sqlite` for one thread ID.
 * Returns `true` when the thread is settled, archived, or deleted (absent from both thread tables),
 * and `false` when still active or if the database/tables are unreadable.
 */
export function isT3ThreadClosedInDb(db: DatabaseSync, t3ThreadId: string): boolean {
  const safeId = validT3ThreadId(t3ThreadId);
  if (safeId === undefined) return false;
  let checkedAnyTable = false;
  try {
    const v2 = db.prepare(
      "SELECT archived_at, deleted_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ?",
    ).get(safeId) as { archived_at?: unknown; deleted_at?: unknown; payload_json?: unknown } | undefined;
    checkedAnyTable = true;
    if (v2 !== undefined) {
      if (nonEmptyTimestamp(v2.archived_at) || nonEmptyTimestamp(v2.deleted_at)) return true;
      if (typeof v2.payload_json === "string") {
        try {
          const payload = JSON.parse(v2.payload_json) as Record<string, unknown>;
          if (nonEmptyTimestamp(payload.settledAt) || nonEmptyTimestamp(payload.archivedAt) || nonEmptyTimestamp(payload.deletedAt)) {
            return true;
          }
        } catch {
          // Malformed payload: treat conservatively as open.
        }
      }
      return false;
    }
  } catch {
    // Table absent on an older schema; fall through to v1 table check.
  }
  try {
    const v1 = db.prepare(
      "SELECT settled_at, archived_at, deleted_at FROM projection_threads WHERE thread_id = ?",
    ).get(safeId) as { settled_at?: unknown; archived_at?: unknown; deleted_at?: unknown } | undefined;
    checkedAnyTable = true;
    if (v1 !== undefined) {
      return nonEmptyTimestamp(v1.settled_at) || nonEmptyTimestamp(v1.archived_at) || nonEmptyTimestamp(v1.deleted_at);
    }
  } catch {
    // Table absent.
  }
  return checkedAnyTable;
}

async function openEpisodeTail(
  harness: HarnessType,
  conversationId: ConversationId,
  ctx: Context,
): Promise<EntryId | undefined> {
  if ((await harness.snapshot(LiveDoc, conversationId, ctx))?.run !== undefined) return undefined;
  const conversation = await harness.conversation(conversationId, ctx);
  if (conversation === undefined) return undefined;
  const [latest] = (await conversation.entries({ order: "descending" }, 1, undefined, ctx)).items;
  if (latest === undefined || latest.kind === ResetEntry.kind) return undefined;
  return latest.id;
}

export function startSeshArchiveEpisodeCloser(options: SeshArchiveCloserOptions): SeshArchiveCloser {
  const { seshSessionsDir, t3StateDbPath, harness, context } = options;
  let closed = false;
  let inFlight: Promise<void> | undefined;

  const sweep = async (ctx: Context): Promise<void> => {
    if (closed) return;
    const hasSeshDir = seshSessionsDir !== undefined && await directoryExists(seshSessionsDir);
    const hasT3Db = t3StateDbPath !== undefined && await fileExists(t3StateDbPath);
    if (!hasSeshDir && !hasT3Db) return;

    const acpSessions = (await options.sessions(ctx)).filter((s) => s.sessionKey.startsWith("acp:"));
    if (acpSessions.length === 0) return;

    let t3Db: DatabaseSync | undefined;
    try {
      for (const session of acpSessions) {
        if (closed) return;
        try {
          const doc = await harness.snapshot(AcpSessionDoc, session.conversationId, ctx);
          const externalId = hasSeshDir ? validExternalSessionId(doc?.externalSessionId) : undefined;
          const t3Id = hasT3Db ? validT3ThreadId(doc?.t3ThreadId) : undefined;
          if (externalId === undefined && t3Id === undefined) continue;

          // Fast check: skip already-closed or empty conversations before touching disk/SQLite.
          const expectLatest = await openEpisodeTail(harness, session.conversationId, ctx);
          if (expectLatest === undefined) continue;

          let closedExternally = false;
          if (externalId !== undefined && seshSessionsDir !== undefined) {
            closedExternally = await isSeshSessionClosed(seshSessionsDir, externalId);
          } else if (t3Id !== undefined && t3StateDbPath !== undefined) {
            if (t3Db === undefined) {
              try {
                t3Db = new DatabaseSync(t3StateDbPath, { readOnly: true });
              } catch {
                t3Db = undefined;
              }
            }
            if (t3Db !== undefined) closedExternally = isT3ThreadClosedInDb(t3Db, t3Id);
          }
          if (!closedExternally) continue;

          try {
            await options.reset(session, { expectLatest }, ctx);
          } catch (error) {
            if (error instanceof IdleRolloverStale || error instanceof ConversationBusy) continue;
            throw error;
          }
        } catch (error) {
          if (!closed) options.report(error);
        }
      }
    } finally {
      try { t3Db?.close(); } catch {}
    }
  };

  const runSweep = (ctx: Context = context): Promise<void> => {
    if (closed) return Promise.resolve();
    if (inFlight !== undefined) return inFlight;
    inFlight = sweep(ctx).catch((error) => {
      if (!closed) options.report(error);
    }).finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const timer = setInterval(() => {
    void runSweep(context);
  }, options.sweepMs ?? SESH_ARCHIVE_LIMITS.sweepMs);
  timer.unref?.();

  // Run one initial pass after open so sessions archived/settled while the gateway was down close promptly.
  void runSweep(context);

  return {
    sweepNow: (ctx?: Context) => runSweep(ctx ?? context),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      await inFlight?.catch(() => undefined);
    },
  };
}

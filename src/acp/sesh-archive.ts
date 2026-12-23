import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord";
import {
  ConversationBusy,
  LiveDoc,
  ResetEntry,
  type ConversationId,
  type EntryId,
  type Harness as HarnessType,
} from "@earendil-works/pi-durable";
import { IdleRolloverStale, type IdleRolloverReset } from "../history/idle-rollover.js";
import type { HistoryChatSession } from "../history/scope.js";
import { AcpSessionDoc, validExternalSessionId } from "./project-context.js";

/**
 * Sesh session-archive / deletion episode closer for ACP conversations.
 *
 * ACP sessions do not use idle rollover because each Sesh thread is a dedicated project/topic
 * conversation. Instead, when `acp.seshSessionsDir` is explicitly configured and Sesh archives
 * (`info.archivedAt` set in `session.json`) or deletes a session (its `session.json` is removed
 * while `seshSessionsDir` itself still exists), this host commits a native `pi.reset` on the
 * corresponding `acp:<sessionId>` conversation. That closes the episode cleanly so episode
 * summaries and memory digestion process the conversation without wiping context on normal
 * restarts or idle pauses.
 */

export const SESH_ARCHIVE_LIMITS = Object.freeze({
  sweepMs: 60_000,
  maxSessionJsonBytes: 512 * 1024,
});

export interface SeshArchiveCloserOptions {
  readonly seshSessionsDir: string;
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
    const archivedAt = info?.archivedAt ?? raw?.archivedAt;
    return typeof archivedAt === "number" && Number.isFinite(archivedAt) && archivedAt > 0;
  } catch {
    return false;
  }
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
  const { seshSessionsDir, harness, context } = options;
  let closed = false;
  let inFlight: Promise<void> | undefined;

  const sweep = async (ctx: Context): Promise<void> => {
    if (closed) return;
    // Never treat ENOENT as deleted if Sesh's sessions root directory itself is absent or unmounted.
    if (!await directoryExists(seshSessionsDir)) return;
    const acpSessions = (await options.sessions(ctx)).filter((s) => s.sessionKey.startsWith("acp:"));
    for (const session of acpSessions) {
      if (closed) return;
      try {
        const doc = await harness.snapshot(AcpSessionDoc, session.conversationId, ctx);
        const externalId = validExternalSessionId(doc?.externalSessionId);
        if (externalId === undefined) continue;
        // Fast check: skip already-closed or empty conversations before touching disk.
        const expectLatest = await openEpisodeTail(harness, session.conversationId, ctx);
        if (expectLatest === undefined) continue;
        if (!await isSeshSessionClosed(seshSessionsDir, externalId)) continue;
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

  // Run one initial pass after open so sessions archived while the gateway was down close promptly.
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

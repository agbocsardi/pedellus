/**
 * Shared read-only history query/result DTOs. Domain modules (history index, memory recall,
 * terminal, local protocol and the gateway contract) agree on these shapes without cross-importing
 * their implementations.
 */
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";

export type HistoryScope = "messages" | "tools" | "all";

export type HistoryRole = "user" | "assistant";

/**
 * Opaque continuation state, not authorization.
 *
 * It is bound to the normalized query, index generation, caller-supplied store
 * identity, mapped conversation-ID set, source coverage boundary, and the last
 * indexed document. A continuation is rejected when the query/scope changes, the
 * derived index or store identity is replaced, the session mapping changes, the
 * mapped set no longer contains the source, or the source entry at the boundary
 * no longer matches its fingerprint. Entries appended after the first page have
 * higher entry IDs and are excluded from that continuation; start a fresh query
 * to include them.
 */
export interface HistoryCursor {
  readonly version: 1;
  readonly querySha256: string;
  readonly generation: string;
  /** Hash of the mapped conversation-ID set captured on the first page. */
  readonly mappingSha256: string;
  /** Highest indexed source entry ID that this chain may return. */
  readonly boundaryEntryId: number;
  readonly lastEntryId: number;
  readonly lastDocumentId: number;
  readonly lastEntryFingerprint: string;
  /** BM25 score of the boundary row when `order === "relevance"`. */
  readonly lastScore?: number;
}

export type HistorySearchOrder = "relevance" | "newest" | "oldest";

export interface HistoryQuery {
  /**
   * Token/prefix terms; FTS `unicode61` tokenization applies, and the last term
   * may extend to a longer word beginning with it. This is not literal substring
   * matching. Terms must occur in the same chunk; the 256-unit overlap reduces but
   * does not eliminate chunk-boundary misses. Contiguous CJK runs are one token,
   * so only a full run or a prefix of it matches. Overlapping chunks can yield
   * multiple hits for one part; dedupe with `(entryId, partIndex)` and treat each
   * excerpt as a chunk fragment. Chunks are cut on code-unit boundaries, so a
   * prefix match can be a fragment of a longer word that the cut split. Empty text
   * browses the scope.
   */
  readonly text?: string;
  /** Default `messages`. `tools` is tools only; `all` is messages plus tools. */
  readonly scope?: HistoryScope;
  /**
   * Message roles to include; rejected for `tools`. In `all`, this filters message
   * records only and tool records are always included.
   */
  readonly roles?: readonly HistoryRole[];
  /** Result ordering: `newest` (default), `oldest`, or `relevance` (BM25, text queries only). */
  readonly order?: HistorySearchOrder;
  /** Enable safe FTS5 operators (`"phrase"`, `OR`, `AND`, `NOT`, `NEAR(...)`, `prefix*`). */
  readonly operators?: boolean;
  readonly limit?: number;
  readonly cursor?: HistoryCursor;
}

export interface HistoryHit {
  readonly conversationId: ConversationId;
  readonly sessionKey: string;
  readonly entryId: EntryId;
  readonly entryKind: string;
  readonly role: HistoryRole | "tool";
  readonly toolName?: string;
  /** Tool call identity, when this hit came from a tool call or its result. */
  readonly toolCallId?: string;
  readonly timestamp?: number;
  /** Entry ID that begins the reset-delimited episode containing this record. */
  readonly episodeStartEntryId: EntryId;
  /** Bounded excerpt from one indexed chunk; matches are wrapped in `[...]`. */
  readonly excerpt: string;
  readonly excerptTruncated: boolean;
  /** Full source body length in UTF-16 code units before chunking. */
  readonly bodyLength: number;
  /** Message/tool part ordinal within the source entry. */
  readonly partIndex: number;
  /** Chunk ordinal within this message/tool part. */
  readonly chunkIndex: number;
  /** UTF-16 code-unit offset of this chunk's start in the full body. */
  readonly charStart: number;
  /** True when indexing omitted part of this message/tool text (chunks or argument cap). */
  readonly bodyTruncated: boolean;
}

export interface HistorySyncReport {
  /** Source entries examined by this search's reconciliation pass. */
  readonly entriesScanned: number;
  /** Source entries newly indexed by this pass (entries, not documents). */
  readonly entriesIndexed: number;
  readonly entryLimit: number;
  /** Approximate UTF-16 bytes prepared for indexed documents. */
  readonly bytesPrepared: number;
  readonly byteLimit: number;
  readonly elapsedMs: number;
  readonly timeLimitMs: number;
  /** False when a bound stopped reconciliation before the source caught up. */
  readonly caughtUp: boolean;
}

export interface HistoryCoverage {
  /** Mapped sessions considered after task-owned/forked exclusions. */
  readonly sessions: number;
  /** Host cap on mapped sessions accepted by one search. */
  readonly sessionLimit: number;
  /** Sessions with at least one indexed message or tool record, i.e. chat history. */
  readonly chatSessions: number;
  /** Sessions with committed index progress. */
  readonly indexedSessions: number;
  /** Source entries represented by the index, summed over mapped sessions. */
  readonly indexedEntries: number;
  /** Message/tool parts with omitted text (chunk cap or bounded tool arguments). */
  readonly truncatedParts: number;
  /** Entries carrying ContextEdit overrides; raw-entry search does not project them. */
  readonly editsUnsupported: number;
  /** Committed reset boundaries recorded for mapped sessions. */
  readonly resetBoundaries: number;
  /** Entries at or below this ID were eligible for this page. */
  readonly boundaryEntryId: number;
  /** Lag count only, bounded by `maxPendingScanEntries`; zero does not imply `complete`. */
  readonly pendingEntries: number;
  /** False when the pending count hit its bound and is a lower bound. */
  readonly pendingComplete: boolean;
  /**
   * The authoritative completeness signal. True only when reconciliation caught
   * up, no lag was observed, no text was omitted and no unsupported edits exist.
   * `pendingEntries === 0` alone is not sufficient (pending may be capped at zero,
   * or omitted text/edits may remain).
   */
  readonly complete: boolean;
  readonly malformedEntries: number;
  readonly malformedMessages: number;
  readonly sync: HistorySyncReport;
}

export interface HistoryPage {
  readonly hits: readonly HistoryHit[];
  readonly next?: HistoryCursor;
  readonly coverage: HistoryCoverage;
}

/**
 * Serialize a continuation as one opaque, copyable token. The token is host state,
 * not authorization: `decodeHistoryCursor` validates its shape and the search
 * re-checks every binding (query, index generation, store identity, mapping,
 * source entry) before using it.
 */

export interface HistorySummaryCursor {
  readonly version: 1;
  readonly querySha256: string;
  readonly generation: string;
  readonly mappingSha256: string;
  readonly snapshotSummaryId: number;
  /** Rows eligible in the captured snapshot; a later deletion or replacement changes this count. */
  readonly snapshotRows: number;
  readonly lastSummaryId: number;
  readonly lastStartEntryId: number;
  readonly lastConversationId: number;
  readonly lastFingerprint: string;
  /** BM25 score of the boundary row when `order === "relevance"`. */
  readonly lastScore?: number;
}

export interface HistorySummaryQuery {
  /**
   * Token/prefix terms over readiness-checked summary titles and bodies. Empty browses the newest
   * ready summaries. Same FTS `unicode61` tokenizer and last-term-prefix rule as raw search; this
   * is not substring matching.
   */
  readonly text?: string;
  /** Result ordering: `newest` (default), `oldest`, or `relevance` (BM25, text queries only). */
  readonly order?: "relevance" | "newest" | "oldest";
  /** Enable safe FTS5 operators (`"phrase"`, `OR`, `AND`, `NOT`, `NEAR(...)`, `prefix*`). */
  readonly operators?: boolean;
  readonly limit?: number;
  readonly cursor?: HistorySummaryCursor;
}

/** One ready derived episode summary discovered across mapped chat conversations. */
export interface HistorySummaryHit {
  readonly conversationId: ConversationId;
  readonly sessionKey: string;
  readonly startEntryId: EntryId;
  readonly endEntryId: EntryId;
  readonly resetEntryId: EntryId | null;
  readonly summarizerVersion: number;
  readonly title: string | null;
  /** Bounded excerpt from the indexed title/body; matches are wrapped in `[...]`. */
  readonly excerpt: string;
  readonly excerptTruncated: boolean;
  /** Indexed summary body length in UTF-16 code units. */
  readonly summaryLength: number;
  readonly completedAtMs: number | null;
  readonly sourceEntries: number;
  readonly sourceMessages: number;
  readonly sourceToolResults: number;
  readonly sourceTruncatedEntries: number;
  readonly coverageComplete: boolean;
  /** The index stored only the leading text of an oversize summary. */
  readonly summaryTruncated: boolean;
}

export interface HistorySummarySyncReport {
  /** False when the bounded message/episode reconciliation did not catch up before the sweep. */
  readonly caughtUp: boolean;
  /** Closed episodes known to the index for mapped chats (current open episodes excluded). */
  readonly episodesKnown: number;
  /** Episodes whose stored summary state was re-read by this pass. */
  readonly episodesChecked: number;
  readonly summariesReady: number;
  readonly summariesNotReady: number;
  /** No stored episode/summary record: an empty episode or a catalog that has not recorded it yet. */
  readonly summariesMissing: number;
  readonly summariesMalformed: number;
  /** Stored summary documents that could not be read at all; their last good row is kept. */
  readonly summariesUnreadable: number;
  /** Indexed summary rows removed because the authoritative record is no longer ready/readable. */
  readonly summariesRemoved: number;
  /** Summaries whose indexed text was clamped by the index bounds. */
  readonly summariesTruncated: number;
  /** New rows not stored because the whole-index byte budget was reached. */
  readonly summariesOmitted: number;
  readonly sessionsSwept: number;
  /** Sessions whose known closed episodes were not all re-checked in this pass. */
  readonly sessionsPending: number;
  readonly readLimit: number;
  readonly byteLimit: number;
  readonly elapsedMs: number;
  readonly timeLimitMs: number;
  /** False when this host did not wire a summary source; no summary rows are read or written. */
  readonly available: boolean;
  /** False when the summary tables could not be created; message search still works. */
  readonly indexReady: boolean;
}

export interface HistorySummaryCoverage {
  readonly sessions: number;
  readonly sessionLimit: number;
  readonly chatSessions: number;
  /** Ready summary rows indexed for mapped chat conversations. */
  readonly summariesIndexed: number;
  /** Closed episodes known to the index, excluding each conversation's current open episode. */
  readonly episodesKnown: number;
  /**
   * True only when this pass re-checked every known closed episode, no indexed summary text was
   * clamped or omitted, no stored summary was unreadable or malformed and episode reconciliation
   * caught up. A bounded sweep never claims completeness; `episodesChecked` reports its coverage.
   */
  readonly complete: boolean;
  readonly available: boolean;
  /** False when summary tables could not be created; raw message/tool search is unaffected. */
  readonly indexReady: boolean;
  /** True when no summary row was indexed or replaced after this page's snapshot. */
  readonly snapshotCurrent: boolean;
  /** Rows written after this snapshot and therefore excluded from this page/continuation. */
  readonly summariesAfterSnapshot: number;
  /** UTF-8 bytes of indexed summary bodies. */
  readonly indexBytes: number;
  /** True when the whole-index budget is reached, so new summaries cannot be added until a rebuild. */
  readonly indexFull: boolean;
  readonly sync: HistorySummarySyncReport;
}

export interface HistorySummaryPage {
  /** Newest episode first by start entry ID, then conversation ID. */
  readonly hits: readonly HistorySummaryHit[];
  readonly next?: HistorySummaryCursor;
  readonly coverage: HistorySummaryCoverage;
}

/** Serialize a summary-search continuation as one opaque, copyable token. */

/** A ready summary, already validated against its episode document. */
export interface HistorySummarySnapshot {
  readonly startEntryId: EntryId;
  readonly resetEntryId: EntryId | null;
  readonly endEntryId: EntryId;
  readonly summarizerVersion: number;
  readonly title: string | null;
  readonly summary: string;
  /** The stored text was clamped to {@link HISTORY_SUMMARY_READ_LIMITS.maxSummaryChars}. */
  readonly summaryTruncated: boolean;
  readonly completedAtMs: number | null;
  /** Episode counts as the catalog recorded them. */
  readonly sourceEntries: number;
  readonly sourceMessages: number;
  readonly sourceToolResults: number;
  /** Entries the summary pass shortened per-entry; the range itself was still covered. */
  readonly sourceTruncatedEntries: number;
  /** False when the summary pass did not read the whole recorded episode range. */
  readonly coverageComplete: boolean;
}

/** Catalog lifecycle of an episode that has no readable ready summary. */
export type HistorySummaryStatus = "open" | "pending" | "failed";

export type HistorySummaryView =
  | { readonly state: "ready"; readonly status: "ready"; readonly snapshot: HistorySummarySnapshot }
  | { readonly state: "not-ready"; readonly status: HistorySummaryStatus }
  | { readonly state: "missing" }
  | { readonly state: "malformed" }
  /** The stored document could not be read at all; distinct from a stored shape that is unreadable. */
  | { readonly state: "unreadable" };



export const HISTORY_INDEX_LIMITS = Object.freeze({
  /** Normalized query text bound in Unicode code points. */
  maxQueryChars: 500,
  /** Distinct FTS terms considered from one query. */
  maxQueryTerms: 16,
  /** Longest one FTS term after extraction. */
  maxQueryTermChars: 64,
  defaultPageSize: 20,
  maxPageSize: 50,
  /** Mapped chat sessions accepted by one search. */
  maxMappedSessions: 256,
  /** FTS chunk size in JavaScript UTF-16 code units. */
  chunkChars: 8_000,
  /** Overlap between adjacent chunks, reducing (not eliminating) boundary misses. */
  chunkOverlapChars: 256,
  /** Bounded canonical JSON for tool arguments; larger arguments are visibly truncated. */
  maxToolArgumentChars: 1_000_000,
  /** Bounded canonical content used only for the source-entry fingerprint. */
  maxFingerprintChars: 1_000_000,
  /** Searchable chunks extracted from one entry; later chunks are counted as truncated. */
  maxDocumentsPerEntry: 64,
  /** Entries requested from one Durable scan. */
  entriesPerScan: 5,
  /** Entries examined by one search's reconciliation pass. */
  maxEntriesPerSync: 500,
  /** Approximate UTF-16 bytes prepared for one reconciliation pass. */
  maxPassBytes: 8 * 1024 * 1024,
  /** Wall-clock budget for one reconciliation pass before it yields a lagging result. */
  maxPassMs: 1_500,
  /** Unindexed entries counted for the lag report before reporting a lower bound. */
  maxPendingScanEntries: 100,
  /** Excerpt size for an empty (browse) query. */
  excerptChars: 280,
  /** Opaque cursor token accepted from a host or model-facing caller. */
  maxCursorTokenChars: 4_096,
  /** FTS snippet token window for a matched query. */
  snippetTokens: 24,
});

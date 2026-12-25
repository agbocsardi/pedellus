import { MEMORY_TOOL_NAMES } from "../types/tool-names.js";
export interface SqlViewDescription {
  readonly name: string;
  readonly scope: "mapped-chats" | "owner-diagnostics";
  readonly description: string;
  readonly columns: readonly string[];
  readonly sampleRows: readonly Record<string, unknown>[];
}

export interface MemorySqlResult {
  readonly mode: "describe" | "sql";
  readonly columns?: readonly string[];
  readonly rows?: readonly Record<string, unknown>[];
  readonly rowCount?: number;
  readonly truncated?: boolean;
  readonly views?: readonly SqlViewDescription[];
  readonly diagnosticsEnabled: boolean;
  readonly coverage: MemoryCoverage;
  readonly freshness: Readonly<Record<string, unknown>>;
}


import type { Context } from "@earendil-works/chord";
import type { ConversationId, Cursor, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type {
  HistoryPage,
  HistoryQuery,
  HistorySummaryPage,
  HistorySummaryQuery,
  HistorySummaryView,
} from "../types/history.js";


export type MemoryTarget = "notes" | "episodes" | "messages" | "tools" | "sql";
export type MemoryProvenance = "native" | "imported" | "unknown";
export interface MemoryTimeFilter { readonly from?: string; readonly to?: string }
/** Fields combine with AND; values within a nonempty list combine with OR. */
export interface MemoryFilter {
  readonly sessions?: readonly string[];
  readonly channel?: readonly string[];
  readonly provenance?: readonly MemoryProvenance[];
  readonly time?: MemoryTimeFilter;
  readonly episodes?: readonly string[];
  readonly state?: readonly ("open" | "closed")[];
  readonly roles?: readonly ("user" | "assistant")[];
  readonly toolNames?: readonly string[];
  readonly kinds?: readonly ("call" | "result")[];
  readonly pathPrefix?: string;
  readonly description?: readonly string[];
}
export type MemorySearchOrder = "relevance" | "oldest" | "newest";
export interface MemoryQuery {
  readonly target: MemoryTarget;
  readonly query?: string;
  readonly filter?: MemoryFilter;
  readonly order?: MemorySearchOrder;
  readonly limit?: number;
  readonly cursor?: string;
}
export interface MemoryReadQuery {
  readonly ref: string;
  readonly view?: "summary" | "transcript";
  readonly radius?: number;
  readonly cursor?: string;
  readonly limit?: number;
}
/** Opaque encoded identifiers, never capabilities. Selectors are backend-validated. */
export interface MemoryRef {
  readonly version: 1;
  readonly storeId: string;
  readonly kind: "note" | "episode" | "summary" | "message" | "tool";
  readonly session?: string;
  readonly episodeStart?: number;
  readonly entryId?: number;
  readonly messageIndex?: number;
  readonly blockIndex?: number;
  readonly path?: string;
  readonly fingerprint?: string;
}
export interface MemoryTime {
  readonly from: string | null;
  readonly to: string | null;
  readonly undated: number;
}
export interface MemoryCoverage {
  readonly complete: boolean;
  readonly unreadable: number;
  readonly undated: number;
  readonly [key: string]: unknown;
}
export interface MemoryHit {
  readonly ref: string;
  readonly episodeRef?: string;
  readonly source: { readonly target: MemoryTarget; readonly session?: string; readonly channel?: string | null; readonly provenance?: MemoryProvenance; readonly path?: string; readonly entryId?: number; readonly entryKind?: string; readonly role?: string; readonly toolName?: string; readonly kind?: string };
  readonly time: MemoryTime;
  readonly excerpt: string;
  readonly preview: boolean;
  readonly coverage: MemoryCoverage;
  readonly generatedAt?: string | null;
  readonly updatedAt?: string | null;
  readonly title?: string | null;
  readonly state?: "open" | "closed";
}
export interface MemoryPage {
  readonly hits: readonly MemoryHit[];
  readonly cursor?: string;
  /** Exhaustion of the frozen enumeration/query, not index freshness. */
  readonly complete: boolean;
  readonly coverage: MemoryCoverage;
  readonly freshness: Readonly<Record<string, unknown>>;
  readonly phase?: "preparing" | "reading";
  /** Structured SQL output when `target === "sql"`. */
  readonly sql?: {
    readonly mode: "describe" | "sql";
    readonly columns?: readonly string[];
    readonly rows?: readonly Record<string, unknown>[];
    readonly rowCount?: number;
    readonly truncated?: boolean;
    readonly views?: readonly unknown[];
    readonly diagnosticsEnabled: boolean;
  };
}
export interface MemoryReadPage {
  readonly ref: string;
  readonly view?: "summary" | "transcript";
  /** Lossless fragment of the selected textual resource or canonical JSON transcript. */
  readonly content: string;
  readonly cursor?: string;
  readonly complete: boolean;
  readonly coverage: MemoryCoverage;
  readonly updatedAt?: string | null;
  readonly notice?: string;
}
export interface MemorySession {
  readonly sessionKey: string;
  readonly conversationId: ConversationId;
  readonly channel: string | null;
}
export interface MemoryScope {
  readonly storeId: string;
  readonly workspaceRoot: string;
  readonly memoryFiles: readonly string[];
  readonly sessions: readonly MemorySession[];
  /** True only for authenticated foreground owner chats; never for workers or scheduled runs. */
  readonly diagnosticsAllowed?: boolean;
}
/** All callbacks are read-only and revalidate mapped-chat scope at the gateway boundary. */
export interface MemoryHost {
  scope(caller: ConversationId, context: Context, operation: typeof MEMORY_TOOL_NAMES[number]): Promise<MemoryScope>;
  entries(session: string, query: { readonly minEntryId?: EntryId; readonly maxEntryId?: EntryId; readonly order?: "ascending" | "descending" }, limit: number, cursor: Cursor | undefined, context: Context): Promise<{ readonly items: readonly EntryRecord[]; readonly next?: Cursor }>;
  summary(session: string, episodeStart: number, context: Context): Promise<HistorySummaryView>;
  search(query: HistoryQuery, context: Context): Promise<HistoryPage>;
  searchSummaries(query: HistorySummaryQuery, context: Context): Promise<HistorySummaryPage>;
  sql?(sql: string, scope: MemoryScope, limit: number | undefined, context: Context): Promise<MemorySqlResult>;
}
export interface MemoryBackend {
  search(query: MemoryQuery, scope: MemoryScope, context: Context): Promise<MemoryPage>;
  browse(query: MemoryQuery, scope: MemoryScope, context: Context): Promise<MemoryPage>;
  read(query: MemoryReadQuery, ref: MemoryRef, scope: MemoryScope, context: Context): Promise<MemoryReadPage>;
  close?(): void;
}
export interface MemoryService {
  search(caller: ConversationId, query: unknown, context: Context): Promise<MemoryPage>;
  browse(caller: ConversationId, query: unknown, context: Context): Promise<MemoryPage>;
  read(caller: ConversationId, query: unknown, context: Context): Promise<MemoryReadPage>;
  close(): void;
}

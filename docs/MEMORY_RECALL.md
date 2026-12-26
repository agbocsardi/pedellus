# Memory recall tools

The model-facing memory surface is three read-only tools: `memory_search`,
`memory_browse`, and `memory_read`. They search workspace notes and mapped-chat
history, browse episodes, and read a selected source. They do not call a model,
perform web research or retrieval waterfalls, create an archive, or change the
transcript or workspace.

These are distinct from the legacy `Gateway.history*` SDK/local APIs and their
existing tests. The legacy model-facing `history` tool is not the replacement
contract; see [legacy history implementation and evidence](./HISTORY.md).

## Search and browse

`memory_search` requires `target` (`notes`, `episodes`, `messages`, `tools`, or `sql`) and non-empty `query`; `memory_browse` requires `target` (`notes`, `episodes`, `messages`, or `tools`) and does not accept `query`. Both accept `filter`, `limit` (1–100 hits; 1–200 rows for `sql`),
and an opaque `cursor` (not used by `sql`). Browse accepts `order: "oldest" | "newest"`; search on `notes`, `messages`, `tools`, and `episodes` accepts `order: "relevance" | "newest" | "oldest"` (default `"relevance"`, using SQLite FTS5 `bm25()`) and safe FTS5 operators (`"exact phrase"`, `OR`, `AND`, `NOT`, `NEAR(a b, N)`, `prefix*`, balanced parentheses). Plain words with no operators keep last-term prefix matching. Both model-facing tools default to 8 hits (50 rows for `sql`); direct gateway SDK calls default
to 20. A continuation
repeats the same target, query/filter and mode, adding the returned cursor.

```ts
memory_search({
  "target": "messages",
  "query": "deployment rollback",
  "filter": {
    "sessions": ["telegram:private:42"],
    "roles": ["user", "assistant"],
    "time": { "from": "2026-01-01T00:00:00Z", "to": "2026-02-01T00:00:00Z" }
  },
  "limit": 10
})

memory_search({
  "target": "notes",
  "query": "backup location",
  "filter": { "pathPrefix": "memory/projects", "description": ["backup", "storage"] }
})

memory_browse({
  "target": "episodes",
  "order": "oldest",
  "filter": { "sessions": ["cli:main"], "state": ["open", "closed"] }
})

memory_search({
  "target": "tools",
  "query": "git status",
  "filter": { "toolNames": ["bash"], "kinds": ["call", "result"] }
})
```

Filters combine across fields with **AND**. Values in each non-empty list combine
with **OR**. Empty lists are invalid. Supported filters depend on the target:

| Target | Applicable filter keys |
| --- | --- |
| `notes` | `pathPrefix`, `description` |
| `episodes` | `sessions`, `channel`, `provenance`, `time`, `episodes`, `state` |
| `messages` | episode keys, plus `roles` |
| `tools` | episode keys, plus `toolNames`, `kinds` |

Here, “episode keys” means `sessions`, `channel`, `provenance`, `time`, `episodes`,
and `state`. `provenance` values are `native`, `imported`, or `unknown`; `state`
values are `open` or `closed`; `roles` are `user` or `assistant`; and `kinds` are
`call` or `result`. `time` accepts `from` and/or `to` as ISO timestamps with an
explicit timezone, seconds and at most millisecond precision. The interval is
half-open: `[from, to)`. Unknown source timestamps stay undated; import or index
time is not substituted for conversation time.

Episode browse includes open and unsummarized episodes. Episode search searches
summaries only; it does not generate missing summaries. Summary `generatedAt` is
reported separately from the episode's conversation-time range. Coverage reports
shortened/omitted counts and other limitations; do not treat an excerpt or summary
as the complete source.

## Tool output shape

The tool's structured output is the page itself: search/browse return
`{ hits, cursor?, complete, coverage, freshness }`, and read returns
`{ ref, view?, content, cursor?, complete, coverage }`. In Code Mode, chain the
returned hit directly:
`const hits = await tools.memory_search(...); await tools.memory_read({ ref: hits.hits[0].ref })`.
There is no `.result` wrapper and
no JSON parsing. The text result is JSON with a `notice` plus the same page fields.
Permission failures remain tool errors, not empty pages.

Original message/tool hits include `source.entryKind`, the authoritative Durable
entry kind. In particular, `pi.user` is an owner message whereas
`nanobot.cron` is scheduled input; both can project to role `user`.
Do not count scheduled prompts as owner activity. This is source metadata, not
an additional filter or an authority grant.

All current conversation provenance is `unknown`; there is no importer marker yet.
Do not infer `native` or `imported` from source or index timestamps.

## Reading a hit

A hit's opaque `ref` selects the source to read. References are store-bound
identifiers, **not grants**: every call is checked against the caller's current
mapped-chat scope, and a ref from another store is rejected. Do not construct or
modify refs; pass them back unchanged.

```ts
memory_read({ "ref": "<hit.ref>" })
memory_read({ "ref": "<hit.ref>", "radius": 2 })
memory_read({ "ref": "<hit.ref>", "view": "transcript", "limit": 8000 })
memory_read({ "ref": "<hit.ref>", "cursor": "<previous-page.cursor>", "limit": 8000 })
```

`view` is `summary` or `transcript` and applies to episode/summary refs; notes and
individual message/tool refs are read in their natural view. For `message` and `tool`
refs, `radius` (`0–10`, default `0`) returns up to `radius` displayable entries before
and after the hit within the same episode (stopping at `pi.reset` boundaries) and marks
the matched hit with `selected: true`. Reads return lossless
pages of the selected text resource or canonical JSON transcript, 2–8,000
characters each, with a cursor when more remains. Note hits and reads also report
filesystem `updatedAt` (`YYYY-MM-DD`) separately from conversation `time`. Continue with the same ref and
view. Page `complete` means that enumeration/read is exhausted; coverage has its
own completeness and reports unreadable and undated sources separately from
freshness.

## Scoped read-only SQL (`target: "sql"`) and full-store CLI (`pedellus db`)

`memory_search({ target: "sql", query: "DESCRIBE" })` lists the available scoped views
(and, for foreground owner chats, the attached raw `durable.*` tables from `nanobot.sqlite`).
Passing a single read-only `SELECT` (or `WITH ... SELECT`) statement runs against an ephemeral
`:memory:` SQLite connection with `nanobot-history-index.sqlite` and `nanobot.sqlite` attached
read-only (`mode=ro`), `PRAGMA query_only = ON`, `enableDefensive(true)`, and a `setAuthorizer()`
policy allowing only `SELECT`, `json_each`/`json_tree`, pure read-only functions, mapped-chat
views, and (for foreground owner chats) all raw tables in `durable` (blocking writes, DDL,
`PRAGMA`, `ATTACH`, `LOAD_EXTENSION`, raw `hist` base tables, and `RECURSIVE` CTEs). Returned
cells redact configured env-referenced secret values and high-confidence credential patterns.

- **Mapped-chat views (all authorized callers):** `sessions`, `episodes`, `messages`, `tools`, `notes`
  (strictly filtered to the caller's mapped-chat / workspace scope; no raw `conversation_id`).
- **Owner-only full-store read-only SQL (foreground owner chats and local owner CLI `pedellus db describe|query`, never workers or cron runs):**
  `durable_tasks`, `durable_errors`, and direct read-only access to every table in `nanobot.sqlite`
  (`durable.conversations`, `durable.entries`, `durable.tasks`, `durable.submissions`,
  `durable.documents`, `durable.document_revisions`, `durable.record_ids`, `durable.durable_metadata`,
  `durable.durable_schema`, `durable.sqlite_master`; or unqualified in `pedellus db query`).

SQL results return `{ hits: [], complete, coverage, freshness, sql: { mode, columns?, rows?, rowCount?, truncated?, views?, diagnosticsEnabled } }`.

## Snapshot, freshness, and notes

Search/browse pagination uses a frozen first-page manifest and transcript
high-water boundary. Page `complete` reports exhaustion of that frozen query;
`coverage.complete`, `freshness`, unreadable counts, and undated counts are
separate signals. A notes query first prepares its bounded filesystem manifest;
`phase: "preparing"` with no hits means continue with its cursor until reading
begins. Pagination describes exhaustion of that frozen query, not whether the
underlying index or source is fresh. Freshness and completeness are separate
metadata. Notes snapshots and read continuations are bounded gateway state with a
ten-minute lifetime; refs can be passed again after restart, but an expired snapshot
cursor must be restarted. A changed note is refused rather than read as if it still
matched the old hit.

Notes are discovered and read on Linux through pinned directory/file descriptors. The `notes`
target covers `memory/**/*.md`, including `memory/system/`, plus only the
explicitly configured `workspaceContext.memoryFiles`. It does not imply other
workspace files are searchable. `memory_search(target: "notes")` incrementally indexes
Markdown sections into the disposable sidecar (`nanobot-history-index.sqlite`, keyed by
workspace scope) and searches them with FTS5 (`unicode61 remove_diacritics 2`) and
weighted BM25 (`description` and `heading_path` weighted above `body`, with no automatic
age penalty), returning matching passage snippets, headings, and `updatedAt`. `memory_read`
still reads verbatim from the authoritative Markdown file on disk with fingerprint verification.
Note browse is deterministic path order (or reverse path order for `newest`).

## Authority and availability

The tools are read-only and do not grant shell or filesystem write access. They are
enabled by default for authenticated mapped chats; SDK `agentHistory: false`
opts out of these model-facing tools. This switch does not remove legacy
`Gateway.history*` SDK/local APIs or their existing tests. Ordinary workers receive
only named memory tools captured in their authority; enabling memory recall later
does not widen an existing worker capture. An isolated scheduled run receives the
tools only as an exact per-run capture from its authenticated origin (no
scheduling, worker, channel, classifier or Code Mode authority comes with them):
every call rechecks that durable capture against the origin and the current
recall grant, so a narrowed config denies and reopening prunes it. No root, fork,
raw, or other task-owned conversation gains
mapped-chat history authority through a ref, and an automation conversation gains
none between runs.

This document specifies the approved interface and intended semantics. It makes
no claim of live-model usefulness, production migration, or deployment acceptance.

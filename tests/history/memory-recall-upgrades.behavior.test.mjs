import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { parseConfig } from "../../dist/config/index.js";
import { loadMemoryContext } from "../../dist/context/memory.js";
import { formatProactiveMemoryHint } from "../../dist/context/proactive-memory.js";
import { compileFtsQuery } from "../../dist/shared/fts-query.js";
import { LOCAL_RESULT_CHECKS, LOCAL_OPERATOR_METHODS } from "../../dist/interfaces/local/protocol.js";
import { DatabaseSync } from "node:sqlite";
import { redactSqlSecrets, runMemorySqlQuery, runStoreSqlQuery } from "../../dist/history/sql-query.js";
import { openGateway } from "../../dist/gateway/index.js";

function extractMemoryOutput(request, toolName) {
  const messages = request.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "toolResult" && msg.toolName === toolName) {
      const text = msg.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      return { isError: Boolean(msg.isError), text, json: msg.isError ? undefined : JSON.parse(text) };
    }
  }
  return undefined;
}

async function openFixture(t, responses, extraConfig = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pedellus-recall-upgrades-"));
  const workspace = join(dir, "workspace");
  const dataDir = join(dir, "data");
  await mkdir(join(workspace, "memory", "projects"), { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const requests = [];
  let responseIndex = 0;
  const models = createModels();
  const faux = fauxProvider({
    provider: "fixture",
    models: [{ id: "synthetic", name: "Synthetic", contextWindow: 128_000, maxTokens: 4_096 }],
  });
  models.setProvider(faux.provider);
  const dispatch = (ctx) => {
    requests.push(ctx);
    faux.setResponses([dispatch]);
    const next = responses[responseIndex++];
    if (typeof next === "function") return next(ctx, requests);
    if (next !== undefined) return next;
    return fauxAssistantMessage("Done");
  };
  faux.setResponses([dispatch]);
  const config = parseConfig({
    workspace,
    dataDir,
    model: { provider: "fixture", modelId: "synthetic" },
    episodeSummary: { enabled: false },
    ...extraConfig,
  });
  const context = withAbortSignal(AbortSignal.timeout(20_000), BACKGROUND_CONTEXT);
  const gateway = await openGateway(config, context, { models });
  t.after(async () => {
    await gateway.close(BACKGROUND_CONTEXT).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, workspace, dataDir, gateway, context, requests };
}

async function sendTurn(gateway, sessionKey, text, context) {
  const conv = await gateway.conversationFor(sessionKey, context);
  const sub = await conv.submit({ type: "input", content: text }, context);
  assert.equal((await sub.wait(context)).status, "done");
  return conv;
}

test("wiki recency indicator surfaces mtime in memory context, proactive hints, and notes recall", async (t) => {
  const { workspace, gateway, context, requests } = await openFixture(t, [
    fauxAssistantMessage([fauxToolCall("memory_search", { target: "notes", query: "homelab" }, { id: "note-s" })], { stopReason: "toolUse" }),
    (ctx) => {
      const search = extractMemoryOutput(ctx, "memory_search");
      const ref = search.json.hits[0].ref;
      return fauxAssistantMessage([fauxToolCall("memory_read", { ref }, { id: "note-r" })], { stopReason: "toolUse" });
    },
    fauxAssistantMessage("Read note"),
  ]);

  const notePath = join(workspace, "memory", "projects", "homelab.md");
  await writeFile(notePath, "---\ndescription: Homelab topology\n---\nNUC + Tailscale setup.\n", "utf8");
  const fixedDate = new Date("2026-11-03T12:00:00.000Z");
  await utimes(notePath, fixedDate, fixedDate);

  const loaded = await loadMemoryContext({ workspaceRoot: workspace });
  assert.equal(loaded.entries.length, 1);
  assert.equal(loaded.entries[0].updatedAt, "2026-11-03");
  assert.match(loaded.manifest, /memory\/projects\/homelab\.md` \(topic, \d+ chars, updated 2026-11-03\): Homelab topology/);

  const hint = formatProactiveMemoryHint({
    topics: [{ path: "memory/projects/homelab.md", probability: 0.84, updatedAt: "2026-11-03" }],
    needsHistoryRecall: false,
  });
  assert.match(hint, /"memory\/projects\/homelab\.md" \(84%, updated 2026-11-03\)/);

  await sendTurn(gateway, "cli:main", "find homelab note", context);
  const searchOut = extractMemoryOutput(requests[1], "memory_search");
  assert.equal(searchOut.isError, false);
  assert.equal(searchOut.json.hits[0].updatedAt, "2026-11-03");
  const readOut = extractMemoryOutput(requests[2], "memory_read");
  assert.equal(readOut.isError, false);
  assert.equal(readOut.json.updatedAt, "2026-11-03");
});

test("FTS5 query compiler supports phrases, OR, NOT, NEAR, prefix, and rejects invalid syntax", () => {
  assert.equal(compileFtsQuery("deployment rollback", { operators: true }).match, '"deployment" "rollback"*');
  assert.equal(compileFtsQuery('"blue bottle" OR espresso', { operators: true }).match, '"blue bottle" OR "espresso"');
  assert.equal(compileFtsQuery('NEAR(homelab tailscale, 5) NOT legacy', { operators: true }).match, 'NEAR("homelab" "tailscale", 5) NOT "legacy"');
  assert.equal(compileFtsQuery("deploy* (prod OR stage)", { operators: true }).match, '"deploy"* ( "prod" OR "stage" )');
  assert.throws(() => compileFtsQuery('"unclosed', { operators: true }), /unclosed quote/i);
  assert.throws(() => compileFtsQuery("OR leading", { operators: true }), /missing a left-hand term/i);
  assert.throws(() => compileFtsQuery("(unbalanced", { operators: true }), /unbalanced parentheses/i);
  assert.throws(() => compileFtsQuery("NEAR(onlyone)", { operators: true }), /at least two terms/i);
});

test("BM25 relevance ranking, FTS5 operators, and windowed memory_read(radius) stop at episode boundaries", async (t) => {
  const { gateway, context, requests } = await openFixture(t, [
    // 1. Seed episode 1 (old high-signal message + surrounding turns)
    fauxAssistantMessage("Episode 1 intro reply"),
    fauxAssistantMessage("Noted: Blue Bottle coffee espresso ritual"),
    fauxAssistantMessage("Episode 1 outro reply"),
    // 2. Seed episode 2 (newer noisy long message mentioning coffee once + separate watchdog turn)
    fauxAssistantMessage("Episode 2 noisy ack"),
    fauxAssistantMessage("Watchdog status ok"),
    // 3. Turn 5: run BM25 relevance search, newest search, FTS5 OR search, and windowed read
    fauxAssistantMessage([
      fauxToolCall("memory_search", { target: "messages", query: "blue bottle" }, { id: "bm25-1" }),
      fauxToolCall("memory_search", { target: "messages", query: "blue bottle", order: "newest" }, { id: "newest-1" }),
      fauxToolCall("memory_search", { target: "messages", query: '"blue bottle" OR "watchdog"' }, { id: "fts-or" }),
    ], { stopReason: "toolUse" }),
    (ctx) => {
      const bm25 = extractMemoryOutput(ctx, "memory_search");
      // Pick the ref from bm25-1 tool result specifically
      const bm25Res = ctx.messages.find((m) => m.role === "toolResult" && m.toolCallId === "bm25-1");
      const parsed = JSON.parse(bm25Res.content.map((p) => p.text).join(""));
      const oldHit = parsed.hits.find((h) => h.excerpt.toLowerCase().includes("ritual") || h.excerpt.toLowerCase().includes("early"));
      assert.ok(oldHit, `expected old hit in ${JSON.stringify(parsed.hits)}`);
      assert.ok(bm25);
      return fauxAssistantMessage([
        fauxToolCall("memory_read", { ref: oldHit.ref, radius: 2 }, { id: "win-read" }),
      ], { stopReason: "toolUse" });
    },
    fauxAssistantMessage("All recall checks complete"),
  ]);

  // Episode 1
  await sendTurn(gateway, "cli:main", "Episode 1 opening line before preference", context);
  await sendTurn(gateway, "cli:main", "Blue Bottle blue bottle if out early for coffee", context);
  await sendTurn(gateway, "cli:main", "Episode 1 closing line after preference", context);

  // Reset -> closes Episode 1, opens Episode 2
  const conv = await gateway.conversationFor("cli:main", context);
  await conv.reset(undefined, context);

  // Episode 2: newer, much longer filler mentioning "blue bottle" once + separate "watchdog" message
  const filler = "ordinary filler sentence about unrelated daily errands ".repeat(30);
  await sendTurn(gateway, "cli:main", `${filler} blue bottle once ${filler}`, context);
  await sendTurn(gateway, "cli:main", "watchdog check on homelab", context);

  // Turn 5: execute searches + windowed read
  await sendTurn(gateway, "cli:main", "run recall probes", context);

  const afterSearchReq = requests.find((r) => r.messages.some((m) => m.role === "toolResult" && m.toolCallId === "bm25-1"));
  assert.ok(afterSearchReq);
  const getByCallId = (req, id) => {
    const m = req.messages.find((x) => x.role === "toolResult" && x.toolCallId === id);
    return JSON.parse(m.content.map((p) => p.text).join(""));
  };
  const bm25 = getByCallId(afterSearchReq, "bm25-1");
  const newest = getByCallId(afterSearchReq, "newest-1");
  const ftsOr = getByCallId(afterSearchReq, "fts-or");

  assert.ok(bm25.hits.length >= 2);
  // BM25 ranks the focused older message ahead of the long noisy newer one; newest puts the newer one first.
  assert.ok(bm25.hits[0].source.entryId < newest.hits[0].source.entryId,
    `BM25 top (${bm25.hits[0].source.entryId}) should be older focused hit vs newest (${newest.hits[0].source.entryId})`);
  assert.ok(ftsOr.hits.some((h) => h.excerpt.toLowerCase().includes("watchdog")));

  const afterReadReq = requests.find((r) => r.messages.some((m) => m.role === "toolResult" && m.toolCallId === "win-read"));
  assert.ok(afterReadReq);
  const winRead = getByCallId(afterReadReq, "win-read");
  const windowItems = JSON.parse(winRead.content);
  assert.ok(Array.isArray(windowItems));
  assert.ok(windowItems.some((item) => item.selected === true), "window must mark the target hit selected");
  const combined = JSON.stringify(windowItems);
  assert.match(combined, /Episode 1 opening line/);
  assert.match(combined, /Episode 1 closing line/);
  assert.doesNotMatch(combined, /watchdog check/, "windowed read must stop at pi.reset episode boundary");
});

test("memory_search target=sql supports DESCRIBE, scoped SELECT, authorizer denials, and owner-only diagnostics", async (t) => {
  const { gateway, context, requests } = await openFixture(t, [
    fauxAssistantMessage("Seeded alpha"),
    fauxAssistantMessage([
      fauxToolCall("memory_search", { target: "sql", query: "DESCRIBE" }, { id: "sql-desc" }),
      fauxToolCall("memory_search", { target: "sql", query: "SELECT session, role, text FROM messages WHERE text LIKE '%homelab_marker%' ORDER BY entry_id ASC" }, { id: "sql-sel" }),
      fauxToolCall("memory_search", { target: "sql", query: "SELECT source, kind, status FROM durable_errors LIMIT 5" }, { id: "sql-diag" }),
      fauxToolCall("memory_search", { target: "sql", query: "SELECT * FROM hist.history_documents LIMIT 1" }, { id: "sql-raw-deny" }),
      fauxToolCall("memory_search", { target: "sql", query: "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT * FROM r" }, { id: "sql-rec-deny" }),
      fauxToolCall("memory_search", { target: "sql", query: "DELETE FROM messages" }, { id: "sql-write-deny" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("SQL checks done"),
  ]);

  await sendTurn(gateway, "cli:main", "homelab_marker: upgraded NUC RAM to 32GB", context);
  await sendTurn(gateway, "cli:main", "run sql probes", context);

  const req = requests.find((r) => r.messages.some((m) => m.role === "toolResult" && m.toolCallId === "sql-desc"));
  assert.ok(req);
  const byId = (id) => {
    const m = req.messages.find((x) => x.role === "toolResult" && x.toolCallId === id);
    const text = m.content.map((p) => p.text).join("");
    return { isError: Boolean(m.isError), text, json: m.isError ? undefined : JSON.parse(text) };
  };

  const desc = byId("sql-desc");
  assert.equal(desc.isError, false);
  assert.equal(desc.json.sql.mode, "describe");
  assert.equal(desc.json.sql.diagnosticsEnabled, true);
  const viewNames = desc.json.sql.views.map((v) => v.name);
  for (const expected of ["sessions", "episodes", "messages", "tools", "notes", "durable_tasks", "durable_errors"]) {
    assert.ok(viewNames.includes(expected), `missing view ${expected} in ${viewNames}`);
  }

  const sel = byId("sql-sel");
  assert.equal(sel.isError, false);
  assert.equal(sel.json.sql.rows.length, 1);
  assert.equal(sel.json.sql.rows[0].session, "cli:main");
  assert.match(sel.json.sql.rows[0].text, /32GB/);
  assert.equal("conversation_id" in sel.json.sql.rows[0], false);

  const diag = byId("sql-diag");
  assert.equal(diag.isError, false);
  assert.ok(Array.isArray(diag.json.sql.rows));

  const rawDeny = byId("sql-raw-deny");
  assert.equal(rawDeny.isError, true);
  assert.match(rawDeny.text, /prohibited|rejected|not authorized/i);

  const recDeny = byId("sql-rec-deny");
  assert.equal(recDeny.isError, true);
  assert.match(recDeny.text, /not authorized|rejected/i);

  const writeDeny = byId("sql-write-deny");
  assert.equal(writeDeny.isError, true);
  assert.match(writeDeny.text, /read-only SELECT/i);
});

test("notes FTS5/BM25 ranks headings/descriptions over body without age penalty, returns section snippets, and reconciles edits/deletes", async (t) => {
  const { workspace, gateway, context, requests } = await openFixture(t, [
    fauxAssistantMessage([
      fauxToolCall("memory_search", { target: "notes", query: "memory retrieval" }, { id: "n-multi" }),
      fauxToolCall("memory_search", { target: "notes", query: '"tailscale probe" OR watchdog' }, { id: "n-or" }),
      fauxToolCall("memory_search", { target: "sql", query: "SELECT path, heading_path, updated_at FROM notes WHERE heading_path LIKE '%Watchdog%'" }, { id: "n-sql" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("First notes pass done"),
    fauxAssistantMessage([
      fauxToolCall("memory_search", { target: "notes", query: "ephemeral_removed_marker" }, { id: "n-after-del" }),
      fauxToolCall("memory_search", { target: "notes", query: "updated_section_marker" }, { id: "n-after-edit" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("Second notes pass done"),
  ]);

  const focusedPath = join(workspace, "memory", "projects", "retrieval-design.md");
  await writeFile(
    focusedPath,
    "---\ndescription: Memory retrieval architecture\n---\n# Memory\n\n## Retrieval Pipeline\nWe keep notes authoritative and use BM25 for retrieval.\n",
    "utf8",
  );
  // Make the focused note much older to prove there is no automatic age penalty.
  const oldDate = new Date("2025-01-15T12:00:00.000Z");
  await utimes(focusedPath, oldDate, oldDate);

  const noisyPath = join(workspace, "memory", "projects", "daily-log.md");
  const padding = "routine journal entry about errands and weather ".repeat(25);
  await writeFile(
    noisyPath,
    `---\ndescription: General log\n---\n# Log\n\n## Watchdog\nChecked tailscale probe status.\n\n## Misc\n${padding} memory ${padding} retrieval ${padding}\n`,
    "utf8",
  );

  const tempPath = join(workspace, "memory", "projects", "temp-note.md");
  await writeFile(tempPath, "---\ndescription: Temporary note\n---\nContains ephemeral_removed_marker.\n", "utf8");

  await sendTurn(gateway, "cli:main", "search notes", context);
  const req1 = requests.find((r) => r.messages.some((m) => m.role === "toolResult" && m.toolCallId === "n-multi"));
  assert.ok(req1);
  const byId1 = (id) => JSON.parse(req1.messages.find((m) => m.role === "toolResult" && m.toolCallId === id).content.map((p) => p.text).join(""));

  const multi = byId1("n-multi");
  assert.ok(multi.hits.length >= 2, `expected both notes to match non-contiguous words: ${JSON.stringify(multi.hits)}`);
  assert.equal(multi.hits[0].source.path, "memory/projects/retrieval-design.md", "older note with matching description/heading must outrank newer noisy body");
  assert.equal(multi.hits[0].updatedAt, "2025-01-15");
  assert.match(multi.hits[0].excerpt, /BM25|Retrieval/i);

  const orRes = byId1("n-or");
  assert.ok(orRes.hits.some((h) => h.source.path === "memory/projects/daily-log.md" && /Watchdog/.test(h.source.heading ?? "")));

  const sqlRes = byId1("n-sql");
  assert.equal(sqlRes.sql.rows.length, 1);
  assert.equal(sqlRes.sql.rows[0].path, "memory/projects/daily-log.md");
  assert.match(sqlRes.sql.rows[0].heading_path, /Watchdog/);

  // Delete temp-note.md and edit retrieval-design.md; verify incremental reconciliation picks up both.
  await rm(tempPath);
  await writeFile(
    focusedPath,
    "---\ndescription: Memory retrieval architecture\n---\n# Memory\n\n## Updated Section\nContains updated_section_marker now.\n",
    "utf8",
  );

  await sendTurn(gateway, "cli:main", "search notes after edit", context);
  const req2 = requests.find((r) => r.messages.some((m) => m.role === "toolResult" && m.toolCallId === "n-after-del"));
  assert.ok(req2);
  const byId2 = (id) => JSON.parse(req2.messages.find((m) => m.role === "toolResult" && m.toolCallId === id).content.map((p) => p.text).join(""));

  assert.equal(byId2("n-after-del").hits.length, 0, "deleted note must be pruned from FTS5 index");
  const edited = byId2("n-after-edit");
  assert.equal(edited.hits.length, 1);
  assert.equal(edited.hits[0].source.path, "memory/projects/retrieval-design.md");
  assert.match(edited.hits[0].excerpt, /Memory > Updated Section:.*\[updated\]_\[section\]_\[marker\]/);
});

test("read-only SQL authorizer allows unqualified target reads while denying attached tables, writes and unsafe functions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pedellus-sql-authorizer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = join(dir, "nanobot.sqlite");
  const stateDir = join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  const indexPath = join(stateDir, "nanobot-history-index.sqlite");

  const storeDb = new DatabaseSync(storePath);
  storeDb.exec(`
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, status TEXT);
    INSERT INTO tasks (id, status) VALUES (1, 'scheduled');
    CREATE TABLE entries (id INTEGER PRIMARY KEY, body TEXT);
    INSERT INTO entries (id, body) VALUES (1, 'alpha'), (2, 'beta');
  `);
  storeDb.close();

  const indexDb = new DatabaseSync(indexPath);
  indexDb.exec(`
    CREATE TABLE history_conversations (
      conversation_id INTEGER PRIMARY KEY, indexed_entry_count INTEGER, first_entry_id INTEGER,
      indexed_entry_id INTEGER, episode_start_entry_id INTEGER
    );
    INSERT INTO history_conversations VALUES (1, 1, 1, 1, 1);
    CREATE TABLE history_documents (
      conversation_id INTEGER, entry_id INTEGER, entry_kind TEXT, role TEXT,
      episode_start_entry_id INTEGER, timestamp INTEGER, part_index INTEGER, chunk_index INTEGER,
      char_start INTEGER, body_length INTEGER, truncated INTEGER, body TEXT, tool_name TEXT, tool_call_id TEXT
    );
    INSERT INTO history_documents (conversation_id, entry_id, role, body) VALUES (1, 1, 'user', 'hi');
    CREATE TABLE notes_sections (
      scope_key TEXT, path TEXT, description TEXT, heading_path TEXT, section_index INTEGER,
      updated_at TEXT, body TEXT
    );
  `);
  indexDb.close();

  const scope = {
    storeId: "synthetic-store",
    workspaceRoot: dir,
    memoryFiles: [],
    diagnosticsAllowed: true,
    sessions: [{ sessionKey: "cli:owner", conversationId: 1, channel: "cli" }],
  };
  const coverage = { complete: true, unreadable: 0, undated: 0 };
  const memoryQuery = (sql) => runMemorySqlQuery({
    indexPath, durablePath: storePath, scope, sql, coverage, freshness: {},
  });
  const storeQuery = (sql) => runStoreSqlQuery({ durablePath: storePath, sql });

  for (const query of [storeQuery, memoryQuery]) {
    const count = query("SELECT COUNT(*) AS n FROM tasks");
    assert.deepEqual(count.rows, [{ n: 1 }]);
    const constant = query("SELECT 'a;b' FROM entries");
    assert.equal(constant.rows.length, 2);
    assert.equal(Object.values(constant.rows[0])[0], "a;b");
    const latest = query("SELECT id FROM entries ORDER BY id DESC LIMIT 1");
    assert.deepEqual(latest.rows, [{ id: 2 }]);
  }
  // Both count/constant and ordered reads through the scoped history views still compile.
  assert.deepEqual(memoryQuery("SELECT COUNT(*) AS n FROM messages").rows, [{ n: 1 }]);
  assert.deepEqual(memoryQuery("SELECT entry_id FROM messages ORDER BY entry_id DESC LIMIT 1").rows, [{ entry_id: 1 }]);

  // Non-target database objects, writes and non-allowlisted functions remain denied.
  for (const query of [storeQuery, memoryQuery]) {
    assert.throws(() => query("DELETE FROM entries"), /read-only SELECT/i);
    assert.throws(() => query("SELECT random() AS r FROM entries LIMIT 1"), /not authorized|rejected/i);
  }
  assert.throws(() => storeQuery("SELECT COUNT(*) FROM temp.sqlite_master"), /not authorized|rejected/i);
  assert.throws(() => storeQuery("SELECT COUNT(*) FROM sqlite_temp_master"), /not authorized|rejected/i);
  assert.throws(() => memoryQuery("SELECT COUNT(*) AS n FROM history_documents"), /not authorized|rejected/i);
  assert.throws(() => memoryQuery("SELECT * FROM hist.history_documents LIMIT 1"), /not authorized|rejected/i);
  assert.throws(() => memoryQuery("SELECT COUNT(*) AS n FROM sqlite_master"), /not authorized|rejected/i);
  assert.throws(() => memoryQuery("SELECT COUNT(*) AS n FROM hist.sqlite_master"), /not authorized|rejected/i);
});

test("full-store read-only SQL queries literal nanobot.sqlite tables, redacts secrets, and blocks writes", async (t) => {
  const { gateway, context, requests } = await openFixture(t, [
    fauxAssistantMessage("recorded note with sk-proj-abcdefghijklmnopqrstuvwxyz123456"),
    fauxAssistantMessage([
      fauxToolCall("memory_search", { target: "sql", query: "SELECT name FROM durable.sqlite_master WHERE type='table' ORDER BY name" }, { id: "raw-schema" }),
      fauxToolCall("memory_search", { target: "sql", query: "SELECT id, json_extract(record, '$.kind') AS kind FROM durable.entries ORDER BY id DESC LIMIT 5" }, { id: "raw-entries" }),
      fauxToolCall("memory_search", { target: "sql", query: "SELECT e.id, j.value AS part FROM durable.entries e, json_each(e.record, '$.model[0].content') j LIMIT 5" }, { id: "raw-jeach" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("raw sql done"),
  ]);

  await sendTurn(gateway, "cli:main", "seed turn", context);
  await sendTurn(gateway, "cli:main", "run raw sql", context);

  const req = requests.find((r) => r.messages.some((m) => m.role === "toolResult" && m.toolCallId === "raw-schema"));
  assert.ok(req);
  const byId = (id) => JSON.parse(req.messages.find((m) => m.role === "toolResult" && m.toolCallId === id).content.map((p) => p.text).join(""));

  const schema = byId("raw-schema");
  const tableNames = schema.sql.rows.map((r) => r.name);
  assert.ok(tableNames.includes("entries"));
  assert.ok(tableNames.includes("tasks"));
  assert.ok(tableNames.includes("submissions"));

  const entries = byId("raw-entries");
  assert.ok(entries.sql.rows.length > 0);

  const jeach = byId("raw-jeach");
  assert.ok(jeach.sql.rows.length > 0);

  // Direct gateway.dbQuery (backing `pedellus db describe|query`)
  assert.equal(typeof gateway.dbQuery, "function");
  const desc = gateway.dbQuery("DESCRIBE");
  assert.equal(desc.mode, "describe");
  assert.ok(desc.tables.some((tbl) => tbl.name === "entries"));
  assert.deepEqual(LOCAL_RESULT_CHECKS.dbQuery(desc), desc);
  assert.ok(LOCAL_OPERATOR_METHODS.includes("dbQuery"));

  const q = gateway.dbQuery("SELECT id, record FROM entries ORDER BY id DESC LIMIT 10");
  assert.equal(q.mode, "sql");
  assert.ok(q.rows.length > 0);
  assert.doesNotMatch(JSON.stringify(q), /sk-proj-abcdefghijklmnopqrstuvwxyz123456/);
  assert.match(JSON.stringify(q), /\[REDACTED\]/);
  assert.deepEqual(LOCAL_RESULT_CHECKS.dbQuery(q), q);

  // Engine-enforced read-only: writes, PRAGMA, ATTACH, and recursive CTEs are denied
  assert.throws(() => gateway.dbQuery("DELETE FROM entries"), /read-only SELECT/i);
  assert.throws(() => gateway.dbQuery("PRAGMA user_version = 1"), /read-only SELECT/i);
  assert.throws(() => gateway.dbQuery("WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT * FROM r"), /not authorized|rejected/i);

  // Secret helper redacts explicit configured secrets while preserving normal text
  assert.equal(redactSqlSecrets("token=my-super-secret-value ok", ["my-super-secret-value"]), "token=[REDACTED] ok");
});

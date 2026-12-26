// Regression tests for the PWA Store's model-death failure, retry, and discard guards.
// Runs directly on Linux against `pwa/app/src/store/store.ts` with a minimal in-memory IndexedDB fake.
import assert from "node:assert/strict";
import test from "node:test";
import { Store } from "../../pwa/app/src/store/store.ts";

/** Minimal in-memory fake matching the `idb` AppDb surface used by `Store`. */
function fakeDb() {
  const tables = {
    events: new Map(),
    outbox: new Map(),
    files: new Map(),
    threads: new Map(),
    creates: new Map(),
    view: new Map(),
    settings: new Map(),
  };
  const keyOf = (name, value) => {
    if (name === "events") return value.cursor;
    if (name === "outbox" || name === "creates") return value.key;
    if (name === "files" || name === "threads") return value.id;
    if (name === "view") return value.thread;
    return undefined;
  };
  const makeObjectStore = (name) => ({
    async get(key) {
      return tables[name].get(key);
    },
    async getAll() {
      return [...tables[name].values()];
    },
    async put(value, explicitKey) {
      const k = explicitKey !== undefined ? explicitKey : keyOf(name, value);
      tables[name].set(k, value);
      return k;
    },
    async delete(key) {
      tables[name].delete(key);
    },
  });
  return {
    tables,
    transaction(storeNames) {
      const allowed = new Set(Array.isArray(storeNames) ? storeNames : [storeNames]);
      return {
        store: Array.isArray(storeNames) ? undefined : makeObjectStore(storeNames),
        objectStore(name) {
          assert.ok(allowed.has(name), `unexpected objectStore(${name}) outside tx`);
          return makeObjectStore(name);
        },
        done: Promise.resolve(),
      };
    },
    async delete(name, key) {
      tables[name].delete(key);
    },
    async get(name, key) {
      return tables[name].get(key);
    },
    async put(name, value, explicitKey) {
      return makeObjectStore(name).put(value, explicitKey);
    },
  };
}

function makeStoreWithDb() {
  const db = fakeDb();
  const store = new Store();
  store.db = db;
  return { store, db };
}

test("createOutgoing refuses stale, non-failed, or cross-thread retries", async () => {
  const { store, db } = makeStoreWithDb();

  // Missing retryKey (e.g., already retried by another tab) returns undefined and writes nothing.
  assert.equal(await store.createOutgoing("main", "hello", "missing_key"), undefined);
  assert.equal(db.tables.outbox.size, 0);

  // Non-failed row (`admitted`) cannot be retried.
  db.tables.outbox.set("k_admitted", { key: "k_admitted", thread: "main", text: "hi", state: "admitted", at: 1 });
  assert.equal(await store.createOutgoing("main", "hi", "k_admitted"), undefined);
  assert.equal(db.tables.outbox.size, 1);
  assert.equal(db.tables.outbox.get("k_admitted").state, "admitted");

  // Cross-thread retryKey is refused.
  db.tables.outbox.set("k_other", { key: "k_other", thread: "t_side", text: "hi", state: "failed", at: 2 });
  assert.equal(await store.createOutgoing("main", "hi", "k_other"), undefined);
  assert.equal(db.tables.outbox.has("k_other"), true);
});

test("createOutgoing refuses retrying spent attachments using persisted IndexedDB echo even when in-memory echoedKeys is stale", async () => {
  const { store, db } = makeStoreWithDb();
  const fileId = "f_" + "a".repeat(22);

  // Persist a failed outbox row with attachments AND its durable user echo in IndexedDB,
  // deliberately leaving `store.echoedKeys` empty to simulate a cross-tab / reload race.
  db.tables.outbox.set("k_spent", {
    key: "k_spent", thread: "main", text: "check pic", state: "failed", at: 1, attachments: [fileId],
  });
  db.tables.events.set(10, {
    event: "message", cursor: 10, thread: "main", id: "send:k_spent", role: "user",
    text: "check pic", at: "2026-12-25T15:11:00Z", key: "k_spent",
  });

  const retried = await store.createOutgoing("main", "check pic", "k_spent");
  assert.equal(retried, undefined, "spent-attachment retry must be refused from persisted echo");
  assert.equal(db.tables.outbox.size, 1, "no duplicate queued row written");
  assert.equal(db.tables.outbox.has("k_spent"), true, "failed row left untouched");

  // Un-echoed failed send with attachments IS retriable (uploads were never consumed).
  db.tables.outbox.set("k_refused", {
    key: "k_refused", thread: "main", text: "refused pic", state: "failed", at: 2, attachments: [fileId],
  });
  const ok = await store.createOutgoing("main", "refused pic", "k_refused");
  assert.ok(ok, "un-echoed refused send with attachments should retry");
  assert.deepEqual(ok.attachments, [fileId]);
  assert.equal(db.tables.outbox.has("k_refused"), false);
});

test("discardOutgoing enforces persisted failed + un-echoed state atomically even with stale in-memory state", async () => {
  const { store, db } = makeStoreWithDb();

  // 1. Echoed failed row in IndexedDB with empty in-memory `outbox` and `echoedKeys`: MUST refuse.
  db.tables.outbox.set("k_echoed", {
    key: "k_echoed", thread: "main", text: "model died", state: "failed", at: 1,
  });
  db.tables.events.set(1, {
    event: "message", cursor: 1, thread: "main", id: "send:k_echoed", role: "user",
    text: "model died", at: "2026-12-25T15:11:00Z", key: "k_echoed",
  });
  assert.equal(await store.discardOutgoing("k_echoed"), false);
  assert.equal(db.tables.outbox.has("k_echoed"), true, "echoed durable row must not be deleted");

  // 2. Non-failed (`queued` / `sent` / `admitted`) row on a writable thread: MUST refuse.
  for (const state of ["queued", "sent", "admitted", "answered", "aborted"]) {
    const key = `k_${state}`;
    db.tables.outbox.set(key, { key, thread: "main", text: "live", state, at: 2 });
    assert.equal(await store.discardOutgoing(key), false, `${state} on writable thread must not discard`);
    assert.equal(db.tables.outbox.has(key), true);
  }

  // 3. Un-echoed `failed` row: MUST discard cleanly from both IndexedDB and memory.
  const failedRow = { key: "k_local_fail", thread: "main", text: "refused", state: "failed", at: 3 };
  db.tables.outbox.set("k_local_fail", failedRow);
  store.outbox.set("k_local_fail", failedRow);
  assert.equal(await store.discardOutgoing("k_local_fail"), true);
  assert.equal(db.tables.outbox.has("k_local_fail"), false);
  assert.equal(store.outbox.has("k_local_fail"), false);
});

test("model-death settled clears stuck error status and retry runs once", async () => {
  const { store, db } = makeStoreWithDb();

  const row = { key: "k1", thread: "main", text: "hello", state: "admitted", at: 1 };
  db.tables.outbox.set("k1", row);
  store.outbox.set("k1", row);

  // Gateway reports error presence, then settles k1 as failed with reason "model".
  store.setStatus({ event: "status", thread: "main", state: "error" });
  assert.equal(store.status("main").state, "error");

  await store.applyDurable({
    event: "message", cursor: 1, thread: "main", id: "send:k1", role: "user",
    text: "hello", at: "2026-12-25T15:11:00Z", key: "k1",
  });
  await store.applyDurable({
    event: "settled", cursor: 2, thread: "main", key: "k1", outcome: "failed", reason: "model",
  });

  // Stuck error status is cleared on settled, and outbox row records failed + note.
  assert.equal(store.status("main").state, "idle");
  assert.equal(store.outbox.get("k1")?.state, "failed");
  assert.equal(store.outbox.get("k1")?.note, "Model error");

  // Retry succeeds once; a second retry with the same key returns undefined.
  const retried = await store.createOutgoing("main", "hello", "k1");
  assert.ok(retried);
  assert.notEqual(retried.key, "k1");
  assert.equal(store.outbox.has("k1"), false);
  assert.equal(await store.createOutgoing("main", "hello", "k1"), undefined);
});

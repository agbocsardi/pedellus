// PWA OAuth-callback guard: callback-shaped text is never persisted in IndexedDB, callback+files
// is refused with the native notice, and callback-only sends go straight through the live stream
// with a fresh key and no outbox row. The rule is checked against the gateway's own predicate.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import { tsImport } from "tsx/esm/api";

const IDB_STUB = "data:text/javascript,export function openDB() { throw new Error('idb is not used by this test'); }";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "idb") return { url: IDB_STUB, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const {
  CALLBACK_FILES_NOTICE,
  CALLBACK_NOT_SENT_NOTICE,
  CALLBACK_UNKNOWN_NOTICE,
  OAUTH_CALLBACK_MAX_CHARS,
  callbackDraftAction,
  callbackSendResult,
  looksLikeOAuthCallback,
} = await tsImport("../../pwa/app/src/store/oauth-callback.ts", import.meta.url);
const { Store } = await tsImport("../../pwa/app/src/store/store.ts", import.meta.url);
const { Connection } = await tsImport("../../pwa/app/src/store/conn.ts", import.meta.url);
const gatewayRule = await tsImport("../../src/integrations/mcp/surface.ts", import.meta.url);

const CALLBACK = "https://example.test/cb?state=s&code=c";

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
    async get(key) { return tables[name].get(key); },
    async getAll() { return [...tables[name].values()]; },
    async put(value, explicitKey) {
      const key = explicitKey !== undefined ? explicitKey : keyOf(name, value);
      tables[name].set(key, value);
      return key;
    },
    async delete(key) { tables[name].delete(key); },
  });
  return {
    tables,
    onversionchange: null,
    close() {},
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
    async delete(name, key) { tables[name].delete(key); },
    async get(name, key) { return tables[name].get(key); },
    async put(name, value, explicitKey) { return makeObjectStore(name).put(value, explicitKey); },
  };
}

function makeStore() {
  const db = fakeDb();
  const store = new Store();
  store.db = db;
  return { store, db };
}

/** Fake browser WebSocket and globals for one Connection test. */
function withBrowserGlobals(body) {
  const saved = new Map();
  const remember = (name) => {
    if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  };
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = FakeWebSocket.OPEN;
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(String(data))); }
    close() { this.readyState = FakeWebSocket.CLOSED; }
    reply(id, body) { this.onmessage?.({ data: JSON.stringify({ type: "res", id, ...body }) }); }
    fail(code = 1006) {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code });
    }
  }
  for (const name of ["WebSocket", "location", "document", "addEventListener", "removeEventListener"]) {
    remember(name);
  }
  Object.defineProperty(globalThis, "WebSocket", { value: FakeWebSocket, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "http:", host: "127.0.0.1:1" }, configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: { hidden: false, addEventListener() {}, removeEventListener() {} }, configurable: true, writable: true,
  });
  for (const name of ["addEventListener", "removeEventListener"]) {
    Object.defineProperty(globalThis, name, { value() {}, configurable: true, writable: true });
  }
  return Promise.resolve().then(() => body({ sockets })).finally(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, descriptor);
    }
  });
}

test("callback shape matches the gateway rule on length, whitespace, params and scheme edges", () => {
  assert.equal(OAUTH_CALLBACK_MAX_CHARS, gatewayRule.OAUTH_CALLBACK_MAX_CHARS);
  const padded = (length) => {
    const suffix = `&pad=${"a".repeat(length - CALLBACK.length - 5)}`;
    return CALLBACK + suffix;
  };
  const atLimit = padded(8_192);
  const overLimit = padded(8_193);
  assert.equal(atLimit.length, 8_192);
  assert.equal(overLimit.length, 8_193);
  const cases = [
    [CALLBACK, true],
    [`  ${CALLBACK}\n`, true],
    [CALLBACK.replace("https://", "http://"), true],
    [CALLBACK.replace("https://", "HTTPS://"), true],
    [CALLBACK.replace("&code=c", "&error=denied"), true],
    [atLimit, true],
    [overLimit, false],
    [CALLBACK.replace("&code=c", ""), false],
    [CALLBACK.replace("state=s&", ""), false],
    [`${CALLBACK.slice(0, 30)} extra${CALLBACK.slice(30)}`, false],
    [`prefix ${CALLBACK}`, false],
    [CALLBACK.replace("https://", "ftp://"), false],
    ["not a url ?state=s&code=c", false],
    ["https://example.test/cb?code=c", false],
  ];
  for (const [text, expected] of cases) {
    assert.equal(looksLikeOAuthCallback(text), expected, `PWA callback rule for ${JSON.stringify(text)}`);
    assert.equal(gatewayRule.looksLikeOAuthCallback(text), expected, `gateway callback rule for ${JSON.stringify(text)}`);
  }
});

test("store refuses callback-shaped text and picks, leaving no outbox row or blob; normal sends still queue", async () => {
  const { store, db } = makeStore();
  const file = {
    id: "f_" + "a".repeat(22),
    name: "secret.txt",
    type: "text/plain",
    size: 6,
    blob: new Blob(["secret"]),
  };
  assert.equal(await store.createOutgoing("main", CALLBACK), undefined);
  assert.equal(await store.createOutgoing("main", `  ${CALLBACK}\n`), undefined);
  assert.equal(await store.createOutgoing("main", CALLBACK, undefined, [file]), undefined);
  assert.equal(db.tables.outbox.size, 0, "no callback outbox row persisted");
  assert.equal(db.tables.files.size, 0, "no callback attachment blob cached");
  assert.equal(db.tables.events.size, 0);
  assert.equal(store.outbox.size, 0);

  const normal = await store.createOutgoing("main", "ordinary message", undefined, [file]);
  assert.ok(normal, "normal text still queues");
  assert.equal(db.tables.outbox.size, 1);
  assert.equal(db.tables.outbox.get(normal.key).text, "ordinary message");
  assert.equal(db.tables.files.size, 1, "normal attachment still caches its blob");

  const overLimit = CALLBACK + `&pad=${"a".repeat(8_193 - CALLBACK.length - 5)}`;
  const ordinaryLong = await store.createOutgoing("main", overLimit);
  assert.ok(ordinaryLong, "text beyond the callback limit is ordinary chat input");
});

test("callback with picks is refused with the native notice and callback outcomes clear or keep the draft honestly", () => {
  assert.equal(CALLBACK_FILES_NOTICE, "A pasted sign-in callback cannot be sent with files.");
  assert.deepEqual(callbackDraftAction(CALLBACK, true), {
    kind: "refuse",
    notice: "A pasted sign-in callback cannot be sent with files.",
  });
  assert.deepEqual(callbackDraftAction(CALLBACK, false), { kind: "send" });
  assert.equal(callbackDraftAction("ordinary message", true), undefined);

  assert.deepEqual(callbackSendResult("ok"), { clear: true });
  assert.deepEqual(callbackSendResult("failed"), { clear: true });
  assert.deepEqual(callbackSendResult("unknown"), { clear: true, notice: CALLBACK_UNKNOWN_NOTICE });
  assert.deepEqual(callbackSendResult("notSent"), { clear: false, notice: CALLBACK_NOT_SENT_NOTICE });
});

test("callback-only send goes straight through the live stream with fresh keys and no outbox row", async () => {
  await withBrowserGlobals(async ({ sockets }) => {
    const { store, db } = makeStore();
    const conn = new Connection(store);
    try {
      store.setConn("open");
      const ws = sockets[0];
      assert.ok(ws, "connection opened a socket");

      const first = conn.sendCallback("main", CALLBACK);
      assert.equal(ws.sent.length, 1, "one direct send frame");
      const frame = ws.sent[0];
      assert.equal(frame.type, "req");
      assert.equal(frame.op, "send");
      assert.equal(frame.thread, "main");
      assert.equal(frame.text, CALLBACK);
      assert.equal("attachments" in frame, false);
      assert.match(frame.key, /^[A-Za-z0-9_-]{1,64}$/);
      ws.reply(frame.id, { ok: true, duplicate: false });
      assert.equal(await first, "ok");
      assert.deepEqual(callbackSendResult("ok"), { clear: true });
      assert.equal(db.tables.outbox.size, 0);
      assert.equal(db.tables.files.size, 0);
      assert.equal(store.outbox.size, 0);
      assert.equal(store.pending().length, 0);

      const second = conn.sendCallback("main", CALLBACK);
      const frame2 = ws.sent[1];
      assert.equal(ws.sent.length, 2);
      assert.notEqual(frame2.key, frame.key, "each callback gets a fresh key");
      ws.reply(frame2.id, { ok: false, error: "bad_request" });
      assert.equal(await second, "failed");
      assert.deepEqual(callbackSendResult("failed"), { clear: true });
      assert.equal(store.outbox.size, 0);

      store.setConn("offline");
      assert.equal(await conn.sendCallback("main", CALLBACK), "notSent");
      assert.equal(ws.sent.length, 2, "offline callback writes nothing and queues nothing");
      assert.equal(db.tables.outbox.size, 0);
      assert.equal(callbackSendResult("notSent").clear, false);
    } finally {
      conn.dispose();
    }
  });
});

test("lost callback reply is unknown, clears honestly and is never persisted or retried", async () => {
  await withBrowserGlobals(async ({ sockets }) => {
    const { store, db } = makeStore();
    const conn = new Connection(store);
    try {
      store.setConn("open");
      const ws = sockets[0];
      const pending = conn.sendCallback("main", CALLBACK);
      assert.equal(ws.sent.length, 1);
      ws.fail();
      assert.equal(await pending, "unknown");
      const result = callbackSendResult("unknown");
      assert.equal(result.clear, true);
      assert.equal(result.notice, CALLBACK_UNKNOWN_NOTICE);
      assert.equal(db.tables.outbox.size, 0);
      assert.equal(db.tables.files.size, 0);
      assert.equal(store.outbox.size, 0);
      assert.equal(store.pending().length, 0);
    } finally {
      conn.dispose();
    }
  });
});

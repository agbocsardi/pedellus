// Retry paths after an interrupted send acknowledgement: server-side same-key resends and the
// PWA client's outbox resend/replay handling. The server tests use the real gateway over a
// temporary store and an ephemeral loopback listener; the PWA tests run the shipped `Store` and
// `Connection` classes against the same listener with a minimal in-memory IndexedDB fake and the
// real `ws` package as the browser WebSocket transport. No sleeps, no live device, no inference.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import WsWebSocket from "ws";
import { tsImport } from "tsx/esm/api";
import {
  appState,
  deviceClient,
  openAppStore,
  postPair,
  startApp,
  until,
  untilAsync,
} from "../fixtures/app-harness.mjs";

// The PWA Store imports its IndexedDB helper type/function from its own dependency tree. These
// tests always supply the fake AppDb directly, so resolving `idb` to a stub keeps them runnable
// with the root install alone.
const IDB_STUB = "data:text/javascript,export function openDB() { throw new Error('idb is not used by this test'); }";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "idb") return { url: IDB_STUB, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { Store } = await tsImport("../../pwa/app/src/store/store.ts", import.meta.url);
const { Connection } = await tsImport("../../pwa/app/src/store/conn.ts", import.meta.url);

async function withChannel(label, options, body) {
  const store = await openAppStore(label, options);
  const app = startApp(store, options.adapter ?? {});
  const port = await app.port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await body({ store, app, base });
  } finally {
    await app.stop();
    await store.close();
  }
}

async function pairedDevice(store, base, label = "phone") {
  const created = await store.gateway.appConsole.console().pair(label);
  assert.equal("refused" in created, false, `pairing was refused: ${JSON.stringify(created)}`);
  const exchange = await postPair(base, created.code, label);
  assert.equal(exchange.status, 204, "pairing exchange failed");
  return exchange.cookie.split(";")[0];
}

/** Minimal in-memory fake matching the `idb` AppDb surface used by Store and Connection. */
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

/**
 * Install browser globals for one PWA Connection test, with a real WebSocket (`ws`) that carries
 * the paired device cookie. `onSocket` receives each socket and can drive its raw TCP stream.
 */
function withBrowserGlobals(base, cookie, body) {
  const saved = new Map();
  const remember = (name) => {
    if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  };
  for (const name of ["WebSocket", "location", "document", "addEventListener", "removeEventListener",
    "requestAnimationFrame", "cancelAnimationFrame"]) remember(name);
  const sockets = [];
  class TestWebSocket extends WsWebSocket {
    constructor(url) {
      super(url, { headers: { cookie } });
      sockets.push(this);
    }
  }
  Object.defineProperty(globalThis, "WebSocket", { value: TestWebSocket, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "http:", host: new URL(base).host }, configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: { hidden: false, addEventListener() {}, removeEventListener() {} },
    configurable: true, writable: true,
  });
  for (const name of ["addEventListener", "removeEventListener"]) {
    Object.defineProperty(globalThis, name, { value() {}, configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    value: (fn) => setTimeout(fn, 0), configurable: true, writable: true,
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    value: (handle) => clearTimeout(handle), configurable: true, writable: true,
  });
  return Promise.resolve()
    .then(() => body({ sockets }))
    .finally(() => {
      for (const [name, descriptor] of saved) {
        if (descriptor === undefined) delete globalThis[name];
        else Object.defineProperty(globalThis, name, descriptor);
      }
    });
}

/** The rows MessageList/Transcript derive: durable user echoes plus un-echoed pending outbox rows. */
function renderedUserRows(store, thread, key) {
  const echoed = (store.events.get(thread) ?? []).filter((ev) =>
    ev.event === "message" && ev.role === "user" && ev.key === key);
  const pending = [...store.outbox.values()].filter((m) => m.thread === thread && m.key === key &&
    (m.state === "queued" || m.state === "sent" || m.state === "failed") && !store.hasEcho(thread, m.key));
  return echoed.length + pending.length;
}

test("server same-key retry while the interrupted turn is pending admits nothing twice", { timeout: 30_000 }, async () => {
  await withChannel("retry-pending", {}, async ({ store, base }) => {
    const cookie = await pairedDevice(store, base);
    const first = deviceClient(base, cookie);
    await first.open();
    first.send({ type: "req", id: "h1", op: "hello", v: 2, cursor: null });
    await first.wait(() => first.response("h1") !== undefined, "hello reply");

    const entered = store.gate.hold();
    // Pause the client's inbound socket so admission, echo and ok reply all happen unseen.
    first.socket._socket.pause();
    first.send({ type: "req", id: "s1", op: "send", key: "retry-pending", text: "retry this once" });
    await entered;
    await untilAsync(async () => {
      const state = await appState(store.gateway);
      return state.sendKeys.some((entry) => entry.key === "retry-pending") &&
        state.pending.filter((item) => item.key === "retry-pending").length === 1 &&
        state.events.filter((event) => event.event === "message" && event.id === "send:retry-pending").length === 1;
    }, "server admitted the send while the turn is held");
    assert.equal(first.response("s1"), undefined, "the interrupted client never read the ok reply");
    assert.equal(first.events("message").some((event) => event.key === "retry-pending"), false);
    first.socket.terminate();
    await first.wait(() => first.closed.code !== undefined, "interrupted stream closed");

    // Reconnect while the turn is still running: the durable echo replays, but not settled.
    const second = deviceClient(base, cookie);
    await second.open();
    second.send({ type: "req", id: "h2", op: "hello", v: 2, cursor: null });
    await second.wait(() => second.response("h2") !== undefined, "reconnect hello reply");
    await second.wait(() => second.events("message").some((event) => event.role === "user" && event.key === "retry-pending"),
      "replayed echo");
    assert.equal(second.events("settled").filter((event) => event.key === "retry-pending").length, 0,
      "the held turn has no settlement yet");

    // The client did not observe admission, so it resends under the same key mid-turn.
    second.send({ type: "req", id: "s2", op: "send", key: "retry-pending", text: "retry this once" });
    await second.wait(() => second.response("s2") !== undefined, "mid-turn resend reply");
    assert.deepEqual(second.response("s2"), { type: "res", id: "s2", ok: true, duplicate: true });
    const mid = await appState(store.gateway);
    assert.equal(mid.events.filter((event) => event.event === "message" && event.id === "send:retry-pending").length, 1,
      "mid-turn resend added no second durable user echo");
    assert.equal(mid.pending.filter((item) => item.key === "retry-pending").length, 1,
      "mid-turn resend added no second pending input");
    assert.equal(mid.sendKeys.filter((entry) => entry.key === "retry-pending").length, 1);
    assert.equal(mid.events.filter((event) => event.event === "settled" && event.key === "retry-pending").length, 0);
    assert.equal(store.captured.length, 1, "mid-turn resend started no second model turn");
    await second.wait(() => second.events("message").filter((event) => event.role === "user" && event.key === "retry-pending").length === 1,
      "single replayed echo");

    store.gate.release();
    await second.wait(() => second.events("settled").some((event) => event.key === "retry-pending"), "held turn settled");

    // A third resend after settlement is still duplicate and adds nothing.
    second.send({ type: "req", id: "s3", op: "send", key: "retry-pending", text: "retry this once" });
    await second.wait(() => second.response("s3") !== undefined, "post-settlement resend reply");
    assert.deepEqual(second.response("s3"), { type: "res", id: "s3", ok: true, duplicate: true });
    await untilAsync(async () => {
      const state = await appState(store.gateway);
      return state.pending.length === 0;
    }, "settlement cleaned pending");
    const finalState = await appState(store.gateway);
    assert.equal(finalState.events.filter((event) => event.event === "message" && event.id === "send:retry-pending").length, 1);
    assert.equal(finalState.events.filter((event) => event.event === "settled" && event.key === "retry-pending").length, 1,
      "exactly one settlement for the key");
    assert.equal(finalState.sendKeys.filter((entry) => entry.key === "retry-pending").length, 1);
    assert.equal(store.captured.length, 1, "the post-settlement retry started no model turn");
    assert.equal(second.events("message").filter((event) => event.role === "user" && event.key === "retry-pending").length, 1);
    assert.equal(second.events("settled").filter((event) => event.key === "retry-pending").length, 1);
    await second.close();
  });
});

test("PWA resends a lost send request under the same key and the gateway admits it once", { timeout: 30_000 }, async () => {
  await withChannel("retry-pwa-lost-request", {}, async ({ store: gatewayStore, base }) => {
    const cookie = await pairedDevice(gatewayStore, base);
    await withBrowserGlobals(base, cookie, async () => {
      const { store, db } = makeStore();
      const row = await store.createOutgoing("main", "pwa lost request retry");
      assert.ok(row);
      const sent = [];
      let dropped;
      const droppedRequest = new Promise((resolve) => { dropped = resolve; });
      let connections = 0;
      // Wrap the WebSocket class created by withBrowserGlobals? It is the global currently.
      const BrowserWebSocket = globalThis.WebSocket;
      class InterceptingWebSocket extends BrowserWebSocket {
        constructor(url) {
          super(url);
          this.testConn = ++connections;
        }
        send(data) {
          let frame;
          try { frame = JSON.parse(String(data)); } catch { frame = undefined; }
          if (frame?.type === "req" && frame.op === "send" && frame.key === row.key) {
            sent.push({ conn: this.testConn, frame });
            if (sent.length === 1) {
              // The request never reaches the gateway; the stream then dies, so the client never
              // receives a reply and keeps the row `sent` for the next stream's flush.
              dropped();
              queueMicrotask(() => this.terminate());
              return;
            }
          }
          super.send(data);
        }
      }
      globalThis.WebSocket = InterceptingWebSocket;
      const conn = new Connection(store);
      try {
        await droppedRequest;
        await untilAsync(async () => db.tables.outbox.get(row.key)?.state === "sent", "client persisted sent");
        await until(() => store.connState === "offline", "client saw the stream close");
        // Reconnect immediately rather than waiting out the randomized backoff timer.
        conn.connect();
        await until(() => store.connState === "open", "client reopened");
        await untilAsync(async () => store.outbox.get(row.key)?.state === "answered",
          "resend admitted and turned answered");
        await until(() => store.events.get("main")?.some((ev) => ev.event === "settled" && ev.key === row.key),
          "client received the single settlement");
        assert.equal(sent.filter((entry) => entry.frame.key === row.key).length, 2,
          "same key sent once on each stream: dropped request, then retry");
        assert.equal(new Set(sent.map((entry) => entry.frame.key)).size, 1, "the retry reused the original key");

        const state = await appState(gatewayStore.gateway);
        assert.equal(state.events.filter((event) => event.event === "message" && event.id === `send:${row.key}`).length, 1,
          "one durable user echo");
        assert.equal(state.events.filter((event) => event.event === "settled" && event.key === row.key).length, 1,
          "one terminal settlement");
        assert.equal(state.pending.length, 0, "no pending input remains");
        assert.equal(state.sendKeys.filter((entry) => entry.key === row.key).length, 1);
        assert.equal(gatewayStore.captured.length, 1, "one model turn");

        assert.equal(store.events.get("main").filter((ev) =>
          ev.event === "message" && ev.role === "user" && ev.key === row.key).length, 1, "one user bubble");
        assert.equal(store.events.get("main").filter((ev) =>
          ev.event === "settled" && ev.key === row.key).length, 1, "one client settlement");
        assert.equal(db.tables.outbox.size, 1, "one outbox row, not a duplicate pending row");
        assert.equal(db.tables.outbox.get(row.key).state, "answered");
        assert.equal(store.pending().length, 0);
        assert.equal(renderedUserRows(store, "main", row.key), 1, "one rendered user row");
      } finally {
        conn.dispose();
      }
    });
  });
});

test("PWA reopen replay turns a lost acknowledgement into admission without resending", { timeout: 30_000 }, async () => {
  await withChannel("retry-pwa-lost-ack", {}, async ({ store: gatewayStore, base }) => {
    const cookie = await pairedDevice(gatewayStore, base);
    await withBrowserGlobals(base, cookie, async ({ sockets }) => {
      const { store, db } = makeStore();
      const row = await store.createOutgoing("main", "pwa lost acknowledgement");
      assert.ok(row);
      const sent = [];
      let sentToServer;
      const sentRequest = new Promise((resolve) => { sentToServer = resolve; });
      let connections = 0;
      const BrowserWebSocket = globalThis.WebSocket;
      class InterceptingWebSocket extends BrowserWebSocket {
        constructor(url) {
          super(url);
          this.testConn = ++connections;
        }
        send(data) {
          let frame;
          try { frame = JSON.parse(String(data)); } catch { frame = undefined; }
          if (frame?.type === "req" && frame.op === "send" && frame.key === row.key) {
            sent.push({ conn: this.testConn, frame });
            if (sent.length === 1) {
              // Keep the outbound request flowing to the gateway, but stop reading its inbound
              // stream before it writes the echo and the ok reply; then drop the connection hard.
              this._socket.pause();
              super.send(data);
              sentToServer();
              return;
            }
          }
          super.send(data);
        }
      }
      globalThis.WebSocket = InterceptingWebSocket;

      const entered = gatewayStore.gate.hold();
      const conn = new Connection(store);
      try {
        await sentRequest;
        await entered;
        await untilAsync(async () => {
          const state = await appState(gatewayStore.gateway);
          return state.sendKeys.some((entry) => entry.key === row.key) &&
            state.events.filter((event) => event.event === "message" && event.id === `send:${row.key}`).length === 1;
        }, "gateway admitted and echoed the send");
        assert.equal(db.tables.outbox.get(row.key)?.state, "sent", "client never saw the ok reply");
        assert.equal((store.events.get("main") ?? []).some((ev) =>
          ev.event === "message" && ev.role === "user" && ev.key === row.key), false, "client never read the echo");
        const firstSocket = sockets.at(-1);
        assert.ok(firstSocket, "the interrupted socket is present");
        firstSocket.terminate();
        await until(() => store.connState === "offline", "client saw the dropped stream");
        await untilAsync(async () => db.tables.outbox.get(row.key)?.state === "sent", "sent row persisted");
        conn.connect();
        await until(() => store.connState === "open", "client reopened");
        await untilAsync(async () => store.outbox.get(row.key)?.state === "admitted",
          "replayed echo admitted the local row");
        assert.equal(sent.filter((entry) => entry.frame.key === row.key).length, 1,
          "the client did not resend: the replay echo was the admission receipt");
        assert.equal((store.events.get("main") ?? []).filter((ev) =>
          ev.event === "message" && ev.role === "user" && ev.key === row.key).length, 1, "one replayed user echo");
        assert.equal((store.events.get("main") ?? []).filter((ev) =>
          ev.event === "settled" && ev.key === row.key).length, 0, "turn is still held");

        gatewayStore.gate.release();
        await untilAsync(async () => store.outbox.get(row.key)?.state === "answered", "turn answered");
        await until(() => (store.events.get("main") ?? []).some((ev) =>
          ev.event === "settled" && ev.key === row.key), "single client settlement");
        const state = await appState(gatewayStore.gateway);
        assert.equal(state.events.filter((event) => event.event === "message" && event.id === `send:${row.key}`).length, 1);
        assert.equal(state.events.filter((event) => event.event === "settled" && event.key === row.key).length, 1);
        assert.equal(state.pending.length, 0);
        assert.equal(gatewayStore.captured.length, 1, "one model turn");
        assert.equal((store.events.get("main") ?? []).filter((ev) =>
          ev.event === "message" && ev.role === "user" && ev.key === row.key).length, 1);
        assert.equal((store.events.get("main") ?? []).filter((ev) =>
          ev.event === "settled" && ev.key === row.key).length, 1);
        assert.equal(db.tables.outbox.size, 1);
        assert.equal(store.pending().length, 0);
        assert.equal(renderedUserRows(store, "main", row.key), 1);
      } finally {
        gatewayStore.gate.release();
        conn.dispose();
      }
    });
  });
});

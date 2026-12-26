// Regression tests for durable persistence of committed interim assistant commentary in the app
// channel: multi-round tool turns, steered follow-ups mid-run, PWA Store/Connection reload and
// reconnect, interruption/failure with no final answer, private-reasoning exclusion, and side-thread
// isolation. Uses the real gateway, real app adapter, real WebSocket transport, and shipped PWA
// Store/Connection against a synthetic faux provider (no sleeps, no live gateway, no network).
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import WsWebSocket from "ws";
import { tsImport } from "tsx/esm/api";
import {
  appState,
  deviceClient,
  fauxAssistantMessage,
  fauxToolCall,
  openAppStore,
  postPair,
  startApp,
  until,
} from "../fixtures/app-harness.mjs";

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

async function openClient(base, cookie, cursor = null) {
  const client = deviceClient(base, cookie);
  await client.open();
  let seq = 1;
  const request = async (op, fields = {}) => {
    const id = `r${seq++}`;
    client.send({ type: "req", id, op, ...fields });
    await client.wait(() => client.response(id) !== undefined, `response ${op}`);
    return client.response(id);
  };
  const hello = await request("hello", { v: 2, cursor });
  assert.equal(hello.ok, true, `hello failed: ${JSON.stringify(hello)}`);
  return { client, request, hello };
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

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
    async getAll() {
      if (name === "events") return [...tables.events.values()].sort((a, b) => a.cursor - b.cursor);
      return [...tables[name].values()];
    },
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

function withBrowserGlobals(base, cookie, body) {
  const saved = new Map();
  const remember = (name) => {
    if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  };
  for (const name of ["WebSocket", "location", "document", "addEventListener", "removeEventListener",
    "requestAnimationFrame", "cancelAnimationFrame"]) remember(name);
  class TestWebSocket extends WsWebSocket {
    constructor(url) {
      super(url, { headers: { cookie } });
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
    .then(() => body())
    .finally(() => {
      for (const [name, descriptor] of saved) {
        if (descriptor === undefined) delete globalThis[name];
        else Object.defineProperty(globalThis, name, descriptor);
      }
    });
}

function assistantMessages(events, thread = "main") {
  return events.filter((ev) => ev.event === "message" && ev.role === "assistant" && (ev.thread ?? "main") === thread);
}

test("multi-round tool commentary persists in order without private reasoning or duplicates on replay", async () => {
  await withChannel("interim-multi", {
    tools: ["read"],
    files: { "notes.txt": "hello world\n" },
  }, async ({ store, base }) => {
    store.script([
      () => fauxAssistantMessage([
        { type: "thinking", thinking: "PRIVATE_THOUGHT_ROUND_1_SECRET" },
        { type: "text", text: "I can see the gap; checking notes.txt first." },
        fauxToolCall("read", { path: "notes.txt" }, { id: "call-1" }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        { type: "thinking", thinking: "PRIVATE_THOUGHT_ROUND_2_SECRET" },
        { type: "text", text: "Read it; checking one more detail." },
        fauxToolCall("read", { path: "notes.txt" }, { id: "call-2" }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        { type: "thinking", thinking: "PRIVATE_THOUGHT_FINAL_SECRET" },
        { type: "text", text: "Separate Neon thread is running." },
      ], { stopReason: "stop" }),
    ]);

    const cookie = await pairedDevice(store, base);
    const { client, request } = await openClient(base, cookie);
    try {
      const res = await request("send", { key: "k-multi", text: "Investigate the gap" });
      assert.equal(res.ok, true);

      await client.wait(() => client.events("settled").some((ev) => ev.key === "k-multi"), "settled");

      const liveAssistant = assistantMessages(client.events("message"));
      assert.deepEqual(
        liveAssistant.map((ev) => ev.text),
        [
          "I can see the gap; checking notes.txt first.",
          "Read it; checking one more detail.",
          "Separate Neon thread is running.",
        ],
      );
      // Interim rounds carry stable answer ids with no key/steps; the final carries key and steps.
      assert.equal(liveAssistant[0].key, undefined);
      assert.equal(liveAssistant[0].steps, undefined);
      assert.equal(liveAssistant[1].key, undefined);
      assert.equal(liveAssistant[1].steps, undefined);
      assert.equal(liveAssistant[2].key, "k-multi");
      assert.equal(liveAssistant[2].steps?.length, 2);
      assert.equal(new Set(liveAssistant.map((ev) => ev.id)).size, 3);
      for (const msg of liveAssistant) assert.match(msg.id, /^answer:\d+$/);

      // Private reasoning must never leak to durable events or any wire frame.
      const serialized = JSON.stringify(client.frames);
      assert.equal(serialized.includes("PRIVATE_THOUGHT_"), false);

      // Fresh reconnect/replay from null yields the exact same durable messages with no duplicates.
      const replayed = await openClient(base, cookie, null);
      try {
        await replayed.client.wait(() => replayed.client.events("settled").some((ev) => ev.key === "k-multi"), "replayed");
        const replayAssistant = assistantMessages(replayed.client.events("message"));
        assert.deepEqual(replayAssistant.map((ev) => ({ id: ev.id, text: ev.text, key: ev.key })),
          liveAssistant.map((ev) => ({ id: ev.id, text: ev.text, key: ev.key })));
      } finally {
        await replayed.client.close();
      }
    } finally {
      await client.close();
    }
  });
});

test("steered follow-up while running preserves prior interim commentary in order across PWA reload and reconnect", async () => {
  const round2Started = deferred();
  const allowRound2 = deferred();

  await withChannel("interim-steer-pwa", {
    tools: ["read"],
    files: { "audit.txt": "factory setup\n" },
    followUpMode: "steer",
    adapter: { followUpMode: "steer" },
  }, async ({ store: gw, base }) => {
    gw.script([
      () => fauxAssistantMessage([
        { type: "text", text: "I'll brief a fresh Neon High auditor on the full factory setup." },
        fauxToolCall("read", { path: "audit.txt" }, { id: "call-audit-1" }),
      ], { stopReason: "toolUse" }),
      async () => {
        round2Started.resolve();
        await allowRound2.promise;
        // Another tool call lets the steered follow-up join this exact run before the final round.
        return fauxAssistantMessage([
          fauxToolCall("read", { path: "audit.txt" }, { id: "call-audit-2" }),
        ], { stopReason: "toolUse" });
      },
      () => fauxAssistantMessage([
        { type: "text", text: "Exactly. Exhibit A." },
      ], { stopReason: "stop" }),
    ]);

    const cookie = await pairedDevice(gw, base);
    await withBrowserGlobals(base, cookie, async () => {
      const db = fakeDb();
      const pwaStore = new Store();
      pwaStore.db = db;
      const conn = new Connection(pwaStore);
      try {
        await until(() => pwaStore.connState === "open", "pwa connected");

        // Owner sends initial request.
        const out1 = await pwaStore.createOutgoing("main", "Start Neon factory audit");
        assert.ok(out1);
        conn.sendOutgoing(out1);

        // Wait until Round 1 committed its interim commentary and Round 2 is paused at the gate.
        await round2Started.promise;
        await until(
          () => assistantMessages(pwaStore.events.get("main") ?? []).some((ev) => ev.text.includes("Neon High auditor")),
          "interim assistant message persisted in PWA store before follow-up",
        );

        // Live activity steps stay visible while the turn is still running (key-less interim did not clear them).
        await until(() => (pwaStore.activity("main")?.steps.length ?? 0) >= 1, "live activity visible");

        // Owner sends steered follow-up while the run is still active.
        const out2 = await pwaStore.createOutgoing("main", "hah like, the prior message came to me");
        assert.ok(out2);
        conn.sendOutgoing(out2);
        await until(
          () => (pwaStore.events.get("main") ?? []).some((ev) => ev.event === "message" && ev.role === "user" && ev.key === out2.key),
          "follow-up echoed",
        );

        // Release Round 2 final answer.
        allowRound2.resolve();
        await until(
          () => pwaStore.outgoing("main", out1.key)?.state === "answered" &&
            pwaStore.outgoing("main", out2.key)?.state === "answered",
          "both inputs settled answered",
        );

        const timeline = (pwaStore.events.get("main") ?? [])
          .filter((ev) => ev.event === "message")
          .map((ev) => ({ role: ev.role, text: ev.text, id: ev.id }));
        assert.deepEqual(timeline.map((row) => [row.role, row.text]), [
          ["user", "Start Neon factory audit"],
          ["assistant", "I'll brief a fresh Neon High auditor on the full factory setup."],
          ["user", "hah like, the prior message came to me"],
          ["assistant", "Exactly. Exhibit A."],
        ]);
        assert.equal(new Set(timeline.map((row) => row.id)).size, 4);
      } finally {
        conn.dispose();
      }

      // Simulate full PWA reload from persisted IndexedDB + reconnect to the gateway.
      const reloaded = new Store();
      reloaded.db = db;
      const snapEvents = await db.transaction("events").store.getAll();
      for (const ev of snapEvents) await reloaded.applyDurable(ev);
      const reloadedConn = new Connection(reloaded);
      try {
        await until(() => reloaded.connState === "open", "reloaded pwa connected");
        const reloadedTimeline = (reloaded.events.get("main") ?? [])
          .filter((ev) => ev.event === "message")
          .map((ev) => [ev.role, ev.text]);
        assert.deepEqual(reloadedTimeline, [
          ["user", "Start Neon factory audit"],
          ["assistant", "I'll brief a fresh Neon High auditor on the full factory setup."],
          ["user", "hah like, the prior message came to me"],
          ["assistant", "Exactly. Exhibit A."],
        ]);
      } finally {
        reloadedConn.dispose();
      }
    });
  });
});

test("interrupted turn with model failure still preserves committed interim commentary", async () => {
  await withChannel("interim-failed", {
    tools: ["read"],
    files: { "check.txt": "ok\n" },
  }, async ({ store, base }) => {
    store.script([
      () => fauxAssistantMessage([
        { type: "text", text: "Checking check.txt before answering." },
        fauxToolCall("read", { path: "check.txt" }, { id: "call-fail" }),
      ], { stopReason: "toolUse" }),
      () => { throw new Error("synthetic provider failure"); },
    ]);

    const cookie = await pairedDevice(store, base);
    const { client, request } = await openClient(base, cookie);
    try {
      const res = await request("send", { key: "k-fail", text: "Check the file" });
      assert.equal(res.ok, true);

      await client.wait(() => client.events("settled").some((ev) => ev.key === "k-fail"), "settled failed");
      const settled = client.events("settled").find((ev) => ev.key === "k-fail");
      assert.equal(settled.outcome, "failed");

      const durable = await appState(store.gateway);
      const assistant = assistantMessages(durable.events);
      assert.deepEqual(assistant.map((ev) => ev.text), ["Checking check.txt before answering."]);
      assert.equal(assistant[0].key, undefined);
      assert.match(assistant[0].id, /^answer:\d+$/);
    } finally {
      await client.close();
    }
  });
});

test("aborted turn with no final answer still preserves committed interim commentary", async () => {
  const round2Started = deferred();
  const allowRound2 = deferred();

  await withChannel("interim-abort", {
    tools: ["read"],
    files: { "abort.txt": "ok\n" },
  }, async ({ store, base }) => {
    store.script([
      () => fauxAssistantMessage([
        { type: "text", text: "Reading abort.txt first." },
        fauxToolCall("read", { path: "abort.txt" }, { id: "call-abort" }),
      ], { stopReason: "toolUse" }),
      async () => {
        round2Started.resolve();
        await allowRound2.promise;
        return fauxAssistantMessage([
          { type: "text", text: "ABORTED_PARTIAL_SHOULD_NOT_PERSIST" },
        ], { stopReason: "aborted" });
      },
    ]);

    const cookie = await pairedDevice(store, base);
    const { client, request } = await openClient(base, cookie);
    try {
      const res = await request("send", { key: "k-abort", text: "Start then abort" });
      assert.equal(res.ok, true);

      await round2Started.promise;
      await client.wait(
        () => assistantMessages(client.events("message")).some((ev) => ev.text === "Reading abort.txt first."),
        "interim committed before abort",
      );

      const abortRes = await request("control", { command: "abort" });
      assert.equal(abortRes.ok, true);
      allowRound2.resolve();

      await client.wait(() => client.events("settled").some((ev) => ev.key === "k-abort"), "settled aborted");
      const settled = client.events("settled").find((ev) => ev.key === "k-abort");
      assert.equal(settled.outcome, "aborted");

      const durable = await appState(store.gateway);
      const assistant = assistantMessages(durable.events);
      assert.deepEqual(assistant.map((ev) => ev.text), ["Reading abort.txt first."]);
      assert.equal(JSON.stringify(durable.events).includes("ABORTED_PARTIAL_SHOULD_NOT_PERSIST"), false);
    } finally {
      allowRound2.resolve();
      await client.close();
    }
  });
});

test("side-thread interim commentary stays isolated to its own thread", async () => {
  await withChannel("interim-side-thread", {
    tools: ["read"],
    files: { "side.txt": "side data\n" },
  }, async ({ store, base }) => {
    store.script([
      () => fauxAssistantMessage([
        { type: "text", text: "Side-thread interim progress." },
        fauxToolCall("read", { path: "side.txt" }, { id: "call-side" }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        { type: "text", text: "Side-thread final answer." },
      ], { stopReason: "stop" }),
    ]);

    const cookie = await pairedDevice(store, base);
    const { client, request } = await openClient(base, cookie);
    try {
      const created = await request("thread.create", { key: "tc-1", title: "Side check" });
      assert.equal(created.ok, true);
      const threadId = created.thread;

      const sent = await request("send", { thread: threadId, key: "k-side", text: "Run side check" });
      assert.equal(sent.ok, true);

      await client.wait(() => client.events("settled").some((ev) => ev.key === "k-side"), "side settled");

      const sideAssistant = assistantMessages(client.events("message"), threadId);
      assert.deepEqual(sideAssistant.map((ev) => ev.text), [
        "Side-thread interim progress.",
        "Side-thread final answer.",
      ]);
      for (const msg of sideAssistant) assert.match(msg.id, new RegExp(`^answer:${threadId}:\\d+$`));
      assert.deepEqual(assistantMessages(client.events("message"), "main"), []);
    } finally {
      await client.close();
    }
  });
});

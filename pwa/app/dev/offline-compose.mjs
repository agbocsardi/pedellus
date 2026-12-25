#!/usr/bin/env node
// Browser regression for offline compose -> reload -> reconnect:
//   1. Unsent composer text is React state only: reload drops it (current baseline).
//   2. A message sent with the gateway connection blocked commits to the outbox,
//      survives reload as a queued/pending bubble, then reconnects under the same
//      send key and is admitted exactly once (one durable echo, one bubble).
//   3. The reopened pending presentation is distinct from the durable receipt.
//
//   node dev/offline-compose.mjs
//
// Needs a built dist/ (`npm run build`). Playwright is resolved from
// PLAYWRIGHT_MODULE or the installed package. The stack runs only on loopback
// with a throwaway browser profile and temp data directory, killed in finally.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, pair, startStack } from "./browser-harness.mjs";

const PAIR_CODE = "BCDEFGHJ";
const PHONE = { width: 390, height: 844 };
const TIMEOUT = 30_000;
const DRAFT_TEXT = "draft that must not survive reload";
const OFFLINE_TEXT = "queued while offline";
const failures = [];

function expect(what, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) {
    failures.push(what);
    if (detail !== undefined) console.log(`     got  ${JSON.stringify(detail)}`);
  }
}

/** IndexedDB outbox rows and durable user messages, straight from the app's own cache. */
async function dbSnapshot(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("durable-app");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const getAll = (store) => new Promise((resolve, reject) => {
      const req = db.transaction(store, "readonly").objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const [outbox, events] = await Promise.all([getAll("outbox"), getAll("events")]);
      return {
        outbox: outbox.map(({ key, thread, text, state, note }) => ({ key, thread, text, state, note })),
        userMessages: events
          .filter((ev) => ev.event === "message" && ev.role === "user")
          .map(({ cursor, id, thread, key, text }) => ({ cursor, id, thread, key, text })),
        assistantMessages: events
          .filter((ev) => ev.event === "message" && ev.role === "assistant")
          .map(({ cursor, id, thread, text }) => ({ cursor, id, thread, text })),
      };
    } finally {
      db.close();
    }
  });
}

/** What the user sees for the open thread's bubbles and connection state. */
function uiSnapshot(page) {
  return page.evaluate(() => ({
    presence: document.querySelector(".presence")?.textContent ?? null,
    composer: document.querySelector('textarea[aria-label="Message"]')?.value ?? null,
    userBubbles: [...document.querySelectorAll(".row.user")].map((row) => {
      const bubble = row.querySelector(".bubble");
      const deliv = row.querySelector(".deliv");
      return {
        text: row.querySelector(".bubble-text")?.textContent ?? "",
        durableId: bubble?.getAttribute("data-message-id") ?? null,
        state: deliv?.getAttribute("data-state") ?? null,
        label: deliv?.textContent ?? null,
        icon: deliv?.querySelector(".deliv-icon")?.getAttribute("aria-label") ?? null,
      };
    }),
    assistantBubbles: document.querySelectorAll(".msg.assistant[data-message-id]").length,
  }));
}

function parseFrames(frames) {
  const sends = [];
  const sendReplies = [];
  const byId = new Map();
  for (const entry of frames) {
    let frame;
    try {
      frame = JSON.parse(entry.data);
    } catch {
      continue;
    }
    if (entry.dir === "out" && frame?.type === "req" && frame.op === "send") {
      const send = { conn: entry.conn, id: frame.id, key: frame.key, thread: frame.thread, text: frame.text };
      sends.push(send);
      byId.set(frame.id, send);
    }
    if (entry.dir === "in" && frame?.type === "res" && byId.has(frame.id)) {
      const send = byId.get(frame.id);
      sendReplies.push({
        conn: entry.conn, id: frame.id, key: send.key, ok: frame.ok,
        duplicate: frame.duplicate, error: frame.error,
      });
    }
  }
  return { sends, sendReplies };
}

const profileDir = mkdtempSync(join(tmpdir(), "pedellus-offline-compose-"));
const stack = await startStack(PAIR_CODE, { NO_PUSH: "1", IDLE_ARCHIVE_MS: "0" });
let context;
const wsFrames = [];
let wsConn = 0;
let offline = false;
let activeRoute = null;

async function setOffline(next) {
  offline = next;
  if (!next || !activeRoute) return;
  const route = activeRoute;
  activeRoute = null;
  await Promise.allSettled([route.ws.close(), route.server.close()]);
}

try {
  // A persistent throwaway profile is the only browser state this check uses.
  context = await chromium.launchPersistentContext(profileDir, { viewport: PHONE });
  // Intercept the stream so the test can take the gateway connection down and
  // record every send request/reply without changing the mock.
  await context.routeWebSocket(/\/v1\/stream(?:\?.*)?$/, (ws) => {
    const conn = ++wsConn;
    if (offline) {
      void ws.close();
      return;
    }
    const server = ws.connectToServer();
    activeRoute = { ws, server };
    ws.onMessage((message) => {
      const data = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
      wsFrames.push({ dir: "out", conn, data });
      server.send(data);
    });
    server.onMessage((message) => {
      const data = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
      wsFrames.push({ dir: "in", conn, data });
      ws.send(data);
    });
  });
  // Also make gateway HTTP unreachable while offline; static app assets stay up.
  await context.route("**/v1/**", (route) => offline ? route.abort() : route.continue());

  const page = context.pages()[0] ?? await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await pair(page, stack.url, PAIR_CODE);
  await page.waitForFunction(() => document.querySelector(".presence")?.textContent === "Online", null,
    { timeout: TIMEOUT });

  // 1. Draft-only: composer text is not persisted; reload loses it.
  await page.fill('textarea[aria-label="Message"]', DRAFT_TEXT);
  expect("typed draft is in the composer before reload",
    await page.inputValue('textarea[aria-label="Message"]') === DRAFT_TEXT);
  await page.reload();
  await page.waitForSelector('textarea[aria-label="Message"]', { timeout: TIMEOUT });
  await page.waitForFunction(() => document.querySelector(".presence")?.textContent === "Online", null,
    { timeout: TIMEOUT });
  const afterDraftReload = {
    ui: await uiSnapshot(page),
    db: await dbSnapshot(page),
  };
  expect("unsent draft is absent after reload", afterDraftReload.ui.composer === "",
    afterDraftReload.ui.composer);
  expect("unsent draft created no outbox row and no durable message",
    afterDraftReload.db.outbox.length === 0 &&
      !afterDraftReload.db.userMessages.some((m) => m.text === DRAFT_TEXT),
    afterDraftReload.db);

  // 2. Sent offline: Send commits the outbox; reload keeps the queued row and bubble.
  await setOffline(true);
  await page.waitForFunction(() => document.querySelector(".presence")?.textContent === "Offline", null,
    { timeout: TIMEOUT });
  await page.fill('textarea[aria-label="Message"]', OFFLINE_TEXT);
  await page.click('button[aria-label="Send"]');
  await page.waitForSelector('.row.user .deliv[data-state="queued"]', { timeout: TIMEOUT });

  const queuedBeforeReload = { ui: await uiSnapshot(page), db: await dbSnapshot(page) };
  const key = queuedBeforeReload.db.outbox[0]?.key;
  expect("offline Send commits one queued outbox row",
    queuedBeforeReload.db.outbox.length === 1 &&
      queuedBeforeReload.db.outbox[0].text === OFFLINE_TEXT &&
      queuedBeforeReload.db.outbox[0].state === "queued" &&
      typeof key === "string" && key.length > 0,
    queuedBeforeReload.db.outbox);
  expect("offline Send shows a pending bubble, not a durable echo",
    queuedBeforeReload.ui.userBubbles.length === 1 &&
      queuedBeforeReload.ui.userBubbles[0].text === OFFLINE_TEXT &&
      queuedBeforeReload.ui.userBubbles[0].durableId === null &&
      queuedBeforeReload.ui.userBubbles[0].state === "queued",
    queuedBeforeReload.ui.userBubbles);
  expect("nothing was sent over the blocked stream",
    parseFrames(wsFrames).sends.filter((s) => s.text === OFFLINE_TEXT).length === 0,
    parseFrames(wsFrames).sends);

  await page.reload();
  await page.waitForSelector('textarea[aria-label="Message"]', { timeout: TIMEOUT });
  await page.waitForFunction(() => document.querySelector(".presence")?.textContent === "Offline", null,
    { timeout: TIMEOUT });
  await page.waitForSelector('.row.user .deliv[data-state="queued"]', { timeout: TIMEOUT });
  const reopened = { ui: await uiSnapshot(page), db: await dbSnapshot(page) };
  expect("queued outbox row survives reload under the same key",
    reopened.db.outbox.length === 1 &&
      reopened.db.outbox[0].key === key &&
      reopened.db.outbox[0].state === "queued" &&
      reopened.db.outbox[0].text === OFFLINE_TEXT,
    reopened.db.outbox);
  expect("queued bubble survives reload as pending, with no durable echo",
    reopened.ui.userBubbles.length === 1 &&
      reopened.ui.userBubbles[0].text === OFFLINE_TEXT &&
      reopened.ui.userBubbles[0].durableId === null &&
      reopened.ui.userBubbles[0].state === "queued" &&
      reopened.ui.userBubbles[0].label === "Waiting to send" &&
      reopened.db.userMessages.length === 0,
    { ui: reopened.ui, userMessages: reopened.db.userMessages });
  // 3. The reopened pending receipt presentation to compare with the durable one.
  const pendingPresentation = {
    durableId: reopened.ui.userBubbles[0].durableId,
    state: reopened.ui.userBubbles[0].state,
    label: reopened.ui.userBubbles[0].label,
    icon: reopened.ui.userBubbles[0].icon,
  };

  // Reconnect: the same key is sent once, admitted once, and rendered once.
  await setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction((text) => {
    const rows = [...document.querySelectorAll(".row.user")];
    return rows.length === 1 &&
      rows[0].querySelector(".bubble")?.getAttribute("data-message-id") !== null &&
      rows[0].querySelector(".bubble-text")?.textContent === text;
  }, OFFLINE_TEXT, { timeout: TIMEOUT });
  await page.waitForFunction(() => {
    const deliv = document.querySelector(".row.user .deliv");
    return document.querySelector(".presence")?.textContent === "Online" &&
      deliv?.getAttribute("data-state") === "answered";
  }, null, { timeout: TIMEOUT });
  const reconnected = { ui: await uiSnapshot(page), db: await dbSnapshot(page), frames: parseFrames(wsFrames) };
  const sends = reconnected.frames.sends.filter((s) => s.key === key);
  const replies = reconnected.frames.sendReplies.filter((r) => r.key === key);
  expect("reconnect sends the queued message exactly once under the same key",
    sends.length === 1 && sends[0].text === OFFLINE_TEXT && sends[0].thread === "main",
    sends);
  expect("gateway admits that key exactly once (duplicate false)",
    replies.length === 1 && replies[0].ok === true && replies[0].duplicate === false,
    replies);
  expect("one durable user echo for the key, no duplicate admission",
    reconnected.db.userMessages.length === 1 &&
      reconnected.db.userMessages[0].id === `u-${key}` &&
      reconnected.db.userMessages[0].key === key &&
      reconnected.db.userMessages[0].text === OFFLINE_TEXT,
    reconnected.db.userMessages);
  expect("one durable bubble, receipt state distinct from pending, no duplicate bubble",
    reconnected.ui.userBubbles.length === 1 &&
      reconnected.ui.userBubbles[0].durableId === `u-${key}` &&
      reconnected.ui.userBubbles[0].text === OFFLINE_TEXT &&
      reconnected.ui.userBubbles[0].state === "answered" &&
      reconnected.ui.userBubbles[0].label !== "Waiting to send" &&
      reconnected.ui.userBubbles[0].label !== "Not sent" &&
      reconnected.ui.userBubbles[0].icon === "Answered" &&
      JSON.stringify(pendingPresentation) !== JSON.stringify({
        durableId: reconnected.ui.userBubbles[0].durableId,
        state: reconnected.ui.userBubbles[0].state,
        label: reconnected.ui.userBubbles[0].label,
        icon: reconnected.ui.userBubbles[0].icon,
      }) &&
      reconnected.ui.assistantBubbles >= 1,
    { pending: pendingPresentation, durable: reconnected.ui.userBubbles, db: reconnected.db.outbox });

  // Reopen after admission: durable receipt stays durable and never resurfaces as pending/Not sent.
  await page.reload();
  await page.waitForSelector('textarea[aria-label="Message"]', { timeout: TIMEOUT });
  await page.waitForFunction(() => document.querySelector(".presence")?.textContent === "Online", null,
    { timeout: TIMEOUT });
  await page.waitForSelector(`.row.user .bubble[data-message-id="u-${key}"]`, { timeout: TIMEOUT });
  const final = { ui: await uiSnapshot(page), db: await dbSnapshot(page), frames: parseFrames(wsFrames) };
  expect("reopen after admission keeps one durable bubble and no pending/Not sent row",
    final.ui.userBubbles.length === 1 &&
      final.ui.userBubbles[0].durableId === `u-${key}` &&
      final.ui.userBubbles[0].state === "answered" &&
      !final.ui.userBubbles.some((b) => ["queued", "sent", "failed"].includes(b.state)) &&
      !final.ui.userBubbles.some((b) => b.label === "Not sent" || b.label === "Waiting to send"),
    final.ui.userBubbles);
  expect("admitted row stays one durable echo under the same key and is not resent",
    final.db.outbox.length === 1 &&
      final.db.outbox[0].key === key &&
      final.db.outbox[0].state === "answered" &&
      final.db.userMessages.length === 1 &&
      final.frames.sends.filter((s) => s.text === OFFLINE_TEXT).length === 1,
    { outbox: final.db.outbox, userMessages: final.db.userMessages,
      sends: final.frames.sends.filter((s) => s.text === OFFLINE_TEXT) });
  expect("no page errors", pageErrors.length === 0, pageErrors);
} finally {
  await context?.close().catch(() => {});
  await stack.stopAll();
  rmSync(profileDir, { recursive: true, force: true });
}
process.exitCode = failures.length ? 1 : 0;

#!/usr/bin/env node
// Browser check for a cold catch-up: with `REPLAY_BACKLOG` durable messages seeded in Main, a
// freshly opened app must hold its place instead of scrolling through the whole history, show the
// "Catching up…" pill while it replays, render the backlog in far fewer frames than it has events
// (the store notifies at most once a frame), and land at the bottom once when the replay finishes.
//
//   node dev/replay-catchup.mjs [events]     (default 600)
//
// Needs a built dist/ (`npm run build`) and Playwright (set PLAYWRIGHT_MODULE if it is not
// installed here).
import { chromium, pair, startStack } from "./browser-harness.mjs";

const PAIR_CODE = "BCDEFGHJ";
/** `DB_NAME` in src/store/db-constants.ts. */
const DB_NAME = "durable-app";
const BACKLOG = Number(process.argv[2] ?? 600);
const failures = [];

function expect(what, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what), console.log(`     got  ${JSON.stringify(detail)}`);
}

const stack = await startStack(PAIR_CODE, { REPLAY_BACKLOG: String(BACKLOG), NO_PUSH: "1", IDLE_ARCHIVE_MS: "0" });
let browser;
try {
  browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  page.on("pageerror", (err) => console.error("page error:", err.message));
  // Sample every frame: where the list sits, whether the catch-up pill is up, and which frames
  // changed the document at all (the message list's renders).
  await page.addInitScript(() => {
    const probe = window.__probe = { ticks: [], mutated: new Set() };
    const sample = () => {
      const el = document.querySelector(".messages");
      probe.ticks.push({
        top: el ? el.scrollTop : -1,
        pill: !!document.querySelector(".catch-up"),
        presence: document.querySelector(".presence")?.textContent ?? "",
      });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    new MutationObserver(() => probe.mutated.add(probe.ticks.length))
      .observe(document, { childList: true, subtree: true, characterData: true });
  });
  // Wipe the local cache before the app opens it on the reload, so the pairing session's own
  // catch-up cannot turn the reload into a warm start.
  await page.addInitScript((name) => {
    if (sessionStorage.getItem("wipe") === null) return;
    sessionStorage.removeItem("wipe");
    indexedDB.deleteDatabase(name);
  }, DB_NAME);
  await pair(page, stack.url, PAIR_CODE);
  // The device cookie is set now: with the cache wiped, the reload replays the whole backlog from
  // an empty checkpoint, which is the cold catch-up this check is about.
  await page.evaluate(() => sessionStorage.setItem("wipe", "1"));
  await page.reload();
  await page.waitForFunction((n) => document.body.innerText.includes(`Backlog message ${n}:`), BACKLOG,
    { timeout: 300_000 });
  await page.waitForFunction(() => document.querySelector(".presence")?.textContent === "Online", null,
    { timeout: 300_000 });
  await page.waitForTimeout(1000);
  const report = await page.evaluate(() => {
    const { ticks, mutated } = window.__probe;
    const catching = ticks.map((x, i) => [x, i]).filter(([x]) => x.presence === "Catching up…");
    const from = catching[0]?.[1] ?? 0;
    const to = catching[catching.length - 1]?.[1] ?? ticks.length - 1;
    const shown = ticks.slice(from, to + 1);
    let moves = 0;
    for (let i = 1; i < shown.length; i++) {
      if (shown[i].top >= 0 && shown[i - 1].top >= 0 && shown[i].top !== shown[i - 1].top) moves++;
    }
    const frames = [...mutated].filter((i) => i >= from && i <= to).length;
    const el = document.querySelector(".messages");
    return {
      pill: catching.some(([x]) => x.pill),
      catchingFrames: shown.length,
      movedFrames: moves,
      movedBy: Math.max(...shown.map((x) => x.top)) - Math.min(...shown.map((x) => x.top)),
      renderedFrames: frames,
      fromBottom: el ? el.scrollHeight - el.scrollTop - el.clientHeight : null,
    };
  });
  expect("the catch-up pill shows while the backlog replays", report.pill, report);
  // One notification per frame is the most the store does now; before, each event rendered.
  expect("the backlog renders in far fewer frames than it has events", report.renderedFrames < BACKLOG / 2, report);
  // The view holds still: only a clamp can move it at all, never a chase after every append.
  expect("the message list does not scroll through the history", report.movedFrames <= 2, report);
  expect("the list lands at the bottom once the replay is done", report.fromBottom !== null && report.fromBottom <= 2,
    report);
} finally {
  await browser?.close().catch(() => {});
  await stack.stopAll();
}
process.exitCode = failures.length ? 1 : 0;

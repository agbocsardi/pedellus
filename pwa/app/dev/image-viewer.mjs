#!/usr/bin/env node
// Browser check for inline images and the image viewer, against the mock's
// `send image` turn (a 1600×900 PNG with a preview size): on a phone the preview
// fills the column at its aspect and the pinned list still ends at the bottom once
// it loads; a tap opens the viewer on the preview, which swaps to the original and
// fits the screen, a tap on the image shows its actual size (scrollable),
// Download as an iOS home-screen app opens the share sheet instead of following the
// link (which would strand the app on the file), and Escape closes the viewer.
//
//   node dev/image-viewer.mjs [screenshot-dir]
//
// Needs a built dist/ (`npm run build`). With a directory, it also saves phone
// screenshots of the chat, the fitted viewer and the actual-size viewer.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, pair, startStack } from "./browser-harness.mjs";

const PAIR_CODE = "BCDEFGHJ";
const SHOTS = process.argv[2];
const PHONE = { width: 390, height: 844 };
const failures = [];

function expect(what, ok, detail) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what), console.log(`     got  ${JSON.stringify(detail)}`);
}
const shoot = (page, name) => SHOTS ? page.screenshot({ path: join(SHOTS, `${name}.png`) }) : undefined;

if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const stack = await startStack(PAIR_CODE);
let browser;
try {
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 2, hasTouch: true });
  // An iOS home-screen app, with a recording stand-in for the share sheet.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
    window.__shared = [];
    navigator.canShare = () => true;
    navigator.share = async ({ files }) => { window.__shared.push(files.map((f) => [f.name, f.type, f.size])); };
  });
  const page = await context.newPage();
  page.on("pageerror", (err) => console.error("page error:", err.message));
  await pair(page, stack.url, PAIR_CODE);

  await page.fill('textarea[aria-label="Message"]', "send image");
  await page.click('button[aria-label="Send"]');
  const thumb = page.locator(".msg.assistant .attachment-image img");
  await thumb.waitFor({ timeout: 20_000 });
  await page.waitForFunction(() => document.querySelector(".msg.assistant .attachment-image img")?.complete);

  const inline = await page.evaluate(() => {
    const img = document.querySelector(".msg.assistant .attachment-image img");
    const msg = img.closest(".msg.assistant");
    const list = document.querySelector(".messages");
    return { img: img.getBoundingClientRect().width, column: msg.getBoundingClientRect().width,
      gap: list.scrollHeight - list.scrollTop - list.clientHeight };
  });
  expect("inline image fills the column", Math.abs(inline.img - inline.column) <= 1, inline);
  const sized = await thumb.evaluate((img) => ({ src: img.getAttribute("src"), ratio: img.width / img.height }));
  expect("inline image is the preview, at its aspect", sized.src.endsWith("?view=preview") &&
    Math.abs(sized.ratio - 16 / 9) < 0.02, sized);
  expect("list still pinned to the bottom after the image loads", inline.gap <= 2, inline);
  await shoot(page, "chat");

  await page.getByRole("button", { name: "View gradient.png" }).click();
  const viewer = page.locator("dialog.artifact-layer[open] .image-view img");
  await viewer.waitFor();
  // The preview shows first; the original replaces it once loaded.
  await page.waitForFunction(() => {
    const img = document.querySelector(".image-view img");
    return img?.complete && !img.getAttribute("src").includes("?");
  });
  expect("viewer swaps the preview for the original", true);
  const fitted = await viewer.evaluate((img) => {
    const r = img.getBoundingClientRect();
    return { w: r.width, h: r.height, right: r.right, bottom: r.bottom };
  });
  expect("viewer fits the image on screen", fitted.right <= PHONE.width && fitted.bottom <= PHONE.height &&
    Math.abs(fitted.w / fitted.h - 16 / 9) < 0.02, fitted);
  await shoot(page, "viewer-fitted");

  await viewer.click();
  const actual = await page.evaluate(() => {
    const box = document.querySelector(".image-view");
    return { w: document.querySelector(".image-view img").getBoundingClientRect().width,
      scrolls: box.scrollWidth > box.clientWidth };
  });
  expect("a tap shows the actual size, scrollable", actual.w === 1600 && actual.scrolls, actual);
  await shoot(page, "viewer-actual");

  const before = page.url();
  await page.locator("dialog.artifact-layer[open] .artifact-action").click();
  await page.waitForFunction(() => window.__shared.length > 0);
  const shared = await page.evaluate(() => window.__shared);
  expect("Download shares the file and stays in the app", page.url() === before &&
    shared[0]?.[0]?.[0] === "gradient.png" && shared[0][0][1] === "image/png" && shared[0][0][2] > 0, shared);

  await page.keyboard.press("Escape");
  await page.waitForSelector("dialog.artifact-layer", { state: "detached" });
  expect("Escape closes the viewer", true);

  // A custom avatar: the first visit learns the manifest; a reload draws it before a
  // deliberately slow manifest answers.
  const SPRITE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="tomato"/></svg>';
  let manifestDelay = 0;
  await page.route("**/avatar/manifest.json", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, manifestDelay));
    await route.fulfill({ contentType: "application/json",
      body: JSON.stringify({ custom: true, states: { idle: { hold: "/avatar/idle.svg?v=1" } } }) });
  });
  await page.route("**/avatar/idle.svg*", (route) => route.fulfill({ contentType: "image/svg+xml", body: SPRITE,
    headers: { "cache-control": "public, max-age=31536000, immutable" } }));
  await page.reload();
  await page.waitForSelector(".avatar img.avatar-hold", { timeout: 10_000 });
  manifestDelay = 5_000;
  await page.reload();
  const early = await page.waitForSelector(".avatar img.avatar-hold", { timeout: 2_000 }).then(() => true, () => false);
  expect("a reload draws the remembered custom avatar before the manifest answers", early);
} finally {
  await browser?.close().catch(() => {});
  await stack.stopAll();
}
process.exitCode = failures.length ? 1 : 0;

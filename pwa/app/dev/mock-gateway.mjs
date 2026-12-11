#!/usr/bin/env node
// Development mock of the pedellus gateway's /v1 surface, speaking
// protocol v2 (../../protocol/v2.md). Pairs with a printed one-time code
// and has independent fake agent turns per thread. State is in memory,
// including throwaway VAPID keys: pushes are really sent (with web-push) to
// the stored subscription whenever an answer or notice is produced for a
// device without an open stream. NO_PUSH=1 makes push look unconfigured.
// TLS_CERT/TLS_KEY serve the same handler over HTTPS for the native fixture.
import { randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { crc32, deflateSync } from "node:zlib";
import { generateVAPIDKeys, sendNotification, setVapidDetails } from "web-push";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8791);
const AGENT_NAME = process.env.AGENT_NAME?.trim() || "Pedellus";
if ([...AGENT_NAME].length > 40) throw new Error("AGENT_NAME must be at most 40 characters");
const FRAME_BYTES = 262_144;
const SEND_TEXT_CHARS = 16_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REPLAY_BATCH = 500;
const MAX_MESSAGE_PARTS = 64;
const IDLE_ARCHIVE_MS = Number(process.env.IDLE_ARCHIVE_MS ?? 14 * 24 * 60 * 60 * 1000);
// TLS_CERT/TLS_KEY serve the handler over HTTPS with a supplied certificate pair,
// which the native fixture (ios/scripts/native-mock.mjs) needs; plain HTTP on
// loopback stays the default. Web Push has no native client, so TLS fixture mode
// leaves it unconfigured instead of making throwaway VAPID keys.
const TLS_CERT = process.env.TLS_CERT;
const TLS_KEY = process.env.TLS_KEY;
if ((TLS_CERT === undefined) !== (TLS_KEY === undefined)) {
  throw new Error("TLS_CERT and TLS_KEY must be set together");
}
let tls = null;
if (TLS_CERT !== undefined && TLS_KEY !== undefined) {
  try {
    tls = { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) };
  } catch {
    throw new Error("TLS_CERT or TLS_KEY could not be read");
  }
}
// NATIVE_FIXTURE=1 adds the synthetic custom-avatar routes the native app fixture uses.
const NATIVE_FIXTURE = process.env.NATIVE_FIXTURE === "1";
/** One machine-readable startup line, for scripts that need the real port. */
const STARTUP_PREFIX = "__mock_startup__";
// Push is on by default, with throwaway VAPID keys made at start. Set NO_PUSH=1
// to make `push.key`/`push.subscribe` answer `unsupported`, like a gateway
// without push configured.
const PUSH = process.env.NO_PUSH !== "1" && tls === null;
const PUSH_ENDPOINT_MAX = 2_048;
const PUSH_P256DH_MAX = 128;
const PUSH_AUTH_MAX = 64;
const PUSH_UNREAD_CAP = 99;
// One device's send is abandoned after this, so a push service that never
// answers cannot hold that device in flight.
const PUSH_TIMEOUT_MS = Number(process.env.PUSH_TIMEOUT_MS ?? 10_000);
const B64URL = /^[A-Za-z0-9_-]+$/;
const LABEL_RE = /^[^\p{Cc}\u2028\u2029]{1,40}$/u;
const TITLE_RE = /^[^\p{Cc}\u2028\u2029]{1,80}$/u;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // [A-Z2-9] minus I, O
// Files (protocol v2, Files). The app enforces the same bounds before sending.
const UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_NAME_CHARS = 120;
const UPLOADS_PER_MINUTE = 30;
const MAX_ATTACHMENTS = 10;
const UPLOAD_ID_RE = /^f_[A-Za-z0-9_-]{22}$/;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
/** NO_UPLOADS=1 stands in for a gateway without media storage configured. */
const UPLOADS = process.env.NO_UPLOADS !== "1";
const MIME_RE = /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+_-]+$/;
// Voice calls (protocol v2, "Voice calls"; design in docs/VOICE.md). The mock has no provider:
// each ~1 s of received audio becomes one canned caption and then a spoken tone, which is what
// the call UI needs to exercise. NO_VOICE=1 stands in for a gateway without `app.voice`.
const VOICE_MAX_AUDIO_BYTES = 32_000;
const VOICE_IN_RATE = 16_000;
const VOICE_OUT_RATE = 24_000;
const VOICE = process.env.NO_VOICE !== "1";
// v2.md, Agent files and artifacts: the header the real gateway sends for `?view=artifact`.
const ARTIFACT_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; " +
  "frame-ancestors 'self'";
// Synthetic custom avatar (docs/APP.md, "Custom avatar sprites"): the six states, each
// with an optional second frame. Only reachable with NATIVE_FIXTURE=1.
const AVATAR_STATES = ["idle", "queued", "thinking", "tool", "error", "offline"];
const AVATAR_SPRITE_RE = /^(idle|queued|thinking|tool|error|offline)(-accent)?\.svg$/;
const AVATAR_COLORS = {
  idle: "#0E7A6A", queued: "#B8860B", thinking: "#5B5BD6",
  tool: "#0B6FB8", error: "#C0392B", offline: "#6E6C64",
};

/** Fixed markup per state and frame: no scripts, no external refs, no filesystem. */
function avatarSvg(state, accent) {
  const color = AVATAR_COLORS[state];
  const lift = accent ? 2 : 0;
  const beacon = accent ? `<circle cx="50" cy="14" r="4" fill="${color}"/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" focusable="false">` +
    `<title>native fixture avatar ${state}${accent ? " accent" : ""}</title>` +
    `<rect width="64" height="64" rx="14" fill="${color}" opacity="0.12"/>` +
    `<circle cx="32" cy="${32 - lift}" r="18" fill="none" stroke="${color}" stroke-width="3"/>` +
    `<circle cx="26" cy="${27 - lift}" r="2.5" fill="${color}"/>` +
    `<circle cx="38" cy="${27 - lift}" r="2.5" fill="${color}"/>` +
    `<path d="M26 ${39 - lift}q6 5 12 0" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round"/>` +
    beacon + `</svg>\n`;
}

const AVATAR_MANIFEST = JSON.stringify({
  custom: true,
  states: Object.fromEntries(AVATAR_STATES.map((state) => [state, {
    hold: `/avatar/${state}.svg?v=1`,
    accent: `/avatar/${state}-accent.svg?v=1`,
  }])),
});

const pairCode =
  process.argv[2] ||
  Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
const pairExpires = Date.now() + 10 * 60 * 1000;
let pairUsed = false;
console.log(`pair code (single use, 10 min): ${pairCode}`);

/** token -> device label */
const tokens = new Map();
/** send key -> { text, attachments } (idempotency for at least the mock's lifetime) */
const admitted = new Map();
/** upload id -> { token, name, type, size, bytes, at, used }; memory only */
const files = new Map();
/** device token -> upload timestamps in the last minute */
const uploadTimes = new Map();
/** token -> highest acked cursor */
const acks = new Map();
/** `${thread}:${id}` -> open owner question, for the mock's `answer` */
const questions = new Map();
/** token -> { endpoint, keys }; one subscription per device */
const subscriptions = new Map();
/** device tokens whose push send is in flight */
const pushing = new Set();
const vapid = PUSH ? generateVAPIDKeys() : null;
if (vapid) setVapidDetails("mailto:mock@durable.invalid", vapid.publicKey, vapid.privateKey);
/** all durable events, cursor ascending */
const events = [];
let cursor = 0;
const threads = new Map();
const created = new Map(); // create key -> thread id
const MAX_OPEN_THREADS = 50;
/** hello.commands, in menu order (stands in for the gateway's command catalogue) */
const COMMANDS = [
  { name: "new", summary: "Start a fresh context in this thread", usage: "Usage: /new" },
  { name: "abort", summary: "Stop the running turn", usage: "Usage: /abort" },
  { name: "status", summary: "Show what the agent is doing", usage: "Usage: /status" },
  { name: "model", args: "[preset]", summary: "Show or switch the model preset", usage: "Usage: /model [fast|smart|deep]" },
  { name: "digest", summary: "Summarise recent activity", usage: "Usage: /digest" },
  { name: "compact", summary: "Compact the context to free space", usage: "Usage: /compact" },
  { name: "help", summary: "List the available commands", usage: "Usage: /help" },
];
/** hello.presets, in config order; each thread starts on DEFAULT_PRESET */
const PRESETS = [
  { name: "fast", label: "Fast", model: "anthropic/claude-haiku-5-5", thinking: "off" },
  { name: "smart", label: "Smart", model: "anthropic/claude-sonnet-5-5", thinking: "low" },
  { name: "deep", label: "Deep", model: "anthropic/claude-opus-5-5", thinking: "high" },
];
const DEFAULT_PRESET = "smart";
/** live streams: { ws, token, helloed } */
const sockets = new Set();
/** The one open voice call, if any: a second call closes the older one with 4409. */
let voiceCall = null;
const rateFailures = [];

const iso = () => new Date().toISOString();

function addThread(id, title, origin) {
  const at = iso();
  const thread = {
    info: { id, title, archived: false, origin, createdAt: at, lastAt: at },
    state: "idle", running: null, queue: [], preset: DEFAULT_PRESET, tasks: [],
  };
  threads.set(id, thread);
  return thread;
}

/** Fake background work for the Tasks view; no task event stream, the app refetches. */
let fakeTaskId = 0;
const TASK_ID_RE = /^[wc]:[A-Za-z0-9_-]{1,80}$/;
const TASK_ACTIVE = new Set(["running", "queued", "scheduled"]);

function addFakeTasks(thread) {
  const now = Date.now();
  thread.tasks.push({
    id: `w:${++fakeTaskId}`,
    kind: "worker",
    title: "Check the deploy log for failed jobs",
    state: "running",
    createdAt: iso(),
    detail: "shared workspace",
  });
  thread.tasks.push({
    id: `c:cron-${randomBytes(8).toString("hex")}`,
    kind: "cron",
    title: "Standup reminder",
    state: "scheduled",
    createdAt: new Date(now + 60_000).toISOString(),
    nextAt: new Date(now + 3_600_000).toISOString(),
    detail: "every hour",
  });
}

/** This thread's own tasks, newest first; never another thread's. */
function tasksFor(thread) {
  if (!thread) return [];
  return [...thread.tasks]
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
    .slice(0, 50);
}
const main = addThread("main", "Main");
const full = () => [...threads.values()].filter((t) => t !== main && !t.info.archived).length >= MAX_OPEN_THREADS;

/** The owner's reaction palette (protocol v2, Reactions). */
const REACTIONS = ["👍", "👎", "❤️", "😂", "🤔", "🎉"];

function isDurable(ev) {
  return ev.event === "message" || ev.event === "settled" || ev.event === "divider" ||
    ev.event === "reaction" || ev.event === "read" || ev.event === "thread" || ev.event === "question";
}

function broadcast(ev) {
  if (isDurable(ev)) {
    ev.cursor = ++cursor;
    events.push(ev);
    // A new answer or notice is the only thing worth waking a sleeping
    // device for. A split message wakes once, on its first part.
    if (ev.event === "message" && (ev.role === "assistant" || ev.role === "notice") && !ev.part?.i) {
      void pushDevices(ev.thread);
    }
  }
  const frame = JSON.stringify(ev);
  for (const s of sockets) {
    if (s.helloed && s.ws.readyState === s.ws.OPEN) s.ws.send(frame);
  }
}

function emit(thread, event, fields = {}) {
  if (event === "status") thread.state = fields.state;
  if (fields.at) thread.info.lastAt = fields.at;
  broadcast({ type: "event", event, thread: thread.info.id, ...fields });
}

function threadChanged(thread) {
  // Keep a snapshot in replay, not a pointer to mutable metadata.
  broadcast({ type: "event", event: "thread", thread: { ...thread.info } });
}

function archiveIdle() {
  for (const t of threads.values()) {
    if (t === main || t.info.archived || t.running || t.queue.length) continue;
    if (Date.now() - Date.parse(t.info.lastAt) < IDLE_ARCHIVE_MS) continue;
    t.info.archived = true;
    t.info.archivedReason = "idle";
    threadChanged(t);
  }
}
if (IDLE_ARCHIVE_MS > 0) setInterval(archiveIdle, Math.min(IDLE_ARCHIVE_MS, 1000)).unref();

function notice(thread, text) {
  emit(thread, "message", { id: `n${cursor + 1}`, role: "notice", text, at: iso() });
}

/** Six escaped bytes per UTF-16 unit is the worst case, so this keeps every part frame small. */
const PART_CHARS = 24_000;

/** Split one long text into parts, never between the halves of a surrogate pair (v2.md). */
function splitText(text) {
  const parts = [];
  let index = 0;
  while (index < text.length && parts.length < MAX_MESSAGE_PARTS) {
    let end = Math.min(text.length, index + PART_CHARS);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    parts.push(text.slice(index, end));
    index = end;
  }
  return parts;
}

/** Emit one durable `message`, as its parts when it is too long for a single frame. */
function emitMessage(thread, { text, ...fields }) {
  const parts = splitText(text);
  if (parts.length < 2) {
    emit(thread, "message", { ...fields, text });
    return;
  }
  // Steps live on the first part only, like the gateway's split messages.
  const { steps, omitted, ...rest } = fields;
  parts.forEach((part, i) => emit(thread, "message", i === 0
    ? { ...fields, text: part, part: { i, n: parts.length } }
    : { ...rest, text: part, part: { i, n: parts.length } }));
}

/**
 * Three fake tool steps for a "use tools" turn, one of them failing, so the app's collapsed line,
 * step list and step detail have something real to render. They are non-durable, like the
 * gateway's `activity` events; the final answer carries the same bounded list.
 */
function toolSteps(base) {
  const at = (ms) => new Date(base + ms).toISOString();
  const step = (id, tool, state, started, ended) => ({
    id, tool, state, startedAt: at(started), ...(ended === undefined ? {} : { endedAt: at(ended) }),
  });
  return [
    () => [step("s1", "read", "running", 300)],
    () => [step("s1", "read", "done", 300, 640), step("s2", "bash", "running", 660)],
    () => [
      step("s1", "read", "done", 300, 640),
      step("s2", "bash", "failed", 660, 980),
      step("s3", "web_search", "running", 990),
    ],
    () => [
      step("s1", "read", "done", 300, 640),
      step("s2", "bash", "failed", 660, 980),
      step("s3", "web_search", "done", 990, 1330),
    ],
  ];
}

function startTurn(thread) {
  const key = thread.queue.shift();
  if (!key) return;
  const asked = admitted.get(key)?.text ?? "";
  const text = answerFor(key);
  // Stream a bounded number of preview ticks, whatever the answer's length.
  const width = Math.max(1, Math.ceil(text.length / 40));
  const chunks = text.match(new RegExp(`[\\s\\S]{1,${width}}`, "g")) ?? [""];
  const turn = thread.running = { key, timers: [] };
  const at = (ms, fn) => turn.timers.push(setTimeout(fn, ms));

  emit(thread, "status", { state: "queued" });
  at(300, () => emit(thread, "status", { state: "thinking" }));
  const artifact = /make artifact/i.test(asked) ? sendArtifact("downloads.html", "text/html", ARTIFACT_HTML)
    : /send image/i.test(asked) ? sendImage() : undefined;
  const tools = /use tools/i.test(asked) ? toolSteps(Date.now()) : undefined;
  if (tools) {
    const labels = ["read", "bash", "web_search"];
    tools.forEach((steps, index) => at(320 + index * 340, () => {
      emit(thread, "status", { state: "tool", label: labels[Math.min(index, 2)] });
      broadcast({ type: "event", event: "activity", thread: thread.info.id, key, steps: steps() });
    }));
  }
  for (let n = 1; n <= chunks.length; n++) {
    at(600 + n * 90, () => emit(thread, "preview", { key, text: chunks.slice(0, n).join("") }));
  }
  at(600 + chunks.length * 90 + 200, () => {
    emitMessage(thread, {
      id: `a-${key}`, role: "assistant", text, at: iso(), key,
      ...(artifact === undefined ? {} : { attachments: [artifact] }),
      ...(tools === undefined ? {} : { steps: tools[3]() }),
    });
    emit(thread, "settled", { key, outcome: "answered" });
    emit(thread, "status", { state: "idle" });
    thread.running = null;
    startTurn(thread);
  });
}
// -- Web Push ---------------------------------------------------------------

/** A device with a hello'd, open stream gets no push. */
function streamOpen(token) {
  for (const s of sockets) {
    if (s.token === token && s.helloed && s.ws.readyState === s.ws.OPEN) return true;
  }
  return false;
}

/** Durable assistant/notice messages above this device's acked cursor. */
function unreadFor(token) {
  const acked = acks.get(token) ?? 0;
  let n = 0;
  for (const ev of events) {
    if (ev.cursor <= acked || ev.event !== "message") continue;
    if (ev.role !== "assistant" && ev.role !== "notice") continue;
    if (ev.part && ev.part.i !== 0) continue;
    if (ev.cursor <= (threads.get(ev.thread)?.read ?? 0)) continue;
    n++;
  }
  return Math.min(n, PUSH_UNREAD_CAP);
}

/** Topic header: a newer push for one thread replaces an undelivered older one. */
const topicFor = (thread) => Buffer.from(thread, "utf8").toString("base64url").slice(0, 32);

/**
 * One device. Runs beside the others (not after them) and is bounded by its own
 * socket timeout, so a hung endpoint delays nobody and frees its in-flight flag.
 */
async function pushOne(token, sub, thread) {
  pushing.add(token);
  const payload = { v: 2, thread, unread: unreadFor(token) };
  const device = tokens.get(token) ?? "device";
  console.log(`push → "${device}": thread ${thread}, unread ${payload.unread}`);
  try {
    await sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload), {
      TTL: 24 * 60 * 60,
      urgency: "normal",
      topic: topicFor(thread),
      timeout: PUSH_TIMEOUT_MS,
    });
  } catch (err) {
    const status = err?.statusCode;
    if (status === 404 || status === 410) {
      // The push service dropped this subscription; forget it.
      subscriptions.delete(token);
      console.log(`push subscription gone (${status}); removed "${device}"`);
    } else {
      console.log(`push failed for "${device}": ${status ?? err?.message ?? "unknown error"}`);
    }
  } finally {
    pushing.delete(token);
  }
}

/** Content-free payload, never message text (protocol v2, Notifications). */
async function pushDevices(thread) {
  if (!PUSH) return;
  const sends = [];
  for (const [token, sub] of subscriptions) {
    if (pushing.has(token) || streamOpen(token)) continue;
    sends.push(pushOne(token, sub, thread));
  }
  await Promise.allSettled(sends);
}

// -- fake agent turns -------------------------------------------------------

/** A long answer for the mock: multi-byte text and emoji, several parts big. */
function longAnswer(asked) {
  const unit = 'Absatz mit Grüßen, 🙂👋🏽 Emoji, "Zitat" und Umlauten — 日本語.';
  const rows = [`A deliberately long answer to **${asked.slice(0, 40)}**, sent as parts.`, ""];
  while (rows.join("\n").length < 160_000) rows.push(`${rows.length}. ${unit}`);
  return rows.join("\n");
}

/**
 * A small interactive chart the "agent" made: one artifact (.html) sent as a durable
 * assistant message attachment (v2.md, Agent files and artifacts). It needs no network
 * and no same-origin access, so the sandboxed frame is all it gets.
 */
const ARTIFACT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Weekly downloads</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 14px; font: 14px/1.4 -apple-system, "Segoe UI", Roboto, sans-serif;
    background: #f7f6f3; color: #22211e; }
  @media (prefers-color-scheme: dark) { body { background: #212422; color: #eae8e2; } }
  h1 { margin: 0 0 2px; font-size: 15px; font-weight: 600; }
  p.sub { margin: 0 0 10px; font-size: 12px; opacity: 0.65; }
  .bars { display: flex; align-items: flex-end; gap: 6px; height: 120px; }
  .bar { flex: 1; display: flex; align-items: flex-end; height: 100%; }
  .bar span { width: 100%; border-radius: 4px 4px 0 0; background: #0e7a6a; transition: height 0.18s ease; }
  @media (prefers-color-scheme: dark) { .bar span { background: #4fbfa9; } }
  .days { display: flex; gap: 6px; margin-top: 4px; font-size: 10px; opacity: 0.6; }
  .days span { flex: 1; text-align: center; }
  .row { display: flex; gap: 8px; margin-top: 12px; }
  button { flex: 1; min-height: 32px; border: 1px solid currentColor; border-radius: 8px;
    background: none; color: inherit; font: inherit; opacity: 0.8; }
  button[aria-pressed="true"] { opacity: 1; font-weight: 600; border-width: 2px; }
</style>
</head>
<body>
<h1>Weekly downloads</h1>
<p class="sub" id="caption">This month</p>
<div class="bars" id="bars"></div>
<div class="days" id="days"></div>
<div class="row">
  <button data-set="0" aria-pressed="true">This month</button>
  <button data-set="1" aria-pressed="false">Last month</button>
</div>
<script>
  var days = ["M", "T", "W", "T", "F", "S", "S"];
  var sets = [[12, 18, 9, 24, 30, 21, 35], [8, 14, 22, 11, 19, 27, 16]];
  var bars = document.getElementById("bars");
  var labels = document.getElementById("days");
  var caption = document.getElementById("caption");
  days.forEach(function (day) {
    var cell = document.createElement("span");
    cell.textContent = day;
    labels.appendChild(cell);
  });
  sets[0].forEach(function () {
    bars.appendChild(document.createElement("div")).className = "bar";
  });
  function draw(set) {
    var max = Math.max.apply(null, sets[set]);
    Array.prototype.forEach.call(bars.children, function (bar, i) {
      var fill = bar.firstChild || bar.appendChild(document.createElement("span"));
      fill.style.height = Math.round((sets[set][i] / max) * 100) + "%";
    });
    caption.textContent = set === 0 ? "This month" : "Last month";
  }
  Array.prototype.forEach.call(document.querySelectorAll("button"), function (button) {
    button.addEventListener("click", function () {
      Array.prototype.forEach.call(document.querySelectorAll("button"), function (other) {
        other.setAttribute("aria-pressed", String(other === button));
      });
      draw(Number(button.dataset.set));
    });
  });
  draw(0);
</script>
</body>
</html>
`;

/** Store one artifact in memory and describe it as an `AttachmentInfo` of kind "artifact". */
function sendArtifact(name, type, body) {
  const bytes = Buffer.from(body, "utf8");
  const id = `f_${randomBytes(16).toString("base64url")}`;
  // No owner token: v2.md lets any paired device fetch a referenced file.
  files.set(id, { token: null, name, type, size: bytes.length, bytes, at: Date.now(), used: true, artifact: true });
  return { id, name, type, size: bytes.length, kind: "artifact" };
}

/** A 1600×900 gradient PNG sent as an agent file of kind "image", for the inline view and viewer. */
function sendImage() {
  const [w, h] = [1600, 900];
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (x * 255) / w; raw[o + 1] = (y * 255) / h; raw[o + 2] = ((x + y) >> 4) % 2 ? 200 : 120;
    }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, "latin1");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  const id = `f_${randomBytes(16).toString("base64url")}`;
  files.set(id, { token: null, name: "gradient.png", type: "image/png", size: bytes.length, bytes, at: Date.now(), used: true });
  // The mock serves the original for `?view=preview`, which v2.md allows for a small enough image.
  return { id, name: "gradient.png", type: "image/png", size: bytes.length, kind: "image", preview: { width: w, height: h } };
}

function answerFor(key) {
  const sent = admitted.get(key);
  const asked = sent?.text ?? "…";
  // A voice note on its own: the mock cannot transcribe it, so say it was heard.
  if (!asked.trim() && sent?.attachments?.some((f) => f.kind === "audio")) return "(heard a voice note)";
  // Ask for "use tools" to get three activity steps before the answer.
  if (/use tools/i.test(asked)) return "Used three mock tools, and one of them failed.";
  // Ask for "make artifact" to get the card, the viewer and the sandboxed frame.
  if (/make artifact/i.test(asked)) {
    return "Made it an artifact: **downloads.html** runs only inside the sandboxed frame, " +
      "with no network, no cookie and no access to this app.";
  }
  // Ask for "send image" to get a large inline image and its full-screen viewer.
  if (/send image/i.test(asked)) return "Here is a 1600×900 test image.";
  // Ask for "a long answer" to exercise a split durable message.
  if (/long answer/i.test(asked)) return longAnswer(asked);
  const short = asked.length > 60 ? asked.slice(0, 60) + "…" : asked;
  return [
    `Sure — here is a mock answer to **${short}**.`,
    "",
    "The plan, briefly:",
    "",
    "1. receive your message over the stream",
    "2. stream this answer back as a `preview`",
    "3. settle the turn with a durable `message`",
    "",
    "A code block, to check horizontal scroll and the copy button:",
    "",
    "```js",
    "function durable() {",
    '  return "cursor-based, at-least-once, acked";',
    "}",
    "```",
    "",
    "> Everything after this point is filler so the stream visibly ticks: the quick brown fox jumps over the lazy dog while five wizards quench a very long sentence indeed.",
  ].join("\n");
}

function abortTurn(thread) {
  if (!thread.running) return;
  for (const timer of thread.running.timers) clearTimeout(timer);
  emit(thread, "settled", { key: thread.running.key, outcome: "aborted" });
  emit(thread, "status", { state: "idle" });
  thread.running = null;
}

// -- HTTP: pairing ----------------------------------------------------------

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const kindOf = (type) =>
  type.startsWith("image/") ? "image" : type.startsWith("audio/") ? "audio" : "file";

/** Unreferenced uploads are discarded after 24 h (v2.md, Files). */
function pruneUploads() {
  const now = Date.now();
  for (const [id, file] of files) {
    if (!file.used && now - file.at > UPLOAD_TTL_MS) files.delete(id);
  }
}
if (UPLOADS) setInterval(pruneUploads, 60_000).unref();

/** `X-Filename` is percent-encoded UTF-8; 1–120 characters after decoding. */
function uploadName(req) {
  const raw = req.headers["x-filename"];
  if (typeof raw !== "string") return null;
  let name;
  try {
    name = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  const chars = [...name].length;
  return chars >= 1 && chars <= UPLOAD_NAME_CHARS ? name : null;
}

function mediaType(req) {
  const raw = req.headers["content-type"];
  const type = typeof raw === "string" ? raw.split(";")[0].trim().toLowerCase() : "";
  return type.length <= 100 && MIME_RE.test(type) ? type : null;
}

/** Raw request bytes, capped; rejects with `tooLarge` instead of buffering past it. */
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (d) => {
      size += d.length;
      if (size > limit) {
        const err = new Error("too_large");
        err.tooLarge = true;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function disposition(file) {
  // v2.md: inline for image/* except SVG (it is scriptable) and for audio/*.
  if ((file.type.startsWith("image/") && file.type !== "image/svg+xml") || file.type.startsWith("audio/")) {
    return "inline";
  }
  const ascii = file.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on("data", (d) => {
      size += d.length;
      if (size > 4096) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      parts.push(d);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

async function pair(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    json(res, 400, { error: "bad_request" });
    return;
  }
  const { code, label } = body ?? {};
  if (
    typeof code !== "string" ||
    typeof label !== "string" ||
    !LABEL_RE.test(label.trim())
  ) {
    json(res, 400, { error: "bad_request" });
    return;
  }
  // rate limit: more than 5 failures per minute across all clients
  const now = Date.now();
  while (rateFailures.length && rateFailures[0] < now - 60_000) rateFailures.shift();
  const codeOk =
    !pairUsed && Date.now() < pairExpires && code.trim().toUpperCase() === pairCode;
  if (!codeOk) {
    rateFailures.push(now);
    const status = rateFailures.length > 5 ? 429 : 401;
    json(res, status, { error: status === 429 ? "rate_limited" : "invalid_code" });
    return;
  }
  pairUsed = true;
  const token = randomBytes(32).toString("hex");
  const device = label.trim();
  tokens.set(token, device);
  // Secure omitted: this is plain HTTP on loopback in development.
  res.setHeader(
    "Set-Cookie",
    `durable_device=${token}; Path=/v1; HttpOnly; SameSite=Strict; Max-Age=34560000`,
  );
  res.writeHead(204).end();
  console.log(`paired device "${device}"`);
}

/** `POST /v1/upload`: raw bytes, cookie-authenticated, memory only. */
async function upload(req, res) {
  if (!UPLOADS) return json(res, 400, { error: "unsupported" });
  const token = cookieToken(req);
  if (!token || !tokens.has(token)) return json(res, 401, { error: "unauthorized" });
  const now = Date.now();
  const recent = (uploadTimes.get(token) ?? []).filter((at) => at > now - 60_000);
  uploadTimes.set(token, recent);
  if (recent.length >= UPLOADS_PER_MINUTE) return json(res, 429, { error: "rate_limited" });
  const name = uploadName(req);
  const type = mediaType(req);
  if (!name || !type) return json(res, 400, { error: "bad_request" });
  if (Number(req.headers["content-length"]) > UPLOAD_BYTES) return json(res, 413, { error: "too_large" });
  let bytes;
  try {
    bytes = await readRaw(req, UPLOAD_BYTES);
  } catch (err) {
    return json(res, err?.tooLarge ? 413 : 400, { error: err?.tooLarge ? "too_large" : "bad_request" });
  }
  recent.push(now);
  pruneUploads();
  const id = `f_${randomBytes(16).toString("base64url")}`;
  files.set(id, { token, name, type, size: bytes.length, bytes, at: now, used: false });
  json(res, 201, { id });
}

/** `GET /v1/files/<id>`: only files a durable message references. */
function download(req, res, url) {
  const token = cookieToken(req);
  if (!token || !tokens.has(token)) return json(res, 401, { error: "unauthorized" });
  const id = url.pathname.slice("/v1/files/".length);
  const file = UPLOAD_ID_RE.test(id) ? files.get(id) : undefined;
  if (!file || !file.used) return json(res, 404, { error: "bad_request" });
  // `?view=artifact` is the only way an artifact is ever rendered; without it the
  // bytes download like any other document (v2.md, Agent files and artifacts).
  const asArtifact = file.artifact === true && url.searchParams.get("view") === "artifact";
  res.writeHead(200, {
    "Content-Type": file.type,
    "Content-Length": file.size,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": asArtifact ? ARTIFACT_CSP : "sandbox",
    "Cache-Control": "private, max-age=31536000, immutable",
    "Content-Disposition": asArtifact ? "inline" : disposition(file),
  });
  res.end(file.bytes);
}

/** Synthetic avatar fixtures: unauthenticated, and only allowlisted sprite names. */
function avatarManifest(res) {
  const body = Buffer.from(AVATAR_MANIFEST);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function avatarSprite(res, name) {
  const match = AVATAR_SPRITE_RE.exec(name);
  if (match === null) return json(res, 404, { error: "not_found" });
  const body = Buffer.from(avatarSvg(match[1], match[2] !== undefined));
  res.writeHead(200, {
    "content-type": "image/svg+xml; charset=utf-8",
    "content-length": body.length,
    "content-security-policy": "sandbox",
    "x-content-type-options": "nosniff",
    "cache-control": "public, max-age=31536000, immutable",
  });
  res.end(body);
}

async function handleRequest(req, res) {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/v1/pair" && req.method === "POST") return await pair(req, res);
    if (url.pathname === "/v1/upload" && req.method === "POST") return await upload(req, res);
    if (url.pathname.startsWith("/v1/files/") && req.method === "GET") return download(req, res, url);
    // The avatar routes are unauthenticated like the gateway's own, and the sprite name is
    // the only thing that is looked up: there is no filesystem route here.
    if (NATIVE_FIXTURE && req.method === "GET" && url.pathname === "/avatar/manifest.json") {
      return avatarManifest(res);
    }
    if (NATIVE_FIXTURE && req.method === "GET" && url.pathname.startsWith("/avatar/")) {
      return avatarSprite(res, url.pathname.slice("/avatar/".length));
    }
  } catch (err) {
    console.error("request failed", err?.message ?? "unknown");
  }
  res.writeHead(404).end();
}

const server = tls === null ? http.createServer(handleRequest) : https.createServer(tls, handleRequest);

// -- WebSocket: the stream ---------------------------------------------------

const wss = new WebSocketServer({ noServer: true, maxPayload: FRAME_BYTES });

function cookieToken(req) {
  const cookies = req.headers.cookie ?? "";
  const m = /(?:^|;\s*)durable_device=([0-9a-f]+)/.exec(cookies);
  return m?.[1] ?? null;
}

server.on("upgrade", (req, socket, head) => {
  // The gateway always completes the upgrade, then closes with 44xx so the
  // browser can tell auth failure from network failure.
  const token = cookieToken(req);
  const voice = new URL(req.url, "http://localhost").pathname === "/v1/voice";
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (!token || !tokens.has(token)) {
      ws.close(4401);
      return;
    }
    if (voice) onVoice(ws, token);
    else onStream(ws, token);
  });
});

function reply(ws, id, ok, extra = {}) {
  if (ws.readyState !== ws.OPEN) return;
  const data = JSON.stringify({ type: "res", id, ok, ...extra });
  ws.send(Buffer.byteLength(data) <= FRAME_BYTES
    ? data
    : JSON.stringify({ type: "res", id, ok: false, error: "too_large" }));
}

function onStream(ws, token) {
  const device = tokens.get(token);
  // Same device, newer stream: the older one yields.
  for (const s of sockets) {
    if (s.token === token && s.ws.readyState === s.ws.OPEN) s.ws.close(4409);
  }
  const conn = { ws, token, helloed: false };
  sockets.add(conn);
  console.log(`stream open: ${device}`);
  ws.on("close", () => {
    sockets.delete(conn);
    console.log(`stream closed: ${device}`);
  });
  ws.on("error", () => {});
  ws.on("message", (data, isBinary) => {
    if (isBinary || data.length > FRAME_BYTES) {
      ws.close(4400);
      return;
    }
    let frame;
    try {
      frame = JSON.parse(data.toString("utf8"));
    } catch {
      ws.close(4400);
      return;
    }
    if (frame?.type !== "req" || typeof frame.id !== "string" || !ID_RE.test(frame.id)) {
      ws.close(4400);
      return;
    }
    if (frame.op !== "hello" && !conn.helloed) {
      ws.close(4400); // hello must come first
      return;
    }
    const thread = threads.get(frame.thread === undefined ? "main" : frame.thread);
    const invalid = () => reply(ws, frame.id, false, { error: "bad_request" });
    switch (frame.op) {
      case "hello": {
        if (frame.v !== 2) {
          ws.close(4426);
          return;
        }
        if (frame.cursor !== null && !Number.isInteger(frame.cursor)) {
          ws.close(4400);
          return;
        }
        conn.helloed = true;
        reply(ws, frame.id, true, { v: 2, device, head: cursor || null, agent: AGENT_NAME, commands: COMMANDS, presets: PRESETS, uploads: UPLOADS, ...(VOICE ? { voice: true, voicePreset: "fast" } : {}) });
        // replay: oldest first, one bounded batch; the client re-hellos
        // with its new cursor if the batch was full
        const from = frame.cursor ?? 0;
        for (const ev of events.filter((e) => e.cursor > from).slice(0, REPLAY_BATCH)) {
          ws.send(JSON.stringify(ev));
        }
        for (const t of threads.values()) {
          if (t === main || t.state !== "idle") {
            ws.send(JSON.stringify({ type: "event", event: "status", thread: t.info.id, state: t.state }));
          }
        }
        for (const t of threads.values()) {
          ws.send(JSON.stringify({ type: "event", event: "model", thread: t.info.id, preset: t.preset }));
        }
        break;
      }
      case "threads": {
        const { query } = frame;
        if (query !== undefined && (typeof query !== "string" || !TITLE_RE.test(query))) return invalid();
        const list = [...threads.values()].map((t) => t.info).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
        let archived = 0;
        reply(ws, frame.id, true, { threads: query === undefined
          ? list.filter((t) => !t.archived || archived++ < 200)
          : list.filter((t) => t.title.toLowerCase().includes(query.toLowerCase())).slice(0, 200) });
        break;
      }
      case "thread.create": {
        const { key, title = "New thread", from } = frame;
        if (typeof key !== "string" || !ID_RE.test(key) || typeof title !== "string" || !TITLE_RE.test(title)) return invalid();
        const existing = created.get(key);
        if (existing) return reply(ws, frame.id, true, { thread: existing, duplicate: true });
        if (full()) return invalid();
        let origin;
        if (from !== undefined) {
          if (!from || typeof from.messageId !== "string" || !threads.has(from.thread)) return invalid();
          const anchor = events.find((e) => e.event === "message" && e.thread === from.thread &&
            e.id === from.messageId && (e.role === "user" || e.role === "assistant"));
          if (!anchor) return invalid();
          origin = { thread: from.thread, messageId: from.messageId };
        }
        const id = `t_${randomBytes(12).toString("hex")}`;
        const added = addThread(id, title, origin);
        created.set(key, id);
        reply(ws, frame.id, true, { thread: id, duplicate: false });
        threadChanged(added);
        emit(added, "model", { preset: added.preset });
        break;
      }
      case "thread.rename": {
        if (!thread || thread === main || typeof frame.title !== "string" || !TITLE_RE.test(frame.title)) return invalid();
        thread.info.title = frame.title;
        reply(ws, frame.id, true);
        threadChanged(thread);
        break;
      }
      case "thread.archive": {
        const { archived } = frame;
        if (!thread || thread === main || typeof archived !== "boolean" || (!archived && thread.info.archived && full())) return invalid();
        if (archived) {
          abortTurn(thread);
          for (const key of thread.queue.splice(0)) emit(thread, "settled", { key, outcome: "aborted" });
        }
        thread.info.archived = archived;
        if (archived) thread.info.archivedReason = "manual";
        else {
          delete thread.info.archivedReason;
          thread.info.lastAt = iso();
        }
        reply(ws, frame.id, true);
        threadChanged(thread);
        break;
      }
      case "send": {
        const { key, text, attachments } = frame;
        if (!thread || thread.info.archived || typeof key !== "string" || !ID_RE.test(key) || typeof text !== "string") return invalid();
        if (text.length > SEND_TEXT_CHARS) {
          reply(ws, frame.id, false, { error: "too_large" });
          return;
        }
        // A repeated key stays `duplicate` whatever it is carrying now
        // (v2.md, "Attach"), so this check comes before the ids are consumed.
        if (admitted.has(key)) {
          reply(ws, frame.id, true, { duplicate: true });
          return;
        }
        let info;
        if (attachments !== undefined) {
          if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) return invalid();
          pruneUploads();
          const seen = new Set();
          for (const id of attachments) {
            if (typeof id !== "string" || !UPLOAD_ID_RE.test(id) || seen.has(id)) return invalid();
            seen.add(id);
            const file = files.get(id);
            // Unknown, foreign, expired or already used: the whole send fails.
            if (!file || file.token !== token || file.used) return invalid();
          }
          info = attachments.map((id) => {
            const file = files.get(id);
            file.used = true;
            // A PNG declares its size in IHDR; the mock serves the original as its preview.
            const png = file.type === "image/png" && file.bytes?.length >= 24;
            const preview = png ? { preview: { width: file.bytes.readUInt32BE(16), height: file.bytes.readUInt32BE(20) } } : {};
            return { id, name: file.name, type: file.type, size: file.size, kind: kindOf(file.type), ...preview };
          });
        }
        admitted.set(key, { text, attachments: info ?? [] });
        reply(ws, frame.id, true, { duplicate: false });
        // Dev affordance: "mcp login" offers a fake one-time authorization URL as a non-durable
        // `login` frame, the same shape the gateway's app login surface sends. It is never stored.
        if (/mcp login/i.test(text)) {
          emit(thread, "login", {
            server: "mock-remote",
            url: "https://example.com/oauth/authorize?state=mock-login&code=mock-login",
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          });
        }
        // Dev affordance: a message asking to start work seeds the Tasks sheet with one worker and
        // one scheduled job in this thread.
        if (/start task/i.test(text) && thread.tasks.length === 0) addFakeTasks(thread);
        emit(thread, "message", {
          id: `u-${key}`, role: "user", text, at: iso(), key,
          ...(info?.length ? { attachments: info } : {}),
        });
        // "ask me …" exercises the owner-question card: an open question ends the turn and the
        // owner's tap (see `answer`) or a typed message does the rest.
        if (/\bask me\b/i.test(text)) {
          const id = randomBytes(5).toString("hex");
          const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
          const options = [
            { id: "a", label: "Deploy now", description: "publish the current build" },
            { id: "b", label: "Wait", description: "keep the current build running" },
          ];
          questions.set(`${thread.info.id}:${id}`, { id, prompt: "Deploy the current build now?", options, expiresAt, state: "open" });
          emit(thread, "question", { id, prompt: "Deploy the current build now?", options, expiresAt, state: "open" });
          emit(thread, "settled", { key, outcome: "answered" });
          break;
        }
        thread.queue.push(key);
        if (!thread.running) startTurn(thread);
        break;
      }
      case "react": {
        const { message, emoji } = frame;
        if (!thread || thread.info.archived || typeof message !== "string") return invalid();
        if (emoji !== null && !REACTIONS.includes(emoji)) return invalid();
        // The target must be a durable message of this thread, like the real gateway requires.
        if (!events.some((e) => e.event === "message" && e.thread === thread.info.id && e.id === message)) return invalid();
        reply(ws, frame.id, true);
        emit(thread, "reaction", { message, by: "owner", emoji });
        break;
      }
      case "read": {
        // The owner's read cursor per thread, shared by every device; only a rise is appended.
        const { upTo } = frame;
        if (frame.thread === undefined || !thread || !Number.isSafeInteger(upTo) || upTo < 1 || upTo > cursor) return invalid();
        reply(ws, frame.id, true);
        if (upTo > (thread.read ?? 0)) {
          thread.read = upTo;
          emit(thread, "read", { upTo });
        }
        break;
      }
      case "answer": {
        // One owner question from the mock: the send that contained "ask me" opened it.
        const { question, option } = frame;
        if (!thread || thread.info.archived || typeof question !== "string" || !/^[0-9a-f]{10}$/.test(question) ||
            !["a", "b", "c", "d"].includes(option)) return invalid();
        const found = questions.get(`${thread.info.id}:${question}`);
        if (!found || found.state !== "open") {
          reply(ws, frame.id, true, { accepted: false });
          notice(thread, "This question is no longer open.");
          break;
        }
        found.state = "answered";
        reply(ws, frame.id, true, { accepted: true });
        // The state change is the answered event; then the chosen option starts one follow-up turn.
        emit(thread, "question", {
          id: found.id, prompt: found.prompt, options: found.options,
          expiresAt: found.expiresAt, state: "answered", answer: option,
        });
        const label = found.options.find((candidate) => candidate.id === option)?.label ?? option;
        emitMessage(thread, {
          id: `q-answer-${found.id}`, role: "assistant", at: iso(),
          text: `Noted — you chose **${label}**. The mock gateway has no real turn behind this answer.`,
        });
        break;
      }
      case "ack": {
        if (!Number.isInteger(frame.cursor) || frame.cursor < 0) {
          reply(ws, frame.id, false, { error: "bad_request" });
          return;
        }
        acks.set(token, Math.max(acks.get(token) ?? 0, frame.cursor)); // never decreases
        reply(ws, frame.id, true);
        break;
      }
      case "control": {
        const cmd = frame.command;
        const args = frame.args === undefined ? "" : frame.args;
        if (!COMMANDS.some((c) => c.name === cmd)) return reply(ws, frame.id, false, { error: "unsupported" });
        if (!thread || thread.info.archived || typeof args !== "string" || args.length > 1000) return invalid();
        reply(ws, frame.id, true);
        const a = args.trim();
        if (cmd === "abort") {
          if (thread.running) {
            abortTurn(thread);
            notice(thread, "Turn aborted.");
            startTurn(thread);
          } else {
            notice(thread, "Nothing is running.");
          }
        } else if (cmd === "new") {
          emit(thread, "divider", { at: iso(), reason: "new" });
          notice(thread, "New context started.");
        } else if (cmd === "model") {
          if (!a) notice(thread, `Model: ${thread.preset}. Presets: ${PRESETS.map((p) => p.name).join(", ")}.`);
          else if (PRESETS.some((p) => p.name === a)) {
            thread.preset = a;
            notice(thread, `Model set to ${a}.`);
            // The applied-control push carries the request id, like the real gateway: the app
            // confirms a call's preset switch only by that id.
            emit(thread, "model", { preset: a, request: frame.id });
          } else notice(thread, COMMANDS.find((c) => c.name === "model").usage);
        } else if (cmd === "digest") {
          notice(thread, `Digest: ${events.filter((e) => e.thread === thread.info.id).length} events in this thread, ${threads.size} threads.`);
        } else if (cmd === "compact") {
          notice(thread, "Context compacted: older turns summarised.");
        } else if (cmd === "help") {
          notice(thread, COMMANDS.map((c) => `/${c.name}${c.args ? ` ${c.args}` : ""} — ${c.summary}`).join("\n"));
        } else {
          notice(thread, thread.running ? `Running: turn for ${thread.running.key}.` : "Idle.");
        }
        break;
      }
      case "ping": {
        reply(ws, frame.id, true);
        break;
      }
      case "push.key": {
        if (!PUSH || !vapid) return reply(ws, frame.id, false, { error: "unsupported" });
        reply(ws, frame.id, true, { key: vapid.publicKey });
        break;
      }
      case "push.subscribe": {
        if (!PUSH) return reply(ws, frame.id, false, { error: "unsupported" });
        const sub = frame.subscription;
        const key = sub?.keys;
        const ok = !!sub && typeof sub === "object"
          && typeof sub.endpoint === "string" && /^https:\/\//.test(sub.endpoint)
          && sub.endpoint.length <= PUSH_ENDPOINT_MAX
          && !!key && typeof key === "object"
          && typeof key.p256dh === "string" && key.p256dh.length <= PUSH_P256DH_MAX && B64URL.test(key.p256dh)
          && typeof key.auth === "string" && key.auth.length <= PUSH_AUTH_MAX && B64URL.test(key.auth);
        if (!ok) return invalid();
        // One subscription per device; a new one replaces the old.
        subscriptions.set(token, { endpoint: sub.endpoint, keys: { p256dh: key.p256dh, auth: key.auth } });
        reply(ws, frame.id, true);
        console.log(`push subscription set for "${device}"`);
        break;
      }
      case "push.unsubscribe": {
        if (!PUSH) return reply(ws, frame.id, false, { error: "unsupported" });
        subscriptions.delete(token); // idempotent
        reply(ws, frame.id, true);
        break;
      }
      case "tasks": {
        if (frame.thread !== undefined && typeof frame.thread !== "string") return invalid();
        reply(ws, frame.id, true, { tasks: tasksFor(thread) });
        break;
      }
      case "task.cancel": {
        const id = frame.task;
        if (typeof id !== "string" || !TASK_ID_RE.test(id)) return invalid();
        const task = thread?.tasks.find((entry) => entry.id === id);
        if (!task) {
          reply(ws, frame.id, true, { outcome: "unknown" });
          if (thread) notice(thread, "No such task in this thread; nothing was changed.");
          break;
        }
        if (!TASK_ACTIVE.has(task.state)) {
          reply(ws, frame.id, true, { outcome: "finished" });
          notice(thread, `Task "${task.title}" had already finished; nothing was cancelled.`);
          break;
        }
        task.state = "cancelled";
        task.lastAt = iso();
        reply(ws, frame.id, true, { outcome: "cancelled" });
        notice(thread, `Cancelled task "${task.title}".`);
        break;
      }
      case "history": {
        reply(ws, frame.id, false, { error: "unsupported" });
        break;
      }
      default: {
        ws.close(4400); // unknown op is a protocol violation
      }
    }
  });
}

// -- WebSocket: voice calls (`GET /v1/voice`) -------------------------------

/** `ms` of a gentle sine as PCM s16le mono, faded at both ends so it does not click. */
function tone(rate, ms, hz) {
  const samples = Math.round((rate * ms) / 1000);
  const pcm = Buffer.alloc(samples * 2);
  const fadeIn = Math.round(rate * 0.02);
  const fadeOut = Math.round(rate * 0.08);
  for (let i = 0; i < samples; i++) {
    const fade = Math.min(1, i / fadeIn, (samples - i) / fadeOut);
    const value = Math.sin((2 * Math.PI * hz * i) / rate) * 0.2 * fade;
    pcm.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return pcm;
}

/** Root mean square of PCM s16le, 0..32767. */
function rms(pcm) {
  const n = Math.floor(pcm.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

/**
 * One fake call. `start` answers `ready`; every ~1 s of audio earns a caption (`heard`) and then
 * ~3 s of tone announced by a `format`, in 100 ms frames — the shape a real call has.
 * Barge-in: ~0.5 s of loud audio (talking over the reply) before the app reports `idle` sends
 * `stop`, cuts the tone and takes that audio as the next utterance. `end` (or any close) hangs up.
 */
function onVoice(ws, token) {
  if (!VOICE) {
    ws.close(4404);
    return;
  }
  const device = tokens.get(token);
  // One call per gateway: a newer one replaces the older with 4409, like the stream.
  if (voiceCall && voiceCall.readyState === voiceCall.OPEN) voiceCall.close(4409);
  voiceCall = ws;
  console.log(`voice call open: ${device}`);
  const timers = new Set();
  let started = false;
  let captured = 0;
  let speaking = false;
  /** Audio was sent and the app has not reported `idle` for all of it: new speech is a barge-in. */
  let playing = false;
  /** Binary audio frames sent; an `idle` counting fewer predates some of them. */
  let sentFrames = 0;
  let loud = 0;
  /** The reply being streamed; replacing it stops the old one's frames. */
  let speech = null;
  const send = (frame) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  };
  const later = (ms, fn) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };
  const speak = () => {
    if (speaking) return;
    speaking = true;
    playing = true;
    const self = {};
    speech = self;
    const pcm = tone(VOICE_OUT_RATE, 3_000, 440);
    const frameBytes = (VOICE_OUT_RATE / 10) * 2; // 100 ms of s16le
    send({ type: "format", sampleRate: VOICE_OUT_RATE });
    let offset = 0;
    const step = () => {
      if (speech !== self) return;
      if (ws.readyState !== ws.OPEN) {
        speaking = false;
        return;
      }
      ws.send(pcm.subarray(offset, offset + frameBytes));
      sentFrames++;
      playing = true;
      offset += frameBytes;
      if (offset >= pcm.length) {
        speaking = false;
        return;
      }
      later(100, step);
    };
    step();
  };
  const bargeIn = () => {
    console.log(`voice call barge-in: ${device}`);
    speech = null;
    speaking = false;
    playing = false;
    loud = 0;
    captured = 0;
    send({ type: "stop" });
    heard();
  };
  const heard = () => {
    if (speaking) return;
    send({ type: "heard", text: "How does the deploy look?", final: false });
    later(400, () => {
      send({ type: "heard", text: "How does the deploy look?", final: true });
      speak();
    });
  };

  ws.on("close", () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    if (voiceCall === ws) voiceCall = null;
    console.log(`voice call closed: ${device}`);
  });
  ws.on("error", () => {});
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      if (!started || data.length > VOICE_MAX_AUDIO_BYTES || data.length % 2 !== 0) {
        ws.close(4400);
        return;
      }
      // Talking over the reply (about -30 dBFS for half a second) interrupts it.
      if (playing && rms(data) > 1_000) {
        loud += data.length;
        if (loud >= VOICE_IN_RATE) {
          bargeIn();
          return;
        }
      }
      captured += data.length;
      // One second of speech (16 kHz s16le) is one utterance in the mock.
      if (captured >= VOICE_IN_RATE * 2) {
        captured = 0;
        heard();
      }
      return;
    }
    let frame;
    try {
      frame = JSON.parse(data.toString("utf8"));
    } catch {
      ws.close(4400);
      return;
    }
    if (frame?.type === "start") {
      if (started) {
        ws.close(4400);
        return;
      }
      if (typeof frame.thread !== "string" || !threads.has(frame.thread)) {
        send({ type: "error", error: "thread" });
        ws.close(1000);
        return;
      }
      started = true;
      send({ type: "ready" });
      return;
    }
    if (!started) {
      ws.close(4400);
      return;
    }
    if (frame?.type === "end") {
      ws.close(1000);
      return;
    }
    if (frame?.type === "interrupt") {
      // The app's interrupt button: cut the tone like a barge-in, without taking audio as a turn.
      if (!playing) return;
      console.log(`voice call interrupt: ${device}`);
      speech = null;
      speaking = false;
      playing = false;
      loud = 0;
      captured = 0;
      send({ type: "stop" });
      return;
    }
    if (frame?.type === "idle") {
      if (!Number.isSafeInteger(frame.frames) || frame.frames < 0 || frame.frames > sentFrames) {
        ws.close(4400);
        return;
      }
      // A drain that predates frames sent since then says nothing about what is playing now.
      if (frame.frames < sentFrames) return;
      // Playback drained on the app: speech from here on is a new turn, not a barge-in.
      playing = false;
      loud = 0;
      console.log(`voice call idle: ${device}`);
      return;
    }
    ws.close(4400);
  });
}

// DEMO_THREADS=1 seeds side threads for the phone's thread bubbles: badged and not, unread (they
// have a message this device has not seen), one running (a turn that never ends until aborted),
// one empty and one archived, all in the past so the order is fixed. Main gets a short exchange.
if (process.env.DEMO_THREADS === "1") {
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const say = (thread, role, text, min) => emit(thread, "message", { id: `d${cursor + 1}`, role, text, at: ago(min) });
  say(main, "user", "Plan this week's groceries around two dinners with guests.", 50);
  say(main, "assistant", "Here is a list by aisle, with the two guest dinners first.", 49);
  const demo = [
    { title: "🪪 Check", badge: { emoji: "🪪", verb: "Check" }, min: 2, ask: "Do I need an appointment to pick up my driver's license?" },
    { title: "Flights to Lisbon", badge: { emoji: "✈️", verb: "Book" }, min: 5, ask: "Find flights to Lisbon for the long weekend.", running: true },
    { title: "Tax receipts 2026", min: 12, ask: "Which receipts do I keep for the 2026 tax return?" },
    { title: "🚲 Bike repair", min: 30 },
    { title: "Phone plans", badge: { emoji: "🧾", verb: "Compare" }, min: 90 },
    { title: "New thread", min: 180 },
    { title: "Trip notes", badge: { emoji: "🗺️", verb: "Plan" }, min: 600, archived: true },
  ];
  demo.forEach(({ title, badge, min, ask, running, archived }, i) => {
    const t = addThread(`t_demo${i}`, title);
    Object.assign(t.info, { createdAt: ago(min + 1), lastAt: ago(min), ...(badge ? { badge } : {}) });
    if (archived) Object.assign(t.info, { archived: true, archivedReason: "idle" });
    threadChanged(t);
    if (ask) say(t, "user", ask, min);
    if (!running) return;
    t.running = { key: "demo-running", timers: [] };
    t.state = "tool";
  });
}

// REPLAY_BACKLOG=N seeds N durable messages in Main before anyone connects: a catch-up after a
// long absence, so `dev/replay-catchup.mjs` can watch how the app takes it. Oldest first, all in
// the past, alternating owner and agent like a real exchange.
const BACKLOG = Number(process.env.REPLAY_BACKLOG ?? 0);
if (BACKLOG > 0) {
  const line = (i) => `Backlog message ${i}: the quick brown fox jumps over the lazy dog while ` +
    "the gateway replays a long history in order.";
  for (let i = 1; i <= BACKLOG; i++) {
    broadcast({
      type: "event", event: "message", thread: "main", id: `h${i}`, role: i % 2 ? "user" : "assistant",
      text: line(i), at: new Date(Date.now() - (BACKLOG - i) * 60_000).toISOString(),
    });
  }
  console.log(`seeded ${BACKLOG} backlog messages`);
}

server.listen(PORT, "127.0.0.1", () => {
  // PORT=0 means an ephemeral port, so the bound port is the only usable one.
  const { port } = server.address();
  const origin = `${tls === null ? "http" : "https"}://127.0.0.1:${port}`;
  console.log(`mock gateway on ${origin} (pair code ${pairCode})`);
  if (tls !== null) console.log("tls: supplied certificate pair");
  if (NATIVE_FIXTURE) console.log("native fixture: synthetic avatar routes enabled");
  if (process.env.STARTUP_JSON === "1") {
    console.log(`${STARTUP_PREFIX} ${JSON.stringify({ origin, port, pairCode, tls: tls !== null, push: PUSH })}`);
  }
  if (!PUSH) console.log(`push: disabled (${process.env.NO_PUSH === "1" ? "NO_PUSH=1" : "tls fixture"})`);
  if (!VOICE) console.log("voice: disabled (NO_VOICE=1)");
});

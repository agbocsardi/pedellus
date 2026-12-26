import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

// Build the package first; PI_MODEL_CANDIDATE can point at another built checkout.
const pkg = process.env.PI_MODEL_CANDIDATE ?? resolve(import.meta.dirname, "../..");
const load = (path) => import(pathToFileURL(path).href);

const {
  CRON_MAX_FIRES_LIMIT,
  MAX_DATE_MS,
  CronScheduleError,
  cronScheduleText,
  materializeCronSchedule,
  nextCronOccurrence,
  nextWatchTimerAtMs,
  parseCronScheduleRequest,
  parseWatchOptions,
  validateWatchDeadline,
} = await load(`${pkg}/dist/automation/cron/cron-schedule.js`);

const NOW = 1_700_000_000_000;
const minute = 60_000;
const interval = (anchorMs, everyMs = minute) => ({ kind: "every", everyMs, anchorMs });

/** Assert `action` throws the schedule error, optionally with a message matching `pattern`. */
function refuses(action, pattern) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof CronScheduleError, `expected CronScheduleError, got ${error}`);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

test("an event schedule parses to its stored form and names the event it waits for", () => {
  assert.equal(CRON_MAX_FIRES_LIMIT, 10_000);
  assert.equal(MAX_DATE_MS, 8.64e15);

  const bare = parseCronScheduleRequest({ kind: "event", source: "webhook" });
  assert.deepEqual(bare, { kind: "event", source: "webhook" });
  assert.equal(Object.hasOwn(bare, "eventKind"), false, "an absent kind is omitted, not stored as undefined");

  const narrowed = parseCronScheduleRequest({ kind: "event", source: "github", eventKind: "pull-request_1" });
  assert.deepEqual(narrowed, { kind: "event", source: "github", eventKind: "pull-request_1" });

  const longest = "a".repeat(64);
  assert.deepEqual(
    parseCronScheduleRequest({ kind: "event", source: longest, eventKind: longest }),
    { kind: "event", source: longest, eventKind: longest },
  );

  assert.equal(cronScheduleText({ kind: "event", source: "calendar" }), "on event calendar");
  assert.equal(
    cronScheduleText({ kind: "event", source: "calendar", eventKind: "created" }),
    "on event calendar:created",
  );
  // The clock-driven renderings are untouched by the added branch.
  assert.equal(cronScheduleText({ kind: "at", at: NOW }), `once at ${new Date(NOW).toISOString()}`);
  assert.equal(cronScheduleText(interval(NOW)), `every 60s from ${new Date(NOW).toISOString()}`);
});

test("event names are validated as short identifiers", () => {
  for (const source of [undefined, "", " ", "two words", "a/b", "a:b", "é", 42, null, ["webhook"], "s".repeat(65)]) {
    refuses(() => parseCronScheduleRequest({ kind: "event", source }), /source/);
    refuses(() => materializeCronSchedule({ kind: "event", source }, NOW), /source/);
  }
  for (const eventKind of ["", " ", "pull request", "a:b", 7, null, ["x"], "k".repeat(65)]) {
    refuses(() => parseCronScheduleRequest({ kind: "event", source: "inbox", eventKind }), /eventKind/);
    refuses(() => materializeCronSchedule({ kind: "event", source: "inbox", eventKind }, NOW), /eventKind/);
  }
});

test("event and clock schedules refuse each other's fields", () => {
  for (const [field, value] of [
    ["at", NOW + minute],
    ["afterMs", minute],
    ["everyMs", minute],
    ["expr", "*/5 * * * *"],
    ["timeZone", "UTC"],
  ]) {
    refuses(() => parseCronScheduleRequest({ kind: "event", source: "inbox", [field]: value }), /must not carry/);
    refuses(() => materializeCronSchedule({ kind: "event", source: "inbox", [field]: value }, NOW), /must not carry/);
  }

  const clockRequests = [
    { kind: "at", at: NOW + minute, source: "inbox" },
    { kind: "once", at: NOW + minute, source: "inbox" },
    { kind: "after", afterMs: minute, eventKind: "message" },
    { kind: "every", everyMs: minute, source: "inbox" },
    { kind: "cron", expr: "*/5 * * * *", timeZone: "UTC", eventKind: "message" },
  ];
  for (const request of clockRequests) {
    refuses(() => parseCronScheduleRequest(request), /must not carry/);
    refuses(() => materializeCronSchedule(request, NOW), /must not carry/);
  }

  refuses(() => parseCronScheduleRequest({ kind: "sometimes", source: "inbox" }), /'event'/);
});

test("an event schedule has no clock slot and materializes without reading the clock", () => {
  const request = { kind: "event", source: "inbox", eventKind: "message" };
  const stored = materializeCronSchedule(request, NOW);
  assert.deepEqual(stored, { kind: "event", source: "inbox", eventKind: "message" });
  // Nothing about an event watch depends on the admitting clock, so a replay stores the same row.
  assert.deepEqual(materializeCronSchedule(request, NOW + 90 * 24 * 3_600_000), stored);
  assert.deepEqual(
    materializeCronSchedule({ kind: "event", source: "inbox" }, NOW),
    { kind: "event", source: "inbox" },
  );

  assert.equal(nextCronOccurrence(stored, NOW), null);
  assert.equal(nextCronOccurrence(stored, MAX_DATE_MS - 1), null);
  assert.equal(nextCronOccurrence({ kind: "event", source: "inbox" }, 0), null);
});

test("watch options default an expiry to a silent retirement", () => {
  assert.deepEqual(parseWatchOptions({ scheduleKind: "every" }), {});
  assert.deepEqual(parseWatchOptions({ scheduleKind: "every", maxFires: 5 }), { maxFires: 5 });

  const deadline = NOW + 3_600_000;
  const defaulted = parseWatchOptions({ scheduleKind: "every", expiresAtMs: deadline });
  assert.deepEqual(defaulted, { expiresAtMs: deadline, onExpire: "silent" });
  assert.equal(defaulted.onExpire, "silent", "a deadline retires the watch without a message by default");

  assert.deepEqual(
    parseWatchOptions({ scheduleKind: "cron", expiresAtMs: deadline, onExpire: "notify" }),
    { expiresAtMs: deadline, onExpire: "notify" },
  );
  assert.deepEqual(
    parseWatchOptions({ scheduleKind: "event", expiresAtMs: deadline, onExpire: "silent" }),
    { expiresAtMs: deadline, onExpire: "silent" },
  );
  assert.deepEqual(
    parseWatchOptions({ scheduleKind: "every", maxFires: 3, expiresAtMs: deadline, onExpire: "notify" }),
    { maxFires: 3, expiresAtMs: deadline, onExpire: "notify" },
  );
  for (const scheduleKind of ["every", "cron", "event"]) {
    assert.deepEqual(
      parseWatchOptions({ scheduleKind, maxFires: 2, expiresAtMs: deadline, onExpire: "notify" }),
      { maxFires: 2, expiresAtMs: deadline, onExpire: "notify" },
    );
  }
});

test("watch options refuse lifetime fields on one-off schedules and clockless expiry choices", () => {
  for (const scheduleKind of ["at", "once", "after"]) {
    refuses(() => parseWatchOptions({ scheduleKind, maxFires: 2 }), /repeating/);
    refuses(() => parseWatchOptions({ scheduleKind, expiresAtMs: NOW + minute }), /repeating/);
    refuses(() => parseWatchOptions({ scheduleKind, expiresAtMs: NOW + minute, onExpire: "notify" }), /repeating/);
  }

  for (const onExpire of ["notify", "silent"]) {
    refuses(() => parseWatchOptions({ scheduleKind: "every", onExpire }), /expiresAtMs/);
  }
  for (const onExpire of ["loud", "Notify", "", 1, null, true]) {
    refuses(() => parseWatchOptions({ scheduleKind: "every", onExpire }), /onExpire/);
  }
  for (const onExpire of ["loud", "Notify", "", 1, null]) {
    refuses(
      () => parseWatchOptions({ scheduleKind: "every", expiresAtMs: NOW + minute, onExpire }),
      /onExpire/,
    );
  }

  refuses(
    () => parseWatchOptions({ scheduleKind: "every", expiresAtMs: NOW + minute, onExpire: "notify", isDigest: true }),
    /digest/,
  );
  assert.deepEqual(
    parseWatchOptions({ scheduleKind: "every", expiresAtMs: NOW + minute, onExpire: "silent", isDigest: true }),
    { expiresAtMs: NOW + minute, onExpire: "silent" },
  );
  assert.deepEqual(
    parseWatchOptions({ scheduleKind: "every", expiresAtMs: NOW + minute, onExpire: "notify", isDigest: false }),
    { expiresAtMs: NOW + minute, onExpire: "notify" },
  );
});

test("watch options bound fire counts to 1..10,000 and deadlines to the representable range", () => {
  assert.deepEqual(parseWatchOptions({ scheduleKind: "every", maxFires: 1 }), { maxFires: 1 });
  assert.deepEqual(
    parseWatchOptions({ scheduleKind: "every", maxFires: CRON_MAX_FIRES_LIMIT }),
    { maxFires: CRON_MAX_FIRES_LIMIT },
  );
  for (const maxFires of [0, -1, 1.5, CRON_MAX_FIRES_LIMIT + 1, "5", NaN, Infinity, null]) {
    refuses(() => parseWatchOptions({ scheduleKind: "every", maxFires }), /maxFires/);
  }

  assert.deepEqual(parseWatchOptions({ scheduleKind: "event", expiresAtMs: 0 }), { expiresAtMs: 0, onExpire: "silent" });
  assert.deepEqual(
    parseWatchOptions({ scheduleKind: "event", expiresAtMs: MAX_DATE_MS }),
    { expiresAtMs: MAX_DATE_MS, onExpire: "silent" },
  );
  for (const expiresAtMs of [-1, MAX_DATE_MS + 1, 1.5, "0", NaN, Infinity, null]) {
    refuses(() => parseWatchOptions({ scheduleKind: "event", expiresAtMs }), /expiresAtMs/);
  }
});

test("watch deadline validation compares a deadline to the admitting clock", () => {
  assert.doesNotThrow(() => validateWatchDeadline(undefined, NOW));
  assert.doesNotThrow(() => validateWatchDeadline(NOW + 1, NOW));
  assert.doesNotThrow(() => validateWatchDeadline(MAX_DATE_MS, NOW));
  for (const expiresAtMs of [NOW, NOW - 1, 0]) {
    refuses(() => validateWatchDeadline(expiresAtMs, NOW), /future/);
  }
});

test("watch timers deliver the next clock slot before the deadline", () => {
  const schedule = interval(NOW + minute);
  assert.deepEqual(nextWatchTimerAtMs(schedule, NOW, undefined), { atMs: NOW + minute, kind: "slot" });
  assert.deepEqual(nextWatchTimerAtMs(schedule, NOW, NOW + 2 * minute), { atMs: NOW + minute, kind: "slot" });
  assert.deepEqual(
    nextWatchTimerAtMs(schedule, NOW, MAX_DATE_MS),
    { atMs: NOW + minute, kind: "slot" },
    "a deadline beyond the renderable range does not displace a deliverable slot",
  );

  // A slot at or after the deadline is not delivered: the watch retires first.
  assert.deepEqual(nextWatchTimerAtMs(schedule, NOW, NOW + minute), { atMs: NOW + minute, kind: "expire" });
  assert.deepEqual(nextWatchTimerAtMs(schedule, NOW, NOW + 30_000), { atMs: NOW + 30_000, kind: "expire" });

  // A deadline that is not ahead of the clock arms nothing, and neither does a passed clock slot.
  assert.equal(nextWatchTimerAtMs(schedule, NOW, NOW), null);
  assert.equal(nextWatchTimerAtMs(schedule, NOW, NOW - minute), null);
  assert.equal(nextWatchTimerAtMs({ kind: "at", at: NOW + minute }, NOW + 2 * minute, undefined), null);

  // Interval overflow is the absence of a next slot, so an expiring watch cannot arm one either.
  const overflowing = interval(MAX_DATE_MS - 1_000);
  assert.equal(nextWatchTimerAtMs(overflowing, MAX_DATE_MS - 1_000, undefined), null);
  assert.deepEqual(
    nextWatchTimerAtMs(overflowing, MAX_DATE_MS - 1_000, MAX_DATE_MS),
    { atMs: MAX_DATE_MS, kind: "expire" },
  );
});

test("watch timers arm only the deadline for event watches", () => {
  const schedule = { kind: "event", source: "inbox", eventKind: "message" };
  assert.equal(nextWatchTimerAtMs(schedule, NOW, undefined), null);
  assert.deepEqual(nextWatchTimerAtMs(schedule, NOW, NOW + 5_000), { atMs: NOW + 5_000, kind: "expire" });
  assert.deepEqual(
    nextWatchTimerAtMs(schedule, NOW, MAX_DATE_MS),
    { atMs: MAX_DATE_MS, kind: "expire" },
    "the renderable bound is inclusive",
  );

  assert.equal(nextWatchTimerAtMs(schedule, NOW, NOW), null);
  assert.equal(nextWatchTimerAtMs(schedule, NOW, NOW - 1), null);
  assert.equal(nextWatchTimerAtMs(schedule, NOW, 0), null);
  assert.equal(nextWatchTimerAtMs(schedule, NOW, MAX_DATE_MS + 1), null, "an unrenderable deadline never arms a timer");
});

import type { JsonValue } from "@earendil-works/chord";
import { Cron } from "croner";

/** The timezone used when a cron request omits one, matching Python's UTC default. */
export const CRON_DEFAULT_TIME_ZONE = "UTC";

/**
 * Schedules this slice accepts. `at` is Python's one-shot schedule; `once` remains an accepted
 * alias so callers written against the first foundation keep working. `after` is a relative
 * one-shot request: it is resolved once, from the controller clock at admission, into the same
 * stored `at` form, so a stored job never carries a relative deadline. `event` is the one watch
 * no clock arms: it is admitted by an event its `source` produces, so it carries no time at all.
 */
export type CronScheduleRequest =
  | { readonly kind: "at"; readonly at: number }
  | { readonly kind: "once"; readonly at: number }
  | { readonly kind: "after"; readonly afterMs: number }
  | { readonly kind: "every"; readonly everyMs: number }
  | { readonly kind: "cron"; readonly expr: string; readonly timeZone?: string }
  | { readonly kind: "event"; readonly source: string; readonly eventKind?: string };

export interface CronAtSchedule {
  readonly [key: string]: JsonValue;
  readonly kind: "at";
  readonly at: number;
}

/**
 * Stored interval schedule. `anchorMs` is the first occurrence; every later occurrence is
 * `anchorMs + k * everyMs`, so the grid survives restarts and a clock that moves backwards.
 */
export interface CronIntervalSchedule {
  readonly [key: string]: JsonValue;
  readonly kind: "every";
  readonly everyMs: number;
  readonly anchorMs: number;
}

/** A calendar expression evaluated in an IANA time zone. */
export interface CronCalendarSchedule {
  readonly [key: string]: JsonValue;
  readonly kind: "cron";
  readonly expr: string;
  readonly timeZone: string;
}

/**
 * An event watch: admitted by an event `source` produces, never by a clock slot. `eventKind`
 * optionally narrows that source to one kind of event. Both are short ASCII identifiers, so a
 * stored record cannot smuggle a pattern, a path, or a zone name into an event match.
 */
export interface CronEventSchedule {
  readonly [key: string]: JsonValue;
  readonly kind: "event";
  readonly source: string;
  readonly eventKind?: string;
}

export type CronSchedule =
  | CronAtSchedule
  | CronIntervalSchedule
  | CronCalendarSchedule
  | CronEventSchedule;

export class CronScheduleError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "CronScheduleError";
  }
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The largest epoch-millisecond value a JavaScript `Date` can represent: the one shared
 * renderable-time bound. Nothing outside it is admitted (one-shot instants, interval anchors),
 * armed as a timer instant, accepted as a recurrence, or trusted from a stored record — no
 * renderer or receipt can print such a time, and the operator wire refuses it. Legacy stored
 * records beyond it project as "no renderable time" instead of throwing, so they stay inspectable
 * and cancellable.
 */
export const MAX_DATE_MS = 8.64e15;

function validAfterMs(afterMs: unknown): number {
  if (!Number.isSafeInteger(afterMs) || (afterMs as number) <= 0) {
    throw new CronScheduleError("after schedule requires a positive integer afterMs");
  }
  return afterMs as number;
}

/** The single instant a relative request resolves to, without ever recalculating it. */
function afterInstant(afterMs: number, now: number): number {
  validAfterMs(afterMs);
  const at = now + afterMs;
  if (!Number.isSafeInteger(at) || at <= now) {
    throw new CronScheduleError("the relative one-shot exceeds the safe integer range");
  }
  if (Math.abs(at) > MAX_DATE_MS) {
    throw new CronScheduleError("the relative one-shot is beyond the representable date range");
  }
  return at;
}

/** Validate an IANA time zone, rejecting fixed UTC offsets masquerading as zone names. */
function validateTimeZone(timeZone: string): string {
  if (typeof timeZone !== "string" || timeZone.trim() === "") {
    throw new CronScheduleError("cron schedules require a non-empty IANA timezone");
  }
  const value = timeZone.trim();
  if (/^[+-]/.test(value)) {
    throw new CronScheduleError("timeZone must be an IANA name, not a UTC offset");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
  } catch (error) {
    throw new CronScheduleError(`unknown timezone '${value}': ${errorText(error)}`);
  }
  return value;
}

function compileCron(expr: string, timeZone: string): Cron {
  try {
    return new Cron(expr, { timezone: timeZone, paused: true });
  } catch (error) {
    throw new CronScheduleError(errorText(error));
  }
}

function calendarSchedule(expr: string, timeZone: string): CronCalendarSchedule {
  if (typeof expr !== "string" || expr.trim() === "") {
    throw new CronScheduleError("cron schedule requires a non-empty expression");
  }
  const normalized = expr.trim();
  const zone = validateTimeZone(timeZone);
  compileCron(normalized, zone);
  return { kind: "cron", expr: normalized, timeZone: zone };
}

/** One event name: a short identifier, not a pattern, a path, or a glob. */
const EVENT_NAME = /^[A-Za-z0-9._-]{1,64}$/;

function eventName(value: unknown, field: string): string {
  if (typeof value !== "string" || !EVENT_NAME.test(value)) {
    throw new CronScheduleError(
      `${field} must be 1-64 letters, digits, dots, dashes, or underscores`,
    );
  }
  return value;
}

function eventSchedule(source: unknown, eventKind: unknown): CronEventSchedule {
  return {
    kind: "event",
    source: eventName(source, "event schedule source"),
    // An absent kind matches every event of the source; an explicit undefined key would persist
    // as a stored field that reads back as present.
    ...(eventKind === undefined
      ? {}
      : { eventKind: eventName(eventKind, "event schedule eventKind") }),
  };
}

/**
 * One stored schedule as a fixed human-readable line. It reads no clock, so the same job renders
 * identically everywhere it is shown.
 */
export function cronScheduleText(schedule: CronSchedule): string {
  // A legacy or damaged record can hold a time no Date can print; the text stays honest about
  // that instead of throwing (which would make the job uninspectable) or fabricating a date.
  const renderable = (value: number): string =>
    Number.isSafeInteger(value) && Math.abs(value) <= MAX_DATE_MS
      ? new Date(value).toISOString()
      : "an unrepresentable time";
  // An event watch has no time to render: its receipt names the event that will admit it.
  if (schedule.kind === "event") {
    return schedule.eventKind === undefined
      ? `on event ${schedule.source}`
      : `on event ${schedule.source}:${schedule.eventKind}`;
  }
  if (schedule.kind === "at") return `once at ${renderable(schedule.at)}`;
  if (schedule.kind === "every") {
    return `every ${schedule.everyMs / 1000}s from ${renderable(schedule.anchorMs)}`;
  }
  return `${schedule.expr} in ${schedule.timeZone}`;
}

/**
 * A one-shot instant written as an ISO 8601 timestamp. An explicit UTC offset (or `Z`) is required:
 * interpreting a naive local time would need zone-offset arithmetic the calendar schedule
 * deliberately avoids, and guessing is worse than asking the caller for an unambiguous instant.
 */
export function parseCronInstant(raw: string): number {
  const value = raw.trim();
  if (value === "") {
    throw new CronScheduleError("at must be an ISO 8601 timestamp with a UTC offset, for example 2026-11-01T09:00:00+01:00");
  }
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw new CronScheduleError(
      `at must include an explicit UTC offset or Z (got "${value}"); use a cron expression with a time zone for a local wall time`,
    );
  }
  const parsed = Date.parse(value);
  if (!Number.isSafeInteger(parsed)) throw new CronScheduleError(`at is not a valid ISO 8601 timestamp: ${value}`);
  return parsed;
}

/** Validate a schedule request without comparing it to the clock. */
export function parseCronScheduleRequest(request: CronScheduleRequest): CronScheduleRequest {
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    throw new CronScheduleError("schedule must be an object");
  }
  if (request.kind === "at" || request.kind === "once") {
    if (
      "everyMs" in request || "expr" in request || "timeZone" in request
      || "source" in request || "eventKind" in request
    ) {
      throw new CronScheduleError(
        "an at schedule must not carry everyMs, expr, timeZone, source, or eventKind",
      );
    }
    if (!Number.isSafeInteger(request.at)) {
      throw new CronScheduleError("at schedule requires an integer at (epoch milliseconds)");
    }
    return { kind: "at", at: request.at };
  }
  if (request.kind === "after") {
    if (
      "at" in request || "everyMs" in request || "expr" in request || "timeZone" in request
      || "source" in request || "eventKind" in request
    ) {
      throw new CronScheduleError(
        "an after schedule must not carry at, everyMs, expr, timeZone, source, or eventKind",
      );
    }
    return { kind: "after", afterMs: validAfterMs(request.afterMs) };
  }
  if (request.kind === "every") {
    if (
      "at" in request || "expr" in request || "timeZone" in request
      || "source" in request || "eventKind" in request
    ) {
      throw new CronScheduleError(
        "an every schedule must not carry at, expr, timeZone, source, or eventKind",
      );
    }
    if (!Number.isSafeInteger(request.everyMs) || request.everyMs <= 0) {
      throw new CronScheduleError("every schedule requires a positive integer everyMs");
    }
    return { kind: "every", everyMs: request.everyMs };
  }
  if (request.kind === "cron") {
    if ("at" in request || "everyMs" in request || "source" in request || "eventKind" in request) {
      throw new CronScheduleError(
        "a cron schedule must not carry at, everyMs, source, or eventKind",
      );
    }
    const normalized = calendarSchedule(
      request.expr,
      request.timeZone ?? CRON_DEFAULT_TIME_ZONE,
    );
    return normalized;
  }
  if (request.kind === "event") {
    const unknown = Object.keys(request).find((key) => key !== "kind" && key !== "source" && key !== "eventKind");
    if (unknown !== undefined) {
      throw new CronScheduleError(
        `an event schedule must not carry unsupported field '${unknown}'`,
      );
    }
    return eventSchedule(request.source, request.eventKind);
  }
  throw new CronScheduleError("schedule kind must be 'at', 'after', 'every', 'cron', or 'event'");
}

/** Freeze a request into its stored form; a one-shot must still be in the future. */
export function materializeCronSchedule(
  request: CronScheduleRequest,
  now: number,
): CronSchedule {
  if (!Number.isSafeInteger(now)) {
    throw new CronScheduleError("the controller clock must return an integer epoch-millisecond time");
  }
  if (request.kind === "at" || request.kind === "once") {
    if ("source" in request || "eventKind" in request) {
      throw new CronScheduleError("an at schedule must not carry source or eventKind");
    }
    if (!Number.isSafeInteger(request.at)) {
      throw new CronScheduleError("at schedule requires an integer at (epoch milliseconds)");
    }
    if (request.at <= now) {
      throw new CronScheduleError("a one-shot schedule must be in the future");
    }
    if (request.at > MAX_DATE_MS) {
      throw new CronScheduleError("a one-shot schedule must be inside the representable date range");
    }
    return { kind: "at", at: request.at };
  }
  if (request.kind === "after") {
    if ("source" in request || "eventKind" in request) {
      throw new CronScheduleError("an after schedule must not carry source or eventKind");
    }
    // A relative request is resolved exactly once, here, from the controller clock. Callers must
    // dedupe a replay against the stored instant instead of re-deriving a new one.
    return { kind: "at", at: afterInstant(request.afterMs, now) };
  }
  if (request.kind === "every") {
    if ("source" in request || "eventKind" in request) {
      throw new CronScheduleError("an every schedule must not carry source or eventKind");
    }
    if (!Number.isSafeInteger(request.everyMs) || request.everyMs <= 0) {
      throw new CronScheduleError("every schedule requires a positive integer everyMs");
    }
    const anchorMs = now + request.everyMs;
    if (!Number.isSafeInteger(anchorMs)) {
      throw new CronScheduleError("the first interval occurrence exceeds the safe integer range");
    }
    if (anchorMs > MAX_DATE_MS) {
      throw new CronScheduleError("the first interval occurrence is beyond the representable date range");
    }
    return { kind: "every", everyMs: request.everyMs, anchorMs };
  }
  if (request.kind === "event") {
    if (
      "at" in request || "afterMs" in request || "everyMs" in request
      || "expr" in request || "timeZone" in request
    ) {
      throw new CronScheduleError(
        "an event schedule must not carry at, afterMs, everyMs, expr, or timeZone",
      );
    }
    // An event watch has no instant to place on the clock grid, so materializing it reads no time:
    // the stored record stays identical however often a deduplicated request is replayed.
    return eventSchedule(request.source, request.eventKind);
  }
  if ("source" in request || "eventKind" in request) {
    throw new CronScheduleError("a cron schedule must not carry source or eventKind");
  }
  const schedule = calendarSchedule(
    request.expr,
    request.timeZone ?? CRON_DEFAULT_TIME_ZONE,
  );
  if (nextCronOccurrence(schedule, now) === null) {
    throw new CronScheduleError("cron expression has no future occurrence");
  }
  return schedule;
}

/**
 * Croner intentionally runs a repeated wall-clock time once, at its first occurrence, but a
 * reference in the second repeated half can make it return the earlier instant. Advance the
 * reference in bounded one-minute steps until croner returns a strictly future candidate. The
 * candidate's previous occurrence recovers the first valid slot after the fold so it is not
 * skipped. The bound covers the largest wall-clock fold in tzdb; it is not a schedule horizon.
 */
const CALENDAR_ADVANCE_MS = 60_000;
const MAX_CALENDAR_ADVANCES = 24 * 60 + 1;

function guardedCron<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    throw new CronScheduleError(errorText(error));
  }
}

/**
 * Croner's backward search can fail on valid expressions such as leap-day or W/LW month lists.
 * Its previous occurrence is only an optional fold repair, so a failure must not reject the
 * schedule; the strictly future forward result is always sufficient.
 */
function previousCronOccurrence(cron: Cron, candidate: Date): number | null {
  try {
    const previous = cron.previousRuns(1, candidate)[0];
    if (previous === undefined) return null;
    const value = previous.getTime();
    return Number.isSafeInteger(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * First slot strictly after `afterMs`. Passed slots are skipped, not replayed. A calendar
 * expression is evaluated in its IANA time zone; `at` returns its one instant, or `null` once
 * that instant has passed; an event watch has no periodic slot, so it always returns `null`.
 */
export function nextCronOccurrence(schedule: CronSchedule, afterMs: number): number | null {
  if (!Number.isSafeInteger(afterMs)) {
    throw new CronScheduleError("afterMs must be an integer");
  }
  // An event watch is admitted by its source, never by the clock grid.
  if (schedule.kind === "event") return null;
  if (schedule.kind === "at") {
    if (!Number.isSafeInteger(schedule.at)) {
      throw new CronScheduleError("stored at time is not an integer");
    }
    // A stored one-shot beyond the renderable range has no printable future slot; it settles
    // (null) instead of throwing, so a legacy record stays inspectable and cancellable.
    return schedule.at > afterMs && schedule.at <= MAX_DATE_MS ? schedule.at : null;
  }
  if (schedule.kind === "every") {
    if (!Number.isSafeInteger(schedule.everyMs) || schedule.everyMs <= 0) {
      throw new CronScheduleError("stored interval is not a positive integer");
    }
    if (!Number.isSafeInteger(schedule.anchorMs) || schedule.anchorMs < 0) {
      throw new CronScheduleError("stored anchor is not a nonnegative integer");
    }
    const periods = afterMs < schedule.anchorMs
      ? 0
      : Math.floor((afterMs - schedule.anchorMs) / schedule.everyMs) + 1;
    const next = schedule.anchorMs + periods * schedule.everyMs;
    // Following-slot arithmetic overflow is the absence of a next slot, never a failure of the
    // occurrence that is due right now: this function runs inside the timer's terminal commit,
    // where a throw would discard the valid due occurrence along with the re-arm. Overflow and
    // the unrenderable bound both mean the job settles after this occurrence instead.
    if (!Number.isSafeInteger(next) || next > MAX_DATE_MS) return null;
    return next;
  }

  const zone = validateTimeZone(schedule.timeZone);
  if (typeof schedule.expr !== "string" || schedule.expr.trim() === "") {
    throw new CronScheduleError("stored cron expression is empty");
  }
  const cron = compileCron(schedule.expr.trim(), zone);
  let reference = afterMs;
  let advanced = false;
  for (let attempt = 0; attempt < MAX_CALENDAR_ADVANCES; attempt++) {
    const candidate = guardedCron(() => cron.nextRun(new Date(reference)));
    if (candidate === null) return null;
    const next = candidate.getTime();
    if (!Number.isSafeInteger(next)) {
      throw new CronScheduleError("the next occurrence exceeds the safe integer range");
    }
    if (next > afterMs) {
      if (advanced) {
        const prior = previousCronOccurrence(cron, candidate);
        if (prior !== null && prior > afterMs && prior < next) return prior;
      }
      return next;
    }
    advanced = true;
    reference = Math.floor(reference / CALENDAR_ADVANCE_MS) * CALENDAR_ADVANCE_MS
      + CALENDAR_ADVANCE_MS;
  }
  throw new CronScheduleError("cron expression could not advance past the reference time");
}

/**
 * What a watch does when its deadline passes. `silent` retires the job with no message; `notify`
 * sends its owner one last notice that the watch has ended.
 */
export type CronExpireAction = "silent" | "notify";

/** The largest number of event fires a watch may accumulate before it retires. */
export const CRON_MAX_FIRES_LIMIT = 10_000;

/**
 * The watch lifecycle fields exactly as a request or the operator wire carries them: every value is
 * untrusted, so this parser validates instead of casting. `scheduleKind` is the request's kind,
 * because a one-off already has its single instant and cannot also carry a lifetime.
 */
export interface WatchOptionsInput {
  readonly maxFires?: unknown;
  readonly expiresAtMs?: unknown;
  readonly onExpire?: unknown;
  readonly scheduleKind: CronScheduleRequest["kind"];
  readonly isDigest?: boolean;
}

/** Validated lifecycle fields; an absent field means "the default for that field". */
export interface NormalizedWatchOptions {
  readonly maxFires?: number;
  readonly expiresAtMs?: number;
  readonly onExpire?: CronExpireAction;
}

function expireAction(value: unknown): CronExpireAction {
  if (value === "silent" || value === "notify") return value;
  throw new CronScheduleError("onExpire must be 'silent' or 'notify'");
}

/**
 * Validate a watch's lifecycle fields without reading a clock, so dedupe can normalize the same
 * request at any time. Whether the deadline is still ahead of the admitting clock is a separate
 * admission-time check, `validateWatchDeadline`.
 */
export function parseWatchOptions(input: WatchOptionsInput): NormalizedWatchOptions {
  const oneOff = input.scheduleKind === "at"
    || input.scheduleKind === "once"
    || input.scheduleKind === "after";
  let maxFires: number | undefined;
  if (input.maxFires !== undefined) {
    if (oneOff) throw new CronScheduleError("maxFires is only meaningful on a repeating schedule");
    const value = input.maxFires as number;
    if (!Number.isSafeInteger(value) || value < 1 || value > CRON_MAX_FIRES_LIMIT) {
      throw new CronScheduleError(`maxFires must be an integer from 1 to ${CRON_MAX_FIRES_LIMIT}`);
    }
    maxFires = value;
  }
  let expiresAtMs: number | undefined;
  if (input.expiresAtMs !== undefined) {
    if (oneOff) {
      throw new CronScheduleError("expiresAtMs is only meaningful on a repeating schedule");
    }
    const value = input.expiresAtMs as number;
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATE_MS) {
      throw new CronScheduleError(
        "expiresAtMs must be a nonnegative integer inside the representable date range",
      );
    }
    expiresAtMs = value;
  }
  let onExpire: CronExpireAction | undefined;
  if (input.onExpire !== undefined) {
    const action = expireAction(input.onExpire);
    if (expiresAtMs === undefined) {
      throw new CronScheduleError("onExpire requires an expiresAtMs deadline");
    }
    if (action === "notify" && input.isDigest === true) {
      throw new CronScheduleError("a digest watch cannot notify its owner when its deadline passes");
    }
    onExpire = action;
  } else if (expiresAtMs !== undefined) {
    // A deadline retires the watch quietly unless the owner asked for the one final notice: the
    // lifetime is a bound the owner set, not a delivery they asked for.
    onExpire = "silent";
  }
  return {
    ...(maxFires === undefined ? {} : { maxFires }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    ...(onExpire === undefined ? {} : { onExpire }),
  };
}

/** A deadline must still be ahead of the clock admitting it; dedupe reads no clock. */
export function validateWatchDeadline(expiresAtMs: number | undefined, now: number): void {
  if (expiresAtMs !== undefined && expiresAtMs <= now) {
    throw new CronScheduleError("an expiry deadline must be in the future");
  }
}

/** A timer wake-up: the next clock slot of a recurring watch, or the deadline that retires it. */
export type WatchTimerSlot = { readonly atMs: number; readonly kind: "slot" | "expire" };

/**
 * The next instant a watch's timer must wake at, and why. An event watch has no slot of its own, so
 * only its deadline can arm the timer; a deadline that is not ahead of the clock arms nothing,
 * which is how an expired watch settles instead of arming a timer that fires at once.
 */
export function nextWatchTimerAtMs(
  schedule: CronSchedule,
  afterMs: number,
  expiresAtMs: number | undefined,
): WatchTimerSlot | null {
  if (!Number.isSafeInteger(afterMs)) {
    throw new CronScheduleError("afterMs must be an integer");
  }
  const expire = (): WatchTimerSlot | null =>
    expiresAtMs !== undefined && expiresAtMs > afterMs && expiresAtMs <= MAX_DATE_MS
      ? { atMs: expiresAtMs, kind: "expire" }
      : null;
  if (schedule.kind === "event") return expire();
  const next = nextCronOccurrence(schedule, afterMs);
  if (expiresAtMs === undefined) return next === null ? null : { atMs: next, kind: "slot" };
  // A slot at or after the deadline is not a slot to deliver: the watch retires first.
  if (next !== null && next < expiresAtMs) return { atMs: next, kind: "slot" };
  return expire();
}

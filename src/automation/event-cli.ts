/**
 * `pedellus event emit` — one bounded push event from the owner's own machine.
 *
 * This is a process subcommand, not a chat slash command: a local producer (a hook, a file
 * watcher, a build step) runs it from a shell. The parser owns flags only; every authority
 * question — which chats exist, which triggers are armed, whether a matched trigger admits a run —
 * stays with the gateway. Event text is untrusted either way, so it is never interpreted here.
 */
import {
  LocalEventInputError,
  parseLocalEventInput,
  type LocalEventEmitResult,
  type LocalEventInput,
} from "./events.js";

/** A refusal or failure to report as `pedellus event: <message>`; exit status 1. */
export class EventCommandError extends Error {
  override name = "EventCommandError";
}

/** A malformed invocation; the short usage line is the whole diagnostic. */
export class EventUsageError extends Error {
  override name = "EventUsageError";
}

export interface EventEmitCommand {
  readonly kind: "emit";
  /** A validated input; `payload` is absent when the runner reads it from stdin. */
  readonly event: LocalEventInput;
  readonly payloadFromStdin: boolean;
}

export interface EventInvocation {
  readonly command: EventEmitCommand;
  /** Explicit `--config` path; absent means the fixed runtime-home default. */
  readonly configPath?: string;
}

const USAGE = "usage: pedellus event emit --source <name> --key <dedupe-key> " +
  "[--kind <name>] [--payload <text> | --payload-stdin] [--config <path>]";

/** Flags that take a following value; anything else starting with `--` is unknown. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(["--config", "--source", "--kind", "--key", "--payload"]);
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["--payload-stdin"]);

function usage(): EventUsageError {
  return new EventUsageError(USAGE);
}

function refused(message: string): EventCommandError {
  return new EventCommandError(message);
}

/**
 * Parse one process invocation. Flags are read before the action is checked, so an option is never
 * silently ignored; `--payload` and `--payload-stdin` are exclusive because an event has one payload.
 */
export function parseEventInvocation(args: readonly string[]): EventInvocation {
  const [action, ...rest] = args;
  if (action !== "emit") throw usage();
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < rest.length;) {
    const flag = rest[index]!;
    if (!flag.startsWith("--")) {
      positional.push(flag);
      index += 1;
      continue;
    }
    if (BOOLEAN_FLAGS.has(flag)) {
      if (flags.has(flag)) throw usage();
      flags.set(flag, "true");
      index += 1;
      continue;
    }
    const value = rest[index + 1];
    if (!VALUE_FLAGS.has(flag) || value === undefined || flags.has(flag)) throw usage();
    if (flag !== "--payload" && (VALUE_FLAGS.has(value) || BOOLEAN_FLAGS.has(value))) throw usage();
    flags.set(flag, value);
    index += 2;
  }
  if (positional.length > 0) throw usage();
  const configPath = flags.get("--config");
  if (configPath === "") throw usage();
  const payloadFromStdin = flags.has("--payload-stdin");
  const payload = flags.get("--payload");
  if (payloadFromStdin && payload !== undefined) {
    throw refused("emit accepts either --payload or --payload-stdin, not both.");
  }
  const source = flags.get("--source");
  const key = flags.get("--key");
  if (source === undefined || key === undefined) throw refused("emit requires --source and --key.");
  const kind = flags.get("--kind");
  let event: LocalEventInput;
  try {
    const parsed = parseLocalEventInput({
      source,
      ...(kind === undefined ? {} : { kind }),
      key,
      ...(payload === undefined ? {} : { payload }),
    });
    // An empty payload stands for "no payload yet" only while the runner reads stdin; a real empty
    // `--payload` stays an explicit, empty payload.
    event = payloadFromStdin
      ? { source: parsed.source, ...(parsed.kind === undefined ? {} : { kind: parsed.kind }), key: parsed.key }
      : parsed;
  } catch (error) {
    if (error instanceof LocalEventInputError) throw refused(error.message);
    throw error;
  }
  return {
    command: { kind: "emit", event, payloadFromStdin },
    ...(configPath === undefined ? {} : { configPath }),
  };
}

/**
 * One terse owner-facing receipt. A duplicate push is a normal outcome, not a failure, so it says
 * so plainly; a fresh event with no armed trigger is recorded but starts nothing.
 */
export function formatEventEmitReceipt(result: LocalEventEmitResult): string {
  if (result.deduplicated > 0 && result.admitted === 0 && result.skipped === 0) {
    return "Event deduplicated.";
  }
  if (result.matched === 0) return "Event recorded; no trigger matched.";
  return `Event accepted: ${result.matched} matched, ${result.admitted} admitted, ` +
    `${result.skipped} skipped, ${result.deduplicated} deduplicated.`;
}

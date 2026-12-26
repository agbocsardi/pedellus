/**
 * Shared strict flag parsing for the process subcommands.
 *
 * Each command owns its own usage text and its own refusals, but every one of them reads flags
 * the same way: an unknown `--flag`, a repeated flag, or a value flag with no value is a usage
 * mistake, and a usage mistake never echoes the supplied arguments. Only a token starting with
 * `--` is a flag; anything else, including a single-dash token, stays positional so the command
 * can judge it as a provider, a label or a job id.
 */

/** A usage mistake; callers print their own fixed usage text, never the supplied arguments. */
export class CliUsageError extends Error {
  override name = "CliUsageError";
}

/** A refusal or failure to report as `pedellus <command>: <message>`; exit status 1. */
export class CliCommandError extends Error {
  override name = "CliCommandError";
}

/** One command's accepted flags and the mistakes it reports through its own error type. */
export interface CliFlagSpec {
  /** Flags that take exactly one following argument, e.g. `--config <path>`. */
  readonly valueFlags?: readonly string[];
  /** Flags that take no argument, e.g. `--skip-interview`. */
  readonly booleanFlags?: readonly string[];
  /** Whether non-flag arguments are accepted; the default is true. */
  readonly allowPositional?: boolean;
  /** Whether a value flag may take an empty argument; the default is true. */
  readonly allowEmptyValue?: boolean;
  /** An extra per-flag value rule; `false` is the same usage mistake as an unknown flag. */
  readonly validateValue?: (flag: string, value: string) => boolean;
  /** The error a usage mistake throws; the default is a plain `CliUsageError`. */
  readonly onUsageError?: () => Error;
}

export interface CliFlags {
  /** One entry per value flag, in the order supplied. */
  readonly flags: ReadonlyMap<string, string>;
  /** Every boolean flag that was present, in the order supplied. */
  readonly booleans: ReadonlySet<string>;
  /** Every non-flag argument, in the order supplied. */
  readonly positional: readonly string[];
}

/**
 * Read `args` against `spec`. Nothing is normalized, ordered or inferred: the caller gets exactly
 * what was supplied, and the first mistake throws the caller's own error without being retried.
 */
export function parseCliFlags(args: readonly string[], spec: CliFlagSpec): CliFlags {
  const valueFlags = new Set(spec.valueFlags);
  const booleanFlags = new Set(spec.booleanFlags);
  const usage = spec.onUsageError ?? (() => new CliUsageError());
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  const positional: string[] = [];
  for (let index = 0; index < args.length;) {
    const token = args[index]!;
    if (!token.startsWith("--")) {
      if (spec.allowPositional === false) throw usage();
      positional.push(token);
      index += 1;
      continue;
    }
    if (booleanFlags.has(token)) {
      if (booleans.has(token)) throw usage();
      booleans.add(token);
      index += 1;
      continue;
    }
    if (!valueFlags.has(token) || flags.has(token)) throw usage();
    const value = args[index + 1];
    if (value === undefined
      || (spec.allowEmptyValue === false && value === "")
      || spec.validateValue?.(token, value) === false) {
      throw usage();
    }
    flags.set(token, value);
    index += 2;
  }
  return { flags, booleans, positional };
}

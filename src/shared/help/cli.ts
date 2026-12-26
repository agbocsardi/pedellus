/**
 * Declarative process-level help for the `pedellus` command line.
 *
 * Everything here is plain text: rendering a page reads no configuration, opens no
 * socket and starts no runtime, so `--help` works in a checkout with no setup.
 */
import { conversationCommandNames, conversationListing } from "./commands.js";

export interface HelpOption {
  /** Flags as typed, for example `--config <path>`. */
  readonly flags: string;
  readonly text: string;
}

export interface CommandHelp {
  readonly name: string;
  /** The exact `pedellus <name> ...` invocation line, without the `Usage: ` prefix. */
  readonly synopsis: string;
  readonly summary: string;
  readonly options: readonly HelpOption[];
  /** At most two short notes; the rest belongs in documentation. */
  readonly details: readonly string[];
  readonly examples: readonly string[];
}

/** The historical bare form: a terminal attach, kept for compatibility. */
export const COMPATIBILITY_SYNOPSIS = "pedellus --config <path>   (agent, compatibility)";

/** The fixed primary configuration file, named by the shared --config option line and the usage note. */
const DEFAULT_CONFIG_FILE = "~/.pedellus/config.json";

/** The one sentence the usage block adds after its synopses, because it is the only configuration default. */
const DEFAULT_CONFIG_NOTE =
  `Without --config, init, gateway, agent, acp, login, logout, models, recovery, cron, event, db, app and doctor use ${DEFAULT_CONFIG_FILE}.`;

const CONFIG_OPTION: HelpOption = {
  flags: "--config <path>",
  text: `Read exactly this file; without it, ${DEFAULT_CONFIG_FILE} is used.`,
};

/** Ordered command entries: this order is the overview and the composed usage block. */
export const COMMANDS: readonly CommandHelp[] = [
  {
    name: "gateway",
    synopsis: "pedellus gateway [--config <path>]",
    summary: "Run the single owner runtime and serve conversation surfaces",
    options: [CONFIG_OPTION],
    details: [
      "One gateway owns the store, workspace, cron, tools and every channel.",
      "It serves one private Unix socket; an attached CLI is a conversation surface.",
    ],
    examples: ["pedellus gateway", "pedellus gateway --config /path/to/config.json"],
  },
  {
    name: "agent",
    synopsis: "pedellus agent [--config <path>] [--conversation <name>] [-m <text> [--reset]]",
    summary: "Attach this terminal to a running gateway",
    options: [
      CONFIG_OPTION,
      {
        flags: "--conversation <name>",
        text: "The `cli:<name>` conversation: lowercase/digits/`_`/`-`, 1-32, alphanumeric ends.",
      },
      {
        flags: "-m, --message <text>",
        text: "Send one message non-interactively, print the answer, and exit.",
      },
      {
        flags: "--reset",
        text: "With -m/--message, commit a context reset (/new) after the turn settles so the episode closes for memory digestion.",
      },
    ],
    details: [
      "Never opens a second runtime, store or channel.",
      "Without a running gateway it fails with one fixed diagnostic.",
    ],
    examples: [
      "pedellus agent",
      "pedellus agent --conversation work",
      "pedellus agent --conversation handoff -m \"Summarize today\" --reset",
    ],
  },
  {
    name: "acp",
    synopsis: "pedellus acp [--config <path>]",
    summary: "Serve Agent Client Protocol (ACP) over stdio against a running gateway",
    options: [CONFIG_OPTION],
    details: [
      "Speaks ACP v1 JSON-RPC on stdin/stdout and attaches sessions to the running gateway's private socket.",
      "Requires `acp.enabled: true` in config; never opens a second runtime or terminates the gateway on exit.",
    ],
    examples: ["pedellus acp", "pedellus acp --config /path/to/config.json"],
  },
  {
    name: "init",
    synopsis: "pedellus init [--config <path>] [--skip-interview]",
    summary: "Create a starter configuration and workspace, log in, and get acquainted",
    options: [
      {
        flags: "--config <path>",
        text: `Create exactly this file; without it, ${DEFAULT_CONFIG_FILE} is created.`,
      },
      { flags: "--skip-interview", text: "Skip the terminal interview; the assistant onboards you in your first chat." },
    ],
    details: [
      "Never overwrites an existing configuration; credentials go to the private data directory, not the config.",
      "The optional interview talks to the model you just picked; /done wraps up, /skip finishes later.",
    ],
    examples: ["pedellus init", "pedellus init --config /path/to/config.json --skip-interview"],
  },
  {
    name: "login",
    synopsis: "pedellus login [--config <path>] [provider] [--auth api_key|oauth]",
    summary: "Store one provider credential in Pedellus's private store",
    options: [
      CONFIG_OPTION,
      { flags: "[provider]", text: "A native Pi AI provider ID; a documented legacy alias is resolved." },
      { flags: "--auth api_key|oauth", text: "Choose the provider's method instead of the prompt." },
    ],
    details: ["Terminal-only: the gateway never logs in at startup or from a chat turn."],
    examples: ["pedellus login", "pedellus login openai --auth oauth"],
  },
  {
    name: "logout",
    synopsis: "pedellus logout [--config <path>] [provider]",
    summary: "Remove one stored provider credential",
    options: [CONFIG_OPTION, { flags: "[provider]", text: "A native Pi AI provider ID; a legacy alias is resolved." }],
    details: ["The same explicit terminal-only path as login."],
    examples: ["pedellus logout", "pedellus logout openai"],
  },
  {
    name: "models",
    synopsis: "pedellus models <refresh|list> [--config <path>] [provider...]",
    summary: "Refresh or list the native model catalog from pi.dev",
    options: [
      CONFIG_OPTION,
      { flags: "[provider...]", text: "Native provider IDs; default: the native providers this configuration names." },
    ],
    details: [
      "refresh is the only catalog network path; list is offline. Neither grants a model: edit allowedModels.",
      "A refreshed catalog applies at gateway restart or the next /reload that changes model config.",
      "When no --config is given and the default config is missing, list shows the bundled catalog and creates nothing.",
    ],
    examples: ["pedellus models refresh", "pedellus models list openai-codex"],
  },
  {
    name: "recovery",
    synopsis: "pedellus recovery [--config <path>] [--cancel <taskId> --fingerprint <sha256>]",
    summary: "Inspect or cancel prepared context that blocks a conversation",
    options: [
      CONFIG_OPTION,
      { flags: "--cancel <taskId>", text: "Cancel exactly this blocked task; requires --fingerprint." },
      { flags: "--fingerprint <sha256>", text: "The 64-character lowercase hex fingerprint printed for that task." },
    ],
    details: ["Without options it prints the blocking tasks as JSON; a stale id and fingerprint cancel nothing."],
    examples: [
      "pedellus recovery",
      "pedellus recovery --cancel 12 --fingerprint <sha256>",
    ],
  },
  {
    name: "cron",
    synopsis: "pedellus cron <list|show|inspect|diagnose|resume|cancel|create> [args] [--config <path>]",
    summary: "Inspect and manage scheduled work on this store's mapped chats",
    options: [
      CONFIG_OPTION,
      { flags: "--offset <n>", text: "list/inspect: read the next bounded page at the printed offset (inspect requires --section)." },
      { flags: "--section <name>", text: "inspect: read all (default), message, command, check, or classify (canonical JSON for paging)." },
      { flags: "--limit <n>", text: "inspect: maximum characters returned per page (1-256000)." },
      { flags: "--json", text: "inspect: emit exact lossless JSON (with terminal/bidi controls escaped)." },
      { flags: "--run <taskId>|--at <iso>", text: "diagnose: required exact failed run task from show, or exact occurrence ISO 8601 timestamp from a failure notice; prints its sanitized reason, receipt and run metadata." },
      {
        flags: "--origin <sessionKey>",
        text: "create: required mapped chat to schedule on; list prints available keys.",
      },
      { flags: "--key <requestKey>", text: "create: required durable request key; an identical retry dedupes, unless the origin lost shell authority since the original." },
      { flags: "--message <text> [--name <label>]", text: "create: the instruction the agent receives when the job fires." },
      { flags: "--command <shell>", text: "create: run a guarded shell command with no model turn (needs bash in toolAllowlist; stdout delivers only on channel origins, not cli:)." },
      { flags: "--check <shell>", text: "create: pre-check shell command for --message; empty stdout skips the model turn." },
      { flags: "--timeout <s>", text: "create: shell timeout in seconds (1-600) for --command or --check." },
      { flags: "--mcp-tools <a,b>", text: "create: exact mcp__<server>__<tool> names a --command or --check may call through its run's gateway bridge." },
      { flags: "--classify-file <path>", text: "create: JSON classifier decision tree routing non-empty --check output or --event-source payloads (skip/notify/run/next; needs classifierModel)." },
      { flags: "--preset <name>", text: "create: configured model preset for a --message job (origin mode: must be the chat's current model, or the run fails)." },
      { flags: "--silent", text: "create: suppress automatic delivery of successful runs (failures still notify)." },
      { flags: "--allow-quiet", text: "create: with --check or --event-source, a run whose answer begins with a leading [QUIET] marker is not delivered (failures still notify)." },
      { flags: "--at <iso>|--after <s>|--every <s>|--cron <expr> [--tz <zone>]|--event-source <name>", text: "create: exactly one schedule; --event-source watches pushed local events instead of a clock." },
      { flags: "--event-kind <name>", text: "create: with --event-source, accept only this event kind." },
      { flags: "--notify", text: "create: an event watch delivers the pushed payload itself with no model turn (exclusive with --message, --command, --check)." },
      { flags: "--max-fires <n>", text: "create: auto-disarm a repeating or event watch after 1-10000 real fires (empty checks, skips, [QUIET] and triaged failures do not count)." },
      { flags: "--expires-at <iso>", text: "create: ISO 8601 deadline with an explicit UTC offset or Z; a repeating or event watch retires there." },
      { flags: "--on-expire silent|notify", text: "create: with --expires-at, retire quietly (default) or send one final expiry notice." },
      { flags: "--mode background|origin", text: "create: background (default) or in the origin chat." },
    ],
    details: [
      "list, show, inspect and diagnose are read-only owner controls; inspect prints the full literal prompt, shell gates and classifier tree as inert data without exposing internal IDs, credentials or transcripts.",
      "resume re-arms one repeating or event job paused after a failure once its authority still holds (an event watch with no deadline resumes listening with no timer; cancelled or revoked jobs are never re-armed). Nothing is scheduled if the origin is not a mapped chat, and schedules are never edited in place.",
    ],
    examples: [
      "pedellus cron list",
      "pedellus cron show <jobId>",
      "pedellus cron inspect <jobId> --json",
      "pedellus cron diagnose <jobId> --at 2026-12-13T23:00:00.000Z",
      "pedellus cron resume <jobId>",
      "pedellus cron cancel <jobId>",
      "pedellus cron create --origin <sessionKey> --key wake-1 --after 600 --message \"Stretch\"",
    ],
  },
  {
    name: "event",
    synopsis: "pedellus event emit --source <name> --key <dedupe-key> [--kind <name>] [options] [--config <path>]",
    summary: "Push one bounded local event to the already-armed triggers of this store's chats",
    options: [
      CONFIG_OPTION,
      { flags: "--source <name>", text: "Producer name (letters, digits, dot, dash, underscore); with --key it identifies the event." },
      { flags: "--key <dedupe-key>", text: "Producer-chosen key; one (source, key) pair is admitted once per chat's bounded window." },
      { flags: "--kind <name>", text: "Optional event kind; a trigger that names one accepts only an exact match." },
      { flags: "--payload <text>", text: "Event text, treated as untrusted data; an overlong payload keeps its head and a truncation marker." },
      { flags: "--payload-stdin", text: "Read the payload from stdin instead; exclusive with --payload." },
    ],
    details: [
      "Needs the gateway running; it matches only already-armed triggers on mapped chats and schedules nothing itself.",
      "A repeated (source, key) is deduplicated without a model turn; an event with no matching trigger is recorded only.",
    ],
    examples: [
      "pedellus event emit --source ci --key run-1 --payload \"all green\"",
      "git log -1 --format=%B | pedellus event emit --source git --key HEAD --payload-stdin",
    ],
  },
  {
    name: "db",
    synopsis: "pedellus db (describe | query <sql> [--limit <n>]) [--json] [--config <path>]",
    summary: "Run engine-enforced read-only SQL against the full Durable event store",
    options: [
      CONFIG_OPTION,
      { flags: "--limit <n>", text: "Maximum rows returned (default 50, max 200)." },
      { flags: "--json", text: "Print structured JSON output." },
    ],
    details: [
      "Runs through the running gateway over the private socket with SQLite mode=ro, PRAGMA query_only=ON, and setAuthorizer.",
      "All tables in nanobot.sqlite are readable; writes, DDL, PRAGMA, ATTACH and recursive CTEs are denied at compile time.",
    ],
    examples: [
      "pedellus db describe",
      "pedellus db query \"SELECT id, kind, status FROM tasks ORDER BY id DESC LIMIT 10\"",
    ],
  },
  {
    name: "app",
    synopsis: "pedellus app <pair|devices|revoke <label>|shortcut> [--config <path>] | app push-keys",
    summary: "Pair or revoke app devices and shortcut tokens, or generate Web Push keys",
    options: [
      CONFIG_OPTION,
      { flags: "--label <label>", text: "pair or shortcut add: optional printable device label (1-40); required for shortcut add." },
      { flags: "<label>", text: "revoke and shortcut revoke: one exact label; a revoked device stream is closed at once." },
    ],
    details: [
      "Needs the app channel configured and the gateway running; every decision is the running adapter's.",
      "A pairing code is single-use and expires after ten minutes; only its hash is stored.",
      "A shortcut token is printed once by `app shortcut add --label <name>` and stored only as a hash; it authenticates exactly POST /v1/ask and never the stream, upload, download, pair or a control. Revocation is immediate.",
      "push-keys needs no gateway and reads no config: it prints one fresh VAPID key pair once and writes nothing.",
    ],
    examples: [
      "pedellus app pair",
      "pedellus app pair --label iphone",
      "pedellus app devices",
      "pedellus app revoke iphone",
      "pedellus app shortcut add --label morning",
      "pedellus app shortcut list",
      "pedellus app shortcut revoke morning",
      "pedellus app push-keys",
    ],
  },
  {
    name: "doctor",
    synopsis: "pedellus doctor [--config <path>]",
    summary: "Check setup and health read-only: runtime, WSL2, config, files, credentials",
    options: [CONFIG_OPTION],
    details: [
      "Read-only: creates nothing, opens no database, makes no network or model call, prints no secret.",
      "Exits 1 when any check fails; warnings do not fail.",
    ],
    examples: ["pedellus doctor", "pedellus doctor --config /path/to/config.json"],
  },
];

export function findCommandHelp(name: string): CommandHelp | undefined {
  return COMMANDS.find((command) => command.name === name);
}

/** The exact `Usage: pedellus <name> ...` line for one command. */
export function commandUsageLine(command: CommandHelp): string {
  return `Usage: ${command.synopsis}`;
}

/** The `Usage: ...` line for a catalogued command, resolved per use so a gap fails loudly, not at import. */
export function commandUsage(name: string): string {
  const command = findCommandHelp(name);
  if (command === undefined) throw new Error(`no help entry for the ${name} command`);
  return commandUsageLine(command);
}

const HELP_HINT = "Run `pedellus <command> --help` (or `help <command>`) for one command's page.";

/**
 * The complete usage block for a malformed known form: every synopsis, the only configuration
 * default, and the help hint. It never includes supplied arguments.
 */
export function renderUsage(): string {
  const [first, ...rest] = COMMANDS.map(commandUsageLine);
  const aligned = rest.map((line) => `       ${line.slice("Usage: ".length)}`);
  return [
    ...(first === undefined ? [] : [first]),
    ...aligned,
    `       ${COMPATIBILITY_SYNOPSIS}`,
    DEFAULT_CONFIG_NOTE,
    HELP_HINT,
  ].join("\n");
}

/** The README-sized overview page. It reads no configuration and no runtime state. */
export function renderOverview(): string {
  const widths = Math.max(...COMMANDS.map((command) => command.name.length));
  const commandRows = COMMANDS.flatMap((command) => [
    `  ${command.name.padEnd(widths)}  ${command.synopsis}`,
    `${" ".repeat(widths + 4)}${command.summary}`,
  ]);
  // Availability is a runtime property of the gateway this process would attach to.
  const cliCommands = conversationCommandNames("cli");
  return [
    "pedellus — local assistant gateway and conversation surfaces",
    "",
    "Usage:",
    "  pedellus <command> [options]",
    `  ${COMPATIBILITY_SYNOPSIS}`,
    "",
    "Commands:",
    ...commandRows,
    "",
    "Options:",
    `  ${CONFIG_OPTION.flags}   ${CONFIG_OPTION.text}`,
    "",
    "Slash commands in an attached CLI conversation (availability depends on the gateway):",
    conversationListing("cli", cliCommands),
    "",
    HELP_HINT,
  ].join("\n");
}

/** One command page: synopsis, summary, options, at most two short notes and examples. */
export function renderCommandHelp(command: CommandHelp): string {
  const lines = [
    `pedellus ${command.name}`,
    "",
    commandUsageLine(command),
    "",
    command.summary,
    "",
  ];
  if (command.options.length > 0) {
    const width = Math.max(...command.options.map((option) => option.flags.length));
    lines.push("Options:", ...command.options.map((option) => `  ${option.flags.padEnd(width)}  ${option.text}`), "");
  }
  lines.push("Notes:", ...command.details.map((detail) => `  ${detail}`), "");
  lines.push("Examples:", ...command.examples.map((example) => `  ${example}`), "");
  return lines.join("\n");
}

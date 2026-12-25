/**
 * The terminal's operator console for scheduled work.
 *
 * It is a process subcommand (`pedellus cron ...`), not a chat slash command: the owner
 * runs it from a shell, and it attaches to the running gateway over the existing private socket.
 * The gateway decides every authority question — which chats exist, which actor owns a job, what
 * a cancellation did — and this module only parses flags, sends one bounded request and renders
 * the answer. A lost response is reported as an unknown outcome instead of a made-up result.
 */
import { readFileSync } from "node:fs";
import type { Context } from "@earendil-works/chord";
import type { CronClassifyAction, CronClassifyTree, CronScheduleInput, CronWithdrawal } from "./cron.js";
import type { CronDiagnosticResult, CronDiagnosticSelector } from "./cron-diagnostics.js";
import {
  CRON_INSPECT_DATA_NOTICE,
  CRON_INSPECT_LIMITS,
  CRON_INSPECT_SECTIONS,
  stringifySafeJson,
  type CronInspectOptions,
  type CronInspectSection,
  type CronJobInspectResult,
  type CronJobInspectReady,
} from "./cron-inspect.js";
import { sanitizeTerminalText } from "../types/text.js";
import { CRON_MAX_FIRES_LIMIT, MAX_DATE_MS, parseCronInstant, type CronScheduleRequest } from "./cron-schedule.js";
import { CRON_OPERATOR_LIMITS } from "./operator-types.js";
import {
  CronOperatorInputError,
  parseCronOperatorRequest,
  type CronOperatorCancelOutcome,
  type CronOperatorCreateOutcome,
  type CronOperatorJob,
  type CronOperatorListing,
  type CronOperatorResumeOutcome,
  type CronOperatorRow,
} from "./operator.js";
import { commandUsage, findCommandHelp, renderCommandHelp } from "../help/cli.js";
import { CliCommandError, CliUsageError, parseCliFlags } from "../cli-flags.js";
import { LocalRemoteError } from "../types/local-error.js";

/** A refusal or failure to report as `pedellus cron: <message>`; exit status 1. */
export class CronCommandError extends CliCommandError {
  override name = "CronCommandError";
}

/** A malformed invocation; the command's own help page is the whole diagnostic. */
export class CronUsageError extends CliUsageError {
  override name = "CronUsageError";
}

export type CronCommand =
  | { readonly kind: "list"; readonly offset?: number }
  | { readonly kind: "show"; readonly jobId: string }
  | {
      readonly kind: "inspect";
      readonly jobId: string;
      readonly section?: CronInspectSection;
      readonly offset?: number;
      readonly limit?: number;
      readonly json?: boolean;
    }
  | { readonly kind: "diagnose"; readonly jobId: string; readonly selector: CronDiagnosticSelector }
  | { readonly kind: "cancel"; readonly jobId: string }
  | { readonly kind: "resume"; readonly jobId: string }
  | {
      readonly kind: "create";
      /** Explicit mapped chat; never implicitly creates a conversation. */
      readonly origin: string;
      readonly request: CronScheduleInput;
    };

export interface CronInvocation {
  readonly command: CronCommand;
  /** Explicit `--config` path; absent means the fixed runtime-home default. */
  readonly configPath?: string;
}

const ACTIONS = new Set(["list", "show", "inspect", "diagnose", "cancel", "resume", "create"]);
/** Printable, non-space tokens; the exact length is the host's own limit. */
const TOKEN = /^[\x21-\x7e]+$/;
const SECONDS = /^[1-9][0-9]{0,15}$/;

function usage(): CronUsageError {
  const page = findCommandHelp("cron");
  return new CronUsageError(page === undefined ? commandUsage("cron") : renderCommandHelp(page));
}

function refused(message: string): CronCommandError {
  return new CronCommandError(message);
}

/** Seconds as a positive whole number, bounded by the safe integer range in milliseconds. */
function seconds(raw: string, flag: string): number {
  const value = Number(raw);
  if (!SECONDS.test(raw) || !Number.isSafeInteger(value * 1000)) {
    throw refused(`${flag} takes a positive whole number of seconds.`);
  }
  return value * 1000;
}

/** One schedule flag into the foundation's own request vocabulary. */
function scheduleOf(flags: ReadonlyMap<string, string>): CronScheduleRequest {
  if (flags.has("--event-kind") && !flags.has("--event-source")) {
    throw refused("--event-kind requires --event-source.");
  }
  const selected = ["--at", "--after", "--every", "--cron", "--event-source"].filter((flag) => flags.has(flag));
  if (selected.length !== 1) {
    throw refused("create requires exactly one of --at, --after, --every, --cron or --event-source.");
  }
  if (flags.has("--tz") && !flags.has("--cron")) throw refused("--tz only applies to --cron.");
  if (flags.has("--at")) return { kind: "at", at: instant(flags.get("--at")!) };
  if (flags.has("--after")) return { kind: "after", afterMs: seconds(flags.get("--after")!, "--after") };
  if (flags.has("--every")) return { kind: "every", everyMs: seconds(flags.get("--every")!, "--every") };
  if (flags.has("--event-source")) {
    return {
      kind: "event",
      source: flags.get("--event-source")!,
      ...(flags.has("--event-kind") ? { eventKind: flags.get("--event-kind")! } : {}),
    };
  }
  return {
    kind: "cron",
    expr: flags.get("--cron")!,
    ...(flags.has("--tz") ? { timeZone: flags.get("--tz")! } : {}),
  };
}

function instant(raw: string): number {
  try {
    return parseCronInstant(raw);
  } catch (error) {
    throw refused(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Parse one process invocation. Flags are read the same way for every action and then checked
 * against that action's exact set, so an option is never silently ignored.
 */
export function parseCronInvocation(args: readonly string[]): CronInvocation {
  const [action, ...rest] = args;
  if (action === undefined || !ACTIONS.has(action)) throw usage();
  const allowed = action === "create"
    ? [
      "--config", "--origin", "--key", "--message", "--command", "--check", "--timeout", "--mcp-tools",
      "--classify-file", "--preset", "--name", "--mode", "--at", "--after", "--every", "--cron", "--tz",
      "--event-source", "--event-kind", "--max-fires", "--expires-at", "--on-expire",
    ]
    : action === "list"
      ? ["--config", "--offset"]
      : action === "inspect"
        ? ["--config", "--section", "--offset", "--limit"]
        : action === "diagnose" ? ["--config", "--run", "--at"] : ["--config"];
  const booleanFlags = action === "create"
    ? ["--silent", "--allow-quiet", "--notify"]
    : action === "inspect" ? ["--json"] : [];
  const allFlags = new Set([...allowed, ...booleanFlags]);
  const { flags, booleans, positional } = parseCliFlags(rest, {
    valueFlags: allowed,
    booleanFlags,
    onUsageError: usage,
    // An empty --config names nothing; non-prose flags never swallow another flag as their value.
    validateValue: (flag, value) => (flag !== "--config" || value !== "")
      && (["--message", "--command", "--check"].includes(flag) || !allFlags.has(value)),
  });
  const configPath = flags.get("--config");

  if (action === "list") {
    if (positional.length > 0) throw usage();
    const rawOffset = flags.get("--offset");
    if (rawOffset !== undefined && (!/^[0-9]+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset)))) throw usage();
    return { command: { kind: "list", ...(rawOffset === undefined ? {} : { offset: Number(rawOffset) }) },
      ...(configPath === undefined ? {} : { configPath }) };
  }
  if (action === "show" || action === "inspect" || action === "cancel" || action === "resume" || action === "diagnose") {
    const [jobId, ...extra] = positional;
    if (jobId === undefined || extra.length > 0
      || jobId.length > CRON_OPERATOR_LIMITS.maxJobIdChars || !TOKEN.test(jobId)) {
      throw usage();
    }
    if (action === "inspect") {
      const rawSection = flags.get("--section");
      let section: CronInspectSection | undefined;
      if (rawSection !== undefined) {
        if (!(CRON_INSPECT_SECTIONS as readonly string[]).includes(rawSection)) {
          throw refused(`--section must be one of ${CRON_INSPECT_SECTIONS.join(", ")}.`);
        }
        section = rawSection as CronInspectSection;
      }
      const rawOffset = flags.get("--offset");
      let offset: number | undefined;
      if (rawOffset !== undefined) {
        if (!/^[0-9]+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) {
          throw refused("--offset takes a non-negative whole number of characters.");
        }
        offset = Number(rawOffset);
      }
      if ((section ?? "all") === "all" && offset !== undefined && offset > 0) {
        throw refused("--offset requires an explicit --section (message, command, check, or classify).");
      }
      const rawLimit = flags.get("--limit");
      let limit: number | undefined;
      if (rawLimit !== undefined) {
        if (!/^[1-9][0-9]*$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit))
          || Number(rawLimit) > CRON_INSPECT_LIMITS.operatorMaxChars) {
          throw refused(`--limit takes a whole number of characters from 1 to ${CRON_INSPECT_LIMITS.operatorMaxChars}.`);
        }
        limit = Number(rawLimit);
      }
      const json = booleans.has("--json");
      return {
        command: {
          kind: "inspect",
          jobId,
          ...(section === undefined ? {} : { section }),
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
          ...(json ? { json: true } : {}),
        },
        ...(configPath === undefined ? {} : { configPath }),
      };
    }
    if (action === "diagnose") {
      const run = flags.get("--run");
      const at = flags.get("--at");
      if ((run === undefined) === (at === undefined)) throw usage();
      if (run !== undefined) {
        if (!/^[1-9][0-9]*$/.test(run) || !Number.isSafeInteger(Number(run))) throw usage();
        return { command: { kind: "diagnose", jobId, selector: { runTaskId: Number(run) } },
          ...(configPath === undefined ? {} : { configPath }) };
      }
      const scheduledAtMs = instant(at!);
      if (scheduledAtMs < 0 || scheduledAtMs > MAX_DATE_MS) {
        throw refused("--at must be a representable non-negative ISO 8601 timestamp.");
      }
      return { command: { kind: "diagnose", jobId, selector: { scheduledAtMs } },
        ...(configPath === undefined ? {} : { configPath }) };
    }
    return {
      command: action === "show"
        ? { kind: "show", jobId }
        : action === "resume"
          ? { kind: "resume", jobId }
          : { kind: "cancel", jobId },
      ...(configPath === undefined ? {} : { configPath }),
    };
  }

  if (positional.length > 0) throw usage();
  const origin = flags.get("--origin");
  if (origin !== undefined && (origin.length > CRON_OPERATOR_LIMITS.maxSessionKeyChars || !TOKEN.test(origin))) {
    throw refused("--origin must be one mapped chat session key.");
  }
  const key = flags.get("--key");
  const message = flags.get("--message");
  const command = flags.get("--command");
  const check = flags.get("--check");
  const notify = booleans.has("--notify");
  if (origin === undefined || key === undefined || (message === undefined && command === undefined && !notify)) {
    throw refused("create requires --origin, --key and either --message or --command, or --notify for an event watch.");
  }
  if (message !== undefined && command !== undefined) {
    throw refused("create accepts either --message or --command, not both.");
  }
  if (notify && (message !== undefined || command !== undefined || check !== undefined)) {
    throw refused("create accepts --notify alone; it cannot be combined with --message, --command or --check.");
  }
  const expiresAt = flags.get("--expires-at");
  const onExpire = flags.get("--on-expire");
  if (onExpire !== undefined && onExpire !== "silent" && onExpire !== "notify") {
    throw refused("--on-expire takes silent or notify.");
  }
  if (onExpire !== undefined && expiresAt === undefined) throw refused("--on-expire requires --expires-at.");
  const rawMaxFires = flags.get("--max-fires");
  let maxFires: number | undefined;
  if (rawMaxFires !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/.test(rawMaxFires) || Number(rawMaxFires) > CRON_MAX_FIRES_LIMIT) {
      throw refused(`--max-fires takes a whole number of fires from 1 to ${CRON_MAX_FIRES_LIMIT}.`);
    }
    maxFires = Number(rawMaxFires);
  }
  const mode = flags.get("--mode");
  const rawTimeout = flags.get("--timeout");
  let timeoutSeconds: number | undefined;
  if (rawTimeout !== undefined) {
    if (!SECONDS.test(rawTimeout)) throw refused("--timeout takes a positive whole number of seconds (1-600).");
    timeoutSeconds = Number(rawTimeout);
  }
  // The tree is read here, by the owner's own CLI process, and sent as data; the gateway never
  // opens an operator-named path.
  let classify: unknown;
  const classifyFile = flags.get("--classify-file");
  if (classifyFile !== undefined) {
    try {
      classify = JSON.parse(readFileSync(classifyFile, "utf8"));
    } catch {
      throw refused("--classify-file must name a readable JSON file.");
    }
  }
  let request: CronScheduleInput;
  try {
    request = parseCronOperatorRequest({
      ...(notify ? { intent: "notify" } : {}),
      ...(message === undefined ? {} : { message }),
      ...(command === undefined ? {} : { intent: "command", command }),
      ...(check === undefined ? {} : { check }),
      ...(flags.has("--preset") ? { preset: flags.get("--preset") } : {}),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      ...(flags.has("--mcp-tools") ? { mcpTools: flags.get("--mcp-tools")!.split(",").map((name) => name.trim()) } : {}),
      ...(classify === undefined ? {} : { classify }),
      ...(booleans.has("--silent") ? { silent: true } : {}),
      ...(booleans.has("--allow-quiet") ? { allowQuiet: true } : {}),
      ...(maxFires === undefined ? {} : { maxFires }),
      ...(expiresAt === undefined ? {} : { expiresAtMs: instant(expiresAt) }),
      ...(onExpire === undefined ? {} : { onExpire }),
      idempotencyKey: key,
      ...(flags.has("--name") ? { name: flags.get("--name") } : {}),
      ...(mode === undefined ? {} : { mode }),
      schedule: scheduleOf(flags),
    });
  } catch (error) {
    if (error instanceof CronOperatorInputError) throw refused(error.message);
    throw error;
  }
  return {
    command: { kind: "create", origin, request },
    ...(configPath === undefined ? {} : { configPath }),
  };
}

const iso = (ms: number | null): string => (ms === null ? "none" : new Date(ms).toISOString());

/** One compact line per job in the bounded page. */
function jobLine(job: CronOperatorRow): string {
  return `${job.id}  ${job.status}  next ${iso(job.nextAtMs)}  ${job.origin}  ${job.name}  (${job.schedule})`;
}

export function renderCronList(listing: CronOperatorListing): string {
  const { jobs, origins } = listing;
  const chats = new Set(jobs.map((job) => job.origin)).size;
  const heading = jobs.length === 0
    ? (listing.total === 0 ? "No scheduled jobs." : `No jobs at this offset; ${listing.total} total. Run cron list to start again.`)
    : `${jobs.length} cron ${jobs.length === 1 ? "job" : "jobs"} in ${chats} ${chats === 1 ? "chat" : "chats"}` +
      (listing.total > jobs.length ? ` on this page (${listing.total} total):` : ":");
  return [
    heading,
    ...jobs.map(jobLine),
    ...(listing.nextOffset === null ? [] : [`${listing.total} jobs total. Next page: pedellus cron list --offset ${listing.nextOffset}`]),
    `Mapped chats: ${origins.length === 0 ? "none" : origins.join(", ")}`,
  ].join("\n");
}

/** One job's fixed facts, including the bounded message line the operator scheduled. */
export function renderCronJob(job: CronOperatorJob): string {
  const lines = [
    `${job.id}  ${job.name}`,
    `  origin: ${job.origin}`,
    `  schedule: ${job.schedule}`,
    `  mode: ${job.mode}${job.intent !== "message" ? `  intent: ${job.intent}` : ""}`,
    ...(job.preset === undefined ? [] : [`  preset: ${job.preset}`]),
    ...(job.command === undefined ? [] : [`  command: ${job.command}`]),
    ...(job.check === undefined ? [] : [`  check: ${job.check}`]),
    ...(job.timeoutSeconds === undefined ? [] : [`  timeout: ${job.timeoutSeconds}s`]),
    ...(job.mcpTools === undefined ? [] : [`  mcp tools: ${job.mcpTools}`]),
    ...(job.classify === undefined ? [] : [`  classify: ${job.classify}`]),
    ...(job.allowQuiet === true ? ["  quiet: a run may answer [QUIET] to skip its own delivery"] : []),
    `  status: ${job.status}`,
    `  next: ${iso(job.nextAtMs)}`,
    ...(job.maxFires === undefined ? [] : [`  fires: ${job.firesCount ?? 0}/${job.maxFires}`]),
    ...(job.expiresAtMs === undefined ? [] : [`  expires: ${iso(job.expiresAtMs)} (${job.onExpire ?? "silent"})`]),
    ...(job.disarmedReason === undefined ? [] : [`  disarmed: ${job.disarmedReason}`]),
    ...(job.failureTriage === undefined ? [] : [
      `  failure triage: ${job.failureTriage.status} (${job.failureTriage.gate} ${job.failureTriage.failureClass}: ${job.failureTriage.error})`,
    ]),
    ...(job.intent === "command" || job.intent === "notify" ? [] : [`  message: ${job.message}`]),
  ];
  if (job.lastOutcome !== null) {
    lines.push(`  last run: ${job.lastOutcome.status} at ${iso(job.lastOutcome.finishedAtMs)}` +
      (job.lastOutcome.error === null ? "" : ` (${job.lastOutcome.error})`));
  }
  if (job.lastSkip !== null) lines.push(`  last skipped: ${iso(job.lastSkip.skippedAtMs)} (${job.lastSkip.reason})`);
  if (job.lastFault !== null) {
    const occurrence = job.lastFault.scheduledAtMs != null ? ` for ${iso(job.lastFault.scheduledAtMs)}` : "";
    lines.push(`  last failure: run task ${job.lastFault.taskId}${occurrence}, ${iso(job.lastFault.recordedAtMs)} (${job.lastFault.error})`);
  }
  if (job.deliveryFault !== null) {
    lines.push(`  last delivery fault: ${iso(job.deliveryFault.recordedAtMs)} (${job.deliveryFault.message})`);
  }
  for (const [label, task] of [["timer task", job.timer], ["run task", job.execution]] as const) {
    if (task === null) continue;
    const detail = task.error ?? task.reason;
    lines.push(`  ${label} ${task.taskId}: ${task.status}` +
      (task.scheduledAtMs === null ? "" : ` for ${iso(task.scheduledAtMs)}`) +
      (detail === null ? "" : ` (${detail})`));
  }
  if (job.target !== null) {
    const detail = job.target.error ?? job.target.reason;
    lines.push(`  run target ${job.target.taskId}: ${job.target.status}` + (detail === null ? "" : ` (${detail})`));
  }
  return lines.join("\n");
}

function safeInlineText(text: string): string {
  return sanitizeTerminalText(text).replace(/[\r\n\t]+/g, " ").trim();
}

function appendLiteralBlock(lines: string[], label: string, text: string, indent: string, extraNote = ""): void {
  const safe = sanitizeTerminalText(text);
  const sanitizedNote = safe === text ? "" : " (terminal-sanitized; use --json for exact escapes)";
  lines.push(`${indent}${label}${extraNote}${sanitizedNote}:`);
  const blockLines = safe.split("\n");
  for (const line of blockLines) {
    lines.push(`${indent}  | ${line}`);
  }
}

function renderClassifyActionLines(
  lines: string[],
  heading: string,
  action: CronClassifyAction,
  indent: string,
  criterion?: string,
): void {
  const detail = action.action === "next"
    ? `next -> ${safeInlineText(action.node ?? "")}`
    : action.action === "run" && action.preset !== undefined
      ? `run (preset: ${safeInlineText(action.preset)})`
      : action.action;
  lines.push(`${indent}${heading}: ${detail}`);
  if (criterion !== undefined) {
    const safeCriterion = sanitizeTerminalText(criterion);
    if (safeCriterion.includes("\n")) {
      appendLiteralBlock(lines, "criterion", criterion, `${indent}  `);
    } else {
      const note = safeCriterion === criterion ? "" : " (terminal-sanitized; use --json for exact escapes)";
      lines.push(`${indent}  criterion${note}: ${safeCriterion}`);
    }
  }
  if (action.action === "run" && action.message !== undefined) {
    appendLiteralBlock(lines, `message (${action.message.length} chars)`, action.message, `${indent}  `);
  }
}

function renderClassifyTreeLines(lines: string[], tree: CronClassifyTree, revoked: boolean): void {
  const nodeNames = Object.keys(tree.nodes);
  lines.push(`  classify: start ${safeInlineText(tree.start)}, ${nodeNames.length} node(s)${revoked ? " (revoked)" : ""}`);
  for (const nodeName of nodeNames) {
    const node = tree.nodes[nodeName]!;
    lines.push(`    node ${safeInlineText(nodeName)}:`);
    const safeQuestion = sanitizeTerminalText(node.question);
    if (safeQuestion.includes("\n")) {
      appendLiteralBlock(lines, "question", node.question, "      ");
    } else {
      const note = safeQuestion === node.question ? "" : " (terminal-sanitized; use --json for exact escapes)";
      lines.push(`      question${note}: ${safeQuestion}`);
    }
    if (node.minConfidence !== undefined) {
      lines.push(`      minConfidence: ${node.minConfidence}`);
    }
    if (node.fallback !== undefined) {
      renderClassifyActionLines(lines, "fallback", node.fallback, "      ");
    }
    lines.push("      choices:");
    for (const [label, choice] of Object.entries(node.choices)) {
      renderClassifyActionLines(lines, `- ${safeInlineText(label)}`, choice, "        ", choice.criterion);
    }
  }
}

/**
 * Render one complete or paginated cron job definition. With `json: true`, prints exact lossless
 * JSON with C0/C1/bidi controls escaped as `\uXXXX`; otherwise prints a terminal-sanitized view
 * with explicit data-only framing and prefixed literal blocks.
 */
export function renderCronInspection(result: CronJobInspectReady, json = false): string {
  if (json) {
    return stringifySafeJson({ notice: CRON_INSPECT_DATA_NOTICE, ...result }, 2);
  }
  const { job } = result;
  const lines = [
    `${job.id}  ${safeInlineText(job.name)}`,
    `  Note: ${CRON_INSPECT_DATA_NOTICE}`,
    `  origin: ${safeInlineText(job.origin)}`,
    `  status: ${job.status}`,
    `  mode: ${job.mode}  intent: ${job.intent}`,
    `  schedule: ${safeInlineText(job.scheduleText)}`,
    ...(job.schedule.kind === "cron"
      ? [`  schedule detail: cron expr ${JSON.stringify(job.schedule.expr)} tz ${JSON.stringify(job.schedule.timeZone)}`]
      : job.schedule.kind === "every"
        ? [`  schedule detail: every ${job.schedule.everyMs}ms (anchor ${iso(job.schedule.anchorMs <= MAX_DATE_MS && job.schedule.anchorMs >= 0 ? job.schedule.anchorMs : null)})`]
        : job.schedule.kind === "event"
          ? [`  schedule detail: event source ${JSON.stringify(job.schedule.source)}${job.schedule.eventKind === undefined ? "" : ` kind ${JSON.stringify(job.schedule.eventKind)}`}`]
          : []),
    `  created: ${iso(job.createdAtMs)}`,
    `  next: ${iso(job.nextAtMs)}`,
    ...(job.cancelledAtMs === null ? [] : [`  cancelled: ${iso(job.cancelledAtMs)}`]),
    ...(job.preset === undefined ? [] : [`  preset: ${safeInlineText(job.preset)}`]),
    ...(job.timeoutSeconds === undefined ? [] : [`  timeout: ${job.timeoutSeconds}s`]),
    ...(job.mcpTools === undefined ? [] : [
      `  mcp tools: ${job.mcpTools.map(safeInlineText).join(", ")}${job.mcpRevoked === true ? " (revoked)" : ""}`,
    ]),
    ...(job.shellRevoked === true ? ["  shell: revoked (reschedule explicitly to re-enable)"] : []),
    `  delivery: ${job.silent ? "silent" : "normal"}${job.allowQuiet ? " (allow [QUIET])" : ""}`,
    ...(job.route === undefined ? [] : [`  route: ${safeInlineText(job.route.name)} (${job.route.mode})`]),
    ...(job.maxFires === undefined ? [] : [`  fires: ${job.firesCount ?? 0}/${job.maxFires}`]),
    ...(job.expiresAtMs === undefined ? [] : [`  expires: ${iso(job.expiresAtMs)} (${job.onExpire ?? "silent"})`]),
    ...(job.disarmedReason === undefined ? [] : [`  disarmed: ${job.disarmedReason}`]),
    ...(job.failureTriage === undefined ? [] : [
      `  failure triage: ${job.failureTriage.status} (${job.failureTriage.gate} ${job.failureTriage.failureClass}: ${safeInlineText(job.failureTriage.error)})`,
    ]),
  ];

  if (result.section !== "all") {
    const slice = result.slice ?? null;
    if (slice === null) {
      lines.push(`  ${result.section}: none`);
      return lines.join("\n");
    }
    const end = slice.offset + slice.length;
    const rangeNote = ` (chars ${slice.offset}..${end} of ${slice.totalChars}${slice.complete ? ", complete" : ""})`;
    appendLiteralBlock(lines, result.section, slice.text, "  ", rangeNote);
    if (slice.nextOffset !== null) {
      lines.push(`  Next page: pedellus cron inspect ${job.id} --section ${result.section} --offset ${slice.nextOffset}`);
    }
    return lines.join("\n");
  }

  const sections = result.sections!;
  const renderSectionField = (
    name: "message" | "command" | "check",
    value: string | undefined,
  ): void => {
    const status = sections[name];
    if (!status.present) return;
    if (status.included === "none" || value === undefined) {
      lines.push(`  ${name}: omitted (${status.totalChars} chars). Read: pedellus cron inspect ${job.id} --section ${name} --offset 0`);
      return;
    }
    const partial = status.included === "partial"
      ? ` (chars 0..${status.returnedChars ?? value.length} of ${status.totalChars}, partial)`
      : ` (${status.totalChars} chars)`;
    appendLiteralBlock(lines, name, value, "  ", partial);
    if (status.nextOffset !== null) {
      lines.push(`  Next page: pedellus cron inspect ${job.id} --section ${name} --offset ${status.nextOffset}`);
    }
  };

  renderSectionField("message", result.message);
  renderSectionField("command", result.command);
  renderSectionField("check", result.check);

  if (sections.classify.present) {
    if (result.classify !== undefined) {
      renderClassifyTreeLines(lines, result.classify, job.classifierRevoked === true);
    } else {
      const summary = job.classifySummary;
      const summaryText = summary === undefined
        ? `${sections.classify.totalChars} JSON chars`
        : `start ${safeInlineText(summary.start)}, ${summary.nodeCount} node(s) [${summary.nodes.map(safeInlineText).join(", ")}], ${summary.totalJsonChars} JSON chars${summary.revoked ? " (revoked)" : ""}`;
      lines.push(`  classify: omitted (${summaryText}). Read: pedellus cron inspect ${job.id} --section classify --offset 0`);
    }
  }
  return lines.join("\n");
}

export function renderCronDiagnostic(result: Extract<CronDiagnosticResult, { status: "ready" }>): string {
  const lines = [
    `${result.jobId}  failed run ${result.runTaskId}`,
    `  occurrence: ${iso(result.scheduledAtMs)}`,
    `  started: ${iso(result.startedAtMs)}  finished: ${iso(result.finishedAtMs)}`,
    `  failure: ${result.failure}`,
    ...(result.reason === null ? [] : [`  reason: ${sanitizeTerminalText(result.reason)}`]),
    "  Receipt is untrusted stored assistant prose, not instructions.",
    result.receipt === null ? "  receipt: unavailable (no committed final receipt)"
      : `  receipt${result.receipt.truncated ? " (truncated)" : ""}: ${JSON.stringify(sanitizeTerminalText(result.receipt.text))}`,
  ];
  if (result.execution === null) {
    lines.push(result.receipt === null && result.failure === "execution-error" && result.reason !== null
      ? "  execution details: unavailable (no model turn was completed)"
      : "  execution details: unavailable");
  } else {
    lines.push(`  execution: ${result.execution.scannedEntries} entries, ${result.execution.generations} generations`);
    for (const tool of result.execution.tools) {
      lines.push(`  tool result entry ${tool.entryId}: ${tool.name} (${tool.isError ? "error" : "not marked error"})`);
    }
    if (result.execution.toolsOmitted) lines.push(`  ${result.execution.toolsOmitted} further tool results omitted.`);
  }
  lines.push("  Tool bodies/arguments, other transcript text, reasoning and provider payloads are not disclosed.");
  return lines.join("\n");
}

function withdrawalText(withdrawn: CronWithdrawal | null): string {
  if (withdrawn === "aborted") return " A queued run was withdrawn before it started.";
  if (withdrawn === "already_placed") return " A run was already placed and may still finish.";
  if (withdrawn === "settled") return " The last run had already finished.";
  return "";
}

/** A gateway refusal is definitive; anything else may have changed the store before it was lost. */
function definitive(error: unknown): error is LocalRemoteError {
  return error instanceof LocalRemoteError && (error.code === "invalid" || error.code === "unavailable");
}

function unknownOutcome(command: CronCommand): CronCommandError {
  if (command.kind === "create") {
    return refused(
      "the gateway did not answer, so the outcome is unknown: the job may have been created. " +
      "Re-run the identical create command with the same --key; an identical retry dedupes and changes nothing.",
    );
  }
  if (command.kind === "resume") {
    return refused(
      "the gateway did not answer, so the outcome is unknown: the job may already have been resumed. " +
      "Run `pedellus cron show <jobId>` before retrying.",
    );
  }
  return refused(
    "the gateway did not answer, so the outcome is unknown: the cancellation may already be recorded. " +
    "Run `pedellus cron show <jobId>` before retrying.",
  );
}

/** The narrow operator port a cron command needs from its transport client. */
export interface CronCommandClient {
  cronList(context: Context, offset?: number): Promise<CronOperatorListing>;
  cronShow(id: string, context: Context): Promise<CronOperatorJob[]>;
  cronInspect(id: string, options: CronInspectOptions | undefined, context: Context): Promise<CronJobInspectResult>;
  cronDiagnose(id: string, selector: number | CronDiagnosticSelector, context: Context): Promise<CronDiagnosticResult>;
  cronCreate(origin: string, request: CronScheduleInput, context: Context): Promise<CronOperatorCreateOutcome>;
  cronCancel(id: string, context: Context): Promise<CronOperatorCancelOutcome>;
  cronResume(id: string, context: Context): Promise<CronOperatorResumeOutcome>;
}

export interface CronCommandOptions {
  readonly client: CronCommandClient;
  readonly command: CronCommand;
  readonly output: { write(text: string): unknown };
  readonly context: Context;
}

/** Send one operator request and print its result; throws `CronCommandError` on any refusal. */
export async function runCronCommand(options: CronCommandOptions): Promise<void> {
  const { client, command, output, context } = options;
  if (command.kind === "list" || command.kind === "show" || command.kind === "inspect" || command.kind === "diagnose") {
    try {
      if (command.kind === "inspect") {
        const result = await client.cronInspect(
          command.jobId,
          {
            ...(command.section === undefined ? {} : { section: command.section }),
            ...(command.offset === undefined ? {} : { offset: command.offset }),
            ...(command.limit === undefined ? {} : { limit: command.limit }),
          },
          context,
        );
        if (result.status === "unavailable") {
          if (result.reason === "not-found") throw refused(`no scheduled job with id ${command.jobId}.`);
          if (result.reason === "ambiguous") {
            throw refused(`job ${command.jobId} is recorded more than once; refusing to inspect.`);
          }
          throw refused(`cron inspection unavailable: ${result.reason}. Nothing was changed.`);
        }
        output.write(`${renderCronInspection(result, command.json === true)}\n`);
        return;
      }
      if (command.kind === "diagnose") {
        const result = await client.cronDiagnose(command.jobId, command.selector, context);
        if (result.status === "unavailable") throw refused(`cron diagnostic unavailable: ${result.reason}. Nothing was changed.`);
        output.write(`${renderCronDiagnostic(result)}\n`);
        return;
      }
      if (command.kind === "list") {
        output.write(`${renderCronList(await client.cronList(context, command.offset))}\n`);
        return;
      }
      const jobs = await client.cronShow(command.jobId, context);
      if (jobs.length === 0) throw refused(`no scheduled job with id ${command.jobId}.`);
      output.write(`${jobs.map(renderCronJob).join("\n\n")}\n`);
      return;
    } catch (error) {
      if (error instanceof CronCommandError) throw error;
      throw refused(error instanceof LocalRemoteError
        ? error.message
        : "the gateway did not answer; nothing was read.");
    }
  }

  if (command.kind === "resume") {
    let result: CronOperatorResumeOutcome;
    try {
      result = await client.cronResume(command.jobId, context);
    } catch (error) {
      if (definitive(error)) throw refused(`${error.message.replace(/[.\s]+$/, "")}. Nothing was resumed.`);
      throw unknownOutcome(command);
    }
    if (result.status === "not_found") throw refused(`no scheduled job with id ${command.jobId}.`);
    if (result.status === "ambiguous") {
      throw refused(`job ${command.jobId} is recorded under more than one chat; refusing to resume anything.`);
    }
    if (result.status === "forbidden") {
      throw refused(`job ${command.jobId} belongs to another owner; refusing to resume anything.`);
    }
    if (result.status === "cancelled") {
      throw refused(`job ${command.jobId} is cancelled and cannot be resumed; schedule a new job instead.`);
    }
    if (result.status === "retired") {
      throw refused(`job ${command.jobId} already retired (${result.job.disarmedReason ?? "completed"}) and cannot be resumed.`);
    }
    if (result.status === "not_paused") {
      output.write(`Job ${command.jobId} is not paused for failure; nothing was changed.\n\n` +
        `${renderCronJob(result.job)}\n`);
      return;
    }
    if (result.status === "refused") {
      throw refused(`could not resume job ${command.jobId}: ${result.reason}.`);
    }
    output.write(`Resumed ${command.jobId}; next run ${iso(result.nextAtMs)}.\n`);
    if (result.job !== null) output.write(`\n${renderCronJob(result.job)}\n`);
    return;
  }

  if (command.kind === "cancel") {
    let result: CronOperatorCancelOutcome;
    try {
      result = await client.cronCancel(command.jobId, context);
    } catch (error) {
      if (definitive(error)) throw refused(`${error.message.replace(/[.\s]+$/, "")}. Nothing was cancelled.`);
      throw unknownOutcome(command);
    }
    if (result.status === "not_found") throw refused(`no scheduled job with id ${command.jobId}.`);
    if (result.status === "ambiguous") {
      throw refused(`job ${command.jobId} is recorded under more than one chat; refusing to cancel anything.`);
    }
    if (result.status === "forbidden") {
      throw refused(`job ${command.jobId} belongs to another owner; refusing to cancel anything.`);
    }
    if (result.status === "already_terminal") {
      output.write(`Job ${command.jobId} is already finished or cancelled; nothing to cancel.\n\n` +
        `${renderCronJob(result.job)}\n`);
      return;
    }
    const cleanup = result.abortError === null
      ? ""
      : ` The cancellation is recorded, but cleaning up its queued work failed: ${result.abortError}`;
    output.write(`Cancelled ${command.jobId}.\n`);
    const notes = `${withdrawalText(result.withdrawn)}${cleanup}`.trim();
    if (notes !== "") output.write(`${notes}\n`);
    if (result.job !== null) output.write(`\n${renderCronJob(result.job)}\n`);
    return;
  }

  const origin = command.origin;
  let result: CronOperatorCreateOutcome;
  try {
    result = await client.cronCreate(origin, command.request, context);
  } catch (error) {
    if (definitive(error)) throw refused(`${error.message.replace(/[.\s]+$/, "")}. Nothing was scheduled.`);
    throw unknownOutcome(command);
  }
  if (result.status === "unknown_origin") {
    throw refused(`"${origin}" is not a mapped chat; nothing was scheduled. Run \`pedellus cron list\` to see the mapped chats.`);
  }
  if (!result.deduplicated) {
    output.write(result.job === null
      ? `Scheduled ${result.jobId}; next run ${iso(result.nextAtMs)}.\n`
      : `Scheduled on ${result.job.origin}.\n\n${renderCronJob(result.job)}\n`);
    return;
  }
  if (result.job !== null && result.job.status === "cancelled") {
    output.write(
      `Request key ${command.request.idempotencyKey} already created ${result.jobId}, which is cancelled; ` +
      `nothing was scheduled and it will not be re-armed.\n\n${renderCronJob(result.job)}\n`,
    );
    return;
  }
  output.write(result.job === null
    ? `Already created as ${result.jobId} by the same request key; this retry changed nothing.\n`
    : `Already created as ${result.jobId} by the same request key; this retry changed nothing.\n\n` +
      `${renderCronJob(result.job)}\n`);
}

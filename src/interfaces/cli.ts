#!/usr/bin/env node
import { defaultConfigPath, loadConfig } from "../config/index.js";
import { PROVIDER_ID_PATTERN } from "../types/config.js";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { stdin, stderr, stdout } from "node:process";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AuthType } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, withAbortSignal, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import { runLogin, runLogout } from "../models/auth/cli.js";
import { InitError, runInit } from "../config/init/index.js";
import {
  CronCommandError,
  CronUsageError,
  parseCronInvocation,
  runCronCommand,
  type CronInvocation,
} from "../automation/cron/operator-cli.js";
import { CliUsageError, parseCliFlags, type CliFlagSpec, type CliFlags } from "../shared/cli-flags.js";


import {
  EventCommandError,
  EventUsageError,
  formatEventEmitReceipt,
  parseEventInvocation,
  type EventInvocation,
} from "../automation/events/event-cli.js";
import { EVENT_LIMITS } from "../automation/events/events.js";
import { SQL_QUERY_LIMITS, type StoreSqlResult } from "../history/sql-query.js";
import {
  AppCommandError,
  AppUsageError,
  parseAppInvocation,
  runAppCommand,
  runAppPushKeys,
  type AppInvocation,
} from "../channels/app/runtime/app-operator-cli.js";
import { resolvePushOptions } from "../channels/app/app-push.js";
import { runModelsCommand, type ModelsInvocation } from "../models/model-catalog-cli.js";
import { runDoctor } from "./doctor/index.js";
import { workspaceContextGatewayOptions } from "../context/workspace-host.js";
import { COMMANDS, commandUsage, findCommandHelp, renderCommandHelp, renderOverview, renderUsage } from "../shared/help/cli.js";
import { SAFE_COMMAND_NAME } from "../shared/help/commands.js";
import { connectLocalGateway, LocalRemoteError, type LocalOperatorClient, type LocalSessionClient } from "./local/client.js";
import { renderQuestionText, type AskQuestionView } from "../shared/questions/index.js";
import { gatewaySocketPath, probeSocket, serveLocalGateway } from "./local/server.js";
import { runAcpAdapter } from "./local/acp-adapter.js";
import { CONVERSATION_NAME_PATTERN, LocalGatewayError } from "./local/protocol.js";
import { createMediaStore } from "../media/attachments.js";
import { LOCAL_ATTACHMENT_DIRECTORY } from "../media/local.js";
import { cancelPreparedContextBlock, listPreparedContextBlocks, PreparedContextRecoveryError } from "../shared/recovery/index.js";
import { createRestartCoordinator, replaceProcess, restartPlan, restartSupported, RESTART_FAILURE_DIAGNOSTIC } from "../automation/restart.js";
import { runTerminalConversation } from "./terminal/index.js";
import { ownerDisplay } from "./terminal/display.js";
import { openGateway } from "../gateway/index.js";
import { disarmInvalidSleepingCronTimers } from "../automation/cron/cron.js";
import { prepareDataDirectory, validateDataDirectoryReadOnly } from "../shared/storage/store.js";
import { StartupDiagnosticError, startupDiagnostic } from "../shared/diagnostics/startup-diagnostics.js";
import { reportFailure, type FailureStage } from "../shared/diagnostics/failure-diagnostics.js";
import { journalEvent, observeOperation } from "../shared/diagnostics/observability.js";

/** Every synopsis, the fixed default configuration note and the help hint; never supplied arguments. */
const USAGE = renderUsage();

/** The subcommands this process accepts, excluding the historical bare `--config` attach. */
const SUBCOMMANDS = new Set(COMMANDS.map((command) => command.name));

/**
 * Where a launch reads its configuration. `default` resolves the owner's fixed
 * primary file at call time; `path` preserves the explicit `--config` argument
 * and its existing relative-path base exactly.
 */
type ConfigSource =
  | { readonly kind: "default" }
  | { readonly kind: "path"; readonly path: string };

const DEFAULT_CONFIG: ConfigSource = Object.freeze({ kind: "default" });

function configSource(path: string | undefined): ConfigSource {
  return path === undefined ? DEFAULT_CONFIG : { kind: "path", path };
}

/** Read one command's arguments; every mistake is the fixed usage block, never the arguments. */
function parseFlags(args: readonly string[], spec: CliFlagSpec): CliFlags {
  return parseCliFlags(args, { ...spec, onUsageError: () => new UsageError() });
}

type LoadedConfig = Awaited<ReturnType<typeof loadConfig>>;

type RecoveryInvocation =
  | { readonly kind: "list"; readonly config: ConfigSource }
  | { readonly kind: "cancel"; readonly config: ConfigSource; readonly taskId: number; readonly fingerprint: string };

type AuthInvocation =
  | {
      readonly kind: "login";
      readonly config: ConfigSource;
      readonly provider?: string;
      readonly auth?: AuthType;
    }
  | { readonly kind: "logout"; readonly config: ConfigSource; readonly provider?: string };

interface InitInvocation {
  readonly configPath?: string;
  readonly skipInterview: boolean;
}

type LaunchInvocation =
  | { readonly kind: "gateway"; readonly config: ConfigSource }
  | { readonly kind: "acp"; readonly config: ConfigSource }
  | {
      readonly kind: "agent";
      readonly config: ConfigSource;
      readonly conversation?: string;
      readonly message?: string;
      readonly reset?: boolean;
    };

/** A usage mistake; the CLI prints the fixed usage block, never the supplied arguments. */
class UsageError extends CliUsageError {
  override name = "UsageError";
}

/** An unrecognized first argument; the token is echoed only when it is a safe command name. */
class UnknownCommandError extends Error {
  override name = "UnknownCommandError";
  constructor(readonly token: string) {
    super("unknown command");
  }
}

function isHelpFlag(argument: string | undefined): boolean {
  return argument === "--help" || argument === "-h";
}

/**
 * A help request anywhere before dispatch. `--help`/`-h` names the page of the leading subcommand;
 * `help [topic]` names it explicitly. Nothing here reads configuration or runtime state, so a help
 * page prints and exits 0 in a checkout with no setup.
 */
function helpTopic(args: readonly string[]): { readonly topic?: string } | undefined {
  const [first, second] = args;
  if (first === "help") {
    if (args.length === 1) return {};
    if (args.length === 2 && second !== undefined && !isHelpFlag(second)) return { topic: second };
    if (args.some(isHelpFlag)) return {};
    throw new UsageError();
  }
  if (!args.some(isHelpFlag)) return undefined;
  return first !== undefined && SUBCOMMANDS.has(first) ? { topic: first } : {};
}

function writeHelp(topic: string | undefined): void {
  if (topic === undefined) {
    stdout.write(`${renderOverview()}\n`);
    return;
  }
  const command = findCommandHelp(topic);
  if (command === undefined) throw new UnknownCommandError(topic);
  stdout.write(`${renderCommandHelp(command)}\n`);
}

function configPath(args: readonly string[], start: number): ConfigSource {
  if (args.length !== start + 2 || args[start] !== "--config" || !args[start + 1]) throw new UsageError();
  return { kind: "path", path: args[start + 1]! };
}

/**
 * `pedellus --config <path>` remains the historical terminal launch. It now attaches
 * to the running gateway instead of opening a second runtime; no gateway is started
 * implicitly. A subcommand without `--config` uses the fixed primary default; the
 * bare historical form still requires an explicit path.
 */
function launchInvocation(args: readonly string[]): LaunchInvocation {
  if (args[0] === "gateway") {
    return { kind: "gateway", config: args.length === 1 ? DEFAULT_CONFIG : configPath(args, 1) };
  }
  if (args[0] === "acp") {
    return { kind: "acp", config: args.length === 1 ? DEFAULT_CONFIG : configPath(args, 1) };
  }
  if (args[0] === "agent") return agentInvocation(args.slice(1));
  return { kind: "agent", config: configPath(args, 0) };
}

function agentInvocation(args: readonly string[]): LaunchInvocation {
  let config: ConfigSource | undefined;
  let conversation: string | undefined;
  let message: string | undefined;
  let reset = false;
  for (let index = 0; index < args.length;) {
    const argument = args[index];
    if (argument === "--config" && config === undefined && args[index + 1]) {
      config = { kind: "path", path: args[index + 1]! };
      index += 2;
    } else if (argument === "--conversation" && conversation === undefined && args[index + 1] &&
        CONVERSATION_NAME_PATTERN.test(args[index + 1]!)) {
      conversation = args[index + 1];
      index += 2;
    } else if ((argument === "-m" || argument === "--message") && message === undefined &&
        args[index + 1] !== undefined && args[index + 1]!.trim() !== "") {
      message = args[index + 1];
      index += 2;
    } else if (argument === "--reset" && !reset) {
      reset = true;
      index += 1;
    } else {
      throw new UsageError();
    }
  }
  if (reset && message === undefined) throw new UsageError();
  return {
    kind: "agent",
    config: config ?? DEFAULT_CONFIG,
    ...(conversation === undefined ? {} : { conversation }),
    ...(message === undefined ? {} : { message }),
    ...(reset ? { reset: true } : {}),
  };
}

/** `app` reads its configuration like every other process command and attaches to the gateway. */
function appInvocation(args: readonly string[]): { readonly invocation: AppInvocation; readonly config: ConfigSource } | undefined {
  if (args[0] !== "app") return undefined;
  const invocation = parseAppInvocation(args.slice(1));
  return { invocation, config: configSource(invocation.configPath) };
}

/** `cron` reads its configuration like every other process command and attaches to the gateway. */
function cronInvocation(args: readonly string[]): { readonly invocation: CronInvocation; readonly config: ConfigSource } | undefined {
  if (args[0] !== "cron") return undefined;
  const invocation = parseCronInvocation(args.slice(1));
  return { invocation, config: configSource(invocation.configPath) };
}

interface DbInvocation {
  readonly config: ConfigSource;
  readonly sql: string;
  readonly limit?: number;
  readonly json: boolean;
}

class DbUsageError extends Error {}
class DbCommandError extends Error {}

function dbInvocation(args: readonly string[]): DbInvocation | undefined {
  if (args[0] !== "db") return undefined;
  const sub = args[1];
  if (sub !== "describe" && sub !== "query") throw new DbUsageError(commandUsage("db"));
  const { flags, booleans, positional } = parseCliFlags(args.slice(2), {
    onUsageError: () => new DbUsageError(commandUsage("db")),
    valueFlags: sub === "query" ? ["--config", "--limit"] : ["--config"],
    booleanFlags: ["--json"],
    allowPositional: sub === "query",
    allowEmptyValue: false,
  });
  const config = configSource(flags.get("--config"));
  const json = booleans.has("--json");
  if (sub === "describe") {
    return { config, sql: "DESCRIBE", json };
  }
  if (positional.length !== 1 || positional[0]!.trim() === "") {
    throw new DbUsageError(commandUsage("db"));
  }
  const rawLimit = flags.get("--limit");
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    const parsed = Number(rawLimit);
    if (!/^[1-9][0-9]*$/.test(rawLimit) || !Number.isSafeInteger(parsed) || parsed > SQL_QUERY_LIMITS.maxRows) {
      throw new DbUsageError(`--limit must be an integer between 1 and ${SQL_QUERY_LIMITS.maxRows}.\n${commandUsage("db")}`);
    }
    limit = parsed;
  }
  return { config, sql: positional[0]!, ...(limit === undefined ? {} : { limit }), json };
}

function renderStoreSqlResult(result: StoreSqlResult, json: boolean): string {
  if (json) return JSON.stringify(result, null, 2);
  if (result.mode === "describe") {
    const tables = result.tables ?? [];
    if (tables.length === 0) return "No tables found.";
    return tables.map((t) => `${t.name}: ${t.columns.join(", ")}`).join("\n");
  }
  const rows = result.rows ?? [];
  const header = `${result.rowCount ?? rows.length} row(s)${result.truncated ? " (truncated)" : ""}`;
  if (rows.length === 0) return header;
  return [header, ...rows.map((row) => JSON.stringify(row))].join("\n");
}

function runDb(invocation: DbInvocation, config: LoadedConfig): Promise<void> {
  return withOperatorClient(config, async (client, context) => {
    let result: StoreSqlResult;
    try {
      result = await client.dbQuery(invocation.sql, invocation.limit, context);
    } catch (error) {
      if (error instanceof LocalRemoteError && (error.code === "invalid" || error.code === "unavailable")) {
        throw new DbCommandError(error.message);
      }
      throw new DbCommandError("the gateway did not answer; nothing was read.");
    }
    stdout.write(`${renderStoreSqlResult(result, invocation.json)}\n`);
  });
}

/** `event` reads its configuration like every other process command and attaches to the gateway. */
function eventInvocation(
  args: readonly string[],
): { readonly invocation: EventInvocation; readonly config: ConfigSource } | undefined {
  if (args[0] !== "event") return undefined;
  const invocation = parseEventInvocation(args.slice(1));
  return { invocation, config: configSource(invocation.configPath) };
}

function recoveryInvocation(args: readonly string[]): RecoveryInvocation | undefined {
  if (args[0] !== "recovery") return undefined;
  const { flags } = parseCliFlags(args.slice(1), {
    onUsageError: () => new PreparedContextRecoveryError(commandUsage("recovery")),
    valueFlags: ["--config", "--cancel", "--fingerprint"],
    allowPositional: false,
    allowEmptyValue: false,
  });
  const config = configSource(flags.get("--config"));
  const cancel = flags.get("--cancel");
  const fingerprint = flags.get("--fingerprint");
  if (cancel === undefined && fingerprint === undefined) return { kind: "list", config };
  if (cancel === undefined || fingerprint === undefined) throw new PreparedContextRecoveryError(commandUsage("recovery"));
  const taskId = Number(cancel);
  if (!/^[1-9][0-9]*$/.test(cancel) || !Number.isSafeInteger(taskId) || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw new PreparedContextRecoveryError(commandUsage("recovery"));
  }
  return { kind: "cancel", config, taskId, fingerprint };
}

/** `--auth` is one of the two terminal login types; anything else is a usage mistake. */
function authType(raw: string | undefined): AuthType | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "api_key" && raw !== "oauth") throw new UsageError();
  return raw;
}

function authInvocation(args: readonly string[]): AuthInvocation | undefined {
  const kind = args[0];
  if (kind !== "login" && kind !== "logout") return undefined;
  const { flags, positional } = parseFlags(args.slice(1), {
    valueFlags: kind === "login" ? ["--config", "--auth"] : ["--config"],
    allowEmptyValue: false,
  });
  const provider = positional[0];
  if (positional.length > 1 || (provider !== undefined && !PROVIDER_ID_PATTERN.test(provider))) {
    throw new UsageError();
  }
  const auth = authType(flags.get("--auth"));
  const config = configSource(flags.get("--config"));
  return kind === "login"
    ? {
        kind,
        config,
        ...(provider === undefined ? {} : { provider }),
        ...(auth === undefined ? {} : { auth }),
      }
    : { kind, config, ...(provider === undefined ? {} : { provider }) };
}

function initInvocation(args: readonly string[]): InitInvocation | undefined {
  if (args[0] !== "init") return undefined;
  const { flags, booleans } = parseFlags(args.slice(1), {
    valueFlags: ["--config"],
    booleanFlags: ["--skip-interview"],
    allowPositional: false,
    allowEmptyValue: false,
    // The only value flag never swallows the interview flag that follows it.
    validateValue: (flag, value) => flag !== "--config" || value !== "--skip-interview",
  });
  const configPath = flags.get("--config");
  return { ...(configPath === undefined ? {} : { configPath }), skipInterview: booleans.has("--skip-interview") };
}

function modelsInvocation(args: readonly string[]): { readonly invocation: ModelsInvocation; readonly config: ConfigSource } | undefined {
  if (args[0] !== "models") return undefined;
  const action = args[1];
  if (action !== "refresh" && action !== "list") throw new UsageError();
  const { flags, positional } = parseFlags(args.slice(2), {
    valueFlags: ["--config"],
    allowEmptyValue: false,
  });
  if (positional.length > 64 || !positional.every((provider) => PROVIDER_ID_PATTERN.test(provider))) {
    throw new UsageError();
  }
  return { invocation: { action, providers: positional }, config: configSource(flags.get("--config")) };
}

/**
 * Load the selected configuration. A missing default file gets its own fixed
 * diagnostic; an explicit path keeps the existing unreadable/invalid text and
 * relative-path semantics. No discovery, merge or file creation happens here.
 */
async function readConfig(source: ConfigSource): Promise<LoadedConfig> {
  if (source.kind === "path") return loadConfig(source.path);
  try {
    return await loadConfig(defaultConfigPath());
  } catch (cause) {
    if (cause instanceof StartupDiagnosticError && cause.code === "configFile" && missingFile(cause.cause)) {
      throw new StartupDiagnosticError("defaultConfigFile", { cause });
    }
    throw cause;
  }
}

/**
 * `models list` needs no setup: with no `--config` and no default file it lists the bundled
 * catalog. An explicit path, an unreadable or invalid default file, and `refresh` still fail closed.
 */
async function readModelsConfig(
  invocation: ModelsInvocation,
  source: ConfigSource,
): Promise<LoadedConfig | undefined> {
  if (invocation.action !== "list" || source.kind !== "default") return readConfig(source);
  try {
    return await readConfig(source);
  } catch (cause) {
    if (cause instanceof StartupDiagnosticError && cause.code === "defaultConfigFile") return undefined;
    throw cause;
  }
}

function missingFile(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && (cause as NodeJS.ErrnoException).code === "ENOENT";
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const help = helpTopic(args);
  if (help !== undefined) {
    writeHelp(help.topic);
    return;
  }
  const leading = args[0];
  if (leading !== undefined && leading !== "--config" && !SUBCOMMANDS.has(leading)) {
    throw new UnknownCommandError(leading);
  }
  const recovery = recoveryInvocation(args);
  if (recovery !== undefined) {
    await runRecovery(recovery, await readConfig(recovery.config));
    return;
  }
  const cron = cronInvocation(args);
  if (cron !== undefined) {
    await runCron(cron.invocation, await readConfig(cron.config));
    return;
  }
  const event = eventInvocation(args);
  if (event !== undefined) {
    await runEvent(event.invocation, await readConfig(event.config));
    return;
  }
  const db = dbInvocation(args);
  if (db !== undefined) {
    await runDb(db, await readConfig(db.config));
    return;
  }
  const app = appInvocation(args);
  if (app !== undefined) {
    // Key generation is local and writes nothing: no gateway, config or environment is read.
    if (app.invocation.command.kind === "push-keys") {
      await runAppPushKeys(stdout);
      return;
    }
    await runAppOperator(app.invocation, await readConfig(app.config));
    return;
  }
  const models = modelsInvocation(args);
  if (models !== undefined) {
    await runModels(models.invocation, await readModelsConfig(models.invocation, models.config));
    return;
  }
  if (leading === "doctor") {
    // Read-only and self-reporting: every check prints its own safe line, including config failures.
    const config: ConfigSource = args.length === 1 ? DEFAULT_CONFIG : configPath(args, 1);
    const result = await runDoctor({ output: stdout, ...(config.kind === "path" ? { configPath: config.path } : {}) });
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const auth = authInvocation(args);
  if (auth !== undefined) {
    await runAuthCommand(auth, await readConfig(auth.config));
    return;
  }
  const init = initInvocation(args);
  if (init !== undefined) {
    await runInitCommand(init);
    return;
  }
  const invocation = launchInvocation(args);
  const config = await readConfig(invocation.config);
  if (invocation.kind === "gateway") {
    await runGateway(config);
  } else if (invocation.kind === "acp") {
    await runAcp(config);
  } else {
    await runAgent(config, invocation.conversation, {
      ...(invocation.message === undefined ? {} : { message: invocation.message }),
      ...(invocation.reset ? { reset: true } : {}),
    });
  }
}

/**
 * Run `shutdown` on the first SIGINT or SIGTERM until the returned release runs. Callers release at
 * the exact point their teardown starts, so a later signal keeps Node's default behavior.
 */
function onShutdownSignals(shutdown: () => void): () => void {
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };
}

/** Guided first-run setup. It never opens the gateway; it writes only a configuration that does not exist yet. */
async function runInitCommand(invocation: InitInvocation): Promise<void> {
  const stop = new AbortController();
  const shutdown = () => stop.abort(new Error("init cancelled"));
  const releaseSignals = onShutdownSignals(shutdown);
  try {
    // Resolved inside the boundary so a missing HOME keeps its fixed diagnostic.
    const configPath = invocation.configPath ?? defaultConfigPath();
    const result = await runInit({
      configPath,
      skipInterview: invocation.skipInterview,
      input: stdin,
      output: stdout,
      signal: stop.signal,
    });
    if (result.outcome === "aborted") process.exitCode = 1;
  } catch (error) {
    // Init and login failures keep their fixed text; anything else may embed paths or provider payloads.
    if (error instanceof StartupDiagnosticError || error instanceof InitError || error instanceof UsageError) throw error;
    throw new StartupDiagnosticError(stop.signal.aborted ? "initCanceled" : "initFailed", { cause: error });
  } finally {
    releaseSignals();
  }
}

/** Explicit terminal authentication. It never opens the gateway or starts a model turn. */
async function runAuthCommand(
  invocation: AuthInvocation,
  config: LoadedConfig,
): Promise<void> {
  const stop = new AbortController();
  const shutdown = () => stop.abort(new Error("login cancelled"));
  const releaseSignals = onShutdownSignals(shutdown);
  try {
    if (invocation.kind === "login") {
      await runLogin(config, {
        ...(invocation.provider === undefined ? {} : { provider: invocation.provider }),
        ...(invocation.auth === undefined ? {} : { auth: invocation.auth }),
      }, { input: stdin, output: stdout, signal: stop.signal });
    } else {
      await runLogout(config, invocation.provider, { input: stdin, output: stdout, signal: stop.signal });
    }
  } catch (error) {
    // Known selection/configuration failures keep their fixed specific text. Anything else
    // is suppressed behind one safe authentication diagnostic: provider and store errors may
    // embed credentials, URLs or paths.
    if (error instanceof StartupDiagnosticError || error instanceof UsageError) throw error;
    throw new StartupDiagnosticError(stop.signal.aborted ? "authCanceled" : "authFailed", { cause: error });
  } finally {
    releaseSignals();
  }
}

/** Explicit terminal catalog command. It never opens the gateway, reads credentials or edits config. */
async function runModels(
  invocation: ModelsInvocation,
  config: LoadedConfig | undefined,
): Promise<void> {
  const stop = new AbortController();
  const shutdown = () => stop.abort(new Error("models command cancelled"));
  const releaseSignals = onShutdownSignals(shutdown);
  try {
    let result;
    try {
      result = await runModelsCommand(config, invocation, { output: stdout, signal: stop.signal });
    } catch (cause) {
      if (cause instanceof StartupDiagnosticError) throw cause;
      throw new StartupDiagnosticError(stop.signal.aborted ? "unexpected" : "workspace", { cause });
    }
    if (!result.ok) process.exitCode = 1;
  } finally {
    releaseSignals();
  }
}

async function runRecovery(recovery: RecoveryInvocation, config: LoadedConfig): Promise<void> {
  const stop = new AbortController();
  const context = withAbortSignal(stop.signal, BACKGROUND_CONTEXT);
  const shutdown = () => stop.abort();
  const releaseSignals = onShutdownSignals(shutdown);
  try {
    if (recovery.kind === "list") {
      const blocked = await listPreparedContextBlocks(config, context);
      stdout.write(`${JSON.stringify({ blocked })}\n`);
      return;
    }
    const result = await cancelPreparedContextBlock(config, {
      taskId: recovery.taskId,
      fingerprint: recovery.fingerprint,
    }, context);
    stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    releaseSignals();
  }
}

/**
 * One operator-only connection to the running gateway, closed afterwards. No chat is attached and
 * nothing runs in this process: the gateway owns every runtime decision.
 */
async function withOperatorClient(
  config: LoadedConfig,
  run: (client: LocalOperatorClient, context: Context) => Promise<void>,
): Promise<void> {
  const stop = new AbortController();
  const context = withAbortSignal(stop.signal, BACKGROUND_CONTEXT);
  const releaseSignals = onShutdownSignals(() => stop.abort());
  let client: LocalOperatorClient | undefined;
  try {
    client = await connectLocalGateway({ socketPath: await localSocketPath(config), operatorOnly: true, context });
    await run(client, context);
  } finally {
    releaseSignals();
    await client?.close();
  }
}

/** Owner scheduling controls: store-wide reads and exact-ID create/cancel over the operator socket. */
function runCron(invocation: CronInvocation, config: LoadedConfig): Promise<void> {
  return withOperatorClient(config, (client, context) =>
    runCronCommand({ client, command: invocation.command, output: stdout, context }));
}

/**
 * One bounded local push event. This process parses flags and reads its own payload; every
 * authority question — which mapped chats exist, which triggers are armed, whether a match admits a
 * run — stays with the gateway, and no chat is attached here.
 */
function runEvent(invocation: EventInvocation, config: LoadedConfig): Promise<void> {
  return withOperatorClient(config, async (client, context) => {
    const command = invocation.command;
    const event = command.payloadFromStdin
      ? { ...command.event, payload: await readBoundedStdin(stdin, EVENT_LIMITS.maxPayloadChars + 4_096, context.abortSignal) }
      : command.event;
    let result;
    try {
      result = await client.eventEmit(event, context);
    } catch (error) {
      // A refusal reached no admission commit, so its fixed host text is the whole answer. A lost
      // response is reported as an unknown outcome instead of a made-up receipt.
      if (error instanceof LocalRemoteError && (error.code === "invalid" || error.code === "unavailable")) {
        throw new EventCommandError(error.message);
      }
      throw new EventCommandError(
        "the gateway did not answer, so the outcome is unknown: the event may have been recorded. " +
        "Re-run the identical emit with the same --key; an identical retry deduplicates.",
      );
    }
    stdout.write(`${formatEventEmitReceipt(result)}\n`);
  });
}

/**
 * Read one bounded stdin payload for `--payload-stdin`. Leading whitespace is dropped before
 * counting so an indented pipe cannot starve the body, and reading stops once the remaining text
 * exceeds `maxChars` (backing off a trailing lone high surrogate so the event parser can truncate
 * cleanly). Honours `signal` so SIGINT exits promptly on an idle pipe.
 */
async function readBoundedStdin(
  stream: NodeJS.ReadableStream,
  maxChars: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new EventCommandError("event emit was interrupted.");
  const decoder = new StringDecoder("utf8");
  let text = "";
  let started = false;
  return new Promise<string>((resolve, reject) => {
    const finish = (value: string): void => {
      cleanup();
      let out = value;
      if (out.length > maxChars) {
        let end = maxChars;
        const code = out.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
        out = out.slice(0, end);
      }
      resolve(out);
    };
    const onData = (chunk: Buffer | string): void => {
      let piece = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (!started) {
        piece = piece.trimStart();
        if (piece === "") return;
        started = true;
      }
      text += piece;
      if (text.length >= maxChars) finish(text);
    };
    const onEnd = (): void => {
      let tail = decoder.end();
      if (!started) tail = tail.trimStart();
      finish(text + tail);
    };
    const onError = (): void => {
      cleanup();
      reject(new EventCommandError("could not read event payload from stdin."));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new EventCommandError("event emit was interrupted."));
    };
    const cleanup = (): void => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.pause();
      signal?.removeEventListener("abort", onAbort);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Owner app-channel controls. The running app adapter owns every decision (label uniqueness, device
 * limits, revocation); this process only parses flags and renders the bounded answer.
 */
function runAppOperator(invocation: AppInvocation, config: LoadedConfig): Promise<void> {
  return withOperatorClient(config, (client, context) =>
    runAppCommand({ client, command: invocation.command, output: stdout, context }));
}

/**
 * The gateway is the sole Durable/storage/runtime owner. It serves the local CLI
 * endpoint and, when configured, Telegram, until SIGINT/SIGTERM.
 */
async function runGateway(config: LoadedConfig): Promise<void> {
  const stop = new AbortController();
  const context = withAbortSignal(stop.signal, BACKGROUND_CONTEXT);
  const shutdown = () => stop.abort();
  const releaseSignals = onShutdownSignals(shutdown);
  let gateway: Awaited<ReturnType<typeof openGateway>> | undefined;
  let server: Awaited<ReturnType<typeof serveLocalGateway>> | undefined;
  /** Every channel that started, so a setup failure and a running failure take the same teardown. */
  let channels: ChannelSupervisor | undefined;
  let stage: FailureStage = "gateway.open";
  let failure: { error: unknown } | undefined;
  /** The one host gate for both owner `/restart` surfaces: it refuses while live work would be interrupted. */
  const restart = createRestartCoordinator({
    activeWork: async (ctx) => {
      if (gateway === undefined) throw new Error("gateway is not open");
      return gateway.activeWork(ctx);
    },
    context: withoutAbortSignal(context),
    teardown: shutdown,
  });
  try {
    // The gateway is the store owner: it may create the private data directory before binding.
    const socketPath = await gatewayOwnerSocketPath(config);
    journalEvent("gateway.starting");
    gateway = await observeOperation("gateway.open", {},
      () => openAndRecoverBeforeServing(
        () => openGateway(config, context, {
          ...workspaceContextGatewayOptions(config),
          // The candidate loader is host-owned and fixed to the file this gateway opened from. No
          // model, chat message or tool can name a path for a reload.
          ...(config.configFile === undefined ? {} : { reloadConfig: () => loadConfig(config.configFile!) }),
        }),
        stop.signal,
        context,
      ));
    stage = "gateway.local";
    // The gateway owns local attachments too: the CLI only names an operator path. CLI
    // originals live in a code-owned child of the validated operator media root, so a
    // CLI locator never shares names with a Telegram original and a long-but-valid
    // operator directory is not re-checked against its own length cap. No bytes enter
    // the model as native image content and no vision or transcription call is made here.
    const attachments = config.media === undefined
      ? undefined
      : {
          store: createMediaStore({
            workspace: config.workspace,
            directory: config.media.directory,
            childDirectory: LOCAL_ATTACHMENT_DIRECTORY,
          }),
        };
    const acpAttachments = config.media === undefined
      ? undefined
      : {
          store: createMediaStore({
            workspace: config.workspace,
            directory: config.media.directory,
            childDirectory: "acp",
          }),
        };
    server = await serveLocalGateway({
      socketPath,
      gateway,
      context,
      tools: config.toolAllowlist ?? [],
      contextRefresh: config.workspaceContext !== undefined,
      presets: config.modelPreset !== undefined,
      followUpMode: config.followUpMode ?? "followUp",
      restart: {
        supported: restartSupported(),
        request: (acknowledge) => restart.request(acknowledge),
        cancel: () => restart.cancel(),
        onDeferredEnd: (listener) => restart.onDeferredEnd(listener),
      },
      ...(attachments === undefined ? {} : { attachments }),
      ...(acpAttachments === undefined ? {} : { acpAttachments }),
    });
    // Every configured channel starts concurrently and none waits for another to end. The supervisor
    // records each started channel, so both a later channel's setup failure and a running failure
    // abort the shared context and wait for every started channel before the gateway closes.
    channels = superviseChannels(shutdown);
    // The host owns the process: a restart stops every surface through the same graceful shutdown,
    // and the replacement happens here after the teardown below.
    const restartHost = {
      supported: restartSupported(),
      request: (acknowledge?: Parameters<typeof restart.request>[0]) => restart.request(acknowledge),
      cancel: () => restart.cancel(),
      onDeferredEnd: (listener: Parameters<typeof restart.onDeferredEnd>[0]) => restart.onDeferredEnd(listener),
    };
    if (config.telegram) {
      // A channel's own startup failure keeps its specific stage in the journal diagnostic.
      stage = "gateway.telegram";
      const token = Object.hasOwn(process.env, config.telegram.tokenEnv)
        ? process.env[config.telegram.tokenEnv]
        : undefined;
      if (typeof token !== "string" || token.trim() === "") throw new StartupDiagnosticError("telegramToken");
      const { runTelegram } = await import("../channels/telegram/telegram.js");
      channels.start("gateway.telegram", runTelegram(gateway, {
        token,
        allowFrom: config.telegram.allowFrom,
        ...(config.telegram.pollTimeoutSeconds === undefined ? {} : { pollTimeoutSeconds: config.telegram.pollTimeoutSeconds }),
        followUpMode: config.followUpMode ?? "followUp",
        ...(config.media === undefined
          ? {}
          : {
              media: {
                workspace: config.workspace,
                directory: config.media.directory,
                ...(config.media.transcription === undefined
                  ? {}
                  : { transcription: config.media.transcription }),
              },
            }),
        restart: restartHost,
      }, context));
    }
    if (config.discord) {
      stage = "gateway.discord";
      const token = Object.hasOwn(process.env, config.discord.tokenEnv)
        ? process.env[config.discord.tokenEnv]
        : undefined;
      if (typeof token !== "string" || token.trim() === "") throw new StartupDiagnosticError("discordToken");
      const [{ runDiscord }, { createDiscordJsTransport }] = await Promise.all([
        import("../channels/discord/discord.js"),
        import("../channels/discord/discord-js.js"),
      ]);
      channels.start("gateway.discord", runDiscord(gateway, createDiscordJsTransport({ token }), {
        allowFrom: config.discord.allowFrom,
        ...(config.discord.dmAllowFrom === undefined ? {} : { dmAllowFrom: config.discord.dmAllowFrom }),
        ...(config.discord.allowChannels === undefined ? {} : { allowChannels: config.discord.allowChannels }),
        ...(config.discord.groupPolicy === undefined ? {} : { groupPolicy: config.discord.groupPolicy }),
        ...(config.discord.streaming === undefined ? {} : { streaming: config.discord.streaming }),
        ...(config.discord.receipts === undefined ? {} : { receipts: config.discord.receipts }),
        followUpMode: config.followUpMode ?? "followUp",
        ...(config.media === undefined
          ? {}
          : { media: { workspace: config.workspace, directory: config.media.directory } }),
        restart: restartHost,
      }, context));
    }
    if (config.app) {
      // A third opt-in channel: the installable web app over a loopback listener. The adapter owns
      // pairing, devices and the durable event log; this host only supplies the explicit config.
      stage = "gateway.app";
      const { runApp } = await import("../channels/app/runtime/app.js");
      // The private key is read once here, from the configured variable, and never stored.
      const push = config.app.push === undefined ? undefined : resolvePushOptions(config.app.push);
      channels.start("gateway.app", runApp(gateway, {
        port: config.app.port,
        staticRoot: config.app.staticRoot,
        autoArchiveDays: config.app.autoArchiveDays ?? 14,
        agentName: config.app.agentName ?? "Pedellus",
        ...(config.app.avatarDir === undefined ? {} : { avatarDir: config.app.avatarDir }),
        ...(push === undefined ? {} : { push }),
        ...(config.app.voice === undefined ? {} : { voice: config.app.voice }),
        followUpMode: config.followUpMode ?? "followUp",
        ...(config.media === undefined
          ? {}
          : {
              media: {
                workspace: config.workspace,
                directory: config.media.directory,
                ...(config.media.transcription === undefined
                  ? {}
                  : { transcription: config.media.transcription }),
              },
            }),
        restart: restartHost,
      }, context));
      if (config.email?.inbound !== undefined && gateway.appInboundEmail !== undefined) {
        const imapPassword = Object.hasOwn(process.env, config.email.inbound.imap.passwordEnv)
          ? process.env[config.email.inbound.imap.passwordEnv]
          : undefined;
        if (typeof imapPassword !== "string" || imapPassword === "") {
          throw new StartupDiagnosticError("emailCredential");
        }
        const activeGateway = gateway;
        const { runEmailInbound } = await import("../channels/email/email-inbound.js");
        channels.start("gateway.email.inbound", runEmailInbound({
          config: config.email.inbound,
          conversationFor: (sessionKey, ctx) => activeGateway.conversationFor(sessionKey, ctx),
          appInboundEmail: activeGateway.appInboundEmail!,
          ...(config.media === undefined
            ? {}
            : { media: { workspace: config.workspace, directory: config.media.directory } }),
        }, context));
      }
    }
    journalEvent("gateway.surfaces.started");
    if (!channels.started()) {
      stage = "gateway.wait";
      await aborted(stop.signal);
    } else {
      // A channel that fails while running reports its own stage from the supervisor.
      const failed = await channels.settle();
      if (failed !== undefined) {
        stage = failed.stage;
        throw failed.error;
      }
    }
  } catch (error) {
    // A failure during setup (for example a missing token for the second channel) must stop the
    // channels that already started and wait for them, so the gateway is never closed under a live
    // adapter. A channel failure wins over the setup failure and keeps its own stage.
    if (channels !== undefined && channels.started()) {
      shutdown();
      const failed = await channels.settle();
      if (failed !== undefined) {
        stage = failed.stage;
        failure = { error: failed.error };
        reportFailure(failed.error, stage);
      } else {
        failure ??= { error };
        reportFailure(error, stage);
      }
    } else {
      failure = { error };
      reportFailure(error, stage);
    }
  } finally {
    journalEvent("gateway.stopping");
    restart.dispose();
    releaseSignals();
    try {
      await server?.close();
    } catch (error) {
      reportFailure(error, "gateway.close.local");
      failure ??= { error };
    } finally {
      try {
        await gateway?.close(withoutAbortSignal(context));
      } catch (error) {
        reportFailure(error, "gateway.close.runtime");
        failure ??= { error };
      }
    }
  }
  journalEvent("gateway.stopped", { isError: failure !== undefined });
  if (failure !== undefined) throw failure.error;
  if (restart.accepted()) replaceGatewayProcess();
}

/**
 * Startup recovery gate between opening the gateway and serving it. The cron sweep disarms legacy
 * timers sleeping on unreachable deadlines (see `disarmInvalidSleepingCronTimers`); any failure of
 * it, and a shutdown requested during open or recovery, rejects with a fixed diagnostic so the
 * caller tears down instead of binding the socket or starting channels. Nothing is swallowed.
 */
export async function openAndRecoverBeforeServing<
  G extends { readonly harness: Parameters<typeof disarmInvalidSleepingCronTimers>[0]; close(context: Context): Promise<void> },
>(
  open: () => Promise<G>,
  signal: AbortSignal,
  context: Context,
): Promise<G> {
  let gateway: G;
  try {
    gateway = await open();
  } catch (cause) {
    if (signal.aborted && !(cause instanceof StartupDiagnosticError)) {
      throw new StartupDiagnosticError("gatewayCanceled", { cause });
    }
    throw cause;
  }
  try {
    await recoverBeforeServing(gateway.harness, signal, context);
  } catch (error) {
    await gateway.close(withoutAbortSignal(context)).catch(() => {});
    throw error;
  }
  return gateway;
}

export async function recoverBeforeServing(
  harness: Parameters<typeof disarmInvalidSleepingCronTimers>[0],
  signal: AbortSignal,
  context: Context,
): Promise<void> {
  try {
    await disarmInvalidSleepingCronTimers(harness, context);
  } catch (cause) {
    throw new StartupDiagnosticError(signal.aborted ? "gatewayCanceled" : "cronRecovery", { cause });
  }
  if (signal.aborted) throw new StartupDiagnosticError("gatewayCanceled");
}

/**
 * Channels started by this gateway, in start order, with the first running failure and its own stage.
 *
 * Every channel is created before any is awaited, so one channel can never delay another's start.
 * A failure asks the host to shut the shared context down first; `settle` then waits for every
 * started channel to finish its own cleanup. The same object is what lets a later channel's *setup*
 * failure stop and await the channels that already started.
 */
export interface ChannelSupervisor {
  /** Register one already-started channel; its failure requests the shared shutdown. */
  start(stage: FailureStage, run: Promise<void>): void;
  /** Whether any channel started. */
  started(): boolean;
  /** Abort nothing, wait for every started channel, and report the first running failure. */
  settle(): Promise<{ readonly stage: FailureStage; readonly error: unknown } | undefined>;
}

export function superviseChannels(shutdown: () => void): ChannelSupervisor {
  const runs: Promise<void>[] = [];
  let failure: { readonly stage: FailureStage; readonly error: unknown } | undefined;
  return {
    start(stage, run) {
      runs.push(run.catch((error: unknown) => {
        failure ??= { stage, error };
        shutdown();
        // The failure is retained above and returned by settle(). Do not
        // rethrow into a promise that setup has not started awaiting yet.
      }));
    },
    started() {
      return runs.length > 0;
    },
    async settle() {
      await Promise.allSettled(runs);
      return failure;
    },
  };
}

/**
 * Replace this gateway process with the same Node executable, argv and environment, so the new
 * process loads current code and re-reads the same explicit configuration. A platform that cannot
 * replace the process image leaves a fixed diagnostic and a non-zero exit: the gateway is stopped,
 * never quietly still running under a false success claim.
 */
function replaceGatewayProcess(): void {
  try {
    replaceProcess(restartPlan());
  } catch (error) {
    reportFailure(error, "gateway.restart");
    process.stderr.write(`${RESTART_FAILURE_DIAGNOSTIC}\n`);
    process.exitCode = 1;
  }
}

async function runAcp(config: LoadedConfig): Promise<void> {
  if (config.acp?.enabled !== true) {
    stderr.write("pedellus acp: ACP is disabled in configuration; set `acp.enabled: true` to enable it.\n");
    process.exitCode = 1;
    return;
  }
  const socketPath = await localSocketPath(config);
  const state = await probeSocket(socketPath);
  if (state === "closed") {
    throw new LocalGatewayError("unavailable", "no running gateway answers on the configured local endpoint");
  }
  const stop = new AbortController();
  const context = withAbortSignal(stop.signal, BACKGROUND_CONTEXT);
  const releaseSignals = onShutdownSignals(() => stop.abort());
  try {
    await runAcpAdapter({
      socketPath,
      input: stdin,
      output: stdout,
      errorOutput: stderr,
      clientMcpEnabled: config.acp.clientMcp?.enabled === true,
      context,
    });
  } finally {
    releaseSignals();
  }
}

/**
 * A CLI is a conversation surface over the running gateway. Disconnecting closes
 * only this attachment and its local watchers; durably admitted turns keep running
 * and the same `cli` conversation is resumed on the next attach.
 */
async function runAgent(
  config: LoadedConfig,
  conversation: string | undefined,
  oneOff?: { readonly message?: string; readonly reset?: boolean },
): Promise<void> {
  const stop = new AbortController();
  const context = withAbortSignal(stop.signal, BACKGROUND_CONTEXT);
  let input: ReturnType<typeof createInterface> | undefined;
  let inputClosed = false;
  const shutdown = () => {
    stop.abort();
    input?.close();
  };
  const releaseSignals = onShutdownSignals(shutdown);
  let client: LocalSessionClient | undefined;
  try {
    const socketPath = await localSocketPath(config);
    client = await connectLocalGateway({
      socketPath,
      ...(conversation === undefined ? {} : { conversation }),
      context,
    });
    // Direct owner delivery from a live MCP login. This is not a transcript entry and not a
    // durable channel record; the URL exists only on this attached terminal.
    client.onMcpAuthorization = (authorization) => {
      stdout.write([
        "",
        "MCP OAuth authorization URL (owner only):",
        authorization.url,
        `Valid until ${new Date(authorization.expiresAtMs).toISOString()}. Open it as the owner, or paste the ` +
          "callback URL back into this terminal.",
        "",
      ].join("\n"));
    };
    client.onMcpNotice = (text) => { stdout.write(`\n${text}\n`); };
    client.onRestartNotice = (text) => { stdout.write(`\n${text}\n`); };
    // A model question is delivered here while this terminal is attached. The owner answers with an
    // ordinary next message; no button protocol or second prompt exists in a text terminal.
    const printQuestion = (question: AskQuestionView): void => {
      stdout.write(`\n${renderQuestionText(question, "cli", Date.now())}\n`);
    };
    client.onAskQuestion = printQuestion;
    for (const question of client.askQuestions) printQuestion(question);
    // A host interruption notice recorded before this attachment was live. It is ordinary host text,
    // not a transcript entry and not a model turn; acknowledge only after writing it, so a crash
    // repeats the notice on the next attach instead of losing it.
    if (client.pendingNotices.length > 0) {
      for (const notice of client.pendingNotices) {
        await new Promise<void>((resolveWritten, rejectWritten) => {
          stdout.write(`\n${notice.text}\n`, (error) => error ? rejectWritten(error) : resolveWritten());
        });
      }
      try {
        await client.ackNotices(client.pendingNotices.map((notice) => notice.id), context);
      } catch {
        // The record stays pending; the next attach shows it again.
      }
    }
    // Readline's post-line size check bounds admission, not its pre-newline input buffer.
    const oneOffMessage = oneOff?.message;
    const terminalInput = oneOffMessage === undefined && Boolean(stdin.isTTY && stdout.isTTY);
    const displayed = terminalInput && process.env.TERM !== "dumb";
    const inputStream = oneOffMessage === undefined
      ? stdin
      : Readable.from([`${oneOffMessage.replace(/\r?\n/g, " ")}\n`]);
    input = createInterface({ input: inputStream, output: stdout, terminal: terminalInput });
    input.once("close", () => { inputClosed = true; });
    input.setPrompt(displayed ? "You: " : "> ");
    await runTerminalConversation(client, context, {
      input,
      output: stdout,
      errorOutput: stderr,
      // A display exists only for a real owner terminal; a piped run stays answer-only.
      ...(displayed ? { display: ownerDisplay(input, stdout) } : terminalInput ? {
        prompt: () => { if (!inputClosed) input?.prompt(); },
      } : {}),
      closeInput: () => input?.close(),
      modelSelection: {
        list: () => client!.listModels(context),
        select: (selection) => client!.selectModel(selection, context),
        ...(client.presets
          ? { selectPreset: (name: string) => client!.selectModelPreset(name, context) }
          : {}),
      },
      ...(client.restartSupported ? { restart: (opts?: { readonly cancel?: boolean }) => client!.restart(context, opts) } : {}),
      ...(client.reloadSupported ? { reload: { reload: () => client!.reloadModels(context) } } : {}),
      toolPolicy: { tools: client.tools },
      contextRefresh: {
        available: client.contextRefresh,
        refresh: () => client!.refreshContext(context),
      },
      ...(client.digest
        ? {
            digest: {
              start: () => client!.digestStart(context),
              status: () => client!.digestStatus(context),
            },
          }
        : {}),
      // MCP status over the same authenticated attach. Callback-shaped lines are offered to the
      // gateway before model admission in the terminal loop.
      ...(client.mcp
        ? {
            mcp: {
              list: () => client!.mcpList(context),
              submitCallback: (text: string) => client!.mcpSubmitCallback(text, context),
            },
          }
        : {}),
      history: {
        defaultSession: client.sessionKey,
        search: (query, ctx) => client!.historySearch(query, ctx),
        listEpisodes: (sessionKey, query, ctx) => client!.listEpisodes(sessionKey, query, ctx),
        episode: (sessionKey, startEntryId, ctx) => client!.episode(sessionKey, startEntryId, ctx),
        entries: (sessionKey, query, limit, cursor, ctx) =>
          client!.historyEntries(sessionKey, query, limit, cursor, ctx),
      },
      ...(client.attachments
        ? {
            attachments: {
              submit: (path, prompt, attachContext) =>
                client!.submitAttachment(resolve(path), prompt, attachContext),
            },
          }
        : {}),
    });
    if (oneOff?.reset && !stop.signal.aborted) {
      await client.reset(context);
    }
  } finally {
    input?.close();
    releaseSignals();
    await client?.close();
  }
}

/**
 * Socket path for a client command (`agent`, `cron`, `app`). Read-only: a missing data directory is
 * never created or re-permissioned here; with no gateway running, the connect simply fails.
 */
async function localSocketPath(config: LoadedConfig): Promise<string> {
  let dataDir: string;
  try {
    dataDir = await validateDataDirectoryReadOnly(config);
  } catch (cause) {
    throw new StartupDiagnosticError("workspace", { cause });
  }
  return gatewaySocketPath(dataDir);
}

/** The gateway owns the store, so it prepares (creates and restricts) the data directory before binding. */
async function gatewayOwnerSocketPath(config: LoadedConfig): Promise<string> {
  let prepared: Awaited<ReturnType<typeof prepareDataDirectory>>;
  try {
    prepared = await prepareDataDirectory(config);
  } catch (cause) {
    throw new StartupDiagnosticError("workspace", { cause });
  }
  return gatewaySocketPath(prepared.canonicalDataDir);
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolveAborted) => {
    if (signal.aborted) {
      resolveAborted();
      return;
    }
    signal.addEventListener("abort", () => resolveAborted(), { once: true });
  });
}

function localGatewayDiagnostic(error: LocalGatewayError): string {
  return error.reason === "unavailable"
    ? "pedellus: no running gateway answers on this configuration's local endpoint; start " +
      "`pedellus gateway --config <path>` with the same configuration first; omit `--config` for the default " +
      "primary configuration (diagnostic details suppressed)"
    : "pedellus: the configured local gateway endpoint is unavailable or owned by another process; " +
      "stop the other gateway before starting another (diagnostic details suppressed)";
}

/** Shared executable runner for the source launcher and optional compiled entry point. */
export function runCli(): Promise<void> {
  return main().catch((error) => {
    if (error instanceof PreparedContextRecoveryError) {
      console.error(`pedellus recovery: ${error.message}`);
    } else if (error instanceof CronUsageError) {
      console.error(error.message);
    } else if (error instanceof CronCommandError) {
      console.error(`pedellus cron: ${error.message}`);
    } else if (error instanceof EventUsageError) {
      console.error(error.message);
    } else if (error instanceof EventCommandError) {
      console.error(`pedellus event: ${error.message}`);
    } else if (error instanceof DbUsageError) {
      console.error(error.message);
    } else if (error instanceof DbCommandError) {
      console.error(`pedellus db: ${error.message}`);
    } else if (error instanceof AppUsageError) {
      console.error(error.message);
    } else if (error instanceof AppCommandError) {
      console.error(`pedellus app: ${error.message}`);
    } else if (error instanceof InitError) {
      console.error(`pedellus init: ${error.message}`);
    } else if (error instanceof UnknownCommandError) {
      // Only a safe command-shaped token is echoed; any other supplied argument stays private.
      const echo = SAFE_COMMAND_NAME.test(error.token) ? `: ${error.token}` : "";
      console.error(`pedellus: unknown command${echo}\n${USAGE}`);
    } else if (error instanceof UsageError) {
      console.error(USAGE);
    } else if (error instanceof LocalGatewayError) {
      console.error(localGatewayDiagnostic(error));
    } else {
      // Known startup failures use fixed text; everything else stays suppressed because
      // dependency/config errors may embed credentials or paths.
      console.error(startupDiagnostic(error));
      reportFailure(error, "command");
    }
    process.exitCode = 1;
  });
}

if (import.meta.main) await runCli();

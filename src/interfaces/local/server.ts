import type { FollowUpMode } from "../../types/config.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Context } from "@earendil-works/chord";
import { withCancel, withTelemetry } from "@earendil-works/chord/context";
import type { TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
import { journalEvent, journalTelemetry, observeOperation } from "../../shared/diagnostics/observability.js";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, Cursor, EntryId, Tx } from "@earendil-works/pi-durable";
import type { HistoryEpisodeQuery } from "../../history/episodes.js";
import type { BackgroundStatus } from "../../automation/background-status.js";
import type { HistoryQuery } from "../../history/index.js";
import type { MemoryDigestStatusView, MemoryDigestWriter } from "../../history/digest/memory-digest.js";
import { attachmentContextText, MEDIA_LIMITS, type MediaStore } from "../../media/attachments.js";
import { MAX_MODEL_IMAGE_BASE64_CHARS, prepareModelImage, sniffImageMime } from "../../media/model-images.js";
import {
  AcpProjectPathError,
  AcpSessionDoc,
  validExternalSessionId,
  validT3ThreadId,
  validateProjectCwd,
} from "../../integrations/acp/project-context.js";
import {
  AcpClientMcpPolicyError,
  validateAcpClientMcpServers,
  type AcpClientMcpServerSpec,
} from "../../integrations/acp/session-mcp.js";
import type { AppConsole } from "../../channels/app/runtime/app-state.js";
import {
  LocalAttachmentError,
  prepareLocalAttachment,
  type LocalAttachment,
  type LocalAttachmentRejection,
} from "../../media/local.js";
import type { GatewayMcpAdmin, GatewayModelSelectionRequest } from "../../channels/contracts.js";
import type { Gateway } from "../../gateway/index.js";
import {
  AskQuestionsDoc,
  claimQuestionAnswer,
  pendingQuestionViews,
  validQuestionRecord,
  type AskOptionId,
  type AskQuestionView,
} from "../../shared/questions/index.js";
import { isTurnInterruptionNotice } from "../../shared/recovery/index.js";
import { CRON_OPERATOR_LIMITS } from "../../automation/cron/operator-types.js";
import { CronOperatorInputError, type CronOperator } from "../../automation/cron/operator.js";
import { CRON_INSPECT_LIMITS, CRON_INSPECT_SECTIONS, type CronInspectSection } from "../../automation/cron/cron-inspect.js";
import { MAX_DATE_MS } from "../../automation/cron/cron-schedule.js";
import { LocalEventInputError, parseLocalEventInput, type NormalizedLocalEvent } from "../../automation/events/events.js";
import { SQL_QUERY_LIMITS } from "../../history/sql-query.js";
import {
  renderRestartDeferredMessage,
  renderRestartExpiredMessage,
  RESTART_ALREADY_SCHEDULED_MESSAGE,
  RESTART_CANCELLED_MESSAGE,
  RESTART_NOTHING_TO_CANCEL,
  RestartBusyError,
  type RestartDeferredEnd,
  type RestartRequestOutcome,
} from "../../automation/restart.js";

import {
  inProcessTerminalConversation,
  projectEntry,
  type TerminalEntryQuery,
  type TerminalInput,
  type TerminalSettlement,
  type TerminalSubmission,
  type TerminalWatch,
} from "../terminal/conversation.js";
import {
  LOCAL_PROTOCOL_LIMITS,
  LOCAL_PROTOCOL_VERSION,
  LocalGatewayError,
  LocalRequestError,
  conversationToken,
  emptyParams,
  errorBody,
  noticeIds,
  optionalCursor,
  optionalParams,
  optionalString,
  parseRequestLine,
  requireInteger,
  requireString,
  strictParams,
  isLocalOperatorMethod,
  type LocalOperatorMethod,
  type LocalRequestEnvelope,
  type LocalResult,
  type LocalRevokeResult,
  type LocalServerMessage,
  type LocalSessionMethod,
} from "./protocol.js";

/** What a session handler may use: the attached surface, its session key and the request's own id. */
interface AttachedRequest {
  readonly surface: ReturnType<typeof inProcessTerminalConversation>;
  readonly sessionKey: string;
  readonly requestId: number;
}

/**
 * The console's own label check is the same one the CLI runs before sending, so `invalid-label` is a
 * refused request, never a result shape the client has to know.
 */
function revokeOutcome(result: LocalRevokeResult | "invalid-label"): LocalRevokeResult {
  if (result === "invalid-label") throw new LocalRequestError("invalid", "label is not accepted");
  return result;
}

/** One optional owner console: absent means this gateway was opened without that capability. */
function consoleOrRefuse<T>(value: T | undefined, refusal: string): T {
  if (value === undefined) throw new LocalRequestError("unavailable", refusal);
  return value;
}

export interface LocalGatewayHostOptions {
  /** Absolute path inside the private data directory. */
  readonly socketPath: string;
  readonly gateway: Gateway;
  /** Gateway owner context; its cancellation stops serving. */
  readonly context: Context;
  /** Configured coding tools, reported for read-only `/tools` diagnostics. */
  readonly tools: readonly string[];
  /** Whether the gateway was opened with a workspace context provider. */
  readonly contextRefresh: boolean;
  /** Whether named model presets are configured. */
  readonly presets: boolean;
  /**
   * Configured owner busy-mode for this gateway's CLI conversations. Absent keeps the historical
   * follow-up queueing; `steer` joins a running turn after its tool round.
   */
  readonly followUpMode?: FollowUpMode;
  /** Configured CLI-scoped workspace media store; absent keeps local attachments unavailable. */
  readonly attachments?: { readonly store: MediaStore };
  /** Configured ACP-scoped workspace media store; absent still allows validated inline images. */
  readonly acpAttachments?: { readonly store: MediaStore };
  /** Host-owned process replacement; acknowledge the request before tearing down connections. */
  readonly restart?: {
    readonly supported: boolean;
    request(acknowledge: (outcome: RestartRequestOutcome) => Promise<void>): Promise<void | RestartRequestOutcome>;
    cancel?(): boolean;
    onDeferredEnd?(listener: (end: RestartDeferredEnd) => void): () => void;
  };
}

export interface LocalGatewayServer {
  readonly socketPath: string;
  close(): Promise<void>;
}

/** Private Unix socket path; refuses a path the platform cannot represent. */
export function gatewaySocketPath(canonicalDataDir: string): string {
  const path = resolve(canonicalDataDir, "gateway.sock");
  if (Buffer.byteLength(path, "utf8") > 100) {
    throw new LocalGatewayError("address", "configured data directory is too long for a local socket path");
  }
  return path;
}

export type SocketProbeState = "listening" | "timeout" | "closed";

/** Probe a Unix socket without modifying it; distinguishes connect, timeout and refusal/absence. */
export function probeSocket(path: string): Promise<SocketProbeState> {
  return new Promise((resolveState) => {
    const socket = connect({ path });
    let settled = false;
    const finish = (state: SocketProbeState): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveState(state);
    };
    socket.once("connect", () => finish("listening"));
    socket.once("error", () => finish("closed"));
    socket.setTimeout(1_000, () => finish("timeout"));
  });
}

/** True when some process answers on the socket; an unresponsive listener still owns it. */
export async function socketIsLive(path: string): Promise<boolean> {
  return (await probeSocket(path)) !== "closed";
}

/**
 * Serve the already-open gateway on its private local socket.
 *
 * Ownership comes from the Durable store lock, which the gateway acquired before
 * this call: a second gateway cannot reach this point for the same store. A stale
 * socket file is removed only after a connection attempt fails; a live listener is
 * refused instead of replaced.
 */
export async function serveLocalGateway(options: LocalGatewayHostOptions): Promise<LocalGatewayServer> {
  if (await socketIsLive(options.socketPath)) {
    throw new LocalGatewayError("address", "another gateway already serves this local endpoint");
  }
  try {
    await unlink(options.socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new LocalGatewayError("address", "stale local endpoint could not be removed");
    }
  }

  const connections = new Set<LocalConnection>();
  let closing = false;
  const server: Server = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    const connection = new LocalConnection(socket, options);
    connections.add(connection);
    void connection.closed.finally(() => connections.delete(connection));
  });
  let listening = false;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => { rejectListen(error); };
      server.once("error", onError);
      server.listen(options.socketPath, () => {
        server.off("error", onError);
        resolveListen();
      });
    });
    listening = true;
    await chmod(options.socketPath, 0o600);
  } catch (error) {
    server.close();
    if (listening) await unlink(options.socketPath).catch(() => undefined);
    throw new LocalGatewayError("address", "local gateway endpoint could not be opened");
  }

  let closed = false;
  return {
    socketPath: options.socketPath,
    async close() {
      if (closed) return;
      closed = true;
      closing = true;
      const stopped = [...connections].map((connection) => connection.close());
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await Promise.allSettled(stopped);
      await unlink(options.socketPath).catch(() => undefined);
    },
  };
}

/** One attached CLI connection: scoped to one `cli:<name>` conversation. */
class LocalConnection {
  readonly closed: Promise<void>;
  private readonly socket: Socket;
  private readonly options: LocalGatewayHostOptions;
  private readonly scope;
  private readonly finishClosed: () => void;
  private gatewayConversation: Conversation | undefined;
  private surface: ReturnType<typeof inProcessTerminalConversation> | undefined;
  private watch: TerminalWatch | undefined;
  private sessionKey: string | undefined;
  private isAcpConnection = false;
  private acpBinding: { readonly conversationId: ConversationId; readonly bindingId: string } | undefined;
  private detachMcpSurface: (() => void) | undefined;
  private detachAskSurface: (() => void) | undefined;
  private detachRestartEnd: (() => void) | undefined;
  private awaitingDeferredRestart = false;
  private cancellingRestartLocally = false;
  private restartEpoch = 0;
  private readonly submissions = new Map<number, TerminalSubmission>();
  private settled = new Map<number, TerminalSettlement>();
  private settledOrder: number[] = [];
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private queue: string[] = [];
  private draining = false;
  private finished = false;

  constructor(socket: Socket, options: LocalGatewayHostOptions) {
    this.socket = socket;
    this.options = options;
    this.scope = withCancel(options.context);
    let resolveClosed!: () => void;
    this.closed = new Promise<void>((resolveFinished) => { resolveClosed = resolveFinished; });
    this.finishClosed = () => resolveClosed();
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => this.shutdown());
    socket.on("close", () => this.shutdown());
  }

  /** Stop the local observer; durably admitted work keeps running in the gateway. */
  close(): Promise<void> {
    return this.teardown();
  }

  /** Socket error/close, protocol failure or an outbound overflow: the same teardown, not awaited. */
  private shutdown(): void {
    void this.teardown();
  }

  /** Runs once; a later call (from either path) waits for the first one to finish. */
  private teardown(): Promise<void> {
    if (this.finished) return this.closed;
    this.finished = true;
    this.detachMcpSurface?.();
    this.detachMcpSurface = undefined;
    this.detachAskSurface?.();
    this.detachAskSurface = undefined;
    this.detachRestartEnd?.();
    this.detachRestartEnd = undefined;
    this.awaitingDeferredRestart = false;
    const acpBinding = this.acpBinding;
    this.acpBinding = undefined;
    this.scope.cancel(new Error("local client disconnected"));
    const watch = this.watch;
    this.watch = undefined;
    this.socket.destroy();
    this.submissions.clear();
    this.settled = new Map();
    this.settledOrder = [];
    // Release any session-scoped client MCP servers and stop the watch cleanly.
    const cleanupTasks: Promise<unknown>[] = [
      (watch?.stop() ?? Promise.resolve()).catch(() => undefined),
    ];
    if (acpBinding !== undefined && this.options.gateway.acp !== undefined) {
      cleanupTasks.push(
        this.options.gateway.acp.unbindSessionMcp(acpBinding.conversationId, acpBinding.bindingId).catch(() => undefined),
      );
    }
    void Promise.allSettled(cleanupTasks).then(() => this.finishClosed());
    return this.closed;
  }

  private onData(chunk: Buffer): void {
    if (this.finished) return;
    this.buffer += this.decoder.write(chunk);
    const maxLineBytes = this.isAcpConnection
      ? LOCAL_PROTOCOL_LIMITS.maxAcpRequestLineBytes
      : LOCAL_PROTOCOL_LIMITS.maxRequestLineBytes;
    if (Buffer.byteLength(this.buffer, "utf8") > maxLineBytes) {
      this.protocolFailure("request line exceeds the local transport bound");
      return;
    }
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim().length > 0) this.queue.push(line);
      newline = this.buffer.indexOf("\n");
    }
    if (this.queue.length > LOCAL_PROTOCOL_LIMITS.maxPendingRequests * 2) {
      this.protocolFailure("too many queued requests");
      return;
    }
    if (!this.draining) void this.drain();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (!this.finished) {
        const line = this.queue.shift();
        if (line === undefined) break;
        await this.handleLine(line);
      }
    } finally {
      this.draining = false;
    }
  }

  private async handleLine(line: string): Promise<void> {
    let request: LocalRequestEnvelope;
    try {
      request = parseRequestLine(line);
    } catch {
      // Without a trustworthy envelope there is no request scope to continue.
      this.send({ id: 0, error: { code: "invalid", message: "invalid request envelope" } });
      this.shutdown();
      return;
    }
    try {
      const result = await this.dispatch(request);
      // `restart` already sent its own acknowledgement, flushed, before the host tears down.
      if (!this.finished && request.method !== "restart") this.send({ id: request.id, result });
    } catch (error) {
      journalEvent("local.request.failed", { type: request.method,
        "conversation.id": this.gatewayConversation?.id }, error);
      if (!this.finished) this.send({ id: request.id, error: errorBody(error) });
    }
  }

  private async dispatch(request: LocalRequestEnvelope): Promise<unknown> {
    const method = request.method;
    if (method === "attach") return this.attach(request.params);
    if (method === "acpAttach") return this.acpAttach(request.params);
    // Store-wide owner controls require the private socket, not a conversation attachment.
    if (isLocalOperatorMethod(method)) return this.operatorHandlers[method](request.params);
    if (this.surface === undefined || this.sessionKey === undefined || this.gatewayConversation === undefined) {
      throw new LocalRequestError("unavailable", "attach must be the first request");
    }
    if (!Object.hasOwn(this.sessionHandlers, method)) {
      throw new LocalRequestError("invalid", "unsupported request method");
    }
    return this.sessionHandlers[method as LocalSessionMethod](request.params, {
      surface: this.surface,
      sessionKey: this.sessionKey,
      requestId: request.id,
    });
  }

  /** One handler per operator method; the table's type makes a missing or mistyped method a compile error. */
  private readonly operatorHandlers: { readonly [M in LocalOperatorMethod]: (params: unknown) => Promise<LocalResult<M>> } = {
    cronList: async (raw) => {
      const params = optionalParams(raw, ["offset"]);
      const offset = params.offset === undefined ? 0 : requireInteger(params, "offset", 0, Number.MAX_SAFE_INTEGER);
      return this.cronOperator().list(this.scope.context, offset);
    },
    cronShow: async (raw) => ({ jobs: await this.cronOperator().show(jobIdParam(raw), this.scope.context) }),
    cronInspect: async (raw) => {
      const params = strictParams(raw, ["id", "section", "offset", "limit"]);
      const id = requireString(params, "id", CRON_OPERATOR_LIMITS.maxJobIdChars);
      let section: CronInspectSection | undefined;
      if (params.section !== undefined) {
        if (typeof params.section !== "string" || !(CRON_INSPECT_SECTIONS as readonly string[]).includes(params.section)) {
          throw new LocalRequestError("invalid", "section is not accepted");
        }
        section = params.section as CronInspectSection;
      }
      const offset = params.offset === undefined
        ? undefined
        : requireInteger(params, "offset", 0, Number.MAX_SAFE_INTEGER);
      const limit = params.limit === undefined
        ? undefined
        : requireInteger(params, "limit", 1, CRON_INSPECT_LIMITS.operatorMaxChars);
      try {
        return await this.cronOperator().inspect(
          id,
          {
            ...(section === undefined ? {} : { section }),
            ...(offset === undefined ? {} : { offset }),
            ...(limit === undefined ? {} : { limit }),
          },
          this.scope.context,
        );
      } catch (error) {
        if (error instanceof CronOperatorInputError) throw new LocalRequestError("invalid", error.message);
        throw error;
      }
    },
    cronDiagnose: async (raw) => {
      const params = strictParams(raw, ["id", "runTaskId", "scheduledAtMs"]);
      const id = requireString(params, "id", CRON_OPERATOR_LIMITS.maxJobIdChars);
      const hasRun = params.runTaskId !== undefined;
      const hasAt = params.scheduledAtMs !== undefined;
      if (hasRun === hasAt) {
        throw new LocalRequestError("invalid", "cronDiagnose requires exactly one of runTaskId or scheduledAtMs");
      }
      const selector = hasRun
        ? { runTaskId: requireInteger(params, "runTaskId", 1, LOCAL_PROTOCOL_LIMITS.maxEntryId) }
        : { scheduledAtMs: requireInteger(params, "scheduledAtMs", 0, MAX_DATE_MS) };
      return this.cronOperator().diagnose(id, selector, this.scope.context);
    },
    cronCreate: async (raw) => {
      const params = strictParams(raw, ["origin", "request"]);
      const origin = requireString(params, "origin", CRON_OPERATOR_LIMITS.maxSessionKeyChars);
      try {
        return await this.cronOperator().create(origin, params.request, this.scope.context);
      } catch (error) {
        // A refused request carries the host's own fixed text; it reached no scheduling commit.
        if (error instanceof CronOperatorInputError) throw new LocalRequestError("invalid", error.message);
        throw error;
      }
    },
    cronCancel: async (raw) => this.cronOperator().cancel(jobIdParam(raw), this.scope.context),
    cronResume: async (raw) => this.cronOperator().resume(jobIdParam(raw), this.scope.context),
    eventEmit: async (raw) => {
      const params = strictParams(raw, ["event"]);
      // The input's own bounded rules decide the refusal text, so a producer sees its fixed rule and
      // never a raw value; an overlong payload is truncated there, not refused.
      let event: NormalizedLocalEvent;
      try {
        event = parseLocalEventInput(params.event);
      } catch (error) {
        if (error instanceof LocalEventInputError) throw new LocalRequestError("invalid", error.message);
        throw error;
      }
      const emitEvent = this.options.gateway.emitEvent;
      if (typeof emitEvent !== "function") {
        throw new LocalRequestError("unavailable", "local event intake is unavailable on this host");
      }
      return emitEvent(event, this.scope.context);
    },
    dbQuery: async (raw) => {
      const params = strictParams(raw, ["sql", "limit"]);
      const sql = requireString(params, "sql", SQL_QUERY_LIMITS.maxSqlChars);
      const limit = params.limit === undefined
        ? undefined
        : requireInteger(params, "limit", 1, SQL_QUERY_LIMITS.maxRows);
      const dbQuery = this.options.gateway.dbQuery;
      if (typeof dbQuery !== "function") {
        throw new LocalRequestError("unavailable", "read-only SQL queries are unavailable on this host");
      }
      try {
        return dbQuery(sql, limit);
      } catch (error) {
        if (error instanceof TypeError) throw new LocalRequestError("invalid", error.message);
        throw new LocalRequestError("unavailable", "SQL query failed");
      }
    },
    appPair: async (raw) => {
      const params = optionalParams(raw, ["label"]);
      return this.appConsole().pair(optionalLabel(params));
    },
    appDevices: async (raw) => {
      emptyParams(raw);
      return { devices: await this.appConsole().devices() };
    },
    appRevoke: async (raw) => ({ result: revokeOutcome(await this.appConsole().revoke(labelParam(raw))) }),
    appShortcutAdd: async (raw) => this.appConsole().shortcutAdd(labelParam(raw, true)),
    appShortcutList: async (raw) => {
      emptyParams(raw);
      return { shortcuts: await this.appConsole().shortcuts() };
    },
    appShortcutRevoke: async (raw) => ({
      result: revokeOutcome(await this.appConsole().shortcutRevoke(labelParam(raw))),
    }),
  };

  /** One handler per attached-conversation method; each runs only after a successful attach. */
  private readonly sessionHandlers: {
    readonly [M in LocalSessionMethod]: (params: unknown, attached: AttachedRequest) => Promise<LocalResult<M>>;
  } = {
    watch: async () => this.startWatch(),
    submit: async (raw) => this.submit(raw),
    acpSubmitMultimodal: async (raw) => this.acpSubmitMultimodal(raw),
    acpResolveApproval: async (raw) => this.acpResolveApproval(raw),
    submitAttachment: async (raw) => this.submitAttachment(raw),
    submissionStatus: async (raw) => this.submissionStatus(raw),
    answer: async (raw, { surface }) => {
      const params = strictParams(raw, ["entryId"]);
      return surface.answer(requireInteger(params, "entryId", 1, LOCAL_PROTOCOL_LIMITS.maxEntryId), this.scope.context);
    },
    status: async (_raw, { surface, sessionKey }) => {
      // The background summary is an additive capability field on the same request: it is the
      // gateway's own bounded read for this already-attached conversation, and a host read failure
      // leaves the core status exactly as before rather than claiming an idle background.
      const status = await surface.status(this.scope.context);
      let background: BackgroundStatus | undefined;
      try {
        background = await this.options.gateway.backgroundStatus(sessionKey, this.scope.context);
      } catch {
        background = undefined;
      }
      return background === undefined ? status : { ...status, background };
    },
    ackNotices: async (raw) => {
      // The CLI prints the notices carried by its attach, then acknowledges exactly those records.
      // A failed acknowledgement leaves them pending, so a later attach repeats rather than loses them.
      await this.ackHostNotices(noticeIds(strictParams(raw, ["ids"]).ids));
      return {};
    },
    entries: async (raw, { surface }) => {
      const selector = pageParams(strictParams(raw, ["query", "limit", "cursor"]));
      return surface.entries(selector.query, selector.limit, selector.cursor, this.scope.context);
    },
    compact: async (_raw, { surface }) => ({ taskId: await surface.compact(this.scope.context) }),
    abort: async (_raw, { surface }) => {
      await surface.abort(this.scope.context);
      return {};
    },
    reset: async (_raw, { sessionKey }) => this.options.gateway.resetSession(sessionKey, this.scope.context),
    restart: async (raw, { requestId }) => {
      const params = optionalParams(raw, ["cancel"]);
      if (params.cancel !== undefined && typeof params.cancel !== "boolean") {
        throw new LocalRequestError("invalid", "cancel must be a boolean");
      }
      if (!this.options.restart?.supported) {
        throw new LocalRequestError("unavailable", "gateway process restart is unavailable on this host");
      }
      if (params.cancel === true) {
        this.cancellingRestartLocally = true;
        let cancelled = false;
        try {
          cancelled = this.options.restart.cancel?.() === true;
        } finally {
          this.cancellingRestartLocally = false;
        }
        if (cancelled) {
          this.restartEpoch += 1;
          this.awaitingDeferredRestart = false;
        }
        const result = {
          status: cancelled ? "cancelled" : "idle",
          message: cancelled ? RESTART_CANCELLED_MESSAGE : RESTART_NOTHING_TO_CANCEL,
        } as const;
        this.send({ id: requestId, result });
        return result;
      }
      if (this.detachRestartEnd === undefined && this.options.restart.onDeferredEnd !== undefined) {
        this.detachRestartEnd = this.options.restart.onDeferredEnd((end) => {
          this.restartEpoch += 1;
          const owed = this.awaitingDeferredRestart;
          this.awaitingDeferredRestart = false;
          if (!owed || this.cancellingRestartLocally || this.finished) return;
          const text = end.reason === "cancelled"
            ? RESTART_CANCELLED_MESSAGE
            : renderRestartExpiredMessage(end.activeTasks, end.timeoutMs);
          this.send({ event: "restartNotice", text });
        });
      }
      let sent = false;
      const requestEpoch = this.restartEpoch;
      const sendReply = (result: Record<string, unknown>) => new Promise<void>((resolveSent, rejectSent) => {
        sent = true;
        const queued = this.send({ id: requestId, result }, (error) => {
          if (error) rejectSent(error);
          else resolveSent();
        });
        if (!queued) rejectSent(new Error("the local attachment is no longer connected"));
      });
      try {
        // The acknowledgement goes through the same bounded `send` as every reply, and the host
        // waits for it to flush before tearing this connection down.
        const outcome = await this.options.restart.request((hostOutcome) => {
          if (hostOutcome.status === "deferred" && this.restartEpoch === requestEpoch) {
            this.awaitingDeferredRestart = true;
          }
          return sendReply(
            hostOutcome.status === "deferred"
              ? {
                  status: "deferred",
                  activeTasks: hostOutcome.activeTasks,
                  message: hostOutcome.alreadyPending
                    ? RESTART_ALREADY_SCHEDULED_MESSAGE
                    : renderRestartDeferredMessage(hostOutcome.activeTasks),
                }
              : { status: "restarting" },
          );
        });
        if (outcome?.status === "deferred" && this.restartEpoch === requestEpoch) {
          this.awaitingDeferredRestart = true;
        }
        if (!sent) {
          await sendReply(outcome?.status === "deferred"
            ? {
                status: "deferred",
                activeTasks: outcome.activeTasks,
                message: outcome.alreadyPending
                  ? RESTART_ALREADY_SCHEDULED_MESSAGE
                  : renderRestartDeferredMessage(outcome.activeTasks),
              }
            : { status: "restarting" });
        }
      } catch (error) {
        // A busy refusal is a known no-effect before any acknowledgement; the terminal prints its
        // fixed reason instead of the generic protocol failure.
        if (error instanceof RestartBusyError) throw new LocalRequestError("busy", error.message);
        throw error;
      }
      return {};
    },
    listModels: async (_raw, { sessionKey }) => this.options.gateway.listModels(sessionKey, this.scope.context),
    selectModel: async (raw, { sessionKey }) => {
      const params = strictParams(raw, ["selection"]);
      return this.options.gateway.selectModel(sessionKey, modelSelection(params.selection), this.scope.context);
    },
    selectModelPreset: async (raw, { sessionKey }) => {
      const params = strictParams(raw, ["name"]);
      return this.options.gateway.selectModelPreset(
        sessionKey,
        requireString(params, "name", LOCAL_PROTOCOL_LIMITS.maxLabelChars),
        this.scope.context,
      );
    },
    reloadModels: async (raw) => {
      emptyParams(raw);
      if (typeof this.options.gateway.reloadModels !== "function") {
        throw new LocalRequestError("unavailable", "live model reload is unavailable on this host");
      }
      return this.options.gateway.reloadModels(this.scope.context);
    },
    refreshContext: async (_raw, { sessionKey }) => {
      if (!this.options.contextRefresh) {
        throw new LocalRequestError("unavailable", "workspace context is not configured");
      }
      return this.options.gateway.refreshContext(sessionKey, this.scope.context);
    },
    mcpList: async (raw) => {
      emptyParams(raw);
      return { listing: await this.mcpAdmin().list(this.scope.context) };
    },
    mcpCallback: async (raw, { sessionKey }) => {
      const params = strictParams(raw, ["text"]);
      return this.mcpAdmin().submitCallback(sessionKey, requireString(params, "text", 8_192), this.scope.context);
    },
    digestStart: async () => this.options.gateway.memoryDigest.start(this.digestWriter(), this.scope.context),
    digestStatus: async () => {
      // The live run's origin conversation is host-internal ownership metadata: it lets the host
      // label a run as this chat's or another's. Only that bounded view crosses the socket, so no
      // other chat's conversation ID is exposed and a later internal field is not either.
      const status = await this.options.gateway.memoryDigest.status(this.digestWriter(), this.scope.context);
      // Annotated with the projected shape, so a new internal status field must be admitted here
      // deliberately instead of reaching the socket by accident.
      const projected: MemoryDigestStatusView = {
        liveTaskId: status.liveTaskId,
        latest: status.latest,
        pendingNotices: status.pendingNotices,
        canStart: status.canStart,
        refusal: status.refusal,
      };
      return projected;
    },
    historySearch: async (raw) => {
      const params = strictParams(raw, ["query"]);
      return this.options.gateway.historySearch(historyQuery(params.query), this.scope.context);
    },
    historyEpisodes: async (raw, { sessionKey }) => {
      const params = strictParams(raw, ["session", "query"]);
      return this.options.gateway.listHistoryEpisodes(
        historySession(params.session, sessionKey),
        episodeQuery(params.query),
        this.scope.context,
      );
    },
    historyEpisode: async (raw, { sessionKey }) => {
      const params = strictParams(raw, ["session", "startEntryId"]);
      const episode = await this.options.gateway.historyEpisode(
        historySession(params.session, sessionKey),
        requireInteger(params, "startEntryId", 1, LOCAL_PROTOCOL_LIMITS.maxEntryId),
        this.scope.context,
      );
      // JSON drops `undefined`, which would leave a reply without a result; `null` keeps it a reply.
      return episode ?? null;
    },
    historyEntries: async (raw, { sessionKey }) => {
      const params = strictParams(raw, ["session", "query", "limit", "cursor"]);
      const selector = pageParams(params);
      const page = await this.options.gateway.historyEntries(
        historySession(params.session, sessionKey),
        selector.query,
        selector.limit,
        selector.cursor,
        this.scope.context,
      );
      return {
        conversationId: page.conversationId,
        items: page.items.map((entry) => projectEntry(entry)),
        ...(page.next === undefined ? {} : { next: page.next }),
      };
    },
  };

  private async attach(params: unknown): Promise<LocalResult<"attach">> {
    if (this.gatewayConversation !== undefined) {
      throw new LocalRequestError("invalid", "connection is already attached");
    }
    const record = optionalParams(params, ["conversation"]);
    const token = conversationToken(record.conversation);
    const sessionKey = `cli:${token}`;
    const conversation = await this.options.gateway.conversationFor(sessionKey, this.scope.context);
    // `conversationFor` is the one await before registration. If the socket died while it ran,
    // teardown already cancelled this scope and detached every surface: registering now would
    // attach an unreachable session surface that nothing ever detaches. Fail the attach instead.
    if (this.finished) {
      throw new LocalRequestError("unavailable", "the local attachment is no longer connected");
    }
    this.gatewayConversation = conversation;
    this.sessionKey = sessionKey;
    this.surface = inProcessTerminalConversation(conversation, this.options.followUpMode ?? "followUp", {
      sessionKey, harness: this.options.gateway.harness,
      beforeInput: (content, ctx) => this.options.gateway.beforeOwnerInput(sessionKey, conversation.id, content, ctx),
      skipQuestionClaim: (id) => this.options.gateway.isPendingApproval?.(id) === true
        || this.options.gateway.isPendingMcpElicitation?.(id) === true,
    });
    this.detachMcpSurface = this.options.gateway.mcpSurfaces?.attach({
      owns: (candidate) => candidate === sessionKey,
      deliverAuthorization: async (target, authorization) => {
        if (target !== sessionKey) throw new Error("MCP authorization belongs to another session");
        if (!this.send({ event: "mcpAuthorization", authorization })) {
          throw new Error("the local attachment is no longer connected");
        }
      },
      deliverNotice: async (target, text) => {
        if (target !== sessionKey) return;
        this.send({ event: "mcpNotice", text });
      },
    });
    // The model's `ask_user` reaches this exact attachment or no one, and never a sibling terminal.
    // The local terminal has no inline approval protocol (and one-off runs close stdin immediately),
    // so in-flight approvals fail closed rather than hanging until TTL expiry.
    this.detachAskSurface = this.options.gateway.askSurfaces?.attach({
      supportsInlineApproval: false,
      owns: (candidate) => candidate === sessionKey,
      deliverQuestion: async (target, question) => {
        if (target !== sessionKey) throw new Error("question belongs to another session");
        if (!this.send({ event: "askQuestion", question })) {
          throw new Error("the local attachment is no longer connected");
        }
      },
    });
    return {
      protocol: LOCAL_PROTOCOL_VERSION,
      sessionKey,
      conversationId: conversation.id,
      tools: this.options.tools,
      contextRefresh: this.options.contextRefresh,
      presets: this.options.presets,
      reload: typeof this.options.gateway.reloadModels === "function",
      attachments: this.options.attachments !== undefined,
      digest: true,
      mcp: this.options.gateway.mcpAdmin !== undefined,
      restart: this.options.restart?.supported === true,
      notices: await this.pendingHostNotices(sessionKey),
      // Questions admitted before this attachment (or before a gateway restart) are shown once;
      // the owner answers them as ordinary messages, so nothing is re-admitted or re-sent.
      questions: await this.pendingQuestions(conversation.id),
    };
  }

  private async acpAttach(params: unknown): Promise<LocalResult<"acpAttach">> {
    if (this.gatewayConversation !== undefined) {
      throw new LocalRequestError("invalid", "connection is already attached");
    }
    const acp = this.options.gateway.acp;
    if (acp === undefined || !acp.config.enabled) {
      throw new LocalRequestError("unavailable", "ACP is not enabled in this gateway configuration");
    }
    const record = strictParams(params, ["create", "sessionId", "cwd", "externalSessionId", "t3ThreadId", "mcpServers"]);
    if (typeof record.create !== "boolean") {
      throw new LocalRequestError("invalid", "create must be a boolean");
    }
    const rawExternalSessionId = optionalString(record, "externalSessionId", 128);
    const externalSessionId = rawExternalSessionId === undefined
      ? undefined
      : validExternalSessionId(rawExternalSessionId);
    if (rawExternalSessionId !== undefined && externalSessionId === undefined) {
      throw new LocalRequestError("invalid", "externalSessionId is not a valid identifier");
    }
    const rawT3ThreadId = optionalString(record, "t3ThreadId", 256);
    const t3ThreadId = rawT3ThreadId === undefined ? undefined : validT3ThreadId(rawT3ThreadId);
    if (rawT3ThreadId !== undefined && t3ThreadId === undefined) {
      throw new LocalRequestError("invalid", "t3ThreadId is not a valid identifier");
    }
    const create = record.create;
    let sessionId: string;
    if (create) {
      if (record.sessionId !== undefined) {
        throw new LocalRequestError("invalid", "sessionId must be omitted when creating a new ACP session");
      }
      sessionId = `acp_${randomBytes(12).toString("hex")}`;
    } else {
      const supplied = requireString(record, "sessionId", 64);
      if (!ACP_SESSION_ID_PATTERN.test(supplied)) {
        throw new LocalRequestError("invalid", "sessionId is not a valid ACP session identifier");
      }
      sessionId = supplied;
    }
    const rawCwd = optionalString(record, "cwd", 1_024);
    let validatedCwd: Awaited<ReturnType<typeof validateProjectCwd>> | undefined;
    if (rawCwd !== undefined) {
      try {
        validatedCwd = await validateProjectCwd(rawCwd, acp.config.allowedProjectRoots);
      } catch (error) {
        if (error instanceof AcpProjectPathError) throw new LocalRequestError("invalid", error.message);
        throw error;
      }
    }
    const parsedMcpServers = parseAcpMcpServerSpecs(record.mcpServers);
    try {
      validateAcpClientMcpServers(parsedMcpServers, acp.config.clientMcp);
    } catch (error) {
      if (error instanceof AcpClientMcpPolicyError) throw new LocalRequestError("invalid", error.message);
      throw error;
    }

    const sessionKey = `acp:${sessionId}`;
    let conversation: Conversation;
    if (create) {
      conversation = await this.options.gateway.conversationFor(sessionKey, this.scope.context);
    } else {
      try {
        conversation = await acp.existingConversationFor(sessionKey, this.scope.context);
      } catch {
        throw new LocalRequestError("invalid", "unknown ACP session");
      }
    }
    if (this.finished) {
      throw new LocalRequestError("unavailable", "the local attachment is no longer connected");
    }

    let storedCwd: string | undefined;
    if (validatedCwd !== undefined || externalSessionId !== undefined || t3ThreadId !== undefined) {
      storedCwd = await conversation.commit(async (tx) => {
        const doc = await tx.doc(AcpSessionDoc, conversation.id);
        if (validatedCwd !== undefined) {
          doc.cwd = validatedCwd.cwd;
          doc.projectName = validatedCwd.projectName;
          doc.authorizedRoot = validatedCwd.authorizedRoot;
        }
        if (externalSessionId !== undefined) {
          doc.externalSessionId = externalSessionId;
        }
        if (t3ThreadId !== undefined) {
          doc.t3ThreadId = t3ThreadId;
        }
        doc.updatedAtMs = Date.now();
        return typeof doc.cwd === "string" && doc.cwd.length > 0 ? doc.cwd : undefined;
      }, this.scope.context);
    } else {
      storedCwd = await conversation.commit(async (tx) => {
        const doc = await tx.doc(AcpSessionDoc, conversation.id);
        return typeof doc.cwd === "string" && doc.cwd.length > 0 ? doc.cwd : undefined;
      }, this.scope.context);
    }

    const bindingId = randomUUID();
    let clientMcp: { readonly connected: readonly string[]; readonly failed: readonly string[] } = {
      connected: [],
      failed: [],
    };
    if (parsedMcpServers.length > 0) {
      try {
        clientMcp = await acp.bindSessionMcp(conversation.id, bindingId, parsedMcpServers);
      } catch (error) {
        if (error instanceof AcpClientMcpPolicyError) throw new LocalRequestError("invalid", error.message);
        throw error;
      }
      if (this.finished) {
        await acp.unbindSessionMcp(conversation.id, bindingId).catch(() => undefined);
        throw new LocalRequestError("unavailable", "the local attachment is no longer connected");
      }
      this.acpBinding = { conversationId: conversation.id, bindingId };
    }

    this.isAcpConnection = true;
    this.gatewayConversation = conversation;
    this.sessionKey = sessionKey;
    this.surface = inProcessTerminalConversation(conversation, this.options.followUpMode ?? "followUp", {
      sessionKey,
      harness: this.options.gateway.harness,
      beforeInput: (content, ctx) => this.options.gateway.beforeOwnerInput(sessionKey, conversation.id, content, ctx),
      skipQuestionClaim: (id) => this.options.gateway.isPendingApproval?.(id) === true
        || this.options.gateway.isPendingMcpElicitation?.(id) === true,
    });
    this.detachMcpSurface = this.options.gateway.mcpSurfaces?.attach({
      owns: (candidate) => candidate === sessionKey,
      deliverAuthorization: async (target, authorization) => {
        if (target !== sessionKey) throw new Error("MCP authorization belongs to another session");
        if (!this.send({ event: "mcpAuthorization", authorization })) {
          throw new Error("the local attachment is no longer connected");
        }
      },
      deliverNotice: async (target, text) => {
        if (target !== sessionKey) return;
        this.send({ event: "mcpNotice", text });
      },
    });
    this.detachAskSurface = this.options.gateway.askSurfaces?.attach({
      supportsInlineApproval: true,
      owns: (candidate) => candidate === sessionKey,
      deliverQuestion: async (target, question) => {
        if (target !== sessionKey) throw new Error("question belongs to another session");
        if (!this.send({ event: "askQuestion", question })) {
          throw new Error("the local attachment is no longer connected");
        }
      },
    });
    return {
      protocol: LOCAL_PROTOCOL_VERSION,
      sessionId,
      sessionKey,
      conversationId: conversation.id,
      tools: this.options.tools,
      contextRefresh: this.options.contextRefresh,
      presets: this.options.presets,
      reload: typeof this.options.gateway.reloadModels === "function",
      attachments: this.options.attachments !== undefined,
      digest: true,
      mcp: this.options.gateway.mcpAdmin !== undefined,
      restart: this.options.restart?.supported === true,
      images: true,
      ...(storedCwd === undefined ? {} : { cwd: storedCwd }),
      clientMcp,
      notices: await this.pendingHostNotices(sessionKey),
      questions: await this.pendingQuestions(conversation.id),
    };
  }

  private async acpSubmitMultimodal(params: unknown): Promise<{ readonly id: number }> {
    if (this.surface === undefined || !this.isAcpConnection) {
      throw new LocalRequestError("unavailable", "acpAttach must be called before acpSubmitMultimodal");
    }
    const record = strictParams(params, ["blocks"]);
    if (!Array.isArray(record.blocks) || record.blocks.length === 0 || record.blocks.length > LOCAL_PROTOCOL_LIMITS.maxMultimodalBlocks) {
      throw new LocalRequestError("invalid", "blocks must be a non-empty bounded array");
    }
    const parts: (TextContent | ImageContent)[] = [];
    let totalTextChars = 0;
    let imageCount = 0;
    const mediaStore = this.options.acpAttachments?.store;
    const maxFileBytes = mediaStore?.maxFileBytes ?? MEDIA_LIMITS.maxFileBytes;

    for (const rawBlock of record.blocks) {
      const block = strictParams(rawBlock, ["type", "text", "mimeType", "data"]);
      if (block.type === "text") {
        if (block.mimeType !== undefined || block.data !== undefined) {
          throw new LocalRequestError("invalid", "text block has unsupported fields");
        }
        const text = requireString(block, "text", LOCAL_PROTOCOL_LIMITS.maxInputChars);
        totalTextChars += text.length;
        if (totalTextChars > LOCAL_PROTOCOL_LIMITS.maxInputChars) {
          throw new LocalRequestError("invalid", "prompt text exceeds maximum length");
        }
        parts.push({ type: "text", text });
      } else if (block.type === "image") {
        if (block.text !== undefined) {
          throw new LocalRequestError("invalid", "image block has unsupported fields");
        }
        imageCount++;
        if (imageCount > LOCAL_PROTOCOL_LIMITS.maxMultimodalImages) {
          throw new LocalRequestError("invalid", `at most ${LOCAL_PROTOCOL_LIMITS.maxMultimodalImages} images are allowed per prompt`);
        }
        const mimeType = requireString(block, "mimeType", 128);
        const data = requireString(block, "data", MAX_MODEL_IMAGE_BASE64_CHARS);
        const bytes = decodeStrictBase64(data);
        if (bytes === undefined || bytes.byteLength === 0) {
          throw new LocalRequestError("invalid", "image data is empty or malformed base64");
        }
        if (bytes.byteLength > maxFileBytes) {
          throw new LocalRequestError("invalid", "image exceeds maximum size limit");
        }
        // Require a genuine recognized image header before handing to prepareModelImage so
        // corrupt or non-image bytes with a spoofed MIME type are always rejected cleanly.
        const sniffed = sniffImageMime(bytes);
        if (sniffed === undefined) {
          throw new LocalRequestError("invalid", "image data does not match a supported image signature");
        }
        const prepared = await prepareModelImage(bytes, mimeType, {
          ...(this.scope.context.abortSignal === undefined ? {} : { signal: this.scope.context.abortSignal }),
        });
        if (!prepared.ok) {
          throw new LocalRequestError("invalid", prepared.reason);
        }
        if (mediaStore !== undefined) {
          const identity = `acp:photo:${createHash("sha256").update(bytes).digest("hex")}`;
          const stored = await mediaStore.save({
            kind: "photo",
            identity,
            mimeType: prepared.image.mimeType,
            declaredBytes: bytes.byteLength,
            body: (async function* () { yield bytes; })(),
            ...(this.scope.context.abortSignal === undefined ? {} : { signal: this.scope.context.abortSignal }),
          });
          parts.push({
            type: "text",
            text: attachmentContextText("acp", {
              kind: "photo",
              status: "stored",
              mimeType: prepared.image.mimeType,
              relativePath: stored.relativePath,
              bytes: stored.bytes,
            }),
          });
        }
        parts.push(prepared.image);
      } else {
        throw new LocalRequestError("invalid", "unsupported content block type");
      }
    }
    if (parts.length === 0) {
      throw new LocalRequestError("invalid", "prompt must contain at least one content block");
    }
    return observeOperation("gateway.local.acp.submit", { "conversation.id": this.gatewayConversation!.id }, async (span) => ({
      id: (await this.admit(parts, span)).id,
    }));
  }

  private async acpResolveApproval(params: unknown): Promise<{ readonly resolved: boolean }> {
    if (!this.isAcpConnection || this.gatewayConversation === undefined || this.sessionKey === undefined) {
      throw new LocalRequestError("unavailable", "acpAttach must be called before acpResolveApproval");
    }
    const record = strictParams(params, ["questionId", "optionId", "cancel"]);
    const questionId = requireString(record, "questionId", 64);
    const cancel = record.cancel === true;
    if (record.cancel !== undefined && typeof record.cancel !== "boolean") {
      throw new LocalRequestError("invalid", "cancel must be a boolean");
    }
    const isPendingInFlight = this.options.gateway.isPendingApproval?.(questionId) === true
      || this.options.gateway.isPendingMcpElicitation?.(questionId) === true;
    if (!isPendingInFlight) return { resolved: false };

    const sessionKey = this.sessionKey;
    const conversationId = this.gatewayConversation.id;
    if (cancel) {
      if (record.optionId !== undefined) {
        throw new LocalRequestError("invalid", "cancel and optionId are mutually exclusive");
      }
      // Verify the pending approval belongs to this exact attached ACP conversation before cancelling.
      const owned = await this.gatewayConversation.commit(async (tx) => {
        const doc = await tx.doc(AskQuestionsDoc, conversationId);
        const stored = Array.isArray(doc.questions)
          ? doc.questions.find((item) => validQuestionRecord(item) && item.id === questionId)
          : undefined;
        if (stored === undefined || stored.sessionKey !== sessionKey || stored.status !== "pending") {
          return false;
        }
        stored.status = "cancelled";
        return true;
      }, this.scope.context);
      if (!owned) return { resolved: false };
      return { resolved: this.options.gateway.cancelApproval?.(questionId) === true };
    }

    const optionId = requireString(record, "optionId", 4);
    if (optionId !== "a" && optionId !== "b" && optionId !== "c" && optionId !== "d") {
      throw new LocalRequestError("invalid", "optionId must be one of a, b, c, d");
    }
    // Claim in this conversation's durable AskQuestionsDoc first so an ACP session can never
    // resolve an in-flight approval belonging to another conversation or channel.
    const claimed = await this.gatewayConversation.commit(async (tx) => {
      const doc = await tx.doc(AskQuestionsDoc, conversationId);
      const outcome = claimQuestionAnswer(doc, {
        questionId,
        optionId,
        sessionKey,
        nowMs: Date.now(),
      });
      return outcome.result.status === "accepted";
    }, this.scope.context);
    if (!claimed) return { resolved: false };
    const resolved = this.options.gateway.resolveApproval?.(questionId, optionId as AskOptionId) === true
      || this.options.gateway.resolveMcpElicitation?.(questionId, optionId as AskOptionId) === true;
    return { resolved };
  }

  /** Bounded still-open questions for this exact attached conversation; expiring them is a commit. */
  private async pendingQuestions(conversationId: ConversationId): Promise<readonly AskQuestionView[]> {
    return this.gatewayConversation!.commit(async (tx) => {
      const doc = await tx.doc(AskQuestionsDoc, conversationId);
      return pendingQuestionViews(doc, Date.now()).views;
    }, this.scope.context);
  }

  /**
   * Pending host interruption notices for this attached CLI chat. They are ordinary bounded outbox
   * records the same channel-neutral store uses for scheduled results; this surface only projects the
   * host-notice ids and text, and reads no transcript or other chat's record.
   */
  private async pendingHostNotices(sessionKey: string): Promise<{ readonly id: string; readonly text: string }[]> {
    const outbox = this.options.gateway.cronOutbox;
    if (outbox === undefined) return [];
    let records;
    try {
      records = await outbox.list(sessionKey, this.scope.context);
    } catch {
      // A notice is a side channel; an unreadable outbox must not prevent the terminal attaching.
      return [];
    }
    return records
      .filter((record) => record.status === "pending" && isTurnInterruptionNotice(record)
        && typeof record.text === "string" && record.text.trim() !== "")
      .slice(0, LOCAL_PROTOCOL_LIMITS.maxNoticeIds)
      .map((record) => ({ id: record.id, text: record.text }));
  }

  /** Mark exactly the attached chat's interruption notices delivered after the terminal printed them. */
  private async ackHostNotices(ids: readonly string[]): Promise<void> {
    const outbox = this.options.gateway.cronOutbox;
    const sessionKey = this.sessionKey;
    if (outbox === undefined || sessionKey === undefined) return;
    for (const id of ids) {
      if (!isTurnInterruptionNotice({ id })) continue;
      try {
        await outbox.update(sessionKey, id, (entry) => {
          if (entry.status !== "pending") return;
          entry.status = "delivered";
          entry.settledAt = Date.now();
          delete entry.error;
        }, this.scope.context);
      } catch {
        // Leave it pending: the next attach shows it again instead of losing the notice.
      }
    }
  }

  /**
   * Owner-scoped MCP management is part of the same authenticated local attach: it is the gateway's
   * own owner surface, never a model tool and never a second runtime. Absent means this gateway was
   * opened without an on-disk configuration file, so it has nothing to write.
   */
  private mcpAdmin(): GatewayMcpAdmin {
    return consoleOrRefuse(this.options.gateway.mcpAdmin, "MCP management is unavailable in this gateway");
  }

  /**
   * Owner scheduling controls come from the gateway itself, so the local terminal never re-derives
   * an origin or an owner: it only names a mapped chat. Absent means cron is disabled here.
   */
  private cronOperator(): CronOperator {
    return consoleOrRefuse(this.options.gateway.cronOperator, "scheduling is not enabled in this gateway");
  }

  /**
   * Owner app-channel controls come from the running adapter through the gateway's registry, so
   * this terminal never creates a device or a pairing code itself. Absent means the app channel is
   * not running (or not configured) in this gateway.
   */
  private appConsole(): AppConsole {
    return consoleOrRefuse(this.options.gateway.appConsole?.console(), "the app channel is not running in this gateway");
  }

  /** The attached conversation is the digest origin; no other conversation is addressable here. */
  private digestWriter(): MemoryDigestWriter {
    const conversation = this.gatewayConversation!;
    return {
      id: conversation.id,
      commit: (change, context) => conversation.commit(change, context),
    };
  }

  private async startWatch(): Promise<LocalResult<"watch">> {
    if (this.surface === undefined) throw new LocalRequestError("unavailable", "attach must be the first request");
    await this.watch?.stop().catch(() => undefined);
    const watch = await this.surface.watch(this.scope.context);
    this.watch = watch;
    watch.start(async (snapshot) => {
      if (this.finished) return;
      this.send({ event: "snapshot", snapshot });
    });
    // The terminal never replays an initial snapshot; this handshake only confirms
    // the subscription without claiming unseen history.
    return {};
  }

  private async submit(params: unknown): Promise<{ readonly id: number }> {
    if (this.surface === undefined) throw new LocalRequestError("unavailable", "attach must be the first request");
    const record = optionalParams(params, ["content"]);
    const content = requireString(record, "content", LOCAL_PROTOCOL_LIMITS.maxInputChars);
    return observeOperation("gateway.local.submit", { "conversation.id": this.gatewayConversation!.id }, async (span) => ({
      id: (await this.admit(content, span)).id,
    }));
  }

  /**
   * Admit one input on the attached surface and start observing its settlement. The submission is
   * durably the gateway's; this only tracks it for the local `submissionStatus`/`settled` reply.
   */
  private async admit(content: TerminalInput, span: TelemetrySpan): Promise<TerminalSubmission> {
    const submission = await this.surface!.submit(content, withTelemetry(span, this.scope.context));
    this.submissions.set(submission.id, submission);
    this.observe(submission, span);
    return submission;
  }

  /**
   * Store one operator-named local file through the gateway's own media store, then
   * admit the path-only turn like any other input. The path stays operator input; the
   * model receives only the stored workspace-relative locator and bounded metadata,
   * never image content or an automatic vision/transcription call.
   */
  private async submitAttachment(params: unknown): Promise<LocalResult<"submitAttachment">> {
    if (this.surface === undefined) throw new LocalRequestError("unavailable", "attach must be the first request");
    const ingress = this.options.attachments;
    if (ingress === undefined) {
      throw new LocalRequestError("unavailable", "local attachments are not configured");
    }
    const record = strictParams(params, ["path", "content"]);
    const path = requireString(record, "path", LOCAL_PROTOCOL_LIMITS.maxAttachmentPathChars);
    const content = optionalString(record, "content", LOCAL_PROTOCOL_LIMITS.maxInputChars);

    let prepared: LocalAttachment;
    try {
      prepared = await observeOperation("gateway.local.attachment.prepare", {
        "conversation.id": this.gatewayConversation!.id,
      }, () => prepareLocalAttachment(ingress.store, {
        path,
        ...(content === undefined ? {} : { text: content }),
        ...(this.scope.context.abortSignal === undefined ? {} : { signal: this.scope.context.abortSignal }),
      }));
    } catch (error) {
      if (this.scope.context.abortSignal?.aborted) throw error;
      if (error instanceof LocalAttachmentError) {
        throw new LocalRequestError(attachmentErrorCode(error.rejection), LOCAL_ATTACHMENT_ERROR_TEXT[error.rejection]);
      }
      throw new LocalRequestError("failed", "the attachment could not be prepared");
    }

    return observeOperation("gateway.local.submit", { "conversation.id": this.gatewayConversation!.id }, async (span) => {
      const submission = await this.admit(prepared.content, span);
      return {
        id: submission.id,
        attachment: { relativePath: prepared.relativePath, bytes: prepared.bytes },
      };
    });
  }

  private observe(submission: TerminalSubmission, parent: TelemetryContext = journalTelemetry): void {
    void observeOperation("gateway.local.settlement", {
      "conversation.id": this.gatewayConversation!.id, "submission.id": submission.id,
    }, async (span) => {
      const settlement = await submission.wait(this.scope.context);
      span.setAttributes({ status: settlement.status });
      return settlement;
    }, parent).then((settlement) => {
      if (this.finished) return;
      this.submissions.delete(submission.id);
      this.settled.set(submission.id, settlement);
      this.settledOrder.push(submission.id);
      while (this.settledOrder.length > LOCAL_PROTOCOL_LIMITS.maxPendingSnapshots * 4) {
        const oldest = this.settledOrder.shift();
        if (oldest !== undefined) this.settled.delete(oldest);
      }
      this.send({ event: "settled", id: submission.id, settlement });
    }).catch(() => {
      // A disconnected or failed observer settles only the local wait; the
      // durably admitted submission keeps its own gateway-side lifecycle.
    });
  }

  private async submissionStatus(params: unknown): Promise<{ readonly status: string }> {
    const record = strictParams(params, ["id"]);
    const id = requireInteger(record, "id", 1, LOCAL_PROTOCOL_LIMITS.maxEntryId);
    const cached = this.settled.get(id);
    if (cached !== undefined) return { status: cached.status };
    const submission = this.submissions.get(id);
    if (submission === undefined) throw new LocalRequestError("unavailable", "unknown submission");
    return { status: (await submission.status(this.scope.context)).status };
  }

  /**
   * Queue one line under the outbound bound. `flushed`, when given, runs once the line has been
   * handed to the OS (or failed); it is not called when this returns false.
   */
  private send(message: LocalServerMessage, flushed?: (error?: Error | null) => void): boolean {
    if (this.finished || this.socket.destroyed) return false;
    if (this.socket.writableLength > LOCAL_PROTOCOL_LIMITS.maxOutboundBytes) {
      this.shutdown();
      return false;
    }
    try {
      this.socket.write(`${JSON.stringify(message)}\n`, flushed);
      return true;
    } catch {
      this.shutdown();
      return false;
    }
  }

  private protocolFailure(message: string): void {
    this.send({ id: 0, error: { code: "invalid", message } });
    this.shutdown();
  }
}

function historySession(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0 || value.length > LOCAL_PROTOCOL_LIMITS.maxLabelChars) {
    throw new LocalRequestError("invalid", "session is not accepted");
  }
  return value;
}

/** One exact cron job id selector, shared by the operator reads that name a job. */
function jobIdParam(raw: unknown): string {
  return requireString(strictParams(raw, ["id"]), "id", CRON_OPERATOR_LIMITS.maxJobIdChars);
}

/** One console label selector, bounded exactly like the console's own label check. */
function labelParam(raw: unknown, optional = false): string {
  return requireString(optional ? optionalParams(raw, ["label"]) : strictParams(raw, ["label"]), "label", 40);
}

/** The console's optional label: absent keeps the console's own default. */
function optionalLabel(params: Record<string, unknown>): string | undefined {
  return params.label === undefined ? undefined : requireString(params, "label", 40);
}

/** One bounded entry-page selector, shared by the attached and history entry reads. */
function pageParams(params: Record<string, unknown>) {
  return {
    query: entryQuery(params.query),
    limit: requireInteger(params, "limit", 1, LOCAL_PROTOCOL_LIMITS.maxEntryPage),
    cursor: optionalCursor(params, "cursor") as Cursor | undefined,
  };
}

function modelSelection(value: unknown): GatewayModelSelectionRequest {
  const record = strictParams(value, ["provider", "modelId", "thinkingLevel"]);
  const provider = requireString(record, "provider", LOCAL_PROTOCOL_LIMITS.maxLabelChars);
  const modelId = requireString(record, "modelId", LOCAL_PROTOCOL_LIMITS.maxLabelChars);
  if (record.thinkingLevel === undefined) return { provider, modelId };
  return {
    provider,
    modelId,
    thinkingLevel: requireString(record, "thinkingLevel", 32) as NonNullable<GatewayModelSelectionRequest["thinkingLevel"]>,
  };
}

function entryQuery(value: unknown): TerminalEntryQuery {
  if (value === undefined) return {};
  const record = strictParams(value, ["minEntryId", "maxEntryId", "order"]);
  const order = record.order;
  if (order !== undefined && order !== "ascending" && order !== "descending") {
    throw new LocalRequestError("invalid", "query order is not accepted");
  }
  return {
    ...(record.minEntryId === undefined
      ? {}
      : { minEntryId: requireInteger(record, "minEntryId", 1, LOCAL_PROTOCOL_LIMITS.maxEntryId) as EntryId }),
    ...(record.maxEntryId === undefined
      ? {}
      : { maxEntryId: requireInteger(record, "maxEntryId", 1, LOCAL_PROTOCOL_LIMITS.maxEntryId) as EntryId }),
    ...(order === undefined ? {} : { order }),
  };
}

function historyQuery(value: unknown): HistoryQuery {
  const record = strictParams(value, ["text", "scope", "roles", "limit", "cursor"]);
  const scope = record.scope;
  if (scope !== undefined && scope !== "messages" && scope !== "tools" && scope !== "all") {
    throw new LocalRequestError("invalid", "search scope is not accepted");
  }
  let roles: ("user" | "assistant")[] | undefined;
  if (record.roles !== undefined) {
    if (!Array.isArray(record.roles) || record.roles.length === 0 || record.roles.length > 2) {
      throw new LocalRequestError("invalid", "search roles are not accepted");
    }
    roles = record.roles.map((role) => {
      if (role !== "user" && role !== "assistant") throw new LocalRequestError("invalid", "search roles are not accepted");
      return role;
    });
  }
  const query: { -readonly [K in keyof HistoryQuery]?: HistoryQuery[K] } = {};
  if (record.text !== undefined) query.text = requireString(record, "text", 500);
  if (scope !== undefined) query.scope = scope;
  if (roles !== undefined) query.roles = roles;
  if (record.limit !== undefined) query.limit = requireInteger(record, "limit", 1, LOCAL_PROTOCOL_LIMITS.maxHistoryLimit);
  if (record.cursor !== undefined) query.cursor = optionalCursor(record, "cursor") as unknown as NonNullable<HistoryQuery["cursor"]>;
  return query as HistoryQuery;
}

function episodeQuery(value: unknown): HistoryEpisodeQuery {
  if (value === undefined) return {};
  const record = strictParams(value, ["limit", "before"]);
  return {
    ...(record.limit === undefined ? {} : { limit: requireInteger(record, "limit", 1, 50) }),
    ...(record.before === undefined
      ? {}
      : { before: requireInteger(record, "before", 1, LOCAL_PROTOCOL_LIMITS.maxEntryId) as EntryId }),
  };
}

/** Fixed, value-free attachment refusals; the operator's path never enters the error text. */
const LOCAL_ATTACHMENT_ERROR_TEXT: Record<LocalAttachmentRejection, string> = {
  path: "attachment path must be an absolute path without control characters",
  unreadable: "attachment file could not be read",
  "too-large": "attachment exceeds the configured size limit",
  empty: "attachment file is empty",
  "store-failed": "attachment could not be stored in the workspace media directory",
};

function attachmentErrorCode(rejection: LocalAttachmentRejection): "invalid" | "failed" {
  return rejection === "unreadable" || rejection === "store-failed" ? "failed" : "invalid";
}

const ACP_SESSION_ID_PATTERN = /^acp_[0-9a-f]{24}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeStrictBase64(raw: string): Buffer | undefined {
  const compact = raw.replace(/\s+/g, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    return undefined;
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.byteLength === 0) return undefined;
  return buf;
}

function parseAcpMcpServerSpecs(raw: unknown): readonly AcpClientMcpServerSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new LocalRequestError("invalid", "mcpServers must be an array");
  return raw.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new LocalRequestError("invalid", "mcpServers entry must be an object");
    }
    const item = entry as Record<string, unknown>;
    const type = item.type;
    if (type === "http") {
      const checked = strictParams(item, ["type", "name", "url", "headers"]);
      const name = requireString(checked, "name", 64);
      const url = requireString(checked, "url", 2_048);
      const headersRaw = checked.headers ?? [];
      if (!Array.isArray(headersRaw)) throw new LocalRequestError("invalid", "mcpServers headers must be an array");
      const headers = headersRaw.map((h) => {
        const pair = strictParams(h, ["name", "value"]);
        return {
          name: requireString(pair, "name", 128),
          value: requireString(pair, "value", 8_192),
        };
      });
      return { type: "http", name, url, headers } as const;
    }
    if (type === undefined || type === "stdio") {
      const checked = strictParams(item, ["type", "name", "command", "args", "env"]);
      const name = requireString(checked, "name", 64);
      const command = requireString(checked, "command", 1_024);
      const argsRaw = checked.args ?? [];
      if (!Array.isArray(argsRaw)) throw new LocalRequestError("invalid", "mcpServers args must be an array");
      const args = argsRaw.map((a) => {
        if (typeof a !== "string" || a.length > 2_048) throw new LocalRequestError("invalid", "mcpServers arg is invalid");
        return a;
      });
      const envRaw = checked.env ?? [];
      if (!Array.isArray(envRaw)) throw new LocalRequestError("invalid", "mcpServers env must be an array");
      const env = envRaw.map((e) => {
        const pair = strictParams(e, ["name", "value"]);
        const envName = requireString(pair, "name", 128);
        const envVal = typeof pair.value === "string" && pair.value.length <= 8_192
          ? pair.value
          : (() => { throw new LocalRequestError("invalid", "mcpServers env value is invalid"); })();
        return { name: envName, value: envVal };
      });
      return { type: "stdio", name, command, args, env } as const;
    }
    throw new LocalRequestError("invalid", "unsupported mcpServers transport type");
  });
}


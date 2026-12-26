import type { Readable, Writable } from "node:stream";
import type { Context } from "@earendil-works/chord";
import { withAbortSignal } from "@earendil-works/chord/context";
import { connectLocalAcpGateway, LocalRemoteError, type LocalAcpSessionClient } from "./client.js";
import { LocalGatewayError } from "./protocol.js";
import type { AcpClientMcpServerSpec } from "../../integrations/acp/session-mcp.js";
import type { GatewayModelList } from "../../channels/contracts.js";
import type { AskOptionId, AskQuestionView } from "../../shared/questions/index.js";
import { renderQuestionText } from "../../shared/questions/index.js";
import type { TerminalSnapshot, TerminalToolEvent, TerminalWatch } from "../terminal/conversation.js";
import {
  ACP_JSONRPC_ERRORS,
  ACP_PROTOCOL_VERSION,
  AcpRpcError,
  acpToolKindFor,
  parseInitializeParams,
  parseSessionCancelParams,
  parseSessionCloseParams,
  parseSessionLoadParams,
  parseSessionNewParams,
  parseSessionPromptParams,
  parseSetConfigOptionParams,
  type AcpConfigOption,
  type AcpInitializeResult,
  type AcpPermissionOption,
  type AcpRequestPermissionParams,
  type AcpSessionLoadResult,
  type AcpSessionNewResult,
  type AcpSessionPromptResult,
  type AcpSessionUpdate,
  type AcpSetConfigOptionResult,
  type AcpStopReason,
} from "../../integrations/acp/protocol.js";
import { validExternalSessionId, validT3ThreadId } from "../../integrations/acp/project-context.js";
import { createAcpStdioTransport, type AcpStdioTransport } from "../../integrations/acp/stdio.js";

/**
 * ACP (Agent Client Protocol) v1 stdio adapter over Pedellus's private local gateway socket.
 *
 * This process is strictly a thin protocol adapter, never a second runtime:
 * - Connects each ACP session to the already-running gateway over `gateway.sock`.
 * - Preserves Pedellus's permanent workspace, memory, skills, Durable transcript and policy.
 * - Streams incremental assistant text and bounded live tool updates without duplication.
 * - Replays bounded history on `session/load` without re-submitting prompts.
 * - Bridges interactive owner questions & approvals via `session/request_permission`.
 * - Exits cleanly on stdin EOF without terminating the gateway or aborting durable work.
 */

export interface RunAcpAdapterOptions {
  readonly socketPath: string;
  readonly input: Readable;
  readonly output: Writable;
  readonly errorOutput?: Writable;
  /** Whether the loaded config enables `acp.clientMcp.enabled` (controls `mcpCapabilities`). */
  readonly clientMcpEnabled?: boolean;
  readonly context: Context;
}

const HISTORY_REPLAY_MAX_PAGES = 5;
const HISTORY_REPLAY_PAGE_SIZE = 200;

interface ActiveTurnState {
  submissionId: number | undefined;
  emittedTaskId: number | undefined;
  emittedAttempt: number | undefined;
  emittedText: string;
  readonly emittedTools: Map<string, { status: TerminalToolEvent["status"]; summary?: string }>;
  cancelled: boolean;
}

interface ActiveAcpSession {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly externalSessionId?: string;
  readonly t3ThreadId?: string;
  readonly mcpServers: readonly AcpClientMcpServerSpec[];
  client: LocalAcpSessionClient;
  watch: TerminalWatch;
  activeTurn: ActiveTurnState | undefined;
}

function modelConfigOptions(list: GatewayModelList): AcpConfigOption[] {
  if (list.presets !== undefined && list.presets.length > 0) {
    const matchedPreset = list.presets.find((p) =>
      p.provider === list.selected.provider
      && p.modelId === list.selected.modelId
      && (p.thinkingLevel ?? "off") === list.selected.thinkingLevel,
    );
    const currentValue = matchedPreset?.name ?? list.defaultPreset ?? list.presets[0]!.name;
    return [{
      id: "model",
      name: "Model",
      description: "Configured Pedellus model preset",
      category: "model",
      type: "select",
      currentValue,
      options: list.presets.map((preset) => ({
        value: preset.name,
        name: preset.name,
        description: `${preset.provider}/${preset.modelId}${preset.thinkingLevel ? ` (${preset.thinkingLevel})` : ""}`,
      })),
    }];
  }
  if (list.models.length > 0) {
    const currentValue = `${list.selected.provider}/${list.selected.modelId}`;
    return [{
      id: "model",
      name: "Model",
      description: "Allowed Pedellus model",
      category: "model",
      type: "select",
      currentValue,
      options: list.models.map((m) => ({
        value: `${m.provider}/${m.modelId}`,
        name: m.name || `${m.provider}/${m.modelId}`,
        description: `${m.provider}/${m.modelId}`,
      })),
    }];
  }
  return [];
}

function isDisconnectedGatewayError(error: unknown): boolean {
  if (error instanceof LocalGatewayError) return error.reason === "unavailable";
  if (error instanceof Error) {
    return error.message === "local gateway connection closed"
      || error.message === "local gateway connection failed"
      || error.message === "local gateway connection is closed";
  }
  return false;
}

function mapLocalErrorToRpc(error: unknown): AcpRpcError {
  if (error instanceof AcpRpcError) return error;
  if (error instanceof LocalRemoteError) {
    if (error.code === "invalid") return new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, error.message);
    if (error.code === "busy") return new AcpRpcError(ACP_JSONRPC_ERRORS.invalidRequest, error.message);
    return new AcpRpcError(ACP_JSONRPC_ERRORS.internalError, error.message);
  }
  if (error instanceof LocalGatewayError) {
    return new AcpRpcError(ACP_JSONRPC_ERRORS.internalError, error.message);
  }
  if (error instanceof Error && error.name === "ConversationBusy") {
    return new AcpRpcError(ACP_JSONRPC_ERRORS.invalidRequest, "Session is busy");
  }
  return new AcpRpcError(ACP_JSONRPC_ERRORS.internalError, "Gateway operation failed");
}

function permissionOptionKind(label: string): AcpPermissionOption["kind"] {
  const lower = label.toLowerCase();
  if (/\b(deny|reject|cancel|no)\b/.test(lower)) return "reject_once";
  if (/\balways\b/.test(lower)) return "allow_always";
  return "allow_once";
}

function parsePermissionOutcome(raw: unknown): { readonly optionId?: string; readonly cancelled: boolean } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { cancelled: true };
  const record = raw as Record<string, unknown>;
  const outcome = record.outcome;
  if (outcome !== null && typeof outcome === "object" && !Array.isArray(outcome)) {
    const inner = outcome as Record<string, unknown>;
    if (inner.outcome === "selected" && typeof inner.optionId === "string") {
      return { optionId: inner.optionId, cancelled: false };
    }
  }
  return { cancelled: true };
}

export async function runAcpAdapter(options: RunAcpAdapterOptions): Promise<void> {
  const stop = new AbortController();
  const context = withAbortSignal(stop.signal, options.context);
  const sessions = new Map<string, ActiveAcpSession>();
  let initialized = false;
  let transport!: AcpStdioTransport;

  const emitUpdate = (sessionId: string, update: AcpSessionUpdate): void => {
    transport.notify("session/update", { sessionId, update });
  };

  const handleSnapshot = (session: ActiveAcpSession, snapshot: TerminalSnapshot): void => {
    const turn = session.activeTurn;
    if (turn === undefined || turn.submissionId === undefined) return;
    const run = snapshot.run;
    if (run === undefined || !run.inputs.includes(turn.submissionId)) return;

    // Emit bounded, deduplicated tool call lifecycle updates for this active run.
    for (const tool of run.tools ?? []) {
      const prev = turn.emittedTools.get(tool.id);
      if (prev === undefined) {
        turn.emittedTools.set(tool.id, { status: tool.status, ...(tool.summary === undefined ? {} : { summary: tool.summary }) });
        emitUpdate(session.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: tool.id,
          title: tool.name,
          name: tool.name,
          kind: acpToolKindFor(tool.name),
          status: tool.status,
        });
        if (tool.summary !== undefined && (tool.status === "completed" || tool.status === "failed")) {
          emitUpdate(session.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: tool.id,
            status: tool.status,
            content: [{ type: "content", content: { type: "text", text: tool.summary } }],
          });
        }
      } else if (prev.status !== tool.status || prev.summary !== tool.summary) {
        turn.emittedTools.set(tool.id, { status: tool.status, ...(tool.summary === undefined ? {} : { summary: tool.summary }) });
        emitUpdate(session.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: tool.id,
          status: tool.status,
          ...(tool.summary === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: tool.summary } }] }),
        });
      }
    }

    // Stream incremental assistant text per generation round (`run.taskId`) without duplicating
    // text on repeated snapshots or dropping post-tool / retried generation text.
    const gen = run.generation;
    if (gen !== undefined) {
      if (turn.emittedTaskId !== run.taskId) {
        // New post-tool generation round: separate cleanly if the prior round streamed text.
        const hadPriorText = turn.emittedTaskId !== undefined && turn.emittedText.length > 0;
        turn.emittedTaskId = run.taskId;
        turn.emittedAttempt = gen.attempt;
        turn.emittedText = gen.text;
        if (gen.text.length > 0) {
          emitUpdate(session.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: hadPriorText ? `\n\n${gen.text}` : gen.text },
          });
        }
      } else if (turn.emittedAttempt !== gen.attempt) {
        turn.emittedAttempt = gen.attempt;
        if (gen.text.startsWith(turn.emittedText)) {
          const delta = gen.text.slice(turn.emittedText.length);
          turn.emittedText = gen.text;
          if (delta.length > 0) {
            emitUpdate(session.sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: delta },
            });
          }
        } else if (gen.text.length > 0) {
          // Divergent retry attempt: emit the new attempt's text rather than dropping it.
          const prefix = turn.emittedText.length > 0 ? "\n" : "";
          turn.emittedText = gen.text;
          emitUpdate(session.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `${prefix}${gen.text}` },
          });
        } else {
          turn.emittedText = "";
        }
      } else if (gen.text.length > turn.emittedText.length && gen.text.startsWith(turn.emittedText)) {
        const delta = gen.text.slice(turn.emittedText.length);
        turn.emittedText = gen.text;
        emitUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
        });
      }
    }
  };

  const deliverQuestionToClient = (session: ActiveAcpSession, question: AskQuestionView): void => {
    const params: AcpRequestPermissionParams = {
      sessionId: session.sessionId,
      toolCall: {
        toolCallId: question.id,
        title: question.question,
        kind: "other",
        status: "pending",
      },
      options: question.options.map((opt) => ({
        optionId: opt.id,
        name: opt.description ? `${opt.label} — ${opt.description}` : opt.label,
        kind: permissionOptionKind(opt.label),
      })),
    };
    void transport.request("session/request_permission", params, stop.signal).then(async (raw) => {
      const parsed = parsePermissionOutcome(raw);
      if (parsed.cancelled || parsed.optionId === undefined) {
        // Immediately cancel an in-flight approval so the blocked tool does not hang until TTL.
        await session.client.cancelApproval(question.id, context).catch(() => undefined);
        return;
      }
      const optId = parsed.optionId;
      if (optId !== "a" && optId !== "b" && optId !== "c" && optId !== "d") {
        await session.client.cancelApproval(question.id, context).catch(() => undefined);
        return;
      }
      // Resolve an in-flight approval (tool classifier / MCP elicitation) if pending for this session.
      // Durable `ask_user` questions stay on the normal `session/prompt` turn flow so answers are
      // never submitted unstreamed or raced with the client's next prompt.
      await session.client.resolveApproval(question.id, optId as AskOptionId, context).catch(() => false);
    }).catch(async () => {
      // Client does not support session/request_permission or rejected it: cancel any in-flight
      // approval immediately and render the question as a bounded text fallback.
      await session.client.cancelApproval(question.id, context).catch(() => undefined);
      const rendered = renderQuestionText(question, "cli", Date.now());
      emitUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `\n${rendered}\n` },
      });
    });
  };

  const attachSession = async (
    client: LocalAcpSessionClient,
    replayHistory: boolean,
    meta: {
      readonly cwd?: string;
      readonly externalSessionId?: string;
      readonly t3ThreadId?: string;
      readonly mcpServers: readonly AcpClientMcpServerSpec[];
    },
  ): Promise<ActiveAcpSession> => {
    // If this adapter already holds a handle for the same sessionId, close the stale one first.
    const prior = sessions.get(client.sessionId);
    if (prior !== undefined) {
      sessions.delete(client.sessionId);
      await prior.watch.stop().catch(() => undefined);
      await prior.client.close().catch(() => undefined);
    }

    if (replayHistory) {
      // Fetch the newest bounded window (`descending`) and replay in chronological order so
      // long-lived sessions keep recent context instead of truncating at the oldest entries.
      const collected = [];
      let cursor: Parameters<LocalAcpSessionClient["entries"]>[2];
      for (let pageIndex = 0; pageIndex < HISTORY_REPLAY_MAX_PAGES; pageIndex++) {
        const page = await client.entries({ order: "descending" }, HISTORY_REPLAY_PAGE_SIZE, cursor, context);
        collected.push(...page.items);
        if (page.next === undefined) break;
        cursor = page.next;
      }
      collected.reverse();
      for (const entry of collected) {
        for (const msg of entry.messages) {
          if (msg.role === "user" && msg.text.length > 0) {
            emitUpdate(client.sessionId, {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: msg.text },
            });
          } else if (msg.role === "assistant") {
            if (msg.text.length > 0) {
              emitUpdate(client.sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: msg.text },
              });
            }
            if (msg.toolCalls !== undefined) {
              for (let idx = 0; idx < msg.toolCalls.length; idx++) {
                const tc = msg.toolCalls[idx]!;
                emitUpdate(client.sessionId, {
                  sessionUpdate: "tool_call",
                  toolCallId: `hist_${entry.id}_${idx}`,
                  title: tc.name,
                  name: tc.name,
                  kind: acpToolKindFor(tc.name),
                  status: "completed",
                });
              }
            }
          }
        }
      }
    }

    const watch = await client.watch(context);
    const session: ActiveAcpSession = {
      sessionId: client.sessionId,
      ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
      ...(meta.externalSessionId === undefined ? {} : { externalSessionId: meta.externalSessionId }),
      ...(meta.t3ThreadId === undefined ? {} : { t3ThreadId: meta.t3ThreadId }),
      mcpServers: meta.mcpServers,
      client,
      watch,
      activeTurn: undefined,
    };
    sessions.set(client.sessionId, session);
    watch.start(async (snapshot) => {
      handleSnapshot(session, snapshot);
    });
    client.onAskQuestion = (question) => deliverQuestionToClient(session, question);
    if (client.pendingNotices.length > 0) {
      await client.ackNotices(client.pendingNotices.map((n) => n.id), context).catch(() => undefined);
    }
    return session;
  };

  /** Re-attach an existing ACP session transparently after a gateway restart closed the socket. */
  const reconnectSession = async (session: ActiveAcpSession): Promise<void> => {
    await session.watch.stop().catch(() => undefined);
    await session.client.close().catch(() => undefined);
    const freshClient = await connectLocalAcpGateway({
      socketPath: options.socketPath,
      create: false,
      sessionId: session.sessionId,
      ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
      ...(session.externalSessionId === undefined ? {} : { externalSessionId: session.externalSessionId }),
      ...(session.t3ThreadId === undefined ? {} : { t3ThreadId: session.t3ThreadId }),
      ...(session.mcpServers.length === 0 ? {} : { mcpServers: session.mcpServers }),
      context,
    });
    try {
      const freshWatch = await freshClient.watch(context);
      session.client = freshClient;
      session.watch = freshWatch;
      freshWatch.start(async (snapshot) => {
        handleSnapshot(session, snapshot);
      });
      freshClient.onAskQuestion = (question) => deliverQuestionToClient(session, question);
      if (freshClient.pendingNotices.length > 0) {
        await freshClient.ackNotices(freshClient.pendingNotices.map((n) => n.id), context).catch(() => undefined);
      }
    } catch (error) {
      await freshClient.close().catch(() => undefined);
      throw error;
    }
  };

  const fetchConfigOptions = async (client: LocalAcpSessionClient): Promise<AcpConfigOption[]> => {
    try {
      return modelConfigOptions(await client.listModels(context));
    } catch {
      return [];
    }
  };

  transport = createAcpStdioTransport(
    options.input,
    options.output,
    {
      async onRequest(method, rawParams): Promise<unknown> {
        if (method === "initialize") {
          parseInitializeParams(rawParams);
          initialized = true;
          const result: AcpInitializeResult = {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              ...(options.clientMcpEnabled === true ? { mcpCapabilities: { http: true } } : {}),
            },
            agentInfo: {
              name: "pedellus",
              title: "Pedellus",
              version: "0.1.0",
            },
            authMethods: [],
          };
          return result;
        }

        if (!initialized) {
          throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidRequest, "initialize must be called before session methods");
        }

        if (method === "session/new") {
          const params = parseSessionNewParams(rawParams);
          const externalSessionId = validExternalSessionId(process.env.SESH_SESSION_ID);
          const t3ThreadId = validT3ThreadId(process.env.T3CODE_THREAD_ID);
          let client: LocalAcpSessionClient;
          try {
            client = await connectLocalAcpGateway({
              socketPath: options.socketPath,
              create: true,
              ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
              ...(externalSessionId === undefined ? {} : { externalSessionId }),
              ...(t3ThreadId === undefined ? {} : { t3ThreadId }),
              ...(params.mcpServers.length === 0 ? {} : { mcpServers: params.mcpServers }),
              context,
            });
          } catch (error) {
            throw mapLocalErrorToRpc(error);
          }
          try {
            await attachSession(client, false, {
              ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
              ...(externalSessionId === undefined ? {} : { externalSessionId }),
              ...(t3ThreadId === undefined ? {} : { t3ThreadId }),
              mcpServers: params.mcpServers,
            });
            const configOptions = await fetchConfigOptions(client);
            const result: AcpSessionNewResult = {
              sessionId: client.sessionId,
              ...(configOptions.length > 0 ? { configOptions } : {}),
            };
            return result;
          } catch (error) {
            await client.close().catch(() => undefined);
            throw mapLocalErrorToRpc(error);
          }
        }

        if (method === "session/load") {
          const params = parseSessionLoadParams(rawParams);
          const externalSessionId = validExternalSessionId(process.env.SESH_SESSION_ID);
          const t3ThreadId = validT3ThreadId(process.env.T3CODE_THREAD_ID);
          let client: LocalAcpSessionClient;
          try {
            client = await connectLocalAcpGateway({
              socketPath: options.socketPath,
              create: false,
              sessionId: params.sessionId,
              ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
              ...(externalSessionId === undefined ? {} : { externalSessionId }),
              ...(t3ThreadId === undefined ? {} : { t3ThreadId }),
              ...(params.mcpServers.length === 0 ? {} : { mcpServers: params.mcpServers }),
              context,
            });
          } catch (error) {
            throw mapLocalErrorToRpc(error);
          }
          try {
            await attachSession(client, true, {
              ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
              ...(externalSessionId === undefined ? {} : { externalSessionId }),
              ...(t3ThreadId === undefined ? {} : { t3ThreadId }),
              mcpServers: params.mcpServers,
            });
            const configOptions = await fetchConfigOptions(client);
            const result: AcpSessionLoadResult = {
              ...(configOptions.length > 0 ? { configOptions } : {}),
            };
            return result;
          } catch (error) {
            await client.close().catch(() => undefined);
            throw mapLocalErrorToRpc(error);
          }
        }

        if (method === "session/prompt") {
          const params = parseSessionPromptParams(rawParams);
          const session = sessions.get(params.sessionId);
          if (session === undefined) {
            throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "unknown ACP session");
          }
          if (session.activeTurn !== undefined) {
            throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidRequest, "a prompt turn is already active for this session");
          }
          // Reserve the active turn slot synchronously before awaiting submit so concurrent
          // session/prompt calls are rejected and early session/cancel signals are never lost.
          const turn: ActiveTurnState = {
            submissionId: undefined,
            emittedTaskId: undefined,
            emittedAttempt: undefined,
            emittedText: "",
            emittedTools: new Map(),
            cancelled: false,
          };
          session.activeTurn = turn;
          try {
            const submitOnce = () => params.prompt.length === 1 && params.prompt[0]!.type === "text"
              ? session.client.submit(params.prompt[0]!.text, context)
              : session.client.submitMultimodal(params.prompt, context);
            let submission;
            try {
              submission = await submitOnce();
            } catch (error) {
              if (!isDisconnectedGatewayError(error) || turn.cancelled) throw error;
              await reconnectSession(session);
              submission = await submitOnce();
            }
            turn.submissionId = submission.id;
            if (turn.cancelled) {
              await session.client.abort(context).catch(() => undefined);
            }
            const settlement = await submission.wait(context);
            if (turn.cancelled) {
              return { stopReason: "cancelled" } satisfies AcpSessionPromptResult;
            }
            if (settlement.status === "done" && settlement.answer !== undefined) {
              const answer = await session.client.answer(settlement.answer, context);
              const finalText = answer.text;
              if (finalText.length > 0) {
                if (turn.emittedText.length === 0) {
                  emitUpdate(session.sessionId, {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: finalText },
                  });
                } else if (finalText.startsWith(turn.emittedText)) {
                  if (finalText.length > turn.emittedText.length) {
                    emitUpdate(session.sessionId, {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: finalText.slice(turn.emittedText.length) },
                    });
                  }
                } else {
                  // A newer post-tool round or divergent retry settled without matching the prior
                  // round's streamed prefix; emit the settled answer instead of dropping it.
                  emitUpdate(session.sessionId, {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `\n\n${finalText}` },
                  });
                }
              } else if (turn.emittedText.length === 0 && answer.stopReason !== "aborted") {
                // Model completed cleanly with zero visible text (e.g. silent ack on a routine
                // child report). Emit a minimal acknowledgement so ACP clients like Sesh do not
                // treat a clean empty reply as a failed model call.
                emitUpdate(session.sessionId, {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "(noted)" },
                });
              }
              let stopReason: AcpStopReason = "end_turn";
              if (answer.stopReason === "aborted") stopReason = "cancelled";
              else if (answer.stopReason === "length") stopReason = "max_tokens";
              return { stopReason } satisfies AcpSessionPromptResult;
            }
            if (settlement.reason === "aborted" || settlement.reason === "cancelled") {
              return { stopReason: "cancelled" } satisfies AcpSessionPromptResult;
            }
            throw new AcpRpcError(ACP_JSONRPC_ERRORS.internalError, "Turn ended without an answer");
          } catch (error) {
            if (turn.cancelled) return { stopReason: "cancelled" } satisfies AcpSessionPromptResult;
            throw mapLocalErrorToRpc(error);
          } finally {
            if (session.activeTurn === turn) session.activeTurn = undefined;
          }
        }

        if (method === "session/close") {
          const params = parseSessionCloseParams(rawParams);
          const session = sessions.get(params.sessionId);
          if (session === undefined) {
            throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "unknown ACP session");
          }
          sessions.delete(params.sessionId);
          // Closing an ACP session ends its current episode (`pi.reset`) so episode summaries and
          // memory digest process the discussion; ignore busy/empty failures cleanly.
          await session.client.reset(context).catch(() => undefined);
          await session.watch.stop().catch(() => undefined);
          await session.client.close().catch(() => undefined);
          return {};
        }

        if (method === "session/set_config_option") {
          const params = parseSetConfigOptionParams(rawParams);
          const session = sessions.get(params.sessionId);
          if (session === undefined) {
            throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "unknown ACP session");
          }
          if (params.configId !== "model") {
            throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, `unsupported configId "${params.configId}"`);
          }
          const applyModelSelection = async (): Promise<void> => {
            if (session.client.presets) {
              await session.client.selectModelPreset(params.value, context);
            } else {
              const slash = params.value.indexOf("/");
              if (slash <= 0 || slash === params.value.length - 1) {
                throw new AcpRpcError(ACP_JSONRPC_ERRORS.invalidParams, "model value must be provider/modelId");
              }
              await session.client.selectModel({
                provider: params.value.slice(0, slash),
                modelId: params.value.slice(slash + 1),
              }, context);
            }
          };
          try {
            try {
              await applyModelSelection();
            } catch (error) {
              if (!isDisconnectedGatewayError(error)) throw error;
              await reconnectSession(session);
              await applyModelSelection();
            }
          } catch (error) {
            throw mapLocalErrorToRpc(error);
          }
          const configOptions = await fetchConfigOptions(session.client);
          emitUpdate(session.sessionId, { sessionUpdate: "config_option_update", configOptions });
          return { configOptions } satisfies AcpSetConfigOptionResult;
        }

        throw new AcpRpcError(ACP_JSONRPC_ERRORS.methodNotFound, `Method not found: ${method}`);
      },

      async onNotification(method, rawParams): Promise<void> {
        if (method === "session/cancel") {
          if (!initialized) return;
          let params;
          try {
            params = parseSessionCancelParams(rawParams);
          } catch {
            return;
          }
          const session = sessions.get(params.sessionId);
          if (session === undefined) return;
          if (session.activeTurn !== undefined) session.activeTurn.cancelled = true;
          await session.client.abort(context).catch(() => undefined);
        }
      },
      onClose(): void {
        // Cancel local observation immediately on stdin EOF without aborting durable gateway work.
        stop.abort();
      },
    },
    context.abortSignal,
  );

  try {
    await transport.closed;
  } finally {
    stop.abort();
    const active = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(active.map(async (session) => {
      await session.watch.stop().catch(() => undefined);
      await session.client.close().catch(() => undefined);
    }));
  }
}

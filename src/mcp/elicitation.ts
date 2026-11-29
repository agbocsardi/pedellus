/**
 * Stateless MCP Form Elicitation (2026-07-28 MRTR) for Streamable HTTP servers.
 *
 * Google Workspace `/mcp/v1` servers return `resultType: "input_required"` with an
 * `elicitation/create` (`mode: "form"`) challenge when a tool call requires owner approval (for
 * example reading external emails, accessing shared calendars, or sending messages). This module:
 *
 * - builds the required `2026-07-28` request headers and `_meta` capability envelope;
 * - extracts single-enum form prompts from `InputRequiredResult`;
 * - delivers those choices to the calling chat's live owner surface via Pedellus's existing
 *   `AskQuestionsDoc` / `AskSurfaceRegistry` cards (PWA buttons, Telegram inline keyboards, CLI);
 * - intercepts the owner's button tap so it resolves the in-flight tool call directly without
 *   spawning a separate chat turn, then replays `tools/call` with `requestState` + `inputResponses`.
 */
import type { Context } from "@earendil-works/chord";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  ASK_OPTION_IDS,
  ASK_USER_LIMITS,
  AskQuestionsDoc,
  admitQuestionRecords,
  buildQuestionRecords,
  markQuestionDelivered,
  markQuestionDeliveryFailed,
  markQuestionDeliveryUnknown,
  questionView,
  sanitizeAskText,
  type AskOptionId,
} from "../questions/ask.js";
import { AskDeliveryUnknown, type AskSurfaceRegistry } from "../questions/surface.js";

export const MCP_ELICITATION_PROTOCOL_VERSION = "2026-07-28";
export const MCP_ELICITATION_MAX_ROUNDS = 3;
export const MCP_ELICITATION_TTL_SECONDS = 180;

export interface McpElicitationOption {
  readonly value: string;
  readonly label: string;
}

export interface McpFormElicitationPrompt {
  readonly requestKey: string;
  readonly fieldKey: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly message: string;
  readonly questionTitle: string;
  readonly options: readonly McpElicitationOption[];
}

export type McpElicitationResponse =
  | { readonly action: "accept"; readonly content: Record<string, string> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };

export type McpElicitationPrompter = (
  prompt: McpFormElicitationPrompt,
  signal: AbortSignal | undefined,
) => Promise<McpElicitationResponse>;

export type McpElicitationHandler = (
  prompt: McpFormElicitationPrompt,
  api: ToolExecutionApi,
  context: Context,
) => Promise<McpElicitationResponse>;

export interface McpElicitationBroker {
  readonly handle: McpElicitationHandler;
  /** True while `questionId` belongs to a live in-flight MCP elicitation waiting for a tap. */
  isPending(questionId: string): boolean;
  /** Resolve a pending elicitation from a claimed button tap. Returns true when consumed. */
  resolve(questionId: string, optionId: AskOptionId): boolean;
  /** Cancel all waiting elicitations on gateway shutdown. */
  close(): void;
}

export interface McpElicitationBrokerOptions {
  readonly surfaces: AskSurfaceRegistry;
  readonly sessionKeyFor: (conversationId: ConversationId) => string | undefined;
  readonly isAuthorizedChat: (conversationId: ConversationId) => boolean;
  readonly ttlSeconds?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Per-request `_meta` envelope required for stateless 2026-07-28 MRTR elicitation calls. */
export function buildElicitationMeta(clientName = "pedellus", clientVersion = "0.1.0"): Record<string, unknown> {
  return {
    "io.modelcontextprotocol/protocolVersion": MCP_ELICITATION_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: clientName, version: clientVersion },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
}

/** Lightly strip Markdown syntax so card text stays clean across plain-text and button surfaces. */
function stripBasicMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

function extractOptions(fieldSchema: Record<string, unknown>): McpElicitationOption[] {
  let options: McpElicitationOption[] = [];
  if (Array.isArray(fieldSchema.enum)) {
    const enumNames = Array.isArray(fieldSchema.enumNames) ? fieldSchema.enumNames : [];
    options = fieldSchema.enum
      .filter((value): value is string => typeof value === "string" && value !== "")
      .map((value, index) => ({
        value,
        label: typeof enumNames[index] === "string" && enumNames[index].trim() !== ""
          ? enumNames[index].trim()
          : value,
      }));
  } else if (Array.isArray(fieldSchema.oneOf)) {
    for (const item of fieldSchema.oneOf) {
      if (!isRecord(item) || typeof item.const !== "string" || item.const === "") continue;
      const label = typeof item.title === "string" && item.title.trim() !== ""
        ? item.title.trim()
        : item.const;
      options.push({ value: item.const, label });
    }
  }
  if (options.length <= ASK_USER_LIMITS.maxOptions) return options;
  // Keep the primary allow choices plus the deny choice when a server offers more than 4 buttons.
  const deny = options.find((option) => option.value.startsWith("DENY"));
  const allows = options.filter((option) => !option.value.startsWith("DENY"));
  if (deny !== undefined) {
    return [...allows.slice(0, ASK_USER_LIMITS.maxOptions - 1), deny];
  }
  return options.slice(0, ASK_USER_LIMITS.maxOptions);
}

/**
 * Extract all `elicitation/create` (`mode: "form"`) prompts from a `tools/call` JSON-RPC result.
 * Returns `undefined` when the result is not an `input_required` elicitation response.
 */
export function extractFormElicitations(
  result: unknown,
  serverName: string,
  toolName: string,
): { readonly requestState?: string; readonly prompts: readonly McpFormElicitationPrompt[] } | undefined {
  if (!isRecord(result) || result.resultType !== "input_required") return undefined;
  const inputRequests = result.inputRequests;
  if (!isRecord(inputRequests)) return undefined;
  const prompts: McpFormElicitationPrompt[] = [];
  for (const [requestKey, request] of Object.entries(inputRequests)) {
    if (!isRecord(request) || request.method !== "elicitation/create") continue;
    const params = request.params;
    if (!isRecord(params) || params.mode !== "form") continue;
    const schema = params.requestedSchema;
    const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
    if (properties === undefined) continue;
    const first = Object.entries(properties)[0];
    if (first === undefined || !isRecord(first[1])) continue;
    const [fieldKey, fieldSchema] = first;
    const options = extractOptions(fieldSchema);
    if (options.length < ASK_USER_LIMITS.minOptions) continue;
    const message = typeof params.message === "string" && params.message.trim() !== ""
      ? stripBasicMarkdown(params.message.trim())
      : "Confirm this action.";
    const questionTitle = typeof fieldSchema.title === "string" && fieldSchema.title.trim() !== ""
      ? stripBasicMarkdown(fieldSchema.title.trim())
      : `Allow ${toolName}?`;
    prompts.push({
      requestKey,
      fieldKey,
      serverName,
      toolName,
      message,
      questionTitle,
      options,
    });
  }
  if (prompts.length === 0) return undefined;
  const requestState = typeof result.requestState === "string" ? result.requestState : undefined;
  return {
    ...(requestState === undefined ? {} : { requestState }),
    prompts,
  };
}

/** Parse either `application/json` or `text/event-stream` JSON-RPC response from a Streamable HTTP POST. */
export async function parseStreamableJsonRpcResponse(
  response: Response,
  expectedId: number,
): Promise<Record<string, unknown>> {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type === "application/json") {
    const body = await response.json();
    const list = Array.isArray(body) ? body : [body];
    const match = list.find((item) => isRecord(item) && item.id === expectedId) ?? list[0];
    if (!isRecord(match)) throw new Error("Invalid JSON-RPC response from MCP server");
    return match;
  }
  if (type === "text/event-stream") {
    const text = await response.text();
    const messages: Record<string, unknown>[] = [];
    let dataLines: string[] = [];
    const flush = (): void => {
      if (dataLines.length === 0) return;
      const joined = dataLines.join("\n").trim();
      dataLines = [];
      if (joined === "") return;
      try {
        const parsed = JSON.parse(joined);
        if (isRecord(parsed)) messages.push(parsed);
      } catch {
        // Ignore non-JSON SSE events such as keep-alives.
      }
    };
    for (const rawLine of text.split(/\r?\n/)) {
      if (rawLine === "") {
        flush();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    flush();
    const match = messages.find((item) => item.id === expectedId) ?? messages.at(-1);
    if (match === undefined) throw new Error("MCP SSE stream ended without a JSON-RPC response");
    return match;
  }
  throw new Error(`Unsupported MCP response content type: ${type ?? "missing"}`);
}

function uniqueOptionLabels(options: readonly McpElicitationOption[]): { label: string }[] {
  const seen = new Set<string>();
  return options.map((option, index) => {
    let label = sanitizeAskText(option.label, ASK_USER_LIMITS.labelChars);
    if (label === "") label = `Option ${index + 1}`;
    if (seen.has(label)) {
      label = sanitizeAskText(`${label} (${index + 1})`, ASK_USER_LIMITS.labelChars);
    }
    seen.add(label);
    return { label };
  });
}

function formatElicitationQuestion(prompt: McpFormElicitationPrompt): string {
  const body = prompt.message === prompt.questionTitle
    ? prompt.message
    : `${prompt.message}\n\n${prompt.questionTitle}`;
  return sanitizeAskText(`[${prompt.serverName}] ${body}`, ASK_USER_LIMITS.questionChars);
}

/**
 * Coordinates in-flight MCP form elicitations with Pedellus's owner-question surfaces.
 *
 * A waiting elicitation renders as a standard question card with buttons on the calling chat's
 * active surface. Tapping a button resolves the waiter in place and tells the channel not to
 * admit a redundant follow-up chat turn.
 */
export function createMcpElicitationBroker(options: McpElicitationBrokerOptions): McpElicitationBroker {
  const ttlSeconds = options.ttlSeconds ?? MCP_ELICITATION_TTL_SECONDS;
  const waiters = new Map<string, (optionId: AskOptionId | undefined) => void>();
  let closed = false;

  const cancelRecord = async (api: ToolExecutionApi, questionId: string, context: Context): Promise<void> => {
    await api.commit(async (tx) => {
      const doc = await tx.doc(AskQuestionsDoc, api.conversationId);
      const record = doc.questions.find((item) => item.id === questionId);
      if (record !== undefined && record.status === "pending") {
        record.status = "cancelled";
      }
    }, context).catch(() => undefined);
  };

  return {
    isPending(questionId: string): boolean {
      return waiters.has(questionId);
    },
    resolve(questionId: string, optionId: AskOptionId): boolean {
      const settle = waiters.get(questionId);
      if (settle === undefined) return false;
      waiters.delete(questionId);
      settle(optionId);
      return true;
    },
    close(): void {
      if (closed) return;
      closed = true;
      for (const settle of waiters.values()) settle(undefined);
      waiters.clear();
    },
    async handle(prompt, api, context): Promise<McpElicitationResponse> {
      if (closed || context.abortSignal?.aborted) return { action: "cancel" };
      if (!options.isAuthorizedChat(api.conversationId)) return { action: "cancel" };
      const sessionKey = options.sessionKeyFor(api.conversationId);
      if (sessionKey === undefined) return { action: "cancel" };
      const surface = options.surfaces.surfaceFor(sessionKey);
      if (surface === undefined) return { action: "cancel" };

      const now = api.now();
      const [record] = buildQuestionRecords({
        questions: [{
          question: formatElicitationQuestion(prompt),
          options: uniqueOptionLabels(prompt.options),
        }],
        sessionKey,
        taskId: Math.max(1, Number(api.taskId) || 1),
        nowMs: now,
        ttlSeconds,
      });
      if (record === undefined) return { action: "cancel" };

      const admission = await api.commit(async (tx) => {
        const doc = await tx.doc(AskQuestionsDoc, api.conversationId);
        return admitQuestionRecords(doc, [record], now);
      }, context).catch(() => "invalid" as const);
      if (admission !== "admitted") return { action: "cancel" };

      let resolveTap!: (optionId: AskOptionId | undefined) => void;
      const tapped = new Promise<AskOptionId | undefined>((resolve) => {
        resolveTap = resolve;
      });
      waiters.set(record.id, resolveTap);

      try {
        await surface.deliverQuestion(sessionKey, questionView(record), context);
      } catch (error) {
        waiters.delete(record.id);
        await api.commit(async (tx) => {
          const doc = await tx.doc(AskQuestionsDoc, api.conversationId);
          if (error instanceof AskDeliveryUnknown) markQuestionDeliveryUnknown(doc, record.id);
          else markQuestionDeliveryFailed(doc, [record.id]);
        }, context).catch(() => undefined);
        return { action: "cancel" };
      }

      await api.commit(async (tx) => {
        markQuestionDelivered(await tx.doc(AskQuestionsDoc, api.conversationId), [record.id]);
      }, context).catch(() => undefined);

      const abortSignal = context.abortSignal;
      const onAbort = (): void => {
        const settle = waiters.get(record.id);
        if (settle === undefined) return;
        waiters.delete(record.id);
        settle(undefined);
      };
      if (abortSignal?.aborted) {
        onAbort();
      } else {
        abortSignal?.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(onAbort, ttlSeconds * 1_000);
      timer.unref?.();

      let chosen: AskOptionId | undefined;
      try {
        chosen = await tapped;
      } finally {
        clearTimeout(timer);
        abortSignal?.removeEventListener("abort", onAbort);
        waiters.delete(record.id);
      }

      if (chosen === undefined) {
        await cancelRecord(api, record.id, context);
        return { action: "cancel" };
      }
      const index = ASK_OPTION_IDS.indexOf(chosen);
      const selected = index >= 0 ? prompt.options[index] : undefined;
      if (selected === undefined) return { action: "cancel" };
      return {
        action: "accept",
        content: { [prompt.fieldKey]: selected.value },
      };
    },
  };
}

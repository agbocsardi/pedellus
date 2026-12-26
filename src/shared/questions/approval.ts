/**
 * Shared in-flight owner approval broker.
 *
 * Reused by both MCP stateless form elicitation and the tool-call safety classifier: an in-flight
 * tool call (or `beforeTool` hook) pauses, renders a bounded question card on the calling chat's
 * live owner surface via `AskQuestionsDoc` + `AskSurfaceRegistry`, and waits for the owner's tap
 * (or typed option reply on surfaces wired for it) without spawning a redundant follow-up turn.
 *
 * Non-interactive conversations (workers, cron runs, digests, forks, unattached chats) and
 * surfaces that explicitly declare `supportsInlineApproval: false` fail closed immediately with
 * `status: "unavailable"` and never hang waiting for a tap.
 */
import type { Context } from "@earendil-works/chord";
import { withoutAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import {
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
} from "./ask.js";
import { AskDeliveryUnknown, type AskSurfaceRegistry } from "./surface.js";

export const OWNER_APPROVAL_DEFAULT_TTL_SECONDS = 120;

export interface OwnerApprovalOption {
  readonly label: string;
  readonly description?: string;
}

export interface OwnerApprovalRequest {
  readonly conversationId: ConversationId;
  readonly taskId: number;
  readonly question: string;
  readonly options: readonly OwnerApprovalOption[];
  /** Wait deadline in seconds; clamped to `[1, ASK_USER_LIMITS.ttlSecondsMax]`. */
  readonly ttlSeconds?: number;
  /**
   * Optional millisecond deadline override (takes precedence over `ttlSeconds`). Used by callers
   * that bound nested calls against a remaining millisecond budget and by fast offline tests.
   */
  readonly ttlMs?: number;
  /** Caller-owned commit function (for example `ToolExecutionApi.commit`). Falls back to broker commit. */
  readonly commit?: <T>(fn: (tx: Tx) => Promise<T> | T, context: Context) => Promise<T>;
  /** Optional clock override (for example `ToolExecutionApi.now`). */
  readonly now?: () => number;
}

export type OwnerApprovalOutcome =
  | { readonly status: "answered"; readonly optionId: AskOptionId; readonly questionId: string }
  | {
    readonly status:
      | "unavailable"
      | "busy"
      | "invalid"
      | "delivery_failed"
      | "delivery_unknown"
      | "timeout"
      | "aborted"
      | "closed";
    readonly questionId?: string;
  };

export interface OwnerApprovalBroker {
  /** Render one bounded approval card on the calling chat's live surface and wait for resolution. */
  request(request: OwnerApprovalRequest, context: Context): Promise<OwnerApprovalOutcome>;
  /** True while `questionId` belongs to a live in-flight approval waiting for an owner choice. */
  isPending(questionId: string): boolean;
  /** Resolve a pending approval from a claimed owner choice. Returns true when consumed. */
  resolve(questionId: string, optionId: AskOptionId): boolean;
  /** Cancel a pending approval immediately (e.g. client dismissed/rejected the prompt). Returns true when consumed. */
  cancel(questionId: string): boolean;
  /** True when `conversationId` currently has an authenticated interactive approval surface. */
  canPrompt(conversationId: ConversationId): boolean;
  /** Cancel all waiting approvals immediately on gateway shutdown. */
  close(): void;
}

export interface OwnerApprovalBrokerOptions {
  readonly surfaces: AskSurfaceRegistry;
  readonly sessionKeyFor: (conversationId: ConversationId) => string | undefined;
  readonly isAuthorizedChat: (conversationId: ConversationId) => boolean;
  /**
   * Gateway-level commit helper for callers whose API is read-only (such as `beforeTool` hooks).
   * Optional when every caller supplies `request.commit`.
   */
  readonly commit?: <T>(
    conversationId: ConversationId,
    fn: (tx: Tx) => Promise<T> | T,
    context: Context,
  ) => Promise<T>;
  readonly now?: () => number;
  readonly defaultTtlSeconds?: number;
}

type WaiterOutcome =
  | { readonly kind: "answered"; readonly optionId: AskOptionId }
  | { readonly kind: "timeout" | "aborted" | "closed" };

function uniqueSanitizedOptions(options: readonly OwnerApprovalOption[]): OwnerApprovalOption[] | undefined {
  if (options.length < ASK_USER_LIMITS.minOptions || options.length > ASK_USER_LIMITS.maxOptions) {
    return undefined;
  }
  const seen = new Set<string>();
  return options.map((option, index) => {
    let label = sanitizeAskText(option.label, ASK_USER_LIMITS.labelChars);
    if (label === "") label = `Option ${index + 1}`;
    if (seen.has(label)) {
      label = sanitizeAskText(`${label} (${index + 1})`, ASK_USER_LIMITS.labelChars);
    }
    seen.add(label);
    const description = option.description === undefined
      ? undefined
      : sanitizeAskText(option.description, ASK_USER_LIMITS.descriptionChars);
    return description === undefined || description === "" ? { label } : { label, description };
  });
}

function clampTtlMs(ttlMs: number | undefined, ttlSeconds: number | undefined, defaultTtlSeconds: number): number {
  const maxMs = ASK_USER_LIMITS.ttlSecondsMax * 1_000;
  if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0) {
    return Math.min(Math.max(1, Math.floor(ttlMs)), maxMs);
  }
  const seconds = ttlSeconds ?? defaultTtlSeconds;
  const clampedSeconds = Number.isFinite(seconds) && seconds > 0
    ? Math.min(Math.max(1, seconds), ASK_USER_LIMITS.ttlSecondsMax)
    : defaultTtlSeconds;
  return Math.floor(clampedSeconds * 1_000);
}

export function createOwnerApprovalBroker(options: OwnerApprovalBrokerOptions): OwnerApprovalBroker {
  const defaultTtlSeconds = options.defaultTtlSeconds ?? OWNER_APPROVAL_DEFAULT_TTL_SECONDS;
  const defaultNow = options.now ?? (() => Date.now());
  const waiters = new Map<string, (outcome: WaiterOutcome) => void>();
  /** Per-conversation turnstile so parallel tool calls prompt one card at a time instead of colliding as busy. */
  const conversationLocks = new Map<ConversationId, Promise<void>>();
  const shutdown = new AbortController();
  let closed = false;

  const surfaceForChat = (conversationId: ConversationId) => {
    if (!options.isAuthorizedChat(conversationId)) return undefined;
    const sessionKey = options.sessionKeyFor(conversationId);
    if (sessionKey === undefined) return undefined;
    const surface = options.surfaces.surfaceFor(sessionKey);
    if (surface === undefined || surface.supportsInlineApproval === false) return undefined;
    return { sessionKey, surface };
  };

  /** Wait for an earlier in-flight approval on the same conversation, respecting abort and shutdown. */
  const acquireConversationTurn = async (
    conversationId: ConversationId,
    context: Context,
  ): Promise<(() => void) | "aborted" | "closed"> => {
    const previous = conversationLocks.get(conversationId);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const chain = (previous ?? Promise.resolve()).then(() => mine);
    conversationLocks.set(conversationId, chain);
    const cleanup = (): void => {
      release();
      if (conversationLocks.get(conversationId) === chain) conversationLocks.delete(conversationId);
    };
    if (previous !== undefined) {
      const ready = await new Promise<"ready" | "aborted" | "closed">((resolve) => {
        if (closed || shutdown.signal.aborted) { resolve("closed"); return; }
        if (context.abortSignal?.aborted) { resolve("aborted"); return; }
        let done = false;
        const finish = (state: "ready" | "aborted" | "closed"): void => {
          if (done) return;
          done = true;
          context.abortSignal?.removeEventListener("abort", onAbort);
          shutdown.signal.removeEventListener("abort", onClose);
          resolve(state);
        };
        const onAbort = (): void => finish("aborted");
        const onClose = (): void => finish("closed");
        context.abortSignal?.addEventListener("abort", onAbort, { once: true });
        shutdown.signal.addEventListener("abort", onClose, { once: true });
        void previous.then(() => finish("ready"));
      });
      if (ready !== "ready") {
        cleanup();
        return ready;
      }
    }
    return cleanup;
  };

  return {
    canPrompt(conversationId: ConversationId): boolean {
      return !closed && surfaceForChat(conversationId) !== undefined;
    },

    isPending(questionId: string): boolean {
      return waiters.has(questionId);
    },

    resolve(questionId: string, optionId: AskOptionId): boolean {
      const settle = waiters.get(questionId);
      if (settle === undefined) return false;
      waiters.delete(questionId);
      settle({ kind: "answered", optionId });
      return true;
    },

    cancel(questionId: string): boolean {
      const settle = waiters.get(questionId);
      if (settle === undefined) return false;
      waiters.delete(questionId);
      settle({ kind: "aborted" });
      return true;
    },

    close(): void {
      if (closed) return;
      closed = true;
      shutdown.abort();
      for (const settle of waiters.values()) settle({ kind: "closed" });
      waiters.clear();
    },

    async request(request: OwnerApprovalRequest, context: Context): Promise<OwnerApprovalOutcome> {
      if (closed) return { status: "closed" };
      if (context.abortSignal?.aborted) return { status: "aborted" };
      if (surfaceForChat(request.conversationId) === undefined) return { status: "unavailable" };

      const questionText = sanitizeAskText(request.question, ASK_USER_LIMITS.questionChars);
      const sanitizedOptions = uniqueSanitizedOptions(request.options);
      if (questionText === "" || sanitizedOptions === undefined) return { status: "invalid" };

      const commitFn: (<T>(fn: (tx: Tx) => Promise<T> | T, ctx: Context) => Promise<T>) | undefined =
        request.commit !== undefined
          ? request.commit
          : options.commit !== undefined
            ? (fn, ctx) => options.commit!(request.conversationId, fn, ctx)
            : undefined;
      if (commitFn === undefined) return { status: "unavailable" };

      const releaseTurn = await acquireConversationTurn(request.conversationId, context);
      if (releaseTurn === "closed") return { status: "closed" };
      if (releaseTurn === "aborted") return { status: "aborted" };

      try {
        if (closed) return { status: "closed" };
        if (context.abortSignal?.aborted) return { status: "aborted" };
        // Re-check live chat/surface after waiting in the per-conversation turnstile.
        const target = surfaceForChat(request.conversationId);
        if (target === undefined) return { status: "unavailable" };
        const { sessionKey, surface } = target;

        const nowMs = (request.now ?? defaultNow)();
        const ttlMs = clampTtlMs(request.ttlMs, request.ttlSeconds, defaultTtlSeconds);
        const [record] = buildQuestionRecords({
          questions: [{ question: questionText, options: sanitizedOptions }],
          sessionKey,
          taskId: Math.max(1, Number(request.taskId) || 1),
          nowMs,
          // Stored expiry matches the wait timer (rounded up to at least 1s when sub-second).
          ttlSeconds: Math.max(1, Math.ceil(ttlMs / 1_000)),
        });
        if (record === undefined) return { status: "invalid" };
        // Align durable expiresAtMs with millisecond TTL when sub-second.
        const boundedRecord = { ...record, expiresAtMs: nowMs + ttlMs };

        const admission = await commitFn(async (tx) => {
          const doc = await tx.doc(AskQuestionsDoc, request.conversationId);
          return admitQuestionRecords(doc, [boundedRecord], nowMs);
        }, context).catch(() => "invalid" as const);
        if (admission === "pending") return { status: "busy" };
        if (admission !== "admitted") return { status: "invalid" };

        let resolveWait!: (outcome: WaiterOutcome) => void;
        const waited = new Promise<WaiterOutcome>((resolve) => {
          resolveWait = resolve;
        });
        waiters.set(boundedRecord.id, resolveWait);

        try {
          await surface.deliverQuestion(sessionKey, questionView(boundedRecord), context);
        } catch (error) {
          waiters.delete(boundedRecord.id);
          const cleanupCtx = withoutAbortSignal(context);
          const unknown = error instanceof AskDeliveryUnknown;
          await commitFn(async (tx) => {
            const doc = await tx.doc(AskQuestionsDoc, request.conversationId);
            if (unknown) markQuestionDeliveryUnknown(doc, boundedRecord.id);
            else markQuestionDeliveryFailed(doc, [boundedRecord.id]);
          }, cleanupCtx).catch(() => undefined);
          await surface.onQuestionSettled?.(sessionKey, boundedRecord.id, cleanupCtx).catch(() => undefined);
          return { status: unknown ? "delivery_unknown" : "delivery_failed", questionId: boundedRecord.id };
        }

        await commitFn(async (tx) => {
          markQuestionDelivered(await tx.doc(AskQuestionsDoc, request.conversationId), [boundedRecord.id]);
        }, context).catch(() => undefined);

        const settlePending = (kind: "timeout" | "aborted" | "closed"): void => {
          const settle = waiters.get(boundedRecord.id);
          if (settle === undefined) return;
          waiters.delete(boundedRecord.id);
          settle({ kind });
        };

        const abortSignal = context.abortSignal;
        const onAbort = (): void => settlePending("aborted");
        if (closed) {
          settlePending("closed");
        } else if (abortSignal?.aborted) {
          settlePending("aborted");
        } else {
          abortSignal?.addEventListener("abort", onAbort, { once: true });
        }
        const timer = setTimeout(() => settlePending("timeout"), ttlMs);
        timer.unref?.();

        let outcome: WaiterOutcome;
        try {
          outcome = await waited;
        } finally {
          clearTimeout(timer);
          abortSignal?.removeEventListener("abort", onAbort);
          waiters.delete(boundedRecord.id);
        }

        if (outcome.kind === "answered") {
          // Real channels (App, Telegram, Discord) claim the durable record before calling
          // `resolve()`. If a caller resolves directly without claiming first, mark the still-
          // pending record answered here so later approvals in this conversation are not blocked.
          const settledAt = (request.now ?? defaultNow)();
          await commitFn(async (tx) => {
            const doc = await tx.doc(AskQuestionsDoc, request.conversationId);
            const stored = doc.questions.find((item) => item.id === boundedRecord.id);
            if (stored !== undefined && stored.status === "pending") {
              stored.optionId = outcome.optionId;
              stored.status = "answered";
              stored.answeredAtMs = settledAt;
            }
          }, withoutAbortSignal(context)).catch(() => undefined);
          return { status: "answered", optionId: outcome.optionId, questionId: boundedRecord.id };
        }

        const cleanupCtx = withoutAbortSignal(context);
        const terminalStatus = outcome.kind === "timeout" ? "expired" : "cancelled";
        await commitFn(async (tx) => {
          const doc = await tx.doc(AskQuestionsDoc, request.conversationId);
          const stored = doc.questions.find((item) => item.id === boundedRecord.id);
          if (stored !== undefined && stored.status === "pending") {
            stored.status = terminalStatus;
          }
        }, cleanupCtx).catch(() => undefined);
        await surface.onQuestionSettled?.(sessionKey, boundedRecord.id, cleanupCtx).catch(() => undefined);
        return { status: outcome.kind, questionId: boundedRecord.id };
      } finally {
        releaseTurn();
      }
    },
  };
}

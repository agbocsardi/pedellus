/**
 * The session context every Discord helper module works against: the adapter's durable channel state
 * document, the lifecycle and rate-limit flags of one adapter lifetime, the cosmetic read/working
 * feedback, and the submission order normal deliveries and control flushes share.
 *
 * Each helper module owns one concern (`discord-ingress`, `discord-delivery`, `discord-controls`) and
 * receives this context instead of dozens of mutable closure locals. Nothing here admits an input or
 * dispatches an answer: those decisions stay in the module that owns them.
 */
import { copyJson, type Context, type Draft } from "@earendil-works/chord";
import { withoutAbortSignal } from "@earendil-works/chord/context";
import type {
  Conversation,
  ConversationDocToken,
  Submission,
  Tx,
} from "@earendil-works/pi-durable";
import type { MediaStore } from "../../media/attachments.js";
import type { WorkGate } from "../../media/outbound.js";
import { journalEvent } from "../../shared/diagnostics/observability.js";
import type { HostCapabilities } from "../contracts.js";
import type {
  DiscordChannelState,
  DiscordGateway,
  DiscordOptions,
  DiscordOriginBinding,
  DiscordPendingDelivery,
  DiscordReceiptOptions,
} from "./discord-state.js";
import { DISCORD_LIMITS, type DiscordTransport } from "./discord-transport.js";
import { SubmissionOrderQueue, resolveOwnerBusyMode } from "../turn-runtime.js";

/** Unresolved commands kept at most; further commands are refused so a hung command cannot grow the log. */
export const MAX_UNRESOLVED_CONTROLS = DISCORD_LIMITS.maxControls;
/** Durable admitted work kept at once; further inputs and notices are refused, never silently dropped. */
export const MAX_PENDING = DISCORD_LIMITS.maxPending;
/** Diagnostic text bound for one host notice; no user or model text is copied. */
export const MAX_RECEIPT_EMOJI_CHARS = 32;

/** One chat a host notice or an acknowledgement is owed to. */
export type DiscordNoticeTarget = {
  readonly channelId: string;
  readonly sessionKey: string;
  readonly senderId: string;
};

// ── Lifecycle and rate limiting ─────────────────────────────────────────────

/** Whether this adapter may still start external work, and whether recovery already finished. */
export interface DiscordLifecycle {
  /** Set as soon as the adapter begins to stop; no new external work starts after it. */
  stopping: boolean;
  /** Set once durable recovery ended: nothing is dispatched before it. */
  serving: boolean;
  readonly signal: AbortSignal | undefined;
  /** False once stopping or aborted. */
  active(): boolean;
  /** Active and past recovery: the only state in which a pending record is dispatched. */
  deliverable(): boolean;
}

export function createDiscordLifecycle(signal: AbortSignal | undefined): DiscordLifecycle {
  const lifecycle: DiscordLifecycle = {
    stopping: false,
    serving: false,
    signal,
    active: () => !lifecycle.stopping && signal?.aborted !== true,
    deliverable: () => lifecycle.active() && lifecycle.serving,
  };
  return lifecycle;
}

/**
 * A rate-limit window from a validated 429 hint. Discord's limits are per bot/token, so one shared
 * deadline gates ordinary sends and scheduled deliveries alike; waiting out the window never counts
 * as a failed attempt.
 */
export interface DiscordRateLimitWindow {
  /** Whether the current deadline has passed, so a request may be attempted. */
  open(): boolean;
  /** Extend the shared deadline from one classified failure, if it carries a 429 hint. */
  note(classified: { readonly status: number | undefined; readonly retryAfterMs: number | undefined }): void;
}

export function createDiscordRateLimitWindow(): DiscordRateLimitWindow {
  let cooldownUntilMs = 0;
  return {
    open: () => Date.now() >= cooldownUntilMs,
    note(classified) {
      if (classified.status !== 429) return;
      const wait = Math.min(Math.max(classified.retryAfterMs ?? 1_000, 1_000), DISCORD_LIMITS.maxCooldownMs);
      cooldownUntilMs = Math.max(cooldownUntilMs, Date.now() + wait);
    },
  };
}

// ── Durable channel state ───────────────────────────────────────────────────

/**
 * The durable channel state document of one adapter lifetime, cached for reads and refreshed by every
 * commit this adapter makes. Every mutation goes through a commit of the adapter's stable channel
 * conversation, never through a sidecar.
 */
export class DiscordStateStore {
  readonly #conversation: Conversation;
  readonly #token: ConversationDocToken<DiscordChannelState>;
  readonly #adapterContext: Context;
  readonly #cleanupContext: Context;
  #state: DiscordChannelState;

  constructor(
    conversation: Conversation,
    token: ConversationDocToken<DiscordChannelState>,
    adapterContext: Context,
    initial: DiscordChannelState,
  ) {
    this.#conversation = conversation;
    this.#token = token;
    this.#adapterContext = adapterContext;
    // Outcome commits outlive the adapter's abort signal, so a shutdown still records what became of
    // an admitted delivery instead of leaving it silently unresolved.
    this.#cleanupContext = withoutAbortSignal(adapterContext);
    this.#state = initial;
  }

  /** The last committed state; every commit below refreshes it. */
  current(): DiscordChannelState {
    return this.#state;
  }

  /** The adapter's commit context: admission and its effect are part of the adapter's life. */
  get adapterContext(): Context {
    return this.#adapterContext;
  }

  /** The context that outlives the adapter's abort signal. */
  get cleanupContext(): Context {
    return this.#cleanupContext;
  }

  /** One commit of this document; the returned value is the commit's own, not the state. */
  commit<T>(
    run: (doc: Draft<DiscordChannelState>) => T | Promise<T>,
    context: Context = this.#adapterContext,
  ): Promise<T> {
    return this.#apply(context, (_tx, doc) => run(doc));
  }

  /**
   * One commit whose body sees the transaction itself, for reads that must share its snapshot (one
   * committed answer and the pending records that settled with it).
   */
  transact<T>(
    run: (tx: Tx, doc: Draft<DiscordChannelState>) => T | Promise<T>,
    context: Context = this.#adapterContext,
  ): Promise<T> {
    return this.#apply(context, run);
  }

  /** One commit that mutates the document; resolves with the new committed state. */
  async mutate(
    change: (doc: Draft<DiscordChannelState>) => void,
    context: Context = this.#adapterContext,
  ): Promise<DiscordChannelState> {
    await this.commit(change, context);
    return this.#state;
  }

  /** Change one pending record if it is still queued; a withdrawn record is left alone. */
  async mutatePending(
    key: string,
    change: (item: Draft<DiscordPendingDelivery>) => void,
  ): Promise<void> {
    await this.commit((doc) => {
      const item = doc.pending.find((entry) => entry.key === key);
      if (item !== undefined) change(item);
    }, this.#cleanupContext);
  }

  async #apply<T>(
    context: Context,
    run: (tx: Tx, doc: Draft<DiscordChannelState>) => T | Promise<T>,
  ): Promise<T> {
    const applied = await this.#conversation.commit(async (tx) => {
      const doc = await tx.doc(this.#token, this.#conversation.id);
      const value = await run(tx, doc);
      return { value, snapshot: copyJson(doc) as unknown as DiscordChannelState };
    }, context);
    this.#state = applied.snapshot;
    return applied.value;
  }
}

// ── Cosmetic feedback ───────────────────────────────────────────────────────

type TypingLoop = {
  turns: number;
  unavailable: boolean;
  stopped: boolean;
  timer: ReturnType<typeof setInterval> | undefined;
};

type Receipt = {
  channelId: string;
  messageId: string;
  emojis: string[];
  workingTimer: ReturnType<typeof setTimeout> | undefined;
};

/** Best-effort typing, read and working feedback one adapter lifetime paints. */
export interface DiscordFeedback {
  /**
   * Start or join one channel's typing loop. The returned release belongs to this one turn and is
   * idempotent, so overlapping queued turns keep the indicator alive until the last of them settles.
   */
  startTyping(channelId: string): () => void;
  stopAllTyping(): void;
  /** Paint this message's read receipt and delayed working indicator; cosmetic and best effort. */
  markReading(channelId: string, messageId: string): void;
  /**
   * Clear the receipt this delivery painted. A newer admitted message in the same channel owns its
   * own receipt, so an earlier turn's completion must not remove the indicator that later one shows.
   */
  settle(channelId: string, admittedMessageId: string | undefined): Promise<void>;
  /** Remove every painted receipt; used when the adapter stops. */
  clearAll(): Promise<void>;
}

export function createDiscordFeedback(input: {
  readonly transport: DiscordTransport;
  readonly receipts: DiscordReceiptOptions | undefined;
  readonly lifecycle: DiscordLifecycle;
}): DiscordFeedback {
  const { transport, lifecycle } = input;
  const typingLoops = new Map<string, TypingLoop>();
  const receipts = new Map<string, Receipt>();
  const readEmoji = input.receipts?.read === undefined
    ? "👀"
    : input.receipts.read === false ? undefined : boundedEmoji(input.receipts.read);
  const workingEmoji = input.receipts?.working === undefined
    ? "🔧"
    : input.receipts.working === false ? undefined : boundedEmoji(input.receipts.working);
  const workingDelayMs = Math.max(0, Math.min(10_000, input.receipts?.delayMs ?? 2_000));

  const startTyping = (channelId: string): (() => void) => {
    let loop = typingLoops.get(channelId);
    if (loop === undefined) {
      loop = { turns: 0, unavailable: false, stopped: false, timer: undefined };
      typingLoops.set(channelId, loop);
      const created = loop;
      const refresh = () => {
        if (created.stopped || lifecycle.stopping || lifecycle.signal?.aborted) return;
        void transport.typing(channelId).then(() => {
          if (created.stopped || lifecycle.signal?.aborted) return;
          if (created.unavailable) journalEvent("discord.typing.recovered", { "channel.id": channelId });
          created.unavailable = false;
        }).catch((error: unknown) => {
          if (created.stopped || lifecycle.signal?.aborted) return;
          if (!created.unavailable) journalEvent("discord.typing.failed", { "channel.id": channelId }, error);
          created.unavailable = true;
        });
      };
      refresh();
      created.timer = setInterval(refresh, DISCORD_LIMITS.typingRefreshMs);
      created.timer.unref?.();
    }
    const owned = loop;
    owned.turns += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      owned.turns -= 1;
      if (owned.turns > 0) return;
      owned.stopped = true;
      if (owned.timer !== undefined) clearInterval(owned.timer);
      if (typingLoops.get(channelId) === owned) typingLoops.delete(channelId);
    };
  };

  const clearReceipt = async (receipt: Receipt): Promise<void> => {
    if (receipt.workingTimer !== undefined) clearTimeout(receipt.workingTimer);
    receipt.workingTimer = undefined;
    if (receipts.get(receipt.channelId) === receipt) receipts.delete(receipt.channelId);
    for (const emoji of receipt.emojis) {
      await transport.removeReaction(receipt.channelId, receipt.messageId, emoji).catch(() => undefined);
    }
  };

  const markReading = (channelId: string, messageId: string): void => {
    if (readEmoji === undefined && workingEmoji === undefined) return;
    const previous = receipts.get(channelId);
    if (previous !== undefined && previous.messageId !== messageId) void clearReceipt(previous);
    const receipt: Receipt = {
      channelId,
      messageId,
      emojis: readEmoji === undefined ? [] : [readEmoji],
      workingTimer: undefined,
    };
    if (readEmoji !== undefined) {
      void transport.addReaction(channelId, messageId, readEmoji).catch(() => undefined);
    }
    if (workingEmoji !== undefined) {
      receipt.emojis.push(workingEmoji);
      receipt.workingTimer = setTimeout(() => {
        receipt.workingTimer = undefined;
        if (receipts.get(channelId) !== receipt || lifecycle.stopping || lifecycle.signal?.aborted) return;
        void transport.addReaction(channelId, messageId, workingEmoji).catch(() => undefined);
      }, workingDelayMs);
      receipt.workingTimer.unref?.();
    }
    receipts.set(channelId, receipt);
  };

  return {
    startTyping,
    stopAllTyping() {
      for (const [channelId, loop] of typingLoops) {
        loop.stopped = true;
        if (loop.timer !== undefined) clearInterval(loop.timer);
        typingLoops.delete(channelId);
      }
    },
    markReading,
    async settle(channelId, admittedMessageId) {
      const receipt = receipts.get(channelId);
      if (receipt === undefined) return;
      if (admittedMessageId !== undefined && receipt.messageId !== admittedMessageId) return;
      // A working indicator that has not fired yet must not fire after the answer.
      if (receipt.workingTimer !== undefined) {
        clearTimeout(receipt.workingTimer);
        receipt.workingTimer = undefined;
      }
      await clearReceipt(receipt);
    },
    async clearAll() {
      for (const receipt of [...receipts.values()]) await clearReceipt(receipt).catch(() => undefined);
    },
  };
}

function boundedEmoji(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, MAX_RECEIPT_EMOJI_CHARS);
}

// ── The session context ────────────────────────────────────────────────────

/** Everything the Discord helper modules share for one adapter lifetime. */
export interface DiscordSession {
  readonly gateway: DiscordGateway;
  readonly transport: DiscordTransport;
  readonly options: DiscordOptions;
  /** This bot's own snowflake, read once from the connected transport. */
  readonly identity: string;
  /** The adapter's own commit and submission context. */
  readonly adapterContext: Context;
  /** Commits that must outlive the adapter's abort signal (honest outcome reporting). */
  readonly cleanupContext: Context;
  readonly signal: AbortSignal | undefined;
  /** The optional host operations this adapter may call. */
  readonly hostCommands: HostCapabilities;
  readonly mediaStore: MediaStore | undefined;
  readonly mediaWork: WorkGate;
  readonly state: DiscordStateStore;
  readonly lifecycle: DiscordLifecycle;
  readonly rateLimit: DiscordRateLimitWindow;
  /** One submission order per Discord channel, shared by normal deliveries and control flushes. */
  readonly order: SubmissionOrderQueue<string>;
  /** Submissions a control flush already placed, so the normal delivery path reuses that exact turn. */
  readonly earlySubmissions: Map<string, Submission>;
  readonly feedback: DiscordFeedback;
}

/** Assemble the session context once the adapter has read its durable state document. */
export function createDiscordSession(input: {
  readonly gateway: DiscordGateway;
  readonly transport: DiscordTransport;
  readonly options: DiscordOptions;
  readonly identity: string;
  readonly adapterContext: Context;
  readonly hostCommands: HostCapabilities;
  readonly mediaStore: MediaStore | undefined;
  readonly mediaWork: WorkGate;
  readonly stateConversation: Conversation;
  readonly stateToken: ConversationDocToken<DiscordChannelState>;
  readonly initialState: DiscordChannelState;
}): DiscordSession {
  const lifecycle = createDiscordLifecycle(input.adapterContext.abortSignal);
  const state = new DiscordStateStore(
    input.stateConversation,
    input.stateToken,
    input.adapterContext,
    input.initialState,
  );
  return {
    gateway: input.gateway,
    transport: input.transport,
    options: input.options,
    identity: input.identity,
    adapterContext: state.adapterContext,
    cleanupContext: state.cleanupContext,
    signal: input.adapterContext.abortSignal,
    hostCommands: input.hostCommands,
    mediaStore: input.mediaStore,
    mediaWork: input.mediaWork,
    state,
    lifecycle,
    rateLimit: createDiscordRateLimitWindow(),
    order: new SubmissionOrderQueue<string>(),
    earlySubmissions: new Map<string, Submission>(),
    feedback: createDiscordFeedback({
      transport: input.transport,
      receipts: input.options.receipts,
      lifecycle,
    }),
  };
}

// ── Shared state-document and ordering helpers ─────────────────────────────

/** The durable request ID of one admitted record; a repeated Gateway event cannot become a second turn. */
export function requestIdFor(botId: string, key: string): string {
  return `discord:${botId}:${key}`;
}

/** Admission order within one channel: the timestamp first, then the identity as a stable tiebreak. */
export function admissionBefore(
  left: { admittedAtMs: number; key: string },
  right: { admittedAtMs: number; key: string },
): boolean {
  if (left.admittedAtMs !== right.admittedAtMs) return left.admittedAtMs < right.admittedAtMs;
  return left.key < right.key;
}

/**
 * The native busy-mode for one admitted record: only a record admitted under `steer` may steer, and
 * only into a run one of this session's own admitted records started; anything else queues.
 */
export function ownerBusyMode(
  session: DiscordSession,
  conversation: Conversation,
  current: DiscordPendingDelivery,
): Promise<"steer" | "followUp"> {
  return resolveOwnerBusyMode(conversation, current.whenBusy, session.state.current().pending
    .filter((candidate) => candidate.sessionKey === current.sessionKey)
    .map((candidate) => requestIdFor(session.identity, candidate.key)), session.adapterContext);
}

/** One durable origin binding, or `undefined` when the stored record is malformed or foreign. */
export function originBindingOf(
  origins: Readonly<Record<string, DiscordOriginBinding>> | undefined,
  channelId: string,
  botId: string,
): DiscordOriginBinding | undefined {
  if (origins === undefined) return undefined;
  const binding = origins[channelId];
  if (binding === undefined || binding.botId !== botId) return undefined;
  if (typeof binding.senderId !== "string" || !/^\d+$/u.test(binding.senderId)) return undefined;
  if (binding.kind !== "channel" && binding.kind !== "thread" && binding.kind !== "dm") return undefined;
  if (!Number.isSafeInteger(binding.admittedAtMs)) return undefined;
  return binding;
}

/** The canonical session key for one stored origin binding; only used for a bounded diagnostic. */
export function sessionKeyForBinding(binding: DiscordOriginBinding | undefined, channelId: string): string {
  const kind = binding?.kind ?? "channel";
  if (kind === "dm") return `discord:${binding?.botId ?? "unknown"}:dm:${channelId}`;
  return `discord:${binding?.botId ?? "unknown"}:guild:unknown:${kind}:${channelId}`;
}

/** The control one queued notice reports: its own acknowledgement or an `unconfirmed:`/`late:` follow-up. */
export function reportedControlKeys(pending: readonly DiscordPendingDelivery[]): Set<string> {
  const keys = new Set<string>();
  for (const item of pending) {
    if (item.notice !== true) continue;
    const prefix = ["unconfirmed:", "late:"].find((candidate) => item.key.startsWith(candidate));
    keys.add(prefix === undefined ? item.key : item.key.slice(prefix.length));
  }
  return keys;
}

/** Drop refused/unconfirmed records once no report of them is queued; a later report keeps them. */
export function dropReportedControls(doc: Draft<DiscordChannelState>): void {
  const reported = reportedControlKeys(doc.pending);
  doc.controls = doc.controls.filter((entry) =>
    !((entry.status === "unconfirmed" || entry.status === "refused") && !reported.has(entry.key)));
}

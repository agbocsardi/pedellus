/**
 * The durable session of the Telegram adapter: its state document, the pending and control records
 * it stores, the session-key and origin-binding helpers every other Telegram module shares, and the
 * small typed context those modules receive instead of the adapter's mutable closure.
 *
 * The document is the adapter's whole authority for admission and delivery: polling offset, pending
 * deliveries, control records, private-chat admission evidence, observed targets, model-action
 * records and passive reaction context. Everything here is one commit or one read of that document;
 * nothing dispatches, sends or polls.
 */
import type { Context, Draft } from "@earendil-works/chord";
import { copyJson } from "@earendil-works/chord";
import { defineDoc, type Conversation, type Submission, type Tx } from "@earendil-works/pi-durable";
import type { MediaStore } from "../../media/attachments.js";
import type { Transcriber } from "../../media/transcription.js";
import { pruneControls } from "../controls.js";
import type { ControlRecord } from "../controls.js";
import type { ChannelGateway } from "../contracts.js";
import { observeTarget, type TelegramActionRecord, type TelegramObservedTarget, type TelegramReactionNote } from "./telegram-interactions.js";
import type { TelegramPendingAttachment } from "./telegram-media.js";
import type { TelegramActionRegistry } from "./telegram-tool.js";
import type { TelegramTransport } from "./telegram-transport.js";
import { resolveOwnerBusyMode } from "../turn-runtime.js";

/** Bound of the queued output records; refuse rather than evict an admitted delivery. */
export const MAX_ADMITTED = 1000;
/** Bound of one rewritten acknowledgement or refusal notice. */
export const MAX_NOTICE_CHARS = 1_500;
/** A final control outcome published after its "still pending" notice; may carry one authorization URL. */
export const MAX_LATE_CONTROL_CHARS = 4_000;
/** Bound of durable private-chat admission evidence. */
const MAX_ORIGINS = 1_000;
/** Chats that may be owed a restart confirmation, which is one message per requesting chat. */
export const MAX_RESTART_CONFIRMATIONS = 8;
/**
 * Starting point for the durable queue id of that confirmation. Telegram update ids are never
 * negative, so these ids cannot collide with an admitted update, an acknowledgement or a control.
 */
export const RESTART_LIVE_UPDATE_ID = -1;

export type TelegramPendingDelivery = {
  updateId: number;
  chatId: number;
  sessionKey: string;
  senderId: string;
  text: string;
  messageId?: number;
  lastText?: string;
  nextChunkIndex: number;
  /** Persisted before final delivery; absent with progress uses the pre-rich chunk plan. */
  chunkPlan?: "rich-v1" | "preview-v1" | "legacy";
  /** `unknown`: an ambiguous external outcome. `failed`: a known-rejected or repeatedly failing delivery, held. */
  deliveryStatus?: "sending" | "unknown" | "failed";
  sendIntent?: { text: string; stage: "preview" | "final"; chunkIndex?: number; startedAt: number };
  unknownStage?: "preview" | "final";
  unknownChunkIndex?: number;
  unknownSince?: number;
  /** Admitted original media that must be stored before this input is submitted. */
  attachments?: TelegramPendingAttachment[];
  /** Recognized speech for a stored audio attachment: untrusted user content. */
  transcript?: string;
  /** Why automatic transcription produced no text; never implies the speech was understood. */
  transcriptionFailure?: string;
  /** A command acknowledgement: delivered as fixed text, never submitted to the model. */
  notice?: boolean;
  /**
   * The busy-mode this message was admitted under. Absent is the historical follow-up queueing; a
   * stored `steer` keeps steering even when the configuration changes before its delivery.
   */
  whenBusy?: "steer";
  /** Host-generated layout for a read-only notice; its underlying text remains plain. */
  noticeFormat?: "status" | "model";
  /** The acknowledgement is withheld until the command's native call returns (or reports that it is still pending). */
  hold?: boolean;
  /**
   * When this ordinary input was durably admitted. Absent on a legacy record; such a record is never
   * merged with another one, because its arrival window is unknown.
   */
  admittedAtMs?: number;
  /** The inbound Telegram message id this input was admitted from, for coalesced-input labels. */
  inputMessageId?: number;
  /**
   * Messages this record already carries after one durable coalescing merge (the first is 1). Absent
   * means never merged; a merged record is never merged again, so a retry cannot exceed the bound.
   */
  coalescedParts?: number;
  /**
   * The control update whose final outcome this separate notice reports. It is used once that
   * control's own acknowledgement was already released (and may be sending, sent or quarantined), so
   * that record and its write-ahead provenance stay untouched; this one has its own host-allocated
   * negative update id.
   */
  lateFor?: number;
};
/**
 * One authenticated control command. `admitted` is committed with the acknowledgement and the polling
 * offset before the native call; `applied` after it returns; `refused` when the native call proved
 * that nothing changed; `unconfirmed` when a reopen found it interrupted.
 */
export type TelegramControlRecord = {
  updateId: number;
  command: string;
  status: "admitted" | "applied" | "refused" | "unconfirmed";
  /** Chat and sender, so a reopen can report an interrupted command without its acknowledgement record. */
  chatId: number;
  senderId: string;
};

export type TelegramChannelState = {
  offset: number;
  pending: TelegramPendingDelivery[];
  controls: TelegramControlRecord[];
  /**
   * The chats that asked this process to replace itself, committed with their applied control records. The
   * replacement reports once that it is live and clears them, so a finished restart is confirmed instead of
   * leaving the owner with an unconfirmed request.
   */
  restart?: TelegramRestartRecord[];
  /** Durable authenticated sender-to-chat evidence keyed by decimal chat ID. */
  origins: Record<string, TelegramOriginBinding>;
  /** Bounded observed message identities that a model action may target. */
  targets: TelegramObservedTarget[];
  /** Bounded write-ahead records of model-requested native replies and reactions. */
  actions: TelegramActionRecord[];
  /** Bounded authenticated reaction changes kept as passive context for the next owner input. */
  reactionContext: TelegramReactionNote[];
};
export type TelegramRestartRecord = {
  chatId: number;
  senderId: string;
};
export type TelegramOriginBinding = {
  /** Adapter identity that admitted this private chat. */
  botId: string;
  chatType: "private";
  /** Original authenticated Telegram sender, not the chat ID. */
  senderId: string;
  admittedAtMs: number;
};

type ChannelState = TelegramChannelState;

/** One admitted owner control of this adapter: keyed by update id, gated per chat. */
export type TelegramControlRequest = ControlRecord<number, number> & {
  readonly senderId: string;
  readonly sessionKey: string;
};

/** Attachment ingress for one adapter; absent means text-only behavior. */
export type TelegramMediaIngress = {
  readonly store: MediaStore;
  readonly transcriber: Transcriber;
};

/**
 * The host surface this adapter uses: the shared {@link ChannelGateway} plus the late-bound
 * model-action registry. The runtime creates that registry when `config.telegram` exists and offers
 * the `telegram` tool only in mapped Telegram chat conversations; the running adapter attaches here.
 */
export interface TelegramGateway extends ChannelGateway {
  telegramActions?: TelegramActionRegistry;
}

// Stored alongside the adapter's stable channel conversation, not in a plaintext sidecar.
export const TelegramState = defineDoc<ChannelState>({
  kind: "nanobot.telegram-state",
  version: 9,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
  migrate: (value, fromVersion) => {
    if (fromVersion < 1 || fromVersion > 8) {
      throw new Error(`Unsupported Telegram state version ${fromVersion}`);
    }
    if (!Array.isArray(value.pending) || value.pending.some((item) =>
      item === null || typeof item !== "object" || Array.isArray(item))) {
      throw new Error("Stored Telegram state contains invalid pending deliveries");
    }
    // Controls and origin bindings arrived with version 3; earlier states migrate to empty maps.
    const hasControls = fromVersion >= 3;
    if (hasControls && value.controls !== undefined && !Array.isArray(value.controls)) {
      throw new Error("Stored Telegram state contains invalid controls");
    }
    if (hasControls && value.origins !== undefined &&
      (value.origins === null || typeof value.origins !== "object" || Array.isArray(value.origins))) {
      throw new Error("Stored Telegram state contains invalid origin bindings");
    }
    if (value.targets !== undefined && !Array.isArray(value.targets)) {
      throw new Error("Stored Telegram state contains invalid observed targets");
    }
    if (value.actions !== undefined && !Array.isArray(value.actions)) {
      throw new Error("Stored Telegram state contains invalid action records");
    }
    // Pending restart confirmations arrived with version 8; earlier states migrate without any.
    const storedRestart = value.restart;
    if (storedRestart !== undefined && (!Array.isArray(storedRestart) || storedRestart.some((entry: unknown) =>
      entry === null || typeof entry !== "object" || Array.isArray(entry) ||
      !Number.isSafeInteger((entry as Record<string, unknown>).chatId) ||
      typeof (entry as Record<string, unknown>).senderId !== "string"))) {
      throw new Error("Stored Telegram state contains invalid restart records");
    }
    // Passive reaction context arrived with version 9; earlier states migrate without any.
    if (value.reactionContext !== undefined && !Array.isArray(value.reactionContext)) {
      throw new Error("Stored Telegram state contains invalid reaction context");
    }
    for (const item of value.pending as unknown as Record<string, unknown>[]) {
      if (item.attachments !== undefined && (!Array.isArray(item.attachments) ||
        item.attachments.some((entry: unknown) => entry === null || typeof entry !== "object" ||
          Array.isArray(entry) || typeof (entry as Record<string, unknown>).fileId !== "string" ||
          typeof (entry as Record<string, unknown>).identity !== "string"))) {
        throw new Error("Stored Telegram state contains invalid attachments");
      }
      // Coalescing bookkeeping is optional; a malformed value must not silently widen an input.
      for (const key of ["admittedAtMs", "inputMessageId", "coalescedParts"] as const) {
        const stored = item[key];
        if (stored !== undefined && (!Number.isSafeInteger(stored) || (stored as number) < 1)) {
          throw new Error("Stored Telegram state contains invalid pending coalescing metadata");
        }
      }
      if (item.lateFor !== undefined && (!Number.isSafeInteger(item.lateFor) || (item.lateFor as number) < 0)) {
        throw new Error("Stored Telegram state contains an invalid late control notice");
      }
    }
    return {
      offset: Number(value.offset ?? 0),
      pending: (value.pending as unknown as TelegramPendingDelivery[]).map((item) => ({
        ...item,
        nextChunkIndex: fromVersion === 1 ? 0 : Number(item.nextChunkIndex ?? 0),
      })),
      controls: hasControls && Array.isArray(value.controls)
        ? value.controls as unknown as TelegramControlRecord[] : [],
      ...(storedRestart === undefined ? {} : { restart: storedRestart as unknown as TelegramRestartRecord[] }),
      origins: hasControls && value.origins !== null && typeof value.origins === "object" && !Array.isArray(value.origins)
        ? value.origins as unknown as Record<string, TelegramOriginBinding> : {},
      targets: Array.isArray(value.targets) ? value.targets as unknown as TelegramObservedTarget[] : [],
      actions: Array.isArray(value.actions) ? value.actions as unknown as TelegramActionRecord[] : [],
      reactionContext: Array.isArray(value.reactionContext)
        ? value.reactionContext as unknown as TelegramReactionNote[] : [],
    };
  },
  initial: () => ({
    offset: 0, pending: [], controls: [], origins: {}, targets: [], actions: [], reactionContext: [],
  }),
});

/**
 * Everything one Telegram session module needs, and nothing of the adapter's mutable closure: the
 * host surface, the transport, the adapter's two contexts, and reads and commits of the one state
 * document every module shares.
 */
export interface TelegramSession {
  readonly gateway: TelegramGateway;
  /** The bot's own id, from `getMe`; the middle segment of every mapped session key. */
  readonly identity: string;
  /** Exactly the senders the live configuration admits, rechecked on every delivery. */
  readonly allowFrom: readonly string[];
  readonly transport: TelegramTransport;
  readonly api: TelegramTransport["api"];
  /** The bot token, used only to build one attachment download URL; never logged or stored. */
  readonly token: string;
  readonly stateConversation: Conversation;
  /** The adapter's own commit context: admission and every effect are part of its life. */
  readonly context: Context;
  /** The adapter context without its abort signal, for commits that must report truthfully after a stop. */
  readonly cleanupContext: Context;
  readonly signal: AbortSignal | undefined;
  /** The busy-mode every admitted message records; `undefined` keeps follow-up queueing. */
  readonly admittedWhenBusy: "steer" | undefined;
  /** Attachment ingress; absent keeps the previous text-only behavior. */
  readonly media: TelegramMediaIngress | undefined;
  /** Submissions a control flush already placed, so the normal delivery path answers that turn once. */
  readonly earlySubmissions: Map<number, Submission>;
  /** The current committed state copy. */
  state(): ChannelState;
  /** One commit of the state document; the committed copy becomes current. */
  update(change: (doc: Draft<ChannelState>) => void, context?: Context): Promise<void>;
  /** One commit that derives a value from the document, and may edit it. */
  commit<T>(work: (tx: Tx, doc: Draft<ChannelState>) => T | Promise<T>, context?: Context): Promise<T>;
  /** One commit of one pending record, when it is still queued. */
  updatePending(updateId: number, change: (item: TelegramPendingDelivery) => void, context?: Context): Promise<void>;
  /** The exact private chat and durable sender binding for one Telegram session key. */
  originOf(chatId: number): TelegramOriginBinding | undefined;
  /** Whether this sender is still in the live allowlist. */
  allows(senderId: string): boolean;
  /**
   * The native busy-mode to submit one admitted message with. Its own durable admission decided whether the
   * owner asked to steer; a run that another path owns always takes the conservative follow-up queueing, so no
   * owner answer is dropped and no scheduled answer is delivered twice.
   */
  submissionMode(conversation: Conversation, current: TelegramPendingDelivery): Promise<"steer" | "followUp">;
  /** False once the adapter is stopping or its context aborted. */
  active(): boolean;
  /** Stop the session: nothing new is admitted or delivered from here on. */
  stop(): void;
}

export interface TelegramSessionOptions {
  readonly gateway: TelegramGateway;
  readonly identity: string;
  readonly allowFrom: readonly string[];
  readonly transport: TelegramTransport;
  readonly token: string;
  readonly stateConversation: Conversation;
  readonly context: Context;
  readonly cleanupContext: Context;
  readonly signal: AbortSignal | undefined;
  readonly admittedWhenBusy: "steer" | undefined;
  readonly media: TelegramMediaIngress | undefined;
  /** The committed state this session opens with. */
  readonly state: ChannelState;
}

export function createTelegramSession(options: TelegramSessionOptions): TelegramSession {
  let current = options.state;
  let stopping = false;
  const update: TelegramSession["update"] = async (change, context = options.cleanupContext) => {
    current = await options.stateConversation.commit(async (tx) => {
      const doc = await tx.doc(TelegramState, options.stateConversation.id);
      change(doc);
      return copyJson(doc) as unknown as ChannelState;
    }, context);
  };
  const commit: TelegramSession["commit"] = async (work, context = options.context) => {
    const committed = await options.stateConversation.commit(async (tx) => {
      const doc = await tx.doc(TelegramState, options.stateConversation.id);
      return { value: await work(tx, doc), next: copyJson(doc) as unknown as ChannelState };
    }, context);
    current = committed.next;
    return committed.value;
  };
  return {
    gateway: options.gateway,
    identity: options.identity,
    allowFrom: options.allowFrom,
    transport: options.transport,
    api: options.transport.api,
    token: options.token,
    stateConversation: options.stateConversation,
    context: options.context,
    cleanupContext: options.cleanupContext,
    signal: options.signal,
    admittedWhenBusy: options.admittedWhenBusy,
    media: options.media,
    earlySubmissions: new Map<number, Submission>(),
    state: () => current,
    update,
    commit,
    async updatePending(updateId, change, context = options.context) {
      await commit((_tx, doc) => {
        const item = doc.pending.find((entry) => entry.updateId === updateId);
        if (item) change(item);
      }, context);
    },
    originOf(chatId) {
      return originBindingOf(current.origins, chatId, options.identity);
    },
    allows(senderId) {
      return options.allowFrom.includes(senderId);
    },
    submissionMode(conversation, pending) {
      function* ownerRequestIds(): Iterable<string> {
        for (const candidate of current.pending) {
          if (candidate.sessionKey === pending.sessionKey) yield requestIdFor(options.identity, candidate.updateId);
        }
      }
      return resolveOwnerBusyMode(conversation, pending.whenBusy, ownerRequestIds(), options.context);
    },
    active: () => !stopping && options.signal?.aborted !== true,
    stop() {
      stopping = true;
    },
  };
}

/**
 * Durable evidence is accepted only for exactly this bot's private chat with a decimal sender, so a
 * name, a group or another adapter's chat can never authorize a delivery or an action.
 */
export function originBindingOf(
  origins: Readonly<Record<string, TelegramOriginBinding>> | undefined,
  chatId: number,
  botId: string,
): TelegramOriginBinding | undefined {
  if (origins === undefined) return undefined;
  const binding = origins[String(chatId)];
  if (binding === undefined || binding.botId !== botId || binding.chatType !== "private") return undefined;
  if (typeof binding.senderId !== "string" || !/^\d+$/.test(binding.senderId)) return undefined;
  if (!Number.isSafeInteger(binding.admittedAtMs)) return undefined;
  return binding;
}

/** The chat id encoded by this adapter's own mapped session key, never a model-supplied value. */
export function chatIdForSession(sessionKey: string, botId: string): number | undefined {
  const prefix = `telegram:${botId}:chat:`;
  if (!sessionKey.startsWith(prefix)) return undefined;
  const raw = sessionKey.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(raw)) return undefined;
  const chatId = Number(raw);
  return Number.isSafeInteger(chatId) ? chatId : undefined;
}

/** The mapped session key of one private chat of this bot. */
export function telegramSessionKey(botId: string, chatId: number): string {
  return `telegram:${botId}:chat:${chatId}`;
}

export function requestIdFor(botId: string, updateId: number): string {
  return `telegram:${botId}:${updateId}`;
}

/**
 * The shared control-log bound: a reported terminal record is kept only while its notice is still
 * queued, so a hung provider plus repeated commands cannot grow the log.
 */
export function pruneTelegramControls<R extends TelegramControlRecord>(
  controls: readonly R[],
  pending: readonly TelegramPendingDelivery[],
): R[] {
  const reported = reportedControls(pending);
  return pruneControls(controls, (entry) => reported.has(entry.updateId));
}

/** Control update ids a queued notice still reports: its own acknowledgement or a late outcome. */
export function reportedControls(pending: readonly TelegramPendingDelivery[]): Set<number> {
  const reported = new Set<number>();
  for (const item of pending) {
    if (item.notice !== true) continue;
    reported.add(item.lateFor ?? item.updateId);
  }
  return reported;
}

/**
 * A durable origin binding is written before a message's conversation is mapped or submitted, so a
 * cron job (and its later outbox record) can never predate the admission evidence it relies on.
 */
export async function recordTelegramOrigin(
  session: TelegramSession,
  chatId: number,
  senderId: string,
): Promise<{ trusted: boolean; evictedChatId: string | null }> {
  const outcome: { trusted: boolean; evictedChatId: string | null } = { trusted: false, evictedChatId: null };
  const identity = session.identity;
  await session.commit((_tx, doc) => {
    const key = String(chatId);
    const existing = doc.origins[key];
    if (existing !== undefined) {
      if (existing.botId === identity && existing.chatType === "private" && existing.senderId === senderId) {
        // Refresh recency so an active private chat is not the first eviction candidate.
        existing.admittedAtMs = Date.now();
        outcome.trusted = true;
      } else {
        // Conflicting evidence for one private chat is not trustworthy: withhold it until a fresh
        // admission writes a consistent binding.
        delete doc.origins[key];
      }
      return;
    }
    if (Object.keys(doc.origins).length >= MAX_ORIGINS) {
      const oldest = Object.entries(doc.origins)
        .sort((left, right) => left[1].admittedAtMs - right[1].admittedAtMs)[0];
      if (oldest !== undefined) {
        outcome.evictedChatId = oldest[0];
        delete doc.origins[oldest[0]];
      }
    }
    doc.origins[key] = {
      botId: identity,
      chatType: "private",
      senderId,
      admittedAtMs: Date.now(),
    };
    outcome.trusted = true;
  });
  return outcome;
}

/**
 * An outbound message the bot actually sent becomes a durable, bounded action target. Its text is
 * only an excerpt for the model; the identity is what a later reply/reaction is checked against.
 * Observation is derived bookkeeping: a failed commit leaves the id unobserved (fail closed) and
 * never turns an already accepted external send into an ambiguous delivery.
 */
export async function rememberOutgoingTelegramTarget(
  session: TelegramSession,
  chatId: number,
  messageId: number,
  text: string,
): Promise<void> {
  if (!Number.isSafeInteger(messageId) || messageId < 1) return;
  try {
    await session.update((doc) => {
      observeTarget(doc, {
        chatId,
        messageId,
        direction: "outgoing",
        senderId: session.identity,
        text,
        observedAtMs: Date.now(),
      });
    });
  } catch {
    // Best effort: the send result and its durable delivery record stay authoritative.
  }
}

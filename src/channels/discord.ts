/**
 * The Discord channel adapter.
 *
 * It is an owner chat surface over the one running gateway, next to Telegram and the local CLI. It
 * owns Discord ingress admission, the durable channel outbox for admitted inputs and host notices,
 * the shared owner commands, scheduled-result and interruption-notice delivery, typing/receipt
 * feedback and the MCP owner surface for a mapped Discord chat. It never opens a second runtime,
 * never grants a tool and never widens another channel's authority.
 *
 * Authority is the host's, not this file's:
 * - ingress is admitted only for an explicitly allowlisted sender, in an allowlisted channel (or
 *   its parent thread channel) or an allowed direct message, and — in a guild — only when this bot
 *   is mentioned or the message replies to this bot, unless the guild policy is `open`;
 * - the session key is derived here from that authenticated evidence, never from model or user
 *   input, and the gateway re-validates it as an ordinary mapped chat;
 * - scheduled results and interruption notices are delivered only for a channel that has durable
 *   admission evidence for this bot and whose original sender is still allowlisted;
 * - model-facing coding tools and every other channel capability are unchanged: this adapter
 *   offers no tool.
 *
 * Delivery is at-most-once with an honest unknown: a write-ahead intent is committed before every
 * external send, a proven refusal is retried or held, and an ambiguous outcome is quarantined and
 * never resent. Durable input dedupe uses the message/​interaction snowflake as a request ID, so a
 * repeated Gateway event cannot become a second turn.
 *
 * This module owns the adapter's lifetime: the transport, its durable state document, the scheduled
 * outbox, the MCP/question/history surfaces, recovery and shutdown. Ingress lives in
 * `discord-ingress.ts`, the delivery loop in `discord-delivery.ts` and the owner controls in
 * `discord-controls.ts`; they share one typed session context (`discord-session.ts`) instead of this
 * closure's locals.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";
import { copyJson } from "@earendil-works/chord";
import { withCancel } from "@earendil-works/chord/context";
import { journalEvent, observeOperation } from "../observability.js";
import type { Conversation, ConversationId, DocumentReader } from "@earendil-works/pi-durable";
import type { FollowUpMode } from "../config.js";
import type { CronDeliveryRecord } from "../automation/cron-delivery.js";
import { CHANNEL_STATE_SESSION_SUFFIX } from "../history/scope.js";
import {
  MEDIA_LIMITS,
  createMediaStore,
  type MediaKind,
  type MediaStore,
} from "../media/attachments.js";
import { WorkGate } from "../media/outbound.js";
import {
  AskDeliveryUnknown,
  renderQuestionText,
} from "../questions/index.js";
import {
  detectHostCapabilities,
  type ChannelGateway,
  type HostRestartController,
} from "./contracts.js";
import { createOutboxDrainer, outboxFaultMessage } from "./outbox-drainer.js";
import type { DiscordHistoryRead, DiscordHistoryRegistry, DiscordHistoryRequest } from "./discord-history.js";
import {
  DISCORD_LIMITS,
  classifyDiscordError,
  isSnowflake,
  splitDiscordText,
  type DiscordInboundMessage,
  type DiscordTransport,
} from "./discord-transport.js";
import {
  MAX_RECEIPT_EMOJI_CHARS,
  createDiscordSession,
  originBindingOf,
} from "./discord-session.js";
import { createDiscordDelivery } from "./discord-delivery.js";
import { createDiscordControls, type DiscordControls } from "./discord-controls.js";
import { STARTUP_COMMAND_REFUSED, createDiscordIngress, type DiscordIngress } from "./discord-ingress.js";

/**
 * Attachment ingress for this adapter. Originals live under the configured workspace and stay
 * readable through the ordinary coding-tool policy; nothing is written to `dataDir` or an external
 * root. Discord's CDN URL is used once, at admission, and never persisted.
 */
export type DiscordMediaOptions = {
  readonly workspace: string;
  /** Workspace-relative directory; default `media`. */
  readonly directory?: string;
};

/** Host-owned full-process restart for the authenticated-owner `/restart` control. */
export type DiscordRestartHost = HostRestartController;

/** Best-effort read/working reactions painted on the admitted message and removed after the answer. */
export type DiscordReceiptOptions = {
  /** Default `👀`; `false` disables the receipt. */
  readonly read?: string | false;
  /** Default `🔧`; `false` disables the delayed working indicator. */
  readonly working?: string | false;
  /** Delay before the working indicator; default 2,000 ms. */
  readonly delayMs?: number;
};

export type DiscordOptions = {
  /** Explicit user snowflakes; a message from anyone else is ignored. A wildcard is refused. */
  readonly allowFrom: readonly string[];
  /**
   * Direct messages are governed by `allowFrom` alone unless this is set. When set, it is the sole
   * authority for DMs and can only narrow: the sender must pass both lists.
   */
  readonly dmAllowFrom?: readonly string[];
  /** Channel or thread IDs this bot may answer in; empty means every channel the bot can read. */
  readonly allowChannels?: readonly string[];
  /** `mention` (default) requires a mention or a reply to this bot; `open` answers every message. */
  readonly groupPolicy?: "mention" | "open";
  /**
   * Configured owner busy-mode, persisted on each admitted message so recovery and a later config
   * change cannot alter an already admitted message's semantics. Absent keeps follow-up queueing.
   */
  readonly followUpMode?: FollowUpMode;
  /** Absent keeps the attachment-disabled behavior for SDK callers. */
  readonly media?: DiscordMediaOptions;
  /** Absent means `/restart` is neither advertised nor applied in this host. */
  readonly restart?: DiscordRestartHost;
  /** Read/working feedback; absent keeps the defaults, `false` disables one. */
  readonly receipts?: DiscordReceiptOptions;
  /** Progressive single-message edits while a turn runs; default true. */
  readonly streaming?: boolean;
};

export type DiscordPendingAttachment = {
  readonly attachmentId: string;
  readonly kind: MediaKind;
  readonly originalName: string;
  readonly contentType?: string;
  readonly status: "stored" | "failed";
  readonly relativePath?: string;
  readonly bytes?: number;
  /** Fixed reason for a failed store; never transport or filesystem text. */
  readonly note?: string;
};

/**
 * One durably admitted item: an owner input, a host notice, or a command acknowledgement. `key` is
 * `m:<messageId>` for a message, `i:<interactionId>` for an application command, or a host-owned
 * `restart:`/`unconfirmed:` key for a notice this adapter generates.
 */
export type DiscordPendingDelivery = {
  key: string;
  channelId: string;
  sessionKey: string;
  senderId: string;
  text: string;
  admittedAtMs: number;
  nextChunkIndex: number;
  lastText?: string;
  /** The one message this turn owns: a preview that the final answer edits, or the first chunk. */
  sentMessageId?: string;
  /** `unknown`: an ambiguous external outcome. `failed`: a known rejection, held for inspection. */
  deliveryStatus?: "sending" | "unknown" | "failed";
  /**
   * Written before one external request leaves and cleared only with its result. An intent left by a
   * crash is ambiguous: a reopen quarantines the record and never resends it.
   */
  sendIntent?: {
    text: string;
    stage: "preview" | "final";
    /** Final chunk this request would deliver; absent for a preview edit. */
    chunkIndex?: number;
    startedAt: number;
  };
  unknownSince?: number;
  /** A command acknowledgement: delivered as fixed text, never submitted to the model. */
  notice?: boolean;
  /** The acknowledgement is withheld until the command's native call returns or reports that it is still pending. */
  hold?: boolean;
  /** The busy-mode this message was admitted under; absent is the historical follow-up queueing. */
  whenBusy?: "steer";
  /** Admitted attachments, stored before the model saw anything. */
  attachments?: DiscordPendingAttachment[];
  /** The inbound message this answer references once, without pinging its author. */
  replyToMessageId?: string;
};

/**
 * One authenticated control command. `admitted` is committed with its acknowledgement before the
 * native call; `applied` and `refused` after it returns; `unconfirmed` when a reopen found it
 * interrupted and reported that instead of replaying it.
 */
export type DiscordControlRecord = {
  key: string;
  command: string;
  status: "admitted" | "applied" | "refused" | "unconfirmed";
  channelId: string;
  senderId: string;
};

export type DiscordRestartRecord = { channelId: string; senderId: string };

/** Durable authenticated sender-to-channel evidence, re-checked before every later delivery. */
export type DiscordOriginBinding = {
  botId: string;
  senderId: string;
  kind: "channel" | "thread" | "dm";
  parentChannelId?: string;
  admittedAtMs: number;
};

export type DiscordChannelState = {
  /** Bounded recent admitted identities, so a repeated Gateway event is not a second turn. */
  admitted: string[];
  pending: DiscordPendingDelivery[];
  controls: DiscordControlRecord[];
  restart?: DiscordRestartRecord[];
  origins: Record<string, DiscordOriginBinding>;
};

// Stored alongside the adapter's stable channel conversation, not in a plaintext sidecar.
export const DiscordState = defineDoc<DiscordChannelState>({
  kind: "nanobot.discord-state",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
  initial: () => ({ admitted: [], pending: [], controls: [], origins: {} }),
});

/** The shared channel host surface plus the late-bound read-only Discord history registry. */
export interface DiscordGateway extends ChannelGateway {
  /**
   * Late-bound registry for the read-only Discord history capability. The runtime creates it when
   * Discord is configured and offers the tool only in a mapped Discord chat; this adapter attaches
   * the live, call-time-checked host while it runs.
   */
  discordHistory?: DiscordHistoryRegistry;
}

export async function runDiscord(
  gateway: DiscordGateway,
  transport: DiscordTransport,
  options: DiscordOptions,
  context: Context,
): Promise<void> {
  validateOptions(options);
  const mediaStore = createMediaStoreFor(options.media);
  const mediaWork = new WorkGate(MEDIA_LIMITS.maxConcurrentWork);
  /**
   * Optional host operations this adapter may call, resolved once from the host surface. A narrow SDK
   * host keeps `/new`, `/abort` (and `/stop`) and `/help` only; the rest are neither advertised nor
   * applied, and typing one gets a truthful refusal instead of a half-working control.
   */
  const hostCommands = detectHostCapabilities(gateway, options.restart);
  const scope = withCancel(context);
  const adapterContext = scope.context;
  const signal = adapterContext.abortSignal;
  if (signal?.aborted) return;

  await transport.start(adapterContext);
  const identity = transport.botId;
  if (!isSnowflake(identity)) {
    await transport.stop().catch(() => undefined);
    throw new Error("Discord transport connected without a valid bot identity");
  }
  let detachMcpSurface: (() => void) | undefined;
  let detachAskSurface: (() => void) | undefined;
  let scanTimer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeMessage: (() => void) | undefined;
  let unsubscribeInteraction: (() => void) | undefined;
  let detachHistory: (() => void) | undefined;
  /**
   * Ingress that arrives between the Gateway's READY and the point this adapter knows its durable
   * state is buffered in memory (bounded, never durable) and handed to ingress afterwards. The
   * alternative would silently lose a message the owner already saw; the buffer grants no authority,
   * because every replayed event goes through the same admission checks it would have had.
   */
  let ingress: DiscordIngress | undefined;
  const startupIngress: DiscordInboundMessage[] = [];
  let startupOverflow = 0;
  /** Release every handle this adapter took, in the order a failed setup or a stop needs. */
  const teardownAdapters = async (): Promise<void> => {
    unsubscribeMessage?.();
    unsubscribeInteraction?.();
    detachHistory?.();
    detachMcpSurface?.();
    detachAskSurface?.();
    if (scanTimer !== undefined) clearInterval(scanTimer);
    await transport.stop().catch(() => undefined);
  };
  // Ingress capture is attached before any durable work: the Gateway has already reported READY, so
  // an event arriving now must be buffered (bounded, in memory) rather than silently lost.
  unsubscribeMessage = transport.onMessage((message) => {
    if (ingress === undefined) {
      if (startupIngress.length >= DISCORD_LIMITS.maxStartupIngress) {
        startupOverflow += 1;
        return;
      }
      startupIngress.push(message);
      return;
    }
    ingress.acceptMessage(message);
  });
  unsubscribeInteraction = transport.onInteraction((interaction) =>
    ingress === undefined
      // A command cannot be acknowledged with its real outcome while recovery is still running, and
      // the acknowledgement window is three seconds. Answer with one fixed refusal; nothing is
      // admitted, stored or echoed, and the owner may retry once the gateway is serving.
      ? Promise.resolve({ text: STARTUP_COMMAND_REFUSED, ephemeral: true })
      : ingress.handleInteraction(interaction));

  let stateConversation: Conversation;
  let initialState: DiscordChannelState;
  try {
    stateConversation = await gateway.conversationFor(
      `discord:${identity}${CHANNEL_STATE_SESSION_SUFFIX}`,
      context,
    );
    initialState = await stateConversation.commit(async (tx) =>
      copyJson(await tx.doc(DiscordState, stateConversation.id)) as unknown as DiscordChannelState,
    context);
  } catch (error) {
    await teardownAdapters();
    throw error;
  }

  const session = createDiscordSession({
    gateway,
    transport,
    options,
    identity,
    adapterContext,
    hostCommands,
    mediaStore,
    mediaWork,
    stateConversation,
    stateToken: DiscordState,
    initialState,
  });
  const lifecycle = session.lifecycle;
  const adapterActive = (): boolean => lifecycle.active();
  let fatal: unknown;

  /**
   * The delivery loop and the control coordinator gate each other: a gated channel holds its inputs,
   * and a settled control drains. The coordinator is created second, so only the gate is late-bound;
   * no dispatch can run between the two constructions.
   */
  let ownerControls: DiscordControls | undefined;
  const delivery = createDiscordDelivery(session, {
    gated: (channelId) => ownerControls?.controls.gated(channelId) ?? false,
  });
  ownerControls = createDiscordControls(session, {
    drain: () => delivery.drain(),
    inFlight: delivery.inFlight,
    prepareInputContent: delivery.prepareInputContent,
    onFatal(error) {
      fatal ??= error;
      scope.cancel(error instanceof Error ? error : new Error("Discord control command failed"));
    },
  });
  const controls = ownerControls;

  // ── Scheduled results and interruption notices ───────────────────────────

  /**
   * Send one chunk of a scheduled record behind its write-ahead intent. `sent` advances the durable
   * cursor; `kept` leaves the record in the state already committed (pending, unknown or failed).
   */
  const sendScheduledChunk = async (
    sessionKey: string,
    recordId: string,
    channelId: string,
    chunk: string,
    index: number,
  ): Promise<"sent" | "kept"> => {
    const clearIntent = () => outbox.update(sessionKey, recordId, (entry) => {
      if (entry.status === "sending" || entry.sendIntent !== undefined) {
        entry.status = "pending";
        delete entry.sendIntent;
      }
    });
    // The bot-wide rate-limit window gates every chunk, not only the record's dispatch.
    if (!session.rateLimit.open()) return "kept";
    let requestStarted = false;
    try {
      let acquired = false;
      const intent = await outbox.update(sessionKey, recordId, (entry) => {
        if (entry.status !== "pending") return;
        entry.status = "sending";
        entry.sendIntent = { text: chunk, chunkIndex: index, startedAt: Date.now() };
        acquired = true;
      }, adapterContext);
      // Only a fresh intent acquired by this invocation on a live pending record may precede the send.
      if (!acquired || intent?.status !== "sending" || intent.sendIntent?.chunkIndex !== index) return "kept";
      if (!session.rateLimit.open()) {
        await clearIntent();
        return "kept";
      }
      requestStarted = true;
      await transport.send({ channelId, text: chunk });
      const accepted = await outbox.update(sessionKey, recordId, (entry) => {
        entry.status = "pending";
        delete entry.sendIntent;
        delete entry.unknownSince;
        entry.nextChunkIndex = Math.max(entry.nextChunkIndex, index + 1);
      });
      return accepted === undefined ? "kept" : "sent";
    } catch (error) {
      if (!requestStarted) {
        // A failed/aborted intent commit made no external request. Do not quarantine it as an
        // ambiguous Discord send; keep it retryable.
        await clearIntent().catch(async (clearError: unknown) => {
          await outbox.reportFault(sessionKey, outboxFaultMessage(clearError));
        });
        if (!signal?.aborted) await outbox.reportFault(sessionKey, outboxFaultMessage(error));
        return "kept";
      }
      const classified = classifyDiscordError(error);
      session.rateLimit.note(classified);
      if (classified.outcome === "unknown") {
        await outbox.markUnknown(sessionKey, recordId);
      } else if (classified.outcome === "not-sent") {
        await clearIntent();
      } else {
        await outbox.markFailed(sessionKey, recordId, "Discord refused this delivery");
      }
      return "kept";
    }
  };

  /**
   * The host's durable outbox for completed cron results and interruption notices. The session key
   * is only a candidate locator: durable admission evidence for this bot and channel authorizes each
   * delivery, re-checked against the live configuration.
   */
  const outbox = createOutboxDrainer<{ readonly channelId: string }>({
    outbox: gateway.cronOutbox,
    context: adapterContext,
    cleanupContext: session.cleanupContext,
    decodeSession: (sessionKey) => {
      const decoded = decodeDiscordSessionKey(sessionKey, identity);
      return decoded === undefined ? undefined : { channelId: decoded.channelId };
    },
    scopeOf: (target) => target.channelId,
    authorizeOrigin: (target) => {
      const binding = originBindingOf(session.state.current().origins, target.channelId, identity);
      // Missing evidence is a reversible hold: a later authenticated admission restores it.
      if (binding === undefined) {
        return { status: "withheld", reason: "origin channel has no durable admission evidence" };
      }
      return authorizedOrigin(target.channelId) === undefined ? { status: "unauthorized" } : { status: "deliver" };
    },
    async deliverRecord(sessionKey, target, record: CronDeliveryRecord) {
      const chunks = splitDiscordText(record.text);
      for (let index = record.nextChunkIndex; index < chunks.length; index++) {
        if (await sendScheduledChunk(sessionKey, record.id, target.channelId, chunks[index]!, index) !== "sent") {
          return "kept";
        }
      }
      return "delivered";
    },
    // A known rate-limit window is waited out: nothing is attempted until it opens.
    admitDispatch: () => session.rateLimit.open(),
    observe: (_sessionKey, target, record, run) => observeOperation("gateway.discord.scheduled_delivery", {
      "channel.id": target.channelId, "delivery.id": record.id,
    }, run),
    maxActive: DISCORD_LIMITS.maxScheduledActive,
    active: adapterActive,
    label: "Discord",
  });

  // ── MCP owner surface ─────────────────────────────────────────────────────

  /** The exact channel and durable sender binding for one Discord session key, or `undefined`. */
  /**
   * One channel's durable admission evidence, re-checked against the live configuration the same way
   * ingress is. Reply destinations, scheduled results and MCP notices all come through here, so a
   * channel removed from `allowChannels`, a DM sender removed from `dmAllowFrom` or a sender removed
   * from `allowFrom` stops receiving anything without waiting for a restart.
   */
  const authorizedOrigin = (channelId: string): { readonly channelId: string; readonly senderId: string } | undefined => {
    const binding = originBindingOf(session.state.current().origins, channelId, identity);
    if (binding === undefined) return undefined;
    if (!discordOriginAllowed(
      binding.senderId, binding.kind, channelId, binding.parentChannelId, options,
    )) return undefined;
    return { channelId, senderId: binding.senderId };
  };

  const ownerChannelFor = (sessionKey: string): { readonly channelId: string; readonly senderId: string } | undefined => {
    const decoded = decodeDiscordSessionKey(sessionKey, identity);
    if (decoded === undefined) return undefined;
    const owner = authorizedOrigin(decoded.channelId);
    // The session key also names the placement; a channel whose key kind changed is not the owner.
    if (owner === undefined) return undefined;
    const binding = originBindingOf(session.state.current().origins, decoded.channelId, identity);
    return binding === undefined || binding.kind !== decoded.kind ? undefined : owner;
  };

  detachMcpSurface = gateway.mcpSurfaces?.attach({
    owns: (sessionKey) => adapterActive() && ownerChannelFor(sessionKey) !== undefined,
    async deliverAuthorization(sessionKey, authorization, _context) {
      if (!adapterActive()) throw new Error("the Discord adapter is stopping");
      const owner = ownerChannelFor(sessionKey);
      if (owner === undefined) throw new Error("the requesting Discord channel is no longer authorized");
      if (authorization.expiresAtMs <= Date.now()) throw new Error("authorization URL expired before delivery");
      // No model turn and no durable record: this one-time URL exists only in this channel.
      await transport.send({
        channelId: owner.channelId,
        text: [
          "MCP OAuth authorization URL (owner only):",
          authorization.url,
          `Valid until ${new Date(authorization.expiresAtMs).toISOString()}.`,
          "Open it as the owner. If the browser cannot reach this host, paste the callback URL back into this channel.",
          "This gateway does not store this URL or its state in channel state.",
        ].join("\n"),
      });
    },
    async deliverNotice(sessionKey, text, _context) {
      if (!adapterActive()) return;
      const owner = ownerChannelFor(sessionKey);
      if (owner === undefined) return;
      await transport.send({ channelId: owner.channelId, text });
    },
  });

  // ── Owner questions (`ask_user`) ──────────────────────────────────────────

  /**
   * Deliver one already-durable question to the exact authenticated channel that owns its session,
   * as plain text with numbered options; the owner answers with an ordinary message, claimed at
   * admission. An ambiguous send is reported unknown, so the question is quarantined, never resent.
   */
  detachAskSurface = gateway.askSurfaces?.attach({
    supportsInlineApproval: true,
    owns: (sessionKey) => adapterActive() && ownerChannelFor(sessionKey) !== undefined,
    async deliverQuestion(sessionKey, question) {
      if (!adapterActive()) throw new Error("the Discord adapter is stopping");
      const owner = ownerChannelFor(sessionKey);
      if (owner === undefined) throw new Error("the requesting Discord channel is no longer authorized");
      try {
        await transport.send({ channelId: owner.channelId, text: renderQuestionText(question, "cli", Date.now()) });
      } catch (error) {
        const classified = classifyDiscordError(error);
        session.rateLimit.note(classified);
        if (classified.outcome === "unknown") throw new AskDeliveryUnknown();
        throw new Error("Discord refused the question message");
      }
    },
  });

  // ── Read-only history host ────────────────────────────────────────────────

  /**
   * The model-facing history tool resolves this at call time. Authorization is recomputed from the
   * durable admission evidence and the *current* configuration on every read, so a channel removed
   * from the allowlist, a sender removed from `allowFrom`/`dmAllowFrom`, or a stopped adapter loses
   * access immediately. The transport then checks this sender's own Discord permissions (never only
   * the bot's) and fails closed when it cannot.
   */
  detachHistory = gateway.discordHistory?.attach({
    async read(sessionKey, request: DiscordHistoryRequest): Promise<DiscordHistoryRead> {
      const decoded = decodeDiscordSessionKey(sessionKey, identity);
      if (decoded === undefined) return { ok: false, refusal: "forbidden" };
      const owner = ownerChannelFor(sessionKey);
      if (owner === undefined) return { ok: false, refusal: "forbidden" };
      if (transport.history === undefined) return { ok: false, refusal: "unsupported" };
      if (decoded.kind !== "dm" && decoded.guildId === undefined) return { ok: false, refusal: "forbidden" };
      // A direct message has no guild to select a channel in: the only readable history is that DM.
      if (decoded.kind === "dm" && (request.channelId !== undefined || request.channelName !== undefined)) {
        return { ok: false, refusal: "forbidden" };
      }
      try {
        return await transport.history({
          ...request,
          viewerId: owner.senderId,
          guildId: decoded.kind === "dm" ? null : decoded.guildId!,
          sessionMode: decoded.kind,
          sessionChannelId: decoded.channelId,
          allowChannels: options.allowChannels ?? [],
        });
      } catch {
        // The capability is live; the read itself failed. Never surface transport text.
        return { ok: false, refusal: "read-failed" };
      }
    },
  });
  if (gateway.discordHistory !== undefined && transport.history === undefined) {
    // A registry with a transport that cannot read history still answers every call with one fixed
    // refusal; the tool is never listed as a capability that silently returns nothing.
    detachHistory ??= gateway.discordHistory.attach({
      async read(): Promise<DiscordHistoryRead> {
        return { ok: false, refusal: "unsupported" };
      },
    });
  }

  // ── Ingress ───────────────────────────────────────────────────────────────

  ingress = createDiscordIngress(session, {
    admitNotice: controls.admitNotice,
    handleControl: controls.handleControl,
    drain: () => delivery.drain(),
    reportFault: (sessionKey, text) => outbox.reportFault(sessionKey, text),
    releaseWithheld: (sessionKey) => outbox.releaseWithheld(sessionKey),
  }, { buffered: startupIngress.splice(0), overflow: startupOverflow });

  // ── Recovery on open ──────────────────────────────────────────────────────

  try {
    // A control recorded but never confirmed may or may not have taken effect: report it once, never replay it.
    const interrupted = await controls.recoverInterrupted();
    if (interrupted > 0) {
      console.warn(`Discord ${interrupted} control command(s) were interrupted; their effect is unconfirmed.`);
    }
    // A restart this store recorded was requested by the process this one replaced: confirm it is live
    // in every channel that asked, through the same durable notice queue every other notice uses.
    await controls.confirmRestartLive();
    // An unresolved write-ahead intent may have reached Discord before a crash.
    for (const item of session.state.current().pending.filter(
      (entry) => entry.sendIntent !== undefined || entry.deliveryStatus === "sending",
    )) {
      await delivery.markUnknown(item.key);
      console.warn(`Discord delivery outcome unknown for ${item.key}; inspect the Durable channel-state record.`);
    }
    await outbox.recover();
    lifecycle.serving = true;
    journalEvent("discord.serving", { "queue.depth": session.state.current().pending.length });
    delivery.drain();
    // Cosmetic and best effort: a slow or failed registration must not delay ingress.
    void transport.registerCommands(controls.commandSpecs()).catch(() => undefined);
    outbox.requestScan();
    scanTimer = setInterval(() => {
      delivery.resetCycle();
      controls.controls.resumeDeferred();
      delivery.drain();
      outbox.requestScan();
    }, DISCORD_LIMITS.scheduledScanMs);
    scanTimer.unref?.();
  } catch (error) {
    // A failed recovery or service start must deactivate retained surface references and tear down.
    lifecycle.stopping = true;
    scope.cancel(error instanceof Error ? error : new Error("Discord startup failed"));
    await teardownAdapters();
    throw error;
  }

  // Recovery is done: replay the buffered ingress in its original order, then admit live events
  // directly. Both paths use the same serial chain, so ordering never depends on arrival timing.
  ingress.release();

  try {
    await aborted(signal);
  } finally {
    lifecycle.stopping = true;
    controls.dispose();
    // Stop accepting events, then abort and drain already-admitted ingress
    // before taking the active-task snapshot or closing the transport/store.
    unsubscribeMessage?.();
    unsubscribeInteraction?.();
    detachHistory?.();
    detachMcpSurface?.();
    detachAskSurface?.();
    scope.cancel(new DOMException("Discord adapter stopped", "AbortError"));
    await ingress.idle();
    session.feedback.stopAllTyping();
    await session.feedback.clearAll();
    await Promise.allSettled([delivery.idle(), controls.controls.idle(), outbox.idle()]);
    await teardownAdapters();
  }
  if (fatal !== undefined) throw fatal;
}

// ── Module-level types and pure helpers ─────────────────────────────────────

/**
 * Decode one Discord session key this adapter owns back to its channel and kind. Only keys this
 * adapter itself writes are decodable; anything else yields `undefined`.
 */
export function decodeDiscordSessionKey(
  sessionKey: string,
  botId: string,
): { readonly channelId: string; readonly kind: "channel" | "thread" | "dm"; readonly guildId?: string } | undefined {
  const dm = new RegExp(`^discord:${escapeRegExp(botId)}:dm:(\\d{1,20})$`, "u").exec(sessionKey);
  if (dm !== null) return { channelId: dm[1]!, kind: "dm" };
  const guild = new RegExp(
    `^discord:${escapeRegExp(botId)}:guild:(\\d{1,20}):(channel|thread):(\\d{1,20})$`,
    "u",
  ).exec(sessionKey);
  if (guild !== null) {
    return { channelId: guild[3]!, kind: guild[2] as "channel" | "thread", guildId: guild[1]! };
  }
  return undefined;
}

/**
 * One durable origin binding's live channel authorization, using exactly the ingress rules: a
 * sender must be in `allowFrom`; a DM is additionally gated by a non-empty `dmAllowFrom`; a
 * channel or thread must pass `allowChannels`, where an absent or empty list allows every channel
 * and a thread is allowed when either its own or its parent channel is listed. This is the same rule
 * ingress (`discord-ingress.ts`, which keeps its own inline copy of these checks) applies to
 * messages, and it is the one decision point for reply and scheduled delivery (`authorizedOrigin`)
 * and cron shell authority, so a sender removed from `allowFrom`, a DM sender removed from
 * `dmAllowFrom` or a channel removed from `allowChannels` loses all of those together. If the
 * ingress copy changes, this helper must change with it.
 */
export function discordOriginAllowed(
  senderId: string,
  kind: "channel" | "thread" | "dm",
  channelId: string,
  parentChannelId: string | undefined,
  config: {
    readonly allowFrom: readonly string[];
    readonly dmAllowFrom?: readonly string[];
    readonly allowChannels?: readonly string[];
  },
): boolean {
  if (!config.allowFrom.includes(senderId)) return false;
  if (kind === "dm") {
    const dm = config.dmAllowFrom;
    return dm === undefined || dm.length === 0 || dm.includes(senderId);
  }
  const allow = config.allowChannels ?? [];
  if (allow.length === 0) return true;
  return allow.includes(channelId) || (parentChannelId !== undefined && allow.includes(parentChannelId));
}

/**
 * Shell authority for one `discord:<botId>:...` session key, the channel half of the host's
 * scheduled-run check. The durable origin binding must belong to this bot and carry the same kind
 * the key names, and it must still pass the ingress rules `discordOriginAllowed` applies.
 */
export async function authorizeDiscordShellOrigin(options: {
  readonly sessionKey: string;
  readonly config: {
    readonly allowFrom: readonly string[];
    readonly dmAllowFrom?: readonly string[];
    readonly allowChannels?: readonly string[];
  };
  /** The mapped conversation of one host-owned state key, absent when this host never mapped it. */
  readonly stateConversationId: (stateSessionKey: string) => Promise<ConversationId | undefined>;
  readonly harness: DocumentReader;
  readonly context: Context;
}): Promise<boolean> {
  const identityMatch = /^discord:([^:]+):/u.exec(options.sessionKey);
  if (identityMatch === null) return false;
  const identity = identityMatch[1]!;
  const decoded = decodeDiscordSessionKey(options.sessionKey, identity);
  if (decoded === undefined) return false;
  const stateId = await options.stateConversationId(`discord:${identity}${CHANNEL_STATE_SESSION_SUFFIX}`);
  if (stateId === undefined) return false;
  const state = await options.harness.snapshot(DiscordState, stateId, options.context);
  const binding = state?.origins?.[decoded.channelId];
  if (binding === undefined || binding.botId !== identity || binding.kind !== decoded.kind) return false;
  // The channel's own ingress rules, through the same helper `authorizedOrigin` uses: a DM
  // sender removed from `allowFrom` stays out even when still listed in `dmAllowFrom`, and an
  // empty `allowChannels` allows every channel rather than none.
  return discordOriginAllowed(
    binding.senderId, binding.kind, decoded.channelId, binding.parentChannelId, options.config,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Validate the adapter options before any transport, conversation or network call. */
export function validateOptions(options: DiscordOptions): void {
  if (!Array.isArray(options.allowFrom) || options.allowFrom.length === 0) {
    throw new Error("Discord requires a non-empty allowFrom list of user snowflakes");
  }
  if (options.allowFrom.some((id) => !isSnowflake(id)) || new Set(options.allowFrom).size !== options.allowFrom.length) {
    throw new Error("Discord allowFrom must contain unique decimal user snowflakes");
  }
  for (const list of [options.dmAllowFrom, options.allowChannels]) {
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.some((id) => !isSnowflake(id))) {
      throw new Error("Discord allowlists must contain decimal snowflakes");
    }
  }
  if (options.groupPolicy !== undefined && options.groupPolicy !== "mention" && options.groupPolicy !== "open") {
    throw new Error("Discord groupPolicy must be mention or open");
  }
  if (options.media !== undefined) {
    if (typeof options.media.workspace !== "string" || options.media.workspace.trim() === "") {
      throw new Error("Discord media.workspace must be a non-empty string");
    }
  }
  if (options.receipts !== undefined) {
    for (const emoji of [options.receipts.read, options.receipts.working]) {
      if (emoji === undefined || emoji === false) continue;
      if (typeof emoji !== "string" || emoji.trim() === "" || emoji.length > MAX_RECEIPT_EMOJI_CHARS) {
        throw new Error(`Discord receipts must be false or a short emoji (at most ${MAX_RECEIPT_EMOJI_CHARS} characters)`);
      }
    }
    if (options.receipts.delayMs !== undefined &&
        (!Number.isFinite(options.receipts.delayMs) || options.receipts.delayMs < 0 || options.receipts.delayMs > 10_000)) {
      throw new Error("Discord receipts.delayMs must be from 0 to 10000");
    }
  }
}

function createMediaStoreFor(options: DiscordMediaOptions | undefined): MediaStore | undefined {
  if (options === undefined) return undefined;
  return createMediaStore({
    workspace: options.workspace,
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    // Discord originals live in their own child directory, so a locator never shares names with
    // another channel's stored original.
    childDirectory: "discord",
  });
}

function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal === undefined || signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

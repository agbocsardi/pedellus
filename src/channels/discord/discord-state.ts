import type { FollowUpMode } from "../../types/config.js";
/**
 * The Discord channel state document and host-facing adapter contracts: options, durable pending and
 * control records, origin bindings and the gateway surface the adapter composes.
 *
 * The adapter (`discord.ts`) and its extracted modules (`discord-ingress`, `discord-delivery`,
 * `discord-controls`, `discord-session`) share these shapes without depending on the adapter module.
 */
import { defineDoc } from "@earendil-works/pi-durable";

import type { MediaKind } from "../../media/attachments.js";
import type { ChannelGateway, HostRestartController } from "../contracts.js";
import type { DiscordHistoryRegistry } from "./discord-history.js";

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


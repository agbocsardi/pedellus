/**
 * Discord ingress: which Gateway event is admitted, what the model is shown for it, and the serial
 * order in which events reach admission.
 *
 * Admission is the whole authority decision of this adapter. A message is admitted only for an
 * explicitly allowlisted sender, in an allowlisted channel (or its parent thread channel) or an
 * allowed direct message, and — in a guild — only when this bot is mentioned or the message replies
 * to this bot, unless the guild policy is `open`. A callback-shaped body is consumed before any
 * transcript or model admission and only for the sender this channel recorded. Everything else is
 * dropped without a record, a notice or a model call.
 *
 * This module never grants a tool and never resolves a conversation for a chat it did not admit; it
 * hands an admitted input to the durable queue and lets the delivery loop own the answer.
 */
import type { Draft } from "@earendil-works/chord";
import { MediaRejected, type MediaKind, type MediaStore } from "../../media/attachments.js";
import { boundedResponseBody } from "../../media/outbound.js";
import { looksLikeOAuthCallback } from "../../integrations/mcp/surface.js";
import { journalEvent, observeOperation } from "../../shared/diagnostics/observability.js";
import {
  AskQuestionsDoc,
  claimQuestionAnswer,
  claimTypedQuestionAnswer,
  matchTypedOptionChoice,
  validQuestionRecord,
  type AskOptionId,
} from "../../shared/questions/index.js";
import { handleOAuthCallback } from "../controls.js";
import type {
  DiscordChannelState,
  DiscordOriginBinding,
  DiscordPendingAttachment,
} from "./discord-state.js";
import {
  DISCORD_LIMITS,
  boundedDiscordLabel,
  discordAttachmentText,
  discordQuotedContext,
  discordSpeakerLabel,
  looksLikeDiscordCommand,
  resolveDiscordMentions,
  type DiscordInboundAttachment,
  type DiscordInboundMessage,
  type DiscordInteraction,
  type DiscordInteractionResponse,
  type DiscordReplyReference,
} from "./discord-transport.js";
import {
  MAX_PENDING,
  originBindingOf,
  sessionKeyForBinding,
  type DiscordNoticeTarget,
  type DiscordSession,
} from "./discord-session.js";

/** One fixed reply for a command that arrived before durable recovery finished. */
export const STARTUP_COMMAND_REFUSED =
  "The gateway is still starting, so this command was not accepted and nothing changed. Try again in a moment.";

/** A diagnostic, never a delivery: the binding was dropped to keep the origin map bounded. */
const ORIGIN_EVICTED = "origin admission binding evicted at capacity; a fresh admission restores it";

/**
 * The adapter operations ingress needs. They are passed in so this module owns admission only: the
 * durable notice queue, the control coordinator and the delivery loop stay with their own modules.
 */
export interface DiscordIngressHost {
  /** Queue one bounded host notice on this adapter's durable queue. */
  admitNotice(
    key: string,
    target: DiscordNoticeTarget,
    text: string,
    limit?: number,
    hold?: boolean,
    dedupe?: boolean,
  ): Promise<void>;
  /** Apply one authenticated control command addressed by its durable record key. */
  handleControl(
    target: DiscordNoticeTarget & { readonly key: string },
    parsed: Exclude<ParsedDiscordInput, { kind: "input" }>,
    interaction: boolean,
  ): Promise<void>;
  /** Dispatch admitted deliveries again. */
  drain(): void;
  /** Report a fault against one session's scheduled outbox. */
  reportFault(sessionKey: string, text: string): Promise<void>;
  /** Release the scheduled results withheld for a session whose origin was just admitted. */
  releaseWithheld(sessionKey: string): Promise<void>;
}

/**
 * Events the adapter captured between the Gateway's READY and its first durable state read. They are
 * handed to ingress once the session exists so they keep their original place in the order.
 */
export interface DiscordIngressStartup {
  readonly buffered: readonly DiscordInboundMessage[];
  readonly overflow: number;
}

/** Message, command and interaction ingress of one adapter lifetime. */
export interface DiscordIngress {
  /** One Gateway message event: buffered until recovery ends, admitted afterwards. */
  acceptMessage(message: DiscordInboundMessage): void;
  /** One application command; refused with fixed text while recovery still runs. */
  handleInteraction(interaction: DiscordInteraction): Promise<DiscordInteractionResponse>;
  /**
   * Recovery ended: replay the buffered events in their original order, then admit live events
   * directly. Both paths use the same serial chain, so ordering never depends on arrival timing.
   */
  release(): void;
  /** Settles when every accepted event has been handled. */
  idle(): Promise<void>;
}

export function createDiscordIngress(
  session: DiscordSession,
  host: DiscordIngressHost,
  startup: DiscordIngressStartup = { buffered: [], overflow: 0 },
): DiscordIngress {
  /**
   * Ingress that arrives between the Gateway's READY and the end of durable recovery is buffered in
   * memory (bounded, never durable) and replayed in its original order afterwards. The alternative
   * would silently lose a message the owner already saw; the buffer grants no authority, because
   * every replayed event goes through the same admission checks it would have had.
   */
  const startupIngress: DiscordInboundMessage[] = [...startup.buffered];
  let startupOverflow = startup.overflow;
  let ready = false;
  let chain: Promise<void> = Promise.resolve();
  /** One serial ingress order: a buffered replay and a live event never race for admission. */
  const enqueue = (message: DiscordInboundMessage): void => {
    chain = chain
      .then(() => admitMessage(message))
      .catch(() => {
        if (!session.signal?.aborted) console.warn("Discord inbound message was not admitted.");
      });
  };

  const admittedWhenBusy = session.options.followUpMode === "steer" ? "steer" as const : undefined;

  // ── Admission policy ──────────────────────────────────────────────────────

  const senderAllowed = (message: { readonly authorId: string }): boolean =>
    session.options.allowFrom.includes(message.authorId);

  const channelAllowed = (channelId: string, parentChannelId: string | undefined): boolean => {
    const allow = session.options.allowChannels ?? [];
    if (allow.length === 0) return true;
    return allow.includes(channelId) || (parentChannelId !== undefined && allow.includes(parentChannelId));
  };

  /** The bot is addressed by a mention, a raw mention token, or a reply to one of its own messages. */
  const mentionsBot = (message: DiscordInboundMessage): boolean =>
    message.mentions.some((mention) => mention.id === session.identity) ||
    message.content.includes(`<@${session.identity}>`) ||
    message.content.includes(`<@!${session.identity}>`) ||
    (message.reply?.authorIsBot === true && message.reply.authorId === session.identity);

  const admitted = (message: DiscordInboundMessage): boolean => {
    // Only an explicitly allowlisted sender is admitted, bot or human. This bot's own account is
    // refused before this check, so a bot cannot answer itself and an unlisted bot can never enter.
    if (!senderAllowed(message)) return false;
    if (message.channelKind === "dm") {
      const dm = session.options.dmAllowFrom;
      // Direct messages are governed by `allowFrom` alone unless a DM list is configured.
      return dm === undefined || dm.length === 0 || dm.includes(message.authorId);
    }
    if (!channelAllowed(message.channelId, message.parentChannelId)) return false;
    return (session.options.groupPolicy ?? "mention") === "open" || mentionsBot(message);
  };

  const sessionKeyFor = (message: {
    readonly channelId: string;
    readonly channelKind: "channel" | "thread" | "dm";
    readonly guildId?: string;
  }): string => {
    if (message.channelKind === "dm") return `discord:${session.identity}:dm:${message.channelId}`;
    const guild = message.guildId === undefined ? "unknown" : message.guildId;
    return message.channelKind === "thread"
      ? `discord:${session.identity}:guild:${guild}:thread:${message.channelId}`
      : `discord:${session.identity}:guild:${guild}:channel:${message.channelId}`;
  };

  const messageKey = (messageId: string): string => `m:${messageId}`;
  const interactionKey = (interactionId: string): string => `i:${interactionId}`;

  /** Record one admission binding, evicting the oldest others when the map reaches its bound. */
  const rememberOrigin = async (
    channelId: string,
    senderId: string,
    kind: DiscordOriginBinding["kind"],
    parentChannelId: string | undefined,
  ): Promise<{ readonly trusted: boolean; readonly evictedSessionKey: string | null }> => {
    let trusted = false;
    let evictedSessionKey: string | null = null;
    await session.state.mutate((doc) => {
      const existing = doc.origins[channelId];
      trusted = existing !== undefined && existing.botId === session.identity && existing.senderId === senderId;
      const next: DiscordOriginBinding = {
        botId: session.identity,
        senderId,
        kind,
        admittedAtMs: Date.now(),
        ...(parentChannelId === undefined ? {} : { parentChannelId }),
      };
      doc.origins[channelId] = next;
      const keys = Object.keys(doc.origins);
      if (keys.length <= DISCORD_LIMITS.maxOrigins) return;
      const removable = keys
        .filter((key) => key !== channelId)
        .sort((left, right) => (doc.origins[left]?.admittedAtMs ?? 0) - (doc.origins[right]?.admittedAtMs ?? 0));
      const drop = removable.slice(0, keys.length - DISCORD_LIMITS.maxOrigins);
      const first = drop[0];
      evictedSessionKey = first === undefined ? null : sessionKeyForBinding(doc.origins[first], first);
      for (const key of drop) delete doc.origins[key];
    });
    return { trusted, evictedSessionKey };
  };

  // ── Message ingress ───────────────────────────────────────────────────────

  const admitMessage = async (message: DiscordInboundMessage): Promise<void> => {
    if (!session.lifecycle.active()) return;
    // Only this bot's own account is always refused; another bot needs an explicit allowlist entry.
    if (message.authorId === session.identity) return;
    if (message.system) return;
    if (!admitted(message)) return;
    const key = messageKey(message.id);
    const sessionKey = sessionKeyFor(message);
    const channelId = message.channelId;
    const parentChannelId = message.parentChannelId;

    // One leading self-mention is dropped before anything else reads the body: in a mention-gated
    // guild the user's text follows the mention (`@bot /status`, `@bot <callback URL>`), and the
    // mention must not be able to smuggle a callback past interception.
    const commandText = stripLeadingSelfMention(message.content, session.identity);

    // A callback-shaped message is consumed before any transcript or model admission, including a
    // malformed, stale, foreign or replayed one. Only the authenticated sender this channel recorded
    // may submit it, and neither its code nor its state is ever stored or logged.
    if (looksLikeOAuthCallback(commandText)) {
      const binding = originBindingOf(session.state.current().origins, channelId, session.identity);
      const admin = session.gateway.mcpAdmin;
      const { text } = await handleOAuthCallback(
        admin === undefined
          ? undefined
          : (callback) => admin.submitCallback(sessionKey, callback, session.adapterContext),
        commandText,
        { authenticated: binding !== undefined && binding.senderId === message.authorId, scope: "channel" },
      );
      await host.admitNotice(key, { channelId, sessionKey, senderId: message.authorId }, text, undefined, undefined, true);
      return;
    }

    // Control parsing happens only after allowlist authentication and never for attachments.
    if (message.attachments.length === 0 && looksLikeDiscordCommand(commandText)) {
      const parsed = parseDiscordInput(commandText);
      if (parsed.kind !== "input") {
        await host.handleControl({ key, channelId, sessionKey, senderId: message.authorId }, parsed, false);
        return;
      }
    }

    // A reply does not carry the quoted message's attachments, so they are pulled in from that
    // message with the same store, size bound and concurrency gate as this message's own files.
    const { quoted, referenced, stored } = await observeOperation("gateway.discord.ingress.prepare", {
      "message.key": key, "channel.id": channelId, attachments: message.attachments.length,
    }, async () => {
      const quoted = message.quoted ?? await fetchQuoted(message);
      return { quoted, referenced: await storeReferencedAttachments(quoted), stored: await storeAttachments(message) };
    });
    const attachments = [...referenced.attachments, ...stored.attachments];
    const composed = [
      composeInboundText(message, stored.attachments.length > 0, quoted, referenced.attachments.length > 0),
      referenced.text,
      stored.text,
    ].filter((part) => part !== "").join("\n");
    const body = boundInput(composed, message.authorId);
    if (body.trim() === "") return;
    const origin = await rememberOrigin(channelId, message.authorId, message.channelKind, parentChannelId);
    if (origin.evictedSessionKey !== null) {
      await host.reportFault(origin.evictedSessionKey, ORIGIN_EVICTED);
    }
    // The binding this admission just recorded is the authorization evidence: a withheld scheduled
    // result for this channel is released now, and its own re-check still requires the live allowlist.
    await host.releaseWithheld(sessionKey);

    const admittedAtMs = Date.now();
    // A typed answer to this exact session's delivered question settles in the same commit that
    // admits it, so the question can neither stay open after its answer nor close without one. A
    // Gateway event is never redelivered, so a failed lookup admits the message without a claim
    // rather than losing it; the question then stays open for the next answer or its expiry.
    const answerConversation = session.gateway.askSurfaces !== undefined && claimsQuestion(commandText)
      ? await session.gateway.conversationFor(sessionKey, session.adapterContext).catch(() => undefined)
      : undefined;
    let resolvedApproval: { readonly questionId: string; readonly optionId: AskOptionId } | undefined;
    const isPendingInline = (id: string): boolean =>
      session.gateway.isPendingApproval?.(id) === true || session.gateway.isPendingMcpElicitation?.(id) === true;
    await session.state.transact(async (tx, doc) => {
      if (doc.admitted.includes(key)) return;
      if (answerConversation !== undefined) {
        const questions = await tx.doc(AskQuestionsDoc, answerConversation.id);
        const pendingInline = Array.isArray(questions.questions)
          ? questions.questions.find((question) => validQuestionRecord(question)
            && question.sessionKey === sessionKey
            && question.status === "pending"
            && question.delivery === "delivered"
            && isPendingInline(question.id))
          : undefined;
        if (pendingInline !== undefined) {
          const matchedOption = matchTypedOptionChoice(pendingInline, commandText);
          if (matchedOption !== undefined) {
            const claim = claimQuestionAnswer(questions, {
              questionId: pendingInline.id,
              optionId: matchedOption,
              sessionKey,
              nowMs: admittedAtMs,
            }).result;
            if (claim.status === "accepted") {
              pushAdmitted(doc, key);
              resolvedApproval = { questionId: pendingInline.id, optionId: claim.optionId };
              return;
            }
          }
        }
        claimTypedQuestionAnswer(questions, sessionKey, commandText, admittedAtMs, { skip: isPendingInline });
      }
      if (doc.pending.length >= MAX_PENDING) {
        throw new Error("Discord durable output queue is full");
      }
      doc.pending.push({
        key,
        channelId,
        sessionKey,
        senderId: message.authorId,
        text: body,
        admittedAtMs,
        nextChunkIndex: 0,
        ...(admittedWhenBusy === undefined ? {} : { whenBusy: admittedWhenBusy }),
        ...(attachments.length === 0 ? {} : { attachments }),
        replyToMessageId: message.id,
      });
      pushAdmitted(doc, key);
    }, session.adapterContext);
    if (resolvedApproval !== undefined) {
      const resolveInline = session.gateway.resolveApproval ?? session.gateway.resolveMcpElicitation;
      resolveInline?.(resolvedApproval.questionId, resolvedApproval.optionId);
      return;
    }
    // The exact input and its identity are durable before any model submission, so a crash cannot
    // lose or duplicate it.
    journalEvent("discord.admitted", {
      "message.key": key,
      "channel.id": channelId,
      attachments: attachments.length,
      "queue.depth": session.state.current().pending.length,
    });
    session.feedback.markReading(channelId, message.id);
    host.drain();
  };

  // ── Application-command ingress ───────────────────────────────────────────

  const handleInteraction = async (
    interaction: DiscordInteraction,
  ): Promise<DiscordInteractionResponse> => {
    if (!session.lifecycle.active()) {
      return { text: "The gateway is stopping; nothing was accepted.", ephemeral: true };
    }
    const shape = {
      channelId: interaction.channelId,
      channelKind: interaction.channelKind,
      ...(interaction.guildId === undefined ? {} : { guildId: interaction.guildId }),
    };
    if (interaction.userIsBot || !session.options.allowFrom.includes(interaction.userId)) {
      return { text: "You are not allowed to use this bot.", ephemeral: true };
    }
    if (interaction.channelKind === "dm") {
      const dm = session.options.dmAllowFrom;
      if (dm !== undefined && dm.length > 0 && !dm.includes(interaction.userId)) {
        return { text: "You are not allowed to use this bot here.", ephemeral: true };
      }
    } else if (!channelAllowed(interaction.channelId, interaction.parentChannelId)) {
      return { text: "This channel is not allowed for this bot.", ephemeral: true };
    }
    const key = interactionKey(interaction.id);
    const raw = interaction.option === undefined
      ? `/${interaction.commandName}`
      : `/${interaction.commandName} ${interaction.option}`;
    const parsed = parseDiscordInput(raw);
    if (parsed.kind === "input") {
      return { text: "That command is not available here.", ephemeral: true };
    }
    // Admit the durable command record in the background: the three-second acknowledgement must
    // not wait for a read-only status query, and the durable notice carries the real answer.
    void host.handleControl({
      key,
      channelId: interaction.channelId,
      sessionKey: sessionKeyFor(shape),
      senderId: interaction.userId,
    }, parsed, true).catch(() => {
      console.warn("Discord application command could not be admitted.");
    });
    return { text: `Processing ${raw.trim()}…`, ephemeral: true };
  };

  // ── Inbound body composition and attachments ─────────────────────────────

  /**
   * Combine the attributed body with a thread placement line and bounded quoted context. The quoted
   * message is read at most once, only for an already admitted message, and only when it was not
   * this bot's own message: answering our own text needs no copy of it.
   */
  function composeInboundText(
    message: DiscordInboundMessage,
    hasAttachments: boolean,
    quoted: DiscordReplyReference | undefined,
    includedReferencedAttachments: boolean,
  ): string {
    const speaker = discordSpeakerLabel(message.authorName, message.authorId);
    const resolved = resolveDiscordMentions(message.content, message.mentions).trim();
    const attributed = resolved !== ""
      ? `[${speaker}]: ${resolved}`
      : hasAttachments ? `[${speaker}]:` : `[${speaker}]: [empty message]`;
    const lines: string[] = [];
    if (message.channelKind === "thread" && message.parentChannelId !== undefined) {
      lines.push(`[Discord thread; parent channel id ${message.parentChannelId}]`);
    }
    const context = discordQuotedContext(quoted, includedReferencedAttachments);
    if (context !== undefined) lines.push(context);
    lines.push(attributed);
    return lines.join("\n");
  }

  /** Bounded best-effort read of the replied-to message's text; never a second model turn. */
  async function fetchQuoted(message: DiscordInboundMessage): Promise<DiscordReplyReference | undefined> {
    const target = message.reply;
    if (target?.messageId === undefined) return undefined;
    if (target.authorIsBot && target.authorId === session.identity) return undefined;
    return session.transport.fetchMessage(message.channelId, target.messageId).catch(() => undefined);
  }

  /**
   * Store every supported original before the model sees it. The stored records go into the durable
   * pending record in the same commit that admits the input, so a reopen resumes from the stored
   * locators instead of downloading the (expired) CDN URL again.
   */
  async function storeAttachments(
    message: DiscordInboundMessage,
  ): Promise<{ readonly text: string; readonly attachments: DiscordPendingAttachment[] }> {
    const store = session.mediaStore;
    if (store === undefined) {
      return {
        text: message.attachments.length === 0
          ? ""
          : `[${message.attachments.length} attachment(s) ignored: attachment storage is not configured.]`,
        attachments: [],
      };
    }
    const bounded = message.attachments.slice(0, DISCORD_LIMITS.maxAttachments);
    const ignored = message.attachments.length - bounded.length;
    const lines: string[] = [];
    const admitted: DiscordPendingAttachment[] = [];
    for (const attachment of bounded) {
      const stored = await storeOneAttachment(store, attachment, message.authorId);
      admitted.push(stored);
      lines.push(discordAttachmentText(stored, stored.status === "failed" ? stored.note : undefined));
    }
    if (ignored > 0) {
      lines.push(`[${ignored} further attachment(s) were not read: only ${DISCORD_LIMITS.maxAttachments} per message are supported.]`);
    }
    return { text: lines.join("\n"), attachments: admitted };
  }

  /**
   * Store the replied-to message's attachments, bounded and labeled with their author, so "reply and
   * tag" can see the picture that was quoted. A message from this bot needs no copy of its own files.
   */
  async function storeReferencedAttachments(
    quoted: DiscordReplyReference | undefined,
  ): Promise<{ readonly text: string; readonly attachments: DiscordPendingAttachment[] }> {
    const store = session.mediaStore;
    if (store === undefined || quoted === undefined || quoted.attachments.length === 0) {
      return { text: "", attachments: [] };
    }
    const author = boundedDiscordLabel(quoted.authorName, DISCORD_LIMITS.maxSenderNameChars);
    const bounded = quoted.attachments.slice(0, DISCORD_LIMITS.maxReferencedAttachments);
    const ignored = quoted.attachments.length - bounded.length;
    const lines: string[] = [];
    const admitted: DiscordPendingAttachment[] = [];
    for (const attachment of bounded) {
      const stored = await storeOneAttachment(store, attachment, quoted.authorId);
      admitted.push(stored);
      lines.push(`[from replied message by ${author}] ${discordAttachmentText(stored, stored.status === "failed" ? stored.note : undefined)}`);
    }
    if (ignored > 0) {
      lines.push(`[${ignored} further attachment(s) from the replied message were not read: only ${DISCORD_LIMITS.maxReferencedAttachments} are supported.]`);
    }
    return { text: lines.join("\n"), attachments: admitted };
  }

  /** Bound one admitted input; a truncated body says so instead of silently dropping its tail. */
  function boundInput(text: string, senderId: string): string {
    if (text.length <= DISCORD_LIMITS.maxInputChars) return text;
    let end = DISCORD_LIMITS.maxInputChars;
    if (end > 0 && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
    console.warn(`Discord input from ${senderId} exceeded ${DISCORD_LIMITS.maxInputChars} characters and was truncated.`);
    return `${text.slice(0, end)}\n… (truncated: message exceeded this host's input bound)`;
  }

  async function storeOneAttachment(
    store: MediaStore,
    attachment: DiscordInboundAttachment,
    senderId: string,
  ): Promise<DiscordPendingAttachment> {
    const name = boundedDiscordLabel(attachment.filename, 120);
    const kind = attachmentKind(attachment.contentType, name);
    const base: DiscordPendingAttachment = {
      attachmentId: attachment.id,
      kind,
      originalName: name,
      ...(attachment.contentType === undefined ? {} : { contentType: attachment.contentType.slice(0, 120) }),
      status: "failed",
    };
    if (attachment.sizeBytes > store.maxFileBytes) {
      return { ...base, note: `too large for this host's ${formatBytes(store.maxFileBytes)} attachment limit` };
    }
    try {
      const stored = await session.mediaWork.run(async () => {
        const timeout = AbortSignal.timeout(DISCORD_LIMITS.downloadTimeoutMs);
        const combined = session.signal === undefined ? timeout : AbortSignal.any([session.signal, timeout]);
        let response: Response;
        try {
          // The CDN URL is signed and short-lived; it is used once here and never stored.
          response = await globalThis.fetch(attachment.url, { method: "GET", redirect: "error", signal: combined });
        } catch {
          if (session.signal?.aborted) throw session.signal.reason;
          throw new Error("Discord attachment download failed");
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error("Discord attachment download failed");
        }
        return store.save({
          kind,
          identity: attachment.id,
          ...(attachment.contentType === undefined ? {} : { mimeType: attachment.contentType }),
          originalName: name,
          declaredBytes: attachment.sizeBytes,
          body: boundedResponseBody(response, store.maxFileBytes, combined),
          ...(session.signal === undefined ? {} : { signal: session.signal }),
        });
      }, session.signal);
      return {
        ...base,
        status: "stored",
        relativePath: stored.relativePath,
        bytes: stored.bytes,
      };
    } catch (error) {
      if (session.signal?.aborted) throw session.signal.reason ?? error;
      const reason = error instanceof MediaRejected ? MEDIA_REJECTION_TEXT[error.reason] : "download failed";
      console.warn(`Discord attachment from ${senderId} could not be stored: ${reason}.`);
      return { ...base, note: reason };
    }
  }

  return {
    acceptMessage(message) {
      if (ready) {
        enqueue(message);
        return;
      }
      if (startupIngress.length >= DISCORD_LIMITS.maxStartupIngress) {
        startupOverflow += 1;
        return;
      }
      startupIngress.push(message);
    },
    handleInteraction(interaction) {
      if (!ready) {
        // A command cannot be acknowledged with its real outcome while recovery is still running, and
        // the acknowledgement window is three seconds. Answer with one fixed refusal; nothing is
        // admitted, stored or echoed, and the owner may retry once the gateway is serving.
        return Promise.resolve({ text: STARTUP_COMMAND_REFUSED, ephemeral: true });
      }
      return handleInteraction(interaction);
    },
    release() {
      ready = true;
      if (startupOverflow > 0) {
        console.warn(
          `Discord startup ingress overflow: ${startupOverflow} event(s) arrived before recovery finished and were not admitted.`,
        );
      }
      for (const buffered of startupIngress.splice(0)) enqueue(buffered);
    },
    idle() {
      return chain;
    },
  };
}

// ── Parsing and bounded text ────────────────────────────────────────────────

export type ParsedDiscordInput =
  | { readonly kind: "input"; readonly text: string }
  | { readonly kind: "control"; readonly command: DiscordCommand; readonly args: string }
  | { readonly kind: "unsupported"; readonly command: string };

type DiscordCommand = "new" | "abort" | "stop" | "help" | "status" | "model" | "restart" | "digest" | "mcp";

const DISCORD_COMMAND = /^\/([A-Za-z0-9_]{1,32})(?=\s|$)/u;

/** Classify one authenticated message body. Only a leading exact command token counts. */
export function parseDiscordInput(raw: string): ParsedDiscordInput {
  if (!looksLikeDiscordCommand(raw)) return { kind: "input", text: raw };
  if (raw.startsWith("//")) return { kind: "input", text: raw.slice(1) };
  const match = DISCORD_COMMAND.exec(raw);
  if (match === null) return { kind: "input", text: raw };
  const command = match[1]!.toLowerCase();
  const args = raw.slice(match[0].length).trim();
  if (command === "new" || command === "abort" || command === "stop" || command === "help" ||
      command === "status" || command === "model" || command === "restart" || command === "digest" ||
      command === "mcp") {
    return { kind: "control", command, args };
  }
  return { kind: "unsupported", command };
}

/**
 * Whether a mention-stripped body may answer a pending question: it says something, and it is not a
 * command, even when an attachment routed it to ordinary input instead of control parsing.
 */
function claimsQuestion(body: string): boolean {
  if (body.trim() === "") return false;
  return !looksLikeDiscordCommand(body) || parseDiscordInput(body).kind === "input";
}

/** Drop one leading `<@id>`/`<@!id>` token for the bot itself; the rest of the text is unchanged. */
function stripLeadingSelfMention(content: string, botId: string): string {
  const trimmed = content.replace(/^\s+/u, "");
  for (const token of [`<@${botId}>`, `<@!${botId}>`]) {
    if (!trimmed.startsWith(token)) continue;
    const rest = trimmed.slice(token.length);
    // Only a standalone mention is a command prefix: `<@id>suffix` is ordinary text.
    if (rest !== "" && !/^\s/u.test(rest)) continue;
    return rest.replace(/^\s+/u, "");
  }
  return content;
}

function pushAdmitted(doc: Draft<DiscordChannelState>, key: string): void {
  doc.admitted = [...doc.admitted.filter((entry) => entry !== key), key]
    .slice(-DISCORD_LIMITS.maxAdmittedKeys);
}

/** Classify one Discord attachment by its declared content type, then by its extension. */
function attachmentKind(contentType: string | undefined, filename: string): MediaKind {
  const type = (contentType ?? "").toLowerCase();
  if (type.startsWith("image/")) return "photo";
  if (type.startsWith("audio/")) return "audio";
  if (type === "") {
    if (/\.(?:png|jpe?g|gif|webp|bmp)$/iu.test(filename)) return "photo";
    if (/\.(?:mp3|ogg|wav|m4a|flac)$/iu.test(filename)) return "audio";
  }
  return "document";
}

const MEDIA_REJECTION_TEXT: Record<MediaRejected["reason"], string> = {
  "too-large": "too large for this host's attachment limit",
  "unsafe-path": "the original name could not be stored safely",
  "unsafe-directory": "the configured media directory is not usable",
  "empty": "the file was empty",
  "unavailable": "the download was refused",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

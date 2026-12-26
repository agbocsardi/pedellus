/**
 * Ingress of the Telegram adapter: one polled update becomes at most one durable pending record and
 * one offset advance, and every owner control is admitted through the shared control coordinator.
 *
 * Admission is the authority: the allowlist, the private-chat check and the durable origin binding
 * are checked before anything is mapped or submitted, the exact input and the offset commit before
 * any model call, and a replayed update below the durable offset is never admitted twice. Nothing
 * here sends a reply: the pending record is dispatched by delivery.
 */
import type { CallbackQuery, Message, MessageReactionUpdated, Update } from "grammy/types";
import {
  DIGEST_UNAVAILABLE_HOST,
  MCP_UNAVAILABLE_HOST,
  MODEL_LISTING_UNAVAILABLE,
  MODEL_UNAVAILABLE_HOST,
  RESTART_UNAVAILABLE_HOST,
  STATUS_UNAVAILABLE_HOST,
  handleOAuthCallback,
  modelPresetRefusal,
  parseModelArgument,
  readModelListing,
  readStatusNotice,
  renderDigestStatus,
  renderModelListing,
  type ChannelMutation,
  type ControlCoordinator,
  type RestartRequester,
} from "../controls.js";
import {
  conversationCommandNames,
  conversationCommandRefusal,
  conversationCommandUsage,
  conversationDetailBlock,
  conversationHelpListing,
  findConversationCommand,
  offeredConversationCommands,
} from "../../shared/help/commands.js";
import { renderMcpListing } from "../../integrations/mcp/admin.js";
import { looksLikeOAuthCallback } from "../../integrations/mcp/surface.js";
import {
  AskQuestionsDoc,
  claimOutcomeText,
  claimQuestionAnswer,
  claimTypedQuestionAnswer,
  parseQuestionCallback,
  questionCallbackData,
  renderQuestionText,
  type AskQuestionView,
} from "../../shared/questions/index.js";
import { journalEvent } from "../../shared/diagnostics/observability.js";
import { planTelegramMedia, disabledAttachmentText, unsupportedAttachmentText, type TelegramPendingAttachment } from "./telegram-media.js";
import { telegramLocationContext, telegramMessageContent } from "./telegram-content.js";
import {
  findTarget,
  incomingContextText,
  observeTarget,
  reactionChangeSummary,
  retainReactionNote,
  takeReactionContextText,
  type TelegramQuotedContext,
  type TelegramObservedTarget,
} from "./telegram-interactions.js";
import {
  MAX_ADMITTED,
  MAX_NOTICE_CHARS,
  recordTelegramOrigin,
  telegramSessionKey,
  type TelegramControlRequest,
  type TelegramSession,
} from "./telegram-session.js";
import {
  offeredChannelCommandNames,
  type HostCapabilities,
  type HostRestartController,
} from "../contracts.js";
import { PLAIN_TEXT_LIMIT } from "./telegram-rich.js";
import type { OutboxDrainer } from "../outbox-drainer.js";
import type { TelegramDelivery } from "./telegram-delivery.js";
import { coalescableRecord } from "./telegram-delivery.js";
import {
  NOTICES_UNAVAILABLE_HOST,
  TelegramNoticeDismissals,
  archiveUnknownNotice,
  telegramNoticesCommand,
} from "./telegram-notices.js";
import { backoff, delay } from "./telegram-transport.js";

/** Consecutive failed admissions of one control update before the failure is fatal; each re-polls it. */
const MAX_CONTROL_ADMISSION_ATTEMPTS = 5;
const COMMAND_NAME_MAX = 32;
const BOT_MENTION_MAX = 64;
/** Bot API caps a menu description at 256 characters; a longer summary would be truncated here. */
const TELEGRAM_MENU_DESCRIPTION_MAX = 256;

type TelegramMessage = NonNullable<Update["message"]>;

/** What one polled update means to the adapter; everything else is ordinary assistant input. */
type ParsedTelegramInput =
  | { readonly kind: "input"; readonly text: string }
  | { readonly kind: "control"; readonly command: TelegramControl; readonly args: string }
  | { readonly kind: "unsupported"; readonly command: string }
  | { readonly kind: "foreign"; readonly command: string; readonly mention: string };

type TelegramControl = "new" | "abort" | "stop" | "help" | "status" | "model" | "restart" | "digest" | "mcp" | "notices";

/** What the adapter's host surfaces and its poll loop may ask of ingress. */
export interface TelegramIngress {
  /**
   * Admit one polled update. `true` goes on to the next update of this batch; `false` ends the batch,
   * because a control update could not be admitted and leaving it out of the offset is the only way
   * to poll it again.
   */
  accept(update: Update): Promise<boolean>;
  /** The exact private chat and durable sender binding for one Telegram session key. */
  ownerChat(sessionKey: string): { readonly chatId: number; readonly senderId: string } | undefined;
  /** One direct plain owner message; never a durable outbox record or transcript entry. */
  sendOwnerText(chatId: number, senderId: string, text: string): Promise<void>;
  /** Render one durable question with native inline buttons. */
  sendQuestion(chatId: number, question: AskQuestionView): Promise<void>;
  /** Queue one fixed notice for a control that was not admitted (busy gate, unresolved bound). */
  refuseNotice(record: TelegramControlRequest, text: string): Promise<void>;
}

export interface TelegramIngressOptions {
  readonly session: TelegramSession;
  readonly delivery: Pick<TelegramDelivery, "drain" | "extendCoalesceWindow" | "sealCoalesceWindow">;
  readonly controls: ControlCoordinator<number, number, TelegramControlRequest>;
  readonly restart: RestartRequester;
  readonly hostCommands: HostCapabilities;
  /** The bot's own username, for an exact `@mention`; absent refuses every mentioned command. */
  readonly botUsername: string | undefined;
  /** The host's restart surface, whose fixed refusal text a `/restart` notice reuses. */
  readonly restartHost: HostRestartController | undefined;
  /** The scheduled-result outbox, for origin holds and eviction faults. */
  readonly drainer: OutboxDrainer;
}

export function createTelegramIngress(options: TelegramIngressOptions): TelegramIngress {
  const { session, delivery, controls, restart, hostCommands, drainer, botUsername, restartHost } = options;
  const transport = session.transport;
  const api = session.api;
  const signal = session.signal;
  /** Consecutive failed admissions of the control update being polled again. */
  let controlRetry: { readonly updateId: number; readonly attempts: number } | undefined;

  // ── Durable admission ─────────────────────────────────────────────────────

  async function persistOffset(offset: number): Promise<void> {
    await session.commit((_tx, doc) => {
      doc.offset = Math.max(doc.offset, offset);
    }, session.context);
  }

  /** Admit one fixed notice for an update and advance the offset past it, in one commit. */
  async function admitNotice(
    updateId: number,
    chatId: number,
    senderId: string,
    sessionKey: string,
    text: string,
    limit: number = MAX_NOTICE_CHARS,
    noticeFormat?: "status" | "model",
  ): Promise<void> {
    await session.commit((_tx, doc) => {
      if (!doc.pending.some((entry) => entry.updateId === updateId)) {
        if (doc.pending.length >= MAX_ADMITTED) throw new Error("Telegram durable output queue is full");
        doc.pending.push({
          updateId,
          nextChunkIndex: 0,
          chatId,
          sessionKey,
          senderId,
          text: text.slice(0, limit),
          notice: true,
          ...(noticeFormat === undefined ? {} : { noticeFormat }),
        });
      }
      doc.offset = Math.max(doc.offset, updateId + 1);
    }, session.context);
  }

  function admitMessageNotice(
    update: Update,
    message: TelegramMessage,
    sessionKey: string,
    text: string,
    limit?: number,
    noticeFormat?: "status" | "model",
  ): Promise<void> {
    return admitNotice(update.update_id, message.chat.id, String(message.from!.id), sessionKey, text, limit, noticeFormat);
  }

  // ── Owner surfaces ────────────────────────────────────────────────────────

  /** The exact private chat and durable sender binding for one Telegram session key. */
  function ownerChatFor(sessionKey: string): { readonly chatId: number; readonly senderId: string } | undefined {
    const prefix = `telegram:${session.identity}:chat:`;
    if (!sessionKey.startsWith(prefix)) return undefined;
    const raw = sessionKey.slice(prefix.length);
    if (!/^\d+$/.test(raw)) return undefined;
    const chatId = Number(raw);
    if (!Number.isSafeInteger(chatId)) return undefined;
    const binding = session.originOf(chatId);
    if (binding === undefined || !session.allows(binding.senderId)) return undefined;
    return { chatId, senderId: binding.senderId };
  }

  /** One direct plain owner message; never a durable outbox record or transcript entry. */
  async function sendOwnerPlainText(chatId: number, senderId: string, text: string): Promise<void> {
    if (!session.allows(senderId)) throw new Error("the owner sender is no longer authorized");
    if (text.length > PLAIN_TEXT_LIMIT) throw new Error("owner message is too long for one message");
    await transport.call("sendMessage", (callSignal) => transport.inChatOrder(chatId, () =>
      api.sendMessage(chatId, text, {}, callSignal)), { throttle: transport.outbound });
  }

  /**
   * Render one durable question with native inline buttons. Buttons carry opaque question and option
   * ids only; the visible label is model text and the press is re-authenticated before it counts.
   */
  async function sendAskQuestion(chatId: number, question: AskQuestionView): Promise<void> {
    const text = renderQuestionText(question, "telegram", Date.now());
    const inline_keyboard = question.options.map((option) => [{
      text: option.label,
      callback_data: questionCallbackData(question.id, option.id),
    }]);
    const sent = await transport.call<Message.TextMessage>("sendMessage", (callSignal) => transport.inChatOrder(chatId, () =>
      api.sendMessage(chatId, text, { reply_markup: { inline_keyboard } }, callSignal)),
    { throttle: transport.outbound });
    // A throttled or otherwise skipped call would leave an admitted question undelivered while the
    // tool reported success; any non-result is a delivery failure here.
    if (sent === undefined) throw new Error("the question message was not sent");
  }

  /** Cosmetic acknowledgement; an expired query id or a flood wait changes no durable answer state. */
  async function acknowledgeCallback(query: CallbackQuery, text: string): Promise<void> {
    try {
      await transport.call("answerCallbackQuery", (callSignal) =>
        api.answerCallbackQuery(query.id, { text }, callSignal), { throttle: transport.outbound });
    } catch {
      // The popup is best effort; an unacknowledged press still has its durable outcome.
    }
  }

  /** Best effort: the durable record already refuses a later tap with fixed text. */
  async function removeQuestionKeyboard(chatId: number, messageId: number): Promise<void> {
    try {
      await transport.call("editMessageReplyMarkup", (callSignal) => transport.inChatOrder(chatId, () =>
        api.editMessageReplyMarkup(chatId, messageId, { reply_markup: { inline_keyboard: [] } },
          callSignal)), { throttle: transport.outbound });
    } catch {
      // A keyboard that stays visible is harmless: the next tap is answered by the durable record.
    }
  }

  // ── Commands ──────────────────────────────────────────────────────────────

  /** The catalogued Telegram commands this host actually supports, in menu order. */
  function availableCommandNames(): readonly string[] {
    return offeredChannelCommandNames("telegram", hostCommands);
  }

  /** Help lists exactly the controls this host implements, one line each; detail stays in `/help <command>`. */
  function controlHelpText(): string {
    const offered = availableCommandNames();
    const absent = conversationCommandNames("telegram").filter((name) => !offered.includes(name));
    return [
      conversationHelpListing("telegram", offered),
      ...(absent.length === 0 ? [] : [`Not offered by this host: ${absent.map((name) => `/${name}`).join(", ")}.`]),
      session.media === undefined
        ? "Text only: attachments are not read and /attach is not available; other slash commands are refused, " +
          "and // sends a leading slash literally."
        : "Photos are images, voice and audio transcribe locally, documents stay unread; video and stickers are " +
          "skipped. // sends a slash literally.",
    ].join("\n\n");
  }

  /**
   * This chat's `/notices`, against the outbox and this adapter's own pending notices. Dismissing one
   * of this adapter's pending notices commits the archive, the removal, this command's receipt and
   * its offset together: a failed commit changes nothing, and a re-polled update repeats it once.
   */
  function noticesCommand(update: Update, message: TelegramMessage, sessionKey: string, args: string): Promise<string | undefined> {
    return telegramNoticesCommand({
      outbox: session.gateway.cronOutbox,
      context: session.context,
      pending: () => session.state().pending,
      usage: usageNotice("notices"),
      maxChars: MAX_NOTICE_CHARS,
      async dismissPending(dismissKey, updateId, id, receiptFor) {
        await session.commit(async (tx, doc) => {
          if (!doc.pending.some((entry) => entry.updateId === update.update_id)) {
            const archive = await tx.doc(TelegramNoticeDismissals, session.stateConversation.id);
            const outcome = archiveUnknownNotice(doc.pending, archive, { sessionKey: dismissKey, updateId, id, now: Date.now() });
            // Dismissal frees only the delivery queue slot and never claims external delivery.
            if (outcome === "dismissed") {
              doc.pending = doc.pending.filter((entry) => !(entry.updateId === updateId && entry.sessionKey === dismissKey));
            }
            if (doc.pending.length >= MAX_ADMITTED) throw new Error("Telegram durable output queue is full");
            doc.pending.push({
              updateId: update.update_id,
              nextChunkIndex: 0,
              chatId: message.chat.id,
              sessionKey,
              senderId: String(message.from!.id),
              text: receiptFor(outcome).slice(0, MAX_NOTICE_CHARS),
              notice: true,
            });
          }
          doc.offset = Math.max(doc.offset, update.update_id + 1);
        }, session.context);
      },
    }, sessionKey, args);
  }

  /**
   * Admit one native mutation through the shared coordinator: durable record, held acknowledgement
   * and offset commit before the effect. The chat stays gated so its later inputs cannot overtake
   * this command; a busy chat or the unresolved bound gets a fixed refusal notice instead.
   */
  async function admitControl(
    update: Update,
    message: TelegramMessage,
    sessionKey: string,
    command: ChannelMutation,
    option?: string,
  ): Promise<void> {
    await controls.admit({
      key: update.update_id,
      scope: message.chat.id,
      command,
      senderId: String(message.from!.id),
      sessionKey,
      ...(option === undefined ? {} : { option }),
    });
    delivery.drain();
  }

  /**
   * Handle one control update. Handling commits nothing before its final admission (record,
   * notice and offset in one commit), so a failure leaves the update to be polled again; repeated
   * failures of the same update are fatal as before.
   */
  async function admitControlUpdate(
    update: Update,
    message: TelegramMessage,
    parsed: Exclude<ParsedTelegramInput, { kind: "input" }>,
  ): Promise<boolean> {
    try {
      await handleControl(update, message, parsed);
      controlRetry = undefined;
      return true;
    } catch (error) {
      if (signal?.aborted) throw error;
      const attempts = controlRetry?.updateId === update.update_id ? controlRetry.attempts + 1 : 1;
      if (attempts >= MAX_CONTROL_ADMISSION_ATTEMPTS) throw error;
      controlRetry = { updateId: update.update_id, attempts };
      console.warn("Telegram control command could not be admitted; it is polled again.");
      await delay(backoff(attempts - 1), signal);
      return false;
    }
  }

  async function handleControl(
    update: Update,
    message: TelegramMessage,
    parsed: Exclude<ParsedTelegramInput, { kind: "input" }>,
  ): Promise<void> {
    const chatId = message.chat.id;
    const sessionKey = telegramSessionKey(session.identity, chatId);
    // Persistently seal earlier inputs before a control can complete and its notice disappear.
    // Otherwise a later input could be merged across that already-applied context boundary.
    await session.commit((_tx, doc) => {
      for (const entry of doc.pending) {
        if (entry.chatId === chatId && coalescableRecord(entry)) entry.coalescedParts = 1;
      }
    }, session.context);
    delivery.sealCoalesceWindow(chatId);
    const recorded = session.state().controls.find((entry) => entry.updateId === update.update_id);
    if (recorded !== undefined) {
      // The command was durably admitted before its effect, so a replay reports it instead of running
      // it twice; one still applying here is answered by its own acknowledgement.
      const replay = await controls.replay({ key: recorded.updateId, command: recorded.command, status: recorded.status });
      if (replay === undefined) await persistOffset(update.update_id + 1);
      else await admitMessageNotice(update, message, sessionKey, replay);
      delivery.drain();
      return;
    }
    if (parsed.kind === "foreign") {
      await admitMessageNotice(update, message, sessionKey,
        `/${parsed.command}@${parsed.mention} did not run here and was not sent to the assistant: this bot only ` +
        `accepts an exact mention of its own username. Use /${parsed.command} without a mention.`);
      delivery.drain();
      return;
    }
    if (parsed.kind === "unsupported") {
      // The same catalogue reason `/help <name>` gives, so the two refusals cannot drift.
      await admitMessageNotice(update, message, sessionKey,
        `${conversationCommandRefusal("telegram", parsed.command, availableCommandNames())} ` +
        "Any other message is sent to the assistant; prefix // to send a leading slash literally.");
      delivery.drain();
      return;
    }
    if (parsed.command === "help") {
      const requested = parsed.args.trim().toLowerCase();
      if (!requested) {
        await admitMessageNotice(update, message, sessionKey, controlHelpText());
        delivery.drain();
        return;
      }
      const offered = availableCommandNames();
      const command = offered.includes(requested) ? findConversationCommand(requested) : undefined;
      await admitMessageNotice(update, message, sessionKey, command === undefined
        ? `${conversationCommandRefusal("telegram", requested, offered)} Nothing was sent to the assistant.`
        : conversationDetailBlock(command, "telegram"));
      delivery.drain();
      return;
    }
    if (parsed.command === "status") {
      if (!hostCommands.status) {
        await admitMessageNotice(update, message, sessionKey, STATUS_UNAVAILABLE_HOST);
        delivery.drain();
        return;
      }
      if (parsed.args) {
        await admitMessageNotice(update, message, sessionKey, usageNotice("status"));
        delivery.drain();
        return;
      }
      // Read-only: one bounded notice from the native conversation projection, no effect intent, no model call.
      await admitMessageNotice(update, message, sessionKey,
        await readStatusNotice(session.gateway, sessionKey, "chat", session.context), MAX_NOTICE_CHARS, "status");
      delivery.drain();
      return;
    }
    if (parsed.command === "notices") {
      if (!hostCommands.notices) {
        await admitMessageNotice(update, message, sessionKey, NOTICES_UNAVAILABLE_HOST);
        delivery.drain();
        return;
      }
      const notices = await noticesCommand(update, message, sessionKey, parsed.args);
      if (notices !== undefined) await admitMessageNotice(update, message, sessionKey, notices);
      delivery.drain();
      return;
    }
    if (parsed.command === "model") {
      if (!hostCommands.model) {
        await admitMessageNotice(update, message, sessionKey, MODEL_UNAVAILABLE_HOST);
        delivery.drain();
        return;
      }
      const argument = parseModelArgument(parsed.args);
      if (argument.kind === "usage") {
        await admitMessageNotice(update, message, sessionKey, usageNotice("model"));
        delivery.drain();
        return;
      }
      const listing = await readModelListing(session.gateway, sessionKey, session.context);
      if (argument.kind === "list") {
        await admitMessageNotice(update, message, sessionKey,
          listing === undefined ? MODEL_LISTING_UNAVAILABLE : renderModelListing(listing, { scope: "chat" }),
          MAX_NOTICE_CHARS, "model");
        delivery.drain();
        return;
      }
      // Only the finite configured catalog may be selected; this chat command never rewrites configuration and
      // never accepts an arbitrary provider/model/thinking triple.
      const refusal = modelPresetRefusal(listing, argument.name);
      if (refusal !== undefined) {
        await admitMessageNotice(update, message, sessionKey, refusal);
        delivery.drain();
        return;
      }
      await admitControl(update, message, sessionKey, "model", argument.name);
      return;
    }
    if (parsed.command === "restart") {
      if (!hostCommands.restart) {
        const unavailable = restartHost?.unavailable;
        await admitMessageNotice(update, message, sessionKey,
          typeof unavailable === "string" && unavailable.trim() !== ""
            ? unavailable.slice(0, MAX_NOTICE_CHARS)
            : RESTART_UNAVAILABLE_HOST);
        delivery.drain();
        return;
      }
      if (parsed.args) {
        if (parsed.args.trim().toLowerCase() === "cancel") {
          await admitMessageNotice(update, message, sessionKey, restart.cancel());
          delivery.drain();
          return;
        }
        await admitMessageNotice(update, message, sessionKey, usageNotice("restart"));
        delivery.drain();
        return;
      }
      const already = restart.admissionRefusal();
      if (already !== undefined) {
        await admitMessageNotice(update, message, sessionKey, already);
        delivery.drain();
        return;
      }
      await admitControl(update, message, sessionKey, "restart");
      return;
    }
    if (parsed.command === "digest") {
      if (!hostCommands.digest) {
        await admitMessageNotice(update, message, sessionKey, DIGEST_UNAVAILABLE_HOST);
        delivery.drain();
        return;
      }
      const argument = parsed.args.trim().toLowerCase();
      if (argument === "status") {
        // Read-only bounded status: no scan, no model call and no cursor change.
        await admitMessageNotice(update, message, sessionKey,
          await renderDigestStatus(session.gateway, sessionKey, session.context));
        delivery.drain();
        return;
      }
      if (argument !== "") {
        await admitMessageNotice(update, message, sessionKey, usageNotice("digest"));
        delivery.drain();
        return;
      }
      // Starting one bounded batch is an effect, so it uses the same durable control record and
      // ordered acknowledgement as the other owner commands.
      await admitControl(update, message, sessionKey, "digest");
      return;
    }
    if (parsed.command === "mcp") {
      const admin = session.gateway.mcpAdmin;
      if (!hostCommands.mcp || admin === undefined) {
        await admitMessageNotice(update, message, sessionKey, MCP_UNAVAILABLE_HOST);
        delivery.drain();
        return;
      }
      if (parsed.args.trim() !== "") {
        await admitMessageNotice(update, message, sessionKey, usageNotice("mcp"));
        delivery.drain();
        return;
      }
      // Read-only status; management itself is the model tool acting for this authenticated chat.
      await admitMessageNotice(update, message, sessionKey,
        renderMcpListing(await admin.list(session.context), MAX_NOTICE_CHARS));
      delivery.drain();
      return;
    }
    // The remaining controls are native mutations of this same chat. `/stop` is an alias of `/abort`:
    // it normalizes to the same control kind before admission, so the durable record, gating and
    // recovery path are shared and there is no second cancellation semantics.
    if (parsed.args) {
      await admitMessageNotice(update, message, sessionKey, usageNotice(parsed.command));
      delivery.drain();
      return;
    }
    const mutation: ChannelMutation = parsed.command === "stop" ? "abort" : parsed.command;
    await admitControl(update, message, sessionKey, mutation);
  }

  // ── Update admission ──────────────────────────────────────────────────────

  /**
   * One button press becomes one ordinary durable input only after the exact private chat, the bound
   * sender and the durable question record all accept it. The claim and the follow-up admission share
   * one commit, so a duplicate, stale, expired or replayed tap can never admit a second turn.
   */
  async function handleAskCallback(update: Update, query: CallbackQuery): Promise<void> {
    const message = query.message;
    const senderId = String(query.from.id);
    const chatId = message?.chat.id;
    const binding = chatId === undefined ? undefined : session.originOf(chatId);
    const parsed = parseQuestionCallback(query.data);
    const authorized = message !== undefined && chatId !== undefined && message.chat.type === "private"
      && session.allows(senderId) && binding !== undefined && binding.senderId === senderId;
    if (!authorized || parsed === undefined) {
      await acknowledgeCallback(query, "This button is not available here.");
      await persistOffset(update.update_id + 1);
      return;
    }
    if (session.gateway.askSurfaces === undefined) {
      await acknowledgeCallback(query, "Questions are not supported in this host.");
      await persistOffset(update.update_id + 1);
      return;
    }
    const sessionKey = telegramSessionKey(session.identity, chatId);
    const conversation = await session.gateway.conversationFor(sessionKey, session.context);
    const committed = await session.commit(async (tx, doc) => {
      const questions = await tx.doc(AskQuestionsDoc, conversation.id);
      const claim = claimQuestionAnswer(questions, {
        questionId: parsed.questionId,
        optionId: parsed.optionId,
        sessionKey,
        nowMs: Date.now(),
      }).result;
      const isPendingInline = (id: string): boolean =>
        session.gateway.isPendingApproval?.(id) === true || session.gateway.isPendingMcpElicitation?.(id) === true;
      const isElicitation = claim.status === "accepted" && isPendingInline(parsed.questionId);
      if (claim.status === "accepted" && !isElicitation && !doc.pending.some((entry) => entry.updateId === update.update_id)) {
        if (doc.pending.length >= MAX_ADMITTED) throw new Error("Telegram durable output queue is full");
        doc.pending.push({
          updateId: update.update_id,
          nextChunkIndex: 0,
          chatId,
          sessionKey,
          senderId,
          text: claim.text,
        });
      }
      doc.offset = Math.max(doc.offset, update.update_id + 1);
      return { claim, isElicitation };
    }, session.context);
    if (committed.isElicitation && committed.claim.status === "accepted") {
      const resolveInline = session.gateway.resolveApproval ?? session.gateway.resolveMcpElicitation;
      resolveInline?.(parsed.questionId, committed.claim.optionId);
    }
    await acknowledgeCallback(query, claimOutcomeText(committed.claim));
    if (committed.claim.status !== "invalid" && committed.claim.status !== "stale") {
      await removeQuestionKeyboard(chatId, message.message_id);
    }
    if (!committed.isElicitation) delivery.drain();
  }

  /**
   * One authenticated reaction change is retained as bounded passive context for the next ordinary
   * owner input in this chat; it never starts a model turn by itself. The sender is the update's
   * `user` (never `actor_chat`), the chat must have matching private-chat admission evidence for
   * this bot, and the reacted message must be an observed target in that exact chat; otherwise the
   * update only advances the offset. The note and offset commit together, so a replay cannot retain
   * it twice and a crash cannot lose it. A later change to the same message replaces its note.
   */
  async function handleReaction(update: Update, reaction: MessageReactionUpdated): Promise<void> {
    if (!isAllowedPrivateReaction(reaction, session.allowFrom)) {
      await persistOffset(update.update_id + 1);
      return;
    }
    const user = reaction.user;
    const chatId = reaction.chat.id;
    const senderId = String(user.id);
    const binding = session.originOf(chatId);
    const target = findTarget(session.state().targets, chatId, reaction.message_id);
    if (binding === undefined || binding.senderId !== senderId ||
        !session.allows(binding.senderId) || target === undefined) {
      await persistOffset(update.update_id + 1);
      return;
    }
    const text = reactionChangeSummary({
      messageId: reaction.message_id,
      target,
      oldReaction: reaction.old_reaction,
      newReaction: reaction.new_reaction,
    });
    const observedAtMs = Date.now();
    await session.commit((_tx, doc) => {
      retainReactionNote(doc.reactionContext, {
        updateId: update.update_id,
        chatId,
        messageId: reaction.message_id,
        senderId,
        text,
        observedAtMs,
      });
      doc.offset = Math.max(doc.offset, update.update_id + 1);
    }, session.context);
  }

  /**
   * One authenticated private message: persisted admission evidence, then either a control, a
   * consumed OAuth callback or one ordinary pending input. The exact input and the offset commit
   * before any model submission, so a crash cannot lose or duplicate it.
   */
  async function handleMessage(update: Update, message: TelegramMessage): Promise<boolean> {
    if (!isAllowedPrivateMessage(message, session.allowFrom)) {
      await persistOffset(update.update_id + 1);
      return true;
    }
    const sessionKey = telegramSessionKey(session.identity, message.chat.id);
    // Persist authenticated admission evidence before any control or conversation action.
    const origin = await recordTelegramOrigin(session, message.chat.id, String(message.from!.id));
    if (origin.evictedChatId !== null) {
      await drainer.reportFault(
        `telegram:${session.identity}:chat:${origin.evictedChatId}`,
        "origin admission binding evicted at capacity; a fresh admission restores it",
      );
      console.warn("Telegram origin admission binding evicted at capacity; a fresh admission restores it.");
    }
    if (origin.trusted) await drainer.releaseWithheld(sessionKey);
    // An OAuth callback is consumed before any transcript or model admission. Only the exact
    // authenticated sender bound to this chat may submit it; the text itself is never stored.
    if (message.text !== undefined && looksLikeOAuthCallback(message.text)) {
      const senderId = String(message.from!.id);
      const binding = session.originOf(message.chat.id);
      const admin = session.gateway.mcpAdmin;
      const result = await handleOAuthCallback(
        admin === undefined ? undefined : (text) => admin.submitCallback(sessionKey, text, session.context),
        message.text,
        { authenticated: binding !== undefined && binding.senderId === senderId, scope: "chat" },
      );
      await admitMessageNotice(update, message, sessionKey, result.text);
      delivery.drain();
      return true;
    }
    // Control parsing happens only after allowlist authentication and never for attachments.
    const parsed = parseTelegramInput(message.text ?? "", botUsername);
    if (parsed.kind !== "input") {
      // A failed admission committed nothing (not even the offset): re-poll the same update.
      return admitControlUpdate(update, message, parsed);
    }
    const caption = message.text !== undefined ? parsed.text : message.caption;
    // A shared location or venue is readable message content, not an attachment: it is
    // rendered from the update's own numbers and venue text, and nothing is looked up. A
    // caption on the same message stays ordinary input ahead of the labeled block.
    const located = telegramLocationContext(message);
    const captionOrLocation = caption === undefined || caption.trim() === ""
      ? located
      : located === undefined ? caption : `${caption}\n\n${located}`;
    // With media configured, supported originals are admitted with the input and stored in the
    // delivery path; without it, the previous text-only behavior is unchanged.
    const plan = session.media === undefined
      ? undefined
      : planTelegramMedia(message, session.identity, update.update_id);
    let body: string;
    let attachments: TelegramPendingAttachment[] | undefined;
    if (session.media === undefined) {
      const hasAttachment = ["photo", "document", "audio", "voice", "video", "video_note", "animation", "sticker"]
        .some((field) => (message as unknown as Record<string, unknown>)[field] !== undefined);
      body = hasAttachment
        ? disabledAttachmentText(caption)
        : captionOrLocation ?? "[Unsupported Telegram message: this adapter accepts text only.]";
    } else if (plan?.kind === "attachment") {
      // The caption stays ordinary input; the attachment block is added after storage.
      body = caption ?? "";
      attachments = [plan.attachment];
    } else if (plan?.kind === "unsupported") {
      // Video and similar kinds are never downloaded, stored or implied to have been read.
      body = unsupportedAttachmentText(plan.label, caption);
    } else {
      body = captionOrLocation ?? "[Empty Telegram message: no text, caption or supported attachment.]";
    }
    const quoted = quotedMessageContext(message, session.identity);
    // A quoted/replied-to message contributes bounded, labeled reference context and its
    // message identity. An ordinary message keeps its exact original input; its own identity
    // is still durably observed and reachable through the `telegram` tool's `targets` action.
    // A plain-body read is bounded the same way for the target excerpt only; it never becomes
    // a host command, because control parsing above reads `message.text` alone.
    const ownContent = telegramMessageContent(message);
    const input = quoted === undefined
      ? body
      : `${incomingContextText({ messageId: message.message_id, replyTo: quoted.context })}\n${body}`;
    const observedAtMs = Date.now();
    const answerConversation = message.text?.trim()
      ? await session.gateway.conversationFor(sessionKey, session.context)
      : undefined;
    await session.commit(async (tx, doc) => {
      if (!doc.pending.some((entry) => entry.updateId === update.update_id)) {
        if (doc.pending.length >= MAX_ADMITTED) throw new Error("Telegram durable output queue is full");
        // Reactions and a typed question answer settle with this exact durable admission.
        const reactions = takeReactionContextText(doc.reactionContext, message.chat.id, observedAtMs);
        if (answerConversation !== undefined) {
          claimTypedQuestionAnswer(await tx.doc(AskQuestionsDoc, answerConversation.id), sessionKey, message.text!, observedAtMs, {
            skip: (id) => session.gateway.isPendingApproval?.(id) === true || session.gateway.isPendingMcpElicitation?.(id) === true,
          });
        }
        doc.pending.push({
          updateId: update.update_id,
          nextChunkIndex: 0,
          chatId: message.chat.id,
          sessionKey,
          senderId: String(message.from!.id),
          text: reactions === undefined ? input : `${reactions}\n${input}`,
          admittedAtMs: observedAtMs,
          inputMessageId: message.message_id,
          ...(session.admittedWhenBusy === undefined ? {} : { whenBusy: session.admittedWhenBusy }),
          ...(attachments === undefined ? {} : { attachments }),
        });
      }
      observeTarget(doc, {
        chatId: message.chat.id,
        messageId: message.message_id,
        direction: "incoming",
        senderId: String(message.from!.id),
        text: ownContent.text,
        textSource: ownContent.source,
        observedAtMs,
      });
      if (quoted?.target !== undefined) observeTarget(doc, quoted.target);
      doc.offset = Math.max(doc.offset, update.update_id + 1);
    }, session.context);
    // The exact input and the offset commit before any model submission, so a crash cannot lose or duplicate it.
    journalEvent("telegram.admitted", {
      "update.id": update.update_id, "message.id": message.message_id, "chat.id": message.chat.id,
      "attachments": attachments?.length ?? 0, "queue.depth": session.state().pending.length,
      "source.age_ms": Math.max(0, observedAtMs - message.date * 1000),
    });
    // A delivery already holding this chat's place gets a short chance to take this message
    // into the same turn; it was durably admitted above, so nothing is lost if it is not.
    if (session.admittedWhenBusy === undefined) delivery.extendCoalesceWindow(message.chat.id);
    delivery.drain();
    return true;
  }

  return {
    async accept(update) {
      if (signal?.aborted) return false;
      // The durable offset is the admission boundary: a replayed update below it is already
      // admitted (message or reaction) and must not create a second turn.
      if (update.update_id < session.state().offset) return true;
      const message = update.message;
      if (message !== undefined) return handleMessage(update, message);
      const reaction = update.message_reaction;
      if (reaction !== undefined) {
        await handleReaction(update, reaction);
        return true;
      }
      const callback = update.callback_query;
      if (callback !== undefined) {
        await handleAskCallback(update, callback);
        return true;
      }
      // An unhandled update type (for example an anonymous reaction count) advances the offset
      // without a model call.
      await persistOffset(update.update_id + 1);
      return true;
    },
    ownerChat: ownerChatFor,
    sendOwnerText: sendOwnerPlainText,
    sendQuestion: sendAskQuestion,
    refuseNotice: (record, text) =>
      admitNotice(record.key, record.scope, record.senderId, record.sessionKey, text),
  };
}

/** A fixed Telegram usage notice: the catalogue's line, a no-argument note, and the surface's tail. */
function usageNotice(name: string): string {
  const argumentsNote = findConversationCommand(name)?.args === undefined ? " (no arguments)." : "";
  return `${conversationCommandUsage(name, "telegram")}${argumentsNote} Nothing was sent to the assistant.`;
}

const TELEGRAM_COMMAND = new RegExp(
  "^/([A-Za-z0-9_]{1," + COMMAND_NAME_MAX + "})(?:@([A-Za-z0-9_]{1," + BOT_MENTION_MAX + "}))?(?=\\s|$)",
);

/**
 * Classify one authenticated private-chat message. Only a leading exact command token counts; a bot mention must name
 * this bot, and everything else (including `//text`) stays ordinary assistant input.
 */
function parseTelegramInput(raw: string, botUsername: string | undefined): ParsedTelegramInput {
  if (!raw.startsWith("/")) return { kind: "input", text: raw };
  if (raw.startsWith("//")) return { kind: "input", text: raw.slice(1) };
  const match = TELEGRAM_COMMAND.exec(raw);
  if (!match) {
    // A malformed mention (`/new@`, `/new@@x`) is a command attempt, not assistant text.
    const malformed = /^\/([A-Za-z0-9_]{1,32})@/.exec(raw);
    return malformed === null
      ? { kind: "input", text: raw }
      : { kind: "unsupported", command: malformed[1]!.toLowerCase() };
  }
  const name = match[1]!;
  const mention = match[2];
  const command = name.toLowerCase();
  if (mention !== undefined && (botUsername === undefined || mention.toLowerCase() !== botUsername.toLowerCase())) {
    // Never execute or forward another bot's command; the caller answers with a bounded notice.
    return { kind: "foreign", command, mention: mention.toLowerCase() };
  }
  if (command === "new" || command === "abort" || command === "stop" || command === "help" ||
      command === "status" || command === "model" || command === "restart" || command === "digest" ||
      command === "mcp" || command === "notices") {
    return { kind: "control", command, args: raw.slice(match[0].length).trim() };
  }
  return { kind: "unsupported", command };
}

/**
 * A reaction change is a user action, not an anonymous/group one. `actor_chat` marks an anonymous
 * actor, which this adapter never admits; a bot's reaction is never a user turn.
 */
function isAllowedPrivateReaction(
  reaction: MessageReactionUpdated | undefined,
  allowFrom: readonly string[],
): reaction is MessageReactionUpdated & { user: NonNullable<MessageReactionUpdated["user"]> } {
  return reaction !== undefined && reaction.chat.type === "private" && reaction.user !== undefined &&
    !reaction.user.is_bot && allowFrom.includes(String(reaction.user.id)) &&
    reaction.actor_chat === undefined;
}

function isAllowedPrivateMessage(
  message: Update["message"],
  allowFrom: readonly string[],
): message is TelegramMessage {
  return message !== undefined && message.chat.type === "private" && message.from !== undefined &&
    !message.from.is_bot && allowFrom.includes(String(message.from.id));
}

/**
 * Reference context for one replied-to message in the same private chat.
 *
 * The excerpt comes from the admitted update itself: an explicit partial quote first (it is the
 * exact fragment the sender referenced), otherwise the replied-to message's own readable text,
 * caption or rich blocks. A body that cannot be read becomes a bounded host label; it is never
 * filled from a transcript, a recent-target cache or another chat. A cross-chat or external reply
 * yields no context and no observed target, so it can never become same-chat target authority.
 */
function quotedMessageContext(
  message: TelegramMessage,
  botId: string,
): { readonly context: TelegramQuotedContext; readonly target?: TelegramObservedTarget } | undefined {
  const quoted = message.reply_to_message;
  if (quoted === undefined || quoted.chat.id !== message.chat.id) return undefined;
  const content = telegramMessageContent(quoted);
  const partialQuote = message.quote;
  const usePartialQuote = partialQuote !== undefined && partialQuote.text.trim() !== "";
  const text = usePartialQuote ? partialQuote.text : content.text;
  const from = quoted.from;
  const author: TelegramQuotedContext["author"] = from === undefined
    ? "unknown"
    : from.is_bot
      ? (String(from.id) === botId ? "the assistant" : "another bot")
      : "the user";
  const context: TelegramQuotedContext = { messageId: quoted.message_id, author, text };
  if (!Number.isSafeInteger(quoted.message_id) || quoted.message_id < 1) return { context };
  return {
    context,
    target: {
      chatId: quoted.chat.id,
      messageId: quoted.message_id,
      direction: author === "the assistant" ? "outgoing" : "incoming",
      senderId: from === undefined ? "unknown" : String(from.id),
      // The selected fragment belongs only to this turn; observe the complete received body.
      text: content.text,
      textSource: content.source,
      observedAtMs: Date.now(),
    },
  };
}

/**
 * The native command menu is the shared catalogue filtered to the controls this host implements, so
 * its names and one-line descriptions cannot drift from `/help`.
 */
export function telegramCommands(
  host: HostCapabilities,
): readonly { readonly command: string; readonly description: string }[] {
  return offeredConversationCommands("telegram", offeredChannelCommandNames("telegram", host)).map((command) => ({
    command: command.name,
    description: command.summary.slice(0, TELEGRAM_MENU_DESCRIPTION_MAX),
  }));
}

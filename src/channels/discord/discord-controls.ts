/**
 * Discord owner controls: the durable notice queue behind every acknowledgement and host message,
 * the ledger of one mutating control, and the coordinator that gates a channel until its command is
 * resolved.
 *
 * A command is admitted with its acknowledgement committed before its native call, applied or refused
 * after it returns, and reported as unconfirmed when a reopen finds it interrupted. A channel stays
 * gated while its own command is unresolved, so no later message can overtake it; the inputs admitted
 * before it are placed ahead of it through the channel's shared submission order.
 */
import type { Draft } from "@earendil-works/chord";
import { withoutAbortSignal } from "@earendil-works/chord/context";
import {
  DIGEST_UNAVAILABLE_HOST,
  MCP_UNAVAILABLE_HOST,
  MODEL_LISTING_UNAVAILABLE,
  MODEL_UNAVAILABLE_HOST,
  RESTART_LIVE,
  RESTART_UNAVAILABLE_HOST,
  STATUS_UNAVAILABLE_HOST,
  admitOwedRestartNotices,
  createControlCoordinator,
  createRestartRequester,
  executeChannelControl,
  modelPresetRefusal,
  parseModelArgument,
  pruneControls,
  readModelListing,
  readStatusNotice,
  recoverInterruptedControls,
  renderDigestStatus,
  renderModelListing,
  type ChannelMutation,
  type ControlCoordinator,
  type ControlLedger,
  type ControlRecord,
} from "../controls.js";
import { renderMcpListing } from "../../integrations/mcp/admin.js";
import {
  conversationCommandNames,
  conversationCommandRefusal,
  conversationCommandUsage,
  conversationDetailBlock,
  conversationHelpListing,
  findConversationCommand,
  offeredConversationCommands,
} from "../../shared/help/commands.js";
import type {
  DiscordChannelState,
  DiscordControlRecord,
  DiscordPendingDelivery,
  DiscordRestartRecord,
} from "./discord-state.js";
import { DISCORD_LIMITS, type DiscordCommandSpec } from "./discord-transport.js";
import { offeredChannelCommandNames } from "../contracts.js";
import type { DiscordInputContent } from "./discord-delivery.js";
import type { ParsedDiscordInput } from "./discord-ingress.js";
import {
  MAX_PENDING,
  MAX_UNRESOLVED_CONTROLS,
  admissionBefore,
  originBindingOf,
  ownerBusyMode,
  reportedControlKeys,
  requestIdFor,
  sessionKeyForBinding,
  type DiscordNoticeTarget,
  type DiscordSession,
} from "./discord-session.js";
import {
  createChannelControlLedger,
  submitFlushedOwnerInput,
} from "../session-runtime.js";

const MAX_NOTICE_CHARS = 1_500;
const MAX_LATE_CONTROL_CHARS = 4_000;
/** Chats that may be owed a restart confirmation, one message per requesting chat. */
const MAX_RESTART_CONFIRMATIONS = 8;

/** Discord labels strip `[`/`]` and say `(unnamed)` when nothing printable is left. */
const RENDER = { scope: "channel", emptyLabel: "(unnamed)" } as const;

/** One admitted mutating control; its scope is the Discord channel it gates. */
export type DiscordControl = ControlRecord<string, string> & {
  readonly channelId: string;
  readonly sessionKey: string;
  readonly senderId: string;
  /** Admission instant of this command's own notice, so earlier inputs are ordered by the same rule. */
  readonly admittedAtMs: number;
};

/** What the control coordinator needs from the rest of the adapter. */
export interface DiscordControlsDeps {
  /** Dispatch admitted deliveries again (the delivery loop's own drain). */
  readonly drain: () => void;
  /** Whether one record is being delivered right now, so its queued text is already fixed. */
  readonly inFlight: (key: string) => boolean;
  /** A control's native or storage failure: retain it and cancel the adapter scope. */
  readonly onFatal: (error: unknown) => void;
  /** Prepare one earlier input's full content (text plus stored attachments). */
  prepareInputContent(item: DiscordPendingDelivery): Promise<DiscordInputContent>;
}

/** Owner controls and the durable notice queue of one adapter lifetime. */
export interface DiscordControls {
  readonly controls: ControlCoordinator<string, string, DiscordControl>;
  /** Deliver one bounded host notice through the same durable queue every other answer uses. */
  admitNotice(
    key: string,
    target: DiscordNoticeTarget,
    text: string,
    limit?: number,
    hold?: boolean,
    dedupe?: boolean,
  ): Promise<void>;
  /** Apply one authenticated control: a read-only notice, or a durable record plus a native call. */
  handleControl(
    target: DiscordNoticeTarget,
    parsed: Exclude<ParsedDiscordInput, { kind: "input" }>,
    interaction: boolean,
  ): Promise<void>;
  /** The application commands to register: exactly the offered catalogue. */
  commandSpecs(): DiscordCommandSpec[];
  /**
   * Report every control a reopen found interrupted, exactly once, and return how many there were.
   * A control recorded but never confirmed may or may not have taken effect: it is never replayed.
   */
  recoverInterrupted(): Promise<number>;
  /** Confirm a restart this store recorded that the process this one replaced requested. */
  confirmRestartLive(): Promise<void>;
  /** Unsubscribe from host deferred-restart events on shutdown. */
  dispose(): void;
}

export function createDiscordControls(
  session: DiscordSession,
  deps: DiscordControlsDeps,
): DiscordControls {
  const { options } = session;

  // ── The durable notice queue ─────────────────────────────────────────────

  /** Queue one bounded notice in a state draft; `false` when the durable queue is full. */
  const pushNotice = (
    doc: Draft<DiscordChannelState>,
    key: string,
    target: DiscordNoticeTarget,
    text: string,
    limit: number = MAX_NOTICE_CHARS,
    extra: { readonly hold?: true; readonly admittedAtMs?: number } = {},
  ): boolean => {
    if (doc.pending.length >= MAX_PENDING) return false;
    doc.pending.push({
      key,
      channelId: target.channelId,
      sessionKey: target.sessionKey,
      senderId: target.senderId,
      text: boundNotice(text, limit),
      admittedAtMs: extra.admittedAtMs ?? Date.now(),
      nextChunkIndex: 0,
      notice: true,
      ...(extra.hold === true ? { hold: true } : {}),
    });
    return true;
  };

  /** Deliver one bounded host notice through the same durable queue every other answer uses. */
  const admitNotice = async (
    key: string,
    target: DiscordNoticeTarget,
    text: string,
    limit: number = MAX_NOTICE_CHARS,
    hold = false,
    dedupe = true,
  ): Promise<void> => {
    await session.state.mutate((doc) => {
      if (dedupe && doc.pending.some((entry) => entry.key === key)) return;
      if (!pushNotice(doc, key, target, text, limit, hold ? { hold: true } : {})) {
        throw new Error("Discord durable output queue is full");
      }
    });
    if (!hold) deps.drain();
  };

  /**
   * Whether a queued notice is already being (or was partly) sent. Its text is fixed then: the sender
   * removes the record when it finishes, so an outcome written into it would be dropped unseen.
   */
  const noticeInFlight = (item: Draft<DiscordPendingDelivery>): boolean =>
    deps.inFlight(item.key) || item.sendIntent !== undefined || item.deliveryStatus !== undefined ||
    item.nextChunkIndex > 0;

  /**
   * Rewrite (when given) and release a still-queued acknowledgement; `false` when it is gone or
   * already in flight, so the caller queues the outcome as a separate notice instead.
   */
  const releaseNotice = (
    doc: Draft<DiscordChannelState>,
    key: string,
    text: string | undefined,
    limit: number = MAX_NOTICE_CHARS,
  ): boolean => {
    const notice = doc.pending.find((item) => item.notice === true && item.key === key);
    if (notice === undefined || noticeInFlight(notice)) return false;
    delete notice.hold;
    if (text !== undefined) notice.text = boundNotice(text, limit);
    return true;
  };

  /** A command keeps its terminal record only while one of its reports is still queued. */
  const pruneRecords = (
    controls: readonly DiscordControlRecord[],
    pending: readonly DiscordPendingDelivery[],
  ): DiscordControlRecord[] => {
    const reported = reportedControlKeys(pending);
    return pruneControls(controls, (entry) => reported.has(entry.key), MAX_UNRESOLVED_CONTROLS);
  };

  const setControlStatus = (
    doc: Draft<DiscordChannelState>,
    key: string,
    status: DiscordControlRecord["status"],
  ) => {
    const entry = doc.controls.find((item) => item.key === key);
    if (entry !== undefined) entry.status = status;
    return entry;
  };

  const lateKey = (key: string): string => `late:${key}`;

  /** Queue one control's outcome as its own `late:` notice, beside an acknowledgement that is gone or in flight. */
  const queueLate = (doc: Draft<DiscordChannelState>, record: DiscordControl, text: string): boolean =>
    doc.pending.some((entry) => entry.key === lateKey(record.key)) ||
    pushNotice(doc, lateKey(record.key), record, text, MAX_LATE_CONTROL_CHARS);

  // ── One control's durable commits ────────────────────────────────────────

  /**
   * The shared ledger, with this channel's own dispatch after the two commits that publish an
   * outcome while the command can still be running: an acknowledgement that says "still pending"
   * must go out then, not only after the coordinator settles the command.
   */
  const ledger: ControlLedger<string, string, DiscordControl> =
    createChannelControlLedger<string, string, Draft<DiscordChannelState>, DiscordControl>({
      readState: () => session.state.current(),
      mutateState: (change, commitContext) => session.state.mutate(change, commitContext),
      adapterContext: session.adapterContext,
      findEntry: (doc, key) => doc.controls.find((entry) => entry.key === key),
      countUnresolved: (doc) => pruneRecords(doc.controls, doc.pending)
        .filter((entry) => entry.status === "admitted" || entry.status === "unconfirmed").length,
      onAdmit(doc, record, ackText) {
        if (!doc.controls.some((entry) => entry.key === record.key)) {
          doc.controls = pruneRecords([...doc.controls, {
            key: record.key,
            command: record.command,
            status: "admitted" as const,
            channelId: record.channelId,
            senderId: record.senderId,
          }], doc.pending);
        }
        if (!doc.pending.some((entry) => entry.key === record.key) &&
            !pushNotice(doc, record.key, record, ackText, MAX_NOTICE_CHARS, {
              hold: true,
              admittedAtMs: record.admittedAtMs,
            })) {
          throw new Error("Discord durable output queue is full");
        }
      },
      onApplied(doc, record) {
        const entry = setControlStatus(doc, record.key, "applied");
        // The host replaces the process only after this commit, so the owed confirmation is durable first.
        if (record.command === "restart" && entry !== undefined) {
          const owed = doc.restart ?? [];
          if (!owed.some((item) => item.channelId === record.channelId)) {
            doc.restart = [...owed, { channelId: record.channelId, senderId: entry.senderId }]
              .slice(-MAX_RESTART_CONFIRMATIONS);
          }
        }
      },
      onSettleNotice(doc, key, text, lateRecord) {
        const limit = lateRecord === undefined ? MAX_NOTICE_CHARS : MAX_LATE_CONTROL_CHARS;
        if (releaseNotice(doc, key, text, limit)) return;
        // `text` is undefined only for a plain release, and a late outcome always carries its text.
        if (lateRecord === undefined || text === undefined) return;
        if (!queueLate(doc, lateRecord, text)) {
          throw new Error("Discord durable output queue is full");
        }
      },
      onPrune: (doc) => {
        doc.controls = pruneRecords(doc.controls, doc.pending);
      },
      onRefuse: (record, text) => admitNotice(record.key, record, text),
      maxNoticeChars: MAX_NOTICE_CHARS,
      maxLateControlChars: MAX_LATE_CONTROL_CHARS,
    });

  // ── The one host restart request ─────────────────────────────────────────

  /**
   * A refusal is a known no-effect: it is reported to every channel that asked and never upgraded
   * into a success claim.
   */
  const restartRequester = createRestartRequester(options.restart, {
    label: "Discord",
    onClearOwed() {
      void session.state.mutate((doc) => {
        delete doc.restart;
      }, withoutAbortSignal(session.adapterContext)).catch(() => undefined);
    },
    onDeferredNotice(text) {
      void session.state.mutate((doc) => {
        const remaining = admitRestartNotices(doc, text);
        if (remaining.length > 0) doc.restart = remaining;
        else delete doc.restart;
      }, withoutAbortSignal(session.adapterContext)).then(() => {
        if (session.lifecycle.active()) deps.drain();
      }).catch(() => undefined);
    },
  });

  // ── The control coordinator ──────────────────────────────────────────────

  /**
   * Durable admission, per-channel gating, ordered flush of earlier inputs, bounded deferral and
   * truthful outcomes of every mutating control.
   */
  const controls = createControlCoordinator<string, string, DiscordControl, DiscordPendingDelivery>({
    ledger,
    flush: {
      inputs: (record) => session.state.current().pending.filter((item) =>
        item.notice !== true && item.channelId === record.channelId &&
        admissionBefore(item, record) && options.allowFrom.includes(item.senderId)),
      // An input delivered or withdrawn meanwhile is skipped; attachments are prepared as usual.
      prepareInput: async (input) =>
        session.state.current().pending.some((entry) => entry.key === input.key)
          ? deps.prepareInputContent(input)
          : undefined,
      async submit(input, content) {
        await submitFlushedOwnerInput({
          gateway: session.gateway,
          context: session.adapterContext,
          sessionKey: input.sessionKey,
          content,
          requestId: requestIdFor(session.identity, input.key),
          key: input.key,
          earlySubmissions: session.earlySubmissions,
          resolveWhenBusy: (conversation) => ownerBusyMode(session, conversation, input),
        });
      },
    },
    order: session.order,
    execute: (record) => executeChannelControl(session.gateway, record, session.adapterContext, RENDER),
    requestRestart: (acknowledge) => restartRequester.request(acknowledge),
    onFatal: (error) => deps.onFatal(error),
    drain: deps.drain,
    active: () => session.lifecycle.active(),
    maxUnresolved: MAX_UNRESOLVED_CONTROLS,
  });

  // ── Control commands ────────────────────────────────────────────────────

  /** Apply one authenticated control: a read-only notice, or a durable record plus a native call. */
  async function handleControl(
    target: DiscordNoticeTarget & { readonly key: string },
    parsed: Exclude<ParsedDiscordInput, { kind: "input" }>,
    interaction: boolean,
  ): Promise<void> {
    const recorded = session.state.current().controls.find((entry) => entry.key === target.key);
    if (recorded !== undefined) {
      // The command was durably admitted before its effect, so a replay reports it instead of running it twice.
      const text = await controls.replay(recorded);
      if (text !== undefined) await admitNotice(target.key, target, text);
      return;
    }
    if (parsed.kind === "unsupported") {
      await admitNotice(target.key, target,
        `${conversationCommandRefusal("discord", parsed.command, availableCommandNames())} ` +
        // `//text` keeps the leading slash in ordinary input instead of becoming a command.
        (interaction ? "Nothing was sent to the assistant." : "Any other message is sent to the assistant; prefix // to send a leading slash literally."));
      return;
    }
    if (parsed.command === "help") {
      const requested = parsed.args.trim().toLowerCase();
      if (requested === "") {
        await admitNotice(target.key, target, controlHelpText());
        return;
      }
      const offered = availableCommandNames();
      const command = offered.includes(requested) ? findConversationCommand(requested) : undefined;
      await admitNotice(target.key, target, command === undefined
        ? `${conversationCommandRefusal("discord", requested, offered)} Nothing was sent to the assistant.`
        : conversationDetailBlock(command, "discord"));
      return;
    }
    if (parsed.command === "status") {
      if (!session.hostCommands.status) {
        await admitNotice(target.key, target, STATUS_UNAVAILABLE_HOST);
        return;
      }
      if (parsed.args !== "") {
        await admitNotice(target.key, target, usageNotice("status"));
        return;
      }
      // Read-only: one bounded notice from the native conversation projection, no effect intent, no model call.
      await admitNotice(target.key, target,
        await readStatusNotice(session.gateway, target.sessionKey, RENDER.scope, session.adapterContext));
      return;
    }
    if (parsed.command === "model") {
      if (!session.hostCommands.model) {
        await admitNotice(target.key, target, MODEL_UNAVAILABLE_HOST);
        return;
      }
      const argument = parseModelArgument(parsed.args);
      if (argument.kind === "usage") {
        await admitNotice(target.key, target, usageNotice("model"));
        return;
      }
      const listing = await readModelListing(session.gateway, target.sessionKey, session.adapterContext);
      if (argument.kind === "list") {
        await admitNotice(target.key, target,
          listing === undefined ? MODEL_LISTING_UNAVAILABLE : renderModelListing(listing, RENDER));
        return;
      }
      const refusal = modelPresetRefusal(listing, argument.name);
      if (refusal !== undefined) {
        await admitNotice(target.key, target, refusal);
        return;
      }
      await admitControl(target, "model", argument.name);
      return;
    }
    if (parsed.command === "restart") {
      if (!session.hostCommands.restart) {
        const unavailable = options.restart?.unavailable;
        await admitNotice(target.key, target,
          typeof unavailable === "string" && unavailable.trim() !== ""
            ? unavailable.slice(0, MAX_NOTICE_CHARS)
            : RESTART_UNAVAILABLE_HOST);
        return;
      }
      if (parsed.args !== "") {
        if (parsed.args.trim().toLowerCase() === "cancel") {
          await admitNotice(target.key, target, restartRequester.cancel());
          return;
        }
        await admitNotice(target.key, target, usageNotice("restart"));
        return;
      }
      const refusal = restartRequester.admissionRefusal();
      if (refusal !== undefined) {
        await admitNotice(target.key, target, refusal);
        return;
      }
      await admitControl(target, "restart");
      return;
    }
    if (parsed.command === "digest") {
      if (!session.hostCommands.digest) {
        await admitNotice(target.key, target, DIGEST_UNAVAILABLE_HOST);
        return;
      }
      const argument = parsed.args.trim().toLowerCase();
      if (argument === "status") {
        // Read-only bounded status: no scan, no model call and no cursor change.
        await admitNotice(target.key, target,
          await renderDigestStatus(session.gateway, target.sessionKey, session.adapterContext));
        return;
      }
      if (argument !== "") {
        await admitNotice(target.key, target, usageNotice("digest"));
        return;
      }
      await admitControl(target, "digest");
      return;
    }
    if (parsed.command === "mcp") {
      const admin = session.gateway.mcpAdmin;
      if (!session.hostCommands.mcp || admin === undefined) {
        await admitNotice(target.key, target, MCP_UNAVAILABLE_HOST);
        return;
      }
      if (parsed.args.trim() !== "") {
        await admitNotice(target.key, target, usageNotice("mcp"));
        return;
      }
      // Read-only status; management itself is the model tool acting for this authenticated chat.
      await admitNotice(target.key, target,
        renderMcpListing(await admin.list(session.adapterContext), MAX_NOTICE_CHARS));
      return;
    }
    // The remaining controls are native mutations of this same chat. `/stop` is an alias of
    // `/abort`: it normalizes to the same control kind before admission.
    if (parsed.args !== "") {
      await admitNotice(target.key, target, usageNotice(parsed.command));
      return;
    }
    await admitControl(target, parsed.command === "stop" ? "abort" : parsed.command);
  }

  /** Admit one native mutation: durable record and held acknowledgement before the effect. */
  async function admitControl(
    target: DiscordNoticeTarget & { readonly key: string },
    command: ChannelMutation,
    option?: string,
  ): Promise<void> {
    await controls.admit({
      key: target.key,
      scope: target.channelId,
      command,
      channelId: target.channelId,
      sessionKey: target.sessionKey,
      senderId: target.senderId,
      admittedAtMs: Date.now(),
      ...(option === undefined ? {} : { option }),
    });
  }

  function availableCommandNames(): readonly string[] {
    return offeredChannelCommandNames("discord", session.hostCommands);
  }

  function controlHelpText(): string {
    const offered = availableCommandNames();
    const absent = conversationCommandNames("discord").filter((name) => !offered.includes(name));
    return [
      conversationHelpListing("discord", offered),
      ...(absent.length === 0 ? [] : [`Not offered by this host: ${absent.map((name) => `/${name}`).join(", ")}.`]),
      session.mediaStore === undefined
        ? "Text only: attachments are not read, other slash commands are refused, and // sends a leading slash literally."
        : "Images are read natively, other attachments are stored unread, and up to " +
          `${DISCORD_LIMITS.maxAttachments} attachments per message are kept. // sends a slash literally.`,
    ].join("\n\n");
  }

  /**
   * The session key stored on a host-generated notice. It is never used to resolve a conversation,
   * so it falls back to a non-chat key only when no admission evidence names the real chat.
   */
  function noticeSessionKey(channelId: string): string {
    const binding = originBindingOf(session.state.current().origins, channelId, session.identity);
    return binding === undefined
      ? `discord:${session.identity}:notice:${channelId}`
      : sessionKeyForBinding(binding, channelId);
  }

  /**
   * Queue one ordinary notice per recorded restart channel: the live confirmation in a replacement
   * process, or the host-refusal report in the process that stayed up. A sender the live allowlist
   * no longer admits is dropped like any other notice; records that do not fit stay owed.
   */
  function admitRestartNotices(
    doc: Draft<DiscordChannelState>,
    text: string,
  ): Draft<DiscordRestartRecord>[] {
    return admitOwedRestartNotices(doc.restart ?? [], (record) => {
      const key = `restart:${record.channelId}`;
      if (doc.pending.some((item) => item.key === key)) return false;
      return pushNotice(doc, key, {
        channelId: record.channelId,
        sessionKey: noticeSessionKey(record.channelId),
        senderId: record.senderId,
      }, text);
    }, (record) => options.allowFrom.includes(record.senderId));
  }

  // ── Recovery on open ────────────────────────────────────────────────────

  return {
    controls,
    admitNotice,
    handleControl,
    commandSpecs: () => discordCommandSpecs(availableCommandNames()),
    async recoverInterrupted() {
      const current = session.state.current();
      const interruptedControl = current.controls.some((entry) => entry.status === "admitted");
      const heldNotice = current.pending.some((item) => item.hold === true);
      if (!interruptedControl && !heldNotice) return 0;
      let interrupted = 0;
      await session.state.mutate((doc) => {
        interrupted = recoverInterruptedControls(doc.controls, doc.pending, {
          controlKey: (entry) => entry.key,
          noticeKey: (item) => item.key,
          report: (entry, text) => {
            const existing = doc.pending.find((item) => item.notice === true && item.key === entry.key);
            if (existing !== undefined && !noticeInFlight(existing)) {
              existing.text = text;
              return true;
            }
            return pushNotice(doc, `unconfirmed:${entry.key}`, existing ?? {
              channelId: entry.channelId,
              sessionKey: `discord:${session.identity}:notice:${entry.channelId}`,
              senderId: entry.senderId,
            }, text);
          },
        });
      }, session.adapterContext);
      return interrupted;
    },
    async confirmRestartLive() {
      const current = session.state.current();
      if (current.restart === undefined || current.restart.length === 0) return;
      // A restart this store recorded was requested by the process this one replaced: confirm it is
      // live in every channel that asked, through the same durable notice queue every notice uses.
      await session.state.mutate((doc) => {
        const remaining = admitRestartNotices(doc, RESTART_LIVE);
        if (remaining.length > 0) doc.restart = remaining;
        else delete doc.restart;
      }, session.adapterContext);
    },
    dispose() {
      restartRequester.dispose();
    },
  };
}

/**
 * The application commands to register: exactly the offered catalogue, with `/model`'s one optional
 * preset argument. Discord describes each command in at most 100 characters.
 */
function discordCommandSpecs(names: readonly string[]): DiscordCommandSpec[] {
  return offeredConversationCommands("discord", names).map((command) => ({
    name: command.name,
    description: command.summary.slice(0, 100),
    ...(command.name === "model"
      ? { option: { name: "preset", description: "Optional configured model preset name." } }
      : {}),
  }));
}

/** Bound one host notice; a shortened notice says so instead of dropping its tail silently. */
function boundNotice(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n… (truncated)";
  let end = Math.max(0, limit - marker.length);
  if (end > 0 && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
  return `${text.slice(0, end)}${marker}`;
}

/** A fixed Discord usage notice: the catalogue's line, a no-argument note, and the surface's tail. */
function usageNotice(name: string): string {
  const argumentsNote = findConversationCommand(name)?.args === undefined ? " (no arguments)." : "";
  return `${conversationCommandUsage(name, "discord")}${argumentsNote} Nothing was sent to the assistant.`;
}

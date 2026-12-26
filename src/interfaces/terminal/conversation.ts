import type { FollowUpMode } from "../../types/config.js";
import type { Context } from "@earendil-works/chord";
import { AssistantEntry, LiveDoc, ToolResultEntry, type Harness } from "@earendil-works/pi-durable";
import { AskQuestionsDoc, claimTypedQuestionAnswer } from "../../shared/questions/ask.js";
import type {
  Conversation,
  ConversationView,
  Cursor,
  EntryId,
  EntryRecord,
  LiveState,
  SettledSubmissionRecord,
} from "@earendil-works/pi-durable";
import type { AssistantMessage, ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

import { originOccurrencePending } from "../../automation/cron/cron.js";
import { projectConversationStatus, type ConversationStatus } from "../../channels/contracts.js";

/** Plain typed input, or the text/image parts of a stored attachment submission. */
export type TerminalInput = string | (TextContent | ImageContent)[];

/**
 * The terminal's narrow conversation boundary.
 *
 * A terminal is a conversation surface, not a runtime owner. Both an in-process
 * conversation and the local gateway client implement this surface, so the UI code
 * never receives a raw Harness, conversation ID or full Durable handle it could use
 * to reach another conversation, fork or task.
 */
export interface TerminalConversation {
  /** Identity of the one conversation this surface is attached to. */
  readonly id: number;
  /** Observe committed conversation revisions until stopped or the context fails. */
  watch(context: Context): Promise<TerminalWatch>;
  /** Durably admit one ordinary user input (text, or attachment content built by the host). */
  submit(content: TerminalInput, context: Context): Promise<TerminalSubmission>;
  /** Read one committed assistant entry of this conversation, by entry ID. */
  answer(entryId: number, context: Context): Promise<TerminalAnswerText>;
  /** Point-in-time status of this conversation, already bounded for presentation. */
  status(context: Context): Promise<TerminalStatus>;
  /** One bounded page of raw stored entries of this conversation. */
  entries(
    query: TerminalEntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<TerminalEntryPage>;
  /** Admit native manual compaction; resolves with its task ID. */
  compact(context: Context): Promise<number>;
  /** Native Durable abort: withdraw queued inputs and stop foreground work. */
  abort(context: Context): Promise<void>;
  /** New context in this conversation; a gateway host also rebuilds configured workspace context. */
  reset(context: Context): Promise<void>;
}

export interface TerminalWatch {
  /** Install the sole snapshot listener. Frames before installation are not replayed. */
  start(listener: (snapshot: TerminalSnapshot) => Promise<void>): void;
  /** Idempotently stop delivery and release the underlying watch. */
  stop(): Promise<void>;
}

export interface TerminalSubmission {
  readonly id: number;
  wait(context: Context): Promise<TerminalSettlement>;
  status(context: Context): Promise<{ readonly status: string }>;
}

export interface TerminalSettlement {
  readonly status: "done" | "unanswered";
  /** Nothing yet admits a `continue` on this surface, so it has no projected answer. */
  readonly type: "input" | "write" | "continue";
  readonly answer?: number;
  readonly reason?: string;
}

/** One stored local attachment, as the host reports it back to the terminal. */
export interface TerminalAttachment {
  /** Workspace-relative stored locator; never the operator's absolute path. */
  readonly relativePath: string;
  readonly bytes: number;
}

/** An attachment turn already admitted by the host, with its stored-file summary. */
export interface TerminalAttachmentSubmission {
  readonly submission: TerminalSubmission;
  readonly attachment: TerminalAttachment;
}

export interface TerminalAnswerText {
  readonly text: string;
  readonly stopReason?: string;
}

export interface TerminalEntryQuery {
  readonly minEntryId?: EntryId;
  readonly maxEntryId?: EntryId;
  readonly order?: "ascending" | "descending";
}

export interface TerminalToolCall {
  readonly name: string;
  readonly argumentsText?: string;
}

/** One stored model message projected to display-safe, bounded fields. */
export interface TerminalMessage {
  readonly role: "user" | "assistant" | "toolResult";
  readonly text: string;
  readonly stopReason?: string;
  readonly toolName?: string;
  readonly toolCalls?: readonly TerminalToolCall[];
}

export interface TerminalEntry {
  readonly id: number;
  readonly kind: string;
  readonly byTaskId?: number;
  /** True when this entry carries context edits; the terminal shows it as raw stored text. */
  readonly edited?: boolean;
  readonly messages: readonly TerminalMessage[];
}

export interface TerminalEntryPage {
  readonly conversationId: number;
  readonly items: readonly TerminalEntry[];
  readonly next?: Cursor;
}

export interface TerminalAnswer {
  readonly taskId: number;
  readonly entryId: number;
  readonly text: string;
  readonly stopReason?: string;
}

export interface TerminalToolEvent {
  readonly id: string;
  readonly name: string;
  readonly status: "pending" | "in_progress" | "completed" | "failed";
  readonly summary?: string;
}

export interface TerminalSnapshot {
  readonly run?: {
    readonly taskId: number;
    readonly inputs: readonly number[];
    readonly generation?: { readonly attempt: number; readonly text: string };
    readonly tools?: readonly TerminalToolEvent[];
  };
  /** Newest committed assistant answer per generation task, bounded for transport. */
  readonly answers: readonly TerminalAnswer[];
}

/** Point-in-time status of this conversation; the shared channel projection. */
export type TerminalStatus = ConversationStatus;

/** Submissions this terminal surface remembers as its own, so a run it started stays identifiable. */
const TERMINAL_ADMITTED_SUBMISSIONS = 256;

/** Bounds shared by every projection, so a local transport carries bounded frames. */
const TERMINAL_SURFACE_LIMITS = Object.freeze({
  /** Same bound as the terminal's displayed response. */
  generationTextChars: 64_001,
  entryTextChars: 4_000,
  toolArgumentChars: 400,
  toolCallsPerMessage: 32,
  messagesPerEntry: 8,
  snapshotEntryScan: 500,
  snapshotAnswers: 8,
  snapshotAnswerChars: 128_000,
  snapshotToolEvents: 32,
  snapshotToolSummaryChars: 240,
});

function sanitizeToolSummary(text: string): string {
  const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= TERMINAL_SURFACE_LIMITS.snapshotToolSummaryChars) return cleaned;
  return `${cleaned.slice(0, TERMINAL_SURFACE_LIMITS.snapshotToolSummaryChars - 1)}…`;
}

/** Collect bounded, display-safe tool lifecycle events for the currently active run (across all tool rounds). */
function projectRunToolEvents(
  entries: ConversationView["entries"],
  runInputs: readonly number[],
  runTaskId: number,
  generationMessage: AssistantMessage | undefined,
): TerminalToolEvent[] {
  const orderedIds: string[] = [];
  const byId = new Map<string, { name: string; status: TerminalToolEvent["status"]; summary?: string }>();
  const minInputId = runInputs.length > 0 ? Math.min(...runInputs) : undefined;
  const scanFrom = Math.max(0, entries.length - TERMINAL_SURFACE_LIMITS.snapshotEntryScan);
  for (let i = scanFrom; i < entries.length; i++) {
    const entry = entries[i]!;
    if (minInputId !== undefined && entry.id < minInputId) continue;
    if (AssistantEntry.is(entry) && (minInputId !== undefined || entry.byTaskId === runTaskId)) {
      const msg = entry.model?.[0];
      if (msg?.role === "assistant") {
        for (const part of msg.content) {
          if (part.type === "toolCall" && typeof part.id === "string" && part.id.length > 0) {
            if (!byId.has(part.id) && orderedIds.length < TERMINAL_SURFACE_LIMITS.snapshotToolEvents) {
              orderedIds.push(part.id);
              byId.set(part.id, { name: part.name, status: "in_progress" });
            }
          }
        }
      }
    } else if (ToolResultEntry.is(entry)) {
      const msg = entry.model?.[0];
      if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
        const existing = byId.get(msg.toolCallId);
        if (existing !== undefined) {
          existing.status = msg.isError === true ? "failed" : "completed";
          const rawText = messageText(msg.content);
          const summary = sanitizeToolSummary(rawText);
          if (summary.length > 0) existing.summary = summary;
        }
      }
    }
  }
  if (generationMessage?.role === "assistant") {
    for (const part of generationMessage.content) {
      if (part.type === "toolCall" && typeof part.id === "string" && part.id.length > 0) {
        if (!byId.has(part.id) && orderedIds.length < TERMINAL_SURFACE_LIMITS.snapshotToolEvents) {
          orderedIds.push(part.id);
          byId.set(part.id, { name: part.name, status: "pending" });
        }
      }
    }
  }
  return orderedIds.map((id) => {
    const item = byId.get(id)!;
    return {
      id,
      name: item.name,
      status: item.status,
      ...(item.summary === undefined ? {} : { summary: item.summary }),
    };
  });
}

/** Project a committed conversation revision to the fields a terminal renders. */
function projectSnapshot(view: ConversationView): TerminalSnapshot {
  const live = view.docs["pi.live"] as unknown as LiveState | undefined;
  const run = live?.run;
  const generation = live?.generation;
  const answers: TerminalAnswer[] = [];
  const answeredTasks = new Set<number>();
  let answerChars = 0;
  const entries = view.entries;
  const scanFrom = Math.max(0, entries.length - TERMINAL_SURFACE_LIMITS.snapshotEntryScan);
  for (let index = entries.length - 1; index >= scanFrom && answers.length < TERMINAL_SURFACE_LIMITS.snapshotAnswers; index--) {
    const entry = entries[index]!;
    if (!AssistantEntry.is(entry)) continue;
    const taskId = entry.byTaskId;
    if (typeof taskId !== "number" || !Number.isSafeInteger(taskId) || answeredTasks.has(taskId)) continue;
    const message = entry.model?.[0];
    if (message?.role !== "assistant") continue;
    const text = assistantTextFromMessage(message, TERMINAL_SURFACE_LIMITS.generationTextChars);
    if (answerChars + text.length > TERMINAL_SURFACE_LIMITS.snapshotAnswerChars) continue;
    answeredTasks.add(taskId);
    answerChars += text.length;
    answers.push({
      taskId,
      entryId: entry.id,
      text,
      ...(message.stopReason === undefined ? {} : { stopReason: message.stopReason }),
    });
  }
  const runTools = run === undefined ? [] : projectRunToolEvents(entries, run.inputs, run.taskId, generation?.message);
  return {
    ...(run === undefined
      ? {}
      : {
          run: {
            taskId: run.taskId,
            inputs: [...run.inputs],
            ...(generation === undefined
              ? {}
              : {
                  generation: {
                    attempt: generation.attempt,
                    text: assistantTextFromMessage(generation.message, TERMINAL_SURFACE_LIMITS.generationTextChars),
                  },
                }),
            ...(runTools.length === 0 ? {} : { tools: runTools }),
          },
        }),
    answers,
  };
}

/** Project one raw stored entry to bounded display fields. */
export function projectEntry(entry: EntryRecord): TerminalEntry {
  const messages: TerminalMessage[] = [];
  for (const message of entry.model ?? []) {
    if (messages.length >= TERMINAL_SURFACE_LIMITS.messagesPerEntry) break;
    const projected = projectMessage(message);
    if (projected !== undefined) messages.push(projected);
  }
  return {
    id: entry.id,
    kind: entry.kind,
    ...(entry.byTaskId === undefined ? {} : { byTaskId: entry.byTaskId }),
    ...(entry.edits === undefined ? {} : { edited: true }),
    messages,
  };
}

/** Project one bounded page of raw stored entries. */
export function projectEntryPage(
  conversationId: number,
  page: { readonly items: readonly EntryRecord[]; readonly next?: Cursor },
): TerminalEntryPage {
  return {
    conversationId,
    items: page.items.map(projectEntry),
    ...(page.next === undefined ? {} : { next: page.next }),
  };
}

/** Concatenate assistant text blocks, bounded without splitting a surrogate pair. */
function assistantTextFromMessage(
  message: Message | AssistantMessage | undefined,
  maxChars = TERMINAL_SURFACE_LIMITS.generationTextChars,
): string {
  if (message?.role !== "assistant") return "";
  let text = "";
  for (const part of message.content) {
    if (text.length >= maxChars) break;
    if (part.type === "text") text += part.text.slice(0, maxChars - text.length);
  }
  return text;
}

function projectMessage(message: Message): TerminalMessage | undefined {
  if (message.role === "user") {
    return { role: "user", text: messageText(message.content) };
  }
  if (message.role === "assistant") {
    let text = "";
    const toolCalls: TerminalToolCall[] = [];
    for (const part of message.content) {
      if (part.type === "text") text += part.text.slice(0, Math.max(0, TERMINAL_SURFACE_LIMITS.entryTextChars - text.length));
      else if (part.type === "toolCall" && toolCalls.length < TERMINAL_SURFACE_LIMITS.toolCallsPerMessage) {
        const argumentsText = boundedJson(part.arguments, TERMINAL_SURFACE_LIMITS.toolArgumentChars);
        toolCalls.push({ name: part.name, ...(argumentsText === undefined ? {} : { argumentsText }) });
      }
    }
    return {
      role: "assistant",
      text: text.slice(0, TERMINAL_SURFACE_LIMITS.entryTextChars),
      ...(message.stopReason === undefined ? {} : { stopReason: message.stopReason }),
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
    };
  }
  if (message.role === "toolResult") {
    return {
      role: "toolResult",
      text: messageText(message.content).slice(0, TERMINAL_SURFACE_LIMITS.entryTextChars),
      toolName: message.toolName,
    };
  }
  return undefined;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.slice(0, TERMINAL_SURFACE_LIMITS.entryTextChars);
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (text.length >= TERMINAL_SURFACE_LIMITS.entryTextChars) break;
    if (part === null || typeof part !== "object") continue;
    const block = part as { readonly type?: unknown; readonly text?: unknown };
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text.slice(0, TERMINAL_SURFACE_LIMITS.entryTextChars - text.length);
    }
  }
  return text;
}

function boundedJson(value: unknown, maxChars: number): string | undefined {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return undefined;
    let length = Math.min(json.length, Math.max(0, maxChars));
    // Never cut a surrogate pair; the terminal would otherwise print a replacement char.
    if (length > 0 && isHighSurrogate(json.charCodeAt(length - 1))) length--;
    return json.slice(0, length);
  } catch {
    return "(unserializable)";
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function projectSettlement(settled: SettledSubmissionRecord): TerminalSettlement {
  return {
    status: settled.status,
    type: settled.type,
    ...(settled.status === "done" && settled.type === "input" ? { answer: settled.answer } : {}),
    ...(settled.status === "unanswered" ? { reason: settled.reason } : {}),
  };
}

/**
 * Adapt one in-process Durable conversation to the terminal surface.
 *
 * The shipped CLI uses the local gateway client instead. This adapter exists so
 * terminal behaviour checks and SDK hosts can run the same UI against a conversation
 * they already own, without the terminal receiving the full handle.
 *
 * `followUpMode` is the configured owner busy-mode: `steer` submits the input with
 * native `whenBusy: "steer"` so it joins the running turn, while the default keeps
 * the historical follow-up queueing. It never reaches internal worker, digest or
 * scheduled submissions, which keep the native default. A run this surface did not
 * start (a scheduled origin turn, a digest or a worker result) always takes the
 * follow-up queueing instead: joining it would let two delivery paths carry the same
 * answer. So does an idle conversation (a follow-up is placed identically) and one
 * with a live origin-mode cron occurrence (a queued occurrence must never be placed
 * into the same boundary as an owner steer). Native `submit` has no conditional
 * steering, so that state is read immediately before admission, and a reattached
 * terminal conservatively queues until it has admitted an input of its own.
 */
export function inProcessTerminalConversation(
  conversation: Conversation,
  followUpMode: FollowUpMode = "followUp",
  owner?: {
    readonly sessionKey: string;
    readonly harness: Pick<Harness, "submission"> & Partial<Pick<Harness, "snapshot">>;
    /** Decides a prepared idle rollover just before the owner input is submitted. */
    readonly beforeInput?: (content: TerminalInput, context: Context) => Promise<void>;
    /** Leave live in-flight approvals untouched when claiming typed `ask_user` answers. */
    readonly skipQuestionClaim?: (questionId: string) => boolean;
  },
): TerminalConversation {
  /** Native submissions this surface admitted, oldest first. */
  const admitted: number[] = [];
  /** Whether the conversation's current run may take a steer from this surface. */
  const ownerRun = async (context: Context): Promise<boolean> =>
    conversation.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, conversation.id);
      const inputs = live.run?.inputs;
      if (inputs === undefined || inputs.length === 0) return false;
      if (await originOccurrencePending(tx, conversation.id)) return false;
      let first = inputs[0];
      for (const id of inputs) if (first === undefined || id < first) first = id;
      return first !== undefined && admitted.includes(first);
    }, context);
  return {
    id: conversation.id,
    async watch(context) {
      const watch = await conversation.watch(context);
      return {
        start(listener) {
          watch.start(async (call) => {
            if (call.kind === "value") listener(projectSnapshot(call.value));
          });
        },
        async stop() {
          await watch.stop();
        },
      };
    },
    async submit(content, context) {
      await owner?.beforeInput?.(content, context);
      const draft = {
        type: "input" as const,
        content,
        whenBusy: followUpMode === "steer" && await ownerRun(context) ? "steer" as const : "followUp" as const,
      };
      const submission = owner !== undefined && typeof content === "string"
        ? await owner.harness.submission(await conversation.commit(async (tx) => {
            const id = await conversation.submit(tx, draft);
            claimTypedQuestionAnswer(await tx.doc(AskQuestionsDoc, conversation.id), owner.sessionKey, content, Date.now(), {
              ...(owner.skipQuestionClaim === undefined ? {} : { skip: owner.skipQuestionClaim }),
            });
            return id;
          }, context), context)
        : await conversation.submit(draft, context);
      if (submission === undefined) throw new Error("The admitted owner input could not be read");
      admitted.push(submission.id);
      if (admitted.length > TERMINAL_ADMITTED_SUBMISSIONS) admitted.shift();
      return {
        id: submission.id,
        wait: async (ctx) => projectSettlement(await submission.wait(ctx)),
        status: async (ctx) => ({ status: (await submission.status(ctx)).status }),
      };
    },
    async answer(entryId, context) {
      const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, entryId as EntryId), context);
      const message = entry?.model?.[0];
      if (message?.role !== "assistant") return { text: "" };
      return {
        text: assistantTextFromMessage(message),
        ...(message.stopReason === undefined ? {} : { stopReason: message.stopReason }),
      };
    },
    async status(context) {
      const reader = typeof owner?.harness.snapshot === "function"
        ? { snapshot: owner.harness.snapshot.bind(owner.harness) }
        : undefined;
      return projectConversationStatus(conversation, context, reader);
    },
    async entries(query, limit, cursor, context) {
      const page = await conversation.entries(query, limit, cursor, context);
      return projectEntryPage(conversation.id, page);
    },
    async compact(context) {
      return conversation.compact(undefined, context);
    },
    async abort(context) {
      await conversation.abort(context);
    },
    async reset(context) {
      await conversation.reset(undefined, context);
    },
  };
}

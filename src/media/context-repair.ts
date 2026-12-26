import type { Context } from "@earendil-works/chord";
import type { Message, TextContent } from "@earendil-works/pi-ai";
import {
  ConversationBusy,
  ConversationIdle,
  type ContextEdit,
  type Conversation,
  type SettledSubmissionRecord,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { journalEvent } from "../shared/diagnostics/observability.js";

export const CONTEXT_REPAIR_ENTRY_KIND = "nanobot.context-repair";

const MEDIA_REPAIRED_PLACEHOLDER =
  "[An image in this message was removed from model context after the model provider rejected it. " +
  "You have not seen this image; do not guess its contents or claim to have seen it. " +
  "Any stored original remains on disk.]";

const NON_MEDIA_ERROR_PATTERN =
  /insufficient_quota|quota|billing|credit balance|(?<![a-z0-9])(?:401|403|429)(?![a-z0-9])|unauthori[sz]ed|forbidden|rate.?limit|too many requests/i;

const MEDIA_REJECTION_PATTERNS: readonly RegExp[] = [
  /unsupported image format/i,
  /image decode error/i,
  /image format could not be determined/i,
  /image or video format is not supported/i,
  /could not process image/i,
  /invalid[_ ]image/i,
  /image_parse_error/i,
  /corrupt(?:ed)? image/i,
  /too many images/i,
  /image (?:size |dimensions? )?exceeds/i,
  /(?:input_image|image_url).*(?:invalid|unsupported|decode|corrupt|format|failed|exceeds|too large|cannot|could not)/i,
  /(?:invalid|unsupported|decode|corrupt|failed|cannot|could not).*(?:input_image|image_url)/i,
];

/**
 * Whether Durable's `model_error` detail indicates a provider rejected inline image/media
 * content in the active conversation context (never quota, auth, rate-limit, or generic errors).
 */
export function isMediaRejectionModelError(detail: unknown): boolean {
  if (typeof detail !== "string" || detail.trim() === "") return false;
  if (NON_MEDIA_ERROR_PATTERN.test(detail)) return false;
  return MEDIA_REJECTION_PATTERNS.some((pattern) => pattern.test(detail));
}

function isImageBlock(part: unknown): boolean {
  return part !== null && typeof part === "object" && !Array.isArray(part)
    && (part as { readonly type?: unknown }).type === "image";
}

function stripImagesFromMessages(messages: readonly Message[]): readonly Message[] | undefined {
  let changed = false;
  const next = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    let messageChanged = false;
    const parts = message.content.map((part) => {
      if (!isImageBlock(part)) return part;
      messageChanged = true;
      return { type: "text", text: MEDIA_REPAIRED_PLACEHOLDER } satisfies TextContent;
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content: parts } as Message;
  });
  return changed ? next : undefined;
}

export interface MediaRepairOptions {
  /** Called once the replay `continue` submission is admitted, so live watchers can track it. */
  readonly onContinueSubmission?: (submissionId: SubmissionId) => void;
}

/**
 * Reactive Durable recovery for a turn that failed with a provider media-rejection `model_error`.
 *
 * Appends a single non-destructive `nanobot.context-repair` write entry carrying `ContextEdit`s
 * that replace inline `image` blocks in the active model context with an explicit unavailable
 * notice, then replays once via `{ type: "continue" }` without duplicating the owner's message.
 * Deterministic request IDs derived from `settled.id` keep recovery idempotent and bounded to at
 * most one attempt per failed submission.
 */
export async function recoverMediaRejection(
  conversation: Conversation,
  settled: SettledSubmissionRecord,
  context: Context,
  options: MediaRepairOptions = {},
): Promise<SettledSubmissionRecord | undefined> {
  if (settled.status !== "unanswered" || settled.reason !== "model_error") return undefined;
  if (!isMediaRejectionModelError(settled.detail)) return undefined;

  try {
    const view = await conversation.context(context);
    const edits: ContextEdit[] = [];
    for (let index = 0; index < view.entries.length; index++) {
      const entry = view.entries[index]!;
      const contribution = view.contributions[index] ?? [];
      const stripped = stripImagesFromMessages(contribution);
      if (stripped !== undefined) {
        edits.push({ target: entry.id, action: "replace", messages: stripped });
      }
    }
    if (edits.length === 0) return undefined;

    const writeSubmission = await conversation.submit({
      type: "write",
      requestId: `nanobot:repair:media:write:${settled.id}`,
      entry: {
        kind: CONTEXT_REPAIR_ENTRY_KIND,
        data: { reason: "media_rejected", sourceSubmissionId: Number(settled.id), editedEntries: edits.length },
        edits,
      },
    }, context);
    const writeSettled = await writeSubmission.wait(context);
    if (writeSettled.status !== "done") {
      journalEvent("context_repair.write_failed", {
        conversationId: Number(conversation.id),
        editedEntries: edits.length,
        status: writeSettled.status,
      });
      return undefined;
    }

    let continueSubmission;
    try {
      continueSubmission = await conversation.submit({
        type: "continue",
        requestId: `nanobot:repair:media:continue:${settled.id}`,
      }, context);
    } catch (error) {
      if (error instanceof ConversationBusy || error instanceof ConversationIdle) {
        journalEvent("context_repair.continue_skipped", {
          conversationId: Number(conversation.id),
          editedEntries: edits.length,
          reason: error instanceof ConversationBusy ? "busy" : "idle",
        });
        return undefined;
      }
      throw error;
    }
    options.onContinueSubmission?.(continueSubmission.id);
    const continued = await continueSubmission.wait(context);
    journalEvent("context_repair.media_stripped", {
      conversationId: Number(conversation.id),
      editedEntries: edits.length,
      status: continued.status,
    });
    return continued;
  } catch (error) {
    if (context.abortSignal?.aborted) throw error;
    journalEvent("context_repair.failed", { conversationId: Number(conversation.id) });
    return undefined;
  }
}

/**
 * Attachment ingress of the Telegram adapter: one admitted message's originals are downloaded,
 * stored under the workspace and, for audio, transcribed locally before the model sees the input.
 *
 * A reopen resumes from the durable attachment record instead of re-downloading, and a stored
 * transcript or a cached transcription failure is never recomputed. Both are bounded, untrusted
 * content: a recognized transcript is ordinary user text and a permanent rejection keeps a fixed
 * model-facing note. Nothing here submits, sends or polls.
 */
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { journalTelemetry, observeOperation } from "../../shared/diagnostics/observability.js";
import {
  MEDIA_LIMITS,
  MediaRejected,
  createMediaStore,
  type MediaRejectionReason,
  type StoredMedia,
} from "../../media/attachments.js";
import { WorkGate } from "../../media/outbound.js";
import { prepareModelImage } from "../../media/model-images.js";
import {
  TRANSCRIPTION_FAILURE_TEXT,
  createTranscriber,
  type HexEngine,
  type TranscriptionBackend,
  type WhisperCliEngine,
} from "../../media/transcription.js";
import {
  TELEGRAM_FILE_ORIGIN,
  TELEGRAM_MEDIA_LIMITS,
  attachmentContextText,
  boundedFileBody,
  telegramFilePath,
  telegramFileUrl,
  type AttachmentSpeech,
  type TelegramPendingAttachment,
} from "./telegram-media.js";
import type { TelegramMediaIngress, TelegramPendingDelivery, TelegramSession } from "./telegram-session.js";
import { TelegramApiError } from "./telegram-transport.js";

export type TelegramMediaTranscriptionOptions = {
  readonly enabled?: boolean;
  readonly language?: string;
  readonly maxDurationSeconds?: number;
  /** Absent keeps the existing uv/faster-whisper helper. */
  readonly backend?: TranscriptionBackend;
  /** Required exactly when `backend` is `whisper-cli`. */
  readonly whisperCli?: WhisperCliEngine;
  /** Required exactly when `backend` is `hex`. */
  readonly hex?: HexEngine;
  /** Advanced: override the uv executable or the helper path (offline checks). */
  readonly uvPath?: string;
  readonly helperPath?: string;
  readonly timeoutMs?: number;
};

/**
 * Attachment ingress for this adapter. Originals live under the configured
 * workspace and stay readable through the ordinary coding-tool policy; nothing
 * is written to `dataDir` or an arbitrary external root.
 */
export type TelegramMediaOptions = {
  readonly workspace: string;
  /** Workspace-relative directory; default `media`. */
  readonly directory?: string;
  readonly transcription?: TelegramMediaTranscriptionOptions;
};

/** Recognized speech is bounded untrusted input, like any other message text. */
const MAX_TRANSCRIPT_CHARS = 8_000;

/** Permanent attachment refusals keep their meaning in the model-facing failure note. */
const MEDIA_REJECTION_TEXT: Record<MediaRejectionReason, string> = {
  "too-large": "the file exceeds the configured size limit",
  "unsafe-path": "the file locator was rejected as unsafe",
  "unsafe-directory": "the attachment directory is not a plain directory inside the workspace",
  empty: "the file was empty",
  unavailable: "Telegram did not provide the file",
};

export function createMediaIngress(options: TelegramMediaOptions | undefined): TelegramMediaIngress | undefined {
  if (options === undefined) return undefined;
  const store = createMediaStore({
    workspace: options.workspace,
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    maxFileBytes: TELEGRAM_MEDIA_LIMITS.maxFileBytes,
  });
  const transcriber = createTranscriber({ ...(options.transcription ?? {}) });
  return { store, transcriber };
}

function safeAnnouncedSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The prepared model content of one admitted record: its text plus every stored attachment. */
export type TelegramInputContent = string | (TextContent | ImageContent)[];

/** What one Telegram session may ask of attachment ingress. */
export interface TelegramAttachmentIngress {
  /** Store every admitted original, transcribe audio and render the model-facing content. */
  prepare(item: TelegramPendingDelivery, telemetry?: TelemetryContext): Promise<TelegramInputContent>;
}

export function createTelegramAttachments(session: TelegramSession): TelegramAttachmentIngress {
  const ingress = session.media;
  if (ingress === undefined) return { prepare: async (item) => item.text };
  const signal = session.signal;
  const mediaWork = new WorkGate(MEDIA_LIMITS.maxConcurrentWork);

  const attachmentRecord = (updateId: number, identity: string): TelegramPendingAttachment | undefined =>
    session.state().pending.find((entry) => entry.updateId === updateId)
      ?.attachments?.find((candidate) => candidate.identity === identity);

  const downloadAttachment = async (
    current: TelegramPendingAttachment,
    telemetry: TelemetryContext,
  ): Promise<StoredMedia> => {
    if (current.declaredBytes !== undefined && current.declaredBytes > ingress.store.maxFileBytes) {
      throw new MediaRejected("too-large");
    }
    // The same underlying file (Telegram's content-stable unique id) may arrive in a later
    // update: an already stored original is reused instead of downloading it again.
    const already = await ingress.store.existingFor(
      current.identity, current.kind, current.mimeType, current.originalName,
    );
    if (already !== undefined) {
      return {
        ...already,
        kind: current.kind,
        identity: current.identity,
        ...(current.mimeType === undefined ? {} : { mimeType: current.mimeType }),
        ...(current.originalName === undefined ? {} : { originalName: current.originalName }),
      };
    }
    let file;
    try {
      file = await observeOperation("gateway.telegram.file.lookup", {}, () => session.transport.call("getFile",
        (callSignal) => session.api.getFile(current.fileId, callSignal), { throttle: session.transport.poll }), telemetry);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      // A definitive request rejection (unknown id, expired file, Bot API size limit)
      // cannot improve on retry; anything else stays on the delivery retry path.
      if (error instanceof TelegramApiError && error.outcome === "rejected" && error.status < 500) {
        throw new MediaRejected("unavailable");
      }
      throw error;
    }
    if (!file) throw new Error("Telegram getFile returned no result");
    const path = telegramFilePath(file.file_path);
    if (path === undefined) throw new MediaRejected("unsafe-path");
    const announced = safeAnnouncedSize(file.file_size);
    if (announced !== undefined && announced > ingress.store.maxFileBytes) throw new MediaRejected("too-large");

    const url = telegramFileUrl(session.token, path);
    if (new URL(url).origin !== TELEGRAM_FILE_ORIGIN) throw new MediaRejected("unsafe-path");
    const timeout = AbortSignal.timeout(TELEGRAM_MEDIA_LIMITS.downloadTimeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    let response: Response;
    try {
      response = await observeOperation("gateway.telegram.file.headers", {},
        () => globalThis.fetch(url, { method: "GET", redirect: "error", signal: combined }), telemetry);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      // Preserve the cause for the value-free diagnostic formatter only; never print this URL/error raw.
      throw new Error("Telegram file download failed", { cause: error });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 400 && response.status < 500) throw new MediaRejected("unavailable");
      throw Object.assign(new Error("Telegram file download failed"), { status: response.status });
    }
    return observeOperation("gateway.telegram.file.store", {}, () => ingress.store.save({
      kind: current.kind,
      identity: current.identity,
      ...(current.mimeType === undefined ? {} : { mimeType: current.mimeType }),
      ...(current.originalName === undefined ? {} : { originalName: current.originalName }),
      ...(announced === undefined ? {} : { declaredBytes: announced }),
      body: boundedFileBody(response, ingress.store.maxFileBytes, combined),
      ...(signal === undefined ? {} : { signal }),
    }), telemetry);
  };

  const storeAttachment = async (
    item: TelegramPendingDelivery,
    admitted: TelegramPendingAttachment,
    telemetry: TelemetryContext,
  ): Promise<TelegramPendingAttachment> => {
    const current = attachmentRecord(item.updateId, admitted.identity) ?? admitted;
    if (current.status === "failed") return current;
    if (current.status === "stored") {
      // A stored original that is still present and regular is reused; one that was
      // removed is fetched again, because the admitted attachment is not lost.
      let present = false;
      if (current.relativePath !== undefined) {
        try {
          present = (await ingress.store.existing(current.relativePath)) !== undefined;
        } catch (error) {
          if (!(error instanceof MediaRejected)) throw error;
        }
      }
      if (present) return current;
    }
    try {
      const stored = await observeOperation("gateway.telegram.media", {},
        (span) => mediaWork.run(() => downloadAttachment(current, span), signal), telemetry);
      const next: TelegramPendingAttachment = {
        ...current,
        status: "stored",
        relativePath: stored.relativePath,
        bytes: stored.bytes,
      };
      await session.updatePending(item.updateId, (entry) => {
        const target = entry.attachments?.find((candidate) => candidate.identity === next.identity);
        if (target !== undefined) {
          target.status = next.status;
          target.relativePath = next.relativePath!;
          target.bytes = next.bytes!;
        }
      }, session.cleanupContext);
      return next;
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      if (!(error instanceof MediaRejected)) throw error;
      const next: TelegramPendingAttachment = {
        ...current,
        status: "failed",
        note: MEDIA_REJECTION_TEXT[error.reason],
      };
      await session.updatePending(item.updateId, (entry) => {
        const target = entry.attachments?.find((candidate) => candidate.identity === next.identity);
        if (target !== undefined) {
          target.status = "failed";
          target.note = next.note!;
        }
      }, session.cleanupContext);
      console.warn(`Telegram attachment ${next.kind} for update ${item.updateId} could not be stored: ${next.note}.`);
      return next;
    }
  };

  const transcribeAttachment = async (
    item: TelegramPendingDelivery,
    attachment: TelegramPendingAttachment,
  ): Promise<AttachmentSpeech> => {
    const fresh = session.state().pending.find((entry) => entry.updateId === item.updateId);
    if (fresh?.transcript !== undefined) return { transcript: fresh.transcript };
    // A failed attempt is cached too: a retried turn never re-runs local recognition.
    if (fresh?.transcriptionFailure !== undefined) return { failure: fresh.transcriptionFailure };
    if (!ingress.transcriber.enabled) return { disabled: true };
    if (attachment.relativePath === undefined) return { failure: "the stored file is missing" };
    const outcome = await mediaWork.run(
      async () => ingress.transcriber.transcribe(
        await ingress.store.absolute(attachment.relativePath!),
        { ...(signal === undefined ? {} : { signal }) },
      ),
      signal,
    );
    if (outcome.ok) {
      const transcript = outcome.text.slice(0, MAX_TRANSCRIPT_CHARS);
      await session.updatePending(item.updateId, (entry) => { entry.transcript = transcript; }, session.cleanupContext);
      return { transcript };
    }
    if (outcome.reason === "cancelled") throw signal?.reason ?? new Error("Telegram transcription cancelled");
    const failure = TRANSCRIPTION_FAILURE_TEXT[outcome.reason];
    await session.updatePending(item.updateId, (entry) => { entry.transcriptionFailure = failure; }, session.cleanupContext);
    return { failure };
  };

  return {
    async prepare(item, telemetry = journalTelemetry) {
      if (item.attachments === undefined || item.attachments.length === 0) return item.text;
      const images: ImageContent[] = [];
      const blocks: string[] = [];
      for (const admitted of item.attachments) {
        const stored = await storeAttachment(item, admitted, telemetry);
        let speech: AttachmentSpeech = {};
        if (stored.status === "stored" && stored.kind === "audio") {
          speech = await observeOperation("gateway.telegram.transcribe", {},
            () => transcribeAttachment(item, stored), telemetry);
        }
        let imageOmitted: string | undefined;
        if (stored.kind === "photo" && stored.status === "stored" && stored.relativePath !== undefined) {
          const bytes = await ingress.store.read(stored.relativePath);
          const prepared = await prepareModelImage(bytes, stored.mimeType ?? "image/jpeg", {
            ...(session.context.abortSignal === undefined ? {} : { signal: session.context.abortSignal }),
          });
          if (prepared.ok) {
            images.push(prepared.image);
          } else {
            imageOmitted = prepared.reason;
          }
        }
        blocks.push(attachmentContextText(
          imageOmitted === undefined ? stored : { ...stored, imageOmitted },
          speech,
        ));
      }
      const text = [item.text, ...blocks].filter((part) => part.trim() !== "").join("\n\n");
      if (images.length === 0) return text;
      const parts: (TextContent | ImageContent)[] = [];
      if (text !== "") parts.push({ type: "text", text });
      parts.push(...images);
      return parts;
    },
  };
}

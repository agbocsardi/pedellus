import { createHash } from "node:crypto";
import {
  GenerationTask,
  defineExtension,
  hook,
  type Extension,
} from "@earendil-works/pi-durable";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import { journalEvent } from "../shared/diagnostics/observability.js";
import {
  MAX_MODEL_IMAGE_BASE64_CHARS,
  MODEL_IMAGE_TYPES,
  normalizeImageMime,
  prepareModelImage,
  sniffImageMime,
  type PrepareModelImageOptions,
} from "./model-images.js";
import { imagePixelSize, withinPixelLimit } from "./read-images.js";

export const REQUEST_GUARD_EXTENSION_NAME = "nanobot-request-guard";

const CACHE_MAX_ENTRIES = 128;

type CachedDecision =
  | { readonly kind: "keep" }
  | { readonly kind: "image"; readonly image: ImageContent }
  | { readonly kind: "replace"; readonly text: string };

export interface RequestGuardOptions {
  /** Optional overrides passed to `prepareModelImage` (for tests or custom ffmpeg path). */
  readonly imageOptions?: Omit<PrepareModelImageOptions, "signal">;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isImageBlock(value: unknown): value is ImageContent {
  return isRecord(value) && value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string";
}

function replacementText(reason: string): string {
  return `[An image in the conversation transcript could not be sent to the model (${reason}). ` +
    "You have not seen this image; do not guess its contents or claim to have seen it.]";
}

function hasAnyImage(messages: readonly Message[]): boolean {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isImageBlock(part)) return true;
    }
  }
  return false;
}

function cacheKey(image: ImageContent): string {
  return createHash("sha256").update(image.mimeType).update("\0").update(image.data).digest("hex");
}

function quickPassThrough(image: ImageContent): boolean {
  const announced = normalizeImageMime(image.mimeType);
  if (announced === undefined || !MODEL_IMAGE_TYPES.has(announced)) return false;
  if (image.data.length === 0 || image.data.length > MAX_MODEL_IMAGE_BASE64_CHARS) return false;
  // Decode only the leading bytes (enough for PNG/JPEG/GIF/WebP/ISO-BMFF headers) to check magic.
  const headBytes = Buffer.from(image.data.slice(0, 512), "base64");
  if (headBytes.length === 0) return false;
  const sniffed = sniffImageMime(headBytes);
  if (sniffed !== undefined) {
    if (!MODEL_IMAGE_TYPES.has(sniffed) || sniffed !== announced) return false;
    const fullBytes = Buffer.from(image.data, "base64");
    const declared = imagePixelSize(fullBytes, sniffed);
    if (declared !== undefined && !withinPixelLimit(declared.width, declared.height)) {
      return false;
    }
  }
  return true;
}

function failClosedStripUnsupported(messages: readonly Message[]): readonly Message[] {
  let changed = false;
  const next = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    let messageChanged = false;
    const parts = message.content.map((part) => {
      if (!isImageBlock(part)) return part;
      const announced = normalizeImageMime(part.mimeType);
      if (announced !== undefined && MODEL_IMAGE_TYPES.has(announced)) return part;
      messageChanged = true;
      return { type: "text", text: replacementText(`unsupported image format (${part.mimeType})`) } satisfies TextContent;
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content: parts } as Message;
  });
  return changed ? next : messages;
}

/**
 * Non-authoritative generation hook that sanitizes inline image blocks on the model-bound copy
 * of every request before it leaves the harness.
 *
 * Stored transcript entries are never mutated; instead, unsupported formats (such as HEIC/HEIF
 * photos already committed in older history), mismatched MIME labels, or oversized images are
 * normalized/transcoded or replaced with an explicit unavailable notice so a bad image cannot
 * poison every subsequent turn of a conversation.
 */
export function createRequestGuardExtension(options: RequestGuardOptions = {}): Extension {
  const cache = new Map<string, CachedDecision>();

  const remember = (key: string, decision: CachedDecision): CachedDecision => {
    cache.delete(key);
    cache.set(key, decision);
    if (cache.size > CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return decision;
  };

  const guardImage = async (image: ImageContent, signal?: AbortSignal): Promise<ImageContent | TextContent> => {
    if (quickPassThrough(image)) return image;
    const key = cacheKey(image);
    const cached = cache.get(key);
    if (cached !== undefined) {
      // Refresh LRU position.
      cache.delete(key);
      cache.set(key, cached);
      if (cached.kind === "keep") return image;
      if (cached.kind === "image") return cached.image;
      return { type: "text", text: cached.text };
    }
    const bytes = Buffer.from(image.data, "base64");
    const prepared = await prepareModelImage(bytes, image.mimeType, {
      ...options.imageOptions,
      ...(signal === undefined ? {} : { signal }),
    });
    if (prepared.ok) {
      if (!prepared.transformed && prepared.image.mimeType === image.mimeType && prepared.image.data === image.data) {
        remember(key, { kind: "keep" });
        return image;
      }
      journalEvent("request_guard.image_normalized", {
        from: normalizeImageMime(image.mimeType) ?? "unknown",
        to: prepared.image.mimeType,
      });
      remember(key, { kind: "image", image: prepared.image });
      return prepared.image;
    }
    journalEvent("request_guard.image_replaced", { reason: prepared.reason });
    const text = replacementText(prepared.reason);
    remember(key, { kind: "replace", text });
    return { type: "text", text };
  };

  return defineExtension({
    name: REQUEST_GUARD_EXTENSION_NAME,
    hooks: [hook(GenerationTask, {
      async beforeRequest(request, _api, context) {
        if (!hasAnyImage(request.messages)) return undefined;
        try {
          let changed = false;
          const next: Message[] = [];
          for (const message of request.messages) {
            if (!Array.isArray(message.content)) {
              next.push(message);
              continue;
            }
            let messageChanged = false;
            const parts: unknown[] = [];
            for (const part of message.content) {
              if (!isImageBlock(part)) {
                parts.push(part);
                continue;
              }
              const guarded = await guardImage(part, context.abortSignal);
              if (guarded !== part) messageChanged = true;
              parts.push(guarded);
            }
            if (messageChanged) {
              changed = true;
              next.push({ ...message, content: parts } as Message);
            } else {
              next.push(message);
            }
          }
          return changed ? { messages: next } : undefined;
        } catch (error) {
          if (context.abortSignal?.aborted) throw error;
          const stripped = failClosedStripUnsupported(request.messages);
          return stripped === request.messages ? undefined : { messages: stripped };
        }
      },
    })],
  });
}

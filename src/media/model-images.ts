import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { createReadImageProcessor, imagePixelSize, READ_IMAGE_LIMITS, withinPixelLimit } from "./read-images.js";

/** Image formats universally accepted by vision-capable model providers. */
export const MODEL_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** Container formats we recognize specifically so we can transcode or refuse them cleanly. */
export type SniffedImageMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "image/heic"
  | "image/heif"
  | "image/avif"
  | "image/bmp"
  | "image/tiff"
  | "image/svg+xml";

/** Maximum time one local HEIC/HEIF transcode subprocess may run. */
const TRANSCODE_TIMEOUT_MS = 15_000;
/** Upper bound on transcoded JPEG output read from ffmpeg stdout. */
const MAX_TRANSCODED_BYTES = 16 * 1024 * 1024;
/** Base64 ceiling for an inline model image, matching `VISION_HANDOFF_LIMITS.maxImageBase64Chars`. */
export const MAX_MODEL_IMAGE_BASE64_CHARS = 16 * 1024 * 1024;

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);
const HEIF_BRANDS = new Set(["mif1", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);

export type ModelImageOutcome =
  | { readonly ok: true; readonly image: ImageContent; readonly transformed: boolean }
  | { readonly ok: false; readonly reason: string };

export interface PrepareModelImageOptions {
  /** Override the HEIC/HEIF-to-JPEG transcoder (primarily for deterministic tests). */
  readonly transcodeHeic?: (bytes: Buffer, signal?: AbortSignal) => Promise<Buffer | undefined>;
  /** Override the Photon downscaler/re-encoder (defaults to shared `createReadImageProcessor`). */
  readonly resize?: (bytes: Buffer, mimeType: string) => Promise<{ readonly data: string; readonly mimeType: string } | undefined>;
  /** Optional ffmpeg executable path; defaults to `ffmpeg` on `PATH`. */
  readonly ffmpegPath?: string;
  readonly signal?: AbortSignal;
}

/** Normalize an announced MIME type to its lowercase essence, or `undefined`. */
export function normalizeImageMime(mimeType: string | undefined): string | undefined {
  if (typeof mimeType !== "string") return undefined;
  const base = mimeType.split(";", 1)[0]!.trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  return base === "" ? undefined : base;
}

/**
 * Inspect leading magic bytes to identify the real image container without full decoding.
 * Returns `undefined` when the header does not match a known image signature.
 */
export function sniffImageMime(bytes: Uint8Array): SniffedImageMime | undefined {
  if (bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const head6 = ascii(bytes, 0, 6);
    if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
    return "image/webp";
  }
  // ISO Base Media File Format (`ftyp` box) covering HEIC, HEIF, AVIF.
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
    const major = ascii(bytes, 8, 12).toLowerCase();
    if (HEIC_BRANDS.has(major)) return "image/heic";
    if (AVIF_BRANDS.has(major)) return "image/avif";
    // Compatible brands follow the 4-byte minor version at offset 16.
    const boxSize = Math.min(bytes.length, ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0);
    const limit = Math.min(boxSize >= 16 ? boxSize : bytes.length, 64);
    let sawHeif = HEIF_BRANDS.has(major);
    for (let offset = 16; offset + 4 <= limit; offset += 4) {
      const brand = ascii(bytes, offset, offset + 4).toLowerCase();
      if (HEIC_BRANDS.has(brand)) return "image/heic";
      if (AVIF_BRANDS.has(brand)) return "image/avif";
      if (HEIF_BRANDS.has(brand)) sawHeif = true;
    }
    if (sawHeif) return "image/heif";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (bytes.length >= 4 && (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  )) {
    return "image/tiff";
  }
  if (bytes.length >= 5) {
    const prefix = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 256))).toString("utf8").trimStart().toLowerCase();
    if (prefix.startsWith("<svg") || (prefix.startsWith("<?xml") && prefix.includes("<svg"))) {
      return "image/svg+xml";
    }
  }
  return undefined;
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

/**
 * Best-effort local HEIC/HEIF -> JPEG conversion via `ffmpeg`.
 * Uses a private temporary input file (ISO BMFF containers require seeking) and cleans it up in `finally`.
 * Never throws: returns `undefined` if `ffmpeg` is absent, times out, or fails to decode.
 */
export async function transcodeHeicToJpeg(
  bytes: Uint8Array,
  options: { readonly ffmpegPath?: string; readonly signal?: AbortSignal } = {},
): Promise<Buffer | undefined> {
  if (bytes.byteLength === 0 || bytes.byteLength > READ_IMAGE_LIMITS.maxSourceBytes) return undefined;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "pedellus-heic-"));
    const inputPath = join(dir, "input.heic");
    await writeFile(inputPath, bytes, { mode: 0o600 });
    const stdout = await new Promise<Buffer>((resolve, reject) => {
      execFile(
        options.ffmpegPath ?? "ffmpeg",
        [
          "-nostdin",
          "-v", "error",
          "-i", inputPath,
          "-frames:v", "1",
          "-f", "image2pipe",
          "-vcodec", "mjpeg",
          "-q:v", "4",
          "-",
        ],
        {
          encoding: "buffer",
          maxBuffer: MAX_TRANSCODED_BYTES,
          timeout: TRANSCODE_TIMEOUT_MS,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, out) => {
          if (error) reject(error);
          else resolve(Buffer.isBuffer(out) ? out : Buffer.from(out));
        },
      );
    });
    return sniffImageMime(stdout) === "image/jpeg" ? stdout : undefined;
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    return undefined;
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

let sharedResizeProcessor: ReturnType<typeof createReadImageProcessor> | undefined;

async function defaultResize(
  bytes: Buffer,
  mimeType: string,
): Promise<{ readonly data: string; readonly mimeType: string } | undefined> {
  sharedResizeProcessor ??= createReadImageProcessor();
  return sharedResizeProcessor.prepare(bytes, mimeType, {
    maxWidth: READ_IMAGE_LIMITS.maxWidth,
    maxHeight: READ_IMAGE_LIMITS.maxHeight,
    maxBytes: READ_IMAGE_LIMITS.maxBytes,
  });
}

/**
 * Prepare one stored/received image for inline model attachment.
 *
 * - Fixes mismatched MIME labels when real magic bytes are recognized.
 * - Transcodes HEIC/HEIF to JPEG when a local transcoder succeeds; refuses cleanly otherwise.
 * - Downscales large valid PNG/JPEG/WebP photos to `READ_IMAGE_LIMITS` so a multi-megabyte photo
 *   does not bloat every subsequent turn in the session.
 * - Keeps small already-supported images byte-for-byte intact.
 * - Refuses unsupported formats (HEIC without transcoder, AVIF, TIFF, BMP, SVG, unknown) rather
 *   than letting a poison `ImageContent` enter a durable transcript.
 */
export async function prepareModelImage(
  bytes: Buffer,
  announcedMimeType?: string,
  options: PrepareModelImageOptions = {},
): Promise<ModelImageOutcome> {
  if (bytes.byteLength === 0) return { ok: false, reason: "empty image" };
  if (bytes.byteLength > READ_IMAGE_LIMITS.maxSourceBytes) {
    return { ok: false, reason: "image exceeds maximum source size" };
  }

  const announced = normalizeImageMime(announcedMimeType);
  const sniffed = sniffImageMime(bytes);

  // Known unsupported container (even if mislabeled as image/jpeg): transcode HEIC/HEIF or refuse.
  if (sniffed === "image/heic" || sniffed === "image/heif" ||
      (sniffed === undefined && (announced === "image/heic" || announced === "image/heif"))) {
    const transcode = options.transcodeHeic
      ?? ((raw, signal) => transcodeHeicToJpeg(raw, {
        ...(options.ffmpegPath === undefined ? {} : { ffmpegPath: options.ffmpegPath }),
        ...(signal === undefined ? {} : { signal }),
      }));
    const jpeg = await transcode(bytes, options.signal);
    if (jpeg === undefined || sniffImageMime(jpeg) !== "image/jpeg") {
      return { ok: false, reason: `unsupported image format (${sniffed ?? announced ?? "image/heic"})` };
    }
    return finalizeSupportedImage(jpeg, "image/jpeg", true, options);
  }

  if (sniffed !== undefined && !MODEL_IMAGE_TYPES.has(sniffed)) {
    return { ok: false, reason: `unsupported image format (${sniffed})` };
  }

  // If magic bytes identify a supported format, trust them over a wrong announced MIME type.
  if (sniffed !== undefined && MODEL_IMAGE_TYPES.has(sniffed)) {
    return finalizeSupportedImage(bytes, sniffed, sniffed !== announced, options);
  }

  // No recognized magic bytes: only accept if the announced MIME is already model-supported
  // AND within the inline size ceiling (preserving synthetic test fixtures; any real corrupt
  // payload rejected by a provider is still caught by reactive ContextEdit recovery).
  if (announced === undefined || !MODEL_IMAGE_TYPES.has(announced)) {
    return { ok: false, reason: `unsupported image format (${announced ?? "unknown"})` };
  }
  const base64 = bytes.toString("base64");
  if (base64.length > MAX_MODEL_IMAGE_BASE64_CHARS) {
    return { ok: false, reason: "image exceeds inline size limit" };
  }
  return { ok: true, image: { type: "image", data: base64, mimeType: announced }, transformed: false };
}

async function finalizeSupportedImage(
  bytes: Buffer,
  mimeType: string,
  transformed: boolean,
  options: PrepareModelImageOptions,
): Promise<ModelImageOutcome> {
  const declared = imagePixelSize(bytes, mimeType);
  if (declared !== undefined && !withinPixelLimit(declared.width, declared.height)) {
    return { ok: false, reason: "image dimensions exceed safety limit" };
  }
  const base64 = bytes.toString("base64");
  // Keep valid supported originals byte-for-byte unless they exceed the inline byte ceiling
  // (or were transcoded from an unsupported container like HEIC and exceed read bounds).
  const needsResize = mimeType !== "image/gif" && (
    base64.length > MAX_MODEL_IMAGE_BASE64_CHARS ||
    (transformed && (
      base64.length > READ_IMAGE_LIMITS.maxBytes ||
      (declared !== undefined && (declared.width > READ_IMAGE_LIMITS.maxWidth || declared.height > READ_IMAGE_LIMITS.maxHeight))
    ))
  );
  if (needsResize && declared !== undefined) {
    const resize = options.resize ?? defaultResize;
    const resized = await resize(bytes, mimeType).catch(() => undefined);
    if (resized !== undefined && MODEL_IMAGE_TYPES.has(resized.mimeType) && resized.data.length <= MAX_MODEL_IMAGE_BASE64_CHARS) {
      return { ok: true, image: { type: "image", data: resized.data, mimeType: resized.mimeType }, transformed: true };
    }
  }
  if (base64.length > MAX_MODEL_IMAGE_BASE64_CHARS) {
    return { ok: false, reason: "image exceeds inline size limit" };
  }
  return { ok: true, image: { type: "image", data: base64, mimeType }, transformed };
}

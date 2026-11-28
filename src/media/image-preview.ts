import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { imagePixelSize, READ_IMAGE_LIMITS, withinPixelLimit } from "./read-images.js";

/**
 * Display previews of stored images: a smaller copy a chat shows inline (and a viewer shows while
 * the original loads). The original is never modified; the preview is a separate derived file.
 */
export const IMAGE_PREVIEW_LIMITS = Object.freeze({
  /** Longest edge in pixels: sharp at a phone's full width, a fraction of a photo's bytes. */
  maxEdge: 1280,
  /** Base64 budget of an opaque preview: PNG when it fits (flat plots, text), else JPEG. */
  opaqueBytes: 400 * 1024,
  /** A preview with transparency stays PNG (JPEG drops alpha), so it is only scaled down. */
  transparentBytes: 8 * 1024 * 1024,
  /** The worker exits after this long without work, freeing Photon's WebAssembly memory. */
  idleMs: 30_000,
});

/** Formats Photon decodes; a GIF is left alone, since a preview would freeze its animation. */
const PREVIEW_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);

export type ImagePreview = {
  /** Upright pixel size of what the preview shows. */
  readonly width: number;
  readonly height: number;
  /** The preview bytes; absent when the original already is its own preview. */
  readonly file?: { readonly bytes: Buffer; readonly mimeType: "image/jpeg" | "image/png" };
};

export type ImagePreviewer = {
  /** A preview of one image, or `undefined` when it cannot or need not be made. Never throws. */
  preview(bytes: Buffer, mimeType: string): Promise<ImagePreview | undefined>;
};

/**
 * Plain JavaScript evaluated in the worker: the gateway may run from TypeScript source, whose
 * loader a worker does not inherit. Photon is initialised once and shared with Durable's processor,
 * which orients (EXIF), scales and encodes; this only decides whether transparency must survive.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { readFileSync } = require("node:fs");
const ready = (async () => {
  const wasm = readFileSync(workerData.wasm);
  const photon = await import(workerData.photon);
  photon.initSync({ module: wasm });
  const { createPhotonImages } = await import(workerData.images);
  return { photon, images: createPhotonImages(wasm) };
})();
function opaque(photon, bytes) {
  const image = photon.PhotonImage.new_from_byteslice(bytes);
  try {
    const raw = image.get_raw_pixels();
    for (let i = 3; i < raw.length; i += 4) if (raw[i] !== 255) return false;
    return true;
  } finally {
    image.free();
  }
}
parentPort.on("message", async ({ id, bytes, mimeType, limits }) => {
  let result = null;
  try {
    const { photon, images } = await ready;
    const solid = mimeType === "image/jpeg" || opaque(photon, bytes);
    result = (await images.prepare(bytes, mimeType, {
      maxWidth: limits.maxEdge, maxHeight: limits.maxEdge,
      maxBytes: solid ? limits.opaqueBytes : limits.transparentBytes,
    })) ?? null;
  } catch {
    result = null;
  }
  parentPort.postMessage({ id, result });
});
`;

type Prepared = { readonly data: string; readonly mimeType: string } | null;

/**
 * Previews made off the event loop in one lazily started worker thread. A worker that fails or
 * exits answers its pending requests with no preview, and the next request starts a new one.
 */
export function createImagePreviewer(): ImagePreviewer {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let nextId = 0;
  const pending = new Map<number, (result: Prepared) => void>();

  const settleAll = (): void => {
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
  };

  const start = (): Worker => {
    const require = createRequire(import.meta.url);
    const images = require.resolve("@earendil-works/pi-durable/images");
    // Resolved from Durable's own location, so both share one Photon module instance.
    const photon = createRequire(images);
    const started = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        images: pathToFileURL(images).href,
        photon: pathToFileURL(photon.resolve("@silvia-odwyer/photon/photon_rs.js")).href,
        wasm: photon.resolve("@silvia-odwyer/photon/photon_rs_bg.wasm"),
      },
    });
    started.unref();
    started.on("message", ({ id, result }: { id: number; result: Prepared }) => {
      pending.get(id)?.(result);
      pending.delete(id);
      if (pending.size === 0) {
        clearTimeout(idle);
        idle = setTimeout(() => void started.terminate(), IMAGE_PREVIEW_LIMITS.idleMs);
        idle.unref();
      }
    });
    const gone = (): void => {
      if (worker === started) worker = undefined;
      settleAll();
    };
    started.on("error", gone);
    started.on("exit", gone);
    return started;
  };

  const prepare = (bytes: Buffer, mimeType: string): Promise<Prepared> => new Promise((resolve) => {
    clearTimeout(idle);
    try {
      worker ??= start();
    } catch {
      resolve(null);
      return;
    }
    const id = nextId++;
    pending.set(id, resolve);
    worker.postMessage({ id, bytes: new Uint8Array(bytes), mimeType, limits: IMAGE_PREVIEW_LIMITS });
  });

  return {
    async preview(bytes, mimeType) {
      if (!PREVIEW_TYPES.has(mimeType) || bytes.byteLength === 0 ||
          bytes.byteLength > READ_IMAGE_LIMITS.maxSourceBytes) return undefined;
      // Bound decode work before Photon sees the bytes, exactly as the model-facing reader does.
      const declared = imagePixelSize(bytes, mimeType);
      if (declared === undefined || !withinPixelLimit(declared.width, declared.height)) return undefined;
      const prepared = await prepare(bytes, mimeType);
      if (prepared === null || (prepared.mimeType !== "image/jpeg" && prepared.mimeType !== "image/png")) {
        return undefined;
      }
      const out = Buffer.from(prepared.data, "base64");
      const size = imagePixelSize(out, prepared.mimeType);
      if (size === undefined) return undefined;
      if (prepared.mimeType === mimeType && out.equals(bytes)) return { width: size.width, height: size.height };
      return { width: size.width, height: size.height, file: { bytes: out, mimeType: prepared.mimeType } };
    },
  };
}

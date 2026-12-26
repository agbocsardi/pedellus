import { LIMITS, type UploadError } from "../protocol";

/** Protocol v2, Files: `kind` comes from the announced type only, never the bytes. */
export function attachmentKind(type: string): "image" | "audio" | "file" {
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  return "file";
}

/** Same-origin file download; the cookie travels with it. */
export function fileUrl(id: string): string {
  return `/v1/files/${encodeURIComponent(id)}`;
}

/** An image's smaller display copy (protocol v2, Files); the original when it has none. */
export function previewUrl(id: string): string {
  return `/v1/files/${encodeURIComponent(id)}?view=preview`;
}

/**
 * The sandboxed-artifact view of a file (protocol v2, Agent files and artifacts).
 * Only this URL is ever rendered inside a frame; without it the file downloads.
 */
export function artifactUrl(id: string): string {
  return `/v1/files/${encodeURIComponent(id)}?view=artifact`;
}

/**
 * An iOS home-screen app has no back button, so following a file link strands it on the
 * file until it is killed. There a file goes to the share sheet (Save to Files, …) instead.
 */
export function linksStrand(): boolean {
  return (navigator as { standalone?: boolean }).standalone === true;
}

/** Files fetched for a share that lost its tap's activation, kept for the next tap. */
const fetched = new Map<string, File>();

/**
 * Open the share sheet for one stored file. `again` means the fetch outlasted the tap's
 * user activation: the file is kept, and the next tap shares it at once.
 */
export async function shareFile(file: { id: string; name: string; type: string }): Promise<"done" | "again" | "failed"> {
  let ready = fetched.get(file.id);
  if (!ready) {
    const res = await fetch(fileUrl(file.id)).catch(() => undefined);
    if (!res?.ok) return "failed";
    ready = new File([await res.blob()], file.name, { type: file.type });
  }
  if (!navigator.canShare?.({ files: [ready] })) return "failed";
  try {
    await navigator.share({ files: [ready] });
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError") {
      fetched.set(file.id, ready);
      return "again";
    }
    if (!(error instanceof DOMException && error.name === "AbortError")) return "failed";
  }
  fetched.delete(file.id);
  return "done";
}

const SIZE_UNITS = ["B", "KB", "MB", "GB"] as const;

export function formatBytes(size: number): string {
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const rounded = unit === 0 || value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${SIZE_UNITS[unit]}`;
}

export type UploadOutcome =
  | { ok: true; id: string }
  | { ok: false; error: UploadError | "network" | "http"; retry: boolean };

/**
 * POST one file's raw bytes to `/v1/upload` (protocol v2, Files). The body is
 * the blob itself, the cookie authenticates, and `X-Filename` is the original
 * name percent-encoded as UTF-8. Failures carry whether trying again is honest.
 */
export async function uploadFile(blob: Blob, name: string, type: string): Promise<UploadOutcome> {
  const headers: Record<string, string> = {
    "Content-Type": type || "application/octet-stream",
    "X-Filename": encodeURIComponent(name),
  };
  let res: Response;
  try {
    res = await fetch("/v1/upload", { method: "POST", credentials: "same-origin", headers, body: blob });
  } catch {
    return { ok: false, error: "network", retry: true };
  }
  const body = (await res.json().catch(() => undefined)) as { id?: unknown; error?: unknown } | undefined;
  if (res.status === 201 && typeof body?.id === "string" && LIMITS.uploadIdPattern.test(body.id)) {
    return { ok: true, id: body.id };
  }
  const error = body?.error;
  switch (error) {
    case "rate_limited":
      return { ok: false, error, retry: true };
    case "bad_request":
    case "unsupported":
    case "unauthorized":
    case "too_large":
      return { ok: false, error, retry: false };
  }
  // A 5xx or an unexpected body is worth one more try; the bytes are still local.
  return { ok: false, error: "http", retry: true };
}

/** What the caller does next with one file: use its id, try again later, or give up with a note. */
export type UploadStep =
  | { kind: "done"; id: string }
  | { kind: "retry"; rateLimited: boolean; delayMs: number }
  | { kind: "failed"; note: string };

const inflight = new Map<string, Promise<UploadOutcome>>();
/**
 * Accepted upload ids by local file id, not yet frozen onto a queued send. An eager upload that
 * finishes after Send was tapped (but before the outbox entry was saved) lands here, and the
 * outbox's pass picks it up instead of POSTing the bytes again. Bounded; ids are dropped once
 * consumed (`forgetUpload`), because an admitted send uses each one up.
 */
const accepted = new Map<string, string>();
const MAX_ACCEPTED = 100;

/** File ids owned by a queued send; their accepted ids are the send's, not the composer's. */
const owned = new Set<string>();
/** Safety bound only: sends release their ids as they consume them, and discarded rows leak at most this much. */
const MAX_OWNED = 200;

/**
 * The listed files belong to a queued send from now on (their picks may still be on screen until
 * the outbox entry is saved). From here only the outbox pass may consume their accepted ids, so
 * a remove tapped mid-handoff can never discard an accepted upload and force a second POST of
 * the same bytes.
 */
export function ownUploads(ids: readonly string[]): void {
  for (const id of ids) {
    owned.add(id);
    if (owned.size > MAX_OWNED) owned.delete(owned.values().next().value!);
  }
}

/** Undo `ownUploads`: the id is consumed (frozen onto an entry) or the send never queued. */
export function releaseUpload(fileId: string): void {
  owned.delete(fileId);
  accepted.delete(fileId);
}

/**
 * The one upload path for a local file, whether it was picked in the composer or is waiting in
 * the outbox. `fileId` is the local id the file keeps from pick to outbox, so a send queued while
 * its file is uploading (or just after) reuses that request's result instead of uploading again.
 */
export async function uploadLocal(fileId: string, blob: Blob, name: string, type: string): Promise<UploadStep> {
  const done = accepted.get(fileId);
  if (done !== undefined) return { kind: "done", id: done };
  let pending = inflight.get(fileId);
  if (!pending) {
    pending = uploadFile(blob, name, type).then((outcome) => {
      if (outcome.ok) {
        accepted.set(fileId, outcome.id);
        if (accepted.size > MAX_ACCEPTED) accepted.delete(accepted.keys().next().value!);
      }
      return outcome;
    }).finally(() => inflight.delete(fileId));
    inflight.set(fileId, pending);
  }
  const outcome = await pending;
  if (outcome.ok) return { kind: "done", id: outcome.id };
  if (outcome.retry) {
    const rateLimited = outcome.error === "rate_limited";
    return { kind: "retry", rateLimited, delayMs: rateLimited ? 10_000 : 20_000 };
  }
  return { kind: "failed", note: uploadErrorText(outcome.error, name) };
}

/** The file's upload id is now owned by a queued send (or the file was dropped): never reuse it. */
export function forgetUpload(fileId: string): void {
  // A queued send keeps its claim through the composer-to-outbox handoff; only the outbox pass
  // (via `releaseUpload`, once the id is frozen onto the entry) may consume it.
  if (owned.has(fileId)) return;
  accepted.delete(fileId);
}

/** One owner-facing line for a failed upload; never echoes gateway internals. */
export function uploadErrorText(error: string, name: string): string {
  switch (error) {
    case "too_large":
      return `${name} is too large for this gateway.`;
    case "rate_limited":
      return `Too many uploads right now. ${name} was not uploaded.`;
    case "unauthorized":
      return "Pairing is no longer valid. Pair this device again.";
    case "unsupported":
      return "This gateway does not accept files.";
    case "bad_request":
      return `The gateway rejected ${name}.`;
    default:
      return `Could not upload ${name}. It will retry when the connection is back.`;
  }
}

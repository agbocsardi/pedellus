/** Same bound and shape as the gateway's `looksLikeOAuthCallback` and iOS `callbackShaped`. */
export const OAUTH_CALLBACK_MAX_CHARS = 8_192;

/**
 * Whether a line is a pasted OAuth callback rather than ordinary chat input.
 *
 * Mirrors the gateway's rule (`src/integrations/mcp/surface.ts`): an absolute http(s) URL carrying both
 * `state` and `code`/`error`, no whitespace, a non-empty host, and at most 8 192 UTF-16 units.
 * Such text is consumed by the MCP login lifecycle before admission and must never reach a
 * durable outbox row, cached file or draft store.
 */
export function looksLikeOAuthCallback(text: string): boolean {
  if (text.length === 0 || text.length > OAUTH_CALLBACK_MAX_CHARS) return false;
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed)) return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (!url.host) return false;
  if (url.searchParams.get("state") === null) return false;
  return url.searchParams.has("code") || url.searchParams.has("error");
}

export const CALLBACK_FILES_NOTICE = "A pasted sign-in callback cannot be sent with files.";
export const CALLBACK_NOT_SENT_NOTICE = "The callback was not sent. Paste it again when the connection is back.";
export const CALLBACK_UNKNOWN_NOTICE = "The callback's outcome is unknown. Check this thread before pasting it again.";

export type CallbackSendOutcome = "ok" | "failed" | "notSent" | "unknown";

/** What the composer does with a callback-shaped draft submission. */
export type CallbackDraftAction = { kind: "send" } | { kind: "refuse"; notice: string };

export function callbackDraftAction(text: string, hasFiles: boolean): CallbackDraftAction | undefined {
  if (!looksLikeOAuthCallback(text)) return undefined;
  return hasFiles ? { kind: "refuse", notice: CALLBACK_FILES_NOTICE } : { kind: "send" };
}

/** Native `sendLiveCallback`: clear on ok/failed/unknown; keep the text only when nothing was written. */
export function callbackSendResult(outcome: CallbackSendOutcome): { clear: boolean; notice?: string } {
  switch (outcome) {
    case "notSent": return { clear: false, notice: CALLBACK_NOT_SENT_NOTICE };
    case "unknown": return { clear: true, notice: CALLBACK_UNKNOWN_NOTICE };
    default: return { clear: true };
  }
}

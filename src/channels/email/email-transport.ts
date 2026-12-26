import type { EmailImapConfig, EmailSmtpConfig } from "../../types/config.js";
/**
 * SMTP/IMAP transport wrappers over `nodemailer` and `imapflow`, behind injectable interfaces.
 *
 * Safety invariants:
 * - Mandatory TLS on both SMTP (`secure: true` or `requireTLS: true`) and IMAP (`secure: true`);
 *   no opportunistic plaintext fallback.
 * - IMAP preflight fetches envelope, size and minimal headers only (never the body).
 * - IMAP source fetches raw RFC 822 with `BODY.PEEK[]` (never marks `\Seen` before admission).
 * - Never issues unconditional `EXPUNGE`.
 * - SMTP outcome distinguishes provably pre-DATA refusals (`failed`) from ambiguous mid-send
 *   disconnects/timeouts (`unknown`; never blindly retried).
 */
import { ImapFlow } from "imapflow";
import { createTransport, type Transporter } from "nodemailer";


export interface EmailMailboxState {
  readonly uidValidity: string;
  readonly highestUid: number;
}

export interface EmailPreflight {
  readonly envelopeFrom: readonly string[];
  readonly subject?: string;
  readonly messageId?: string;
  readonly size?: number;
  readonly headers: Readonly<Record<string, readonly string[]>>;
}

export interface EmailImapClient {
  readonly supportsMove: boolean;
  selectMailbox(mailbox: string): Promise<EmailMailboxState>;
  unseenUids(afterUid: number): Promise<readonly number[]>;
  preflight(uid: number): Promise<EmailPreflight | undefined>;
  /** Raw RFC 822 bytes fetched via `BODY.PEEK[]` (does not set `\Seen`). */
  source(uid: number): Promise<Buffer | undefined>;
  markSeen(uid: number): Promise<void>;
  copy(uid: number, mailbox: string): Promise<void>;
  move(uid: number, mailbox: string): Promise<void>;
  markDeleted(uid: number): Promise<void>;
  close(): Promise<void>;
}

export type EmailImapConnector = (
  config: EmailImapConfig,
  password: string,
  signal?: AbortSignal,
) => Promise<EmailImapClient>;

export interface EmailOutboundMail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

export type EmailSendOutcome =
  | { readonly status: "delivered" }
  | { readonly status: "rejected"; readonly rejectedCount: number; readonly responseCode?: number }
  | { readonly status: "failed"; readonly responseCode?: number }
  | { readonly status: "unknown" };

export interface EmailSender {
  send(mail: EmailOutboundMail): Promise<EmailSendOutcome>;
  close(): Promise<void>;
}

export type EmailSenderFactory = (config: EmailSmtpConfig, password: string) => EmailSender;

export interface EmailTransportFactory {
  readonly connectImap?: EmailImapConnector;
  readonly createSender?: EmailSenderFactory;
}

/** Fixed, sanitized transport error (never includes credentials, headers, or mail bodies). */
export class EmailTransportError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "EmailTransportError";
  }
}

const PREFLIGHT_HEADERS = [
  "from",
  "subject",
  "message-id",
  "auto-submitted",
  "precedence",
  "dkim-signature",
] as const;

const PRE_DATA_ERROR_CODES = new Set([
  "EAUTH",
  "ETLS",
  "EREQUIRETLS",
]);

/** Real Nodemailer pre-DATA `err.command` prefixes (`MAIL FROM`, `RCPT TO`, `AUTH LOGIN`, etc.). */
const PRE_DATA_COMMAND_PREFIXES = ["CONN", "EHLO", "HELO", "STARTTLS", "AUTH", "MAIL", "RCPT"] as const;

function isPreDataCommand(command: string): boolean {
  return PRE_DATA_COMMAND_PREFIXES.some((prefix) => command === prefix || command.startsWith(`${prefix} `));
}

/** Unfold raw header bytes into lowercase names mapped to ordered values. */
export function parsePreflightHeaders(raw: Buffer | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (raw === undefined || raw.length === 0) return out;
  const lines = raw.toString("latin1").replace(/\r\n/g, "\n").split("\n");
  const unfolded: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += ` ${line.trim()}`;
    } else if (line !== "") {
      unfolded.push(line);
    }
  }
  for (const entry of unfolded) {
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const name = entry.slice(0, colon).trim().toLowerCase();
    const value = entry.slice(colon + 1).trim();
    if (!Object.hasOwn(out, name)) out[name] = [];
    out[name]!.push(value);
  }
  return out;
}

/**
 * Classify a nodemailer send error honestly:
 * - Pre-DATA auth/TLS errors (`EAUTH`, `ETLS`, `EREQUIRETLS`) or an explicit numeric 4xx/5xx SMTP
 *   response on a pre-DATA command (`EHLO`, `HELO`, `STARTTLS`, `AUTH *`, `MAIL FROM`, `RCPT TO`,
 *   or `EENVELOPE`) return `"failed"`.
 * - An explicit 4xx/5xx SMTP rejection on `DATA` / `EMESSAGE` also returns `"failed"` (the server
 *   definitively rejected the message).
 * - Every connection/socket/timeout/stream failure without an explicit server rejection returns
 *   `"unknown"` (never blindly retried).
 */
export function classifySmtpError(error: unknown): EmailSendOutcome {
  if (error === null || typeof error !== "object") return { status: "unknown" };
  const record = error as { code?: unknown; command?: unknown; responseCode?: unknown };
  const code = typeof record.code === "string" ? record.code.toUpperCase() : "";
  const command = typeof record.command === "string" ? record.command.toUpperCase().trim() : "";
  const responseCode = typeof record.responseCode === "number"
    && Number.isInteger(record.responseCode)
    && record.responseCode >= 100
    && record.responseCode <= 599
    ? record.responseCode
    : undefined;

  if (PRE_DATA_ERROR_CODES.has(code)) {
    return { status: "failed", ...(responseCode === undefined ? {} : { responseCode }) };
  }
  if (responseCode !== undefined && (isPreDataCommand(command) || code === "EENVELOPE" || code === "EMESSAGE" || command === "DATA")) {
    return { status: "failed", responseCode };
  }
  if (code === "EENVELOPE" && command !== "DATA") {
    return { status: "failed" };
  }
  return { status: "unknown" };
}

/** Inspect a nodemailer result honestly for rejected vs accepted recipients. */
export function classifySmtpInfo(
  recipient: string,
  info: { readonly accepted?: readonly unknown[]; readonly rejected?: readonly unknown[]; readonly response?: unknown },
): EmailSendOutcome {
  const target = recipient.toLowerCase();
  const accepted = (info.accepted ?? []).map((entry) => String(entry).toLowerCase());
  const rejected = (info.rejected ?? []).map((entry) => String(entry).toLowerCase());
  if (rejected.includes(target)) {
    return { status: "rejected", rejectedCount: rejected.length };
  }
  if (accepted.includes(target)) {
    return { status: "delivered" };
  }
  if (rejected.length > 0 && accepted.length === 0) {
    return { status: "rejected", rejectedCount: rejected.length };
  }
  return { status: "unknown" };
}

export function createSmtpSender(config: EmailSmtpConfig, password: string): EmailSender {
  if (!config.secure && !config.requireTls) {
    throw new EmailTransportError("SMTP requires TLS");
  }
  const transporter: Transporter = createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure ? true : config.requireTls,
    auth: {
      user: config.user,
      pass: password,
    },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return {
    async send(mail) {
      try {
        const info = await transporter.sendMail({
          from: config.from,
          to: mail.to,
          subject: mail.subject,
          text: mail.text,
          ...(mail.html === undefined ? {} : { html: mail.html }),
        });
        return classifySmtpInfo(mail.to, info as { accepted?: unknown[]; rejected?: unknown[] });
      } catch (error) {
        return classifySmtpError(error);
      }
    },
    async close() {
      transporter.close();
    },
  };
}

export async function connectImapClient(
  config: EmailImapConfig,
  password: string,
  signal?: AbortSignal,
): Promise<EmailImapClient> {
  if (!config.secure) {
    throw new EmailTransportError("IMAP requires implicit TLS");
  }
  if (signal?.aborted) {
    throw new EmailTransportError("IMAP connection aborted");
  }
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: true,
    auth: {
      user: config.user,
      pass: password,
    },
    logger: false,
  });
  // ImapFlow emits async socket errors as EventEmitter 'error' events; absorb them here so a
  // transient IMAP drop rejects the in-flight call cleanly instead of crashing the gateway process.
  client.on("error", () => {});

  const onAbort = (): void => {
    client.close();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.connect();
    if (signal?.aborted) {
      signal.removeEventListener("abort", onAbort);
      client.close();
      throw new EmailTransportError("IMAP connection aborted");
    }
  } catch (error) {
    signal?.removeEventListener("abort", onAbort);
    client.close();
    if (error instanceof EmailTransportError) throw error;
    throw new EmailTransportError("IMAP connection failed", { cause: error });
  }

  return {
    get supportsMove() {
      return client.capabilities.has("MOVE");
    },
    async selectMailbox(mailbox) {
      const box = await client.mailboxOpen(mailbox, { readOnly: false });
      const uidValidity = String(box.uidValidity);
      let highestUid = box.uidNext > 0 ? box.uidNext - 1 : 0;
      if (box.uidNext <= 0 && box.exists > 0) {
        const all = await client.search({ all: true }, { uid: true });
        if (Array.isArray(all) && all.length > 0) {
          highestUid = all.reduce((max, uid) => (Number.isSafeInteger(uid) && uid > max ? uid : max), 0);
        }
      }
      return { uidValidity, highestUid };
    },
    async unseenUids(afterUid) {
      const range = `${Math.max(1, afterUid + 1)}:*`;
      const result = await client.search({ seen: false, uid: range }, { uid: true });
      if (!Array.isArray(result)) return [];
      return result.filter((uid) => Number.isSafeInteger(uid) && uid > afterUid).sort((a, b) => a - b);
    },
    async preflight(uid) {
      const fetched = await client.fetchOne(
        String(uid),
        {
          uid: true,
          envelope: true,
          size: true,
          headers: [...PREFLIGHT_HEADERS],
        },
        { uid: true },
      );
      if (fetched === false || fetched === undefined) return undefined;
      const envelopeFrom = (fetched.envelope?.from ?? [])
        .map((entry) => entry.address)
        .filter((addr): addr is string => typeof addr === "string" && addr.trim() !== "");
      return {
        envelopeFrom,
        ...(typeof fetched.envelope?.subject === "string" ? { subject: fetched.envelope.subject } : {}),
        ...(typeof fetched.envelope?.messageId === "string" ? { messageId: fetched.envelope.messageId } : {}),
        ...(typeof fetched.size === "number" && Number.isFinite(fetched.size) ? { size: fetched.size } : {}),
        headers: parsePreflightHeaders(fetched.headers),
      };
    },
    async source(uid) {
      // `imapflow` fetches `source` via `BODY.PEEK[]`, which never sets `\Seen`.
      const fetched = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      if (fetched === false || fetched === undefined || fetched.source === undefined) return undefined;
      return Buffer.isBuffer(fetched.source) ? fetched.source : Buffer.from(fetched.source);
    },
    async markSeen(uid) {
      await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
    },
    async copy(uid, mailbox) {
      await client.messageCopy(String(uid), mailbox, { uid: true });
    },
    async move(uid, mailbox) {
      await client.messageMove(String(uid), mailbox, { uid: true });
    },
    async markDeleted(uid) {
      await client.messageFlagsAdd(String(uid), ["\\Deleted"], { uid: true });
    },
    async close() {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        client.close();
        return;
      }
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
}

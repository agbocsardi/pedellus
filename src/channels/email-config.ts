/**
 * Explicit opt-in configuration for the owner email channel:
 * - Outbound host-pinned SMTP `email` tool (always delivers to `ownerAddress`).
 * - Optional inbound authenticated IMAP → App side-thread ingress (requires `app`).
 *
 * Credentials are referenced by environment variable name only, TLS is mandatory on both SMTP and
 * IMAP (no cleartext fallback), and absent `email` leaves every email path disabled.
 */

export type EmailPostAction = "seen" | "none" | "move";

export interface EmailSmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  /** STARTTLS is required when `secure` is false; cleartext submission is refused. */
  readonly requireTls: boolean;
  readonly user: string;
  /** Environment variable name holding the SMTP password; never stored in config. */
  readonly passwordEnv: string;
  /** Single `addr` or `Name <addr>` From value for outbound owner emails. */
  readonly from: string;
}

export interface EmailImapConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user: string;
  /** Environment variable name holding the IMAP password; never stored in config. */
  readonly passwordEnv: string;
  readonly mailbox: string;
}

export interface EmailAttachmentConfig {
  /** Exact `type/subtype` patterns, `type/*`, or `*`; empty stores nothing. */
  readonly allowedTypes: readonly string[];
  readonly maxBytes: number;
  readonly maxCount: number;
}

export interface EmailInboundConfig {
  readonly imap: EmailImapConfig;
  /** Exact lowercase sender addresses; defaults to `[ownerAddress]`. No wildcards or duplicates. */
  readonly allowFrom: readonly string[];
  readonly pollIntervalSeconds: number;
  readonly maxBodyChars: number;
  readonly postAction: EmailPostAction;
  /** Required exactly when `postAction` is `"move"`; must differ from `imap.mailbox`. */
  readonly postActionMailbox?: string;
  /** Optional attachment storage rules; requires top-level `media`. */
  readonly attachments?: EmailAttachmentConfig;
}

export interface EmailConfig {
  /** Host-pinned single owner recipient address (lowercase normalized). */
  readonly ownerAddress: string;
  readonly smtp: EmailSmtpConfig;
  /** Absent leaves inbound polling completely disabled. */
  readonly inbound?: EmailInboundConfig;
}

export const EMAIL_LIMITS = Object.freeze({
  pollIntervalDefaultSeconds: 30,
  pollIntervalMinSeconds: 5,
  pollIntervalMaxSeconds: 3_600,
  maxBodyCharsDefault: 12_000,
  maxBodyCharsMin: 100,
  maxBodyCharsMax: 200_000,
  maxAttachmentBytesDefault: 10 * 1024 * 1024,
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxAttachmentCountDefault: 10,
  maxAttachmentCount: 20,
  subjectMaxChars: 200,
  addressMaxChars: 320,
  mailboxMaxChars: 255,
  hostMaxChars: 255,
  userMaxChars: 320,
});

const LOCAL_PART = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/;
const DOMAIN = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MIME_PATTERN = /^(?:\*|[A-Za-z0-9!#$&^_.+-]{1,120}\/(?:\*|[A-Za-z0-9!#$&^_.+-]{1,120}))$/;

function plainObject(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${name} must be a plain object`);
  }
  const copy = Object.fromEntries(Object.entries(value));
  Object.setPrototypeOf(copy, null);
  return copy;
}

function rejectUnknown(value: Record<string, unknown>, allowed: readonly string[], name: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${name}.${key} is not a recognized option`);
  }
}

function boundedText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new Error(`${name} must be at most ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`${name} must not contain control characters`);
  }
  return trimmed;
}

function portNumber(value: unknown, name: string, fallback: number): number {
  const port = value === undefined ? fallback : value;
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${name} must be an integer from 1 to 65535`);
  }
  return port;
}

function integerInRange(value: unknown, name: string, min: number, max: number, fallback: number): number {
  const num = value === undefined ? fallback : value;
  if (typeof num !== "number" || !Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return num;
}

function envName(value: unknown, name: string): string {
  const raw = boundedText(value, name, 128);
  if (!ENV_NAME.test(raw)) throw new Error(`${name} must be an environment variable name`);
  return raw;
}

/** Strict single bare email address (no display names, angle brackets, wildcards, or spaces). */
export function normalizeExactEmailAddress(value: unknown, name: string): string {
  const raw = boundedText(value, name, EMAIL_LIMITS.addressMaxChars);
  if (raw.includes("<") || raw.includes(">") || raw.includes("*") || /\s/.test(raw)) {
    throw new Error(`${name} must be a single exact email address`);
  }
  const at = raw.indexOf("@");
  if (at <= 0 || at !== raw.lastIndexOf("@")) {
    throw new Error(`${name} must be a single exact email address`);
  }
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1).toLowerCase();
  if (!LOCAL_PART.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    throw new Error(`${name} must be a single exact email address`);
  }
  if (!DOMAIN.test(domain)) {
    throw new Error(`${name} must be a single exact email address`);
  }
  return `${local.toLowerCase()}@${domain}`;
}

/** Extract bare lowercase address from `addr` or `Display Name <addr>`, or `undefined` if invalid. */
export function parseFromAddress(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > EMAIL_LIMITS.addressMaxChars) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  const angleMatch = /^([^<>"]|"[^"]*")*<\s*([^<>\s]+)\s*>$/.exec(trimmed);
  const candidate = angleMatch === null ? trimmed : angleMatch[2]!;
  if (candidate.includes("<") || candidate.includes(">") || candidate.includes(",") || candidate.includes(";")) {
    return undefined;
  }
  try {
    return normalizeExactEmailAddress(candidate, "address");
  } catch {
    return undefined;
  }
}

export function domainOfEmail(address: string): string | undefined {
  const at = address.lastIndexOf("@");
  if (at <= 0 || at >= address.length - 1) return undefined;
  return address.slice(at + 1).toLowerCase();
}

function hostName(value: unknown, name: string): string {
  const raw = boundedText(value, name, EMAIL_LIMITS.hostMaxChars);
  if (!HOSTNAME.test(raw) || raw.includes("..")) {
    throw new Error(`${name} must be a valid hostname`);
  }
  return raw.toLowerCase();
}

function smtpConfig(value: unknown): EmailSmtpConfig {
  const raw = plainObject(value, "email.smtp");
  rejectUnknown(raw, ["host", "port", "secure", "requireTls", "user", "passwordEnv", "from"], "email.smtp");
  const secure = raw.secure === undefined ? true : raw.secure;
  if (typeof secure !== "boolean") throw new Error("email.smtp.secure must be a boolean");
  const requireTls = raw.requireTls === undefined ? !secure : raw.requireTls;
  if (typeof requireTls !== "boolean") throw new Error("email.smtp.requireTls must be a boolean");
  if (!secure && !requireTls) {
    throw new Error("email.smtp.requireTls must be true when email.smtp.secure is false");
  }
  const from = boundedText(raw.from, "email.smtp.from", EMAIL_LIMITS.addressMaxChars);
  if (parseFromAddress(from) === undefined) {
    throw new Error("email.smtp.from must be a valid sender address");
  }
  return Object.freeze({
    host: hostName(raw.host, "email.smtp.host"),
    port: portNumber(raw.port, "email.smtp.port", secure ? 465 : 587),
    secure,
    requireTls,
    user: boundedText(raw.user, "email.smtp.user", EMAIL_LIMITS.userMaxChars),
    passwordEnv: envName(raw.passwordEnv, "email.smtp.passwordEnv"),
    from,
  });
}

function imapConfig(value: unknown): EmailImapConfig {
  const raw = plainObject(value, "email.inbound.imap");
  rejectUnknown(raw, ["host", "port", "secure", "user", "passwordEnv", "mailbox"], "email.inbound.imap");
  const secure = raw.secure === undefined ? true : raw.secure;
  if (typeof secure !== "boolean") throw new Error("email.inbound.imap.secure must be a boolean");
  if (!secure) {
    throw new Error("email.inbound.imap.secure must be true");
  }
  const mailbox = raw.mailbox === undefined
    ? "INBOX"
    : boundedText(raw.mailbox, "email.inbound.imap.mailbox", EMAIL_LIMITS.mailboxMaxChars);
  return Object.freeze({
    host: hostName(raw.host, "email.inbound.imap.host"),
    port: portNumber(raw.port, "email.inbound.imap.port", 993),
    secure: true,
    user: boundedText(raw.user, "email.inbound.imap.user", EMAIL_LIMITS.userMaxChars),
    passwordEnv: envName(raw.passwordEnv, "email.inbound.imap.passwordEnv"),
    mailbox,
  });
}

function attachmentConfig(value: unknown): EmailAttachmentConfig {
  const raw = plainObject(value, "email.inbound.attachments");
  rejectUnknown(raw, ["allowedTypes", "maxBytes", "maxCount"], "email.inbound.attachments");
  if (!Array.isArray(raw.allowedTypes)) {
    throw new Error("email.inbound.attachments.allowedTypes must be an array of MIME patterns");
  }
  const seen = new Set<string>();
  const allowedTypes: string[] = [];
  for (let i = 0; i < raw.allowedTypes.length; i += 1) {
    const entry = raw.allowedTypes[i];
    if (typeof entry !== "string" || !MIME_PATTERN.test(entry.trim())) {
      throw new Error(`email.inbound.attachments.allowedTypes[${i}] must be a MIME type pattern`);
    }
    const normalized = entry.trim().toLowerCase();
    if (seen.has(normalized)) {
      throw new Error("email.inbound.attachments.allowedTypes must not contain duplicates");
    }
    seen.add(normalized);
    allowedTypes.push(normalized);
  }
  return Object.freeze({
    allowedTypes: Object.freeze(allowedTypes),
    maxBytes: integerInRange(
      raw.maxBytes,
      "email.inbound.attachments.maxBytes",
      1,
      EMAIL_LIMITS.maxAttachmentBytes,
      EMAIL_LIMITS.maxAttachmentBytesDefault,
    ),
    maxCount: integerInRange(
      raw.maxCount,
      "email.inbound.attachments.maxCount",
      1,
      EMAIL_LIMITS.maxAttachmentCount,
      EMAIL_LIMITS.maxAttachmentCountDefault,
    ),
  });
}

function inboundConfig(value: unknown, ownerAddress: string, hasApp: boolean, hasMedia: boolean): EmailInboundConfig {
  if (!hasApp) {
    throw new Error("email.inbound requires app channel configuration");
  }
  const raw = plainObject(value, "email.inbound");
  rejectUnknown(
    raw,
    ["imap", "allowFrom", "pollIntervalSeconds", "maxBodyChars", "postAction", "postActionMailbox", "attachments"],
    "email.inbound",
  );
  const imap = imapConfig(raw.imap);
  let allowFrom: readonly string[];
  if (raw.allowFrom === undefined) {
    allowFrom = Object.freeze([ownerAddress]);
  } else {
    if (!Array.isArray(raw.allowFrom) || raw.allowFrom.length === 0) {
      throw new Error("email.inbound.allowFrom must be a non-empty list of exact email addresses");
    }
    const seen = new Set<string>();
    const list: string[] = [];
    for (let i = 0; i < raw.allowFrom.length; i += 1) {
      const addr = normalizeExactEmailAddress(raw.allowFrom[i], `email.inbound.allowFrom[${i}]`);
      if (seen.has(addr)) throw new Error("email.inbound.allowFrom must not contain duplicate addresses");
      seen.add(addr);
      list.push(addr);
    }
    allowFrom = Object.freeze(list);
  }
  const postAction = raw.postAction === undefined ? "seen" : raw.postAction;
  if (postAction !== "seen" && postAction !== "none" && postAction !== "move") {
    throw new Error("email.inbound.postAction must be seen, none or move");
  }
  let postActionMailbox: string | undefined;
  if (postAction === "move") {
    postActionMailbox = boundedText(
      raw.postActionMailbox,
      "email.inbound.postActionMailbox",
      EMAIL_LIMITS.mailboxMaxChars,
    );
    if (postActionMailbox.toLowerCase() === imap.mailbox.toLowerCase()) {
      throw new Error("email.inbound.postActionMailbox must differ from email.inbound.imap.mailbox");
    }
  } else if (raw.postActionMailbox !== undefined) {
    throw new Error("email.inbound.postActionMailbox is only allowed when postAction is move");
  }
  let attachments: EmailAttachmentConfig | undefined;
  if (raw.attachments !== undefined) {
    if (!hasMedia) {
      throw new Error("email.inbound.attachments requires media configuration");
    }
    attachments = attachmentConfig(raw.attachments);
  }
  return Object.freeze({
    imap,
    allowFrom,
    pollIntervalSeconds: integerInRange(
      raw.pollIntervalSeconds,
      "email.inbound.pollIntervalSeconds",
      EMAIL_LIMITS.pollIntervalMinSeconds,
      EMAIL_LIMITS.pollIntervalMaxSeconds,
      EMAIL_LIMITS.pollIntervalDefaultSeconds,
    ),
    maxBodyChars: integerInRange(
      raw.maxBodyChars,
      "email.inbound.maxBodyChars",
      EMAIL_LIMITS.maxBodyCharsMin,
      EMAIL_LIMITS.maxBodyCharsMax,
      EMAIL_LIMITS.maxBodyCharsDefault,
    ),
    postAction,
    ...(postActionMailbox === undefined ? {} : { postActionMailbox }),
    ...(attachments === undefined ? {} : { attachments }),
  });
}

export function parseEmailConfig(value: unknown, deps: { readonly hasApp: boolean; readonly hasMedia: boolean }): EmailConfig {
  const raw = plainObject(value, "email");
  rejectUnknown(raw, ["ownerAddress", "smtp", "inbound"], "email");
  const ownerAddress = normalizeExactEmailAddress(raw.ownerAddress, "email.ownerAddress");
  const smtp = smtpConfig(raw.smtp);
  const inbound = raw.inbound === undefined
    ? undefined
    : inboundConfig(raw.inbound, ownerAddress, deps.hasApp, deps.hasMedia);
  return Object.freeze({
    ownerAddress,
    smtp,
    ...(inbound === undefined ? {} : { inbound }),
  });
}

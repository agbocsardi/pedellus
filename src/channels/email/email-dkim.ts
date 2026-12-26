/**
 * Focused RFC 6376 DKIM verification directly on raw RFC 822 message bytes.
 *
 * Uses `node:crypto` and an injectable DNS TXT resolver (defaulting to `node:dns/promises`).
 * Enforces:
 * - `rsa-sha256` and `ed25519-sha256` signatures with `simple` or `relaxed` canonicalization.
 * - Single `From` header with a single valid email address (multiple `From` values refused).
 * - `d=` domain strictly aligned with the parsed `From` domain (exact match or dot-suffix match
 *   where the `From` domain is a subdomain of `d=`).
 * - `h=` covers both `from` and `subject` (case-insensitive).
 * - `l=` (body length tag) is rejected to prevent body-append smuggling.
 * - Expired `x=` timestamps are rejected when present.
 * - Bounded signature count and DNS lookup count per message.
 */
import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { resolveTxt as nodeResolveTxt } from "node:dns/promises";
import { domainOfEmail, parseFromAddress } from "./email-config.js";

export type DkimAlgorithm = "rsa-sha256" | "ed25519-sha256";
export type DkimCanonicalization = "simple" | "relaxed";

export type DkimTxtResolver = (name: string) => Promise<string[][]>;

export interface DkimVerifyOptions {
  readonly resolveTxt?: DkimTxtResolver;
  /** Current clock in epoch milliseconds (for `x=` expiry checks). */
  readonly now?: () => number;
  /** Optional abort signal to cancel waiting on slow DNS lookups. */
  readonly signal?: AbortSignal;
  /** Per-lookup DNS timeout in milliseconds (default 10 000). */
  readonly dnsTimeoutMs?: number;
  /** Cap on `DKIM-Signature` headers inspected per message. */
  readonly maxSignatures?: number;
  /** Cap on DNS TXT lookups per message. */
  readonly maxDnsLookups?: number;
}

export type DkimFailureReason =
  | "malformed-message"
  | "invalid-from"
  | "duplicate-subject"
  | "no-signature"
  | "body-length-forbidden"
  | "misaligned-domain"
  | "missing-required-headers"
  | "signature-expired"
  | "unsupported-algorithm"
  | "unsupported-canonicalization"
  | "malformed-signature"
  | "body-hash-mismatch"
  | "dns-error"
  | "revoked-key"
  | "invalid-public-key"
  | "bad-signature"
  | "lookup-limit-exceeded";

export type DkimVerifyResult =
  | {
      readonly ok: true;
      readonly from: string;
      readonly domain: string;
      readonly selector: string;
      readonly algorithm: DkimAlgorithm;
    }
  | {
      readonly ok: false;
      readonly reason: DkimFailureReason;
    };

interface RawHeader {
  readonly name: string;
  readonly lowerName: string;
  /** Exact header field bytes decoded as latin1, including field name, `:`, value, without trailing CRLF. */
  readonly raw: string;
  /** Raw header value after the first `:`, without trailing CRLF. */
  readonly rawValue: string;
}

const DEFAULT_MAX_SIGNATURES = 5;
const DEFAULT_MAX_DNS_LOOKUPS = 5;
const DEFAULT_DNS_TIMEOUT_MS = 10_000;
const MIN_RSA_KEY_BITS = 1024;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function splitMessage(raw: Buffer): { readonly headerSection: string; readonly bodySection: Buffer } | undefined {
  // Accept both CRLFCRLF and LFLF header/body separators while preserving exact body bytes.
  const crlfIdx = raw.indexOf("\r\n\r\n");
  const lfIdx = raw.indexOf("\n\n");
  let headerEnd: number;
  let bodyStart: number;
  if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx < lfIdx)) {
    headerEnd = crlfIdx;
    bodyStart = crlfIdx + 4;
  } else if (lfIdx >= 0) {
    headerEnd = lfIdx;
    bodyStart = lfIdx + 2;
  } else {
    return undefined;
  }
  return {
    headerSection: raw.subarray(0, headerEnd).toString("latin1"),
    bodySection: raw.subarray(bodyStart),
  };
}

function parseRawHeaders(headerSection: string): RawHeader[] {
  const lines = headerSection.replace(/\r\n/g, "\n").split("\n");
  const unfolded: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += `\r\n${line}`;
    } else if (line !== "") {
      unfolded.push(line);
    }
  }
  const headers: RawHeader[] = [];
  for (const entry of unfolded) {
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const name = entry.slice(0, colon);
    const trimmedName = name.trim();
    if (trimmedName === "" || /\s/.test(trimmedName)) continue;
    headers.push({
      name,
      lowerName: trimmedName.toLowerCase(),
      raw: entry,
      rawValue: entry.slice(colon + 1),
    });
  }
  return headers;
}

/** True when `text` contains an unquoted comma or an unclosed double-quoted string. */
export function hasUnquotedCommaOrBadQuotes(text: string): boolean {
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && quoted) {
      i += 1;
      continue;
    }
    if (ch === "\"") {
      quoted = !quoted;
      continue;
    }
    if (ch === "," && !quoted) return true;
  }
  return quoted;
}

/** Strict single-sender check: exactly one `From` header containing exactly one email address. */
function extractSingleFrom(headers: readonly RawHeader[]): string | undefined {
  const fromHeaders = headers.filter((header) => header.lowerName === "from");
  if (fromHeaders.length !== 1) return undefined;
  const unfolded = fromHeaders[0]!.rawValue.replace(/\r\n[ \t]+/g, " ").trim();
  if (unfolded === "") return undefined;
  if (hasUnquotedCommaOrBadQuotes(unfolded)) return undefined;
  return parseFromAddress(unfolded);
}

/** Parse RFC 6376 semicolon-delimited tag=value list. Duplicate tags fail closed. */
function parseTagList(input: string): Map<string, string> | undefined {
  const unfolded = input.replace(/\r\n/g, "");
  const map = new Map<string, string>();
  for (const part of unfolded.split(";")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return undefined;
    const tag = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(tag)) return undefined;
    if (map.has(tag)) return undefined;
    map.set(tag, val);
  }
  return map;
}

/** Strip only the value of the `b=` tag while keeping surrounding header bytes intact (RFC 6376 §3.7). */
function stripSignatureValue(rawDkimHeader: string): string | undefined {
  const colon = rawDkimHeader.indexOf(":");
  if (colon <= 0) return undefined;
  const headerName = rawDkimHeader.slice(0, colon);
  const value = rawDkimHeader.slice(colon + 1);
  // Match `b=<value>` either at start of value or preceded by `;` and optional whitespace/FWS
  // (including spaces/tabs before folded CRLF continuations).
  const match = /(^|;)[ \t]*(?:\r\n[ \t]+)*b[ \t]*=[ \t]*[^;]*/.exec(value);
  if (match === null) return undefined;
  const full = match[0];
  const eqIndex = full.indexOf("=");
  if (eqIndex < 0) return undefined;
  const prefix = full.slice(0, eqIndex + 1);
  const replaced = value.slice(0, match.index) + prefix + value.slice(match.index + full.length);
  return `${headerName}:${replaced}`;
}

function canonicalizeHeader(raw: string, mode: DkimCanonicalization): string {
  if (mode === "simple") return raw;
  const colon = raw.indexOf(":");
  const name = raw.slice(0, colon).trim().toLowerCase();
  const value = raw.slice(colon + 1)
    .replace(/\r\n/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  return `${name}:${value}`;
}

function canonicalizeBody(body: Buffer, mode: DkimCanonicalization): Buffer {
  // Normalize lone LF to CRLF per RFC 6376 line-ending handling.
  const text = body.toString("latin1").replace(/\r?\n/g, "\r\n");
  if (mode === "simple") {
    if (text === "") return Buffer.from("\r\n", "latin1");
    let lines = text.split("\r\n");
    // Drop trailing empty line caused by final CRLF.
    if (lines.at(-1) === "") lines = lines.slice(0, -1);
    while (lines.length > 0 && lines.at(-1) === "") lines.pop();
    if (lines.length === 0) return Buffer.from("\r\n", "latin1");
    return Buffer.from(`${lines.join("\r\n")}\r\n`, "latin1");
  }
  // relaxed body canonicalization (RFC 6376 §3.4.4)
  if (text === "") return Buffer.alloc(0);
  let lines = text.split("\r\n");
  if (lines.at(-1) === "") lines = lines.slice(0, -1);
  const normalized = lines.map((line) => line.replace(/[ \t]+/g, " ").replace(/[ \t]+$/g, ""));
  while (normalized.length > 0 && normalized.at(-1) === "") normalized.pop();
  if (normalized.length === 0) return Buffer.alloc(0);
  return Buffer.from(`${normalized.join("\r\n")}\r\n`, "latin1");
}

function isDomainAligned(sigDomain: string, fromDomain: string): boolean {
  if (!sigDomain.includes(".")) return false;
  return fromDomain === sigDomain || fromDomain.endsWith(`.${sigDomain}`);
}

function decodeBase64Strict(value: string): Buffer | undefined {
  const compact = value.replace(/\s+/g, "");
  if (compact === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    return undefined;
  }
  return Buffer.from(compact, "base64");
}

function parseDkimPublicKey(keyType: string, pTag: string): KeyObject | undefined {
  const der = decodeBase64Strict(pTag);
  if (der === undefined) return undefined;
  try {
    if (keyType === "rsa") {
      const key = createPublicKey({ key: der, format: "der", type: "spki" });
      const bits = key.asymmetricKeyDetails?.modulusLength;
      return key.asymmetricKeyType === "rsa" && typeof bits === "number" && bits >= MIN_RSA_KEY_BITS ? key : undefined;
    }
    if (keyType === "ed25519") {
      const spki = der.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, der]) : der;
      const key = createPublicKey({ key: spki, format: "der", type: "spki" });
      return key.asymmetricKeyType === "ed25519" ? key : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function validSelector(selector: string): boolean {
  if (selector === "" || selector.length > 253) return false;
  return selector.split(".").every((label) => DNS_LABEL.test(label));
}

function buildSigningInput(
  headers: readonly RawHeader[],
  signedNames: readonly string[],
  dkimHeaderRaw: string,
  headerCanon: DkimCanonicalization,
): Buffer | undefined {
  const stripped = stripSignatureValue(dkimHeaderRaw);
  if (stripped === undefined) return undefined;

  // RFC 6376 §5.4: consume matching headers from the bottom up.
  const used = new Set<number>();
  const lines: string[] = [];
  for (const name of signedNames) {
    let found = -1;
    for (let i = headers.length - 1; i >= 0; i -= 1) {
      if (!used.has(i) && headers[i]!.lowerName === name) {
        found = i;
        break;
      }
    }
    if (found >= 0) {
      used.add(found);
      lines.push(canonicalizeHeader(headers[found]!.raw, headerCanon));
    }
  }
  // Trailing DKIM-Signature header has NO terminating CRLF (RFC 6376 §3.7).
  lines.push(canonicalizeHeader(stripped, headerCanon));
  return Buffer.from(lines.join("\r\n"), "latin1");
}

function verifyOneSignature(
  algorithm: DkimAlgorithm,
  signingInput: Buffer,
  publicKey: KeyObject,
  signature: Buffer,
): boolean {
  try {
    if (algorithm === "ed25519-sha256") {
      return verify(null, signingInput, publicKey, signature);
    }
    return verify("sha256", signingInput, publicKey, signature);
  } catch {
    return false;
  }
}

async function resolveTxtBounded(
  resolveTxt: DkimTxtResolver,
  name: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<string[][]> {
  if (signal?.aborted) {
    throw new Error("aborted");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<string[][]>((resolve, reject) => {
      onAbort = () => reject(new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => reject(new Error("dns-timeout")), Math.max(1, timeoutMs));
      timer.unref?.();
      resolveTxt(name).then(resolve, reject);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

export async function verifyDkim(
  rawMessage: Buffer,
  options: DkimVerifyOptions = {},
): Promise<DkimVerifyResult> {
  const resolveTxt = options.resolveTxt ?? nodeResolveTxt;
  const nowMs = (options.now ?? (() => Date.now()))();
  const nowSec = Math.floor(nowMs / 1000);
  const maxSignatures = options.maxSignatures ?? DEFAULT_MAX_SIGNATURES;
  const maxDnsLookups = options.maxDnsLookups ?? DEFAULT_MAX_DNS_LOOKUPS;
  const dnsTimeoutMs = options.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS;
  const signal = options.signal;

  const split = splitMessage(rawMessage);
  if (split === undefined) return { ok: false, reason: "malformed-message" };
  const headers = parseRawHeaders(split.headerSection);
  const from = extractSingleFrom(headers);
  if (from === undefined) return { ok: false, reason: "invalid-from" };
  const fromDomain = domainOfEmail(from);
  if (fromDomain === undefined) return { ok: false, reason: "invalid-from" };
  // Reject duplicate Subject headers to prevent prepended-Subject title smuggling.
  const subjectHeaders = headers.filter((header) => header.lowerName === "subject");
  if (subjectHeaders.length > 1) return { ok: false, reason: "duplicate-subject" };

  const dkimHeaders = headers.filter((header) => header.lowerName === "dkim-signature");
  if (dkimHeaders.length === 0) return { ok: false, reason: "no-signature" };

  let lookups = 0;
  let lastFailure: DkimFailureReason = "no-signature";
  const limit = Math.min(dkimHeaders.length, maxSignatures);

  for (let idx = 0; idx < limit; idx += 1) {
    const header = dkimHeaders[idx]!;
    const tags = parseTagList(header.rawValue);
    if (tags === undefined) {
      lastFailure = "malformed-signature";
      continue;
    }
    if (tags.get("v") !== "1") {
      lastFailure = "malformed-signature";
      continue;
    }
    // Reject body-length tag to prevent body-append smuggling.
    if (tags.has("l")) {
      lastFailure = "body-length-forbidden";
      continue;
    }
    const algorithmRaw = (tags.get("a") ?? "").toLowerCase();
    if (algorithmRaw !== "rsa-sha256" && algorithmRaw !== "ed25519-sha256") {
      lastFailure = "unsupported-algorithm";
      continue;
    }
    const algorithm: DkimAlgorithm = algorithmRaw;

    const domain = (tags.get("d") ?? "").toLowerCase();
    const selector = (tags.get("s") ?? "").toLowerCase();
    if (!DOMAIN_NAME.test(domain) || !validSelector(selector)) {
      lastFailure = "malformed-signature";
      continue;
    }
    if (!isDomainAligned(domain, fromDomain)) {
      lastFailure = "misaligned-domain";
      continue;
    }

    const qTag = (tags.get("q") ?? "dns/txt").toLowerCase();
    if (!qTag.split(":").map((part) => part.trim()).includes("dns/txt")) {
      lastFailure = "malformed-signature";
      continue;
    }

    const cTag = (tags.get("c") ?? "simple/simple").toLowerCase();
    const cParts = cTag.split("/");
    if (cParts.length > 2) {
      lastFailure = "unsupported-canonicalization";
      continue;
    }
    const headerCanon = cParts[0];
    const bodyCanon = cParts[1] ?? "simple";
    if ((headerCanon !== "simple" && headerCanon !== "relaxed")
      || (bodyCanon !== "simple" && bodyCanon !== "relaxed")) {
      lastFailure = "unsupported-canonicalization";
      continue;
    }

    const tRaw = tags.get("t");
    const xRaw = tags.get("x");
    let tSec: number | undefined;
    if (tRaw !== undefined) {
      if (!/^\d+$/.test(tRaw)) {
        lastFailure = "malformed-signature";
        continue;
      }
      tSec = Number(tRaw);
    }
    if (xRaw !== undefined) {
      if (!/^\d+$/.test(xRaw)) {
        lastFailure = "malformed-signature";
        continue;
      }
      const xSec = Number(xRaw);
      if (tSec !== undefined && xSec <= tSec) {
        lastFailure = "signature-expired";
        continue;
      }
      if (nowSec > xSec) {
        lastFailure = "signature-expired";
        continue;
      }
    }

    const hRaw = tags.get("h");
    if (hRaw === undefined) {
      lastFailure = "missing-required-headers";
      continue;
    }
    const signedNames = hRaw.split(":").map((name) => name.trim().toLowerCase()).filter((name) => name !== "");
    if (!signedNames.includes("from") || !signedNames.includes("subject")) {
      lastFailure = "missing-required-headers";
      continue;
    }

    const bhRaw = tags.get("bh");
    const bRaw = tags.get("b");
    if (bhRaw === undefined || bRaw === undefined) {
      lastFailure = "malformed-signature";
      continue;
    }
    const expectedBodyHash = decodeBase64Strict(bhRaw);
    const signature = decodeBase64Strict(bRaw);
    if (expectedBodyHash === undefined || signature === undefined) {
      lastFailure = "malformed-signature";
      continue;
    }

    const canonBody = canonicalizeBody(split.bodySection, bodyCanon);
    const actualBodyHash = createHash("sha256").update(canonBody).digest();
    if (expectedBodyHash.length !== actualBodyHash.length || !timingSafeEqual(expectedBodyHash, actualBodyHash)) {
      lastFailure = "body-hash-mismatch";
      continue;
    }

    if (lookups >= maxDnsLookups) {
      return { ok: false, reason: "lookup-limit-exceeded" };
    }
    lookups += 1;
    let txtChunks: string[][];
    try {
      txtChunks = await resolveTxtBounded(resolveTxt, `${selector}._domainkey.${domain}`, dnsTimeoutMs, signal);
    } catch {
      if (signal?.aborted) return { ok: false, reason: "dns-error" };
      lastFailure = "dns-error";
      continue;
    }

    const expectedKeyType = algorithm === "ed25519-sha256" ? "ed25519" : "rsa";
    let matched = false;
    let keyFailure: DkimFailureReason = "dns-error";
    for (const chunks of txtChunks) {
      const record = chunks.join("");
      const recordTags = parseTagList(record);
      if (recordTags === undefined) continue;
      const version = recordTags.get("v");
      if (version !== undefined && version.toUpperCase() !== "DKIM1") continue;
      const flags = (recordTags.get("t") ?? "").toLowerCase().split(":").map((flag) => flag.trim());
      if (flags.includes("s") && domain !== fromDomain) {
        keyFailure = "misaligned-domain";
        continue;
      }
      const pTag = recordTags.get("p");
      if (pTag === undefined) continue;
      if (pTag === "") {
        keyFailure = "revoked-key";
        continue;
      }
      const keyType = (recordTags.get("k") ?? "rsa").toLowerCase();
      if (keyType !== expectedKeyType) {
        keyFailure = "invalid-public-key";
        continue;
      }
      const publicKey = parseDkimPublicKey(keyType, pTag);
      if (publicKey === undefined) {
        keyFailure = "invalid-public-key";
        continue;
      }
      const signingInput = buildSigningInput(headers, signedNames, header.raw, headerCanon);
      if (signingInput === undefined) {
        keyFailure = "malformed-signature";
        continue;
      }
      if (verifyOneSignature(algorithm, signingInput, publicKey, signature)) {
        matched = true;
        break;
      }
      keyFailure = "bad-signature";
    }
    if (matched) {
      return { ok: true, from, domain, selector, algorithm };
    }
    lastFailure = keyFailure;
  }

  return { ok: false, reason: lastFailure };
}

import type { EmailInboundConfig } from "../../types/config.js";
/**
 * Inbound IMAP → App side-thread ingress.
 *
 * Safety invariants:
 * - State lives in `email:state` (never an ordinary chat, never granted tool authority).
 * - First run or `UIDVALIDITY` change seeds `lastUid = highestUid` without flooding the App with
 *   historical mailbox messages.
 * - Preflight filters out non-`allowFrom` senders BEFORE downloading full message bodies.
 * - Raw RFC 822 source is fetched via `BODY.PEEK[]` (never marks `\Seen` before durable admission).
 * - Requires single `From` in `allowFrom` AND cryptographic DKIM pass.
 * - App side-thread creation respects thread capacity: if at cap, watermark does NOT advance and
 *   `postAction` is NOT run, so the mail can be retried once space opens.
 * - `postAction` (`seen` / `move` / `none`) runs best-effort strictly AFTER durable admission and
 *   never issues unconditional `EXPUNGE`.
 */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Context } from "@earendil-works/chord";
import type { Conversation } from "@earendil-works/pi-durable";
import { createMediaStore } from "../../media/attachments.js";
import { journalEvent } from "../../shared/diagnostics/observability.js";
import { reportFailure } from "../../shared/diagnostics/failure-diagnostics.js";
import { createSingleHostRegistry, type SingleHostRegistry } from "../contracts.js";

import { verifyDkim, type DkimTxtResolver } from "./email-dkim.js";
import {
  parseAndFrameInboundEmail,
  preflightSenderCandidates,
  type EmailParsedAttachment,
  type EmailStoredAttachment,
} from "./email-message.js";
import {
  EMAIL_STATE_SESSION_KEY,
  EmailStateDoc,
  emailAccountId,
  emailDedupeKey,
  isValidEmailState,
  recordProcessedEmailKey,
} from "./email-state.js";
import { connectImapClient, type EmailImapClient, type EmailImapConnector } from "./email-transport.js";

export interface InboundEmailRequest {
  /** Durable dedupe key (`email:<uidValidity>:<uid>`). */
  readonly dedupeKey: string;
  /** Sanitized bounded subject used as the new App side-thread title. */
  readonly subject: string;
  /** Framed prompt text admitted into the App thread. */
  readonly text: string;
  /** Optional owner top note above a forward separator; the ONLY text the tool classifier sees. */
  readonly ownerNote?: string;
  readonly atMs: number;
}

export type InboundEmailAdmission =
  | { readonly status: "admitted"; readonly thread: string; readonly duplicate: boolean }
  | { readonly status: "capacity" }
  | { readonly status: "stopped" };

export interface AppInboundEmailHost {
  admitInboundEmail(request: InboundEmailRequest): Promise<InboundEmailAdmission>;
}

export type AppInboundEmailRegistry = SingleHostRegistry<AppInboundEmailHost>;

export function createAppInboundEmailRegistry(): AppInboundEmailRegistry {
  return createSingleHostRegistry<AppInboundEmailHost>();
}

export interface EmailInboundOptions {
  readonly config: EmailInboundConfig;
  readonly conversationFor: (sessionKey: string, context: Context) => Promise<Conversation>;
  readonly appInboundEmail: AppInboundEmailRegistry;
  readonly media?: { readonly workspace: string; readonly directory: string };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly connectImap?: EmailImapConnector;
  readonly resolveTxt?: DkimTxtResolver;
  readonly now?: () => number;
  readonly maxPerPoll?: number;
  /** Override poll interval in milliseconds for offline tests. */
  readonly pollIntervalMs?: number;
}

const DEFAULT_MAX_PER_POLL = 25;
const ATTACHMENT_CHILD_DIR = "email-inbox";

/** Create an attachment writer under `<workspace>/<media.directory>/email-inbox/` with opaque filenames. */
export function createEmailAttachmentWriter(media: {
  readonly workspace: string;
  readonly directory: string;
}): (attachment: EmailParsedAttachment) => Promise<EmailStoredAttachment | undefined> {
  const store = createMediaStore({
    workspace: media.workspace,
    directory: media.directory,
    childDirectory: ATTACHMENT_CHILD_DIR,
  });
  return async (attachment) => {
    try {
      const identity = `em_${randomBytes(12).toString("hex")}`;
      const kind = attachment.contentType.startsWith("image/")
        ? "photo"
        : attachment.contentType.startsWith("audio/")
          ? "audio"
          : "document";
      const bytes = attachment.content;
      const saved = await store.save({
        kind,
        identity,
        mimeType: attachment.contentType,
        originalName: attachment.filename,
        declaredBytes: bytes.length,
        body: (async function* () { yield bytes; })(),
      });
      return {
        path: saved.relativePath,
        filename: attachment.filename,
        contentType: attachment.contentType,
        size: saved.bytes,
      };
    } catch {
      journalEvent("email.inbound.attachment_store_failed", {});
      return undefined;
    }
  };
}

function maxPreflightOctets(config: EmailInboundConfig): number {
  const attachmentBudget = config.attachments === undefined
    ? 0
    : config.attachments.maxBytes * config.attachments.maxCount;
  // Generous upper bound for MIME encoding/headers alongside bounded body and attachments.
  return config.maxBodyChars * 4 + Math.ceil(attachmentBudget * 1.4) + 1_048_576;
}

export interface EmailPollResult {
  readonly seeded: boolean;
  readonly admitted: number;
  readonly skipped: number;
  readonly duplicates: number;
  readonly deferredCapacity: boolean;
}

/** Execute one bounded IMAP poll cycle against the configured mailbox. */
export async function pollEmailInboundOnce(
  options: EmailInboundOptions,
  context: Context,
): Promise<EmailPollResult> {
  const { config } = options;
  const signal = context.abortSignal;
  const now = options.now ?? (() => Date.now());
  const connectImap = options.connectImap ?? connectImapClient;
  const maxPerPoll = options.maxPerPoll ?? DEFAULT_MAX_PER_POLL;
  const allowFrom = new Set(config.allowFrom.map((addr) => addr.toLowerCase()));
  const accountId = emailAccountId(config.imap);

  const env = options.env ?? process.env;
  const password = Object.hasOwn(env, config.imap.passwordEnv) ? env[config.imap.passwordEnv] : undefined;
  if (typeof password !== "string" || password === "") {
    throw new Error("IMAP credential environment variable is not set");
  }

  const stateConversation = await options.conversationFor(EMAIL_STATE_SESSION_KEY, context);
  const currentState = await stateConversation.commit(async (tx) => {
    const doc = await tx.doc(EmailStateDoc, stateConversation.id);
    if (!isValidEmailState(doc)) {
      throw new Error("email:state document is malformed");
    }
    return {
      accountId: doc.accountId,
      uidValidity: doc.uidValidity,
      lastUid: doc.lastUid,
      processedKeys: [...doc.processedKeys],
    };
  }, context);

  const client: EmailImapClient = await connectImap(config.imap, password, signal);
  const attachmentWriter = config.attachments !== undefined && options.media !== undefined
    ? createEmailAttachmentWriter(options.media)
    : undefined;

  let admitted = 0;
  let skipped = 0;
  let duplicates = 0;
  let deferredCapacity = false;

  try {
    const mailbox = await client.selectMailbox(config.imap.mailbox);
    if (signal?.aborted) {
      return { seeded: false, admitted, skipped, duplicates, deferredCapacity };
    }

    // First-run watermark or UIDVALIDITY change: seed to highestUid without flooding App.
    if (currentState.accountId !== accountId
      || currentState.uidValidity === null
      || currentState.uidValidity !== mailbox.uidValidity) {
      await stateConversation.commit(async (tx) => {
        const doc = await tx.doc(EmailStateDoc, stateConversation.id);
        doc.accountId = accountId;
        doc.uidValidity = mailbox.uidValidity;
        doc.lastUid = mailbox.highestUid;
        doc.processedKeys = [];
      }, context);
      journalEvent("email.inbound.seeded", { uidValidity: mailbox.uidValidity, lastUid: mailbox.highestUid });
      return { seeded: true, admitted: 0, skipped: 0, duplicates: 0, deferredCapacity: false };
    }

    const candidates = (await client.unseenUids(currentState.lastUid)).slice(0, maxPerPoll);
    const maxOctets = maxPreflightOctets(config);

    const advanceWatermark = async (uid: number, dedupeKey?: string): Promise<void> => {
      await stateConversation.commit(async (tx) => {
        const doc = await tx.doc(EmailStateDoc, stateConversation.id);
        if (uid > doc.lastUid) doc.lastUid = uid;
        if (dedupeKey !== undefined) recordProcessedEmailKey(doc, dedupeKey);
      }, context);
      if (uid > currentState.lastUid) currentState.lastUid = uid;
      if (dedupeKey !== undefined && !currentState.processedKeys.includes(dedupeKey)) {
        currentState.processedKeys.push(dedupeKey);
      }
    };

    for (const uid of candidates) {
      if (signal?.aborted) break;
      const dedupeKey = emailDedupeKey(mailbox.uidValidity, uid);
      if (currentState.processedKeys.includes(dedupeKey)) {
        await advanceWatermark(uid);
        duplicates += 1;
        continue;
      }

      // 1. Preflight (envelope/headers/size) BEFORE downloading full message body.
      const preflight = await client.preflight(uid);
      if (preflight === undefined) {
        await advanceWatermark(uid);
        skipped += 1;
        continue;
      }
      if (preflight.size !== undefined && preflight.size > maxOctets) {
        await advanceWatermark(uid, dedupeKey);
        skipped += 1;
        journalEvent("email.inbound.skipped", { reason: "oversize" });
        continue;
      }
      const sender = preflightSenderCandidates(preflight);
      if (!sender.ok || !allowFrom.has(sender.from)) {
        await advanceWatermark(uid, dedupeKey);
        skipped += 1;
        journalEvent("email.inbound.skipped", { reason: "sender-not-allowed" });
        continue;
      }

      // 1b. Require live App adapter BEFORE fetching full bodies or writing attachments.
      const appHost = options.appInboundEmail.current();
      if (appHost === undefined) {
        deferredCapacity = true;
        journalEvent("email.inbound.deferred", { reason: "app-unavailable" });
        break;
      }

      // 2. Fetch raw RFC 822 source with BODY.PEEK[] (never marks \Seen before admission).
      const raw = await client.source(uid);
      if (raw === undefined) {
        await advanceWatermark(uid);
        skipped += 1;
        continue;
      }
      if (raw.length > maxOctets) {
        await advanceWatermark(uid, dedupeKey);
        skipped += 1;
        journalEvent("email.inbound.skipped", { reason: "oversize" });
        continue;
      }

      // 3. Cryptographic DKIM verification + strict single-From allowlist check.
      const dkim = await verifyDkim(raw, {
        ...(options.resolveTxt === undefined ? {} : { resolveTxt: options.resolveTxt }),
        ...(signal === undefined ? {} : { signal }),
        now,
      });
      if (!dkim.ok) {
        if (dkim.reason === "dns-error") {
          // Transient DNS lookup failure/timeout: defer without advancing watermark so next poll retries.
          journalEvent("email.inbound.deferred", { reason: "dns-error" });
          break;
        }
        await advanceWatermark(uid, dedupeKey);
        skipped += 1;
        journalEvent("email.inbound.skipped", { reason: `dkim:${dkim.reason}` });
        continue;
      }
      if (!allowFrom.has(dkim.from)) {
        await advanceWatermark(uid, dedupeKey);
        skipped += 1;
        journalEvent("email.inbound.skipped", { reason: "sender-not-allowed" });
        continue;
      }

      // 4. Parse MIME, split optional owner note vs forwarded block, save allowed attachments.
      const writtenAttachmentPaths: string[] = [];
      const trackedWriter = attachmentWriter === undefined
        ? undefined
        : async (attachment: EmailParsedAttachment): Promise<EmailStoredAttachment | undefined> => {
            const saved = await attachmentWriter(attachment);
            if (saved !== undefined) writtenAttachmentPaths.push(saved.path);
            return saved;
          };
      const cleanupWrittenAttachments = async (): Promise<void> => {
        if (options.media === undefined || writtenAttachmentPaths.length === 0) return;
        for (const relPath of writtenAttachmentPaths) {
          await rm(join(options.media.workspace, relPath), { force: true }).catch(() => undefined);
        }
      };

      const parsed = await parseAndFrameInboundEmail({
        raw,
        verifiedFrom: dkim.from,
        maxBodyChars: config.maxBodyChars,
        ...(config.attachments === undefined ? {} : { attachments: config.attachments }),
        ...(trackedWriter === undefined ? {} : { storeAttachment: trackedWriter }),
      });

      // 5. Admit into a fresh App side-thread; clean up saved attachments on deferral/error.
      const liveAppHost = options.appInboundEmail.current();
      if (liveAppHost === undefined) {
        await cleanupWrittenAttachments();
        deferredCapacity = true;
        journalEvent("email.inbound.deferred", { reason: "app-unavailable" });
        break;
      }

      let admission: InboundEmailAdmission;
      try {
        admission = await liveAppHost.admitInboundEmail({
          dedupeKey,
          subject: parsed.subject,
          text: parsed.promptText,
          ...(parsed.ownerNote === undefined ? {} : { ownerNote: parsed.ownerNote }),
          atMs: now(),
        });
      } catch (error) {
        await cleanupWrittenAttachments();
        throw error;
      }

      if (admission.status === "capacity" || admission.status === "stopped") {
        // Fail closed: remove any newly written attachments, do NOT advance watermark, do NOT mark \Seen.
        await cleanupWrittenAttachments();
        deferredCapacity = admission.status === "capacity";
        journalEvent("email.inbound.deferred", { reason: admission.status });
        break;
      }
      if (admission.duplicate) {
        // Duplicate admission did not reference these freshly written files; remove them to avoid leaks.
        await cleanupWrittenAttachments();
      }

      // 6. Durable admission succeeded: commit dedupe/watermark BEFORE best-effort postAction.
      await advanceWatermark(uid, dedupeKey);
      if (admission.duplicate) duplicates += 1;
      else admitted += 1;

      if (!signal?.aborted) {
        try {
          if (config.postAction === "seen") {
            await client.markSeen(uid);
          } else if (config.postAction === "move" && config.postActionMailbox !== undefined) {
            if (client.supportsMove) {
              await client.move(uid, config.postActionMailbox);
            } else {
              await client.copy(uid, config.postActionMailbox);
              await client.markDeleted(uid);
            }
          }
        } catch (error) {
          // Best-effort only: durable dedupe ensures we never re-admit this message on retry.
          reportFailure(error, "gateway.email.inbound");
        }
      }
    }
  } finally {
    await client.close().catch(() => undefined);
  }

  return { seeded: false, admitted, skipped, duplicates, deferredCapacity };
}

const MAX_POLL_BACKOFF_MS = 5 * 60_000;

/** Run the inbound IMAP poller until `context.abortSignal` fires, with capped backoff on errors. */
export async function runEmailInbound(options: EmailInboundOptions, context: Context): Promise<void> {
  const signal = context.abortSignal;
  const intervalMs = options.pollIntervalMs ?? options.config.pollIntervalSeconds * 1_000;
  let consecutiveFailures = 0;
  while (!signal?.aborted) {
    try {
      await pollEmailInboundOnce(options, context);
      consecutiveFailures = 0;
    } catch (error) {
      if (signal?.aborted) break;
      consecutiveFailures += 1;
      reportFailure(error, "gateway.email.inbound");
    }
    if (signal?.aborted) break;
    const waitMs = consecutiveFailures === 0
      ? intervalMs
      : Math.min(Math.max(intervalMs, MAX_POLL_BACKOFF_MS), intervalMs * (2 ** Math.min(consecutiveFailures - 1, 4)));
    try {
      await delay(waitMs, undefined, { signal });
    } catch {
      break;
    }
  }
}

import type { EmailImapConfig } from "../../types/config.js";
/**
 * Durable IMAP polling watermark and bounded dedupe state stored in the `email:state`
 * channel-state conversation (never an ordinary chat, never granted tool authority).
 */
import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";


export { EMAIL_STATE_SESSION_KEY } from "../../history/scope.js";

export const EMAIL_STATE_DOC_KIND = "nanobot.email-state";

export const EMAIL_STATE_LIMITS = Object.freeze({
  maxProcessedKeys: 512,
});

export type EmailStateDocument = {
  accountId: string;
  uidValidity: string | null;
  lastUid: number;
  /** Bounded FIFO of processed `email:<uidValidity>:<uid>` dedupe keys. */
  processedKeys: string[];
};

export const EmailStateDoc = defineDoc<EmailStateDocument>({
  kind: EMAIL_STATE_DOC_KIND,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    accountId: "",
    uidValidity: null,
    lastUid: 0,
    processedKeys: [],
  }),
  checkpointWhen: () => true,
});

export function emailAccountId(imap: EmailImapConfig): string {
  return createHash("sha256")
    .update(JSON.stringify([imap.host, imap.port, imap.user, imap.mailbox]))
    .digest("hex")
    .slice(0, 24);
}

export function emailDedupeKey(uidValidity: string, uid: number): string {
  return `email:${uidValidity}:${uid}`;
}

export function isValidEmailState(value: unknown): value is EmailStateDocument {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const doc = value as Record<string, unknown>;
  if (typeof doc.accountId !== "string") return false;
  if (doc.uidValidity !== null && (typeof doc.uidValidity !== "string" || !/^\d+$/.test(doc.uidValidity))) {
    return false;
  }
  if (typeof doc.lastUid !== "number" || !Number.isSafeInteger(doc.lastUid) || doc.lastUid < 0) {
    return false;
  }
  if (!Array.isArray(doc.processedKeys) || doc.processedKeys.length > EMAIL_STATE_LIMITS.maxProcessedKeys) {
    return false;
  }
  return doc.processedKeys.every((key) => typeof key === "string" && key.length > 0 && key.length <= 128);
}

export function recordProcessedEmailKey(doc: EmailStateDocument, key: string): void {
  if (!doc.processedKeys.includes(key)) {
    doc.processedKeys.push(key);
    while (doc.processedKeys.length > EMAIL_STATE_LIMITS.maxProcessedKeys) {
      doc.processedKeys.shift();
    }
  }
}

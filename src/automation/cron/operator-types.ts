import type { Context } from "@earendil-works/chord";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { CronActor, CronFoundation } from "./cron.js";

/** Bounds every value the owner operator surface renders, so one store-wide listing stays readable. */
export const CRON_OPERATOR_LIMITS = Object.freeze({
  maxJobIdChars: 64,
  maxListRows: 100,
  maxSessionKeyChars: 200,
  maxRequestKeyChars: 200,
  maxMessageChars: 4_000,
  maxNameChars: 200,
  /** One projected message line; the stored job keeps the whole text. */
  maxMessageLineChars: 300,
  /** One projected error or reason from a task, skip or delivery fault. */
  maxErrorLineChars: 400,
} as const);

/** One host-validated mapped ordinary chat that may own scheduled work. */
export interface CronOperatorOrigin {
  readonly sessionKey: string;
  readonly conversationId: ConversationId;
}

export interface CronOperatorOptions {
  readonly foundation: CronFoundation;
  /** The open Harness; the operator is reachable only after the runtime opened. */
  readonly harness: () => Harness;
  /** The host's current mapped ordinary chat sessions. Nothing else is a scheduling origin. */
  readonly origins: (context: Context) => Promise<readonly CronOperatorOrigin[]>;
}

/** The host's own owner spelling for one validated mapped chat: no wire value is trusted. */
export const cronOwnerFor = (sessionKey: string): CronActor => ({
  owner: { ownerId: sessionKey, sessionKey },
});

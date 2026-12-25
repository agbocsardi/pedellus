/**
 * Shared durable delivery record shapes for the channel-neutral cron/interruption outbox.
 * Pure records so recovery, channels and the cron host agree without cross-importing automation.
 */
export type CronDeliveryStatus =
  /** A routed job's result waiting for the host router's one durable decision; no channel sends it. */
  | "routing"
  /** Terminal in the origin: the router moved the full text to the route's target chat. */
  | "rerouted"
  | "pending"
  | "sending"
  | "unknown"
  | "withheld"
  | "delivered"
  | "failed"
  | "unauthorized";

export type CronDeliverySendIntent = {
  readonly text: string;
  readonly chunkIndex: number;
  readonly startedAt: number;
};

export type CronDeliveryRecord = {
  /** `cron:<jobId>:<scheduledAtMs>`; unique per occurrence. */
  readonly id: string;
  readonly sessionKey: string;
  readonly text: string;
  readonly createdAtMs: number;
  readonly status: CronDeliveryStatus;
  readonly nextChunkIndex: number;
  /** App-only fork anchor, present only for a real answer committed in the origin chat. */
  readonly appAnswerEntry?: number;
  /** Persisted Telegram chunk plan; absent with progress means the pre-rich legacy plan. */
  readonly telegramChunkPlan?: "rich-v1" | "legacy";
  readonly messageId?: number;
  readonly sendIntent?: CronDeliverySendIntent;
  readonly unknownSince?: number;
  /** Nonterminal missing-evidence hold; released by a fresh authenticated admission. */
  readonly withheldSince?: number;
  readonly settledAt?: number;
  readonly error?: string;
  /** The job's opt-in delivery route, present only while or after this record was routed. */
  readonly route?: { readonly name: string; readonly mode: "probe" | "direct" };
  /** The router's committed decision: where the record went and the fixed reason. */
  readonly routed?: CronDeliveryRouteDecision;
  /** On a target record: the origin session whose result this is. */
  readonly reroutedFrom?: string;
};

export type CronDeliveryRouteReason =
  | "reachable" | "unreachable" | "timeout" | "probe failed" | "direct"
  /** The route could not be used; the record stayed with its origin and a fault was recorded. */
  | "route unavailable";

export type CronDeliveryRouteDecision = {
  readonly to: "origin" | "target";
  readonly reason: CronDeliveryRouteReason;
  readonly decidedAt: number;
  /** The target session key, present when `to` is `target`. */
  readonly sessionKey?: string;
};

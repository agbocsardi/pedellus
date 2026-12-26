/**
 * Scheduled-result delivery of the Telegram adapter: the shared outbox drainer owns quarantine,
 * validation, the origin hold and revocation, and this module owns the chunked write-ahead send of
 * each stored record.
 *
 * A completed background result is sent as stored text: no submission, no preview, no model turn.
 * Every chunk has its own durable intent, so a crash mid-send leaves one ambiguous chunk instead of
 * a later scan sending an earlier one twice. Nothing here polls or admits owner input.
 */
import type { CronDeliveryRecord } from "../../types/cron-delivery.js";
import {
  createOutboxDrainer,
  type OriginAuthorization,
  type OutboxDrainer,
  type OutboxDeliveryResult,
} from "../outbox-drainer.js";
import { observeOperation } from "../../shared/diagnostics/observability.js";
import { chatIdForSession, type TelegramSession } from "./telegram-session.js";
import { TelegramApiError } from "./telegram-transport.js";
import type { TelegramDelivery } from "./telegram-delivery.js";

/** Concurrent scheduled deliveries; owner replies and acknowledgements have their own bounds. */
const MAX_SCHEDULED_ACTIVE = 4;
/** The outbox is scanned on the adapter's own cadence while it polls. */
const SCHEDULED_SCAN_INTERVAL_MS = 2_000;

/** Telegram's own checks of a pending outbox record: a present chunk cursor and a known chunk plan. */
export function scheduledRecordProblem(record: Readonly<Record<string, unknown>>): string | undefined {
  if (!Number.isSafeInteger(record.nextChunkIndex) || (record.nextChunkIndex as number) < 0) {
    return "delivery record has an invalid chunk cursor";
  }
  if (record.telegramChunkPlan !== undefined && record.telegramChunkPlan !== "legacy" &&
      record.telegramChunkPlan !== "rich-v1") return "delivery record has an invalid chunk plan";
  return undefined;
}

export interface TelegramScheduledOptions {
  readonly session: TelegramSession;
  /** The adapter's outbound send primitives, shared with owner replies. */
  readonly delivery: Pick<TelegramDelivery, "send" | "split">;
}

export interface TelegramScheduled {
  /** The shared drainer, so admission can release a withheld origin and report a fault. */
  readonly drainer: OutboxDrainer;
  /** Scan every owned session now and then on the adapter's own cadence; returns its stop function. */
  start(): () => void;
}

export function createTelegramScheduled(options: TelegramScheduledOptions): TelegramScheduled {
  const { session, delivery } = options;
  const outbox = session.gateway.cronOutbox;
  const signal = session.signal;

  const drainer = createOutboxDrainer<number>({
    outbox,
    context: session.context,
    cleanupContext: session.cleanupContext,
    decodeSession: (sessionKey) => chatIdForSession(sessionKey, session.identity),
    scopeOf: (chatId) => chatId,
    // The session key is only a candidate locator. Authorization comes from durable admission
    // evidence for this bot and private chat, rechecked against the live allowlist for every send.
    authorizeOrigin: (chatId): OriginAuthorization => {
      const binding = session.originOf(chatId);
      if (binding === undefined) return { status: "withheld", reason: "origin chat has no durable admission evidence" };
      if (!session.allows(binding.senderId)) return { status: "unauthorized" };
      return { status: "deliver" };
    },
    deliverRecord: (sessionKey, chatId, record) => deliver(sessionKey, chatId, record),
    validateRecord: scheduledRecordProblem,
    observe: (_sessionKey, chatId, record, run) => observeOperation("gateway.telegram.scheduled_delivery", {
      "chat.id": chatId, "delivery.id": record.id,
    }, () => run()),
    maxActive: MAX_SCHEDULED_ACTIVE,
    active: () => session.active(),
    label: "Telegram",
  });

  const clearScheduledIntent = (sessionKey: string, id: string) =>
    drainer.update(sessionKey, id, (entry) => {
      if (entry.status === "sending" || entry.sendIntent !== undefined) {
        entry.status = "pending";
        delete entry.sendIntent;
      }
    });

  const sendScheduledChunk = async (
    sessionKey: string,
    recordId: string,
    chatId: number,
    chunk: string,
    index: number,
  ): Promise<"sent" | "retry" | "stop"> => {
    try {
      const sent = await delivery.send(chatId, chunk, {
        throttle: session.transport.outbound,
        hooks: {
          before: async (text) => { await drainer.update(sessionKey, recordId, (entry) => {
            entry.status = "sending";
            entry.sendIntent = { text, chunkIndex: index, startedAt: Date.now() };
          }, session.context); },
          abandoned: async () => { await clearScheduledIntent(sessionKey, recordId); },
          accepted: async (messageId) => {
            await drainer.update(sessionKey, recordId, (entry) => {
              entry.status = "pending";
              delete entry.sendIntent;
              delete entry.unknownSince;
              entry.nextChunkIndex = Math.max(entry.nextChunkIndex, index + 1);
              if (index === 0) entry.messageId = messageId;
            });
          },
        },
      });
      return sent === undefined ? "retry" : "sent";
    } catch (error) {
      if (error instanceof TelegramApiError) {
        if (error.outcome === "unknown") {
          await drainer.markUnknown(sessionKey, recordId);
          return "stop";
        }
        if (error.outcome === "not-sent") {
          await clearScheduledIntent(sessionKey, recordId);
          return signal?.aborted ? "stop" : "retry";
        }
        if (error.status === 429) {
          await clearScheduledIntent(sessionKey, recordId);
          return "retry";
        }
        await drainer.markFailed(sessionKey, recordId, error.message);
        return "stop";
      }
      if (signal?.aborted) {
        // An in-flight request was abandoned; the write-ahead intent stays ambiguous.
        await drainer.markUnknown(sessionKey, recordId);
        return "stop";
      }
      await drainer.markFailed(sessionKey, recordId, "Telegram delivery failed");
      return "stop";
    }
  };

  /** Send one validated, authorized record chunk by chunk; every chunk has its own write-ahead intent. */
  const deliver = async (
    sessionKey: string,
    chatId: number,
    record: CronDeliveryRecord,
  ): Promise<OutboxDeliveryResult> => {
    const plan = record.telegramChunkPlan ?? (record.nextChunkIndex > 0 ? "legacy" : "rich-v1");
    if (record.telegramChunkPlan === undefined) {
      await drainer.update(sessionKey, record.id, (entry) => { entry.telegramChunkPlan = plan; }, session.context);
    }
    const chunks = delivery.split(record.text, plan);
    for (let index = record.nextChunkIndex; index < chunks.length; index++) {
      const result = await sendScheduledChunk(sessionKey, record.id, chatId, chunks[index]!, index);
      if (result !== "sent") return "kept";
      const next = (await outbox!.list(sessionKey, session.context)).find((entry) => entry.id === record.id);
      if (next === undefined) return "kept";
    }
    return "delivered";
  };

  return {
    drainer,
    start() {
      drainer.requestScan();
      const timer = setInterval(() => drainer.requestScan(), SCHEDULED_SCAN_INTERVAL_MS);
      return () => clearInterval(timer);
    },
  };
}

/**
 * Shared session-runtime primitives of the owner chat channels (Telegram, Discord, the app): which
 * admitted deliveries are in flight, which failed in this cycle and which are held for
 * reconciliation, how an input that a control forced ahead of itself is submitted, and how the
 * durable commits of one mutating control are expressed against a channel's own state document.
 *
 * Each channel keeps its own pending records, its own state document and its own delivery loop; this
 * module only holds what all three otherwise repeat. Nothing here dispatches: the control
 * coordinator drains after a command settles.
 */

import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { Conversation, Submission } from "@earendil-works/pi-durable";
import type { OwnerInputContent } from "../history/idle-rollover.js";
import type { ChannelGateway } from "./contracts.js";
import type { ControlLedger, ControlRecord, ControlStatus } from "./controls.js";

/** Consecutive failures after which a delivery is held for reconciliation instead of retried. */
export const MAX_DELIVERY_FAILURES = 10;

/** The bounded outcome of {@link DeliveryTracker.recordFailure}. */
export interface DeliveryFailure {
  /** Consecutive failures including this one, capped at the tracker's bound. */
  readonly count: number;
  /** Whether this failure reached the bound, so the channel must hold the delivery. */
  readonly held: boolean;
}

/**
 * In-flight, per-cycle-failed and failure-count tracking of one channel's pending deliveries.
 *
 * A delivery starts at most once at a time (`start`/`finish`), is skipped for the rest of the cycle
 * after a failure (`recordFailure`/`resetCycle`) and is held once its consecutive failures reach the
 * bound (`isHeld`), which the channel persists as its own terminal delivery status. The counters stay
 * bounded, so a permanently failing delivery cannot grow channel state.
 */
export class DeliveryTracker<K> {
  readonly #delivering = new Set<K>();
  readonly #failedThisCycle = new Set<K>();
  readonly #failureCounts = new Map<K, number>();
  readonly #maxFailures: number;

  constructor(maxFailures: number = MAX_DELIVERY_FAILURES) {
    if (!Number.isInteger(maxFailures) || maxFailures < 1) {
      // A bound of zero would hold every delivery before its first attempt.
      throw new RangeError(`maxFailures must be a positive integer, got ${String(maxFailures)}`);
    }
    this.#maxFailures = maxFailures;
  }

  isActive(key: K): boolean {
    return this.#delivering.has(key);
  }

  isSkippedThisCycle(key: K): boolean {
    return this.#failedThisCycle.has(key);
  }

  /** Consecutive failures of `key`, `0` when it has none. */
  failureCount(key: K): number {
    return this.#failureCounts.get(key) ?? 0;
  }

  isHeld(key: K): boolean {
    return this.failureCount(key) >= this.#maxFailures;
  }

  canDeliver(key: K): boolean {
    return !this.isActive(key) && !this.isSkippedThisCycle(key) && !this.isHeld(key);
  }

  /** Mark `key` in flight; `false` when it already is, so a second dispatch cannot double-send. */
  start(key: K): boolean {
    if (this.#delivering.has(key)) return false;
    this.#delivering.add(key);
    return true;
  }

  finish(key: K): void {
    this.#delivering.delete(key);
  }

  /** Reset the consecutive failures of a delivered key. */
  recordSuccess(key: K): void {
    this.#failureCounts.delete(key);
    this.#failedThisCycle.delete(key);
  }

  recordFailure(key: K): DeliveryFailure {
    const count = Math.min(this.failureCount(key) + 1, this.#maxFailures);
    this.#failureCounts.set(key, count);
    this.#failedThisCycle.add(key);
    return { count, held: count >= this.#maxFailures };
  }

  /** Skip `key` for the rest of this cycle without counting a failure (e.g. rate limit or unknown). */
  skipThisCycle(key: K): void {
    this.#failedThisCycle.add(key);
  }

  /** Start a new delivery cycle: nothing is skipped any more, failure counts are kept. */
  resetCycle(): void {
    this.#failedThisCycle.clear();
  }

  /** Drop every trace of `key`, for a delivery that was withdrawn or held. */
  forget(key: K): void {
    this.#failureCounts.delete(key);
    this.#failedThisCycle.delete(key);
  }

  /** Drop failure counts of keys that are no longer pending. */
  pruneFailures(liveKeys: ReadonlySet<K>): void {
    for (const key of this.#failureCounts.keys()) if (!liveKeys.has(key)) this.#failureCounts.delete(key);
  }

  get activeCount(): number {
    return this.#delivering.size;
  }
}

/** Everything {@link submitFlushedOwnerInput} needs from one channel. */
export interface FlushedOwnerInput<Key> {
  readonly gateway: ChannelGateway;
  /** The adapter's own commit context; submission is part of the adapter's life. */
  readonly context: Context;
  readonly sessionKey: string;
  /** The full prepared content: text plus every stored attachment. */
  readonly content: OwnerInputContent;
  /** The request ID the channel derives for this input. */
  readonly requestId: string;
  readonly key: Key;
  /** Submissions a control flush already placed, so the normal delivery path reuses that turn. */
  readonly earlySubmissions: Map<Key, Submission>;
  /** The channel's own busy-mode decision for this input. */
  readonly resolveWhenBusy: (conversation: Conversation) => Promise<"steer" | "followUp">;
}

/**
 * Submit an owner input that a control placed ahead of itself, exactly as the channel's normal
 * delivery path would: the same session lookup, idle rollover and busy mode. The submission is
 * recorded before it is returned, so the normal path answers that turn once instead of resubmitting.
 */
export async function submitFlushedOwnerInput<Key>(options: FlushedOwnerInput<Key>): Promise<Submission> {
  const conversation = await options.gateway.conversationFor(options.sessionKey, options.context);
  await options.gateway.beforeOwnerInput?.(options.sessionKey, conversation.id, options.content, options.context);
  const submission = await conversation.submit({
    type: "input",
    content: typeof options.content === "string" ? options.content : [...options.content],
    requestId: options.requestId,
    whenBusy: await options.resolveWhenBusy(conversation),
  }, options.context);
  options.earlySubmissions.set(options.key, submission);
  return submission;
}

/** Everything {@link createChannelControlLedger} needs from one channel. */
export interface ChannelControlLedgerOptions<Key, Scope, Doc, Record extends ControlRecord<Key, Scope>> {
  readonly readState: () => Doc;
  /** One commit of the channel's state document; its `context` decides what may abort it. */
  readonly mutateState: (mutate: (doc: Doc) => void, context?: Context) => Promise<unknown>;
  /** The adapter's commit context: admission and the effect are part of its life. */
  readonly adapterContext: Context;
  /** The mutable control record of `key`, or `undefined` when it is gone. */
  readonly findEntry: (doc: Doc, key: Key) => { status: ControlStatus } | undefined;
  /** Admitted plus unconfirmed records, for the admission bound. */
  readonly countUnresolved: (doc: Doc) => number;
  /** Commit the `admitted` record, its held acknowledgement and the channel's own bookkeeping. */
  readonly onAdmit: (doc: Doc, record: Record, ackText: string) => void;
  /** Commit `applied`; a `restart` also records who is owed a live confirmation. */
  readonly onApplied: (doc: Doc, record: Record) => void;
  /**
   * Rewrite and release a still-queued acknowledgement, or — when `lateRecord` is given and that
   * acknowledgement is already gone — queue one fresh notice instead, so no text is dropped and
   * none is emitted twice. `text` is `undefined` only to release the acknowledgement unchanged.
   */
  readonly onSettleNotice: (doc: Doc, key: Key, text: string | undefined, lateRecord?: Record) => void;
  /** Bound the channel's control log after a commit that can retire a record. */
  readonly onPrune?: (doc: Doc) => void;
  /** Queue one fixed notice for a control that was not admitted (busy gate, unresolved bound). */
  readonly onRefuse: (record: Record, text: string) => Promise<void>;
  /** Optional post-commit hook (e.g. `drain()`) for timer-driven `release` and `publishLate`. */
  readonly onSettled?: () => void;
  /** Bound of a rewritten acknowledgement or refusal; default 1 500. */
  readonly maxNoticeChars?: number;
  /** Bound of a late outcome notice; default 4 000. */
  readonly maxLateControlChars?: number;
}

/**
 * The {@link ControlLedger} of one channel, over its own state document.
 *
 * Admission, the applied record and the control log run in the adapter's context: they are part of
 * its life and abort with it. The outcome commits (release, refused, unconfirmed, late) run on a
 * context without the adapter's abort signal, so a shutdown still reports truthfully what became of
 * an admitted command instead of leaving it silently unresolved.
 */
export function createChannelControlLedger<Key, Scope, Doc, Record extends ControlRecord<Key, Scope>>(
  options: ChannelControlLedgerOptions<Key, Scope, Doc, Record>,
): ControlLedger<Key, Scope, Record> {
  const maxNotice = options.maxNoticeChars ?? 1_500;
  const maxLate = options.maxLateControlChars ?? 4_000;
  const cleanup = withoutAbortSignal(options.adapterContext);
  const bound = (text: string, limit: number): string => text.slice(0, limit);
  const setStatus = (doc: Doc, key: Key, status: ControlStatus): void => {
    const entry = options.findEntry(doc, key);
    if (entry !== undefined) entry.status = status;
  };

  return {
    status: (key) => options.findEntry(options.readState(), key)?.status,
    unresolved: () => options.countUnresolved(options.readState()),
    async admit(record, ackText) {
      await options.mutateState((doc) => {
        options.onAdmit(doc, record, ackText);
        options.onPrune?.(doc);
      }, options.adapterContext);
    },
    async markApplied(record) {
      await options.mutateState((doc) => {
        options.onApplied(doc, record);
        options.onPrune?.(doc);
      }, options.adapterContext);
    },
    async release(key, text) {
      await options.mutateState((doc) =>
        options.onSettleNotice(doc, key, text === undefined ? undefined : bound(text, maxNotice)), cleanup);
      options.onSettled?.();
    },
    async markRefused(record, text, late) {
      const lateRecord = late === true ? record : undefined;
      await options.mutateState((doc) => {
        setStatus(doc, record.key, "refused");
        options.onSettleNotice(doc, record.key, bound(text, maxNotice), lateRecord);
        options.onPrune?.(doc);
      }, cleanup);
      options.onSettled?.();
    },
    async markUnconfirmed(key, text, lateRecord) {
      await options.mutateState((doc) => {
        setStatus(doc, key, "unconfirmed");
        options.onSettleNotice(doc, key, bound(text, maxNotice), lateRecord);
      }, cleanup);
      options.onSettled?.();
    },
    async publishLate(record, text) {
      await options.mutateState((doc) =>
        options.onSettleNotice(doc, record.key, bound(text, maxLate), record), cleanup);
      options.onSettled?.();
    },
    refuse: (record, text) => options.onRefuse(record, text),
  };
}

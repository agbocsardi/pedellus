/**
 * Shared Durable task-runtime mechanics for background work (cron runs, workers, memory digestion
 * and episode summaries): waiting on a submitted turn without hanging on an unanswered run,
 * withdrawing a task-owned target conversation, and proving internal-result admission.
 *
 * Authority, outcome policy and record shapes stay in each task module.
 */
import type { Context } from "@earendil-works/chord";
import {
  InboxDoc,
  type ConversationHandle,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Submission,
  type SubmissionRecord,
  type Tx,
} from "@earendil-works/pi-durable";

/** A committing handle: a Harness, a Session conversation or a host's session line. */
export interface Committer {
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context): Promise<T>;
}

/**
 * The committing handle a background start needs for one conversation's documents. A tool call and
 * a host both commit conversation-scoped documents, so neither needs the full `Conversation` surface.
 */
export interface ConversationCommitter extends Committer {
  readonly id: ConversationId;
}

/**
 * `settled`: the submission reached `done` or `unanswered`. `ended`: the target went idle and a
 * confirmed withdrawal (`abort()` returned `"aborted"`) removed the still-queued input. `unresolved`:
 * the bounded wait ended without either proof — a persistent queued or placed-but-unanswered input,
 * or a withdrawal whose own outcome is unknown. The input may still run, so a caller must neither
 * report a failure nor retry as if it never happened.
 */
export type TurnWait =
  | { readonly kind: "settled"; readonly record: SubmissionRecord }
  | { readonly kind: "ended"; readonly record: SubmissionRecord }
  /** `record` is the last state read; undefined when no status read succeeded after admission. */
  | { readonly kind: "unresolved"; readonly record: SubmissionRecord | undefined };

/** Idle observations tolerated while a newly placed submission is still being answered. */
const TURN_WAIT_ROUNDS = 4;

const isSettled = (record: SubmissionRecord): boolean => record.status === "done" || record.status === "unanswered";

/**
 * Wait for a submitted turn, but also notice a run that ended without answering it. Durable's
 * default `afterFailedRun: "keep"` leaves the input queued, so waiting only on `submission.wait()`
 * would never finish. Once the target is idle, a still-queued input has no run left to answer it
 * and is withdrawn.
 *
 * Idle and the status read are not atomic with the withdrawal: a successor run may place (and even
 * answer) the input in between. The abort result is therefore authoritative, and any state other
 * than a confirmed withdrawal is re-read fresh: `settled` returns that settlement, and a placed
 * input is waited for again instead of being reported as unanswered. Only a confirmed withdrawal
 * is `ended`. Everything without proof stays `unresolved`: a rejected withdrawal, a status read or
 * wait that faults after admission, or a submission still queued or placed after the bounded
 * re-waits. The input may still run, so the caller must hold, not report a failure and not retry.
 * Only the caller's own cancellation (its context aborted) is rethrown.
 */
export async function waitForTurnAnswer(
  submission: Submission,
  conversation: Pick<ConversationHandle, "waitForIdle">,
  context: Context,
): Promise<TurnWait> {
  let record: SubmissionRecord | undefined;
  const cancelled = (): boolean => context.abortSignal?.aborted === true;
  const throwIfCancelled = (): void => {
    context.abortSignal?.throwIfAborted();
  };
  throwIfCancelled();
  /** A fresh status, or undefined when the read faults (an unknown, never a failure). */
  const readStatus = async (): Promise<SubmissionRecord | undefined> => {
    try {
      const value = await submission.status(context);
      throwIfCancelled();
      return value;
    } catch (error) {
      if (cancelled()) throw error;
      return undefined;
    }
  };
  for (let round = 0; round < TURN_WAIT_ROUNDS; round += 1) {
    throwIfCancelled();
    const settled = submission.wait(context).then(
      (value) => ({ kind: "settled" as const, record: value as SubmissionRecord }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );
    const idle = conversation.waitForIdle(context).then(
      () => ({ kind: "idle" as const }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );
    // A losing side may reject later; it must not become an unhandled rejection.
    void settled.catch(() => undefined);
    void idle.catch(() => undefined);
    const first = await Promise.race([settled, idle]);
    if (first.kind === "failed") {
      if (cancelled()) throw first.error;
      // The admitted input's state is unknown; a fresh read may still prove a settlement.
      const fresh = await readStatus();
      if (fresh !== undefined && isSettled(fresh)) return { kind: "settled", record: fresh };
      return { kind: "unresolved", record: fresh ?? record };
    }
    throwIfCancelled();
    if (first.kind === "settled") return first;
    const observed = await readStatus();
    if (observed === undefined) return { kind: "unresolved", record };
    record = observed;
    if (isSettled(record)) return { kind: "settled", record };
    if (record.status === "queued") {
      let outcome: Awaited<ReturnType<Submission["abort"]>> | undefined;
      let rejected = false;
      try {
        outcome = await submission.abort(context);
        throwIfCancelled();
      } catch (error) {
        if (cancelled()) throw error;
        rejected = true;
      }
      if (outcome === "aborted") return { kind: "ended", record };
      // Placed or settled since the read: trust only a fresh record.
      const fresh = await readStatus();
      if (fresh === undefined) return { kind: "unresolved", record };
      record = fresh;
      if (isSettled(record)) return { kind: "settled", record };
      // A rejected withdrawal is itself unknown: the input may still be queued or placed.
      if (rejected) return { kind: "unresolved", record };
    }
    // Placed by a successor run: wait for that run to answer it.
  }
  throwIfCancelled();
  return { kind: "unresolved", record: record ?? await readStatus() };
}

/**
 * Stop a task-owned target conversation's pending work with the native conversation abort (withdraw
 * queued inputs, abort its live non-background tasks). Best effort and scoped to that target only:
 * the caller's terminal commit still retires captured authority, so a target that somehow runs
 * again has none.
 */
export async function withdrawTargetWork(
  runtime: { conversation(id: ConversationId, context: Context): Promise<{ abort(context: Context): Promise<unknown> } | undefined> },
  target: ConversationId,
  context: Context,
): Promise<void> {
  try {
    const conversation = await runtime.conversation(target, context);
    if (conversation !== undefined) await conversation.abort(context);
  } catch {
    // A retired capture is the durable guarantee; this only stops extra work sooner.
  }
}

/** The entry kind and task id an internal result event is admitted as. */
export interface InternalResultIdentity {
  readonly kind: string;
  readonly taskId: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Admission proof for one task's internal result event in one exact conversation.
 *
 * Durable dedupes an input by request ID alone, not by entry kind, so an accepted submission or a
 * foreign entry under the same ID is not proof of delivery. The matcher binds the conversation and
 * expected identity once; each check then verifies only that exact entry or queued item.
 */
export class InternalResultMatcher {
  readonly #conversationId: ConversationId;
  readonly #expected: InternalResultIdentity;

  constructor(conversationId: ConversationId, expected: InternalResultIdentity) {
    this.#conversationId = conversationId;
    this.#expected = Object.freeze({ kind: expected.kind, taskId: expected.taskId });
  }

  /** The entry one submission has actually placed, if any. A queued input has none yet. */
  placedEntry(record: SubmissionRecord): EntryId | undefined {
    if (record.type !== "input") return undefined;
    if (record.status === "placed" || record.status === "done") return record.entry;
    return record.status === "unanswered" ? record.entry : undefined;
  }

  /** True only for this task's internal result entry in exactly this conversation. */
  matchesEntry(entry: EntryRecord | undefined): boolean {
    return entry !== undefined
      && entry.conversationId === this.#conversationId
      && entry.kind === this.#expected.kind
      && isRecord(entry.data)
      && entry.data.taskId === this.#expected.taskId;
  }

  /**
   * Verify a placed entry ID by committing a fresh read. A missing or foreign entry is not proof;
   * an unreadable one reads as no proof.
   */
  async matchesCommitted(committer: Committer, entryId: EntryId | undefined, context: Context): Promise<boolean> {
    if (entryId === undefined) return false;
    try {
      return this.matchesEntry(await committer.commit((tx) => tx.entry(entryId), context));
    } catch {
      return false;
    }
  }

  /**
   * Inside one commit: whether queued submission `id` waits in the conversation's inbox with exactly
   * this task's internal result entry. A queued input is not yet in the transcript; this only proves
   * the queued submission is ours, never that the result was delivered.
   */
  async matchesQueued(tx: Tx, id: SubmissionRecord["id"]): Promise<boolean> {
    const inbox = await tx.doc(InboxDoc, this.#conversationId);
    const item = inbox.items.find((candidate) => candidate.id === id);
    if (item === undefined || item.mode === "write") return false;
    const entry = item.entry as unknown;
    return isRecord(entry)
      && entry.kind === this.#expected.kind
      && isRecord(entry.data)
      && entry.data.taskId === this.#expected.taskId;
  }
}

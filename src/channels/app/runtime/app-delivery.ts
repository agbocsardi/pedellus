/**
 * App delivery: the loop that turns admitted pending work into durable output.
 *
 * One admitted owner input becomes one model submission with the same order, busy mode and prepared
 * content every channel uses: its preview, tool steps and presence stream as non-durable frames
 * while the run lasts, and its answer is committed once through the shared-answer group, which
 * settles exactly the inputs that commit answered. A held host notice is published as
 * `message{role:"notice"}` instead and never modelled.
 *
 * Admission lives in `app-commands.ts` and control admission in the shared coordinator; both only
 * enqueue. One delivery per thread reply slot runs at a time (at most eight per thread, eight notices
 * globally); a failing delivery is skipped for the rest of its scan cycle and held for
 * reconciliation after the shared failure bound, so a permanently broken one cannot grow channel
 * state.
 */
import type { Context, Draft } from "@earendil-works/chord";
import { withTelemetry } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { EMAIL_INBOUND_ENTRY_KIND } from "../../../types/entry-kinds.js";
import type { Conversation, ConversationId, EntryId, Submission } from "@earendil-works/pi-durable";
import type { TelemetrySpan } from "@earendil-works/pi-telemetry";
import { journalEvent, observeOperation } from "../../../shared/diagnostics/observability.js";
import { recoverMediaRejection } from "../../../media/context-repair.js";
import { activityForWire, absorbActivity, emptyActivity, type ActivityTally } from "../app-activity.js";
import { CALL_NOTES_PER_THREAD } from "../app-call-handback.js";
import { APP_LIMITS, APP_MAIN_THREAD, type AppActivityStep, type AppPendingInput } from "../app-protocol.js";
import type { AppSession } from "./app-session.js";
import { openThread } from "./app-threads.js";
import {
  appendEvent, appendMessage, boundNotice, hasEventId, MAX_NOTICE_CHARS, pruneAppControls, QUEUE_FULL,
  queueNotice, rememberAnswer, requestIdFor, sessionForThread, threadOf,
} from "./app-state.js";
import type { AppChannelState } from "./app-state.js";
import type { ModelFailureReason } from "../../generated/protocol-v2.js";
import { DeliveryTracker, MAX_DELIVERY_FAILURES } from "../../session-runtime.js";
import {
  createPreviewWatcher, firstInput, isLiveGenerating, resolveOwnerBusyMode, resolveSharedDeliveryGroup,
  type LiveView, type SubmissionSlot,
} from "../../turn-runtime.js";

const PREVIEW_COALESCE_MS = 700;
/** Tool steps are coalesced like previews; the first change of a turn goes out at once. */
const ACTIVITY_COALESCE_MS = 400;
/** Entries read per transcript page while deriving a turn's activity steps or interim messages. */
const ACTIVITY_SCAN_PAGE = 200;

/** One committed pre-final assistant commentary entry from a multi-round run. */
type InterimAssistantMessage = {
  readonly entryId: EntryId;
  readonly text: string;
  readonly at: string;
};

/** Stable durable message id for one committed assistant entry in a thread. */
function answerIdFor(thread: string, entryId: number): string {
  return thread === APP_MAIN_THREAD ? `answer:${entryId}` : `answer:${thread}:${entryId}`;
}

/** Public assistant text blocks only: never thinking, tool calls or tool results. */
function assistantPublicText(message: AssistantMessage | undefined): string {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content.flatMap((part) => part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("");
}

/** ISO timestamp from an assistant entry's own clock when valid, falling back to adapter time. */
function assistantEntryIso(message: AssistantMessage, fallbackMs: number): string {
  const ts = (message as { readonly timestamp?: unknown }).timestamp;
  if (typeof ts === "number" && Number.isFinite(ts)) {
    const date = new Date(ts);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

/**
 * Extract committed interim assistant commentary from a page of transcript entries.
 * While a run is live (`beforeAnswer === undefined`), only `stopReason === "toolUse"` entries are
 * eligible so the final answer is never published early without its `key` and `steps`. At
 * settlement (`beforeAnswer !== undefined`), any committed non-aborted/non-error assistant entry
 * strictly before `beforeAnswer` is included.
 */
function collectInterimMessages(
  entries: readonly { readonly id: EntryId; readonly conversationId: ConversationId; readonly kind: string; readonly model?: readonly unknown[] }[],
  conversationId: ConversationId,
  beforeAnswer: EntryId | undefined,
  fallbackMs: number,
  out: InterimAssistantMessage[],
): void {
  for (const entry of entries) {
    if (entry.conversationId !== conversationId) continue;
    if (beforeAnswer !== undefined && entry.id >= beforeAnswer) continue;
    if (entry.kind !== AssistantEntry.kind) continue;
    const message = entry.model?.[0] as AssistantMessage | undefined;
    if (message?.role !== "assistant") continue;
    const stop = (message as { readonly stopReason?: unknown }).stopReason;
    if (beforeAnswer === undefined) {
      if (stop !== "toolUse") continue;
    } else if (stop === "aborted" || stop === "error") {
      continue;
    }
    const text = assistantPublicText(message);
    if (text.trim() === "") continue;
    out.push({ entryId: entry.id, text, at: assistantEntryIso(message, fallbackMs) });
  }
}

/**
 * Scan committed transcript entries of a run for tool steps and/or interim assistant commentary.
 * Walks one bounded page at a time; keeps only bounded tool metadata and public assistant text.
 */
async function scanRunEntries(
  conversation: Conversation,
  conversationId: ConversationId,
  from: EntryId,
  to: EntryId | undefined,
  options: {
    readonly activity: boolean;
    readonly interim: boolean;
    readonly beforeAnswer?: EntryId;
    readonly fallbackMs: number;
  },
  context: Context,
): Promise<{ readonly tally: ActivityTally; readonly interim: InterimAssistantMessage[]; readonly nextFrom: EntryId | undefined }> {
  const tally = emptyActivity();
  const interim: InterimAssistantMessage[] = [];
  let minEntryId: number | undefined = from;
  let nextFrom: EntryId | undefined;
  while (minEntryId !== undefined) {
    const page = await conversation.commit((tx) => tx.scanEntries({
      conversationId,
      minEntryId: minEntryId as EntryId,
      order: "ascending",
      ...(to === undefined ? {} : { maxEntryId: to }),
    }, ACTIVITY_SCAN_PAGE), context);
    const scoped = page.items.filter((entry) => entry.conversationId === conversationId);
    if (options.activity) absorbActivity(tally, scoped, APP_LIMITS.activityToolChars);
    if (options.interim) collectInterimMessages(scoped, conversationId, options.beforeAnswer, options.fallbackMs, interim);
    const last = page.items.at(-1)?.id;
    if (last !== undefined) nextFrom = (last + 1) as EntryId;
    minEntryId = page.items.length < ACTIVITY_SCAN_PAGE || last === undefined ? undefined : last + 1;
  }
  return { tally, interim, nextFrom };
}

export interface AppDelivery {
  /** Dispatch every deliverable pending input and notice of the current committed state. */
  drain(): void;
  /** Queue one bounded host notice through the same durable pending queue every reply uses. */
  admitNotice(thread: string, key: string, text: string, limit?: number): Promise<void>;
  /** The busy mode an admitted input is submitted with; the control flush path shares it. */
  submissionMode(conversation: Conversation, current: AppPendingInput): Promise<"steer" | "followUp">;
  /** Submissions a control flush already placed, so a delivery answers that turn once. */
  readonly earlySubmissions: Map<string, Submission>;
  /** Start a new delivery cycle: nothing stays skipped for a failure of the previous one. */
  resetCycle(): void;
  /** Await every delivery in flight when the adapter stops. */
  settle(): Promise<unknown>;
}

export function createAppDelivery(session: AppSession): AppDelivery {
  const { gateway, now, files, order } = session;
  const adapterContext = session.context;
  const cleanupContext = session.cleanupContext;
  const signal = session.signal;
  const stopped = (): boolean => session.stopped();
  const mutateState = session.mutateState;
  /** The last committed copy of the app state document; every read is of the current commit. */
  const state = (): AppChannelState => session.state();
  /** In-flight, per-cycle-failed and held state of every pending delivery. */
  const tracker = new DeliveryTracker<string>(MAX_DELIVERY_FAILURES);
  /** Submissions a control flush placed ahead of itself, reused by their own delivery. */
  const earlySubmissions = new Map<string, Submission>();
  const active = new Set<Promise<void>>();
  const activeReplies = new Map<string, number>();
  let activeNotices = 0;

  // ── Delivery of admitted work ─────────────────────────────────────────────

  const drain = (): void => {
    if (stopped() || !session.ready()) return;
    // A thread's notices keep admission order behind an acknowledgement that is still held, so a
    // later notice can never overtake a control's outcome in the same thread.
    const heldThreads = new Set<string>();
    for (const item of [...state().pending]) {
      const notice = item.notice === true;
      const thread = threadOf(item);
      if (item.hold === true) {
        heldThreads.add(thread);
        continue;
      }
      if (item.held === true) continue;
      if (notice && heldThreads.has(thread)) continue;
      if (notice ? activeNotices >= 8 : (activeReplies.get(thread) ?? 0) >= 8) continue;
      // A gated thread holds its inputs; a notice is never a model submission, so it still goes out.
      if (!notice && (session.gated(thread) || session.archiving(thread))) continue;
      if (!tracker.canDeliver(item.key)) continue;
      tracker.start(item.key);
      if (notice) activeNotices += 1;
      else activeReplies.set(thread, (activeReplies.get(thread) ?? 0) + 1);
      const slot = order.beginSubmission(thread);
      const task = observeOperation("gateway.app.delivery", {
        "send.key": item.key, notice, "queue.depth": state().pending.length,
        attempt: tracker.failureCount(item.key) + 1,
      }, (trace) => deliver(item, slot, trace)).catch(async () => {
        await holdFailedDelivery(item.key).catch(() => undefined);
      }).finally(() => {
        slot.release();
        if (notice) activeNotices -= 1;
        else {
          const remaining = (activeReplies.get(thread) ?? 1) - 1;
          if (remaining === 0) activeReplies.delete(thread);
          else activeReplies.set(thread, remaining);
        }
        active.delete(task);
        tracker.finish(item.key);
        if (!stopped()) drain();
      });
      active.add(task);
    }
  };

  /** The request IDs of this thread's admitted owner inputs, read just before a busy-mode decision. */
  const ownerRequestIds = (thread: string): string[] => state().pending
    .filter((candidate) => candidate.notice !== true && threadOf(candidate) === thread)
    .map((candidate) => requestIdFor(candidate.key));

  const submissionMode = (conversation: Conversation, current: AppPendingInput): Promise<"steer" | "followUp"> =>
    resolveOwnerBusyMode(conversation, current.whenBusy, ownerRequestIds(threadOf(current)), adapterContext);

  const deliver = async (item: AppPendingInput, slot: SubmissionSlot, trace: TelemetrySpan): Promise<void> => {
    const thread = threadOf(item);
    if (item.notice === true) {
      const id = `notice:${item.key}#${item.noticeSeq ?? item.admittedAtMs}`;
      let appended = false;
      let closedHandback = false;
      await mutateState((doc) => {
        if (!doc.pending.some((entry) => entry.key === item.key)) return;
        // Publish, retain passive context, and retire in one transaction. No replay can append a
        // second notice even if its event has aged out of the cursor log since the first commit.
        retireNotice(doc, item.key);
        if (hasEventId(doc, id)) return; // Older versions could append before retiring.
        if (item.callHandback !== undefined && !openThread(doc, thread)) {
          closedHandback = true;
          return;
        }
        const atMs = now();
        appendMessage(doc, {
          event: "message", thread, id, role: "notice", text: item.text, at: new Date(atMs).toISOString(),
        });
        const summary = item.callHandback?.summary;
        if (summary !== undefined) {
          doc.callSummaries ??= {};
          const notes = doc.callSummaries[thread] ?? [];
          doc.callSummaries[thread] = [...notes, { title: item.callHandback!.title, summary, atMs }]
            .slice(-CALL_NOTES_PER_THREAD);
        }
        appended = true;
      });
      tracker.recordSuccess(item.key);
      earlySubmissions.delete(item.key);
      if (closedHandback) journalEvent("app.voice.handback_skipped", { reason: "source_closed" });
      session.publish();
      if (appended) session.notifyPush(thread);
      return;
    }
    await observeOperation("gateway.app.queue", {}, () => slot.prior, trace);
    if (!state().pending.some((entry) => entry.key === item.key)) return;
    const conversation = await observeOperation("gateway.app.conversation", {},
      () => gateway.conversationFor(sessionForThread(thread), adapterContext), trace);
    trace.setAttributes({ "conversation.id": conversation.id });
    const requestId = requestIdFor(item.key);
    let submissionId: number | undefined;
    let watchStopped = false;
    // Live activity: the run's tool steps, derived from its committed transcript entries and sent
    // as non-durable events whenever they change (protocol v2, "Activity").
    let activityFrom: EntryId | undefined;
    let activityTimer: ReturnType<typeof setTimeout> | undefined;
    let activityWork: Promise<void> | undefined;
    let activityDirty = false;
    let activitySent: string | undefined;
    // Live interim commentary: committed `toolUse` assistant rounds with public text are persisted
    // immediately as separate durable messages so they survive follow-ups, later rounds and reloads.
    let interimCursor: EntryId | undefined;
    let interimWork: Promise<void> | undefined;
    let interimDirty = false;
    const publishPreview = async (text: string): Promise<void> => {
      if (text.trim() === "" || signal?.aborted) return;
      // A preview must fit one frame; the final message carries the whole answer, so a cut is honest.
      let shown = text;
      let frame = JSON.stringify({ type: "event", event: "preview", thread, key: item.key, text: shown });
      for (let bytes = Buffer.byteLength(frame); bytes > APP_LIMITS.frameBytes && shown.length > 0;
        bytes = Buffer.byteLength(frame)) {
        // Estimate the cut in code units, then recheck the serialized UTF-8 byte count.
        const excessUnits = Math.ceil((bytes - APP_LIMITS.frameBytes) * shown.length / bytes);
        shown = shown.slice(0, Math.max(0, shown.length - Math.max(64, excessUnits)));
        if (shown.length > 0 && /[\uD800-\uDBFF]/u.test(shown.at(-1) ?? "")) shown = shown.slice(0, -1);
        frame = JSON.stringify({ type: "event", event: "preview", thread, key: item.key, text: shown });
      }
      session.broadcast(frame);
    };
    const sendActivity = (wire: { steps: AppActivityStep[]; omitted?: number }): void => {
      const signature = JSON.stringify(wire);
      if (signature === activitySent) return;
      activitySent = signature;
      const frame = JSON.stringify({ type: "event", event: "activity", thread, key: item.key, ...wire });
      session.broadcast(frame);
    };
    const publishActivity = async (): Promise<void> => {
      const from = activityFrom;
      if (from === undefined || watchStopped || signal?.aborted) return;
      const { tally } = await scanRunEntries(
        conversation, conversation.id, from, undefined,
        { activity: true, interim: false, fallbackMs: now() }, adapterContext,
      );
      if (watchStopped || signal?.aborted) return;
      const wire = activityForWire(tally, APP_LIMITS.maxActivitySteps);
      if (wire.steps.length > 0) sendActivity(wire);
    };
    const queueActivity = (): void => {
      if (watchStopped || signal?.aborted || activityFrom === undefined) return;
      activityDirty = true;
      if (activityTimer !== undefined || activityWork !== undefined) return;
      activityTimer = setTimeout(() => {
        activityTimer = undefined;
        activityDirty = false;
        activityWork = publishActivity().catch(() => undefined).finally(() => {
          activityWork = undefined;
          if (activityDirty && !watchStopped && !signal?.aborted) queueActivity();
        });
      }, activitySent === undefined ? 0 : ACTIVITY_COALESCE_MS);
      activityTimer.unref?.();
    };
    const stopActivity = async (): Promise<void> => {
      if (activityTimer !== undefined) {
        clearTimeout(activityTimer);
        activityTimer = undefined;
      }
      activityDirty = false;
      await activityWork;
    };
    const publishInterim = async (): Promise<void> => {
      const from = interimCursor ?? activityFrom;
      if (from === undefined || watchStopped || signal?.aborted) return;
      const scanned = await scanRunEntries(
        conversation, conversation.id, from, undefined,
        { activity: false, interim: true, fallbackMs: now() }, adapterContext,
      );
      if (scanned.nextFrom !== undefined) interimCursor = scanned.nextFrom;
      if (scanned.interim.length === 0 || watchStopped || signal?.aborted) return;
      await persistInterim(thread, scanned.interim);
    };
    const queueInterim = (): void => {
      if (watchStopped || signal?.aborted || (interimCursor ?? activityFrom) === undefined) return;
      interimDirty = true;
      if (interimWork !== undefined) return;
      interimDirty = false;
      interimWork = publishInterim().catch(() => undefined).finally(() => {
        interimWork = undefined;
        if (interimDirty && !watchStopped && !signal?.aborted) queueInterim();
      });
    };
    const stopInterim = async (): Promise<void> => {
      interimDirty = false;
      await interimWork;
    };
    const resolveRunStart = async (answerEntry?: EntryId): Promise<EntryId | undefined> => {
      if (activityFrom !== undefined) return activityFrom;
      if (answerEntry !== undefined) {
        const pending = state().pending
          .filter((candidate) => candidate.notice !== true && threadOf(candidate) === thread)
          .map((candidate) => ({ key: candidate.key, requestId: requestIdFor(candidate.key) }));
        const entry = await conversation.commit(async (tx) => {
          const group = await resolveSharedDeliveryGroup(tx, conversation.id, pending, answerEntry);
          const ownerKey = group.owner ?? item.key;
          const record = await tx.submissionByRequest(conversation.id, requestIdFor(ownerKey));
          return record?.type === "input" ? record.entry : undefined;
        }, adapterContext);
        if (entry !== undefined) return entry;
      }
      const record = await conversation.commit((tx) => tx.submissionByRequest(conversation.id, requestId), adapterContext);
      return record?.type === "input" ? record.entry : undefined;
    };
    /**
     * One fresh scan of the run's entries at settlement: derives both the complete tool step list
     * and any committed interim assistant commentary not yet persisted (e.g., fast tool rounds or
     * restart recovery).
     */
    const finalRunSummary = async (
      answer: EntryId,
    ): Promise<{
      readonly steps: { steps: AppActivityStep[]; omitted?: number } | undefined;
      readonly interim: readonly InterimAssistantMessage[];
    }> => {
      const from = await resolveRunStart(answer);
      if (from === undefined) return { steps: undefined, interim: [] };
      const { tally, interim } = await scanRunEntries(
        conversation, conversation.id, from, answer,
        { activity: true, interim: true, beforeAnswer: answer, fallbackMs: now() }, adapterContext,
      );
      const wire = activityForWire(tally, APP_LIMITS.maxActivitySteps);
      return { steps: wire.steps.length === 0 ? undefined : wire, interim };
    };
    const syncStatus = (view: { docs: Record<string, unknown> }, queued = false): void => {
      const live = view.docs["pi.live"] as Parameters<typeof isLiveGenerating>[0];
      const inbox = view.docs["pi.inbox"] as { items?: unknown[] } | undefined;
      if (live?.run === undefined) {
        session.broadcastStatus(thread, queued || (inbox?.items?.length ?? 0) > 0 ? "queued" : "idle");
        return;
      }
      session.broadcastStatus(thread, isLiveGenerating(live) ? "thinking" : "tool");
    };
    const refreshStatus = () => conversation.commit(async (tx) => {
      syncStatus({ docs: {
        "pi.live": await tx.doc(LiveDoc, conversation.id),
        "pi.inbox": await tx.doc(InboxDoc, conversation.id),
      } });
    }, adapterContext);
    // One preview per run: the run's first input owns the single live preview and activity stream.
    const watcher = await createPreviewWatcher({
      conversation,
      context: adapterContext,
      delayMs: PREVIEW_COALESCE_MS,
      publish: publishPreview,
      onFrame(view, frame) {
        syncStatus(view, submissionId === undefined);
        if (!frame.inRun) return;
        // The run's first entry bounds its activity and interim-message scans.
        if (frame.live?.run?.first !== undefined) activityFrom = frame.live.run.first as EntryId;
        if (frame.ownsRun) {
          queueActivity();
          queueInterim();
        }
      },
      ...(signal === undefined ? {} : { signal }),
    });
    const stopPreviewWatch = async (): Promise<void> => {
      if (watchStopped) return;
      watchStopped = true;
      try {
        await watcher.stop();
      } finally {
        await stopActivity();
        await stopInterim();
      }
    };
    try {
      let submission = earlySubmissions.get(item.key);
      earlySubmissions.delete(item.key);
      if (submission === undefined) {
        const whenBusy = await submissionMode(conversation, item);
        // Recheck after the last await before submitting. Archive retires unsubmitted input;
        // a native submission may still settle after archive and must not be submitted again.
        if (session.archiving(thread) || !openThread(state(), thread)) {
          const existing = await conversation.commit((tx) => tx.submissionByRequest(conversation.id, requestId), adapterContext);
          if (existing === undefined) return;
          submission = await gateway.harness?.submission(existing.id, adapterContext);
          if (submission === undefined) return;
        } else {
          // The same content shape Telegram submits: text plus labeled metadata, images natively.
          const content = await observeOperation("gateway.app.attachments", {},
            () => files.prepare(item.attachments, item.text, signal), trace);
          await gateway.beforeOwnerInput?.(sessionForThread(thread), conversation.id, content, adapterContext);
          submission = await conversation.submit({
            type: "input",
            content,
            requestId,
            whenBusy,
            ...(item.emailInbound === undefined
              ? {}
              : { entry: { kind: EMAIL_INBOUND_ENTRY_KIND, data: { emailInbound: item.emailInbound } } }),
          }, withTelemetry(trace, adapterContext));
        }
      }
      slot.release();
      submissionId = submission.id;
      watcher.setSubmission(submission.id);
      const initialLive = watcher.value.docs["pi.live"] as LiveView;
      const initialInputs = initialLive?.run?.inputs;
      if (initialInputs !== undefined && initialInputs.includes(submission.id) && initialLive?.run?.first !== undefined) {
        activityFrom = initialLive.run.first as EntryId;
        if (submission.id === firstInput(initialInputs)) queueInterim();
      }
      syncStatus(watcher.value);
      trace.setAttributes({ "submission.id": submission.id });
      let settled = await observeOperation("gateway.app.settlement", { "submission.id": submission.id },
        () => submission.wait(adapterContext), trace);
      if (settled.status === "unanswered" && settled.reason === "model_error") {
        const recovered = await recoverMediaRejection(conversation, settled, withTelemetry(trace, adapterContext), {
          onContinueSubmission: (continueId) => {
            submissionId = continueId;
            watcher.setSubmission(continueId);
            syncStatus(watcher.value);
          },
        });
        if (recovered !== undefined) settled = recovered;
      }
      trace.setAttributes({ status: settled.status });
      await stopPreviewWatch();
      if (settled.status !== "done" || (settled.type !== "input" && settled.type !== "continue")) {
        // A native abort or a queued reset deliberately ends the turn; it is not a failure to report.
        const intentional = settled.status === "unanswered" &&
          (settled.reason === "aborted" || settled.reason === "reset");
        if (!intentional) {
          trace.setStatus({ status: "error" });
          session.broadcastStatus(thread, "error");
        }
        // Preserve any committed `toolUse` commentary from before the interruption or failure.
        const from = await resolveRunStart();
        if (from !== undefined) {
          const scanned = await scanRunEntries(
            conversation, conversation.id, from, undefined,
            { activity: false, interim: true, fallbackMs: now() }, adapterContext,
          );
          await persistInterim(thread, scanned.interim);
        }
        await settleOne(item, intentional ? "aborted" : "failed",
          settled.status === "unanswered" && settled.reason === "model_error" ? modelFailureReason(settled.detail) : undefined);
        await refreshStatus();
        return;
      }
      const answer = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), adapterContext);
      const message = answer?.model?.[0] as AssistantMessage | undefined;
      const answerText = assistantPublicText(message);
      const text = answerText.trim() === "" ? "The assistant returned no text response." : answerText;
      // The final complete step list goes out before the answer, which carries it too.
      const { steps, interim } = await finalRunSummary(settled.answer);
      if (steps !== undefined) sendActivity(steps);
      await settleShared(thread, conversation, settled.answer, text, steps, interim);
      await refreshStatus();
    } finally {
      await stopPreviewWatch();
    }
  };

  /** A failed or aborted settlement settles exactly this key; failures are never grouped by text. */
  const settleOne = async (
    item: AppPendingInput, outcome: "failed" | "aborted", reason?: ModelFailureReason,
  ): Promise<void> => {
    await mutateState((doc) => {
      if (!doc.pending.some((entry) => entry.key === item.key && entry.notice !== true)) return;
      appendEvent(doc, {
        event: "settled", thread: threadOf(item), key: item.key, outcome, ...(reason === undefined ? {} : { reason }),
      });
      doc.pending = doc.pending.filter((entry) => entry.key !== item.key);
    }, cleanupContext);
    tracker.recordSuccess(item.key);
    session.publish();
  };

  /**
   * Append committed interim assistant commentary idempotently under each entry's stable answer
   * id, without a `key` or `steps` (the final answer carries those). Checked against both the
   * cursor log and `answerAnchors` so retention trimming never causes a duplicate on replay.
   */
  const persistInterim = async (
    thread: string,
    messages: readonly InterimAssistantMessage[],
  ): Promise<void> => {
    if (messages.length === 0) return;
    let appended = false;
    await mutateState((doc) => {
      for (const msg of messages) {
        const id = answerIdFor(thread, msg.entryId);
        if (hasEventId(doc, id) || doc.answerAnchors?.[id] !== undefined) continue;
        rememberAnswer(doc, id, thread, msg.entryId);
        appendMessage(doc, {
          event: "message",
          thread,
          id,
          role: "assistant",
          text: msg.text,
          at: msg.at,
        });
        appended = true;
      }
    }, cleanupContext);
    if (appended) session.publish();
  };

  /**
   * The shared-answer commit: inside one transaction, re-derive every pending input this committed
   * answer settled, append any remaining interim assistant messages and the final assistant message
   * once (attributed to the earliest submission's key) and one `settled{answered}` per key, then
   * retire them all. Serialized by the state commit, it is idempotent: a sibling that settles later
   * finds its record already retired and stays silent, and a crash before the commit replays it
   * exactly once.
   */
  const settleShared = async (
    thread: string,
    conversation: Conversation,
    answerEntry: number,
    answerText: string,
    steps?: { steps: AppActivityStep[]; omitted?: number },
    interim: readonly InterimAssistantMessage[] = [],
  ): Promise<void> => {
    let appended = false;
    let retiredKeys: readonly string[] = [];
    await mutateState(async (doc, tx) => {
      const group = await resolveSharedDeliveryGroup(tx, conversation.id, doc.pending
        .filter((candidate) => candidate.notice !== true && threadOf(candidate) === thread)
        .map((candidate) => ({ key: candidate.key, requestId: requestIdFor(candidate.key) })), answerEntry);
      retiredKeys = group.keys;
      const retired = new Set(group.keys);
      const answerId = answerIdFor(thread, answerEntry);
      if (group.keys.length > 0 && !hasEventId(doc, answerId)) {
        for (const msg of interim) {
          const interimId = answerIdFor(thread, msg.entryId);
          if (hasEventId(doc, interimId) || doc.answerAnchors?.[interimId] !== undefined) continue;
          rememberAnswer(doc, interimId, thread, msg.entryId);
          appendMessage(doc, {
            event: "message",
            thread,
            id: interimId,
            role: "assistant",
            text: msg.text,
            at: msg.at,
          });
        }
        rememberAnswer(doc, answerId, thread, answerEntry);
        appendMessage(doc, {
          event: "message",
          thread,
          id: answerId,
          role: "assistant",
          text: answerText,
          at: new Date(now()).toISOString(),
          ...(group.owner === undefined ? {} : { key: group.owner }),
          ...(steps === undefined ? {} : { steps: steps.steps, ...(steps.omitted === undefined ? {} : { omitted: steps.omitted }) }),
        });
        for (const key of group.keys) {
          appendEvent(doc, { event: "settled", thread, key, outcome: "answered" });
        }
        appended = true;
      }
      doc.pending = doc.pending.filter((entry) => !retired.has(entry.key));
      pruneAppControls(doc);
    }, cleanupContext);
    for (const key of retiredKeys) {
      tracker.recordSuccess(key);
      earlySubmissions.delete(key);
    }
    session.publish();
    if (appended) session.notifyPush(thread);
  };

  /** A repeatedly failing delivery is held for inspection, exactly like the other channels. */
  async function holdFailedDelivery(key: string): Promise<void> {
    const failure = tracker.recordFailure(key);
    if (!failure.held) return;
    // A held delivery is withdrawn from the tracker: its durable record says what happened, and only
    // an operator can put it back, which starts a fresh attempt.
    tracker.forget(key);
    await mutateState((doc) => {
      const item = doc.pending.find((entry) => entry.key === key);
      if (item !== undefined) item.held = true;
    }, cleanupContext).catch(() => undefined);
    console.warn(`App delivery for ${key} is held after ${failure.count} failure(s); inspect the app channel state.`);
  }

  /**
   * Queue one bounded host notice through the same durable pending queue every reply uses. A key
   * already queued is left alone, so a repeated command never queues a second receipt.
   */
  const admitNotice = async (
    thread: string, key: string, text: string, limit = MAX_NOTICE_CHARS,
  ): Promise<void> => {
    await mutateState((doc) => {
      if (doc.pending.some((entry) => entry.key === key)) return;
      if (doc.pending.length >= APP_LIMITS.maxPending) throw new Error(QUEUE_FULL);
      queueNotice(doc, key, thread, boundNotice(text, limit), now());
    });
    drain();
  };

  const retireNotice = (doc: Draft<AppChannelState>, key: string): void => {
    doc.pending = doc.pending.filter((entry) => entry.key !== key);
    // A delivered terminal report keeps its record (bounded) so a replayed request id is answered
    // from it and never runs the command again.
    const entry = doc.controls.find((item) => item.key === key);
    if (entry !== undefined && (entry.status === "unconfirmed" || entry.status === "refused")) {
      doc.reportedControls = [...(doc.reportedControls ?? []).filter((item) => item !== key), key];
    }
    pruneAppControls(doc);
  };

  return {
    drain,
    admitNotice,
    submissionMode,
    earlySubmissions,
    resetCycle: () => tracker.resetCycle(),
    settle: () => Promise.allSettled([...active]),
  };
}

/**
 * The owner-facing class of a model failure, from Durable's `model_error` detail (the provider's
 * error text). Only the class reaches the app; the provider text itself never does.
 */
function modelFailureReason(detail: unknown): ModelFailureReason {
  const text = typeof detail === "string" ? detail : "";
  if (/insufficient_quota|quota|usage.?limit|billing|out of budget|credit balance/i.test(text)) return "quota";
  if (/(?<![a-z0-9])(?:401|403)(?![a-z0-9])|unauthori[sz]ed|forbidden|authentication|invalid.{0,20}(?:api.?key|token)|expired/i.test(text)) return "auth";
  if (/rate.?limit|too many requests|(?<![a-z0-9])429(?![a-z0-9])/i.test(text)) return "rate_limit";
  return "model";
}

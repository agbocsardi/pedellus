import {
  AssistantEntry, LiveDoc, UserEntry,
  type CommitPublication, type ConversationId, type EntryId, type LiveState, type SubmissionId,
} from "@earendil-works/pi-durable";
import type { AppChannelState } from "./app-state.js";
import type { VoiceCalls } from "./app-voice.js";
import { APP_MAIN_THREAD } from "../app-protocol.js";
import { CALL_SUMMARY_SCAN_ENTRIES, callExcerpt, type CallExcerpt } from "../app-call-handback.js";
import { liveGenerationText } from "../../turn-runtime.js";

/** Observe exact native run transitions, not transcript windows (which also hold native work). */
export function createCallFeed({
  thread, conversationId, stateId, appStateKind, watermark, live, placed, doc, requestIdFor, calls, recap,
}: {
  thread: string;
  conversationId: ConversationId;
  stateId: ConversationId;
  appStateKind: string;
  watermark: number;
  live: LiveState;
  placed: readonly SubmissionId[];
  doc: AppChannelState;
  requestIdFor(key: string): string;
  calls(): VoiceCalls | undefined;
  recap: boolean;
}) {
  let run = live.run;
  let owners = new Set(placed);
  let after = -1;
  let cursor = 0;
  let sealed: ReadonlySet<string> | undefined;
  let unavailable = false;
  const recent: (CallExcerpt | undefined | false)[] = []; // false: a committed owner input without an original body
  let pending = new Map<string, string | undefined>();

  function appState(doc: AppChannelState) {
    const next = new Map<string, string | undefined>();
    for (const item of doc.pending) {
      if (item.notice === true || (item.thread ?? APP_MAIN_THREAD) !== thread) continue;
      const requestId = requestIdFor(item.key);
      // An admitted `ask_user` answer has no `send:` echo of its own: its pending text is the
      // stored record's trusted label, so that is its original body. A queued send's text can carry
      // passive notes ahead of the owner's words, so sends keep waiting for their own echo instead.
      next.set(requestId, item.key.startsWith("answer:") ? item.text : pending.get(requestId));
      // A new ordinary send before the snapshot invalidates handback, even if its echo is acked.
      // Only the admitted voice operations already racing hang-up may cross the fence.
      if (sealed !== undefined && !pending.has(requestId) && !sealed.has(item.key)) unavailable = true;
    }
    if (recap && !unavailable) {
      for (let i = doc.events.length - 1; i >= 0; --i) {
        const event = doc.events[i]!;
        if (event.cursor <= cursor) break;
        if (event.event !== "message" || event.role !== "user" || (event.thread ?? APP_MAIN_THREAD) !== thread ||
            event.key === undefined || event.id !== `send:${event.key}` || event.part !== undefined) continue;
        const requestId = requestIdFor(event.key);
        // Owner bodies fit one frame even with the largest permitted attachment list. Do not use
        // incomplete or unrecognized echoes, and never substitute the enriched model input.
        if (next.has(requestId)) next.set(requestId, event.text);
      }
    }
    cursor = doc.nextCursor - 1;
    pending = next;
  }
  appState(doc);

  const owned = (current: LiveState["run"]): boolean => {
    const inputs = current?.inputs;
    return inputs !== undefined && inputs.length > 0 && inputs.every((id) => owners.has(id));
  };

  return {
    invalidate() { unavailable = true; },
    seal(racingKeys: readonly string[]) { sealed = new Set(racingKeys); },
    transcript(): readonly (CallExcerpt | undefined | false)[] | undefined { return unavailable ? undefined : recent; },
    advance({ changes }: CommitPublication) {
      const wasOwned = owned(run);
      const previousTask = run?.taskId;
      let liveChange: LiveState | undefined;
      for (const change of changes) {
        if (change.type !== "document" || change.kind !== "change") continue;
        if (change.conversationId === stateId && change.record.kind === appStateKind) {
          appState(change.value as AppChannelState);
        } else if (change.conversationId === conversationId && change.record.kind === LiveDoc.definition.kind) {
          liveChange = change.value as LiveState;
        }
      }
      const placed = new Map<EntryId, { id: SubmissionId; body: string | undefined }>();
      for (const change of changes) {
        if (change.type !== "submission") continue;
        const record = change.value;
        if (record.conversationId !== conversationId || record.type !== "input" || record.status !== "placed" ||
            record.requestId === undefined || !pending.has(record.requestId)) continue;
        owners.add(record.id);
        placed.set(record.entry, { id: record.id, body: pending.get(record.requestId) });
      }
      const nextRun = liveChange === undefined ? run : liveChange.run;
      const isOwned = owned(nextRun);
      const speech = sealed === undefined ? calls() : undefined;
      const before = after;
      for (const entry of changes.flatMap((change) => change.type === "entry" && change.value.conversationId === conversationId &&
          change.value.id > watermark ? [change.value] : []).sort((a, b) => a.id - b.id)) {
        const submission = placed.get(entry.id);
        let excerpt: CallExcerpt | undefined | false;
        if (recap && isOwned && submission !== undefined && nextRun?.inputs.includes(submission.id)) {
          excerpt = submission.body === undefined || !UserEntry.is(entry) ? false : callExcerpt("user", submission.body);
        }
        const message = entry.model?.[0];
        // The PREVIOUS live generation committed this entry. A final answer can settle and place
        // the next run in the same commit; neither its new live task nor a nearby input can own it.
        if (AssistantEntry.is(entry) && message?.role === "assistant" && previousTask !== undefined &&
            entry.byTaskId === previousTask) {
          const broken = !wasOwned || message.stopReason === "aborted" || message.stopReason === "error";
          const text = broken ? "" : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
          speech?.final(thread, entry.id, after, text, broken);
          after = entry.id;
          if (recap && !broken) excerpt = callExcerpt("assistant", text);
        }
        if (recap && !unavailable) {
          recent.push(excerpt);
          if (recent.length > CALL_SUMMARY_SCAN_ENTRIES) recent.shift();
        }
      }
      if (liveChange !== undefined) {
        if (after === before && previousTask !== nextRun?.taskId) speech?.resetGeneration(thread);
        run = nextRun;
        owners = new Set(run?.inputs.filter((id) => owners.has(id)));
        if (speech !== undefined) {
          if (isOwned) speech.live(thread, after, liveGenerationText(liveChange));
          const tool = isOwned ? liveChange.tools?.findLast((slot) => slot.status !== "done")?.name : undefined;
          speech.working(thread, tool);
        }
      }
    },
  };
}

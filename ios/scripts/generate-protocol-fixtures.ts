/** Regenerate the native decoder's independent TypeScript contract oracle. */
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ThreadProtocol } from "../../pwa/protocol/v2.ts";

const at = "2026-12-11T12:00:00.000Z";
const message = {
  type: "event", event: "message", cursor: 7, thread: "main",
  id: "message_1", role: "assistant", text: "Hello 🌱", at,
};
const thread = {
  id: "t_garden", title: "Garden", archived: false, createdAt: at, lastAt: at,
  origin: { thread: "main", messageId: "message_1" },
  badge: { emoji: "🌱", verb: "Plan" },
};
const cases: { name: string; raw: unknown }[] = [
  { name: "message-known-fields-only", raw: { ...message, privateExtra: "discard me" } },
  { name: "noncontiguous-cursor", raw: { ...message, cursor: 49 } },
  { name: "split-with-files-and-tools", raw: {
    ...message, part: { i: 0, n: 2 }, key: "send_1",
    attachments: [{ id: "f_abcdefghijklmnopqrstuv", name: "leaf.png", type: "image/png", size: 12,
      kind: "image", preview: { width: 40, height: 30 }, extra: "discard" }],
    steps: [{ id: "step_1", tool: "read", state: "done", startedAt: at, endedAt: at }], omitted: 2,
  } },
  { name: "invalid-optional-file-dropped", raw: { ...message, attachments: [{ id: "bad" }] } },
  { name: "invalid-tool-date-dropped", raw: { ...message,
    steps: [{ id: "step_1", tool: "read", state: "done", startedAt: "not a date" }] } },
  { name: "settled-model-failure", raw: {
    type: "event", event: "settled", cursor: 8, thread: "main", key: "send_1", outcome: "failed", reason: "quota",
  } },
  { name: "settled-irrelevant-reason-dropped", raw: {
    type: "event", event: "settled", cursor: 8, thread: "main", key: "send_1", outcome: "answered", reason: "quota",
  } },
  { name: "divider", raw: { type: "event", event: "divider", cursor: 9, thread: "main", at, reason: "new" } },
  { name: "thread-origin-and-badge", raw: { type: "event", event: "thread", cursor: 10, thread } },
  { name: "question", raw: {
    type: "event", event: "question", cursor: 11, thread: "main", id: "012345abcd", prompt: "Which one?",
    options: [{ id: "a", label: "Oak", description: "A tree" }, { id: "b", label: "Fern" }], expiresAt: at, state: "open",
  } },
  { name: "reaction", raw: {
    type: "event", event: "reaction", cursor: 12, thread: "main", message: "message_1", by: "owner", emoji: "❤️",
  } },
  { name: "reaction-missing-emoji-refused", raw: {
    type: "event", event: "reaction", cursor: 13, thread: "main", message: "message_1", by: "owner",
  } },
  { name: "reaction-cleared", raw: {
    type: "event", event: "reaction", cursor: 13, thread: "main", message: "message_1", by: "owner", emoji: null,
  } },
  { name: "read", raw: { type: "event", event: "read", cursor: 14, thread: "main", upTo: 7 } },
  { name: "read-cannot-pass-own-cursor", raw: { type: "event", event: "read", cursor: 14, thread: "main", upTo: 14 } },
  { name: "main-cannot-have-badge", raw: { type: "event", event: "thread", cursor: 15, thread: { ...thread, id: "main" } } },
  { name: "malformed-split-refused", raw: { ...message, part: { i: 2, n: 2 } } },
  { name: "boolean-is-not-cursor", raw: { ...message, cursor: true } },
  { name: "unsafe-cursor-refused", raw: { ...message, cursor: 9_007_199_254_740_992 } },
  { name: "unknown-durable-kind", raw: { type: "event", event: "future", cursor: 16, thread: "main" } },
];

const output = cases.map(({ name, raw }) => ({ name, raw, expected: ThreadProtocol.parseEvent(raw) ?? null }));
const directory = new URL("../Fixtures/", import.meta.url);
mkdirSync(directory, { recursive: true });
writeFileSync(new URL("protocol-v2.json", directory), `${JSON.stringify(output, null, 2)}\n`);
console.log(`Wrote ${output.length} protocol fixtures to ${fileURLToPath(directory)}`);

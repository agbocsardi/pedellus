// Bounded memory-digestion evidence: completed-turn eligibility, labeled message and tool
// evidence, lossless fragmentation and head-tail previews, the one durable cursor and its legacy
// mapping. These checks use synthetic transcripts and a disposable SQLite store; nothing calls a
// model, opens a chat or schedules work.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const pkg = process.env.PI_MODEL_CANDIDATE ?? resolve(import.meta.dirname, "../..");
const ai = `${pkg}/node_modules/@earendil-works/pi-ai/dist`;
const chord = `${pkg}/node_modules/@earendil-works/chord/dist`;
const load = (path) => import(pathToFileURL(path).href);

const { Harness, createRegistry } = await load(`${pkg}/node_modules/@earendil-works/pi-durable/dist/index.js`);
const { openFullSyncNodeSqliteStorage } = await load(`${pkg}/dist/shared/storage/sqlite.js`);
const {
  createDigestSource,
  DigestCursorConflictError,
  DigestCursorDoc,
  DIGEST_LIMITS,
  DIGEST_PREVIEW_CHARS,
} = await load(`${pkg}/dist/history/digest/digestion.js`);
const { createModels, fauxAssistantMessage, fauxThinking, fauxToolCall } = await load(`${ai}/index.js`);
const { BACKGROUND_CONTEXT } = await load(`${chord}/context/index.js`);
const context = BACKGROUND_CONTEXT;

const temp = (prefix) => mkdtemp(resolve(tmpdir(), prefix));

async function openStore(dbPath) {
  const storage = await openFullSyncNodeSqliteStorage(dbPath, context);
  return Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
}

function user(text) {
  return { kind: "pi.user", model: [{ role: "user", content: text, timestamp: 1_000 }] };
}
function userImageOnly() {
  return {
    kind: "pi.user",
    model: [{ role: "user", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 1_000 }],
  };
}
function assistant(text, options = {}) {
  return { kind: "pi.assistant", model: [fauxAssistantMessage(text, options)] };
}
function thinkingOnly() {
  return { kind: "pi.assistant", model: [fauxAssistantMessage([fauxThinking("THINKING-ONLY-7712")])] };
}
function toolCallAssistant(text, id, name, args) {
  return {
    kind: "pi.assistant",
    model: [fauxAssistantMessage([
      { type: "text", text },
      fauxToolCall(name, args, { id }),
    ], { stopReason: "toolUse" })],
  };
}
function toolResult(text, id, name = "read") {
  return {
    kind: "pi.tool-result",
    model: [{
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 1_000,
    }],
  };
}
function reset(handoff) {
  return handoff === undefined
    ? { kind: "pi.reset", head: "self" }
    : { kind: "pi.reset", head: "self", model: [{ role: "user", content: handoff, timestamp: 1_000 }] };
}
function system(text) {
  return { kind: "pi.system", model: [{ role: "system", content: text, timestamp: 1_000 }] };
}
function compaction(text) {
  return {
    kind: "pi.compaction",
    model: [{ role: "user", content: text, timestamp: 1_000 }],
    data: { reason: "manual" },
  };
}

async function append(harness, conversation, ...drafts) {
  return harness.commit(async (tx) => {
    const appended = [];
    for (const draft of drafts) appended.push(await tx.appendEntry(conversation.id, draft));
    return appended;
  }, context);
}


/**
 * Write the shape the closed-episode reader persisted: four fields and no step position. The new
 * document's initial value already carries the new fields, so they are removed here to reproduce a
 * store written by the earlier build.
 */
async function writeLegacyCursor(harness, conversationId, fields) {
  await harness.commit(async (tx) => {
    const document = await tx.doc(DigestCursorDoc, conversationId);
    delete document.nextEntryId;
    delete document.nextItemIndex;
    delete document.nextTextStart;
    delete document.pendingToolCalls;
    document.throughEntryId = fields.throughEntryId;
    document.throughChars = fields.throughChars;
    document.episodeStartEntryId = fields.episodeStartEntryId;
    document.episodeEndEntryId = fields.episodeEndEntryId;
  }, context);
}

function batched(result) {
  assert.equal(result.status, "batch", "expected a digest batch");
  return result;
}

async function drain(source, limit = 200) {
  const batches = [];
  for (let index = 0; index < limit; index += 1) {
    const result = await source.readClosed(context);
    if (result.status === "idle") return { batches, idle: result };
    const batch = batched(result);
    const chars = batch.entries.reduce((total, entry) => total + entry.text.length, 0);
    assert.ok(chars <= DIGEST_LIMITS.charsPerBatch, "batch evidence stays within its bound");
    batches.push(batch);
    await source.acknowledge(batch, context);
  }
  throw new Error(`digest did not settle after ${limit} batches`);
}

function idle(result) {
  assert.equal(result.status, "idle", "expected a digest idle report");
  return result;
}

function sourceFor(harness, conversation, limits) {
  return createDigestSource({
    harness,
    ...(limits === undefined ? {} : { limits }),
    sessions: async () => [{ sessionKey: "cli:digest", conversationId: conversation.id }],
  });
}

function sourcesFor(harness, chats, limits) {
  return createDigestSource({
    harness,
    ...(limits === undefined ? {} : { limits }),
    sessions: async () => chats.map(({ key, conversation }) => ({
      sessionKey: key,
      conversationId: conversation.id,
    })),
  });
}

/** Concatenated lossless fragments of one evidence item, by start offset. */
function itemText(batches, entryId, itemIndex) {
  const fragments = batches
    .flatMap((batch) => batch.entries)
    .filter((entry) => entry.entryId === entryId && entry.itemIndex === itemIndex)
    .sort((left, right) => left.textStart - right.textStart);
  assert.ok(fragments.length > 0, "expected fragments for the item");
  for (let index = 1; index < fragments.length; index += 1) {
    assert.equal(
      fragments[index].textStart,
      fragments[index - 1].textStart + fragments[index - 1].text.length,
      "fragments are contiguous",
    );
  }
  return fragments.map((entry) => entry.text).join("");
}

function hasLoneSurrogate(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}


test("a partially consumed closed episode resumes at its acknowledged offset", { timeout: 15_000 }, async () => {
  const dir = await temp("nanobot-digest-adopt-partial-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const [question] = await append(harness, conversation, user("PARTIAL-QUESTION-7733"));
    const [answer] = await append(harness, conversation, assistant("PARTIAL-ANSWER-8844"));
    await append(harness, conversation, reset("PARTIAL-HANDOFF-NOT-EVIDENCE-9955"));
    await writeLegacyCursor(harness, conversation.id, { throughEntryId: question.id, throughChars: 4, episodeStartEntryId: question.id, episodeEndEntryId: answer.id });

    const source = sourceFor(harness, conversation);
    const cursor = await source.cursor(conversation.id, context);
    assert.equal(cursor.nextEntryId, question.id, "the frontier entry is resumed, not replayed");
    assert.equal(cursor.nextTextStart, 4, "the acknowledged message offset is kept");
    const batch = batched(await source.readClosed(context));
    assert.equal(batch.episodeStartEntryId, question.id);
    assert.equal(batch.episodeEndEntryId, answer.id);
    assert.equal(batch.firstTextStart, 4);
    assert.deepEqual(
      batch.entries.map((entry) => [entry.entryId, entry.textStart, entry.text]),
      [[question.id, 4, "IAL-QUESTION-7733"], [answer.id, 0, "PARTIAL-ANSWER-8844"]],
      "only the undigested message tail and the rest of the episode are evidence",
    );
    await source.acknowledge(batch, context);
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});

test("adoption finishes a frozen closed episode without replaying its frontier message", { timeout: 20_000 }, async () => {
  const dir = await temp("nanobot-digest-adopt-bounds-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const [question] = await append(harness, conversation, user("MIGRATE-QUESTION-1166"));
    const [call] = await append(
      harness,
      conversation,
      toolCallAssistant("MIGRATE-REPLY-2277", "call-migrate", "read", { path: "m.txt" }),
    );
    const [result] = await append(harness, conversation, toolResult("MIGRATE-RESULT-3388", "call-migrate"));
    const [answer] = await append(harness, conversation, assistant("MIGRATE-DONE-4499"));
    const [closing] = await append(harness, conversation, reset());
    await writeLegacyCursor(harness, conversation.id, { throughEntryId: call.id, throughChars: "MIGRATE-REPLY-2277".length, episodeStartEntryId: question.id, episodeEndEntryId: answer.id });

    const source = sourceFor(harness, conversation);
    assert.deepEqual(await source.cursor(conversation.id, context), {
      nextEntryId: call.id,
      nextItemIndex: 0,
      nextTextStart: "MIGRATE-REPLY-2277".length,
      episodeStartEntryId: question.id,
      episodeEndEntryId: answer.id,
      pendingToolCalls: [],
    }, "the frozen legacy episode bounds are continued");
    const batch = batched(await source.readClosed(context));
    assert.equal(batch.episodeStartEntryId, question.id);
    assert.equal(batch.episodeEndEntryId, answer.id);
    assert.equal(batch.firstEntryId, call.id);
    assert.equal(batch.firstTextStart, "MIGRATE-REPLY-2277".length);
    assert.deepEqual(
      batch.entries.map((entry) => [entry.entryId, entry.itemKind, entry.text]),
      [
        [call.id, "tool-call", JSON.stringify({ path: "m.txt" })],
        [result.id, "tool-result", "MIGRATE-RESULT-3388"],
        [answer.id, "message", "MIGRATE-DONE-4499"],
      ],
      "the consumed reply is not replayed, its tool round and the rest of the episode are read",
    );
    await source.acknowledge(batch, context);
    assert.equal((await source.cursor(conversation.id, context)).nextEntryId, closing.id);
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});

test("adoption pairs a result whose call precedes the frontier at entry and character boundaries", { timeout: 30_000 }, async () => {
  const dir = await temp("nanobot-digest-adopt-pair-boundary-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);

    const entryChat = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const [entryQuestion] = await append(harness, entryChat, user("ENTRY-QUESTION-1100"));
    const [entryCall] = await append(
      harness,
      entryChat,
      toolCallAssistant("ENTRY-REPLY-2200", "call-entry", "read", { path: "entry.txt" }),
    );
    const [entryResult] = await append(harness, entryChat, toolResult("ENTRY-RESULT-3300", "call-entry"));
    await append(harness, entryChat, system("ENTRY-SYSTEM-NOT-EVIDENCE-4400"));
    const [entryAnswer] = await append(harness, entryChat, assistant("ENTRY-ANSWER-5500"));
    await append(harness, entryChat, reset());
    await writeLegacyCursor(harness, entryChat.id, { throughEntryId: entryResult.id, throughChars: 0, episodeStartEntryId: entryQuestion.id, episodeEndEntryId: entryAnswer.id });

    const charText = "CHAR-RESULT-6600";
    const charChat = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const [charQuestion] = await append(harness, charChat, user("CHAR-QUESTION-7700"));
    await append(harness, charChat, toolCallAssistant("CHAR-REPLY-8800", "call-char", "read", { path: "char.txt" }));
    const [charResult] = await append(harness, charChat, toolResult(charText, "call-char"));
    const [charAnswer] = await append(harness, charChat, assistant("CHAR-ANSWER-9900"));
    await append(harness, charChat, reset());
    await writeLegacyCursor(harness, charChat.id, { throughEntryId: charResult.id, throughChars: 0, episodeStartEntryId: charQuestion.id, episodeEndEntryId: charAnswer.id });

    const entryLimits = { entriesPerBatch: 2, charsPerBatch: 10_000 };
    const charLimits = { entriesPerBatch: 50, charsPerBatch: charText.length };
    let entrySource = sourceFor(harness, entryChat, entryLimits);
    let charSource = sourceFor(harness, charChat, charLimits);

    const entryFirst = batched(await entrySource.readClosed(context));
    assert.equal(entryFirst.conversationId, entryChat.id);
    assert.equal(entryFirst.complete, false, "the entry bound stops the chunk after the paired result");
    assert.deepEqual(
      entryFirst.entries.map((entry) => [entry.entryId, entry.itemKind, entry.text]),
      [[entryResult.id, "tool-result", "ENTRY-RESULT-3300"]],
      "the paired result survives the entry-count boundary",
    );
    await entrySource.acknowledge(entryFirst, context);

    const charFirst = batched(await charSource.readClosed(context));
    assert.equal(charFirst.conversationId, charChat.id);
    assert.equal(charFirst.complete, false, "the character bound stops the chunk after the paired result");
    assert.deepEqual(
      charFirst.entries.map((entry) => [entry.entryId, entry.itemKind, entry.text]),
      [[charResult.id, "tool-result", charText]],
      "the paired result survives the character boundary",
    );
    await charSource.acknowledge(charFirst, context);

    await harness.close(context);
    harness = await openStore(db);
    entrySource = sourceFor(harness, entryChat, entryLimits);
    charSource = sourceFor(harness, charChat, charLimits);

    const entrySecond = batched(await entrySource.readClosed(context));
    assert.equal(entrySecond.complete, true);
    assert.deepEqual(
      entrySecond.entries.map((entry) => [entry.entryId, entry.text]),
      [[entryAnswer.id, "ENTRY-ANSWER-5500"]],
      "the reopened entry-count continuation reads the remaining answer",
    );
    await entrySource.acknowledge(entrySecond, context);

    const charSecond = batched(await charSource.readClosed(context));
    assert.equal(charSecond.complete, true);
    assert.deepEqual(
      charSecond.entries.map((entry) => [entry.entryId, entry.text]),
      [[charAnswer.id, "CHAR-ANSWER-9900"]],
      "the reopened character continuation reads the remaining answer",
    );
    await charSource.acknowledge(charSecond, context);

    // The calls are before the frontier and must not be replayed as fresh tool-call evidence.
    assert.ok(entryCall.id < entryResult.id);
    assert.ok(entryFirst.entries.every((entry) => entry.itemKind !== "tool-call"));
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a settled legacy cursor derives calls from its reset prefix instead of orphaning the result", { timeout: 20_000 }, async () => {
  const dir = await temp("nanobot-digest-adopt-settled-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    await append(harness, conversation, reset("SETTLED-HANDOFF-1122"));
    const [question] = await append(harness, conversation, user("SETTLED-QUESTION-2233"));
    const [call] = await append(
      harness,
      conversation,
      toolCallAssistant("SETTLED-REPLY-3344", "call-settled", "read", { path: "settled.txt" }),
    );
    const [result] = await append(harness, conversation, toolResult("SETTLED-RESULT-4455", "call-settled"));
    await append(harness, conversation, reset());
    const [laterQuestion] = await append(harness, conversation, user("SETTLED-LATER-5566"));
    const [laterAnswer] = await append(harness, conversation, assistant("SETTLED-LATER-6677"), reset());
    await writeLegacyCursor(harness, conversation.id, { throughEntryId: result.id, throughChars: 0, episodeStartEntryId: null, episodeEndEntryId: null });
    assert.ok(question.id < call.id && call.id < result.id);

    let source = sourceFor(harness, conversation);
    const cursor = await source.cursor(conversation.id, context);
    assert.deepEqual(cursor.pendingToolCalls, ["call-settled"],
      "the open call is derived from the reset-delimited legacy prefix");
    // The settled cursor's bounds are cleared, so the mapped frontier closes at the next reset; the
    // later turn is its own closed episode, served by the next read.
    const first = batched(await source.readClosed(context));
    assert.equal(first.episodeStartEntryId, result.id);
    assert.equal(first.episodeEndEntryId, result.id);
    assert.deepEqual(
      first.entries.map((entry) => [entry.entryId, entry.itemKind, entry.text]),
      [[result.id, "tool-result", "SETTLED-RESULT-4455"]],
      "the frontier result is paired without replaying the call",
    );
    await source.acknowledge(first, context);

    const batch = batched(await source.readClosed(context));
    assert.deepEqual(
      batch.entries.map((entry) => [entry.entryId, entry.itemKind, entry.text]),
      [
        [laterQuestion.id, "message", "SETTLED-LATER-5566"],
        [laterAnswer.id, "message", "SETTLED-LATER-6677"],
      ],
      "a later closed turn carries no replayed call",
    );
    await source.acknowledge(batch, context);

    await harness.close(context);
    harness = await openStore(db);
    source = sourceFor(harness, conversation);
    const reopened = await source.cursor(conversation.id, context);
    assert.deepEqual(reopened.pendingToolCalls, [], "the paired result closes the derived call after reopen");
    assert.equal(reopened.nextEntryId, laterAnswer.id + 1);
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});

test("adoption keeps the legacy empty-block extraction for a partial astral offset", { timeout: 20_000 }, async () => {
  const dir = await temp("nanobot-digest-adopt-empty-block-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const [owner] = await append(harness, conversation, {
      kind: "pi.user",
      model: [{
        role: "user",
        content: [
          { type: "text", text: "AB" },
          { type: "text", text: "" },
          { type: "text", text: "🙂CD" },
        ],
        timestamp: 1_000,
      }],
    });
    const [answer] = await append(harness, conversation, {
      kind: "pi.assistant",
      model: [fauxAssistantMessage([
        { type: "text", text: "REPLY" },
        { type: "text", text: "" },
        { type: "text", text: "🙂END" },
      ])],
    });
    await append(harness, conversation, reset());
    // The legacy extraction of the owner text is "AB\n\n🙂CD"; offset 4 is the astral pair's start.
    // A reader that dropped the empty block would treat the same offset as the low surrogate.
    await writeLegacyCursor(harness, conversation.id, { throughEntryId: owner.id, throughChars: 4, episodeStartEntryId: owner.id, episodeEndEntryId: answer.id });

    const source = sourceFor(harness, conversation);
    const batch = batched(await source.readClosed(context));
    assert.deepEqual(
      batch.entries.map((entry) => [entry.entryId, entry.textStart, entry.text]),
      [
        [owner.id, 4, "🙂CD"],
        [answer.id, 0, "REPLY\n\n🙂END"],
      ],
      "the empty block keeps the legacy offset space, so the astral pair is not split",
    );
    await source.acknowledge(batch, context);
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});

test("adoption refuses a legacy offset that splits a surrogate pair", { timeout: 15_000 }, async () => {
  const dir = await temp("nanobot-digest-adopt-surrogate-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const [owner] = await append(harness, conversation, {
      kind: "pi.user",
      model: [{
        role: "user",
        content: [
          { type: "text", text: "AB" },
          { type: "text", text: "" },
          { type: "text", text: "🙂CD" },
        ],
        timestamp: 1_000,
      }],
    });
    const [answer] = await append(harness, conversation, assistant("SURROGATE-ANSWER-7788"));
    // "AB\n\n🙂CD" puts the low surrogate at 5; the legacy offset cannot start there.
    await writeLegacyCursor(harness, conversation.id, {
      throughEntryId: owner.id,
      throughChars: 5,
      episodeStartEntryId: owner.id,
      episodeEndEntryId: answer.id,
    });

    const source = sourceFor(harness, conversation);
    await assert.rejects(
      source.cursor(conversation.id, context),
      (error) => error instanceof Error && /splits a surrogate pair/.test(error.message),
      "an impossible legacy offset is refused instead of emitting half a pair",
    );
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a tool call id at the accepted bound pairs and a longer id fails closed", { timeout: 20_000 }, async () => {
  const dir = await temp("nanobot-digest-call-id-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);
    const bound = DIGEST_LIMITS.maxToolCallIdChars;
    const acceptedId = "c".repeat(bound);
    const accepted = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    await append(harness, accepted, user("BOUND-ID-QUESTION-1177"));
    await append(harness, accepted, toolCallAssistant("BOUND-ID-READING-2288", acceptedId, "read", { path: "b.txt" }));
    const [acceptedResult] = await append(harness, accepted, toolResult("BOUND-ID-RESULT-3399", acceptedId));
    await append(harness, accepted, assistant("BOUND-ID-DONE-4411"));
    await append(harness, accepted, reset());

    const acceptedSource = sourceFor(harness, accepted);
    const acceptedBatch = batched(await acceptedSource.readClosed(context));
    const callEvidence = acceptedBatch.entries.find((entry) => entry.itemKind === "tool-call");
    const resultEvidence = acceptedBatch.entries.find((entry) => entry.itemKind === "tool-result");
    assert.ok(callEvidence !== undefined, "the call at the bound is evidence");
    assert.ok(resultEvidence !== undefined, "the paired result at the bound is evidence");
    assert.equal(callEvidence.toolCallId, acceptedId);
    assert.equal(resultEvidence.toolCallId, acceptedId);
    assert.equal(resultEvidence.entryId, acceptedResult.id);
    assert.equal(resultEvidence.text, "BOUND-ID-RESULT-3399", "the paired result is not lost at the bound");
    await acceptedSource.acknowledge(acceptedBatch, context);

    const refused = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    const longId = "c".repeat(bound + 1);
    await append(harness, refused, user("LONG-ID-QUESTION-5522"));
    await append(harness, refused, toolCallAssistant("LONG-ID-READING-6633", longId, "read", { path: "l.txt" }));
    await append(harness, refused, toolResult("LONG-ID-RESULT-7744", longId));
    await append(harness, refused, assistant("LONG-ID-DONE-8855"));
    await append(harness, refused, reset());

    const refusedSource = sourceFor(harness, refused);
    await assert.rejects(
      refusedSource.readClosed(context),
      (error) => error instanceof Error && /tool call id longer than 200 characters/.test(error.message),
      "an over-long id refuses the segment instead of silently orphaning its result",
    );
    assert.deepEqual(await refusedSource.cursor(refused.id, context), {
      nextEntryId: null,
      nextItemIndex: 0,
      nextTextStart: 0,
      episodeStartEntryId: null,
      episodeEndEntryId: null,
      pendingToolCalls: [],
    }, "a refused segment advances nothing");
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a legacy closed-episode cursor is mapped exactly and upgraded in place", { timeout: 20_000 }, async () => {
  const dir = await temp("nanobot-digest-legacy-");
  const db = resolve(dir, "probe.sqlite");
  let harness;
  try {
    harness = await openStore(db);
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
    await append(harness, conversation, user("OLD-DIGEST-QUESTION-6611"));
    const [oldAnswer] = await append(harness, conversation, assistant("OLD-DIGEST-ANSWER-7722"));
    await append(harness, conversation, user("NEW-TURN-QUESTION-8833"));
    const [newAnswer] = await append(harness, conversation, assistant("NEW-TURN-ANSWER-9944"));
    await append(harness, conversation, reset());
    await writeLegacyCursor(harness, conversation.id, { throughEntryId: oldAnswer.id, throughChars: "OLD-DIGEST-ANSWER-7722".length, episodeStartEntryId: null, episodeEndEntryId: null });
    const legacyBefore = await harness.snapshot(DigestCursorDoc, conversation.id, context);
    assert.ok(legacyBefore !== undefined);

    let source = sourceFor(harness, conversation);
    assert.deepEqual(await source.cursor(conversation.id, context), {
      nextEntryId: oldAnswer.id,
      nextItemIndex: 0,
      nextTextStart: "OLD-DIGEST-ANSWER-7722".length,
      episodeStartEntryId: null,
      episodeEndEntryId: null,
      pendingToolCalls: [],
    }, "the acknowledged entry and offset become the next position, not a replay");

    const batch = batched(await source.readClosed(context));
    assert.equal(batch.episodeStartEntryId, oldAnswer.id);
    assert.equal(batch.firstEntryId, oldAnswer.id);
    assert.equal(batch.firstItemIndex, 0);
    assert.equal(batch.firstTextStart, "OLD-DIGEST-ANSWER-7722".length);
    assert.deepEqual(batch.entries.map((entry) => entry.text), ["NEW-TURN-QUESTION-8833", "NEW-TURN-ANSWER-9944"],
      "already digested text is not processed again");
    assert.deepEqual(await harness.snapshot(DigestCursorDoc, conversation.id, context), legacyBefore,
      "a read never rewrites the stored cursor");

    await source.acknowledge(batch, context);
    const upgraded = await harness.snapshot(DigestCursorDoc, conversation.id, context);
    assert.equal(upgraded.nextEntryId, newAnswer.id + 1, "one acknowledgement upgrades the cursor in place");
    assert.equal(upgraded.throughEntryId, null);
    assert.equal(upgraded.throughChars, null);

    await harness.close(context);
    harness = await openStore(db);
    source = sourceFor(harness, conversation);
    assert.equal((await source.cursor(conversation.id, context)).nextEntryId, newAnswer.id + 1,
      "the upgraded cursor survives a reopen");
  } finally {
    if (harness !== undefined) await harness.close(context);
    await rm(dir, { recursive: true, force: true });
  }
});


// Outbound host-pinned `email` tool: no `to` param, Markdown→HTML + frontmatter + compact,
// workspace-confined `path`, honest rejected/unknown outcomes, foreground + cron + worker
// execution under `toolClassifier.enabled: true`, and permanent capture pruning on reopen.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { typesafeProvider } from "../../node_modules/@earendil-works/pi-ai/dist/providers/typesafe.js";
import { parseConfig } from "../../dist/config/index.js";
import { renderOutboundEmail, sanitizeEmailSubject } from "../../dist/channels/email/email-render.js";
import { classifySmtpError, classifySmtpInfo } from "../../dist/channels/email/email-transport.js";
import { openGateway } from "../../dist/gateway/index.js";

const CLASSIFIER = { provider: "typesafe", modelId: "jev-latest" };
const SESSION = "telegram:11:chat:801";
const toolCalls = (...calls) => fauxAssistantMessage(calls, { stopReason: "toolUse" });

function toolResultTexts(messages) {
  return messages
    .filter((m) => m.role === "toolResult")
    .map((m) => (typeof m.content === "string"
      ? m.content
      : m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n")));
}

async function sendTurn(conversation, ctx, text) {
  const submission = await conversation.submit({ type: "input", content: text }, ctx);
  return submission.wait(ctx);
}

test("renderOutboundEmail strips frontmatter, escapes HTML, supports compact mode, and sanitizes subject", () => {
  assert.equal(sanitizeEmailSubject("Hello\r\nBcc: evil@example.org"), "Hello Bcc: evil@example.org");
  assert.equal(sanitizeEmailSubject("   \r\n\t  "), undefined);

  const md = [
    "---",
    "title: Secret Internal",
    "author: bot",
    "---",
    "",
    "# Daily Report",
    "",
    "Status: **green** with <script>alert(1)</script> and [link](https://example.org/__init__/a_b_c).",
    "",
    "- Item one",
    "- Item two",
  ].join("\n");

  const normal = renderOutboundEmail({ subject: "Report", body: md, format: "markdown", compact: false });
  assert.equal(normal.text.includes("title: Secret Internal"), false);
  assert.match(normal.html, /max-width:680px/);
  assert.match(normal.html, /<strong>green<\/strong>/);
  assert.equal(normal.html.includes("<script>"), false);
  assert.match(normal.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(normal.html, /href="https:\/\/example\.org\/__init__\/a_b_c"/);

  const compact = renderOutboundEmail({ subject: "Report", body: md, format: "markdown", compact: true });
  assert.match(compact.html, /max-width:520px/);

  const plain = renderOutboundEmail({ subject: "Plain", body: md, format: "plain", compact: false });
  assert.equal(plain.html, undefined);
  assert.equal(plain.text, md);
});

test("SMTP outcome helpers distinguish pre-DATA failure, rejected recipient, and ambiguous unknown", () => {
  assert.deepEqual(classifySmtpInfo("owner@example.org", { accepted: ["owner@example.org"], rejected: [] }), { status: "delivered" });
  assert.deepEqual(classifySmtpInfo("owner@example.org", { accepted: [], rejected: ["owner@example.org"] }), { status: "rejected", rejectedCount: 1 });
  assert.deepEqual(classifySmtpError({ code: "EAUTH", responseCode: 535 }), { status: "failed", responseCode: 535 });
  assert.deepEqual(classifySmtpError({ command: "MAIL FROM", responseCode: 550 }), { status: "failed", responseCode: 550 });
  assert.deepEqual(classifySmtpError({ command: "RCPT TO", responseCode: 550 }), { status: "failed", responseCode: 550 });
  assert.deepEqual(classifySmtpError({ command: "AUTH LOGIN", responseCode: 535 }), { status: "failed", responseCode: 535 });
  assert.deepEqual(classifySmtpError({ code: "EMESSAGE", command: "DATA", responseCode: 552 }), { status: "failed", responseCode: 552 });
  assert.deepEqual(classifySmtpError({ code: "EMESSAGE", command: "DATA" }), { status: "unknown" });
  assert.deepEqual(classifySmtpError({ code: "ECONNRESET" }), { status: "unknown" });
  assert.deepEqual(classifySmtpError({ code: "ETIMEDOUT" }), { status: "unknown" });
});

test("email tool pins recipient, confines path to workspace, reports honest outcomes, and runs under classifier", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pedellus-email-tool-"));
  const workspace = join(root, "ws");
  const outside = join(root, "outside");
  const dataDir = join(root, "data");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(workspace, "report.md"), "---\nmeta: drop\n---\n\n# OK\n\nAll good.");
  await writeFile(join(outside, "secret.txt"), "top-secret");
  await symlink(join(outside, "secret.txt"), join(workspace, "escape.txt"));

  let gateway;
  t.after(async () => {
    try { await gateway?.close(BACKGROUND_CONTEXT); }
    finally { await rm(root, { recursive: true, force: true }); }
  });

  const sent = [];
  let onSent;
  let nextOutcome = { status: "delivered" };
  const createSender = () => ({
    async send(mail) {
      sent.push(mail);
      onSent?.();
      return nextOutcome;
    },
    async close() {},
  });

  const models = createModels();
  const chat = fauxProvider({ provider: "fixture", models: [{ id: "chat", name: "Fixture" }] });
  models.setProvider(chat.provider);
  models.setProvider(typesafeProvider());
  let classifierCalls = 0;
  models.classify = async () => {
    classifierCalls += 1;
    return {
      stopReason: "stop",
      answers: {
        verdict: { type: "choice", choice: "allow", confidence: 0.99, probabilities: { allow: 0.99, ask: 0.005, reject: 0.005 } },
        category: { type: "choice", choice: "routine", confidence: 0.99, probabilities: { routine: 0.99 } },
      },
    };
  };

  const config = parseConfig({
    workspace,
    dataDir,
    model: { provider: "fixture", modelId: "chat" },
    classifierModel: CLASSIFIER,
    toolClassifier: { enabled: true },
    toolAllowlist: ["read"],
    cron: { enabled: true },
    workers: { enabled: true, toolAllowlist: ["read", "email"] },
    email: {
      ownerAddress: "owner@example.org",
      smtp: {
        host: "smtp.example.org",
        user: "bot@example.org",
        passwordEnv: "SMTP_PASS",
        from: "Pedellus <bot@example.org>",
      },
    },
  });

  const ctx = withAbortSignal(AbortSignal.timeout(20_000), BACKGROUND_CONTEXT);
  gateway = await openGateway(config, ctx, {
    models,
    email: { env: { SMTP_PASS: "pw" }, createSender },
  });

  const conversation = await gateway.conversationFor(SESSION, ctx);
  let results = [];
  chat.setResponses([
    () => toolCalls(
      fauxToolCall("email", { subject: "Daily", path: "report.md", compact: true }, { id: "e1" }),
      fauxToolCall("email", { subject: "Bad path", path: "../../outside/secret.txt" }, { id: "e2" }),
      fauxToolCall("email", { subject: "Symlink", path: "escape.txt" }, { id: "e3" }),
      fauxToolCall("email", { subject: "Both", body: "a", path: "report.md" }, { id: "e4" }),
    ),
    ({ messages }) => {
      results = toolResultTexts(messages);
      return fauxAssistantMessage("done");
    },
  ]);

  assert.equal((await sendTurn(conversation, ctx, "Send report")).status, "done");
  assert.equal(classifierCalls, 0, "email tool is exempt from toolClassifier by default");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.org");
  assert.equal(sent[0].text.includes("meta: drop"), false);
  assert.match(sent[0].html, /max-width:520px/);
  assert.ok(results.some((r) => /Email delivered to owner address/.test(r)));
  assert.ok(results.some((r) => /workspace-relative/.test(r)));
  assert.ok(results.some((r) => /inside the configured workspace/.test(r)));
  assert.ok(results.some((r) => /exactly one of/.test(r)));

  // Honest rejected and unknown outcomes.
  nextOutcome = { status: "rejected", rejectedCount: 1 };
  chat.setResponses([
    () => toolCalls(fauxToolCall("email", { subject: "Reject", body: "hi", format: "plain" }, { id: "e5" })),
    ({ messages }) => {
      results = toolResultTexts(messages);
      return fauxAssistantMessage("done");
    },
  ]);
  assert.equal((await sendTurn(conversation, ctx, "Send reject")).status, "done");
  assert.ok(results.some((r) => /rejected/.test(r)));

  nextOutcome = { status: "unknown" };
  chat.setResponses([
    () => toolCalls(fauxToolCall("email", { subject: "Unknown", body: "hi" }, { id: "e6" })),
    ({ messages }) => {
      results = toolResultTexts(messages);
      return fauxAssistantMessage("done");
    },
  ]);
  assert.equal((await sendTurn(conversation, ctx, "Send unknown")).status, "done");
  assert.ok(results.some((r) => /outcome is unknown/.test(r)));

  // Root conversation never gets email tool.
  const rootConv = await gateway.harness.root(ctx);
  const rootSnap = await gateway.harness.snapshot(
    (await import("@earendil-works/pi-durable")).AgentDoc,
    rootConv.id,
    ctx,
  );
  assert.equal((rootSnap.tools ?? []).includes("email"), false);

  // Remember initial chat snapshot for worker/cron assertions; confirm `email` is offered on chat.
  const chatSnap = await gateway.harness.snapshot(
    (await import("@earendil-works/pi-durable")).AgentDoc,
    conversation.id,
    ctx,
  );
  assert.equal((chatSnap.tools ?? []).some((t) => (typeof t === "string" ? t : t.name) === "email"), true);

  // Worker can capture and execute `email` (event-driven wait via deferred promise).
  nextOutcome = { status: "delivered" };
  const beforeWorkerCount = sent.length;
  let resolveWorkerSent;
  const workerSent = new Promise((resolve) => { resolveWorkerSent = resolve; });
  onSent = () => { if (sent.length > beforeWorkerCount) resolveWorkerSent(); };
  chat.setResponses([
    () => toolCalls(fauxToolCall("worker", { action: "start", task: "send email", workspace_mode: "shared" }, { id: "w1" })),
    () => toolCalls(fauxToolCall("email", { subject: "From worker", body: "worker report" }, { id: "we1" })),
    () => fauxAssistantMessage("Worker sent"),
    () => fauxAssistantMessage("Parent done"),
  ]);
  assert.equal((await sendTurn(conversation, ctx, "Run worker")).status, "done");
  await workerSent;
  onSent = undefined;
  assert.equal(sent.length, beforeWorkerCount + 1);
  assert.equal(sent.at(-1).subject, "From worker");

  // Background cron scheduledRun captures and executes `email` under toolClassifier.enabled: true.
  const cronBefore = sent.length;
  let resolveCronSent;
  const cronSent = new Promise((resolve) => { resolveCronSent = resolve; });
  onSent = () => { if (sent.length > cronBefore) resolveCronSent(); };
  chat.setResponses([
    () => toolCalls(fauxToolCall("email", { subject: "From cron", body: "cron report" }, { id: "ce1" })),
    () => fauxAssistantMessage("Cron sent"),
  ]);
  const createdJob = await gateway.cronOperator.create(SESSION, {
    name: "email-report",
    message: "send report",
    mode: "background",
    schedule: { kind: "at", at: Date.now() + 50 },
    idempotencyKey: "email-cron-test-1",
  }, ctx);
  assert.equal(createdJob.status, "scheduled");
  await cronSent;
  onSent = undefined;
  assert.equal(sent.length, cronBefore + 1);
  assert.equal(sent.at(-1).subject, "From cron");

  // Reopen with email disabled: chat no longer offers `email` and stale captures on non-chat
  // conversations are retired/pruned permanently (and never resurrected on re-enable).
  const { AgentDoc } = await import("@earendil-works/pi-durable");
  const { ConfigToolCaptureDoc, verifyCapturedTool } = await import("../../dist/tools/config-authority.js");
  // Create a non-chat target holding a stale `email` capture (like an interrupted worker/cron run).
  let staleId;
  const rootForStale = await gateway.harness.root(ctx);
  await rootForStale.commit(async (tx) => {
    const stale = await tx.createConversation({ ownership: { kind: "ownerless" } });
    staleId = stale.id;
    const cap = await tx.doc(ConfigToolCaptureDoc, stale.id);
    cap.originConversationId = conversation.id;
    cap.tools = ["read", "email"];
    cap.classifierModel = null;
  }, ctx);
  await gateway.close(BACKGROUND_CONTEXT);
  const disabledConfig = parseConfig({
    workspace,
    dataDir,
    model: { provider: "fixture", modelId: "chat" },
    toolAllowlist: ["read"],
    workers: { enabled: true, toolAllowlist: ["read"] },
  });
  gateway = await openGateway(disabledConfig, ctx, { models });
  const reopenedChat = await gateway.conversationFor(SESSION, ctx);
  const snap = await gateway.harness.snapshot(AgentDoc, reopenedChat.id, ctx);
  assert.equal((snap.tools ?? []).includes("email"), false);
  const pruned = await verifyCapturedTool(
    () => gateway.harness.snapshot(ConfigToolCaptureDoc, staleId, ctx),
    "email",
    () => true,
  );
  assert.equal(pruned.ok, false, "disabled email capture must be permanently pruned on reopen");

  // Re-enabling email does NOT resurrect the pruned capture.
  await gateway.close(BACKGROUND_CONTEXT);
  gateway = await openGateway(config, ctx, { models, email: { env: { SMTP_PASS: "pw" }, createSender } });
  const afterReenable = await verifyCapturedTool(
    () => gateway.harness.snapshot(ConfigToolCaptureDoc, staleId, ctx),
    "email",
    () => true,
  );
  assert.equal(afterReenable.ok, false, "re-enabling email must never resurrect a pruned capture");
});

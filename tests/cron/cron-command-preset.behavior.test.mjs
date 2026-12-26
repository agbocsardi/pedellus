// Cron per-job model presets, standalone guarded shell commands (`intent: "command"`),
// pre-check shell gates (`check` on `intent: "message"`), authority fail-closed checks,
// and commandState replay fencing on crash.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const packageRoot = process.env.PI_NANOBOT_CANDIDATE ?? new URL("../../", import.meta.url).pathname;
const modules = join(packageRoot, "node_modules/@earendil-works");
const [
  { loadConfig },
  { openGateway },
  { CronJobsDoc, createCronFoundation, isCronQuietAnswer },
  { TelegramState },
  { discordOriginAllowed },
  { openFullSyncNodeSqliteStorage },
  { prepareDataDirectory },
  { gatewaySocketPath, serveLocalGateway },
  { connectLocalGateway },
  { Harness, createRegistry },
  { createModels, fauxAssistantMessage, fauxProvider },
  { BACKGROUND_CONTEXT },
  { typesafeProvider },
] = await Promise.all([
  import(new URL("../../dist/config/index.js", import.meta.url).href),
  import(new URL("../../dist/gateway/index.js", import.meta.url).href),
  import(new URL("../../dist/automation/cron/cron.js", import.meta.url).href),
  import(new URL("../../dist/channels/telegram/telegram.js", import.meta.url).href),
  import(new URL("../../dist/channels/discord/discord.js", import.meta.url).href),
  import(new URL("../../dist/shared/storage/sqlite.js", import.meta.url).href),
  import(new URL("../../dist/shared/storage/store.js", import.meta.url).href),
  import(new URL("../../dist/interfaces/local/server.js", import.meta.url).href),
  import(new URL("../../dist/interfaces/local/client.js", import.meta.url).href),
  import(`${modules}/pi-durable/dist/index.js`),
  import(`${modules}/pi-ai/dist/index.js`),
  import(`${modules}/chord/dist/context/index.js`),
  import(`${modules}/pi-ai/dist/providers/typesafe.js`),
]);

const context = BACKGROUND_CONTEXT;
const PROVIDER = "cron-cmd-fixture";
const DEEP = { provider: PROVIDER, modelId: "deep-model" };
const FAST = { provider: PROVIDER, modelId: "fast-model" };
const CLASSIFIER = { provider: "typesafe", modelId: "jev-latest" };
const TELEGRAM_CHAT = "telegram:42:chat:99";
const WAIT_MS = 10_000;

function waitForDeliveryCount(gateway, sessionKey, count, label) {
  let settled = false;
  let settle;
  let timer;
  const promise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`timed out waiting for ${label}`));
    }, WAIT_MS);
    settle = {
      resolve: (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    };
  });
  const check = async () => {
    try {
      const list = await gateway.cronOutbox.list(sessionKey, context);
      if (list.length >= count) settle.resolve(list);
    } catch (error) {
      settle.reject(error);
    }
  };
  const unsub = gateway.harness.observeCommits({
    advance: () => { void check(); },
    end: () => {},
  });
  void check();
  return promise.finally(() => unsub.detach());
}

function waitForOutcome(gateway, jobId, label) {
  let settled = false;
  let settle;
  let timer;
  const promise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`timed out waiting for ${label}`));
    }, WAIT_MS);
    settle = {
      resolve: (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    };
  });
  const unsub = gateway.harness.observeCommits({
    advance: async () => {
      try {
        const shown = await gateway.cronOperator.show(jobId, context);
        const job = shown[0];
        if (job !== undefined && job.lastOutcome !== null) settle.resolve(job);
      } catch (error) {
        settle.reject(error);
      }
    },
    end: () => {},
  });
  return promise.finally(() => unsub.detach());
}

async function openFixture(t, label, opts = {}) {
  const directory = opts.directory ?? await mkdtemp(join(tmpdir(), `pedellus-cron-cmd-${label}-`));
  const workspace = join(directory, "workspace");
  const dataDir = join(directory, "state");
  await mkdir(workspace, { recursive: true });

  const calls = [];
  const faux = fauxProvider({
    provider: PROVIDER,
    models: [
      { id: DEEP.modelId, name: "Deep Synthetic" },
      { id: FAST.modelId, name: "Fast Synthetic" },
    ],
  });
  const responder = (ctx, _opts, _state, model) => {
    faux.appendResponses([responder]);
    calls.push({ model: model.id, messages: ctx.messages });
    return fauxAssistantMessage(`handled by ${model.id}`);
  };
  faux.setResponses(opts.responses ?? [responder]);
  const models = createModels();
  models.setProvider(faux.provider);
  // A synthetic classifier the test answers per question; no external service.
  const classifierCalls = [];
  if (opts.classify !== undefined) {
    models.setProvider(typesafeProvider());
    models.classify = async (_model, input) => {
      classifierCalls.push(input);
      const [choice, confidence] = opts.classify(input.questions.answer.instructions, input.state);
      return {
        api: "typesafe-system-one", provider: "typesafe", model: "jev-latest", stopReason: "stop", timestamp: 0,
        answers: { answer: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } } },
      };
    };
  }

  const presets = opts.presets ?? {
    deep: { ...DEEP },
    fast: { ...FAST },
  };
  const configFile = join(directory, "config.json");
  await writeFile(configFile, `${JSON.stringify({
    workspace,
    dataDir,
    modelPresets: presets,
    modelPreset: opts.defaultPreset ?? "deep",
    toolAllowlist: opts.toolAllowlist ?? ["bash"],
    episodeSummary: { enabled: false },
    cron: { enabled: true },
    ...(opts.classify === undefined || opts.classifierModel === false ? {} : { classifierModel: CLASSIFIER }),
    ...(opts.disableTelegram ? {} : {
      telegram: {
        tokenEnv: "PEDELLUS_TEST_TG_TOKEN",
        allowFrom: opts.allowFrom ?? ["42"],
      },
    }),
  }, null, 2)}\n`);
  process.env.PEDELLUS_TEST_TG_TOKEN = "123456:test-token";

  const config = await loadConfig(configFile);
  const gateway = await openGateway(config, context, { models });
  if (!opts.keepDirectory) {
    t.after(async () => {
      await gateway.close(context).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    });
  }
  return { directory, workspace, dataDir, config, gateway, faux, calls, models, classifierCalls };
}

async function seedChat(gateway, sessionKey = TELEGRAM_CHAT) {
  await gateway.conversationFor(sessionKey, context);
  const match = /^telegram:([^:]+):chat:(\d+)$/.exec(sessionKey);
  if (match !== null) {
    const [, botId, chatId] = match;
    const stateConv = await gateway.conversationFor(`telegram:${botId}:channel-state`, context);
    await stateConv.commit(async (tx) => {
      const doc = await tx.doc(TelegramState, stateConv.id);
      doc.origins[chatId] = {
        botId,
        chatType: "private",
        senderId: "42",
        admittedAtMs: Date.now(),
      };
    }, context);
  }
}

test("background cron job uses its configured preset instead of origin chat model, and fails closed if preset is removed", async (t) => {
  const fixture = await openFixture(t, "preset", { keepDirectory: true });
  const { directory, gateway, calls } = fixture;
  try {
    await seedChat(gateway);
    const created = await gateway.cronOperator.create(TELEGRAM_CHAT, {
      message: "Run cheap summary",
      preset: "fast",
      schedule: { kind: "after", afterMs: 100 },
      idempotencyKey: "preset-1",
    }, context);
    assert.equal(created.status, "scheduled");
    const done = await waitForOutcome(gateway, created.jobId, "preset job");
    assert.equal(done.lastOutcome?.status, "ok");
    assert.equal(done.preset, "fast");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, FAST.modelId);

    // Schedule a second job with `fast` further out, close, reopen without `fast`, and verify fail-closed.
    const second = await gateway.cronOperator.create(TELEGRAM_CHAT, {
      message: "Run after preset removed",
      preset: "fast",
      schedule: { kind: "after", afterMs: 300 },
      idempotencyKey: "preset-2",
    }, context);
    assert.equal(second.status, "scheduled");
    await gateway.close(context);

    const reopened = await openFixture(t, "preset-reopen", {
      directory,
      keepDirectory: true,
      presets: { deep: { ...DEEP } },
      defaultPreset: "deep",
    });
    try {
      const failed = await waitForOutcome(reopened.gateway, second.jobId, "removed preset job");
      assert.equal(failed.lastOutcome?.status, "error");
      assert.match(failed.lastOutcome?.error ?? "", /model preset "fast" is no longer configured/);
      assert.equal(reopened.calls.length, 0);
    } finally {
      await reopened.gateway.close(context).catch(() => undefined);
    }
  } finally {
    await gateway.close(context).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("standalone command job runs without any model turn: delivers stdout, stays silent on empty stdout, and reports failure", async (t) => {
  const { gateway, calls } = await openFixture(t, "command");
  await seedChat(gateway);

  // 1. Exit 0 with stdout -> delivered to outbox, zero LLM calls.
  const alert = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    intent: "command",
    command: "printf 'disk usage 92%%\\n'",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "cmd-alert",
  }, context);
  assert.equal(alert.status, "scheduled");
  const alertDone = await waitForOutcome(gateway, alert.jobId, "command alert");
  assert.equal(alertDone.lastOutcome?.status, "ok");
  assert.equal(alertDone.intent, "command");
  assert.equal(calls.length, 0);
  const deliveries1 = await gateway.cronOutbox.list(TELEGRAM_CHAT, context);
  assert.equal(deliveries1.length, 1);
  assert.equal(deliveries1[0].text, "disk usage 92%");
  // The stdout copy into the origin transcript carries the untrusted-shell-output label, never the
  // background-result framing that would call it the agent's own message.
  const originChat = await gateway.conversationFor(TELEGRAM_CHAT, context);
  const copied = (await originChat.context(context)).messages
    .filter((m) => m.role === "user" && JSON.stringify(m.content).includes("disk usage 92%"));
  assert.equal(copied.length, 1, "the origin chat model sees the command output once");
  assert.match(JSON.stringify(copied[0].content), /\[scheduled command output - untrusted shell output/);

  // 2. Exit 0 with empty stdout -> quiet success, no delivery added, zero LLM calls.
  const quiet = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    intent: "command",
    command: "true",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "cmd-quiet",
  }, context);
  assert.equal(quiet.status, "scheduled");
  const quietDone = await waitForOutcome(gateway, quiet.jobId, "command quiet");
  assert.equal(quietDone.lastOutcome?.status, "ok");
  assert.equal(calls.length, 0);
  const deliveries2 = await gateway.cronOutbox.list(TELEGRAM_CHAT, context);
  assert.equal(deliveries2.length, 1);

  // 3. Exit 0 with stdout + silent: true -> suppressed delivery.
  const silent = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    intent: "command",
    command: "echo suppressed",
    silent: true,
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "cmd-silent",
  }, context);
  assert.equal(silent.status, "scheduled");
  const silentDone = await waitForOutcome(gateway, silent.jobId, "command silent");
  assert.equal(silentDone.lastOutcome?.status, "ok");
  const deliveries3 = await gateway.cronOutbox.list(TELEGRAM_CHAT, context);
  assert.equal(deliveries3.length, 1);

  // 4. Non-zero exit -> error outcome + one-shot failure triage wake (no raw stderr leaked, single delivery).
  const fail = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    intent: "command",
    command: "echo secret-stderr >&2; exit 2",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "cmd-fail",
  }, context);
  assert.equal(fail.status, "scheduled");
  const failDone = await waitForOutcome(gateway, fail.jobId, "command fail");
  assert.equal(failDone.lastOutcome?.status, "error");
  assert.equal(failDone.lastOutcome?.error, "command exited with status 2");
  assert.doesNotMatch(failDone.lastOutcome?.error ?? "", /secret-stderr/);
  const deliveries4 = await waitForDeliveryCount(gateway, TELEGRAM_CHAT, 2, "command failure triage delivery");
  assert.equal(calls.length, 1, "one-shot triage wakes the agent once");
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /secret-stderr/);
  assert.equal(deliveries4.length, 2);
  assert.doesNotMatch(deliveries4[1].text, /secret-stderr/);
  assert.equal(deliveries4[1].text, `handled by ${DEEP.modelId}`);
});

test("pre-check gate skips model turn on empty stdout, wakes preset model with check output on change, and wakes one-shot triage on error", async (t) => {
  const { gateway, calls } = await openFixture(t, "check");
  await seedChat(gateway);

  // 1. Empty stdout -> skips LLM cleanly and silently.
  const skip = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    message: "Refresh now.md",
    check: "true",
    preset: "fast",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "check-skip",
  }, context);
  assert.equal(skip.status, "scheduled");
  const skipDone = await waitForOutcome(gateway, skip.jobId, "check skip");
  assert.equal(skipDone.lastOutcome?.status, "ok");
  assert.match(skipDone.lastOutcome?.error ?? "", /model turn skipped/);
  assert.equal(calls.length, 0);
  assert.equal((await gateway.cronOutbox.list(TELEGRAM_CHAT, context)).length, 0);

  // 2. Non-empty stdout -> wakes `fast` preset model with `[scheduled check output]`.
  const trigger = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    message: "Refresh now.md",
    check: "printf 'calendar: dentist at 15:00\\n'",
    preset: "fast",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "check-trigger",
  }, context);
  assert.equal(trigger.status, "scheduled");
  const triggerDone = await waitForOutcome(gateway, trigger.jobId, "check trigger");
  assert.equal(triggerDone.lastOutcome?.status, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, FAST.modelId);
  const promptText = calls[0].messages
    .filter((m) => m.role === "user")
    .flatMap((m) => (typeof m.content === "string" ? [m.content] : m.content.filter((b) => b.type === "text").map((b) => b.text)))
    .join("\n");
  assert.match(promptText, /Refresh now\.md/);
  assert.match(promptText, /\[scheduled check output — untrusted command output/);
  assert.match(promptText, /calendar: dentist at 15:00/);

  // 3. Non-zero exit -> error outcome + one-shot failure triage in origin chat (using origin model).
  const broken = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    message: "Refresh now.md",
    check: "exit 3",
    preset: "fast",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "check-fail",
  }, context);
  assert.equal(broken.status, "scheduled");
  const brokenDone = await waitForOutcome(gateway, broken.jobId, "check fail");
  assert.equal(brokenDone.lastOutcome?.status, "error");
  assert.match(brokenDone.lastOutcome?.error ?? "", /check failed: command exited with status 3/);
  const deliveriesAfterBroken = await waitForDeliveryCount(gateway, TELEGRAM_CHAT, 2, "check failure triage delivery");
  assert.equal(calls.length, 2, "one-shot failure triage wakes origin chat once");
  assert.equal(calls[1].model, DEEP.modelId, "triage uses origin chat model, not the job preset");
  assert.equal(deliveriesAfterBroken[1].text, `handled by ${DEEP.modelId}`);
});

test("an origin check job pins the chat's own preset, may answer [QUIET], and fails closed on another model", async (t) => {
  const answers = [
    "[QUIET]\nKnown photo-cleanup load; nothing new.",
    "Disk is missing; please look.",
    "Preset fast is missing; left the job paused for an explicit reschedule.",
  ];
  const seen = [];
  const responder = (ctx, _opts, _state, model) => {
    faux.appendResponses([responder]);
    seen.push(model.id);
    return fauxAssistantMessage(answers.shift() ?? "unexpected");
  };
  const fixture = await openFixture(t, "quiet", { responses: [(...args) => responder(...args)] });
  const { gateway, faux } = fixture;
  await seedChat(gateway);
  const job = (key, extra) => gateway.cronOperator.create(TELEGRAM_CHAT, {
    message: "Investigate; answer [QUIET] when already understood.",
    mode: "origin",
    check: "printf 'evidence\\n'",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: key,
    ...extra,
  }, context);

  await assert.rejects(
    gateway.cronOperator.create(TELEGRAM_CHAT, {
      message: "No check", allowQuiet: true, schedule: { kind: "after", afterMs: 80 }, idempotencyKey: "no-check",
    }, context),
    /allowQuiet requires a message job with a check command/,
  );

  const quiet = await job("quiet-1", { preset: "deep", allowQuiet: true });
  const quietDone = await waitForOutcome(gateway, quiet.jobId, "quiet run");
  assert.equal(quietDone.lastOutcome?.status, "ok");
  assert.match(quietDone.lastOutcome?.error ?? "", /stay quiet/);
  assert.equal(quietDone.allowQuiet, true);
  assert.equal((await gateway.cronOutbox.list(TELEGRAM_CHAT, context)).length, 0, "a quiet answer is not delivered");
  const chat = await gateway.conversationFor(TELEGRAM_CHAT, context);
  const transcript = JSON.stringify((await chat.context(context)).messages);
  assert.match(transcript, /Known photo-cleanup load/, "the quiet answer stays in the chat for later context");

  const loud = await job("loud-1", { preset: "deep", allowQuiet: true });
  assert.equal((await waitForOutcome(gateway, loud.jobId, "loud run")).lastOutcome?.status, "ok");
  const outbox = await gateway.cronOutbox.list(TELEGRAM_CHAT, context);
  assert.equal(outbox.length, 1);
  assert.match(outbox[0].text, /Disk is missing/);
  assert.deepEqual(seen, [DEEP.modelId, DEEP.modelId], "the chat's own model answered both runs");

  const other = await job("other-model", { preset: "fast", allowQuiet: true });
  const otherDone = await waitForOutcome(gateway, other.jobId, "mismatched preset");
  assert.equal(otherDone.lastOutcome?.status, "error");
  assert.match(otherDone.lastOutcome?.error ?? "", /the chat's current model is not model preset "fast"/);
  assert.equal(otherDone.failureTriage?.gate, "run");
  assert.equal(otherDone.failureTriage?.failureClass, "run_error");
  assert.equal(otherDone.nextAtMs, null, "a failed one-shot keeps no timer armed");
  const notices = await waitForDeliveryCount(gateway, TELEGRAM_CHAT, 2, "mismatched preset triage delivery");
  assert.equal(notices.length, 2);
  assert.deepEqual(seen, [DEEP.modelId, DEEP.modelId, DEEP.modelId],
    "the failed job started no model turn; origin-chat triage used the chat model");
  assert.match(notices[1].text,
    /Preset fast is missing;[\s\S]*The check that started it reported:\nevidence/,
    "the triage answer still carries what the check detected");
});

test("isCronQuietAnswer matches unambiguous leading [QUIET] forms and rejects boundary non-matches", () => {
  const quietCases = [
    ["exact marker", "[QUIET]"],
    ["leading and trailing spaces", "  [QUIET]   "],
    ["leading blank lines and BOM", "\uFEFF\n\r\n  [QUIET]"],
    ["multiline LF", "[QUIET]\nKnown photo-cleanup load; nothing new."],
    ["multiline CRLF", "[QUIET]\r\nKnown photo-cleanup load; nothing new."],
    ["multiline CR", "[QUIET]\rKnown photo-cleanup load; nothing new."],
    ["same-line prose", "[QUIET] Disk free is 42 GiB, above threshold."],
    ["same-line kaomoji", "[QUIET] (・_・)ゞ"],
    ["same-line tab", "[QUIET]\tNothing actionable."],
    ["same-line unicode space", "[QUIET]\u3000問題なし"],
    ["same-line prose with multiline tail", "[QUIET] Disk free 42 GiB\nChecked /mnt/data too."],
    ["same-line spaced dash", "[QUIET] - All healthy."],
    ["attached colon with text", "[QUIET]: Disk free is healthy."],
    ["attached colon with CRLF", "[QUIET]:\r\nNothing new."],
    ["attached colon at EOF", "[QUIET]:"],
    ["attached period at EOF", "[QUIET]."],
    ["attached period with text", "[QUIET]. All clear."],
    ["attached em-dash", "[QUIET]—All clear."],
    ["attached en-dash", "[QUIET]–All clear."],
  ];
  for (const [label, sample] of quietCases) {
    assert.equal(isCronQuietAnswer(sample), true, `expected quiet match for ${label}: ${JSON.stringify(sample)}`);
  }

  const loudCases = [
    ["empty string", ""],
    ["whitespace only", "   \r\n\t  "],
    ["extended word inside brackets", "[QUIETLY]"],
    ["extended word with prose", "[QUIETLY] Disk free is fine."],
    ["attached suffix letters", "[QUIET]LY"],
    ["attached plural", "[QUIET]s"],
    ["attached digit", "[QUIET]1"],
    ["attached underscore", "[QUIET]_note"],
    ["attached hyphen token", "[QUIET]-alert"],
    ["attached colon without space", "[QUIET]:foo"],
    ["attached dot without space", "[QUIET].log"],
    ["ellipsis", "[QUIET]..."],
    ["markdown link", "[QUIET](https://example.com)"],
    ["markdown ref link", "[QUIET][ref]"],
    ["double brackets", "[[QUIET]]"],
    ["questioning marker", "[QUIET]? No, disk is 95% full."],
    ["double-quoted marker", '"[QUIET]"'],
    ["single-quoted marker", "'[QUIET]'"],
    ["backtick-quoted marker", "`[QUIET]` was not returned: disk is full."],
    ["fenced code block", "```\n[QUIET]\n```"],
    ["blockquote", "> [QUIET]\nQuoted prior reply."],
    ["bullet list", "- [QUIET]"],
    ["bold markdown", "**[QUIET]**"],
    ["marker later on first line", "Alert: disk 95% full [QUIET]"],
    ["marker on later line", "Alert: disk 95% full.\n[QUIET]"],
    ["lowercase", "[quiet]"],
    ["title case with text", "[Quiet] Disk free is fine."],
    ["inner spaces", "[ QUIET ]"],
    ["retired silent marker", "[SILENT]"],
    ["failure marker alone", "[FAILED]"],
    ["failure marker before quiet", "[FAILED]\n[QUIET]"],
  ];
  for (const [label, sample] of loudCases) {
    assert.equal(isCronQuietAnswer(sample), false, `expected deliverable (non-quiet) for ${label}: ${JSON.stringify(sample)}`);
  }
});

test("allowQuiet suppresses unambiguous same-line/multiline [QUIET] answers while delivering boundary cases, non-allowQuiet runs, and failures", async (t) => {
  const answers = [
    "[QUIET] Disk free is 42 GiB, no alert needed.",
    "[QUIET] (・_・)ゞ",
    "[QUIET]: Benign maintenance spike.",
    "[QUIET]\r\nCRLF quiet note.",
    "[QUIETLY] Disk usage is 96%.",
    "`[QUIET]` was not emitted: disk usage is 96%.",
    "Disk usage is 96%.\n[QUIET]",
    "[QUIET](https://status.example.test) Check dashboard.",
    "[QUIET] Disk free is 42 GiB on a non-allowQuiet job.",
    "[FAILED]\n[QUIET]",
    "Failure inspected; left the job paused with evidence.",
    "   ",
    "   ",
  ];
  const responder = () => {
    faux.appendResponses([responder]);
    return fauxAssistantMessage(answers.shift() ?? "unexpected");
  };
  const fixture = await openFixture(t, "quiet-same-line", { responses: [(...args) => responder(...args)] });
  const { gateway, faux } = fixture;
  await seedChat(gateway);
  const runJob = async (key, extra = {}) => {
    const created = await gateway.cronOperator.create(TELEGRAM_CHAT, {
      message: "Investigate; begin with [QUIET] when benign.",
      mode: "origin",
      preset: "deep",
      check: "printf 'disk-check-evidence\\n'",
      allowQuiet: true,
      schedule: { kind: "after", afterMs: 60 },
      idempotencyKey: key,
      ...extra,
    }, context);
    return waitForOutcome(gateway, created.jobId, key);
  };

  // 1. Same-line prose, kaomoji, attached colon, and CRLF multiline all stay quiet and leave 0 outbox entries.
  for (const key of ["quiet-prose", "quiet-kaomoji", "quiet-colon", "quiet-crlf"]) {
    const done = await runJob(key);
    assert.equal(done.lastOutcome?.status, "ok", `${key} settles ok`);
    assert.match(done.lastOutcome?.error ?? "", /stay quiet/, `${key} records stay quiet`);
  }
  assert.equal((await gateway.cronOutbox.list(TELEGRAM_CHAT, context)).length, 0,
    "all unambiguous leading [QUIET] variants are suppressed");
  const chat = await gateway.conversationFor(TELEGRAM_CHAT, context);
  const transcript = JSON.stringify((await chat.context(context)).messages);
  assert.match(transcript, /Disk free is 42 GiB/, "origin transcript retains same-line quiet note");
  assert.match(transcript, /\(・_・\)ゞ/, "origin transcript retains kaomoji quiet note");

  // 2. Boundary non-matches on allowQuiet jobs MUST still be delivered.
  const boundaryExpectations = [
    ["loud-quietly", /\[QUIETLY\] Disk usage is 96%/],
    ["loud-quoted", /`\[QUIET\]` was not emitted/],
    ["loud-later-line", /Disk usage is 96%\.\n\[QUIET\]/],
    ["loud-markdown-link", /\[QUIET\]\(https:\/\/status\.example\.test\)/],
  ];
  for (const [key, pattern] of boundaryExpectations) {
    const done = await runJob(key);
    assert.equal(done.lastOutcome?.status, "ok", `${key} settles ok`);
    assert.equal(done.lastOutcome?.error, null, `${key} is not marked quiet`);
    const outbox = await gateway.cronOutbox.list(TELEGRAM_CHAT, context);
    assert.match(outbox.at(-1)?.text ?? "", pattern, `${key} delivers to outbox`);
  }

  // 3. A job without allowQuiet NEVER suppresses even an exact leading [QUIET] answer.
  const nonQuiet = await runJob("non-allow-quiet", { allowQuiet: false });
  assert.equal(nonQuiet.lastOutcome?.status, "ok");
  assert.equal(nonQuiet.lastOutcome?.error, null);
  let outbox = await gateway.cronOutbox.list(TELEGRAM_CHAT, context);
  assert.equal(outbox.length, 5);
  assert.match(outbox[4].text, /Disk free is 42 GiB on a non-allowQuiet job/);

  // 4. [FAILED]\n[QUIET] escalates to failure, triages once, and its answer carries check evidence.
  const reportedFailure = await runJob("failed-before-quiet");
  assert.equal(reportedFailure.lastOutcome?.status, "error");
  assert.match(reportedFailure.lastOutcome?.error ?? "", /run reported failure/);
  assert.equal(reportedFailure.failureTriage?.status, "pending");
  outbox = await waitForDeliveryCount(gateway, TELEGRAM_CHAT, 6, "reported failure triage delivery");
  assert.equal(outbox.length, 6);
  assert.equal((await gateway.cronOperator.show(reportedFailure.id, context))[0]?.failureTriage?.status, "completed");
  assert.match(outbox[5].text,
    /^Failure inspected; left the job paused with evidence\.\n\nThe check that started it reported:\ndisk-check-evidence/);

  // 5. Empty/whitespace answer on allowQuiet still classifies as empty-answer and surfaces an
  // owner-visible notice (here the fallback when its triage answer is also unusable).
  const emptyAnswer = await runJob("empty-answer");
  assert.equal(emptyAnswer.lastOutcome?.status, "ok");
  assert.equal(emptyAnswer.lastOutcome?.error, "empty answer (no visible text)");
  assert.equal(emptyAnswer.failureTriage?.status, "pending");
  outbox = await waitForDeliveryCount(gateway, TELEGRAM_CHAT, 7, "empty answer triage fallback");
  assert.equal(outbox.length, 7);
  assert.equal((await gateway.cronOperator.show(emptyAnswer.id, context))[0]?.failureTriage?.status, "failed");
  assert.match(outbox[6].text, /without an answer/);
  assert.match(outbox[6].text, /Automatic diagnosis did not produce a report/);
  assert.match(outbox[6].text, /The check that started it reported:\ndisk-check-evidence/,
    "an unusable allowQuiet answer still carries the committed check evidence in its fallback");

  // 6. Non-zero check failure wakes one-shot triage and delivers its answer even with allowQuiet: true.
  answers.push("Check failed (exit 2); I inspected it and left this job stopped.");
  const checkFailed = await runJob("check-failed", { check: "echo broken >&2; exit 2" });
  assert.equal(checkFailed.lastOutcome?.status, "error");
  assert.match(checkFailed.lastOutcome?.error ?? "", /check failed: command exited with status 2/);
  outbox = await waitForDeliveryCount(gateway, TELEGRAM_CHAT, 8, "allowQuiet check failure triage delivery");
  assert.equal(outbox.length, 8);
  assert.match(outbox[7].text, /Check failed \(exit 2\)/);
  assert.doesNotMatch(outbox[7].text, /did not complete/);
});

test("command and check are refused without bash in toolAllowlist, and existing jobs fail closed if bash is removed", async (t) => {
  const noBash = await openFixture(t, "no-bash", { toolAllowlist: ["read"] });
  await seedChat(noBash.gateway);
  await assert.rejects(
    () => noBash.gateway.cronOperator.create(TELEGRAM_CHAT, {
      intent: "command",
      command: "echo hi",
      schedule: { kind: "after", afterMs: 60_000 },
      idempotencyKey: "no-bash-cmd",
    }, context),
    /bash in toolAllowlist/,
  );
  await assert.rejects(
    () => noBash.gateway.cronOperator.create(TELEGRAM_CHAT, {
      message: "Check",
      check: "echo hi",
      schedule: { kind: "after", afterMs: 60_000 },
      idempotencyKey: "no-bash-check",
    }, context),
    /bash in toolAllowlist/,
  );

  // Schedule while bash is enabled, reopen without bash (permanently revokes), then re-enable bash -> still fails closed.
  const withBash = await openFixture(t, "remove-bash", { keepDirectory: true, toolAllowlist: ["bash"] });
  try {
    await seedChat(withBash.gateway);
    const created = await withBash.gateway.cronOperator.create(TELEGRAM_CHAT, {
      intent: "command",
      command: "echo should-not-run",
      schedule: { kind: "after", afterMs: 1_500 },
      idempotencyKey: "remove-bash-cmd",
    }, context);
    assert.equal(created.status, "scheduled");
    await withBash.gateway.close(context);

    // Open once without bash -> startup permanently stamps shellRevokedAtMs.
    const withoutBash = await openFixture(t, "remove-bash-reopen", {
      directory: withBash.directory,
      keepDirectory: true,
      toolAllowlist: ["read"],
    });
    await withoutBash.gateway.close(context);

    // Re-enable bash -> the previously revoked job MUST remain permanently revoked.
    const reenabled = await openFixture(t, "reenable-bash", {
      directory: withBash.directory,
      keepDirectory: true,
      toolAllowlist: ["bash"],
    });
    try {
      const done = await waitForOutcome(reenabled.gateway, created.jobId, "permanently revoked command");
      assert.equal(done.lastOutcome?.status, "error");
      assert.match(done.lastOutcome?.error ?? "", /permanently revoked/);
    } finally {
      await reenabled.gateway.close(context).catch(() => undefined);
    }
  } finally {
    await withBash.gateway.close(context).catch(() => undefined);
    await rm(withBash.directory, { recursive: true, force: true });
  }
});

test("command occurrence crashed after dispatch is not replayed on reopen and settles unknown", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pedellus-cron-replay-"));
  const dbPath = join(dir, "store.sqlite");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: FAST.modelId, name: "Fast" }] });
  const models = createModels();
  models.setProvider(faux.provider);

  let runs = 0;
  let releaseDispatch;
  const dispatched = new Promise((resolve) => { releaseDispatch = resolve; });

  const foundation1 = createCronFoundation({
    validateCommand: () => undefined,
    runCommand: async (_invocation, ctx) => {
      runs += 1;
      releaseDispatch();
      await new Promise((resolve) => {
        if (ctx.abortSignal?.aborted) resolve();
        else ctx.abortSignal?.addEventListener("abort", resolve, { once: true });
      });
      return { status: "ok", stdout: "unreachable" };
    },
  });
  const storage1 = await openFullSyncNodeSqliteStorage(dbPath, context);
  const reg1 = createRegistry();
  reg1.install(foundation1.extension);
  const harness1 = await Harness.open(storage1, { models, registry: reg1 }, context);
  harness1.resume();
  const root = await harness1.root(context, {});
  const owner = { owner: { ownerId: TELEGRAM_CHAT, sessionKey: TELEGRAM_CHAT } };
  const receipt = await foundation1.schedule(
    owner,
    { id: root.id, commit: (change, ctx) => harness1.commit(change, ctx) },
    {
      message: "",
      intent: "command",
      command: "echo side-effect",
      schedule: { kind: "after", afterMs: 50 },
      idempotencyKey: "replay-fence-1",
    },
    context,
  );
  await dispatched;
  assert.equal(runs, 1);
  // Simulate crash while command is in flight by closing the harness without completing it.
  await harness1.close(context);

  // Reopen with a new foundation: the run task sees `commandState: "dispatched"` and MUST NOT re-run.
  let replayed = 0;
  const foundation2 = createCronFoundation({
    validateCommand: () => undefined,
    runCommand: async () => {
      replayed += 1;
      return { status: "ok", stdout: "replayed!" };
    },
  });
  const storage2 = await openFullSyncNodeSqliteStorage(dbPath, context);
  const reg2 = createRegistry();
  reg2.install(foundation2.extension);
  const harness2 = await Harness.open(storage2, { models, registry: reg2 }, context);
  harness2.resume();
  t.after(() => harness2.close(context).catch(() => undefined));

  const readJob = async () => {
    const doc = await harness2.snapshot(CronJobsDoc, root.id, context);
    return doc?.jobs.find((j) => j.id === receipt.jobId);
  };
  let unsub;
  const job = await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timed out waiting for the replay-fenced job to settle"));
    }, WAIT_MS);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    unsub = harness2.observeCommits({
      advance: async () => {
        try {
          const current = await readJob();
          if (current?.lastOutcome != null) finish(current);
        } catch (error) {
          fail(error);
        }
      },
      end: () => {},
    });
    // One pre-subscription read covers a settle that happened between resume and here.
    readJob().then((current) => {
      if (current?.lastOutcome != null) finish(current);
    }, fail);
  }).finally(() => unsub?.detach());
  assert.equal(replayed, 0);
  assert.equal(job?.lastOutcome?.status, "unknown");
  assert.match(job?.lastOutcome?.error ?? "", /already dispatched before restart/);
});

test("private socket decodes command, check, preset, timeoutSeconds, and unknown outcomes end-to-end", async (t) => {
  const { directory, config, gateway } = await openFixture(t, "socket", { keepDirectory: true });
  let server;
  let client;
  t.after(async () => {
    await client?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await gateway.close(context).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });
  await seedChat(gateway);
  const socketPath = gatewaySocketPath((await prepareDataDirectory(config)).canonicalDataDir);
  server = await serveLocalGateway({
    socketPath,
    gateway,
    context,
    tools: [],
    contextRefresh: false,
    presets: true,
  });
  client = await connectLocalGateway({ socketPath, context });

  const created = await client.cronCreate(TELEGRAM_CHAT, {
    intent: "command",
    command: "true",
    timeoutSeconds: 30,
    schedule: { kind: "after", afterMs: 60_000 },
    idempotencyKey: "sock-cmd-1",
  }, context);
  assert.equal(created.status, "scheduled");
  assert.equal(created.job?.intent, "command");
  assert.equal(created.job?.name, "Scheduled command");
  assert.equal(created.job?.timeoutSeconds, 30);

  // Same-key retry dedupes over the socket.
  const retry = await client.cronCreate(TELEGRAM_CHAT, {
    intent: "command",
    command: "true",
    timeoutSeconds: 30,
    schedule: { kind: "after", afterMs: 60_000 },
    idempotencyKey: "sock-cmd-1",
  }, context);
  assert.equal(retry.status, "scheduled");
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.jobId, created.jobId);

  const shown = await client.cronShow(created.jobId, context);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].intent, "command");
  assert.equal(shown[0].command, "true");

  const cancelled = await client.cronCancel(created.jobId, context);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.job?.intent, "command");

  // Verify `lastOutcome.status === "unknown"` decodes cleanly over the private socket.
  const chat = await gateway.conversationFor(TELEGRAM_CHAT, context);
  await chat.commit(async (tx) => {
    const doc = await tx.doc(CronJobsDoc, chat.id);
    const stored = doc.jobs.find((j) => j.id === created.jobId);
    if (stored !== undefined) {
      stored.lastOutcome = {
        scheduledAtMs: Date.now() - 1000,
        finishedAtMs: Date.now(),
        status: "unknown",
        error: "command was already dispatched before restart; outcome is unknown and was not replayed",
        conversationId: chat.id,
      };
    }
  }, context);
  const shownUnknown = await client.cronShow(created.jobId, context);
  assert.equal(shownUnknown[0]?.lastOutcome?.status, "unknown");

  // Also test check + preset round-trip over the socket.
  const gated = await client.cronCreate(TELEGRAM_CHAT, {
    message: "Update summary",
    check: "echo diff",
    preset: "fast",
    timeoutSeconds: 15,
    schedule: { kind: "after", afterMs: 60_000 },
    idempotencyKey: "sock-gated-1",
  }, context);
  assert.equal(gated.status, "scheduled");
  assert.equal(gated.job?.preset, "fast");
  assert.equal(gated.job?.check, "echo diff");
  assert.equal(gated.job?.timeoutSeconds, 15);
  await client.cronCancel(gated.jobId, context);
});

test("disabling the origin channel revokes shell execution for existing jobs on reopen", async (t) => {
  const first = await openFixture(t, "chan-revoke", { keepDirectory: true });
  try {
    await seedChat(first.gateway);
    const created = await first.gateway.cronOperator.create(TELEGRAM_CHAT, {
      intent: "command",
      command: "echo should-not-execute",
      schedule: { kind: "after", afterMs: 300 },
      idempotencyKey: "chan-revoke-1",
    }, context);
    assert.equal(created.status, "scheduled");
    await first.gateway.close(context);

    const reopened = await openFixture(t, "chan-revoke-reopen", {
      directory: first.directory,
      keepDirectory: true,
      disableTelegram: true,
    });
    try {
      const done = await waitForOutcome(reopened.gateway, created.jobId, "disabled channel command");
      assert.equal(done.lastOutcome?.status, "error");
      assert.match(done.lastOutcome?.error ?? "", /shell command execution is not enabled/);
    } finally {
      await reopened.gateway.close(context).catch(() => undefined);
    }
  } finally {
    await first.gateway.close(context).catch(() => undefined);
    await rm(first.directory, { recursive: true, force: true });
  }
});

test("removing sender from allowFrom revokes shell execution for existing jobs on reopen", async (t) => {
  const first = await openFixture(t, "sender-revoke", { keepDirectory: true });
  try {
    await seedChat(first.gateway);
    const created = await first.gateway.cronOperator.create(TELEGRAM_CHAT, {
      intent: "command",
      command: "echo should-not-execute",
      schedule: { kind: "after", afterMs: 300 },
      idempotencyKey: "sender-revoke-1",
    }, context);
    assert.equal(created.status, "scheduled");
    await first.gateway.close(context);

    const reopened = await openFixture(t, "sender-revoke-reopen", {
      directory: first.directory,
      keepDirectory: true,
      allowFrom: ["999"],
    });
    try {
      const done = await waitForOutcome(reopened.gateway, created.jobId, "revoked sender command");
      assert.equal(done.lastOutcome?.status, "error");
      assert.match(done.lastOutcome?.error ?? "", /shell command execution is not enabled/);
    } finally {
      await reopened.gateway.close(context).catch(() => undefined);
    }
  } finally {
    await first.gateway.close(context).catch(() => undefined);
    await rm(first.directory, { recursive: true, force: true });
  }
});

test("whitespace-only stdout larger than the truncation cap still skips the model turn", async (t) => {
  const { gateway, calls } = await openFixture(t, "ws-trunc");
  await seedChat(gateway);
  const created = await gateway.cronOperator.create(TELEGRAM_CHAT, {
    message: "Should not run",
    check: "node -e 'process.stdout.write(\" \".repeat(40000))'",
    preset: "fast",
    schedule: { kind: "after", afterMs: 80 },
    idempotencyKey: "ws-trunc-1",
  }, context);
  assert.equal(created.status, "scheduled");
  const done = await waitForOutcome(gateway, created.jobId, "whitespace-only check");
  assert.equal(done.lastOutcome?.status, "ok");
  assert.match(done.lastOutcome?.error ?? "", /model turn skipped/);
  assert.equal(calls.length, 0);
});


test("the Discord origin rule shared with cron shell authority narrows exactly like ingress", async () => {
  const base = { allowFrom: ["1", "2"] };
  // A DM sender removed from `allowFrom` stays out even while still listed in `dmAllowFrom`.
  assert.equal(discordOriginAllowed("3", "dm", "30", undefined, { ...base, dmAllowFrom: ["3"] }), false);
  // A DM sender in both lists is allowed; a DM list alone never replaces `allowFrom`.
  assert.equal(discordOriginAllowed("1", "dm", "30", undefined, { ...base, dmAllowFrom: ["1"] }), true);
  assert.equal(discordOriginAllowed("2", "dm", "30", undefined, { ...base, dmAllowFrom: ["1"] }), false);
  // An absent or empty `dmAllowFrom` leaves `allowFrom` governing DMs.
  assert.equal(discordOriginAllowed("1", "dm", "30", undefined, base), true);
  assert.equal(discordOriginAllowed("2", "dm", "30", undefined, { ...base, dmAllowFrom: [] }), true);
  // An absent or empty `allowChannels` allows every channel, matching ingress.
  assert.equal(discordOriginAllowed("1", "channel", "40", undefined, base), true);
  assert.equal(discordOriginAllowed("1", "channel", "40", undefined, { ...base, allowChannels: [] }), true);
  // A listed parent channel admits its thread, and a thread listed by its own ID is admitted too.
  assert.equal(discordOriginAllowed("1", "thread", "41", "40", { ...base, allowChannels: ["40"] }), true);
  assert.equal(discordOriginAllowed("1", "thread", "41", "40", { ...base, allowChannels: ["41"] }), true);
  assert.equal(discordOriginAllowed("1", "thread", "41", "40", { ...base, allowChannels: ["42"] }), false);
  // A non-DM sender outside `allowFrom` is refused regardless of channel lists.
  assert.equal(discordOriginAllowed("3", "channel", "40", undefined, { ...base, allowChannels: ["40"] }), false);
});

const TREE = {
  start: "triage",
  nodes: {
    triage: {
      question: "Did anything change?",
      minConfidence: 0.6,
      fallback: { action: "notify" },
      choices: {
        nothing: { criterion: "No meaningful change.", action: "skip" },
        change: { criterion: "Something changed.", action: "next", node: "kind" },
      },
    },
    kind: {
      question: "How urgent is it?",
      choices: {
        routine: { criterion: "Routine update.", action: "run", message: "Routine refresh", preset: "fast" },
        urgent: { criterion: "Needs attention now.", action: "notify" },
      },
    },
  },
};

test("classify tree routes check output to skip, a per-outcome preset turn, notify or the low-confidence fallback", async (t) => {
  let answers = {};
  const { gateway, calls, classifierCalls } = await openFixture(t, "classify", {
    classify: (question) => answers[question],
  });
  await seedChat(gateway);
  const run = async (key, reply) => {
    answers = reply;
    const created = await gateway.cronOperator.create(TELEGRAM_CHAT, {
      message: "Default message",
      check: "printf 'calendar: dentist at 15:00\\n'",
      classify: TREE,
      schedule: { kind: "after", afterMs: 80 },
      idempotencyKey: key,
    }, context);
    assert.equal(created.status, "scheduled");
    return waitForOutcome(gateway, created.jobId, key);
  };

  const skipped = await run("classify-skip", { "Did anything change?": ["nothing", 0.9] });
  assert.equal(skipped.lastOutcome?.status, "ok");
  assert.match(skipped.lastOutcome?.error ?? "", /classifier chose skip \(triage: nothing/);
  assert.equal(calls.length, 0);
  assert.equal((await gateway.cronOutbox.list(TELEGRAM_CHAT, context)).length, 0);
  assert.equal(classifierCalls[0].state.output, "calendar: dentist at 15:00");

  const routed = await run("classify-run", { "Did anything change?": ["change", 0.9], "How urgent is it?": ["routine", 0.8] });
  assert.equal(routed.lastOutcome?.status, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, FAST.modelId, "the outcome's own preset, not the origin model");
  const prompt = JSON.stringify(calls[0].messages.filter((m) => m.role === "user"));
  assert.match(prompt, /Routine refresh/);
  assert.doesNotMatch(prompt, /Default message/);
  assert.match(prompt, /calendar: dentist at 15:00/);
  assert.match(prompt, /triage: change \(0\.90\) -> kind: routine \(0\.80\)/);
  // The second node sees the first node's answer.
  assert.deepEqual(classifierCalls.at(-1).state.previousAnswers, [{ question: "Did anything change?", answer: "change" }]);

  const notified = await run("classify-notify", { "Did anything change?": ["change", 0.9], "How urgent is it?": ["urgent", 0.9] });
  assert.equal(notified.lastOutcome?.status, "ok");
  assert.equal(calls.length, 1);
  const deliveries = await gateway.cronOutbox.list(TELEGRAM_CHAT, context);
  // The routed turn delivered its own answer first; notify delivers the raw check output.
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].text, "handled by fast-model");
  assert.equal(deliveries[1].text, "calendar: dentist at 15:00");

  const unsure = await run("classify-fallback", { "Did anything change?": ["nothing", 0.3] });
  assert.equal(unsure.lastOutcome?.status, "ok");
  assert.match(unsure.lastOutcome?.error ?? "", /classifier chose notify \(triage: nothing \(0\.30, below minConfidence\)\)/);
  assert.equal((await gateway.cronOutbox.list(TELEGRAM_CHAT, context)).length, 3);
  assert.equal(calls.length, 1);
});

test("classify refuses invalid trees and a missing classifier, and an open without the classifier revokes jobs permanently", async (t) => {
  const fixture = await openFixture(t, "classify-auth", { classify: () => ["nothing", 1], keepDirectory: true });
  const { directory, gateway } = fixture;
  try {
    await seedChat(gateway);
    const base = { message: "m", check: "true", schedule: { kind: "after", afterMs: 60_000 } };
    const refused = async (request, pattern) => {
      await assert.rejects(gateway.cronOperator.create(TELEGRAM_CHAT, { ...base, ...request }, context), pattern);
    };
    await refused({
      idempotencyKey: "cycle",
      classify: {
        start: "a",
        nodes: {
          a: { question: "q", choices: { x: { criterion: "c", action: "next", node: "b" }, y: { criterion: "c", action: "skip" } } },
          b: { question: "q", choices: { x: { criterion: "c", action: "next", node: "a" }, y: { criterion: "c", action: "skip" } } },
        },
      },
    }, /cycle/);
    await refused({ idempotencyKey: "no-check", check: undefined, classify: TREE }, /requires a message job with a check/);
    await refused({
      idempotencyKey: "typo",
      classify: { ...TREE, nodes: { ...TREE.nodes, triage: { ...TREE.nodes.triage, minconfidence: 0.8 } } },
    }, /unknown field 'minconfidence'/);
    await refused({ idempotencyKey: "proto", classify: { ...TREE, start: "toString" } }, /start must name a node/);
    await refused({ idempotencyKey: "bad-preset", classify: {
      start: "a",
      nodes: { a: { question: "q", choices: { x: { criterion: "c", action: "run", preset: "nope" }, y: { criterion: "c", action: "skip" } } } },
    } }, /unknown model preset/);

    const kept = await gateway.cronOperator.create(TELEGRAM_CHAT, { ...base, classify: TREE, idempotencyKey: "kept" }, context);
    assert.equal(kept.status, "scheduled");
    await gateway.close(context);

    const without = await openFixture(t, "classify-without", {
      directory, keepDirectory: true, classify: () => ["nothing", 1], classifierModel: false,
    });
    try {
      await assert.rejects(
        without.gateway.cronOperator.create(TELEGRAM_CHAT, { ...base, classify: TREE, idempotencyKey: "new" }, context),
        /classify requires classifierModel/,
      );
      const [shown] = await without.gateway.cronOperator.show(kept.jobId, context);
      assert.match(shown.classify ?? "", /revoked/);
    } finally {
      await without.gateway.close(context).catch(() => undefined);
    }

    // Restoring the same classifier never revives the job.
    const restored = await openFixture(t, "classify-restored", { directory, keepDirectory: true, classify: () => ["nothing", 1] });
    try {
      const [shown] = await restored.gateway.cronOperator.show(kept.jobId, context);
      assert.match(shown.classify ?? "", /revoked/);
    } finally {
      await restored.gateway.close(context).catch(() => undefined);
    }
  } finally {
    await gateway.close(context).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

// Owner email config validation: opt-in absence, TLS enforcement, inbound-requires-app,
// attachments-require-media, workers.toolAllowlist "email", and doctor env checks.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "../../dist/config/index.js";
import { runDoctor } from "../../dist/interfaces/doctor/index.js";

const BASE = {
  workspace: "/workspace",
  dataDir: "/store",
  model: { provider: "fixture", modelId: "chat" },
};

const VALID_SMTP = {
  host: "smtp.example.org",
  user: "bot@example.org",
  passwordEnv: "SMTP_PASS",
  from: "Pedellus <bot@example.org>",
};

const VALID_APP = {
  port: 43190,
  staticRoot: "/tmp/synthetic-pwa",
};

const VALID_IMAP = {
  host: "imap.example.org",
  user: "bot@example.org",
  passwordEnv: "IMAP_PASS",
};

test("email config is absent/disabled by default and normalizes valid SMTP/IMAP defaults", () => {
  const withoutEmail = parseConfig(BASE);
  assert.equal(withoutEmail.email, undefined);

  const smtpOnly = parseConfig({
    ...BASE,
    email: {
      ownerAddress: "Owner@Example.ORG",
      smtp: VALID_SMTP,
    },
  });
  assert.equal(smtpOnly.email.ownerAddress, "owner@example.org");
  assert.equal(smtpOnly.email.smtp.secure, true);
  assert.equal(smtpOnly.email.smtp.port, 465);
  assert.equal(smtpOnly.email.inbound, undefined);

  const starttls = parseConfig({
    ...BASE,
    email: {
      ownerAddress: "owner@example.org",
      smtp: { ...VALID_SMTP, secure: false, requireTls: true },
    },
  });
  assert.equal(starttls.email.smtp.secure, false);
  assert.equal(starttls.email.smtp.requireTls, true);
  assert.equal(starttls.email.smtp.port, 587);

  const withInbound = parseConfig({
    ...BASE,
    app: VALID_APP,
    media: { directory: "media" },
    email: {
      ownerAddress: "Owner@Example.ORG",
      smtp: VALID_SMTP,
      inbound: {
        imap: VALID_IMAP,
        attachments: { allowedTypes: ["application/pdf", "IMAGE/*"] },
      },
    },
  });
  assert.equal(withInbound.email.inbound.imap.secure, true);
  assert.equal(withInbound.email.inbound.imap.port, 993);
  assert.equal(withInbound.email.inbound.imap.mailbox, "INBOX");
  assert.deepEqual(withInbound.email.inbound.allowFrom, ["owner@example.org"]);
  assert.equal(withInbound.email.inbound.pollIntervalSeconds, 30);
  assert.equal(withInbound.email.inbound.maxBodyChars, 12_000);
  assert.equal(withInbound.email.inbound.postAction, "seen");
  assert.deepEqual(withInbound.email.inbound.attachments.allowedTypes, ["application/pdf", "image/*"]);
});

test("email config refuses cleartext, invalid addresses, inbound without app, and bad postAction", () => {
  // Cleartext SMTP refused.
  assert.throws(() => parseConfig({
    ...BASE,
    email: { ownerAddress: "owner@example.org", smtp: { ...VALID_SMTP, secure: false, requireTls: false } },
  }), /requireTls/);

  // Cleartext IMAP refused.
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: { ...VALID_IMAP, secure: false } },
    },
  }), /imap\.secure/);

  // Wildcards / display names / bad ownerAddress refused.
  for (const ownerAddress of ["*@example.org", "Owner <owner@example.org>", "not-an-email", ""]) {
    assert.throws(() => parseConfig({
      ...BASE,
      email: { ownerAddress, smtp: VALID_SMTP },
    }), /ownerAddress/);
  }

  // Raw secret instead of env var name refused.
  assert.throws(() => parseConfig({
    ...BASE,
    email: { ownerAddress: "owner@example.org", smtp: { ...VALID_SMTP, passwordEnv: "my-secret-pass!" } },
  }), /passwordEnv/);

  // Inbound requires app.
  assert.throws(() => parseConfig({
    ...BASE,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP },
    },
  }), /requires app/);

  // Attachments require media.
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP, attachments: { allowedTypes: ["image/png"] } },
    },
  }), /requires media/);

  // allowFrom refuses duplicates and wildcards.
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP, allowFrom: ["a@example.org", "A@example.org"] },
    },
  }), /duplicate/);
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP, allowFrom: ["*@example.org"] },
    },
  }), /allowFrom/);

  // postAction=move requires postActionMailbox different from mailbox.
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP, postAction: "move" },
    },
  }), /postActionMailbox/);
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: { ...VALID_IMAP, mailbox: "INBOX" }, postAction: "move", postActionMailbox: "inbox" },
    },
  }), /must differ/);

  // Bounds enforced.
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP, pollIntervalSeconds: 2 },
    },
  }), /pollIntervalSeconds/);
  assert.throws(() => parseConfig({
    ...BASE,
    app: VALID_APP,
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP, maxBodyChars: 10 },
    },
  }), /maxBodyChars/);

  // Unknown key rejected.
  assert.throws(() => parseConfig({
    ...BASE,
    email: { ownerAddress: "owner@example.org", smtp: VALID_SMTP, extra: true },
  }), /not a recognized option/);
});

test("workers.toolAllowlist accepts explicit 'email' and rejects email:state as cron route target", () => {
  const parsed = parseConfig({
    ...BASE,
    workers: { enabled: true, toolAllowlist: ["read", "email"] },
  });
  assert.deepEqual(parsed.workers.toolAllowlist, ["read", "email"]);

  assert.throws(() => parseConfig({
    ...BASE,
    cron: {
      enabled: true,
      routes: {
        bad: { origins: ["app:chat"], target: "email:state" },
      },
    },
  }), /chat session key/);
});

test("doctor checks email SMTP and IMAP password env vars without leaking secret values", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pedellus-email-doctor-"));
  const ws = join(root, "ws");
  const dataDir = join(root, "data");
  const pwa = join(root, "pwa");
  await mkdir(ws, { recursive: true });
  await mkdir(pwa, { recursive: true });
  await writeFile(join(pwa, "index.html"), "<!doctype html><title>test</title>");
  t.after(() => rm(root, { recursive: true, force: true }));

  const cfgPath = join(root, "config.json");
  await writeFile(cfgPath, JSON.stringify({
    workspace: ws,
    dataDir,
    model: { provider: "openai", modelId: "gpt-4o" },
    app: { port: 43190, staticRoot: pwa },
    email: {
      ownerAddress: "owner@example.org",
      smtp: VALID_SMTP,
      inbound: { imap: VALID_IMAP },
    },
  }));

  const secretSmtp = "SUPER-SECRET-SMTP-TOKEN-12345";
  let out = "";
  await runDoctor({
    configPath: cfgPath,
    output: { write: (s) => { out += s; } },
    env: { SMTP_PASS: secretSmtp },
    platform: "linux",
    nodeVersion: "v22.19.0",
    isWsl: false,
    socketProbe: async () => "closed",
  });
  assert.match(out, /\[OK\]\s+email smtp: env \(SMTP_PASS\) is set/);
  assert.match(out, /\[FAIL\] email imap: IMAP_PASS is not set/);
  assert.equal(out.includes(secretSmtp), false, "doctor must never echo secret values");
});

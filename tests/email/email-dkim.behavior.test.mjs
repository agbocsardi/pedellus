// RFC 6376 DKIM verifier tests using synthetic RSA-SHA256 / Ed25519-SHA256 keypairs and an
// injectable DNS TXT resolver (no network).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { verifyDkim } from "../../dist/channels/email/email-dkim.js";

function rsaFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey, txt: `v=DKIM1; k=rsa; p=${spki}` };
}

function ed25519Fixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { privateKey, txt: `v=DKIM1; k=ed25519; p=${spki}` };
}

function canonicalizeBodySimple(body) {
  const norm = body.replace(/\r?\n/g, "\r\n");
  if (norm === "") return "\r\n";
  let lines = norm.split("\r\n");
  if (lines.at(-1) === "") lines = lines.slice(0, -1);
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines.length === 0 ? "\r\n" : `${lines.join("\r\n")}\r\n`;
}

function canonicalizeBodyRelaxed(body) {
  const norm = body.replace(/\r?\n/g, "\r\n");
  if (norm === "") return "";
  let lines = norm.split("\r\n");
  if (lines.at(-1) === "") lines = lines.slice(0, -1);
  const out = lines.map((line) => line.replace(/[ \t]+/g, " ").replace(/[ \t]+$/g, ""));
  while (out.length > 0 && out.at(-1) === "") out.pop();
  return out.length === 0 ? "" : `${out.join("\r\n")}\r\n`;
}

function canonicalizeHeaderRelaxed(raw) {
  const colon = raw.indexOf(":");
  const name = raw.slice(0, colon).trim().toLowerCase();
  const value = raw.slice(colon + 1).replace(/\r\n/g, " ").replace(/[ \t]+/g, " ").trim();
  return `${name}:${value}`;
}

function signMessage({
  privateKey,
  algorithm = "rsa-sha256",
  canon = "relaxed/relaxed",
  domain = "example.org",
  selector = "sel1",
  from = "owner@example.org",
  subject = "Hello report",
  body = "Report body line\r\n",
  signedHeaders = ["from", "subject"],
  extraTags = [],
  extraHeaders = [],
}) {
  const [hCanon, bCanon] = canon.split("/");
  const canonBody = bCanon === "relaxed" ? canonicalizeBodyRelaxed(body) : canonicalizeBodySimple(body);
  const bh = createHash("sha256").update(canonBody, "latin1").digest("base64");
  const baseHeaders = [
    `From: ${from}`,
    `Subject: ${subject}`,
    ...extraHeaders,
  ];
  const dkimHeaderPrefix = [
    "DKIM-Signature: v=1",
    `a=${algorithm}`,
    `c=${canon}`,
    `d=${domain}`,
    `s=${selector}`,
    `h=${signedHeaders.join(":")}`,
    `bh=${bh}`,
    ...extraTags,
    "b=",
  ].join("; ");

  const lines = [];
  for (const hName of signedHeaders) {
    const found = [...baseHeaders].reverse().find((h) => h.toLowerCase().startsWith(`${hName.toLowerCase()}:`));
    if (found !== undefined) {
      lines.push(hCanon === "relaxed" ? canonicalizeHeaderRelaxed(found) : found);
    }
  }
  lines.push(hCanon === "relaxed" ? canonicalizeHeaderRelaxed(dkimHeaderPrefix) : dkimHeaderPrefix);
  const signingInput = Buffer.from(lines.join("\r\n"), "latin1");
  const sig = algorithm === "ed25519-sha256"
    ? sign(null, signingInput, privateKey).toString("base64")
    : sign("sha256", signingInput, privateKey).toString("base64");
  return Buffer.from(`${dkimHeaderPrefix}${sig}\r\n${baseHeaders.join("\r\n")}\r\n\r\n${body}`, "latin1");
}

test("verifyDkim passes valid RSA-SHA256 (relaxed and simple) and Ed25519-SHA256 signatures", async () => {
  const rsa = rsaFixture();
  const ed = ed25519Fixture();
  const resolveTxt = async (name) => {
    if (name === "sel1._domainkey.example.org") return [[rsa.txt]];
    if (name === "ed1._domainkey.example.org") return [[ed.txt]];
    throw new Error("NXDOMAIN");
  };

  const relaxed = signMessage({ privateKey: rsa.privateKey, canon: "relaxed/relaxed", from: "Owner <owner@mail.example.org>" });
  const r1 = await verifyDkim(relaxed, { resolveTxt, now: () => 1_700_000_000_000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.from, "owner@mail.example.org");
  assert.equal(r1.domain, "example.org");
  assert.equal(r1.algorithm, "rsa-sha256");

  const simple = signMessage({ privateKey: rsa.privateKey, canon: "simple/simple" });
  const r2 = await verifyDkim(simple, { resolveTxt });
  assert.equal(r2.ok, true);

  const edMsg = signMessage({ privateKey: ed.privateKey, algorithm: "ed25519-sha256", selector: "ed1" });
  const r3 = await verifyDkim(edMsg, { resolveTxt });
  assert.equal(r3.ok, true);
  assert.equal(r3.algorithm, "ed25519-sha256");
});

test("verifyDkim rejects tampered body/header, misaligned d=, l=, missing h= headers, expired x=, and multiple From", async () => {
  const rsa = rsaFixture();
  const resolveTxt = async () => [[rsa.txt]];

  // Tampered body.
  const valid = signMessage({ privateKey: rsa.privateKey });
  const tamperedBody = Buffer.from(valid.toString("latin1").replace("Report body line", "Evil injected line"), "latin1");
  assert.deepEqual(await verifyDkim(tamperedBody, { resolveTxt }), { ok: false, reason: "body-hash-mismatch" });

  // Tampered subject header.
  const tamperedSubject = Buffer.from(valid.toString("latin1").replace("Subject: Hello report", "Subject: Evil subject"), "latin1");
  assert.deepEqual(await verifyDkim(tamperedSubject, { resolveTxt }), { ok: false, reason: "bad-signature" });

  // Misaligned d= domain.
  const misaligned = signMessage({ privateKey: rsa.privateKey, domain: "attacker.example", from: "owner@example.org" });
  assert.deepEqual(await verifyDkim(misaligned, { resolveTxt }), { ok: false, reason: "misaligned-domain" });

  // Body-length tag l= forbidden.
  const withLength = signMessage({ privateKey: rsa.privateKey, extraTags: ["l=10"] });
  assert.deepEqual(await verifyDkim(withLength, { resolveTxt }), { ok: false, reason: "body-length-forbidden" });

  // Missing subject in h=.
  const missingSubject = signMessage({ privateKey: rsa.privateKey, signedHeaders: ["from"] });
  assert.deepEqual(await verifyDkim(missingSubject, { resolveTxt }), { ok: false, reason: "missing-required-headers" });

  // Expired x=.
  const expired = signMessage({ privateKey: rsa.privateKey, extraTags: ["t=1000", "x=2000"] });
  assert.deepEqual(await verifyDkim(expired, { resolveTxt, now: () => 2_500_000 }), { ok: false, reason: "signature-expired" });

  // Multiple From addresses in one header.
  const multiFrom = signMessage({ privateKey: rsa.privateKey, from: "owner@example.org, evil@example.org" });
  assert.deepEqual(await verifyDkim(multiFrom, { resolveTxt }), { ok: false, reason: "invalid-from" });

  // Duplicate From headers.
  const dupFrom = signMessage({
    privateKey: rsa.privateKey,
    extraHeaders: ["From: evil@attacker.example"],
  });
  assert.deepEqual(await verifyDkim(dupFrom, { resolveTxt }), { ok: false, reason: "invalid-from" });
});

test("verifyDkim bounds signature inspection and DNS lookups against hostile headers", async () => {
  const rsa = rsaFixture();
  let lookups = 0;
  const resolveTxt = async () => {
    lookups += 1;
    return [[rsa.txt]];
  };
  const valid = signMessage({ privateKey: rsa.privateKey }).toString("latin1");
  const fakeSigs = Array.from({ length: 40 }, (_, i) =>
    `DKIM-Signature: v=1; a=rsa-sha256; d=example.org; s=s${i}; h=from:subject; bh=AAAA; b=AAAA`,
  ).join("\r\n");
  const hostile = Buffer.from(`${fakeSigs}\r\n${valid}`, "latin1");
  const res = await verifyDkim(hostile, { resolveTxt, maxSignatures: 5, maxDnsLookups: 5 });
  assert.equal(res.ok, false);
  assert.ok(lookups <= 5, `expected bounded DNS lookups, got ${lookups}`);
});

test("verifyDkim rejects duplicate Subject headers, weak RSA keys, t=s subdomain, and handles folded b= and DNS timeout", async () => {
  const rsa = rsaFixture();
  const resolveTxt = async () => [[rsa.txt]];

  // Duplicate Subject header smuggling.
  const dupSubject = signMessage({
    privateKey: rsa.privateKey,
    extraHeaders: ["Subject: Spoofed title"],
  });
  assert.deepEqual(await verifyDkim(dupSubject, { resolveTxt }), { ok: false, reason: "duplicate-subject" });

  // Folded DKIM-Signature with space before CRLF preceding `b=`.
  const validBuf = signMessage({ privateKey: rsa.privateKey });
  const foldedRaw = validBuf.toString("latin1").replace("; b=", "; \r\n\tb=");
  // Re-sign the folded header via simple/relaxed by signing with relaxed header canonicalization.
  const foldedSigned = (() => {
    const raw = signMessage({ privateKey: rsa.privateKey, canon: "relaxed/relaxed" }).toString("latin1");
    return Buffer.from(raw.replace("; b=", "; \r\n\tb="), "latin1");
  })();
  const foldedRes = await verifyDkim(foldedSigned, { resolveTxt });
  assert.equal(foldedRes.ok, true, `expected folded DKIM-Signature to verify, got ${JSON.stringify(foldedRes)}`);
  assert.ok(foldedRaw.includes("; \r\n\tb="));

  // Weak 512-bit RSA key rejected per RFC 8301.
  const weak = generateKeyPairSync("rsa", { modulusLength: 512 });
  const weakDer = weak.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const weakMail = signMessage({ privateKey: weak.privateKey });
  assert.deepEqual(
    await verifyDkim(weakMail, { resolveTxt: async () => [[`v=DKIM1; k=rsa; p=${weakDer}`]] }),
    { ok: false, reason: "invalid-public-key" },
  );

  // DNS TXT `t=s` enforces exact domain match (subdomain rejected).
  const subMail = signMessage({ privateKey: rsa.privateKey, from: "owner@sub.example.org", domain: "example.org" });
  const strictTxt = `${rsa.txt}; t=s`;
  assert.deepEqual(
    await verifyDkim(subMail, { resolveTxt: async () => [[strictTxt]] }),
    { ok: false, reason: "misaligned-domain" },
  );

  // DNS timeout returns deferrable `dns-error`.
  const slowResolve = () => new Promise(() => {});
  const timeoutRes = await verifyDkim(validBuf, { resolveTxt: slowResolve, dnsTimeoutMs: 25 });
  assert.deepEqual(timeoutRes, { ok: false, reason: "dns-error" });
});

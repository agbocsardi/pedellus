#!/usr/bin/env node
// Parent-owned runtime fixture for the native iOS app (docs/NATIVE_IOS.md).
//
// It generates a short-lived self-signed certificate for localhost/127.0.0.1 in a
// private temporary directory, starts the existing PWA mock gateway over HTTPS on
// an ephemeral loopback port (push off, demo threads seeded) and prints one
// machine-readable startup line. The parent agent trusts that certificate in one
// simulator and points the app at the printed origin; nothing here signs anything,
// installs anything, or reaches a device, a simulator or the production gateway.
//
// `--self-check` runs the same fixture headlessly: it pairs, greets and replays
// over HTTPS/WebSocket with the generated certificate, then stops the mock and
// deletes the temporary material.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MOCK = path.join(REPO, "pwa", "app", "dev", "mock-gateway.mjs");
const PWA_APP = path.join(REPO, "pwa", "app");
/** The mock's alphabet without I and O; single use, so the value is fixed. */
const PAIR_CODE = "NATVFX42";
const CERT_DAYS = 2;
const STARTUP_PREFIX = "__mock_startup__";
const STARTUP_TIMEOUT_MS = 20_000;
const STEP_TIMEOUT_MS = 20_000;
const SELF_CHECK = process.argv.includes("--self-check");
/** docs/APP.md, "Custom avatar sprites": the six states the app must render. */
const AVATAR_STATES = ["idle", "queued", "thinking", "tool", "error", "offline"];

/** A fixed, credential-free diagnostic. Never carries a token, a key or a raw error. */
function failure(code) {
  return Object.assign(new Error(code), { code });
}

function makeCertificate(dir) {
  const keyPath = path.join(dir, "server-key.pem");
  const certPath = path.join(dir, "server-cert.pem");
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
      "-days", String(CERT_DAYS),
      "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=Pedellus Native Fixture",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-addext", "basicConstraints=critical,CA:TRUE",
      "-addext", "keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign",
    ], { stdio: "ignore", timeout: 30_000 });
  } catch {
    throw failure("openssl_failed");
  }
  chmodSync(keyPath, 0o600);
  return { keyPath, certPath };
}

/** Start the existing mock over TLS with push off; resolve once it reports its port. */
function startMock({ certPath, keyPath }) {
  const child = spawn(process.execPath, [MOCK, PAIR_CODE], {
    cwd: PWA_APP,
    env: {
      ...process.env,
      PORT: "0",
      NO_PUSH: "1",
      DEMO_THREADS: "1",
      NATIVE_FIXTURE: "1",
      STARTUP_JSON: "1",
      TLS_CERT: certPath,
      TLS_KEY: keyPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let tail = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(failure("mock_startup_timeout")), STARTUP_TIMEOUT_MS);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => process.stderr.write(`[mock] ${chunk}`));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      tail += chunk;
      let end = tail.indexOf("\n");
      while (end >= 0) {
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        end = tail.indexOf("\n");
        if (line.startsWith(`${STARTUP_PREFIX} `)) {
          let startup;
          try {
            startup = JSON.parse(line.slice(STARTUP_PREFIX.length + 1));
          } catch {
            clearTimeout(timer);
            reject(failure("mock_startup_malformed"));
            return;
          }
          clearTimeout(timer);
          resolve(startup);
        } else if (line !== "") {
          // Mock output is diagnostics for a human; stdout stays machine-readable JSON.
          console.error(`[mock] ${line}`);
        }
      }
    });
    child.once("error", () => {
      clearTimeout(timer);
      reject(failure("mock_spawn_failed"));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(failure(`mock_exited_${code ?? "signal"}`));
    });
  });
  return { child, ready };
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** One HTTPS request, trusting only the fixture's own certificate. */
function request(origin, ca, { method = "GET", pathname, body }) {
  return new Promise((resolve, reject) => {
    const options = {
      method,
      ca,
      timeout: STEP_TIMEOUT_MS,
      headers: body === undefined
        ? undefined
        : { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    };
    const req = httpsRequest(new URL(origin + pathname), options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("timeout", () => req.destroy(failure("request_timeout")));
    // A rejected certificate is the one failure worth naming apart from the rest.
    req.on("error", (err) =>
      reject(failure(
        err?.code === "DEPTH_ZERO_SELF_SIGNED_CERT" || err?.code === "SELF_SIGNED_CERT_IN_CHAIN"
          ? "certificate_rejected"
          : "request_failed",
      )));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Read frames from one stream in order, waiting for the next frame that matches. */
function makeReader(ws) {
  const buffered = [];
  const waiters = [];
  function settle() {
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      const at = buffered.findIndex(waiter.predicate);
      if (at < 0) continue;
      const [frame] = buffered.splice(at, 1);
      waiters.splice(index, 1);
      index -= 1;
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  }
  ws.on("message", (data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString("utf8"));
    } catch {
      return;
    }
    buffered.push(frame);
    settle();
  });
  ws.on("close", () => {
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(failure("stream_closed"));
    }
  });
  function read(code, predicate = () => true) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) waiters.splice(at, 1);
        reject(failure(code));
      }, STEP_TIMEOUT_MS);
      waiters.push(waiter);
      settle();
    });
  }
  return { read, buffered };
}

/** One foreground stream with the paired device cookie, trusting the fixture certificate. */
function openStream(origin, token, ca) {
  // The mock's own dependency tree; a repository install, never a global one.
  const { WebSocket } = createRequire(path.join(PWA_APP, "package.json"))("ws");
  const ws = new WebSocket(`${origin.replace(/^https/, "wss")}/v1/stream`, {
    headers: { cookie: `durable_device=${token}` },
    ca,
    handshakeTimeout: STEP_TIMEOUT_MS,
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(failure("stream_open_timeout")), STEP_TIMEOUT_MS);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once("error", () => {
      clearTimeout(timer);
      reject(failure("stream_open_failed"));
    });
    ws.once("unexpected-response", () => {
      clearTimeout(timer);
      reject(failure("stream_open_refused"));
    });
  });
}

/**
 * Bounded host-side smoke check against the running fixture: avatar fixtures, pairing,
 * hello with replay, then a resume that must replay nothing. Prints no credentials.
 */
async function selfCheck(origin, certPath) {
  const ca = readFileSync(certPath);
  const checks = [];
  const expect = (condition, code) => {
    if (!condition) throw failure(code);
  };

  // Synthetic avatar fixtures, unauthenticated like the gateway's own routes.
  const manifest = await request(origin, ca, { pathname: "/avatar/manifest.json" });
  expect(manifest.status === 200, "manifest_status");
  let parsed;
  try {
    parsed = JSON.parse(manifest.body);
  } catch {
    throw failure("manifest_json");
  }
  expect(parsed?.custom === true, "manifest_custom");
  for (const state of AVATAR_STATES) {
    const entry = parsed?.states?.[state];
    expect(
      typeof entry?.hold === "string" && typeof entry?.accent === "string",
      `manifest_state_${state}`,
    );
  }
  for (const name of ["idle.svg", "error-accent.svg"]) {
    const sprite = await request(origin, ca, { pathname: `/avatar/${name}` });
    expect(sprite.status === 200, `sprite_status_${name}`);
    expect(String(sprite.headers["content-type"]).startsWith("image/svg+xml"), `sprite_type_${name}`);
    expect(sprite.headers["content-security-policy"] === "sandbox", `sprite_csp_${name}`);
    expect(sprite.body.startsWith("<svg"), `sprite_body_${name}`);
  }
  // There is no filesystem route: an encoded parent path is just an unknown sprite.
  const escaped = await request(origin, ca, {
    pathname: "/avatar/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
  });
  expect(escaped.status === 404, "sprite_traversal");
  checks.push("avatar-fixtures");

  // Pairing: one refused attempt, then the fixture's single-use code.
  const refused = await request(origin, ca, {
    method: "POST",
    pathname: "/v1/pair",
    body: JSON.stringify({ code: "WRONG234", label: "native-fixture" }),
  });
  expect(refused.status === 401, "pair_refused");
  const paired = await request(origin, ca, {
    method: "POST",
    pathname: "/v1/pair",
    body: JSON.stringify({ code: PAIR_CODE, label: "native-fixture" }),
  });
  expect(paired.status === 204, "pair_status");
  const cookies = Array.isArray(paired.headers["set-cookie"]) ? paired.headers["set-cookie"] : [];
  const cookie = cookies.find((value) => value.startsWith("durable_device="));
  expect(cookie !== undefined, "pair_cookie");
  const token = String(cookie).slice("durable_device=".length).split(";")[0];
  expect(/^[0-9a-f]{64}$/.test(token), "pair_token");
  checks.push("pair");

  // One foreground stream: hello, bounded replay, then a resume that replays nothing.
  const ws = await openStream(origin, token, ca);
  const { read, buffered } = makeReader(ws);
  try {
    ws.send(JSON.stringify({ type: "req", id: "check-hello", op: "hello", v: 2, cursor: null }));
    const hello = await read("hello_reply", (frame) => frame.type === "res" && frame.id === "check-hello");
    expect(hello.ok === true && hello.v === 2, "hello_fields");
    expect(Array.isArray(hello.commands) && hello.commands.length > 0, "hello_commands");
    expect(hello.head === null || Number.isSafeInteger(hello.head), "hello_head");
    checks.push("hello");

    const head = hello.head;
    let cursor = 0;
    let replayed = 0;
    while (head !== null && cursor < head) {
      const frame = await read("replay_frame", (each) => Number.isSafeInteger(each.cursor));
      expect(frame.type === "event" && frame.cursor > cursor, "replay_order");
      cursor = frame.cursor;
      replayed += 1;
    }
    expect(head === null || replayed > 0, "replay_empty");
    expect(head === null || cursor === head, "replay_head");
    checks.push("replay");

    ws.send(JSON.stringify({ type: "req", id: "check-hello-2", op: "hello", v: 2, cursor: head }));
    const again = await read("hello_reply", (frame) => frame.type === "res" && frame.id === "check-hello-2");
    expect(again.ok === true && again.head === head, "resume_head");
    ws.send(JSON.stringify({ type: "req", id: "check-threads", op: "threads" }));
    const threads = await read("threads_reply", (frame) => frame.type === "res" && frame.id === "check-threads");
    expect(threads.ok === true && Array.isArray(threads.threads), "threads_reply");
    expect(threads.threads.length >= 2, "threads_list");
    // Anything the mock replayed for the resume would arrive before this reply.
    expect(buffered.every((frame) => !Number.isSafeInteger(frame.cursor)), "replay_after_head");
    checks.push("resume");
  } finally {
    ws.close();
  }
  return checks;
}

async function main() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pedellus-native-mock-"));
  chmodSync(dir, 0o700);
  let mock = null;
  let stopping = false;

  const stop = async (reason) => {
    if (stopping) return;
    stopping = true;
    if (mock !== null) {
      try {
        mock.child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
      await waitForExit(mock.child);
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leftover private temporary directory is not worth failing the run over.
    }
    if (reason !== undefined) console.log(JSON.stringify({ event: "native-fixture-stop", reason }));
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      void stop(`signal:${signal}`).then(() => process.exit(0), () => process.exit(0));
    });
  }

  try {
    const cert = makeCertificate(dir);
    mock = startMock(cert);
    const startup = await mock.ready;
    const origin = startup?.origin;
    if (typeof origin !== "string" || !origin.startsWith("https://127.0.0.1:")) {
      throw failure("mock_origin_unexpected");
    }
    // The temporary material stays private: only these paths, never its contents.
    console.log(JSON.stringify({
      event: "native-fixture",
      origin,
      port: startup.port,
      pairCode: PAIR_CODE,
      caCertPath: cert.certPath,
      serverKeyPath: cert.keyPath,
      childPid: mock.child.pid,
      tempDir: dir,
    }));

    if (SELF_CHECK) {
      const checks = await selfCheck(origin, cert.certPath);
      await stop();
      console.log(JSON.stringify({ event: "self-check", ok: true, origin, checks }));
      return 0;
    }

    console.error(`native-mock: trust ${cert.certPath} in one simulator; Ctrl-C stops the fixture.`);
    mock.child.once("exit", (code) => {
      if (stopping) return;
      console.error(`native-mock: mock gateway exited (${code ?? "signal"})`);
      void stop("mock-exit").then(() => process.exit(1), () => process.exit(1));
    });
    // Serve until a signal stops us; SIGINT/SIGTERM/SIGHUP clean up above.
    await new Promise(() => {});
    return 0;
  } catch (err) {
    await stop();
    const code = typeof err?.code === "string" ? err.code : "unexpected";
    console.error(`native-mock: ${SELF_CHECK ? "self-check failed" : "fixture failed"}: ${code}`);
    if (SELF_CHECK) {
      console.log(JSON.stringify({ event: "self-check", ok: false, failure: code }));
    } else {
      console.log(JSON.stringify({ event: "native-fixture-failed", failure: code }));
    }
    return 1;
  }
}

process.exitCode = await main();

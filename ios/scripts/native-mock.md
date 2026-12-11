# Native fixture: parent-owned mock gateway

`ios/scripts/native-mock.mjs` is the runtime fixture the parent agent uses to
verify the native app against the existing PWA mock gateway over HTTPS. It is a
thin harness: it does not reimplement the mock protocol, and it never touches the
production gateway or a device.

What it does:

- generates a **short-lived (2 day) self-signed certificate** for
  `localhost` / `127.0.0.1` (`basicConstraints CA:TRUE`, SAN `DNS:localhost`,
  `IP:127.0.0.1`) with `openssl`, inside a private `mkdtemp` directory
  (`0700`, key `0600`);
- starts `pwa/app/dev/mock-gateway.mjs` with `PORT=0` (ephemeral loopback port),
  `NO_PUSH=1`, `DEMO_THREADS=1`, `NATIVE_FIXTURE=1`, `STARTUP_JSON=1`,
  `TLS_CERT`/`TLS_KEY`, and the fixed synthetic pair code `NATVFX42`;
- prints **one machine-readable JSON line on stdout** (mock chatter goes to
  stderr as `[mock] …`).

```json
{"event":"native-fixture","origin":"https://127.0.0.1:53421","port":53421,
 "pairCode":"NATVFX42","caCertPath":"/var/folders/…/server-cert.pem",
 "serverKeyPath":"/var/folders/…/server-key.pem","childPid":1234,
 "tempDir":"/var/folders/…/pedellus-native-mock-xxxxx"}
```

Prerequisites (repository install, never a global one):

```sh
npm ci --offline              # root deps, or: npm run install:pwa
node ios/scripts/native-mock.mjs
```

`node_modules` is not part of a checkout, so a fresh worktree needs one install
before the fixture can import `ws`/`web-push`.

## Parent procedure (one simulator, parent only)

1. `node ios/scripts/native-mock.mjs` and keep it running.
2. Trust the printed `caCertPath` in **one** simulator:
   `xcrun simctl keychain <udid> add-root-cert <caCertPath>`.
3. Point the app at the printed `origin` and pair with `pairCode`.
4. `Ctrl-C` when done. The script stops the mock, deletes the temporary
   directory and prints `{"event":"native-fixture-stop",…}`.

Avatar fixtures are served only with `NATIVE_FIXTURE=1`: an unauthenticated
`/avatar/manifest.json` with all six states (`idle`, `queued`, `thinking`,
`tool`, `error`, `offline`) and generated hold/accent SVGs per state. The sprite
name is matched against an allowlist; there is no filesystem route.

## Host-side smoke check

```sh
node ios/scripts/native-mock.mjs --self-check
```

It generates and uses its own certificate (no trust store, no simulator), then:

- fetches the avatar manifest and `idle.svg` + `error-accent.svg`, checks
  `image/svg+xml`, `Content-Security-Policy: sandbox`, `nosniff`, and that an
  encoded `../` path is just a 404;
- pairs: one refused code (`401`), then the fixture code (`204` + the
  `durable_device` cookie shape);
- opens one `/v1/stream` with that cookie, sends `hello` v2, reads the reply and
  every replayed durable event in cursor order up to `head`;
- re-sends `hello` with `cursor: head` and asserts nothing is replayed before the
  following `threads` reply;
- stops the mock, deletes the temporary material and prints
  `{"event":"self-check","ok":true,"checks":[…]}`, or
  `{"event":"self-check","ok":false,"failure":"<fixed code>"}` with exit code 1.

## Status and gaps

- **Not run in this worktree:** source-only change, so `--self-check`, the serve
  mode and a simulator run are the parent's to execute. No phone, signing,
  AltStore or free-provisioning claim is made here.
- SVG fixtures only: no PNG/WebP avatar sprite, so the app's PNG path is not
  covered by this fixture.
- The mock still sets its cookie without `Secure` (unchanged plain-HTTP
  development behaviour); pairing over HTTPS is otherwise identical.
- Cleanup covers `SIGINT`/`SIGTERM`/`SIGHUP`, an unexpected mock exit and a
  finished self-check. Diagnostics are fixed codes: no token, key or certificate
  material is printed.

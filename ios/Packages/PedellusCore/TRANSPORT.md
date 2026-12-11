# PedellusCore transport — app wiring

The foreground WebSocket for the merged core. Slice 2 of `../../../docs/NATIVE_IOS.md`;
the normative contract is `../../../pwa/protocol/v2.md`, and the transport mirrors
`pwa/app/src/conn.ts`. This file is the exact API an app model wires, not a
description of a future design.

```
Sources/PedellusCore/Transport/
  SessionTransport.swift   SessionScheduler, SessionClosed, SessionTransport/Channel,
                           URLSessionSessionTransport, LiveSessionScheduler
  GatewaySession.swift     ConnectionState, RequestOutcome, SessionPolicy, GatewaySession
```

## Wiring

```swift
// Once the credential is paired (Pairing/*) and the store opened (Storage/*):
let session = GatewaySession(credential: credential, store: store)

session.onHello = { hello in
    // A new stream: every ephemeral value is stale. Clear previews, statuses,
    // activities, models and logins, then show hello.agent / hello.commands /
    // hello.presets / hello.uploads / hello.voice / hello.voicePreset.
}
session.onDurable = { events, outcome in
    // The store committed. Re-read what you render; `outcome.outboxUpdates`
    // carries the send rows this commit moved (admitted by the owner echo, or
    // terminal by `settled`).
}
session.onEphemeral = { event in
    // Memory only: .preview, .status(label), .activity(steps), .model(preset,
    // request), .login(url). Never persisted; never a delivery claim.
}
session.onStateChange = { state in
    // Header subtitle and control gating. Honest text per case; no fake dot.
}

session.start()   // foreground: opens the stream and replays from the checkpoint
session.stop()    // background or disconnect: closes it, no reconnect
```

One session per paired device. `start()` opens exactly one socket; `stop()` closes
it and cancels every timer. A returning foreground calls `start()` again: the new
`hello` resumes from the committed checkpoint, so nothing durable is lost.

`state` is observable (`@Observable`, main actor): `.idle`, `.connecting`,
`.replaying`, `.open`, `.offline`, `.revoked`, `.updateRequired`, `.replaced`.
Only `.open` accepts outbox writes. `.revoked` (close 4401) means re-pair and
nothing reconnects; `.updateRequired` (4426) means the app is behind;
`.replaced` (4409) means another stream for this device owns it and the owner must
call `start()` to take it back.

## Requests

```swift
let outcome = await session.request(.tasks(id: "t1", thread: threadId))
switch outcome {
case .ok(.tasks(let tasks)):            // matched to this request's own op
case .failed(let code):                 // bad_request / too_large / unsupported /
                                        // not_ready / internal
case .notSent:                          // nothing was written: safe to retry
case .unknown(.timedOut), .unknown(.streamClosed):
    break                               // the gateway may have acted: do not retry blindly
}
```

- Replies are matched by request id and decoded as the request's own op, so a
  reply shaped for another op is `.failed(.internal)`, never a success.
- Default deadline is `policy.requestTimeout` (10 s). A written frame with no
  reply, or a socket that closed first, is `.unknown` — the honest value for an
  uncertain external outcome.
- `.hello` and `.ack` belong to the session: passing them here returns `.notSent`.
- `session.request` writes in `.connecting`/`.replaying`/`.open`; it does not
  queue. The outbox is the only durable queue.

## Sending

```swift
let row = try await session.enqueue(text: text, thread: thread)   // .queued offline
await session.drainOutbox()      // after an explicit retry, or when the app re-opens
```

- The key is minted once in `enqueue` (32 hex characters) and is the gateway's
  idempotency key for the whole send: relaunch, reconnect and retry all resend
  the same key. A key is never reused for a different message.
- `queued` (never written) → `sent` (written, no reply) on reconnect are resent;
  `admitted` follows the durable owner echo with that key (or the `ok` reply);
  `answered`/`failed`/`aborted` follow `settled`. A `!ok` reply to `send` is
  terminal (`failed`) and is never resent.
- An archived thread is read-only: `canWrite(thread:)` is `false`,
  `enqueue` throws `GatewaySessionError.readOnly`, and nothing is queued.
- Controls, questions, reactions, reads and thread operations go through
  `request` and are never retried by the session. A `.unknown` control is the
  app's to surface, exactly as v2.md requires.
- Attachments: uploads are the app's; `enqueue(attachments:)` takes upload ids
  and they are frozen on the row for its whole life.

## Media and voice

```swift
if let request = session.mediaRequest(id: attachment.id, view: .original) {
    // URLSessionEphemeral data(for: request) — this request carries this device's
    // cookie and no ambient one; never reuse its headers elsewhere.
}
if let request = session.mediaRequest(id: attachment.id, view: .preview) { … }
if let request = session.mediaRequest(id: attachment.id, view: .artifact) { … }
if let request = session.voiceRequest() {
    let task = URLSession(configuration: .ephemeral).webSocketTask(with: request)
}
```

Both requests are built from the paired origin only (`https://…/v1/files/<id>`,
`wss://…/v1/voice`), with `Cookie: durable_device=…` and
`httpShouldHandleCookies = false`. The caller owns its `URLSession`. A malformed
upload id yields `nil`. The voice socket's own protocol is `../../../docs/VOICE.md`.

## Behaviour the session already owns

- `hello` v2 first, then bounded replay batches (`replayBatch` events per batch;
  a full batch re-`hello`s from its newest cursor on the same stream) ending on
  `main`'s status.
- Durable events are collected into bounded commits (`replayWriteBatch`), stored,
  and only then acknowledged. The resume checkpoint advances inside the same
  transaction as the events it covers (`DurableStore.commit(_:safeCheckpoint:)`);
  a failed write freezes acks.
- Refusals fence acks: a malformed durable event, or a durable kind this build
  does not know, is never stored and never acked past (`floor` = its cursor − 1).
  An oversized server frame (above `serverFrameBytes`) is skipped and freezes
  acks. Both fences live for one socket: a reconnect replays from the checkpoint,
  re-refuses the same events and re-fences them there.
- 25 s ping, 10 s probe timeout, 1 s → 30 s jittered reconnect backoff, and the
  44xx close reactions above.
- The device cookie is a request header on an ephemeral `URLSession` with no
  cookie store, no cache and no redirects. The token is never logged or rendered.

## Known gaps

- The gateway's 44xx close codes are read from the raw code the
  `URLSessionWebSocketDelegate` reports, because
  `URLSessionWebSocketTask.closeCode` is a typed enum that may report `.invalid`
  for non-standard codes. Verify on device that a revoked device reaches
  `.revoked` (and does not reconnect) before relying on it.
- No upload (`POST /v1/upload`), push, shortcut or voice engine here: media/voice
  requests are handed out, their protocols are other slices.
- Background suspension gets no replay and no push on this Apple ID: the app
  replays on foreground and says so (`../../../docs/NATIVE_IOS_PARITY.md`).

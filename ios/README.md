# iOS client

The native companion is an iOS 26+ SwiftUI app for the existing app channel. Its
scope, design direction and implementation slices are in
`../docs/NATIVE_IOS.md`; the wire contract is `../pwa/protocol/v2.md` /
`../pwa/protocol/v2.ts`, backed by `../docs/APP.md`.

## Build and try the app

Use Xcode with the iOS 26 SDK or newer and XcodeGen. From the repository root
run `ios/scripts/build-simulator.sh` to generate the project and compile it.
Open `ios/Pedellus.xcodeproj`, select the Pedellus scheme and an iPhone
simulator, then run. **Try the demo** uses local sample conversations. The
`-demo` launch argument goes directly to that mode.

For direct installation select the connected iPhone and choose your Personal
Team under Signing & Capabilities. Use a unique bundle identifier if needed.
Keep signing changes local. Regenerating the project replaces manual settings.

For AltStore Classic, run `ios/scripts/build-ipa.sh` on the Mac. It builds
Release for iPhone, checks the platform, and packages the app under Payload in
`ios/build/Pedellus.ipa`. This file is unsigned.

To avoid manual file transfers and duplicate copies (AltStore Classic appends
your Personal Team ID to the bundle identifier when re-signing), publish to a
private tailnet-only AltStore Classic JSON source with
`ios/scripts/publish-altstore.sh`:

1. Host a private static directory over HTTPS on your tailnet (separate from the
   Pedellus gateway, never public/Funnel) serving `source.json` (`no-store`),
   `icon.png`, and versioned `Pedellus-<version>-<build>.ipa` files.
2. Put your local target details in gitignored `ios/.altstore.local` (or export
   them as environment variables):

   ```sh
   ALTSTORE_SSH_HOST="your-host"
   ALTSTORE_REMOTE_DIR="/path/to/altstore-public"
   ALTSTORE_BASE_URL="https://your-host.tailnet.ts.net:PORT"
   ```

3. Publish a new build with `./ios/scripts/publish-altstore.sh --bump --notes "Summary"`
   (or `--skip-build` to publish an existing `ios/build/Pedellus.ipa`). The
   script reads bundle ID, versions, `MinimumOSVersion`, privacy usage strings,
   and exact byte size directly from the packaged `Info.plist`, writes
   `source.json` atomically, and prunes older IPAs.
4. Add `<ALTSTORE_BASE_URL>/source.json` once in **AltStore → Sources → +**.
   Subsequent publishes appear as in-place updates in **AltStore → My Apps**
   without losing pairing or local history.

See [design status](DESIGN_STATUS.md), the [acceptance inventory](../docs/NATIVE_IOS_PARITY.md),
the [isolated HTTPS fixture](scripts/native-mock.md), and the
[installation notes](../docs/NATIVE_IOS.md#free-account-installation) for
verification scope and free-account refresh limits. Use the PWA for Web Push;
the native target has no APNs entitlement.

## Layout

```
ios/
  App/                            SwiftUI screens, theme and presentation model
  Features/                       avatar, conversation, media and voice modules
  project.yml                     XcodeGen project definition
  Packages/PedellusCore/          local Swift package (iOS 26 / macOS for swift test)
    Sources/PedellusCore/
      Wire/                       v2 models, validators, decoding, request encoding
      Storage/                    platform SQLite event store, projections, outbox, drafts
      Pairing/                    origin validation, POST /v1/pair, keychain credential
      Transport/                  foreground stream session, replay/ack, outbox drain
    Tests/PedellusCoreTests/      small regression tests for the integrity boundaries
    TRANSPORT.md                  exact GatewaySession API for the app model
  scripts/test-core.sh            swift test (host, no simulator)
  scripts/build-ipa.sh            unsigned Release iPhone IPA for AltStore Classic
  scripts/publish-altstore.sh     publish IPA + source.json to a private AltStore source
```

The package builds and tests on macOS through `scripts/test-core.sh`; it needs no
simulator, no gateway and no credentials. Do not point it at the production
gateway.

## Wire layer (`Wire/*`)

- `DurableEvent` is a typed enum of the seven durable kinds (`message`, `settled`,
  `divider`, `thread`, `question`, `reaction`, `read`). Every model holds only
  fields v2 defines, so unknown fields are dropped and never persisted.
- `WireDecoder.frame(_:responseOp:)` classifies one server frame:
  `.durable`, `.ephemeral` (memory-only `preview`/`status`/`activity`/`model`/
  `login`), `.response` (typed per request op), `.refused` or `.ignored`.
  A refused frame carries its cursor when it had a well-formed one:
  - a known durable kind whose required fields are missing or malformed is
    refused (never stored, never acked past);
  - an unknown event name **with** a cursor is refused (a newer gateway's durable
    kind);
  - an unknown name without a cursor is ignored, like any non-durable frame.
- `ClientRequest` encodes every request op in v2 (`hello` … `task.cancel`,
  including push ops) and validates the protocol's bounds before producing bytes;
  a bad field throws `WireError.invalidField`.
- `Wire` holds the v2 bounds and the pure field validators, matching v2.ts
  semantics: device labels and agent names are bounded in UTF-16 units, thread
  titles in code points, and the BMP/bidi/control rules are the same.
- `SpeechTags.strip(from:)` hides `[emotion=…]`, `[pace=…]` and sound tags
  outside code spans and fenced code blocks, mirroring
  `pwa/app/src/store/speech-tags.ts`. Rendering is the caller's job; durable text keeps
  the tags.

## Storage (`Storage/*`)

`DurableStore` is an actor over one platform-SQLite (`SQLite3`) connection. It
keeps the durable event log keyed by cursor, materialised projections
(messages joined from split parts, threads, questions, reactions, read state,
device-local view marks), the persistent send outbox, per-thread drafts and the
resume checkpoint.

```swift
let store = try DurableStore(path: path)
let outcome = try await store.commit(events, safeCheckpoint: safeCursor)
// outcome.checkpoint is the resume cursor; outcome.outboxUpdates are moved sends
try await store.enqueueSend(key: thread:text:attachments:)
try await store.markSendSent(key:)
let messages = try await store.messages(thread: "main")         // newest 200, oldest first
let thread = try await store.thread(id: "t_abc")                // main always exists
let questions = try await store.questions(thread: "main", openOnly: true)
let reaction = try await store.reaction(thread: "main", message: "m1")
let read = try await store.readCursor(thread: "main")
let events = try await store.events(thread: "main")             // dividers/settled history
try await store.setDraft(thread:text:) / draft(thread:) / clearDraft(thread:)
try await store.cacheHello(hello) / cachedHello()
try await store.prune() / resetAll()
```

### Safe checkpoint fencing

`commit(_:safeCheckpoint:)` stores events, projections and outbox receipts in one
transaction. It does **not** automatically resume from the highest stored cursor:
a transport may store cursor 7 and 9 while refusing an unknown or malformed
cursor 8, and resuming from 9 would skip 8 forever. The caller passes
`safeCheckpoint` = the highest cursor it may resume from (the greatest stored
cursor below any refused frame). Storing and checkpointing are one transaction,
so a crash cannot leave the checkpoint above its data; the store refuses a
checkpoint it never stored and then fails closed. Omitting `safeCheckpoint`
stores events without moving the fence, and `advanceSafeCheckpoint(to:)` moves
it later. Cursors need not be contiguous, and a duplicate replay is ignored.

After one failed write the actor refuses further writes (`StoreError.unavailable`)
until the store is reopened; reads keep the last committed state.

Retention (`StoreRetention(totalEvents: 10_000, messagesPerThread: 2_000)` by
default) runs inside the same commit transaction and only drops rows at or below
the checkpoint: the oldest log rows across all threads, and the oldest complete
messages per thread. A split message's parts are dropped together, an incomplete
split is never dropped, and a thread's newest log row stays. Rows above the
checkpoint are never pruned, so a store that is never checkpointed only grows;
call `prune()` after advancing the fence. `messages(thread:limit:)` returns at
most 200 messages per call and `events(thread:limit:)` at most 200 events.

The store never holds a credential: the token lives only in the keychain.

## Pairing (`Pairing/*`)

- `GatewayOrigin(parsing:)` accepts only an `https:` root origin with a host and
  no userinfo, query or fragment (`/` is allowed). `http:`, non-root paths and
  anything else throw `PairingError.invalidOrigin`.
- `PairClient(origin:)` validates the normalized code (8 characters from
  `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, case-insensitive input) and the label
  locally, then POSTs `/v1/pair` with no cookies and no cache. It accepts only
  `204`, extracts only the `durable_device` cookie value, and refuses any
  redirect (the task delegate returns `nil`, and a response whose URL moved is
  refused as well). `400`, `401`, `429` map to `PairingError.rejected`; other
  statuses never leak the body or headers.
- `PairCredential` carries origin, token and label; its description and debug
  description print `<redacted>` instead of the token.
- `KeychainCredentialStore` keeps one generic-password item
  (`app.pedellus.device` / `active`) with
  `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, not synchronizable, in the
  data protection keychain. Loads are validated; a corrupt item throws
  `PairingError.corruptCredential`. `delete()` supports local unpairing.

Each pairing gets a separate store. Save the new credential successfully
before removing the previous pairing’s files. A failed replacement must leave
the saved pairing usable. There is no migration between credentials.

## Transport (`Transport/*`)

`GatewaySession` is a `@MainActor @Observable` class that moves the store for one
explicitly started foreground stream: `hello` v2, bounded replay batches ending on
`main`'s status, commit-before-ack with a refusal fence, the outbox drain, a 25 s
ping with a 10 s probe timeout, and 1 s → 30 s jittered reconnect backoff. Media
and voice requests are handed out authenticated on the paired origin. Details and
the full contract: `Packages/PedellusCore/TRANSPORT.md`.

```swift
let session = GatewaySession(credential: credential, store: store)
session.onHello = { hello in /* clear ephemeral state, show capabilities */ }
session.onDurable = { events, outcome in /* store committed */ }
session.onEphemeral = { event in /* memory-only status/preview/… */ }
session.start()                       // foreground; stop() on background
let row = try await session.enqueue(text: text, thread: thread)
let outcome = await session.request(.tasks(id: "t1", thread: thread))
```

`.hello`/`.ack` are the session's own; `.notSent` means nothing was written, and
`.unknown` means the gateway may have acted (never retried blindly). Send keys are
minted once per row and survive relaunch and reconnect.

## Tests

```sh
ios/scripts/test-core.sh -j 2
bash ios/scripts/check-markdown-table.sh  # macOS SwiftUI layout checks
ios/scripts/check-protocol-fixtures.sh
node ios/scripts/native-mock.mjs --self-check
```

The tests cover malformed/unknown durable handling and field bounds, speech-tag
stripping, every request op's encoding, the atomic store/checkpoint/outbox
behaviour (including the refused-middle-cursor relaunch case and retention), the
pairing boundaries (origin validation, cookie extraction, redirect refusal,
redacted credentials, keychain round-trip through a test backend), and the session
against synthetic sockets: replay-then-ack, both refusal fences, an unanswered
request's deadline, an uncertain send resent under its original key across a
reconnect, archived read-only threads, revocation, and the authenticated
media/voice requests.

## Test boundaries

- The keychain is exercised through an in-memory backend in tests; the real
  keychain item is not written by the test suite (it needs the app's
  entitlement/identity).
- Retention drops old chat history at or below the checkpoint; a store that never
  checkpoints has no bound.

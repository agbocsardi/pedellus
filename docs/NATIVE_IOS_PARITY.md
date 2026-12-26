# Native iOS / PWA parity acceptance inventory

## Verification on 2026-12-12 (inventory refreshed 2026-12-26)

The integrated app targets iOS 26. The parent used one iPhone 17 simulator
on iOS 27.2 with an isolated HTTPS fixture. No production gateway was used.
Checked items have implementation and source review; retained automated
coverage is limited to the Core Swift tests and host checks below, plus tests
noted where they exist. Several checked app-level areas are source-reviewed
only (their temporary host harnesses were deleted). Unchecked items lack at
least a material part of implementation or runtime verification. See
[the run notes](../ios/DESIGN_STATUS.md).

The retained host checks cover 45 Core tests as of 2026-12-26 (PairingTests 9,
SessionTests 9, StoreTests 16, WireTests 11), 20 protocol examples,
AvatarChecks, Media HostChecks, MediaQueueCheck, MarkdownTableCheck and
ProtocolFixtureCheck. The Core tests include model-death settlement/retry,
superseded retry, cross-device failures, draft persistence and v1 settlement
migration. MediaQueueCheck restores an offline message with multiple files.
The protocol fixture generator imports `parseWire` from
`pwa/protocol/v2.ts` and still writes 20 examples. The simulator verified the
offline photo send across relaunch, a 160,000-character answer with the
keyboard up, inline and full-screen artifacts and local unpair followed by a
cold launch. Chat initially presents 24 items. Earlier items load in batches.
Very long Markdown has an inline excerpt and a full reader.

The simulator exercised SVG and microphone denial. Reduce Motion and large
text were exercised on the simulator with the Carpathian scenes (2026-12-13);
the system Reduce Motion toggle, raster art and a device pass still need visual
checks. Full VoiceOver order, long-text selection during updates, external
login, external sharing and a successful audio session still need dedicated
checks. Hardware signing and refresh require the owner's iPhone. Native remote
notifications are outside this free-account build.

## Shared identity and conversation

- [ ] Semantic day/dusk palette matching `pwa/app/src/styles.css` (including
  amber, destructive, bubble ink), shared robot artwork asset, native Dynamic
  Type and accessibility. Simulator review covered the Carpathian scenes,
  palette and 28 text/background contrast pairs (minimum 5.10:1).
- [ ] `/avatar/manifest.json`, custom hold/accent sprites, all six states,
  idle fallback, versioned cache, PNG/WebP/SVG support, single 260 ms accent
  settle (idle still; no repeating two-frame loop), failure fallback and Reduce
  Motion. No cookie sent to static avatar requests. Raster art and the system
  Reduce Motion toggle still need a visual pass.
- [x] Pair/restore/revoke/unpair; strict HTTPS + Keychain credentials and isolated
  per-pairing store; fixed errors and no secret-bearing logs.
- [x] Durable replay/paging/checkpoint/ack fencing, unknown event handling, complete
  split messages, bounded retention, offline reload and original-key outbox retry.
- [x] Live status, full-so-far preview, settled reasons/model failures
  including model-death failure cards, single superseded retry and cross-device
  failures, idle/new dividers, no persisted ephemeral state; pending sends
  don't duplicate echoes.
- [x] Honest queued/sent/admitted/answered/failed/aborted and unknown outcomes,
  manual retry/discard where applicable, no blind replay of uncertain controls.
- [ ] Markdown: fenced code + language/copy, inline code, headings/lists/quotes,
  links, tables (table layout covered by `MarkdownTableCheck`), horizontal
  overflow, text selection, exact speech-tag hiding outside code only. Streaming
  doesn't disrupt the reader's scroll/selection.
- [ ] Per-thread drafts/attachment picks/scroll memory, pinned-only autoscroll,
  jump-to-latest, catch-up indicator, keyboard and safe-area behavior. Draft
  persistence is covered by `StoreTests` and the paired simulator note.

## Thread and owner controls

- [x] Main pinned, side-thread title/badge/unread/running/error signals and quick
  bubbles, archived threads and reason, local cached message search plus remote
  debounced title search. No claim of full server history search.
- [x] Idempotent queued thread creation, rename, archive/restore and confirmations;
  archived threads read-only; max/title validation and fixed refusal receipts.
- [x] Fork from committed user/assistant, origin card jump/highlight, source fork
  chips, explicit parent navigation and exact cutoff behavior.
- [x] Advertised slash catalogue/filter/args validation, command sheet, stop/new
  context/restart confirmations, receipts and no hardcoded available authority.
- [ ] Deferred `/restart` notice and `/restart cancel` copy in `OwnerControls.swift`;
  source review only.
- [x] Model preset list/current selection/pending state, request-specific applied
  confirmation, timeout/refusal rather than optimistic success.
- [x] Questions: option/description, expiry hint, in-flight disabled, durable final
  state; typed answer path unchanged, don't infer answered from button tap.
- [x] Reactions: six-emoji palette, durable badges only, clear on repeat,
  explicit discoverable button (optional native long-press accelerator not
  implemented).
- [x] Activity: status, collapsible bounded tool list, timings/state/omitted count.
- [ ] Ephemeral MCP login: safe system-browser open and expiry; never persist URL.
  Native refuses to persist callback-shaped text in drafts/outbox; the PWA still
  queues arbitrary text and persists the outbox, so its callback guard remains
  open.
- [x] Tasks: owner/thread-scoped worker/cron lists, refresh while open on durable
  events, confirmed cancel and honest cancelled/finished/unknown result.
- [x] Shared reads: offline view marks, reconnect sync and older-host refusal handling.

## Files and audio

- [ ] Photos/files/clipboard image picks (HEIC/HEIF picks transcode to JPEG),
  metadata/dimensions, remove/retry, raw-byte upload + X-Filename encoding and
  byte progress, single-flight per pick, max10/max20MiB, offline persistent
  queue, no resend with consumed attachment ids.
- [ ] Private file fetch, preview dimensions reserve layout, native full-screen
  image zoom/pan/share/save, progressive full-res, missing-file honesty.
- [ ] Audio/voice-note player with duration/progress; generic file preview/download/
  share using local authenticated download then native Quick Look/share.
- [ ] Artifacts: preview/open/download/share with persistent native close chrome,
  nonpersistent isolated WebKit, scripts inline only, no network/cookies/navigation/
  bridge back into app. Never authenticate the artifact's subrequests.
- [ ] Voice notes: microphone permission on tap only, real metering, cancel/send,
  five-minute/20MiB cap, interruption/background/thread-change cleanup with preserved
  draft where possible; bounded private temporary storage.
- [ ] Voice calls: advertised capability only, separate call thread + active-context
  fork and own-request preset confirmation, bounded setup, authenticated voice
  socket, start/ready, 16kHz mono s16le capture, announced-rate playback, bounded30s
  queue, AEC, mute, routes, captions, interrupt/stop, idle frame-count fence,
  hangup/background/interruption cleanup and fixed close/error diagnostics.

## Platform difference: notifications

- [x] Explain honestly in app/docs: existing Web Push is PWA-only; native app with
  this free Apple ID has no APNs background wake-up. No pretending parity here.
- [x] Foreground replay and unread state still correct; suspension loses no durable
  history. No relay installed or paid entitlements enabled without owner approval.

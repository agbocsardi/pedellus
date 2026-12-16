# Native iOS / PWA parity acceptance inventory

## Verification on 2026-12-12

The integrated app targets iOS 26. The parent used one iPhone 17 simulator
on iOS 27.2 with an isolated HTTPS fixture. No production gateway was used.
Checked items have implementation, source review and relevant synthetic
coverage. Unchecked items are implemented but still lack a material part
of their runtime verification. See [the run notes](../ios/DESIGN_STATUS.md).

The host checks covered 42 Core tests, 20 protocol examples, avatar and
media logic, and restoring an offline message with multiple files. The
simulator verified the offline photo send across relaunch, a 160,000-character
answer with the keyboard up, inline and full-screen artifacts and local unpair
followed by a cold launch. Chat initially presents 24 items. Earlier items
load in batches. Very long Markdown has an inline excerpt and a full reader.

The simulator exercised SVG and microphone denial. Raster sprite rendering,
Reduce Motion, full VoiceOver order, long-text selection during updates,
external login, external sharing and a successful audio session still need
dedicated checks. Hardware signing and refresh require the owner's iPhone.
Native remote notifications are outside this free-account build.

## Shared identity and conversation

- [ ] Exact semantic palette from `pwa/app/src/styles.css` (including robot materials,
  amber, destructive, bubble ink), native Dynamic Type and accessibility.
- [ ] `/avatar/manifest.json`, custom hold/accent sprites, all six states,
  idle fallback, versioned cache, PNG/WebP/SVG support, exact two-frame cadence,
  failure fallback and Reduce Motion. No cookie sent to static avatar requests.
- [x] Pair/restore/revoke/unpair; strict HTTPS + Keychain credentials and isolated
  per-pairing store; fixed errors and no secret-bearing logs.
- [x] Durable replay/paging/checkpoint/ack fencing, unknown event handling, complete
  split messages, bounded retention, offline reload and original-key outbox retry.
- [x] Live status, full-so-far preview, settled reasons/model failures, idle/new
  dividers, no persisted ephemeral state; pending sends don't duplicate echoes.
- [x] Honest queued/sent/admitted/answered/failed/aborted and unknown outcomes,
  manual retry/discard where applicable, no blind replay of uncertain controls.
- [ ] Markdown: fenced code + language/copy, inline code, headings/lists/quotes,
  links, tables, horizontal overflow, text selection, exact speech-tag hiding
  outside code only. Streaming doesn't disrupt the reader's scroll/selection.
- [ ] Per-thread drafts/attachment picks/scroll memory, pinned-only autoscroll,
  jump-to-latest, catch-up indicator, keyboard and safe-area behavior.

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
- [x] Model preset list/current selection/pending state, request-specific applied
  confirmation, timeout/refusal rather than optimistic success.
- [x] Questions: option/description, expiry hint, in-flight disabled, durable final
  state; typed answer path unchanged, don't infer answered from button tap.
- [x] Reactions: six-emoji palette, durable badges only, clear on repeat, explicit
  discoverable button plus optional native long-press accelerator.
- [x] Activity: status, collapsible bounded tool list, timings/state/omitted count.
- [ ] Ephemeral MCP login: safe system-browser open and expiry; never persist URL;
  callback-shaped text not saved in local durable drafts/outbox (inspect PWA rule).
- [x] Tasks: owner/thread-scoped worker/cron lists, refresh while open on durable
  events, confirmed cancel and honest cancelled/finished/unknown result.
- [x] Shared reads: offline view marks, reconnect sync and older-host refusal handling.

## Files and audio

- [ ] Photos/files/clipboard image picks, metadata/dimensions, remove/retry,
  raw-byte upload + X-Filename encoding and byte progress, single-flight per pick,
  max10/max20MiB, offline persistent queue, no resend with consumed attachment ids.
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

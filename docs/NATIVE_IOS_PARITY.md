# Native iOS / PWA parity acceptance inventory

Owner requirement (2026-12-11): full PWA feature parity; exact light/dark palette
and configured custom avatar. These are acceptance requirements, not claims of
completion. Check items only after implementation, independent Luna review and
appropriate isolated verification. Never connect to the production gateway.

## Shared identity and conversation

- [ ] Exact semantic palette from `pwa/app/src/styles.css` (including robot materials,
  amber, destructive, bubble ink), native Dynamic Type and accessibility.
- [ ] `/avatar/manifest.json`, custom hold/accent sprites, all six states,
  idle fallback, versioned cache, PNG/WebP/SVG support, exact two-frame cadence,
  failure fallback and Reduce Motion. No cookie sent to static avatar requests.
- [ ] Pair/restore/revoke/unpair; strict HTTPS + Keychain credentials and isolated
  per-pairing store; fixed errors and no secret-bearing logs.
- [ ] Durable replay/paging/checkpoint/ack fencing, unknown event handling, complete
  split messages, bounded retention, offline reload and original-key outbox retry.
- [ ] Live status, full-so-far preview, settled reasons/model failures, idle/new
  dividers, no persisted ephemeral state; pending sends don't duplicate echoes.
- [ ] Honest queued/sent/admitted/answered/failed/aborted and unknown outcomes,
  manual retry/discard where applicable, no blind replay of uncertain controls.
- [ ] Markdown: fenced code + language/copy, inline code, headings/lists/quotes,
  links, tables, horizontal overflow, text selection, exact speech-tag hiding
  outside code only. Streaming doesn't disrupt the reader's scroll/selection.
- [ ] Per-thread drafts/attachment picks/scroll memory, pinned-only autoscroll,
  jump-to-latest, catch-up indicator, keyboard and safe-area behavior.

## Thread and owner controls

- [ ] Main pinned, side-thread title/badge/unread/running/error signals and quick
  bubbles, archived threads and reason, local cached message search plus remote
  debounced title search. No claim of full server history search.
- [ ] Idempotent queued thread creation, rename, archive/restore and confirmations;
  archived threads read-only; max/title validation and fixed refusal receipts.
- [ ] Fork from committed user/assistant, origin card jump/highlight, source fork
  chips, explicit parent navigation and exact cutoff behavior.
- [ ] Advertised slash catalogue/filter/args validation, command sheet, stop/new
  context/restart confirmations, receipts and no hardcoded available authority.
- [ ] Model preset list/current selection/pending state, request-specific applied
  confirmation, timeout/refusal rather than optimistic success.
- [ ] Questions: option/description, expiry hint, in-flight disabled, durable final
  state; typed answer path unchanged, don't infer answered from button tap.
- [ ] Reactions: six-emoji palette, durable badges only, clear on repeat, explicit
  discoverable button plus optional native long-press accelerator.
- [ ] Activity: status, collapsible bounded tool list, timings/state/omitted count.
- [ ] Ephemeral MCP login: safe system-browser open and expiry; never persist URL;
  callback-shaped text not saved in local durable drafts/outbox (inspect PWA rule).
- [ ] Tasks: owner/thread-scoped worker/cron lists, refresh while open on durable
  events, confirmed cancel and honest cancelled/finished/unknown result.
- [ ] Shared reads: offline view marks, reconnect sync and older-host refusal handling.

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

- [ ] Explain honestly in app/docs: existing Web Push is PWA-only; native app with
  this free Apple ID has no APNs background wake-up. No pretending parity here.
- [ ] Foreground replay and unread state still correct; suspension loses no durable
  history. No relay installed or paid entitlements enabled without owner approval.

## Parallel implementation boundaries

- Core worker: `ios/Packages/PedellusCore`, core test script and README.
- Visual-shell worker: `ios/App`, `ios/project.yml`, shell build script and status.
- Custom-avatar worker: `ios/Features/Avatar` only; no dependency on unfinished Core.
- Media worker: `ios/Features/Media` only; supplied trusted requests, native viewers,
  pick/upload/record building blocks; app integration is a separate task.
- Voice-call worker: `ios/Features/Voice` only; supplied trusted socket request,
  audio protocol engine/call UI building blocks; thread admission remains Core/app.
- After reviewed foundations: transport, thread/card owner controls and complete
  app wiring in tight feature slices. No worker edits another's owned files.

Implementation: `pi/opencode-go/deepseek-v4.1-flash` high. Fresh independent review:
`pi/openai-codex/gpt-6-luna`. Reviews happen in each implementation worktree before
integration. Parent owns this inventory and final integration/verification.

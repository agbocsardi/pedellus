# Native iOS app — iOS 26, free Apple ID

- [x] Create `ios-app` branch and settle repo location / target / signing constraints.
- [x] Record design and tight implementation scopes in `docs/NATIVE_IOS.md`.
- [x] Core: protocol, safe pairing/Keychain, transactional event store and outbox.
- [x] Independent Luna core review; fix findings before integrating.
- [x] Foreground WebSocket: replay, ack fences, reconnect, outbox, controls.
- [x] Independent Luna transport review; fix findings before integrating.
- [x] Native app: design system, avatar, pairing, chat, threads, composer, settings.
- [x] Independent Luna app review; fix findings before integrating.
- [x] Parent only: build/run checks serially on one simulator; light/dark and accessibility basics.
- [x] Tell all six workers: no simulator/device creation, boot or launch; carry rule into reviews.
- [x] Document verified build/install steps and remaining functionality honestly.
- [x] Owner follow-up: install on iPhone via Xcode direct (signed, trusted, paired 2026-12-12; label unique).
- [ ] Re-sign within 7 days (free Apple ID); choose recurring route: Xcode replug or AltStore Classic auto-refresh.
- [x] Full parity inventory: `docs/NATIVE_IOS_PARITY.md` (owner-expanded scope).
- [x] Exact PWA custom-avatar loading/rendering, all states and safe cache.
- [x] Full thread operations/forks/search/reads, cards/tasks/reactions/model controls.
- [x] Media uploads/picks/private viewers/artifact sandbox/voice-note recording.
- [x] Realtime native voice calls, admission/setup confirmations and audio lifecycle.
- [x] Wire reviewed modules into the live app and record acceptance evidence and gaps.
- [x] Document free-ID notification gap; no implicit relay or paid entitlement.
- [ ] Physical iPhone checks for successful microphone capture, two-way calls and routes.
- [ ] Finish the remaining runtime checks in `docs/NATIVE_IOS_PARITY.md`.

Optional integrations beyond PWA parity remain deferred until provisioning is known.

## Session log

### 2026-12-11

- Continued on clean `ios-app`; confirmed local Xcode 27.2 and XcodeGen.
- Owner selected iOS 26+, free Apple ID and possible AltStore Classic installation.
- Implementation model: Pi DeepSeek v4.1 Flash high, tightly scoped worktrees;
  independent review model: Codex GPT-6 Luna (owner updated provider).
- Replaced historical blanket parity claims with the current protocol contract;
  no production connections, entitlement assumptions or implicit notification setup.
- No linked vault note found; private notes were not created or copied into Git.
- Owner expanded scope to full PWA feature parity, exact colors and custom avatar,
  explicitly requesting parallel subagents. Foundation and visual shell run in
  parallel; isolated avatar/media/voice modules follow, then reviewed wiring.
  The initial chat milestone is no longer the final scope.
- Owner requires one-device-at-a-time runtime testing, parent only. All six
  workers were steered to forbid simulator spawning/launching (including implicit
  test boots). Initial `simctl list devices booted` showed no booted devices.

- Parent resumed on Codex; all six implementation workers recovered and steered.
  New independent reviews use `codex/gpt-6-luna`; no worker-owned device checks.
- Added TypeScript-generated protocol fixtures as an independent native decoder
  oracle; native test integration follows the core foundation.
- Paused all workers after a macOS WindowServer watchdog hang; partial edits
  remain preserved in their worktrees. The report did not establish the trigger.
- Owner authorized resumption with 3–4 agents. Budget is now four active agents
  total, including the parent, and every compiler/build/test runs serially under
  parent control. Core, media and voice resumed as source-only workers first.
- Avatar implementation reviewed by Codex Luna: fix SVG render-failure fallback
  and bound network transfers before integration; runtime checks remain pending.
- Merged independently reviewed Core, Voice, Avatar, Conversation, Media and
  visual shell after fixes. Core passed 32 Swift tests and 19 PWA fixtures.
  Avatar passed 158 checks. Media host checks and feature SDK typechecks passed.
  The combined target now includes the modules and shared robot icon. Live
  transport, wiring, runtime testing and parity acceptance remain separate.
- Combined simulator and unsigned Release iPhone builds passed. Added and ran
  IPA packaging with archive validation. The loopback HTTPS fixture passed its
  host self-check. Verified light/dark, larger text, local draft switching,
  send and jump-button visibility on one iPhone 17 simulator. Restored light
  appearance and default text size. Physical signing and refresh are unverified.

### 2026-12-12

- Merged reviewed Markdown and media composer. The app builds with attachment
  controls gated on the live gateway's upload capability. Fixed stale imports,
  send ownership, permission cancellation and draft storage races. A temporary
  host check confirmed a pending import survived an older save, only the
  original pairing restored the pick, and expired picks disappeared.
- The media implementation worker reported running swiftc -parse despite the
  source-only rule. Subsequent briefs explicitly forbid parsing too. No worker
  device use reported.
- Remaining integration needs the live session and transcript. Provide a
  pairing-specific directory at composer creation, render committed files,
  and call didEnqueue(thread:uploadIDs:) only after the durable enqueue.
- Merged reviewed foreground transport, pairing lifecycle and transcript. Fixed
  sparse replay fencing, pending request handoff, safe pairing replacement and
  durable reaction/read projection. All 40 core tests and 20 wire fixtures passed.
  Chat now has live row adapters, tasks, receipt handling and per-thread reading
  positions. End-to-end app validation still needs the session adapter.


### 2026-12-12

- Integrated the reviewed live session, thread and owner actions, voice admission,
  custom avatar, media composer, artifact viewer and failed-send recovery.
- Verified pairing, Keychain restore, reactions, questions, presets, task cancellation,
  fork navigation, archive/restore and offline text, thread and attachment replay
  against an isolated HTTPS fixture. Local unpair survived relaunch. The fixture
  and single simulator were stopped afterward.
- The large-answer fixture exposed a blank timeline with the keyboard visible.
  Bounded layout, a full-answer reader and following the footer kept the preview
  and final answer visible on retest. SVG cadence uses verified rendered frames.
- All 42 Core tests, 20 protocol cases and the new offline media restoration check
  passed. See `ios/DESIGN_STATUS.md` for verification scope and physical-device gaps.

### 2026-12-12 — Interaction polish

- [x] Refine composer, header, shortcuts, copy and delivery feedback, date markers,
  jump control and pairing form. Preserve the existing semantic palette.
- [x] Exercise demo navigation and composing on one simulator in light and dark
  appearance with enlarged text. Record remaining checks in `ios/DESIGN_STATUS.md`.

### 2026-12-12 — First install on the owner's iPhone

- Release build signed with the owner's Personal Team (team stays in the
  gitignored project file), installed via devicectl, developer-trusted on device.
- Pairing initially failed because the root tailnet URL is a different service;
  the app channel is published at :8452. Probe confirmed the path; paired with
  a fresh code. No new gateway config; production untouched beyond `app pair`.
- Outstanding: 7-day re-sign cycle, hardware voice/mic verification,
  VoiceOver/Reduce Motion checks on device.

### 2026-12-13

- [x] Match pairing fields, labels and focus colors on iOS and web. Built both clients and compared the iOS form with credential restore disabled in a temporary fixture.
- [x] Match thread navigation and settings to pairing. Verified Clear search in an offline iOS demo.
- [x] Carry the studio day and dusk colors through both clients. Share the website robot's six full-body poses, the Carpathian ridge, a flower on press and optional wildlife on pairing and empty chat. Checked local builds, synthetic browser flows, avatar checks and the isolated simulator demo.

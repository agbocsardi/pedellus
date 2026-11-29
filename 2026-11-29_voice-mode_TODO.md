# Voice mode TODO

Design: `docs/VOICE.md`. Branch: `voice-mode`. Delete this file before merging.

- [x] Research providers (Mistral Voxtral 3 realtime STT + realtime TTS chosen; English only)
- [x] Design doc `docs/VOICE.md`
- [x] Config `app.voice` (parse, validate, docs)
- [x] Protocol constants/types in `pwa/protocol/v2.ts` + `v2.md` section
- [x] Listener: `/v1/voice` upgrade, cookie auth, binary frames
- [x] Mistral clients: realtime STT + realtime TTS (WAV header parsing)
- [x] Speech text shaping: sentence splitter + markdown stripping
- [x] `app-voice.ts` call session: admission, live tap, barge-in, limits
- [x] `app.ts` hooks: voice admission prefix + steer, live/answer taps
- [x] Regression test with fake Mistral server, registered in `test:behavior`
- [x] PWA: call screen (delegated to Pi DeepSeek in a worktree) (mic worklet, playback queue, wake lock, captions, filler tone)
- [ ] Go live: merge to main, copy pwa/app/dist to the deployed static root, add `app.voice` {apiKeyEnv MISTRAL_API_KEY, voice voice_3147 Howard} to the production config, restart pedellus.service (key already in its env file)
- [x] Hand back forked calls to their source with a durable notice and optional passive recap
- [ ] Live verification against Mistral
- [ ] Pre-existing: callback check gives up above 8 192 chars for typed sends too (app-devices, telegram, discord, terminal)
- [ ] Consider checking `app.voice.apiKeyEnv` at gateway start like other credentials
- [x] First reviews (GPT-6.2 Sol): gateway 11 findings, PWA 7 findings — all fixed by Opus agents and merged
- [x] Final review of the whole branch (GPT-6.2 Sol): 7 findings, fixed and merged
- [x] Fix six actionable findings from the independent review of voice mode and handback
- [x] Verify the review fixes offline (targeted behavior suites, typecheck, both builds, PWA runtime checks)
- [x] Fresh independent review after these fixes (DeepSeek V4.1 Flash subagents, gateway + PWA, thinking max: nothing blocking; three claimed fixes verified on both sides)
- [x] Fix the recheck's three findings (preset confirmation by request id, ask_user answer recap, bounded mic setup)
- [ ] Remaining untested paths: server start deadline (offline-testable per review: idle voice socket should close 4400 within 10 s), real stalled TTS TCP writes, refused-admission caption (offline-testable per review: archive the call's thread, then speak — expect error "thread" with no final `heard`), queued-epoch barge-in (offline-testable per review: a fake-Mistral knob that closes the TTS socket after `speech.audio.done`), browser mic lifecycle

## Log

### 2026-11-29

Researched Mistral (Voxtral 3: realtime STT with turn detection, realtime TTS socket; no HU in
realtime, so English only) and alternatives. Decided: gateway-side relay on `/v1/voice`, utterances
go through `admitSend`, TTS fed by the owning delivery's raw live frames. No agent-loop changes.

Gateway side done and checked offline (fake Mistral server, 5 tests; app suites still green).
PWA call screen delegated. Open: merge PWA work, fresh-agent review, live Mistral check.

PWA screen merged. GPT-6.2 Sol reviews found 11 gateway + 7 PWA issues (socket error crash, revoke
not ending calls, OAuth callback bypass, prefix-based generation identity, muted audio leak, ...);
all fixed by Claude Opus agents in worktrees and merged. Generations are now named by transcript
entries. AGENTS.md corrected: the running Pedellus gateway is production. Next: final review,
live Mistral check.

Final review: 7 more findings (long callbacks, stale idle vs barge-in -> idle now carries `frames`,
shared send budget, answer ordering, pre-ready/odd audio 4400, WAV cap, quoted fences); fixed and
merged (85/85). Owner chose Howard (voice_3147) and to wait for a clean review before going live.
Main checkout switched back to `main` because pedellus.service runs from it.

Added call handback in a separate worktree: source-thread notice, optional one-shot recap, and
passive context on the next admitted source message. Typecheck, builds, and 99 targeted tests
passed offline. No deployed gateway changes.

Fixed the independent review's six findings: exact native commit provenance for speech and
recap, original app echo rather than enriched input for recap, effective preset alias
confirmation, call forks fenced by New context, TTS bounds, and whole-step setup deadlines.
Stored partials may lag up to one second; a call fork also refuses an anchor discarded by
compaction. Added offline regressions including quiet origin cron, native input, local
transcription, pruned/missing echoes, preset aliases, reset fencing and stalled TTS. All 225
targeted tests, gateway typecheck/build, PWA build, and five ad hoc PWA fork/setup runtime checks
passed. Fresh independent review and live Mistral/browser verification remain pending. No
deployed gateway changes.

Recheck review found three more findings; fixed directly (both Sol subagent providers hit their
usage quotas and the T3 MCP credential had expired, so no delegate was available): the applied
`model` control's push now carries its client request id (protocol v2 `model` event `request?`)
and the app confirms a call preset only by that, so snapshots and other devices' events cannot
confirm a call; a tapped `ask_user` answer is recap evidence through its stored trusted label
(no `send:` echo exists), so one tap no longer makes the whole transcript unavailable; and the
app's local audio setup after microphone permission (worklet load + context resume) is bounded
to 10 s, ending with `"audio"` instead of holding the mic open — a capture error now reads
`"audio"` too, while `"unsupported"` stays for the pre-prompt capability checks. Added a
regression test for the tapped-answer recap and request-id assertions for the applied preset
push. Live Mistral, real-browser mic, and the PWA-side changes remain verified only by build
and reasoning. No deployed gateway changes.

Fresh independent review ran as two DeepSeek V4.1 Flash subagents (thinking max, gateway + PWA
sides, no implementer context). Nothing blocking: all three claimed fixes verified clean on both
sides. Fixed the small findings directly: the call's preset control now uses a random request id
(per-connection counters repeat across devices, so the `can never be confirmed by another device`
claim was overstated), `setModel` keeps the applied control's request id when a request-less
snapshot of the same preset lands (a snapshot between the applied push and the wait made the call
falsely time out), `start()` now settles when the call ends mid-setup instead of pending forever
on a stalled worklet/resume, the stale `audio` failure comment covers the worklet and capture too,
the dev mock's applied-model push carries `frame.id` (mock-mode calls otherwise always fail the
preset step under the new gate), and `docs/APP.md` documents `request?` on the applied-control
push. Waived: adding `audioWorklet` to the pre-prompt capability check - any browser defining the
`AudioWorkletNode` global has `AudioContext.prototype.audioWorklet`, and the bounded-setup path
already reports it honestly as `audio`. Validated: gateway and PWA typechecks and builds,
protocol sync clean, app-voice 28/28, app-channel 74/74; the conn/store/voice and mock changes
are verified by typecheck, build and reasoning (no PWA unit harness). Three of the five remaining
untested paths are offline-testable per the review's recipes (recorded in the checklist); live
Mistral and real-browser mic still need a real call. No deployed gateway changes.

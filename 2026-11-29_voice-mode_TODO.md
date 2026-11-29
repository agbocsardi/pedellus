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
- [ ] PWA: call screen (delegated to Pi DeepSeek in a worktree) (mic worklet, playback queue, wake lock, captions, filler tone)
- [ ] Live verification against Mistral (needs `MISTRAL_API_KEY`)
- [ ] Review by a fresh agent before merge

## Log

### 2026-11-29

Researched Mistral (Voxtral 3: realtime STT with turn detection, realtime TTS socket; no HU in
realtime, so English only) and alternatives. Decided: gateway-side relay on `/v1/voice`, utterances
go through `admitSend`, TTS fed by the owning delivery's raw live frames. No agent-loop changes.

Gateway side done and checked offline (fake Mistral server, 5 tests; app suites still green).
PWA call screen delegated. Open: merge PWA work, fresh-agent review, live Mistral check.

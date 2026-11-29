# Voice mode TODO

Design: `docs/VOICE.md`. Branch: `voice-mode`. Delete this file before merging.

- [x] Research providers (Mistral Voxtral 3 realtime STT + realtime TTS chosen; English only)
- [x] Design doc `docs/VOICE.md`
- [ ] Config `app.voice` (parse, validate, docs)
- [ ] Protocol constants/types in `pwa/protocol/v2.ts` + `v2.md` section
- [ ] Listener: `/v1/voice` upgrade, cookie auth, binary frames
- [ ] Mistral clients: realtime STT + realtime TTS (WAV header parsing)
- [ ] Speech text shaping: sentence splitter + markdown stripping
- [ ] `app-voice.ts` call session: admission, live tap, barge-in, limits
- [ ] `app.ts` hooks: voice admission prefix + steer, live/answer taps
- [ ] Regression test with fake Mistral server, registered in `test:behavior`
- [ ] PWA: call screen (mic worklet, playback queue, wake lock, captions, filler tone)
- [ ] Live verification against Mistral (needs `MISTRAL_API_KEY`)
- [ ] Review by a fresh agent before merge

## Log

### 2026-11-29

Researched Mistral (Voxtral 3: realtime STT with turn detection, realtime TTS socket; no HU in
realtime, so English only) and alternatives. Decided: gateway-side relay on `/v1/voice`, utterances
go through `admitSend`, TTS fed by the owning delivery's raw live frames. No agent-loop changes.

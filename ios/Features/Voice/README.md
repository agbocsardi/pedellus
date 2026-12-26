# Native voice calls (`ios/Features/Voice`)

A native Swift 6 port of the PWA's realtime voice call (`pwa/app/src/voice/voice.ts`,
`pwa/app/src/voice/CallScreen.tsx`) onto `GET /v1/voice`, protocol v2. The normative
contract stays `pwa/protocol/v2.md` / `v2.ts` and `docs/VOICE.md`; this folder is
only the iOS client side.

Scope of this module: engine, socket, PCM capture/playback and the call screen.
Thread creation/fork/preset confirmation and app presentation stay with the host
(app/Core), as they do in the PWA's `startCall`.

The app integrates this engine through `ios/App/Calls/CallCoordinator.swift`.
The simulator exercised microphone refusal and dismissal. A successful
two-way call, acoustic cancellation, route changes and interruptions remain
unverified on hardware.

## Public surface

| Type | Purpose |
|---|---|
| `VoiceCallEngine` | `@MainActor @Observable` call state machine over a supplied socket request. |
| `VoiceAudioEngine` | `@MainActor` AVAudioEngine capture (AEC) + playback, session/route/interruption handling. |
| `VoiceCallScreen` | SwiftUI full-screen call UI with a host-supplied avatar. |
| `VoiceProtocol` | Wire constants, client/server frame encoding/parsing, close-code mapping. |
| `VoicePCM` / `VoiceCapturePipeline` / `VoiceLinearResampler` | Pure PCM conversion, 16 kHz s16le framing, streaming resampling. |

### Caller preconditions (the engine enforces none of the durable setup)

Before calling `VoiceCallEngine.begin(request:thread:)` the host must already have:

1. Created the call's **own side thread** with the ordinary `thread.create`
   (forked at the newest answer in the current context with
   `requireActiveContext`, or a plain new thread when the episode has no anchor).
2. If `hello.voicePreset` is present, sent `control model <voicePreset>` on that
   thread and confirmed it with the `model` event carrying that control's own
   request id. Each request plus confirmation is bounded (the PWA uses 10 s).
3. Built an **authenticated, trusted** `URLRequest` for
   `wss://<gateway>/v1/voice` carrying that device's credential exactly as the
   host's transport does for `/v1/stream`.

The engine refuses anything else with `VoiceFailure.invalidRequest`: the scheme
must be `wss`, the host non-empty, and the URL must carry no userinfo or
fragment. The request's own headers (including a cookie or bearer token) are
sent as given. The engine never stores, builds or discovers a URL or
credential, never reads a global credential, and adds no ambient cookie: the
`URLSession` is ephemeral, cookie storage/acceptance is off, the cache is off,
and the socket delegate refuses every HTTP redirect.

Caller-side setup failures are reported through
`engine.fail(.callThread / .threadLimit / .noForkPoint)`, mirroring the PWA's
`fail`. `hangUp()` sends `end`; `dispose()` closes without another frame (the
socket close is the hang-up); `interrupt()` cuts agent speech off locally and on
the gateway.

Observation: `phase`, `caption`, `captionFinal`, `isMuted`, `failure`,
`inputLevel`, `isEnded`, `thread`. Nothing is durable; spoken turns reach the
chat through the gateway's ordinary admission.

### Audio engine

`VoiceAudioEngine.start(muted:)` requests nothing on its own: the host must call
`VoiceCallEngine.begin`, which asks for microphone permission (only on that
explicit action) and starts local audio only after the gateway's `ready`.
`VoiceAudioEngine.requestRecordPermission()` is exposed for hosts that need the
permission flow separately.

- **Capture:** `inputNode.setVoiceProcessingEnabled(true)` (Apple's voice
  processing, i.e. hardware/OS echo cancellation) with `.playAndRecord` +
  `.voiceChat`; the actual hardware tap format is downmixed to mono and
  streamed through a linear resampler to 16 kHz, framed as 100 ms (3 200-byte)
  s16le little-endian chunks. The wire bound is 32 000 bytes/frame. Mute drops
  capture at the pipeline and drops any half-collected chunk.
- **Uplink bound:** at most one second (10 frames) of unacknowledged socket
  sends; newer frames are dropped rather than queued. A send failure is treated
  as a transport failure, not retried.
- **Playback:** the gateway's announced sample rate (default 24 kHz until a
  `format` frame) is resampled into a fixed 48 kHz mono float player connected to
  the mixer. More than 30 s of audio waiting to play ends the call with
  `VoiceFailure.playback` (the engine throws `.overrun`; the call engine hangs
  up).
- **Drain/idle:** `onPlaybackDrained` fires only when every scheduled buffer has
  finished (or a barge-in stopped them), and the call engine sends
  `{"type":"idle","frames":N}` with the count of binary frames received on this
  socket since it opened — the gateway's frame fence.
- **Generation fence:** `stopPlayback()` bumps a generation and stops the
  player; completions from stopped buffers are ignored, so a stale callback can
  never drain or stop a later reply.
- **Session events:** route changes are observed and the nodes rebuilt in place
  (a lost input route ends the call with `.micLost`); audio-session interruptions
  end the call with `.interrupted`; a rebuild failure ends it with `.audio`.
  Teardown removes the tap, detaches the player, stops/reset the engine and
  deactivates the session.

### Screen

`VoiceCallScreen(engine:agentName:onClose:avatar:)` mirrors the PWA layout and
wording: avatar (any `View` through the view builder), agent name, phase line,
live caption with final-state ink, failure line, and mute / route picker /
interrupt / hang-up while active; a Close button once ended. `onClose` is the
host's native dismissal; `.accessibilityAction(.escape)` ends or closes. Mute,
interrupt and hang-up have the PWA labels; the interrupt control is disabled
(and dimmed) except while the agent speaks. Colours are the PWA's exact light
and dark semantic tokens (see `VoicePalette`). No animation is used, so Reduce
Motion needs no special case; Dynamic Type and VoiceOver labels are native.

The system route picker (`AVRoutePickerView`) is the native route control; it
has no PWA counterpart.

## Host integration

```swift
// After thread.create / preset confirmation, in the action that started the call:
let engine = VoiceCallEngine()
await engine.begin(request: voiceRequest, thread: callThreadID)
// Present the screen; the request carries the device auth, e.g. the same
// Cookie header the stream uses. Build it in Core, not here.
VoiceCallScreen(engine: engine, agentName: agentName) {
    presentation = nil          // external/native close
    engine.dispose()
} avatar: {
    AvatarView(state: .idle)    // host's configured avatar
}
```

`VoiceCallScreen` is not wrapped in a sheet/cover by this module: the app owns
presentation and its own close chrome. Keep the screen awake while a call runs
(the PWA holds a wake lock); the app may use
`UIApplication.shared.isIdleTimerDisabled` and must restore it.

## Info.plist

- `NSMicrophoneUsageDescription` — required; the prompt appears only when the
  owner starts a call (never at launch).
- No `UIBackgroundModes` audio entitlement is used: iOS suspends capture and
  playback in the background, so a backgrounded call ends cleanly instead of
  pretending to continue. This matches the PWA's limitation (Web Push is the
  explicit platform gap, not this module).

## Checks actually run

Toolchain: Xcode 27.2, Swift 6.4.2, iPhoneSimulator 27.2 SDK.

1. Swift 6 typecheck against the iOS 26 simulator SDK, no app/project files and
   no simulator boot:

   ```bash
   ./check.sh
   # xcrun swiftc -typecheck -swift-version 6 \
   #   -sdk $(xcrun --sdk iphonesimulator --show-sdk-path) \
   #   -target arm64-apple-ios26.0-simulator \
   #   ios/Features/Voice/VoiceProtocol.swift ios/Features/Voice/VoicePCM.swift \
   #   ios/Features/Voice/VoiceAudioEngine.swift ios/Features/Voice/VoiceCallEngine.swift \
   #   ios/Features/Voice/VoiceCallScreen.swift
   ```

2. A temporary `/tmp` host harness (deleted after use) compiled `VoiceProtocol`
   + `VoicePCM` and checked: client frame encoding; strict server parsing
   (malformed/wrong-type/oversized text ignored; unknown `error` reads
   `provider`); all fixed close-code mappings (4400/4401/4404/4409/1000/1005/
   1006); s16le roundtrip, clamping and little-endian byte order, odd trailing
   byte ignored; 48 kHz → 16 kHz resampling count/range/continuity; capture
   chunks are exactly 3 200 bytes under the 32 000-byte bound; mute drops audio
   and resets a partial chunk; level snaps to 0…1; same-rate resampling loses
   only the boundary sample. All checks passed on the pre-final tree; the last
   two integration edits (single-`start` guard, route-change drain) are
   source-only and must be re-checked with `./check.sh`.

3. A host-only (macOS, `127.0.0.1`) WebSocket probe confirmed Foundation's
   `URLSessionWebSocketTask` delegate delivers a **custom** close code
   (`4401`) with its raw value intact, so the fixed gateway close codes map as
   intended. No gateway, production or device was contacted.

Not run (no simulator/device allowed in this task): any real microphone or
speaker use, AVAudioEngine startup, voice-processing/AEC quality, route
changes, interruptions, background transition, UI rendering, VoiceOver, and an
end-to-end call against a gateway. Hardware behavior is **unverified**; the AEC
is whatever AVFAudio's voice processing provides, and no claim is made about its
quality. The tap allocates on the audio thread (a small real-time compromise,
same order of work as the web audio worklet).

## Known gaps / honest notes

- No automatic reconnect and no retry of an uncertain action, matching the PWA:
  a dropped socket ends the call and the owner redials.
- Native-only failures `interrupted` and `invalidRequest` add wording the PWA
  does not have; all other failures mirror the PWA names and text.
- Close codes are trusted from `URLSessionWebSocketDelegate` (verified on host
  for custom codes). If Foundation ever reports a custom code as `invalid`, the
  call would report `.network` instead of the specific reason; the error-frame
  paths (`provider`/`thread`/`limit`) are unaffected.
- The host must keep the audio session/route UI consistent with the app; this
  module owns the session only while a call is active.

# Voice calls (app channel)

A voice call is a hands-free conversation with the agent from the installed app. It is a thin
layer on the app channel: speech becomes an ordinary owner `send` on the call's own side thread,
and the agent's streamed answer becomes speech. The agent loop, its authority and its transcript
are unchanged.

Status: experimental, English only, Mistral only. The provider protocol is implemented from
Mistral's documentation and exercised against a local fake. A live call against Mistral has not
been verified yet.

## Shape

```
PWA (mic 16 kHz PCM, speaker)
  │  GET /v1/voice — WebSocket, same device cookie as /v1/stream; binary audio frames, nothing durable
  ▼
gateway voice session (src/channels/app/runtime/app-voice.ts)
  ├─ Mistral realtime STT socket ── turn.end ──▶ admitSend(device, thread, text, voice) — the normal path
  │                                                         │
  │                                          Durable run, unchanged (whenBusy: steer)
  │                                                         │
  └─ Mistral realtime TTS socket ◀── sentences ◀── proven owner-run publications
```

- **The call thread.** The app's call button never calls on the thread it is pressed in. It first
  brings up the microphone (inside the tap, for iOS), then creates a side thread titled
  "📞 Call" with the ordinary `thread.create`: forked at the current thread's newest answer to a
  send (an assistant message with a `key` naming a committed entry), or a plain new thread if
  the app has seen neither a fork point nor a New context divider. After `/new`, the app requires
  both a send and its answer on the fresh side of the divider. Until then it says "Send a message
  and wait for an answer in the new context before calling" and never falls back to an old fork.
  With `app.voice.preset` (`hello.voicePreset`), it then sends the ordinary `model <preset>`
  control on the new thread and waits for the `model` event that this control's own application
  pushes — the event carries the control's request id, so a snapshot or another device's `model`
  event, even one naming the same preset, can never confirm the call. Each step has 10 s total for
  its request reply and confirming event. An incomplete or
  failed step says "Couldn’t open a thread for the call", releases the mic, and does not open
  `/v1/voice`. A full side-thread list says "Archive a side thread to start a call" before asking
  for the mic. Once setup is confirmed the app opens the voice socket and selects the new thread;
  the original stays selectable through the fork's origin chip. The ordinary fork admission
  and controls still apply (APP.md); the call sets `requireActiveContext` so the gateway also
  checks the source's current native head atomically with fork creation.
- **Authority.** A spoken utterance is admitted by the same `admitSend` as a typed `send` from the
  same paired device: same bounds, echo event, pending record, idempotency key and question
  settlement. The voice socket grants nothing else. During the call there is no second model or
  speech-to-speech brain, and no audio reaches Durable.
- **Input framing.** The pending (model-facing) text gets a fixed prefix saying the input was
  spoken, transcribed automatically (may be misheard) and that the reply will be read aloud, so it
  should be brief spoken prose without markdown, code, URLs, emoji or kaomoji (even where the
  usual style uses them), and that before any tool call it
  should first write one short spoken line about what it is about to do (optionally starting with
  a sound tag such as `[um]` or `[breath]`). It also lists Mistral's inline speech tags (below) and asks for them sparingly, only
  where the words alone do not carry the feeling. After a barge-in the prefix also says the previous spoken reply was cut off. The
  durable echo keeps the owner's exact words.
- **Busy mode.** Voice sends always ask for `whenBusy: "steer"`; the shared owner-run check still
  decides, exactly as for a configured `followUpMode: "steer"`.
- **Output.** One ordered feed observes Durable's stored commits for the exact call conversation.
  It joins placed native submission IDs to the app's admitted pending sends by request ID. Speech
  requires every input in the generation's live run to be proven app owner input. A committed
  assistant entry must also have been written by that exact generation task. Other native runs,
  mixed-input generations and passive assistant writes are not spoken. The feed starts when the call
  becomes ready: replies at or below its transcript watermark stay unspoken, even if chat delivery
  is pending. It works with stored partials rather than the in-memory preview watcher (Durable may
  defer storage up to 1 s). The committed answer or pre-tool entry is offered in entry order even
  if it never produced a stored partial or app delivery is late; steered inputs sharing an answer
  do not repeat it. Aborted or failed entries finish their generation without further speech.
  The call speaks complete sentences per generation, with markdown removed and fenced code
  replaced by one "the code is in the chat" sentence. The chat still receives its normal preview,
  activity and final messages.
- **Expressive speech.** `voxtral-mini-tts-3-0` reads inline tags: `[emotion=<value>]` and
  `[pace=<value>]` before the words they apply to (one of each may be combined), and one-off
  sounds such as `[laugh]`, `[sigh]` or `[throat clearing]`; the values are `SPEECH_TAGS` in
  `pwa/protocol/v2.ts`. A tag lasts until the next of its kind or the end of the input, and every
  sentence is its own TTS input, so the gateway restates the generation's current emotion and pace
  at the start of each following sentence that does not set its own; a new generation starts
  plain, or at `app.voice.pace` when set (fillers too). Valid tags are never stripped as markdown or cut between sentences, and a sentence that
  is only tags is never spoken: its emotion and pace carry on, its sounds join the next sentence
  (a sound right after a sentence end stays with that sentence). A `[key=value]` bracket that is
  not a valid tag (`[emotion=ecstatic]`, `[mood=x]`) is dropped from speech; other bracketed
  prose is read as is. Tag spelling is matched case-insensitively and sent in lower case. The
  durable text and transcript keep the tags, so the model sees its own; the app hides exactly the
  valid forms (outside code spans and fenced blocks) when it renders an assistant message, an
  origin card or a search snippet.
- **Barge-in.** Nothing said over the agent cuts it off by accident. An utterance is
  *overlapped* when its first words arrive while agent audio is audible (the app has not reported
  `idle` for every audio frame sent), or within one `streamingDelayMs` echo tail after the app's
  last `idle` — the room's echo of what just played. An overlapped utterance never barges in on
  its first words, is never captioned live, and is never a filler's concern: it neither cancels
  nor holds back an acknowledgement or a progress line.
  - As soon as its partial transcript is nothing but "stop" (any case, repeated, punctuation and
    spaces ignored: "Stop.", "stop stop!") → the barge-in below if the agent is still audible,
    nothing otherwise. It acts on the streaming text, without waiting for the end of the turn, so
    an echo that merely starts with "stop" ("Stop signs are…") cuts the agent off too. The
    utterance itself is still never admitted.
  - Otherwise, when it ends, it is dropped whole: no echo, no model input, no caption, and one
    `app.voice.utterance_dropped` with reason `during_playback` (`too_long` if it outgrew the
    send bound, which is checked first).

  A barge-in closes the TTS socket (Mistral documents no cancel message) and sends `stop`; the
  app drops its playback queue. The rest of that generation, and every sentence already queued
  for speech, is never spoken; one fresh session replaces the closed one. It is journalled as
  `app.voice.interrupted` (`keyword`, or `button` for the app's interrupt button) and the next
  admitted utterance is marked interrupted. An utterance whose first words arrive while the agent
  is quiet is an ordinary turn, "stop" included. The call screen's interrupt button sends
  `{"type":"interrupt"}` and stops local playback at once: the same barge-in, and a no-op when
  nothing is playing.
- **Fillers.** The gateway speaks fixed short lines, chosen from `ACK_FILLERS` and
  `PROGRESS_FILLERS` in `src/channels/app/runtime/app-voice.ts`, so a slow answer does not sound like a dropped line. No model
  call is made for them and they exist only as speech: never in the transcript, the channel state,
  the chat or a call frame. *Silence* means no agent audio is playing (the app has not reported
  `idle` for every frame) and no sentence is queued or still being synthesized.
  - *Acknowledgement:* when an utterance was admitted and no answer sentence has been queued
    1.2 s later, and it is silent and the owner is not talking, one line such as "[um] Let me
    think." or "Hmm, one sec." — at most once per utterance, never the same line twice in a row.
  - *Progress:* while a proven owner run waits on a tool (the newest pending or running call
    in Durable's live tool slots), after 4.5 s of silence
    one line by tool family — `web_*` "Looking that up.", `memory_*` "Checking my notes.", any
    other "Still on it." / "Working on it." (alternating) — then none for 9 s. `ask_user` waits on
    the owner and gets none. Progress stops when the step ends, so it never runs into the answer.
  - The model's own words win: a filler still queued when an answer sentence is queued is
    dropped, the answer cancels a pending acknowledgement, a barge-in drops a queued filler by
    epoch, and the owner starting to talk cancels a pending one. Speech heard over the agent
    counts as echo, so it neither cancels a pending filler nor holds one back. Fillers never move
    the watermark or finish a generation. The app plays no tone of its own.

Code: `src/channels/app/runtime/app-voice.ts` (the call), `src/channels/voice-mistral.ts` (provider sockets
and WAV reading), `src/channels/voice-speech.ts` (sentences and markdown removal), the `/v1/voice`
upgrade in `src/channels/app/app-listener.ts`, `admitSend` in `src/channels/app/runtime/app.ts`, and the
provenance feed in `src/channels/app/runtime/app-call-feed.ts`. App side: `pwa/app/src/voice/voice.ts`
(the call) and `startCall` in `pwa/app/src/chat/Chat.tsx` (the call thread). Offline check:
`tests/app/app-voice.behavior.test.mjs`.

## Handback

After at least one spoken utterance was admitted, an owner hang-up (`end` or the app socket
closing) queues one durable notice back in the thread recorded as the call fork's origin.
The gateway never takes that destination from a voice frame. It skips and journals an admitted
call with no origin (a plain new thread) or a source that is no longer open; it never posts in
another thread instead. Empty calls, gateway shutdown, and gateway-initiated call termination
(e.g. revocation, replacement, limits or provider failures) do not trigger handback.

With `summaryPreset`, hang-up is the explicit owner action that authorizes one off-path model call.
The gateway waits for pending voice admissions and for the call thread's queued/in-flight work
to settle, all within the same 60-second deadline as the completion. The configured model gets
only proven app owner input and assistant text committed after the call became ready (up to the
last 200 entries and 12,000 excerpt characters). A user's text comes only from the original
app echo tied to the exact committed submission, not from the enriched model prompt. A tapped
`ask_user` answer is an owner turn without a `send:` echo of its own: the stored label it
admitted (`Answered question <id>: <label>`) is its original body. Voice
framing, passive context, attachment names, paths and local audio transcriptions are not copied
from that prompt. Missing original evidence in the window makes the recap unavailable. The
feed retains these bounded excerpts in memory during the call so cursor acks cannot erase them.
Valid speech tags are stripped. No tools, attachments, tool payloads, native results, or retry.
This is a provenance filter, not a redactor of what the owner or an eligible assistant reply
itself said.
The receipt is `📞 Call in “<title>” (<duration>): <summary>`, bounded to 1,500 characters.
Without the preset it reads `📞 Call ended in “<title>” (<duration>); see the call thread.`
If a summary could not be made it reads `📞 Call ended in “<title>” (<duration>); summary unavailable.`

The notice is published through the ordinary durable queue. In the same commit, a successful
summary is retained as untrusted passive reference for the next ordinary owner message admitted
to the source thread after publication. Up to four summaries per thread are retained; on that
send, the same admission commit consumes the notes, omitting any older than an hour. It doesn't
edit the owner's echo or start a turn on its own.

## Configuration

```json
"app": {
  "voice": {
    "apiKeyEnv": "MISTRAL_API_KEY",
    "voice": "voice_3147",
    "preset": "fast",
    "summaryPreset": "fast"
  }
}
```

Absent `app.voice` keeps every voice code path unloaded, `hello` omits `voice` (and
`voicePreset`) and `/v1/voice` closes `4404`. Fields:

| Key | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | required | Environment variable holding the Mistral API key, read when a call starts |
| `sttModel` | `voxtral-mini-transcribe-realtime-3-0` | Realtime transcription model |
| `ttsModel` | `voxtral-mini-tts-3-0` | Realtime speech model |
| `voice` | `voice_447` | Preset voice id of `ttsModel` (see below) |
| `streamingDelayMs` | `480` | STT `target_streaming_delay_ms` (80–1200 in steps of 80, or 2400) |
| `maxCallMinutes` | `60` | A call is ended after this long |
| `pace` | — | Speech pace every reply and filler starts at, one of the `[pace=…]` values (`very-slow` … `very-fast`); the model's own `[pace=…]` still overrides it within a reply. Mistral's TTS has no numeric speed setting, and how much faster `fast` is, is undocumented |
| `preset` | — | Name of a `modelPresets` entry that fits the app's bounded preset list (checked at load); ideally a fast one. The app selects it on each call thread; absent keeps that thread's model. |
| `summaryPreset` | — | Name of a `modelPresets` entry (checked at load) for the optional handback summary; absent sends a notice without calling a model |

English presets of `voxtral-mini-tts-3-0` (Mistral's voice list; `voices.search` in their API
lists more): `voice_478` Sheila (US, F), `voice_447` Margaret (US, F), `voice_485` Rob (US, M),
`voice_3150` James (US, M), `voice_1787` Mary (UK, F), `voice_1786` Sky (UK, F), `voice_1788`
David (UK, M), `voice_590` Harriet (UK, F), `voice_591` Fred (UK, M), `voice_3149` Hugo (UK, M),
`voice_3147` Howard (UK, M). A changed voice takes effect after a service restart.

The language is fixed to English (`language: "en"`). Turn detection uses Mistral's defaults.

## Wire protocol (`GET /v1/voice`)

The upgrade is always completed; an unknown or revoked cookie closes `4401` (revoking the device
also ends its open call with `4401`), a malformed frame or no `start` within 10 s `4400`, and a
gateway without `app.voice` closes `4404`. One call per gateway: a second call closes the older
one with `4409`.

App → gateway:

- Text `{"type":"start","thread":"<id>"}` first, exactly once. The thread must be open.
- Binary frames: PCM s16le, 16 kHz, mono, at most 32 000 bytes (1 s) each, only after `ready`.
  A frame before `ready` or of odd length closes `4400`; nothing received after a close is relayed.
- Text `{"type":"idle","frames":N}` whenever the app's playback queue has drained, so the gateway
  knows a new utterance is not a barge-in. `N` counts the binary audio frames the app has received
  on this socket since it opened (played or not). An idle with `N` below the frames the gateway
  has sent predates audio still to play and is ignored; `N` above it, or not a non-negative
  integer, closes `4400`. A drain that covers every frame arms a one-`streamingDelayMs` echo tail
  after which speech is a turn again (Barge-in).
- Text `{"type":"interrupt"}` cuts the agent's speech off now: the same barge-in as a spoken
  "stop", and a no-op (nothing sent, nothing journalled) when nothing is playing.
- Text `{"type":"end"}` hangs up (closing the socket does the same).

Gateway → app:

- `{"type":"ready"}` once both provider sessions are configured.
- `{"type":"heard","text":"…","final":false|true}` the current utterance as a caption; `final`
  only after it was admitted, and not at all when the next utterance's caption was sent while it
  was being admitted (a caption never goes back to an older utterance). A caption longer than
  the frame bound shows its newest words. A caption that could be the start of a URL is withheld
  until the utterance is complete. An unchanged caption is not sent again.
- `{"type":"format","sampleRate":N}` before the first audio of each format change.
- Binary frames: PCM s16le mono at the last announced rate.
- `{"type":"stop"}` drop everything queued for playback (a barge-in, spoken or tapped).
- `{"type":"error","error":"unavailable"|"provider"|"thread"|"limit"}` then close `1000`.

## Bounds and failure

- The API key is read from `apiKeyEnv` at call start and only sent in the provider's
  `Authorization` header. It never reaches a frame, log line, transcript or model.
- Nothing is retried. A transcription failure, or a speech session that cannot be opened, ends
  the call with `error: "provider"`; an open speech session that fails (it drops, sends an
  `error`, or sends audio that is not a readable WAV stream) is terminated and discarded once, and
  the next sentence opens a new one (the sentence in flight may be lost); an utterance is
  admitted at most once (its key is derived from the call id and turn index), so a drop after
  admission leaves an ordinary turn whose answer lands in the chat.
- An utterance is bounded to `LIMITS.sendTextChars`, whitespace included (blank transcription
  deltas cannot grow it either); a longer one is dropped whole when it ends (never cut, which
  could change what it is), with no further captions once it outgrew the bound.
- An utterance is admitted only while its device is live, checked in the admission commit. One
  shaped like an OAuth callback URL is dropped whole, as a typed one never becomes a turn: no
  echo, no model input, no caption. The full utterance is classified; a whitespace-free URL-shaped
  one too long for the callback check is dropped the same way.
- Backpressure ends the call instead of growing buffers: one 4 MiB budget covers every text and
  audio frame queued on the app's socket, and a frame that would exceed it terminates the socket
  (the call ends as `"limit"`; no error frame can reach an app that is not reading); microphone
  audio Mistral has not taken (1 MiB queued) fails transcription (`"provider"`). Provider messages
  are capped at 8 MiB and a WAV header at 64 KiB, however it arrives; a generation that ends
  (`speech.audio.done`) inside its header fails that speech session. The app plays what it has
  read, so it bounds its own queue: more than 30 s of agent audio waiting to play (speech faster
  than realtime, or an audio context that stopped running) hangs up with "Call audio fell too
  far behind".
- Outbound synthesis allows at most 32 outstanding sentences (unsent plus awaiting completion)
  and 1 MiB of buffered TTS socket bytes, including the next append/flush frames. Exceeding
  either ends the call with `"limit"`. If submitted synthesis goes 20 s without a completion,
  the call ends with `"provider"`. A barge-in clears the old session and its deadline.
- A hang-up cancels step waits and provider handshakes still opening. After the browser starts
  opening `/v1/voice`, it waits at most 15 s for `ready` before releasing local audio resources.
  Its own setup after the microphone permission is bounded too: the worklet load and the context
  resume together get 10 s, and a stalled step hangs up with `"audio"` instead of holding the
  microphone open (a capture error reads the same; `"unsupported"` stays for the capability
  checks before the prompt).
- A receive error on `/v1/voice` or `/v1/stream` (an oversized or invalid frame) closes that
  socket; it is not logged.
- No audio is stored anywhere.

## Diagnostics

Every call event goes through `journalEvent` (`src/shared/diagnostics/observability.ts`) as a content-free line: a
fixed event name, allowlisted numbers and fixed reasons. No transcript text, sentence text, audio,
session id or provider payload is ever journalled, and the volume is a few lines per reply.

- `app.voice.started`, `app.voice.ended` (`reason` when it ended with an error), and
  `app.voice.admit_failed` (with the diagnostic, not the message) — the call's own lifecycle.
- `app.voice.utterance_dropped`: `reason` `too_long`, `callback`, or `during_playback` for speech
  heard over the agent.
- `app.voice.interrupted`: `reason` `keyword` (a bare "stop" was heard) or `button`. Only a barge-
  in that actually stopped playback is journalled.
- `app.voice.tts_opened`: `handshake.ms`, once per speech session opened: at call start, after a
  barge-in, and after a drop. A session is reused across replies.
- `app.voice.tts_dropped`: when an established speech session dropped or failed on its own.
  `sentences.in_flight` were handed to it and are lost; `sentences.queued` were still waiting
  and are spoken on the replacement session the next of them opens.
- `app.voice.speech_started`: `elapsed.ms` from the generation's first answer sentence queued to its
  first audio frame sent to the app.
- `app.voice.speech_played`: `elapsed.ms` from that first audio frame to playback complete — the
  `idle` covering everything sent, once the generation's entry was fed and none of its sentences
  is queued or being synthesized — and `frames`: the audio frames sent while it was the live
  generation (a filler's included). Once per generation; a drain between sentences is not
  reported, nor is a generation cut off by a barge-in (that is `app.voice.interrupted`), nor one
  whose last drain came before its entry was fed.

## Known gaps

- A crash before the handback notice is durably queued can lose it. Unknown summary outcomes
  aren't retried at restart; a queued notice is published and retired atomically, never duplicated.
  A full notice queue can also drop a handback (journaled).
- The recap is based on written text, not what the owner actually heard. It may be incomplete,
  and is omitted if the thread admits a new owner send after hang-up but before the excerpt is
  frozen (except a spoken admission already racing hang-up), or if eight handbacks are already
  in flight. The notice names the call thread but does
  not link to it: ordinary notices have no thread-link field.
- The PWA chooses a fork using its loaded app history. If a send's echo predates the New context
  divider but it ran just after the reset, its answer is conservatively not a call anchor. A
  concurrent reset or compaction that moves the native head past the anchor refuses the call
  fork; explicit history forks are unchanged. An unfinished input is not included. A step
  that fails after thread creation, or a hang-up during setup, can leave an ordinary empty side
  thread; requests already sent are not undone or retried.
- A filler already handed to the speech provider cannot be recalled: an answer that arrives just
  after it waits for its few words. Speech tags in fillers are as unverified as the model's.
- Not yet verified against the live Mistral API; Mistral's TTS PCM sample format is not
  documented, so the gateway requests WAV and reads each generation's header.
- iOS stops a web app's audio when the screen locks or the app is backgrounded; a call needs the
  screen on. There is no system call UI.
- What the owner actually heard before a barge-in is approximate: the transcript keeps the whole
  generated reply.
- Owner questions (`ask_user`) during a call are shown in the app, not spoken.
- Speech over the agent is discarded unless it is a bare "stop": a question asked while the reply
  plays never reaches the model or the chat, and the owner has to wait it out (or tap interrupt)
  and ask again. The reply is not shortened to make room.
- The echo tail is one `streamingDelayMs` after the app reports its playback drained (not after
  the drain that answers a barge-in, so an immediate question after "stop" or the button is a
  turn), so echo the
  app's own cancellation still lets through behind it is taken for the owner's speech. That cuts
  both ways: the assistant saying "stop" on its own — or the recognizer hearing it that way — is
  still read as the barge-in word.
- Scheduled results and notices arriving during a call are not spoken.
- Speech tags are documented for Mistral's speech API, not specifically for the realtime socket
  the gateway uses; that they take effect there is unverified. Voxtral 2 `en_*`/`gb_*` voices
  express emotion through per-emotion voice variants instead and may ignore inline tags.
- A sound tag that arrives in a later live frame than the end of the generation's last sentence
  is dropped (it has no sentence to join). The app's tag hiding does not recognize indented code
  blocks, and a tag split across two parts of a long message is shown.

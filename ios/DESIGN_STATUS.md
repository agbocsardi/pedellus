# Native iOS design verification

Both clients use the same day and dusk palette. The 1024-pixel icon uses
the idle pose of the shared SVG sprite sheet. The website's brass robot
remains the fallback for a configured avatar.

## Local demo

The iPhone 17 simulator running iOS 27.2 showed the pairing screen and demo
in light and dark appearances. The accessibility-medium text setting exposed
a jump button overlapping the latest message. The timeline now observes a
bottom marker. The button disappeared at the bottom and appeared when
scrolling back. The header uses a single Demo badge and a short local status.

A Main draft survived switching to Garden, sending the Garden draft locally
and returning to Main. The local receipt explicitly says the message was
not sent. Demo attachments and question responses are examples.

## Remaining checks

Use the [acceptance inventory](../docs/NATIVE_IOS_PARITY.md) to track live
interactions. A simulator cannot establish physical microphone quality,
iPhone provisioning or AltStore refresh behavior. VoiceOver, Reduce Motion,
a physical keyboard and the full Dynamic Type range need dedicated checks.

## Paired simulator run

On one iPhone 17 simulator, the local HTTPS fixture accepted a synthetic
pairing. The chat displayed the fixture's SVG avatar, replayed history and
connected status. A sent message advanced from gateway receipt to Answered.
The reply showed a numbered list, inline code, a code card with wrap and copy,
and a quotation. A reaction persisted after relaunch along with an unsent
draft. The app restored its pairing from the simulator Keychain and reconnected.
The command sheet returned a receipt for `/status`. The Tasks sheet correctly
reported an empty thread. Settings showed the Web Push limitation.

The simulator build uses Xcode's normal local signing. Turning off simulator
signing prevented this app from reading Keychain on this runtime. The unsigned
phone package still requires separate signing before it can run.

## Integrated fixture pass, 2026-12-12

The same simulator showed a confirmed Fast preset switch, question answer,
expanded tool timings, worker cancellation, fork and return, rename,
archive and restore. Searching cached text jumped to the matching message.
Pausing only the local fixture exercised cached launch, queued thread creation,
a text send and a photo-only send. Each survived relaunch and appeared once
after reconnecting. The photo came from the repository’s app icon.

The inline chart opened in the full-screen viewer and responded to its own
date control. Denying microphone access produced an explanation in both the
recorder and call setup. Successful capture and duplex audio remain untested.

The fixture’s 160,000-character answer exposed blank chat content under
large layout changes. Very long answers now have a bounded inline preview
and a separate reader with lazy groups for long lists. The copy action
retains the complete message.

## Interaction polish, 2026-12-12

The local demo on the single iPhone 17 simulator exercised light and dark
appearance, accessibility text sizes, switching threads, the draft pencil,
focus and send feedback, scrolling back, jumping to the latest message and
sending across a date boundary. The pairing screen showed a half-filled
ring after four sample characters. The keyboard's Next control moved from
the code to the device name. No pairing was submitted during this pass.

The final pass did not exercise live copy announcements, incoming unread
messages, VoiceOver or Reduce Motion on a device. Physical haptic feel still
needs an iPhone. The simulator was returned to light appearance and default
text size, then shut down.

## Carpathian scenes, 2026-12-13

The iPhone 17 simulator ran the local demo in a separate build with credential
restore disabled and an empty Main thread. The review covered pairing, missing
address feedback, both wildlife reveals, typing, switching threads, settings,
and a local send. The ridge cleared when typing started. The send receipt
remained explicitly local. Large text and Reduce Motion were exercised on
the simulator. Day and dusk use the same colors across the header, message
list and composer. The lowest contrast across the 28 checked text and
background pairs was 5.10 to 1.

Native live reconnect, VoiceOver and physical device behavior remain open.

# Native iOS design verification

The app uses the PWA palette, including the robot materials and the owner
bubble colors. The app icon is rendered from the PWA robot generator at
1024 pixels. The built-in robot is the fallback for the configured avatar.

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

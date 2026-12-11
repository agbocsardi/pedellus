# Native iOS design status

Status: **visual shell foundation**. This is the standalone SwiftUI app in
`ios/App`, built on the PWA's visual language. It has no `PedellusCore`
dependency, no networking, no credentials and no durable storage. Full PWA
parity is the product goal; this slice is only the first screen surface, and
the live wiring and remaining features come in later tight tasks.

## What actually works in this build

### Pairing screen (local only)

- Scrollable single column, max 420 pt, warm canvas, 96 pt steel/brass robot on
  a pale teal wash, uppercase eyebrow, rounded `Hello, Pedellus.` title.
- Three visibly labelled fields: HTTPS gateway address, eight-character
  monospaced pairing code with uppercase normalization, and editable device
  name defaulting to `iPhone`.
- Local validation only (HTTPS, no userinfo/query/fragment/non-root path, code
  length, non-empty device name). Invalid fields show fixed copy below the
  button and a warning haptic.
- A valid-looking submission explains that **live pairing is not wired in this
  slice**. Nothing is sent, no progress is faked, and no credentials are saved.
- **Explore the design** opens the completely local demo. Footer states that
  tools and credentials stay on the gateway.

### Local demo conversation

- Native header with the robot, thread title, honest `Demo · local only`
  subtitle, a Demo capsule for the whole session, and Threads/Settings buttons.
- Static sample conversation with owner bubbles, delivery captions, assistant
  Markdown prose, a fenced shell code card with Copy, an information notice,
  context dividers, a file-metadata card, and an answered question card.
- Selectable prose and code. Copy uses the system pasteboard and shows a short
  `Copied` confirmation.
- Owner bubbles are teal, trailing, with a restrained asymmetric corner.
  Static sample messages say `Sample`; messages typed in the demo say
  `Local demo · not sent`. No gateway receipt is invented.
- Threads sheet (medium/large detents, drag indicator, search) with Main pinned
  first, selected checkmark, side-thread switching and per-thread draft
  preview. Switching threads preserves each draft.
- Floating composer in `safeAreaInset(edge: .bottom)`: rounded card, hairline,
  shadow, growing multiline field (about five lines), teal send circle with a
  44 pt hit target. No mic, attach or call controls.
- Pinned-only autoscroll. New local messages follow only when already at the
  bottom; otherwise a labelled `Latest` pill jumps down. Interactive keyboard
  dismissal; no scroll animation under Reduce Motion.
- Settings sheet with gateway/device/connection/appearance labels, explicit
  notification limitations, and a confirmed **Return to pairing** action that
  warns when demo drafts exist.
- Built-in robot with six states (idle/queued/thinking/tool/error/offline) and
  the PWA's restrained two-frame timing. Reduce Motion holds the static frame.
- Light/dark semantic palette copied from the current `styles.css`, including
  the derived `color-mix(in oklab, …)` values. Dynamic Type uses semantic text
  styles; no fixed text heights.
- Haptics: light send/thread change/demo entry, warning on refused pairing
  input and confirmed return, success reserved for the live pairing task.

### QA affordance

Launching with `-demo` opens the demo directly (used for host-owned screenshots;
the shell never starts a simulator itself).

## Presentation API

`AppModel` is `@MainActor @Observable` and owns only presentation state:

- `session` (`pairing` / `demo`), `threads`, `selectedThreadID`, `searchQuery`,
  `gatewayAddress`, `pairingCode`, `deviceName`, `pairingNotice`.
- Computed `selectedThread`, `visibleThreads`, `connectionSubtitle`,
  `avatarState`, `hasDrafts`.
- `enterDemo()`, `returnToPairing()`, `selectThread(_:)`, `draft(for:)`,
  `updateDraft(_:for:)`, `setPairingNotice(_:tone:)`, `sendDraft()`.

Presentation types: `CompanionThread`, `ConversationItem`,
`CompanionMessage`, `Delivery`, `AttachmentInfo`, `ConversationNotice`,
`ContextDivider`, `OwnerQuestion`. Demo data lives in `DemoContent`.

`AvatarView` is the single avatar call site. The separately implemented custom
avatar loader/renderer can replace `RobotAvatar` inside it without changing
callers or the `AvatarState` contract, which is why the built-in robot remains
a reusable fallback.

## Not implemented (honest gaps)

- Live pairing, HTTPS/WebSocket transport, Keychain credentials, replay/ack,
  outbox/delivery tracking and all protocol behaviour. Pairing submission
  deliberately explains this instead of pretending success.
- Custom avatar manifest loading/rendering (separate implementation under
  `ios/Features/Avatar`). The built-in robot is used everywhere for now.
- Live pairing success/progress UI, real connection presence, model chips,
  commands, stop/abort, streaming and activity details.
- Attachment opening/viewers, uploads, image/audio previews, voice notes, voice
  calls. File metadata is displayed with an explicit limitation note instead of
  a dead control.
- Interactive question answers, reactions, tasks, thread creation/forks,
  rename/archive, and shared reads.
- Full Markdown (tables, images, nested lists) beyond the basic block renderer.
- Native push, App Intents, iPad-specific layout, extensions, APNs, App Groups,
  entitlements or signing teams.

## Verification in this slice

- `./ios/scripts/build-simulator.sh` generates `ios/Pedellus.xcodeproj` from
  `project.yml` and builds Debug for generic iOS Simulator with
  `CODE_SIGNING_ALLOWED=NO`, using Xcode's normal DerivedData location.
- Build succeeded locally with Xcode 27.2 / iOS 26 deployment target. The only
  build warning was AppIntents metadata being skipped (no App Intents). This
  build ran before the final source-only scroll-pinning and composer
  accessibility tweaks; later builds were stopped by the owner's source-only
  constraint, so the parent should re-run the script.
- **No simulator or device was booted, installed or launched by this slice**;
  the owner owns runtime testing. Runtime checks still to run: pairing
  submission copy, demo entry, composer growth and keyboard physics,
  thread-switch/draft preservation, search, code Copy, both sheets, jump pill
  behaviour, light/dark and large accessibility type, Reduce Motion, and robot
  frame timing on a device.
- Parent rebuild: `./ios/scripts/build-simulator.sh`. Parent demo launch uses
  the `-demo` launch argument on a parent-owned simulator or device only.
- Source review and compilation are not a visual QA pass; phone/AltStore
  installation has not been attempted.

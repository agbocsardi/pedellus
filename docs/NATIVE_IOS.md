# Native iOS client

## Integrated build — 2026-12-12

The SwiftUI app, PedellusCore and feature modules build together. For the
demo, Xcode signing and the unsigned AltStore Classic package, see the
[build instructions](../ios/README.md). The [simulator notes](../ios/DESIGN_STATUS.md)
and [acceptance inventory](NATIVE_IOS_PARITY.md) distinguish tested flows
from hardware and accessibility checks that remain open.

## Decision — 2026-12-11

Build a personal-use **iOS 26+ SwiftUI app** in `ios/`, alongside the PWA.
The gateway and PWA remain independent; npm and Linux deployments acquire no
Swift dependency. This is another surface for the existing app channel, not
another harness or a replacement for the PWA.

Use a free Apple ID initially. One app target; no APNs, App Groups, shared
Keychain groups, extensions, iCloud or background-execution promises. Do not
change the production gateway or connect to it during development.

**Device budget:** only the parent agent runs simulator/device checks, on **one
simulator at a time**. Implementation and review subagents must not create,
clone, boot or launch devices or Simulator.app, including test commands that
implicitly boot a simulator. Only the parent runs generic builds, SDK typechecks and
host-side tests. Parent serializes all runtime checks and shuts down
its test device when done; leave unrelated user devices alone.

**Resource budget (updated after the display hang):** at most four active agents
including the parent. Subagents edit and review source only; the parent runs all
compilation, typechecks and tests serially, with bounded compiler parallelism.
No subagent may start a build or a check that invokes a compiler.

The normative contract remains `pwa/protocol/v2.md` / `v2.ts`, backed by
`docs/APP.md`. The old `pwa/docs/native-ios/ARCHITECTURE.md` is historical:
its route names, authentication sketch and proposed relay are not implemented
contracts. Ordinary native HTTP/WebSocket requests can carry the device cookie;
full native parity, especially push, is not already implemented.

## Design direction

A calm little companion, not a generic glass chat demo. Port the PWA's visual
identity, but use native safe areas, keyboard physics, sheets and accessibility.

- Day uses paper `#FAF6E9`, cards `#FFFAEB`, ink `#34473B`, secondary `#646A58`,
  hairlines `#BFC1A9`, moss `#48683D` and outgoing bubbles `#DADCCA`.
- Dusk uses forest `#1D2924`, cards `#293831`, ink `#E7EBDC`, secondary
  `#BDC7B5`, hairlines `#4E6256`, moss `#B3CD98` and outgoing bubbles `#374B40`.
- System serif for welcome and sheet titles, SF Rounded in the header,
  SF Pro for prose and SF Mono for code. Support Dynamic Type,
  selectable text, 44pt minimum interactive targets, VoiceOver labels.
- Compact header with the website's brass robot, agent name and honest connection
  subtitle, explicit thread/settings buttons. No fake availability dot.
- Assistant prose rests directly on the canvas. Owner messages use soft moss
  bubbles with a restrained asymmetric corner and quiet delivery captions.
  Notices are distinct, centered, and never impersonate assistant replies.
- Floating rounded composer on a card surface, hairline and soft shadow, generous
  text inset, moss send circle. Empty composer becomes Stop only during live work;
  text can still be queued while a turn is running. No nonfunctional mic/attach
  buttons. Preserve drafts by thread. Sending produces a small haptic, not a show.
- Bottom safe-area inset owns composer placement; interactive keyboard dismissal.
  Pin live text only when already at the bottom, otherwise keep reading position
  and offer a labelled jump-to-latest pill. Do not animate every streaming token.
- Pairing has a large robot, serif title, short explanation, visibly
  labelled gateway/code/device fields, monospaced code, useful fixed errors.
  Never display or log the device token. Pairing has no unsolicited network work.
- Pairing and idle chat share the Carpathian ridge. Pressing Connect reveals a
  flower behind its rim. Tapping the robot toggles the wildlife. Neither
  interaction delays an action. Keep illustrations out of active conversations.
- Native sheets for threads/settings/commands. Confirm destructive local unpairing,
  including unsent drafts. Respect Reduce Motion; no perpetual ornamental animation.
- A deliberately local demo mode may showcase realistic chat without a server;
  it must be visibly labelled, never pretend a send reached a gateway, and cannot
  obtain credentials or connect to production.

## Scope update — full parity (2026-12-11)

The owner explicitly requested **full feature parity with the PWA**, exact PWA
colors, the configured custom avatar, and parallel implementation. The first
milestone below is an integration checkpoint, not the final delivery scope.
`NATIVE_IOS_PARITY.md` is the acceptance inventory. Custom avatars, complete
thread/cards/tasks/media/call interactions and Markdown fidelity are required
work, not optional stretch goals. Background push is the explicit platform gap:
Web Push cannot be ported to a native app on free provisioning unchanged.

## Architecture for the first milestone

`ios/project.yml` is the XcodeGen source of truth; build through `ios/scripts/`.
A local `ios/Packages/PedellusCore` Swift package owns wire parsing, pairing,
storage and transport. SwiftUI views observe a main-actor app model.

Use platform SQLite (`SQLite3`) for transactional durable storage rather than
adding GRDB before there is a concrete need. Store only explicitly decoded known
durable fields. Ephemeral previews/status/activity/model/login data are memory
only. A single atomic transaction advances events, projections, outbox receipts
and the resume checkpoint. Acks never pass a refused/unknown durable event or a
failed transaction. Cursor values are positive JavaScript-safe integers, not
necessarily contiguous. Persist all seven durable event kinds even if the first
UI does not expose every action; never silently ack unsupported history.

Pairing requires an HTTPS origin with no userinfo, query, fragment or non-root
path. No arbitrary HTTP/ATS bypass in the shipped app. Disable ambient cookie
storage/cache and refuse redirects on credential-bearing/pairing requests.
Extract only `durable_device` from successful pairing, keep origin + token +
device label in this app's Keychain (ThisDeviceOnly); never in defaults, database,
logs or error descriptions. Do not attach the cookie to external Markdown links.
A new pairing must not inherit another device/origin's events, cursor or outbox.

One explicitly started foreground WebSocket: hello v2, bounded replay batches,
commit-before-ack, 25s ping / 10s timeout, 1–30s reconnect backoff. Stop socket and
cancel timers in background; fresh replay on foreground. Respect 4401 (re-pair),
4426 (update required), 4409 (replaced; no reconnect fight). Uncertain sends retain
their original idempotency key across relaunch/reconnect; controls are never
blindly retried. Advertised commands only. Unknown outcomes stay honest.

## Tight implementation slices

1. **Core foundation:** package; safe v2 decoding/validators; SQLite event/outbox
   transactions and projections; HTTPS pairing + Keychain credentials. Small
   regression tests for integrity/auth boundaries. No app UI or transport yet.
2. **Foreground connection:** URLSession WebSocket lifecycle, replay/ack fencing,
   outbox drain and receipts, ephemeral snapshots and advertised controls. Exercise
   against a dedicated synthetic listener on an ephemeral port, never production.
3. **Native shell:** XcodeGen app, palette/robot/pairing, chat/threads/composer,
   settings/commands, labelled local demo, build and simulator launch.

Each delegated implementation runs in its own worktree with
`pi/opencode-go/deepseek-v4.1-flash` (high). Each integration waits for an independent
fresh `codex/gpt-6-luna` review. Keep findings and verification claims
specific; a successful build is not evidence that interaction polish is finished.

## Later milestones

- Full thread creation/forks/rename/archive, shared reads, question answers,
  durable reactions, activity details, task controls and model-confirmation UI.
- Uploads and native file/image/audio viewers, voice notes, sandboxed artifacts.
- Realtime voice calls with bounded playback, echo cancellation and barge-in.
- QR pairing, iPad enhancements beyond PWA parity, App Intents and optional
  extensions only after verifying free provisioning capabilities.
- Native push needs separate gateway support plus appropriate provisioning;
  no ntfy relay or APNs is silently installed as part of this app.

## Free-account installation

Simulator builds require no account. For an iPhone, Xcode Personal Team signing
works directly over USB/Wi-Fi, while **AltStore Classic** (with AltServer on
macOS and Wi-Fi sync enabled) automates the 7-day signature refresh. Free-account
apps expire after seven days and Apple limits active sideloaded apps to three
(including AltStore itself); iOS 16+ requires Developer Mode.

Preferred personal update workflow: publish unsigned Release IPAs to a **private
tailnet-only AltStore Classic JSON source** using `ios/scripts/publish-altstore.sh`
and a gitignored `ios/.altstore.local` config (see `ios/README.md`). Keeping the
static source separate from the Pedellus gateway avoids touching production
runtime config; bumping `CURRENT_PROJECT_VERSION` (`--bump`) and serving
versioned IPA filenames with `source.json` set to `no-store` lets AltStore
detect and install updates in place. Because AltStore Classic appends the
Personal Team ID to the bundle identifier when signing, avoid keeping a separate
Xcode-signed copy installed alongside the AltStore copy — once paired, in-place
AltStore updates preserve Keychain credentials and local SQLite history.

No Apple ID, signing team, profile, personal hostname, host path, or signing
secret belongs in this repo.

Official references (checked 2026-12-11):
- [AltStore Classic getting started](https://faq.altstore.io/altstore-classic/your-altstore)
- [AltServer/macOS installation and Developer Mode](https://faq.altstore.io/altstore-classic/how-to-install-altstore-macos)

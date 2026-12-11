# Native iOS — first-screen implementation brief

Companion to `NATIVE_IOS.md`. This is the visual acceptance brief, not a promise
that all later protocol features ship in the first build.

## Composition

### Pairing

A quiet, scrollable single column, maximum 420pt, with generous top breathing
room rather than vertically centered content that jumps with the keyboard.
A 96pt steel/brass robot sits on a pale teal circular wash. Small uppercase
`YOUR PERSONAL COMPANION` eyebrow, rounded **Hello, Pedellus.** title, and one
sentence explaining the private gateway connection. No onboarding carousel.

Three labelled fields in a white/forest card:
1. Gateway address — URL keyboard, no autocorrect/capitalization, `https://…`
   placeholder. Help: `Your private gateway's HTTPS address.`
2. Pairing code — monospaced, tracking 3pt, uppercase normalization, eight chars.
   Help mentions `pedellus app pair`, never invokes it automatically.
3. Device name — defaults to `iPhone`, editable, not UIDevice's personal name.

Full-width teal **Connect securely** button, progress indicator when submitting,
fixed error copy below it, and quiet **Explore the design** demo button at bottom.
Footer: lock symbol and `Your tools and credentials stay on your gateway.`
No claim that network traffic or device storage never contains chat content.

### Conversation

```
  [robot]  Pedellus                         [threads] [settings]
           Ready / Thinking… / Offline
  ────────────────────────────────────────────────────────────

                   Today

                  Can we make this feel a little calmer?   
                  [warm teal owner bubble]                
                                               10:42 · Sent

  Absolutely. More breathing room, quieter surfaces,
  and the important things exactly where your thumb expects.

  [native code card: language                       Copy]
  …

                [↓ Latest]       (only when reading above)

  [ Home ] [ 🌱 Garden ]           (optional thread shortcuts)
  ╭───────────────────────────────────────────────────────╮
  │ Message Pedellus…                            [ ↑ ]   │
  ╰───────────────────────────────────────────────────────╯
                         home indicator
```

Respect system safe areas, not PWA viewport offsets. Header row 60–72pt depending
on Dynamic Type, 16pt side gutters; timeline 16–20pt gutters, max 704pt. Robot
44pt in header; title headline rounded. Connection subtitle caption is actual
state text, not color alone. Present thread title when a side thread is selected.
A clearly labelled **Demo** capsule is present for the entire local demo session.

Assistant messages are unboxed, selectable, 16–17pt body with relaxed paragraph
spacing. Owner bubbles align trailing, max about 85% readable width. Split groups
are one message; incomplete groups say `Receiving message…`. Delivery states use
precise captions (`Queued on this device`, `Sending…`, `Received by gateway`,
`Answered`, `Failed`, `Aborted`), never infer delivery from a socket write. Pending
outbox messages must not duplicate the matching durable user echo.

Notices are a quiet inset bordered row with information icon, not teal bubbles.
Context dividers use a label between short hairlines. Dates/time use native locale.
Activity can initially be a small disclosure list; question and file metadata must
not disappear silently even before their interactive capabilities are implemented.
Unsupported features explain their limitation rather than presenting dead controls.

### Composer

20–26pt corner radius (not a fixed capsule when multiline), 12pt interior inset,
subtle 0.5pt border and shadow, 44pt send/stop hit target with 36pt visual circle.
TextField vertical axis grows to roughly five lines. Keep user drafts per thread.
Keyboard Return inserts newline; an explicit send button avoids accidental sends.
Do not clear a draft before durable enqueue succeeds in the live implementation.
Stop is available only for advertised stop/abort; sending text remains possible
while running. Offline sending is allowed only after durable local enqueue works.

Put the composer in `safeAreaInset(edge: .bottom)`; timeline interactive keyboard
dismissal and explicit jump-to-latest. Respect text selection: don't attach a drag
gesture over the whole conversation. Scroll only while pinned; newest tokens must
not drag readers away from old messages. Use native scroll geometry/position APIs,
not per-token animation or scroll timers.

### Sheets and small touches

Threads: native medium/large detents, drag indicator, main pinned, selected check,
searchable titles, archived grouping if populated. Settings: gateway/device labels,
appearance follows system, no token display, visible notification limitations,
confirmed disconnect. In demo: clear **Return to pairing** action.
Commands: show only advertised catalogue; destructive actions confirm; no optimistic
success after uncertain commands. Native text copy includes an accessible label
and short `Copied` confirmation; external links open system browser without token.

Haptics: light send / thread change, success on pairing, warning on refusal. Never
on every token. Reduce Motion stops robot animation and uses no matched geometry.
All text scales; no hardcoded text-height clipping. Icons always have VoiceOver
labels; conveying role/status must not depend solely on color.

## Robot

Port the PWA `Avatar.tsx` 64×64 vector composition in SwiftUI Canvas/Path: antenna,
brass beacon, steel rounded head, side ears, dark inset visor, two teal pupils and
white glints, chin seam. Retain the six expressive states (idle/queued/thinking/
tool/error/offline). Crisp two-frame changes, not endless elastic bouncing. Custom
sprite loading is a later milestone; do not pretend it exists in the first build.

## Verification

Build unsigned for simulator using a repo script and launch against local demo or
a dedicated ephemeral mock only. Record which screens/states actually ran. Light,
dark and large accessibility type must at least be exercised in the simulator;
source review alone is not a visual QA pass. Never claim phone/AltStore install
was tested without doing that explicitly with the owner.

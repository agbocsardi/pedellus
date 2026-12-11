# Conversation feature views (native iOS)

Reusable SwiftUI views for the conversation-level PWA features, plus the small
presentation models they draw. They belong to the app target and are compiled
from these files directly: no package, no Xcode project, no dependency on
`PedellusCore` (which is still being built).

Owned by this folder, nothing outside it is touched: `ios/App`, the core package,
project/avatar/media/voice features, the TODO list and the gateway.

Implemented: owner question cards, ephemeral MCP login cards, message reactions,
turn activity disclosure, and the Tasks sheet. Nothing here talks to a gateway:
the app owns the connection, the wire decoding and the durable event log, and
maps its own types onto the models below.

## Files

| File | Contents |
| --- | --- |
| `ConversationAppearance.swift` | `ConversationPalette`, `ConversationAppearance`, the `conversationAppearance` environment value. Exact `pwa/app/src/styles.css` light/dark colors. |
| `ConversationQuestionModel.swift` | `ConversationQuestion`, `ConversationQuestionOption`, `ConversationQuestionState`, `ConversationQuestionFinal`, `ConversationQuestionExpiry`, `ConversationAnswerReceipt`, `ConversationQuestionAnswerFlow`. |
| `ConversationQuestionCard.swift` | `ConversationQuestionCard`. |
| `ConversationLoginModel.swift` | `ConversationLoginOffer`, `ConversationLoginURLPolicy`. |
| `ConversationLoginCard.swift` | `ConversationLoginCard`. |
| `ConversationReactionModel.swift` | `ConversationReaction` (the six wire emoji), `request(tapping:current:)`. |
| `ConversationReactions.swift` | `ConversationReactions` (badge, trigger, popover). |
| `ConversationActivityModel.swift` | `ConversationActivityStep`, `ConversationActivity`, `ConversationActivityDuration`. |
| `ConversationActivityDisclosure.swift` | `ConversationActivityDisclosure`. |
| `ConversationTaskModel.swift` | `ConversationTask`, `ConversationTaskGroups`, `ConversationTasksLoad`, `ConversationTaskCancelReceipt`, `ConversationTaskTiming`. |
| `ConversationTasksSheet.swift` | `ConversationTasksSheet`. |

## Integration API

### Appearance

Views resolve `ConversationAppearance.pwa` from the system `colorScheme`. Set
one appearance for a whole subtree; no per-view colors:

```swift
ConversationChatView()
    .conversationAppearance(.pwa)                 // default; replace with a themed set
```

### Question card

```swift
ConversationQuestionCard(
    question: ConversationQuestion(               // from the latest durable `question` event
        id: event.id, prompt: event.prompt, options: event.options,
        expiresAt: event.expiresAt, state: .open),
    isWritable: connectionOpen && !thread.archived,
    answer: { optionID in
        // Send `answer {thread, question, option}` and map the reply:
        //   accepted:true  -> .accepted
        //   accepted:false -> .refused
        //   no reply/failure/unreadable -> .unknown
        await transport.answer(thread: thread.id, question: event.id, option: optionID)
    })
```

- The supplied `state` is the only final state. `.accepted` keeps the card
  disabled until the app supplies the next durable `question` event; no receipt
  can mark a card answered.
- `.refused` releases the card and shows fixed copy; the gateway's own `notice`
  carries the reason. `.unknown` releases it with a reconnect hint. Neither
  retries anything.
- While one request is in flight, `beginAnswer()` refuses a second tap and every
  option is disabled.
- Typed answers still work; the card says so and never blocks the composer.
- An open card shows its answer window from `expiresAt` (minute-grained, refreshed
  every 30 s). The gateway enforces the real deadline; the app must not close the
  card on its own timer.

### Login card (ephemeral)

```swift
if let event = ephemeralLogin[thread.id] {
    ConversationLoginCard(
        offer: ConversationLoginOffer(
            server: event.server, url: event.url, expiresAt: event.expiresAt),
        open: { url in
            // System browser only, e.g. UIApplication.shared.open(url). Never a web view.
            UIApplication.shared.open(url)
        })
}
```

- Only an `https:` URL, or a plain-`http:` URL whose host is exactly `localhost`
  or `127.0.0.1`, is ever handed to `open` — the PWA's `openableLoginUrl` rule,
  re-checked inside the button. Every other scheme or host renders nothing.
- `ConversationLoginOffer` is not `Codable`; `description`/`debugDescription`
  redact the URL, so a stray log cannot leak the one-time link. Do not add URL
  logging, storage, transcripts, drafts or outbox copies.
- The card hides itself at `expiresAt` (one sleep, cancelled with the card). The
  app must still drop it when a newer `login` event arrives for the thread, when
  the attempt finishes, or when the thread changes; the event is non-durable and
  never replayed.
- The callback URL the owner pastes is an ordinary message. Do not persist it in
  drafts or outbox state; the gateway consumes it before admission.

### Reactions

```swift
ConversationReactions(
    current: durableReaction(thread, messageID),   // nil until the durable event says otherwise
    canWrite: connectionOpen && !thread.archived,
    select: { reaction in                         // nil means "clear"
        sendReact(thread: thread, message: messageID, emoji: reaction)   // fire and forget
    })
```

- The badge shows the supplied durable reaction only. A tap sends one `react` and
  changes nothing on screen (no optimistic mutation); the durable `reaction`
  event is the update.
- Tapping the emoji already shown asks to clear it.
- The trigger is always visible (44 pt), opens a native popover with the six
  emoji in protocol order, and is omitted entirely for a read-only thread.

### Activity disclosure

```swift
ConversationActivityDisclosure(
    activity: ConversationActivity(steps: message.steps, omitted: message.omitted, isLive: false),
    now: context.date)     // supplied for a step missing its end time
```

- Collapsed line: "Used 3 tools" (or "Using 3 tools…" while a live step runs),
  with "· N not shown" when the gateway dropped earlier steps.
- Expanded: one row per step with tool name, state mark and duration; tapping a
  row shows outcome, duration and start/end times inline. Nothing is a modal.
- A step has no arguments, results, paths or error text on the wire, and these
  models give them nowhere to go. Do not add them.

### Tasks sheet

```swift
ConversationTasksSheet(
    threadID: thread.id,
    archived: thread.archived,
    online: connectionOpen,
    contentVersion: durableCursor(thread.id),      // bump on any durable event in this thread
    load: {
        // `tasks {thread}`: map the reply to `.tasks([...])`, a missing reply to
        // `.noReply`, `unsupported` to `.unsupported`, an unreadable payload to
        // `.unreadable`.
        await transport.tasks(thread: thread.id)
    },
    cancel: { taskID in
        // `task.cancel {thread, task}`: map the three outcomes to `.cancelled`,
        // `.finished`, `.unknown`; failures as `.noReply`/`.failed`/`.unrecognized`.
        await transport.cancelTask(thread: thread.id, task: taskID)
    })
```

- Both closures are already scoped to this thread by the app; the sheet never
  fetches another thread's work and never polls. It refetches whenever
  `contentVersion` changes, which is the app's job after a durable event while
  the sheet is open.
- Changing `threadID` (or dismissing the sheet) discards an in-flight fetch and
  any pending cancellation; a result is only applied while the same thread is
  shown, and stale notes are cleared.
- Rows are grouped into Workers and Scheduled jobs. Each shows state, a relative
  schedule label and the gateway's one-line detail.
- Cancel asks first in a native confirmation dialog, one task at a time. The row
  says "Cancelling…" until the gateway answers, then the fixed receipt is shown
  and the list is re-read. Nothing is optimistically marked cancelled; `.finished`,
  `.unknown` and the failure receipts each say exactly what is (not) known.
- Archived threads show "Restore to cancel"; an offline sheet keeps the rows and
  disables cancel.

## Appearance, accessibility, motion

- Exact PWA palette. Only `ConversationPalette` names a color; the open-question
  tint is `accent.opacity(0.06)` layered on the card, i.e. the PWA's 6% accent
  `color-mix` without a new named color (sRGB layered, not oklab-mixed).
- Dynamic Type only: semantic text styles, wrapping text, no fixed text heights,
  no clipped lines. Interactive targets are at least 44 pt.
- VoiceOver: cards and rows are containers with combined labels, each option and
  emoji has its own label, state is spoken ("Running", "Failed"), and status
  lines are marked as frequently updating. Nothing depends on color alone.
- Reduce Motion: no animation in these views except the activity chevron, which
  is gated on `accessibilityReduceMotion`. Status spinners are functional, not
  ornamental.

## What the app must own

- Wire decoding, validators and the durable event log (`PedellusCore`); these
  models are mapped from that, never decoded from raw JSON here.
- Replacing `question`/`reaction`/`task` state only from durable events; ephemeral
  `login`/`activity` state lives in memory and dies with the thread or process.
- Connection/writability (`isWritable`, `canWrite`, `online`, `archived`) and the
  `contentVersion` refresh trigger.
- Opening login URLs in the system browser, and never persisting or logging them.
- Presenting sheets and their navigation chrome (the Tasks view renders content
  only, no title).

## Validation performed

- `xcrun swiftc -typecheck -sdk $(xcrun --sdk iphonesimulator --show-sdk-path)
  -target arm64-apple-ios26.0-simulator` over all files: clean, in both the
  default and `-swift-version 6` modes (Swift 6.4.2, iOS 27.2 simulator SDK).
- Host-side invariant run (temporary `/tmp` harness, since deleted) against the
  model files only: expiry labels and boundaries, final-state derivation for all
  five states, answer-flow no-double-send/refusal/unknown transitions, palette
  order and clear-on-repeat, activity headlines/durations/omitted counts, task
  grouping and timing selection, every cancel/load message present and distinct,
  login URL policy (https, loopback HTTP, other hosts, file/javascript schemes),
  and URL redaction in `description`/`debugDescription`.

## Unverified

No simulator, device, boot or install was run (parent-owned runtime testing), so
the rendered UI is checked by source review and typechecking only. Not verified
at runtime: layout at large Dynamic Type sizes, light/dark appearance, the
reaction popover on compact widths, sheet detents, VoiceOver reading order,
confirmation-dialog behaviour, and the expiry sleep after backgrounding.

Known small deviations from the PWA, chosen to stay native and honest:

- A refused answer shows fixed copy here as well as the gateway's notice; the PWA
  relies on the notice alone.
- The typed-answer hint ("Or type a reply in the composer.") is extra copy from
  `v2.md`'s second answer path, not in `Question.tsx`.
- Cancelling confirms in a native dialog instead of the PWA's inline Keep/Cancel
  pair, and the relative label uses numeric style ("Last 1 day ago") rather than
  the PWA's `numeric: "auto"` ("yesterday").
- Task state/kind colors reuse the PWA's semantic aliases; the section headings
  ("Workers", "Scheduled jobs") are native grouping, since the PWA renders one
  flat list.

import Foundation

/// Static, realistic sample data for the local design demo. Every row is
/// sample content: no event, receipt, upload or network task is fabricated by
/// the shell.
enum DemoContent {
    static let mainThreadID = "main"
    static let gardenThreadID = "garden"
    static let weekendThreadID = "weekend"

    static func threads(now: Date = .now) -> [CompanionThread] {
        let day = Calendar.current.startOfDay(for: now)
        func at(_ hour: Int, _ minute: Int) -> Date {
            day.addingTimeInterval(TimeInterval(hour * 3_600 + minute * 60))
        }

        return [
            CompanionThread(
                id: mainThreadID,
                title: "Main",
                isMain: true,
                lastActivity: at(11, 18),
                items: mainItems(at: at),
                draft: ""
            ),
            CompanionThread(
                id: gardenThreadID,
                title: "Garden",
                isMain: false,
                lastActivity: now.addingTimeInterval(-2 * 3_600),
                items: gardenItems(now: now),
                draft: "Can you remind me to water the basil tomorrow?"
            ),
            CompanionThread(
                id: weekendThreadID,
                title: "Weekend",
                isMain: false,
                lastActivity: now.addingTimeInterval(-26 * 3_600),
                items: weekendItems(now: now),
                draft: ""
            ),
        ]
    }

    private static func mainItems(at: (Int, Int) -> Date) -> [ConversationItem] {
        [
            .divider(ContextDivider(id: "d-today", label: "Today")),
            .message(CompanionMessage(
                id: "m-calm",
                role: .owner,
                text: "Can we make this feel a little calmer?",
                sentAt: at(10, 42),
                delivery: .sample
            )),
            .message(CompanionMessage(
                id: "m-calm-reply",
                role: .assistant,
                text: """
                Absolutely. More breathing room, quieter surfaces, and the important things exactly where your thumb expects.

                A few choices I kept deliberately quiet:
                - one canvas instead of a stack of cards
                - captions only where they carry real state
                - the thread stays still while you read it
                """,
                sentAt: at(10, 43)
            )),
            .message(CompanionMessage(
                id: "m-pair-command",
                role: .assistant,
                text: """
                This is the pairing command, if you ever need it again:

                ```shell
                $ pedellus app pair
                Pairing code: H7K2-9QMX
                Open the Pedellus app on your iPhone.
                ```
                """,
                sentAt: at(10, 44)
            )),
            .notice(ConversationNotice(
                id: "n-demo",
                text: "This conversation is sample content inside a local design demo. Nothing here is connected to a gateway."
            )),
            .divider(ContextDivider(id: "d-context", label: "New context · 11:05")),
            .message(CompanionMessage(
                id: "m-export",
                role: .owner,
                text: "Here's the export from this morning.",
                sentAt: at(11, 5),
                delivery: .sample,
                attachments: [
                    AttachmentInfo(
                        id: "a-export",
                        name: "pedellus-export.json",
                        byteSize: 18_432,
                        kind: .file,
                        note: "Metadata only · previews aren't available in this demo"
                    )
                ]
            )),
            .message(CompanionMessage(
                id: "m-export-reply",
                role: .assistant,
                text: "Got it — that's the demo export. This visual shell shows file metadata but doesn't open attachments yet.",
                sentAt: at(11, 6)
            )),
            .question(OwnerQuestion(
                id: "q-timeline",
                prompt: "How should the timeline sit while you read?",
                options: [
                    OwnerQuestion.Option(
                        id: "o-generous",
                        label: "Generous spacing",
                        detail: "More breathing room between messages."
                    ),
                    OwnerQuestion.Option(
                        id: "o-compact",
                        label: "Compact",
                        detail: "Fit more of the conversation on screen."
                    ),
                ],
                state: .answered("Generous spacing"),
                at: at(11, 12)
            )),
            .message(CompanionMessage(
                id: "m-spacing",
                role: .owner,
                text: "Let's keep the generous spacing.",
                sentAt: at(11, 13),
                delivery: .sample
            )),
            .message(CompanionMessage(
                id: "m-spacing-reply",
                role: .assistant,
                text: "Done. The composer stays where your thumb is, and new text only follows when you're already at the bottom.",
                sentAt: at(11, 18)
            )),
        ]
    }

    private static func gardenItems(now: Date) -> [ConversationItem] {
        [
            .divider(ContextDivider(id: "g-divider", label: "Garden")),
            .message(CompanionMessage(
                id: "g-owner",
                role: .owner,
                text: "The basil is finally recovering.",
                sentAt: now.addingTimeInterval(-2 * 3_600 - 300),
                delivery: .sample
            )),
            .message(CompanionMessage(
                id: "g-reply",
                role: .assistant,
                text: "Good. One more week of morning light, and then you can start pinching the tops back.",
                sentAt: now.addingTimeInterval(-2 * 3_600)
            )),
            .notice(ConversationNotice(
                id: "g-note",
                text: "Side threads keep their own context and their own draft in this demo."
            )),
        ]
    }

    private static func weekendItems(now: Date) -> [ConversationItem] {
        [
            .divider(ContextDivider(id: "w-divider", label: "Yesterday")),
            .message(CompanionMessage(
                id: "w-owner",
                role: .owner,
                text: "Any ideas for a quiet Saturday?",
                sentAt: now.addingTimeInterval(-26 * 3_600),
                delivery: .sample
            )),
            .message(CompanionMessage(
                id: "w-reply",
                role: .assistant,
                text: "A walk before the crowds, lunch at home, and one small thing you've been putting off.",
                sentAt: now.addingTimeInterval(-26 * 3_600 + 120)
            )),
        ]
    }
}

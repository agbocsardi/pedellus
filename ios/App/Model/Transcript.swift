import Foundation
import PedellusCore

/// Maps one thread's durable record onto the visual shell's presentation model.
///
/// `load(store:thread:)` reads only the device's `DurableStore`: recent durable
/// history, reactions, activities, owner questions, queued sends, the persisted
/// draft and the read state. It opens no socket and holds no request state, so
/// every row it returns is something the store already has. Ephemeral events
/// (`status`, `preview`, `activity`, `model`, `login`), in-flight answers and
/// session state stay with their own owners.
///
/// Ordering is the durable log's own: one row per message (the store already
/// joins split parts in part order, and an incomplete split keeps what arrived),
/// one per divider, and the latest event per question, sorted by cursor. Sends
/// the store still holds without a gateway echo follow in creation order, deduped
/// by their idempotency key, so a pending row never doubles its echo. Assistant
/// text is stripped of speech tags here, exactly as the PWA does before render.
enum Transcript {
    /// How much of one thread's history is mapped from messages and from events.
    static let recentLimit = 200

    /// Load a thread's conversation for display.
    ///
    /// - Parameters:
    ///   - store: the paired device's durable store; never a transport.
    ///   - thread: the thread's gateway metadata, which supplies the title,
    ///     archive state, badge and origin.
    ///   - limit: newest messages, and newest events, to map. Bounded history is
    ///     all the store shows; the durable record keeps the rest.
    /// - Throws: `StoreError` when the store cannot be read. Nothing is guessed
    ///   to cover a failed read.
    static func load(
        store: DurableStore,
        thread: ThreadInfo,
        limit: Int = recentLimit
    ) async throws -> CompanionThread {
        let limit = max(1, limit)
        let id = thread.id
        let history = try await store.messages(thread: id, limit: limit)
        let events = try await store.events(thread: id, limit: limit)
        let questions = try await store.questions(thread: id)
        let outbox = try await store.outbox(thread: id)
        let storedSettlements = try await store.settlements(thread: id)
        let draft = try await store.draft(thread: id) ?? ""
        let viewMark = try await store.viewMark(thread: id) ?? 0
        let sharedRead = try await store.readCursor(thread: id) ?? 0

        let metadata = try await store.transcriptMetadata(thread: id)
        let sends = Dictionary(outbox.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        let settlements = Dictionary(storedSettlements.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })

        var rows: [(cursor: Int64, item: ConversationItem)] = []
        var echoedKeys: Set<String> = []
        // A message whose `at` does not parse keeps the time of the message before
        // it rather than inventing one.
        var lastKnown: Date?

        for stored in history {
            if let parsed = parseISO(stored.at) { lastKnown = parsed }
            let sentAt = lastKnown ?? .distantPast
            switch stored.role {
            case .notice:
                rows.append((stored.cursor, .notice(ConversationNotice(id: stored.id, text: stored.text))))
            case .user, .assistant:
                if stored.role == .user, let key = stored.key { echoedKeys.insert(key) }
                let row = message(
                    stored, sentAt: sentAt, sends: sends, settlements: settlements, reactions: metadata.reactions
                )
                rows.append((stored.cursor, .message(row)))
            }
        }

        for event in events {
            guard case .divider(let boundary) = event else { continue }
            rows.append((boundary.cursor, divider(boundary)))
        }

        // One card per question id: `questions(thread:)` already keeps the latest
        // event per id, so an answered card never repeats its earlier open state.
        for question in questions {
            rows.append((question.cursor, .liveQuestion(question)))
        }

        rows.sort { $0.cursor < $1.cursor }
        var items = rows.map(\.item)
        items.append(contentsOf: pending(outbox, echoedKeys: echoedKeys))

        let lastActivity = parseISO(thread.lastAt)
            ?? history.last.flatMap { parseISO($0.at) }
            ?? .distantPast

        return CompanionThread(
            id: id,
            title: thread.title,
            isMain: id == Wire.mainThread,
            lastActivity: lastActivity,
            items: items,
            draft: draft,
            isArchived: thread.archived,
            archiveReason: thread.archivedReason,
            badge: thread.badge,
            origin: thread.origin,
            latestCursor: metadata.latest,
            viewMark: viewMark,
            sharedRead: sharedRead
        )
    }

    // -- Messages --------------------------------------------------------------------------

    /// One durable message. A notice is handled before this and never reaches here.
    private static func message(
        _ stored: StoredMessage,
        sentAt: Date,
        sends: [String: StoredSend],
        settlements: [String: StoredSettlement],
        reactions: [String: String]
    ) -> CompanionMessage {
        let role: CompanionMessage.Role = stored.role == .assistant ? .assistant : .owner
        let send = stored.key.flatMap { sends[$0] }
        let settlement = stored.key.flatMap { settlements[$0] }
        let ownerDelivery: Delivery?
        let ownerFailureReason: ModelFailureReason?
        if role == .owner {
            if let settlement {
                if settlement.superseded {
                    ownerDelivery = nil
                    ownerFailureReason = nil
                } else {
                    ownerDelivery = delivery(settlement.outcome)
                    ownerFailureReason = settlement.outcome == .failed ? settlement.failureReason : nil
                }
            } else {
                ownerDelivery = delivery(echo: send?.state)
                ownerFailureReason = send?.state == .failed ? send?.failureReason : nil
            }
        } else {
            ownerDelivery = nil
            ownerFailureReason = nil
        }
        return CompanionMessage(
            id: stored.id,
            role: role,
            text: role == .assistant ? SpeechTags.strip(from: stored.text) : stored.text,
            sentAt: sentAt,
            delivery: ownerDelivery,
            files: stored.attachments ?? [],
            sendKey: stored.key,
            durable: CompanionMessage.Durable(
                cursor: stored.cursor,
                complete: stored.complete,
                partCount: stored.partCount,
                receivedParts: stored.receivedParts,
                steps: stored.steps ?? [],
                omittedSteps: stored.omitted
            ),
            failureReason: ownerFailureReason,
            reaction: reactions[stored.id]
        )
    }

    /// Sends the store holds that the gateway has not echoed yet, in creation order.
    ///
    /// The same three states the PWA shows: still queued, written to a socket, or
    /// failed before admission. Any row with an echo is left out, so the durable
    /// message is the only row for that key. A row that reached admission, or a
    /// settled turn, only ever appears as its echo. Each row keeps its real
    /// idempotency key in `sendKey`; its item id is `outbox:<key>`, which no
    /// gateway message id can be.
    private static func pending(_ outbox: [StoredSend], echoedKeys: Set<String>) -> [ConversationItem] {
        outbox.compactMap { send in
            guard !echoedKeys.contains(send.key),
                  send.state == .queued || send.state == .sent || send.state == .failed else { return nil }
            return .message(CompanionMessage(
                id: "outbox:\(send.key)",
                role: .owner,
                text: send.text,
                sentAt: Date(timeIntervalSince1970: Double(send.createdAt) / 1_000),
                delivery: delivery(send.state),
                sendKey: send.key,
                failureReason: send.state == .failed ? send.failureReason : nil
            ))
        }
    }

    private static func delivery(_ outcome: SettledOutcome) -> Delivery {
        switch outcome {
        case .answered: return .answered
        case .failed: return .failed
        case .aborted: return .aborted
        }
    }

    private static func delivery(_ state: StoredSend.State) -> Delivery {
        switch state {
        case .queued: return .queuedOnDevice
        case .sent: return .sending
        case .admitted: return .receivedByGateway
        case .answered: return .answered
        case .failed: return .failed
        case .aborted: return .aborted
        }
    }

    /// Delivery of a message the gateway already echoed. That echo is the
    /// admission, so a stored send row that has not caught up never reads as
    /// unsent; a settled turn keeps its own outcome.
    private static func delivery(echo state: StoredSend.State?) -> Delivery {
        guard let state else { return .receivedByGateway }
        return state == .queued || state == .sent ? .receivedByGateway : delivery(state)
    }

    // -- Dividers, reactions and read state ------------------------------------------------

    /// A `/new` context boundary, labelled the way the PWA labels it. A stored
    /// divider carries no other state, so an unparseable `at` simply omits the time.
    private static func divider(_ event: DividerEvent) -> ConversationItem {
        let reason = event.reason == .idle ? "Idle compact" : "New context"
        let label = timeLabel(event.at).map { "\(reason) · \($0)" } ?? reason
        return .divider(ContextDivider(
            id: "d:\(event.cursor)",
            label: label,
            isQuiet: event.reason == .idle
        ))
    }

    // -- Times -----------------------------------------------------------------------------

    /// The gateway's ISO 8601 instants, with or without fractional seconds.
    private static func parseISO(_ text: String) -> Date? {
        guard !text.isEmpty else { return nil }
        for fractional in [false, true] {
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: fractional).parse(text) {
                return date
            }
        }
        return nil
    }

    private static func timeLabel(_ text: String) -> String? {
        parseISO(text)?.formatted(date: .omitted, time: .shortened)
    }
}

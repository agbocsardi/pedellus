import Foundation
import PedellusCore

/// A turn's live state, as a thread row and a quick bubble both show it: anything but idle is
/// running, except an error. The same reading as the PWA's `ThreadSignals`, so one thread never
/// looks busy in the sheet and idle on the bubbles.
enum ThreadRunSignal: String, Equatable, Sendable {
    case running
    case error

    var label: String {
        switch self {
        case .running: return "Running"
        case .error: return "Error"
        }
    }

    var symbolName: String? {
        switch self {
        case .running: return nil
        case .error: return "exclamationmark.circle"
        }
    }
}

/// A thread bubble's face: a system symbol for Main, the thread's own badge emoji, or the first
/// character of its title. A `Character` is one user-perceived character, so an emoji title stays
/// whole instead of splitting into a lone surrogate.
struct ThreadFace: Equatable, Sendable {
    let symbol: String
    let caption: String
    let isSystemImage: Bool
}

/// One cached search hit: the row it belongs to and, when a cached message matched, the line to
/// show under its title. The row itself is resolved from the model when it is drawn, so a hit can
/// never carry a stale unread or running state.
struct ThreadSearchHit: Identifiable, Equatable, Sendable {
    let threadID: String
    let title: String
    let snippet: String?
    /// The hit came only from the gateway's title search: this device has no cached message.
    let isRemoteOnly: Bool

    var id: String { threadID }
}

/// Pure presentation rules for threads: ordering, labels, faces and the accessibility line.
/// Nothing here reads the transport, the store or a request outcome.
enum ThreadPresentation {
    /// PWA `MAX_BUBBLES`: the quick switch stays one short line on a 320pt phone.
    static let maxBubbles = 5

    // MARK: Titles and labels

    /// The sheet's name for a thread. Main is always "Main"; a side thread with no title yet is
    /// what the gateway has not named, not an empty row.
    static func title(_ thread: CompanionThread) -> String {
        guard !thread.isMain else { return "Main" }
        let title = thread.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return title.isEmpty ? "New thread" : title
    }

    /// PWA `archivedLabel`: the reason is spelled out, because "Archived" alone hides why.
    static func archivedLabel(_ reason: ThreadInfo.ArchivedReason?) -> String {
        guard let reason else { return "Archived" }
        return "Archived · \(reason.rawValue)"
    }

    static func signal(_ status: StatusEvent?) -> ThreadRunSignal? {
        switch status?.state {
        case .none, .idle:
            return nil
        case .error:
            return .error
        case .queued, .thinking, .tool:
            return .running
        }
    }

    // MARK: Ordering

    /// Main first, then open side threads by newest activity. PWA `openThreads`.
    static func openThreads(_ threads: [CompanionThread]) -> [CompanionThread] {
        let main = threads.filter(\.isMain)
        let side = threads
            .filter { !$0.isMain && !$0.isArchived }
            .sorted(by: newestFirst)
        return main + side
    }

    /// Archived side threads, newest activity first, bounded as the gateway bounds its own list.
    static func archivedThreads(_ threads: [CompanionThread]) -> [CompanionThread] {
        Array(
            threads
                .filter { !$0.isMain && $0.isArchived }
                .sorted(by: newestFirst)
                .prefix(Wire.Limit.maxListedArchivedThreads)
        )
    }

    /// Child threads keyed by the message they forked at, for one source thread. PWA fork chips.
    static func forks(of threadID: String, in threads: [CompanionThread]) -> [String: [CompanionThread]] {
        var map: [String: [CompanionThread]] = [:]
        for thread in threads {
            guard let origin = thread.origin, origin.thread == threadID else { continue }
            map[origin.messageId, default: []].append(thread)
        }
        return map
    }

    private static func newestFirst(_ lhs: CompanionThread, _ rhs: CompanionThread) -> Bool {
        if lhs.lastActivity != rhs.lastActivity { return lhs.lastActivity > rhs.lastActivity }
        return lhs.id < rhs.id
    }

    // MARK: Faces

    /// PWA `badgeless`: the face is the title's first character and the caption drops it when it
    /// is punctuation rather than a letter or digit.
    static func badgeless(_ title: String) -> (face: String, caption: String) {
        let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = text.first else { return ("?", title) }
        let rest = String(text.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        let keepsWholeTitle = first.isLetter || first.isNumber || rest.isEmpty
        return (String(first), keepsWholeTitle ? text : rest)
    }

    /// A bubble's face: Main, the thread's badge, or its badgeless title.
    static func face(_ thread: CompanionThread) -> ThreadFace {
        if thread.isMain {
            return ThreadFace(symbol: "house.fill", caption: "Main", isSystemImage: true)
        }
        if let badge = thread.badge, !badge.emoji.isEmpty {
            return ThreadFace(
                symbol: badge.emoji,
                caption: badge.verb.isEmpty ? badge.emoji : badge.verb,
                isSystemImage: false
            )
        }
        let badgeless = badgeless(thread.title)
        return ThreadFace(symbol: badgeless.face, caption: badgeless.caption, isSystemImage: false)
    }

    /// The text shown beside a bubble's face badge. Strips a leading non-alphanumeric symbol when
    /// it matches the badge face (e.g. an auto-titled `"🧾 Research"` thread), so the emoji is
    /// never shown twice.
    static func bubbleLabel(_ thread: CompanionThread, face: ThreadFace) -> String {
        let full = title(thread)
        guard !face.isSystemImage, !face.symbol.isEmpty else { return full }
        if full.hasPrefix(face.symbol),
           !face.symbol.allSatisfy({ $0.isLetter || $0.isNumber }) {
            let rest = full.dropFirst(face.symbol.count).trimmingCharacters(in: .whitespacesAndNewlines)
            if !rest.isEmpty { return rest }
        }
        return full
    }

    /// Optional badge subtitle for a thread list row. Omitted when the thread's title is already
    /// identical to the badge text (such as an untouched auto-titled `"🧾 Research"` thread).
    static func rowBadgeSubtitle(_ thread: CompanionThread) -> String? {
        guard !thread.isMain, let badge = thread.badge, !badge.emoji.isEmpty else { return nil }
        let label = badge.verb.isEmpty ? badge.emoji : "\(badge.emoji) \(badge.verb)"
        guard title(thread) != label else { return nil }
        return label
    }

    // MARK: Accessibility

    /// One spoken line per row: the name first, then what the row is telling the owner. Status is
    /// never carried by color alone, so an unread dot and a running caption are both words here.
    static func accessibilityLabel(
        _ thread: CompanionThread,
        signal: ThreadRunSignal?,
        snippet: String?
    ) -> String {
        var parts = [title(thread)]
        if thread.isArchived { parts.append(archivedLabel(thread.archiveReason)) }
        if thread.isUnread { parts.append("Unread") }
        if let signal { parts.append(signal.label) }
        if let snippet, !snippet.isEmpty { parts.append(snippet) }
        return parts.joined(separator: ", ")
    }

    // MARK: Instants

    /// The gateway's instants: ISO 8601, with or without fractional seconds. A value that does not
    /// parse is unknown rather than invented, so the caller keeps its own ordering.
    static func instant(_ text: String) -> Date? {
        guard !text.isEmpty else { return nil }
        for fractional in [false, true] {
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: fractional).parse(text) {
                return date
            }
        }
        return nil
    }
}

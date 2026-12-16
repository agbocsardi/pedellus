import Foundation

/// One tool step of a turn (protocol v2, "Activity").
///
/// A step carries a tool name, its state and its two timestamps and nothing
/// else: no arguments, results, file paths or error text. Those live in the
/// transcript, and this channel's state must stay free of anything a tool was
/// handed, so there is deliberately nowhere to put them.
public struct ConversationActivityStep: Sendable, Hashable, Identifiable {
    public enum State: Sendable, Hashable {
        case running
        case done
        case failed
    }

    public let id: String
    public let tool: String
    public let state: State
    public let startedAt: Date
    /// Nil while the step still runs, or when the gateway sent no readable end.
    public let endedAt: Date?

    public init(id: String, tool: String, state: State, startedAt: Date, endedAt: Date?) {
        self.id = id
        self.tool = tool
        self.state = state
        self.startedAt = startedAt
        self.endedAt = endedAt
    }
}

/// A turn's tool steps as supplied by the app: the live `activity` event or the
/// settled assistant message's `steps`, plus the gateway's dropped-step count.
public struct ConversationActivity: Sendable, Hashable {
    public let steps: [ConversationActivityStep]
    /// How many earlier steps the gateway summarised away; nil when none.
    public let omitted: Int?
    /// True for the running turn's non-durable list; false for a settled message.
    public let isLive: Bool

    public init(steps: [ConversationActivityStep], omitted: Int?, isLive: Bool) {
        self.steps = steps
        self.omitted = omitted
        self.isLive = isLive
    }

    public var totalCount: Int { steps.count + (omitted ?? 0) }

    public var isRunning: Bool { steps.contains { $0.state == .running } }

    /// "Used 2 tools", or "Using 2 tools…" while a live step still runs.
    public var headline: String {
        let tools = totalCount == 1 ? "1 tool" : "\(totalCount) tools"
        return isLive && isRunning ? "Using \(tools)…" : "Used \(tools)"
    }
}

/// Step durations, in the PWA's notation: "820 ms", "1.5s", "2m 30s".
public enum ConversationActivityDuration {
    public static func label(startedAt: Date, endedAt: Date?, now: Date) -> String {
        let end = endedAt ?? now
        let milliseconds = max(0, end.timeIntervalSince(startedAt) * 1000)
        if milliseconds < 1_000 {
            return "\(Int(milliseconds.rounded())) ms"
        }
        if milliseconds < 60_000 {
            return String(format: "%.1fs", milliseconds / 1_000)
        }
        let minutes = Int(milliseconds / 60_000)
        let seconds = Int(((milliseconds.truncatingRemainder(dividingBy: 60_000)) / 1_000).rounded())
        return "\(minutes)m \(seconds)s"
    }
}

import Foundation

/// One row of the Tasks view (protocol v2, "Tasks"): this thread's own worker or
/// scheduled job, already scoped by the app's fetch. Nothing here names a thread,
/// another chat's work or a cancellation request.
public struct ConversationTask: Sendable, Hashable, Identifiable {
    public enum Kind: Sendable, Hashable {
        case worker
        case cron

        public var label: String {
            switch self {
            case .worker: return "Worker"
            case .cron: return "Scheduled job"
            }
        }
    }

    public enum State: Sendable, Hashable {
        case running
        case queued
        case scheduled
        case done
        case failed
        case cancelled

        public var label: String {
            switch self {
            case .running: return "Running"
            case .queued: return "Queued"
            case .scheduled: return "Scheduled"
            case .done: return "Done"
            case .failed: return "Failed"
            case .cancelled: return "Cancelled"
            }
        }

        /// Work the gateway can still cancel; a terminal row keeps its result only.
        public var isActive: Bool {
            switch self {
            case .running, .queued, .scheduled: return true
            case .done, .failed, .cancelled: return false
            }
        }
    }

    public let id: String
    public let kind: Kind
    public let title: String
    public let state: State
    public let createdAt: Date
    /// A cron job's next run.
    public let nextAt: Date?
    /// The last run or finish.
    public let lastAt: Date?
    /// One bounded line from the gateway, e.g. the last result's status.
    public let detail: String?

    public init(
        id: String,
        kind: Kind,
        title: String,
        state: State,
        createdAt: Date,
        nextAt: Date? = nil,
        lastAt: Date? = nil,
        detail: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.state = state
        self.createdAt = createdAt
        self.nextAt = nextAt
        self.lastAt = lastAt
        self.detail = detail
    }

    public var isActive: Bool { state.isActive }
}

/// The Tasks view's two sections, each in the gateway's order (newest first).
public struct ConversationTaskGroups: Sendable, Hashable {
    public let workers: [ConversationTask]
    public let scheduled: [ConversationTask]

    public init(workers: [ConversationTask], scheduled: [ConversationTask]) {
        self.workers = workers
        self.scheduled = scheduled
    }

    /// Splits one gateway list without reordering either part.
    public init(_ tasks: [ConversationTask]) {
        self.workers = tasks.filter { $0.kind == .worker }
        self.scheduled = tasks.filter { $0.kind == .cron }
    }

    public var isEmpty: Bool { workers.isEmpty && scheduled.isEmpty }
}

/// What one `tasks` fetch came back as, from the app's transport.
public enum ConversationTasksLoad: Sendable, Hashable {
    case tasks([ConversationTask])
    /// No reply, a closed connection or a transport failure.
    case noReply
    /// The gateway does not offer the Tasks view.
    case unsupported
    /// A reply that could not be read as task rows.
    case unreadable

    /// The one explanation shown instead of the list; nil when the list loaded.
    public var errorMessage: String? {
        switch self {
        case .tasks: return nil
        case .noReply: return "Reconnect to load this thread's tasks."
        case .unsupported: return "This gateway does not offer the Tasks view."
        case .unreadable: return "The gateway sent an unreadable task list."
        }
    }
}

/// What one `task.cancel` came back as, with exactly the receipt copy the owner gets.
public enum ConversationTaskCancelReceipt: Sendable, Hashable {
    /// The row itself now says Cancelled, so there is no separate note.
    case cancelled
    /// It had already ended; nothing was cancelled.
    case finished
    /// No such task in this thread; nothing was changed.
    case unknown
    /// The gateway does not support cancelling tasks.
    case unsupported
    /// No reply: nothing is known about the cancellation.
    case noReply
    /// The gateway answered but did not confirm the cancellation.
    case failed
    /// A reply without one of the three outcomes; the list must be re-read.
    case unrecognized

    public var message: String? {
        switch self {
        case .cancelled:
            return nil
        case .finished:
            return "It had already finished; nothing was cancelled."
        case .unknown:
            return "No such task in this thread; nothing was changed."
        case .unsupported:
            return "This gateway does not support cancelling tasks."
        case .noReply:
            return "No reply from the gateway. Check the connection, then refresh."
        case .failed:
            return "The gateway could not confirm the cancellation. Check the list."
        case .unrecognized:
            return "The gateway did not report an outcome. Refresh to see the task's state."
        }
    }
}

/// Which relative fact a task row shows, chosen from its own timestamps.
///
/// The kind is decided here so it can be checked without a locale; the view
/// formats `instant` with the system's relative formatter.
public struct ConversationTaskTiming: Sendable, Hashable {
    public enum Kind: Sendable, Hashable {
        /// Anything within a minute: "just now".
        case justNow
        /// A live task's next run: "Next …".
        case next
        /// The last run or finish: "Last …".
        case last
        /// A live task that has not run yet: "Started …".
        case started
    }

    public let kind: Kind
    public let instant: Date?

    public init(kind: Kind, instant: Date?) {
        self.kind = kind
        self.instant = instant
    }
}

extension ConversationTask {
    /// The same choice the PWA's Tasks sheet makes, with `now` supplied:
    /// "just now" only for a recent task that will not run next, then a live
    /// task's next run, then its last run, then when it started.
    public func timing(now: Date) -> ConversationTaskTiming? {
        let recent = [lastAt, createdAt].compactMap { $0 }
            .contains { abs($0.timeIntervalSince(now)) < 60 }
        if (nextAt == nil || !isActive) && recent {
            return ConversationTaskTiming(kind: .justNow, instant: nil)
        }
        if isActive, let nextAt {
            return ConversationTaskTiming(kind: .next, instant: nextAt)
        }
        if let lastAt {
            return ConversationTaskTiming(kind: .last, instant: lastAt)
        }
        return ConversationTaskTiming(kind: .started, instant: createdAt)
    }
}

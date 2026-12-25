import Foundation

/// A failure from the local store. Descriptions are fixed or SQLite's own short text:
/// message text and credentials never appear in an error.
public enum StoreError: Error, Equatable, Sendable, CustomStringConvertible {
    case open(code: Int32, message: String)
    case sqlite(code: Int32, message: String)
    case closed
    /// A previous write failed; writes stay refused until the store is reopened.
    case unavailable
    case invalidArgument(String)
    case tooLarge(String)
    case decode

    public var description: String {
        switch self {
        case .open(_, let message): return "store open failed: \(message)"
        case .sqlite(_, let message): return "store write failed: \(message)"
        case .closed: return "store closed"
        case .unavailable: return "store unavailable after a failed write"
        case .invalidArgument(let name): return "store rejected \(name)"
        case .tooLarge(let name): return "store rejected \(name): too large"
        case .decode: return "store row could not be decoded"
        }
    }
}

/// One stored message, with every received part joined in part order. A split
/// message whose parts are not all here is `complete == false` and shows what it has.
public struct StoredMessage: Sendable, Equatable {
    public let thread: ThreadId
    public let id: String
    /// Cursor of the message's first received part; the row's position in the thread.
    public let cursor: Int64
    public let role: MessageRole
    public let text: String
    public let at: String
    public let key: String?
    public let attachments: [AttachmentInfo]?
    public let steps: [ActivityStep]?
    public let omitted: Int?
    /// Every one of the message's parts arrived.
    public let complete: Bool
    /// `n` on the wire (1 for an unsplit message) and how many parts are stored.
    public let partCount: Int
    public let receivedParts: Int
}

/// A stored reaction: the latest event per (message, owner).
public struct StoredReaction: Sendable, Equatable {
    public let thread: ThreadId
    public let messageId: String
    /// `nil` when the reaction was cleared.
    public let emoji: String?
    public let cursor: Int64
}

/// Durable settlement of one echoed owner send (`settled` event), projected so
/// failure and answer state survive outbox cleanup, relaunch and cross-device replay.
public struct StoredSettlement: Sendable, Equatable {
    public let thread: ThreadId
    public let key: String
    public let cursor: Int64
    public let outcome: SettledOutcome
    public let failureReason: ModelFailureReason?
    /// True once this failed send has been replaced by a retry, so its failure card
    /// clears instead of staying stuck or stacking with later attempts.
    public let superseded: Bool
}

/// A queued or delivered owner send. The key is the gateway's idempotency key and never
/// changes for one send, across relaunch and reconnect.
public struct StoredSend: Sendable, Equatable {
    public enum State: String, Sendable, CaseIterable {
        /// In the store, not yet written to a socket.
        case queued
        /// Written to a socket, no reply yet.
        case sent
        /// `send` replied ok, or the owner echo with this key arrived.
        case admitted
        /// The turn ended.
        case answered
        case failed
        case aborted

        public var isTerminal: Bool {
            self == .answered || self == .failed || self == .aborted
        }
    }

    public let key: String
    public let thread: ThreadId
    public let text: String
    public let state: State
    /// Milliseconds since the epoch, from the caller's clock.
    public let createdAt: Int64
    /// Upload ids in send order, fixed once for this key.
    public let attachments: [String]?
    /// Why a `failed` turn's model request failed, when the gateway said.
    public let failureReason: ModelFailureReason?
}

/// One successful `commit`. Cursors are returned so a transport can ack exactly what
/// was stored and nothing else.
public struct CommitOutcome: Sendable, Equatable {
    /// The store's resume cursor after this commit: the highest stored cursor.
    public let checkpoint: Int64
    /// Cursors stored by this commit.
    public let stored: [Int64]
    /// Cursors already present (a replayed batch), in arrival order.
    public let duplicates: [Int64]
    /// Outbox rows this commit moved (owner echo admitted, or a turn settled).
    public let outboxUpdates: [StoredSend]
}

/// Bounded local retention. Only rows at or below the checkpoint are ever dropped, and a
/// split message's parts are kept or dropped together. A thread's newest log row and any
/// incomplete split stay, so the next replay can still complete them.
public struct StoreRetention: Sendable, Equatable {
    /// Log rows kept across all threads (the oldest at or below the checkpoint go first).
    public var totalEvents: Int
    /// Messages kept per thread, newest by first part cursor.
    public var messagesPerThread: Int

    public init(totalEvents: Int = 10_000, messagesPerThread: Int = 2_000) {
        self.totalEvents = totalEvents
        self.messagesPerThread = messagesPerThread
    }

    public static let `default` = StoreRetention()
}

public struct PruneOutcome: Sendable, Equatable {
    public let events: Int
    public let messages: Int
}

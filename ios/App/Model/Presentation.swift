import Foundation
import PedellusCore

// Simple, concrete presentation structs for the visual shell. They carry no
// transport or request state: `Transcript` maps the device's durable store onto
// them, and the demo fills them from static sample content.

struct CompanionThread: Identifiable, Equatable, Sendable {
    let id: String
    var title: String
    var isMain: Bool
    var lastActivity: Date
    var items: [ConversationItem]
    var draft: String

    // Live thread details. Every one is defaulted so the demo keeps its existing
    // memberwise calls and never implies gateway metadata it does not have.

    var isArchived: Bool = false
    var archiveReason: PedellusCore.ThreadInfo.ArchivedReason? = nil
    var badge: PedellusCore.ThreadBadge? = nil
    var origin: PedellusCore.ThreadOrigin? = nil
    /// The newest durable cursor that adds content to this thread. Settled,
    /// reaction and read events never do, because they change a row's state or
    /// the owner's own read position rather than the conversation.
    var latestCursor: Int64 = 0
    /// This device's own view mark for the thread, `0` when never viewed here.
    var viewMark: Int64 = 0
    /// The owner's shared read cursor, raised by another device's `read` event.
    var sharedRead: Int64 = 0

    /// Unread until the newest content is covered by what the owner has already
    /// seen, on this device or on another one.
    var isUnread: Bool { latestCursor > max(viewMark, sharedRead) }
}

enum ConversationItem: Identifiable, Equatable, Sendable {
    case message(CompanionMessage)
    case notice(ConversationNotice)
    case divider(ContextDivider)
    /// A durable owner question exactly as the gateway said it, so the card can
    /// show every real state (`open`, `answered`, `expired`, `cancelled`,
    /// `unknown`), the option the owner chose and the answer window it expires in.
    case liveQuestion(PedellusCore.QuestionEvent)
    /// The demo's sample question: fixed text, no gateway event behind it.
    case question(OwnerQuestion)

    var id: String {
        switch self {
        case .message(let message): message.id
        case .notice(let notice): notice.id
        case .divider(let divider): divider.id
        case .liveQuestion(let question): "q:\(question.id)"
        case .question(let question): question.id
        }
    }
}

struct CompanionMessage: Identifiable, Equatable, Sendable {
    enum Role: Equatable, Sendable {
        case assistant
        case owner
    }

    /// What the device's durable store knows about this row beyond its text.
    ///
    /// Nil for a row the shell itself made (a demo row, or a queued send with no
    /// gateway echo yet), so nothing durable is ever implied by a local row.
    struct Durable: Equatable, Sendable {
        /// The row's position in the thread's durable log; items are ordered by it.
        let cursor: Int64
        /// Every part of a split message arrived. A false one shows what is here
        /// and stays open for the remaining parts.
        let complete: Bool
        let partCount: Int
        let receivedParts: Int
        /// The turn's bounded tool steps, on assistant messages only.
        let steps: [PedellusCore.ActivityStep]
        /// How many earlier steps the gateway summarised away; nil when none.
        let omittedSteps: Int?
    }

    let id: String
    let role: Role
    let text: String
    let sentAt: Date
    var delivery: Delivery?
    /// The demo's sample attachments (metadata only, never uploadable).
    var attachments: [AttachmentInfo]
    /// The gateway's own attachment records for this message, in send order.
    var files: [PedellusCore.AttachmentInfo]
    /// The `send.key` this message is, or answers: the idempotency key an owner
    /// send keeps across relaunch, and what a retry or discard names.
    var sendKey: String?
    var durable: Durable?
    /// Why the turn's model request failed, when the gateway said. Set on an
    /// owner message whose turn failed after it reached the gateway.
    var failureReason: PedellusCore.ModelFailureReason?
    /// The owner's reaction on this message, as the durable event last said. Nil
    /// when there is none, including after a clear.
    var reaction: String?

    init(
        id: String,
        role: Role,
        text: String,
        sentAt: Date,
        delivery: Delivery? = nil,
        attachments: [AttachmentInfo] = [],
        files: [PedellusCore.AttachmentInfo] = [],
        sendKey: String? = nil,
        durable: Durable? = nil,
        failureReason: PedellusCore.ModelFailureReason? = nil,
        reaction: String? = nil
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.sentAt = sentAt
        self.delivery = delivery
        self.attachments = attachments
        self.files = files
        self.sendKey = sendKey
        self.durable = durable
        self.failureReason = failureReason
        self.reaction = reaction
    }
}

/// Precise owner-facing captions. The demo never claims a gateway receipt:
/// static sample rows say `Sample`, local sends say `Local demo · not sent`,
/// and `Transcript` uses the states below for real sends. A failed row with a
/// `CompanionMessage.durable` record is the owner's own send echoed by the
/// gateway, so its failure means the turn got no answer; a failed row without
/// one never left the device.
enum Delivery: Equatable, Sendable {
    case sample
    case localDemo
    case queuedOnDevice
    case sending
    case receivedByGateway
    case answered
    case failed
    case aborted

    var label: String {
        switch self {
        case .sample: "Sample"
        case .localDemo: "Local demo · not sent"
        case .queuedOnDevice: "Queued on this device"
        case .sending: "Waiting for confirmation"
        case .receivedByGateway: "Received by gateway"
        case .answered: "Answered"
        case .failed: "Failed"
        case .aborted: "Aborted"
        }
    }

    var symbolName: String {
        switch self {
        case .sample: "clock"
        case .localDemo: "iphone"
        case .queuedOnDevice: "clock"
        case .sending: "arrow.up.circle"
        case .receivedByGateway: "checkmark"
        case .answered: "checkmark.circle"
        case .failed: "exclamationmark.circle"
        case .aborted: "xmark.circle"
        }
    }

    var isFailure: Bool {
        self == .failed || self == .aborted
    }
}

struct AttachmentInfo: Identifiable, Equatable, Sendable {
    enum Kind: String, Equatable, Sendable {
        case file
        case image
        case audio

        var symbolName: String {
            switch self {
            case .file: "doc"
            case .image: "photo"
            case .audio: "waveform"
            }
        }

        var label: String {
            switch self {
            case .file: "File"
            case .image: "Image"
            case .audio: "Audio"
            }
        }
    }

    let id: String
    let name: String
    let byteSize: Int
    let kind: Kind
    let note: String?
}

struct ConversationNotice: Identifiable, Equatable, Sendable {
    let id: String
    let text: String
}

struct ContextDivider: Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    var isQuiet: Bool = false
}

/// A gateway owner question in the shell's own demo shape.
///
/// Durable questions arrive as `ConversationItem.liveQuestion`, which keeps the
/// exact state and answer window; this type only backs static sample content.
struct OwnerQuestion: Identifiable, Equatable, Sendable {
    struct Option: Identifiable, Equatable, Sendable {
        let id: String
        let label: String
        let detail: String
    }

    enum State: Equatable, Sendable {
        case open
        case answered(String)
        case unknown
    }

    let id: String
    let prompt: String
    let options: [Option]
    let state: State
    let at: Date

    var answeredLabel: String? {
        if case .answered(let label) = state { return label }
        return nil
    }
}

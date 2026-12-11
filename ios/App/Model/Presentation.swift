import Foundation

// Simple, concrete presentation structs for the visual shell. They deliberately
// carry no wire, storage or transport types; the PedellusCore integration can
// map its own decoded values onto these without redesigning the views.

struct CompanionThread: Identifiable, Equatable, Sendable {
    let id: String
    var title: String
    var isMain: Bool
    var lastActivity: Date
    var items: [ConversationItem]
    var draft: String
}

enum ConversationItem: Identifiable, Equatable, Sendable {
    case message(CompanionMessage)
    case notice(ConversationNotice)
    case divider(ContextDivider)
    case question(OwnerQuestion)

    var id: String {
        switch self {
        case .message(let message): message.id
        case .notice(let notice): notice.id
        case .divider(let divider): divider.id
        case .question(let question): question.id
        }
    }
}

struct CompanionMessage: Identifiable, Equatable, Sendable {
    enum Role: Equatable, Sendable {
        case assistant
        case owner
    }

    let id: String
    let role: Role
    let text: String
    let sentAt: Date
    var delivery: Delivery?
    var attachments: [AttachmentInfo]

    init(
        id: String,
        role: Role,
        text: String,
        sentAt: Date,
        delivery: Delivery? = nil,
        attachments: [AttachmentInfo] = []
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.sentAt = sentAt
        self.delivery = delivery
        self.attachments = attachments
    }
}

/// Precise owner-facing captions. The demo never claims a gateway receipt:
/// static sample rows say `Sample`, local sends say `Local demo · not sent`,
/// and the live captions are defined here for the later integration.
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
        case .sending: "Sending…"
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

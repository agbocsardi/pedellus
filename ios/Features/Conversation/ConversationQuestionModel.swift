import Foundation

/// One option of an owner question (`a`–`d` on the wire, as a plain string here).
public struct ConversationQuestionOption: Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String
    /// The gateway's optional one-line explanation under the label.
    public let description: String?

    public init(id: String, label: String, description: String? = nil) {
        self.id = id
        self.label = label
        self.description = description
    }
}

/// The gateway's durable state for one question (protocol v2, "Owner questions").
public enum ConversationQuestionState: Sendable, Hashable {
    case open
    /// `optionID` is nil when the owner answered by typing instead of tapping an option.
    case answered(optionID: String?)
    case expired
    case cancelled
    /// The gateway could not tell whether the answer arrived.
    case unknown

    public var isOpen: Bool { self == .open }
}

/// One owner question as supplied by the app's durable projection.
///
/// This is a presentation model: it holds exactly what the card draws and no
/// request state. The only way the question's own state becomes `answered` is a
/// newer `question` event supplied by the app; tapping an option never does.
public struct ConversationQuestion: Sendable, Hashable, Identifiable {
    public let id: String
    public let prompt: String
    public let options: [ConversationQuestionOption]
    /// Nil when the gateway's `expiresAt` was unreadable, so no clock is shown.
    public let expiresAt: Date?
    public let state: ConversationQuestionState

    public init(
        id: String,
        prompt: String,
        options: [ConversationQuestionOption],
        expiresAt: Date?,
        state: ConversationQuestionState
    ) {
        self.id = id
        self.prompt = prompt
        self.options = options
        self.expiresAt = expiresAt
        self.state = state
    }

    /// The label for one option id, or nil when a typed answer supplied no option.
    public func optionLabel(for id: String) -> String? {
        options.first { $0.id == id }?.label
    }

    /// What a non-open card says; nil while the question is still open.
    public var final: ConversationQuestionFinal? {
        switch state {
        case .open: return nil
        case .answered(let optionID):
            return .answered(label: optionID.flatMap(optionLabel(for:)))
        case .expired: return .expired
        case .cancelled: return .cancelled
        case .unknown: return .unknown
        }
    }
}

/// The read-only outcome of a question the gateway has closed.
public enum ConversationQuestionFinal: Sendable, Hashable {
    /// `label` is nil when the owner answered by typing.
    case answered(label: String?)
    case expired
    case cancelled
    case unknown
}

/// The card's answer-window clock; the gateway enforces the real deadline.
public enum ConversationQuestionExpiry {
    /// An empty or unreadable `expiresAt` shows no clock at all.
    public static func label(expiresAt: Date?, now: Date) -> String? {
        guard let expiresAt else { return nil }
        let left = expiresAt.timeIntervalSince(now)
        if left <= 0 { return "Expired" }
        let minutes = Int((left / 60).rounded(.up))
        return minutes <= 1 ? "expires in under a minute" : "expires in \(minutes) min"
    }
}

/// What one `answer` request came back as.
///
/// The distinction matters: only `.accepted` keeps the card disabled, and only
/// the gateway's next `question` event may show the question as answered.
public enum ConversationAnswerReceipt: Sendable, Hashable {
    /// `accepted: true`. The card stays disabled until the durable event lands.
    case accepted
    /// `accepted: false`: already answered, expired, cancelled, unknown or foreign.
    /// The gateway sends a fixed `notice` explaining it; the card is released now.
    case refused
    /// No reply, a transport failure or an unreadable reply. Nothing is claimed.
    case unknown
}

/// One answer request's ephemeral state for one card.
///
/// Nothing here is durable. `beginAnswer()` refuses a second tap while one is in
/// flight, and no receipt ever moves the card to answered: the card draws its
/// final state only from `ConversationQuestion.state`.
public struct ConversationQuestionAnswerFlow: Sendable, Hashable {
    public enum Phase: Sendable, Hashable {
        case idle
        /// The `answer` request is in flight.
        case sending
        /// The gateway accepted it; the durable `question` event has not arrived.
        case awaitingDurableState
    }

    public enum Failure: Sendable, Hashable {
        /// `accepted: false`; the gateway's own notice says why.
        case refused
        /// No reply or a failed request; nothing is known about the answer.
        case unknown
    }

    public private(set) var phase: Phase
    public private(set) var failure: Failure?

    public init() {
        self.phase = .idle
        self.failure = nil
    }

    /// Starts one answer request. Returns false when a request is already in
    /// flight or the gateway already accepted one, so a tap can never send twice.
    @discardableResult
    public mutating func beginAnswer() -> Bool {
        guard phase == .idle else { return false }
        failure = nil
        phase = .sending
        return true
    }

    /// Applies one reply. Only `.accepted` keeps the card disabled.
    public mutating func finishAnswer(_ receipt: ConversationAnswerReceipt) {
        switch receipt {
        case .accepted:
            phase = .awaitingDurableState
            failure = nil
        case .refused:
            phase = .idle
            failure = .refused
        case .unknown:
            phase = .idle
            failure = .unknown
        }
    }

    /// Options and the retry path are offered only when nothing is in flight.
    public var optionsAreDisabled: Bool { phase != .idle }
}

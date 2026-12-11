import Foundation

// Typed v2 wire shapes (pwa/protocol/v2.ts). Every model holds only the fields the
// protocol defines, so decoding an untrusted frame never carries an unknown field
// into storage or the UI.

public typealias ThreadId = String

public struct ThreadOrigin: Sendable, Equatable {
    public let thread: ThreadId
    public let messageId: String

    public init(thread: ThreadId, messageId: String) {
        self.thread = thread
        self.messageId = messageId
    }
}

public struct ThreadBadge: Sendable, Equatable {
    public let emoji: String
    public let verb: String

    public init(emoji: String, verb: String) {
        self.emoji = emoji
        self.verb = verb
    }
}

public struct ThreadInfo: Sendable, Equatable, Identifiable {
    public enum ArchivedReason: String, Sendable, CaseIterable {
        case manual, idle
    }

    public let id: ThreadId
    public let title: String
    public let archived: Bool
    public let archivedReason: ArchivedReason?
    public let badge: ThreadBadge?
    public let origin: ThreadOrigin?
    public let createdAt: String
    public let lastAt: String

    public init(
        id: ThreadId, title: String, archived: Bool, archivedReason: ArchivedReason? = nil,
        badge: ThreadBadge? = nil, origin: ThreadOrigin? = nil, createdAt: String, lastAt: String
    ) {
        self.id = id
        self.title = title
        self.archived = archived
        self.archivedReason = archivedReason
        self.badge = badge
        self.origin = origin
        self.createdAt = createdAt
        self.lastAt = lastAt
    }
}

extension ThreadInfo {
    /// The thread that always exists, used before the gateway has said anything about it.
    public static let main = ThreadInfo(
        id: Wire.mainThread, title: "Main", archived: false, createdAt: "", lastAt: ""
    )
}

public struct PixelSize: Sendable, Equatable {
    public let width: Int
    public let height: Int

    public init(width: Int, height: Int) {
        self.width = width
        self.height = height
    }
}

public struct AttachmentInfo: Sendable, Equatable, Identifiable {
    public enum Kind: String, Sendable, CaseIterable {
        case image, audio, file, artifact
    }

    public let id: String
    public let name: String
    public let type: String
    public let size: Int
    public let kind: Kind
    /// Images only: the pixel size of the display preview.
    public let preview: PixelSize?

    public init(id: String, name: String, type: String, size: Int, kind: Kind, preview: PixelSize? = nil) {
        self.id = id
        self.name = name
        self.type = type
        self.size = size
        self.kind = kind
        self.preview = preview
    }
}

public struct ActivityStep: Sendable, Equatable {
    public enum State: String, Sendable, CaseIterable {
        case running, done, failed
    }

    public let id: String
    public let tool: String
    public let state: State
    public let startedAt: String
    public let endedAt: String?

    public init(id: String, tool: String, state: State, startedAt: String, endedAt: String? = nil) {
        self.id = id
        self.tool = tool
        self.state = state
        self.startedAt = startedAt
        self.endedAt = endedAt
    }
}

public enum MessageRole: String, Sendable, CaseIterable {
    case user, assistant, notice
}

public struct MessagePart: Sendable, Equatable {
    /// Part index, from 0.
    public let index: Int
    /// Total parts. At most `Wire.Limit.maxMessageParts`.
    public let count: Int

    public init(index: Int, count: Int) {
        self.index = index
        self.count = count
    }
}

// -- Durable events (all seven kinds) -------------------------------------------------------

public struct MessageEvent: Sendable, Equatable {
    public let cursor: Int64
    public let thread: ThreadId
    public let id: String
    public let role: MessageRole
    public let text: String
    public let at: String
    /// The `send.key` this message is, or answers.
    public let key: String?
    public let attachments: [AttachmentInfo]?
    /// Assistant only: the turn's tool steps (first part only when split).
    public let steps: [ActivityStep]?
    public let omitted: Int?
    /// Present only on a split message.
    public let part: MessagePart?

    public init(
        cursor: Int64, thread: ThreadId, id: String, role: MessageRole, text: String, at: String,
        key: String? = nil, attachments: [AttachmentInfo]? = nil, steps: [ActivityStep]? = nil,
        omitted: Int? = nil, part: MessagePart? = nil
    ) {
        self.cursor = cursor
        self.thread = thread
        self.id = id
        self.role = role
        self.text = text
        self.at = at
        self.key = key
        self.attachments = attachments
        self.steps = steps
        self.omitted = omitted
        self.part = part
    }
}

public enum SettledOutcome: String, Sendable, CaseIterable {
    case answered, failed, aborted
}

/// Why a `failed` turn's model request failed; absent for any other failure.
public enum ModelFailureReason: String, Sendable, CaseIterable {
    case quota, auth, rateLimit = "rate_limit", model
}

public struct SettledEvent: Sendable, Equatable {
    public let cursor: Int64
    public let thread: ThreadId
    public let key: String
    public let outcome: SettledOutcome
    public let reason: ModelFailureReason?

    public init(
        cursor: Int64, thread: ThreadId, key: String, outcome: SettledOutcome,
        reason: ModelFailureReason? = nil
    ) {
        self.cursor = cursor
        self.thread = thread
        self.key = key
        self.outcome = outcome
        self.reason = reason
    }
}

public struct DividerEvent: Sendable, Equatable {
    public enum Reason: String, Sendable, CaseIterable {
        case new, idle
    }

    public let cursor: Int64
    public let thread: ThreadId
    public let at: String
    public let reason: Reason

    public init(cursor: Int64, thread: ThreadId, at: String, reason: Reason) {
        self.cursor = cursor
        self.thread = thread
        self.at = at
        self.reason = reason
    }
}

public struct ThreadEvent: Sendable, Equatable {
    public let cursor: Int64
    public let thread: ThreadInfo

    public init(cursor: Int64, thread: ThreadInfo) {
        self.cursor = cursor
        self.thread = thread
    }
}

public enum QuestionOptionId: String, Sendable, CaseIterable {
    case a, b, c, d
}

public struct QuestionOption: Sendable, Equatable, Identifiable {
    public let id: QuestionOptionId
    public let label: String
    public let description: String?

    public init(id: QuestionOptionId, label: String, description: String? = nil) {
        self.id = id
        self.label = label
        self.description = description
    }
}

public struct QuestionEvent: Sendable, Equatable {
    public enum State: String, Sendable, CaseIterable {
        case open, answered, expired, cancelled, unknown
    }

    public let cursor: Int64
    public let thread: ThreadId
    public let id: String
    public let prompt: String
    public let options: [QuestionOption]
    public let expiresAt: String
    public let state: State
    public let answer: QuestionOptionId?

    public init(
        cursor: Int64, thread: ThreadId, id: String, prompt: String, options: [QuestionOption],
        expiresAt: String, state: State, answer: QuestionOptionId? = nil
    ) {
        self.cursor = cursor
        self.thread = thread
        self.id = id
        self.prompt = prompt
        self.options = options
        self.expiresAt = expiresAt
        self.state = state
        self.answer = answer
    }
}

public struct ReactionEvent: Sendable, Equatable {
    public let cursor: Int64
    public let thread: ThreadId
    public let message: String
    /// Always `owner` on the wire; kept explicit so the model matches the event.
    public let by: String
    /// `nil` when the reaction was cleared.
    public let emoji: String?

    public init(cursor: Int64, thread: ThreadId, message: String, emoji: String?) {
        self.cursor = cursor
        self.thread = thread
        self.message = message
        self.by = "owner"
        self.emoji = emoji
    }
}

public struct ReadEvent: Sendable, Equatable {
    public let cursor: Int64
    public let thread: ThreadId
    public let upTo: Int64

    public init(cursor: Int64, thread: ThreadId, upTo: Int64) {
        self.cursor = cursor
        self.thread = thread
        self.upTo = upTo
    }
}

public enum DurableEvent: Sendable, Equatable {
    case message(MessageEvent)
    case settled(SettledEvent)
    case divider(DividerEvent)
    case thread(ThreadEvent)
    case question(QuestionEvent)
    case reaction(ReactionEvent)
    case read(ReadEvent)

    public var cursor: Int64 {
        switch self {
        case .message(let event): return event.cursor
        case .settled(let event): return event.cursor
        case .divider(let event): return event.cursor
        case .thread(let event): return event.cursor
        case .question(let event): return event.cursor
        case .reaction(let event): return event.cursor
        case .read(let event): return event.cursor
        }
    }

    /// The thread this event changes; a `thread` event names its own id.
    public var thread: ThreadId {
        switch self {
        case .message(let event): return event.thread
        case .settled(let event): return event.thread
        case .divider(let event): return event.thread
        case .thread(let event): return event.thread.id
        case .question(let event): return event.thread
        case .reaction(let event): return event.thread
        case .read(let event): return event.thread
        }
    }

    /// The wire event name.
    public var kind: String {
        switch self {
        case .message: return "message"
        case .settled: return "settled"
        case .divider: return "divider"
        case .thread: return "thread"
        case .question: return "question"
        case .reaction: return "reaction"
        case .read: return "read"
        }
    }

    /// The outbox key this event settles, when it settles one.
    public var settledKey: String? {
        if case .settled(let event) = self { return event.key }
        return nil
    }

    /// The owner echo of a queued send, when this event is one.
    public var userEcho: (key: String, thread: ThreadId)? {
        guard case .message(let event) = self, event.role == .user, let key = event.key else { return nil }
        return (key, event.thread)
    }
}

// -- Non-durable events (memory only) -------------------------------------------------------

public struct PreviewEvent: Sendable, Equatable {
    public let thread: ThreadId
    public let key: String
    public let text: String

    public init(thread: ThreadId, key: String, text: String) {
        self.thread = thread
        self.key = key
        self.text = text
    }
}

public struct StatusEvent: Sendable, Equatable {
    public enum State: String, Sendable, CaseIterable {
        case idle, queued, thinking, tool, error
    }

    public let thread: ThreadId
    public let state: State
    public let label: String?

    public init(thread: ThreadId, state: State, label: String? = nil) {
        self.thread = thread
        self.state = state
        self.label = label
    }
}

public struct ActivityEvent: Sendable, Equatable {
    public let thread: ThreadId
    public let key: String
    public let steps: [ActivityStep]
    public let omitted: Int?

    public init(thread: ThreadId, key: String, steps: [ActivityStep], omitted: Int? = nil) {
        self.thread = thread
        self.key = key
        self.steps = steps
        self.omitted = omitted
    }
}

public struct ModelEvent: Sendable, Equatable {
    public let thread: ThreadId
    /// The thread's current preset name, or `nil` when it uses a model outside the presets.
    public let preset: String?
    /// Present only on the push that confirms this device's own `model` control.
    public let request: String?

    public init(thread: ThreadId, preset: String?, request: String? = nil) {
        self.thread = thread
        self.preset = preset
        self.request = request
    }
}

public struct LoginEvent: Sendable, Equatable {
    public let thread: ThreadId
    public let server: String
    public let url: String
    public let expiresAt: String

    public init(thread: ThreadId, server: String, url: String, expiresAt: String) {
        self.thread = thread
        self.server = server
        self.url = url
        self.expiresAt = expiresAt
    }

    /// The only URLs a login card may open: an `https:` page, or a loopback `http:` one.
    public var isOpenable: Bool {
        guard let parsed = URL(string: url) else { return false }
        if parsed.scheme?.lowercased() == "https" { return true }
        guard parsed.scheme?.lowercased() == "http" else { return false }
        return parsed.host == "localhost" || parsed.host == "127.0.0.1"
    }
}

public enum EphemeralEvent: Sendable, Equatable {
    case preview(PreviewEvent)
    case status(StatusEvent)
    case activity(ActivityEvent)
    case model(ModelEvent)
    case login(LoginEvent)

    public var thread: ThreadId {
        switch self {
        case .preview(let event): return event.thread
        case .status(let event): return event.thread
        case .activity(let event): return event.thread
        case .model(let event): return event.thread
        case .login(let event): return event.thread
        }
    }

    public var kind: String {
        switch self {
        case .preview: return "preview"
        case .status: return "status"
        case .activity: return "activity"
        case .model: return "model"
        case .login: return "login"
        }
    }
}

// -- Replies --------------------------------------------------------------------------------

public struct CommandInfo: Sendable, Equatable {
    public let name: String
    public let args: String?
    public let summary: String
    public let usage: String

    public init(name: String, args: String? = nil, summary: String, usage: String) {
        self.name = name
        self.args = args
        self.summary = summary
        self.usage = usage
    }
}

public struct PresetInfo: Sendable, Equatable {
    public let name: String
    public let label: String?
    public let model: String
    public let thinking: String?

    public init(name: String, label: String? = nil, model: String, thinking: String? = nil) {
        self.name = name
        self.label = label
        self.model = model
        self.thinking = thinking
    }
}

public struct HelloResult: Sendable, Equatable {
    public let device: String?
    public let agent: String?
    /// Newest durable cursor, or `nil` when the gateway has no durable history yet.
    public let head: Int64?
    public let commands: [CommandInfo]
    public let presets: [PresetInfo]
    /// `POST /v1/upload` is available.
    public let uploads: Bool
    /// Voice calls are accepted on `GET /v1/voice`.
    public let voice: Bool
    /// With `voice`: the preset a call's own thread runs on.
    public let voicePreset: String?

    public init(
        device: String?, agent: String?, head: Int64?, commands: [CommandInfo], presets: [PresetInfo],
        uploads: Bool, voice: Bool, voicePreset: String?
    ) {
        self.device = device
        self.agent = agent
        self.head = head
        self.commands = commands
        self.presets = presets
        self.uploads = uploads
        self.voice = voice
        self.voicePreset = voicePreset
    }
}

public struct TaskInfo: Sendable, Equatable, Identifiable {
    public enum Kind: String, Sendable, CaseIterable {
        case worker, cron
    }

    public enum State: String, Sendable, CaseIterable {
        case running, queued, scheduled, done, failed, cancelled
    }

    public let id: String
    public let kind: Kind
    public let title: String
    public let state: State
    public let createdAt: String
    public let nextAt: String?
    public let lastAt: String?
    public let detail: String?

    public init(
        id: String, kind: Kind, title: String, state: State, createdAt: String,
        nextAt: String? = nil, lastAt: String? = nil, detail: String? = nil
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
}

public enum TaskCancelOutcome: String, Sendable, CaseIterable {
    case cancelled, finished, unknown
}

/// `ErrorCode` in v2.ts.
public enum WireErrorCode: String, Sendable, CaseIterable {
    case badRequest = "bad_request"
    case tooLarge = "too_large"
    case unsupported
    case notReady = "not_ready"
    case `internal`
}

public struct PushSubscriptionInfo: Sendable, Equatable {
    public let endpoint: String
    public let p256dh: String
    public let auth: String

    public init(endpoint: String, p256dh: String, auth: String) {
        self.endpoint = endpoint
        self.p256dh = p256dh
        self.auth = auth
    }
}

/// The typed `ok: true` body of one reply, keyed by the request that asked for it.
public enum ResponseBody: Sendable, Equatable {
    case none
    case hello(HelloResult)
    case send(duplicate: Bool)
    case threads([ThreadInfo])
    case threadCreated(thread: ThreadId, duplicate: Bool)
    case pushKey(String)
    case answer(accepted: Bool)
    case tasks([TaskInfo])
    case taskCancel(TaskCancelOutcome)
}

public enum ServerResponse: Sendable, Equatable {
    case ok(id: String, body: ResponseBody)
    case failed(id: String, error: WireErrorCode)

    public var id: String {
        switch self {
        case .ok(let id, _): return id
        case .failed(let id, _): return id
        }
    }
}

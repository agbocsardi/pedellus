import Foundation

/// Every request op the gateway offers (v2.md, Requests).
public enum ClientOp: String, Sendable, CaseIterable {
    case hello
    case send
    case ack
    case control
    case ping
    case threads
    case threadCreate = "thread.create"
    case threadRename = "thread.rename"
    case threadArchive = "thread.archive"
    case pushKey = "push.key"
    case pushSubscribe = "push.subscribe"
    case pushUnsubscribe = "push.unsubscribe"
    case answer
    case react
    case read
    case tasks
    case taskCancel = "task.cancel"
}

/// One outgoing request, validated against the protocol's bounds before it is encoded.
/// Every field is checked here so a transport can write bytes without re-deciding
/// what is sendable.
public enum ClientRequest: Sendable, Equatable {
    case hello(id: String, cursor: Int64?)
    case send(id: String, key: String, text: String, thread: ThreadId?, attachments: [String]?)
    case ack(id: String, cursor: Int64)
    case control(id: String, command: String, args: String?, thread: ThreadId?)
    case ping(id: String)
    case threads(id: String, query: String?)
    case threadCreate(
        id: String, key: String, title: String?, from: ThreadOrigin?, requireActiveContext: Bool
    )
    case threadRename(id: String, thread: ThreadId, title: String)
    case threadArchive(id: String, thread: ThreadId, archived: Bool)
    case pushKey(id: String)
    case pushSubscribe(id: String, subscription: PushSubscriptionInfo)
    case pushUnsubscribe(id: String)
    case answer(id: String, thread: ThreadId, question: String, option: QuestionOptionId)
    case react(id: String, thread: ThreadId?, message: String, emoji: String?)
    case read(id: String, thread: ThreadId, upTo: Int64)
    case tasks(id: String, thread: ThreadId?)
    case taskCancel(id: String, thread: ThreadId?, task: String)

    public var id: String {
        switch self {
        case .hello(let id, _), .send(let id, _, _, _, _), .ack(let id, _), .control(let id, _, _, _),
             .ping(let id), .threads(let id, _), .threadCreate(let id, _, _, _, _),
             .threadRename(let id, _, _), .threadArchive(let id, _, _), .pushKey(let id),
             .pushSubscribe(let id, _), .pushUnsubscribe(let id), .answer(let id, _, _, _),
             .react(let id, _, _, _), .read(let id, _, _), .tasks(let id, _), .taskCancel(let id, _, _):
            return id
        }
    }

    public var op: ClientOp {
        switch self {
        case .hello: return .hello
        case .send: return .send
        case .ack: return .ack
        case .control: return .control
        case .ping: return .ping
        case .threads: return .threads
        case .threadCreate: return .threadCreate
        case .threadRename: return .threadRename
        case .threadArchive: return .threadArchive
        case .pushKey: return .pushKey
        case .pushSubscribe: return .pushSubscribe
        case .pushUnsubscribe: return .pushUnsubscribe
        case .answer: return .answer
        case .react: return .react
        case .read: return .read
        case .tasks: return .tasks
        case .taskCancel: return .taskCancel
        }
    }

    /// The JSON frame bytes, or `WireError.invalidField` naming the first bad field.
    public func encoded() throws -> Data {
        var object = try wireObject()
        object["type"] = "req"
        object["id"] = try Self.requestId(id)
        object["op"] = op.rawValue
        return try JSON.encode(object)
    }

    func wireObject() throws -> [String: Any] {
        switch self {
        case .hello(_, let cursor):
            var object: [String: Any] = ["v": 2]
            if let cursor {
                guard Wire.isCursor(cursor) else { throw WireError.invalidField("cursor") }
                object["cursor"] = cursor
            } else {
                object["cursor"] = NSNull()
            }
            return object

        case .send(_, let key, let text, let thread, let attachments):
            guard text.utf16.count <= Wire.Limit.sendTextChars else { throw WireError.invalidField("text") }
            var object: [String: Any] = ["key": try Self.sendKey(key), "text": text]
            if let thread { object["thread"] = try Self.thread(thread) }
            if let attachments {
                guard !attachments.isEmpty, attachments.count <= Wire.Limit.maxAttachments else {
                    throw WireError.invalidField("attachments")
                }
                guard attachments.allSatisfy(Wire.validUploadId) else { throw WireError.invalidField("attachments") }
                object["attachments"] = attachments
            }
            // Text may be empty only when files are attached.
            guard !text.isEmpty || attachments != nil else { throw WireError.invalidField("text") }
            return object

        case .ack(_, let cursor):
            guard Wire.isCursor(cursor) else { throw WireError.invalidField("cursor") }
            return ["cursor": cursor]

        case .read(_, let thread, let upTo):
            guard Wire.validThreadId(thread) else { throw WireError.invalidField("thread") }
            guard Wire.isCursor(upTo) else { throw WireError.invalidField("upTo") }
            return ["thread": thread, "upTo": upTo]

        case .control(_, let command, let args, let thread):
            guard Wire.validCommandName(command) else { throw WireError.invalidField("command") }
            var object: [String: Any] = ["command": command]
            if let args {
                guard args.utf16.count <= Wire.Limit.controlArgsChars else { throw WireError.invalidField("args") }
                object["args"] = args
            }
            if let thread { object["thread"] = try Self.thread(thread) }
            return object

        case .ping:
            return [:]

        case .threads(_, let query):
            guard let query else { return [:] }
            guard !query.isEmpty, query.utf16.count <= Wire.Limit.threadTitleQueryChars else {
                throw WireError.invalidField("query")
            }
            return ["query": query]

        case .threadCreate(_, let key, let title, let from, let requireActiveContext):
            var object: [String: Any] = ["key": try Self.sendKey(key)]
            if let title {
                guard Wire.validThreadTitle(title) else { throw WireError.invalidField("title") }
                object["title"] = title
            }
            if let from {
                guard Wire.validThreadId(from.thread), !from.messageId.isEmpty else {
                    throw WireError.invalidField("from")
                }
                object["from"] = ["thread": from.thread, "messageId": from.messageId]
            }
            if requireActiveContext {
                guard from != nil else { throw WireError.invalidField("requireActiveContext") }
                object["requireActiveContext"] = true
            }
            return object

        case .threadRename(_, let thread, let title):
            guard Wire.validThreadId(thread), thread != Wire.mainThread else {
                throw WireError.invalidField("thread")
            }
            guard Wire.validThreadTitle(title) else { throw WireError.invalidField("title") }
            return ["thread": thread, "title": title]

        case .threadArchive(_, let thread, let archived):
            guard Wire.validThreadId(thread), thread != Wire.mainThread else {
                throw WireError.invalidField("thread")
            }
            return ["thread": thread, "archived": archived]

        case .pushKey(_), .pushUnsubscribe(_):
            return [:]

        case .pushSubscribe(_, let subscription):
            guard Wire.validPushEndpoint(subscription.endpoint) else { throw WireError.invalidField("endpoint") }
            guard !subscription.p256dh.isEmpty,
                  subscription.p256dh.utf16.count <= Wire.Limit.pushP256dhChars,
                  !subscription.auth.isEmpty,
                  subscription.auth.utf16.count <= Wire.Limit.pushAuthChars else {
                throw WireError.invalidField("keys")
            }
            return ["subscription": [
                "endpoint": subscription.endpoint,
                "keys": ["p256dh": subscription.p256dh, "auth": subscription.auth],
            ]]

        case .answer(_, let thread, let question, let option):
            guard Wire.validThreadId(thread) else { throw WireError.invalidField("thread") }
            guard Wire.validQuestionId(question) else { throw WireError.invalidField("question") }
            return ["thread": thread, "question": question, "option": option.rawValue]

        case .react(_, let thread, let message, let emoji):
            var object: [String: Any] = ["message": try Self.messageId(message)]
            if let thread { object["thread"] = try Self.thread(thread) }
            if let emoji {
                guard Wire.isReaction(emoji) else { throw WireError.invalidField("emoji") }
                object["emoji"] = emoji
            } else {
                object["emoji"] = NSNull()
            }
            return object

        case .tasks(_, let thread), .taskCancel(_, let thread, _):
            var object: [String: Any] = [:]
            if let thread { object["thread"] = try Self.thread(thread) }
            if case .taskCancel(_, _, let task) = self {
                guard Wire.validTaskId(task) else { throw WireError.invalidField("task") }
                object["task"] = task
            }
            return object
        }
    }

    // -- Field checks ----------------------------------------------------------------------

    static func requestId(_ value: String) throws -> String {
        guard Wire.validId(value) else { throw WireError.invalidField("id") }
        return value
    }

    static func sendKey(_ value: String) throws -> String {
        guard Wire.validId(value) else { throw WireError.invalidField("key") }
        return value
    }

    static func thread(_ value: ThreadId) throws -> ThreadId {
        guard Wire.validThreadId(value) else { throw WireError.invalidField("thread") }
        return value
    }

    static func messageId(_ value: String) throws -> String {
        guard !value.isEmpty, value.utf16.count <= 200 else { throw WireError.invalidField("message") }
        return value
    }
}

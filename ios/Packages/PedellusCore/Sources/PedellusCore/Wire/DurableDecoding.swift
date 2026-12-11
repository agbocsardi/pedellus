import Foundation

// Safe decoding of each durable event kind, mirroring `parseDurableEvent` in v2.ts.
// A malformed required field refuses the event; a malformed optional field is dropped.
// The result holds only fields the protocol defines, so it is safe to persist.

enum Field {
    static func text(_ value: Any?) -> String? { value as? String }
    /// A non-empty string.
    static func id(_ value: Any?) -> String? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        return text
    }
    static func int(_ value: Any?) -> Int? {
        guard let number = JSON.integer(value) else { return nil }
        let value = Int(number)
        return Int64(value) == number ? value : nil
    }
    static func bool(_ value: Any?) -> Bool? { JSON.bool(value) }
    static func object(_ value: Any?) -> [String: Any]? { JSON.object(value) }
    static func array(_ value: Any?) -> [Any]? { JSON.array(value) }
    static func cursor(_ value: Any?) -> Int64? {
        guard let number = JSON.integer(value), Wire.isCursor(number) else { return nil }
        return number
    }
}

extension ThreadInfo {
    /// One well-formed `ThreadInfo`, or `nil`.
    public static func parse(_ raw: Any?) -> ThreadInfo? {
        guard let fields = Field.object(raw),
              let id = fields.string("id"), Wire.validThreadId(id),
              let title = fields.string("title"),
              let archived = fields.bool("archived"),
              let createdAt = fields.string("createdAt"),
              let lastAt = fields.string("lastAt") else { return nil }

        var archivedReason: ArchivedReason?
        if fields.has("archivedReason") {
            guard let raw = fields.string("archivedReason"), let parsed = ArchivedReason(rawValue: raw) else {
                return nil
            }
            archivedReason = parsed
        }

        var badge: ThreadBadge?
        if fields.has("badge") {
            // Display metadata for a side thread only: `main` never carries one.
            guard id != Wire.mainThread, let parsed = ThreadBadge.parse(fields["badge"]) else { return nil }
            badge = parsed
        }

        var origin: ThreadOrigin?
        if fields.has("origin") {
            guard let object = Field.object(fields["origin"]),
                  let thread = object.string("thread"), Wire.validThreadId(thread),
                  let messageId = Field.id(object["messageId"]) else { return nil }
            origin = ThreadOrigin(thread: thread, messageId: messageId)
        }

        return ThreadInfo(
            id: id, title: title, archived: archived, archivedReason: archivedReason,
            badge: badge, origin: origin, createdAt: createdAt, lastAt: lastAt
        )
    }
}

extension ThreadBadge {
    static func parse(_ raw: Any?) -> ThreadBadge? {
        guard let fields = Field.object(raw) else { return nil }
        return parse(emoji: fields["emoji"], verb: fields["verb"])
    }

    /// Exactly an emoji and a verb within their bounds.
    public static func parse(emoji: Any?, verb: Any?) -> ThreadBadge? {
        guard let emoji = badgeText(emoji, max: Wire.Limit.threadBadgeEmojiChars),
              let verb = badgeText(verb, max: Wire.Limit.threadBadgeVerbChars) else { return nil }
        return ThreadBadge(emoji: emoji, verb: verb)
    }

    private static func badgeText(_ value: Any?, max: Int) -> String? {
        guard let text = value as? String else { return nil }
        let scalars = text.unicodeScalars
        guard (1...max).contains(scalars.count) else { return nil }
        guard !scalars.contains(where: { Wire.isCategoryC($0) || Wire.isLineOrParagraphSeparator($0) }) else {
            return nil
        }
        guard text.contains(where: { !$0.isWhitespace }) else { return nil }
        return text
    }
}

extension AttachmentInfo {
    /// Well-formed attachments, at most `maxAttachments`, or `nil` for none.
    public static func parseList(_ raw: Any?) -> [AttachmentInfo]? {
        guard let items = Field.array(raw) else { return nil }
        let parsed: [AttachmentInfo] = items.prefix(Wire.Limit.maxAttachments).compactMap { item in
            guard let fields = Field.object(item),
                  let id = fields.string("id"), Wire.validUploadId(id),
                  let name = fields.string("name"),
                  let type = fields.string("type"),
                  let size = Field.int(fields["size"]), size >= 0,
                  let kindText = fields.string("kind"), let kind = Kind(rawValue: kindText) else { return nil }
            var preview: PixelSize?
            if let rawPreview = Field.object(fields["preview"]),
               let width = Field.int(rawPreview["width"]), let height = Field.int(rawPreview["height"]),
               (1...100_000).contains(width), (1...100_000).contains(height) {
                preview = PixelSize(width: width, height: height)
            }
            return AttachmentInfo(id: id, name: name, type: type, size: size, kind: kind, preview: preview)
        }
        return parsed.isEmpty ? nil : parsed
    }
}

extension ActivityStep {
    private static func timestamp(_ value: String?) -> String? {
        guard let value else { return nil }
        for fractional in [false, true] {
            if (try? Date.ISO8601FormatStyle(includingFractionalSeconds: fractional).parse(value)) != nil {
                return value
            }
        }
        return nil
    }

    /// Well-formed steps, bounded; anything malformed is dropped.
    public static func parseList(_ raw: Any?) -> [ActivityStep] {
        guard let items = Field.array(raw) else { return [] }
        return items.prefix(Wire.Limit.maxActivitySteps).compactMap { item in
            guard let fields = Field.object(item),
                  let id = Field.id(fields["id"]),
                  let tool = Field.id(fields["tool"]),
                  let stateText = fields.string("state"), let state = State(rawValue: stateText),
                  let startedAt = timestamp(fields.string("startedAt")) else { return nil }
            return ActivityStep(
                id: Wire.truncate(id, utf16: Wire.Limit.activityStepIdChars),
                tool: Wire.truncate(tool, utf16: Wire.Limit.activityToolChars),
                state: state,
                startedAt: startedAt,
                endedAt: timestamp(fields.string("endedAt"))
            )
        }
    }
}

extension MessagePart {
    /// `part` must be present and valid when the event carries one; `nil` when absent.
    static func parse(_ raw: Any?, present: Bool) -> MessagePart?? {
        guard present else { return .some(nil) }
        guard let fields = Field.object(raw),
              let index = Field.int(fields["i"]), let count = Field.int(fields["n"]),
              index >= 0, index < count, count <= Wire.Limit.maxMessageParts else { return nil }
        return .some(MessagePart(index: index, count: count))
    }
}

extension DurableEvent {
    /// One durable event, or `nil` when a required field is missing or malformed.
    public static func parse(_ raw: [String: Any]) -> DurableEvent? {
        guard raw.string("type") == "event" else { return nil }
        guard let cursor = Field.cursor(raw["cursor"]) else { return nil }

        if raw.string("event") == "thread" {
            guard let thread = ThreadInfo.parse(raw["thread"]) else { return nil }
            return .thread(ThreadEvent(cursor: cursor, thread: thread))
        }

        guard let threadId = raw.string("thread"), Wire.validThreadId(threadId) else { return nil }

        switch raw.string("event") {
        case "message":
            guard let id = Field.id(raw["id"]),
                  let roleText = raw.string("role"), let role = MessageRole(rawValue: roleText),
                  let text = raw.string("text"),
                  let at = raw.string("at") else { return nil }
            guard let part = MessagePart.parse(raw["part"], present: raw.has("part")) else { return nil }
            let attachments = AttachmentInfo.parseList(raw["attachments"])
            let steps = role == .assistant ? ActivityStep.parseList(raw["steps"]) : []
            let omitted = Field.int(raw["omitted"]).flatMap { $0 > 0 ? $0 : nil }
            return .message(MessageEvent(
                cursor: cursor, thread: threadId, id: id, role: role, text: text, at: at,
                key: raw.string("key"),
                attachments: attachments,
                steps: steps.isEmpty ? nil : steps,
                omitted: steps.isEmpty ? nil : omitted,
                part: part
            ))

        case "settled":
            guard let key = raw.string("key"),
                  let outcomeText = raw.string("outcome"), let outcome = SettledOutcome(rawValue: outcomeText)
            else { return nil }
            let reason: ModelFailureReason? = outcome == .failed
                ? raw.string("reason").flatMap(ModelFailureReason.init(rawValue:)) : nil
            return .settled(SettledEvent(cursor: cursor, thread: threadId, key: key, outcome: outcome, reason: reason))

        case "divider":
            guard let at = raw.string("at"),
                  let reasonText = raw.string("reason"), let reason = DividerEvent.Reason(rawValue: reasonText)
            else { return nil }
            return .divider(DividerEvent(cursor: cursor, thread: threadId, at: at, reason: reason))

        case "reaction":
            guard let message = Field.id(raw["message"]), raw.string("by") == "owner" else { return nil }
            let emoji: String?
            if raw["emoji"] is NSNull {
                emoji = nil
            } else if let text = raw.string("emoji"), Wire.isReaction(text) {
                emoji = text
            } else {
                return nil
            }
            return .reaction(ReactionEvent(cursor: cursor, thread: threadId, message: message, emoji: emoji))

        case "read":
            guard let upTo = Field.cursor(raw["upTo"]), upTo < cursor else { return nil }
            return .read(ReadEvent(cursor: cursor, thread: threadId, upTo: upTo))

        case "question":
            guard let id = raw.string("id"), Wire.validQuestionId(id),
                  let prompt = raw.string("prompt"),
                  let expiresAt = raw.string("expiresAt"),
                  let stateText = raw.string("state"), let state = QuestionEvent.State(rawValue: stateText),
                  let rawOptions = Field.array(raw["options"]), !rawOptions.isEmpty else { return nil }
            var options: [QuestionOption] = []
            for item in rawOptions {
                guard let fields = Field.object(item),
                      let optionId = fields.string("id").flatMap(QuestionOptionId.init(rawValue:)),
                      let label = fields.string("label") else { return nil }
                options.append(QuestionOption(id: optionId, label: label, description: fields.string("description")))
            }
            let answer = raw.string("answer").flatMap(QuestionOptionId.init(rawValue:))
            return .question(QuestionEvent(
                cursor: cursor, thread: threadId, id: id, prompt: prompt, options: options,
                expiresAt: expiresAt, state: state, answer: answer
            ))

        default:
            return nil
        }
    }

    /// The cursor a frame names, even when the rest of the event is malformed: the
    /// transport needs it to fence acks below a refused event.
    static func cursor(in raw: [String: Any]) -> Int64? {
        guard raw.string("type") == "event" else { return nil }
        return Field.cursor(raw["cursor"])
    }

    /// Re-encode the known fields only; this is what the store persists.
    var wireObject: [String: Any] {
        var object: [String: Any] = ["type": "event", "event": kind, "cursor": cursor]
        switch self {
        case .message(let event):
            object["thread"] = event.thread
            object["id"] = event.id
            object["role"] = event.role.rawValue
            object["text"] = event.text
            object["at"] = event.at
            if let key = event.key { object["key"] = key }
            if let attachments = event.attachments { object["attachments"] = attachments.map(\.wireObject) }
            if let steps = event.steps { object["steps"] = steps.map(\.wireObject) }
            if let omitted = event.omitted { object["omitted"] = omitted }
            if let part = event.part { object["part"] = ["i": part.index, "n": part.count] }
        case .settled(let event):
            object["thread"] = event.thread
            object["key"] = event.key
            object["outcome"] = event.outcome.rawValue
            if let reason = event.reason { object["reason"] = reason.rawValue }
        case .divider(let event):
            object["thread"] = event.thread
            object["at"] = event.at
            object["reason"] = event.reason.rawValue
        case .thread(let event):
            object["thread"] = event.thread.wireObject
        case .question(let event):
            object["thread"] = event.thread
            object["id"] = event.id
            object["prompt"] = event.prompt
            object["options"] = event.options.map(\.wireObject)
            object["expiresAt"] = event.expiresAt
            object["state"] = event.state.rawValue
            if let answer = event.answer { object["answer"] = answer.rawValue }
        case .reaction(let event):
            object["thread"] = event.thread
            object["message"] = event.message
            object["by"] = event.by
            object["emoji"] = event.emoji ?? NSNull()
        case .read(let event):
            object["thread"] = event.thread
            object["upTo"] = event.upTo
        }
        return object
    }
}

extension ThreadInfo {
    var wireObject: [String: Any] {
        var object: [String: Any] = [
            "id": id, "title": title, "archived": archived, "createdAt": createdAt, "lastAt": lastAt,
        ]
        if let archivedReason { object["archivedReason"] = archivedReason.rawValue }
        if let badge { object["badge"] = ["emoji": badge.emoji, "verb": badge.verb] }
        if let origin { object["origin"] = ["thread": origin.thread, "messageId": origin.messageId] }
        return object
    }
}

extension AttachmentInfo {
    var wireObject: [String: Any] {
        var object: [String: Any] = [
            "id": id, "name": name, "type": type, "size": size, "kind": kind.rawValue,
        ]
        if let preview { object["preview"] = ["width": preview.width, "height": preview.height] }
        return object
    }
}

extension ActivityStep {
    var wireObject: [String: Any] {
        var object: [String: Any] = [
            "id": id, "tool": tool, "state": state.rawValue, "startedAt": startedAt,
        ]
        if let endedAt { object["endedAt"] = endedAt }
        return object
    }
}

extension QuestionOption {
    var wireObject: [String: Any] {
        var object: [String: Any] = ["id": id.rawValue, "label": label]
        if let description { object["description"] = description }
        return object
    }
}

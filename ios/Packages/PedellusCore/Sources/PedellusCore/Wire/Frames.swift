import Foundation

/// One gateway→client frame, classified the way `pwa/app/src/store/conn.ts` classifies it.
public enum ServerFrame: Sendable, Equatable {
    case response(ServerResponse)
    case durable(DurableEvent)
    /// A known non-durable event, valid enough to surface live. Never persisted.
    case ephemeral(EphemeralEvent)
    /// A durable event this build must not store and must not ack past.
    case refused(Refusal)
    /// An unknown non-durable event, or a known one whose payload was unusable: dropped.
    case ignored
}

/// Why a frame was refused, and the cursor it claimed so acks can stay below it.
public struct Refusal: Sendable, Equatable {
    public enum Reason: String, Sendable {
        /// A known durable event name whose required fields were missing or malformed.
        case malformed
        /// A name this build does not know that carried a durable cursor.
        case unknownKind
    }

    public let name: String?
    public let reason: Reason
    /// The frame's cursor when it carried a well-formed one; `nil` freezes acks entirely.
    public let cursor: Int64?

    public init(name: String?, reason: Reason, cursor: Int64?) {
        self.name = name
        self.reason = reason
        self.cursor = cursor
    }
}

public enum WireDecoder {
    private static let durableKinds: Set<String> = [
        "message", "settled", "divider", "thread", "question", "reaction", "read",
    ]
    private static let ephemeralKinds: Set<String> = ["preview", "status", "activity", "model", "login"]

    /// Classify one raw frame. `responseOp` is the op of the request awaiting this id,
    /// which is what makes a reply's result exact; pass `nil` when none is outstanding.
    public static func frame(_ data: Data, responseOp: ClientOp?) throws -> ServerFrame {
        let raw = try JSON.object(data)
        switch raw.string("type") {
        case "res":
            guard let op = responseOp else { throw WireError.responseWithoutRequest }
            return .response(try decodeResponse(raw, expecting: op))
        case "event":
            return eventFrame(raw)
        default:
            return .ignored
        }
    }

    static func eventFrame(_ raw: [String: Any]) -> ServerFrame {
        let name = raw.string("event")
        if let name, durableKinds.contains(name) {
            if let event = DurableEvent.parse(raw) {
                return .durable(event)
            }
            return .refused(Refusal(name: name, reason: .malformed, cursor: DurableEvent.cursor(in: raw)))
        }
        if let name, ephemeralKinds.contains(name) {
            if let event = ephemeralEvent(name: name, raw: raw) { return .ephemeral(event) }
            return .ignored
        }
        guard let cursor = DurableEvent.cursor(in: raw) else { return .ignored }
        return .refused(Refusal(name: name, reason: .unknownKind, cursor: cursor))
    }

    static func ephemeralEvent(name: String, raw: [String: Any]) -> EphemeralEvent? {
        guard let thread = raw.string("thread"), Wire.validThreadId(thread) else { return nil }
        switch name {
        case "preview":
            guard let key = raw.string("key"), let text = raw.string("text") else { return nil }
            return .preview(PreviewEvent(thread: thread, key: key, text: text))
        case "status":
            guard let stateText = raw.string("state"), let state = StatusEvent.State(rawValue: stateText) else {
                return nil
            }
            let label = raw.string("label")
            return .status(StatusEvent(thread: thread, state: state, label: label))
        case "activity":
            guard let key = raw.string("key") else { return nil }
            let steps = ActivityStep.parseList(raw["steps"])
            guard !steps.isEmpty else { return nil }
            let omitted = Field.int(raw["omitted"]).flatMap { $0 > 0 ? $0 : nil }
            return .activity(ActivityEvent(thread: thread, key: key, steps: steps, omitted: omitted))
        case "model":
            let preset: String?
            if raw["preset"] is NSNull {
                preset = nil
            } else if let text = raw.string("preset") {
                preset = text
            } else {
                return nil
            }
            return .model(ModelEvent(thread: thread, preset: preset, request: raw.string("request")))
        case "login":
            guard let server = raw.string("server"), let url = raw.string("url"),
                  let expiresAt = raw.string("expiresAt") else { return nil }
            let event = LoginEvent(thread: thread, server: server, url: url, expiresAt: expiresAt)
            return event.isOpenable ? .login(event) : nil
        default:
            return nil
        }
    }

    // -- Replies ----------------------------------------------------------------------------

    public static func decodeResponse(_ raw: [String: Any], expecting op: ClientOp) throws -> ServerResponse {
        guard let id = raw.string("id") else { throw WireError.invalidField("id") }
        guard let ok = raw.bool("ok") else { throw WireError.invalidField("ok") }
        guard ok else {
            guard let code = raw.string("error").flatMap(WireErrorCode.init(rawValue:)) else {
                throw WireError.invalidField("error")
            }
            return .failed(id: id, error: code)
        }
        switch op {
        case .hello:
            return .ok(id: id, body: .hello(try decodeHello(raw)))
        case .send:
            guard let duplicate = raw.bool("duplicate") else { throw WireError.invalidField("duplicate") }
            return .ok(id: id, body: .send(duplicate: duplicate))
        case .threads:
            guard let list = raw.array("threads") else { throw WireError.invalidField("threads") }
            return .ok(id: id, body: .threads(threadList(list)))
        case .threadCreate:
            guard let thread = raw.string("thread"), Wire.validThreadId(thread) else {
                throw WireError.invalidField("thread")
            }
            return .ok(id: id, body: .threadCreated(thread: thread, duplicate: raw.bool("duplicate") ?? false))
        case .pushKey:
            guard let key = raw.string("key"), !key.isEmpty else { throw WireError.invalidField("key") }
            return .ok(id: id, body: .pushKey(key))
        case .answer:
            guard let accepted = raw.bool("accepted") else { throw WireError.invalidField("accepted") }
            return .ok(id: id, body: .answer(accepted: accepted))
        case .tasks:
            guard let list = raw.array("tasks") else { throw WireError.invalidField("tasks") }
            return .ok(id: id, body: .tasks(taskList(list)))
        case .taskCancel:
            guard let outcomeText = raw.string("outcome"),
                  let outcome = TaskCancelOutcome(rawValue: outcomeText) else {
                throw WireError.invalidField("outcome")
            }
            return .ok(id: id, body: .taskCancel(outcome))
        case .ack, .control, .ping, .threadRename, .threadArchive, .pushSubscribe, .pushUnsubscribe,
             .react, .read:
            return .ok(id: id, body: .none)
        }
    }

    /// `hello`: lenient like the PWA (invalid identity fields are dropped, not fatal),
    /// strict about the protocol version.
    public static func decodeHello(_ raw: [String: Any]) throws -> HelloResult {
        guard let version = raw.integer("v"), version == 2 else { throw WireError.unsupportedVersion }
        let agent = raw.string("agent").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { Wire.validAgentName($0) ? $0 : nil }
        let voice = raw.bool("voice") ?? false
        let voicePreset = voice
            ? raw.string("voicePreset").flatMap { Wire.validPresetToken($0, max: Wire.Limit.presetNameChars) ? $0 : nil }
            : nil
        return HelloResult(
            device: raw.string("device"),
            agent: agent,
            head: raw.integer("head"),
            commands: commandList(raw["commands"]),
            presets: presetList(raw["presets"]),
            uploads: raw.bool("uploads") ?? false,
            voice: voice,
            voicePreset: voicePreset
        )
    }

    static func commandList(_ raw: Any?) -> [CommandInfo] {
        guard let items = Field.array(raw) else { return [] }
        return items.compactMap { item in
            guard let fields = Field.object(item),
                  let name = fields.string("name"), Wire.validCommandName(name),
                  let summary = fields.string("summary"),
                  let usage = fields.string("usage") else { return nil }
            let args = fields.string("args")
            return CommandInfo(name: name, args: (args?.isEmpty ?? true) ? nil : args, summary: summary, usage: usage)
        }
    }

    static func presetList(_ raw: Any?) -> [PresetInfo] {
        guard let items = Field.array(raw) else { return [] }
        var seen = Set<String>()
        var out: [PresetInfo] = []
        for item in items {
            guard out.count < Wire.Limit.maxPresets, let fields = Field.object(item) else { continue }
            guard let name = fields.string("name"),
                  Wire.validPresetToken(name, max: Wire.Limit.presetNameChars), !seen.contains(name),
                  let model = fields.string("model"),
                  Wire.validPresetToken(model, max: Wire.Limit.presetModelChars) else { continue }
            let label = presetText(fields["label"])
            let thinking = presetText(fields["thinking"])
            seen.insert(name)
            out.append(PresetInfo(name: name, label: label, model: model, thinking: thinking))
        }
        return out
    }

    private static func presetText(_ raw: Any?) -> String? {
        guard let text = raw as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              text.utf16.count <= Wire.Limit.presetLabelChars,
              !text.unicodeScalars.contains(where: Wire.isControlOrDel) else { return nil }
        return text
    }

    static func threadList(_ raw: [Any]) -> [ThreadInfo] {
        raw.compactMap { ThreadInfo.parse($0) }
    }

    static func taskList(_ raw: [Any]) -> [TaskInfo] {
        raw.prefix(Wire.Limit.maxListedTasks).compactMap { item in
            guard let fields = Field.object(item),
                  let id = fields.string("id"), Wire.validTaskId(id),
                  let kindText = fields.string("kind"), let kind = TaskInfo.Kind(rawValue: kindText),
                  let title = fields.string("title"),
                  let stateText = fields.string("state"), let state = TaskInfo.State(rawValue: stateText),
                  let createdAt = fields.string("createdAt") else { return nil }
            return TaskInfo(
                id: id, kind: kind,
                title: Wire.truncate(title, utf16: Wire.Limit.taskTitleChars),
                state: state, createdAt: createdAt,
                nextAt: fields.string("nextAt"), lastAt: fields.string("lastAt"),
                detail: fields.string("detail").map { Wire.truncate($0, utf16: Wire.Limit.taskDetailChars) }
            )
        }
    }
}

import Foundation
import Testing
@testable import PedellusCore

private func frame(_ json: String, responseOp: ClientOp? = nil) throws -> ServerFrame {
    try WireDecoder.frame(Data(json.utf8), responseOp: responseOp)
}

private func durable(_ json: String) throws -> DurableEvent {
    guard case .durable(let event) = try frame(json) else { throw WireError.malformedJSON }
    return event
}

private func requestObject(_ request: ClientRequest) throws -> [String: Any] {
    let data = try request.encoded()
    let parsed = try JSONSerialization.jsonObject(with: data)
    guard let object = parsed as? [String: Any] else { throw WireError.notAnObject }
    return object
}

private func expectInvalid(_ request: ClientRequest, _ field: String) {
    do {
        _ = try request.encoded()
        Issue.record("expected \(field) to be rejected")
    } catch let error as WireError {
        #expect(error == .invalidField(field))
    } catch {
        Issue.record("unexpected error: \(error)")
    }
}

@Test func allSevenDurableKindsDecode() throws {
    let message = try durable(#"""
    {"type":"event","event":"message","cursor":7,"thread":"main","id":"m1","role":"assistant",
     "text":"hello","at":"2026-12-11T10:00:00Z","key":"k1","omitted":3,
     "attachments":[{"id":"f_aaaaaaaaaaaaaaaaaaaaaa","name":"a.png","type":"image/png","size":10,
                     "kind":"image","preview":{"width":640,"height":480}}],
     "steps":[{"id":"s1","tool":"read","state":"done","startedAt":"2026-12-11T09:59:58Z","endedAt":"2026-12-11T09:59:59.112Z"}],
     "part":{"i":0,"n":2},"unknownField":"dropped"}
    """#)
    guard case .message(let text) = message else {
        Issue.record("expected a message")
        return
    }
    #expect(text.cursor == 7)
    #expect(text.thread == "main")
    #expect(text.role == .assistant)
    #expect(text.key == "k1")
    #expect(text.omitted == 3)
    #expect(text.part == MessagePart(index: 0, count: 2))
    #expect(text.attachments?.first?.preview == PixelSize(width: 640, height: 480))
    #expect(text.attachments?.first?.kind == .image)
    #expect(text.steps?.first?.state == .done)
    #expect(message.wireObject["unknownField"] == nil)

    let settled = try durable(#"""
    {"type":"event","event":"settled","cursor":8,"thread":"main","key":"k1","outcome":"failed","reason":"rate_limit"}
    """#)
    guard case .settled(let settledEvent) = settled else {
        Issue.record("expected a settled event")
        return
    }
    #expect(settledEvent.outcome == .failed)
    #expect(settledEvent.reason == .rateLimit)

    let answered = try durable(#"""
    {"type":"event","event":"settled","cursor":9,"thread":"main","key":"k1","outcome":"answered","reason":"quota"}
    """#)
    guard case .settled(let answeredEvent) = answered else {
        Issue.record("expected a settled event")
        return
    }
    // A reason only exists on a failed turn.
    #expect(answeredEvent.reason == nil)

    let divider = try durable(#"""
    {"type":"event","event":"divider","cursor":10,"thread":"main","at":"2026-12-11T10:00:00Z","reason":"new"}
    """#)
    guard case .divider(let dividerEvent) = divider else {
        Issue.record("expected a divider")
        return
    }
    #expect(dividerEvent.reason == .new)

    let thread = try durable(#"""
    {"type":"event","event":"thread","cursor":11,
     "thread":{"id":"t_abc","title":"Fork","archived":false,"badge":{"emoji":"🧪","verb":"Testing"},
               "origin":{"thread":"main","messageId":"m1"},
               "createdAt":"2026-12-11T10:00:00Z","lastAt":"2026-12-11T10:05:00Z"}}
    """#)
    guard case .thread(let threadEvent) = thread else {
        Issue.record("expected a thread event")
        return
    }
    #expect(threadEvent.thread.id == "t_abc")
    #expect(threadEvent.thread.badge == ThreadBadge(emoji: "🧪", verb: "Testing"))
    #expect(threadEvent.thread.origin == ThreadOrigin(thread: "main", messageId: "m1"))

    let question = try durable(#"""
    {"type":"event","event":"question","cursor":12,"thread":"main","id":"0123456789",
     "prompt":"Which one?","options":[{"id":"a","label":"One","description":"first"},{"id":"b","label":"Two"}],
     "expiresAt":"2026-12-11T11:00:00Z","state":"answered","answer":"a"}
    """#)
    guard case .question(let questionEvent) = question else {
        Issue.record("expected a question")
        return
    }
    #expect(questionEvent.options.count == 2)
    #expect(questionEvent.options.first?.description == "first")
    #expect(questionEvent.answer == .a)

    let reaction = try durable(#"""
    {"type":"event","event":"reaction","cursor":13,"thread":"main","message":"m1","by":"owner","emoji":"❤️"}
    """#)
    guard case .reaction(let reactionEvent) = reaction else {
        Issue.record("expected a reaction")
        return
    }
    #expect(reactionEvent.emoji == "❤️")
    #expect(reactionEvent.by == "owner")

    let read = try durable(#"""
    {"type":"event","event":"read","cursor":14,"thread":"main","upTo":13}
    """#)
    guard case .read(let readEvent) = read else {
        Issue.record("expected a read event")
        return
    }
    #expect(readEvent.upTo == 13)

    #expect(message.kind == "message")
    #expect(message.thread == "main")
}

@Test func durableFrameRefusalsFenceAcks() throws {
    switch try frame(#"{"type":"event","event":"card","cursor":12}"#) {
    case .refused(let refusal):
        #expect(refusal.reason == .unknownKind)
        #expect(refusal.cursor == 12)
        #expect(refusal.name == "card")
    default:
        Issue.record("an unknown durable kind must be refused")
    }

    // Unknown without a cursor is non-durable: safe to ignore.
    switch try frame(#"{"type":"event","event":"toast","thread":"main"}"#) {
    case .ignored: break
    default: Issue.record("an unknown non-durable event must be ignored")
    }

    switch try frame(#"{"type":"event","event":"message","cursor":7,"thread":"main"}"#) {
    case .refused(let refusal):
        #expect(refusal.reason == .malformed)
        #expect(refusal.cursor == 7)
    default:
        Issue.record("a malformed durable event must be refused")
    }

    switch try frame(#"{"type":"event","event":"settled","thread":"main","key":"k","outcome":"answered"}"#) {
    case .refused(let refusal):
        #expect(refusal.reason == .malformed)
        #expect(refusal.cursor == nil)
    default:
        Issue.record("a durable event without a cursor must be refused")
    }

    // An invalid cursor cannot fence, so it is refused without one.
    switch try frame(#"{"type":"event","event":"message","cursor":0,"thread":"main"}"#) {
    case .refused(let refusal):
        #expect(refusal.cursor == nil)
    default:
        Issue.record("cursor 0 must be refused")
    }
}

private func refusalReason(_ json: String) -> Refusal.Reason? {
    guard case .refused(let refusal) = try? frame(json) else { return nil }
    return refusal.reason
}

@Test func invalidPartRefusesTheMessage() {
    #expect(refusalReason(#"""
    {"type":"event","event":"message","cursor":3,"thread":"main","id":"m1","role":"assistant","text":"hi",
     "at":"now","part":{"i":2,"n":2}}
    """#) == .malformed)
    #expect(refusalReason(#"""
    {"type":"event","event":"message","cursor":3,"thread":"main","id":"m1","role":"assistant","text":"hi",
     "at":"now","part":{"i":0,"n":70000}}
    """#) == .malformed)
}

@Test func missingOptionalMessageFieldsAreAbsent() throws {
    let event = try durable(#"""
    {"type":"event","event":"message","cursor":4,"thread":"main","id":"m1","role":"user","text":"hi","at":"now",
     "attachments":[{"id":"nope"}],"steps":[{"id":"s1"}],"omitted":4}
    """#)
    guard case .message(let message) = event else {
        Issue.record("expected a message")
        return
    }
    #expect(message.attachments == nil)
    #expect(message.steps == nil)
    #expect(message.omitted == nil)
    #expect(message.key == nil)
    #expect(message.part == nil)
}

@Test func readAndReactionStayInBounds() throws {
    // `upTo` must be a cursor below the event's own cursor.
    switch try frame(#"{"type":"event","event":"read","cursor":5,"thread":"main","upTo":5}"#) {
    case .refused: break
    default: Issue.record("upTo == cursor must be refused")
    }
    switch try frame(#"{"type":"event","event":"reaction","cursor":5,"thread":"main","message":"m","by":"owner","emoji":"🔥"}"#) {
    case .refused: break
    default: Issue.record("an emoji outside the palette must be refused")
    }
    switch try frame(#"{"type":"event","event":"reaction","cursor":5,"thread":"main","message":"m","by":"agent","emoji":null}"#) {
    case .refused: break
    default: Issue.record("a reaction by anyone but the owner must be refused")
    }
    switch try frame(#"{"type":"event","event":"reaction","cursor":5,"thread":"main","message":"m","by":"owner","emoji":null}"#) {
    case .durable(.reaction(let reaction)):
        #expect(reaction.emoji == nil)
    default: Issue.record("a cleared reaction is valid")
    }
}

@Test func ephemeralEventsNeverBecomeDurable() throws {
    switch try frame(#"{"type":"event","event":"status","thread":"main","state":"tool","label":"bash"}"#) {
    case .ephemeral(.status(let status)):
        #expect(status.state == .tool)
        #expect(status.label == "bash")
    default: Issue.record("expected a status event")
    }

    switch try frame(#"{"type":"event","event":"model","thread":"t_x","preset":null}"#) {
    case .ephemeral(.model(let model)):
        #expect(model.preset == nil)
    default: Issue.record("expected a model event")
    }

    switch try frame(#"{"type":"event","event":"activity","thread":"main","key":"k","steps":[],"omitted":2}"#) {
    case .ignored: break
    default: Issue.record("an activity event without steps is dropped")
    }

    switch try frame(#"{"type":"event","event":"login","thread":"main","server":"gh","url":"https://example.com/a","expiresAt":"2026-12-11T10:10:00Z"}"#) {
    case .ephemeral(.login(let login)):
        #expect(login.isOpenable)
    default: Issue.record("expected a login event")
    }

    switch try frame(#"{"type":"event","event":"login","thread":"main","server":"gh","url":"javascript:alert(1)","expiresAt":"x"}"#) {
    case .ignored: break
    default: Issue.record("a non-openable login URL is dropped")
    }

    switch try frame(#"{"type":"event","event":"preview","thread":"main","key":"k","text":"partial"}"#) {
    case .ephemeral(.preview(let preview)):
        #expect(preview.text == "partial")
    default: Issue.record("expected a preview event")
    }
}

@Test func validatorsMirrorProtocolBounds() {
    #expect(Wire.validThreadId("main"))
    #expect(Wire.validThreadId("t_abc_-1"))
    #expect(!Wire.validThreadId("t_"))
    #expect(!Wire.validThreadId("thread"))
    #expect(!Wire.validThreadId("t_" + String(repeating: "a", count: 41)))

    // Titles are bounded in code points.
    #expect(Wire.validThreadTitle(String(repeating: "😀", count: 80)))
    #expect(!Wire.validThreadTitle(String(repeating: "😀", count: 81)))
    #expect(!Wire.validThreadTitle("   "))
    #expect(!Wire.validThreadTitle("bad\u{202E}override"))
    #expect(!Wire.validThreadTitle("joined\u{200D}emoji"))

    // Labels and agent names are bounded in UTF-16 units and BMP-only.
    #expect(Wire.validDeviceLabel("Gergo's iPhone"))
    #expect(!Wire.validDeviceLabel(" padded"))
    #expect(!Wire.validDeviceLabel("😀"))
    #expect(!Wire.validDeviceLabel("tab\there"))
    #expect(Wire.validDeviceLabel(String(repeating: "a", count: 40)))
    #expect(!Wire.validDeviceLabel(String(repeating: "a", count: 41)))
    #expect(Wire.validAgentName("  Pedellus  "))
    #expect(!Wire.validAgentName("   "))
    #expect(!Wire.validAgentName("Durable\u{2066}"))

    #expect(Wire.normalizePairCode("abcd-2345") == "ABCD2345")
    #expect(Wire.normalizePairCode("A B C D 2 3 4 5").count == 8)
    #expect(Wire.validPairCode("ABCD2345"))
    #expect(!Wire.validPairCode("ABCD234I"))
    #expect(!Wire.validPairCode("ABCD234"))

    #expect(Wire.validPresetToken("opus", max: 4))
    #expect(!Wire.validPresetToken("op us", max: 4))
    #expect(!Wire.validPresetToken("opus", max: 3))
    #expect(!Wire.validPresetToken("opus\u{0085}", max: 8))

    #expect(Wire.validQuestionId("0123456789"))
    #expect(!Wire.validQuestionId("012345678A"))
    #expect(Wire.validTaskId("w:worker_1"))
    #expect(!Wire.validTaskId("x:worker_1"))
    #expect(Wire.validUploadId("f_" + String(repeating: "a", count: 22)))
    #expect(!Wire.validUploadId("f_" + String(repeating: "a", count: 21)))
    #expect(Wire.validCommandName("new"))
    #expect(!Wire.validCommandName("New"))
    #expect(!Wire.validId("bad id"))

    #expect(Wire.validPushEndpoint("https://push.example.com/sub"))
    #expect(!Wire.validPushEndpoint("http://push.example.com/sub"))
    #expect(!Wire.validPushEndpoint("https://push.example.com:8443/sub"))
    #expect(!Wire.validPushEndpoint("https://127.0.0.1/sub"))
    #expect(!Wire.validPushEndpoint("https://localhost/sub"))
    #expect(!Wire.validPushEndpoint("https://user:pass@push.example.com/sub"))
}

@Test func speechTagsAreHiddenOutsideCode() {
    #expect(SpeechTags.strip(from: "Hello [laugh] there") == "Hello there")
    #expect(SpeechTags.strip(from: "[emotion=calm]Hi") == "Hi")
    #expect(SpeechTags.strip(from: "Done.[sigh]") == "Done.")
    #expect(SpeechTags.strip(from: "Line one\n[laugh]\nLine two") == "Line one\n\nLine two")
    // Not a tag: an unknown emotion or a bare bracket.
    #expect(SpeechTags.strip(from: "Hello [emotion=furious] there") == "Hello [emotion=furious] there")
    #expect(SpeechTags.strip(from: "Array [0] index") == "Array [0] index")
    // Code spans and fences keep every tag.
    #expect(SpeechTags.strip(from: "Use `[laugh]` verbatim") == "Use `[laugh]` verbatim")
    #expect(SpeechTags.strip(from: "```\n[laugh]\n```") == "```\n[laugh]\n```")
    #expect(SpeechTags.strip(from: "Before [laugh] `[sigh]` after") == "Before `[sigh]` after")
    #expect(SpeechTags.strip(from: "plain text") == "plain text")
}

@Test func outgoingRequestsEncodeEveryOp() throws {
    let hello = try requestObject(.hello(id: "r1", cursor: nil))
    #expect(hello["op"] as? String == "hello")
    #expect(hello["v"] as? Int == 2)
    #expect(hello["cursor"] is NSNull)

    let resumed = try requestObject(.hello(id: "r1", cursor: 42))
    #expect(resumed["cursor"] as? Int == 42)

    let send = try requestObject(.send(
        id: "r2", key: "k1", text: "hi", thread: "t_abc", attachments: ["f_" + String(repeating: "a", count: 22)]
    ))
    #expect(send["op"] as? String == "send")
    #expect(send["thread"] as? String == "t_abc")
    #expect((send["attachments"] as? [String])?.count == 1)

    let emptyAttachments = try requestObject(.send(
        id: "r2", key: "k1", text: "", thread: nil, attachments: ["f_" + String(repeating: "b", count: 22)]
    ))
    #expect(emptyAttachments["text"] as? String == "")

    let control = try requestObject(.control(id: "r3", command: "model", args: "opus", thread: "main"))
    #expect(control["command"] as? String == "model")
    #expect(control["args"] as? String == "opus")

    let created = try requestObject(.threadCreate(
        id: "r4", key: "k2", title: "Fork", from: ThreadOrigin(thread: "main", messageId: "m1"),
        requireActiveContext: true
    ))
    #expect(created["op"] as? String == "thread.create")
    #expect(created["requireActiveContext"] as? Bool == true)
    #expect((created["from"] as? [String: Any])?["messageId"] as? String == "m1")

    let renamed = try requestObject(.threadRename(id: "r5", thread: "t_abc", title: "Renamed"))
    #expect(renamed["title"] as? String == "Renamed")

    let archived = try requestObject(.threadArchive(id: "r6", thread: "t_abc", archived: true))
    #expect(archived["archived"] as? Bool == true)

    let answer = try requestObject(.answer(id: "r7", thread: "main", question: "0123456789", option: .b))
    #expect(answer["question"] as? String == "0123456789")
    #expect(answer["option"] as? String == "b")

    let cleared = try requestObject(.react(id: "r8", thread: nil, message: "m1", emoji: nil))
    #expect(cleared["emoji"] is NSNull)

    let reacted = try requestObject(.react(id: "r8", thread: "main", message: "m1", emoji: "👍"))
    #expect(reacted["emoji"] as? String == "👍")

    let read = try requestObject(.read(id: "r9", thread: "main", upTo: 12))
    #expect(read["upTo"] as? Int == 12)

    let ack = try requestObject(.ack(id: "r10", cursor: 12))
    #expect(ack["cursor"] as? Int == 12)

    let ping = try requestObject(.ping(id: "r11"))
    #expect(ping["op"] as? String == "ping")

    let threads = try requestObject(.threads(id: "r12", query: "fork"))
    #expect(threads["query"] as? String == "fork")

    let tasks = try requestObject(.tasks(id: "r13", thread: "main"))
    #expect(tasks["thread"] as? String == "main")

    let cancel = try requestObject(.taskCancel(id: "r14", thread: "main", task: "w:worker_1"))
    #expect(cancel["task"] as? String == "w:worker_1")

    let pushKey = try requestObject(.pushKey(id: "r15"))
    #expect(pushKey["op"] as? String == "push.key")

    let subscribe = try requestObject(.pushSubscribe(
        id: "r16",
        subscription: PushSubscriptionInfo(
            endpoint: "https://push.example.com/sub", p256dh: "key", auth: "secret"
        )
    ))
    #expect((subscribe["subscription"] as? [String: Any])?["endpoint"] as? String == "https://push.example.com/sub")

    let unsubscribe = try requestObject(.pushUnsubscribe(id: "r17"))
    #expect(unsubscribe["op"] as? String == "push.unsubscribe")
}

@Test func outgoingRequestsRejectBadFields() {
    expectInvalid(.hello(id: "bad id", cursor: nil), "id")
    expectInvalid(.send(id: "r1", key: "k1", text: "", thread: nil, attachments: nil), "text")
    expectInvalid(.send(id: "r1", key: "k1", text: String(repeating: "a", count: 16_001), thread: nil, attachments: nil), "text")
    expectInvalid(.send(id: "r1", key: "bad key", text: "hi", thread: nil, attachments: nil), "key")
    expectInvalid(.send(id: "r1", key: "k1", text: "hi", thread: "nope", attachments: nil), "thread")
    expectInvalid(.send(id: "r1", key: "k1", text: "hi", thread: nil, attachments: ["nope"]), "attachments")
    expectInvalid(.control(id: "r1", command: "Bad Name", args: nil, thread: nil), "command")
    expectInvalid(.control(id: "r1", command: "new", args: String(repeating: "a", count: 1_001), thread: nil), "args")
    expectInvalid(.threadRename(id: "r1", thread: "main", title: "x"), "thread")
    expectInvalid(.threadRename(id: "r1", thread: "t_abc", title: "   "), "title")
    expectInvalid(.threadCreate(id: "r1", key: "k", title: nil, from: nil, requireActiveContext: true), "requireActiveContext")
    expectInvalid(.answer(id: "r1", thread: "main", question: "nope", option: .a), "question")
    expectInvalid(.react(id: "r1", thread: nil, message: "m", emoji: "🔥"), "emoji")
    expectInvalid(.read(id: "r1", thread: "main", upTo: 0), "upTo")
    expectInvalid(.ack(id: "r1", cursor: 0), "cursor")
    expectInvalid(.taskCancel(id: "r1", thread: "main", task: "x:1"), "task")
    expectInvalid(.pushSubscribe(
        id: "r1",
        subscription: PushSubscriptionInfo(endpoint: "http://push.example.com", p256dh: "k", auth: "a")
    ), "endpoint")
}

@Test func repliesDecodePerOp() throws {
    let helloData = Data(#"""
    {"type":"res","id":"r1","ok":true,"v":2,"device":"iPhone","agent":"Pedellus","head":12,
     "commands":[{"name":"new","summary":"Reset","usage":"Usage: /new"},{"name":"Bad","summary":"x","usage":"y"}],
     "presets":[{"name":"opus","model":"openai/gpt-5"},{"name":"bad name","model":"m"}],
     "uploads":true,"voice":true,"voicePreset":"opus"}
    """#.utf8)
    switch try WireDecoder.frame(helloData, responseOp: .hello) {
    case .response(.ok(let id, .hello(let hello))):
        #expect(id == "r1")
        #expect(hello.agent == "Pedellus")
        #expect(hello.head == 12)
        #expect(hello.commands.map(\.name) == ["new"])
        #expect(hello.presets.map(\.name) == ["opus"])
        #expect(hello.uploads)
        #expect(hello.voice)
        #expect(hello.voicePreset == "opus")
    default:
        Issue.record("expected a hello reply")
    }

    let versioned = Data(#"{"type":"res","id":"r1","ok":true,"v":1}"#.utf8)
    do {
        _ = try WireDecoder.frame(versioned, responseOp: .hello)
        Issue.record("a v1 hello reply must be refused")
    } catch let error as WireError {
        #expect(error == .unsupportedVersion)
    }

    let failed = Data(#"{"type":"res","id":"r2","ok":false,"error":"bad_request"}"#.utf8)
    switch try WireDecoder.frame(failed, responseOp: .send) {
    case .response(.failed(let id, let error)):
        #expect(id == "r2")
        #expect(error == .badRequest)
    default:
        Issue.record("expected a failed reply")
    }

    let duplicate = Data(#"{"type":"res","id":"r3","ok":true,"duplicate":true}"#.utf8)
    switch try WireDecoder.frame(duplicate, responseOp: .send) {
    case .response(.ok(_, .send(let isDuplicate))):
        #expect(isDuplicate)
    default:
        Issue.record("expected a send reply")
    }

    let created = Data(#"{"type":"res","id":"r4","ok":true,"thread":"t_new","duplicate":false}"#.utf8)
    switch try WireDecoder.frame(created, responseOp: .threadCreate) {
    case .response(.ok(_, .threadCreated(let thread, let isDuplicate))):
        #expect(thread == "t_new")
        #expect(!isDuplicate)
    default:
        Issue.record("expected a thread.create reply")
    }

    let tasks = Data(#"""
    {"type":"res","id":"r5","ok":true,"tasks":[{"id":"w:one","kind":"worker","title":"Worker","state":"running",
     "createdAt":"2026-12-11T10:00:00Z","detail":"working"},{"id":"bad","kind":"worker","title":"x","state":"done",
     "createdAt":"t"}]}
    """#.utf8)
    switch try WireDecoder.frame(tasks, responseOp: .tasks) {
    case .response(.ok(_, .tasks(let list))):
        #expect(list.map(\.id) == ["w:one"])
    default:
        Issue.record("expected a tasks reply")
    }

    // A reply without a waiting request cannot be placed.
    do {
        _ = try WireDecoder.frame(duplicate, responseOp: nil)
        Issue.record("a response needs its request op")
    } catch let error as WireError {
        #expect(error == .responseWithoutRequest)
    }

    do {
        _ = try WireDecoder.frame(Data("not json".utf8), responseOp: nil)
    } catch let error as WireError {
        #expect(error == .malformedJSON)
    } catch {
        Issue.record("unexpected error: \(error)")
    }
}

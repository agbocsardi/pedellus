import Foundation
import Testing
@testable import PedellusCore

private func messageEvent(
    _ cursor: Int64, id: String = "m", thread: ThreadId = "main", role: MessageRole = .user,
    text: String = "hi", key: String? = nil, part: MessagePart? = nil
) -> DurableEvent {
    .message(MessageEvent(
        cursor: cursor, thread: thread, id: id, role: role, text: text, at: "2026-12-11T10:00:00Z",
        key: key, part: part
    ))
}

private func makeStore(retention: StoreRetention = .default) throws -> (store: DurableStore, directory: URL) {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("pedellus-store-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let store = try DurableStore(
        path: directory.appendingPathComponent("state.sqlite").path, retention: retention
    )
    return (store, directory)
}

private func removeStore(_ directory: URL) {
    try? FileManager.default.removeItem(at: directory)
}

@Test func commitStoresEventsAndProjections() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    let info = ThreadInfo(
        id: "t_abc", title: "Fork", archived: false, archivedReason: nil,
        badge: ThreadBadge(emoji: "🧪", verb: "Testing"),
        origin: ThreadOrigin(thread: "main", messageId: "m1"),
        createdAt: "2026-12-11T10:00:00Z", lastAt: "2026-12-11T10:05:00Z"
    )
    let outcome = try await store.commit([
        messageEvent(1, id: "m1", text: "hello"),
        .thread(ThreadEvent(cursor: 2, thread: info)),
        .question(QuestionEvent(
            cursor: 3, thread: "main", id: "0123456789", prompt: "Which?",
            options: [QuestionOption(id: .a, label: "One")], expiresAt: "2026-12-11T11:00:00Z", state: .open
        )),
        .reaction(ReactionEvent(cursor: 4, thread: "main", message: "m1", emoji: "👍")),
        .read(ReadEvent(cursor: 5, thread: "main", upTo: 4)),
    ], safeCheckpoint: 5)

    #expect(outcome.checkpoint == 5)
    #expect(outcome.stored == [1, 2, 3, 4, 5])
    #expect(outcome.duplicates.isEmpty)

    let messages = try await store.messages(thread: "main")
    #expect(messages.count == 1)
    #expect(messages.first?.text == "hello")
    #expect(messages.first?.complete == true)
    #expect(messages.first?.partCount == 1)

    let storedThread = try await store.thread(id: "t_abc")
    #expect(storedThread == info)
    let threads = try await store.threads()
    #expect(threads.first?.id == "main")
    #expect(threads.contains(where: { $0.id == "t_abc" }))
    let main = try await store.thread(id: "main")
    #expect(main == ThreadInfo.main)

    let openQuestions = try await store.questions(thread: "main", openOnly: true)
    #expect(openQuestions.count == 1)
    #expect(openQuestions.first?.id == "0123456789")

    let reaction = try await store.reaction(thread: "main", message: "m1")
    #expect(reaction?.emoji == "👍")

    let readCursor = try await store.readCursor(thread: "main")
    #expect(readCursor == 4)

    // A replayed batch stores nothing and cannot move the checkpoint backwards.
    let replay = try await store.commit([
        messageEvent(1, id: "m1", text: "hello"),
        .read(ReadEvent(cursor: 5, thread: "main", upTo: 4)),
    ], safeCheckpoint: 1)
    #expect(replay.stored.isEmpty)
    #expect(replay.duplicates == [1, 5])
    #expect(replay.checkpoint == 5)
}

@Test func questionAndReactionLatestEventWins() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    _ = try await store.commit([
        .question(QuestionEvent(
            cursor: 1, thread: "main", id: "0123456789", prompt: "Which?",
            options: [QuestionOption(id: .a, label: "One"), QuestionOption(id: .b, label: "Two")],
            expiresAt: "2026-12-11T11:00:00Z", state: .open
        )),
        .question(QuestionEvent(
            cursor: 2, thread: "main", id: "0123456789", prompt: "Which?",
            options: [QuestionOption(id: .a, label: "One"), QuestionOption(id: .b, label: "Two")],
            expiresAt: "2026-12-11T11:00:00Z", state: .answered, answer: .b
        )),
        .reaction(ReactionEvent(cursor: 3, thread: "main", message: "m1", emoji: "👍")),
        .reaction(ReactionEvent(cursor: 4, thread: "main", message: "m1", emoji: nil)),
    ], safeCheckpoint: 4)

    let questions = try await store.questions(thread: "main")
    #expect(questions.count == 1)
    #expect(questions.first?.state == .answered)
    #expect(questions.first?.answer == .b)
    let open = try await store.questions(thread: "main", openOnly: true)
    #expect(open.isEmpty)

    let reaction = try await store.reaction(thread: "main", message: "m1")
    #expect(reaction?.emoji == nil)
    #expect(reaction?.cursor == 4)
}

@Test func splitMessageJoinsPartsAndFlagsIncomplete() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    _ = try await store.commit([messageEvent(
        1, id: "split", role: .assistant, text: "Hello ", part: MessagePart(index: 0, count: 2)
    )], safeCheckpoint: 1)
    var stored = try await store.messages(thread: "main")
    #expect(stored.count == 1)
    #expect(stored.first?.text == "Hello ")
    #expect(stored.first?.complete == false)
    #expect(stored.first?.receivedParts == 1)
    #expect(stored.first?.partCount == 2)

    _ = try await store.commit([messageEvent(
        2, id: "split", role: .assistant, text: "world", part: MessagePart(index: 1, count: 2)
    )], safeCheckpoint: 2)
    stored = try await store.messages(thread: "main")
    #expect(stored.first?.text == "Hello world")
    #expect(stored.first?.complete == true)
    #expect(stored.first?.receivedParts == 2)

    let joined = try await store.message(thread: "main", id: "split")
    #expect(joined?.text == "Hello world")
    #expect(joined?.complete == true)
}

@Test func refusedMiddleCursorDoesNotAdvanceCheckpoint() async throws {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("pedellus-store-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { removeStore(directory) }
    let path = directory.appendingPathComponent("state.sqlite").path

    // The transport refuses cursor 8, stores 7 and 9, and may only resume from 7.
    let first = try DurableStore(path: path)
    let outcome = try await first.commit(
        [messageEvent(7, id: "m7"), messageEvent(9, id: "m9")], safeCheckpoint: 7
    )
    #expect(outcome.stored == [7, 9])
    #expect(outcome.checkpoint == 7)
    await first.close()

    let reopened = try DurableStore(path: path)
    let afterRelaunch = try await reopened.checkpoint()
    #expect(afterRelaunch == 7)
    let ids = try await reopened.messages(thread: "main").map(\.id)
    #expect(ids == ["m7", "m9"])

    // The replay sends the refused cursor again; only then may the checkpoint pass it.
    let second = try await reopened.commit([messageEvent(8, id: "m8")], safeCheckpoint: 8)
    #expect(second.checkpoint == 8)
    let all = try await reopened.messages(thread: "main").map(\.id)
    #expect(all == ["m7", "m8", "m9"])
    await reopened.close()
}

@Test func checkpointMustNameAStoredCursor() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    do {
        _ = try await store.commit([messageEvent(1, id: "m1")], safeCheckpoint: 2)
        Issue.record("a checkpoint above stored data must be refused")
    } catch let error as StoreError {
        #expect(error == .invalidArgument("safeCheckpoint"))
    }
    let failedClosed = await store.isFailedClosed
    #expect(failedClosed)
    let checkpoint = try await store.checkpoint()
    #expect(checkpoint == 0)

    do {
        _ = try await store.commit([messageEvent(3, id: "m3")], safeCheckpoint: 3)
        Issue.record("writes stay refused after a failed transaction")
    } catch let error as StoreError {
        #expect(error == .unavailable)
    }

    // A separate checkpoint operation may not name a cursor either.
    let (other, otherDirectory) = try makeStore()
    defer { removeStore(otherDirectory) }
    do {
        _ = try await other.advanceSafeCheckpoint(to: 4)
        Issue.record("a checkpoint must name a stored cursor")
    } catch let error as StoreError {
        #expect(error == .invalidArgument("safeCheckpoint"))
    }
}

@Test func outboxKeepsOriginalKeyAndSettles() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    let queued = try await store.enqueueSend(key: "k1", thread: "main", text: "hi", createdAt: 1)
    #expect(queued.state == .queued)
    #expect(queued.attachments == nil)

    try await store.markSendSent(key: "k1")
    let sent = try await store.outbox(thread: "main")
    #expect(sent.count == 1)
    #expect(sent.first?.state == .sent)

    let echo = try await store.commit(
        [messageEvent(1, id: "m1", text: "hi", key: "k1")], safeCheckpoint: 1
    )
    #expect(echo.outboxUpdates.map(\.state) == [.admitted])

    let settled = try await store.commit([.settled(SettledEvent(
        cursor: 2, thread: "main", key: "k1", outcome: .failed, reason: .quota
    ))], safeCheckpoint: 2)
    #expect(settled.outboxUpdates.map(\.state) == [.failed])
    #expect(settled.outboxUpdates.first?.failureReason == .quota)

    // The original key survives: enqueuing it again never resurrects or rewrites it.
    let again = try await store.enqueueSend(key: "k1", thread: "main", text: "changed")
    #expect(again.state == .failed)
    #expect(again.text == "hi")

    // A settle for another thread's key never touches this row.
    _ = try await store.commit([.settled(SettledEvent(
        cursor: 3, thread: "t_other", key: "k1", outcome: .answered
    ))], safeCheckpoint: 3)
    let unchanged = try await store.send(key: "k1")
    #expect(unchanged?.state == .failed)

    try await store.deleteSend(key: "k1")
    let deleted = try await store.send(key: "k1")
    #expect(deleted == nil)
}

@Test func retentionStaysBoundedAndKeepsTheCheckpointFence() async throws {
    let (store, directory) = try makeStore(retention: StoreRetention(totalEvents: 3, messagesPerThread: 2))
    defer { removeStore(directory) }

    _ = try await store.commit(
        [1, 2, 3, 4].map { messageEvent(Int64($0), id: "m\($0)") }, safeCheckpoint: 4
    )
    let count = try await store.eventCount()
    #expect(count <= 3)
    let ids = try await store.messages(thread: "main").map(\.id)
    #expect(ids == ["m3", "m4"])

    // Data above the checkpoint is never pruned, and committing it does not move the fence.
    let later = try await store.commit([messageEvent(6, id: "m6")])
    #expect(later.checkpoint == 4)
    let visible = try await store.messages(thread: "main").map(\.id)
    #expect(visible.contains("m6"))
    let events = try await store.events(thread: "main")
    #expect(events.contains(where: { $0.cursor == 6 }))

    // Advancing the fence by hand lets retention catch up.
    let advanced = try await store.advanceSafeCheckpoint(to: 6)
    #expect(advanced == 6)
    _ = try await store.prune()
    let after = try await store.eventCount()
    #expect(after <= 3)
}

@Test func incompleteSplitIsNeverPruned() async throws {
    let (store, directory) = try makeStore(retention: StoreRetention(totalEvents: 1, messagesPerThread: 1))
    defer { removeStore(directory) }

    _ = try await store.commit([
        messageEvent(1, id: "split", role: .assistant, text: "part one ", part: MessagePart(index: 0, count: 2)),
        messageEvent(2, id: "whole", text: "whole message"),
    ], safeCheckpoint: 2)

    // The incomplete split keeps both its projection and its log rows even under pressure.
    let messages = try await store.messages(thread: "main")
    #expect(messages.contains(where: { $0.id == "split" && !$0.complete }))
    let stored = try await store.events(thread: "main")
    #expect(stored.contains(where: { $0.cursor == 1 }))
}

@Test func draftsAndResetBehave() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    try await store.setDraft(thread: "main", text: "half written")
    let draft = try await store.draft(thread: "main")
    #expect(draft == "half written")

    try await store.setDraft(thread: "main", text: "")
    let cleared = try await store.draft(thread: "main")
    #expect(cleared == nil)

    do {
        try await store.setDraft(thread: "main", text: String(repeating: "a", count: 65_537))
        Issue.record("an oversized draft must be refused")
    } catch let error as StoreError {
        #expect(error == .tooLarge("draft"))
    }

    _ = try await store.commit([
        messageEvent(1, id: "m1", role: .user, text: "hi", key: "k1"),
        .settled(SettledEvent(cursor: 2, thread: "main", key: "k1", outcome: .failed, reason: .model)),
    ], safeCheckpoint: 2)
    _ = try await store.retrySend(key: "k1", newKey: "k2")
    try await store.setDraft(thread: "main", text: "draft")
    try await store.setViewMark(thread: "main", cursor: 2)

    // A new pairing must not inherit anything, including superseded settlements.
    try await store.resetAll()
    let checkpoint = try await store.checkpoint()
    #expect(checkpoint == 0)
    let events = try await store.events(thread: "main")
    #expect(events.isEmpty)
    let outbox = try await store.outbox()
    #expect(outbox.isEmpty)
    let settlements = try await store.settlements(thread: "main")
    #expect(settlements.isEmpty)
    let drafts = try await store.draft(thread: "main")
    #expect(drafts == nil)
    let viewMark = try await store.viewMark(thread: "main")
    #expect(viewMark == nil)

    // Replaying the same key after resetAll starts clean (not stuck superseded).
    _ = try await store.commit([
        messageEvent(1, id: "m1", role: .user, text: "hi", key: "k1"),
        .settled(SettledEvent(cursor: 2, thread: "main", key: "k1", outcome: .failed, reason: .model)),
    ], safeCheckpoint: 2)
    let resumed = try await store.checkpoint()
    #expect(resumed == 2)
    let replayed = try await store.settlements(thread: "main")
    #expect(replayed.count == 1)
    #expect(replayed[0].superseded == false)
}

@Test func helloIsCachedForTheNextLaunch() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    let empty = try await store.cachedHello()
    #expect(empty == nil)

    let hello = HelloResult(
        device: "iPhone", agent: "Pedellus", head: 9,
        commands: [CommandInfo(name: "new", summary: "Reset the context", usage: "Usage: /new")],
        presets: [PresetInfo(name: "opus", label: "Opus", model: "openai/gpt-5", thinking: "high")],
        uploads: true, voice: true, voicePreset: "opus"
    )
    try await store.cacheHello(hello)
    let cached = try await store.cachedHello()
    #expect(cached == hello)
}

@Test func viewMarksOnlyRise() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    try await store.setViewMark(thread: "main", cursor: 5)
    try await store.setViewMark(thread: "main", cursor: 3)
    let mark = try await store.viewMark(thread: "main")
    #expect(mark == 5)
}

@Test func eventsReadBackOnlyKnownFields() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    _ = try await store.commit([
        messageEvent(1, id: "m1", text: "hello"),
        .divider(DividerEvent(cursor: 2, thread: "main", at: "2026-12-11T10:00:00Z", reason: .new)),
    ], safeCheckpoint: 2)

    let events = try await store.events(thread: "main")
    #expect(events.count == 2)
    #expect(events.map(\.kind) == ["message", "divider"])
    guard case .divider(let divider)? = events.last else {
        Issue.record("expected the divider")
        return
    }
    #expect(divider.reason == .new)
}

@Test func voiceForkRequiresFreshEchoAfterReset() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }
    #expect(try await store.callForkPoint(thread: "main") == .plainThread)
    _ = try await store.commit([
        messageEvent(1, id: "before", key: "old"),
        .divider(.init(cursor: 2, thread: "main", at: "2026-12-11T10:01:00Z", reason: .new)),
        messageEvent(3, id: "late", role: .assistant, key: "old")
    ], safeCheckpoint: 3)
    #expect(try await store.callForkPoint(thread: "main") == .noAnswerAfterNewContext)
    _ = try await store.commit([
        messageEvent(4, id: "after", key: "fresh"),
        messageEvent(5, id: "answer", role: .assistant, key: "fresh"),
        messageEvent(6, id: "later", role: .assistant, key: "old")
    ], safeCheckpoint: 6)
    #expect(try await store.callForkPoint(thread: "main") == .fork(.init(thread: "main", messageId: "answer")))
    await store.close()
}

@Test func retryReplacesOnlyRefusedSendsAndKeepsFiles() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }
    let file = "f_" + String(repeating: "a", count: 22)
    try await store.enqueueSend(key: "first", thread: "main", text: "", attachments: [file])
    try await store.markSendSent(key: "first")
    #expect(try await store.retrySend(key: "first", newKey: "second") == .stale)
    #expect(try await store.discardSend(key: "first") == .stale)
    try await store.failSend(key: "first")
    try await store.setDraft(thread: "main", text: "separate draft")
    _ = try await store.retrySend(key: "first", newKey: "second")
    #expect(try await store.send(key: "first") == nil)
    #expect(try await store.send(key: "second")?.attachments == [file])
    #expect(try await store.draft(thread: "main") == "separate draft")
    try await store.failSend(key: "second")
    #expect(try await store.discardSend(key: "second") == .discarded)
    await store.close()
}

@Test func echoedModelFailureSupersedesOnRetryAndRefusesDiscardOrSpentFiles() async throws {
    let (store, directory) = try makeStore()
    defer { removeStore(directory) }

    // Echoed text message that dies with model failure.
    try await store.enqueueSend(key: "k1", thread: "main", text: "summarize")
    _ = try await store.commit([
        messageEvent(1, id: "send:k1", role: .user, text: "summarize", key: "k1"),
        .settled(SettledEvent(cursor: 2, thread: "main", key: "k1", outcome: .failed, reason: .model)),
    ], safeCheckpoint: 2)

    let before = try await store.settlements(thread: "main")
    #expect(before.count == 1)
    #expect(before[0].outcome == .failed)
    #expect(before[0].failureReason == .model)
    #expect(before[0].superseded == false)

    // Discard is refused for an echoed durable message.
    #expect(try await store.discardSend(key: "k1") == .stale)
    #expect(try await store.send(key: "k1")?.state == .failed)

    // Retry replaces k1 with k2 and marks k1's settlement superseded; a second retry is stale.
    guard case .queued(let retried) = try await store.retrySend(key: "k1", newKey: "k2") else {
        Issue.record("expected retrySend to queue k2")
        return
    }
    #expect(retried.key == "k2")
    #expect(retried.text == "summarize")
    #expect(try await store.send(key: "k1") == nil)
    #expect(try await store.settlements(thread: "main").first(where: { $0.key == "k1" })?.superseded == true)
    #expect(try await store.retrySend(key: "k1", newKey: "k3") == .stale)

    // Cross-device model death (echoed + settled with no local outbox row) is also retriable once.
    _ = try await store.commit([
        messageEvent(3, id: "send:remote1", role: .user, text: "from mac", key: "remote1"),
        .settled(SettledEvent(cursor: 4, thread: "main", key: "remote1", outcome: .failed, reason: .rateLimit)),
    ], safeCheckpoint: 4)
    #expect(try await store.recoverableSendThread(key: "remote1") == "main")
    guard case .queued(let remoteRetry) = try await store.retrySend(key: "remote1", newKey: "remote2") else {
        Issue.record("expected cross-device retrySend to queue remote2")
        return
    }
    #expect(remoteRetry.text == "from mac")
    #expect(try await store.settlements(thread: "main").first(where: { $0.key == "remote1" })?.superseded == true)
    #expect(try await store.recoverableSendThread(key: "remote1") == nil)

    // Echoed message with attachments (spent uploads) refuses retry.
    let file = "f_" + String(repeating: "b", count: 22)
    try await store.enqueueSend(key: "withfile", thread: "main", text: "look", attachments: [file])
    _ = try await store.commit([
        .message(MessageEvent(
            cursor: 5, thread: "main", id: "send:withfile", role: .user, text: "look",
            at: "2026-12-11T10:05:00Z", key: "withfile",
            attachments: [AttachmentInfo(id: file, name: "pic.png", type: "image/png", size: 10, kind: .image)]
        )),
        .settled(SettledEvent(cursor: 6, thread: "main", key: "withfile", outcome: .failed, reason: .model)),
    ], safeCheckpoint: 6)
    #expect(try await store.retrySend(key: "withfile", newKey: "withfile2") == .stale)
    #expect(try await store.discardSend(key: "withfile") == .stale)

    await store.close()
}

@Test func migratesV1SettledEventsIntoSettlementsTable() async throws {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("pedellus-store-v1-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { removeStore(directory) }
    let path = directory.appendingPathComponent("durable.sqlite").path

    // Seed a v1 database with a stored `settled` event and no `settlements` table.
    let raw = try SQLiteDatabase(path: path)
    try raw.exec(
        """
        CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
        INSERT INTO meta(key, value) VALUES('schema_version', '1');
        CREATE TABLE durable_events (
            cursor INTEGER PRIMARY KEY NOT NULL CHECK (cursor > 0),
            event TEXT NOT NULL, thread TEXT, message_id TEXT, part_count INTEGER, json TEXT NOT NULL
        );
        """
    )
    let legacyEvent = DurableEvent.settled(
        SettledEvent(cursor: 7, thread: "main", key: "legacy1", outcome: .failed, reason: .model)
    )
    let settledJSON = String(decoding: try JSON.encode(legacyEvent.wireObject), as: UTF8.self)
    try raw.run(
        "INSERT INTO durable_events(cursor, event, thread, message_id, part_count, json) VALUES(7, 'settled', 'main', NULL, NULL, ?)",
        [.text(settledJSON)]
    )
    raw.close()

    // Reopening migrates v1 -> v2 and backfills `settlements` from `durable_events`.
    let store = try DurableStore(path: path)
    let rows = try await store.settlements(thread: "main")
    #expect(rows.count == 1)
    guard let first = rows.first else {
        await store.close()
        return
    }
    #expect(first.key == "legacy1")
    #expect(first.outcome == .failed)
    #expect(first.failureReason == .model)
    #expect(first.superseded == false)
    await store.close()
}

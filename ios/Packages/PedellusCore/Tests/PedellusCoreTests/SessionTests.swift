import Foundation
import Testing
@testable import PedellusCore

// Synthetic session tests: no network, no gateway, no simulator and no sleeping waits. Frames are
// delivered through a fake channel; deadlines fire only when a test says so.

// -- Wire fixtures --------------------------------------------------------------------------

private func wire(_ object: [String: Any]) -> Data {
    (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
}

private func json(_ frame: Data) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: frame)) as? [String: Any] ?? [:]
}

private func number(_ object: [String: Any], _ key: String) -> Int64? {
    (object[key] as? NSNumber)?.int64Value
}

private func helloReply(_ id: String, head: Int64?, agent: String = "Pedellus") -> Data {
    var object: [String: Any] = [
        "type": "res", "id": id, "ok": true, "v": 2, "device": "iPhone", "agent": agent,
        "commands": [], "presets": [], "uploads": false,
    ]
    object["head"] = head.map { $0 as Any } ?? NSNull()
    return wire(object)
}

private func threadsReply(_ id: String, _ list: [[String: Any]] = []) -> Data {
    wire(["type": "res", "id": id, "ok": true, "threads": list])
}

private func threadInfo(_ id: String, title: String = "Thread", archived: Bool = false) -> [String: Any] {
    [
        "id": id, "title": title, "archived": archived,
        "createdAt": "2026-12-11T10:00:00Z", "lastAt": "2026-12-11T10:05:00Z",
    ]
}

private func message(
    cursor: Int64, role: String = "assistant", text: String = "text", id: String = "m", key: String? = nil
) -> Data {
    var object: [String: Any] = [
        "type": "event", "event": "message", "cursor": cursor, "thread": "main", "id": id,
        "role": role, "text": text, "at": "2026-12-11T10:00:00Z",
    ]
    if let key { object["key"] = key }
    return wire(object)
}

private func settled(
    cursor: Int64, key: String, outcome: String = "answered", reason: String? = nil
) -> Data {
    var object: [String: Any] = [
        "type": "event", "event": "settled", "cursor": cursor, "thread": "main",
        "key": key, "outcome": outcome,
    ]
    if let reason { object["reason"] = reason }
    return wire(object)
}

/// The end-of-batch marker the gateway sends after a `hello` replay: `main`'s status.
private func status(state: String = "idle", thread: String = "main") -> Data {
    wire(["type": "event", "event": "status", "thread": thread, "state": state])
}

private func unknownDurable(cursor: Int64) -> Data {
    wire(["type": "event", "event": "mystery", "cursor": cursor, "thread": "main"])
}

// -- Doubles ---------------------------------------------------------------------------------

/// Fires only the sleeps at or below its current limit; every longer sleep waits until the test
/// tears the session down. That is what keeps replay, outbox and deadline behaviour deterministic
/// without a single sleep in a test body.
private final class SchedulerSwitch: SessionScheduler, @unchecked Sendable {
    private let lock = NSLock()
    private var limit: Duration = .zero

    func set(_ duration: Duration) {
        lock.lock()
        limit = duration
        lock.unlock()
    }

    func sleep(for duration: Duration) async throws {
        let fires = lock.withLock { duration <= limit }
        guard fires else {
            try await Task.sleep(for: .seconds(86_400))
            return
        }
    }
}

private struct DeadlineError: Error {}

private func withDeadline<T: Sendable>(
    seconds: Double = 5, _ body: @escaping @Sendable () async -> T
) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
        group.addTask { await body() }
        group.addTask {
            try await Task.sleep(for: .seconds(seconds))
            throw DeadlineError()
        }
        // The first task to finish decides; a cancelled sleep returns immediately.
        let value = try await group.next()
        group.cancelAll()
        guard let value else { throw DeadlineError() }
        return value
    }
}

/// One in-memory socket: frames in from the test, frames out from the session.
private final class FakeChannel: SessionChannel, @unchecked Sendable {
    private let lock = NSLock()
    private var inbox: [Result<Data, SessionClosed>] = []
    private var inboxWaiter: CheckedContinuation<Data, any Error>?
    private var sentFrames: [Data] = []
    private var sentWaiter: CheckedContinuation<Data, Never>?
    private var code: Int?

    func send(_ frame: Data) async throws {
        let waiter = lock.withLock {
            let waiter = sentWaiter
            if waiter == nil { sentFrames.append(frame) }
            sentWaiter = nil
            return waiter
        }
        waiter?.resume(returning: frame)
    }

    func receive() async throws -> Data {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, any Error>) in
            lock.lock()
            let next = inbox.isEmpty ? nil : inbox.removeFirst()
            if next == nil { inboxWaiter = continuation }
            lock.unlock()
            guard let next else { return }
            switch next {
            case .success(let frame): continuation.resume(returning: frame)
            case .failure(let closed): continuation.resume(throwing: closed)
            }
        }
    }

    func close(code: Int) async {
        let waiter = lock.withLock {
            self.code = code
            let waiter = inboxWaiter
            inboxWaiter = nil
            return waiter
        }
        waiter?.resume(throwing: SessionClosed(code: code))
    }

    func deliver(_ frame: Data) {
        deliver(.success(frame))
    }

    func deliver(closed code: Int?) {
        deliver(.failure(SessionClosed(code: code)))
    }

    private func deliver(_ result: Result<Data, SessionClosed>) {
        lock.lock()
        let waiter = inboxWaiter
        if waiter == nil { inbox.append(result) }
        inboxWaiter = nil
        lock.unlock()
        guard let waiter else { return }
        switch result {
        case .success(let frame): waiter.resume(returning: frame)
        case .failure(let closed): waiter.resume(throwing: closed)
        }
    }

    var closedWith: Int? {
        lock.lock()
        defer { lock.unlock() }
        return code
    }

    /// The next frame the session wrote.
    func nextSent() async -> Data {
        await withCheckedContinuation { continuation in
            lock.lock()
            let next = sentFrames.isEmpty ? nil : sentFrames.removeFirst()
            if next == nil { sentWaiter = continuation }
            lock.unlock()
            guard let next else { return }
            continuation.resume(returning: next)
        }
    }
}

private final class FakeTransport: SessionTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var channels: [FakeChannel] = []
    private var waiter: CheckedContinuation<FakeChannel, Never>?
    private var connections = 0
    private var request: URLRequest?

    func connect(_ request: URLRequest) async throws -> any SessionChannel {
        let channel = FakeChannel()
        let waiter = lock.withLock {
            connections += 1
            self.request = request
            let waiter = self.waiter
            if waiter == nil { channels.append(channel) }
            self.waiter = nil
            return waiter
        }
        waiter?.resume(returning: channel)
        return channel
    }

    /// One connected channel, in connection order.
    func nextChannel() async -> FakeChannel {
        await withCheckedContinuation { continuation in
            lock.lock()
            let next = channels.isEmpty ? nil : channels.removeFirst()
            if next == nil { waiter = continuation }
            lock.unlock()
            guard let next else { return }
            continuation.resume(returning: next)
        }
    }

    var connectCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return connections
    }

    /// The request that opened the newest connection.
    var lastRequest: URLRequest? {
        lock.lock()
        defer { lock.unlock() }
        return request
    }
}

// -- Harness ---------------------------------------------------------------------------------

@MainActor
private final class SessionHarness {
    let store: DurableStore
    let directory: URL
    let transport: FakeTransport
    let credential: PairCredential
    let scheduler: SchedulerSwitch
    let session: GatewaySession

    init(policy: SessionPolicy = SessionPolicy()) throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("pedellus-session-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let store = try DurableStore(path: directory.appendingPathComponent("state.sqlite").path)
        let transport = FakeTransport()
        let scheduler = SchedulerSwitch()
        let credential = try PairCredential(
            origin: try GatewayOrigin(parsing: "https://gateway.example"),
            token: String(repeating: "a", count: 43),
            label: "iPhone"
        )
        self.directory = directory
        self.store = store
        self.transport = transport
        self.scheduler = scheduler
        self.credential = credential
        self.session = GatewaySession(
            credential: credential, store: store, transport: transport,
            scheduler: scheduler, policy: policy
        )
    }

    func shutdown() async {
        session.stop()
        await store.close()
        try? FileManager.default.removeItem(at: directory)
    }

    func nextFrame(_ channel: FakeChannel) async throws -> [String: Any] {
        let data = try await withDeadline { await channel.nextSent() }
        return json(data)
    }

    /// Let the session's own tasks run without a sleeping wait.
    func settle(_ rounds: Int = 50) async {
        for _ in 0..<rounds { await Task.yield() }
    }

    func waitFor(_ condition: () async -> Bool, rounds: Int = 500) async -> Bool {
        for _ in 0..<rounds {
            if await condition() { return true }
            await Task.yield()
        }
        return false
    }

    /// Connect, answer `hello` with `head`, finish the replay and answer the thread list.
    @discardableResult
    func open(head: Int64? = nil, threads: [[String: Any]] = []) async throws -> FakeChannel {
        session.start()
        let transport = self.transport
        let channel = try await withDeadline { await transport.nextChannel() }
        let hello = try await nextFrame(channel)
        channel.deliver(helloReply(hello["id"] as? String ?? "", head: head))
        channel.deliver(status())
        let list = try await nextFrame(channel)
        channel.deliver(threadsReply(list["id"] as? String ?? "", threads))
        #expect(await waitFor { session.state == .open })
        return channel
    }
}

// -- Tests -----------------------------------------------------------------------------------

@Test @MainActor func replaysAndAcksOnlyWhatItCommitted() async throws {
    let h = try SessionHarness()
    let transport = h.transport
    h.session.start()
    let channel = try await withDeadline { await transport.nextChannel() }

    // The stream request is the paired origin's own socket, authenticated by the device cookie only.
    #expect(transport.lastRequest?.url?.absoluteString == "wss://gateway.example/v1/stream")
    #expect(transport.lastRequest?.value(forHTTPHeaderField: "Cookie") == "durable_device=\(h.credential.token)")

    // A first connection has no resume cursor.
    let hello = try await h.nextFrame(channel)
    #expect(hello["op"] as? String == "hello")
    #expect(number(hello, "v") == 2)
    #expect((hello["cursor"] as? NSNull) != nil)

    channel.deliver(helloReply(hello["id"] as? String ?? "", head: 2))
    channel.deliver(message(cursor: 1, text: "one", id: "m1"))
    channel.deliver(message(cursor: 2, text: "two", id: "m2"))
    channel.deliver(status())

    // The ack names exactly the committed cursor, and comes after the commit.
    let ack = try await h.nextFrame(channel)
    #expect(ack["op"] as? String == "ack")
    #expect(number(ack, "cursor") == 2)

    let list = try await h.nextFrame(channel)
    #expect(list["op"] as? String == "threads")
    channel.deliver(threadsReply(list["id"] as? String ?? "", [threadInfo("t_abc", title: "Fork")]))
    #expect(await h.waitFor { h.session.state == .open })

    let checkpoint = try await h.store.checkpoint()
    #expect(checkpoint == 2)
    let texts = try await h.store.messages(thread: "main").map(\.text)
    #expect(texts == ["one", "two"])
    let merged = try await h.store.thread(id: "t_abc")
    #expect(merged?.title == "Fork")
    let cachedHello = try await h.store.cachedHello()
    #expect(cachedHello?.agent == "Pedellus")

    await h.shutdown()
}

@Test @MainActor func refusedUnknownEventFencesAcksBelowIt() async throws {
    let h = try SessionHarness()
    let transport = h.transport
    h.session.start()
    let channel = try await withDeadline { await transport.nextChannel() }
    let hello = try await h.nextFrame(channel)

    channel.deliver(helloReply(hello["id"] as? String ?? "", head: 9))
    channel.deliver(message(cursor: 1, text: "one", id: "m1"))
    // A durable kind this build does not know: never stored, never acked past.
    channel.deliver(unknownDurable(cursor: 7))
    channel.deliver(message(cursor: 9, text: "three", id: "m3"))
    channel.deliver(status())

    let ack = try await h.nextFrame(channel)
    #expect(ack["op"] as? String == "ack")
    #expect(number(ack, "cursor") == 1)

    let list = try await h.nextFrame(channel)
    channel.deliver(threadsReply(list["id"] as? String ?? ""))
    #expect(await h.waitFor { h.session.state == .open })

    let checkpoint = try await h.store.checkpoint()
    #expect(checkpoint == 1)
    let texts = try await h.store.messages(thread: "main").map(\.text)
    #expect(texts == ["one", "three"])

    await h.shutdown()
}

@Test @MainActor func malformedDurableEventIsRefusedNotStored() async throws {
    let h = try SessionHarness()
    let transport = h.transport
    h.session.start()
    let channel = try await withDeadline { await transport.nextChannel() }
    let hello = try await h.nextFrame(channel)

    channel.deliver(helloReply(hello["id"] as? String ?? "", head: 2))
    // A known durable kind with a cursor but missing required fields: never stored, never acked past.
    channel.deliver(wire(["type": "event", "event": "message", "cursor": 1, "thread": "main"]))
    channel.deliver(message(cursor: 2, text: "two", id: "m2"))
    channel.deliver(status())

    // Nothing below the refused cursor is ackable, so this stream never acks at all.
    let next = try await h.nextFrame(channel)
    #expect(next["op"] as? String == "threads")
    channel.deliver(threadsReply(next["id"] as? String ?? ""))
    #expect(await h.waitFor { h.session.state == .open })

    let checkpoint = try await h.store.checkpoint()
    #expect(checkpoint == 0)
    let texts = try await h.store.messages(thread: "main").map(\.text)
    #expect(texts == ["two"])

    await h.shutdown()
}

@Test @MainActor func requestWithoutReplyIsUnknownNotSuccess() async throws {
    let h = try SessionHarness()
    _ = try await h.open()
    // Only the 10 s request deadline fires; the 25 s ping interval still waits.
    h.scheduler.set(.seconds(10))

    let outcome = await h.session.request(.tasks(id: "rq1", thread: "main"))
    #expect(outcome == .unknown(.timedOut))
    #expect(h.session.state == .open)

    // A control is never resent on an unknown outcome: nothing more is written.
    await h.settle()
    await h.shutdown()
}

@Test @MainActor func uncertainSendKeepsItsKeyAcrossReconnect() async throws {
    var policy = SessionPolicy()
    policy.jitter = { 1 }
    let h = try SessionHarness(policy: policy)
    // The 1 s reconnect delay fires; the 10 s request deadline and the 25 s ping do not.
    h.scheduler.set(.seconds(1))

    let queued = try await h.session.enqueue(text: "hello")
    #expect(queued.state == .queued)
    #expect(queued.key.count == 32)

    let transport = h.transport
    h.session.start()
    let first = try await withDeadline { await transport.nextChannel() }
    let hello = try await h.nextFrame(first)
    first.deliver(helloReply(hello["id"] as? String ?? "", head: nil))
    first.deliver(status())
    let list = try await h.nextFrame(first)
    first.deliver(threadsReply(list["id"] as? String ?? ""))
    #expect(await h.waitFor { h.session.state == .open })

    let firstSend = try await h.nextFrame(first)
    #expect(firstSend["op"] as? String == "send")
    #expect(firstSend["key"] as? String == queued.key)
    #expect(firstSend["text"] as? String == "hello")

    // Written, no reply: the socket dies. The row is uncertain, not delivered.
    first.deliver(closed: 1_006)

    let second = try await withDeadline(seconds: 10) { await transport.nextChannel() }
    let helloAgain = try await h.nextFrame(second)
    #expect(helloAgain["op"] as? String == "hello")
    #expect((helloAgain["cursor"] as? NSNull) != nil)
    second.deliver(helloReply(helloAgain["id"] as? String ?? "", head: nil))
    second.deliver(status())
    let listAgain = try await h.nextFrame(second)
    second.deliver(threadsReply(listAgain["id"] as? String ?? ""))
    #expect(await h.waitFor { h.session.state == .open })

    // The resend carries the original idempotency key: a duplicate, never a second message.
    let resend = try await h.nextFrame(second)
    #expect(resend["op"] as? String == "send")
    #expect(resend["key"] as? String == queued.key)

    second.deliver(message(cursor: 1, role: "user", text: "hello", id: "m1", key: queued.key))
    second.deliver(settled(cursor: 2, key: queued.key))
    #expect(await h.waitFor { (try? await h.store.send(key: queued.key))?.state == .answered })

    await h.shutdown()
}

@Test @MainActor func archivedThreadIsReadOnly() async throws {
    let h = try SessionHarness()
    let archived = ThreadInfo(
        id: "t_old", title: "Old", archived: true,
        createdAt: "2026-12-01T10:00:00Z", lastAt: "2026-12-02T10:00:00Z"
    )
    _ = try await h.store.mergeThreads([archived])

    #expect(await h.session.canWrite(thread: "t_old") == false)
    #expect(await h.session.canWrite(thread: "main"))

    var refused = false
    do {
        _ = try await h.session.enqueue(text: "late", thread: "t_old")
    } catch GatewaySessionError.readOnly {
        refused = true
    }
    #expect(refused)
    let rows = try await h.store.outbox()
    #expect(rows.isEmpty)

    await h.shutdown()
}

@Test @MainActor func revokedDeviceStopsAndReportsIt() async throws {
    let h = try SessionHarness()
    let transport = h.transport
    h.session.start()
    let channel = try await withDeadline { await transport.nextChannel() }
    _ = try await h.nextFrame(channel)  // hello

    channel.deliver(closed: 4_401)
    #expect(await h.waitFor { h.session.state == .revoked })
    await h.settle()
    // No reconnect fight: nothing reconnects on a revoked device.
    #expect(transport.connectCount == 1)
    let hello = h.session.hello
    #expect(hello == nil)

    await h.shutdown()
}

@Test @MainActor func mediaAndVoiceRequestsAreAuthenticatedSameOrigin() async throws {
    let h = try SessionHarness()
    let id = "f_abcdefghijklmnopqrstuv"

    let media = h.session.mediaRequest(id: id)
    #expect(media?.url?.absoluteString == "https://gateway.example/v1/files/\(id)")
    #expect(media?.value(forHTTPHeaderField: "Cookie") == "durable_device=\(h.credential.token)")
    #expect(media?.httpShouldHandleCookies == false)

    let preview = h.session.mediaRequest(id: id, view: .preview)
    #expect(preview?.url?.absoluteString == "https://gateway.example/v1/files/\(id)?view=preview")

    #expect(h.session.mediaRequest(id: "not-a-file") == nil)

    let voice = h.session.voiceRequest()
    #expect(voice?.url?.scheme == "wss")
    #expect(voice?.url?.path == "/v1/voice")
    #expect(voice?.value(forHTTPHeaderField: "Cookie") == "durable_device=\(h.credential.token)")

    // A request the session owns is never written by the caller.
    let outcome = await h.session.request(.ack(id: "r1", cursor: 1))
    #expect(outcome == .notSent)

    await h.shutdown()
}

@Test @MainActor func retryAfterModelDeathSendsOnceAndClearsFailure() async throws {
    let h = try SessionHarness()
    var outboxNotifications: [String] = []
    h.session.onOutboxChange = { outboxNotifications.append($0) }
    let channel = try await h.open()

    let initial = try await h.session.enqueue(text: "try this", thread: "main")
    let firstSend = try await h.nextFrame(channel)
    #expect(firstSend["op"] as? String == "send")
    #expect(firstSend["key"] as? String == initial.key)
    channel.deliver(wire(["type": "res", "id": firstSend["id"] as? String ?? "", "ok": true, "duplicate": false]))
    channel.deliver(message(cursor: 1, role: "user", text: "try this", id: "send:\(initial.key)", key: initial.key))
    channel.deliver(settled(cursor: 2, key: initial.key, outcome: "failed", reason: "model"))

    #expect(await h.waitFor {
        (try? await h.store.settlements(thread: "main").first(where: { $0.key == initial.key }))?.outcome == .failed
    })

    // Discard is refused for an echoed model-death message.
    #expect(try await h.session.discardFailedSend(key: initial.key) == .stale)

    // Retry sends exactly once under a fresh key and supersedes the failed settlement.
    let outcome = try await h.session.retryFailedSend(key: initial.key)
    guard case .queued(let retried) = outcome else {
        Issue.record("expected retryFailedSend to queue a new send")
        return
    }
    #expect(retried.key != initial.key)
    #expect(outboxNotifications.contains("main"))
    #expect(try await h.store.send(key: initial.key) == nil)
    #expect(try await h.store.recoverableSendThread(key: initial.key) == nil)
    #expect(try await h.store.settlements(thread: "main").first(where: { $0.key == initial.key })?.superseded == true)
    #expect(try await h.session.retryFailedSend(key: initial.key) == .stale)

    // Committed durable events (cursors 1 and 2) trigger `ack` frames before the retry `send`.
    var secondSend: [String: Any] = [:]
    for _ in 0..<5 {
        let frame = try await h.nextFrame(channel)
        if frame["op"] as? String == "ack" { continue }
        secondSend = frame
        break
    }
    #expect(secondSend["op"] as? String == "send")
    #expect(secondSend["key"] as? String == retried.key)
    #expect(secondSend["text"] as? String == "try this")

    // When the retry succeeds, only the new key settles answered and the old key stays superseded.
    channel.deliver(wire(["type": "res", "id": secondSend["id"] as? String ?? "", "ok": true, "duplicate": false]))
    channel.deliver(message(cursor: 3, role: "user", text: "try this", id: "send:\(retried.key)", key: retried.key))
    channel.deliver(message(cursor: 4, role: "assistant", text: "recovered", id: "answer:4", key: retried.key))
    channel.deliver(settled(cursor: 5, key: retried.key, outcome: "answered"))

    #expect(await h.waitFor {
        (try? await h.store.settlements(thread: "main").first(where: { $0.key == retried.key }))?.outcome == .answered
    })
    let finalSettlements = try await h.store.settlements(thread: "main")
    #expect(finalSettlements.first(where: { $0.key == initial.key })?.superseded == true)
    #expect(finalSettlements.first(where: { $0.key == retried.key })?.superseded == false)

    await h.shutdown()
}

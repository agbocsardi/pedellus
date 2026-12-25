import Foundation
import Observation

/// What one foreground stream is doing. Only `open` accepts outbox writes; a caller may send
/// a request in any connected state (`.connecting`/`.replaying`/`.open`).
public enum ConnectionState: Sendable, Equatable {
    /// Not started, or stopped (background, or the owner disconnected).
    case idle
    case connecting
    /// A stream is replaying durable events; `hello` may have arrived already.
    case replaying
    /// Replay finished and the shared thread list was fetched: the stream accepts owner work.
    case open
    /// The socket closed on a network error or a protocol violation; a reconnect is scheduled.
    case offline
    /// The gateway refused this device's cookie (close 4401). Nothing reconnects: re-pair.
    case revoked
    /// The gateway speaks another protocol version (close 4426): update the app.
    case updateRequired
    /// Another stream for this device replaced this one (close 4409). Call `start()` to take over.
    case replaced
}

/// Why a written request has no known outcome. The gateway may or may not have acted.
public enum UnknownOutcome: Sendable, Equatable {
    /// The socket closed before the reply arrived.
    case streamClosed
    /// No reply within the request's deadline; the frame was written.
    case timedOut
}

/// The result of one request, matched to its own id and op.
public enum RequestOutcome: Sendable, Equatable {
    case ok(ResponseBody)
    case failed(WireErrorCode)
    /// Nothing was written: no connected socket, an invalid request, or a write the socket refused.
    /// Safe to retry, and an idempotency key may be reused.
    case notSent
    /// The frame was written and no reply arrived. Never retried blindly.
    case unknown(UnknownOutcome)
}

public enum GatewaySessionError: Error, Equatable, Sendable, CustomStringConvertible {
    /// The thread is archived: it is read-only, so nothing may be queued into it.
    case readOnly

    public var description: String {
        switch self {
        case .readOnly: return "the thread is archived and read-only"
        }
    }
}

/// Bounds and deadlines of one foreground session. Defaults are the protocol's (v2.md, Stream).
public struct SessionPolicy: Sendable {
    /// How long a caller's request waits for its reply before an unknown outcome is reported.
    /// `hello` has no deadline of its own: a silent stream is caught by the ping probe.
    public var requestTimeout: Duration = .seconds(10)
    /// One liveness probe while visible; the gateway replies to `ping`.
    public var pingInterval: Duration = .seconds(25)
    /// A probe with no reply closes the socket: the stream is dead even if it looks open.
    public var pingTimeout: Duration = .seconds(10)
    public var reconnectBaseSeconds: Double = 1
    public var reconnectMaxSeconds: Double = 30
    /// Events per replay batch: a full batch asks for the next one from its newest cursor.
    public var replayBatch: Int = Wire.Limit.replayBatch
    /// Durable events collected into one store commit while a replay streams in.
    public var replayWriteBatch: Int = 200
    /// Defensive cap on one server frame. Far above `Wire.Limit.frameBytes` on purpose: records
    /// stored before the gateway split long messages replay unchanged. A larger frame is not
    /// parsed and not stored, and acks stop below it.
    public var serverFrameBytes: Int = 16 * 1_024 * 1_024
    /// Multiplier applied to each reconnect delay; the default spreads 1 s → 30 s by ±25 %.
    public var jitter: @Sendable () -> Double = { 0.75 + Double.random(in: 0 ... 0.5) }

    public init() {}
}

/// Moves the store, and only the store, for one explicitly started foreground stream.
///
/// `GatewaySession` owns one WebSocket to `GET /v1/stream` on the paired origin: `hello` v2,
/// bounded replay batches, commit-before-ack with a refusal fence, outbox drain, a 25 s ping,
/// and 1 s → 30 s reconnect backoff. It never opens a socket by itself (call `start()`) and
/// never navigates, renders or decides authority: durable state is `DurableStore`'s, ephemeral
/// state is the caller's.
///
/// Use one session per paired device for the foreground lifetime of the app. Call `stop()` when
/// the app leaves the foreground and `start()` again when it returns: a fresh `hello` replays
/// from the committed checkpoint, so nothing durable is lost while the socket was closed.
@MainActor
@Observable
public final class GatewaySession {
    /// The connection state, for the header subtitle and for gating owner controls.
    public private(set) var state: ConnectionState = .idle
    public private(set) var threadVersions: [ThreadId: Int] = [:]
    /// The current `hello` result: identity, advertised commands, presets, uploads, voice.
    public private(set) var hello: HelloResult?

    /// A `hello` reply arrived, so every ephemeral value from the previous stream is stale:
    /// clear previews, statuses, activities, models and logins, then remember these capabilities.
    public var onHello: ((HelloResult) -> Void)?
    /// Durable events were committed in one store transaction. `outcome.outboxUpdates` carries
    /// the send rows this commit moved (admitted by the owner echo, or terminal by `settled`).
    public var onOutboxChange: ((ThreadId) -> Void)?
    public var onDurable: (([DurableEvent], CommitOutcome) -> Void)?
    /// One well-formed ephemeral event (`preview`/`status`/`activity`/`model`/`login`). Never
    /// persisted, and never a substitute for the durable event that follows.
    public var onEphemeral: ((EphemeralEvent) -> Void)?
    public var onStateChange: ((ConnectionState) -> Void)?

    private let credential: PairCredential
    private let store: DurableStore
    private let transport: any SessionTransport
    private let scheduler: any SessionScheduler
    private let policy: SessionPolicy

    private var channel: (any SessionChannel)?
    private var runID = 0
    private var connecting = false
    private var stopped = true
    private var attempt = 0
    private var requestCounter = 0
    private var pending: [String: PendingRequest] = [:]
    private var helloRequestID: String?
    private var helloTimeout: Task<Void, Never>?
    private var receiveTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var draining: Set<String> = []

    // Replay, refusal fence and acks. Everything here belongs to one socket except the stored
    // cursor: a reconnect replays from the checkpoint, refused events included, and re-fences
    // them there, so a stale ceiling never outlives the stream that set it.
    private var replaying = false
    private var replayComplete = false
    private var replayCount = 0
    private var replayCursor: Int64?
    private var helloCursor: Int64?
    private var replayHead: Int64?
    private var replayWrites: [DurableEvent] = []
    /// First refused cursor. A checkpoint must name a stored event strictly below it.
    private var floor: Int64?
    private var ackFrozen = false
    /// Highest cursor this session knows is stored; the base of every safe checkpoint.
    private var lastStoredCursor: Int64 = 0
    private var ackedCursor: Int64 = 0

    public init(
        credential: PairCredential,
        store: DurableStore,
        transport: any SessionTransport = URLSessionSessionTransport(),
        scheduler: any SessionScheduler = LiveSessionScheduler(),
        policy: SessionPolicy = SessionPolicy()
    ) {
        self.credential = credential
        self.store = store
        self.transport = transport
        self.scheduler = scheduler
        self.policy = policy
    }

    /// The paired gateway. Displayable; the device token behind it is not.
    public var origin: GatewayOrigin { credential.origin }

    /// The label the gateway knows this device by.
    public var deviceLabel: String { credential.label }

    // MARK: - Lifecycle

    /// Open the stream. Idempotent while a socket exists; a stopped or replaced session starts
    /// a fresh `hello` from the committed checkpoint.
    public func start() {
        guard channel == nil else { return }
        stopped = false
        attempt = 0
        if let reconnectTask {
            reconnectTask.cancel()
            self.reconnectTask = nil
        }
        Task { @MainActor [weak self] in await self?.connect() }
    }

    /// Close the stream for good: no reconnect, every pending reply resolved as unknown, every
    /// timer released. Durable state stays where the last commit left it.
    public func stop() {
        stopped = true
        if let reconnectTask {
            reconnectTask.cancel()
            self.reconnectTask = nil
        }
        let closing = detach()
        if let closing {
            Task { await closing.close(code: Wire.Close.normal) }
        }
        setState(.idle)
    }

    // MARK: - Requests

    /// Send one request and wait for exactly its reply.
    ///
    /// Replies are matched by request id and decoded as the request's own op, so a reply shaped
    /// for another op is a failure, never a success. A refusal (`ok: false`) is `.failed`.
    /// A written frame with no reply before `timeout` or before the socket closes is `.unknown`:
    /// the gateway may have acted, so the caller must not resend a control on that basis.
    ///
    /// `.hello` and `.ack` are the session's own: passing one here returns `.notSent`.
    public func request(_ request: ClientRequest, timeout: Duration? = nil) async -> RequestOutcome {
        switch request.op {
        case .hello, .ack:
            return .notSent
        default:
            return await sendRequest(request, timeout: timeout ?? policy.requestTimeout)
        }
    }

    // MARK: - Outbox

    /// Queue one owner message. The row is durable before this returns; the send itself continues
    /// on the open stream (watch `onDurable` or `drainOutbox`), so a caller never waits on a socket.
    ///
    /// The key is generated once here and is the gateway's idempotency key for the whole life of
    /// the send: every reconnect and relaunch resends the same key, and enqueuing again never
    /// changes it. An archived thread is read-only, so this throws `GatewaySessionError.readOnly`
    /// instead of queueing work the gateway would refuse.
    @discardableResult
    public func enqueue(
        text: String, thread: ThreadId = Wire.mainThread, attachments: [String]? = nil
    ) async throws -> StoredSend {
        guard await canWrite(thread: thread) else { throw GatewaySessionError.readOnly }
        let row = try await store.enqueueSend(
            key: Self.newSendKey(), thread: thread, text: text, attachments: attachments
        )
        Task { @MainActor [weak self] in await self?.drainOutbox(thread: thread) }
        return row
    }

    /// Retry one failed owner send: a fresh queued row under a new key, drained like any send.
    ///
    /// Handles both un-echoed refused sends and admitted turns that settled `failed` (when they
    /// have no spent attachments). An uncertain row (`.sent`), an already-retried failure, or an
    /// answered/aborted row returns `.stale` with nothing written. The owner's draft and picks
    /// are left untouched.
    ///
    /// The row is durable before this returns; the send continues on the open stream, or waits
    /// for the next one, exactly like `enqueue`.
    public func retryFailedSend(key: String) async throws -> SendRecoveryOutcome {
        guard let thread = try await store.recoverableSendThread(key: key) else { return .stale }
        guard await canWrite(thread: thread) else { throw GatewaySessionError.readOnly }
        let outcome = try await store.retrySend(key: key, newKey: Self.newSendKey())
        guard case .queued(let row) = outcome else { return outcome }
        onOutboxChange?(row.thread)
        Task { @MainActor [weak self] in await self?.drainOutbox(thread: row.thread) }
        return outcome
    }

    /// Discard one refused (un-echoed) owner send from this device. `.stale` when the row is gone,
    /// is not `.failed`, or was already echoed into the gateway's durable transcript.
    public func discardFailedSend(key: String) async throws -> SendRecoveryOutcome {
        let thread = try await store.send(key: key)?.thread
        let outcome = try await store.discardSend(key: key)
        if outcome == .discarded, let thread {
            onOutboxChange?(thread)
        }
        return outcome
    }

    /// Send every queued and uncertain send of this device, or of one thread, with its own key.
    ///
    /// Only `queued` (never written) and `sent` (written, outcome unknown) rows are sent. A
    /// refused row (`.failed`) is final and is never resent; `settled` ends a row through the
    /// durable event, not here. One drain per key at a time.
    public func drainOutbox(thread: ThreadId? = nil) async {
        guard state == .open, channel != nil else { return }
        let rows = (try? await store.outbox(thread: thread)) ?? []
        for row in rows where row.state == .queued || row.state == .sent {
            guard await canWrite(thread: row.thread), state == .open, !draining.contains(row.key) else { continue }
            draining.insert(row.key)
            await sendOutboxRow(row)
            draining.remove(row.key)
        }
    }

    /// Whether this thread accepts owner work: it is well-formed and not archived. A thread the
    /// store has not seen yet must wait for the next listing or durable thread event.
    public func canWrite(thread: ThreadId) async -> Bool {
        guard Wire.validThreadId(thread) else { return false }
        guard let info = try? await store.thread(id: thread) else { return false }
        return !info.archived
    }

    // MARK: - Authenticated same-origin requests

    /// Which representation of a stored file to fetch (v2.md, Files).
    public enum MediaView: String, Sendable, CaseIterable {
        case original
        case preview
        case artifact
    }

    /// `GET /v1/files/<id>` on the paired origin, carrying this device's cookie and nothing else.
    ///
    /// Set `view` to `.preview` for an image's display preview and `.artifact` for the sandboxed
    /// artifact body. The caller owns the `URLSession` (and must not attach this request's
    /// headers to anything else); the request never follows cookies from a shared store.
    /// `nil` for an id that is not a well-formed upload id.
    public func mediaRequest(id: String, view: MediaView = .original) -> URLRequest? {
        guard Wire.validUploadId(id) else { return nil }
        guard var components = URLComponents(url: credential.origin.url, resolvingAgainstBaseURL: false)
        else { return nil }
        components.path = "/v1/files/\(id)"
        if view != .original {
            components.queryItems = [URLQueryItem(name: "view", value: view.rawValue)]
        }
        guard let url = components.url, url.scheme == "https",
              url.host?.lowercased() == credential.origin.host else { return nil }
        return authenticated(url)
    }

    /// `GET /v1/voice` as a WebSocket upgrade on the paired origin: `webSocketTask(with:)` with
    /// this request. The call protocol itself (`docs/VOICE.md`) is the voice engine's.
    public func voiceRequest() -> URLRequest? {
        guard var components = URLComponents(url: credential.origin.url, resolvingAgainstBaseURL: false)
        else { return nil }
        components.path = "/v1/voice"
        components.scheme = "wss"
        guard let url = components.url, url.host?.lowercased() == credential.origin.host else { return nil }
        return authenticated(url)
    }

    // MARK: - Connection

    private func connect() async {
        guard !stopped, channel == nil, !connecting else { return }
        connecting = true
        defer { connecting = false }
        if let reconnectTask {
            reconnectTask.cancel()
            self.reconnectTask = nil
        }
        runID &+= 1
        let run = runID
        setState(.connecting)

        guard let request = streamRequest() else {
            // The credential's origin is validated at pairing, so this is unreachable: stop
            // rather than loop on a request that can never be built.
            stopped = true
            setState(.idle)
            return
        }
        let resume = (try? await store.checkpoint()) ?? 0
        guard run == runID, !stopped else { return }
        lastStoredCursor = resume
        ackedCursor = 0

        do {
            let opened = try await transport.connect(request)
            guard run == runID, !stopped else {
                Task { await opened.close(code: Wire.Close.normal) }
                return
            }
            channel = opened
            receiveLoop(run: run, channel: opened)
            pingLoop(run: run)
            requestHello(cursor: resume > 0 ? resume : nil)
        } catch {
            guard run == runID, !stopped else { return }
            setState(.offline)
            scheduleReconnect()
        }
    }

    /// `GET /v1/stream` upgraded to `wss:`, with this device's cookie as a request header.
    private func streamRequest() -> URLRequest? {
        guard var components = URLComponents(url: credential.origin.url, resolvingAgainstBaseURL: false)
        else { return nil }
        components.path = "/v1/stream"
        components.scheme = "wss"
        guard let url = components.url, url.host?.lowercased() == credential.origin.host else { return nil }
        return authenticated(url)
    }

    private func authenticated(_ url: URL) -> URLRequest {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
        // The one cookie this app has, set explicitly: no ambient cookie store can add or reuse one.
        request.httpShouldHandleCookies = false
        request.setValue("durable_device=\(credential.token)", forHTTPHeaderField: "Cookie")
        return request
    }

    private func requestHello(cursor: Int64?) {
        helloCursor = cursor
        replaying = false
        replayComplete = false
        replayCount = 0
        replayCursor = cursor
        replayHead = nil
        setState(.replaying)
        let request = ClientRequest.hello(id: nextRequestID(), cursor: cursor)
        helloRequestID = request.id
        helloTimeout?.cancel()
        let run = runID
        let scheduler = self.scheduler
        let deadline = policy.requestTimeout
        helloTimeout = Task { @MainActor [weak self] in
            do { try await scheduler.sleep(for: deadline) } catch { return }
            guard let self, self.runID == run, self.helloRequestID == request.id else { return }
            self.dropStream()
        }
        // The write is fire-and-forget: its reply is handled inline by the receive loop, so no
        // replayed event can overtake the state the reply establishes.
        Task { @MainActor [weak self] in
            guard let self, self.runID == run else { return }
            if await self.writeFrame(request) { return }
            guard self.runID == run else { return }
            self.helloRequestID = nil
        }
    }

    /// One `hello` reply, handled synchronously in wire order: everything after it is a replay.
    private func handleHelloResponse(_ object: [String: Any]) {
        let reply: ServerResponse
        do {
            reply = try WireDecoder.decodeResponse(object, expecting: .hello)
        } catch {
            // A reply the gateway did not shape as a hello: this stream is unusable.
            dropStream()
            return
        }
        guard case .ok(_, .hello(let result)) = reply else {
            // A refused `hello` (or a reply with no hello body): reconnect with backoff.
            dropStream()
            return
        }
        hello = result
        replaying = true
        replayComplete = false
        replayCount = 0
        replayCursor = helloCursor
        replayHead = result.head
        setState(.replaying)
        onHello?(result)
        Task { @MainActor [weak self] in
            guard let self else { return }
            _ = try? await self.store.cacheHello(result)
        }
    }

    private func scheduleReconnect() {
        guard !stopped, reconnectTask == nil else { return }
        let exponent = min(attempt, 5)
        let seconds = min(
            policy.reconnectBaseSeconds * pow(2, Double(exponent)), policy.reconnectMaxSeconds
        )
        attempt += 1
        let delay = max(seconds * policy.jitter(), 0.1)
        let scheduler = self.scheduler
        reconnectTask = Task { @MainActor [weak self] in
            do {
                try await scheduler.sleep(for: .seconds(delay))
            } catch {
                return
            }
            guard let self, !Task.isCancelled else { return }
            self.reconnectTask = nil
            await self.connect()
        }
    }

    /// The receive loop: one frame at a time, in wire order, on the main actor.
    private func receiveLoop(run: Int, channel: any SessionChannel) {
        receiveTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                let frame: Data
                do {
                    frame = try await channel.receive()
                } catch {
                    self?.closed(run: run, code: (error as? SessionClosed)?.code)
                    return
                }
                guard let self, run == self.runID, !Task.isCancelled else { return }
                await self.handle(frame, run: run)
            }
        }
    }

    private func pingLoop(run: Int) {
        let scheduler = self.scheduler
        let interval = policy.pingInterval
        let timeout = policy.pingTimeout
        pingTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do {
                    try await scheduler.sleep(for: interval)
                } catch {
                    return
                }
                guard let self, run == self.runID, self.channel != nil, !Task.isCancelled else { return }
                let outcome = await self.sendRequest(
                    ClientRequest.ping(id: self.nextRequestID()), timeout: timeout
                )
                guard run == self.runID else { return }
                switch outcome {
                case .ok, .failed:
                    continue
                case .unknown, .notSent:
                    // A probe with no reply: the socket is dead even though it looks open.
                    self.dropStream()
                    return
                }
            }
        }
    }

    // MARK: - Frames

    private func handle(_ data: Data, run: Int) async {
        guard run == runID else { return }
        if data.count > policy.serverFrameBytes {
            // The client cannot safely interpret this frame. Keep the last safe checkpoint.
            stopped = true
            let closing = detach()
            Task { await closing?.close(code: 1009) }
            setState(.updateRequired)
            return
        }
        guard let object = try? JSON.object(data) else {
            // Unparseable JSON is a protocol violation; the gateway would close 4400 as well.
            dropStream(code: Wire.Close.protocolViolation)
            return
        }

        switch object.string("type") {
        case "res":
            guard let id = object.string("id") else { return }
            // `hello` is handled inline: the replay that follows it must see its state already set.
            if id == helloRequestID {
                helloRequestID = nil
                helloTimeout?.cancel()
                handleHelloResponse(object)
                return
            }
            // A reply for an id this socket is not waiting for is ignored, like the PWA does.
            guard let entry = pending[id] else { return }
            let reply: ServerResponse
            do {
                reply = try WireDecoder.decodeResponse(object, expecting: entry.op)
            } catch {
                // A reply the gateway did not explain is a failure, never a success.
                resolve(id, outcome: .failed(.internal))
                return
            }
            switch reply {
            case .ok(_, let body): resolve(id, outcome: .ok(body))
            case .failed(_, let error): resolve(id, outcome: .failed(error))
            }
            return
        case "event":
            break
        default:
            return
        }

        // A frame without a durable cursor is live (status, preview, the end of a batch): it must
        // not overtake the replay events before it, so their pending batch commit goes first.
        let cursor = DurableEvent.cursor(in: object)
        if replaying, cursor == nil {
            await flushReplayWrites(run: run)
            guard run == runID else { return }
        }

        switch WireDecoder.eventFrame(object) {
        case .durable(let event):
            if replaying { countReplay(cursor: event.cursor) }
            if replaying {
                replayWrites.append(event)
                if replayWrites.count >= policy.replayWriteBatch {
                    await flushReplayWrites(run: run)
                }
                return
            }
            await commit([event], run: run)
            if case .thread(let change) = event, !change.thread.archived {
                // A thread the gateway just made writable may carry queued work.
                Task { @MainActor [weak self] in await self?.drainOutbox(thread: change.thread.id) }
            }
        case .refused(let refusal):
            // Counted toward the batch either way, like every durable frame the gateway sent.
            if replaying, let refused = refusal.cursor { countReplay(cursor: refused) }
            if let refused = refusal.cursor {
                // Never written and never acked past: the gateway keeps it for an upgraded client.
                floor = min(floor ?? refused, refused)
            } else {
                ackFrozen = true
            }
        case .ephemeral(let event):
            onEphemeral?(event)
            if replaying, case .status(let status) = event, status.thread == Wire.mainThread {
                await endReplayBatch(run: run)
            }
        case .response, .ignored:
            break
        }
    }

    private func countReplay(cursor: Int64) {
        guard let head = replayHead, cursor <= head else { return }
        replayCount += 1
        replayCursor = max(replayCursor ?? cursor, cursor)
    }

    /// The batch's end marker is `main`'s status (v2.md, Requests: `hello`).
    private func endReplayBatch(run: Int) async {
        guard replaying else { return }
        if replayCount >= policy.replayBatch, let cursor = replayCursor, cursor != helloCursor {
            // A full batch: ask for the next one from its newest cursor, on the same stream.
            requestHello(cursor: cursor)
            return
        }
        replaying = false
        replayComplete = true
        await sendAck(run: run)
        guard run == runID else { return }
        Task { @MainActor [weak self] in await self?.finishOpen(run: run) }
    }

    /// Fetch the shared thread list, then accept owner work.
    private func finishOpen(run: Int) async {
        guard run == runID, !stopped else { return }
        let outcome = await sendRequest(
            ClientRequest.threads(id: nextRequestID(), query: nil), timeout: policy.requestTimeout
        )
        guard run == runID, !stopped else { return }
        switch outcome {
        case .ok(.threads(let list)):
            _ = try? await store.mergeThreads(list)
            guard run == runID else { return }
        case .ok, .failed:
            // A reply arrived, so the stream works; the shared list is unavailable for now.
            break
        case .notSent, .unknown:
            dropStream()
            return
        }
        attempt = 0
        setState(.open)
        await drainOutbox()
    }

    // MARK: - Store, checkpoint and acks

    /// Store durable events and advance the checkpoint in the same transaction, then ack.
    private func commit(_ events: [DurableEvent], run: Int) async {
        guard !events.isEmpty else { return }
        // A checkpoint only follows a cursor this store holds, and never one past a refused event.
        let safe = ackFrozen ? lastStoredCursor : events.reduce(lastStoredCursor) { cursor, event in
            guard event.cursor < (floor ?? Int64.max) else { return cursor }
            return max(cursor, event.cursor)
        }
        let outcome: CommitOutcome
        do {
            outcome = try await store.commit(events, safeCheckpoint: safe > 0 ? safe : nil)
        } catch {
            // The write failed and the checkpoint stayed where it was: everything above it stays
            // the gateway's to replay. Acks stop for this socket (and for a fail-closed store,
            // every later commit fails on its own).
            ackFrozen = true
            return
        }
        guard run == runID else { return }
        lastStoredCursor = outcome.checkpoint
        for thread in Set(events.map(\.thread)) { threadVersions[thread, default: 0] &+= 1 }
        onDurable?(events, outcome)
        await sendAck(run: run)
    }

    private func flushReplayWrites(run: Int) async {
        guard !replayWrites.isEmpty else { return }
        let batch = replayWrites
        replayWrites = []
        await commit(batch, run: run)
    }

    /// Ack exactly what this store committed, and never past a refused event.
    private func sendAck(run: Int) async {
        guard run == runID, replayComplete, !ackFrozen, channel != nil else { return }
        let safe = lastStoredCursor
        guard safe > ackedCursor, Wire.isCursor(safe) else { return }
        guard await writeFrame(ClientRequest.ack(id: nextRequestID(), cursor: safe)) else { return }
        ackedCursor = safe
    }

    // MARK: - Outbox rows

    private func sendOutboxRow(_ row: StoredSend) async {
        defer { onOutboxChange?(row.thread) }
        let request = ClientRequest.send(
            id: nextRequestID(), key: row.key, text: row.text, thread: row.thread,
            attachments: row.attachments
        )
        let outcome = await sendRequest(request, timeout: policy.requestTimeout)
        switch outcome {
        case .notSent:
            // Never handed to a socket: the row stays queued for the next open stream.
            return
        case .ok(.send):
            _ = try? await store.markSendAdmitted(key: row.key)
        case .failed:
            // The gateway refused it outright: final, never resent under its key. A row already
            // ended by a durable event is left alone.
            if let current = try? await store.send(key: row.key), !current.state.isTerminal {
                _ = try? await store.failSend(key: row.key)
            }
        case .unknown:
            // Written, no reply: held as uncertain and resent under this same key on the next stream.
            _ = try? await store.markSendSent(key: row.key)
        case .ok:
            _ = try? await store.markSendSent(key: row.key)
        }
    }

    // MARK: - Socket teardown

    /// Tear the socket down from this side and reconnect with backoff.
    private func dropStream(code: Int = Wire.Close.normal) {
        let closing = detach()
        if let closing {
            Task { await closing.close(code: code) }
        }
        guard !stopped else {
            setState(.idle)
            return
        }
        setState(.offline)
        scheduleReconnect()
    }

    /// The peer (or the network) ended the stream.
    private func closed(run: Int, code: Int?) {
        guard run == runID else { return }
        runID &+= 1
        clearSocketState()
        switch code ?? 0 {
        case Wire.Close.unauthorized:
            stopped = true
            setState(.revoked)
        case Wire.Close.version:
            stopped = true
            setState(.updateRequired)
        case Wire.Close.replaced:
            // A newer stream for this device exists. Do not fight it; `start()` takes over again.
            stopped = true
            setState(.replaced)
        default:
            // 4400, network drops and gateway restarts: reconnect with backoff.
            setState(.offline)
            scheduleReconnect()
        }
    }

    /// Release everything a socket owned and hand it back for closing.
    private func detach() -> (any SessionChannel)? {
        runID &+= 1
        let closing = channel
        clearSocketState()
        return closing
    }

    private func clearSocketState() {
        channel = nil
        receiveTask?.cancel()
        receiveTask = nil
        pingTask?.cancel()
        pingTask = nil
        helloTimeout?.cancel()
        helloTimeout = nil
        helloRequestID = nil
        replaying = false
        replayComplete = false
        replayCount = 0
        replayCursor = nil
        helloCursor = nil
        replayHead = nil
        replayWrites = []
        floor = nil
        ackFrozen = false
        resolveAllPending()
    }

    private func setState(_ next: ConnectionState) {
        guard state != next else { return }
        state = next
        onStateChange?(next)
    }

    // MARK: - Request plumbing

    private func nextRequestID() -> String {
        requestCounter += 1
        return "r\(requestCounter)"
    }

    /// A stable, unguessable idempotency key: 32 hex characters, inside `LIMIT.idPattern`.
    static func newSendKey() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    private func sendRequest(_ request: ClientRequest, timeout: Duration?) async -> RequestOutcome {
        guard channel != nil else { return .notSent }
        guard let data = try? request.encoded() else { return .notSent }
        let id = request.id
        guard pending[id] == nil, id != helloRequestID else { return .notSent }
        return await withCheckedContinuation { continuation in
            let entry = PendingRequest(op: request.op, continuation: continuation)
            pending[id] = entry
            Task { @MainActor [weak self] in
                await self?.handOff(entry, id: id, data: data, timeout: timeout)
            }
        }
    }

    /// Hand one encoded request to the open socket, then arm its deadline.
    private func handOff(_ entry: PendingRequest, id: String, data: Data, timeout: Duration?) async {
        guard pending[id] === entry, let channel = self.channel else { return }
        entry.handedOff = true
        do {
            try await channel.send(data)
        } catch {
            guard pending[id] === entry else { return }
            resolve(id, outcome: .unknown(.streamClosed))
            dropStream()
            return
        }
        guard pending[id] === entry else { return }
        guard let timeout else { return }
        let scheduler = self.scheduler
        entry.deadline = Task { @MainActor [weak self] in
            do {
                try await scheduler.sleep(for: timeout)
            } catch {
                return
            }
            self?.resolve(id, outcome: .unknown(.timedOut))
        }
    }

    /// Fire-and-forget (acks): written, no reply awaited, no pending registration.
    private func writeFrame(_ request: ClientRequest) async -> Bool {
        let run = runID
        guard let channel = self.channel, let data = try? request.encoded() else { return false }
        do {
            try await channel.send(data)
            return run == runID
        } catch {
            if run == runID { dropStream() }
            return false
        }
    }

    private func resolve(_ id: String, outcome: RequestOutcome) {
        guard let entry = pending.removeValue(forKey: id) else { return }
        entry.deadline?.cancel()
        entry.deadline = nil
        entry.continuation.resume(returning: outcome)
    }

    private func resolveAllPending() {
        let entries = pending
        pending.removeAll()
        for entry in entries.values {
            entry.deadline?.cancel()
            entry.deadline = nil
            entry.continuation.resume(returning: entry.handedOff ? .unknown(.streamClosed) : .notSent)
        }
    }
}

/// One request in flight: its op (what makes its reply exact), its deadline, and the caller's
/// continuation, resumed exactly once.
@MainActor
private final class PendingRequest {
    let op: ClientOp
    var handedOff = false
    var deadline: Task<Void, Never>?
    let continuation: CheckedContinuation<RequestOutcome, Never>

    init(op: ClientOp, continuation: CheckedContinuation<RequestOutcome, Never>) {
        self.op = op
        self.continuation = continuation
    }
}

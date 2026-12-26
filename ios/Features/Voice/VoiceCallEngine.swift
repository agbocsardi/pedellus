import Foundation
import Observation
import UIKit

/// One native voice call on `GET /v1/voice`.
///
/// The caller owns everything durable, exactly as in the PWA (`startCall` in
/// `pwa/app/src/chat/Chat.tsx`): create the call's own side thread with
/// `thread.create` (forked at the newest answer, `requireActiveContext`), send
/// and confirm the `model <voicePreset>` control when `hello.voicePreset` is
/// present, and only then hand the engine
///
/// - an **already admitted thread id** (an open side thread), and
/// - an **explicitly built, already authenticated** `URLRequest` for the voice
///   socket (`wss://<gateway>/v1/voice`, carrying that device's own credential).
///
/// The engine never creates a thread, chooses a model, stores or builds a URL,
/// or discovers a credential. Nothing on this socket is durable; spoken turns
/// reach the chat through the gateway's ordinary admission.
///
/// No automatic reconnect, no retry of an uncertain send. A failed call is
/// reported through `failure` and stays ended until the caller drops it.
@MainActor
@Observable
public final class VoiceCallEngine {
    public private(set) var phase: VoicePhase = .connecting
    /// The gateway's caption of what it heard from the owner, latest first.
    public private(set) var caption = ""
    /// True once that caption was admitted as a message.
    public private(set) var captionFinal = false
    public private(set) var isMuted = false
    /// Set when the call ended with a problem; `nil` otherwise.
    public private(set) var failure: VoiceFailure?
    /// Microphone level for the call screen's meter, 0…1 (20 Hz while listening).
    public private(set) var inputLevel: Double = 0
    public private(set) var isEnded = false
    /// The thread this call talks on, once `begin` accepted it.
    public private(set) var thread: String?

    @ObservationIgnored private let audio = VoiceAudioEngine()
    @ObservationIgnored private var delegate: VoiceSocketDelegate?
    @ObservationIgnored private var session: URLSession?
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var receiveTask: Task<Void, Never>?
    @ObservationIgnored private var readyWatchdog: Task<Void, Never>?
    @ObservationIgnored private var setupWatchdog: Task<Void, Never>?
    @ObservationIgnored private var closeFallback: Task<Void, Never>?
    @ObservationIgnored private var backgroundObserver: NSObjectProtocol?

    @ObservationIgnored private var began = false
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var localAudio = false
    @ObservationIgnored private var socketOpen = false
    @ObservationIgnored private var framesReceived = 0
    @ObservationIgnored private var pendingUplinkFrames = 0
    @ObservationIgnored private var errorFrame: VoiceFailure?

    public init() {
        audio.onCaptureFrame = { [weak self] frame in self?.uplinkAudio(frame) }
        audio.onInputLevel = { [weak self] level in self?.inputLevel = level }
        audio.onPlaybackStarted = { [weak self] in
            guard let self, !self.isEnded else { return }
            if self.phase != .speaking { self.phase = .speaking }
        }
        audio.onPlaybackDrained = { [weak self] in
            guard let self, !self.isEnded else { return }
            self.phase = self.restPhase()
            self.send(.idle(frames: self.framesReceived))
        }
        audio.onInterruption = { [weak self] in self?.finish(.interrupted) }
        audio.onMicrophoneLost = { [weak self] in self?.finish(.micLost) }
        audio.onFailure = { [weak self] in self?.finish(.audio) }
    }

    // MARK: - Owner actions

    /// Explicit start: ask for the microphone, then open the supplied socket and
    /// send `start`. Call it from the action that began the call (never at
    /// launch); the request and thread are the caller's admitted ones.
    public func begin(request: URLRequest, thread: String) async {
        guard !began else { return }
        began = true
        self.thread = thread
        observeBackground()
        guard Self.isTrusted(request), !thread.isEmpty, thread.utf8.count <= VoiceProtocol.maxTextFrameBytes else {
            finish(.invalidRequest)
            return
        }
        guard await VoiceAudioEngine.requestRecordPermission() else {
            finish(.microphone)
            return
        }
        // The owner may have backgrounded the app behind the permission prompt.
        guard !isEnded else { return }
        openSocket(request)
    }

    /// The mute button: capture stays open (permission granted), nothing is sent.
    public func setMuted(_ muted: Bool) {
        guard !isEnded, isMuted != muted else { return }
        isMuted = muted
        audio.setMuted(muted)
        if muted { inputLevel = 0 }
    }

    /// Hang up from the app. The ended state stays readable until the caller
    /// drops the call.
    public func hangUp() {
        guard !isEnded else { return }
        send(.end)
        finish(nil)
    }

    /// Drop the call without a further frame; the socket's normal close is the hang-up.
    public func dispose() {
        guard !isEnded else { return }
        finish(nil)
    }

    /// The call could not get a thread of its own: end it before the socket
    /// ever opened (caller-side setup failure, PWA `fail`).
    public func fail(_ failure: VoiceFailure) {
        guard !isEnded else { return }
        finish(failure)
    }

    /// Cut the agent off mid-answer. Local playback stops at once and the
    /// gateway drops the rest of that reply exactly as for a spoken barge-in.
    /// The button only exists while audio plays.
    public func interrupt() {
        guard !isEnded, phase == .speaking else { return }
        send(.interrupt)
        audio.stopPlayback()
    }

    // MARK: - Request validation

    /// Only an authenticated `wss` request without userinfo is accepted. The
    /// caller's own `Cookie`/authorization header is kept as given; this engine
    /// adds no ambient cookie, cache or redirect.
    private static func isTrusted(_ request: URLRequest) -> Bool {
        guard let url = request.url,
              url.scheme?.lowercased() == "wss",
              let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.fragment == nil else { return false }
        return true
    }

    // MARK: - Socket

    private func openSocket(_ request: URLRequest) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        configuration.waitsForConnectivity = false

        let delegate = VoiceSocketDelegate(
            onOpen: { [weak self] in
                Task { @MainActor [weak self] in self?.socketDidOpen() }
            },
            onClose: { [weak self] code in
                Task { @MainActor [weak self] in self?.socketDidClose(code) }
            },
            onTransportFailure: { [weak self] in
                Task { @MainActor [weak self] in self?.noteTransportFailure() }
            },
            onRedirect: { [weak self] in
                Task { @MainActor [weak self] in self?.finish(.invalidRequest) }
            }
        )
        self.delegate = delegate
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = VoiceProtocol.maxInboundMessageBytes
        self.session = session
        self.socket = socket
        armReadyWatchdog()
        receiveTask = Task { [weak self] in await self?.receiveLoop(socket) }
        socket.resume()
    }

    private func socketDidOpen() {
        guard !isEnded, !socketOpen, let thread else { return }
        socketOpen = true
        send(.start(thread: thread))
    }

    private func socketDidClose(_ code: Int) {
        guard !isEnded else { return }
        closeFallback?.cancel()
        let failure = errorFrame ?? VoiceClose.failure(for: code)
        finish(failure)
    }

    private func receiveLoop(_ socket: URLSessionWebSocketTask) async {
        while !isEnded {
            do {
                let message = try await socket.receive()
                if isEnded { return }
                handle(message)
            } catch {
                if !isEnded { noteTransportFailure() }
                return
            }
        }
    }

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        switch message {
        case .string(let text):
            handleText(text)
        case .data(let data):
            receiveAudio(data)
        @unknown default:
            break
        }
    }

    private func handleText(_ text: String) {
        guard let frame = VoiceServerFrame.parse(text) else { return } // malformed: ignore, never fatal
        switch frame {
        case .ready:
            guard !ready else { return }
            ready = true
            readyWatchdog?.cancel()
            startLocalAudio()
        case .heard(let text, let final):
            caption = text
            captionFinal = final
        case .format(let sampleRate):
            audio.setPlaybackRate(sampleRate)
        case .stop:
            audio.stopPlayback()
        case .error(let reason):
            errorFrame = VoiceClose.errorReasonFailure[reason] ?? .provider
        }
    }

    private func receiveAudio(_ data: Data) {
        // Counted on arrival, played or not: `idle` says how much audio the
        // drain covers (protocol v2, `idle.frames`).
        framesReceived += 1
        guard ready else { return }
        do {
            try audio.play(data)
        } catch VoiceAudioEngine.PlaybackError.overrun {
            send(.end)
            finish(.playback)
        } catch {
            // The engine stopped (route change ended it); no frame is played and
            // no retry is attempted. The call's own failure callback ends it.
        }
    }

    private func send(_ frame: VoiceClientFrame) {
        guard let socket, socketOpen, !isEnded else { return }
        guard let text = frame.encodedText, text.utf8.count <= VoiceProtocol.maxTextFrameBytes else {
            finish(.protocolViolation)
            return
        }
        socket.send(.string(text)) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor [weak self] in
                guard let self, !self.isEnded else { return }
                self.noteTransportFailure()
            }
        }
    }

    /// One 100 ms capture frame, only after `ready` and never while muted. Past
    /// one second of unsent frames the newest is dropped instead of queued, so
    /// an `end` never waits behind stale speech.
    private func uplinkAudio(_ data: Data) {
        guard ready, localAudio, !isMuted, !isEnded, socketOpen,
              let socket, data.count > 0, data.count % 2 == 0 else { return }
        var offset = 0
        while offset < data.count, pendingUplinkFrames < VoiceProtocol.maxPendingUplinkFrames {
            let end = min(offset + VoiceProtocol.maxAudioFrameBytes, data.count)
            let frame = data.subdata(in: offset..<end)
            offset = end
            guard frame.count % 2 == 0 else { break }
            pendingUplinkFrames += 1
            socket.send(.data(frame)) { [weak self] error in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.pendingUplinkFrames = max(0, self.pendingUplinkFrames - 1)
                    if error != nil, !self.isEnded { self.noteTransportFailure() }
                }
            }
        }
    }

    // MARK: - Local audio

    private func startLocalAudio() {
        setupWatchdog = Task { [weak self] in
            try? await Task.sleep(for: VoiceProtocol.localSetupTimeout)
            guard !Task.isCancelled, let self, !self.isEnded, !self.localAudio else { return }
            self.finish(.audio)
        }
        do {
            try audio.start(muted: isMuted)
            setupWatchdog?.cancel()
            localAudio = true
            settle()
        } catch {
            setupWatchdog?.cancel()
            finish(.audio)
        }
    }

    private func armReadyWatchdog() {
        readyWatchdog = Task { [weak self] in
            try? await Task.sleep(for: VoiceProtocol.readyTimeout)
            guard !Task.isCancelled, let self, !self.isEnded, !self.ready else { return }
            self.finish(.network)
        }
    }

    /// After a transport error with no close code, give the delegate a moment to
    /// deliver the server's close, then report a generic network failure.
    private func noteTransportFailure() {
        guard !isEnded else { return }
        if let errorFrame {
            finish(errorFrame)
            return
        }
        guard closeFallback == nil else { return }
        closeFallback = Task { [weak self] in
            try? await Task.sleep(for: VoiceProtocol.closeFallbackTimeout)
            guard !Task.isCancelled, let self, !self.isEnded else { return }
            self.finish(.network)
        }
    }

    // MARK: - State and cleanup

    /// Listening needs both ends: the gateway's `ready` and running local audio.
    private func restPhase() -> VoicePhase {
        ready && localAudio ? .listening : .connecting
    }

    private func settle() {
        if phase == .connecting { phase = restPhase() }
    }

    private func observeBackground() {
        guard backgroundObserver == nil else { return }
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            // iOS suspends capture and playback; end rather than hold a silent
            // call against the time limit.
            Task { @MainActor [weak self] in self?.finish(nil) }
        }
    }

    /// End the call once: publish the outcome, then let go of everything it
    /// opened. No reconnect and no retry follows.
    private func finish(_ failure: VoiceFailure?) {
        guard !isEnded else { return }
        isEnded = true
        self.failure = failure ?? errorFrame
        phase = .ended
        inputLevel = 0
        readyWatchdog?.cancel()
        setupWatchdog?.cancel()
        closeFallback?.cancel()
        receiveTask?.cancel()
        if let backgroundObserver {
            NotificationCenter.default.removeObserver(backgroundObserver)
            self.backgroundObserver = nil
        }
        audio.teardown()
        localAudio = false
        ready = false

        let socket = self.socket
        self.socket = nil
        socketOpen = false
        socket?.cancel(with: .normalClosure, reason: nil)
        session?.invalidateAndCancel()
        session = nil
        delegate = nil
    }
}

/// Socket events, forwarded to the main actor. Immutable state only; URLSession
/// may call these from its own queue.
private final class VoiceSocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let onOpen: @Sendable () -> Void
    private let onClose: @Sendable (Int) -> Void
    private let onTransportFailure: @Sendable () -> Void
    private let onRedirect: @Sendable () -> Void

    init(
        onOpen: @escaping @Sendable () -> Void,
        onClose: @escaping @Sendable (Int) -> Void,
        onTransportFailure: @escaping @Sendable () -> Void,
        onRedirect: @escaping @Sendable () -> Void
    ) {
        self.onOpen = onOpen
        self.onClose = onClose
        self.onTransportFailure = onTransportFailure
        self.onRedirect = onRedirect
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        onOpen()
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        onClose(closeCode.rawValue)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard error != nil else { return }
        onTransportFailure()
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // The credential-bearing request never follows a redirect.
        completionHandler(nil)
        onRedirect()
    }
}

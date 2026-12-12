import Foundation
import Observation
import PedellusCore
import UIKit

/// The durable half of a voice call, and the bridge between the app's admission
/// rules and `VoiceCallEngine`.
///
/// A native call is prepared exactly as the PWA prepares one (`startCall` in
/// `pwa/app/src/Chat.tsx`, `openCallThread` in `pwa/app/src/conn.ts`, normative
/// text in `docs/VOICE.md`):
///
/// 1. the microphone is requested first, inside the owner's action, so a refused
///    permission leaves no empty side thread behind;
/// 2. the call's **own** side thread is created with the ordinary `thread.create`
///    (title `📞 Call`), forked at the source thread's newest answer with
///    `requireActiveContext`, or a plain new thread when the episode has no anchor;
/// 3. with `hello.voicePreset`, the ordinary `model <preset>` control is sent on
///    that thread and confirmed by the `model` event carrying **that control's own**
///    request id — a snapshot or another device's push, even one naming the same
///    preset, can never confirm the call;
/// 4. only then does the engine get the already admitted thread id and the
///    already authenticated `wss://…/v1/voice` request.
///
/// Each step has 10 s for its reply and its confirming event. Nothing is retried:
/// a refusal, a lost reply or a deadline reads the same to the owner ("Couldn’t
/// open a thread for the call"), and requests already sent are not undone — a
/// thread created before a later step failed stays an ordinary, empty side thread.
///
/// The coordinator owns no transport and no credential: the host injects
/// `send` (one request, its reply body or `nil` when there is none) and
/// `voiceRequest` (the authenticated socket request, or `nil` when it cannot be
/// built). It also holds the call's foreground and idle-timer state, and it never
/// starts anything at launch.
@MainActor
@Observable
public final class CallCoordinator {
    // MARK: - Public types

    /// What the host knows at the moment the owner taps the call button.
    ///
    /// The PWA reads the same facts off its store at that instant; passing them in
    /// keeps the coordinator free of store state and makes the tap's authority
    /// explicit. A call the host should not offer is refused before anything opens.
    public struct Start: Sendable, Equatable {
        /// The thread the call button was pressed in: the fork's source, never the
        /// thread the call talks on.
        public var sourceThread: ThreadId
        /// The owner may write to `sourceThread` now: open, not archived, connected.
        public var sourceWritable: Bool
        /// `hello.voice`: the gateway advertised voice calls (`app.voice`).
        public var voiceAdvertised: Bool
        /// `hello.voicePreset`: the preset a call's own thread is switched to first.
        /// Absent keeps that thread's model. An invalid name is ignored, never sent.
        public var voicePreset: String?
        /// Non-main, non-archived threads: the side-thread slots already in use.
        public var openSideThreads: Int
        /// An optional fork point the host computed itself (e.g. `CallForkPoint.of`
        /// over its own event log). `nil` uses the events given to `accept(_:)`.
        public var forkPoint: CallForkPoint?

        public init(
            sourceThread: ThreadId,
            sourceWritable: Bool,
            voiceAdvertised: Bool,
            voicePreset: String? = nil,
            openSideThreads: Int = 0,
            forkPoint: CallForkPoint? = nil
        ) {
            self.sourceThread = sourceThread
            self.sourceWritable = sourceWritable
            self.voiceAdvertised = voiceAdvertised
            self.voicePreset = voicePreset
            self.openSideThreads = openSideThreads
            self.forkPoint = forkPoint
        }
    }

    /// Where the call is. `preparing` exists only natively: the PWA shows
    /// "Connecting…" while its own thread setup runs, and so does this view.
    public enum Phase: String, Sendable, Equatable {
        case idle
        /// Microphone, the call's own thread, or its preset — nothing has been dialled.
        case preparing
        case connecting
        case listening
        case speaking
        case ended
    }

    /// The step of `preparing` in progress, for the setup line under "Connecting…".
    public enum SetupStep: String, Sendable, Equatable {
        case microphone
        case thread
        case preset
        case voice
    }

    /// Fixed bounds of the call's own setup.
    public enum Limits {
        /// One step: its request reply and, for the preset, its confirming event
        /// (VOICE.md; the PWA's `CALL_SETUP_MS`).
        public static let stepTimeout = Duration.seconds(10)
        /// The call's own side-thread title (the PWA's `CALL_TITLE`).
        public static let callTitle = "📞 Call"
    }

    // MARK: - Observable state

    /// The thread the call was started from; non-nil for as long as the host should
    /// keep the call cover up (`isActive`).
    public private(set) var sourceThread: ThreadId?
    /// The call's own side thread, once it exists and was confirmed on the preset.
    public private(set) var callThread: ThreadId?
    /// The engine, once setup succeeded and the call is being dialled. The call
    /// screen also shows it for the ended state, until `dismiss()`.
    public private(set) var engine: VoiceCallEngine?
    public private(set) var setupStep: SetupStep?

    private var setupFailure: VoiceFailure?
    private var setupEnded = false

    // MARK: - Injected host behaviour

    private let send: @MainActor @Sendable (ClientRequest) async -> ResponseBody?
    private let canWrite: @MainActor @Sendable (ThreadId) async -> Bool
    private let voiceRequest: @MainActor @Sendable () -> URLRequest?

    // MARK: - Private state

    @ObservationIgnored private var setupTask: Task<Void, Never>?
    /// The step currently awaited, so a cancel or a drop can settle it at once
    /// instead of leaving the setup task parked on a continuation.
    @ObservationIgnored private var stepWait: StepWait?
    @ObservationIgnored private var modelWait:
        (thread: ThreadId, preset: String, request: String, race: CallRace<ConfirmOutcome>)?
    @ObservationIgnored private var history = CallForkTracker()
    @ObservationIgnored private var expectedModelRequest: String?
    @ObservationIgnored private var earlyConfirmation: ModelEvent?
    @ObservationIgnored private var backgroundObserver: NSObjectProtocol?
    @ObservationIgnored private var idleTimerWasDisabled: Bool?

    /// Step deadlines only order this call's own work; the wall clock is irrelevant.
    private static let clock = ContinuousClock()

    /// `send` is one request on the host's own authenticated stream: it resolves the
    /// reply body for a successful reply, and `nil` for a refusal, a lost reply or
    /// any outcome the host cannot state. The coordinator never treats `nil` as a
    /// retryable failure and never claims the request did not happen.
    ///
    /// `voiceRequest` builds the already authenticated `wss://<gateway>/v1/voice`
    /// request, or `nil` when it cannot be built; the engine validates and refuses a
    /// request that is not trusted.
    public init(
        send: @escaping @MainActor @Sendable (ClientRequest) async -> ResponseBody?,
        canWrite: @escaping @MainActor @Sendable (ThreadId) async -> Bool,
        voiceRequest: @escaping @MainActor @Sendable () -> URLRequest?
    ) {
        self.send = send
        self.canWrite = canWrite
        self.voiceRequest = voiceRequest
    }

    // MARK: - Presentation state

    /// The call cover belongs on screen from `start` until `dismiss`, including the
    /// ended state (which holds the failure line and the Close button).
    public var isActive: Bool { sourceThread != nil }

    public var phase: Phase {
        if let engine {
            switch engine.phase {
            case .connecting: return .connecting
            case .listening: return .listening
            case .speaking: return .speaking
            case .ended: return .ended
            }
        }
        guard sourceThread != nil else { return .idle }
        return setupEnded ? .ended : .preparing
    }

    public var isEnded: Bool { phase == .ended }

    /// The engine's own failure, or the setup step that failed; `nil` for a call the
    /// owner ended (or that ended because the app went to the background).
    public var failure: VoiceFailure? { engine?.failure ?? setupFailure }

    // MARK: - Owner actions

    /// The call button. Only for a gateway that advertised voice and a thread the
    /// owner may write to; anything else does nothing (the host hides the button).
    ///
    /// Never starts at launch, never dials twice: a second call while this one is
    /// active is ignored.
    public func start(_ start: Start) {
        guard start.voiceAdvertised, start.sourceWritable, !isActive else { return }
        sourceThread = start.sourceThread
        callThread = nil
        engine = nil
        setupFailure = nil
        setupEnded = false
        setupStep = .microphone
        holdScreen()
        observeBackground()
        setupTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.prepare(start)
        }
    }

    /// The setup screen's Cancel, or a hang-up before the call is up: stop the setup
    /// and release the microphone, claiming no failure. A request already sent is not
    /// undone or retried, so a thread created before this cancel stays an ordinary
    /// empty side thread. A live call is ended by `hangUp()` instead.
    public func cancel() {
        endSetup(nil)
    }

    /// The owner hangs up. Ends a live call (the engine sends `end` and releases
    /// audio); during setup it cancels like `cancel()`. The ended state stays readable
    /// until `dismiss()`, so the screen keeps its line and its Close button.
    public func hangUp() {
        guard isActive else { return }
        if let engine {
            if !engine.isEnded { engine.hangUp() }
            return
        }
        endSetup(nil)
    }

    /// The host drops the call (the screen's Close, or the cover going away): release
    /// the engine and every resource, and leave nothing to present. A call still
    /// running is disposed without another frame, exactly as the PWA's `onClose` does.
    public func dismiss() {
        guard isActive else { return }
        if let engine, !engine.isEnded { engine.dispose() }
        setupTask?.cancel()
        setupTask = nil
        abandonStep()
        modelWait = nil
        engine = nil
        sourceThread = nil
        callThread = nil
        setupStep = nil
        setupFailure = nil
        // A setup task still unwinding must not continue into a new step.
        setupEnded = true
        releaseScreen()
        stopObservingBackground()
    }

    // MARK: - Durable input from the host

    /// One durable event, as the host recovers it from replay or receives it live.
    /// Only a thread's answers, owner echoes and New context dividers are kept, and
    /// only for the fork point a later call from that thread needs.
    func restoreHistory(_ events: [DurableEvent]) {
        for event in events { accept(event) }
    }

    public func accept(_ event: DurableEvent) {
        history.accept(event)
    }

    /// One non-durable `model` event. Only the push that carries the call's own
    /// control request id confirms a preset: a snapshot, or another device's event,
    /// never does, even when it names the same preset.
    public func accept(_ event: ModelEvent) {
        if let expectedModelRequest, event.request == expectedModelRequest, modelWait == nil {
            earlyConfirmation = event
            return
        }
        guard let wait = modelWait else { return }
        guard event.thread == wait.thread,
              event.request == wait.request,
              event.preset == wait.preset else { return }
        modelWait = nil
        wait.race.settle(.confirmed)
    }

    // MARK: - Setup

    private func prepare(_ start: Start) async {
        guard canProceed else { return }
        // A full side-thread list is refused before the microphone: the call needs a
        // thread of its own (PWA `threadLimit`).
        guard start.openSideThreads < Wire.Limit.maxOpenThreads else {
            return endSetup(.threadLimit)
        }

        setupStep = .microphone
        // PWA order: the fork point is read once before the microphone prompt, so a
        // thread with no answer after New context never asks for the microphone, and
        // again afterwards, because the surface can move while the prompt is up.
        if case .refused(let failure) = forkChoice(start) { return endSetup(failure) }
        let granted = await VoiceAudioEngine.requestRecordPermission()
        guard canProceed else { return }
        guard granted else { return endSetup(.microphone) }

        let fork: ThreadOrigin?
        switch forkChoice(start) {
        case .refused(let failure):
            return endSetup(failure)
        case .origin(let origin):
            fork = origin
        }

        setupStep = .thread
        let create = ClientRequest.threadCreate(
            id: Self.randomToken(),
            key: Self.randomToken(),
            title: Limits.callTitle,
            from: fork,
            // The gateway then re-checks the source's current native head atomically
            // with fork creation instead of anchoring a moved episode.
            requireActiveContext: fork != nil
        )
        let deadline = Self.clock.now + Limits.stepTimeout
        let createOutcome = await request(create, within: Self.timeLeft(until: deadline))
        let created: ThreadId
        switch createOutcome {
        case .cancelled:
            return
        case .unknown:
            return endSetup(.callThread)
        case .reply(let body):
            guard case .threadCreated(let thread, _) = body, Wire.validThreadId(thread) else {
                return endSetup(.callThread)
            }
            created = thread
        }
        while canProceed {
            guard Self.clock.now < deadline else { return endSetup(.callThread) }
            if await canWrite(created) { break }
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
        }
        guard canProceed else { return }

        if let preset = Self.usablePreset(start.voicePreset) {
            setupStep = .preset
            let presetDeadline = Self.clock.now + Limits.stepTimeout
            // A random id, not the host's per-connection counter: another device's
            // controls repeat those, so only a name no other client coins can make
            // the applied push below ours alone (the PWA does the same).
            let requestID = "v" + Self.randomToken()
            expectedModelRequest = requestID
            defer { expectedModelRequest = nil; earlyConfirmation = nil }
            let control = ClientRequest.control(
                id: requestID, command: "model", args: preset, thread: created
            )
            let controlOutcome = await request(
                control, within: Self.timeLeft(until: presetDeadline)
            )
            switch controlOutcome {
            case .cancelled:
                return
            case .unknown:
                return endSetup(.callThread)
            case .reply:
                break
            }
            guard canProceed else { return }
            // An accepted command is not an applied effect: only this control's own
            // confirmation counts.
            let confirmation = await confirm(
                thread: created,
                preset: preset,
                request: requestID,
                within: Self.timeLeft(until: presetDeadline)
            )
            switch confirmation {
            case .cancelled:
                return
            case .notConfirmed:
                return endSetup(.callThread)
            case .confirmed:
                break
            }
            guard canProceed else { return }
        }

        setupStep = .voice
        guard let request = voiceRequest() else { return endSetup(.invalidRequest) }
        guard canProceed else { return }
        let engine = VoiceCallEngine()
        self.engine = engine
        self.callThread = created
        self.setupStep = nil
        // The engine ends the call itself when the app backgrounds; until it exists,
        // this coordinator does.
        stopObservingBackground()
        watch(engine)
        await engine.begin(request: request, thread: created)
        setupTask = nil
    }

    /// The setup ends here, before the socket: the failure line is the whole outcome
    /// and nothing already sent is undone.
    private func endSetup(_ failure: VoiceFailure?) {
        guard engine == nil, canProceed else { return }
        if let failure { setupFailure = failure }
        setupEnded = true
        setupStep = nil
        abandonStep()
        modelWait = nil
        setupTask?.cancel()
        setupTask = nil
        releaseScreen()
        stopObservingBackground()
    }

    // MARK: - Steps, deadlines and cancellation

    private enum ReplyOutcome {
        /// A successful reply. Its body is the request's own result.
        case reply(ResponseBody)
        /// No reply, a refusal, or the step's deadline: not confirmed, never retried.
        case unknown
        case cancelled
    }

    private enum ConfirmOutcome {
        case confirmed
        case notConfirmed
        case cancelled
    }

    /// The two kinds of wait a setup step can be parked on.
    private enum StepWait {
        case reply(CallRace<ReplyOutcome>)
        case confirmation(CallRace<ConfirmOutcome>)
    }

    /// Settle the step in flight as cancelled. A late reply from the host still finds
    /// its race settled first and is dropped.
    private func abandonStep() {
        switch stepWait {
        case .reply(let race):
            race.settle(.cancelled)
        case .confirmation(let race):
            race.settle(.cancelled)
        case nil:
            break
        }
        stepWait = nil
    }

    /// One request bounded by what is left of its step. The host's `send` is not
    /// awaited past the deadline: a late reply finds the race settled and is dropped.
    private func request(_ request: ClientRequest, within timeout: Duration) async -> ReplyOutcome {
        let race = CallRace<ReplyOutcome>()
        let transport = send
        stepWait = .reply(race)
        let timer = Task { @MainActor in
            try? await Task.sleep(for: timeout)
            race.settle(.unknown)
        }
        let call = Task { @MainActor in
            if let body = await transport(request) {
                race.settle(.reply(body))
            } else {
                race.settle(.unknown)
            }
        }
        let outcome = await race.result()
        timer.cancel()
        call.cancel()
        stepWait = nil
        return outcome
    }

    /// Wait for the `model` event that confirms this call's own control, bounded by
    /// what is left of the presets step.
    private func confirm(
        thread: ThreadId,
        preset: String,
        request: String,
        within timeout: Duration
    ) async -> ConfirmOutcome {
        if let earlyConfirmation, earlyConfirmation.thread == thread,
           earlyConfirmation.preset == preset, earlyConfirmation.request == request { return .confirmed }
        let race = CallRace<ConfirmOutcome>()
        modelWait = (thread, preset, request, race)
        stepWait = .confirmation(race)
        let timer = Task { @MainActor in
            try? await Task.sleep(for: timeout)
            race.settle(.notConfirmed)
        }
        let outcome = await race.result()
        timer.cancel()
        modelWait = nil
        stepWait = nil
        return outcome
    }

    private var canProceed: Bool { isActive && !setupEnded && !Task.isCancelled }

    /// Where this call forks, from the host's own point when it supplied one and
    /// from the accepted durable events otherwise. A point for another thread is
    /// refused rather than followed.
    private enum ForkChoice {
        case origin(ThreadOrigin?)
        case refused(VoiceFailure)
    }

    private func forkChoice(_ start: Start) -> ForkChoice {
        switch start.forkPoint ?? history.forkPoint(start.sourceThread) {
        case .noAnswerAfterNewContext:
            return .refused(.noForkPoint)
        case .plainThread:
            return .origin(nil)
        case .fork(let origin):
            guard origin.thread == start.sourceThread else { return .refused(.callThread) }
            return .origin(origin)
        }
    }

    private static func timeLeft(until deadline: ContinuousClock.Instant) -> Duration {
        let now = clock.now
        return deadline > now ? now.duration(to: deadline) : .zero
    }

    private static func usablePreset(_ preset: String?) -> String? {
        guard let preset, Wire.validPresetToken(preset, max: Wire.Limit.presetNameChars) else {
            return nil
        }
        return preset
    }

    /// A fresh 32-character token (`[A-Za-z0-9_-]{1,64}`): a request id, or the
    /// idempotency key of one `thread.create`.
    private static func randomToken() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "")
    }

    // MARK: - Lifecycle

    /// The engine ends the call on its own (hang-up, background, a lost socket, a
    /// provider failure). Its state stays readable; only the resources this
    /// coordinator holds are released here.
    private func watch(_ engine: VoiceCallEngine) {
        withObservationTracking {
            _ = engine.isEnded
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.engine === engine else { return }
                if engine.isEnded || engine.phase == .ended {
                    self.callDidEnd()
                } else {
                    self.watch(engine)
                }
            }
        }
    }

    private func callDidEnd() {
        stopObservingBackground()
        releaseScreen()
    }

    /// Auto-lock would background the app and end the call, so the screen stays on
    /// while a call is prepared or running. The previous value is restored, never
    /// assumed.
    private func holdScreen() {
        guard idleTimerWasDisabled == nil else { return }
        let application = UIApplication.shared
        idleTimerWasDisabled = application.isIdleTimerDisabled
        application.isIdleTimerDisabled = true
    }

    private func releaseScreen() {
        guard let previous = idleTimerWasDisabled else { return }
        idleTimerWasDisabled = nil
        UIApplication.shared.isIdleTimerDisabled = previous
    }

    /// A backgrounded app cannot capture or play audio, so a call being prepared ends
    /// instead of holding the microphone against the call's time limit. Once the
    /// engine exists it observes the same transition itself.
    private func observeBackground() {
        guard backgroundObserver == nil else { return }
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.engine == nil else { return }
                self.endSetup(nil)
            }
        }
    }

    private func stopObservingBackground() {
        guard let backgroundObserver else { return }
        NotificationCenter.default.removeObserver(backgroundObserver)
        self.backgroundObserver = nil
    }
}

/// First settled value wins, once. The loser is dropped, never awaited: an abandoned
/// request in `CallCoordinator` must not hold a step open past its deadline.
@MainActor
private final class CallRace<Value: Sendable> {
    private var value: Value?
    private var settled = false
    private var waiting: CheckedContinuation<Value, Never>?

    func settle(_ value: Value) {
        guard !settled else { return }
        settled = true
        self.value = value
        guard let waiting else { return }
        self.waiting = nil
        waiting.resume(returning: value)
    }

    func result() async -> Value {
        if settled, let value { return value }
        return await withCheckedContinuation { continuation in
            if settled, let value {
                continuation.resume(returning: value)
            } else {
                waiting = continuation
            }
        }
    }
}

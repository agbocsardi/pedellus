import Foundation
import Observation
import PedellusCore

/// Main-actor presentation state for the app shell. Views own layout and scroll
/// physics; this model owns the session, threads, per-thread drafts, the local
/// demo, and the lifecycle of this iPhone's one live pairing.
///
/// Transport, replay and transcript projection reach the interface through the live wiring
/// (`Live*.swift`): `startLive`, `stopLive`, `sendLiveDraft`, `persistLiveDraft`,
/// `selectedLiveThread`, `refreshLive`, `markRead(thread:)` and `requestLive(_:)`. Those
/// types only decide when that work may run and what the shell shows while it does.
@MainActor
@Observable
final class AppModel {
    enum Session: Equatable, Sendable {
        case pairing
        case demo
        case live
    }

    var avatarLoader: CustomAvatarLoader?
    var agentName = "Pedellus"

    private(set) var session: Session
    var threads: [CompanionThread]
    var selectedThreadID: String
    var threadCenter = ThreadsCenter()
    var jumpMessage: String?
    var mediaComposer: MediaComposer?
    var uploadsAvailable = false

    // MARK: Live session

    /// The one started foreground stream. Owned by the live wiring; `nil` until this iPhone
    /// has a pairing to run.
    var call: CallCoordinator?
    var showCommands = false
    @ObservationIgnored lazy var controls = OwnerControls { [weak self] request in
        await self?.acceptedBody(request)
    }
    var gateway: GatewaySession?
    /// The full-so-far text of a thread's running turn, from a non-durable `preview` event.
    /// Memory only: it is never written to the store and never replayed.
    var previews: [String: PreviewEvent] = [:]
    /// The running turn's tool steps per thread, from `activity` events. Memory only.
    var activities: [String: ActivityEvent] = [:]
    /// A live MCP login offer per thread: a one-time URL this app opens and never stores.
    var logins: [String: LoginEvent] = [:]
    /// The gateway's last `status` per thread. Memory only.
    var statuses: [String: StatusEvent] = [:]
    /// The gateway's last `model` notice per thread. Memory only.
    var models: [String: ModelEvent] = [:]
    /// One honest owner-facing line about the live work, when there is something to say.
    var liveNotice: String?
    /// Threads with a send in progress on this device: an upload, its durable enqueue, or its
    /// first write. One send per thread at a time.
    var sendingThreads: Set<String> = []

    /// Transient live plumbing: timers, read marks and the coalescing pass. Neither durable
    /// nor rendered.
    @ObservationIgnored let live = LiveState()

    // MARK: Live pairing

    /// The one saved pairing this app holds. Its token is never rendered.
    var credential: PairCredential?
    /// The durable store for exactly that credential, opened at launch or pairing.
    var store: DurableStore?
    /// What the transport wiring last observed. Terminal ends need a new pairing.
    var liveStatus: LiveStatus = .idle
    /// The honest header caption. The live wiring keeps this current; defaults
    /// only describe states the shell itself enters.
    var liveSubtitle = LiveStatus.idle.subtitle
    /// The header robot for the live session, kept in step with the transport.
    var liveAvatarState: AvatarState = .idle

    @ObservationIgnored private var liveRunning = false
    @ObservationIgnored private var pairingAttempt = 0
    @ObservationIgnored private var isForeground = false

    private static let placeholderThreadID = "main"

    struct PairingNotice: Equatable, Sendable {
        enum Tone: Equatable, Sendable {
            case information
            case error
        }

        let text: String
        let tone: Tone
    }

    // Pairing form state. Nothing is sent until the owner submits, and nothing is
    // saved until pairing succeeds.
    var gatewayAddress = ""
    var pairingCode = ""
    var deviceName = "iPhone"
    var pairingNotice: PairingNotice?
    private(set) var isPairing = false
    private(set) var canRetryRestore = false

    init(startInDemo: Bool = ProcessInfo.processInfo.arguments.contains("-demo")) {
        if startInDemo {
            // The demo never reads or writes a credential, store or cache.
            threads = DemoContent.threads()
            selectedThreadID = DemoContent.mainThreadID
            session = .demo
        } else {
            threads = []
            selectedThreadID = Self.placeholderThreadID
            session = .pairing
            restoreSavedPairing()
        }
    }

    var selectedThread: CompanionThread {
        threads.first(where: { $0.id == selectedThreadID })
            ?? threads.first
            ?? CompanionThread(
                id: Self.placeholderThreadID,
                title: "Main",
                isMain: true,
                lastActivity: .now,
                items: [],
                draft: ""
            )
    }

    var connectionSubtitle: String {
        switch session {
        case .pairing: return "Not connected"
        case .demo: return "Local only"
        case .live: return liveSubtitle
        }
    }

    var chatSubtitle: String {
        if gateway?.state == .replaying { return "Catching up…" }
        guard liveStatus == .online, let status = statuses[selectedThreadID] else {
            return connectionSubtitle
        }
        switch status.state {
        case .idle: return connectionSubtitle
        case .thinking: return "Thinking…"
        case .queued: return "Queued"
        case .tool: return status.label.map { "Using " + $0 } ?? "Working…"
        case .error: return "Something went wrong"
        }
    }

    var avatarState: AvatarState {
        guard session == .live else { return .idle }
        if gateway?.state == .replaying { return .thinking }
        if liveStatus == .online, let state = statuses[selectedThreadID]?.state {
            return AvatarState(rawValue: state.rawValue) ?? .idle
        }
        return liveAvatarState
    }

    var hasDrafts: Bool {
        threads.contains {
            !$0.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    // MARK: Session entry and exit

    /// Enters the deliberately local demo. It can never run beside a foreground
    /// pairing attempt, and it never adopts or discards a saved credential.
    func enterDemo() {
        guard session == .pairing, !isPairing else { return }
        pairingAttempt += 1
        threads = DemoContent.threads()
        selectedThreadID = DemoContent.mainThreadID
        threadCenter = ThreadsCenter()
        jumpMessage = nil
        pairingNotice = nil
        avatarLoader = nil
        session = .demo
    }

    /// Leaves the demo for the pairing screen. Demo rows are memory only.
    func returnToPairing() {
        stopLiveIfNeeded()
        session = .pairing
        threads = []
        selectedThreadID = Self.placeholderThreadID
        threadCenter = ThreadsCenter()
        jumpMessage = nil
        pairingNotice = nil
        pairingCode = ""
        liveStatus = .idle
        liveSubtitle = LiveStatus.idle.subtitle
        liveAvatarState = .idle
    }

    /// Pairs this iPhone and opens its own store. A second submission while one is
    /// in flight is refused, and a result that arrives after the interface moved on
    /// is discarded without being saved.
    func pair() async {
        guard session == .pairing, !isPairing else { return }
        pairingNotice = nil

        let address = gatewayAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        let device = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = Wire.normalizePairCode(pairingCode)

        guard !address.isEmpty else {
            setPairingNotice(PairingCopy.missingAddress, tone: .error)
            Haptics.warning()
            return
        }

        let origin: GatewayOrigin
        do {
            origin = try GatewayOrigin(parsing: address)
        } catch let error as PairingError {
            setPairingNotice(PairingCopy.message(for: error), tone: .error)
            Haptics.warning()
            return
        } catch {
            setPairingNotice(PairingCopy.invalidOrigin, tone: .error)
            Haptics.warning()
            return
        }

        guard Wire.validPairCode(code) else {
            setPairingNotice(PairingCopy.invalidCode, tone: .error)
            Haptics.warning()
            return
        }
        guard Wire.validDeviceLabel(device) else {
            setPairingNotice(PairingCopy.invalidDeviceName, tone: .error)
            Haptics.warning()
            return
        }

        isPairing = true
        pairingAttempt += 1
        let attempt = pairingAttempt
        defer {
            if attempt == pairingAttempt { isPairing = false }
        }

        let paired: PairCredential
        do {
            paired = try await PairClient(origin: origin).pair(code: code, label: device)
        } catch let error as PairingError {
            guard attempt == pairingAttempt else { return }
            setPairingNotice(PairingCopy.message(for: error), tone: .error)
            Haptics.warning()
            return
        } catch {
            guard attempt == pairingAttempt else { return }
            setPairingNotice(PairingCopy.genericFailure, tone: .error)
            Haptics.warning()
            return
        }

        // The interface may have moved on while the request was in flight.
        guard attempt == pairingAttempt, session == .pairing, !Task.isCancelled else { return }

        let durable: DurableStore
        let directory = try? PairingStore.directory(for: paired)
        let created = directory.map { !FileManager.default.fileExists(atPath: $0.path) } ?? false
        do {
            let path = try PairingStore.databasePath(for: paired)
            durable = try DurableStore(path: path)
            PairingStore.protectDatabaseFiles(at: path)
        } catch {
            if created, let directory { try? FileManager.default.removeItem(at: directory) }
            setPairingNotice(PairingCopy.storeUnavailable, tone: .error)
            Haptics.warning()
            return
        }

        do {
            try KeychainCredentialStore().save(paired)
        } catch {
            await durable.close()
            if created, let directory { try? FileManager.default.removeItem(at: directory) }
            setPairingNotice(PairingCopy.keychainUnavailable, tone: .error)
            Haptics.warning()
            return
        }

        PairingStore.keepOnly(paired)
        canRetryRestore = false
        credential = paired
        store = durable
        pairingCode = ""
        pairingNotice = nil
        adoptLiveSession()
        startLiveIfNeeded()
        refreshAvatarSoon()
        Haptics.success()
    }

    /// Removes this iPhone's pairing and everything stored for it. It is entirely
    /// local, so it works offline, and it is only reached after an explicit
    /// confirmation that names the unsent drafts it discards.
    func unpair() async {
        guard session == .live else { return }
        do {
            try KeychainCredentialStore().delete()
        } catch {
            setPairingNotice(PairingCopy.keychainRemovalFailed, tone: .error)
            Haptics.warning()
            return
        }
        let originText = credential?.origin.description ?? gatewayAddress
        // Stop unconditionally: a session that was not running must still answer nothing,
        // and nothing named here may reach the next pairing.
        liveRunning = false
        stopLive()
        gateway = nil
        live.forgetSession()
        mediaComposer?.clearAll()
        mediaComposer = nil
        uploadsAvailable = false
        previews.removeAll()
        statuses.removeAll()
        activities.removeAll()
        models.removeAll()
        logins.removeAll()
        sendingThreads.removeAll()
        liveNotice = nil
        let previousStore = store
        store = nil
        credential = nil
        avatarLoader = nil
        threads = []
        selectedThreadID = Self.placeholderThreadID
        threadCenter = ThreadsCenter()
        jumpMessage = nil
        pairingCode = ""
        gatewayAddress = originText
        session = .pairing
        liveStatus = .idle
        liveSubtitle = LiveStatus.idle.subtitle
        liveAvatarState = .idle

        PairingStore.removeAll()
        setPairingNotice("Unpaired. Local messages and drafts have been removed.", tone: .information)
        await previousStore?.close()
    }

    // MARK: Scene lifecycle

    /// Foreground: resume live work and refresh the custom avatar. Terminal ends
    /// stay stopped until the owner pairs again.
    func activate() {
        isForeground = true
        guard session == .live else { return }
        startLiveIfNeeded()
        refreshAvatarSoon()
    }

    /// Background: stop the socket and its timers before suspension.
    func suspend() {
        isForeground = false
        stopLiveIfNeeded()
    }

    // MARK: Connection ends

    /// The transport saw a close this app cannot recover from. It stops the live
    /// work and states the honest reason; nothing reconnects or re-pairs by itself.
    func liveConnectionEnded(_ end: LiveEnd) {
        guard session == .live else { return }
        stopLiveIfNeeded()
        let status: LiveStatus
        switch end {
        case .revoked: status = .revoked
        case .updateRequired: status = .updateRequired
        case .replaced: status = .replaced
        }
        liveStatus = status
        liveSubtitle = status.subtitle
        liveAvatarState = status.avatarState
    }

    // MARK: Threads and drafts

    func selectThread(_ threadID: String) {
        guard threads.contains(where: { $0.id == threadID }) else { return }
        selectedThreadID = threadID
        if session == .live { selectedLiveThread(threadID) }
    }

    func setPairingNotice(_ text: String, tone: PairingNotice.Tone) {
        pairingNotice = PairingNotice(text: text, tone: tone)
    }

    func draft(for threadID: String) -> String {
        threads.first(where: { $0.id == threadID })?.draft ?? ""
    }

    func updateDraft(_ text: String, for threadID: String) {
        if let index = threads.firstIndex(where: { $0.id == threadID }) {
            threads[index].draft = text
        }
        if session == .live { persistLiveDraft(text, thread: threadID) }
    }

    /// Sends the selected thread's draft. The demo appends a visibly local row;
    /// live sends go through the durable outbox, which owns clearing the draft.
    @discardableResult
    func sendDraft() -> Bool {
        switch session {
        case .pairing:
            return false
        case .demo:
            return sendDemoDraft()
        case .live:
            return handleCommand() ? false : sendLiveDraft()
        }
    }

    private func sendDemoDraft() -> Bool {
        guard let index = threads.firstIndex(where: { $0.id == selectedThreadID }) else { return false }
        let text = threads[index].draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return false }

        let message = CompanionMessage(
            id: UUID().uuidString,
            role: .owner,
            text: text,
            sentAt: .now,
            delivery: .localDemo
        )
        threads[index].items.append(.message(message))
        threads[index].draft = ""
        threads[index].lastActivity = .now
        return true
    }

    // MARK: Live session plumbing

    func restoreSavedPairing() {
        guard session == .pairing, !isPairing else { return }
        canRetryRestore = false
        let keychain = KeychainCredentialStore()
        let saved: PairCredential
        do {
            guard let loaded = try keychain.load() else { return }
            saved = loaded
        } catch {
            canRetryRestore = true
            setPairingNotice(PairingCopy.credentialUnreadable, tone: .error)
            return
        }

        let durable: DurableStore
        do {
            let path = try PairingStore.databasePath(for: saved)
            durable = try DurableStore(path: path)
            PairingStore.protectDatabaseFiles(at: path)
        } catch {
            canRetryRestore = true
            setPairingNotice(PairingCopy.storeUnavailable, tone: .error)
            return
        }

        pairingCode = ""
        credential = saved
        store = durable
        adoptLiveSession()
        startLiveIfNeeded()
        refreshAvatarSoon()
    }

    /// Live rows never inherit the demo's sample conversations.
    private func adoptLiveSession() {
        session = .live
        threads = []
        selectedThreadID = Self.placeholderThreadID
        threadCenter = ThreadsCenter()
        jumpMessage = nil
        pairingNotice = nil
        if let origin = credential?.origin.description { gatewayAddress = origin }
        liveStatus = .connecting
        liveSubtitle = LiveStatus.connecting.subtitle
        liveAvatarState = LiveStatus.connecting.avatarState
        installAvatarLoader(for: credential)
    }

    /// One custom-avatar loader per paired origin: the cached manifest paints
    /// immediately and a refresh happens only when the app explicitly asks.
    private func installAvatarLoader(for credential: PairCredential?) {
        guard let credential, let origin = AvatarOrigin(credential.origin.url) else {
            avatarLoader = nil
            return
        }
        let cache = AvatarCache.inCachesDirectory()
            ?? AvatarCache(
                directory: FileManager.default.temporaryDirectory
                    .appendingPathComponent("PedellusAvatar", isDirectory: true)
            )
        let loader = CustomAvatarLoader(origin: origin, cache: cache)
        loader.start()
        avatarLoader = loader
    }

    private func refreshAvatarSoon() {
        guard isForeground, let loader = avatarLoader else { return }
        Task { await loader.refresh() }
    }

    private func startLiveIfNeeded() {
        guard session == .live,
              isForeground,
              credential != nil,
              store != nil,
              liveStatus.allowsConnection,
              !liveRunning
        else { return }
        liveRunning = true
        startLive()
    }

    private func stopLiveIfNeeded() {
        guard liveRunning else { return }
        liveRunning = false
        stopLive()
    }
}

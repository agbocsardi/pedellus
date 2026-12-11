import Foundation
import Observation
import PedellusCore

/// Main-actor presentation state for the app shell. Views own layout and scroll
/// physics; this model owns the session, threads, per-thread drafts, the local
/// demo, and the lifecycle of this iPhone's one live pairing.
///
/// Transport, replay and transcript projection reach the interface through the
/// live wiring extension (`startLive`, `stopLive`, `sendLiveDraft`,
/// `persistLiveDraft`, `selectedLiveThread`). This type only decides when that
/// work may run and what the shell shows while it does.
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
    var searchQuery = ""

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

    /// Main stays pinned first; side threads follow by activity, matching the PWA.
    var visibleThreads: [CompanionThread] {
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = query.isEmpty
            ? threads
            : threads.filter { $0.title.localizedCaseInsensitiveContains(query) }
        return matches.sorted { lhs, rhs in
            if lhs.isMain != rhs.isMain { return lhs.isMain }
            return lhs.lastActivity > rhs.lastActivity
        }
    }

    var connectionSubtitle: String {
        switch session {
        case .pairing: return "Not connected"
        case .demo: return "Local only"
        case .live: return liveSubtitle
        }
    }

    var avatarState: AvatarState {
        session == .live ? liveAvatarState : .idle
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
        searchQuery = ""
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
        searchQuery = ""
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
        guard !isPairing else { return }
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
        do {
            let path = try PairingStore.databasePath(for: paired, fresh: true)
            durable = try DurableStore(path: path)
            PairingStore.protectDatabaseFiles(at: path)
        } catch {
            PairingStore.removeAll()
            setPairingNotice(PairingCopy.storeUnavailable, tone: .error)
            Haptics.warning()
            return
        }

        do {
            try KeychainCredentialStore().save(paired)
        } catch {
            await durable.close()
            PairingStore.removeAll()
            setPairingNotice(PairingCopy.keychainUnavailable, tone: .error)
            Haptics.warning()
            return
        }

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
        stopLiveIfNeeded()
        if let store {
            await store.close()
        }
        store = nil

        let originText = credential?.origin.description ?? gatewayAddress
        var removedCredential = true
        do {
            try KeychainCredentialStore().delete()
        } catch {
            removedCredential = false
        }
        // Keep the isolated store when its credential is still in the Keychain, so
        // a failed removal never leaves a live-looking credential without history.
        if removedCredential {
            PairingStore.removeAll()
        }

        credential = nil
        avatarLoader = nil
        threads = []
        selectedThreadID = Self.placeholderThreadID
        searchQuery = ""
        pairingCode = ""
        gatewayAddress = originText
        session = .pairing
        liveStatus = .idle
        liveSubtitle = LiveStatus.idle.subtitle
        liveAvatarState = .idle

        if removedCredential {
            setPairingNotice(
                "Unpaired. Local messages, drafts and the device credential are gone from this iPhone.",
                tone: .information
            )
        } else {
            setPairingNotice(PairingCopy.keychainRemovalFailed, tone: .error)
            Haptics.warning()
        }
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
            return sendLiveDraft()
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

    /// Restores the one saved pairing at launch (never with `-demo`). A credential
    /// that cannot be read or whose store cannot be opened is removed rather than
    /// restored into a half-working session, and the owner is told why.
    private func restoreSavedPairing() {
        let keychain = KeychainCredentialStore()
        let saved: PairCredential
        do {
            guard let loaded = try keychain.load() else { return }
            saved = loaded
        } catch {
            try? keychain.delete()
            setPairingNotice(PairingCopy.credentialUnreadable, tone: .error)
            return
        }

        let durable: DurableStore
        do {
            let path = try PairingStore.databasePath(for: saved, fresh: false)
            durable = try DurableStore(path: path)
            PairingStore.protectDatabaseFiles(at: path)
        } catch {
            try? keychain.delete()
            setPairingNotice(PairingCopy.storeUnavailable, tone: .error)
            return
        }

        credential = saved
        store = durable
        adoptLiveSession()
        startLiveIfNeeded()
    }

    /// Live rows never inherit the demo's sample conversations.
    private func adoptLiveSession() {
        session = .live
        threads = []
        selectedThreadID = Self.placeholderThreadID
        searchQuery = ""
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

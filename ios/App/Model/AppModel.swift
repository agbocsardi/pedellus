import Foundation
import Observation

/// Main-actor presentation state for the visual shell. Views own layout and
/// scroll physics; this model owns the session, threads, per-thread drafts and
/// local demo sends. It has no transport, storage or credential behaviour.
@MainActor
@Observable
final class AppModel {
    enum Session: Equatable, Sendable {
        case pairing
        case demo
    }

    var avatarLoader: CustomAvatarLoader?
    let agentName = "Pedellus"

    private(set) var session: Session
    var threads: [CompanionThread]
    var selectedThreadID: String
    var searchQuery = ""
    var mediaComposer: MediaComposer?
    var uploadsAvailable = false

    struct PairingNotice: Equatable, Sendable {
        enum Tone: Equatable, Sendable {
            case information
            case error
        }

        let text: String
        let tone: Tone
    }

    // Pairing form state only. Nothing is sent or persisted in this slice.
    var gatewayAddress = ""
    var pairingCode = ""
    var deviceName = "iPhone"
    var pairingNotice: PairingNotice?

    init(startInDemo: Bool = ProcessInfo.processInfo.arguments.contains("-demo")) {
        threads = DemoContent.threads()
        selectedThreadID = DemoContent.mainThreadID
        session = startInDemo ? .demo : .pairing
    }

    var selectedThread: CompanionThread {
        threads.first(where: { $0.id == selectedThreadID }) ?? threads[0]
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
        session == .demo ? "Local only" : "Not connected"
    }

    var avatarState: AvatarState {
        .idle
    }

    var hasDrafts: Bool {
        threads.contains {
            !$0.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    func enterDemo() {
        threads = DemoContent.threads()
        selectedThreadID = DemoContent.mainThreadID
        searchQuery = ""
        pairingNotice = nil
        session = .demo
    }

    func returnToPairing() {
        searchQuery = ""
        pairingNotice = nil
        session = .pairing
    }

    func selectThread(_ threadID: String) {
        guard threads.contains(where: { $0.id == threadID }) else { return }
        selectedThreadID = threadID
    }

    func setPairingNotice(_ text: String, tone: PairingNotice.Tone) {
        pairingNotice = PairingNotice(text: text, tone: tone)
    }

    func draft(for threadID: String) -> String {
        threads.first(where: { $0.id == threadID })?.draft ?? ""
    }

    func updateDraft(_ text: String, for threadID: String) {
        guard let index = threads.firstIndex(where: { $0.id == threadID }) else { return }
        threads[index].draft = text
    }

    /// Appends a local demo message. It never pretends to be a gateway send.
    @discardableResult
    func sendDraft() -> Bool {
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
}

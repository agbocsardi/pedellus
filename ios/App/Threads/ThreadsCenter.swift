import Foundation
import Observation
import PedellusCore

/// The fixed owner-facing lines for thread management. Each is the one receipt for its outcome:
/// a refusal says what did not happen, and nothing here claims a result the gateway never gave.
enum ThreadsCopy {
    static let threadLimit = "Archive a side thread before creating another."
    static let cannotSave = "Can’t save offline on this device."
    static let needsConnection = "Thread controls need the live connection."
    static let offline = "Reconnect to change this thread."
    static let forkRejected = "Could not start a side thread from that message."
    static let renameFailed = "Could not rename this thread. Check the connection and try again."
    static let archiveFailed = "Could not change archive status. Check the connection and try again."
    static let restoreLimit = "Could not restore this thread. The open thread limit may have been reached."
    static let badTitle = "A title is 1–80 characters with no control characters."
    static let unconfirmed = "The gateway’s reply did not confirm this. Nothing was assumed."

    // Queued creates, as the list states them.
    static let queuedCreateWaiting = "Waits for connection"
    static let queuedCreateUnconfirmed = "Waiting to confirm"
    static let queuedCreateFailed = "Could not create"
}

/// Thread management for the one live pairing.
///
/// It owns the queued `thread.create` rows that survive a relaunch, the owner's rename and
/// archive receipts, this device's cached search and the debounced title search. It owns no
/// transport and no durable history: every request goes through `AppModel.requestLive(_:)`, every
/// row it shows comes from `AppModel.threads`, and only the gateway's own durable events change
/// either. It is one shared instance so the sheet, the quick bubbles and the shell's reconnect
/// hook all see the same queue and the same search.
///
/// Parent hooks, all optional and all safe to call again:
/// - `attach(_:)` once per pairing (the sheet and the hooks do this themselves).
/// - `resume(_:)` on every open stream: it sends what this pairing still owes.
/// - `takeFollow(_:)` after the thread list changes: it returns a just-created thread to open.
/// - `createThread(from:in:model:)` from a message's fork action.
@MainActor
@Observable
final class ThreadsCenter {
    static let shared = ThreadsCenter()

    /// One honest owner-facing line about the last thread operation. Replaced by the next one and
    /// cleared when the owner dismisses it or a new operation starts.
    struct Notice: Identifiable, Equatable, Sendable {
        enum Tone: Equatable, Sendable {
            case information
            case error
        }

        let id: Int
        let text: String
        let tone: Tone
    }

    /// A thread this device created and has not opened yet: it opens once the new thread's durable
    /// row arrives, and only while the owner is still in the thread it was created from.
    struct Follow: Equatable, Sendable {
        let thread: String
        let from: String
    }

    /// What asking for a new thread actually produced, for the caller's own layout decision.
    enum CreateReceipt: Equatable, Sendable {
        /// The gateway acknowledged it: the new thread opens when its durable row arrives.
        case created
        /// Saved on this device and waiting for an open stream. Nothing was refused.
        case queued
        /// Refused locally or by the gateway; the queued row or the notice says which.
        case refused
    }

    // MARK: Owner-visible state

    /// The owner's search field. Empty means browse.
    var searchQuery = ""

    /// This device's cached hits for the current query.
    private(set) var searchHits: [ThreadSearchHit] = []
    /// A title search is waiting on its debounce or on the gateway's reply.
    private(set) var remoteSearchPending = false
    /// The creates this pairing still owes, oldest first.
    private(set) var creates: [QueuedThreadCreate] = []
    private(set) var renamingThread: String?
    private(set) var archivingThread: String?
    private(set) var notice: Notice?
    private(set) var pendingFollow: Follow?

    // MARK: Plumbing

    private var queue: ThreadCreateStore?
    private var pairingIdentity: String?
    private var createsInFlight: Set<String> = []
    private var remoteMatches: Set<String> = []
    private var remoteAnswered: String?
    private var remoteTask: Task<Void, Never>?
    private var noticeID = 0

    // MARK: Pairing identity

    /// Bind to the model's current pairing. A different pairing starts with no queue, no hits and
    /// no notice: nothing saved for one pairing may be offered to another.
    func attach(_ model: AppModel) {
        let identity = model.credential.map { "\($0.origin.description)\u{0}\($0.label)" }
        guard identity != pairingIdentity else { return }
        pairingIdentity = identity
        resetSearch()
        creates = []
        renamingThread = nil
        archivingThread = nil
        notice = nil
        pendingFollow = nil
        guard let credential = model.credential,
              let directory = try? PairingStore.directory(for: credential) else {
            queue = nil
            return
        }
        let store = ThreadCreateStore(directory: directory)
        queue = store
        creates = store.load()
    }

    // MARK: Creation

    /// Start a side thread now.
    ///
    /// The row is saved for this pairing before anything is sent, so a create made offline waits
    /// for the next open stream and a relaunch still holds the same key. `from` must be an exact
    /// committed fork point (`committedOrigin(in:message:)`); nil starts an empty thread the
    /// gateway names itself, as the PWA does.
    ///
    /// - Returns: `.created` only when the gateway acknowledged this key; `.queued` when the row is
    ///   saved and waiting for an open stream; `.refused` when no thread will be created.
    @discardableResult
    func createThread(_ model: AppModel, from: ThreadOrigin? = nil) async -> CreateReceipt {
        attach(model)
        guard model.session == .live else {
            setNotice(ThreadsCopy.needsConnection, tone: .error)
            return .refused
        }
        if let from, !isForkPoint(from, in: model) {
            setNotice(ThreadsCopy.forkRejected, tone: .error)
            Haptics.warning()
            return .refused
        }
        let openSideThreads = ThreadPresentation.openThreads(model.threads).filter { !$0.isMain }
        guard openSideThreads.count < Wire.Limit.maxOpenThreads else {
            setNotice(ThreadsCopy.threadLimit, tone: .error)
            Haptics.warning()
            return .refused
        }
        guard let queue else {
            setNotice(ThreadsCopy.cannotSave, tone: .error)
            Haptics.warning()
            return .refused
        }

        let create = QueuedThreadCreate(
            key: freshRequestID(),
            title: nil,
            fromThread: from?.thread,
            fromMessage: from?.messageId,
            attempted: false,
            failed: false,
            createdAt: Date()
        )
        let next = creates + [create]
        do {
            try queue.save(next)
        } catch {
            // Nothing was saved, so nothing may look queued.
            setNotice(ThreadsCopy.cannotSave, tone: .error)
            Haptics.warning()
            return .refused
        }
        creates = next
        clearNotice()
        Haptics.light()
        return await send(create, model: model)
    }

    /// Start a side thread forked at exactly this message, when this device can prove the message
    /// is committed. The fork cutoff is that message and nothing after it; the gateway applies it.
    @discardableResult
    func createThread(
        from message: CompanionMessage,
        in thread: CompanionThread,
        model: AppModel
    ) async -> CreateReceipt {
        guard let origin = committedOrigin(in: thread, message: message) else {
            setNotice(ThreadsCopy.forkRejected, tone: .error)
            Haptics.warning()
            return .refused
        }
        return await createThread(model, from: origin)
    }

    /// The exact committed message a fork from this row would use, or nil when this device cannot
    /// prove one: no durable record, a split message whose parts have not all arrived, or a row
    /// that is no longer in the thread it was tapped in. A fork is never guessed at.
    func committedOrigin(in thread: CompanionThread, message: CompanionMessage) -> ThreadOrigin? {
        guard Wire.validThreadId(thread.id) else { return nil }
        guard !message.id.isEmpty, message.id.utf16.count <= 200 else { return nil }
        guard let durable = message.durable, Wire.isCursor(durable.cursor) else { return nil }
        guard durable.complete else { return nil }
        let present = thread.items.contains { item in
            guard case .message(let candidate) = item else { return false }
            return candidate.id == message.id
        }
        guard present else { return nil }
        return ThreadOrigin(thread: thread.id, messageId: message.id)
    }

    /// The stream just opened (the shell's reconnect hook): send every create this pairing still
    /// owes and re-arm a search the owner is still typing. A reply-less attempt is retried with
    /// its own key, so it can only ever be the same thread.
    func resume(_ model: AppModel) async {
        attach(model)
        guard model.session == .live, model.liveStatus == .online else { return }
        for create in creates where !create.failed {
            _ = await send(create, model: model)
        }
        if !ThreadSearch.normalized(searchQuery).isEmpty { updateSearch(model) }
    }

    /// Remove one queued create the owner no longer wants. This is local only: a create the
    /// gateway already made is an ordinary thread, not something a device can withdraw.
    func discardCreate(_ key: String, model: AppModel) {
        attach(model)
        guard let queue else { return }
        let next = creates.filter { $0.key != key }
        guard next.count != creates.count else { return }
        guard (try? queue.save(next)) != nil else {
            setNotice(ThreadsCopy.cannotSave, tone: .error)
            return
        }
        creates = next
    }

    // MARK: Rename

    /// Rename a side thread. The title is checked here as the gateway checks it, so a title it
    /// would refuse is never sent; the reply is the receipt, and the new title arrives with the
    /// durable `thread` event rather than being assumed.
    @discardableResult
    func rename(_ thread: CompanionThread, to title: String, model: AppModel) async -> Bool {
        attach(model)
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !thread.isMain, Wire.validThreadTitle(name) else {
            setNotice(ThreadsCopy.badTitle, tone: .error)
            Haptics.warning()
            return false
        }
        guard model.session == .live, model.liveStatus == .online else {
            setNotice(ThreadsCopy.offline, tone: .error)
            Haptics.warning()
            return false
        }
        guard renamingThread == nil else { return false }
        renamingThread = thread.id
        defer { renamingThread = nil }
        clearNotice()

        let request = ClientRequest.threadRename(
            id: freshRequestID(), thread: thread.id, title: name
        )
        switch await model.requestLive(request) {
        case .ok:
            model.refreshLive()
            Haptics.light()
            return true
        case .unknown:
            setNotice(ThreadsCopy.unconfirmed, tone: .error)
            Haptics.warning()
            return false
        case .failed, .notSent:
            setNotice(ThreadsCopy.renameFailed, tone: .error)
            Haptics.warning()
            return false
        }
    }

    // MARK: Archive and restore

    /// Archive or restore a side thread. The caller confirms first; the gateway's reply is the
    /// receipt, and the archive state follows its durable `thread` event.
    @discardableResult
    func setArchived(_ archived: Bool, thread: CompanionThread, model: AppModel) async -> Bool {
        attach(model)
        guard !thread.isMain, Wire.validThreadId(thread.id) else { return false }
        guard model.session == .live, model.liveStatus == .online else {
            setNotice(ThreadsCopy.offline, tone: .error)
            Haptics.warning()
            return false
        }
        guard archivingThread == nil else { return false }
        archivingThread = thread.id
        defer { archivingThread = nil }
        clearNotice()

        let request = ClientRequest.threadArchive(
            id: freshRequestID(), thread: thread.id, archived: archived
        )
        switch await model.requestLive(request) {
        case .ok:
            model.refreshLive()
            Haptics.light()
            return true
        case .unknown:
            setNotice(ThreadsCopy.unconfirmed, tone: .error)
            Haptics.warning()
            return false
        case .failed(.badRequest) where !archived:
            // Restoring past the open-thread limit is the one refusal with its own reason.
            setNotice(ThreadsCopy.restoreLimit, tone: .error)
            Haptics.warning()
            return false
        case .failed, .notSent:
            setNotice(ThreadsCopy.archiveFailed, tone: .error)
            Haptics.warning()
            return false
        }
    }

    // MARK: Navigation

    /// A thread this device created whose durable row has just arrived, or nil. It is handed over
    /// once: the caller selects it. A follow is dropped when the owner has already moved to
    /// another thread, because opening a thread out from under them is not what they asked for.
    func takeFollow(_ model: AppModel) -> String? {
        guard let follow = pendingFollow else { return nil }
        let arrived = model.threads.contains { $0.id == follow.thread }
        guard arrived else { return nil }
        pendingFollow = nil
        guard model.selectedThreadID == follow.from else { return nil }
        return follow.thread
    }

    // MARK: Search

    /// Recompute this device's hits and, when the stream is open and the query is one the gateway
    /// would take, arm the debounced title search behind it.
    func updateSearch(_ model: AppModel) {
        attach(model)
        refreshSearchHits(model)

        let query = ThreadSearch.normalized(searchQuery)
        remoteTask?.cancel()
        remoteTask = nil
        remoteSearchPending = false
        guard !query.isEmpty,
              ThreadSearch.isSendable(searchQuery),
              model.session == .live,
              model.liveStatus == .online else { return }

        remoteSearchPending = true
        remoteTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(250))
            } catch {
                return
            }
            guard !Task.isCancelled else { return }
            let outcome = await model.requestLive(
                .threads(id: freshRequestID(), query: ThreadSearch.normalized(query))
            )
            guard !Task.isCancelled, let self else { return }
            self.remoteTask = nil
            self.remoteSearchPending = false
            guard case .ok(.threads(let list)) = outcome else { return }
            // The owner may have typed on: a reply for an older query is not this list's answer.
            guard ThreadSearch.normalized(self.searchQuery) == query else { return }
            self.merge(list, into: model)
            self.remoteAnswered = query
            self.remoteMatches = Set(list.map(\.id))
            // Recomputed here, not through `updateSearch`: a refused request in a retry loop
            // would re-arm the same debounce forever.
            self.searchHits = ThreadSearch.local(
                threads: model.threads,
                query: self.searchQuery,
                remote: self.remoteMatches,
                agentName: model.agentName
            )
        }
    }

    /// Recompute this device's hits without arming the title search again: the query did not
    /// change, only the rows behind it (a projection pass, a title, an archive state).
    func refreshSearchHits(_ model: AppModel) {
        attach(model)
        let query = ThreadSearch.normalized(searchQuery)
        searchHits = ThreadSearch.local(
            threads: model.threads,
            query: searchQuery,
            remote: remoteAnswered == query ? remoteMatches : [],
            agentName: model.agentName
        )
    }

    /// Forget the query and every remote id behind it. Called when the sheet closes, so the next
    /// open starts from the owner's threads rather than the last search.
    func clearSearch() {
        remoteTask?.cancel()
        remoteTask = nil
        resetSearch()
    }

    // MARK: Notices

    func dismissNotice() {
        notice = nil
    }

    private func setNotice(_ text: String, tone: Notice.Tone) {
        noticeID += 1
        notice = Notice(id: noticeID, text: text, tone: tone)
    }

    private func clearNotice() {
        notice = nil
    }

    // MARK: Sending

    /// Send one queued create on the open stream.
    ///
    /// Outcomes are exactly this create's own. Without an open stream, `notSent` wrote nothing and
    /// the row stays queued; a `.unknown` was written with no reply, and because the key is
    /// idempotent it stays queued for the next open stream instead of being failed or duplicated. A
    /// refusal is final and local: the row keeps saying so and nothing is resent by itself.
    private func send(_ create: QueuedThreadCreate, model: AppModel) async -> CreateReceipt {
        guard model.session == .live, model.liveStatus == .online else { return .queued }
        guard !createsInFlight.contains(create.key) else { return .queued }
        guard creates.contains(where: { $0.key == create.key && !$0.failed }) else { return .refused }
        createsInFlight.insert(create.key)
        defer { createsInFlight.remove(create.key) }

        let request = ClientRequest.threadCreate(
            id: freshRequestID(),
            key: create.key,
            title: create.title,
            from: create.origin,
            requireActiveContext: false
        )
        switch await model.requestLive(request) {
        case .ok(.threadCreated(let thread, _)):
            remove(create.key)
            pendingFollow = Follow(thread: thread, from: create.fromThread ?? model.selectedThreadID)
            // The new row is the gateway's durable `thread` event; this pass asks for it now.
            model.refreshLive()
            return .created
        case .ok:
            // A reply shaped for another op cannot acknowledge this create.
            setNotice(ThreadsCopy.unconfirmed, tone: .error)
            return .queued
        case .failed(let code):
            if create.origin != nil, code == .badRequest {
                // The gateway refused the fork point itself: this create can never succeed.
                remove(create.key)
                setNotice(ThreadsCopy.forkRejected, tone: .error)
            } else {
                mark(create.key, attempted: true, failed: true)
            }
            Haptics.warning()
            return .refused
        case .notSent:
            return .queued
        case .unknown:
            // Written, unanswered. The same key makes the retry the same request, so the row
            // keeps waiting rather than being failed or evicted.
            mark(create.key, attempted: true, failed: false)
            return .queued
        }
    }

    // MARK: Queue mutations

    private func remove(_ key: String) {
        guard let queue else { return }
        let next = creates.filter { $0.key != key }
        guard (try? queue.save(next)) != nil else { return }
        creates = next
    }

    private func mark(_ key: String, attempted: Bool, failed: Bool) {
        guard let queue, let index = creates.firstIndex(where: { $0.key == key }) else { return }
        var next = creates
        next[index].attempted = next[index].attempted || attempted
        next[index].failed = failed
        guard (try? queue.save(next)) != nil else { return }
        creates = next
    }

    // MARK: Helpers

    /// Whether a fork point this device holds is still committed and complete in that thread.
    private func isForkPoint(_ origin: ThreadOrigin, in model: AppModel) -> Bool {
        guard Wire.validThreadId(origin.thread) else { return false }
        guard let thread = model.threads.first(where: { $0.id == origin.thread }) else { return false }
        for item in thread.items {
            guard case .message(let message) = item, message.id == origin.messageId else { continue }
            return message.durable.map { Wire.isCursor($0.cursor) && $0.complete } ?? false
        }
        return false
    }

    /// Rows the gateway's title search named that this device has never shown. They are
    /// provisional: the next durable projection replaces them, and each carries no message, so
    /// nothing is implied about history this iPhone does not have.
    private func merge(_ list: [ThreadInfo], into model: AppModel) {
        guard !list.isEmpty else { return }
        var rows = model.threads
        let known = Set(rows.map(\.id))
        for info in list where !known.contains(info.id) {
            var row = CompanionThread(
                id: info.id,
                title: info.title,
                isMain: info.id == Wire.mainThread,
                lastActivity: ThreadPresentation.instant(info.lastAt) ?? .distantPast,
                items: [],
                draft: ""
            )
            row.isArchived = info.archived
            row.archiveReason = info.archivedReason
            row.badge = info.badge
            row.origin = info.origin
            rows.append(row)
        }
        guard rows.count != model.threads.count else { return }
        model.threads = rows
    }

    private func resetSearch() {
        remoteTask?.cancel()
        remoteTask = nil
        searchQuery = ""
        searchHits = []
        remoteMatches = []
        remoteAnswered = nil
        remoteSearchPending = false
    }

    /// A fresh request id in the protocol's alphabet, `[A-Za-z0-9_-]{1,64}`. The session matches a
    /// reply by this id and the request's op, so one id is never reused for another request.
    private func freshRequestID() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }
}

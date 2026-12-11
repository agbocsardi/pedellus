import Foundation
import PedellusCore

/// Durable-history projection for the live session: what `Transcript` maps from this
/// iPhone's own store, the drafts the owner is still writing, and the shared read state.
///
/// No method here opens a socket or stores an event; the session and the store own those.
/// Every mapping is a read of committed state, so a failed read keeps what the shell shows
/// and invents nothing.
extension AppModel {
    // MARK: Projection

    /// Re-read the stored threads and the conversations they hold.
    ///
    /// Coalesced: a burst of durable events costs one pass, plus at most one more for
    /// whatever arrived while that pass ran. The owner's own draft text and the selected
    /// thread survive every pass.
    func refreshLive() {
        scheduleProjection(full: true, threads: [])
    }

    /// Queue a projection pass for these threads, or for the whole stored list.
    func scheduleProjection(full: Bool, threads dirty: Set<String>) {
        live.fullRefresh = live.fullRefresh || full
        live.dirtyThreads.formUnion(dirty)
        guard live.refreshTask == nil else { return }
        let generation = live.generation
        live.refreshTask = Task { @MainActor [weak self] in
            await self?.runProjectionPass(generation: generation)
        }
    }

    private func runProjectionPass(generation: Int) async {
        while live.fullRefresh || !live.dirtyThreads.isEmpty {
            guard !Task.isCancelled, live.generation == generation else { return }
            let full = live.fullRefresh
            let dirty = live.dirtyThreads
            live.fullRefresh = false
            live.dirtyThreads = []
            await projectThreads(full: full, dirty: dirty, generation: generation)
        }
        // A pass cancelled by `stopLive()` leaves the handle cleared there, never here.
        guard !Task.isCancelled, live.generation == generation else { return }
        live.refreshTask = nil
    }

    private func projectThreads(full: Bool, dirty: Set<String>, generation: Int) async {
        guard let store, session == .live, live.generation == generation else { return }
        let infos: [ThreadInfo]
        do {
            infos = try await store.threads()
        } catch {
            // The stored list is unreadable: keep exactly what is on screen.
            return
        }
        let targets = full ? infos : infos.filter { dirty.contains($0.id) }
        guard !targets.isEmpty else { return }

        var rows = threads
        for info in targets {
            guard !Task.isCancelled, session == .live, live.generation == generation else { return }
            do {
                var row = try await Transcript.load(store: store, thread: info)
                // The composer's text is the owner's live edit; an older stored copy must
                // never replace it while this pass runs.
                if let existing = rows.first(where: { $0.id == info.id }) {
                    row.draft = existing.draft
                }
                if let index = rows.firstIndex(where: { $0.id == info.id }) {
                    rows[index] = row
                } else {
                    rows.append(row)
                }
                raiseSharedRead(thread: row.id, upTo: row.sharedRead)
            } catch {
                // Nothing is guessed to cover a failed read: the row already shown stays.
                continue
            }
        }

        guard !Task.isCancelled, live.generation == generation else { return }
        rows.sort(by: Self.threadOrder)
        threads = rows
        if !threads.contains(where: { $0.id == selectedThreadID }), let first = threads.first {
            selectedThreadID = first.id
        }
    }

    /// Main pinned first, then newest activity, then a stable id order.
    private static func threadOrder(_ lhs: CompanionThread, _ rhs: CompanionThread) -> Bool {
        if lhs.isMain != rhs.isMain { return lhs.isMain }
        if lhs.lastActivity != rhs.lastActivity { return lhs.lastActivity > rhs.lastActivity }
        return lhs.id < rhs.id
    }

    /// A live thread switch: the recorder belongs to one thread, the new thread's projection
    /// may be a commit behind, and a thread the owner is looking at is read.
    func selectedLiveThread(_ threadID: String) {
        guard session == .live else { return }
        mediaComposer?.threadDidChange(to: threadID)
        scheduleProjection(full: false, threads: [threadID])
        markRead(thread: threadID)
    }

    // MARK: Drafts

    /// Persist one thread's draft for the next launch.
    ///
    /// The composer's memory is the owner's text; this only saves it, in the order it was
    /// typed. A pasted MCP callback is never written: the gateway consumes it before
    /// admission and stores its own fixed notice, so a one-time authorization code must not
    /// reach this device's drafts.
    func persistLiveDraft(_ text: String, thread: String) {
        guard session == .live, let store, Wire.validThreadId(thread) else { return }

        if LiveState.callbackShaped(text) {
            guard !live.callbackDraftsCleared.contains(thread) else { return }
            live.callbackDraftsCleared.insert(thread)
            // Nothing from the earlier draft may linger behind a line that was never saved.
            Task { @MainActor in try? await store.clearDraft(thread: thread) }
            return
        }
        live.callbackDraftsCleared.remove(thread)

        live.draftVersions[thread, default: 0] += 1
        let version = live.draftVersions[thread] ?? 0
        Task { @MainActor [weak self] in
            // A newer keystroke already owns this draft.
            guard let self, self.live.draftVersions[thread] == version else { return }
            do {
                if text.isEmpty {
                    try await store.clearDraft(thread: thread)
                } else {
                    try await store.setDraft(thread: thread, text: text)
                }
            } catch {
                // The text is still on screen; a draft that could not be saved is silent.
            }
        }
    }

    // MARK: Shared reads

    /// The owner can see this thread: mark it read here, and share that mark with the
    /// gateway, which is what reaches the other devices and the unread state they show.
    func markRead(thread: String) {
        guard session == .live, let store,
              let index = threads.firstIndex(where: { $0.id == thread }) else { return }
        let cursor = threads[index].latestCursor
        guard Wire.isCursor(cursor), cursor > threads[index].viewMark else { return }
        threads[index].viewMark = cursor
        Task { @MainActor [weak self] in
            try? await store.setViewMark(thread: thread, cursor: cursor)
            guard let self else { return }
            await self.shareRead(thread: thread, upTo: cursor)
        }
    }

    /// Offer every mark this device holds above what the gateway confirmed, once per open
    /// stream: reads made offline are exactly what a reconnect syncs.
    private func sharePendingReads() async {
        guard session == .live, gateway?.state == .open else { return }
        for row in threads where row.viewMark > (live.sharedRead[row.id] ?? 0) {
            await shareRead(thread: row.id, upTo: row.viewMark)
        }
    }

    /// One view mark, once, and only above the shared cursor this device already knows.
    ///
    /// Fire and forget: the shared cursor follows the durable `read` event, never this
    /// reply. A mark the gateway refuses outright is settled locally so it is not offered on
    /// every reconnect.
    private func shareRead(thread: String, upTo: Int64) async {
        guard let gateway, gateway.state == .open,
              Wire.validThreadId(thread), Wire.isCursor(upTo) else { return }
        guard upTo > (live.sharedRead[thread] ?? 0) else { return }
        if let inFlight = live.readsInFlight[thread], inFlight >= upTo { return }
        let generation = live.generation
        live.readsInFlight[thread] = upTo
        let outcome = await gateway.request(.read(id: newLiveRequestID(), thread: thread, upTo: upTo))
        guard live.generation == generation else { return }
        if live.readsInFlight[thread] == upTo { live.readsInFlight[thread] = nil }
        switch outcome {
        case .ok, .notSent, .unknown:
            // Unshared stays unshared: the next open stream offers it again.
            break
        case .failed(.badRequest):
            settleSharedRead(thread: thread, upTo: upTo)
        case .failed:
            break
        }
    }

    /// A `read` event: the owner saw this thread up to `upTo` on some device. Only ever rises.
    func applySharedRead(thread: String, upTo: Int64) {
        guard Wire.isCursor(upTo), Wire.validThreadId(thread) else { return }
        raiseSharedRead(thread: thread, upTo: upTo)
        guard let index = threads.firstIndex(where: { $0.id == thread }) else { return }
        threads[index].sharedRead = max(threads[index].sharedRead, upTo)
        guard upTo > threads[index].viewMark else { return }
        threads[index].viewMark = upTo
        guard let store else { return }
        Task { @MainActor in
            try? await store.setViewMark(thread: thread, cursor: upTo)
        }
    }

    /// A mark the gateway will never take (a thread or cursor it no longer has) stops being
    /// offered: its shared cursor moves with it.
    func settleSharedRead(thread: String, upTo: Int64) {
        raiseSharedRead(thread: thread, upTo: upTo)
        if let index = threads.firstIndex(where: { $0.id == thread }) {
            threads[index].sharedRead = max(threads[index].sharedRead, upTo)
        }
    }

    private func raiseSharedRead(thread: String, upTo: Int64) {
        guard Wire.isCursor(upTo) else { return }
        live.sharedRead[thread] = max(live.sharedRead[thread] ?? 0, upTo)
    }
}

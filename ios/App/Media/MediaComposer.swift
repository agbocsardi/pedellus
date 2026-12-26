import SwiftUI
import Foundation
import Observation
import PedellusCore
import PhotosUI
import UIKit

/// One file the owner picked or recorded for a message and has not sent yet.
///
/// The private copy lives in `MediaPickStore`; this value is what the composer's rows and
/// the send path work with. A pick's `localID` never changes, so an upload that already
/// landed is reused instead of posting the same bytes twice.
struct MediaPick: Identifiable, Equatable, Sendable {
    /// Where this pick's upload stands. A retryable failure keeps the local bytes, so
    /// `waiting` is a state with a real next step rather than a dead end.
    enum State: Equatable, Sendable {
        case staged
        case uploading(Double)
        case uploaded(MediaUploadID)
        /// Still retryable (no connection, rate limited, gateway 5xx): the bytes are local.
        case waiting(MediaError)
        /// The gateway refused this file; the bytes are local, but retrying would not help.
        case failed(MediaError)
    }

    let localID: String
    /// The private copy's file name inside `MediaPickStore`: the pick's own id, so a long or
    /// multi-byte display name can never become a path.
    let fileName: String
    /// The bounded upload name (`X-Filename` before percent-encoding).
    let name: String
    let mimeType: String
    let byteCount: Int
    let pixels: MediaPreviewSize?
    /// The recording's length, for a pick that came from the recorder.
    let duration: TimeInterval?
    let stagedAt: Date
    var state: State
    /// The frozen send that owns this pick, when the owner already tapped Send for it while
    /// this iPhone could not upload. Nil while the pick still belongs to the draft.
    var queueKey: String? = nil

    var id: String { localID }
    var kind: MediaKind { MediaKind.forUpload(mimeType: mimeType) }
    /// A recorded note names itself by kind, not by its timestamp (`pwa/app/src/chat/Attachments.tsx`).
    var isVoiceNote: Bool { duration != nil }
    var displayName: String { isVoiceNote ? "Voice note" : MediaName.displayName(name) }
    var sizeText: String { MediaFormat.bytes(byteCount) }
    var durationText: String? { duration.map(MediaFormat.length) }

    var uploadID: MediaUploadID? {
        if case .uploaded(let id) = state { return id }
        return nil
    }

    var progress: Double? {
        if case .uploading(let fraction) = state { return fraction }
        return nil
    }
}

/// A voice note being recorded in one thread's composer.
struct MediaRecording: Equatable, Sendable {
    enum Phase: Equatable, Sendable {
        /// The microphone permission prompt is up; nothing is captured yet.
        case starting
        case recording
    }

    let thread: String
    var phase: Phase
    var elapsed: TimeInterval
    /// `0…1` from `AVAudioRecorder`'s average power.
    var level: Double

    var clock: String { MediaFormat.clock(elapsed) }
}

/// One message the owner froze by tapping Send while this iPhone could not upload.
///
/// The text is exactly what was in the composer and the picks are the private copies it
/// already holds; neither is touched again until the send goes out, fails for good, or the
/// owner cancels. It is not a draft and it is not a send of anything the owner did not tap
/// Send for.
struct QueuedMediaSend: Identifiable, Equatable, Sendable {
    typealias State = StoredQueuedSend.State

    let key: String
    let thread: String
    let text: String
    let createdAt: Date
    let state: State
    /// The honest line for anything other than a plain wait (a refused file, a held thread).
    let note: String?
    let picks: [MediaPick]

    var id: String { key }
}

/// The composer's files for one thread: picks, their uploads and the voice-note recorder.
///
/// The app owns the request factory (`MediaServices`); this model owns per-thread staged
/// picks, one upload per pick, retry/remove, bounded persistence and the recorder's
/// lifecycle. It never invents a received attachment: only a `201` with a validated id
/// becomes `uploaded`.
///
/// Wiring (one instance per app, constructed beside `MediaServices`):
///
/// ```swift
/// let composer = MediaComposer(services: media, pairingDirectory: directory)
/// // send: ids in pick order, or throws while a pick has no id yet
/// let ids = try await composer.uploadIDs(thread: thread)
/// // after the outbox entry carrying those ids is saved:
/// composer.didEnqueue(thread: thread, uploadIDs: ids)
/// ```
///
/// - `picks(thread:)` is what the owner has staged and not sent; a pick a frozen send owns
///   (`queueKey`) is deliberately left out, so the draft strip and the send button only ever
///   act on what is still the owner's to change.
/// - `uploadIDs(thread:)` uploads anything still staged and hands out the ids in order. It
///   throws (keeping every pick) rather than returning a partial list.
/// - `didEnqueue(thread:uploadIDs:)` is the handoff: the send owns the ids from then on, so the picks
///   and their private copies go.
/// - `stopRecordingForSend()` is the one tap Send on a live recording: it stops, stages,
///   and reports whether the pick is really there, so a send never races an adoption.
/// - `threadDidChange(to:)`, `appDidEnterBackground()` and `writeAccessLost()` end a
///   recording honestly and keep what it captured as a pick for the thread it belonged to.
/// - `queueSend(key:thread:text:localIDs:)` freezes the exact text and the picks the owner
///   chose as one send when the upload cannot start; `queuedSends(thread:)` drives the strip
///   that shows it, `queuedUploadIDs(key:)` uploads its files, `didEnqueueQueued(key:)` hands
///   the ids to the outbox, and `cancelQueued(key:)` gives the picks back to the draft.
/// - `clearAll()` forgets every pick, copy, upload and frozen send: unpairing or a new
///   pairing must not inherit another session's files.
@MainActor
@Observable
final class MediaComposer {
    let services: MediaServices
    private let limits = MediaLimits.standard
    private let store: MediaPickStore?

    private var picksByThread: [String: [MediaPick]] = [:]
    /// One short line above the picks: a refused file, or why a recording ended.
    private(set) var notice: String?
    private(set) var recording: MediaRecording?

    private var startingMicrophone = false
    private var recordingThread: String?
    private var mirrorTask: Task<Void, Never>?
    private var sendTasks: [String: Task<[String], Error>] = [:]
    /// Frozen sends, oldest first, and the work that moves them. The index on disk holds them
    /// with the picks they own, so one save covers both halves of a freeze.
    private var queued: [StoredQueuedSend] = []
    private var queuedTasks: [String: Task<[String], Error>] = [:]
    private var queuedAttempts: Set<String> = []
    /// Keys whose outbox row is being written right now. From that moment the message is the
    /// thread's own, so a cancel may not return its files.
    private var queuedCommitting: Set<String> = []
    private var pendingSave: MediaPickIndex?
    private var saveTask: Task<Bool, Never>?
    private var freezing = Set<String>()
    private var loadTask: Task<Void, Never>?
    /// Bumped by `clearAll()`: work started for a previous session must not land.
    private var generation = 0
    private var closed = false

    init(services: MediaServices, pairingDirectory: URL) {
        let store = try? MediaPickStore(directory: pairingDirectory)
        self.services = services
        self.store = store
        self.notice = store == nil ? MediaError.storageFull.ownerMessage() : nil
        startLoading()
    }

    // MARK: Picks

    /// The picks one thread still has to send, oldest first.
    ///
    /// A pick a frozen send already owns is not one of them: the owner tapped Send for it, so
    /// it is no longer part of the draft and cannot be removed, retried or sent twice.
    func picks(thread: String) -> [MediaPick] {
        allPicks(thread: thread).filter { $0.queueKey == nil }
    }

    /// Whether this thread has a pick left to send. A frozen send does not count: its message
    /// is already the owner's own, waiting for a connection.
    func hasPicks(thread: String) -> Bool {
        !picks(thread: thread).isEmpty
    }

    /// Every pick this thread holds, the owner's draft first and frozen send files after.
    private func allPicks(thread: String) -> [MediaPick] {
        picksByThread[thread] ?? []
    }

    /// A pick's private copy, for a thumbnail. Nil once the pick is gone.
    func localFile(_ pick: MediaPick) -> URL? {
        store?.fileURL(forFileName: pick.fileName)
    }

    /// Photo-library picks (the system picker hands over only what the owner chose, so
    /// this never asks for library permission).
    func addPhotos(_ items: [PhotosPickerItem], thread: String) async {
        let started = generation
        await loadTask?.value
        guard started == generation, !closed else { return }
        guard !items.isEmpty else { return }
        var room = room(for: thread)
        guard room > 0 else {
            notice = roomProblem
            return
        }
        var staged: [MediaPick] = []
        var problems: [String] = []
        let results = await MediaPickers.photos(items, limits: limits)
        for result in results {
            guard room > 0 else {
                problems.append(roomProblem)
                break
            }
            switch result {
            case .success(let picked):
                let outcome = await stage(picked)
                switch outcome {
                case .success(let pick):
                    staged.append(pick)
                    room -= 1
                case .failure(let error):
                    problems.append(error.ownerMessage(name: picked.name))
                }
            case .failure(let error):
                problems.append(error.ownerMessage())
            }
        }
        finishAdding(staged, started: started, thread: thread, problems: problems)
    }

    /// Files from the document picker, copied inside their security scope.
    func addFiles(at urls: [URL], thread: String) async {
        let started = generation
        await loadTask?.value
        guard started == generation, !closed else { return }
        guard !urls.isEmpty else { return }
        var room = room(for: thread)
        guard room > 0 else {
            notice = roomProblem
            return
        }
        var staged: [MediaPick] = []
        var problems: [String] = []
        for url in urls {
            guard room > 0 else {
                problems.append(roomProblem)
                break
            }
            let name = url.lastPathComponent.isEmpty ? "File" : url.lastPathComponent
            do {
                let picked = try MediaPickers.importedFile(at: url, limits: limits)
                let outcome = await stage(picked)
                switch outcome {
                case .success(let pick):
                    staged.append(pick)
                    room -= 1
                case .failure(let error):
                    problems.append(error.ownerMessage(name: picked.name))
                }
            } catch let error as MediaError {
                problems.append(error.ownerMessage(name: name))
            } catch {
                problems.append(MediaError.unreadableData.ownerMessage(name: name))
            }
        }
        finishAdding(staged, started: started, thread: thread, problems: problems)
    }

    /// The clipboard's image, read only because the owner tapped Paste.
    func addPastedImage(thread: String) async {
        let started = generation
        await loadTask?.value
        guard started == generation, !closed else { return }
        guard room(for: thread) > 0 else {
            notice = roomProblem
            return
        }
        let picked: PickedMedia
        do {
            guard let image = try MediaPickers.clipboardImage(limits: limits) else {
                notice = "There is no image on the clipboard."
                return
            }
            picked = image
        } catch let error as MediaError {
            notice = error.ownerMessage()
            return
        } catch {
            notice = MediaError.unreadableData.ownerMessage()
            return
        }
        let outcome = await stage(picked)
        switch outcome {
        case .success(let pick):
            finishAdding([pick], started: started, thread: thread, problems: [])
        case .failure(let error):
            notice = error.ownerMessage(name: picked.name)
        }
    }

    /// Drop one pick: its request stops and its accepted id is never reused.
    func remove(_ pick: MediaPick, thread: String) {
        guard var list = picksByThread[thread],
              let index = list.firstIndex(where: { $0.localID == pick.localID })
        else { return }
        list.remove(at: index)
        picksByThread[thread] = list.isEmpty ? nil : list
        scheduleSave()
        let localID = pick.localID
        let fileName = pick.fileName
        let store = self.store
        Task {
            await self.services.uploader.remove(localID)
            await store?.delete(fileNames: [fileName])
        }
    }

    /// Try the pick again. The uploader joins a request that is already running, so a
    /// second tap can never send the same bytes twice.
    func retry(_ pick: MediaPick, thread: String) {
        guard picksByThread[thread]?.contains(where: { $0.localID == pick.localID }) == true else {
            return
        }
        notice = nil
        Task {
            do {
                _ = try await self.upload(pick)
            } catch let error as MediaError {
                self.notice = error.uploadNote(name: pick.displayName)
            } catch {
                self.notice = MediaError.network.uploadNote(name: pick.displayName)
            }
        }
    }

    // MARK: Send handoff

    /// The upload ids for this thread's picks, in pick order.
    ///
    /// Anything still staged is uploaded first. A pick that cannot be uploaded throws and
    /// leaves every pick in place, so a send is never queued with half its files.
    func uploadIDs(thread: String) async throws -> [String] {
        guard hasPicks(thread: thread) else { return [] }
        if let running = sendTasks[thread] {
            do {
                return try await running.value
            } catch {
                throw (error as? MediaError) ?? MediaError.network
            }
        }
        let snapshot = picks(thread: thread)
        let task = Task { try await self.resolveUploadIDs(thread: thread, snapshot: snapshot) }
        sendTasks[thread] = task
        do {
            let ids = try await task.value
            sendTasks[thread] = nil
            return ids
        } catch {
            sendTasks[thread] = nil
            throw (error as? MediaError) ?? MediaError.network
        }
    }

    /// The send that carried these ids is queued: the outbox owns them now, so the picks
    /// and their private copies go. Nothing is dropped before this call, which is what
    /// keeps a failed send from losing its files.
    func didEnqueue(thread: String, uploadIDs: [String]) {
        let ids = Set(uploadIDs)
        let sent = picks(thread: thread).filter { pick in
            guard let id = pick.uploadID else { return false }
            return ids.contains(id.rawValue)
        }
        let consumed = Set(sent.map(\.localID))
        picksByThread[thread]?.removeAll { consumed.contains($0.localID) }
        notice = nil
        scheduleSave()
        guard !sent.isEmpty else { return }
        let localIDs = sent.map(\.localID)
        let fileNames = sent.map(\.fileName)
        let store = self.store
        Task {
            for localID in localIDs {
                await self.services.uploader.release(localID)
            }
            await store?.delete(fileNames: fileNames)
        }
    }

    // MARK: Queued sends

    /// Whether this device can freeze another send.
    ///
    /// The queue is bounded like the picks it carries, so an owner who never gets a
    /// connection is told to send or cancel one rather than losing the oldest silently.
    var canQueueSend: Bool { queued.count < MediaPickStore.Bounds.queuedSends }

    /// The sends this thread froze, oldest first.
    func queuedSends(thread: String) -> [QueuedMediaSend] {
        queued.filter { $0.thread == thread }.map { value($0) }
    }

    /// Every frozen send, oldest first: the resume pass works in this order, so messages keep
    /// the order the owner queued them.
    func queuedSends() -> [QueuedMediaSend] {
        queued.map { value($0) }
    }

    /// Wait for the stored index. A launch-time resume must not miss a send that was frozen
    /// before it, and this is the one point where the index is still loading.
    func awaitLoaded() async {
        await loadTask?.value
    }

    /// Freeze the exact text and the picks the owner chose as one send under `key`.
    ///
    /// `localIDs` are the picks the send owns: every one must still be an unsent pick of this
    /// thread, or nothing is frozen. The picks stay in private storage (they are the send's
    /// files) and stop appearing in the draft strip. Returns false, changing nothing, when
    /// there is no room or no store.
    @discardableResult
    func queueSend(key: String, thread: String, text: String, localIDs: [String]) async -> Bool {
        guard !closed, store != nil, Wire.validId(key), Wire.validThreadId(thread),
              canQueueSend, !queued.contains(where: { $0.key == key }),
              text.utf16.count <= Wire.Limit.sendTextChars,
              !localIDs.isEmpty,
              localIDs.count <= limits.maxAttachments,
              Set(localIDs).count == localIDs.count
        else { return false }

        let free = picks(thread: thread)
        let chosen = Set(localIDs)
        guard chosen.allSatisfy({ id in free.contains(where: { $0.localID == id }) }) else {
            return false
        }

        var list = picksByThread[thread] ?? []
        for index in list.indices where chosen.contains(list[index].localID) {
            list[index].queueKey = key
        }
        queued.append(StoredQueuedSend(
            key: key, thread: thread, text: text, localIDs: localIDs,
            createdAt: Date(), state: .waiting, note: nil
        ))
        if !list.isEmpty { picksByThread[thread] = list }
        freezing.insert(key)
        scheduleSave()
        let saved = await saveTask?.value == true
        freezing.remove(key)
        guard saved, !closed else {
            _ = cancelQueued(key: key)
            return false
        }
        return true
    }

    /// Whether an attempt for this send is running now (the strip's honest "Sending…").
    func isQueuedAttemptRunning(_ key: String) -> Bool {
        freezing.contains(key) || queuedAttempts.contains(key)
    }

    /// Whether the outbox row for this send is being written: from that moment the message is
    /// the thread's own, so its files are not the composer's to take back.
    func isQueuedCommit(_ key: String) -> Bool {
        queuedCommitting.contains(key)
    }

    /// Claim one attempt. A second trigger while it runs is dropped, not piled up.
    func beginQueuedAttempt(_ key: String) -> Bool {
        guard queued.contains(where: { $0.key == key }) else { return false }
        return queuedAttempts.insert(key).inserted
    }

    func endQueuedAttempt(_ key: String) {
        queuedAttempts.remove(key)
        queuedCommitting.remove(key)
    }

    /// The outbox owns this send from here. No `await` may sit between this check and the
    /// store write, so a cancel tapped on screen can never interleave with it.
    func beginQueuedCommit(_ key: String) -> Bool {
        guard queued.contains(where: { $0.key == key }),
              !queuedCommitting.contains(key) else { return false }
        queuedCommitting.insert(key)
        return true
    }

    func abandonQueuedCommit(_ key: String) {
        queuedCommitting.remove(key)
    }

    /// Replace one send's honest state. Nothing else about it changes.
    func setQueuedState(_ key: String, state: StoredQueuedSend.State, note: String?) {
        guard let index = queued.firstIndex(where: { $0.key == key }) else { return }
        guard queued[index].state != state || queued[index].note != note else { return }
        queued[index].state = state
        queued[index].note = note
        scheduleSave()
    }

    /// Upload just this send's picks, in the order the owner chose them.
    ///
    /// A joined caller waits for the same requests, and a pick set that changed under the
    /// attempt throws rather than uploading something else. An empty list is a text-only
    /// send and needs no upload.
    func queuedUploadIDs(key: String) async throws -> [String] {
        guard let entry = queued.first(where: { $0.key == key }) else { throw MediaError.cancelled }
        let snapshot = queuedPicks(key: key, thread: entry.thread)
        guard !snapshot.isEmpty, snapshot.map(\.localID) == entry.localIDs else { throw MediaError.cancelled }
        if let running = queuedTasks[key] {
            do {
                return try await running.value
            } catch {
                throw (error as? MediaError) ?? MediaError.network
            }
        }
        let task = Task {
            try await self.resolveQueuedUploadIDs(key: key, thread: entry.thread, snapshot: snapshot)
        }
        queuedTasks[key] = task
        do {
            let ids = try await task.value
            queuedTasks[key] = nil
            return ids
        } catch {
            queuedTasks[key] = nil
            throw (error as? MediaError) ?? MediaError.network
        }
    }

    /// The send carrying this entry is in the outbox: the entry, its picks and their private
    /// copies go. The outbox owns the text and the upload ids from here on.
    func didEnqueueQueued(key: String) {
        guard let index = queued.firstIndex(where: { $0.key == key }) else { return }
        let entry = queued.remove(at: index)
        queuedAttempts.remove(key)
        queuedCommitting.remove(key)
        queuedTasks.removeValue(forKey: key)?.cancel()
        consumeQueuedPicks(entry)
        scheduleSave()
    }

    /// Take one send back: its entry goes and its picks return to this thread's draft strip
    /// exactly as they were. Returns the frozen text, so the caller can put it back into the
    /// draft when nothing newer is typed there.
    func cancelQueued(key: String) -> String? {
        guard !freezing.contains(key) else { return nil }
        guard let index = queued.firstIndex(where: { $0.key == key }),
              !queuedCommitting.contains(key) else { return nil }
        let entry = queued.remove(at: index)
        queuedAttempts.remove(key)
        queuedTasks.removeValue(forKey: key)?.cancel()

        let owned = entry.localIDs
        if var list = picksByThread[entry.thread] {
            for position in list.indices where list[position].queueKey == key {
                list[position].queueKey = nil
                // An interrupted upload's last word must not read as a refused file.
                list[position].state = .staged
            }
            picksByThread[entry.thread] = list
        }
        scheduleSave()
        if !owned.isEmpty {
            let uploader = services.uploader
            Task {
                for localID in owned { await uploader.cancel(localID) }
            }
        }
        return entry.text
    }

    /// Re-arm one send for an immediate attempt: the owner's own Retry (a refused send) or
    /// "Send now" (a waiting one). Nothing about the text, the picks or the key changes, and a
    /// held send stays held until its thread is writable again.
    func retryQueued(key: String) -> Bool {
        guard let index = queued.firstIndex(where: { $0.key == key }),
              queued[index].state != .held else { return false }
        queued[index].state = .waiting
        queued[index].note = nil
        scheduleSave()
        return true
    }

    private func value(_ send: StoredQueuedSend) -> QueuedMediaSend {
        QueuedMediaSend(
            key: send.key,
            thread: send.thread,
            text: send.text,
            createdAt: send.createdAt,
            state: send.state,
            note: send.note,
            picks: queuedPicks(key: send.key, thread: send.thread)
        )
    }

    private func queuedPicks(key: String, thread: String) -> [MediaPick] {
        guard let entry = queued.first(where: { $0.key == key }) else { return [] }
        let owned = allPicks(thread: thread).filter { $0.queueKey == key }
        return entry.localIDs.compactMap { id in owned.first { $0.localID == id } }
    }

    private func resolveQueuedUploadIDs(
        key: String, thread: String, snapshot: [MediaPick]
    ) async throws -> [String] {
        var ids: [String] = []
        for pick in snapshot {
            if let done = pick.uploadID {
                ids.append(done.rawValue)
                continue
            }
            ids.append(try await upload(pick).rawValue)
        }
        guard !closed, !Task.isCancelled,
              queuedPicks(key: key, thread: thread).map(\.localID) == snapshot.map(\.localID)
        else { throw MediaError.cancelled }
        return ids
    }

    private func consumeQueuedPicks(_ entry: StoredQueuedSend) {
        guard let list = picksByThread[entry.thread] else { return }
        let owned = list.filter { $0.queueKey == entry.key }
        guard !owned.isEmpty else { return }
        picksByThread[entry.thread] = list.filter { $0.queueKey != entry.key }
        if picksByThread[entry.thread]?.isEmpty == true { picksByThread[entry.thread] = nil }
        let localIDs = owned.map(\.localID)
        let fileNames = owned.map(\.fileName)
        let uploader = services.uploader
        let store = self.store
        Task {
            for localID in localIDs { await uploader.release(localID) }
            await store?.delete(fileNames: fileNames)
        }
    }

    // MARK: Voice notes

    /// The microphone prompt happens here, on the owner's tap, never at launch.
    func startRecording(thread: String) async {
        await loadTask?.value
        guard !closed, !startingMicrophone, recording == nil, !services.recorder.isRecording else { return }
        startingMicrophone = true
        defer { startingMicrophone = false }
        notice = nil
        recordingThread = thread
        recording = MediaRecording(thread: thread, phase: .starting, elapsed: 0, level: 0)
        startMirroring()
        do {
            try await services.recorder.start(threadID: thread)
        } catch MediaError.cancelled {
            return
        } catch let error as MediaError {
            abandonRecording()
            notice = error.ownerMessage()
            return
        } catch {
            abandonRecording()
            notice = MediaError.recordingUnavailable.ownerMessage()
            return
        }
        // The thread, the app or its write access may have gone while the prompt was up:
        // nobody could stop this recording, so let it go now.
        guard recordingThread == thread else {
            services.recorder.cancel()
            services.recorder.clearDraft()
            return
        }
    }

    /// Stop and keep the note as a pick. The owner sends it with the message; a recording
    /// is never uploaded on someone else's tap.
    func stopRecordingAsPick() {
        guard let taken = takeRecordingForPick() else { return }
        Task { await self.adopt(taken.draft, thread: taken.thread, hint: nil) }
    }

    /// One tap on Send: stop the note, stage it as this thread's pick, and report whether
    /// that pick is really there for `thread`.
    ///
    /// `true` only when this call staged the pick in the same session it started in; the
    /// caller may then send. `false` for everything else, in particular a note that had
    /// already ended on its own (cap, size, interruption, background, thread change,
    /// read-only) — that ending is being kept by its own path, and a send must never race
    /// it or send bytes the owner did not get to review. Nothing is uploaded here: the
    /// send's own upload step still owns the ids (`uploadIDs(thread:)`).
    func stopRecordingForSend() async -> Bool {
        guard let current = recording, current.phase == .recording else { return false }
        let started = generation
        let thread = current.thread
        guard let taken = takeRecordingForPick() else { return false }
        let staged = await adopt(taken.draft, thread: thread, hint: nil)
        guard let pick = staged,
              !closed, generation == started,
              picks(thread: thread).contains(where: { $0.localID == pick.localID })
        else { return false }
        return true
    }

    /// Discard the recording and let the microphone go.
    func cancelRecording() {
        recording = nil
        recordingThread = nil
        stopMirroring()
        services.recorder.cancel()
        services.recorder.clearDraft()
    }

    /// Take the recording row down and finish the recorder once, for the keep and the send
    /// paths alike: whatever ends up keeping or discarding the audio says the same thing.
    private func takeRecordingForPick() -> (thread: String, draft: VoiceNoteDraft)? {
        guard let current = recording, current.phase == .recording,
              services.recorder.isRecording
        else { return nil }
        recording = nil
        recordingThread = nil
        stopMirroring()
        notice = nil
        guard let draft = services.recorder.stop() else {
            if case .failed(let error) = services.recorder.phase {
                notice = error.ownerMessage()
            } else {
                notice = MediaError.nothingRecorded.ownerMessage()
            }
            services.recorder.clearDraft()
            return nil
        }
        return (current.thread, draft)
    }

    // MARK: Lifecycle

    /// The app moved to another thread: a recording in the old one ends and is kept there.
    func threadDidChange(to thread: String) {
        guard let current = recording, current.thread != thread else { return }
        recording = nil
        recordingThread = nil
        stopMirroring()
        if services.recorder.phase == .requestingPermission { services.recorder.cancel() }
        guard let draft = services.recorder.threadDidChange(to: thread) else { return }
        let hint = VoiceNoteStopReason.threadChange.hint
        notice = hint
        Task { await self.adopt(draft, thread: current.thread, hint: hint) }
    }

    /// iOS stops the microphone in the background, so the note ends honestly and is kept.
    /// Staged picks and uploads need nothing here: their copies are already on disk.
    func appDidEnterBackground() {
        guard let current = recording else { return }
        recording = nil
        recordingThread = nil
        stopMirroring()
        if services.recorder.phase == .requestingPermission { services.recorder.cancel() }
        guard let draft = services.recorder.appDidEnterBackground() else { return }
        let hint = VoiceNoteStopReason.background.hint
        notice = hint
        Task { await self.adopt(draft, thread: current.thread, hint: hint) }
    }

    /// The thread turned read-only while recording. The picks stay: the thread may return.
    func writeAccessLost() {
        guard let current = recording else { return }
        recording = nil
        recordingThread = nil
        stopMirroring()
        if services.recorder.phase == .requestingPermission { services.recorder.cancel() }
        guard let draft = services.recorder.writeAccessLost() else { return }
        let hint = VoiceNoteStopReason.writeAccess.hint
        notice = hint
        Task { await self.adopt(draft, thread: current.thread, hint: hint) }
    }

    /// Forget every pick, private copy and upload. Unpairing, a new pairing, or returning to
    /// the pairing screen calls this so one session's files can never reach another's.
    func clearAll() {
        closed = true
        generation += 1
        loadTask?.cancel()
        loadTask = nil
        stopMirroring()
        recording = nil
        recordingThread = nil
        services.recorder.cancel()
        services.recorder.clearDraft()
        sendTasks.values.forEach { $0.cancel() }
        sendTasks.removeAll()
        queuedTasks.values.forEach { $0.cancel() }
        queuedTasks.removeAll()
        queued.removeAll()
        queuedAttempts.removeAll()
        queuedCommitting.removeAll()
        pendingSave = nil

        let localIDs = picksByThread.values.flatMap { $0.map(\.localID) }
        picksByThread.removeAll()
        notice = nil
        let store = self.store
        Task {
            for localID in localIDs {
                await self.services.uploader.remove(localID)
            }
            await store?.clear()
        }
    }

    // MARK: Staging

    private func stage(
        _ picked: PickedMedia,
        duration: TimeInterval? = nil
    ) async -> Result<MediaPick, MediaError> {
        guard !closed, let store else { return .failure(.storageFull) }
        guard picked.byteCount > 0 else { return .failure(.unreadableData) }
        guard picked.byteCount <= limits.uploadBytes else {
            return .failure(.fileTooLarge(limit: limits.uploadBytes))
        }
        let localID = UUID().uuidString
        let name = MediaName.bounded(
            picked.name,
            mimeType: picked.mimeType,
            limit: limits.uploadNameCharacters
        )
        // The private copy is named by its id alone: a display name may be 120 characters,
        // which can exceed the file system's byte limit for one component.
        let fileName = localID
        do {
            try await store.write(picked.data, fileName: fileName)
        } catch {
            return .failure(.storageFull)
        }
        return .success(MediaPick(
            localID: localID,
            fileName: fileName,
            name: name,
            mimeType: picked.announcedType,
            byteCount: picked.byteCount,
            pixels: picked.pixels,
            duration: duration,
            stagedAt: Date(),
            state: .staged
        ))
    }

    /// Move a finished recording into private storage and keep it as this thread's pick.
    /// The pick is the result, so a caller that wants to act on it (the one tap Send) waits
    /// for the copy to land instead of guessing; every refusal returns nil.
    @discardableResult
    private func adopt(_ draft: VoiceNoteDraft, thread: String, hint: String?) async -> MediaPick? {
        let startGeneration = generation
        defer {
            draft.delete()
            if services.recorder.draft?.url == draft.url { services.recorder.clearDraft() }
        }
        guard !closed, let store else {
            notice = MediaError.storageFull.ownerMessage()
            return nil
        }
        guard room(for: thread) > 0 else {
            notice = roomProblem
            return nil
        }
        let localID = UUID().uuidString
        let name = MediaName.bounded(
            draft.name,
            mimeType: draft.mimeType,
            limit: limits.uploadNameCharacters
        )
        let fileName = localID
        do {
            try await store.move(from: draft.url, to: fileName)
        } catch {
            notice = MediaError.storageFull.ownerMessage()
            return nil
        }
        guard !closed, generation == startGeneration else {
            await store.delete(fileNames: [fileName])
            return nil
        }
        let pick = MediaPick(
            localID: localID,
            fileName: fileName,
            name: name,
            mimeType: draft.mimeType,
            byteCount: draft.byteCount,
            pixels: nil,
            duration: draft.duration,
            stagedAt: Date(),
            state: .staged
        )
        guard add([pick], thread: thread) else { return nil }
        if let hint {
            notice = hint
        }
        if hint == nil { startEagerUpload(pick) }
        return pick
    }

    private func finishAdding(_ staged: [MediaPick], started: Int, thread: String, problems: [String]) {
        if !staged.isEmpty {
            guard started == generation else {
                Task { await store?.delete(fileNames: staged.map(\.fileName)) }
                return
            }
            guard add(staged, thread: thread) else { return }
            for pick in staged {
                startEagerUpload(pick)
            }
        }
        if !problems.isEmpty {
            notice = problems.joined(separator: " ")
        } else if !staged.isEmpty {
            notice = nil
        }
    }

    private func add(_ staged: [MediaPick], thread: String) -> Bool {
        let all = picksByThread.values.flatMap { $0 }
        let threads = picksByThread.values.filter { !$0.isEmpty }.count
        guard !closed, staged.count <= room(for: thread),
              hasPicks(thread: thread) || threads < MediaPickStore.Bounds.threads,
              all.count + staged.count <= MediaPickStore.Bounds.picks,
              (all + staged).reduce(0, { $0 + $1.byteCount }) <= MediaPickStore.Bounds.bytes
        else {
            Task { await store?.delete(fileNames: staged.map(\.fileName)) }
            notice = "Attachment storage is full. Send or remove pending files first."
            return false
        }
        var list = picksByThread[thread] ?? []
        list.append(contentsOf: staged)
        picksByThread[thread] = list
        scheduleSave()
        return true
    }

    private func room(for thread: String) -> Int {
        max(0, limits.maxAttachments - (picksByThread[thread]?.count ?? 0))
    }

    private var roomProblem: String {
        "Up to \(limits.maxAttachments) files per message."
    }

    // MARK: Uploads

    /// Upload ahead of the send, like the PWA: a send that follows reuses this request's id
    /// instead of posting the bytes again. A restored pick is never uploaded implicitly —
    /// nothing starts at launch.
    private func startEagerUpload(_ pick: MediaPick) {
        Task {
            do {
                _ = try await self.upload(pick)
            } catch let error as MediaError {
                if !error.mayRetry {
                    self.notice = error.uploadNote(name: pick.displayName)
                }
            } catch {}
        }
    }

    private func upload(_ pick: MediaPick) async throws -> MediaUploadID {
        guard !closed, picksByThread.values.contains(where: { $0.contains(where: { $0.localID == pick.localID }) }) else {
            throw MediaError.cancelled
        }
        guard let store else { throw MediaError.storageFull }
        guard let url = store.fileURL(forFileName: pick.fileName) else {
            throw MediaError.missingFile
        }
        if let accepted = await services.uploader.acceptedID(for: pick.localID) {
            setState(.uploaded(accepted), for: pick.localID)
            return accepted
        }
        let file = StagedMediaFile(
            localID: pick.localID,
            url: url,
            name: pick.name,
            mimeType: pick.mimeType,
            byteCount: pick.byteCount,
            pixels: pick.pixels,
            stagedAt: pick.stagedAt
        )
        setState(.uploading(0), for: pick.localID)
        do {
            let id = try await services.uploader.upload(file) { [self, localID = pick.localID] fraction in
                Task { @MainActor in
                    self.setState(.uploading(fraction), for: localID)
                }
            }
            setState(.uploaded(id), for: pick.localID)
            return id
        } catch {
            let mediaError = (error as? MediaError) ?? MediaError.network
            setState(mediaError.mayRetry ? .waiting(mediaError) : .failed(mediaError), for: pick.localID)
            throw mediaError
        }
    }

    private func resolveUploadIDs(thread: String, snapshot: [MediaPick]) async throws -> [String] {
        var ids: [String] = []
        for pick in snapshot {
            if let done = pick.uploadID {
                ids.append(done.rawValue)
                continue
            }
            ids.append(try await upload(pick).rawValue)
        }
        guard !closed, !Task.isCancelled,
              picks(thread: thread).map(\.localID) == snapshot.map(\.localID)
        else { throw MediaError.cancelled }
        return ids
    }

    private func setState(_ state: MediaPick.State, for localID: String) {
        for (thread, list) in picksByThread {
            guard let index = list.firstIndex(where: { $0.localID == localID }) else { continue }
            var updated = list
            if case .uploading = state, updated[index].uploadID != nil { return }
            updated[index].state = state
            picksByThread[thread] = updated
            return
        }
    }

    // MARK: Recording mirror

    /// `VoiceNoteRecorder` publishes its meter; mirroring it here keeps the composer the one
    /// observable the composer views read, and lets the model end a recording it no longer
    /// owns (cap, interruption, background).
    private func startMirroring() {
        mirrorTask?.cancel()
        mirrorTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(120))
                guard !Task.isCancelled, let self else { return }
                self.syncRecording()
                if self.recording == nil { return }
            }
        }
    }

    private func stopMirroring() {
        mirrorTask?.cancel()
        mirrorTask = nil
    }

    private func syncRecording() {
        guard var current = recording else { return }
        let recorder = services.recorder
        switch recorder.phase {
        case .requestingPermission:
            current.phase = .starting
            recording = current
        case .recording:
            current.phase = .recording
            current.elapsed = recorder.elapsed
            current.level = recorder.level
            recording = current
        case .stopped(let reason):
            recording = nil
            recordingThread = nil
            stopMirroring()
            notice = reason.hint
            if let draft = recorder.draft {
                Task { await self.adopt(draft, thread: current.thread, hint: reason.hint) }
            }
        case .failed(let error):
            abandonRecording()
            notice = error.ownerMessage()
        case .idle:
            recording = nil
            recordingThread = nil
            stopMirroring()
        }
    }

    private func abandonRecording() {
        recording = nil
        recordingThread = nil
        stopMirroring()
        services.recorder.clearDraft()
    }

    // MARK: Persistence

    private func startLoading() {
        guard let store else { return }
        let startGeneration = generation
        loadTask = Task { [weak self] in
            let stored = await store.load()
            guard let self, self.generation == startGeneration else { return }
            self.merge(stored)
        }
    }

    private func merge(_ stored: MediaPickIndex) {
        if stored.droppedSends > 0 {
            // The index dropped what it could not restore. Say so once instead of letting a
            // message the owner sent disappear without a word.
            notice = "Some queued messages could not be restored, so they were dropped."
        }
        queued = stored.sends
        guard !stored.picks.isEmpty else { return }
        // A pick added while the index was loading stays where the owner put it.
        let existing = Set(picksByThread.values.flatMap { $0.map(\.localID) })
        for item in stored.picks.sorted(by: { $0.stagedAt < $1.stagedAt }) {
            guard !existing.contains(item.localID) else { continue }
            var list = picksByThread[item.thread] ?? []
            guard list.count < limits.maxAttachments else { continue }
            list.append(pick(from: item))
            picksByThread[item.thread] = list
        }
        scheduleSave()
    }

    private func pick(from item: StoredMediaPick) -> MediaPick {
        let preview: MediaPreviewSize? = {
            guard let width = item.pixelWidth, let height = item.pixelHeight else { return nil }
            return MediaPreviewSize(width: width, height: height)
        }()
        return MediaPick(
            localID: item.localID,
            fileName: item.fileName,
            name: item.name,
            mimeType: item.mimeType,
            byteCount: item.byteCount,
            pixels: preview,
            duration: item.duration,
            stagedAt: item.stagedAt,
            state: .staged,
            queueKey: item.queueKey
        )
    }

    private func scheduleSave() {
        guard store != nil else { return }
        pendingSave = MediaPickIndex(
            picks: picksByThread.flatMap { entry in
                entry.value.map { pick in
                    StoredMediaPick(
                        localID: pick.localID,
                        thread: entry.key,
                        fileName: pick.fileName,
                        name: pick.name,
                        mimeType: pick.mimeType,
                        byteCount: pick.byteCount,
                        pixelWidth: pick.pixels?.width,
                        pixelHeight: pick.pixels?.height,
                        duration: pick.duration,
                        stagedAt: pick.stagedAt,
                        queueKey: pick.queueKey
                    )
                }
            },
            sends: queued
        )
        guard saveTask == nil else { return }
        saveTask = Task { await self.drainSaves() }
    }

    private func drainSaves() async -> Bool {
        defer { saveTask = nil }
        guard let store else { return false }
        var saved = false
        while let snapshot = pendingSave {
            pendingSave = nil
            saved = await store.save(snapshot)
            if !saved, !closed {
                notice = "Attachments could not be saved for later. Keep the app open."
            }
        }
        return saved
    }
}

import Foundation
import PedellusCore

/// One staged pick as it is written to disk.
///
/// Only display metadata and the private copy's name are stored. An accepted upload id is
/// deliberately never persisted: the gateway uses each id exactly once, so a restored pick
/// is uploaded again rather than risking a reuse the gateway would refuse.
struct StoredMediaPick: Codable, Sendable, Equatable {
    let localID: String
    let thread: String
    let fileName: String
    let name: String
    let mimeType: String
    let byteCount: Int
    let pixelWidth: Int?
    let pixelHeight: Int?
    let duration: Double?
    let stagedAt: Date
    /// The frozen send that owns this pick, or nil while it still belongs to the draft.
    /// Only this file name and its own metadata are stored: never a picker URL.
    let queueKey: String?
}

/// One message the owner froze while this iPhone could not reach the gateway.
///
/// The text is exactly what was in the composer, `localIDs` are the picks it owns (their
/// private copies are in this store), and `key` is the gateway's idempotency key for the
/// whole life of the send: every attempt, relaunch and reconnect uses it, so this message can
/// appear at most once. No callback URL is ever part of an entry.
struct StoredQueuedSend: Codable, Sendable, Equatable {
    enum State: String, Codable, Sendable {
        /// It goes out on the next trigger: the stream opened, the app came back, or the
        /// chat is on screen.
        case waiting
        /// An attempt failed for a reason the owner has to act on: retry, or cancel.
        case failed
        /// The thread is read-only, so nothing is attempted until it is restored.
        case held
    }

    let key: String
    let thread: String
    let text: String
    /// The picks this send owns, in the order the owner chose them.
    let localIDs: [String]
    let createdAt: Date
    var state: State
    /// One honest owner-facing line for anything other than a plain wait.
    var note: String?
}

/// Everything the composer restores at launch: the picks the owner staged and the sends
/// frozen before this device could upload them. Both live in one index, so a freeze and the
/// picks it owns can never disagree and one atomic save writes both.
struct MediaPickIndex: Sendable, Equatable {
    var picks: [StoredMediaPick] = []
    var sends: [StoredQueuedSend] = []
    /// Frozen sends the index could not restore (too old, too many, or missing a file), so
    /// the composer can say so instead of dropping them in silence.
    var droppedSends = 0

    static let empty = MediaPickIndex()
}

/// The composer's bounded private storage for unsent picks, per thread, across launches.
///
/// `StagedMediaStore` is deliberately process-scoped ("a relaunch clears whatever the
/// previous process left staged; the app's queue owns persistence"), so the composer keeps
/// its own copies and index here — including the index, so a restored pick can still be
/// uploaded after a relaunch.
///
/// Bounds: `LIMITS.maxAttachments` picks per thread, `Bounds.picks` files and
/// `Bounds.bytes` in total, at most `Bounds.threads` threads (the least recently used are
/// dropped) and nothing older than `MediaLimits.stagedTTL`. A frozen send keeps its files
/// for `Bounds.queuedAge` and its text for at most `Bounds.queuedSends` entries; freezing
/// never adds files, so it can never grow past the staging bounds. A corrupt, unreadable or
/// unversioned index drops every copy instead of showing files it cannot attribute to a
/// thread.
actor MediaPickStore {
    enum Bounds {
        static let threads = 4
        static let perThread = MediaLimits.standard.maxAttachments
        static let picks = 20
        static let bytes = 80 * 1024 * 1024
        static let age = MediaLimits.standard.stagedTTL
        /// Frozen sends kept at once. Each is bounded by the picks it already had.
        static let queuedSends = 8
        /// How long a frozen send waits for a connection before a launch drops it.
        static let queuedAge: TimeInterval = 7 * 24 * 60 * 60
    }

    nonisolated let directory: URL

    /// - Parameter directory: override for checks; the default lives in Application Support
    ///   beside the app's other private state.
    init(directory: URL? = nil) throws {
        let base = directory ?? FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("PedellusMedia", isDirectory: true)
        self.directory = base.appendingPathComponent("Composer", isDirectory: true)
        do {
            try FileManager.default.createDirectory(
                at: self.directory,
                withIntermediateDirectories: true,
                attributes: [
                    .posixPermissions: 0o700,
                    .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
                ]
            )
        } catch {
            throw MediaError.storageFull
        }
    }

    /// A private copy's URL, for a thumbnail or an upload. Never a caller-built path.
    nonisolated func fileURL(forFileName fileName: String) -> URL? {
        guard Self.isSafeFileName(fileName) else { return nil }
        return directory.appendingPathComponent(fileName, isDirectory: false)
    }

    // MARK: Reading

    /// The persisted index, verified and bounded. Copies this index does not reference are
    /// removed, so a half-written launch can never leave files behind.
    ///
    /// A frozen send is only restored with every file it owns. A send that lost a pick (its
    /// bytes were evicted, or the entry outlived `Bounds.queuedAge`) is dropped whole and
    /// counted in `droppedSends`: sending fewer files than the owner chose would be worse
    /// than saying they are gone.
    func load(now: Date = Date()) -> MediaPickIndex {
        let decoded: Index
        do {
            let data = try Data(contentsOf: indexURL)
            decoded = try JSONDecoder().decode(Index.self, from: data)
        } catch {
            removeFiles(keeping: [])
            return .empty
        }
        guard decoded.version >= 1, decoded.version <= Index.currentVersion else {
            removeFiles(keeping: [])
            return .empty
        }

        let storedSends = decoded.sends ?? []
        let freeCutoff = now.addingTimeInterval(-Bounds.age)
        let sendCutoff = now.addingTimeInterval(-Bounds.queuedAge)

        // Sends first, oldest first: the ones the owner waited longest for have to survive
        // the bound, and a pick is only kept for a send that survives.
        var sends: [StoredQueuedSend] = []
        var keys: Set<String> = []
        for send in storedSends.sorted(by: { $0.createdAt < $1.createdAt }) {
            guard sends.count < Bounds.queuedSends else { break }
            guard Self.isStoredSend(send), send.createdAt > sendCutoff,
                  keys.insert(send.key).inserted else { continue }
            sends.append(send)
        }

        var free: [StoredMediaPick] = []
        var owned: [String: [StoredMediaPick]] = [:]
        var seen: Set<String> = []
        for pick in decoded.picks {
            guard !pick.thread.isEmpty,
                  pick.thread.rangeOfCharacter(from: .newlines) == nil,
                  seen.insert(pick.localID).inserted,
                  let url = fileURL(forFileName: pick.fileName)
            else { continue }
            let size = Self.fileSize(url)
            guard size > 0, size <= Bounds.bytes else { continue }
            if let key = pick.queueKey {
                // A frozen send's files live as long as the send does; anything else is the
                // composer's own pick and expires on its own schedule.
                guard keys.contains(key), size == pick.byteCount else { continue }
                owned[key, default: []].append(Self.verified(pick, size: size))
            } else {
                guard pick.stagedAt > freeCutoff else { continue }
                free.append(Self.verified(pick, size: size))
            }
        }

        // Restorable sends first so their files keep their place under the total bounds; the
        // owner's unsent picks fill what is left, newest first.
        var ordered: [StoredMediaPick] = []
        var restorable: [StoredQueuedSend] = []
        for send in sends {
            let picks = owned[send.key] ?? []
            guard picks.count == send.localIDs.count, picks.allSatisfy({ $0.thread == send.thread }),
                  Set(picks.map(\.localID)) == Set(send.localIDs) else { continue }
            restorable.append(send)
            ordered.append(contentsOf: picks)
        }
        ordered.append(contentsOf: free.sorted { $0.stagedAt > $1.stagedAt })
        let kept = Self.bounded(ordered)

        var keptPicks: [String: Set<String>] = [:]
        for pick in kept {
            guard let key = pick.queueKey else { continue }
            keptPicks[key, default: []].insert(pick.localID)
        }
        var finalSends: [StoredQueuedSend] = []
        var keptKeys: Set<String> = []
        for send in restorable where keptPicks[send.key] == Set(send.localIDs) {
            finalSends.append(send)
            keptKeys.insert(send.key)
        }
        let finalPicks = kept.filter { pick in
            guard let key = pick.queueKey else { return true }
            return keptKeys.contains(key)
        }

        removeFiles(keeping: finalPicks.map(\.fileName))
        let index = MediaPickIndex(
            picks: finalPicks,
            sends: finalSends,
            droppedSends: max(0, storedSends.count - finalSends.count)
        )
        save(index)
        return index
    }

    // MARK: Writing

    /// Write one pick's bytes to private storage. The copy is atomic, file-protected and
    /// excluded from backup.
    func write(_ data: Data, fileName: String) throws {
        guard !data.isEmpty else { throw MediaError.unreadableData }
        guard let url = fileURL(forFileName: fileName) else { throw MediaError.unreadableData }
        do {
            try data.write(
                to: url,
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            protect(url)
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw MediaError.storageFull
        }
    }

    /// Move a caller-owned local file (a finished voice note) into this store. The caller
    /// must not delete the source afterwards; a copy fallback leaves it to the caller.
    func move(from source: URL, to fileName: String) throws {
        guard let destination = fileURL(forFileName: fileName) else {
            throw MediaError.unreadableData
        }
        do {
            try FileManager.default.moveItem(at: source, to: destination)
        } catch {
            do {
                try FileManager.default.copyItem(at: source, to: destination)
            } catch {
                throw MediaError.storageFull
            }
        }
        protect(destination)
    }

    /// Only prune during initial load. A concurrent import may be awaiting its index update.
    ///
    /// Returns false when the index could not be written: the picks and their files stay
    /// usable for this session, but a relaunch would not restore them.
    @discardableResult
    func save(_ index: MediaPickIndex) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let stored = Index(version: Index.currentVersion, picks: index.picks, sends: index.sends)
        guard let data = try? encoder.encode(stored) else { return false }
        do {
            try data.write(
                to: indexURL,
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            protect(indexURL)
        } catch {
            return false
        }
        return true
    }

    func delete(fileNames: [String]) {
        for name in fileNames {
            guard let url = fileURL(forFileName: name) else { continue }
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// Forget every staged pick: unpairing or a new pairing must not inherit these files.
    func clear() {
        removeFiles(keeping: [])
        try? FileManager.default.removeItem(at: indexURL)
    }

    // MARK: Internals

    private struct Index: Codable {
        /// Version 2 added frozen sends. A version 1 index decodes with none, so an upgrade
        /// keeps the picks the owner already staged.
        static let currentVersion = 2
        var version: Int
        var picks: [StoredMediaPick]
        var sends: [StoredQueuedSend]?
    }

    private var indexURL: URL {
        directory.appendingPathComponent("index.json", isDirectory: false)
    }

    /// A file name this store wrote: no separators, no control characters, no leading dot,
    /// so it can only ever name one file inside `directory`.
    private nonisolated static func isSafeFileName(_ name: String) -> Bool {
        guard !name.isEmpty, name.utf8.count <= 200 else { return false }
        guard !name.contains("/"), !name.contains("\\"), !name.hasPrefix(".") else { return false }
        return name.rangeOfCharacter(from: .controlCharacters) == nil
    }

    private nonisolated static func fileSize(_ url: URL) -> Int {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attributes?[.size] as? NSNumber)?.intValue ?? 0
    }

    /// The same pick with the size this store actually holds, never the announced one.
    private nonisolated static func verified(_ pick: StoredMediaPick, size: Int) -> StoredMediaPick {
        StoredMediaPick(
            localID: pick.localID,
            thread: pick.thread,
            fileName: pick.fileName,
            name: pick.name,
            mimeType: pick.mimeType,
            byteCount: size,
            pixelWidth: pick.pixelWidth,
            pixelHeight: pick.pixelHeight,
            duration: pick.duration,
            stagedAt: pick.stagedAt,
            queueKey: pick.queueKey
        )
    }

    /// A frozen send the gateway would accept as it stands. Anything that fails these is a
    /// stale or corrupt row, not a message the owner wrote.
    private nonisolated static func isStoredSend(_ send: StoredQueuedSend) -> Bool {
        guard Wire.validId(send.key), Wire.validThreadId(send.thread) else { return false }
        guard send.text.utf16.count <= Wire.Limit.sendTextChars else { return false }
        guard !send.localIDs.isEmpty else { return false }
        guard send.localIDs.count <= Wire.Limit.maxAttachments,
              Set(send.localIDs).count == send.localIDs.count,
              send.localIDs.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 200 })
        else { return false }
        guard send.note.map({
            $0.utf8.count <= 300 && $0.rangeOfCharacter(from: .controlCharacters) == nil
        }) ?? true else { return false }
        return true
    }

    /// Bounded by count, bytes, picks per thread and thread count, in the caller's order.
    private nonisolated static func bounded(_ picks: [StoredMediaPick]) -> [StoredMediaPick] {
        var perThread: [String: Int] = [:]
        var bytes = 0
        var kept: [StoredMediaPick] = []
        for pick in picks {
            guard kept.count < Bounds.picks, bytes + pick.byteCount <= Bounds.bytes else { continue }
            let count = perThread[pick.thread, default: 0]
            guard count < Bounds.perThread else { continue }
            perThread[pick.thread] = count + 1
            bytes += pick.byteCount
            kept.append(pick)
        }
        var order: [String] = []
        for pick in kept where !order.contains(pick.thread) {
            order.append(pick.thread)
        }
        let allowed = Set(order.prefix(Bounds.threads))
        return kept.filter { allowed.contains($0.thread) }
    }

    private func removeFiles(keeping names: [String]) {
        let keep = Set(names)
        guard let contents = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else {
            return
        }
        for name in contents where name != "index.json" && !keep.contains(name) {
            try? FileManager.default.removeItem(
                at: directory.appendingPathComponent(name, isDirectory: false)
            )
        }
    }

    private func protect(_ url: URL) {
        try? FileManager.default.setAttributes(
            [
                .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
                .posixPermissions: 0o600,
            ],
            ofItemAtPath: url.path
        )
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutable = url
        try? mutable.setResourceValues(values)
    }
}

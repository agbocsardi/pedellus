import Foundation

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
/// dropped) and nothing older than `MediaLimits.stagedTTL`. A corrupt, unreadable or
/// unversioned index drops every copy instead of showing files it cannot attribute to a
/// thread.
actor MediaPickStore {
    enum Bounds {
        static let threads = 4
        static let perThread = MediaLimits.standard.maxAttachments
        static let picks = 20
        static let bytes = 80 * 1024 * 1024
        static let age = MediaLimits.standard.stagedTTL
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

    /// The persisted picks, verified and bounded. Copies this index does not reference are
    /// removed, so a half-written launch can never leave files behind.
    func load(now: Date = Date()) -> [StoredMediaPick] {
        let decoded: Index
        do {
            let data = try Data(contentsOf: indexURL)
            decoded = try JSONDecoder().decode(Index.self, from: data)
        } catch {
            removeFiles(keeping: [])
            return []
        }
        guard decoded.version == Index.currentVersion else {
            removeFiles(keeping: [])
            return []
        }

        let cutoff = now.addingTimeInterval(-Bounds.age)
        var seen: Set<String> = []
        var valid: [StoredMediaPick] = []
        for pick in decoded.picks {
            guard !pick.thread.isEmpty,
                  pick.thread.rangeOfCharacter(from: .newlines) == nil,
                  pick.stagedAt > cutoff,
                  seen.insert(pick.localID).inserted,
                  let url = fileURL(forFileName: pick.fileName)
            else { continue }
            let size = Self.fileSize(url)
            guard size > 0, size <= Bounds.bytes else { continue }
            valid.append(StoredMediaPick(
                localID: pick.localID,
                thread: pick.thread,
                fileName: pick.fileName,
                name: pick.name,
                mimeType: pick.mimeType,
                byteCount: size,
                pixelWidth: pick.pixelWidth,
                pixelHeight: pick.pixelHeight,
                duration: pick.duration,
                stagedAt: pick.stagedAt
            ))
        }

        let kept = Self.bounded(valid)
        removeFiles(keeping: kept.map(\.fileName))
        save(kept)
        return kept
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
    func save(_ picks: [StoredMediaPick]) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(Index(version: Index.currentVersion, picks: picks)) else {
            return false
        }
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
        static let currentVersion = 1
        var version: Int
        var picks: [StoredMediaPick]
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

    /// Newest first, bounded by count, bytes, picks per thread and thread count.
    private nonisolated static func bounded(_ picks: [StoredMediaPick]) -> [StoredMediaPick] {
        let newestFirst = picks.sorted { $0.stagedAt > $1.stagedAt }
        var perThread: [String: Int] = [:]
        var bytes = 0
        var kept: [StoredMediaPick] = []
        for pick in newestFirst {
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

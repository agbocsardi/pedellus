import Foundation

/// One locally staged pick: a private copy the app can upload even after the picker's
/// access scope, the pasteboard or the Photos item has gone.
public struct StagedMediaFile: Sendable, Equatable, Identifiable {
    /// Stable per pick (a UUID string), used to dedupe uploads and to own upload ids.
    public let localID: String
    /// The private copy. Reading it needs no security scope.
    public let url: URL
    public let name: String
    public let mimeType: String
    public let byteCount: Int
    public let pixels: MediaPreviewSize?
    public let stagedAt: Date

    public var id: String { localID }
    public var kind: MediaKind { MediaKind.forUpload(mimeType: mimeType) }
    public var sizeText: String { MediaFormat.bytes(byteCount) }
    public var displayName: String { MediaName.displayName(name) }
}

/// Bounded private storage for picks awaiting a send.
///
/// A staged pick stays until the caller `consume`s (takes ownership of the bytes) or
/// `discard`s it; a relaunch clears whatever the previous process left staged, because
/// this store keeps no on-disk index and the app's queue owns persistence.
public actor StagedMediaStore {
    private struct Entry {
        let file: StagedMediaFile
        var lastUsed: Date
    }

    private let limits: MediaLimits
    private let directory: URL
    private let consumedDirectory: URL
    private var entries: [String: Entry] = [:]
    private var totalBytes = 0

    /// - Parameter directory: override for tests; the default lives in Application
    ///   Support beside the app's other private state.
    public init(limits: MediaLimits = .standard, directory: URL? = nil) throws {
        self.limits = limits
        let base = directory ?? FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("PedellusMedia", isDirectory: true)
        self.directory = base.appendingPathComponent("Staged", isDirectory: true)
        self.consumedDirectory = base.appendingPathComponent("Consumed", isDirectory: true)
        do {
            try Self.createPrivateDirectory(self.directory)
            try Self.createPrivateDirectory(self.consumedDirectory)
        } catch {
            throw MediaError.storageFull
        }
        Self.removeContents(of: self.directory)
    }

    // MARK: Staging

    /// Write one picked file to private storage. The whole value is bounded before a
    /// byte is written, and a copy that fails part-way never becomes an entry.
    @discardableResult
    public func stage(_ picked: PickedMedia) throws -> StagedMediaFile {
        guard picked.byteCount <= limits.uploadBytes else {
            throw MediaError.fileTooLarge(limit: limits.uploadBytes)
        }
        guard !picked.data.isEmpty else { throw MediaError.unreadableData }
        pruneExpired()
        guard entries.count < limits.stagedFiles,
              totalBytes + picked.byteCount <= limits.stagedTotalBytes
        else { throw MediaError.storageFull }

        let localID = UUID().uuidString
        let name = MediaName.bounded(picked.name, mimeType: picked.mimeType, limit: limits.uploadNameCharacters)
        let url = directory.appendingPathComponent("\(localID)-\(name)", isDirectory: false)
        do {
            try picked.data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var mutableURL = url
            try? mutableURL.setResourceValues(values)
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw MediaError.storageFull
        }
        let file = StagedMediaFile(
            localID: localID, url: url, name: name, mimeType: picked.announcedType,
            byteCount: picked.byteCount, pixels: picked.pixels, stagedAt: Date()
        )
        entries[localID] = Entry(file: file, lastUsed: Date())
        totalBytes += picked.byteCount
        return file
    }

    /// Stage a file that already exists on this device (a finished voice note, or any
    /// caller-owned local copy). The copy is moved into staged storage; the caller must
    /// not delete the source afterwards.
    @discardableResult
    public func stage(
        fileAt url: URL,
        name: String,
        mimeType: String,
        pixels: MediaPreviewSize? = nil
    ) throws -> StagedMediaFile {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        let byteCount = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        guard byteCount > 0 else { throw MediaError.unreadableData }
        guard byteCount <= limits.uploadBytes else {
            throw MediaError.fileTooLarge(limit: limits.uploadBytes)
        }
        pruneExpired()
        guard entries.count < limits.stagedFiles,
              totalBytes + byteCount <= limits.stagedTotalBytes
        else { throw MediaError.storageFull }

        let localID = UUID().uuidString
        let boundedName = MediaName.bounded(name, mimeType: mimeType, limit: limits.uploadNameCharacters)
        let destination = directory.appendingPathComponent("\(localID)-\(boundedName)", isDirectory: false)
        do {
            try FileManager.default.moveItem(at: url, to: destination)
        } catch {
            do {
                try FileManager.default.copyItem(at: url, to: destination)
            } catch {
                throw MediaError.storageFull
            }
        }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableDestination = destination
        try? mutableDestination.setResourceValues(values)

        let file = StagedMediaFile(
            localID: localID, url: destination, name: boundedName,
            mimeType: mimeType.isEmpty ? "application/octet-stream" : mimeType,
            byteCount: byteCount, pixels: pixels, stagedAt: Date()
        )
        entries[localID] = Entry(file: file, lastUsed: Date())
        totalBytes += byteCount
        return file
    }

    /// The staged file, still owned by this store.
    public func file(_ localID: String) throws -> StagedMediaFile {
        guard var entry = entries[localID] else { throw MediaError.missingFile }
        guard FileManager.default.fileExists(atPath: entry.file.url.path) else {
            removeEntry(localID)
            throw MediaError.missingFile
        }
        entry.lastUsed = Date()
        entries[localID] = entry
        return entry.file
    }

    /// Every staged pick, oldest first.
    public func all() -> [StagedMediaFile] {
        entries.values.map(\.file).sorted { $0.stagedAt < $1.stagedAt }
    }

    public var stagedBytes: Int { totalBytes }
    public var stagedCount: Int { entries.count }

    // MARK: Ownership

    /// Drop one staged copy. The caller gave up on the pick.
    public func discard(_ localID: String) {
        guard let entry = entries[localID] else { return }
        try? FileManager.default.removeItem(at: entry.file.url)
        removeEntry(localID)
    }

    public func discardAll() {
        for localID in entries.keys {
            if let entry = entries[localID] { try? FileManager.default.removeItem(at: entry.file.url) }
        }
        entries.removeAll()
        totalBytes = 0
        Self.removeContents(of: directory)
    }

    /// Take ownership of one pick: the copy is moved out of the staged area to a stable
    /// caller-owned URL that survives this process. The caller deletes it after the send
    /// is admitted (or gives it up).
    public func consume(_ localID: String) throws -> StagedMediaFile {
        let entry = try file(localID)
        let destination = uniqueConsumedURL(for: entry)
        do {
            try FileManager.default.moveItem(at: entry.url, to: destination)
        } catch {
            throw MediaError.storageFull
        }
        removeEntry(localID, deleteFile: false)
        return StagedMediaFile(
            localID: entry.localID, url: destination, name: entry.name, mimeType: entry.mimeType,
            byteCount: entry.byteCount, pixels: entry.pixels, stagedAt: entry.stagedAt
        )
    }

    /// Remove copies older than the configured TTL (never a caller-consumed file).
    @discardableResult
    public func pruneExpired(now: Date = Date()) -> [String] {
        let cutoff = now.addingTimeInterval(-limits.stagedTTL)
        var removed: [String] = []
        for (localID, entry) in entries where entry.file.stagedAt < cutoff {
            try? FileManager.default.removeItem(at: entry.file.url)
            removed.append(localID)
        }
        for localID in removed { removeEntry(localID) }
        return removed
    }

    // MARK: Internals

    private func removeEntry(_ localID: String, deleteFile: Bool = true) {
        guard let entry = entries.removeValue(forKey: localID) else { return }
        totalBytes = max(0, totalBytes - entry.file.byteCount)
        if deleteFile { try? FileManager.default.removeItem(at: entry.file.url) }
    }

    private func uniqueConsumedURL(for file: StagedMediaFile) -> URL {
        let base = consumedDirectory.appendingPathComponent("\(file.localID)-\(file.name)")
        if !FileManager.default.fileExists(atPath: base.path) { return base }
        return consumedDirectory.appendingPathComponent("\(UUID().uuidString)-\(file.name)")
    }

    private static func createPrivateDirectory(_ url: URL) throws {
        try FileManager.default.createDirectory(
            at: url, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
    }

    private static func removeContents(of directory: URL) {
        let manager = FileManager.default
        guard let names = try? manager.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names {
            try? manager.removeItem(at: directory.appendingPathComponent(name))
        }
    }
}

/// Deleting a caller-owned local copy (a consumed pick, a downloaded cache file).
public enum MediaLocalFiles {
    public static func delete(_ url: URL) {
        try? FileManager.default.removeItem(at: url)
    }

    /// A private directory under the app's temporary directory, created on demand.
    public static func makePrivateDirectory(named name: String) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(name, isDirectory: true)
        do {
            try FileManager.default.createDirectory(
                at: url, withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
            )
        } catch {
            throw MediaError.storageFull
        }
        return url
    }
}

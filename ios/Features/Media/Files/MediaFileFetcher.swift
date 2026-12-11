import Foundation

/// Which stored copy of a file to fetch.
public enum MediaFileVariant: String, Sendable, Equatable, CaseIterable {
    /// The original: the download, what the agent sees, and what is shared.
    case original
    /// An image's display copy, when the gateway made one.
    case preview
}

/// A bounded, authenticated copy on this device. Its URL is a plain local file:
/// Quick Look, the share sheet and audio playback never receive a gateway URL or cookie.
public struct DownloadedMediaFile: Sendable, Equatable {
    public let id: MediaUploadID
    public let variant: MediaFileVariant
    public let url: URL
    public let byteCount: Int
    public let contentType: String?
    public let fetchedAt: Date
}

/// Fetches and caches files from `GET /v1/files/<id>` through the supplied request
/// boundary: same HTTPS origin, no ambient cookies, no cache, redirects refused, and a
/// hard byte cap on every answer.
public actor MediaFileFetcher {
    private struct CacheEntry {
        let file: DownloadedMediaFile
        var lastUsed: Date
    }

    /// The bytes of an artifact document (bounded by `LIMITS.artifactBytes`).
    public struct FetchedData: Sendable {
        public let data: Data
        public let contentType: String?
        public let byteCount: Int
    }

    private nonisolated let boundary: MediaRequestBoundary
    private nonisolated let limits: MediaLimits
    private nonisolated let delegate: MediaDownloadSessionDelegate
    private nonisolated let session: URLSession
    private let directory: URL

    private var cache: [String: CacheEntry] = [:]
    private var totalBytes = 0
    private var inflight: [String: Task<DownloadedMediaFile, Error>] = [:]

    public init(boundary: MediaRequestBoundary, limits: MediaLimits = .standard, directory: URL? = nil) {
        self.boundary = boundary
        self.limits = limits
        let delegate = MediaDownloadSessionDelegate()
        self.delegate = delegate
        self.session = boundary.makeSession(delegate: delegate)
        let base = directory ?? FileManager.default
            .urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("PedellusMedia", isDirectory: true)
        self.directory = base.appendingPathComponent("Downloads", isDirectory: true)
        try? FileManager.default.createDirectory(
            at: self.directory, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
        // A relaunch starts with an empty index, so anything left on disk is unreferenced.
        for name in (try? FileManager.default.contentsOfDirectory(atPath: self.directory.path)) ?? [] {
            try? FileManager.default.removeItem(at: self.directory.appendingPathComponent(name))
        }
    }

    // MARK: Files

    /// One cached or freshly downloaded copy, at most the protocol's upload bound.
    /// `name` gives the local file its display name (share sheet / Quick Look show it).
    @discardableResult
    public func download(
        _ id: MediaUploadID,
        variant: MediaFileVariant = .original,
        name: String? = nil,
        mimeType: String? = nil,
        progress: (@Sendable (Int) -> Void)? = nil
    ) async throws -> DownloadedMediaFile {
        let key = cacheKey(id, variant)
        if var entry = cache[key], FileManager.default.fileExists(atPath: entry.file.url.path) {
            entry.lastUsed = Date()
            cache[key] = entry
            return entry.file
        }
        if let pending = inflight[key] {
            do { return try await pending.value } catch { throw (error as? MediaError) ?? .network }
        }

        let request: URLRequest
        do {
            let path = variant == .preview ? MediaPath.preview(id) : MediaPath.file(id)
            var built = try boundary.authenticatedRequest(path: path)
            built.httpMethod = "GET"
            built.cachePolicy = .reloadIgnoringLocalCacheData
            request = try boundary.validated(built)
        } catch {
            throw MediaError.untrustedRequest
        }

        let container = directory
            .appendingPathComponent("\(id.rawValue)-\(variant.rawValue)", isDirectory: true)
        let expectedName = name.map {
            MediaName.bounded($0, mimeType: mimeType ?? MediaName.mimeType(forName: $0), limit: limits.uploadNameCharacters)
        } ?? "file.\(MediaName.fileExtension(for: mimeType ?? "application/octet-stream"))"
        let target = container.appendingPathComponent(expectedName, isDirectory: false)
        let limit = limits.uploadBytes

        let task = Task<DownloadedMediaFile, Error> {
            try await self.performDownload(
                request, to: target, container: container, limit: limit,
                id: id, variant: variant, progress: progress
            )
        }
        inflight[key] = task
        do {
            let file = try await task.value
            inflight[key] = nil
            insert(file, for: key)
            return file
        } catch {
            inflight[key] = nil
            try? FileManager.default.removeItem(at: container)
            throw (error as? MediaError) ?? .network
        }
    }

    public func cached(_ id: MediaUploadID, variant: MediaFileVariant = .original) -> DownloadedMediaFile? {
        let key = cacheKey(id, variant)
        guard var entry = cache[key] else { return nil }
        guard FileManager.default.fileExists(atPath: entry.file.url.path) else {
            removeEntry(key)
            return nil
        }
        entry.lastUsed = Date()
        cache[key] = entry
        return entry.file
    }

    public func removeCached(_ id: MediaUploadID, variant: MediaFileVariant = .original) {
        removeEntry(cacheKey(id, variant))
    }

    public func clearCache() {
        for key in cache.keys { removeEntry(key) }
    }

    public var cachedBytes: Int { totalBytes }

    // MARK: Artifacts

    /// The artifact document, bounded by `LIMITS.artifactBytes`. Bytes are fetched through
    /// the same authenticated boundary and handed to the viewer as text only; the WebView
    /// never receives the request, the cookie or a gateway URL.
    public func artifactData(_ id: MediaUploadID) async throws -> FetchedData {
        let request: URLRequest
        do {
            var built = try boundary.authenticatedRequest(path: MediaPath.artifact(id))
            built.httpMethod = "GET"
            built.cachePolicy = .reloadIgnoringLocalCacheData
            request = try boundary.validated(built)
        } catch {
            throw MediaError.untrustedRequest
        }
        let temporary = FileManager.default.temporaryDirectory
            .appendingPathComponent("pedellus-artifact-\(UUID().uuidString).bin", isDirectory: false)
        defer { try? FileManager.default.removeItem(at: temporary) }
        let result = try await runDownload(request, to: temporary, limit: limits.artifactBytes, progress: nil)
        guard result.byteCount > 0, let data = try? Data(contentsOf: temporary) else {
            throw MediaError.unreadableData
        }
        guard data.count <= limits.artifactBytes else {
            throw MediaError.fileTooLarge(limit: limits.artifactBytes)
        }
        return FetchedData(data: data, contentType: result.contentType, byteCount: data.count)
    }

    // MARK: Transport

    private nonisolated func performDownload(
        _ request: URLRequest,
        to target: URL,
        container: URL,
        limit: Int,
        id: MediaUploadID,
        variant: MediaFileVariant,
        progress: (@Sendable (Int) -> Void)?
    ) async throws -> DownloadedMediaFile {
        do {
            try FileManager.default.createDirectory(
                at: container, withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
            )
        } catch {
            throw MediaError.storageFull
        }
        let partial = container.appendingPathComponent(".\(UUID().uuidString).part", isDirectory: false)
        guard FileManager.default.createFile(atPath: partial.path, contents: nil) else {
            throw MediaError.storageFull
        }
        let result = try await runDownload(request, to: partial, limit: limit, progress: progress)
        do {
            try? FileManager.default.removeItem(at: target)
            try FileManager.default.moveItem(at: partial, to: target)
        } catch {
            try? FileManager.default.removeItem(at: partial)
            throw MediaError.storageFull
        }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableTarget = target
        try? mutableTarget.setResourceValues(values)
        return DownloadedMediaFile(
            id: id, variant: variant, url: target, byteCount: result.byteCount,
            contentType: result.contentType, fetchedAt: Date()
        )
    }

    private nonisolated func runDownload(
        _ request: URLRequest,
        to fileURL: URL,
        limit: Int,
        progress: (@Sendable (Int) -> Void)?
    ) async throws -> (byteCount: Int, contentType: String?) {
        if !FileManager.default.fileExists(atPath: fileURL.path) {
            guard FileManager.default.createFile(atPath: fileURL.path, contents: nil) else {
                throw MediaError.storageFull
            }
        }
        guard let handle = try? FileHandle(forWritingTo: fileURL) else { throw MediaError.storageFull }
        let taskBox = TransferTaskBox()
        let resumeBox = TransferResumeBox<DownloadResult>()
        return try await withTaskCancellationHandler {
            let result = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<DownloadResult, Error>) in
                resumeBox.store(continuation)
                let task = session.dataTask(with: request)
                taskBox.adopt(task)
                delegate.register(task, handle: handle, limit: limit, progress: { received, _ in
                    progress?(Int(received))
                }, finish: { outcome in
                    resumeBox.resume(with: outcome.mapError { $0 as Error })
                })
                task.resume()
            }
            guard let url = result.url else { throw MediaError.invalidResponse }
            guard boundary.origin.contains(url) else { throw MediaError.untrustedRequest }
            guard result.status == 200 else { throw MediaError.invalidResponse }
            return (result.byteCount, result.contentType)
        } onCancel: {
            taskBox.cancel()
        }
    }

    // MARK: Cache bookkeeping

    private func cacheKey(_ id: MediaUploadID, _ variant: MediaFileVariant) -> String {
        "\(id.rawValue)-\(variant.rawValue)"
    }

    private func insert(_ file: DownloadedMediaFile, for key: String) {
        if let existing = cache[key] {
            totalBytes = max(0, totalBytes - existing.file.byteCount)
        }
        cache[key] = CacheEntry(file: file, lastUsed: Date())
        totalBytes += file.byteCount
        evict()
    }

    private func evict() {
        while totalBytes > limits.downloadedCacheBytes || cache.count > limits.downloadedCacheFiles {
            guard let oldest = cache.min(by: { $0.value.lastUsed < $1.value.lastUsed })?.key else { break }
            removeEntry(oldest)
        }
    }

    private func removeEntry(_ key: String) {
        guard let entry = cache.removeValue(forKey: key) else { return }
        totalBytes = max(0, totalBytes - entry.file.byteCount)
        try? FileManager.default.removeItem(at: entry.file.url.deletingLastPathComponent())
    }
}

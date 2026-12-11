import CryptoKit
import Foundation

public enum AvatarCacheError: Error, Equatable, Sendable {
    case tooLarge
}

public struct AvatarCacheLimits: Hashable, Sendable {
    /// Number of gateway origins whose cache is kept.
    public var maxOrigins: Int
    /// `/avatar/manifest.json` bodies larger than this are neither stored nor read.
    public var maxManifestBytes: Int
    /// One sprite larger than this is neither stored nor read.
    public var maxSpriteBytes: Int
    /// Sprites kept per origin; the oldest are evicted first.
    public var maxSpritesPerOrigin: Int
    /// Sprite bytes kept per origin; the oldest are evicted first.
    public var maxBytesPerOrigin: Int

    public init(
        maxOrigins: Int = 4,
        maxManifestBytes: Int = 64 * 1024,
        maxSpriteBytes: Int = 2 * 1024 * 1024,
        maxSpritesPerOrigin: Int = 24,
        maxBytesPerOrigin: Int = 24 * 1024 * 1024
    ) {
        self.maxOrigins = maxOrigins
        self.maxManifestBytes = maxManifestBytes
        self.maxSpriteBytes = maxSpriteBytes
        self.maxSpritesPerOrigin = maxSpritesPerOrigin
        self.maxBytesPerOrigin = maxBytesPerOrigin
    }

    public static let standard = AvatarCacheLimits()
}

/// Bounded, versioned on-disk cache for the manifest and the sprites of one or
/// more gateway origins.
///
/// Layout: `<directory>/<origin token>/manifest.json` and
/// `<directory>/<origin token>/sprites/<sprite token>.bin`. Every token is a
/// SHA-256 of an origin identity, sprite name and version, so nothing the gateway
/// says is ever used as a path component and a cache hit cannot escape `directory`.
public struct AvatarCache: Sendable {
    public let directory: URL
    public let limits: AvatarCacheLimits

    public init(directory: URL, limits: AvatarCacheLimits = .standard) {
        self.directory = directory
        self.limits = limits
    }

    /// The app's caches directory; the layer itself never picks a location.
    public static func inCachesDirectory(
        _ fileManager: FileManager = .default,
        limits: AvatarCacheLimits = .standard
    ) -> AvatarCache? {
        guard let caches = fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        return AvatarCache(
            directory: caches.appendingPathComponent("PedellusAvatar", isDirectory: true),
            limits: limits
        )
    }

    // MARK: Manifest

    /// The last successful manifest for this origin, for offline first paint.
    public func loadManifest(origin: AvatarOrigin) throws -> Data? {
        try readFile(manifestFile(for: origin), maxBytes: limits.maxManifestBytes)
    }

    public func storeManifest(_ data: Data, origin: AvatarOrigin) throws {
        guard !data.isEmpty, data.count <= limits.maxManifestBytes else { throw AvatarCacheError.tooLarge }
        try writeFile(data, to: manifestFile(for: origin))
        try pruneOrigins(keeping: origin)
    }

    /// Forgets the manifest after a real `{ "custom": false }` answer. Sprites are
    /// left to the size bounds: without a manifest nothing references them.
    public func clearManifest(origin: AvatarOrigin) throws {
        let file = manifestFile(for: origin)
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        try FileManager.default.removeItem(at: file)
    }

    // MARK: Sprites

    public func loadSprite(_ target: AvatarSpriteTarget, origin: AvatarOrigin) throws -> Data? {
        try readFile(spriteFile(for: target, origin: origin), maxBytes: limits.maxSpriteBytes)
    }

    public func storeSprite(_ data: Data, _ target: AvatarSpriteTarget, origin: AvatarOrigin) throws {
        guard !data.isEmpty, data.count <= limits.maxSpriteBytes else { throw AvatarCacheError.tooLarge }
        try writeFile(data, to: spriteFile(for: target, origin: origin))
        try pruneSprites(origin: origin)
    }

    // MARK: Layout

    private static let manifestFileName = "manifest.json"
    private static let spriteDirectoryName = "sprites"
    private static let spriteFileExtension = "bin"

    private func originDirectory(for origin: AvatarOrigin) -> URL {
        directory.appendingPathComponent(Self.token(origin.identity), isDirectory: true)
    }

    private func manifestFile(for origin: AvatarOrigin) -> URL {
        originDirectory(for: origin).appendingPathComponent(Self.manifestFileName)
    }

    private func spriteDirectory(for origin: AvatarOrigin) -> URL {
        originDirectory(for: origin).appendingPathComponent(Self.spriteDirectoryName, isDirectory: true)
    }

    private func spriteFile(for target: AvatarSpriteTarget, origin: AvatarOrigin) -> URL {
        let token = Self.token("\(target.name)|\(target.version ?? "")")
        return spriteDirectory(for: origin).appendingPathComponent("\(token).\(Self.spriteFileExtension)")
    }

    /// A fixed-width lowercase hex SHA-256 prefix: a safe path component for any input.
    static func token(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    // MARK: Bounded file I/O

    private func readFile(_ file: URL, maxBytes: Int) throws -> Data? {
        let attributes: [FileAttributeKey: Any]
        do {
            attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        }
        guard let size = (attributes[.size] as? NSNumber)?.intValue, size > 0, size <= maxBytes else { return nil }
        let data = try Data(contentsOf: file)
        return data.isEmpty ? nil : data
    }

    private func writeFile(_ data: Data, to file: URL) throws {
        try FileManager.default.createDirectory(
            at: file.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try data.write(to: file, options: .atomic)
    }

    // MARK: Bounds

    private struct Entry {
        let url: URL
        let bytes: Int
        let modified: Date
    }

    private func entries(in directory: URL) throws -> [Entry] {
        let urls = try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        )
        return urls.compactMap { url in
            guard let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]),
                  values.isRegularFile == true,
                  let bytes = values.fileSize,
                  let modified = values.contentModificationDate
            else { return nil }
            return Entry(url: url, bytes: bytes, modified: modified)
        }
    }

    private func pruneSprites(origin: AvatarOrigin) throws {
        let directory = spriteDirectory(for: origin)
        var entries = try entries(in: directory)
        guard !entries.isEmpty else { return }
        entries.sort { $0.modified < $1.modified }

        var kept = 0
        var bytes = 0
        for entry in entries.reversed() {
            let wouldExceedCount = kept >= limits.maxSpritesPerOrigin
            let wouldExceedBytes = bytes + entry.bytes > limits.maxBytesPerOrigin
            if wouldExceedCount || wouldExceedBytes {
                try FileManager.default.removeItem(at: entry.url)
            } else {
                kept += 1
                bytes += entry.bytes
            }
        }
    }

    /// Oldest origin directories are removed first; the one just written stays.
    private func pruneOrigins(keeping origin: AvatarOrigin) throws {
        let kept = originDirectory(for: origin).standardizedFileURL
        let urls = try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey, .isDirectoryKey],
            options: [.skipsHiddenFiles]
        )
        var origins = urls.compactMap { url -> Entry? in
            guard let values = try? url.resourceValues(forKeys: [.contentModificationDateKey, .isDirectoryKey]),
                  values.isDirectory == true,
                  let modified = values.contentModificationDate
            else { return nil }
            return Entry(url: url, bytes: 0, modified: modified)
        }
        origins.sort { $0.modified < $1.modified }

        var remaining = origins.count
        for entry in origins where remaining > limits.maxOrigins {
            guard entry.url.standardizedFileURL != kept else { continue }
            try FileManager.default.removeItem(at: entry.url)
            remaining -= 1
        }
    }
}

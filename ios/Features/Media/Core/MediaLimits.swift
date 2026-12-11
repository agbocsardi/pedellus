import Foundation

/// The bounds this feature enforces locally before it asks the gateway anything.
///
/// These mirror `pwa/protocol/v2.ts`'s `LIMITS` (protocol v2, Files). They are
/// repeated here because this module is built without the (unfinished) Core
/// package; keep them in step with the protocol. Local storage/caching bounds are
/// this module's own policy, not wire limits.
public struct MediaLimits: Sendable, Equatable {
    /// `LIMITS.uploadBytes`: the largest body `POST /v1/upload` accepts.
    public var uploadBytes: Int
    /// `LIMITS.uploadNameChars`: `X-Filename` characters after percent-decoding.
    public var uploadNameCharacters: Int
    /// `LIMITS.maxAttachments`: uploads one `send.attachments` may list.
    public var maxAttachments: Int
    /// `LIMITS.artifactBytes`: the largest artifact the app will render.
    public var artifactBytes: Int
    /// `LIMITS.uploadsPerMinute`: rate limit hint used only for honest retry copy.
    public var uploadsPerMinute: Int

    /// Staged picks kept by `StagedMediaStore` (private copies, not the picker's URL).
    public var stagedTotalBytes: Int
    public var stagedFiles: Int
    public var stagedTTL: TimeInterval

    /// Downloaded files kept by `MediaFileFetcher` (share/Quick Look/audio).
    public var downloadedCacheBytes: Int
    public var downloadedCacheFiles: Int

    public init(
        uploadBytes: Int = 20 * 1024 * 1024,
        uploadNameCharacters: Int = 120,
        maxAttachments: Int = 10,
        artifactBytes: Int = 2 * 1024 * 1024,
        uploadsPerMinute: Int = 30,
        stagedTotalBytes: Int = 120 * 1024 * 1024,
        stagedFiles: Int = 20,
        stagedTTL: TimeInterval = 24 * 60 * 60,
        downloadedCacheBytes: Int = 100 * 1024 * 1024,
        downloadedCacheFiles: Int = 40
    ) {
        self.uploadBytes = uploadBytes
        self.uploadNameCharacters = uploadNameCharacters
        self.maxAttachments = maxAttachments
        self.artifactBytes = artifactBytes
        self.uploadsPerMinute = uploadsPerMinute
        self.stagedTotalBytes = stagedTotalBytes
        self.stagedFiles = stagedFiles
        self.stagedTTL = stagedTTL
        self.downloadedCacheBytes = downloadedCacheBytes
        self.downloadedCacheFiles = downloadedCacheFiles
    }

    public static let standard = MediaLimits()
}

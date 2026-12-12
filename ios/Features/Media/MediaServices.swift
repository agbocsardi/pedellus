import Foundation

/// The module's pieces, composed once the app has resolved its trusted origin and built
/// its authenticated request factory. The app owns the request factory (and therefore the
/// credentials); this type only shares one boundary between the parts.
@MainActor
public final class MediaServices {
    public let staged: StagedMediaStore
    public let uploader: MediaUploader
    public let files: MediaFileFetcher
    public let images: MediaImageLoader
    public let recorder: VoiceNoteRecorder

    public init(boundary: MediaRequestBoundary, limits: MediaLimits = .standard, directory: URL? = nil) throws {
        let staged = try StagedMediaStore(limits: limits, directory: directory)
        let uploader = MediaUploader(boundary: boundary, limits: limits)
        let files = MediaFileFetcher(boundary: boundary, limits: limits, directory: directory)
        self.staged = staged
        self.uploader = uploader
        self.files = files
        self.images = MediaImageLoader(fetcher: files)
        self.recorder = VoiceNoteRecorder(limits: limits)
    }
}

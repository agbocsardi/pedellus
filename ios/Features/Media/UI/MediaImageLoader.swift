import ImageIO
import SwiftUI
import UIKit

/// Decoded images for attachment rows and the full-screen viewer, backed by the
/// authenticated file fetcher. Downsampling keeps a huge image from becoming a huge
/// allocation: rows load the gateway's display preview, the viewer the original capped
/// at a zoom-friendly pixel size.
@MainActor
public final class MediaImageLoader: ObservableObject {
    private let fetcher: MediaFileFetcher
    private var cache = NSCache<NSString, UIImage>()
    private var tasks: [String: Task<URL, Error>] = [:]

    public init(fetcher: MediaFileFetcher) {
        self.fetcher = fetcher
        cache.countLimit = 24
        cache.totalCostLimit = 64 * 1024 * 1024
    }

    /// A synchronous cache hit, so a re-appearing row never flickers.
    public func cached(_ file: MediaFileInfo, variant: MediaFileVariant = .preview) -> UIImage? {
        cache.object(forKey: key(file.id, variant) as NSString)
    }

    /// The image for a row or the viewer. Preview rows ask for `.preview`; the viewer
    /// asks for `.original` after it already shows the preview.
    public func image(
        _ file: MediaFileInfo,
        variant: MediaFileVariant = .preview
    ) async throws -> UIImage {
        let key = key(file.id, variant)
        if let ready = cache.object(forKey: key as NSString) { return ready }
        if let pending = tasks[key] {
            do {
                return try await finish(pending, key: key, variant: variant)
            } catch {
                throw (error as? MediaError) ?? .network
            }
        }
        let task = Task<URL, Error> {
            let downloaded = try await fetcher.download(
                file.id, variant: variant, name: file.name, mimeType: file.mimeType
            )
            return downloaded.url
        }
        tasks[key] = task
        do {
            let image = try await finish(task, key: key, variant: variant)
            tasks[key] = nil
            return image
        } catch {
            tasks[key] = nil
            throw (error as? MediaError) ?? .network
        }
    }

    public func clear() {
        cache.removeAllObjects()
        tasks.values.forEach { $0.cancel() }
        tasks.removeAll()
    }

    private func finish(_ task: Task<URL, Error>, key: String, variant: MediaFileVariant) async throws -> UIImage {
        let url: URL
        do {
            url = try await task.value
        } catch {
            throw (error as? MediaError) ?? .network
        }
        let maxPixel = variant == .preview ? 1_600 : 4_096
        guard let image = Self.downsampledImage(at: url, maxPixel: maxPixel) else {
            throw MediaError.unreadableData
        }
        let cost = Int(image.size.width * image.scale * image.size.height * image.scale * 4)
        cache.setObject(image, forKey: key as NSString, cost: max(cost, 1))
        return image
    }

    private func key(_ id: MediaUploadID, _ variant: MediaFileVariant) -> String {
        "\(id.rawValue)-\(variant.rawValue)"
    }

    /// Memory-bounded decode: an original image is sampled down to `maxPixel` on its
    /// longest edge instead of being expanded at whatever size the file claims.
    nonisolated static func downsampledImage(at url: URL, maxPixel: Int) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions),
              CGImageSourceGetCount(source) > 0
        else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return nil
        }
        return UIImage(cgImage: image)
    }
}

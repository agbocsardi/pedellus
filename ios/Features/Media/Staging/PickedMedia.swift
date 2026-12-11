import CoreGraphics
import Foundation
import ImageIO

/// One picked file already read into memory while its source was still reachable.
///
/// Picks never travel as security-scoped URLs: `PhotosPicker` loads `Data`, the file
/// importer copies inside its access scope, and the clipboard provides bytes. That is
/// what keeps a staged pick valid after the picker's scope has gone.
public struct PickedMedia: Sendable, Equatable {
    public let name: String
    public let mimeType: String
    public let data: Data
    /// Pixel size when the pick is an image the platform could read.
    public let pixels: MediaPreviewSize?

    public init(name: String, mimeType: String, data: Data, pixels: MediaPreviewSize? = nil) {
        self.name = MediaName.bounded(name, mimeType: mimeType)
        self.mimeType = mimeType.isEmpty ? "application/octet-stream" : mimeType
        self.data = data
        self.pixels = pixels ?? ImageDimensions.probe(data)
    }

    public var byteCount: Int { data.count }

    /// The MIME type a recorder/uploader announces: the type given, or one derived from
    /// the name. Bytes are never sniffed on the wire; this is local bookkeeping only.
    public var announcedType: String {
        mimeType.isEmpty ? MediaName.mimeType(forName: name) : mimeType
    }
}

/// Reads image pixel dimensions without decoding the image, so a row can reserve space.
public enum ImageDimensions {
    public static func probe(_ data: Data) -> MediaPreviewSize? {
        guard !data.isEmpty,
              let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        else { return nil }
        guard let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int
        else { return nil }
        return MediaPreviewSize(width: width, height: height)
    }
}

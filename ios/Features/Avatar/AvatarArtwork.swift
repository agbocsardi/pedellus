import Foundation
import ImageIO
import UIKit

/// One decodable drawing: a raster image or the raw SVG source for the isolated
/// web renderer. Deliberately not `Hashable`: `UIImage` identity is not a key.
public enum AvatarSpriteDecodeOutcome {
    case artwork(AvatarSpriteArtwork)
    case failed(AvatarDiagnostic)
}

public struct AvatarSpriteArtwork: @unchecked Sendable {
    public enum Content {
        case raster(UIImage)
        case vector(Data)
    }

    public let content: Content
    public let format: AvatarSpriteFormat
}

public enum AvatarSpriteDecoder {
    /// Sprites are 64×64 drawings drawn at up to ~96pt; this bounds memory for a
    /// carelessly huge replacement file.
    public static let maxPixelSize = 1024

    public static func decode(
        _ data: Data,
        format: AvatarSpriteFormat
    ) -> AvatarSpriteDecodeOutcome {
        switch format {
        case .png:
            return raster(data, format: format, expectedType: "public.png")
        case .webp:
            return raster(data, format: format, expectedType: "org.webmproject.webp")
        case .svg:
            return svg(data)
        }
    }

    // MARK: Raster (PNG / WebP)

    private static func raster(
        _ data: Data,
        format: AvatarSpriteFormat,
        expectedType: String
    ) -> AvatarSpriteDecodeOutcome {
        guard hasExpectedSignature(data, format: format) else {
            return .failed(.spriteUnsupportedFormat)
        }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) as String? == expectedType
        else {
            return .failed(.spriteUnsupportedFormat)
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            return .failed(.spriteUnsupportedFormat)
        }
        return .artwork(AvatarSpriteArtwork(content: .raster(UIImage(cgImage: cgImage)), format: format))
    }

    /// The file extension comes from the manifest, but the bytes have to agree.
    private static func hasExpectedSignature(_ data: Data, format: AvatarSpriteFormat) -> Bool {
        let bytes = [UInt8](data.prefix(12))
        switch format {
        case .png:
            return bytes.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        case .webp:
            guard bytes.count >= 12 else { return false }
            return Array(bytes[0..<4]) == Array("RIFF".utf8) && Array(bytes[8..<12]) == Array("WEBP".utf8)
        case .svg:
            return true
        }
    }

    // MARK: SVG

    private static func svg(_ data: Data) -> AvatarSpriteDecodeOutcome {
        guard let markup = String(data: data, encoding: .utf8), AvatarSVGSafety.isAcceptable(markup) else {
            return .failed(.svgRejected)
        }
        return .artwork(AvatarSpriteArtwork(content: .vector(data), format: .svg))
    }
}

/// Scripts, external frames and event-handler attributes are refused before the
/// markup reaches WebKit. WebKit is also configured with JavaScript disabled,
/// a non-persistent data store and a strict CSP; this check is the second fence,
/// not the only one.
enum AvatarSVGSafety {
    private static let blockedMarkers = [
        "<script",
        "<foreignobject",
        "<iframe",
        "<embed",
        "<object",
        "<!entity",
        "javascript:",
        "data:text/html",
        "<link",
    ]

    static func isAcceptable(_ markup: String) -> Bool {
        guard !markup.isEmpty else { return false }
        let lower = markup.lowercased()
        for marker in blockedMarkers where lower.contains(marker) { return false }
        return !hasEventHandlerAttribute(lower)
    }

    /// `on` + letters + optional spaces + `=` right after whitespace or `<`.
    private static func hasEventHandlerAttribute(_ lower: String) -> Bool {
        var searchStart = lower.startIndex
        while let range = lower.range(of: "on", range: searchStart..<lower.endIndex) {
            let preceding = range.lowerBound == lower.startIndex
                ? nil
                : lower[lower.index(before: range.lowerBound)]
            var cursor = range.upperBound
            var letters = 0
            while cursor < lower.endIndex, lower[cursor].isLetter, letters < 24 {
                cursor = lower.index(after: cursor)
                letters += 1
            }
            if letters > 0, preceding == nil || preceding?.isWhitespace == true || preceding == "<" {
                var scan = cursor
                while scan < lower.endIndex, lower[scan] == " " { scan = lower.index(after: scan) }
                if scan < lower.endIndex, lower[scan] == "=" { return true }
            }
            searchStart = range.upperBound
        }
        return false
    }
}

import Foundation

/// An image's display-preview pixel size (protocol v2, `AttachmentInfo.preview`), so a
/// row can reserve its layout before the bytes arrive.
public struct MediaPreviewSize: Sendable, Equatable, Hashable {
    public let width: Int
    public let height: Int

    public init?(width: Int, height: Int) {
        guard Self.isUsable(width), Self.isUsable(height) else { return nil }
        self.width = width
        self.height = height
    }

    /// Positive, safe-integer pixels a layout can use (`pwa/protocol/v2.ts` bounds).
    public static func isUsable(_ value: Int) -> Bool {
        value > 0 && value <= 100_000
    }

    public var aspectRatio: Double { Double(width) / Double(height) }
}

/// One `AttachmentInfo`, decoded without depending on the unfinished Core package.
///
/// Only known fields survive, the id is a validated `MediaUploadID`, and `kind` comes
/// from the announced MIME type only — the bytes are never inspected. Names stay
/// untrusted display metadata: `displayName` bounds them at draw time.
public struct MediaFileInfo: Sendable, Equatable, Identifiable, Hashable {
    public let id: MediaUploadID
    public let name: String
    public let mimeType: String
    public let byteCount: Int
    public let kind: MediaKind
    public let preview: MediaPreviewSize?

    public init(
        id: MediaUploadID,
        name: String,
        mimeType: String,
        byteCount: Int,
        kind: MediaKind? = nil,
        preview: MediaPreviewSize? = nil
    ) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.byteCount = max(0, byteCount)
        self.kind = kind ?? MediaKind.kindFromType(mimeType)
        self.preview = preview
    }

    public var displayName: String { MediaName.displayName(name) }

    /// The bounded size label a chip shows.
    public var sizeText: String { MediaFormat.bytes(byteCount) }

    /// A name safe to use for a local cache/Quick Look file, with an extension that
    /// matches the announced type. Never a path.
    public func localFileName(variant: String? = nil) -> String {
        let base = MediaName.displayName(name)
        let stem = (base as NSString).deletingPathExtension
        let ext = (base as NSString).pathExtension.isEmpty
            ? MediaName.fileExtension(for: mimeType)
            : (base as NSString).pathExtension
        let suffix = variant.map { "-\($0)" } ?? ""
        return "\(id.rawValue)\(suffix)-\(stem).\(ext)".replacingOccurrences(of: "/", with: "-")
    }
}

/// Decoding for `message.attachments` (and anything else that carries `AttachmentInfo`).
public enum MediaFileInfoDecoder {
    /// Well-formed entries from a raw JSON value; malformed entries are dropped, and the
    /// list is bounded by `maxAttachments`, exactly like the PWA's `parseAttachments`.
    public static func decode(_ json: Any, limits: MediaLimits = .standard) -> [MediaFileInfo] {
        guard let array = json as? [Any] else { return [] }
        return array.prefix(limits.maxAttachments).compactMap { decodeOne($0) }
    }

    /// Decode from `Data` that a caller already read from the wire.
    public static func decode(_ data: Data, limits: MediaLimits = .standard) -> [MediaFileInfo] {
        guard let json = try? JSONSerialization.jsonObject(with: data) else { return [] }
        return decode(json, limits: limits)
    }

    public static func decodeOne(_ json: Any) -> MediaFileInfo? {
        guard let object = json as? [String: Any],
              let rawID = object["id"] as? String,
              let id = MediaUploadID(rawValue: rawID),
              let name = object["name"] as? String,
              let type = object["type"] as? String,
              let size = integer(object["size"]), size >= 0,
              let rawKind = object["kind"] as? String,
              let kind = MediaKind(rawValue: rawKind)
        else { return nil }
        // An upload can never be announced as an artifact by this module's callers; a
        // gateway `artifact` is fine for display (kind is still display metadata).
        var preview: MediaPreviewSize?
        if let raw = object["preview"] as? [String: Any],
           let width = integer(raw["width"]), let height = integer(raw["height"]) {
            preview = MediaPreviewSize(width: width, height: height)
        }
        return MediaFileInfo(id: id, name: name, mimeType: type, byteCount: size, kind: kind, preview: preview)
    }

    private static func integer(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFNumberIsFloatType(number) == false else { return nil }
        let int = number.intValue
        guard int >= 0, int <= Int(Int32.max) else { return nil }
        return int
    }
}

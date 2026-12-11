import Foundation

/// A validated upload id (`LIMITS.uploadIdPattern`: `f_` plus 22 URL-safe characters).
///
/// File ids reach the app from the gateway, so nothing becomes a URL or a body value
/// until this type has accepted it.
public struct MediaUploadID: Hashable, Sendable, CustomStringConvertible {
    public let rawValue: String

    public init?(rawValue: String) {
        guard Self.isValid(rawValue) else { return nil }
        self.rawValue = rawValue
    }

    public static func isValid(_ value: String) -> Bool {
        // `^f_[A-Za-z0-9_-]{22}$`, matched by hand so this module needs no ICU.
        guard value.utf8.count == 24, value.hasPrefix("f_") else { return false }
        for byte in value.utf8.dropFirst(2) {
            switch byte {
            case 0x41...0x5A, 0x61...0x7A, 0x30...0x39, 0x5F, 0x2D: continue
            default: return false
            }
        }
        return true
    }

    public var description: String { rawValue }
}

/// The gateway paths this module uses. Protocol v2, Files.
public enum MediaPath {
    public static func upload() -> String { "/v1/upload" }

    public static func file(_ id: MediaUploadID) -> String { "/v1/files/\(id.rawValue)" }

    /// An image's bounded display copy; the original when the record has none.
    public static func preview(_ id: MediaUploadID) -> String { file(id) + "?view=preview" }

    /// The sandboxed-artifact serving mode. Only this path is ever rendered in WebKit.
    public static func artifact(_ id: MediaUploadID) -> String { file(id) + "?view=artifact" }
}

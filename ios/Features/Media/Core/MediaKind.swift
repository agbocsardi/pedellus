import Foundation

/// Protocol v2, Files: `kind` comes from the announced MIME type only; the bytes
/// are never sniffed. `artifact` exists only for files the agent sent as one.
public enum MediaKind: String, Sendable, Equatable, CaseIterable {
    case image
    case audio
    case file
    case artifact

    /// What an owner pick can be, from its announced type.
    public static func forUpload(mimeType: String) -> MediaKind {
        switch kindFromType(mimeType) {
        case .image: return .image
        case .audio: return .audio
        default: return .file
        }
    }

    static func kindFromType(_ mimeType: String) -> MediaKind {
        let type = mimeType.lowercased()
        if type.hasPrefix("image/") { return .image }
        if type.hasPrefix("audio/") { return .audio }
        return .file
    }
}

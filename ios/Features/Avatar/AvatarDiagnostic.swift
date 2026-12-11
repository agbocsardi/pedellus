import Foundation

/// Fixed diagnostic codes. Never carry a host, URL, token or file path, so they
/// can be logged or surfaced without leaking anything about the gateway.
public enum AvatarDiagnostic: String, CaseIterable, Hashable, Sendable {
    case originRejected
    case cacheReadFailed
    case cacheWriteFailed
    case manifestRequestFailed
    case manifestRejected
    case manifestPathRejected
    case manifestTooLarge
    case spriteRequestFailed
    case spriteTooLarge
    case spriteUnsupportedFormat
    case svgRejected
    case svgRenderFailed
}

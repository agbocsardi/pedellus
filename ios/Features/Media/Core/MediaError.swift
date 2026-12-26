import Foundation

/// Every failure this module reports, with fixed owner-facing copy. Gateway internals,
/// URLs, tokens and payloads never become part of an error's description.
public enum MediaError: Error, Sendable, Equatable {
    /// The app-supplied request factory produced something outside the trusted origin,
    /// or a non-URL-request shape this module refuses to send.
    case untrustedRequest
    /// A path this module built failed its own shape checks.
    case invalidPath
    /// The staged pick is gone (consumed, discarded or expired).
    case missingFile
    case fileTooLarge(limit: Int)
    /// `400 unsupported`: the gateway has no media storage configured.
    case unsupportedGateway
    /// `401 unauthorized`.
    case unauthorized
    /// `429 rate_limited`.
    case rateLimited
    /// `400 bad_request`: the gateway refused this specific file.
    case rejected
    /// Any other HTTP answer, including a `201` whose body was not a valid `{"id":…}`.
    case server(status: Int)
    case network
    case cancelled
    case invalidResponse
    /// Staged picks or the downloaded cache are full; the caller must remove one first.
    case storageFull
    /// Fetched bytes were not the text document an artifact must be.
    case unreadableData
    /// `404` from `GET /v1/files/<id>`.
    case missingRemoteFile
    case microphoneDenied
    case recordingUnavailable
    case nothingRecorded
    case photoLibraryDenied
    case photoLibraryFailed
    case shareUnavailable

    /// Whether the same bytes are still local and a later attempt is honest.
    public var mayRetry: Bool {
        switch self {
        case .network, .server, .invalidResponse, .rateLimited:
            return true
        default:
            return false
        }
    }

    /// How long to leave an automatic retry (the PWA's upload backoff: 10s / 20s).
    public var retryDelay: TimeInterval {
        switch self {
        case .rateLimited: return 10
        case .network, .server, .invalidResponse: return 20
        default: return 0
        }
    }
}

public extension MediaError {
    /// One short owner-facing line. Never includes a gateway payload or a URL.
    func ownerMessage(name: String? = nil) -> String {
        let file = name.map { "“\($0)”" } ?? "The file"
        switch self {
        case .untrustedRequest, .invalidPath:
            return "The app refused a request outside this gateway."
        case .missingFile:
            return "\(file) is no longer available."
        case .fileTooLarge(let limit):
            return "\(file) is larger than \(MediaFormat.bytes(limit))."
        case .unsupportedGateway:
            return "This gateway does not accept files."
        case .unauthorized:
            return "Pairing is no longer valid. Pair this device again."
        case .rateLimited:
            return "Too many uploads right now. \(file) was not uploaded."
        case .rejected:
            return "The gateway rejected \(file)."
        case .server(let status):
            return status == 0
                ? "Could not reach this gateway."
                : "The gateway could not take \(file) just now."
        case .network:
            return "Could not reach this gateway. It will retry when the connection is back."
        case .cancelled:
            return "Cancelled."
        case .invalidResponse:
            return "The gateway's answer was not understood. Nothing was sent."
        case .storageFull:
            return "This device is out of space for pending files. Remove one first."
        case .unreadableData:
            return "This file could not be read."
        case .missingRemoteFile:
            return "This file is no longer on the gateway."
        case .microphoneDenied:
            return "Microphone access was denied. Allow it for this app to record a voice note."
        case .recordingUnavailable:
            return "Could not start recording on this device."
        case .nothingRecorded:
            return "Nothing was recorded."
        case .photoLibraryDenied:
            return "Saving needs permission to add photos."
        case .photoLibraryFailed:
            return "The image could not be saved."
        case .shareUnavailable:
            return "Could not prepare this file to share."
        }
    }

    /// The fixed, one-line note a failed upload row shows.
    func uploadNote(name: String) -> String { ownerMessage(name: name) }
}

/// Display formatting shared by the rows and the uploader, mirroring `pwa/app/src/store/uploads.ts`.
public enum MediaFormat {
    /// `1.5 KB`, `12 MB` — decimal points only where the PWA shows them.
    public static func bytes(_ size: Int) -> String {
        let units = ["B", "KB", "MB", "GB"]
        var value = Double(max(0, size))
        var unit = 0
        while value >= 1024, unit < units.count - 1 {
            value /= 1024
            unit += 1
        }
        let rounded: Double
        if unit == 0 || value >= 100 {
            rounded = value.rounded()
        } else {
            rounded = (value * 10).rounded() / 10
        }
        let text = rounded == rounded.rounded()
            ? String(Int(rounded))
            : String(format: "%.1f", rounded)
        return "\(text) \(units[unit])"
    }

    /// `m:ss`, the voice-note length.
    public static func length(_ seconds: TimeInterval) -> String {
        let whole = max(0, Int(seconds.rounded()))
        return "\(whole / 60):\(String(format: "%02d", whole % 60))"
    }

    /// A recording clock: `0:07`.
    public static func clock(_ seconds: TimeInterval) -> String { length(seconds) }
}

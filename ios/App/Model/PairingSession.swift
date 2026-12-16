import Foundation

/// What the live connection is doing, as the header and settings may describe it.
/// The transport wiring owns the transitions it observes; this type only gives
/// them one spelling and one honest default subtitle.
enum LiveStatus: String, Equatable, Sendable, CaseIterable {
    case idle
    case connecting
    case online
    case offline
    case revoked
    case updateRequired
    case replaced

    /// Terminal ends need a new pairing; foregrounding must not restart them.
    var allowsConnection: Bool {
        switch self {
        case .revoked, .updateRequired, .replaced: return false
        case .idle, .connecting, .online, .offline: return true
        }
    }

    var subtitle: String {
        switch self {
        case .idle: return "Not connected"
        case .connecting: return "Connecting…"
        case .online: return "Connected"
        case .offline: return "Offline"
        case .revoked: return "Unpaired by gateway"
        case .updateRequired: return "Update required"
        case .replaced: return "Connected elsewhere"
        }
    }

    var avatarState: AvatarState {
        switch self {
        case .idle: return .idle
        case .connecting: return .queued
        case .online: return .idle
        case .offline: return .offline
        case .revoked, .updateRequired, .replaced: return .offline
        }
    }
}

/// A connection end the transport cannot recover by itself. The app stops its
/// live work and says what the owner has to do; it never re-pairs silently.
enum LiveEnd: Equatable, Sendable {
    /// 4401: the gateway no longer accepts this device credential.
    case revoked
    /// 4426: this app version is too old for the gateway protocol.
    case updateRequired
    /// 4409: another device took the slot; reconnecting would fight it.
    case replaced
}

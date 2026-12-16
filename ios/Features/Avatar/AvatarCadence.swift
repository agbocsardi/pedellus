import Foundation

/// A change of status gets a single response, then the hold remains still.
public struct AvatarCadence: Equatable, Sendable {
    public enum Mode: Equatable, Sendable {
        case still
        case settle(TimeInterval)
    }

    public let mode: Mode

    public static func forState(_ state: AvatarState) -> AvatarCadence {
        AvatarCadence(mode: state == .idle ? .still : .settle(0.26))
    }
}

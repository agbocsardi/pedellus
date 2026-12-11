import Foundation

/// The PWA's two-frame cadence, copied from `pwa/app/src/styles.css`.
///
/// The PWA animates `visibility` with `step-end`, so each frame is drawn for a
/// whole slice: `avatar-glance` shows the hold for 0–96% and the accent for the
/// last 4%, `avatar-effort` holds for 0–66% and shows the accent for 34%, and
/// `avatar-settle` is a single 260ms step from the accent back to the hold.
public struct AvatarCadence: Equatable, Sendable {
    public enum Mode: Equatable, Sendable {
        /// Repeats: hold first, then the accent, then hold again.
        case loop(hold: TimeInterval, accent: TimeInterval)
        /// Plays once on appearance: accent, then hold for good.
        case settle(TimeInterval)
    }

    public let mode: Mode

    public static func forState(_ state: AvatarState) -> AvatarCadence {
        switch state {
        case .idle: return glance(period: 6.8)
        case .queued: return glance(period: 4.4)
        case .thinking: return effort(period: 2.8)
        case .tool: return effort(period: 1.45)
        case .error, .offline: return AvatarCadence(mode: .settle(0.26))
        }
    }

    /// `animation: avatar-glance 6.8s step-end infinite` (+ 4.4s for queued).
    private static func glance(period: TimeInterval) -> AvatarCadence {
        AvatarCadence(mode: .loop(hold: period * 0.96, accent: period * 0.04))
    }

    /// `animation: avatar-effort 2.8s step-end infinite` (+ 1.45s for tool).
    private static func effort(period: TimeInterval) -> AvatarCadence {
        AvatarCadence(mode: .loop(hold: period * 0.66, accent: period * 0.34))
    }
}

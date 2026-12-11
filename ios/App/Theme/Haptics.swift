import UIKit

/// Sparse, meaningful feedback only: a send, a thread switch, a refused
/// pairing form, and pairing success once live pairing is wired. Never per
/// streamed token.
@MainActor
enum Haptics {
    static func light() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    static func success() {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }

    static func warning() {
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
    }
}

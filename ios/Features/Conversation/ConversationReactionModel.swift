import Foundation

/// The owner's reaction palette (protocol v2, "Reactions").
///
/// The six emoji are the wire's fixed set in the protocol's order; a value
/// outside it is refused by the gateway, so there is nothing else to offer.
/// One reaction per message: tapping the emoji already shown clears it.
public enum ConversationReaction: String, CaseIterable, Sendable, Hashable, Identifiable {
    case thumbsUp = "👍"
    case thumbsDown = "👎"
    case heart = "❤️"
    case laugh = "😂"
    case thinking = "🤔"
    case celebrate = "🎉"

    public var id: String { rawValue }

    /// What a tap asks the gateway for: the tapped emoji, or nil to clear the
    /// one already shown. This is a request, not a new state; the badge follows
    /// the durable `reaction` event the app supplies.
    public static func request(
        tapping tapped: ConversationReaction,
        current: ConversationReaction?
    ) -> ConversationReaction? {
        tapped == current ? nil : tapped
    }
}

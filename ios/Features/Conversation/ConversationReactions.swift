import SwiftUI

/// Owner reactions on one message: a discoverable button, a native popover with
/// the six-emoji palette, and the badge for the reaction the gateway actually
/// stored (protocol v2, "Reactions").
///
/// The badge only follows the durable `reaction` event the app supplies: a tap
/// shows nothing by itself (no optimistic mutation), and tapping the emoji
/// already shown asks the gateway to clear it. The app decides whether the thread
/// is writable; a non-writable message offers nothing.
public struct ConversationReactions: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.conversationAppearance) private var appearance
    @State private var isPaletteOpen = false

    private let current: ConversationReaction?
    private let canWrite: Bool
    private let select: @MainActor @Sendable (ConversationReaction?) -> Void

    public init(
        current: ConversationReaction?,
        canWrite: Bool,
        select: @escaping @MainActor @Sendable (ConversationReaction?) -> Void
    ) {
        self.current = current
        self.canWrite = canWrite
        self.select = select
    }

    private var palette: ConversationPalette { appearance.palette(for: colorScheme) }

    public var body: some View {
        if canWrite {
            HStack(spacing: 6) {
                if let current {
                    badge(current)
                }
                trigger
            }
        }
    }

    private func badge(_ reaction: ConversationReaction) -> some View {
        Text(reaction.rawValue)
            .font(.system(size: 15))
            .frame(minWidth: 30)
            .frame(height: 26)
            .padding(.horizontal, 7)
            .background {
                Capsule().fill(palette.card)
            }
            .overlay {
                Capsule().strokeBorder(palette.hairline, lineWidth: 1)
            }
            .accessibilityLabel("Your reaction: \(reaction.rawValue)")
    }

    private var trigger: some View {
        Button {
            isPaletteOpen.toggle()
        } label: {
            ZStack(alignment: .bottomTrailing) {
                Image(systemName: "face.smiling")
                    .font(.system(size: 17))
                Image(systemName: "plus")
                    .font(.system(size: 8, weight: .bold))
                    .offset(x: 2, y: 1)
            }
            .foregroundStyle(palette.mutedInk)
            .frame(width: 44, height: 44)
            .background {
                if isPaletteOpen {
                    Circle()
                        .fill(palette.card)
                        .overlay { Circle().strokeBorder(palette.hairline, lineWidth: 1) }
                }
            }
            .contentShape(Circle())
            .opacity(isPaletteOpen ? 1 : 0.55)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("React to this message")
        .accessibilityValue(current.map { "Reacted \($0.rawValue)" } ?? "No reaction")
        .accessibilityHint(isPaletteOpen ? "Closes the reaction palette" : "Opens six reactions")
        .popover(isPresented: $isPaletteOpen, arrowEdge: .bottom) {
            paletteContent
        }
    }

    private var paletteContent: some View {
        HStack(spacing: 2) {
            ForEach(ConversationReaction.allCases) { reaction in
                let isCurrent = current == reaction
                Button {
                    // The durable event decides what the badge shows; closing the
                    // palette is the only thing a tap does by itself.
                    select(ConversationReaction.request(tapping: reaction, current: current))
                    isPaletteOpen = false
                } label: {
                    Text(reaction.rawValue)
                        .font(.system(size: 22))
                        .frame(width: 44, height: 44)
                        .background {
                            if isCurrent { Circle().fill(palette.muted) }
                        }
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                    isCurrent
                        ? "Clear your \(reaction.rawValue) reaction"
                        : "React with \(reaction.rawValue)"
                )
                .accessibilityAddTraits(isCurrent ? .isSelected : [])
            }
        }
        .padding(3)
        .background(palette.card)
        .presentationCompactAdaptation(.popover)
    }
}

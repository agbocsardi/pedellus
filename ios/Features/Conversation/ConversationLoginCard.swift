import SwiftUI

/// One live MCP login offer for this thread: "Sign in to <server>" with a button
/// that opens the one-time authorization URL in the system browser.
///
/// Ephemeral by construction: the offer comes from a non-durable `login` event,
/// lives only in memory and this card never stores, logs or re-sends it. It
/// disappears on its own at `expiresAt`; the app also removes it when a newer
/// `login` event arrives, the attempt finishes, or the thread changes.
///
/// `open` must open the URL with the system browser (for example
/// `UIApplication.shared.open` or SwiftUI's `openURL`), never in an in-app
/// web view: no auth cookie is shared with anything this app owns, and the
/// callback comes back as an ordinary message the owner pastes.
public struct ConversationLoginCard: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.conversationAppearance) private var appearance
    @State private var hasExpired = false

    private let offer: ConversationLoginOffer
    private let open: @MainActor @Sendable (URL) -> Void

    public init(offer: ConversationLoginOffer, open: @escaping @MainActor @Sendable (URL) -> Void) {
        self.offer = offer
        self.open = open
    }

    private var palette: ConversationPalette { appearance.palette(for: colorScheme) }
    private var isOpenable: Bool { ConversationLoginURLPolicy.isOpenable(offer.url) }

    public var body: some View {
        Group {
            if isOpenable && !hasExpired && offer.expiresAt > Date() {
                card
            }
        }
        .task(id: offer.expiresAt) {
            // One sleep to the exact deadline, cancelled with the card: no polling,
            // and the card never outlives the link it offers.
            guard isOpenable else { return }
            let remaining = offer.expiresAt.timeIntervalSinceNow
            guard remaining > 0 else {
                hasExpired = true
                return
            }
            try? await Task.sleep(for: .seconds(remaining))
            guard !Task.isCancelled else { return }
            hasExpired = true
        }
    }

    private var card: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Sign in to \(offer.server)")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(palette.mutedInk)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button("Open") {
                // Re-check here too: the closure is the only place the app opens a URL.
                guard isOpenable, !hasExpired, offer.expiresAt > Date() else { return }
                open(offer.url)
            }
            .font(.body.weight(.semibold))
            .foregroundStyle(palette.onAccent)
            .padding(.horizontal, 16)
            .frame(minHeight: 44)
            .background {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(palette.accent)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the authorization link in your browser")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(palette.card)
        }
        .overlay(alignment: .leading) {
            Rectangle().fill(palette.accent).frame(width: 3)
        }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(palette.hairline, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
    }

    private var subtitle: String {
        let window = offer.expiresAt.formatted(date: .omitted, time: .shortened)
        return "Link expires at \(window) · not stored by the app"
    }
}

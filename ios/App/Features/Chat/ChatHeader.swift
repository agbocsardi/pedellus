import SwiftUI

struct ChatHeader: View {
    let title: String
    let subtitle: String
    let avatarState: AvatarState
    let showsDemoBadge: Bool
    let onThreads: () -> Void
    let onSettings: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 12) {
            AvatarView(state: avatarState)
                .frame(width: 44, height: 44)

            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(Typography.headerTitle)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)

                HStack(spacing: 6) {
                    Text(subtitle)
                        .font(Typography.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if showsDemoBadge {
                        DemoBadge()
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HeaderIconButton(
                systemName: "bubble.left.and.bubble.right",
                label: "Threads",
                action: onThreads
            )
            HeaderIconButton(
                systemName: "gearshape",
                label: "Settings",
                action: onSettings
            )
        }
        .padding(.horizontal, Layout.gutter)
        .padding(.vertical, 8)
        .background(palette.background)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.headerRule)
                .frame(height: 0.5)
        }
    }
}

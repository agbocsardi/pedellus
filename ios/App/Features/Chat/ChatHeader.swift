import SwiftUI

struct ChatHeader: View {
    @Environment(AppModel.self) private var model
    let title: String
    let subtitle: String
    let avatarState: AvatarState
    let showsDemoBadge: Bool
    let onThreads: () -> Void
    let onSettings: () -> Void

    @Environment(\.palette) private var palette

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 8) {
            AvatarView(state: avatarState)
                .frame(width: 44, height: 44)

            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(Typography.headerTitle)
                    .foregroundStyle(palette.heading)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .truncationMode(.tail)

                HStack(spacing: 6) {
                    if !showsDemoBadge || !typeSize.isAccessibilitySize {
                        Text(typeSize.isAccessibilitySize ? model.chatSubtitle : subtitle)
                            .font(Typography.caption)
                            .foregroundStyle(avatarState == .error ? palette.destructive : palette.secondaryInk)
                            .contentTransition(.opacity)
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: subtitle)
                            .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                            .truncationMode(.tail)
                    }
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
            if showsDemoBadge {
                HeaderIconButton(systemName: "gearshape", label: "Settings", action: onSettings)
            } else {
                Menu {
                    if model.gateway?.hello?.voice == true {
                        Button("Voice call", systemImage: "phone") { model.beginCall() }
                            .disabled(!model.canControlThread || model.mediaComposer?.recording != nil)
                    }
                    Button("Commands and model", systemImage: "terminal") { model.showCommands = true }
                    Divider()
                    Button("Settings", systemImage: "gearshape", action: onSettings)
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 38, height: 38)
                        .background(Circle().fill(palette.muted))
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .accessibilityLabel("Conversation actions")
            }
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

import SwiftUI
import PedellusCore

struct ChatHeader: View {
    @Environment(AppModel.self) private var model
    let title: String
    let subtitle: String
    let avatarState: AvatarState
    let showsDemoBadge: Bool
    let onThreads: () -> Void
    let onNewThread: () -> Void
    let onRenameCurrent: () -> Void
    let onToggleArchiveCurrent: () -> Void
    let onSettings: () -> Void

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    private var hasOtherUnread: Bool {
        model.threads.contains { !$0.isArchived && $0.id != model.selectedThreadID && $0.isUnread }
    }

    private var atOpenLimit: Bool {
        ThreadPresentation.openThreads(model.threads).filter { !$0.isMain }.count >= Wire.Limit.maxOpenThreads
    }

    private var canCreateThread: Bool {
        model.session == .live && !atOpenLimit && !model.threadCenter.isCreating
    }

    var body: some View {
        HStack(spacing: 8) {
            Button(action: onThreads) {
                HStack(spacing: 8) {
                    AvatarView(state: avatarState)
                        .frame(width: 44, height: 44)

                    VStack(alignment: .leading, spacing: 1) {
                        HStack(spacing: 5) {
                            if model.selectedThread.isMain {
                                Image(systemName: "house.fill")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(palette.accent)
                                    .accessibilityHidden(true)
                            }
                            Text(title)
                                .font(Typography.headerTitle)
                                .foregroundStyle(palette.heading)
                                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                                .truncationMode(.tail)

                            Image(systemName: "chevron.down")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(palette.secondaryInk)
                                .accessibilityHidden(true)

                            if hasOtherUnread {
                                Circle()
                                    .fill(palette.accent)
                                    .frame(width: 7, height: 7)
                                    .accessibilityHidden(true)
                            }
                        }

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
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(title), \(subtitle)\(hasOtherUnread ? ", unread threads" : "")")
            .accessibilityHint("Opens the thread list")

            Button(action: onNewThread) {
                Group {
                    if model.threadCenter.isCreating {
                        ProgressView()
                            .controlSize(.small)
                            .tint(palette.accent)
                    } else {
                        Image(systemName: "square.and.pencil")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(palette.accent)
                    }
                }
                .frame(width: 38, height: 38)
                .background(Circle().fill(palette.accent.opacity(0.14)))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(QuietPressStyle())
            .disabled(!canCreateThread)
            .opacity(canCreateThread || model.threadCenter.isCreating ? 1 : 0.45)
            .accessibilityLabel("New thread")
            .accessibilityHint(atOpenLimit ? ThreadsCopy.threadLimit : "Starts a new side thread")

            if showsDemoBadge {
                HeaderIconButton(systemName: "gearshape", label: "Settings", action: onSettings)
            } else {
                Menu {
                    if !model.selectedThread.isMain {
                        Button("Rename thread", systemImage: "pencil", action: onRenameCurrent)
                            .disabled(model.liveStatus != .online)

                        if model.selectedThread.isArchived {
                            Button("Restore thread", systemImage: "arrow.uturn.backward", action: onToggleArchiveCurrent)
                                .disabled(model.liveStatus != .online)
                        } else {
                            Button("Archive thread", systemImage: "archivebox", action: onToggleArchiveCurrent)
                                .disabled(model.liveStatus != .online)
                        }

                        Divider()
                    }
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

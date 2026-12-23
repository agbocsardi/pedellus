import SwiftUI
import PedellusCore

/// Thumb-zone quick switcher above the composer: Main pinned on the leading edge whenever you're in
/// a side thread, recent open side threads in a horizontal strip (with long-press rename/archive),
/// and 1-tap New Thread + All Threads buttons pinned on the trailing edge.
@MainActor
struct ThreadBubbles: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    let onThreads: () -> Void
    let onNewThread: () -> Void
    let onRename: (CompanionThread) -> Void

    @ScaledMetric(relativeTo: .subheadline) private var badgeSize: CGFloat = 26
    @ScaledMetric(relativeTo: .subheadline) private var titleLimit: CGFloat = 156

    private var mainThread: CompanionThread? {
        model.threads.first(where: \.isMain)
    }

    private var sideThreads: [CompanionThread] {
        switch model.session {
        case .pairing: return []
        case .demo, .live: break
        }
        return ThreadPresentation.openThreads(model.threads)
            .filter { !$0.isMain && $0.id != model.selectedThreadID }
            .prefix(ThreadPresentation.maxBubbles)
            .map { $0 }
    }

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
        if model.session != .pairing {
            HStack(spacing: 6) {
                if let main = mainThread, main.id != model.selectedThreadID {
                    mainShortcut(main)
                }

                if !sideThreads.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing: 6) {
                            ForEach(sideThreads) { thread in
                                shortcut(thread)
                            }
                        }
                        .padding(.trailing, 2)
                    }
                    .scrollIndicators(.hidden)
                    .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                } else {
                    Spacer(minLength: 0)
                }

                newThreadButton
                allThreadsButton
            }
            .padding(.horizontal, Layout.gutter)
            .padding(.vertical, 3)
            .background(palette.background)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Thread switcher")
        }
    }

    /// Prominent, pinned Main pill that never scrolls off screen when viewing a side thread.
    private func mainShortcut(_ thread: CompanionThread) -> some View {
        let signal = ThreadPresentation.signal(model.statuses[thread.id])
        return Button {
            open(thread)
        } label: {
            HStack(spacing: 7) {
                ZStack {
                    Circle()
                        .fill(palette.accent)
                    if let signal {
                        Circle()
                            .strokeBorder(ringColor(signal), lineWidth: 1.5)
                    }
                    Image(systemName: "house.fill")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(palette.accentInk)
                }
                .frame(width: badgeSize, height: badgeSize)
                .overlay(alignment: .topTrailing) {
                    if thread.isUnread {
                        Circle()
                            .fill(palette.amber)
                            .frame(width: 8, height: 8)
                            .overlay(Circle().stroke(palette.background, lineWidth: 2))
                            .offset(x: 1, y: -1)
                    }
                }
                .accessibilityHidden(true)

                Text("Main")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.heading)
                    .lineLimit(1)

                if !thread.draft.isEmpty {
                    Image(systemName: "pencil")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .accessibilityHidden(true)
                }
                stateCue(signal)
            }
            .padding(.leading, 6)
            .padding(.trailing, 12)
            .padding(.vertical, 5)
            .frame(minHeight: 44)
            .background(Capsule(style: .continuous).fill(palette.accent.opacity(0.14)))
            .overlay(Capsule(style: .continuous).strokeBorder(palette.accent.opacity(0.45), lineWidth: 1))
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(QuietPressStyle())
        .accessibilityLabel(accessibilityLabel(thread, signal: signal))
        .accessibilityHint("Switches to the main conversation")
        .accessibilityAddTraits(.isButton)
    }

    private func shortcut(_ thread: CompanionThread) -> some View {
        let face = ThreadPresentation.face(thread)
        let signal = ThreadPresentation.signal(model.statuses[thread.id])
        return Button {
            open(thread)
        } label: {
            HStack(spacing: 7) {
                badge(face, signal: signal, isUnread: thread.isUnread)

                Text(ThreadPresentation.bubbleLabel(thread, face: face))
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    // A long title widens the capsule up to a point, then truncates, instead
                    // of pushing the next shortcut off screen.
                    .frame(maxWidth: titleLimit, alignment: .leading)

                if !thread.draft.isEmpty {
                    Image(systemName: "pencil")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .accessibilityHidden(true)
                }
                stateCue(signal)
            }
            .padding(.leading, 6)
            .padding(.trailing, 12)
            .padding(.vertical, 5)
            .frame(minHeight: 44)
            .background(Capsule(style: .continuous).fill(palette.card))
            .overlay(Capsule(style: .continuous).strokeBorder(palette.border, lineWidth: 0.5))
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(QuietPressStyle())
        .contextMenu {
            if model.session == .live {
                Button {
                    onRename(thread)
                } label: {
                    Label("Rename thread", systemImage: "pencil")
                }
                .disabled(model.liveStatus != .online)

                Button {
                    Task { await model.threadCenter.setArchived(true, thread: thread, model: model) }
                } label: {
                    Label("Archive thread", systemImage: "archivebox")
                }
                .disabled(model.liveStatus != .online)
            }
        }
        .accessibilityLabel(accessibilityLabel(thread, signal: signal))
        .accessibilityAddTraits(.isButton)
    }

    private var newThreadButton: some View {
        let expanded = sideThreads.isEmpty && model.selectedThread.isMain
        return Button(action: onNewThread) {
            HStack(spacing: 5) {
                if model.threadCenter.isCreating {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(palette.accent)
                } else {
                    Image(systemName: "plus")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.accent)
                }
                if expanded {
                    Text("New thread")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.accent)
                }
            }
            .padding(.horizontal, expanded ? 12 : 0)
            .frame(minWidth: 36, minHeight: 36)
            .background(Capsule(style: .continuous).fill(palette.accent.opacity(0.14)))
            .overlay(Capsule(style: .continuous).strokeBorder(palette.accent.opacity(0.35), lineWidth: 0.5))
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(QuietPressStyle())
        .disabled(!canCreateThread)
        .opacity(canCreateThread || model.threadCenter.isCreating ? 1 : 0.45)
        .accessibilityLabel("New thread")
        .accessibilityHint(atOpenLimit ? ThreadsCopy.threadLimit : "Starts a new side thread")
    }

    private var allThreadsButton: some View {
        Button(action: onThreads) {
            ZStack {
                Circle()
                    .fill(palette.muted)
                Image(systemName: "list.bullet")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
            }
            .frame(width: 36, height: 36)
            .overlay(alignment: .topTrailing) {
                if hasOtherUnread {
                    Circle()
                        .fill(palette.accent)
                        .frame(width: 8, height: 8)
                        .overlay(Circle().stroke(palette.background, lineWidth: 2))
                        .offset(x: 1, y: -1)
                }
            }
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(QuietPressStyle())
        .accessibilityLabel(hasOtherUnread ? "All threads, unread" : "All threads")
        .accessibilityHint("Opens the full thread list")
    }

    /// The recognizable half of the old bubble: a thread's badge emoji or the first character of its
    /// title, kept whole by `ThreadPresentation.face`.
    private func badge(_ face: ThreadFace, signal: ThreadRunSignal?, isUnread: Bool) -> some View {
        ZStack {
            Circle()
                .fill(palette.muted)
            Circle()
                .strokeBorder(ringColor(signal), lineWidth: signal == nil ? 0.5 : 1.5)
            if face.isSystemImage {
                Image(systemName: face.symbol)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(palette.ink)
            } else {
                // A badge emoji and a title's first character are drawn, never tinted.
                Text(face.symbol)
                    .font(.footnote)
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                    .padding(2)
            }
        }
        .frame(width: badgeSize, height: badgeSize)
        .overlay(alignment: .topTrailing) {
            if isUnread {
                Circle()
                    .fill(palette.accent)
                    .frame(width: 8, height: 8)
                    .overlay(Circle().stroke(palette.card, lineWidth: 2))
                    .offset(x: 1, y: -1)
            }
        }
        .accessibilityHidden(true)
    }

    /// A word-free state cue beside the title. Both shapes read as themselves at any size, and the
    /// ring above already carries the color; the spoken label says "Running" or "Error".
    @ViewBuilder
    private func stateCue(_ signal: ThreadRunSignal?) -> some View {
        switch signal {
        case .running:
            ProgressView()
                .controlSize(.mini)
                .tint(palette.accent)
        case .error:
            Image(systemName: "exclamationmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(palette.destructive)
        case nil:
            EmptyView()
        }
    }

    /// `selectThread` refuses an id the store no longer holds, and the sheet's own row already
    /// buzzes for its tap. So the switch is confirmed by the model before this strip adds its
    /// haptic: tapping the thread that is already open, or one the store dropped, stays silent
    /// and never doubles the sheet's feedback.
    private func open(_ thread: CompanionThread) {
        guard model.selectedThreadID != thread.id else { return }
        model.selectThread(thread.id)
        guard model.selectedThreadID == thread.id else { return }
        Haptics.light()
    }

    private func ringColor(_ signal: ThreadRunSignal?) -> Color {
        switch signal {
        case .error: return palette.destructive
        case .running: return palette.accent
        case nil: return palette.border
        }
    }

    private func accessibilityLabel(_ thread: CompanionThread, signal: ThreadRunSignal?) -> String {
        ThreadPresentation.accessibilityLabel(thread, signal: signal, snippet: thread.draft.isEmpty ? nil : "Draft")
    }
}

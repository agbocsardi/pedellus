import SwiftUI
import PedellusCore

/// The phone-only quick switch above the composer: Main, then the open side threads by newest
/// activity, without the one on screen, at most five. The thread sheet stays the full list with
/// search, archive and new thread.
///
/// Only rows the shell already shows are offered. On this device a row exists only once the
/// gateway's durable `thread` event reached the store — the same confirmation the PWA's
/// `canWrite` asks for — so a placeholder can never open a thread that cannot be written to.
@MainActor
struct ThreadBubbles: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    @ScaledMetric(relativeTo: .body) private var faceSize: CGFloat = 34
    @ScaledMetric(relativeTo: .body) private var bubbleWidth: CGFloat = 56

    private var threads: [CompanionThread] {
        guard model.session == .live else { return [] }
        return ThreadPresentation.openThreads(model.threads)
            .filter { $0.id != model.selectedThreadID }
            .prefix(ThreadPresentation.maxBubbles)
            .map { $0 }
    }

    var body: some View {
        let shown = threads
        if !shown.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 2) {
                    ForEach(shown) { thread in
                        bubble(thread)
                    }
                }
                .padding(.horizontal, Layout.gutter)
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .padding(.top, 2)
            .background(palette.background)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Recent threads")
        }
    }

    private func bubble(_ thread: CompanionThread) -> some View {
        let face = ThreadPresentation.face(thread)
        let signal = ThreadPresentation.signal(model.statuses[thread.id])
        return Button {
            model.selectThread(thread.id)
            Haptics.light()
        } label: {
            VStack(spacing: 1) {
                ZStack {
                    Circle()
                        .fill(palette.card)
                    Circle()
                        .strokeBorder(ringColor(signal), lineWidth: signal == nil ? 1 : 1.5)
                    if face.isSystemImage {
                        Image(systemName: face.symbol)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(palette.ink)
                    } else {
                        // A badge emoji and a title's first character are drawn, never tinted.
                        Text(face.symbol)
                            .font(.system(size: faceSize * 0.47))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                            .padding(2)
                    }
                }
                .frame(width: faceSize, height: faceSize)
                .overlay(alignment: .topTrailing) {
                    if thread.isUnread {
                        Circle()
                            .fill(palette.accent)
                            .frame(width: 9, height: 9)
                            .overlay(Circle().stroke(palette.background, lineWidth: 2))
                            .offset(x: 1, y: -1)
                            .accessibilityHidden(true)
                    }
                }

                Text(face.caption)
                    .font(.caption2)
                    .foregroundStyle(palette.secondaryInk)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: bubbleWidth)
            }
            .frame(minWidth: 44, minHeight: 44)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel(thread, signal: signal))
        .accessibilityAddTraits(.isButton)
    }

    private func ringColor(_ signal: ThreadRunSignal?) -> Color {
        switch signal {
        case .error: return palette.destructive
        case .running: return palette.accent
        case nil: return palette.border
        }
    }

    private func accessibilityLabel(_ thread: CompanionThread, signal: ThreadRunSignal?) -> String {
        var parts = [ThreadPresentation.title(thread)]
        if thread.isUnread { parts.append("Unread") }
        if let signal { parts.append(signal.label) }
        return parts.joined(separator: ", ")
    }
}

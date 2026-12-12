import SwiftUI
import PedellusCore

/// The phone-only quick switch above the composer: Main, then the open side threads by newest
/// activity, without the one on screen, at most five. The thread sheet stays the full list with
/// search, archive and new thread.
///
/// Each shortcut is a capsule rather than a tiny caption under a face: the badge or symbol stays
/// as the shape the owner already learned, but the title is now set at a readable size beside it,
/// so a long name is truncated at the tail instead of squeezed into a 66pt column. The strip
/// scrolls horizontally, so Dynamic Type can widen the capsules instead of clipping them.
///
/// Only rows the shell already shows are offered. Live, a row exists only once the gateway's
/// durable `thread` event reached the store — the same confirmation the PWA's `canWrite` asks
/// for — so a placeholder can never open a thread that cannot be written to. The local demo's
/// sample rows are complete by construction, so the demo previews the same switch.
@MainActor
struct ThreadBubbles: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    @ScaledMetric(relativeTo: .subheadline) private var badgeSize: CGFloat = 26
    @ScaledMetric(relativeTo: .subheadline) private var titleLimit: CGFloat = 168

    private var threads: [CompanionThread] {
        switch model.session {
        case .pairing: return []
        case .demo, .live: break
        }
        return ThreadPresentation.openThreads(model.threads)
            .filter { $0.id != model.selectedThreadID }
            .prefix(ThreadPresentation.maxBubbles)
            .map { $0 }
    }

    var body: some View {
        let shown = threads
        if !shown.isEmpty {
            ScrollView(.horizontal) {
                HStack(spacing: 6) {
                    ForEach(shown) { thread in
                        shortcut(thread)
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

    private func shortcut(_ thread: CompanionThread) -> some View {
        let face = ThreadPresentation.face(thread)
        let signal = ThreadPresentation.signal(model.statuses[thread.id])
        return Button {
            open(thread)
        } label: {
            HStack(spacing: 7) {
                badge(face, signal: signal, isUnread: thread.isUnread)

                Text(ThreadPresentation.title(thread))
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    // A long title widens the capsule up to a point, then truncates, instead
                    // of pushing the next shortcut off screen.
                    .frame(maxWidth: titleLimit, alignment: .leading)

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
        .buttonStyle(CapsulePressStyle())
        .accessibilityLabel(accessibilityLabel(thread, signal: signal))
        .accessibilityAddTraits(.isButton)
    }

    /// The recognizable half of the old bubble: the Main symbol, a thread's badge emoji, or the
    /// first character of its title, kept whole by `ThreadPresentation.face`.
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
        ThreadPresentation.accessibilityLabel(thread, signal: signal, snippet: nil)
    }
}

/// The native-feeling pressed state for a shortcut: a small scale and a dimmed label. Reduce
/// Motion keeps the dimming and drops the scale, so the response never travels.
private struct CapsulePressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(reduceMotion || !configuration.isPressed ? 1 : 0.96)
            .opacity(configuration.isPressed ? 0.72 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: configuration.isPressed)
    }
}

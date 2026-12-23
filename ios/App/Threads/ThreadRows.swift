import SwiftUI
import PedellusCore

/// One thread's live signals: the running caption and the unread dot. Words carry the state, so
/// nothing here depends on color alone; the row's own accessibility label repeats them.
@MainActor
struct ThreadSignalsView: View {
    let signal: ThreadRunSignal?
    let isUnread: Bool

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            if let signal {
                HStack(spacing: 3) {
                    if let symbol = signal.symbolName {
                        Image(systemName: symbol)
                            .font(.caption2.weight(.semibold))
                    }
                    Text(signal.label)
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(signal == .error ? palette.destructive : palette.accent)
            }
            if isUnread {
                Circle()
                    .fill(palette.accent)
                    .frame(width: 8, height: 8)
            }
        }
        .accessibilityHidden(true)
    }
}

/// Prominent card for the Main thread so it stands apart from side threads in the switcher list.
@MainActor
struct MainThreadCard: View {
    let thread: CompanionThread
    let status: StatusEvent?
    var snippet: String? = nil
    var isSelected: Bool = false

    @Environment(\.palette) private var palette

    private var draft: String {
        thread.draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        HStack(spacing: 12) {
            ZStack {
                Circle()
                    .fill(palette.accent)
                Image(systemName: "house.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.accentInk)
            }
            .frame(width: 38, height: 38)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text("Main")
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(palette.heading)

                    Text("Primary")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(palette.accent.opacity(0.14)))
                }

                if let snippet, !snippet.isEmpty {
                    Text(snippet)
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                } else if !draft.isEmpty {
                    Text("Draft · \(draft)")
                        .font(.caption)
                        .foregroundStyle(palette.amber)
                        .lineLimit(1)
                } else {
                    Text("Primary conversation")
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            ThreadSignalsView(
                signal: ThreadPresentation.signal(status),
                isUnread: thread.isUnread
            )

            if isSelected {
                Image(systemName: "checkmark")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
        .frame(minHeight: 58, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(palette.accent.opacity(isSelected ? 0.16 : 0.09))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(palette.accent.opacity(isSelected ? 0.75 : 0.35), lineWidth: isSelected ? 1.5 : 1)
        )
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

/// The body of a thread row: name, why it is archived, its badge, a cached search line and the
/// owner's unsent draft. The caller owns the tap target, so the same content serves the list and
/// the search results.
@MainActor
struct ThreadRowContent: View {
    let thread: CompanionThread
    /// The gateway's last status for this thread, from the shell's live state.
    let status: StatusEvent?
    /// A cached matched message line, when this row is a search result.
    var snippet: String? = nil
    var isSelected: Bool = false

    @Environment(\.palette) private var palette

    private var draft: String {
        thread.draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(ThreadPresentation.title(thread))
                        .font(.body.weight(thread.isMain || isSelected ? .semibold : .regular))
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)

                    if thread.isMain {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(palette.secondaryInk)
                            .accessibilityHidden(true)
                    }
                }

                if thread.isArchived {
                    Text(ThreadPresentation.archivedLabel(thread.archiveReason))
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(1)
                }

                if let badgeSubtitle = ThreadPresentation.rowBadgeSubtitle(thread) {
                    Text(badgeSubtitle)
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(1)
                }

                if let snippet, !snippet.isEmpty {
                    Text(snippet)
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                if !draft.isEmpty {
                    Text("Draft · \(draft)")
                        .font(.caption2)
                        .foregroundStyle(palette.amber)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            ThreadSignalsView(
                signal: ThreadPresentation.signal(status),
                isUnread: thread.isUnread
            )

            if isSelected {
                Image(systemName: "checkmark")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
    }
}

/// A `thread.create` this device still owes, stated as what it actually is: waiting, unconfirmed,
/// or refused. Withdrawing it only removes the local row — a create the gateway already made is an
/// ordinary thread, so the action is offered only while no request can be in flight.
@MainActor
struct QueuedThreadCreateRow: View {
    let create: QueuedThreadCreate
    let isDiscardable: Bool
    let onDiscard: () -> Void

    @Environment(\.palette) private var palette

    private var stateText: String {
        if create.failed { return ThreadsCopy.queuedCreateFailed }
        if create.attempted { return ThreadsCopy.queuedCreateUnconfirmed }
        return ThreadsCopy.queuedCreateWaiting
    }

    private var title: String {
        let trimmed = (create.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "New thread" : trimmed
    }

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: create.failed ? "exclamationmark.circle" : "clock")
                    .font(.subheadline)
                    .foregroundStyle(create.failed ? palette.destructive : palette.secondaryInk)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Text("\(stateText)\(create.origin == nil ? "" : " · forked")")
                        .font(.caption2)
                        .foregroundStyle(create.failed ? palette.destructive : palette.secondaryInk)
                }
            }
            .accessibilityElement(children: .combine)

            Spacer(minLength: 8)

            if isDiscardable {
                Button {
                    Haptics.light()
                    onDiscard()
                } label: {
                    Text("Dismiss")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss this queued new thread")
                .accessibilityHint("Removes the local row only; nothing is sent.")
            }
        }
    }
}

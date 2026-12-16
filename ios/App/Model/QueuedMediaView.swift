import SwiftUI

/// The sends this iPhone froze while it could not reach the gateway, above the composer.
///
/// One row per frozen message: the exact text that will be sent, the files it carries, one
/// honest state line, and the two things the owner can do — Retry once the send needs it, and
/// Cancel to take it back into the draft. Nothing here sends on its own; Retry is the owner's
/// own tap, and the parent's three triggers (stream opened, app foregrounded, chat on screen)
/// are the queued intent being kept.
///
/// The strip applies the app's own gutter, so place it directly above `ComposerView`, like
/// `MediaDraftStrip`, and only for the thread it names:
///
/// ```swift
/// if model.session == .live {
///     QueuedMediaStrip(composer: model.mediaComposer, thread: model.selectedThreadID)
/// }
/// ```
struct QueuedMediaStrip: View {
    let composer: MediaComposer?
    let thread: String

    @Environment(AppModel.self) private var model

    var body: some View {
        let sends = composer?.queuedSends(thread: thread) ?? []
        if !sends.isEmpty {
            let rows = VStack(alignment: .leading, spacing: 6) {
                ForEach(sends) { send in
                    QueuedMediaRow(
                        send: send,
                        attempting: composer?.isQueuedAttemptRunning(send.key) ?? false,
                        committing: composer?.isQueuedCommit(send.key) ?? false,
                        archived: model.threadIsArchived(send.thread),
                        onRetry: { Task { _ = await model.retryQueuedMediaSend(key: send.key) } },
                        onCancel: { _ = model.cancelQueuedMediaSend(key: send.key) }
                    )
                }
            }
            Group {
                if sends.count > 1 {
                    ScrollView { rows }.frame(maxHeight: 160)
                } else {
                    rows
                }
            }
            .padding(.top, 4)
            .padding(.horizontal, Layout.gutter)
        }
    }

    /// Whether this thread has a frozen send, so a parent never reserves space for none.
    static func applies(composer: MediaComposer?, thread: String) -> Bool {
        !(composer?.queuedSends(thread: thread) ?? []).isEmpty
    }
}

/// One frozen send: what it will say, what it carries, and where it stands.
private struct QueuedMediaRow: View {
    let send: QueuedMediaSend
    let attempting: Bool
    let committing: Bool
    let archived: Bool
    let onRetry: () -> Void
    let onCancel: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: send.picks.isEmpty ? "clock" : "paperclip")
                    .font(Typography.eyebrow)
                    .foregroundStyle(palette.secondaryInk)
                Text(summary)
                    .font(Typography.prose)
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
            }

            Text(caption)
                .font(Typography.caption)
                .foregroundStyle(isTrouble ? palette.destructive : palette.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 16) {
                if canRetry {
                    action(send.state == .failed ? "Retry" : "Send now", action: onRetry)
                        .accessibilityHint("Tries to send this queued message now.")
                }
                action("Cancel", enabled: !committing, action: onCancel)
                    .accessibilityHint(
                        committing
                            ? "This message is already on its way."
                            : "Puts this message's text and files back into the draft."
                    )
                Spacer(minLength: 0)
            }
        }
        .padding(.vertical, 7)
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous).fill(palette.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
        )
        .accessibilityElement(children: .contain)
    }

    /// The frozen text and what it carries, or only the files for a send with no text.
    private var summary: String {
        let text = send.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = send.picks.isEmpty
            ? ""
            : (send.picks.count == 1 ? send.picks[0].displayName : "\(send.picks.count) files")
        if text.isEmpty { return files }
        return files.isEmpty ? text : "\(text)  ·  \(files)"
    }

    /// One line the owner can trust: waiting, sending, held, or why it stopped.
    private var caption: String {
        if committing || attempting {
            return send.picks.isEmpty ? "Sending…" : "Uploading the files…"
        }
        switch send.state {
        case .waiting:
            return send.note ?? "Waiting to send. It goes out when the connection is back."
        case .failed:
            return send.note ?? "Not sent. Retry, or cancel to get the draft back."
        case .held:
            return send.note ?? "Held. This thread is read-only."
        }
    }

    private var isTrouble: Bool { send.state == .failed }

    /// A wait or a refusal is the owner's to try again; a read-only thread takes no owner work,
    /// and a message the outbox is already writing cannot be re-armed.
    private var canRetry: Bool { send.state != .held && !archived && !committing }

    private func action(
        _ title: String, enabled: Bool = true, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(title)
                .font(Typography.captionStrong)
                .foregroundStyle(enabled ? palette.accent : palette.secondaryInk)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .accessibilityLabel(title)
    }
}

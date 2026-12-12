import SwiftUI
import PedellusCore

/// Where a side thread started, shown above its conversation: the source thread's name and as
/// much of the source message as this device has cached. The source thread's own conversation is
/// not loaded here, so the card never claims more than the store holds.
@MainActor
struct ThreadOriginCard: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    let origin: PedellusCore.ThreadOrigin
    /// Jump to the source: its thread, and the message when this device has it cached.
    let onJump: (String, String?) -> Void

    private var source: CompanionThread? {
        model.threads.first { $0.id == origin.thread }
    }

    private var sourceMessage: CompanionMessage? {
        for item in source?.items ?? [] {
            guard case .message(let message) = item, message.id == origin.messageId else { continue }
            return message
        }
        return nil
    }

    private var sourceText: String {
        guard let message = sourceMessage else { return "Original message not cached." }
        let text = message.role == .assistant ? SpeechTags.strip(from: message.text) : message.text
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Original message not cached." }
        return String(trimmed.prefix(220)) + (trimmed.count > 220 ? "…" : "")
    }

    private var sourceTitle: String {
        guard let source else { return origin.thread == Wire.mainThread ? "Main" : "another thread" }
        return ThreadPresentation.title(source)
    }

    var body: some View {
        Button {
            Haptics.light()
            onJump(origin.thread, sourceMessage?.id)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Rectangle()
                    .fill(palette.accent)
                    .frame(width: 3)
                    .clipShape(Capsule())
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    Text("Started from \(sourceTitle)")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(sourceText)
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(palette.card)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(palette.border, lineWidth: 0.5)
            )
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Started from \(sourceTitle). \(sourceText)")
        .accessibilityHint("Opens the source thread")
    }
}

/// The side threads that forked at one message, as chips that open them. A fork chip is how the
/// source conversation shows what came out of it, so it is never inferred from the child thread.
@MainActor
struct ThreadForkChips: View {
    @Environment(\.palette) private var palette

    let forks: [CompanionThread]
    let onOpen: (String) -> Void

    var body: some View {
        if !forks.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(forks) { thread in
                    Button {
                        Haptics.light()
                        onOpen(thread.id)
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.turn.down.right")
                                .font(.caption2)
                                .accessibilityHidden(true)
                            Text(ThreadPresentation.title(thread))
                                .font(.caption)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .frame(minHeight: 32)
                        .background(Capsule().fill(palette.card))
                        .overlay(Capsule().stroke(palette.border, lineWidth: 0.5))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Side thread \(ThreadPresentation.title(thread))")
                    .accessibilityHint("Opens that side thread")
                }
            }
        }
    }
}

/// The fork action for one message, for the parent's message action row.
///
/// It is offered only for an exact committed cutoff — a durable, complete message this device
/// still holds in that thread — so the action can never fork at something the gateway has not
/// committed, or at a split message whose parts are still arriving.
@MainActor
struct ThreadForkButton: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    let thread: CompanionThread
    let message: CompanionMessage

    private var origin: ThreadOrigin? {
        ThreadsCenter.shared.committedOrigin(in: thread, message: message)
    }

    var body: some View {
        Button {
            guard let origin else { return }
            Task { await ThreadsCenter.shared.createThread(model, from: origin) }
        } label: {
            Image(systemName: "arrow.triangle.branch")
                .font(.footnote)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(palette.secondaryInk)
        .disabled(origin == nil)
        .accessibilityLabel("Start a side thread from this message")
        .accessibilityHint(origin == nil ? "Only committed messages can start a side thread" : "Forks the conversation at this message")
    }
}

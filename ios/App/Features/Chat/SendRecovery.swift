import SwiftUI
import PedellusCore

/// Retry and discard for one owner message the gateway refused.
///
/// The PWA's failed-bubble actions (`MessageList.tsx`, `store.ts`): Retry replaces the refused
/// send with a fresh queued row under a new idempotency key, Discard drops it from this device,
/// and both only ever touch a row that is still `failed`. A send written with no reply is an
/// unknown outcome, so it is never requeued; a spent one is never retried with files the
/// gateway already consumed.
///
/// Both controls are held back while the thread's turn is running (the PWA's `canRetry =
/// writable && !running`) and in an archived thread, which is read-only: there the row is
/// honestly held until the thread is restored rather than offering an action that cannot work.
struct SendRecovery: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    let message: CompanionMessage
    @State private var busy = false

    /// Whether this row has anything to recover. The parent checks it so a stack never
    /// reserves space for a row that renders nothing.
    static func applies(to message: CompanionMessage) -> Bool {
        message.role == .owner && message.sendKey != nil && message.delivery == .failed
    }

    /// The send reached the gateway, so its uploads were consumed with it: retrying this text as
    /// it stands would send it without the files it was admitted with. The owner has to attach
    /// them again (the PWA's "Files are sent once").
    private var spentFiles: Bool { message.durable != nil && !message.files.isEmpty }

    private var thread: String { model.selectedThreadID }
    private var archived: Bool { model.threadIsArchived(thread) }
    private var running: Bool { model.turnIsRunning(thread: thread) }

    var body: some View {
        if Self.applies(to: message), let key = message.sendKey {
            VStack(alignment: .trailing, spacing: 6) {
                if spentFiles {
                    Text("Files are sent once. Attach them again to retry")
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                } else if archived {
                    // Honest about a row this device cannot act on: it stays exactly as it is.
                    Text("Held until restored")
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk)
                }
                HStack(spacing: 16) {
                    if !spentFiles {
                        action("Retry", enabled: !archived) {
                            _ = await model.retryFailedSend(message, key: key)
                        }
                        .accessibilityHint(archived
                            ? "This thread is archived, so the message cannot be retried yet."
                            : "Sends this message again with a new key.")
                    }
                    action("Discard", enabled: !archived) {
                        _ = await model.discardFailedSend(key: key)
                    }
                    .accessibilityHint(archived
                        ? "This thread is archived, so the failed message stays on this device."
                        : "Removes this failed message from this device.")
                }
                .disabled(busy || running || archived)
                .opacity(running || archived ? 0.45 : 1)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.trailing, 4)
        }
    }

    private func action(
        _ title: String, enabled: Bool, run: @MainActor @escaping () async -> Void
    ) -> some View {
        Button {
            guard enabled, !busy else { return }
            busy = true
            Task { @MainActor in
                defer { busy = false }
                await run()
            }
        } label: {
            Text(title)
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.accent)
                .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }
}

extension AppModel {
    /// The thread is archived, so it takes no owner work: the gateway refuses it and this
    /// device holds its rows as they are.
    func threadIsArchived(_ thread: String) -> Bool {
        threads.first(where: { $0.id == thread })?.isArchived ?? false
    }

    /// A turn of this thread is running, so recovery waits for it to end.
    func turnIsRunning(thread: String) -> Bool {
        guard let state = statuses[thread]?.state else { return false }
        return state == .thinking || state == .tool || state == .queued
    }

    /// Retry one refused send: a fresh outbox row under a new key, then the projection.
    ///
    /// Nothing is retried while the thread runs or is archived, and the owner's draft and
    /// composer picks are not touched: recover is never a send of what is being typed.
    @discardableResult
    func retryFailedSend(_ message: CompanionMessage, key: String) async -> Bool {
        guard session == .live, let gateway,
              !threadIsArchived(selectedThreadID), !turnIsRunning(thread: selectedThreadID),
              Self.recoverable(message, key: key) else { return false }
        do {
            let outcome = try await gateway.retryFailedSend(key: key)
            scheduleProjection(full: false, threads: [selectedThreadID])
            switch outcome {
            case .queued:
                Haptics.light()
                return true
            case .discarded, .stale:
                // The row moved on between the tap and the write: say so instead of implying
                // a retry that never happened.
                setLiveNotice("That message is no longer waiting, so it was not retried.")
                return false
            }
        } catch GatewaySessionError.readOnly {
            setLiveNotice("This thread is archived, so it is read-only.")
            return false
        } catch {
            setLiveNotice("This device could not queue the retry.")
            return false
        }
    }

    /// Discard one refused send from this device's outbox.
    @discardableResult
    func discardFailedSend(key: String) async -> Bool {
        guard session == .live, let gateway, !threadIsArchived(selectedThreadID) else { return false }
        do {
            let outcome = try await gateway.discardFailedSend(key: key)
            scheduleProjection(full: false, threads: [selectedThreadID])
            switch outcome {
            case .discarded:
                Haptics.light()
                return true
            case .queued, .stale:
                setLiveNotice("That message is no longer waiting, so it was left as it is.")
                return false
            }
        } catch {
            setLiveNotice("This device could not remove the message.")
            return false
        }
    }

    /// Still the same failed row the row was rendered from.
    private static func recoverable(_ message: CompanionMessage, key: String) -> Bool {
        message.role == .owner && message.sendKey == key && message.delivery == .failed
    }
}

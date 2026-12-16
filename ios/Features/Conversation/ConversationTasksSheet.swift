import SwiftUI

/// The Tasks sheet: this thread's own workers and scheduled jobs (protocol v2,
/// "Tasks").
///
/// There is no task event stream, so the app fetches when the sheet opens and
/// again whenever `contentVersion` changes, which it should do after any durable
/// event in this thread while the sheet stays open. There is no timer and no
/// polling here.
///
/// The app supplies two owner-thread-scoped async closures. `load` must ask for
/// this thread's tasks only; `cancel` must ask to cancel one of them. A reply is
/// only ever used while the same thread is still shown: changing `threadID` (or
/// dismissing the sheet) discards an in-flight fetch and any pending
/// cancellation, so no stale row or note survives across threads.
///
/// Cancelling asks first, one task at a time; the row says "Cancelling…" until
/// the gateway answers, and then the fixed receipt is shown. Nothing is
/// optimistically marked cancelled: the list is re-read after every attempt.
public struct ConversationTasksSheet: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.conversationAppearance) private var appearance

    @State private var phase: Phase = .loading
    @State private var generation = 0
    @State private var note: String?
    @State private var confirming: ConversationTask?
    @State private var pending: ConversationTask.ID?

    private let threadID: String
    private let archived: Bool
    private let online: Bool
    private let contentVersion: Int
    private let load: @MainActor @Sendable () async -> ConversationTasksLoad
    private let cancel: @MainActor @Sendable (ConversationTask.ID) async -> ConversationTaskCancelReceipt

    /// `contentVersion` is the app's durable-event counter for this thread: bump it
    /// after any durable event and the sheet refreshes, without the sheet polling.
    public init(
        threadID: String,
        archived: Bool = false,
        online: Bool = true,
        contentVersion: Int,
        load: @escaping @MainActor @Sendable () async -> ConversationTasksLoad,
        cancel: @escaping @MainActor @Sendable (ConversationTask.ID) async -> ConversationTaskCancelReceipt
    ) {
        self.threadID = threadID
        self.archived = archived
        self.online = online
        self.contentVersion = contentVersion
        self.load = load
        self.cancel = cancel
    }

    private var palette: ConversationPalette { appearance.palette(for: colorScheme) }

    /// A loaded or failed state only applies to the thread it was read for.
    private var visibleGroups: ConversationTaskGroups? {
        guard case .loaded(let thread, let groups) = phase, thread == threadID else { return nil }
        return groups
    }

    private var visibleFailure: ConversationTasksLoad? {
        guard case .failed(let thread, let reason) = phase, thread == threadID else { return nil }
        return reason
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let groups = visibleGroups {
                    if groups.isEmpty {
                        help("No background tasks in this thread.")
                    } else {
                        list(groups)
                    }
                } else if let failure = visibleFailure {
                    if let message = failure.errorMessage {
                        help(message)
                    }
                } else {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        help("Loading tasks…")
                    }
                }
                if let note {
                    help(note)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollBounceBehavior(.basedOnSize)
        .task(id: RefreshKey(thread: threadID, version: contentVersion)) {
            await reload()
        }
        .onChange(of: threadID) { _, _ in
            // Another thread's pending confirmation, cancellation and note must
            // never carry over into this one.
            confirming = nil
            pending = nil
            note = nil
            phase = .loading
        }
        .confirmationDialog(
            confirming.map { "Cancel “\($0.title)”?" } ?? "Cancel task?",
            isPresented: Binding(
                get: { confirming != nil },
                set: { if !$0 { confirming = nil } }
            ),
            titleVisibility: .visible,
            presenting: confirming
        ) { task in
            Button("Cancel task", role: .destructive) {
                let id = task.id
                Task { @MainActor in await runCancel(id) }
            }
            Button("Keep", role: .cancel) {}
        } message: { _ in
            Text("The gateway cancels it immediately; it cannot be restarted from here.")
        }
    }

    private func list(_ groups: ConversationTaskGroups) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if !groups.workers.isEmpty {
                section("Workers", groups.workers)
            }
            if !groups.scheduled.isEmpty {
                section("Scheduled jobs", groups.scheduled)
            }
        }
    }

    private func section(_ title: String, _ tasks: [ConversationTask]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(.caption.weight(.semibold))
                .tracking(0.6)
                .textCase(.uppercase)
                .foregroundStyle(palette.mutedInk)
                .padding(.horizontal, 10)
                .accessibilityAddTraits(.isHeader)
            ForEach(tasks) { task in
                row(task)
            }
        }
    }

    private func row(_ task: ConversationTask) -> some View {
        HStack(alignment: .top, spacing: 12) {
            kindDisc(task.kind)
            VStack(alignment: .leading, spacing: 2) {
                Text(task.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(task.state.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(stateColor(task.state))
                    if let timing = timingLabel(task) {
                        Text(timing)
                            .font(.caption)
                            .foregroundStyle(palette.mutedInk)
                    }
                }
                if let detail = task.detail {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(palette.mutedInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailing(task)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Children stay individually reachable: the title, state, timing, detail
        // and the Cancel button each read on their own.
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private func trailing(_ task: ConversationTask) -> some View {
        if !task.isActive {
            EmptyView()
        } else if archived {
            Text("Restore to cancel")
                .font(.caption)
                .foregroundStyle(palette.mutedInk)
        } else if pending == task.id {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Cancelling…")
                    .font(.caption)
                    .foregroundStyle(palette.mutedInk)
            }
        } else {
            Button("Cancel") {
                note = nil
                confirming = task
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(palette.canvas)
            }
            .overlay {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(palette.hairline, lineWidth: 1)
            }
            .buttonStyle(.plain)
            .disabled(!online || pending != nil)
            .opacity(online && pending == nil ? 1 : 0.55)
            .accessibilityLabel("Cancel \(task.title)")
        }
    }

    private func kindDisc(_ kind: ConversationTask.Kind) -> some View {
        Image(systemName: kind == .worker ? "wrench.and.screwdriver" : "clock.arrow.circlepath")
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(kind == .worker ? palette.accent : palette.amber)
            .frame(width: 38, height: 38)
            .background {
                Circle().fill(kind == .worker ? palette.workerDiscWash : palette.cronDiscWash)
            }
            .accessibilityHidden(true)
    }

    private func stateColor(_ state: ConversationTask.State) -> Color {
        switch state {
        case .running, .queued: return palette.accent
        case .scheduled: return palette.amber
        case .failed: return palette.danger
        case .done, .cancelled: return palette.mutedInk
        }
    }

    private func help(_ text: String) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(palette.mutedInk)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Native, locale-aware relative wording for the kind of fact chosen above.
    private func timingLabel(_ task: ConversationTask) -> String? {
        guard let timing = task.timing(now: Date()) else { return nil }
        switch timing.kind {
        case .justNow:
            // "Last now" reads wrong, so anything within a minute has no prefix.
            return "just now"
        case .next, .last, .started:
            guard let instant = timing.instant else { return nil }
            let relative = Self.relativeLabel(instant: instant, now: Date())
            switch timing.kind {
            case .next: return "Next \(relative)"
            case .last: return "Last \(relative)"
            default: return "Started \(relative)"
            }
        }
    }

    /// "in 5 minutes" / "2 hours ago", or a date instead of "in 3 months".
    private static func relativeLabel(instant: Date, now: Date) -> String {
        let delta = instant.timeIntervalSince(now)
        if abs(delta) >= 7 * 86_400 {
            return instant.formatted(date: .abbreviated, time: .omitted)
        }
        return relativeFormatter.localizedString(for: instant, relativeTo: now)
    }

    private static let relativeFormatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        formatter.dateTimeStyle = .numeric
        return formatter
    }()

    private func reload() async {
        phase = .loading
        generation &+= 1
        let mine = generation
        let thread = threadID
        let result = await load()
        guard !Task.isCancelled, mine == generation, thread == threadID else { return }
        switch result {
        case .tasks(let tasks):
            phase = .loaded(thread: thread, groups: ConversationTaskGroups(tasks))
        case .noReply, .unsupported, .unreadable:
            phase = .failed(thread: thread, reason: result)
        }
    }

    private func runCancel(_ id: ConversationTask.ID) async {
        guard pending == nil else { return }
        let thread = threadID
        pending = id
        note = nil
        let receipt = await cancel(id)
        guard thread == threadID else { return }
        pending = nil
        note = receipt.message
        // Always re-read: a cancellation changes the row, and an uncertain reply
        // must be checked against the gateway rather than guessed.
        await reload()
    }

    private enum Phase {
        case loading
        case loaded(thread: String, groups: ConversationTaskGroups)
        case failed(thread: String, reason: ConversationTasksLoad)
    }

    private struct RefreshKey: Hashable {
        let thread: String
        let version: Int
    }
}

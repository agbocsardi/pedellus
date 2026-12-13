import SwiftUI
import PedellusCore

/// The thread list: owner threads with their live signals, the queued creates this pairing still
/// owes, archived threads behind one disclosure, and a search over this device's cached titles and
/// messages plus the gateway's debounced title search.
///
/// Everything that changes a thread goes through `ThreadsCenter`, which owns the receipts; this
/// view only decides what the owner sees and what a tap confirms.
@MainActor
struct ThreadsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @FocusState private var searchFocused: Bool
    @State private var renamingThread: CompanionThread?
    @State private var confirmArchiveThread: CompanionThread?
    @State private var confirmRestoreThread: CompanionThread?
    @State private var showArchived = false

    private var center: ThreadsCenter { model.threadCenter }
    private var isLive: Bool { model.session == .live }
    private var isOnline: Bool { isLive && model.liveStatus == .online }

    private var query: String {
        center.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var openThreads: [CompanionThread] {
        ThreadPresentation.openThreads(model.threads)
    }

    private var archivedThreads: [CompanionThread] {
        ThreadPresentation.archivedThreads(model.threads)
    }

    private var openSideCount: Int {
        openThreads.filter { !$0.isMain }.count
    }

    /// A cheap key for "the rows behind the hits changed". Search results are re-derived from it,
    /// so a title, archive state or new committed content updates the list without re-searching on
    /// every token.
    private var searchInputKey: String {
        model.threads
            .map { "\($0.id)|\($0.title)|\($0.latestCursor)|\($0.isArchived)" }
            .joined(separator: "\n")
    }

    var body: some View {
        @Bindable var center = model.threadCenter

        VStack(alignment: .leading, spacing: 12) {
            header
            searchField($center.searchQuery)

            if let notice = center.notice {
                noticeRow(notice)
            }

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if query.isEmpty {
                        browseSection
                    } else {
                        searchSection
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .padding(.horizontal, Layout.gutter)
        .padding(.top, 16)
        .padding(.bottom, 12)
        .background(palette.background)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.background)
        .task {
            center.attach(model)
            center.refreshSearchHits(model)
        }
        .onChange(of: center.searchQuery) {
            center.updateSearch(model)
        }
        .onChange(of: searchInputKey) {
            center.refreshSearchHits(model)
        }
        .onDisappear {
            searchFocused = false
            center.clearSearch()
        }
        .sheet(item: $renamingThread) { thread in
            ThreadRenameSheet(thread: thread) { title in
                await model.threadCenter.rename(thread, to: title, model: model)
            }
        }
        .confirmationDialog(
            "Archive this thread?",
            isPresented: confirmation($confirmArchiveThread),
            titleVisibility: .visible
        ) {
            Button("Archive", role: .destructive) { archiveConfirmed() }
            Button("Cancel", role: .cancel) { confirmArchiveThread = nil }
        } message: {
            Text("It moves to Archived and stays read-only until you restore it.")
        }
        .confirmationDialog(
            "Restore this thread?",
            isPresented: confirmation($confirmRestoreThread),
            titleVisibility: .visible
        ) {
            Button("Restore") { restoreConfirmed() }
            Button("Cancel", role: .cancel) { confirmRestoreThread = nil }
        } message: {
            Text("It reopens and can be written to again.")
        }
    }

    // MARK: Header and search

    private var header: some View {
        HStack {
            Text("Threads")
                .font(Typography.sheetTitle)
                .foregroundStyle(palette.heading)
            Spacer()
            Button("Done") { dismiss() }
                .font(.body.weight(.medium))
                .foregroundStyle(palette.accent)
                .frame(minWidth: 44, minHeight: 44)
                .buttonStyle(.plain)
                .accessibilityHint("Closes the thread list")
        }
    }

    private func searchField(_ text: Binding<String>) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(palette.secondaryInk)
                .accessibilityHidden(true)

            TextField("Search titles and messages", text: text)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($searchFocused)
                .submitLabel(.done)
                .onSubmit { searchFocused = false }
                .onChange(of: text.wrappedValue) { _, value in
                    // The field and the gateway both take at most 80 characters.
                    if value.count > Wire.Limit.threadTitleQueryChars {
                        text.wrappedValue = String(value.prefix(Wire.Limit.threadTitleQueryChars))
                    }
                }
                .accessibilityLabel("Search threads")

            if !text.wrappedValue.isEmpty {
                Button {
                    text.wrappedValue = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.secondaryInk)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear thread search")
            }
        }
        .font(.subheadline)
        .padding(.horizontal, 12)
        .padding(.vertical, 4)
        .frame(minHeight: 48)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 14))
        .overlay {
            RoundedRectangle(cornerRadius: 14)
                .stroke(searchFocused ? palette.accent : palette.border, lineWidth: searchFocused ? 2 : 1)
                .allowsHitTesting(false)
        }
    }

    // MARK: Browse

    @ViewBuilder
    private var browseSection: some View {
        newThreadRow
            .padding(.bottom, 4)

        ForEach(center.creates) { create in
            QueuedThreadCreateRow(
                create: create,
                isDiscardable: !create.attempted || create.failed
            ) {
                center.discardCreate(create.key, model: model)
            }
            .padding(.vertical, 6)
            divider
        }

        ForEach(Array(openThreads.enumerated()), id: \.element.id) { index, thread in
            row(thread)
            if index < openThreads.count - 1 { divider }
        }

        if !archivedThreads.isEmpty {
            archivedHeader
            if showArchived {
                ForEach(Array(archivedThreads.enumerated()), id: \.element.id) { index, thread in
                    row(thread)
                    if index < archivedThreads.count - 1 { divider }
                }
            }
        }

        if !isLive {
            Text(ThreadsCopy.needsConnection)
                .font(.caption)
                .foregroundStyle(palette.secondaryInk)
                .padding(.top, 14)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var newThreadRow: some View {
        let atLimit = openSideCount >= Wire.Limit.maxOpenThreads
        return Button {
            Task {
                let receipt = await center.createThread(model)
                // Only an acknowledgement closes the list: then the new thread opens behind it once
                // its durable row arrives. A saved-and-waiting or refused create keeps the list up,
                // where its own row and the receipt say what happened.
                if receipt == .created { dismiss() }
            }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "plus.circle.fill")
                    .font(.title3)
                    .foregroundStyle(palette.accent)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text("New thread")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(palette.ink)
                    Text(atLimit ? ThreadsCopy.threadLimit : "Start an empty conversation")
                        .font(.caption)
                        .foregroundStyle(atLimit ? palette.destructive : palette.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 8)
            }
            .padding(.vertical, 8)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!isLive || atLimit)
        .opacity(isLive && !atLimit ? 1 : 0.55)
        .accessibilityLabel("New thread")
        .accessibilityHint(atLimit ? ThreadsCopy.threadLimit : "Starts an empty side thread")
    }

    private var archivedHeader: some View {
        Button {
            if reduceMotion {
                showArchived.toggle()
            } else {
                withAnimation(.snappy(duration: 0.2)) { showArchived.toggle() }
            }
            Haptics.light()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: showArchived ? "chevron.down" : "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .accessibilityHidden(true)
                Text("Archived (\(archivedThreads.count))")
                if archivedThreads.contains(where: \.isUnread) {
                    Circle()
                        .fill(palette.accent)
                        .frame(width: 8, height: 8)
                        .accessibilityHidden(true)
                }
                Spacer(minLength: 0)
            }
            .font(.subheadline)
            .foregroundStyle(palette.secondaryInk)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            "Archived threads, \(archivedThreads.count)"
                + (archivedThreads.contains(where: \.isUnread) ? ", unread" : "")
                + (showArchived ? ", shown" : ", hidden")
        )
    }

    // MARK: Search results

    @ViewBuilder
    private var searchSection: some View {
        if center.searchHits.isEmpty {
            if center.remoteSearchPending {
                Text("Searching the gateway’s titles…")
                    .font(.footnote)
                    .foregroundStyle(palette.secondaryInk)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                    .accessibilityAddTraits(.updatesFrequently)
            } else {
                VStack(spacing: 8) {
                    Text(isLive && !isOnline ? "No matches on this iPhone" : "No matching threads")
                        .font(.headline)
                        .foregroundStyle(palette.ink)
                    if isLive && !isOnline {
                        Text("Reconnect to search titles on your gateway.")
                            .font(.footnote)
                            .foregroundStyle(palette.secondaryInk)
                    }
                    Button("Clear search") { center.searchQuery = "" }
                        .frame(minHeight: 44)
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 24)
            }
        } else {
            ForEach(Array(center.searchHits.enumerated()), id: \.element.id) { index, hit in
                searchRow(hit)
                if index < center.searchHits.count - 1 { divider }
            }
        }

        if !center.remoteSearchPending, isOnline {
            Text("Searches this iPhone’s messages and the gateway’s thread titles.")
                .font(.caption2)
                .foregroundStyle(palette.secondaryInk)
                .padding(.top, 14)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private func searchRow(_ hit: ThreadSearchHit) -> some View {
        if let thread = model.threads.first(where: { $0.id == hit.threadID }) {
            row(thread, snippet: hit.snippet)
        } else {
            VStack(alignment: .leading, spacing: 2) {
                Text(hit.title)
                    .font(.body)
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                Text("Not on this device yet")
                    .font(.caption2)
                    .foregroundStyle(palette.secondaryInk)
                if let snippet = hit.snippet {
                    Text(snippet)
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(2)
                }
            }
            .padding(.vertical, 10)
            .frame(minHeight: 44, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
    }

    // MARK: Rows

    private func row(_ thread: CompanionThread, snippet: String? = nil) -> some View {
        let selected = thread.id == model.selectedThreadID
        let signal = ThreadPresentation.signal(model.statuses[thread.id])
        return HStack(spacing: 0) {
            Button {
                select(thread)
            } label: {
                ThreadRowContent(
                    thread: thread,
                    status: model.statuses[thread.id],
                    snippet: snippet,
                    isSelected: selected
                )
                .padding(.vertical, 10)
                .padding(.horizontal, 6)
                .frame(minHeight: 44, alignment: .leading)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                ThreadPresentation.accessibilityLabel(thread, signal: signal, snippet: snippet)
            )
            .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)

            if !thread.isMain {
                actions(thread)
            }
        }
        .background {
            if selected {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(palette.muted)
            }
        }
    }

    private func actions(_ thread: CompanionThread) -> some View {
        Menu {
            Button {
                renamingThread = thread
            } label: {
                Label("Rename thread", systemImage: "pencil")
            }

            if thread.isArchived {
                Button {
                    confirmRestoreThread = thread
                } label: {
                    Label("Restore thread", systemImage: "arrow.uturn.backward")
                }
            } else {
                Button {
                    confirmArchiveThread = thread
                } label: {
                    Label("Archive thread", systemImage: "archivebox")
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.semibold))
                .foregroundStyle(palette.secondaryInk)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .disabled(!isLive)
        .accessibilityLabel("Actions for \(ThreadPresentation.title(thread))")
        .accessibilityHint(isOnline ? "" : ThreadsCopy.offline)
    }

    private var divider: some View {
        Rectangle()
            .fill(palette.border.opacity(0.6))
            .frame(height: 0.5)
    }

    // MARK: Actions

    private func select(_ thread: CompanionThread) {
        model.selectThread(thread.id)
        if !center.searchQuery.isEmpty {
            model.jumpMessage = thread.items.reversed().compactMap { item -> String? in
                guard case .message(let message) = item,
                      ThreadSearch.snippet(in: message.text, query: center.searchQuery) != nil else { return nil }
                return message.id
            }.first
        }
        Haptics.light()
        dismiss()
    }

    private func archiveConfirmed() {
        guard let thread = confirmArchiveThread else { return }
        confirmArchiveThread = nil
        Task { await center.setArchived(true, thread: thread, model: model) }
    }

    private func restoreConfirmed() {
        guard let thread = confirmRestoreThread else { return }
        confirmRestoreThread = nil
        Task { await center.setArchived(false, thread: thread, model: model) }
    }

    /// A confirmation dialog driven by the optional thread it is about, so the title can never
    /// outlive the row it named.
    private func confirmation(_ thread: Binding<CompanionThread?>) -> Binding<Bool> {
        Binding(
            get: { thread.wrappedValue != nil },
            set: { shown in if !shown { thread.wrappedValue = nil } }
        )
    }

    private func noticeRow(_ notice: ThreadsCenter.Notice) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: notice.tone == .error ? "exclamationmark.circle" : "info.circle")
                .font(.footnote)
                .foregroundStyle(notice.tone == .error ? palette.destructive : palette.secondaryInk)
                .accessibilityHidden(true)

            Text(notice.text)
                .font(.footnote)
                .foregroundStyle(notice.tone == .error ? palette.destructive : palette.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 8)

            Button {
                center.dismissNotice()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondaryInk)
                    .frame(width: 32, height: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss this message")
        }
    }
}

/// The rename form. The title is checked against the protocol before Save is offered, the live
/// connection is required, and a refusal keeps the sheet open with the same fixed receipt.
@MainActor
private struct ThreadRenameSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @FocusState private var titleFocused: Bool

    let thread: CompanionThread
    let onSave: @MainActor @Sendable (String) async -> Bool

    @State private var title: String
    @State private var busy = false
    @State private var note: String?

    init(thread: CompanionThread, onSave: @escaping @MainActor @Sendable (String) async -> Bool) {
        self.thread = thread
        self.onSave = onSave
        _title = State(initialValue: thread.title)
    }

    private var trimmed: String {
        title.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A typed title the gateway would refuse. Blank is "no new title", not an invalid one.
    private var badTitle: Bool {
        !trimmed.isEmpty && !Wire.validThreadTitle(trimmed)
    }

    private var online: Bool {
        model.session == .live && model.liveStatus == .online
    }

    private var canSave: Bool {
        !busy && online && !trimmed.isEmpty && !badTitle
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Rename thread")
                    .font(Typography.sheetTitle)
                    .foregroundStyle(palette.heading)

                TextField("New thread", text: $title)
                    .textInputAutocapitalization(.sentences)
                    .focused($titleFocused)
                    .submitLabel(.done)
                    .onSubmit { if canSave { save() } }
                    .onChange(of: title) { _, value in
                        if value.count > Wire.Limit.threadTitleChars {
                            title = String(value.prefix(Wire.Limit.threadTitleChars))
                        }
                    }
                    .font(.body)
                    .padding(.trailing, 32)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(palette.muted)
                    )
                    .overlay(alignment: .trailing) {
                        if !title.isEmpty {
                            Button { title = ""; titleFocused = true } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(palette.secondaryInk).frame(width: 44, height: 44)
                            }
                            .accessibilityLabel("Clear title")
                        }
                    }
                    .accessibilityLabel("Thread title")

                if let note {
                    Text(note)
                        .font(.caption)
                        .foregroundStyle(palette.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                } else if badTitle {
                    Text(ThreadsCopy.badTitle)
                        .font(.caption)
                        .foregroundStyle(palette.destructive)
                        .fixedSize(horizontal: false, vertical: true)
                } else if !online {
                    Text("Reconnect to rename this thread.")
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                }

                HStack(spacing: 10) {
                    Button("Cancel") { dismiss() }
                        .font(.body.weight(.medium))
                        .foregroundStyle(palette.secondaryInk)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(Capsule().fill(palette.muted))
                        .buttonStyle(.plain)

                    Button {
                        save()
                    } label: {
                        Text(busy ? "Saving…" : "Save title")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(palette.accentInk)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(Capsule().fill(palette.accent))
                            .opacity(canSave ? 1 : 0.5)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSave)
                }
            }
            .padding(20)
        }
        .background(palette.background)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.background)
        .onAppear { titleFocused = true }
    }

    private func save() {
        guard canSave else { return }
        busy = true
        note = nil
        Task {
            let saved = await onSave(trimmed)
            busy = false
            if saved {
                dismiss()
            } else {
                // The center already stated the receipt for the owner; keep it in this sheet too
                // so the form does not close on a refusal.
                note = ThreadsCopy.renameFailed
                model.threadCenter.dismissNotice()
            }
        }
    }
}

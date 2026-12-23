import SwiftUI
import PedellusCore

/// The thread list: a prominent pinned Main card, owner side threads with swipe-to-archive and
/// swipe-to-rename, queued creates this pairing still owes, archived threads behind one disclosure,
/// and a search over this device's cached titles and messages plus the gateway's debounced title
/// search.
///
/// Everything that changes a thread goes through `ThreadsCenter`, which owns the receipts; this
/// view only decides what the owner sees and how quickly they can act.
@MainActor
struct ThreadsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @FocusState private var searchFocused: Bool
    @State private var renamingThread: CompanionThread?
    @State private var lastArchived: CompanionThread?
    @State private var showArchived = false

    private var center: ThreadsCenter { model.threadCenter }
    private var isLive: Bool { model.session == .live }
    private var isOnline: Bool { isLive && model.liveStatus == .online }

    private var query: String {
        center.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var mainThread: CompanionThread? {
        ThreadPresentation.openThreads(model.threads).first(where: \.isMain)
    }

    private var openSideThreads: [CompanionThread] {
        ThreadPresentation.openThreads(model.threads).filter { !$0.isMain }
    }

    private var archivedThreads: [CompanionThread] {
        ThreadPresentation.archivedThreads(model.threads)
    }

    private var atOpenLimit: Bool {
        openSideThreads.count >= Wire.Limit.maxOpenThreads
    }

    private var canCreateThread: Bool {
        isLive && !atOpenLimit && !center.isCreating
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

        VStack(alignment: .leading, spacing: 10) {
            header
                .padding(.horizontal, Layout.gutter)
            searchField($center.searchQuery)
                .padding(.horizontal, Layout.gutter)

            if let archived = lastArchived {
                undoArchiveRow(archived)
                    .padding(.horizontal, Layout.gutter)
            }

            if let notice = center.notice {
                noticeRow(notice)
                    .padding(.horizontal, Layout.gutter)
            }

            List {
                if query.isEmpty {
                    browseSection
                } else {
                    searchSection
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
        }
        .padding(.top, 16)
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
    }

    // MARK: Header and search

    private var header: some View {
        HStack(spacing: 10) {
            Text("Threads")
                .font(Typography.sheetTitle)
                .foregroundStyle(palette.heading)

            Spacer(minLength: 8)

            Button {
                lastArchived = nil
                Task {
                    let receipt = await center.createThread(model)
                    // Only an acknowledgement closes the list: then the new thread opens behind it
                    // once its durable row arrives. A saved-and-waiting or refused create keeps the
                    // list up, where its own row and the receipt say what happened.
                    if receipt == .created { dismiss() }
                }
            } label: {
                HStack(spacing: 5) {
                    if center.isCreating {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(palette.accentInk)
                    } else {
                        Image(systemName: "plus")
                            .font(.subheadline.weight(.bold))
                    }
                    Text("New")
                        .font(.subheadline.weight(.semibold))
                }
                .foregroundStyle(palette.accentInk)
                .padding(.horizontal, 14)
                .frame(minHeight: 36)
                .background(Capsule(style: .continuous).fill(palette.accent))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(QuietPressStyle())
            .disabled(!canCreateThread)
            .opacity(canCreateThread || center.isCreating ? 1 : 0.45)
            .accessibilityLabel("New thread")
            .accessibilityHint(atOpenLimit ? ThreadsCopy.threadLimit : "Starts an empty side thread")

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
        .frame(minHeight: 46)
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
        if let main = mainThread {
            mainRow(main)
                .listRowInsets(EdgeInsets(top: 6, leading: Layout.gutter, bottom: 10, trailing: Layout.gutter))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }

        if isLive && atOpenLimit {
            Text(ThreadsCopy.threadLimit)
                .font(.caption)
                .foregroundStyle(palette.amber)
                .listRowInsets(EdgeInsets(top: 0, leading: Layout.gutter, bottom: 6, trailing: Layout.gutter))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }

        if !center.creates.isEmpty || !openSideThreads.isEmpty {
            HStack {
                Text("SIDE THREADS")
                    .font(Typography.eyebrow)
                    .foregroundStyle(palette.secondaryInk)
                Text("· \(openSideThreads.count)")
                    .font(Typography.eyebrow)
                    .foregroundStyle(palette.secondaryInk)
                Spacer()
                if isLive {
                    Text("Swipe left to archive")
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk.opacity(0.8))
                }
            }
            .listRowInsets(EdgeInsets(top: 6, leading: Layout.gutter, bottom: 4, trailing: Layout.gutter))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
        }

        ForEach(center.creates) { create in
            QueuedThreadCreateRow(
                create: create,
                isDiscardable: !create.attempted || create.failed
            ) {
                center.discardCreate(create.key, model: model)
            }
            .listRowInsets(EdgeInsets(top: 6, leading: Layout.gutter, bottom: 6, trailing: Layout.gutter))
            .listRowBackground(Color.clear)
            .listRowSeparatorTint(palette.border.opacity(0.6))
        }

        ForEach(openSideThreads) { thread in
            sideRow(thread)
        }

        if openSideThreads.isEmpty && center.creates.isEmpty && isLive {
            Text("No side threads yet. Tap New to branch off a topic.")
                .font(.footnote)
                .foregroundStyle(palette.secondaryInk)
                .listRowInsets(EdgeInsets(top: 10, leading: Layout.gutter, bottom: 10, trailing: Layout.gutter))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }

        if !archivedThreads.isEmpty {
            archivedHeader
                .listRowInsets(EdgeInsets(top: 10, leading: Layout.gutter, bottom: 4, trailing: Layout.gutter))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)

            if showArchived {
                ForEach(archivedThreads) { thread in
                    sideRow(thread)
                }
            }
        }

        if !isLive {
            Text(ThreadsCopy.needsConnection)
                .font(.caption)
                .foregroundStyle(palette.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)
                .listRowInsets(EdgeInsets(top: 14, leading: Layout.gutter, bottom: 12, trailing: Layout.gutter))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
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
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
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
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
        } else {
            ForEach(center.searchHits) { hit in
                searchRow(hit)
            }
        }

        if !center.remoteSearchPending, isOnline {
            Text("Searches this iPhone’s messages and the gateway’s thread titles.")
                .font(.caption2)
                .foregroundStyle(palette.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)
                .listRowInsets(EdgeInsets(top: 12, leading: Layout.gutter, bottom: 12, trailing: Layout.gutter))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
    }

    @ViewBuilder
    private func searchRow(_ hit: ThreadSearchHit) -> some View {
        if let thread = model.threads.first(where: { $0.id == hit.threadID }) {
            if thread.isMain {
                mainRow(thread, snippet: hit.snippet)
                    .listRowInsets(EdgeInsets(top: 6, leading: Layout.gutter, bottom: 8, trailing: Layout.gutter))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            } else {
                sideRow(thread, snippet: hit.snippet)
            }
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
            .padding(.vertical, 8)
            .frame(minHeight: 44, alignment: .leading)
            .listRowInsets(EdgeInsets(top: 2, leading: Layout.gutter, bottom: 2, trailing: Layout.gutter))
            .listRowBackground(Color.clear)
            .listRowSeparatorTint(palette.border.opacity(0.6))
            .accessibilityElement(children: .combine)
        }
    }

    // MARK: Rows

    private func mainRow(_ thread: CompanionThread, snippet: String? = nil) -> some View {
        let selected = thread.id == model.selectedThreadID
        let signal = ThreadPresentation.signal(model.statuses[thread.id])
        return Button {
            select(thread)
        } label: {
            MainThreadCard(
                thread: thread,
                status: model.statuses[thread.id],
                snippet: snippet,
                isSelected: selected
            )
        }
        .buttonStyle(QuietPressStyle())
        .accessibilityLabel(
            ThreadPresentation.accessibilityLabel(thread, signal: signal, snippet: snippet)
        )
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
    }

    private func sideRow(_ thread: CompanionThread, snippet: String? = nil) -> some View {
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

            actions(thread)
        }
        .background {
            if selected {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(palette.muted)
            }
        }
        .listRowInsets(EdgeInsets(top: 2, leading: Layout.gutter, bottom: 2, trailing: Layout.gutter))
        .listRowBackground(Color.clear)
        .listRowSeparatorTint(palette.border.opacity(0.6))
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            if isLive {
                if thread.isArchived {
                    Button {
                        restore(thread)
                    } label: {
                        Label("Restore", systemImage: "arrow.uturn.backward")
                    }
                    .tint(palette.accent)
                } else {
                    Button {
                        archive(thread)
                    } label: {
                        Label("Archive", systemImage: "archivebox")
                    }
                    .tint(palette.amber)
                }
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if isLive {
                Button {
                    renamingThread = thread
                } label: {
                    Label("Rename", systemImage: "pencil")
                }
                .tint(palette.accent)
            }
        }
        .contextMenu {
            if isLive {
                Button {
                    renamingThread = thread
                } label: {
                    Label("Rename thread", systemImage: "pencil")
                }
                if thread.isArchived {
                    Button {
                        restore(thread)
                    } label: {
                        Label("Restore thread", systemImage: "arrow.uturn.backward")
                    }
                } else {
                    Button {
                        archive(thread)
                    } label: {
                        Label("Archive thread", systemImage: "archivebox")
                    }
                }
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
                    restore(thread)
                } label: {
                    Label("Restore thread", systemImage: "arrow.uturn.backward")
                }
            } else {
                Button {
                    archive(thread)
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

    private func archive(_ thread: CompanionThread) {
        lastArchived = nil
        Task {
            let ok = await center.setArchived(true, thread: thread, model: model)
            guard ok else { return }
            lastArchived = thread
            if model.selectedThreadID == thread.id,
               let main = model.threads.first(where: \.isMain) {
                model.selectThread(main.id)
            }
        }
    }

    private func restore(_ thread: CompanionThread) {
        if lastArchived?.id == thread.id { lastArchived = nil }
        Task { await center.setArchived(false, thread: thread, model: model) }
    }

    private func undoArchiveRow(_ thread: CompanionThread) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "archivebox")
                .font(.footnote)
                .foregroundStyle(palette.secondaryInk)
                .accessibilityHidden(true)

            Text("Archived “\(ThreadPresentation.title(thread))”")
                .font(.footnote)
                .foregroundStyle(palette.ink)
                .lineLimit(1)

            Spacer(minLength: 8)

            Button("Undo") {
                restore(thread)
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(palette.accent)
            .frame(minHeight: 36)
            .buttonStyle(.plain)

            Button {
                lastArchived = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.secondaryInk)
                    .frame(width: 32, height: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss archive notice")
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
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
struct ThreadRenameSheet: View {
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

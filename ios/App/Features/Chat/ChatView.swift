import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showThreads = false
    @State private var showSettings = false
    @State private var renamingThread: CompanionThread?
    @State private var isPinned = true
    @State private var showJumpToLatest = false
    @State private var historyLimits: [String: Int] = [:]
    @State private var userScrolling = false
    @State private var highlighted: String?
    @FocusState private var composing: Bool

    @State private var readingPositions: [String: String] = [:]
    @State private var restoringThread: String?

    private let bottomID = "timeline-bottom"

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 0) {
            ChatHeader(
                title: model.selectedThread.isMain ? model.agentName : model.selectedThread.title,
                subtitle: model.selectedThread.isMain
                    ? model.chatSubtitle
                    : "\(model.agentName) · \(model.chatSubtitle)",
                avatarState: model.avatarState,
                showsDemoBadge: model.session == .demo,
                onThreads: { showThreads = true },
                onNewThread: startNewThread,
                onRenameCurrent: { renamingThread = model.selectedThread },
                onToggleArchiveCurrent: toggleArchiveCurrent,
                onSettings: { showSettings = true }
            )

            timeline
        }
        .background(palette.background)
        .threadLiveHooks()
        .onChange(of: showThreads || showSettings || model.showCommands || model.call != nil) {
            if isPinned { markVisible() }
        }
        .onChange(of: model.threadCenter.notice) {
            if !showThreads, let notice = model.threadCenter.notice {
                model.liveNotice = notice.text
                model.threadCenter.dismissNotice()
            }
        }
        .onChange(of: model.controlContext, initial: true) { model.syncControls() }
        .onChange(of: model.call?.callThread) { model.selectCallThread() }
        .onChange(of: model.threads.map(\.id)) { model.selectCallThread() }
        .sheet(isPresented: $model.showCommands, onDismiss: {
            model.controls.cancelConfirmation()
            model.controls.showingModels = false
        }) {
            OwnerCommandSheet(controls: model.controls) { fill in
                model.updateDraft(fill, for: model.selectedThreadID)
            }
        }
        .fullScreenCover(isPresented: Binding(get: { model.call?.isActive == true },
                                              set: { if !$0 { model.closeCall() } })) {
            if let call = model.call {
                CallView(coordinator: call, agentName: model.agentName, onClose: model.closeCall) {
                    AvatarView(state: call.phase == .preparing ? .thinking : model.avatarState)
                }
                .interactiveDismissDisabled()
            }
        }
        .sheet(isPresented: $showThreads) {
            ThreadsSheet()
        }
        .sheet(isPresented: $showSettings) {
            SettingsSheet()
        }
        .sheet(item: $renamingThread) { thread in
            ThreadRenameSheet(thread: thread) { title in
                await model.threadCenter.rename(thread, to: title, model: model)
            }
        }
    }

    private var timeline: some View {
        VStack(spacing: 0) {
            ScrollViewReader { reader in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        let thread = model.selectedThreadID
                        let items = model.selectedThread.items
                        let limit = historyLimits[thread] ?? 24
                        let target = model.jumpMessage ?? readingPositions[thread]
                        let offset = target.flatMap { id in items.firstIndex { $0.id == id } } ?? items.count
                        let count = max(limit, items.count - offset)
                        if count < items.count {
                            Button("Show earlier messages") {
                                let anchor = items[items.count - count].id
                                historyLimits[thread] = count + 24
                                isPinned = false
                                Task { @MainActor in
                                    await Task.yield()
                                    if model.selectedThreadID == thread { reader.scrollTo(anchor, anchor: .top) }
                                }
                            }
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .tint(palette.accent)
                        }
                        if count >= items.count {
                            if let origin = model.selectedThread.origin {
                                ThreadOriginCard(origin: origin) { thread, message in
                                    model.selectThread(thread)
                                    model.jumpMessage = message
                                }
                            }
                            if showWelcome {
                                emptyConversation
                            }
                        }
                        let days = ChatFormatting.dayStarts(in: items.suffix(count))
                        let forks = ThreadPresentation.forks(of: thread, in: model.threads)
                        ForEach(items.suffix(count)) { item in
                            VStack(alignment: .leading, spacing: 0) {
                                if let date = days[item.id] {
                                    Text(ChatFormatting.day(date))
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(palette.secondaryInk)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 10)
                                        .accessibilityAddTraits(.isHeader)
                                }
                                ConversationRow(item: item)
                                if let children = forks[item.id] {
                                    ThreadForkChips(forks: children, onOpen: model.selectThread)
                                }
                            }
                                .id(item.id)
                                .background(RoundedRectangle(cornerRadius: 16)
                                    .fill(highlighted == item.id ? palette.accent.opacity(0.12) : Color.clear))
                                .frame(maxWidth: Layout.conversationMaxWidth, alignment: .leading)
                                .frame(maxWidth: .infinity, alignment: .center)
                        }

                        if model.session == .live {
                            LiveTail(thread: model.selectedThreadID)
                        }
                        Color.clear
                            .frame(height: 20)
                            .id(bottomID)
                            .onScrollVisibilityChange(threshold: 0.1) { visible in
                                guard restoringThread == nil, model.jumpMessage == nil else { return }
                                guard visible || userScrolling else { return }
                                if visible { readingPositions[model.selectedThreadID] = nil }
                                isPinned = visible
                                showJumpToLatest = !visible
                                if visible { markVisible() }
                            }
                    }
                    .scrollTargetLayout()
                    .padding(.horizontal, Layout.gutter)
                    .padding(.top, 8)

                }
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(showWelcome ? .center : .bottom, for: .alignment)
                // Let SwiftUI keep the bottom fixed during keyboard and preview resizing.
                .defaultScrollAnchor(isPinned && !userScrolling ? .bottom : nil, for: .sizeChanges)
                .id(model.selectedThreadID)
                .onScrollPhaseChange { _, phase in
                    userScrolling = phase == .interacting || phase == .decelerating || phase == .tracking
                }
                .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.1) { ids in
                    guard userScrolling, restoringThread == nil, !ids.contains(bottomID), !ids.isEmpty else { return }
                    let visible = Set(ids)
                    if let first = model.selectedThread.items.first(where: { visible.contains($0.id) }) {
                        readingPositions[model.selectedThreadID] = first.id
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: TimelineKey(
                    threadID: model.selectedThreadID,
                    itemCount: model.selectedThread.items.count,
                    latest: model.selectedThread.items.last
                )) { previous, current in
                    if previous.threadID != current.threadID {
                        let saved = model.jumpMessage ?? readingPositions[current.threadID]
                        let anchor = saved.flatMap { id in
                            model.selectedThread.items.contains { $0.id == id } ? id : nil
                        }
                        restoringThread = current.threadID
                        isPinned = anchor == nil
                        showJumpToLatest = !isPinned
                        Task { @MainActor in
                            await Task.yield()
                            guard model.selectedThreadID == current.threadID else { return }
                            if let anchor {
                                reader.scrollTo(anchor, anchor: model.jumpMessage == nil ? .top : .center)
                            } else {
                                reader.scrollTo(bottomID, anchor: .bottom)
                            }
                            restoringThread = nil
                            if isPinned { markVisible() }
                        }
                    } else if model.gateway?.state != .replaying && (current.latest != previous.latest || current.itemCount > previous.itemCount) {
                        if isPinned {
                            reader.scrollTo(bottomID, anchor: .bottom)
                        } else {
                            showJumpToLatest = true
                        }
                    }
                }
                .task(id: showThreads ? nil : model.jumpMessage) {
                    guard !showThreads, let target = model.jumpMessage else { return }
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    if model.selectedThread.items.contains(where: { $0.id == target }) {
                        isPinned = false
                        showJumpToLatest = true
                        historyLimits[model.selectedThreadID] = model.selectedThread.items.count
                        highlighted = target
                        reader.scrollTo(target, anchor: .center)
                        try? await Task.sleep(for: .seconds(1.5))
                    }
                    if highlighted == target { highlighted = nil }
                    if !Task.isCancelled { model.jumpMessage = nil }
                }
                .onChange(of: model.gateway?.state) {
                    if model.gateway?.state == .open, isPinned {
                        reader.scrollTo(bottomID, anchor: .bottom)
                        markVisible()
                    }
                }
                .onChange(of: model.selectedThread.latestCursor) {
                    if isPinned { markVisible() }
                }

                .overlay(alignment: .bottom) {
                    if showJumpToLatest {
                        Button {
                            isPinned = true
                            showJumpToLatest = false
                            Haptics.light()
                            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                                reader.scrollTo(bottomID, anchor: .bottom)
                            }
                        } label: {
                            Label(model.selectedThread.isUnread ? "New messages" : "Latest", systemImage: "arrow.down")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(Capsule().fill(palette.card))
                                .overlay(Capsule().stroke(palette.border, lineWidth: 0.5))
                                .shadow(color: palette.shadow, radius: 10, x: 0, y: 4)
                                .frame(minHeight: 44)
                        }
                        .buttonStyle(QuietPressStyle())
                        .padding(.bottom, 12)
                        .accessibilityLabel(model.selectedThread.isUnread ? "Jump to new messages" : "Jump to latest messages")
                    }
                }
                .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height - $0.containerSize.height } action: { _, _ in
                    guard isPinned, !userScrolling, restoringThread == nil, model.jumpMessage == nil else { return }
                    reader.scrollTo(bottomID, anchor: .bottom)
                }
                VStack(spacing: 0) {
                    if !composing {
                        ThreadBubbles(
                            onThreads: { showThreads = true },
                            onNewThread: startNewThread,
                            onRename: { renamingThread = $0 }
                        )
                    }
                    if let notice = model.liveNotice, model.session == .live {
                        HStack {
                            Text(notice).font(.footnote)
                            Spacer()
                            Button { model.liveNotice = nil } label: {
                                Image(systemName: "xmark").frame(width: 44, height: 44)
                            }
                            .accessibilityLabel("Dismiss notice")
                        }
                        .padding(.leading, 12)
                        .padding(.trailing, 4)
                        .foregroundStyle(palette.ink)
                        .background(palette.card, in: RoundedRectangle(cornerRadius: 16))
                        .overlay(RoundedRectangle(cornerRadius: 16).stroke(palette.border))
                        .padding(.horizontal, Layout.gutter)
                        .padding(.vertical, 4)
                    }
                    if model.session == .live {
                        QueuedMediaStrip(composer: model.mediaComposer, thread: model.selectedThreadID)
                    }
                    if model.session == .live && (model.selectedThread.isArchived || !model.liveStatus.allowsConnection) {
                        Text(model.selectedThread.isArchived ? "Archived · Read only" : model.liveSubtitle)
                            .font(.callout).padding()
                    } else {
                        ComposerView(threadID: model.selectedThreadID, focused: $composing) {
                            guard model.sendDraft() else { return }
                            if model.session == .demo { Haptics.light() }
                            isPinned = true
                            showJumpToLatest = false
                            reader.scrollTo(bottomID, anchor: .bottom)
                        }
                        .disabled(model.sendingThreads.contains(model.selectedThreadID))
                    }
                }
            }
        }
    }

    private var showWelcome: Bool {
        let thread = model.selectedThread
        guard thread.items.isEmpty, thread.origin == nil, !thread.isArchived,
              model.logins[thread.id] == nil, model.previews[thread.id] == nil,
              model.activities[thread.id] == nil, model.gateway?.state != .replaying else { return false }
        return model.session == .demo || (model.liveStatus == .online && model.avatarState == .idle)
            || model.liveStatus == .offline || model.liveStatus == .connecting
    }

    private var emptyConversation: some View {
        let interrupted = model.liveStatus == .offline || model.liveStatus == .connecting
        return VStack(spacing: 8) {
            if interrupted {
                Label(model.connectionSubtitle, systemImage: "wifi.slash")
                    .font(.headline)
                Text("Messages will wait for a connection.")
                    .font(.callout)
                    .foregroundStyle(palette.secondaryInk)
                    .padding(12)
                    .background(palette.card, in: RoundedRectangle(cornerRadius: 16))
            } else {
                if !composing && model.selectedThread.draft.isEmpty && model.mediaComposer?.recording == nil &&
                    model.mediaComposer?.hasPicks(thread: model.selectedThreadID) != true {
                    Woodland()
                }
                Text("What’s on your mind?").font(Typography.sheetTitle)
                Text("Write a message whenever you’re ready.").font(.callout)
                    .foregroundStyle(palette.secondaryInk)
            }
        }
        .foregroundStyle(palette.heading)
        .multilineTextAlignment(.center)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity)
    }

    private func markVisible() {
        guard model.session == .live, model.gateway?.state != .replaying, !showSettings, !showThreads, !model.showCommands,
              model.call == nil, model.jumpMessage == nil else { return }
        model.markRead(thread: model.selectedThreadID)
    }

    private func startNewThread() {
        Task {
            let receipt = await model.threadCenter.createThread(model)
            if receipt == .queued {
                showThreads = true
            }
        }
    }

    private func toggleArchiveCurrent() {
        let thread = model.selectedThread
        guard !thread.isMain else { return }
        let archiving = !thread.isArchived
        Task {
            let ok = await model.threadCenter.setArchived(archiving, thread: thread, model: model)
            guard ok else { return }
            if archiving {
                if model.selectedThreadID == thread.id,
                   let main = model.threads.first(where: \.isMain) {
                    model.selectThread(main.id)
                }
                model.liveNotice = "Archived “\(ThreadPresentation.title(thread))”."
            } else {
                model.liveNotice = "Restored “\(ThreadPresentation.title(thread))”."
            }
        }
    }

}

private struct TimelineKey: Equatable {
    let threadID: String
    let itemCount: Int
    let latest: ConversationItem?
}

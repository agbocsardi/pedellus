import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    @State private var showThreads = false
    @State private var showSettings = false
    @State private var isPinned = true
    @State private var showJumpToLatest = false
    @State private var position = ScrollPosition(idType: String.self, edge: .bottom)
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
    }

    private var timeline: some View {
        Group {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let origin = model.selectedThread.origin {
                        ThreadOriginCard(origin: origin) { thread, message in
                            model.selectThread(thread)
                            model.jumpMessage = message
                        }
                    }
                    if model.session == .live && model.selectedThread.items.isEmpty &&
                        model.selectedThread.origin == nil && model.liveStatus == .online {
                        VStack(spacing: 6) {
                            Image(systemName: "bubble.left").font(.title2).foregroundStyle(palette.accent)
                            Text("Start a conversation").font(.headline)
                            Text("Write a message below to get started.").font(.callout)
                                .foregroundStyle(palette.secondaryInk)
                        }
                        .multilineTextAlignment(.center)
                        .padding(.vertical, 30)
                        .frame(maxWidth: .infinity)
                    }
                    if case .message(let first) = model.selectedThread.items.first {
                        Text(first.sentAt.formatted(date: .abbreviated, time: .omitted))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.secondaryInk)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    }
                    let forks = ThreadPresentation.forks(of: model.selectedThreadID, in: model.threads)
                    ForEach(model.selectedThread.items) { item in
                        VStack(alignment: .leading, spacing: 0) {
                            ConversationRow(item: item)
                            if let children = forks[item.id] {
                                ThreadForkChips(forks: children, onOpen: model.selectThread)
                            }
                        }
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
            .defaultScrollAnchor(.bottom)
            .scrollPosition($position)
            .id(model.selectedThreadID)
            .onScrollPhaseChange { _, phase in
                userScrolling = phase == .interacting || phase == .decelerating || phase == .tracking
            }
            .onScrollGeometryChange(for: CGFloat.self) { geometry in
                geometry.contentSize.height + geometry.contentInsets.bottom - geometry.containerSize.height
            } action: { _, _ in
                if isPinned && !userScrolling && restoringThread == nil && model.jumpMessage == nil && model.gateway?.state != .replaying {
                    position.scrollTo(id: bottomID, anchor: .bottom)
                }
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
                            position.scrollTo(id: anchor, anchor: model.jumpMessage == nil ? .top : .center)
                        } else {
                            position.scrollTo(id: bottomID, anchor: .bottom)
                        }
                        restoringThread = nil
                        if isPinned { markVisible() }
                    }
                } else if model.gateway?.state != .replaying && (current.latest != previous.latest || current.itemCount > previous.itemCount) {
                    if isPinned {
                        position.scrollTo(id: bottomID, anchor: .bottom)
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
                    highlighted = target
                    position.scrollTo(id: target, anchor: .center)
                    try? await Task.sleep(for: .seconds(1.5))
                }
                if highlighted == target { highlighted = nil }
                if !Task.isCancelled { model.jumpMessage = nil }
            }
            .onChange(of: model.gateway?.state) {
                if model.gateway?.state == .open, isPinned {
                    position.scrollTo(id: bottomID, anchor: .bottom)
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
                        position.scrollTo(id: bottomID, anchor: .bottom)
                    } label: {
                        Label("Latest", systemImage: "arrow.down")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(Capsule().fill(palette.card))
                            .overlay(Capsule().stroke(palette.border, lineWidth: 0.5))
                            .shadow(color: palette.shadow, radius: 10, x: 0, y: 4)
                            .frame(minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .padding(.bottom, 12)
                    .accessibilityLabel("Jump to latest messages")
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 0) {
                    if !composing { ThreadBubbles() }
                    if let notice = model.liveNotice, model.session == .live {
                        HStack {
                            Text(notice).font(.footnote)
                            Spacer()
                            Button { model.liveNotice = nil } label: {
                                Image(systemName: "xmark").frame(width: 44, height: 44)
                            }
                            .accessibilityLabel("Dismiss notice")
                        }
                        .padding(.horizontal)
                        .background(palette.card)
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
                            position.scrollTo(id: bottomID, anchor: .bottom)
                        }
                        .disabled(model.sendingThreads.contains(model.selectedThreadID))
                    }
                }
            }
        }
    }

    private func markVisible() {
        guard model.session == .live, model.gateway?.state != .replaying, !showSettings, !showThreads, !model.showCommands,
              model.call == nil, model.jumpMessage == nil else { return }
        model.markRead(thread: model.selectedThreadID)
    }

}

private struct TimelineKey: Equatable {
    let threadID: String
    let itemCount: Int
    let latest: ConversationItem?
}

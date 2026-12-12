import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    @State private var showThreads = false
    @State private var showSettings = false
    @State private var isPinned = true
    @State private var showJumpToLatest = false
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var userScrolling = false

    @State private var readingPositions: [String: String] = [:]
    @State private var restoringThread: String?

    private let bottomID = "timeline-bottom"

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 0) {
            ChatHeader(
                title: model.selectedThread.isMain ? model.agentName : model.selectedThread.title,
                subtitle: model.selectedThread.isMain
                    ? model.connectionSubtitle
                    : "\(model.agentName) · \(model.connectionSubtitle)",
                avatarState: model.avatarState,
                showsDemoBadge: model.session == .demo,
                onThreads: { showThreads = true },
                onSettings: { showSettings = true }
            )

            timeline
        }
        .background(palette.background)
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
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if case .message(let first) = model.selectedThread.items.first {
                        Text(first.sentAt.formatted(date: .abbreviated, time: .omitted))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.secondaryInk)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    }
                    ForEach(model.selectedThread.items) { item in
                        ConversationRow(item: item)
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
                            guard restoringThread == nil else { return }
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
            .onScrollPhaseChange { _, phase in
                userScrolling = phase == .interacting || phase == .decelerating || phase == .tracking
            }
            .onScrollGeometryChange(for: CGFloat.self) { geometry in
                geometry.contentSize.height + geometry.contentInsets.bottom - geometry.containerSize.height
            } action: { _, _ in
                if isPinned && !userScrolling && restoringThread == nil {
                    position.scrollTo(edge: .bottom)
                }
            }
            .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.1) { ids in
                guard restoringThread == nil, !ids.contains(bottomID), !ids.isEmpty else { return }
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
                    let saved = readingPositions[current.threadID]
                    let anchor = saved.flatMap { id in
                        model.selectedThread.items.contains { $0.id == id } ? id : nil
                    }
                    restoringThread = current.threadID
                    isPinned = anchor == nil
                    showJumpToLatest = !isPinned
                    Task { @MainActor in
                        await Task.yield()
                        guard model.selectedThreadID == current.threadID else { return }
                        proxy.scrollTo(anchor ?? bottomID, anchor: anchor == nil ? .bottom : .top)
                        restoringThread = nil
                        if isPinned { markVisible() }
                    }
                } else if current.latest != previous.latest || current.itemCount > previous.itemCount {
                    if isPinned {
                        position.scrollTo(edge: .bottom)
                    } else {
                        showJumpToLatest = true
                    }
                }
            }
            .onChange(of: model.previews[model.selectedThreadID]?.text) {
                if isPinned { position.scrollTo(edge: .bottom) }
            }
            .onChange(of: model.selectedThread.latestCursor) {
                if isPinned { markVisible() }
            }
            .onAppear {
                position.scrollTo(edge: .bottom)
            }
            .overlay(alignment: .bottom) {
                if showJumpToLatest {
                    Button {
                        isPinned = true
                        showJumpToLatest = false
                        position.scrollTo(edge: .bottom)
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
                        ComposerView(threadID: model.selectedThreadID) {
                            guard model.sendDraft() else { return }
                            if model.session == .demo { Haptics.light() }
                            isPinned = true
                            showJumpToLatest = false
                            position.scrollTo(edge: .bottom)
                        }
                        .disabled(model.sendingThreads.contains(model.selectedThreadID))
                    }
                }
            }
        }
    }

    private func markVisible() {
        guard model.session == .live else { return }
        model.markRead(thread: model.selectedThreadID)
    }

}

private struct TimelineKey: Equatable {
    let threadID: String
    let itemCount: Int
    let latest: ConversationItem?
}

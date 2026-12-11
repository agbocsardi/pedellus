import SwiftUI

struct ChatView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    @State private var showThreads = false
    @State private var showSettings = false
    @State private var isPinned = true
    @State private var showJumpToLatest = false

    private let bottomID = "timeline-bottom"

    var body: some View {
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

                    Color.clear
                        .frame(height: 20)
                        .id(bottomID)
                }
                .padding(.horizontal, Layout.gutter)
                .padding(.top, 8)

            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentSize.height + geometry.contentInsets.bottom - (geometry.contentOffset.y + geometry.containerSize.height) <= 4
            } action: { _, atBottom in
                isPinned = atBottom
                showJumpToLatest = !atBottom
            }
            .onChange(of: TimelineKey(
                threadID: model.selectedThreadID,
                itemCount: model.selectedThread.items.count,
                latest: model.selectedThread.items.last
            )) { previous, current in
                if previous.threadID != current.threadID {
                    isPinned = true
                    showJumpToLatest = false
                    Task { @MainActor in
                        await Task.yield()
                        proxy.scrollTo(bottomID, anchor: .bottom)
                    }
                } else if current.latest != previous.latest || current.itemCount > previous.itemCount {
                    if isPinned {
                        scrollToBottom(proxy)
                    } else {
                        showJumpToLatest = true
                    }
                }
            }
            .onAppear {
                proxy.scrollTo(bottomID, anchor: .bottom)
            }
            .overlay(alignment: .bottom) {
                if showJumpToLatest {
                    Button {
                        isPinned = true
                        showJumpToLatest = false
                        scrollToBottom(proxy)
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
                ComposerView(threadID: model.selectedThreadID) {
                    guard model.sendDraft() else { return }
                    Haptics.light()
                    isPinned = true
                    showJumpToLatest = false
                    scrollToBottom(proxy)
                }
            }
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        proxy.scrollTo(bottomID, anchor: .bottom)
    }
}

private struct TimelineKey: Equatable {
    let threadID: String
    let itemCount: Int
    let latest: ConversationItem?
}

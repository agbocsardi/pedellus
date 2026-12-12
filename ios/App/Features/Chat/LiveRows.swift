import SwiftUI
import PedellusCore

private func instant(_ value: String) -> Date? {
    (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
        ?? (try? Date.ISO8601FormatStyle().parse(value))
}

struct LiveQuestionRow: View {
    @Environment(AppModel.self) private var model
    let event: QuestionEvent

    private var question: ConversationQuestion {
        let state: ConversationQuestionState = switch event.state {
        case .open: .open
        case .answered: .answered(optionID: event.answer?.rawValue)
        case .expired: .expired
        case .cancelled: .cancelled
        case .unknown: .unknown
        }
        return ConversationQuestion(
            id: event.id, prompt: event.prompt,
            options: event.options.map {
                ConversationQuestionOption(id: $0.id.rawValue, label: $0.label, description: $0.description)
            },
            expiresAt: instant(event.expiresAt), state: state
        )
    }

    var body: some View {
        ConversationQuestionCard(question: question, isWritable: model.canControlThread) { raw in
            guard let option = QuestionOptionId(rawValue: raw), model.selectedThreadID == event.thread,
                  model.canControlThread else { return .refused }
            switch await model.requestLive(.answer(id: UUID().uuidString, thread: event.thread,
                                                   question: event.id, option: option)) {
            case .ok: return .accepted
            case .failed, .notSent: return .refused
            case .unknown: return .unknown
            }
        }
        .padding(.vertical, 8)
    }
}

struct ToolSteps: View {
    let steps: [ActivityStep]
    let omitted: Int?
    var live = false

    var body: some View {
        let activity = ConversationActivity(steps: steps.compactMap { step in
            guard let start = instant(step.startedAt) else { return nil }
            let state: ConversationActivityStep.State = switch step.state {
            case .running: .running
            case .done: .done
            case .failed: .failed
            }
            return ConversationActivityStep(id: step.id, tool: step.tool, state: state,
                                            startedAt: start, endedAt: step.endedAt.flatMap(instant))
        }, omitted: omitted, isLive: live)
        if activity.totalCount > 0 {
            ConversationActivityDisclosure(activity: activity)
        }
    }
}

struct LiveTail: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    let thread: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let activity = model.activities[thread] {
                ToolSteps(steps: activity.steps, omitted: activity.omitted, live: true)
                    .id(activity.key)
            }
            if let preview = model.previews[thread] {
                MarkdownView(text: SpeechTags.strip(from: preview.text))
                    .id(preview.key)
            }
            if let login = model.logins[thread], login.isOpenable,
               let url = URL(string: login.url), let expiry = instant(login.expiresAt) {
                ConversationLoginCard(offer: .init(server: login.server, url: url, expiresAt: expiry)) {
                    openURL($0)
                }
                .id(expiry)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension AppModel {
    var canControlThread: Bool {
        session == .live && liveStatus == .online && !selectedThread.isArchived
    }
}

struct MessageActions: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    let thread: String
    let message: CompanionMessage
    @State private var reacting = false
    @State private var copyReceipt: UUID?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 6) {
            if message.role == .owner { Spacer(minLength: 0) }
            if !message.text.isEmpty {
                Button {
                    UIPasteboard.general.string = message.text
                    copyReceipt = UUID()
                    AccessibilityNotification.Announcement("Message copied").post()
                    Haptics.light()
                } label: {
                    Image(systemName: copyReceipt == nil ? "doc.on.doc" : "checkmark.circle.fill")
                        .foregroundStyle(copyReceipt == nil ? palette.secondaryInk : palette.accent)
                        .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: copyReceipt != nil)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Copy message")
                .accessibilityValue(copyReceipt == nil ? "" : "Copied")
                .task(id: copyReceipt) {
                    guard copyReceipt != nil else { return }
                    do { try await Task.sleep(for: .seconds(1.6)) } catch { return }
                    copyReceipt = nil
                }
            }
            if model.session == .live && !model.selectedThread.isArchived {
                ThreadForkButton(thread: model.selectedThread, message: message)
            }
            if model.canControlThread {
                ConversationReactions(current: message.reaction.flatMap(ConversationReaction.init(rawValue:)),
                                      canWrite: true) { reaction in
                    guard !reacting, model.selectedThreadID == thread else { return }
                    reacting = true
                    Task {
                        defer { reacting = false }
                        let outcome = await model.requestLive(.react(id: UUID().uuidString, thread: thread,
                                                                     message: message.id, emoji: reaction?.rawValue))
                        guard model.selectedThreadID == thread else { return }
                        switch outcome {
                        case .ok: break
                        case .failed, .notSent: model.liveNotice = "Couldn’t update your reaction."
                        case .unknown: model.liveNotice = "Reaction unconfirmed. Check the message before retrying."
                        }
                    }
                }
                .disabled(reacting)
            } else if let emoji = message.reaction {
                Text(emoji).accessibilityLabel("Your reaction, " + emoji)
            }
            if message.role == .assistant {
                Text(message.sentAt, style: .time).font(.caption)
                Spacer(minLength: 0)
            }
        }
        .font(.footnote)
        .foregroundStyle(palette.secondaryInk)
        .buttonStyle(.plain)
    }
}

struct ThreadTasks: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let thread: String

    var body: some View {
        NavigationStack {
            ConversationTasksSheet(
                threadID: thread, archived: model.selectedThread.isArchived,
                online: model.liveStatus == .online,
                contentVersion: model.gateway?.threadVersions[thread] ?? 0,
                load: load, cancel: cancel
            )
            .navigationTitle("Tasks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                Button("Done") { dismiss() }
            }
        }
    }

    private func load() async -> ConversationTasksLoad {
        guard model.liveStatus == .online, model.selectedThreadID == thread else { return .noReply }
        switch await model.requestLive(.tasks(id: UUID().uuidString, thread: thread)) {
        case .ok(.tasks(let list)):
            var rows = [ConversationTask]()
            for task in list {
                guard let created = instant(task.createdAt) else { return .unreadable }
                let state: ConversationTask.State = switch task.state {
                case .running: .running
                case .queued: .queued
                case .scheduled: .scheduled
                case .done: .done
                case .failed: .failed
                case .cancelled: .cancelled
                }
                rows.append(.init(id: task.id, kind: task.kind == .worker ? .worker : .cron,
                                  title: task.title, state: state, createdAt: created,
                                  nextAt: task.nextAt.flatMap(instant), lastAt: task.lastAt.flatMap(instant),
                                  detail: task.detail))
            }
            return .tasks(rows)
        case .failed(.unsupported): return .unsupported
        case .unknown, .notSent: return .noReply
        default: return .unreadable
        }
    }

    private func cancel(_ task: String) async -> ConversationTaskCancelReceipt {
        guard model.canControlThread, model.selectedThreadID == thread else { return .noReply }
        switch await model.requestLive(.taskCancel(id: UUID().uuidString, thread: thread, task: task)) {
        case .ok(.taskCancel(.cancelled)): return .cancelled
        case .ok(.taskCancel(.finished)): return .finished
        case .ok(.taskCancel(.unknown)), .unknown: return .unknown
        case .failed(.unsupported): return .unsupported
        case .failed: return .failed
        case .notSent: return .noReply
        case .ok: return .unrecognized
        }
    }
}

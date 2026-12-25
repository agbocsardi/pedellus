import SwiftUI

struct ConversationRow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    let item: ConversationItem

    var body: some View {
        switch item {
        case .message(let message):
            VStack(alignment: message.role == .owner ? .trailing : .leading, spacing: 4) {
                if let info = message.durable, !info.steps.isEmpty || info.omittedSteps != nil {
                    ToolSteps(steps: info.steps, omitted: info.omittedSteps)
                }
                if message.role == .owner {
                    OwnerMessageRow(message: message)
                } else if !message.text.isEmpty {
                    AssistantMessageRow(message: message)
                }
                if !message.files.isEmpty {
                    if let media = model.mediaComposer {
                        MediaMessageAttachments(services: media.services, attachments: message.files)
                    } else {
                        ForEach(message.files, id: \.id) { file in
                            Label(file.name, systemImage: "paperclip").font(.footnote)
                        }
                    }
                }
                if message.delivery == .failed, let reason = message.failureReason {
                    let explanation = switch reason {
                    case .quota: "Model quota exhausted."
                    case .auth: "The model provider needs sign-in."
                    case .rateLimit: "The model provider is busy. Try again later."
                    case .model: "The model couldn’t complete the request."
                    }
                    Text(explanation)
                        .font(.footnote)
                        .foregroundStyle(palette.destructive)
                        .padding(.trailing, 4)
                }
                // A failed send takes its own Retry (and Discard when never admitted) line under the failure note.
                if message.role == .owner, SendRecovery.applies(to: message) {
                    SendRecovery(message: message)
                }
                if let info = message.durable {
                    if info.complete {
                        MessageActions(thread: model.selectedThreadID, message: message)
                    } else {
                        Text("Received \(info.receivedParts) of \(info.partCount) parts")
                            .font(.footnote).foregroundStyle(palette.secondaryInk)
                    }
                }
            }
        case .liveQuestion(let event):
            LiveQuestionRow(event: event)
        case .notice(let notice):
            NoticeRow(notice: notice)
        case .divider(let divider):
            ContextDividerRow(divider: divider)
        case .question(let question):
            OwnerQuestionCard(question: question)
        }
    }
}

private struct AssistantMessageRow: View {
    let message: CompanionMessage
    @Environment(\.palette) private var palette

    var body: some View {
        MarkdownView(text: message.text)
            .foregroundStyle(palette.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 6)
    }
}

private struct OwnerMessageRow: View {
    let message: CompanionMessage
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .bottom, spacing: 0) {
            Spacer(minLength: 48)

            VStack(alignment: .trailing, spacing: 6) {
                if !message.text.isEmpty {
                    Text(message.text)
                        .font(Typography.prose)
                        .lineSpacing(3)
                        .foregroundStyle(palette.bubbleInk)
                        .textSelection(.enabled)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(
                            UnevenRoundedRectangle(
                                topLeadingRadius: 20,
                                bottomLeadingRadius: 20,
                                bottomTrailingRadius: 6,
                                topTrailingRadius: 20,
                                style: .continuous
                            )
                            .fill(palette.bubble)
                        )
                }

                ForEach(message.attachments) { attachment in
                    AttachmentMetadataCard(attachment: attachment)
                }

                if let delivery = message.delivery {
                    DeliveryCaption(delivery: delivery, sentAt: message.sentAt)
                }
            }
            .frame(maxWidth: 460, alignment: .trailing)
        }
        .padding(.top, 18)
        .padding(.bottom, 10)
    }
}

private struct DeliveryCaption: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let delivery: Delivery
    let sentAt: Date

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 3) {
            Text(ChatFormatting.time(sentAt))
                .monospacedDigit()
            Text("·")
            Image(systemName: delivery.symbolName)
                .font(.caption2)
                .foregroundStyle(delivery == .answered ? palette.accent : (delivery.isFailure ? palette.destructive : palette.secondaryInk))
                .accessibilityHidden(true)
            Text(delivery.label)
                .contentTransition(.opacity)
        }
        .font(.caption2)
        .foregroundStyle(delivery.isFailure ? palette.destructive : palette.secondaryInk)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: delivery)
        .padding(.trailing, 4)
        .accessibilityElement(children: .combine)
    }
}

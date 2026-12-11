import SwiftUI

struct ConversationRow: View {
    let item: ConversationItem

    var body: some View {
        switch item {
        case .message(let message):
            if message.role == .owner {
                OwnerMessageRow(message: message)
            } else {
                AssistantMessageRow(message: message)
            }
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
            Text(delivery.label)
        }
        .font(.caption2)
        .foregroundStyle(delivery.isFailure ? palette.destructive : palette.secondaryInk)
        .padding(.trailing, 4)
        .accessibilityElement(children: .combine)
    }
}

import SwiftUI

enum ChatFormatting {
    static func dayStarts(in items: ArraySlice<ConversationItem>) -> [String: Date] {
        let calendar = Calendar.autoupdatingCurrent
        var result: [String: Date] = [:]
        var previous: Date?
        for case .message(let message) in items {
            let day = calendar.startOfDay(for: message.sentAt)
            if day != previous { result[message.id] = day }
            previous = day
        }
        return result
    }

    static func day(_ date: Date) -> String {
        let calendar = Calendar.autoupdatingCurrent
        if calendar.isDateInToday(date) { return String(localized: "Today") }
        if calendar.isDateInYesterday(date) { return String(localized: "Yesterday") }
        return date.formatted(date: .abbreviated, time: .omitted)
    }

    static func time(_ date: Date) -> String {
        date.formatted(date: .omitted, time: .shortened)
    }

    static func bytes(_ count: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(count), countStyle: .file)
    }
}

struct NoticeRow: View {
    let notice: ConversationNotice

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "info.circle")
                .font(.subheadline)
                .foregroundStyle(palette.secondaryInk)
                .accessibilityHidden(true)
            Text(notice.text)
                .font(.footnote)
                .foregroundStyle(palette.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: 620, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(palette.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
        )
        .frame(maxWidth: .infinity, alignment: .center)
        .padding(.vertical, 14)
        .accessibilityElement(children: .combine)
    }
}

struct ContextDividerRow: View {
    let divider: ContextDivider

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 10) {
            rule
            Text(divider.label)
                .font(.caption2.weight(divider.isQuiet ? .regular : .semibold))
                .foregroundStyle(palette.secondaryInk)
                .fixedSize()
                .padding(.horizontal, divider.isQuiet ? 0 : 10)
                .padding(.vertical, divider.isQuiet ? 0 : 4)
                .background {
                    if !divider.isQuiet {
                        Capsule().fill(palette.muted)
                    }
                }
            rule
        }
        .padding(.vertical, 22)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(divider.label)
    }

    private var rule: some View {
        Rectangle()
            .fill(palette.border)
            .frame(height: 1)
            .frame(maxWidth: .infinity)
    }
}

struct AttachmentMetadataCard: View {
    let attachment: AttachmentInfo

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: attachment.kind.symbolName)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(palette.accent)
                .frame(width: 32, height: 32)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(palette.muted)
                )

            VStack(alignment: .leading, spacing: 2) {
                Text(attachment.name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                Text("\(attachment.kind.label) · \(ChatFormatting.bytes(attachment.byteSize))")
                    .font(.caption2)
                    .foregroundStyle(palette.secondaryInk)
                if let note = attachment.note {
                    Text(note)
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(palette.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
        )
        .accessibilityElement(children: .combine)
    }
}

struct OwnerQuestionCard: View {
    let question: OwnerQuestion

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("QUESTION")
                    .font(Typography.eyebrow)
                    .tracking(0.8)
                    .foregroundStyle(palette.accent)
                Spacer(minLength: 8)
                Text(ChatFormatting.time(question.at))
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(palette.secondaryInk)
            }

            Text(question.prompt)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            VStack(spacing: 8) {
                ForEach(question.options) { option in
                    optionRow(option)
                }
            }

            statusLine
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(questionBackground)
        )
        .overlay(alignment: .leading) {
            Capsule()
                .fill(question.answeredLabel == nil ? palette.border : palette.accent)
                .frame(width: 3)
                .padding(.vertical, 10)
        }
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.border, lineWidth: 1)
        )
        .padding(.vertical, 14)
        .accessibilityElement(children: .combine)
    }

    private func optionRow(_ option: OwnerQuestion.Option) -> some View {
        let selected = question.answeredLabel == option.label
        return HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(option.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Text(option.detail)
                    .font(.caption)
                    .foregroundStyle(palette.secondaryInk)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            if selected {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(palette.accent)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(selected ? palette.openQuestionBackground : palette.background)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(selected ? palette.accent.opacity(0.45) : palette.border, lineWidth: 1)
        )
    }

    @ViewBuilder
    private var statusLine: some View {
        switch question.state {
        case .answered(let label):
            Text("Answered in this sample · \(label)")
                .font(.caption2)
                .foregroundStyle(palette.secondaryInk)
        case .open:
            Text("Question controls arrive with the live connection.")
                .font(.caption2)
                .foregroundStyle(palette.secondaryInk)
        case .unknown:
            Text("Outcome unknown; kept visible rather than guessed.")
                .font(.caption2)
                .foregroundStyle(palette.amber)
        }
    }

    private var questionBackground: Color {
        if case .open = question.state {
            return palette.openQuestionBackground
        }
        return palette.card
    }
}

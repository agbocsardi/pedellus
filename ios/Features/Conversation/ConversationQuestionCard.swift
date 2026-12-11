import SwiftUI

/// One owner question as a card in the conversation (protocol v2, "Owner questions").
///
/// The supplied `ConversationQuestion` is the only state the card trusts: a tap
/// sends `answer` and the card stays disabled until the app supplies the
/// gateway's next `question` event, so it never claims an answer optimistically.
/// A question the gateway already closed is read-only with its final state.
///
/// The app owns the request: it passes an async `answer` closure that returns
/// `.accepted`, `.refused` or `.unknown` for that one option id. Nothing here
/// opens a socket, decodes a frame or stores a question.
public struct ConversationQuestionCard: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.conversationAppearance) private var appearance
    @State private var flow = ConversationQuestionAnswerFlow()

    private let question: ConversationQuestion
    /// False for an archived thread or a closed connection: the card explains it.
    private let isWritable: Bool
    private let answer: @MainActor @Sendable (ConversationQuestionOption.ID) async -> ConversationAnswerReceipt

    public init(
        question: ConversationQuestion,
        isWritable: Bool,
        answer: @escaping @MainActor @Sendable (ConversationQuestionOption.ID) async -> ConversationAnswerReceipt
    ) {
        self.question = question
        self.isWritable = isWritable
        self.answer = answer
    }

    private var palette: ConversationPalette { appearance.palette(for: colorScheme) }
    private var isOpen: Bool { question.state.isOpen }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Text(question.prompt)
                .font(.body)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 6)
                .padding(.bottom, 10)
                .accessibilityAddTraits(.isHeader)
            if isOpen {
                options
                status
            } else if let final = question.final {
                finalLine(final)
                    .padding(.bottom, 2)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
            shape
                .fill(palette.card)
                .overlay {
                    if isOpen { shape.fill(palette.openQuestionWash) }
                }
        }
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(isOpen ? palette.accent : palette.hairline)
                .frame(width: 3)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(palette.hairline, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
        .onChange(of: question.state) { _, _ in
            // A durable state change is the app's news, not this card's: drop the
            // stale in-flight/failure state so the new card starts settled.
            flow = ConversationQuestionAnswerFlow()
        }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("Question")
                .font(.caption2.weight(.bold))
                .tracking(0.8)
                .textCase(.uppercase)
                .foregroundStyle(palette.accent)
            Spacer(minLength: 0)
            if isOpen, let expiresAt = question.expiresAt {
                ExpiryClock(expiresAt: expiresAt, palette: palette)
            }
        }
    }

    private var options: some View {
        VStack(spacing: 8) {
            ForEach(question.options) { option in
                optionButton(option)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Answer options for this question")
    }

    private func optionButton(_ option: ConversationQuestionOption) -> some View {
        let disabled = flow.optionsAreDisabled || !isWritable
        return Button {
            submit(option.id)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(option.label)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.ink)
                if let description = option.description {
                    Text(description)
                        .font(.footnote)
                        .foregroundStyle(palette.mutedInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(minHeight: 44)
            .background {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(palette.canvas)
            }
            .overlay {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(palette.hairline, lineWidth: 1)
            }
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .opacity(disabled ? 0.65 : 1)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel(option.description.map { "\(option.label). \($0)" } ?? option.label)
        .accessibilityHint("Sends this answer to the gateway")
    }

    @ViewBuilder
    private var status: some View {
        if flow.phase != .idle {
            // From the tap until the reply came back, and then until the durable
            // event lands: the card never reads as answered in between.
            statusLine("Sending answer…", announces: true)
        } else if let failure = flow.failure {
            switch failure {
            case .refused:
                // Fixed copy: the gateway's own notice carries the reason.
                statusLine("That answer was not accepted.", announces: true)
            case .unknown:
                statusLine(
                    "No reply from the gateway. Check the connection, then try again.",
                    announces: true
                )
            }
        } else if !isWritable {
            statusLine("Reconnect to answer.", announces: false)
        } else {
            // The protocol's second answer path: an ordinary message answers the
            // oldest open question in the thread, so the composer is never a dead end.
            statusLine("Or type a reply in the composer.", announces: false)
        }
    }

    private func statusLine(_ text: String, announces: Bool) -> some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(palette.mutedInk)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 8)
            .accessibilityLabel(text)
            .accessibilityAddTraits(announces ? .updatesFrequently : [])
    }

    @ViewBuilder
    private func finalLine(_ final: ConversationQuestionFinal) -> some View {
        switch final {
        case .answered(let label):
            if let label {
                // One `Text`, so the answer's label keeps its ink and weight.
                Text("✓ Answered: \(Text(label).foregroundStyle(palette.ink).fontWeight(.semibold))")
                    .font(.subheadline)
                    .foregroundStyle(palette.mutedInk)
            } else {
                Text("✓ Answered")
                    .font(.subheadline)
                    .foregroundStyle(palette.mutedInk)
            }
        case .expired:
            Text("Expired").font(.subheadline).foregroundStyle(palette.mutedInk)
        case .cancelled:
            Text("Cancelled").font(.subheadline).foregroundStyle(palette.mutedInk)
        case .unknown:
            Text("Delivery unknown").font(.subheadline).foregroundStyle(palette.amber)
        }
    }

    private func submit(_ optionID: String) {
        guard isOpen, isWritable, flow.beginAnswer() else { return }
        Task { @MainActor in
            let receipt = await answer(optionID)
            flow.finishAnswer(receipt)
        }
    }
}

/// The minute-grained answer window, re-read every half minute like the PWA.
///
/// A `TimelineView` schedule, not a timer: it updates only while the card is on
/// screen and it never changes the question's state, which is the gateway's.
private struct ExpiryClock: View {
    private let schedule = PeriodicTimelineSchedule(from: .now, by: 30)
    private let expiresAt: Date
    private let palette: ConversationPalette

    init(expiresAt: Date, palette: ConversationPalette) {
        self.expiresAt = expiresAt
        self.palette = palette
    }

    var body: some View {
        TimelineView(schedule) { context in
            let label = ConversationQuestionExpiry.label(expiresAt: expiresAt, now: context.date) ?? ""
            Text(label)
                .font(.caption2)
                .monospacedDigit()
                .foregroundStyle(palette.mutedInk)
                .accessibilityLabel(label.isEmpty ? "Answer window unknown" : "Answer window: \(label)")
        }
    }
}

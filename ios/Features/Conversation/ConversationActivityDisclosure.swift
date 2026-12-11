import SwiftUI

/// A turn's tool steps in two levels (protocol v2, "Activity"): a collapsed
/// "Used N tools" line that expands to the step list, and one step's inline
/// detail when its row is tapped. Nothing here is a modal, so opening it never
/// moves the conversation; the rows are the tap targets.
///
/// Every row shows a tool name, its state and a duration. There are no arguments,
/// results or error strings to show: the wire's step model has none.
///
/// Supply a fixed date for previews. Live durations update only while visible.
public struct ConversationActivityDisclosure: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.conversationAppearance) private var appearance
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false
    @State private var detailStepID: String?

    private let activity: ConversationActivity
    private let now: Date?

    public init(activity: ConversationActivity, now: Date? = nil) {
        self.activity = activity
        self.now = now
    }

    private var palette: ConversationPalette { appearance.palette(for: colorScheme) }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            toggle
            if isExpanded {
                list
            }
        }
    }

    private var toggle: some View {
        Button {
            let animation: Animation? = reduceMotion ? nil : .easeInOut(duration: 0.15)
            withAnimation(animation) {
                isExpanded.toggle()
                detailStepID = nil
            }
        } label: {
            HStack(spacing: 6) {
                Text(activity.headline)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(palette.mutedInk)
                if let omitted = activity.omitted, omitted > 0 {
                    Text("· \(omitted) not shown")
                        .font(.footnote)
                        .foregroundStyle(palette.mutedInk)
                }
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.mutedInk)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        .accessibilityHint(
            isExpanded ? "Hides the tool steps" : "Shows each tool step of this turn"
        )
    }

    private var list: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(activity.steps) { step in
                stepRow(step)
                if detailStepID == step.id {
                    detail(step)
                }
            }
            if let omitted = activity.omitted, omitted > 0 {
                Text("Earlier steps are summarised by the count above.")
                    .font(.caption)
                    .foregroundStyle(palette.mutedInk)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
            }
        }
        .padding(4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(palette.activityWash)
        }
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(palette.hairline, lineWidth: 1)
        }
    }

    private func stepRow(_ step: ConversationActivityStep) -> some View {
        let shown = detailStepID == step.id
        let timing = step.state == .running
            ? "running"
            : ConversationActivityDuration.label(startedAt: step.startedAt, endedAt: step.endedAt, now: now ?? Date())
        return Button {
            detailStepID = shown ? nil : step.id
        } label: {
            HStack(spacing: 8) {
                mark(step.state)
                    .frame(width: 20, height: 20)
                Text(step.tool)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 4)
                Text(timing)
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(palette.mutedInk)
                    .lineLimit(1)
            }
            .frame(minHeight: 44)
            .padding(.horizontal, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(step.tool), \(stateWord(step.state)), \(timing)")
        .accessibilityValue(shown ? "Expanded" : "Collapsed")
        .accessibilityHint(shown ? "Hides the step detail" : "Shows outcome and timing")
    }

    /// `checkmark`/`xmark` for finished steps; a native spinner only while one runs.
    @ViewBuilder
    private func mark(_ state: ConversationActivityStep.State) -> some View {
        switch state {
        case .running:
            ProgressView()
                .controlSize(.mini)
        case .done:
            Image(systemName: "checkmark")
                .font(.caption.weight(.bold))
                .foregroundStyle(palette.accent)
        case .failed:
            Image(systemName: "xmark")
                .font(.caption.weight(.bold))
                .foregroundStyle(palette.danger)
        }
    }

    private func detail(_ step: ConversationActivityStep) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            detailRow("Outcome", stateWord(step.state))
            if step.state == .running, now == nil {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    detailRow("Duration", ConversationActivityDuration.label(startedAt: step.startedAt, endedAt: step.endedAt, now: context.date))
                }
            } else {
                detailRow("Duration", ConversationActivityDuration.label(startedAt: step.startedAt, endedAt: step.endedAt, now: now ?? Date()))
            }
            detailRow("Started", stamp(step.startedAt))
            detailRow("Ended", step.endedAt.map(stamp) ?? "—")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(palette.card)
        }
        .padding(.leading, 36)
        .padding(.trailing, 8)
        .padding(.bottom, 8)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Step detail")
    }

    private func detailRow(_ key: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(key)
                .foregroundStyle(palette.mutedInk)
                .frame(width: 72, alignment: .leading)
            Text(value)
                .foregroundStyle(palette.ink)
            Spacer(minLength: 0)
        }
        .font(.caption)
        .accessibilityElement(children: .combine)
    }

    private func stateWord(_ state: ConversationActivityStep.State) -> String {
        switch state {
        case .running: return "Running"
        case .done: return "Done"
        case .failed: return "Failed"
        }
    }

    private func stamp(_ date: Date) -> String {
        date.formatted(date: .omitted, time: .standard)
    }
}

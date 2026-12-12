import SwiftUI

struct ComposerView: View {
    let threadID: String
    @FocusState.Binding var focused: Bool
    let onSend: () -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let draft = Binding(
            get: { model.draft(for: threadID) },
            set: { model.updateDraft($0, for: threadID) }
        )
        let media = model.uploadsAvailable ? model.mediaComposer : nil
        let canSend = media?.hasPicks(thread: threadID) == true || !model.draft(for: threadID)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .isEmpty

        if let media {
            MediaDraftStrip(composer: media, thread: threadID)
                .background(palette.background)
        }
        HStack(alignment: .bottom, spacing: 2) {
            if let media {
                MediaAddButton(composer: media, thread: threadID)
                {
                    guard model.selectedThreadID == threadID, media.hasPicks(thread: threadID),
                          model.mediaComposer === media, model.liveStatus.allowsConnection else { return }
                    onSend()
                }
                    .id(threadID)
            }
            if media?.recording?.thread != threadID {
                TextField("Message \(model.agentName)…", text: draft, axis: .vertical)
                    .lineLimit(1...5)
                    .font(Typography.prose)
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .focused($focused)
                    .submitLabel(.return)
                    .accessibilityLabel("Message")
                    .padding(.leading, media == nil ? 12 : 2)
                    .padding(.trailing, 2)
                    .padding(.vertical, 10)

                if !canSend && model.session == .live && model.controls.isRunning && model.controls.stopCommand != nil {
                    Button {
                        if model.controls.requestStop() { model.showCommands = true }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.title)
                            .foregroundStyle(palette.accent)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(QuietPressStyle(reduceMotion: reduceMotion))
                    .accessibilityLabel("Stop current turn")
                } else {
                    Button {
                        guard canSend else { return }
                        onSend()
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(canSend ? palette.accentInk : palette.secondaryInk)
                            .frame(width: 36, height: 36)
                            .background(Circle().fill(canSend ? palette.accent : palette.muted))
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: canSend)
                    }
                    .buttonStyle(QuietPressStyle(reduceMotion: reduceMotion))
                    .disabled(!canSend)
                    .accessibilityLabel("Send message")
                }
            }
        }
        .padding(.leading, media == nil ? 0 : 4)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .fill(palette.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .stroke(
                    focused ? palette.focusedComposerBorder : palette.border,
                    lineWidth: focused ? 1 : 0.5
                )
        )
        .overlay(
            RoundedRectangle(cornerRadius: 24, style: .continuous)
                .inset(by: -2)
                .stroke(palette.accent.opacity(focused ? 0.16 : 0), lineWidth: 2)
                .allowsHitTesting(false)
        )
        .shadow(color: palette.shadow, radius: focused ? 16 : 14, x: 0, y: focused ? 7 : 6)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: focused)
        .padding(.horizontal, Layout.gutter)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .background(palette.background)
    }
}

/// Quiet pressed feedback: a slight press-down and dim, motion-free when the
/// reader asked for Reduce Motion.
private struct QuietPressStyle: ButtonStyle {
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.94 : 1)
            .opacity(configuration.isPressed ? 0.85 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

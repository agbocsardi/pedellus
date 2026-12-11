import SwiftUI

/// The full-screen surface the host presents for a call: the setup state while
/// `CallCoordinator` gets the microphone and the call's own thread, then the
/// `VoiceCallScreen` once the engine exists.
///
/// The host owns presentation (`fullScreenCover`), the avatar and the dismissal:
/// it shows this view while `coordinator.isActive` and passes `onClose` that calls
/// `coordinator.dismiss()` and clears its own presentation state.
public struct CallView<Avatar: View>: View {
    private let coordinator: CallCoordinator
    private let agentName: String
    private let onClose: () -> Void
    private let avatar: Avatar

    public init(
        coordinator: CallCoordinator,
        agentName: String,
        onClose: @escaping () -> Void,
        @ViewBuilder avatar: () -> Avatar
    ) {
        self.coordinator = coordinator
        self.agentName = agentName
        self.onClose = onClose
        self.avatar = avatar()
    }

    public var body: some View {
        if let engine = coordinator.engine {
            // From here the engine owns phase, captions and controls; the screen
            // keeps the same identity, wording and palette as the PWA.
            VoiceCallScreen(engine: engine, agentName: agentName, onClose: onClose) {
                avatar
            }
        } else if coordinator.isActive {
            CallSetupView(coordinator: coordinator, agentName: agentName, onClose: onClose) {
                avatar
            }
        } else {
            // The host is closing the cover: never a dead "Connecting…" while it
            // animates away.
            EmptyView()
        }
    }
}

/// The call before it is dialled: nothing is spoken, no audio flows, and the only
/// controls are Cancel and (once the setup failed) Close.
///
/// It mirrors `VoiceCallScreen`'s composition so the switch to the live call is not
/// a jump: the owner's avatar, the agent's name, the phase line ("Connecting…",
/// exactly the PWA's word for its own setup), a labelled line naming the step in
/// progress, and the same red hang-up circle — which here cancels.
struct CallSetupView<Avatar: View>: View {
    let coordinator: CallCoordinator
    let agentName: String
    let onClose: () -> Void
    let avatar: Avatar

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let palette = VoicePalette.forScheme(colorScheme)
        ZStack {
            palette.background.ignoresSafeArea()
            VStack(spacing: 0) {
                identity(palette)
                status(palette)
                controls(palette)
            }
            .padding(.horizontal, 20)
            .padding(.top, 32)
            .padding(.bottom, 32)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Voice call with \(agentName)")
        .accessibilityAction(.escape) {
            if coordinator.isEnded { onClose() } else { coordinator.cancel() }
        }
        .transaction { transaction in
            if reduceMotion { transaction.animation = nil }
        }
    }

    // MARK: - Identity

    private func identity(_ palette: VoicePalette) -> some View {
        VStack(spacing: 10) {
            avatar
                .frame(width: 128, height: 128)
                .accessibilityHidden(true)
            Text(agentName)
                .font(.system(.title3, design: .rounded, weight: .semibold))
                .foregroundStyle(palette.foreground)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text(coordinator.isEnded ? "Call ended" : "Connecting…")
                .font(.callout)
                .foregroundStyle(palette.mutedForeground)
                .accessibilityAddTraits(.updatesFrequently)
        }
    }

    // MARK: - What is happening, and how it ended

    private func status(_ palette: VoicePalette) -> some View {
        ScrollView(.vertical) {
            VStack(spacing: 10) {
                if coordinator.isEnded, let failure = coordinator.failure {
                    // The screen owns the wording, exactly as for a live call's failure.
                    Text(VoiceCallScreen<EmptyView>.failureText(failure))
                        .font(.callout)
                        .foregroundStyle(palette.destructive)
                        .multilineTextAlignment(.center)
                } else if let step = coordinator.setupStep {
                    Text(Self.stepText(step))
                        .font(.callout)
                        .foregroundStyle(palette.mutedForeground)
                        .multilineTextAlignment(.center)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .center)
            .padding(.vertical, 18)
        }
        .frame(maxWidth: .infinity)
        .scrollBounceBehavior(.basedOnSize)
    }

    /// One line per setup step. Nothing here is a promise: each names what is being
    /// attempted, and a step that fails says so in the failure line above.
    private static func stepText(_ step: CallCoordinator.SetupStep) -> String {
        switch step {
        case .microphone: return "Preparing the microphone…"
        case .thread: return "Opening a thread for the call…"
        case .preset: return "Switching the call’s model…"
        case .voice: return "Opening the voice connection…"
        }
    }

    // MARK: - Controls

    @ViewBuilder
    private func controls(_ palette: VoicePalette) -> some View {
        if coordinator.isEnded {
            Button("Close") { onClose() }
                .font(.headline)
                .foregroundStyle(palette.foreground)
                .padding(.horizontal, 30)
                .frame(minHeight: 52)
                .background(
                    Capsule().fill(palette.card)
                        .overlay(Capsule().stroke(palette.border, lineWidth: 1))
                )
                .accessibilityLabel("Close the call screen")
        } else {
            Button {
                coordinator.cancel()
            } label: {
                Image(systemName: "phone.down.fill")
                    .font(.system(size: 26, weight: .semibold))
                    .frame(width: 72, height: 72)
                    .background(Circle().fill(palette.destructive))
                    .foregroundStyle(Color.white)
            }
            .accessibilityLabel("Cancel the call")
            .frame(minHeight: 72)
            .padding(.top, 8)
        }
    }
}

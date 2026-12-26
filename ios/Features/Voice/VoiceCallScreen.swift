import AVKit
import SwiftUI

/// The native call screen, ported from `pwa/app/src/voice/CallScreen.tsx`: who you are
/// talking to, what it is doing, what it just heard, and the owner's controls.
///
/// The avatar is supplied by the host (the app owns the custom-avatar pipeline),
/// so this feature has no dependency on the avatar work. Colours are the PWA's
/// semantic tokens, light and dark, resolved here because the call screen owns
/// its own full-screen surface.
///
/// The host presents this natively (sheet/full-screen cover) and closes it from
/// `onClose`; the screen never hides its only way out.
public struct VoiceCallScreen<Avatar: View>: View {
    private let engine: VoiceCallEngine
    private let agentName: String
    private let avatar: Avatar
    private let onClose: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(
        engine: VoiceCallEngine,
        agentName: String,
        onClose: @escaping () -> Void,
        @ViewBuilder avatar: () -> Avatar
    ) {
        self.engine = engine
        self.agentName = agentName
        self.onClose = onClose
        self.avatar = avatar()
    }

    public var body: some View {
        let palette = VoicePalette.forScheme(colorScheme)
        ZStack {
            palette.background.ignoresSafeArea()
            VStack(spacing: 0) {
                identity(palette)
                captionRegion(palette)
                controls(palette)
            }
            .padding(.horizontal, 20)
            .padding(.top, 32)
            .padding(.bottom, 32)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Voice call with \(agentName)")
        .accessibilityAction(.escape) {
            if engine.isEnded { onClose() } else { engine.hangUp() }
        }
        // Reduce Motion: nothing here animates, ornamental or otherwise.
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
            Text(phaseText)
                .font(.callout)
                .foregroundStyle(palette.mutedForeground)
                .accessibilityAddTraits(.updatesFrequently)
        }
    }

    private var phaseText: String {
        switch engine.phase {
        case .connecting:
            return "Connecting…"
        case .speaking:
            return "\(agentName) is speaking"
        case .listening:
            return engine.isMuted ? "Muted" : "Listening…"
        case .ended:
            return "Call ended"
        }
    }

    // MARK: - Caption

    private func captionRegion(_ palette: VoicePalette) -> some View {
        ScrollView(.vertical) {
            VStack(spacing: 10) {
                // Reserved height keeps the controls still while captions come and go.
                Text(engine.caption)
                    .font(.system(size: 17))
                    .foregroundStyle(engine.captionFinal ? palette.foreground : palette.mutedForeground)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity, minHeight: 48, alignment: .center)
                    .accessibilityAddTraits(.updatesFrequently)
                    .accessibilityLabel(engine.caption.isEmpty ? "Nothing heard yet" : engine.caption)
                if engine.isEnded, let failure = engine.failure {
                    Text(Self.failureText(failure))
                        .font(.callout)
                        .foregroundStyle(palette.destructive)
                        .multilineTextAlignment(.center)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 18)
        }
        .frame(maxWidth: .infinity)
        .scrollBounceBehavior(.basedOnSize)
    }

    // MARK: - Controls

    @ViewBuilder
    private func controls(_ palette: VoicePalette) -> some View {
        if engine.isEnded {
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
            HStack(spacing: 28) {
                Button {
                    engine.setMuted(!engine.isMuted)
                } label: {
                    Image(systemName: engine.isMuted ? "mic.slash.fill" : "mic.fill")
                        .font(.system(size: 24, weight: .semibold))
                        .frame(width: 64, height: 64)
                        .background(Circle().fill(engine.isMuted ? palette.foreground : palette.muted))
                        .foregroundStyle(engine.isMuted ? palette.background : palette.foreground)
                }
                .disabled(engine.phase == .connecting)
                .opacity(engine.phase == .connecting ? 0.45 : 1)
                .accessibilityLabel(engine.isMuted ? "Unmute microphone" : "Mute microphone")
                .accessibilityAddTraits(engine.isMuted ? .isSelected : [])

                VoiceRoutePickerButton(palette: palette)
                    .frame(width: 64, height: 64)

                // Only does something while the agent speaks; disabled (and dim)
                // between replies, exactly as on the web.
                Button {
                    engine.interrupt()
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 21, weight: .bold))
                        .frame(width: 64, height: 64)
                        .background(Circle().fill(engine.phase == .speaking ? palette.foreground : palette.muted))
                        .foregroundStyle(engine.phase == .speaking ? palette.background : palette.foreground)
                }
                .disabled(engine.phase != .speaking)
                .opacity(engine.phase == .speaking ? 1 : 0.45)
                .accessibilityLabel("Interrupt the agent")

                Button {
                    engine.hangUp()
                } label: {
                    Image(systemName: "phone.down.fill")
                        .font(.system(size: 26, weight: .semibold))
                        .frame(width: 72, height: 72)
                        .background(Circle().fill(palette.destructive))
                        .foregroundStyle(palette.background)
                }
                .accessibilityLabel("Hang up")
            }
            .frame(minHeight: 72)
            .padding(.top, 8)
        }
    }

    // MARK: - Failure wording

    /// One line per way a call can go wrong. The engine reports the kind; the
    /// screen owns the wording (the PWA screen does the same).
    static func failureText(_ failure: VoiceFailure) -> String {
        switch failure {
        case .unavailable: return "Voice calls aren’t set up on this gateway"
        case .provider: return "The voice provider failed"
        case .thread: return "This thread can’t take a call"
        case .limit: return "Call limit reached"
        case .replaced: return "Call continued elsewhere"
        case .unpaired: return "This device is no longer paired"
        case .protocolViolation: return "The call failed on a protocol error"
        case .microphone: return "Microphone access was denied"
        case .micLost: return "The microphone stopped"
        case .audio: return "Call audio couldn’t start"
        case .playback: return "Call audio fell too far behind"
        case .network: return "The call lost its connection"
        case .unsupported: return "This device can’t make voice calls"
        case .callThread: return "Couldn’t open a thread for the call"
        case .threadLimit: return "Archive a side thread to start a call"
        case .noForkPoint: return "Send a message and wait for an answer in the new context before calling"
        case .interrupted: return "The call was interrupted"
        case .invalidRequest: return "The call could not start on this connection"
        }
    }
}

/// The system route picker (AirPods, speaker, receiver, Bluetooth), wrapped so
/// it sits inside the same circular control row and has an accessible label.
private struct VoiceRoutePickerButton: UIViewRepresentable {
    let palette: VoicePalette

    func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.prioritizesVideoDevices = false
        picker.activeTintColor = UIColor(palette.foreground)
        picker.tintColor = UIColor(palette.foreground)
        picker.backgroundColor = UIColor(palette.muted)
        picker.layer.cornerRadius = 32
        picker.layer.masksToBounds = true
        picker.isAccessibilityElement = true
        picker.accessibilityLabel = "Choose audio route"
        picker.accessibilityTraits = .button
        return picker
    }

    func updateUIView(_ picker: AVRoutePickerView, context: Context) {
        picker.activeTintColor = UIColor(palette.foreground)
        picker.tintColor = UIColor(palette.foreground)
        picker.backgroundColor = UIColor(palette.muted)
    }
}

/// The PWA's semantic palette (`pwa/app/src/styles.css`), resolved locally so the
/// call screen is exact and self-contained. Values are the contract; the host's
/// theme can later map these tokens if it exposes its own palette.
struct VoicePalette {
    let background: Color
    let foreground: Color
    let muted: Color
    let mutedForeground: Color
    let border: Color
    let card: Color
    let primary: Color
    let destructive: Color

    static func forScheme(_ scheme: ColorScheme) -> VoicePalette {
        switch scheme {
        case .dark:
            return VoicePalette(
                background: hex(0x1D2924),
                foreground: hex(0xE7EBDC),
                muted: hex(0x2F3D32),
                mutedForeground: hex(0xBDC7B5),
                border: hex(0x4E6256),
                card: hex(0x293831),
                primary: hex(0xB3CD98),
                destructive: hex(0xFF8274)
            )
        default:
            return VoicePalette(
                background: hex(0xFAF6E9),
                foreground: hex(0x34473B),
                muted: hex(0xE5E5D4),
                mutedForeground: hex(0x646A58),
                border: hex(0xBFC1A9),
                card: hex(0xFFFAEB),
                primary: hex(0x48683D),
                destructive: hex(0xB33328)
            )
        }
    }

    private static func hex(_ value: UInt32) -> Color {
        Color(
            .sRGB,
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255,
            opacity: 1
        )
    }
}

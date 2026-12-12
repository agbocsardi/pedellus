import SwiftUI

struct PairingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var focusedField: Field?

    private enum Field: Hashable {
        case gateway
        case code
        case device
    }

    var body: some View {
        @Bindable var model = model

        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 18) {
                    ZStack {
                        Circle()
                            .fill(palette.accent.opacity(0.08))
                            .frame(width: 132, height: 132)
                        Circle()
                            .trim(from: 0, to: CGFloat(model.pairingCode.count) / 8)
                            .stroke(palette.accent, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                            .frame(width: 132, height: 132)
                            .rotationEffect(.degrees(-90))
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: model.pairingCode.count)
                            .accessibilityHidden(true)
                        AvatarView(state: model.isPairing ? .thinking : .idle)
                            .frame(width: 108, height: 108)
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.bottom, 4)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("YOUR PERSONAL COMPANION")
                            .font(Typography.eyebrow)
                            .tracking(1.3)
                            .foregroundStyle(palette.secondaryInk)
                        Text("Welcome to Pedellus")
                            .font(Typography.pairingTitle)
                            .foregroundStyle(palette.ink)
                            .textSelection(.enabled)
                        Text("Connect to your private gateway to pick up your conversations on this iPhone.")
                            .font(.subheadline)
                            .foregroundStyle(palette.secondaryInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                VStack(spacing: 16) {
                    PairingField(
                        label: "Gateway address",
                        help: "Your private gateway's HTTPS address.",
                        isFocused: focusedField == .gateway
                    ) {
                        TextField("https://…", text: $model.gatewayAddress)
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($focusedField, equals: .gateway)
                            .submitLabel(.next)
                            .onSubmit { focusedField = .code }
                            .accessibilityLabel("Gateway address")
                    }

                    PairingField(
                        label: "Pairing code",
                        help: "Eight characters. Run pedellus app pair on your gateway to create one.",
                        isFocused: focusedField == .code
                    ) {
                        TextField("XXXXXXXX", text: pairingCodeBinding)
                            .keyboardType(.asciiCapable)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .font(.system(.title3, design: .monospaced, weight: .medium))
                            .tracking(3)
                            .multilineTextAlignment(.center)
                            .focused($focusedField, equals: .code)
                            .submitLabel(.next)
                            .onSubmit { focusedField = .device }
                            .accessibilityLabel("Pairing code")
                    }

                    PairingField(
                        label: "Device name",
                        help: "How this iPhone appears to your gateway.",
                        isFocused: focusedField == .device
                    ) {
                        TextField("iPhone", text: $model.deviceName)
                            .textInputAutocapitalization(.words)
                            .focused($focusedField, equals: .device)
                            .submitLabel(.done)
                            .onSubmit { focusedField = nil }
                            .accessibilityLabel("Device name")
                    }
                }
                .padding(18)
                .background(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .fill(palette.card)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .stroke(palette.border, lineWidth: 1)
                )
                .shadow(color: palette.shadow, radius: 18, x: 0, y: 8)
                .disabled(model.isPairing)

                VStack(spacing: 10) {
                    Button(action: connect) {
                        HStack(spacing: 8) {
                            if model.isPairing {
                                ProgressView()
                                    .tint(palette.accentInk)
                            }
                            Text(model.isPairing ? "Connecting…" : "Connect securely")
                                .font(.body.weight(.semibold))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                        .foregroundStyle(palette.accentInk)
                        .background(Capsule().fill(palette.accent))
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isPairing)
                    .accessibilityLabel(model.isPairing ? "Connecting to gateway" : "Connect securely")
                    .accessibilityHint("Pairs this iPhone with your gateway over HTTPS.")

                    if model.canRetryRestore {
                        Button("Retry saved pairing") { model.restoreSavedPairing() }
                            .disabled(model.isPairing)
                    }
                    if let notice = model.pairingNotice {
                        Text(notice.text)
                            .font(.footnote)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(
                                notice.tone == .error ? palette.destructive : palette.secondaryInk
                            )
                            .frame(maxWidth: .infinity)
                            .accessibilityLabel(notice.text)
                    }
                }

                VStack(spacing: 8) {
                    Button {
                        focusedField = nil
                        Haptics.light()
                        model.enterDemo()
                    } label: {
                        Label("Try the demo", systemImage: "sparkles")
                            .font(.body.weight(.medium))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                            .foregroundStyle(palette.ink)
                            .background(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .fill(palette.card)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .stroke(palette.border, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isPairing)

                    Text("A completely local demo. No gateway is contacted and no credentials are saved.")
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                }
                .padding(.top, 2)

                HStack(spacing: 6) {
                    Image(systemName: "lock")
                    Text("Your tools and credentials stay on your gateway.")
                }
                .font(.caption)
                .foregroundStyle(palette.secondaryInk)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.top, 4)
                .accessibilityElement(children: .combine)
            }
            .frame(maxWidth: Layout.pairingMaxWidth)
            .padding(.horizontal, 20)
            .padding(.top, 36)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(palette.background)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Button("Previous field", systemImage: "chevron.up") {
                    focusedField = focusedField == .device ? .code : .gateway
                }
                .disabled(focusedField == .gateway)
                Button("Next field", systemImage: "chevron.down") {
                    focusedField = focusedField == .gateway ? .code : .device
                }
                .disabled(focusedField == .device)
                Spacer()
                Button("Done") { focusedField = nil }
            }
        }
    }

    private var pairingCodeBinding: Binding<String> {
        Binding(
            get: { model.pairingCode },
            set: { model.pairingCode = Self.normalizePairingCode($0) }
        )
    }

    private static func normalizePairingCode(_ value: String) -> String {
        String(
            value.uppercased()
                .filter { $0.isLetter || $0.isNumber }
                .prefix(8)
        )
    }

    private func connect() {
        guard !model.isPairing else { return }
        focusedField = nil
        Haptics.light()
        Task { await model.pair() }
    }
}

private struct PairingField<Content: View>: View {
    let label: String
    let help: String
    let isFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let content: Content

    @Environment(\.palette) private var palette

    init(
        label: String,
        help: String,
        isFocused: Bool,
        @ViewBuilder content: () -> Content
    ) {
        self.label = label
        self.help = help
        self.isFocused = isFocused
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(isFocused ? palette.accent : palette.secondaryInk)
                .padding(.leading, 2)

            content
                .font(.body)
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(palette.background)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(isFocused ? palette.accent : palette.border, lineWidth: isFocused ? 1.5 : 1)
                )

            Text(help)
                .font(.caption2)
                .foregroundStyle(palette.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, 2)
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: isFocused)
    }
}

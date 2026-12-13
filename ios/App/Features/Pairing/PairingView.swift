import SwiftUI

struct PairingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @FocusState private var focusedField: Field?

    private enum Field: Hashable {
        case gateway
        case code
        case device
    }

    var body: some View {
        @Bindable var model = model

        ScrollView {
            VStack(spacing: 20) {
                VStack(spacing: 8) {
                    Woodland(pairing: true, busy: model.isPairing, progress: Double(model.pairingCode.count) / 8)
                    VStack(spacing: 6) {
                        Text("Welcome to Pedellus")
                            .font(Typography.pairingTitle)
                            .foregroundStyle(palette.heading)
                            .textSelection(.enabled)
                        Text("Pair this iPhone with your gateway to pick up your conversations.")
                            .font(.subheadline)
                            .foregroundStyle(palette.secondaryInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .multilineTextAlignment(.center)

                VStack(spacing: 16) {
                    PairingField(
                        label: "Gateway address",
                        help: "Your private gateway's HTTPS address.",
                        isFocused: focusedField == .gateway
                    ) {
                        TextField("https://…", text: $model.gatewayAddress, prompt: Text("https://…").foregroundColor(palette.secondaryInk))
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
                        TextField("XXXXXXXX", text: pairingCodeBinding, prompt: Text("XXXXXXXX").foregroundColor(palette.secondaryInk))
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
                        TextField("iPhone", text: $model.deviceName, prompt: Text("iPhone").foregroundColor(palette.secondaryInk))
                            .textInputAutocapitalization(.words)
                            .focused($focusedField, equals: .device)
                            .submitLabel(.done)
                            .onSubmit { focusedField = nil }
                            .accessibilityLabel("Device name")
                    }
                }
                .padding(16)
                .background(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .fill(palette.card)
                        .shadow(color: palette.shadow, radius: 2, y: 1)
                        .shadow(color: palette.shadow, radius: 12, y: 6)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .stroke(palette.border, lineWidth: 1)
                )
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
                    .buttonStyle(PaperPress(flower: true))
                    .disabled(model.isPairing)
                    .accessibilityLabel(model.isPairing ? "Connecting to gateway" : "Connect securely")
                    .padding(.top, 8)
                    .accessibilityHint("Pairs this iPhone with your gateway over HTTPS.")

                    if model.canRetryRestore {
                        Button("Retry saved pairing") { model.restoreSavedPairing() }
                            .disabled(model.isPairing)
                    }
                    if let notice = model.pairingNotice {
                        Label(notice.text, systemImage: notice.tone == .error ? "exclamationmark.circle" : "info.circle")
                            .font(.footnote)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(
                                notice.tone == .error ? palette.destructive : palette.secondaryInk
                            )
                            .frame(maxWidth: .infinity)
                            .padding(12)
                            .background(palette.card, in: RoundedRectangle(cornerRadius: 16))
                            .overlay(RoundedRectangle(cornerRadius: 16).stroke(palette.border, lineWidth: 1))
                            .accessibilityLabel(notice.text)
                            .onAppear { AccessibilityNotification.Announcement(notice.text).post() }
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
            .padding(.horizontal, Layout.gutter)
            .padding(.top, 8)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(palette.background)
        .tint(palette.accent)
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
                .font(.caption)
                .foregroundStyle(palette.secondaryInk)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, 2)
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: isFocused)
    }
}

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
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 18) {
                    ZStack {
                        Circle()
                            .fill(palette.accent.opacity(0.08))
                            .frame(width: 132, height: 132)
                        AvatarView(state: .idle)
                            .frame(width: 96, height: 96)
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.bottom, 4)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("YOUR PERSONAL COMPANION")
                            .font(Typography.eyebrow)
                            .tracking(1.3)
                            .foregroundStyle(palette.secondaryInk)
                        Text("Hello, Pedellus.")
                            .font(Typography.pairingTitle)
                            .foregroundStyle(palette.ink)
                            .textSelection(.enabled)
                        Text("Pair this app with your own private gateway, and your tools and conversations stay under your control.")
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

                VStack(spacing: 10) {
                    Button(action: connect) {
                        Text("Connect securely")
                            .font(.body.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .foregroundStyle(palette.accentInk)
                            .background(Capsule().fill(palette.accent))
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Explains that live pairing is not wired in this shell yet")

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
                        Label("Explore the design", systemImage: "sparkles")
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
        focusedField = nil
        model.pairingNotice = nil

        let address = model.gatewayAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        let device = model.deviceName.trimmingCharacters(in: .whitespacesAndNewlines)

        if address.isEmpty {
            notice("Enter your gateway's HTTPS address.", tone: .error)
            return
        }

        guard
            let url = URL(string: address),
            url.scheme?.lowercased() == "https",
            let host = url.host,
            !host.isEmpty,
            url.user == nil,
            url.query == nil,
            url.fragment == nil,
            url.path.isEmpty || url.path == "/"
        else {
            notice("Use a private HTTPS address with no path, query or sign-in details.", tone: .error)
            return
        }

        if model.pairingCode.count != 8 {
            notice("The pairing code is eight characters. Run pedellus app pair on your gateway.", tone: .error)
            return
        }

        if device.isEmpty {
            notice("Give this iPhone a device name.", tone: .error)
            return
        }

        notice(
            "Live pairing isn't wired in this shell yet. Nothing was sent and no credentials were saved. Choose Explore the design to preview the local demo.",
            tone: .information
        )
    }

    private func notice(_ text: String, tone: AppModel.PairingNotice.Tone) {
        model.setPairingNotice(text, tone: tone)
        if tone == .error { Haptics.warning() }
    }
}

private struct PairingField<Content: View>: View {
    let label: String
    let help: String
    let isFocused: Bool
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
                .foregroundStyle(palette.secondaryInk)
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
    }
}

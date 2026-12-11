import SwiftUI

struct SettingsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var confirmReturn = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Settings")
                    .font(Typography.sheetTitle)
                    .foregroundStyle(palette.ink)
                Spacer()
                Button("Done") { dismiss() }
                    .font(.body.weight(.medium))
                    .foregroundStyle(palette.accent)
                    .frame(minWidth: 44, minHeight: 44)
                    .buttonStyle(.plain)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    infoCard

                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "bell.slash")
                            .foregroundStyle(palette.secondaryInk)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Notifications")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                            Text("Keep the web app installed for Web Push. This free Apple ID build catches up when you open it and cannot wake for messages.")
                                .font(.caption)
                                .foregroundStyle(palette.secondaryInk)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(14)
                    .background(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .fill(palette.card)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(palette.border, lineWidth: 0.5)
                    )
                    .accessibilityElement(children: .combine)

                    Text("Demo messages stay in memory on this device. Nothing is sent to a gateway, and no credentials are stored.")
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)

                    Button {
                        confirmReturn = true
                    } label: {
                        Text("Return to pairing")
                            .font(.body.weight(.medium))
                            .foregroundStyle(palette.destructive)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .stroke(palette.destructive.opacity(0.4), lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                }
                .padding(.bottom, 16)
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 18)
        .padding(.bottom, 16)
        .background(palette.background)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.background)
        .confirmationDialog(
            "Return to pairing?",
            isPresented: $confirmReturn,
            titleVisibility: .visible
        ) {
            Button("Return to pairing", role: .destructive) {
                Haptics.warning()
                dismiss()
                model.returnToPairing()
            }
            Button("Keep exploring", role: .cancel) {}
        } message: {
            Text(
                model.hasDrafts
                    ? "Your demo drafts will be discarded. Nothing was connected to a gateway."
                    : "This closes the local demo. Nothing was connected to a gateway."
            )
        }
    }

    private var infoCard: some View {
        VStack(spacing: 0) {
            SettingsRow(label: "Gateway", value: "Demo · no gateway connected")
            rowDivider
            SettingsRow(label: "Device", value: "This iPhone · demo")
            rowDivider
            SettingsRow(label: "Connection", value: "Local only")
            rowDivider
            SettingsRow(label: "Appearance", value: "Follows system")
        }
        .padding(.horizontal, 14)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(palette.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
        )
    }

    private var rowDivider: some View {
        Rectangle()
            .fill(palette.border.opacity(0.7))
            .frame(height: 0.5)
    }
}

private struct SettingsRow: View {
    let label: String
    let value: String

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label)
                .font(.subheadline)
                .foregroundStyle(palette.secondaryInk)
            Spacer(minLength: 8)
            Text(value)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.trailing)
        }
        .padding(.vertical, 11)
        .accessibilityElement(children: .combine)
    }
}

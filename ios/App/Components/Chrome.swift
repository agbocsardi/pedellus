import SwiftUI

struct HeaderIconButton: View {
    let systemName: String
    let label: String
    let action: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(palette.ink)
                .frame(width: 38, height: 38)
                .background(Circle().fill(palette.muted))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

struct DemoBadge: View {
    @Environment(\.palette) private var palette

    var body: some View {
        Text("Demo")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(palette.accent)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(palette.accent.opacity(0.12)))
            .overlay(Capsule().stroke(palette.accent.opacity(0.35), lineWidth: 0.5))
            .accessibilityLabel("Local demo, not connected to a gateway")
    }
}

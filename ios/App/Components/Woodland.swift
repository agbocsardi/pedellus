import SwiftUI

/// The same cutouts, proportions and layer order as the web invitation.
/// The button owns the stable hit area, only its contents move.
struct Woodland: View {
    var pairing = false
    var busy = false
    var progress: Double = 0

    @State private var exploring = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.palette) private var palette

    var body: some View {
        let plant = pairing ? "Bilberry" : "Chanterelles"
        let detailName = pairing ? "wild blueberries" : "chanterelles"
        Color.clear
            .aspectRatio(360 / 154, contentMode: .fit)
            .overlay {
                GeometryReader { proxy in
                    let unit = proxy.size.width / 360
                    ZStack {
                        RadialGradient(colors: [Color(hex: 0xefb254).opacity(0.24), .clear],
                                       center: UnitPoint(x: 0.38, y: 0.50),
                                       startRadius: 0, endRadius: 76 * unit)
                        Image(decorative: "Ridge").resizable()
                        detail(plant, width: 68, x: 99, y: 100, unit: unit)
                        detail("Bullfinch", width: 79, x: 277, y: 105, unit: unit)
                        Button { exploring.toggle() } label: {
                            AvatarView(state: busy ? .thinking : .idle, smiling: exploring)
                                .frame(width: 133 * unit, height: 133 * unit)
                                .shadow(color: .black.opacity(0.22), radius: 2, x: 1, y: 3)
                                .rotationEffect(.degrees(exploring && !reduceMotion ? 4 : 0), anchor: .bottom)
                                .animation(reduceMotion ? nil : .easeOut(duration: 0.11), value: exploring)
                                .overlay {
                                    Circle().trim(from: 0, to: progress)
                                        .stroke(palette.accent,
                                                style: StrokeStyle(lineWidth: 2, lineCap: .round))
                                        .rotationEffect(.degrees(-90))
                                        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: progress)
                                }
                        }
                        .buttonStyle(PaperPress())
                        .accessibilityLabel("Explore the Carpathians")
                        .accessibilityValue(exploring ? "Bullfinch and \(detailName) visible" : "Hidden")
                        .accessibilityHint("Shows or hides a bullfinch and \(detailName).")
                        .position(x: 180 * unit, y: 77 * unit)
                    }
                }
            }
            .frame(maxWidth: 360)
    }

    private func detail(_ name: String, width: CGFloat, x: CGFloat, y: CGFloat, unit: CGFloat) -> some View {
        Image(decorative: name)
            .resizable().scaledToFit()
            .frame(width: width * unit)
            .shadow(color: .black.opacity(0.22), radius: 1, y: 2)
            .opacity(exploring ? 1 : 0)
            .offset(x: exploring || reduceMotion ? 0 : (x < 180 ? 42 : -46) * unit,
                    y: exploring || reduceMotion ? 0 : 10 * unit)
            .position(x: x * unit, y: y * unit)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.18).delay(exploring ? 0.055 : 0), value: exploring)
            .allowsHitTesting(false)
    }
}

struct PaperPress: ButtonStyle {
    var flower = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.88 : 1)
            .offset(y: configuration.isPressed && !reduceMotion ? 2 : 0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.08), value: configuration.isPressed)
            .background(alignment: .topTrailing) {
                if flower { Blossom(pressed: configuration.isPressed).padding(.trailing, 56) }
            }
            .contentShape(Rectangle())
    }
}

private struct Blossom: View {
    let pressed: Bool
    @State private var raised = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Image(decorative: "Edelweiss")
            .resizable()
            .frame(width: 26, height: 32)
            .shadow(color: .black.opacity(0.25), radius: 1, y: 1)
            .rotationEffect(.degrees(raised ? 8 : 24), anchor: .bottom)
            .offset(y: raised ? -25 : 3)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.18).delay(raised ? 0.045 : 0), value: raised)
            .background(alignment: .topLeading) {
                Image(decorative: "Tip").resizable().frame(width: 18, height: 13)
                    .offset(x: -5, y: -9)
            }
            .allowsHitTesting(false)
            .task(id: pressed) {
                if pressed {
                    raised = true
                } else if raised {
                    // Let a quick tap finish the reveal without delaying the action.
                    try? await Task.sleep(for: .milliseconds(350))
                    if !Task.isCancelled { raised = false }
                }
            }
    }
}

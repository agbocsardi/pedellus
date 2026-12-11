import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let palette = Palette.forScheme(colorScheme)

        Group {
            switch model.session {
            case .pairing:
                PairingView()
            case .demo:
                ChatView()
            }
        }
        .environment(\.palette, palette)
        .tint(palette.accent)
        .background(palette.background.ignoresSafeArea())
    }
}

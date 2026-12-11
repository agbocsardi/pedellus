import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let palette = Palette.forScheme(colorScheme)

        Group {
            switch model.session {
            case .pairing:
                PairingView()
            case .demo, .live:
                ChatView()
            }
        }
        .environment(\.palette, palette)
        .tint(palette.accent)
        .background(palette.background.ignoresSafeArea())
        .task { if scenePhase == .active { model.activate() } }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                model.activate()
            case .background:
                model.suspend()
            case .inactive:
                break
            @unknown default:
                break
            }
        }
    }
}

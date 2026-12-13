import SwiftUI

/// The website's brass observer. Observer.svg has one column per AvatarState,
/// with a still frame on top and a short response below.
struct RobotAvatar: View {
    let state: AvatarState
    let smiling: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var response: AvatarState?

    var body: some View {
        GeometryReader { proxy in
            let side = min(proxy.size.width, proxy.size.height)
            let column = AvatarState.allCases.firstIndex(of: state) ?? 0
            Image(decorative: "Observer")
                .resizable()
                .frame(width: side * 6, height: side * 2)
                .offset(x: -side * CGFloat(column), y: response == state || (smiling && state == .idle) ? -side : 0)
                .frame(width: side, height: side, alignment: .topLeading)
                .clipped()
                .transaction { $0.animation = nil }
        }
        .task(id: reduceMotion ? nil : state) {
            response = nil
            guard !reduceMotion, case let .settle(duration) = AvatarCadence.forState(state).mode else { return }
            response = state
            try? await Task.sleep(for: .seconds(duration))
            if !Task.isCancelled { response = nil }
        }
        .accessibilityHidden(true)
    }
}

import SwiftUI

/// The one avatar call site for the shell.
///
/// Integration point: the separately built custom-avatar loader in
/// `ios/Features/Avatar` can replace `RobotAvatar` here once it lands. Callers
/// keep this view, the same `state`, and the same slot size; no view redesign
/// is needed. Until then the built-in robot is the fallback renderer.
struct AvatarView: View {
    let state: AvatarState

    var body: some View {
        RobotAvatar(state: state)
    }
}

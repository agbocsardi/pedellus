import SwiftUI

struct AvatarView: View {
    @Environment(AppModel.self) private var model
    let state: AvatarState
    var smiling = false

    var body: some View {
        CustomAvatarView(state: state, loader: model.avatarLoader) {
            RobotAvatar(state: state, smiling: smiling)
        }
        .id(model.avatarLoader?.origin)
    }
}

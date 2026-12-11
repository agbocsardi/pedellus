import SwiftUI

struct AvatarView: View {
    @Environment(AppModel.self) private var model
    let state: AvatarState

    var body: some View {
        CustomAvatarView(state: state, loader: model.avatarLoader) {
            RobotAvatar(state: state)
        }
        .id(model.avatarLoader?.origin)
    }
}

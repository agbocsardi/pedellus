import SwiftUI

/// The configured custom avatar, exactly as the PWA draws it: the state's hold
/// sprite, the optional accent sprite switched at the PWA's two-frame cadence,
/// and the app's own robot whenever there is no usable custom art.
///
/// The fallback is supplied by the caller so this module owns no robot drawing.
/// It is used before anything is loaded, when the manifest has no entry for the
/// state (or only an idle entry, which is used first), when a hold fails to load,
/// when its accent fails, and — for `error`/`offline` — after the one-shot settle.
public struct CustomAvatarView<Fallback: View>: View {
    private let state: AvatarState
    private let loader: CustomAvatarLoader?
    private let fallback: Fallback

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var artwork: [AvatarSpriteTarget: AvatarSpriteArtwork] = [:]
    @State private var failed: Set<AvatarSpriteTarget> = []
    @State private var accentVisible = false

    public init(
        state: AvatarState,
        loader: CustomAvatarLoader?,
        @ViewBuilder fallback: () -> Fallback
    ) {
        self.state = state
        self.loader = loader
        self.fallback = fallback()
    }

    public var body: some View {
        let sprite = loader?.manifest?.sprite(for: state)
        Group {
            if let sprite, let hold = artwork[sprite.hold], isUsable(sprite) {
                frames(sprite: sprite, hold: hold, accent: accentArtwork(for: sprite))
            } else {
                fallback
            }
        }
        .task(id: sprite) {
            await loadSprite()
        }
    }

    // MARK: States

    /// A failed hold or a failed accent falls back for this state, like the PWA's
    /// `onError` handler. The idle entry keeps working for other states.
    private func isUsable(_ sprite: AvatarSprite) -> Bool {
        guard !failed.contains(sprite.hold) else { return false }
        if let accent = sprite.accent { return !failed.contains(accent) }
        return true
    }

    private func accentArtwork(for sprite: AvatarSprite) -> AvatarSpriteArtwork? {
        guard let accent = sprite.accent, !failed.contains(accent) else { return nil }
        return artwork[accent]
    }

    // MARK: Loading

    private func loadSprite() async {
        guard let loader, let sprite = loader.manifest?.sprite(for: state) else { return }
        var targets = [sprite.hold]
        if let accent = sprite.accent { targets.append(accent) }

        for target in targets where artwork[target] == nil && !failed.contains(target) {
            guard let data = await loader.spriteData(for: target) else {
                failed.insert(target)
                continue
            }
            switch AvatarSpriteDecoder.decode(data, format: target.format) {
            case .artwork(let decoded):
                artwork[target] = decoded
            case .failed(let diagnostic):
                failed.insert(target)
                loader.report(diagnostic)
            }
        }
    }

    // MARK: Drawing

    @ViewBuilder
    private func frames(
        sprite: AvatarSprite,
        hold: AvatarSpriteArtwork,
        accent: AvatarSpriteArtwork?
    ) -> some View {
        ZStack {
            drawing(hold, target: sprite.hold)
                .opacity(accent != nil && accentVisible ? 0 : 1)
            if let accent, let target = sprite.accent {
                drawing(accent, target: target)
                    .opacity(accentVisible ? 1 : 0)
            }
        }
        .accessibilityHidden(true)
        .task(id: cadenceKey(sprite: sprite, hasAccent: accent != nil)) {
            await runCadence(hasAccent: accent != nil)
        }
    }

    @ViewBuilder
    private func drawing(_ artwork: AvatarSpriteArtwork, target: AvatarSpriteTarget) -> some View {
        switch artwork.content {
        case .raster(let image):
            Image(uiImage: image)
                .resizable()
                .interpolation(.high)
                .scaledToFit()
        case .vector(let source):
            AvatarSVGView(svg: source, onFailure: {
                failed.insert(target)
                loader?.report(.svgRenderFailed)
            })
                .id(target)
                .aspectRatio(1, contentMode: .fit)
        }
    }

    // MARK: Cadence

    /// The PWA remounts its frame element on state change, which restarts the
    /// animation; changing this key does the same here. Without an accent the
    /// PWA sets `data-animated="false"` and holds, which is this key + no task.
    private func cadenceKey(sprite: AvatarSprite, hasAccent: Bool) -> String {
        "\(state.rawValue)|\(sprite.hold.name)|\(sprite.accent?.name ?? "-")|\(hasAccent)|\(reduceMotion)"
    }

    /// `step-end` visibility: the hold is drawn for its slice, then the accent for
    /// its slice. Reduce Motion draws the hold only, as `prefers-reduced-motion`
    /// does in the PWA.
    private func runCadence(hasAccent: Bool) async {
        accentVisible = false
        guard hasAccent, !reduceMotion else { return }

        switch AvatarCadence.forState(state).mode {
        case .loop(let hold, let accent):
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(hold))
                guard !Task.isCancelled else { return }
                accentVisible = true
                try? await Task.sleep(for: .seconds(accent))
                guard !Task.isCancelled else { return }
                accentVisible = false
            }
        case .settle(let duration):
            accentVisible = true
            try? await Task.sleep(for: .seconds(duration))
            guard !Task.isCancelled else { return }
            accentVisible = false
        }
    }
}

public extension CustomAvatarView where Fallback == EmptyView {
    /// For slots that draw nothing of their own; the caller already supplies the
    /// robot where the avatar belongs.
    init(state: AvatarState, loader: CustomAvatarLoader?) {
        self.init(state: state, loader: loader) { EmptyView() }
    }
}

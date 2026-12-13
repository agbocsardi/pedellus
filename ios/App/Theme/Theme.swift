import SwiftUI

/// Semantic colors copied from `pwa/app/src/styles.css` (light and dark), plus
/// the derived values the PWA computes with `color-mix(in oklab, …)`.
struct Palette: Sendable {
    var background: Color
    var ink: Color
    var secondaryInk: Color
    var card: Color
    var muted: Color
    var border: Color
    let sidebar: Color
    var accent: Color
    var accentInk: Color
    let destructive: Color
    let amber: Color
    let bubble: Color
    let bubbleInk: Color
    let steel: Color
    let steelShine: Color
    let steelShade: Color
    let brass: Color
    let visor: Color
    let visorStroke: Color
    let avatarStroke: Color
    let glint: Color
    let alert: Color
    let shadow: Color

    static let light = Palette(
        background: Color(hex: 0xF7F6F3),
        ink: Color(hex: 0x22211E),
        secondaryInk: Color(hex: 0x6E6C64),
        card: Color(hex: 0xFFFFFF),
        muted: Color(hex: 0xECEBE5),
        border: Color(hex: 0xE3E1D9),
        sidebar: Color(hex: 0xF2F1EC),
        accent: Color(hex: 0x0E7A6A),
        accentInk: Color(hex: 0xFFFFFF),
        destructive: Color(hex: 0xB3403A),
        amber: Color(hex: 0x8C6519),
        bubble: Color(hex: 0x0E7A6A),
        bubbleInk: Color(hex: 0xFFFFFF),
        steel: Color(hex: 0xC3CFD4),
        steelShine: Color(hex: 0xEEF4F6),
        steelShade: Color(hex: 0x9AAFB9),
        brass: Color(hex: 0xD3A54E),
        visor: Color(hex: 0x172024),
        visorStroke: Color(hex: 0x22211E),
        avatarStroke: Color(hex: 0x22211E),
        glint: Color(hex: 0xF4FBF9),
        alert: Color(hex: 0xFA8474),
        shadow: Color(hex: 0x1E190F).opacity(0.08)
    )

    static let dark = Palette(
        background: Color(hex: 0x171917),
        ink: Color(hex: 0xEAE8E2),
        secondaryInk: Color(hex: 0x9A988F),
        card: Color(hex: 0x212422),
        muted: Color(hex: 0x2A2D2B),
        border: Color(hex: 0x2E322F),
        sidebar: Color(hex: 0x1D201E),
        accent: Color(hex: 0x4FBFA9),
        accentInk: Color(hex: 0x0F201B),
        destructive: Color(hex: 0xE0756E),
        amber: Color(hex: 0xD9AD55),
        bubble: Color(hex: 0x2B7D6F),
        bubbleInk: Color(hex: 0xF1FBF8),
        steel: Color(hex: 0x5B6C74),
        steelShine: Color(hex: 0x9FB3BB),
        steelShade: Color(hex: 0x43545E),
        brass: Color(hex: 0xC7983F),
        visor: Color(hex: 0x172024),
        visorStroke: Color(hex: 0x27343B),
        avatarStroke: Color(hex: 0xB9C5C9),
        glint: Color(hex: 0xF4FBF9),
        alert: Color(hex: 0xFA8474),
        shadow: Color.black.opacity(0.35)
    )

    static func forScheme(_ scheme: ColorScheme) -> Palette {
        scheme == .dark ? .dark : .light
    }

    /// `.avatar[data-state="offline"]` in the PWA.
    var offlineSteel: Color { steelShade.mixedOklab(with: muted, amount: 0.45) }

    /// The focused composer border: `accent 55%` mixed with the hairline.
    var focusedComposerBorder: Color { accent.mixedOklab(with: border, amount: 0.45) }

    /// An open owner question: `accent 6%` over the card surface.
    var openQuestionBackground: Color { accent.mixedOklab(with: card, amount: 0.94) }

    /// `.top` border: `line 70%` over the canvas.
    var headerRule: Color { border.opacity(0.7) }
}

// Pairing and navigation share the same colors. Keep conversation bubbles and avatar materials intact.
extension Palette {
    func forNavigation(_ scheme: ColorScheme) -> Palette {
        let colors = InvitationColors(scheme)
        var panel = self
        panel.background = colors.paper
        panel.card = colors.card
        panel.ink = colors.ink
        panel.secondaryInk = colors.secondary
        panel.border = colors.rule
        panel.accent = colors.moss
        panel.accentInk = colors.onMoss
        panel.muted = colors.moss.opacity(0.12)
        return panel
    }
}

struct InvitationColors {
    let paper: Color
    let card: Color
    let moss: Color
    let onMoss: Color
    let ink: Color
    let secondary: Color
    let rule: Color

    init(_ scheme: ColorScheme) {
        let night = scheme == .dark
        ink = Color(hex: night ? 0xFAF6E9 : 0x243529)
        secondary = Color(hex: night ? 0xBDC7B5 : 0x646A58)
        rule = Color(hex: night ? 0x4E6256 : 0xBFC1A9)
        paper = Color(hex: night ? 0x1D2924 : 0xFAF6E9)
        card = Color(hex: night ? 0x293831 : 0xFFFAEB)
        moss = Color(hex: night ? 0xB3CD98 : 0x48683D)
        onMoss = Color(hex: night ? 0x1D2924 : 0xFFFAEB)
    }
}

extension EnvironmentValues {
    @Entry var palette: Palette = .light
}

enum Typography {
    static let pairingTitle = Font.system(.title, design: .serif, weight: .medium)
    static let sheetTitle = Font.system(.title2, design: .serif, weight: .medium)
    static let headerTitle = Font.system(.headline, design: .rounded, weight: .semibold)
    static let prose = Font.system(.body, design: .default)
    static let caption = Font.system(.caption, design: .default)
    static let captionStrong = Font.system(.caption, design: .default, weight: .semibold)
    static let eyebrow = Font.system(.caption2, design: .default, weight: .semibold)
    static let code = Font.system(.footnote, design: .monospaced)
    static let codeCaption = Font.system(.caption2, design: .monospaced, weight: .semibold)
}

enum Layout {
    static let gutter: CGFloat = 16
    static let conversationMaxWidth: CGFloat = 704
    static let pairingMaxWidth: CGFloat = 420
}

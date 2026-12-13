import SwiftUI

/// Studio day and dusk colors, mirrored in `pwa/app/src/styles.css` (light and dark), plus
/// the derived values the PWA computes with `color-mix(in oklab, …)`.
struct Palette: Sendable {
    let background: Color
    let heading: Color
    let ink: Color
    let secondaryInk: Color
    let card: Color
    let muted: Color
    let border: Color
    let sidebar: Color
    let accent: Color
    let accentInk: Color
    let destructive: Color
    let amber: Color
    let bubble: Color
    let bubbleInk: Color
    let shadow: Color

    static let light = Palette(
        background: Color(hex: 0xFAF6E9),
        heading: Color(hex: 0x243529),
        ink: Color(hex: 0x34473B),
        secondaryInk: Color(hex: 0x646A58),
        card: Color(hex: 0xFFFAEB),
        muted: Color(hex: 0xE5E5D4),
        border: Color(hex: 0xBFC1A9),
        sidebar: Color(hex: 0xFFFAEB),
        accent: Color(hex: 0x48683D),
        accentInk: Color(hex: 0xFFFAEB),
        destructive: Color(hex: 0xB33328),
        amber: Color(hex: 0x904729),
        bubble: Color(hex: 0xDADCCA),
        bubbleInk: Color(hex: 0x34473B),
        shadow: Color(hex: 0x1E190F).opacity(0.08)
    )

    static let dark = Palette(
        background: Color(hex: 0x1D2924),
        heading: Color(hex: 0xFAF6E9),
        ink: Color(hex: 0xE7EBDC),
        secondaryInk: Color(hex: 0xBDC7B5),
        card: Color(hex: 0x293831),
        muted: Color(hex: 0x2F3D32),
        border: Color(hex: 0x4E6256),
        sidebar: Color(hex: 0x293831),
        accent: Color(hex: 0xB3CD98),
        accentInk: Color(hex: 0x1D2924),
        destructive: Color(hex: 0xFF8274),
        amber: Color(hex: 0xF0AC84),
        bubble: Color(hex: 0x374B40),
        bubbleInk: Color(hex: 0xE7EBDC),
        shadow: Color.black.opacity(0.35)
    )

    static func forScheme(_ scheme: ColorScheme) -> Palette {
        scheme == .dark ? .dark : .light
    }

    /// The focused composer border: `accent 55%` mixed with the hairline.
    var focusedComposerBorder: Color { accent.mixedOklab(with: border, amount: 0.45) }

    /// An open owner question: `accent 6%` over the card surface.
    var openQuestionBackground: Color { accent.mixedOklab(with: card, amount: 0.94) }

    /// `.top` border: `line 70%` over the canvas.
    var headerRule: Color { border.opacity(0.7) }
}

extension EnvironmentValues {
    @Entry var palette: Palette = .light
}

enum Typography {
    static let pairingTitle = Font.system(.title, design: .serif, weight: .semibold)
    static let sheetTitle = Font.system(.title2, design: .serif, weight: .semibold)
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

import SwiftUI

/// The PWA's semantic palette, resolved natively.
///
/// Values are copied from `pwa/app/src/styles.css`: the light and dark `:root`
/// blocks plus the chrome aliases for `--amber` and `--danger`. This is the only
/// place the conversation views name a color, so the app can swap the whole set
/// once through the `conversationAppearance` environment value.
public struct ConversationPalette: Sendable, Equatable {
    /// The page behind cards (`--bg` / `--color-background`).
    public var canvas: Color
    /// Card and sheet surfaces (`--card`).
    public var card: Color
    /// Primary text (`--ink` / `--color-foreground`).
    public var ink: Color
    /// Secondary text (`--muted-ink` / `--color-muted-foreground`).
    public var mutedInk: Color
    /// Hairlines and card borders (`--line` / `--color-border`).
    public var hairline: Color
    /// Moss accent (`--accent` / `--color-primary`).
    public var accent: Color
    /// Text and glyphs on accent fills (`--color-primary-foreground`).
    public var onAccent: Color
    /// Soft fills and pressed states (`--muted`).
    public var muted: Color
    /// Destructive actions (`--danger` / `--color-destructive`).
    public var danger: Color
    /// Unknown outcomes and scheduled work (`--amber`).
    public var amber: Color

    public init(
        canvas: Color,
        card: Color,
        ink: Color,
        mutedInk: Color,
        hairline: Color,
        accent: Color,
        onAccent: Color,
        muted: Color,
        danger: Color,
        amber: Color
    ) {
        self.canvas = canvas
        self.card = card
        self.ink = ink
        self.mutedInk = mutedInk
        self.hairline = hairline
        self.accent = accent
        self.onAccent = onAccent
        self.muted = muted
        self.danger = danger
        self.amber = amber
    }

    /// `prefers-color-scheme: light`.
    public static let light = ConversationPalette(
        canvas: .pwa(0xFAF6E9),
        card: .pwa(0xFFFAEB),
        ink: .pwa(0x34473B),
        mutedInk: .pwa(0x646A58),
        hairline: .pwa(0xBFC1A9),
        accent: .pwa(0x48683D),
        onAccent: .pwa(0xFFFAEB),
        muted: .pwa(0xE5E5D4),
        danger: .pwa(0xB33328),
        amber: .pwa(0x904729)
    )

    /// `prefers-color-scheme: dark`.
    public static let dark = ConversationPalette(
        canvas: .pwa(0x1D2924),
        card: .pwa(0x293831),
        ink: .pwa(0xE7EBDC),
        mutedInk: .pwa(0xBDC7B5),
        hairline: .pwa(0x4E6256),
        accent: .pwa(0xB3CD98),
        onAccent: .pwa(0x1D2924),
        muted: .pwa(0x2F3D32),
        danger: .pwa(0xFF8274),
        amber: .pwa(0xF0AC84)
    )

    /// `color-mix(in oklab, var(--accent) 6%, var(--card))`, the open question card's tint.
    ///
    /// Layered over `card` in sRGB rather than mixed in oklab: the same 6% accent,
    /// a hair cooler than the PWA's mix and never a new named color.
    public var openQuestionWash: Color { accent.opacity(0.06) }

    /// `color-mix(in oklab, var(--accent) 13%, transparent)`, a worker's kind disc.
    public var workerDiscWash: Color { accent.opacity(0.13) }

    /// `color-mix(in oklab, var(--amber) 16%, transparent)`, a scheduled job's kind disc.
    public var cronDiscWash: Color { amber.opacity(0.16) }

    /// `color-mix(in oklab, var(--muted) 45%, transparent)`, the expanded activity list.
    public var activityWash: Color { muted.opacity(0.45) }
}

/// The PWA's light and dark palettes as one appearance value.
///
/// The default is the PWA's own palette, so views look right with no wiring. A
/// supplied appearance replaces both schemes; views pick by the system
/// `colorScheme`, so a light/dark switch needs no app work.
public struct ConversationAppearance: Sendable, Equatable {
    public var light: ConversationPalette
    public var dark: ConversationPalette

    public init(light: ConversationPalette, dark: ConversationPalette) {
        self.light = light
        self.dark = dark
    }

    /// `pwa/app/src/styles.css`, light and dark.
    public static let pwa = ConversationAppearance(light: .light, dark: .dark)

    public func palette(for scheme: ColorScheme) -> ConversationPalette {
        scheme == .dark ? dark : light
    }
}

private struct ConversationAppearanceKey: EnvironmentKey {
    static let defaultValue = ConversationAppearance.pwa
}

extension EnvironmentValues {
    /// The palette the conversation feature views draw with.
    public var conversationAppearance: ConversationAppearance {
        get { self[ConversationAppearanceKey.self] }
        set { self[ConversationAppearanceKey.self] = newValue }
    }
}

extension View {
    /// Sets the palette for every conversation feature view below this one.
    public func conversationAppearance(_ appearance: ConversationAppearance) -> some View {
        environment(\.conversationAppearance, appearance)
    }
}

extension Color {
    /// One exact sRGB color from the PWA stylesheet, never a sampled or invented one.
    static func pwa(_ hex: UInt32) -> Color {
        Color(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: 1
        )
    }
}

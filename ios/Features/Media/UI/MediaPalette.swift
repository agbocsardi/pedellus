import SwiftUI

/// The PWA's semantic colours, so native media chrome matches the web app exactly.
///
/// Values are `pwa/app/src/styles.css`: light and forest dark. An app may inject its own
/// resolved palette instead (for example if its shell already owns the theme); these are
/// the only defaults, never an alternate palette.
public struct MediaPalette: Sendable, Equatable {
    public var background: Color
    public var card: Color
    public var foreground: Color
    public var muted: Color
    public var mutedForeground: Color
    public var border: Color
    public var primary: Color
    public var primaryForeground: Color
    public var bubble: Color
    public var bubbleInk: Color
    public var amber: Color
    public var destructive: Color

    public init(
        background: Color, card: Color, foreground: Color, muted: Color,
        mutedForeground: Color, border: Color, primary: Color, primaryForeground: Color,
        bubble: Color, bubbleInk: Color, amber: Color, destructive: Color
    ) {
        self.background = background
        self.card = card
        self.foreground = foreground
        self.muted = muted
        self.mutedForeground = mutedForeground
        self.border = border
        self.primary = primary
        self.primaryForeground = primaryForeground
        self.bubble = bubble
        self.bubbleInk = bubbleInk
        self.amber = amber
        self.destructive = destructive
    }

    /// Paper and moss, day.
    public static let pwaLight = MediaPalette(
        background: Color(mediaHex: 0xFAF6E9),
        card: Color(mediaHex: 0xFFFAEB),
        foreground: Color(mediaHex: 0x34473B),
        muted: Color(mediaHex: 0xE5E5D4),
        mutedForeground: Color(mediaHex: 0x646A58),
        border: Color(mediaHex: 0xBFC1A9),
        primary: Color(mediaHex: 0x48683D),
        primaryForeground: Color(mediaHex: 0xFFFAEB),
        bubble: Color(mediaHex: 0xDADCCA),
        bubbleInk: Color(mediaHex: 0x34473B),
        amber: Color(mediaHex: 0x904729),
        destructive: Color(mediaHex: 0xB33328)
    )

    /// Paper and moss, dusk.
    public static let pwaDark = MediaPalette(
        background: Color(mediaHex: 0x1D2924),
        card: Color(mediaHex: 0x293831),
        foreground: Color(mediaHex: 0xE7EBDC),
        muted: Color(mediaHex: 0x2F3D32),
        mutedForeground: Color(mediaHex: 0xBDC7B5),
        border: Color(mediaHex: 0x4E6256),
        primary: Color(mediaHex: 0xB3CD98),
        primaryForeground: Color(mediaHex: 0x1D2924),
        bubble: Color(mediaHex: 0x374B40),
        bubbleInk: Color(mediaHex: 0xE7EBDC),
        amber: Color(mediaHex: 0xF0AC84),
        destructive: Color(mediaHex: 0xFF8274)
    )

    /// The PWA palette for a system appearance, before any app injection.
    public static func resolved(_ scheme: ColorScheme) -> MediaPalette {
        scheme == .dark ? .pwaDark : .pwaLight
    }
}

private extension Color {
    init(mediaHex hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: 1
        )
    }
}

/// An app that already owns the PWA palette injects it here once; views fall back to the
/// exact light/dark constants above.
private struct MediaPaletteKey: EnvironmentKey {
    static let defaultValue: MediaPalette? = nil
}

public extension EnvironmentValues {
    var mediaPalette: MediaPalette? {
        get { self[MediaPaletteKey.self] }
        set { self[MediaPaletteKey.self] = newValue }
    }
}

public extension View {
    /// Inject the app's resolved palette (optional; the module's defaults are the PWA's).
    func mediaPalette(_ palette: MediaPalette?) -> some View {
        environment(\.mediaPalette, palette)
    }
}

/// Shared resolution used by every media view.
struct MediaPaletteReader<Content: View>: View {
    @Environment(\.mediaPalette) private var injected
    @Environment(\.colorScheme) private var scheme
    let content: (MediaPalette) -> Content

    init(@ViewBuilder content: @escaping (MediaPalette) -> Content) {
        self.content = content
    }

    var body: some View {
        content(injected ?? MediaPalette.resolved(scheme))
    }
}

import SwiftUI
import UIKit

/// A single sRGB color sample, used for exact `color-mix(in oklab, …)`.
struct ColorSample {
    var red: Double
    var green: Double
    var blue: Double
    var alpha: Double
}

extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: 1
        )
    }

    var sample: ColorSample {
        var red: CGFloat = 0
        var green: CGFloat = 0
        var blue: CGFloat = 0
        var alpha: CGFloat = 0
        guard UIColor(self).getRed(&red, green: &green, blue: &blue, alpha: &alpha) else {
            return ColorSample(red: 0, green: 0, blue: 0, alpha: 1)
        }
        return ColorSample(
            red: Double(red), green: Double(green), blue: Double(blue), alpha: Double(alpha)
        )
    }

    /// Blends toward `other` using oklab, matching CSS `color-mix(in oklab, …)`.
    /// `amount` is the proportion of `other` (0…1).
    func mixedOklab(with other: Color, amount: Double) -> Color {
        let t = min(max(amount, 0), 1)
        let a = sample
        let b = other.sample
        let mixed = Oklab(a).mixed(with: Oklab(b), amount: t)
        let rgb = mixed.sRGB
        return Color(
            .sRGB,
            red: rgb.red,
            green: rgb.green,
            blue: rgb.blue,
            opacity: a.alpha * (1 - t) + b.alpha * t
        )
    }
}

/// The small subset of the OKLab conversion needed for exact PWA color mixing.
private struct Oklab {
    var l: Double
    var a: Double
    var b: Double

    init(l: Double, a: Double, b: Double) {
        self.l = l
        self.a = a
        self.b = b
    }

    init(_ color: ColorSample) {
        let red = Self.linear(color.red)
        let green = Self.linear(color.green)
        let blue = Self.linear(color.blue)

        let lc = 0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue
        let mc = 0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue
        let sc = 0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue

        let lRoot = cbrt(lc)
        let mRoot = cbrt(mc)
        let sRoot = cbrt(sc)

        l = 0.2104542553 * lRoot + 0.7936177850 * mRoot - 0.0040720468 * sRoot
        a = 1.9779984951 * lRoot - 2.4285922050 * mRoot + 0.4505937099 * sRoot
        b = 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.8086757660 * sRoot
    }

    func mixed(with other: Oklab, amount: Double) -> Oklab {
        Oklab(
            l: l + (other.l - l) * amount,
            a: a + (other.a - a) * amount,
            b: b + (other.b - b) * amount
        )
    }

    var sRGB: ColorSample {
        let lRoot = l + 0.3963377774 * a + 0.2158037573 * b
        let mRoot = l - 0.1055613458 * a - 0.0638541728 * b
        let sRoot = l - 0.0894841775 * a - 1.2914855480 * b

        let lc = lRoot * lRoot * lRoot
        let mc = mRoot * mRoot * mRoot
        let sc = sRoot * sRoot * sRoot

        let r = 4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc
        let g = -1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc
        let b = -0.0041960863 * lc - 0.7034186147 * mc + 1.7076147010 * sc

        return ColorSample(
            red: Self.gamma(r), green: Self.gamma(g), blue: Self.gamma(b), alpha: 1
        )
    }

    private static func linear(_ channel: Double) -> Double {
        channel <= 0.04045 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
    }

    private static func gamma(_ channel: Double) -> Double {
        let clamped = min(max(channel, 0), 1)
        return clamped <= 0.0031308
            ? 12.92 * clamped
            : 1.055 * pow(clamped, 1 / 2.4) - 0.055
    }
}

// Bounds and pure field validators from pwa/protocol/v2.ts (normative text: v2.md).
// Every check here mirrors the TypeScript validator of the same name, including the
// UTF-16 vs code-point distinction: lengths that v2.ts measures with `.length` are
// UTF-16 units, lengths it measures with `Array.from(...).length` are code points.

import Foundation

public enum Wire {
    /// `LIMITS` in v2.ts. Only the bounds this client needs to enforce are restated.
    public enum Limit {
        public static let frameBytes = 262_144
        public static let sendTextChars = 16_000
        public static let replayBatch = 500
        public static let threadTitleChars = 80
        public static let maxListedArchivedThreads = 200
        public static let pairCodeChars = 8
        public static let labelMinChars = 1
        public static let labelMaxChars = 40
        public static let agentNameMaxChars = 40
        public static let controlArgsChars = 1_000
        public static let maxMessageParts = 64
        public static let threadTitleQueryChars = 80
        public static let questionPromptChars = 500
        public static let questionLabelChars = 60
        public static let questionDescriptionChars = 200
        public static let maxListedTasks = 50
        public static let taskTitleChars = 120
        public static let taskDetailChars = 200
        public static let maxActivitySteps = 50
        public static let activityToolChars = 64
        public static let activityStepIdChars = 64
        public static let maxAttachments = 10
        public static let maxOpenThreads = 50
        public static let maxPresets = 50
        public static let presetNameChars = 80
        public static let presetModelChars = 240
        public static let presetLabelChars = 40
        public static let threadBadgeEmojiChars = 8
        public static let threadBadgeVerbChars = 32
        public static let uploadNameChars = 120
        public static let pushEndpointChars = 2_048
        public static let pushP256dhChars = 128
        public static let pushAuthChars = 64
        /// Largest cursor: a positive JavaScript-safe integer.
        public static let maxCursor: Int64 = 9_007_199_254_740_991
    }

    /// `PAIR_ALPHABET`: no `I`/`O`, case-insensitive input.
    public static let pairAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

    /// `CLOSE` in v2.ts: the close codes the gateway uses on its sockets.
    public enum Close {
        public static let normal = 1_000
        /// A protocol violation (bad JSON, unknown op, oversize frame).
        public static let protocolViolation = 4_400
        /// Not paired or the device was revoked: drop to pairing.
        public static let unauthorized = 4_401
        /// Voice calls not configured on this gateway.
        public static let voiceUnavailable = 4_404
        /// A newer stream or call replaced this one.
        public static let replaced = 4_409
        /// Unsupported protocol version: show the update prompt.
        public static let version = 4_426
    }

    /// `REACTIONS`, in the palette's order.
    public static let reactions: [String] = ["👍", "👎", "❤️", "😂", "🤔", "🎉"]

    public static let mainThread = "main"

    public static func isReaction(_ value: String) -> Bool { reactions.contains(value) }

    /// A durable cursor: a positive JavaScript-safe integer.
    public static func isCursor(_ value: Int64) -> Bool {
        value > 0 && value <= Limit.maxCursor
    }

    /// `[A-Za-z0-9_-]{1,64}`: request ids and idempotency keys.
    public static func validId(_ value: String) -> Bool {
        guard (1...64).contains(value.utf16.count) else { return false }
        return value.unicodeScalars.allSatisfy(isIdScalar)
    }

    /// `main` or `t_` + 1–40 ids chars.
    public static func validThreadId(_ value: String) -> Bool {
        if value == mainThread { return true }
        guard value.hasPrefix("t_") else { return false }
        let rest = value.dropFirst(2)
        guard (1...40).contains(rest.utf16.count) else { return false }
        return rest.unicodeScalars.allSatisfy(isIdScalar)
    }

    /// A thread title: 1–80 code points, not blank, no C, Zl or Zp character.
    public static func validThreadTitle(_ value: String) -> Bool {
        guard value.unicodeScalars.count <= Limit.threadTitleChars else { return false }
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return !value.unicodeScalars.contains { isCategoryC($0) || isLineOrParagraphSeparator($0) }
    }

    /// A device label: 1–40 UTF-16 units, BMP printable, no bidi control, no edge whitespace.
    public static func validDeviceLabel(_ value: String) -> Bool {
        let length = value.utf16.count
        guard length >= Limit.labelMinChars, length <= Limit.labelMaxChars else { return false }
        guard value.trimmingCharacters(in: .whitespacesAndNewlines) == value else { return false }
        return value.unicodeScalars.allSatisfy { isPrintableBMP($0) && !isBidi($0) }
    }

    /// `hello.agent`: 1–40 UTF-16 units, BMP printable, no bidi control, not blank.
    public static func validAgentName(_ value: String) -> Bool {
        let length = value.utf16.count
        guard length > 0, length <= Limit.agentNameMaxChars else { return false }
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return value.unicodeScalars.allSatisfy { isPrintableBMP($0) && !isBidi($0) }
    }

    /// A preset `name` or `model`: 1–`max` UTF-16 units, no whitespace, control or bidi control.
    public static func validPresetToken(_ value: String, max: Int) -> Bool {
        let length = value.utf16.count
        guard length > 0, length <= max else { return false }
        return value.unicodeScalars.allSatisfy {
            !isWhitespaceOrBOM($0) && !isControlOrDel($0) && !isBidi($0)
        }
    }

    /// `[a-z][a-z0-9_-]{0,22}`: a command name the gateway advertises.
    public static func validCommandName(_ value: String) -> Bool {
        let scalars = Array(value.unicodeScalars)
        guard let first = scalars.first, (0x61...0x7A).contains(first.value) else { return false }
        guard scalars.count <= 23 else { return false }
        return scalars.allSatisfy { scalar in
            (0x61...0x7A).contains(scalar.value) || (0x30...0x39).contains(scalar.value)
                || scalar == "-" || scalar == "_"
        }
    }

    /// `w:` or `c:` then 1–80 ids chars.
    public static func validTaskId(_ value: String) -> Bool {
        guard value.hasPrefix("w:") || value.hasPrefix("c:") else { return false }
        let rest = value.dropFirst(2)
        guard (1...80).contains(rest.utf16.count) else { return false }
        return rest.unicodeScalars.allSatisfy(isIdScalar)
    }

    /// `f_` then 22 ids chars.
    public static func validUploadId(_ value: String) -> Bool {
        guard value.hasPrefix("f_") else { return false }
        let rest = value.dropFirst(2)
        guard rest.utf16.count == 22 else { return false }
        return rest.unicodeScalars.allSatisfy(isIdScalar)
    }

    /// Ten lowercase hex digits.
    public static func validQuestionId(_ value: String) -> Bool {
        guard value.utf16.count == 10 else { return false }
        return value.unicodeScalars.allSatisfy { (0x30...0x39).contains($0.value) || (0x61...0x66).contains($0.value) }
    }

    /// One pairing code as typed: upper-cased, anything outside the alphabet dropped, bounded.
    public static func normalizePairCode(_ input: String) -> String {
        let upper = input.uppercased()
        let kept = String(upper.unicodeScalars.filter { Wire.pairAlphabet.unicodeScalars.contains($0) })
        return truncate(kept, utf16: Limit.pairCodeChars)
    }

    /// Exactly 8 characters of the pairing alphabet.
    public static func validPairCode(_ value: String) -> Bool {
        guard value.utf16.count == Limit.pairCodeChars else { return false }
        return value.unicodeScalars.allSatisfy { Wire.pairAlphabet.unicodeScalars.contains($0) }
    }

    /// A push endpoint: `https:` on port 443, a dotted public DNS name, no userinfo.
    public static func validPushEndpoint(_ value: String) -> Bool {
        guard value.utf16.count <= Limit.pushEndpointChars,
              let url = URL(string: value), url.scheme?.lowercased() == "https" else { return false }
        guard url.user == nil, url.password == nil else { return false }
        if let port = url.port, port != 443 { return false }
        guard let host = url.host, host.contains(".") else { return false }
        let lower = host.lowercased()
        if lower == "localhost" || lower.hasSuffix(".local") { return false }
        // No IP literal: every label of a DNS name holds a letter.
        if lower.unicodeScalars.allSatisfy({ (0x30...0x39).contains($0.value) || $0 == "." || $0 == ":" }) {
            return false
        }
        return true
    }

    // -- Scalar predicates ---------------------------------------------------------------------

    static func isIdScalar(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return (0x41...0x5A).contains(value) || (0x61...0x7A).contains(value)
            || (0x30...0x39).contains(value) || scalar == "-" || scalar == "_"
    }

    /// `[\u202a-\u202e\u2066-\u2069]`.
    static func isBidi(_ scalar: Unicode.Scalar) -> Bool {
        (0x202A...0x202E).contains(scalar.value) || (0x2066...0x2069).contains(scalar.value)
    }

    /// `PRINTABLE`: U+0020–U+007E and U+00A0–U+FFFF, i.e. BMP only.
    static func isPrintableBMP(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return (0x20...0x7E).contains(value) || (0xA0...0xFFFF).contains(value)
    }

    /// U+0000–U+001F, U+007F–U+009F.
    static func isControlOrDel(_ scalar: Unicode.Scalar) -> Bool {
        (0x00...0x1F).contains(scalar.value) || (0x7F...0x9F).contains(scalar.value)
    }

    /// `\s` in v2.ts, plus U+FEFF (which JavaScript counts as whitespace).
    static func isWhitespaceOrBOM(_ scalar: Unicode.Scalar) -> Bool {
        if scalar.value == 0xFEFF { return true }
        return CharacterSet.whitespacesAndNewlines.contains(scalar)
    }

    /// Unicode category C: control, format, surrogate, private use, unassigned.
    static func isCategoryC(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .control, .format, .surrogate, .privateUse, .unassigned: return true
        default: return false
        }
    }

    static func isLineOrParagraphSeparator(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return value == 0x2028 || value == 0x2029
    }

    /// Prefix of at most `max` UTF-16 units, never splitting a scalar (v2.ts `slice` on ids).
    public static func truncate(_ value: String, utf16 max: Int) -> String {
        guard value.utf16.count > max else { return value }
        var result = ""
        var units = 0
        for character in value {
            let width = String(character).utf16.count
            if units + width > max { break }
            result.append(character)
            units += width
        }
        return result
    }
}

import Foundation
import UniformTypeIdentifiers

/// Name rules for picks, uploads and recorded notes. A name is untrusted metadata,
/// never a path: it is bounded, stripped of separators/control characters and encoded
/// before it may travel in `X-Filename`.
public enum MediaName {
    /// Printable fallbacks when a pick has no usable name.
    public static func fallback(for mimeType: String, isImage: Bool = false) -> String {
        switch MediaKind.kindFromType(mimeType) {
        case .image:
            return "Image"
        case .audio:
            return "Audio"
        default:
            return isImage ? "Image" : "File"
        }
    }

    /// A bounded, displayable name: no path separators, no control characters, no
    /// leading dots, 1…`limit` characters. Falls back rather than returning "".
    public static func bounded(_ name: String, mimeType: String, limit: Int = MediaLimits.standard.uploadNameCharacters) -> String {
        var cleaned = String()
        for scalar in name.unicodeScalars {
            switch scalar {
            case "\u{0000}"..."\u{001F}", "\u{007F}":
                continue
            case "/", "\\":
                cleaned.append("-")
            default:
                cleaned.unicodeScalars.append(scalar)
            }
        }
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix(".") { cleaned.removeFirst() }
        if cleaned.isEmpty || cleaned == "-" {
            cleaned = fallback(for: mimeType)
        }
        if cleaned.count > limit {
            let extensionPart = (cleaned as NSString).pathExtension
            if !extensionPart.isEmpty, extensionPart.count < limit / 2 {
                let suffix = "." + extensionPart
                let room = limit - suffix.count
                cleaned = String(cleaned.prefix(max(1, room))) + suffix
            } else {
                cleaned = String(cleaned.prefix(limit))
            }
        }
        return cleaned
    }

    /// Percent-encoded UTF-8 for `X-Filename`, matching JavaScript's `encodeURIComponent`
    /// (ASCII alphanumerics plus `-_.!~*'()` survive). Returns nil for a name the gateway
    /// would refuse (empty, over the character bound, or unencodable).
    public static func xFilename(_ name: String, limit: Int = MediaLimits.standard.uploadNameCharacters) -> String? {
        let characters = Array(name)
        guard !characters.isEmpty, characters.count <= limit else { return nil }
        guard !characters.contains(where: { $0.isNewline }) else { return nil }
        var allowed = CharacterSet()
        allowed.insert(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        guard let encoded = name.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        // `addingPercentEncoding` returns nil on unpaired surrogates; ASCII here anyway.
        return encoded.allSatisfy { $0.isASCII } ? encoded : nil
    }

    /// A stable extension per container, so what the app sent is what the gateway serves.
    public static func fileExtension(for mimeType: String) -> String {
        let type = mimeType.lowercased()
        if type.contains("mp4") || type.contains("m4a") || type.contains("aac") { return "m4a" }
        if type.contains("webm") { return "webm" }
        if type.contains("ogg") || type.contains("opus") { return "ogg" }
        if type.contains("wav") { return "wav" }
        if type.contains("mpeg") || type.contains("mp3") { return "mp3" }
        if type.hasPrefix("image/png") { return "png" }
        if type.hasPrefix("image/jpeg") { return "jpg" }
        if type.hasPrefix("image/gif") { return "gif" }
        if type.hasPrefix("image/webp") { return "webp" }
        if type.hasPrefix("image/heic") { return "heic" }
        if type.hasPrefix("image/svg") { return "svg" }
        if type.hasPrefix("text/html") { return "html" }
        if type.hasPrefix("application/pdf") { return "pdf" }
        if type.hasPrefix("text/plain") { return "txt" }
        return "dat"
    }

    /// `Voice note 14:32.m4a`, ASCII wall-clock, bounded like any upload name. The PWA's
    /// label recognition relies on this exact shape (`pwa/app/src/voice/recorder.ts`).
    public static func voiceNote(at date: Date, mimeType: String = "audio/mp4", calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        let hour = String(format: "%02d", parts.hour ?? 0)
        let minute = String(format: "%02d", parts.minute ?? 0)
        let name = "Voice note \(hour):\(minute).\(fileExtension(for: mimeType))"
        return String(name.prefix(MediaLimits.standard.uploadNameCharacters))
    }

    /// A recorder-made name (`Voice note 14:32.m4a`): its label is the kind, not the timestamp.
    public static func isVoiceNoteName(_ name: String) -> Bool {
        guard let regex = voiceNotePattern else { return false }
        let range = NSRange(name.startIndex..<name.endIndex, in: name)
        return regex.firstMatch(in: name, options: [], range: range) != nil
    }

    /// The name a voice-note row shows: `Voice note` for the recorder's own names.
    public static func displayName(_ name: String) -> String {
        isVoiceNoteName(name) ? "Voice note" : bounded(name, mimeType: mimeType(forName: name))
    }

    /// Best-effort MIME type from a name, for display and file extensions only.
    public static func mimeType(forName name: String) -> String {
        let ext = (name as NSString).pathExtension
        guard !ext.isEmpty, let type = UTType(filenameExtension: ext),
              let mime = type.preferredMIMEType else { return "application/octet-stream" }
        return mime
    }

    private static let voiceNotePattern = try? NSRegularExpression(
        pattern: #"^Voice note \d{2}:\d{2}(\.[a-z0-9]+)?$"#,
        options: [.caseInsensitive]
    )
}

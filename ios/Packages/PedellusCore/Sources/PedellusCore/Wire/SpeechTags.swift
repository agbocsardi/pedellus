import Foundation

/// Hides the inline speech tags the gateway's TTS speaks (`[emotion=calm]`,
/// `[pace=slow]`, `[laugh]`) outside code spans and fenced code blocks. Durable text
/// keeps the tags; only rendering strips them. Ported from pwa/app/src/store/speech-tags.ts.
public enum SpeechTags {
    public static let emotions: [String] = [
        "amused", "angry", "anxious", "apologetic", "appreciative", "assertive", "bored", "calm", "confident",
        "confused", "critical", "curious", "determined", "disappointed", "disgusted", "excited", "frustrated",
        "grateful", "happy", "hopeful", "playful", "proud", "reflective", "resigned", "sad", "sarcastic",
        "skeptical", "somber", "surprised", "tense", "tired", "urgent", "warm", "wistful",
    ]
    public static let paces: [String] = ["very-slow", "slow", "moderate", "fast", "very-fast"]
    public static let sounds: [String] = [
        "um", "uh", "laugh", "breath", "sigh", "gasp", "sniff", "cough", "throat clearing", "yawn", "chuckle",
        "laugh hard", "gasping",
    ]

    /// Every accepted tag body, lower-cased, including the brackets.
    private static let tags: Set<String> = {
        var out = Set<String>()
        for emotion in emotions { out.insert("[emotion=\(emotion)]") }
        for pace in paces { out.insert("[pace=\(pace)]") }
        for sound in sounds { out.insert("[\(sound)]") }
        return out
    }()

    public static func strip(from markdown: String) -> String {
        guard markdown.contains("[") else { return markdown }
        var out = ""
        var prose = ""
        var fence: (character: Character, length: Int)?
        for line in lines(of: markdown) {
            if let open = fence {
                out += line
                if let run = closingFence(line), run.character == open.character, run.length >= open.length {
                    fence = nil
                }
                continue
            }
            if let run = openingFence(line) {
                out += stripProse(prose) + line
                prose = ""
                fence = run
                continue
            }
            prose += line
        }
        return out + stripProse(prose)
    }

    // -- Lines and fences ------------------------------------------------------------------

    /// Lines with their trailing newline, like JS `match(/[^\n]*\n|[^\n]+/g)`.
    private static func lines(of text: String) -> [String] {
        var out: [String] = []
        var current = ""
        for character in text {
            current.append(character)
            if character == "\n" {
                out.append(current)
                current = ""
            }
        }
        if !current.isEmpty { out.append(current) }
        return out
    }

    /// A fence opening at a line start, after any blockquote and list-item prefixes.
    private static func openingFence(_ line: String) -> (character: Character, length: Int)? {
        let characters = Array(line)
        var index = 0
        while true {
            var cursor = index
            while cursor < characters.count, characters[cursor] == " " || characters[cursor] == "\t" { cursor += 1 }
            guard cursor < characters.count else { return nil }
            if characters[cursor] == ">" {
                index = cursor + 1
                continue
            }
            if let afterMarker = listMarkerEnd(characters, at: cursor) {
                index = afterMarker
                continue
            }
            // Skip indentation, then require a run of at least three backticks or tildes.
            var runStart = cursor
            while runStart < characters.count, characters[runStart] == " " || characters[runStart] == "\t" {
                runStart += 1
            }
            guard runStart < characters.count,
                  characters[runStart] == "`" || characters[runStart] == "~" else { return nil }
            let character = characters[runStart]
            var runEnd = runStart
            while runEnd < characters.count, characters[runEnd] == character { runEnd += 1 }
            guard runEnd - runStart >= 3 else { return nil }
            return (character, runEnd - runStart)
        }
    }

    /// After a `[-*+]` or up-to-nine-digit `1.`/`1)` marker and its required following space,
    /// or `nil` when the text at `start` is not a list marker.
    private static func listMarkerEnd(_ characters: [Character], at start: Int) -> Int? {
        var cursor = start
        if characters[cursor] == "-" || characters[cursor] == "*" || characters[cursor] == "+" {
            cursor += 1
        } else {
            var digits = 0
            while cursor < characters.count, characters[cursor].isNumber, digits < 10 {
                cursor += 1
                digits += 1
            }
            guard (1...9).contains(digits), cursor < characters.count,
                  characters[cursor] == "." || characters[cursor] == ")" else { return nil }
            cursor += 1
        }
        guard cursor < characters.count, characters[cursor] == " " || characters[cursor] == "\t" else { return nil }
        return cursor
    }

    /// A closing fence: any blockquote prefixes and indentation, a run of ticks or tildes,
    /// then only whitespace.
    private static func closingFence(_ line: String) -> (character: Character, length: Int)? {
        let characters = Array(line)
        var cursor = 0
        while cursor < characters.count, characters[cursor] == " " || characters[cursor] == "\t" { cursor += 1 }
        while cursor < characters.count, characters[cursor] == ">" {
            cursor += 1
            while cursor < characters.count, characters[cursor] == " " || characters[cursor] == "\t" { cursor += 1 }
        }
        guard cursor < characters.count, characters[cursor] == "`" || characters[cursor] == "~" else { return nil }
        let character = characters[cursor]
        var end = cursor
        while end < characters.count, characters[end] == character { end += 1 }
        guard characters[end...].allSatisfy({ $0 == " " || $0 == "\t" || $0 == "\n" }) else { return nil }
        return (character, end - cursor)
    }

    // -- Prose -----------------------------------------------------------------------------

    private static func stripProse(_ text: String) -> String {
        guard text.contains("[") else { return text }
        let characters = Array(text)
        let codeSpans = codeSpanRanges(characters)
        var out = ""
        var emitted = 0
        var index = 0
        while index < characters.count {
            if let span = codeSpans[index] {
                out += String(characters[emitted..<span.lowerBound])
                out += String(characters[span])
                emitted = span.upperBound
                index = span.upperBound
                continue
            }
            guard let run = tagRun(characters, at: index) else {
                index += 1
                continue
            }
            // The match starts at the indentation before the tag and ends after the spaces following it.
            var beforeStart = index
            while beforeStart > emitted, characters[beforeStart - 1] == " " || characters[beforeStart - 1] == "\t" {
                beforeStart -= 1
            }
            out += String(characters[emitted..<beforeStart])
            var after = run
            while after < characters.count, characters[after] == " " || characters[after] == "\t" { after += 1 }
            let previous = beforeStart > 0 ? characters[beforeStart - 1] : nil
            let next = after < characters.count ? characters[after] : nil
            if previous == nil || previous == "\n" {
                // A line start: the indentation stays.
                out += String(characters[beforeStart..<index])
            } else if next == nil || next == "\n" || isTrailingPunctuation(next) {
                // Nothing to leave behind.
            } else if beforeStart != index || after != run {
                out += " "
            }
            emitted = after
            index = after
        }
        out += String(characters[emitted...])
        return out
    }

    /// A run of one or more tags at `index`, ending after the last tag; `nil` when none starts there.
    private static func tagRun(_ characters: [Character], at index: Int) -> Int? {
        var cursor = index
        var matched = false
        while cursor < characters.count, characters[cursor] == "[" {
            var end = cursor + 1
            while end < characters.count, characters[end] != "]" {
                if characters[end] == "\n" { return matched ? cursor : nil }
                end += 1
            }
            guard end < characters.count else { return matched ? cursor : nil }
            let tag = String(characters[cursor...end]).lowercased()
            guard tags.contains(tag) else { return matched ? cursor : nil }
            matched = true
            cursor = end + 1
        }
        return matched ? cursor : nil
    }

    private static func isTrailingPunctuation(_ character: Character?) -> Bool {
        guard let character else { return false }
        return ".,!?;:…)]".contains(character)
    }

    /// Code spans as character ranges: a run of `k` backticks closed by the next run of
    /// exactly `k` backticks. An unmatched run is plain prose, as in the TypeScript regex.
    private static func codeSpanRanges(_ characters: [Character]) -> [Int: Range<Int>] {
        var ranges: [Int: Range<Int>] = [:]
        var index = 0
        while index < characters.count {
            guard characters[index] == "`" else {
                index += 1
                continue
            }
            var openEnd = index
            while openEnd < characters.count, characters[openEnd] == "`" { openEnd += 1 }
            let width = openEnd - index
            var close = openEnd
            var closed: Int?
            while close < characters.count {
                guard characters[close] == "`" else {
                    close += 1
                    continue
                }
                var runEnd = close
                while runEnd < characters.count, characters[runEnd] == "`" { runEnd += 1 }
                if runEnd - close == width {
                    closed = runEnd
                    break
                }
                close = runEnd
            }
            if let closed {
                ranges[index] = index..<closed
                index = closed
            } else {
                index = openEnd
            }
        }
        return ranges
    }
}

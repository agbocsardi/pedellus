import SwiftUI

/// Inline-level Markdown (emphasis, strong, inline code, links) with the app's
/// styling, plus the link policy the chat applies to model output.
enum MarkdownInline {
    private static let inlineCodeFont = Font.system(.subheadline, design: .monospaced)

    /// Parses inline Markdown and styles it: inline code in the monospaced face on
    /// the muted surface, links kept only when they point at the open web.
    static func attributed(_ markdown: String, palette: Palette) -> AttributedString {
        guard !markdown.isEmpty else { return AttributedString() }
        var text = parse(markdown)

        let runs = text.runs.map { run in
            (range: run.range, link: run.link, isCode: run.inlinePresentationIntent?.contains(.code) ?? false)
        }
        for run in runs {
            if run.isCode {
                text[run.range].font = inlineCodeFont
                text[run.range].backgroundColor = palette.muted
            }
            if let link = run.link, !isSafeLink(link) {
                // A model can emit any scheme; drop the link but keep the words.
                text[run.range].link = URL?.none
            }
        }
        return text
    }

    /// Link targets the chat will hand to the system browser. Anything else in a
    /// model response (custom schemes, file paths) is shown but not tappable.
    static func isSafeLink(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https" || scheme == "mailto"
    }

    /// The text of an inline run without its markers, for accessibility labels.
    static func plainText(_ markdown: String) -> String {
        String(parse(markdown).characters)
    }

    /// Partial results are kept so emphasis that has not finished streaming still
    /// reads as text rather than escaping as literal asterisks.
    private static func parse(_ markdown: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        if let parsed = try? AttributedString(markdown: markdown, options: options) {
            return parsed
        }
        return AttributedString(markdown)
    }
}

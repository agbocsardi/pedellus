import Foundation

/// How strongly a block's text is drawn: ordinary prose, or the muted tone the
/// PWA uses inside quotes.
enum MarkdownInk {
    case primary
    case secondary
}

/// One block-level element of assistant prose, produced by `MarkdownBlock.parse`.
enum MarkdownBlock: Equatable {
    case paragraph(String)
    case heading(level: Int, text: String)
    case list([MarkdownListItem])
    case quote([MarkdownBlock])
    case rule
    case table(MarkdownTable)
    case code(language: String, code: String)
}

/// One list line. Items of every nesting depth and kind live in a single block so
/// a bullet can sit under a numbered step without splitting the list.
struct MarkdownListItem: Equatable {
    var ordered: Bool
    var number: Int
    var depth: Int
    var text: String

    var marker: String {
        ordered ? "\(number)." : "\u{2022}"
    }
}

extension MarkdownBlock {
    /// Parses the Markdown the companion actually sends. Input that is still
    /// arriving (an unterminated fence, a table mid-header) renders what exists
    /// instead of failing or showing raw markers.
    static func parse(_ source: String) -> [MarkdownBlock] {
        var parser = MarkdownParser(lines: normalisedLines(source))
        return parser.parseBlocks()
    }

    private static func normalisedLines(_ source: String) -> [String] {
        source
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
    }
}

private struct MarkdownListMarker {
    let indent: Int
    let ordered: Bool
    let number: Int
    let text: String
}

private struct MarkdownParser {
    struct Fence {
        let character: Character
        let length: Int
        let language: String
    }

    let lines: [String]
    var index = 0
    var quoteDepth = 0

    init(lines: [String]) {
        self.lines = lines
    }

    mutating func parseBlocks() -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []

        func flush() {
            guard !paragraph.isEmpty else { return }
            let text = MarkdownParser.paragraphText(paragraph)
            if !text.isEmpty {
                blocks.append(.paragraph(text))
            }
            paragraph = []
        }

        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                flush()
                index += 1
                continue
            }

            if let fence = MarkdownParser.fenceOpening(line) {
                flush()
                blocks.append(.code(language: fence.language, code: consumeFence(fence)))
                continue
            }

            if let heading = MarkdownParser.heading(trimmed) {
                flush()
                if !heading.text.isEmpty {
                    blocks.append(.heading(level: heading.level, text: heading.text))
                }
                index += 1
                continue
            }

            if MarkdownParser.isRule(trimmed) {
                flush()
                blocks.append(.rule)
                index += 1
                continue
            }

            if let table = table(startingAt: index) {
                flush()
                blocks.append(.table(table))
                continue
            }

            if quoteDepth < 8, trimmed.hasPrefix(">") {
                flush()
                blocks.append(.quote(consumeQuote()))
                continue
            }

            if let marker = MarkdownParser.listMarker(line) {
                flush()
                blocks.append(.list(consumeList(first: marker)))
                continue
            }

            paragraph.append(MarkdownParser.paragraphPiece(line))
            index += 1
        }

        flush()
        return blocks
    }

    // MARK: - Blocks

    /// Consumes a fenced code block. A fence that never closes (text still
    /// streaming) keeps the lines that arrived.
    mutating func consumeFence(_ fence: Fence) -> String {
        index += 1
        var code: [String] = []
        while index < lines.count {
            let line = lines[index]
            if MarkdownParser.isFenceClose(line, fence: fence) {
                index += 1
                break
            }
            code.append(line)
            index += 1
        }
        return code.joined(separator: "\n")
    }

    /// A run of `>` lines, parsed as blocks of its own so quotes can hold lists,
    /// code and nested quotes.
    mutating func consumeQuote() -> [MarkdownBlock] {
        var inner: [String] = []
        while index < lines.count {
            let trimmed = lines[index].trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix(">") else { break }
            var content = trimmed.dropFirst()
            if content.hasPrefix(" ") {
                content = content.dropFirst()
            }
            inner.append(String(content))
            index += 1
        }
        var parser = MarkdownParser(lines: inner)
        parser.quoteDepth = quoteDepth + 1
        return parser.parseBlocks()
    }

    /// Collects consecutive list lines, including indented continuations and
    /// deeper nesting. The first line of anything else ends the list.
    mutating func consumeList(first: MarkdownListMarker) -> [MarkdownListItem] {
        var items: [MarkdownListItem] = []
        var indentStack: [Int] = []
        var nextNumber: [Int: Int] = [:]
        var lastLiteral: [Int: Int] = [:]
        var pending = first
        var processed = 0

        while processed < 500 {
            processed += 1

            while let last = indentStack.last, last > pending.indent {
                indentStack.removeLast()
            }
            if indentStack.last != pending.indent {
                indentStack.append(pending.indent)
            }
            let depth = max(0, indentStack.count - 1)

            var number = pending.number
            if pending.ordered {
                if let next = nextNumber[depth], let last = lastLiteral[depth],
                   pending.number == last || pending.number == last + 1 {
                    number = next
                }
                lastLiteral[depth] = pending.number
                nextNumber[depth] = number + 1
            }

            var text = pending.text
            index += 1
            var following: MarkdownListMarker?

            while index < lines.count {
                let line = lines[index]
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.isEmpty {
                    break
                }
                if let marker = MarkdownParser.listMarker(line) {
                    following = marker
                    break
                }
                let lineIndent = line.prefix { $0 == " " || $0 == "\t" }.count
                guard lineIndent > pending.indent,
                      MarkdownParser.fenceOpening(line) == nil else { break }
                text += text.isEmpty ? trimmed : " " + trimmed
                index += 1
            }

            items.append(
                MarkdownListItem(
                    ordered: pending.ordered,
                    number: number,
                    depth: depth,
                    text: text
                )
            )

            guard let next = following else { break }
            pending = next
        }

        return items
    }

    /// A pipe table needs a header line and its delimiter row; rows then continue
    /// while lines still look like rows.
    mutating func table(startingAt start: Int) -> MarkdownTable? {
        guard start + 1 < lines.count else { return nil }
        guard lines[start].contains("|") else { return nil }
        guard lines[start + 1].contains("|"),
              let alignments = MarkdownParser.tableAlignments(lines[start + 1]) else { return nil }
        let header = MarkdownParser.tableCells(lines[start])
        guard !header.isEmpty, header.count <= 64, header.count == alignments.count else { return nil }

        var rows: [[String]] = []
        var cursor = start + 2
        while cursor < lines.count {
            let trimmed = lines[cursor].trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty, trimmed.contains("|") else { break }
            // Keep sparse rows from expanding into an unbounded eager SwiftUI grid.
            guard (rows.count + 1) * header.count <= 2048 else { break }
            var cells = MarkdownParser.tableCells(lines[cursor])
            if cells.count > header.count {
                cells = Array(cells.prefix(header.count))
            } else if cells.count < header.count {
                cells.append(contentsOf: Array(repeating: "", count: header.count - cells.count))
            }
            rows.append(cells)
            cursor += 1
        }

        index = cursor
        return MarkdownTable(header: header, alignments: alignments, rows: rows)
    }

    // MARK: - Paragraphs

    /// Joins paragraph lines with a space, or with a line break where the source
    /// asked for a hard break (two trailing spaces or a backslash).
    static func paragraphPiece(_ line: String) -> String {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if line.hasSuffix("  ") || line.hasSuffix("\\") {
            return trimmed + "\n"
        }
        return trimmed
    }

    static func paragraphText(_ pieces: [String]) -> String {
        var text = ""
        for piece in pieces {
            if text.isEmpty {
                text = piece
            } else if text.hasSuffix("\n") {
                text += piece
            } else {
                text += " " + piece
            }
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Line shapes

    static func fenceOpening(_ line: String) -> Fence? {
        let indent = line.prefix { $0 == " " }.count
        guard indent <= 3 else { return nil }
        let rest = line.dropFirst(indent)
        guard let first = rest.first, first == "`" || first == "~" else { return nil }
        let markerCount = rest.prefix { $0 == first }.count
        guard markerCount >= 3 else { return nil }
        let info = rest.dropFirst(markerCount).trimmingCharacters(in: .whitespaces)
        let language = info.split(whereSeparator: { $0 == " " || $0 == "\t" }).first.map { String($0) } ?? ""
        return Fence(character: first, length: markerCount, language: language)
    }

    static func isFenceClose(_ line: String, fence: Fence) -> Bool {
        let indent = line.prefix { $0 == " " }.count
        guard indent <= 3 else { return false }
        let rest = line.dropFirst(indent)
        guard let first = rest.first, first == fence.character else { return false }
        let count = rest.prefix { $0 == fence.character }.count
        guard count >= fence.length else { return false }
        return rest.dropFirst(count).trimmingCharacters(in: .whitespaces).isEmpty
    }

    static func heading(_ line: String) -> (level: Int, text: String)? {
        let hashes = line.prefix { $0 == "#" }.count
        guard hashes >= 1, hashes <= 6 else { return nil }
        let rest = line.dropFirst(hashes)
        if rest.isEmpty {
            return (hashes, "")
        }
        guard rest.hasPrefix(" ") else { return nil }
        let text = rest
            .trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: "\\s+#+$", with: "", options: .regularExpression)
        return (hashes, text.trimmingCharacters(in: .whitespaces))
    }

    static func isRule(_ line: String) -> Bool {
        let condensed = line.filter { $0 != " " && $0 != "\t" }
        guard condensed.count >= 3, let first = condensed.first else { return false }
        guard first == "-" || first == "*" || first == "_" else { return false }
        return condensed.allSatisfy { $0 == first }
    }

    static func listMarker(_ line: String) -> MarkdownListMarker? {
        let indent = line.prefix { $0 == " " || $0 == "\t" }.count
        let rest = line.dropFirst(indent)
        guard let first = rest.first else { return nil }

        if first == "-" || first == "*" || first == "+" {
            let after = rest.dropFirst()
            guard after.isEmpty || after.first == " " || after.first == "\t" else { return nil }
            return MarkdownListMarker(
                indent: indent,
                ordered: false,
                number: 1,
                text: String(after.dropFirst()).trimmingCharacters(in: .whitespaces)
            )
        }

        let digits = rest.prefix { $0.isNumber }
        guard !digits.isEmpty, digits.count <= 9, let number = Int(digits) else { return nil }
        let afterDigits = rest.dropFirst(digits.count)
        guard let delimiter = afterDigits.first, delimiter == "." || delimiter == ")" else { return nil }
        let after = afterDigits.dropFirst()
        guard after.isEmpty || after.first == " " || after.first == "\t" else { return nil }
        return MarkdownListMarker(
            indent: indent,
            ordered: true,
            number: number,
            text: String(after.dropFirst()).trimmingCharacters(in: .whitespaces)
        )
    }

    static func tableAlignments(_ line: String) -> [MarkdownTableAlignment]? {
        let cells = tableCells(line)
        guard !cells.isEmpty else { return nil }
        var alignments: [MarkdownTableAlignment] = []
        for cell in cells {
            guard let alignment = delimiterCell(cell) else { return nil }
            alignments.append(alignment)
        }
        return alignments
    }

    private static func delimiterCell(_ cell: String) -> MarkdownTableAlignment? {
        let text = cell.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        var body = Substring(text)
        let leading = body.hasPrefix(":")
        if leading {
            body = body.dropFirst()
        }
        let trailing = body.hasSuffix(":")
        if trailing {
            body = body.dropLast()
        }
        guard !body.isEmpty, body.allSatisfy({ $0 == "-" }) else { return nil }
        switch (leading, trailing) {
        case (true, true): return .center
        case (false, true): return .trailing
        default: return .leading
        }
    }

    /// Splits a table line on unescaped pipes, dropping the outer ones. Markdown
    /// escapes other than `\|` stay for the inline parser.
    static func tableCells(_ line: String) -> [String] {
        var text = line.trimmingCharacters(in: .whitespaces)
        if text.hasPrefix("|") {
            text.removeFirst()
        }

        var cells: [String] = []
        var current = ""
        var slashes = 0
        for character in text {
            if character == "|" {
                if slashes.isMultiple(of: 2) {
                    cells.append(current)
                    current = ""
                } else {
                    current.removeLast()
                    current.append("|")
                }
            } else {
                current.append(character)
            }
            slashes = character == "\\" ? slashes + 1 : 0
        }
        if !current.isEmpty || cells.isEmpty { cells.append(current) }
        return cells.map { $0.trimmingCharacters(in: .whitespaces) }
    }
}

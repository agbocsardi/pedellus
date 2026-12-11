import SwiftUI
import UIKit

/// A small native Markdown renderer for assistant prose. It handles the block
/// shapes the companion actually uses (paragraphs, headings, lists, quotes,
/// rules and fenced code) and leaves richer constructs to a later milestone.
struct MarkdownView: View {
    let text: String

    @Environment(\.palette) private var palette

    private var blocks: [MarkdownBlock] {
        MarkdownBlock.parse(text)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .paragraph(let markdown):
                    Text(inline(markdown))
                        .font(Typography.prose)
                        .lineSpacing(4)
                        .foregroundStyle(palette.ink)
                        .fixedSize(horizontal: false, vertical: true)

                case .heading(let level, let markdown):
                    Text(inline(markdown))
                        .font(headingFont(level))
                        .foregroundStyle(palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, level <= 2 ? 4 : 2)

                case .bullets(let items):
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text("•")
                                    .font(Typography.prose)
                                    .foregroundStyle(palette.secondaryInk)
                                Text(inline(item))
                                    .font(Typography.prose)
                                    .lineSpacing(3)
                                    .foregroundStyle(palette.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }

                case .quote(let markdown):
                    HStack(alignment: .top, spacing: 10) {
                        Capsule()
                            .fill(palette.accent)
                            .frame(width: 2)
                        Text(inline(markdown))
                            .font(Typography.prose)
                            .italic()
                            .foregroundStyle(palette.secondaryInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)

                case .rule:
                    Divider()
                        .overlay(palette.border)
                        .padding(.vertical, 2)

                case .code(let language, let code):
                    CodeCard(language: language, code: code)
                }
            }
        }
        .tint(palette.accent)
        .textSelection(.enabled)
    }

    private func inline(_ markdown: String) -> AttributedString {
        (try? AttributedString(
            markdown: markdown,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )) ?? AttributedString(markdown)
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .system(.title2, design: .default, weight: .semibold)
        case 2: .system(.title3, design: .default, weight: .semibold)
        default: .system(.headline, design: .default, weight: .semibold)
        }
    }
}

private struct CodeCard: View {
    let language: String
    let code: String

    @Environment(\.palette) private var palette
    @State private var copied = false
    @State private var wrapped = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(language.isEmpty ? "code" : language)
                    .font(Typography.codeCaption)
                    .textCase(.lowercase)
                    .foregroundStyle(palette.secondaryInk)
                    .lineLimit(1)

                Spacer(minLength: 8)

                Button { wrapped.toggle() } label: {
                    Image(systemName: "text.line.first.and.arrowtriangle.forward")
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel(wrapped ? "Show original lines" : "Wrap code")
                Button(action: copy) {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.secondaryInk)
                        .padding(.horizontal, 8)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied" : "Copy code")
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .padding(.vertical, 2)

            Rectangle()
                .fill(palette.border)
                .frame(height: 0.5)

            ScrollView(wrapped ? [] : .horizontal) {
                Text(code)
                    .font(Typography.code)
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: !wrapped, vertical: true)
                    .padding(12)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(palette.sidebar)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
        )
    }

    private func copy() {
        UIPasteboard.general.string = code
        copied = true
        Task {
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
    }
}

private enum MarkdownBlock {
    case paragraph(String)
    case heading(Int, String)
    case bullets([String])
    case quote(String)
    case rule
    case code(language: String, code: String)

    static func parse(_ source: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        let lines = source.components(separatedBy: .newlines)
        var index = 0

        func flushParagraph() {
            guard !paragraph.isEmpty else { return }
            blocks.append(.paragraph(paragraph.joined(separator: " ")))
            paragraph = []
        }

        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.hasPrefix("```") {
                flushParagraph()
                let language = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var code: [String] = []
                index += 1
                while index < lines.count,
                      !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    code.append(lines[index])
                    index += 1
                }
                if index < lines.count { index += 1 }
                blocks.append(.code(language: language, code: code.joined(separator: "\n")))
                continue
            }

            if trimmed.isEmpty {
                flushParagraph()
                index += 1
                continue
            }

            if let (level, heading) = heading(trimmed) {
                flushParagraph()
                blocks.append(.heading(level, heading))
                index += 1
                continue
            }

            if trimmed == "---" || trimmed == "***" {
                flushParagraph()
                blocks.append(.rule)
                index += 1
                continue
            }

            if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                flushParagraph()
                var items: [String] = []
                while index < lines.count {
                    let candidate = lines[index].trimmingCharacters(in: .whitespaces)
                    guard candidate.hasPrefix("- ") || candidate.hasPrefix("* ") else { break }
                    items.append(String(candidate.dropFirst(2)))
                    index += 1
                }
                blocks.append(.bullets(items))
                continue
            }

            if trimmed.hasPrefix("> ") {
                flushParagraph()
                blocks.append(.quote(String(trimmed.dropFirst(2))))
                index += 1
                continue
            }

            paragraph.append(trimmed)
            index += 1
        }

        flushParagraph()
        return blocks
    }

    private static func heading(_ line: String) -> (Int, String)? {
        let hashes = line.prefix { $0 == "#" }.count
        guard hashes >= 1, hashes <= 6 else { return nil }
        let rest = line.dropFirst(hashes)
        guard rest.hasPrefix(" ") else { return nil }
        return (hashes, rest.trimmingCharacters(in: .whitespaces))
    }
}

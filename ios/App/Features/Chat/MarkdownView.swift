import SwiftUI

/// Native Markdown for assistant prose: headings, ordered and unordered lists,
/// quotes, rules, pipe tables and fenced code, with inline emphasis, code and
/// safe links. Parsing lives in `MarkdownBlock`, inline styling in
/// `MarkdownInline`, and the two heavier blocks in `MarkdownCodeBlock` and
/// `MarkdownTableView`.
///
/// The view keeps its public shape (`MarkdownView(text:)`); it parses once per
/// text value so streaming updates only reparse when the text itself changes.
struct MarkdownView: View {
    let text: String

    private let blocks: [MarkdownBlock]

    init(text: String) {
        self.text = text
        self.blocks = MarkdownBlock.parse(text)
    }

    var body: some View {
        MarkdownBlocksView(blocks: blocks, ink: .primary)
            // Only open-web links leave the app; other schemes in a model
            // response stay as inert text. The gateway credential is never part
            // of what the system browser receives.
            .environment(\.openURL, OpenURLAction { url in
                MarkdownInline.isSafeLink(url) ? .systemAction : .handled
            })
    }
}

extension MarkdownInk {
    func color(in palette: Palette) -> Color {
        switch self {
        case .primary: return palette.ink
        case .secondary: return palette.secondaryInk
        }
    }
}

/// Renders a parsed block list. Quotes reuse it with the muted ink, so quoted
/// lists, code and nested quotes keep their own structure.
struct MarkdownBlocksView: View {
    let blocks: [MarkdownBlock]
    let ink: MarkdownInk

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .tint(palette.accent)
        .textSelection(.enabled)
    }

    /// Heading sizes follow the PWA's scale but stay on Dynamic Type text styles,
    /// so every level scales with the reader's setting.
    static func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: return Font.system(.title2, weight: .semibold)
        case 2: return Font.system(.title3, weight: .semibold)
        case 3: return Font.system(.headline, weight: .semibold)
        default: return Font.system(.subheadline, weight: .semibold)
        }
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock) -> some View {
        switch block {
        case .paragraph(let markdown):
            Text(MarkdownInline.attributed(markdown, palette: palette))
                .font(Typography.prose)
                .lineSpacing(4)
                .foregroundStyle(ink.color(in: palette))
                .fixedSize(horizontal: false, vertical: true)

        case .heading(let level, let markdown):
            Text(MarkdownInline.attributed(markdown, palette: palette))
                .font(Self.headingFont(level))
                .foregroundStyle(ink.color(in: palette))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, level <= 2 ? 6 : 3)

        case .list(let items):
            MarkdownListView(items: items, ink: ink)

        case .quote(let inner):
            MarkdownBlocksView(blocks: inner, ink: .secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(palette.accent)
                        .frame(width: 2)
                }
                .padding(.vertical, 2)

        case .rule:
            Rectangle()
                .fill(palette.border)
                .frame(height: 0.5)
                .padding(.vertical, 6)

        case .table(let table):
            MarkdownTableView(table: table)

        case .code(let language, let code):
            MarkdownCodeBlock(language: language, code: code)
        }
    }
}

private struct MarkdownListView: View {
    let items: [MarkdownListItem]
    let ink: MarkdownInk

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: item.marker)
                        .font(Typography.prose)
                        .monospacedDigit()
                        .foregroundStyle(palette.secondaryInk)
                        .frame(minWidth: 18, alignment: .trailing)
                        // A bullet adds nothing read aloud; a step number does.
                        .accessibilityHidden(!item.ordered)

                    Text(MarkdownInline.attributed(item.text, palette: palette))
                        .font(Typography.prose)
                        .lineSpacing(3)
                        .foregroundStyle(ink.color(in: palette))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, CGFloat(min(item.depth, 4)) * 14)
            }
        }
    }
}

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
    private let needsReader: Bool
    @State private var reading = false
    @Environment(\.palette) private var palette

    init(text: String) {
        self.text = text
        needsReader = text.utf8.count > 16_384 || text.utf8.lazy.filter { $0 == 10 }.prefix(180).count == 180
        self.blocks = MarkdownBlock.parse(needsReader ? String(text.prefix(900)) + "…" : text)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            MarkdownBlocksView(blocks: blocks, ink: .primary)
            if needsReader {
                Button { reading = true } label: {
                    Label("Read full answer", systemImage: "book")
                        .font(.callout.weight(.semibold))
                        .frame(minHeight: 44)
                }
                .tint(palette.accent)
                .sheet(isPresented: $reading) { AnswerReader(text: text) }
            }
        }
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


/// Keep very long answers out of the timeline's height estimates. Split parsed
/// lists into small groups so their numbering and indentation survive lazy layout.
private struct AnswerReader: View {
    let text: String
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var blocks: [MarkdownBlock] = []

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(blocks.indices, id: \.self) { index in
                        MarkdownBlocksView(blocks: [blocks[index]], ink: .primary)
                    }
                }
                .padding(Layout.gutter)
            }
            .background(palette.background)
            .navigationTitle("Full answer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task(id: text) {
                blocks = MarkdownBlock.parse(text).flatMap { block -> [MarkdownBlock] in
                    guard case .list(let items) = block else { return [block] }
                    return stride(from: 0, to: items.count, by: 20).map { start in
                        .list(Array(items[start..<min(start + 20, items.count)]))
                    }
                }
            }
        }
        .environment(\.openURL, OpenURLAction { MarkdownInline.isSafeLink($0) ? .systemAction : .handled })
    }
}

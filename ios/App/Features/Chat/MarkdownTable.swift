import Foundation
import SwiftUI

enum MarkdownTableAlignment: Equatable {
    case leading
    case center
    case trailing
}

/// A pipe table flattened to its header, per-column alignment and rows (every row
/// padded to the header's column count so the grid stays rectangular).
struct MarkdownTable: Equatable {
    var header: [String]
    var alignments: [MarkdownTableAlignment]
    var rows: [[String]]
}

/// A table keeps its columns aligned, scrolls horizontally instead of squeezing
/// the conversation, and labels each cell with its column header for VoiceOver.
struct MarkdownTableView: View {
    let table: MarkdownTable

    @Environment(\.palette) private var palette

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow(alignment: .top) {
                    ForEach(Array(table.header.enumerated()), id: \.offset) { index, cell in
                        cellView(cell, column: index, isHeader: true)
                    }
                }

                ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                    GridRow(alignment: .top) {
                        ForEach(Array(row.enumerated()), id: \.offset) { index, cell in
                            cellView(cell, column: index, isHeader: false)
                        }
                    }
                }
            }
            // Let the table take its ideal width so the scroll view moves it
            // instead of squeezing the columns.
            .fixedSize(horizontal: true, vertical: false)
            .padding(.vertical, 2)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .accessibilityElement(children: .contain)
    }

    private func cellView(_ markdown: String, column: Int, isHeader: Bool) -> some View {
        let columnAlignment = alignment(for: column)

        return Text(MarkdownInline.attributed(markdown, palette: palette))
            .font(isHeader ? Font.system(.subheadline, weight: .semibold) : Font.system(.subheadline))
            .lineSpacing(2)
            .foregroundStyle(palette.ink)
            .multilineTextAlignment(textAlignment(columnAlignment))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(minWidth: 56, maxWidth: 240, alignment: frameAlignment(columnAlignment))
            .background(isHeader ? palette.muted : Color.clear)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(palette.border)
                    .frame(height: 0.5)
            }
            .accessibilityLabel(accessibilityLabel(markdown, column: column, isHeader: isHeader))
    }

    private func alignment(for column: Int) -> MarkdownTableAlignment {
        column < table.alignments.count ? table.alignments[column] : .leading
    }

    private func textAlignment(_ alignment: MarkdownTableAlignment) -> TextAlignment {
        switch alignment {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func frameAlignment(_ alignment: MarkdownTableAlignment) -> Alignment {
        switch alignment {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    /// VoiceOver reads a cell as "header: value" rather than as an unlabelled
    /// run of words.
    private func accessibilityLabel(_ markdown: String, column: Int, isHeader: Bool) -> String {
        let value = MarkdownInline.plainText(markdown).trimmingCharacters(in: .whitespacesAndNewlines)
        if isHeader {
            return value.isEmpty ? "Column \(column + 1)" : value
        }
        let header = column < table.header.count
            ? MarkdownInline.plainText(table.header[column]).trimmingCharacters(in: .whitespacesAndNewlines)
            : ""
        guard !header.isEmpty, !value.isEmpty else { return value }
        return "\(header): \(value)"
    }
}

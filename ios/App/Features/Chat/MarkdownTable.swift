import Foundation
import SwiftUI

enum MarkdownTableAlignment: Equatable, Sendable {
    case leading
    case center
    case trailing
}

/// A pipe table flattened to its header, per-column alignment and rows (every row
/// padded to the header's column count so the grid stays rectangular).
struct MarkdownTable: Equatable, Sendable {
    var header: [String]
    var alignments: [MarkdownTableAlignment]
    var rows: [[String]]
}

/// Dynamic Type-scaled sizing knobs for `MarkdownTableGridLayout`.
struct MarkdownTableMetrics: Equatable, Sendable {
    var minColumnWidth: CGFloat
    var preferredWrapWidth: CGFloat
    var maxScrollColumnWidth: CGFloat
    var horizontalPadding: CGFloat
    var verticalPadding: CGFloat

    static let `default` = MarkdownTableMetrics(
        minColumnWidth: 56,
        preferredWrapWidth: 120,
        maxScrollColumnWidth: 260,
        horizontalPadding: 10,
        verticalPadding: 8
    )
}

/// Pure column-width solver shared by `MarkdownTableGridLayout` and regression checks.
enum MarkdownTableSizing {
    /// Computes final column widths from each column's unwrapped natural width.
    ///
    /// - Compact tables (`sum <= availableWidth`) keep their natural widths.
    /// - Tables whose columns wrap comfortably inside `availableWidth`
    ///   (`sum(floors) <= availableWidth`) fit within `availableWidth` so nothing
    ///   clips at the right edge on phones.
    /// - Wider tables (many columns or large Dynamic Type) exceed `availableWidth`
    ///   and scroll horizontally, while capping each individual column inside the
    ///   viewport so readers never need to pan horizontally to read one wrapped line.
    static func columnWidths(
        idealWidths: [CGFloat],
        availableWidth: CGFloat?,
        metrics: MarkdownTableMetrics = .default
    ) -> [CGFloat] {
        guard !idealWidths.isEmpty else { return [] }

        let usableWidth: CGFloat? = availableWidth.flatMap { $0.isFinite && $0 >= 1 ? floor($0) : nil }
        let minCol = usableWidth.map { min(ceil(metrics.minColumnWidth), $0) } ?? ceil(metrics.minColumnWidth)
        let natural = idealWidths.map { max(ceil($0), minCol) }
        let maxScroll = max(minCol, ceil(metrics.maxScrollColumnWidth))

        if natural.count == 1 {
            if let usableWidth {
                return [min(natural[0], usableWidth)]
            }
            return [min(natural[0], maxScroll)]
        }

        guard let usableWidth else {
            return natural.map { min($0, maxScroll) }
        }

        if natural.reduce(0, +) <= usableWidth {
            return natural
        }

        let viewportColumnCeiling = max(minCol, floor(usableWidth * 0.85))
        let wrapFloor = min(ceil(metrics.preferredWrapWidth), viewportColumnCeiling)
        let scrollCap = min(maxScroll, max(wrapFloor, floor(usableWidth * 0.82)))

        let floors = natural.map { min($0, wrapFloor) }
        let totalFloor = floors.reduce(0, +)

        if totalFloor > usableWidth {
            return natural.map { min($0, scrollCap) }
        }

        var widths = floors
        var remaining = usableWidth - totalFloor

        let cappedTargets = natural.map { min($0, max(scrollCap, wrapFloor)) }
        distribute(budget: &remaining, into: &widths, upTo: cappedTargets)

        if remaining > 0.5 {
            distribute(budget: &remaining, into: &widths, upTo: natural)
        }

        // Snap fitted widths to whole points so CoreText/SwiftUI text measurement
        // never overshoots a fractional column boundary by a subpixel.
        let floored = zip(widths, floors).map { max(floor($0), $1) }
        let remainders = zip(widths, floored).map { $0 - $1 }
        var rounded = floored
        var leftover = Int(usableWidth - rounded.reduce(0, +))
        let order = rounded.indices.sorted {
            if remainders[$0] != remainders[$1] {
                return remainders[$0] > remainders[$1]
            }
            return (natural[$0] - rounded[$0]) > (natural[$1] - rounded[$1])
        }
        while leftover > 0 {
            var allocated = false
            for index in order where leftover > 0 && rounded[index] < natural[index] {
                rounded[index] += 1
                leftover -= 1
                allocated = true
            }
            if !allocated { break }
        }
        return rounded
    }

    private static func distribute(
        budget: inout CGFloat,
        into widths: inout [CGFloat],
        upTo targets: [CGFloat]
    ) {
        guard budget > 0 else { return }
        let wants = zip(targets, widths).map { max(0, $0 - $1) }
        let totalWant = wants.reduce(0, +)
        guard totalWant > 0 else { return }

        if totalWant <= budget {
            for index in widths.indices {
                widths[index] += wants[index]
            }
            budget -= totalWant
            return
        }

        for index in widths.indices where wants[index] > 0 {
            widths[index] += budget * (wants[index] / totalWant)
        }
        budget = 0
    }
}

/// Measures every cell at its resolved column width so multiline rows expand to
/// fit their wrapped lines and every cell in a row shares the same full row height.
struct MarkdownTableGridLayout: SwiftUI.Layout {
    let columnCount: Int
    let availableWidth: CGFloat?
    let metrics: MarkdownTableMetrics

    struct Cache {
        var idealWidths: [CGFloat] = []
        var cachedSubviewCount = 0
        var cachedAvailableWidth: CGFloat?
        var cachedMetrics: MarkdownTableMetrics?
        var columnWidths: [CGFloat] = []
        var rowHeights: [CGFloat] = []
    }

    func makeCache(subviews: Subviews) -> Cache {
        Cache()
    }

    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        cache = Cache()
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        let (columns, rows) = resolve(subviews: subviews, cache: &cache)
        guard !columns.isEmpty, !rows.isEmpty else { return .zero }
        return CGSize(
            width: columns.reduce(0, +),
            height: rows.reduce(0, +)
        )
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        let (columns, rows) = resolve(subviews: subviews, cache: &cache)
        guard !columns.isEmpty, !rows.isEmpty else { return }

        var y = bounds.minY
        for row in rows.indices {
            let rowHeight = rows[row]
            var x = bounds.minX
            for col in columns.indices {
                let index = row * columnCount + col
                guard index < subviews.count else { break }
                let colWidth = columns[col]
                subviews[index].place(
                    at: CGPoint(x: x, y: y),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: colWidth, height: rowHeight)
                )
                x += colWidth
            }
            y += rowHeight
        }
    }

    private func resolve(subviews: Subviews, cache: inout Cache) -> (columns: [CGFloat], rows: [CGFloat]) {
        guard columnCount > 0, !subviews.isEmpty else {
            return ([], [])
        }
        if cache.columnWidths.count == columnCount,
           cache.cachedSubviewCount == subviews.count,
           cache.cachedAvailableWidth == availableWidth,
           cache.cachedMetrics == metrics,
           !cache.rowHeights.isEmpty {
            return (cache.columnWidths, cache.rowHeights)
        }

        let rowCount = (subviews.count + columnCount - 1) / columnCount

        if cache.idealWidths.count != columnCount || cache.cachedSubviewCount != subviews.count {
            var ideals = Array(repeating: CGFloat(0), count: columnCount)
            for index in subviews.indices {
                let col = index % columnCount
                let ideal = subviews[index].sizeThatFits(.unspecified)
                if ideal.width.isFinite {
                    ideals[col] = max(ideals[col], ideal.width)
                }
            }
            cache.idealWidths = ideals
        }

        let columnWidths = MarkdownTableSizing.columnWidths(
            idealWidths: cache.idealWidths,
            availableWidth: availableWidth,
            metrics: metrics
        )

        var rowHeights = Array(repeating: CGFloat(0), count: rowCount)
        for row in 0..<rowCount {
            var rowHeight: CGFloat = 0
            for col in 0..<columnCount {
                let index = row * columnCount + col
                guard index < subviews.count else { break }
                let measured = subviews[index].sizeThatFits(
                    ProposedViewSize(width: columnWidths[col], height: nil)
                )
                if measured.height.isFinite {
                    rowHeight = max(rowHeight, ceil(measured.height))
                }
            }
            rowHeights[row] = rowHeight
        }

        cache.cachedSubviewCount = subviews.count
        cache.cachedAvailableWidth = availableWidth
        cache.cachedMetrics = metrics
        cache.columnWidths = columnWidths
        cache.rowHeights = rowHeights
        return (columnWidths, rowHeights)
    }
}

/// A table fits narrow column sets within the conversation width, expands every
/// row to fit wrapped multiline cells, scrolls horizontally for wide tables or
/// large Dynamic Type, and labels each cell with its column header for VoiceOver.
struct MarkdownTableView: View {
    let table: MarkdownTable
    var availableWidth: CGFloat? = nil

    @Environment(\.palette) private var palette
    @ScaledMetric(relativeTo: .subheadline) private var minColumnWidth: CGFloat = 56
    @ScaledMetric(relativeTo: .subheadline) private var preferredWrapWidth: CGFloat = 120
    @ScaledMetric(relativeTo: .subheadline) private var maxScrollColumnWidth: CGFloat = 260
    @ScaledMetric(relativeTo: .subheadline) private var cellHorizontalPadding: CGFloat = 10
    @ScaledMetric(relativeTo: .subheadline) private var cellVerticalPadding: CGFloat = 8

    @State private var containerWidth: CGFloat = 0
    @State private var contentWidth: CGFloat = 0

    private var resolvedAvailableWidth: CGFloat? {
        if let availableWidth, availableWidth > 0 {
            return availableWidth
        }
        return containerWidth > 0 ? containerWidth : nil
    }

    private var isScrollable: Bool {
        guard let viewport = resolvedAvailableWidth else { return false }
        return contentWidth > viewport + 1
    }

    private var layoutMetrics: MarkdownTableMetrics {
        MarkdownTableMetrics(
            minColumnWidth: min(minColumnWidth, 96),
            preferredWrapWidth: preferredWrapWidth,
            maxScrollColumnWidth: maxScrollColumnWidth,
            horizontalPadding: min(floor(cellHorizontalPadding), 14),
            verticalPadding: min(floor(cellVerticalPadding), 14)
        )
    }

    var body: some View {
        let columnCount = table.header.count
        if columnCount > 0 {
            let columns = Array(0..<columnCount)
            ScrollView(.horizontal) {
                MarkdownTableGridLayout(
                    columnCount: columnCount,
                    availableWidth: resolvedAvailableWidth,
                    metrics: layoutMetrics
                ) {
                    ForEach(Array(table.header.enumerated()), id: \.offset) { column, cell in
                        cellView(cell, column: column, isHeader: true)
                    }

                    ForEach(Array(table.rows.enumerated()), id: \.offset) { _, row in
                        ForEach(columns, id: \.self) { column in
                            let cell = column < row.count ? row[column] : ""
                            cellView(cell, column: column, isHeader: false)
                        }
                    }
                }
                .padding(.top, 2)
                .padding(.bottom, 6)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
                    if width > 0, abs(contentWidth - width) > 0.5 {
                        contentWidth = width
                    }
                }
            }
            .scrollIndicators(isScrollable ? .visible : .hidden, axes: .horizontal)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
                if width > 0, abs(containerWidth - width) > 0.5 {
                    containerWidth = width
                }
            }
            .accessibilityElement(children: .contain)
        }
    }

    private func cellView(_ markdown: String, column: Int, isHeader: Bool) -> some View {
        let columnAlignment = alignment(for: column)
        let metrics = layoutMetrics

        return Text(MarkdownInline.attributed(markdown, palette: palette))
            .font(isHeader ? Font.system(.subheadline, weight: .semibold) : Font.system(.subheadline))
            .lineSpacing(2)
            .foregroundStyle(palette.ink)
            .multilineTextAlignment(textAlignment(columnAlignment))
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, metrics.horizontalPadding)
            .padding(.vertical, metrics.verticalPadding)
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: frameAlignment(columnAlignment))
            .background(isHeader ? palette.muted : Color.clear)
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(palette.border)
                    .frame(height: 0.5)
            }
            .accessibilityLabel(accessibilityLabel(markdown, column: column, isHeader: isHeader))
            .accessibilityAddTraits(isHeader ? .isHeader : [])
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
        case .leading: return .topLeading
        case .center: return .top
        case .trailing: return .topTrailing
        }
    }

    /// VoiceOver reads a cell as "header: value" rather than as an unlabelled
    /// run of words.
    func accessibilityLabel(_ markdown: String, column: Int, isHeader: Bool) -> String {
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

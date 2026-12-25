import AppKit
import Foundation
import SwiftUI

// Minimal Palette stub matching the members MarkdownInline and MarkdownTableView use.
struct Palette: Sendable {
    let ink = Color.black
    let muted = Color.gray.opacity(0.2)
    let border = Color.gray
    static let light = Palette()
}

extension EnvironmentValues {
    @Entry var palette: Palette = .light
}

@MainActor
private final class FrameCapture {
    var frames: [Int: CGRect] = [:]
}

private struct CellFrameReporter: View {
    let index: Int
    let capture: FrameCapture

    var body: some View {
        GeometryReader { proxy in
            Color.clear
                .onAppear {
                    capture.frames[index] = proxy.frame(in: .named("table-grid"))
                }
                .onChange(of: proxy.frame(in: .named("table-grid"))) { _, frame in
                    capture.frames[index] = frame
                }
        }
    }
}

private struct MeasuredTableGrid: View {
    let table: MarkdownTable
    let availableWidth: CGFloat?
    let metrics: MarkdownTableMetrics
    let capture: FrameCapture
    @Environment(\.palette) private var palette

    var body: some View {
        let cols = table.header.count
        let columnIndices = Array(0..<cols)
        MarkdownTableGridLayout(
            columnCount: cols,
            availableWidth: availableWidth,
            metrics: metrics
        ) {
            ForEach(Array(table.header.enumerated()), id: \.offset) { col, text in
                cell(text, col: col, row: 0, isHeader: true, cols: cols)
            }
            ForEach(Array(table.rows.enumerated()), id: \.offset) { rowOffset, row in
                ForEach(columnIndices, id: \.self) { col in
                    let text = col < row.count ? row[col] : ""
                    cell(text, col: col, row: rowOffset + 1, isHeader: false, cols: cols)
                }
            }
        }
        .coordinateSpace(name: "table-grid")
    }

    private func cell(_ markdown: String, col: Int, row: Int, isHeader: Bool, cols: Int) -> some View {
        let index = row * cols + col
        return Text(MarkdownInline.attributed(markdown, palette: palette))
            .font(isHeader ? Font.system(.subheadline, weight: .semibold) : Font.system(.subheadline))
            .lineSpacing(2)
            .foregroundStyle(palette.ink)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, metrics.horizontalPadding)
            .padding(.vertical, metrics.verticalPadding)
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .topLeading)
            .background(CellFrameReporter(index: index, capture: capture))
    }
}

@MainActor
private func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

@MainActor
private func layoutGrid(
    table: MarkdownTable,
    availableWidth: CGFloat?,
    metrics: MarkdownTableMetrics = .default,
    dynamicTypeSize: DynamicTypeSize = .large
) -> (size: CGSize, frames: [Int: CGRect]) {
    let capture = FrameCapture()
    let root = MeasuredTableGrid(
        table: table,
        availableWidth: availableWidth,
        metrics: metrics,
        capture: capture
    )
    .environment(\.palette, .light)
    .environment(\.dynamicTypeSize, dynamicTypeSize)

    let hosting = NSHostingView(rootView: root)
    let fitting = hosting.fittingSize
    hosting.frame = CGRect(origin: .zero, size: fitting)
    hosting.layoutSubtreeIfNeeded()
    return (fitting, capture.frames)
}

@MainActor
private func measureWrappedCellHeight(
    markdown: String,
    width: CGFloat,
    isHeader: Bool = false,
    metrics: MarkdownTableMetrics = .default,
    dynamicTypeSize: DynamicTypeSize = .large
) -> CGFloat {
    let view = Text(MarkdownInline.attributed(markdown, palette: .light))
        .font(isHeader ? Font.system(.subheadline, weight: .semibold) : Font.system(.subheadline))
        .lineSpacing(2)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, metrics.horizontalPadding)
        .padding(.vertical, metrics.verticalPadding)
        .frame(width: width, alignment: .topLeading)
        .environment(\.dynamicTypeSize, dynamicTypeSize)
    return ceil(NSHostingView(rootView: view).fittingSize.height)
}

@MainActor
private func assertRectangularNonOverlappingGrid(
    table: MarkdownTable,
    size: CGSize,
    frames: [Int: CGRect],
    label: String
) {
    let cols = table.header.count
    let rows = table.rows.count + 1
    check(frames.count == rows * cols, "\(label): expected \(rows * cols) cell frames, got \(frames.count)")

    var expectedY: CGFloat = 0
    for r in 0..<rows {
        let first = frames[r * cols]!
        check(first.height > 0, "\(label): row \(r) height must be > 0")
        check(abs(first.minY - expectedY) <= 0.5, "\(label): row \(r) minY \(first.minY) != expected \(expectedY)")

        var expectedX: CGFloat = 0
        for c in 0..<cols {
            let rect = frames[r * cols + c]!
            check(abs(rect.minY - first.minY) <= 0.5, "\(label): row \(r) col \(c) minY mismatch")
            check(abs(rect.height - first.height) <= 0.5, "\(label): row \(r) col \(c) height \(rect.height) != row height \(first.height)")
            check(abs(rect.minX - expectedX) <= 0.5, "\(label): row \(r) col \(c) minX \(rect.minX) != expected \(expectedX)")
            check(rect.width > 0, "\(label): row \(r) col \(c) width must be > 0")
            if r > 0 {
                let headerCol = frames[c]!
                check(abs(rect.width - headerCol.width) <= 0.5, "\(label): row \(r) col \(c) width drifted from header")
            }
            expectedX += rect.width
        }
        check(abs(expectedX - size.width) <= 1.0, "\(label): row \(r) width sum \(expectedX) != table width \(size.width)")
        expectedY += first.height
    }
    check(abs(expectedY - size.height) <= 1.0, "\(label): row height sum \(expectedY) != table height \(size.height)")
}

@MainActor
private func runSizingChecks() {
    // 1. Cody App | Job natural widths fit cleanly at iPhone SE (343) and iPhone 15 (358).
    for phoneWidth in [CGFloat(343), CGFloat(358), CGFloat(398)] {
        let widths = MarkdownTableSizing.columnWidths(idealWidths: [152, 470], availableWidth: phoneWidth)
        check(widths.count == 2, "Expected 2 columns")
        check(widths.reduce(0, +) <= phoneWidth + 0.01, "App|Job should fit inside \(phoneWidth), got \(widths)")
        check(widths[0] >= 120 && widths[0] <= 152, "App column should stay readable: \(widths)")
        check(widths[1] >= 180, "Job column should get generous wrapping width: \(widths)")
    }

    // 2. Compact table stays at natural width without inflating.
    let compact = MarkdownTableSizing.columnWidths(idealWidths: [60, 82], availableWidth: 358)
    check(compact == [60, 82], "Compact table should stay natural: \(compact)")

    // 3. Single-column wide table wraps within phone width and never overflows.
    let single = MarkdownTableSizing.columnWidths(idealWidths: [640], availableWidth: 358)
    check(single == [358], "Single-column table must clamp to availableWidth: \(single)")

    // 4. Short left column + long right column gives all remaining space (even > 260pt) to right column.
    let narrowPlusLong = MarkdownTableSizing.columnWidths(idealWidths: [40, 500], availableWidth: 358)
    check(abs(narrowPlusLong[0] - 56) <= 0.5, "Tiny column uses minColumnWidth: \(narrowPlusLong)")
    check(abs(narrowPlusLong[1] - 302) <= 0.5, "Long column uses remaining width: \(narrowPlusLong)")

    // 5. Wide 6-column table exceeds phone width so columns stay readable and horizontally scrollable.
    let wide = MarkdownTableSizing.columnWidths(
        idealWidths: [120, 140, 64, 95, 110, 420],
        availableWidth: 358
    )
    check(wide.reduce(0, +) > 358, "6-column table must scroll horizontally on phone: \(wide)")
    check(wide.allSatisfy { $0 <= 260 }, "Each scrolled column must respect scroll cap: \(wide)")
    check(wide[0] == 120 && wide[1] == 140 && wide[2] == 64, "Short/medium columns stay untruncated when scrolling: \(wide)")

    // 6. Large Dynamic Type (AX3 ~2.2x) transitions 2-col table to horizontal scroll without crushing
    //    while keeping each individual column inside the phone viewport.
    let ax3Metrics = MarkdownTableMetrics(
        minColumnWidth: 96,
        preferredWrapWidth: 264,
        maxScrollColumnWidth: 572,
        horizontalPadding: 14,
        verticalPadding: 12
    )
    let ax3Widths = MarkdownTableSizing.columnWidths(
        idealWidths: [320, 1020],
        availableWidth: 358,
        metrics: ax3Metrics
    )
    check(ax3Widths.reduce(0, +) > 358, "AX3 2-column table should scroll instead of crushing: \(ax3Widths)")
    check(ax3Widths.allSatisfy { $0 >= 264 && $0 <= 358 }, "Each AX3 column must be readable and fit in viewport: \(ax3Widths)")

    // 7. Extreme AX5 (~2.9x) still keeps each column strictly inside the 358pt phone viewport.
    let ax5Metrics = MarkdownTableMetrics(
        minColumnWidth: 96,
        preferredWrapWidth: 350,
        maxScrollColumnWidth: 760,
        horizontalPadding: 14,
        verticalPadding: 14
    )
    let ax5Widths = MarkdownTableSizing.columnWidths(
        idealWidths: [450, 1300],
        availableWidth: 358,
        metrics: ax5Metrics
    )
    check(ax5Widths.allSatisfy { $0 <= 358 && $0 >= 280 }, "Each AX5 column must fit within viewport: \(ax5Widths)")

    // 8. Empty input and sub-point available widths never crash or produce zero-width columns.
    check(MarkdownTableSizing.columnWidths(idealWidths: [], availableWidth: 358).isEmpty, "Empty table -> empty widths")
    let subPoint = MarkdownTableSizing.columnWidths(idealWidths: [120, 400], availableWidth: 0.5)
    check(subPoint == [120, 260], "Sub-point width should fall back cleanly to unconstrained caps: \(subPoint)")
}

@MainActor
private func runSwiftUILayoutChecks() {
    // Regression: exact Cody chat App | Job table.
    let codyMarkdown = """
    | App | Job |
    | --- | --- |
    | **Seerr** | Browse and request movies or shows from one place. |
    | **Radarr / Sonarr** | Track wanted movies and TV series and grab releases automatically. |
    | **Prowlarr** | Manage indexers and sync them to Radarr and Sonarr. |
    | **qBittorrent** | Download torrents into the staging area. |
    | **Jellyfin** | Stream the finished media library to phones, browsers, and TVs. |
    | **Quarantine service** | Inspect completed downloads and decide whether they can move forward. |
    | **Pi reviewer** | Review flagged items and approve or reject them. |
    """
    let parsed = MarkdownBlock.parse(codyMarkdown)
    guard case .table(let codyTable) = parsed.first else {
        check(false, "Failed to parse Cody App | Job table")
        return
    }
    check(codyTable.header == ["App", "Job"] && codyTable.rows.count == 7, "Unexpected Cody table shape")

    // Check at phone width 343pt (iPhone SE) and 358pt (iPhone 15/16).
    for phoneWidth in [CGFloat(343), CGFloat(358)] {
        let (size, frames) = layoutGrid(table: codyTable, availableWidth: phoneWidth)
        assertRectangularNonOverlappingGrid(
            table: codyTable,
            size: size,
            frames: frames,
            label: "Cody-\(Int(phoneWidth))"
        )
        check(size.width <= phoneWidth + 0.5, "Cody table clipped right edge at \(phoneWidth): width=\(size.width)")

        let singleLineHeight = frames[0]!.height // Header ("App" | "Job") is 1 line.
        let quarantineRowIndex = 6 // Row 0 is header, row 6 is Quarantine service.
        let quarantineLeft = frames[quarantineRowIndex * 2]!
        let quarantineRight = frames[quarantineRowIndex * 2 + 1]!
        let expectedRightHeight = measureWrappedCellHeight(
            markdown: codyTable.rows[5][1],
            width: quarantineRight.width
        )
        check(
            quarantineRight.height >= expectedRightHeight - 1,
            "Quarantine row height \(quarantineRight.height) < wrapped text height \(expectedRightHeight)"
        )
        check(
            quarantineRight.height > singleLineHeight + 8,
            "Quarantine row stayed single-line (\(quarantineRight.height) vs \(singleLineHeight))"
        )
        check(
            abs(quarantineLeft.height - quarantineRight.height) <= 0.5,
            "Short left cell must match wrapped right cell height so row divider is continuous"
        )

        // End-to-end MarkdownTableView must report full multiline height (not 8 * 1-line!).
        let tableView = MarkdownTableView(table: codyTable, availableWidth: phoneWidth)
            .frame(width: phoneWidth, alignment: .leading)
            .environment(\.palette, .light)
        let viewSize = NSHostingView(rootView: tableView).fittingSize
        check(
            viewSize.height >= size.height + 6,
            "MarkdownTableView height \(viewSize.height) did not fit multiline grid \(size.height)"
        )
    }

    // Wide 5-column table on phone must scroll horizontally and keep multiline rows non-overlapping.
    let wideMarkdown = """
    | Service | Host | Port | Protocol | Notes |
    | --- | --- | ---: | :---: | --- |
    | **Seerr** | media.internal | 5055 | HTTP | Request portal for movies and shows across the home library. |
    | **Quarantine** | worker.internal | 8080 | HTTPS | Inspect completed downloads and decide whether they can move forward safely. |
    """
    guard case .table(let wideTable) = MarkdownBlock.parse(wideMarkdown).first else {
        check(false, "Failed to parse wide table")
        return
    }
    let (wideSize, wideFrames) = layoutGrid(table: wideTable, availableWidth: 358)
    assertRectangularNonOverlappingGrid(table: wideTable, size: wideSize, frames: wideFrames, label: "Wide-358")
    check(wideSize.width > 358, "Wide 5-col table should overflow for horizontal scroll, got \(wideSize.width)")
    let notesCell = wideFrames[2 * 5 + 4]!
    let expectedNotesHeight = measureWrappedCellHeight(markdown: wideTable.rows[1][4], width: notesCell.width)
    check(notesCell.height >= expectedNotesHeight - 1, "Wide table notes row must fit wrapped text")

    // Large Dynamic Type (accessibility3) with scaled metrics must expand row heights and keep every column <= viewport.
    // Exercise the production cell styling and @ScaledMetric path as well as
    // the controlled grid geometry below. macOS may not scale like iOS.
    for typeSize in [DynamicTypeSize.large, .accessibility3] {
        func renderedHeight(_ table: MarkdownTable) -> CGFloat {
            let view = MarkdownTableView(table: table, availableWidth: 358)
                .frame(width: 358, alignment: .leading)
                .environment(\.palette, .light)
                .environment(\.dynamicTypeSize, typeSize)
            return NSHostingView(rootView: view).fittingSize.height
        }
        let compact = MarkdownTable(
            header: codyTable.header,
            alignments: codyTable.alignments,
            rows: codyTable.rows.map { _ in ["A", "B"] }
        )
        check(renderedHeight(codyTable) > renderedHeight(compact),
              "Production table must expand for multiline rows at \(typeSize)")
    }

    let largeMetrics = MarkdownTableMetrics(
        minColumnWidth: 96,
        preferredWrapWidth: 240,
        maxScrollColumnWidth: 480,
        horizontalPadding: 14,
        verticalPadding: 12
    )
    let (axSize, axFrames) = layoutGrid(
        table: codyTable,
        availableWidth: 358,
        metrics: largeMetrics,
        dynamicTypeSize: .accessibility3
    )
    assertRectangularNonOverlappingGrid(table: codyTable, size: axSize, frames: axFrames, label: "Cody-AX3")
    check(axFrames[0]!.width <= 358 && axFrames[1]!.width <= 358, "AX3 columns must each fit within phone viewport")
    let axQuarantineRight = axFrames[6 * 2 + 1]!
    let axExpectedHeight = measureWrappedCellHeight(
        markdown: codyTable.rows[5][1],
        width: axQuarantineRight.width,
        metrics: largeMetrics,
        dynamicTypeSize: .accessibility3
    )
    check(axQuarantineRight.height >= axExpectedHeight - 1, "AX3 wrapped row must fit large type")

    // Wide iPad / conversationMaxWidth (704pt): Cody table fits comfortably without clipping.
    let (ipadSize, ipadFrames) = layoutGrid(table: codyTable, availableWidth: 704)
    assertRectangularNonOverlappingGrid(table: codyTable, size: ipadSize, frames: ipadFrames, label: "Cody-704")
    check(ipadSize.width <= 704 + 0.5, "Cody table should fit inside 704pt container")

    // Edge cases: streaming header-only table, empty row, ragged row, unbreakable URL.
    let edgeTable = MarkdownTable(
        header: ["Name", "Target"],
        alignments: [.leading, .trailing],
        rows: [
            ["", ""],
            ["LongURL", "https://example.internal/downloads/quarantine/very-long-unbreakable-identifier-segment-2026"],
            ["ShortRow"]
        ]
    )
    let (edgeSize, edgeFrames) = layoutGrid(table: edgeTable, availableWidth: 343)
    assertRectangularNonOverlappingGrid(table: edgeTable, size: edgeSize, frames: edgeFrames, label: "Edge-343")
    check(edgeSize.width <= 343 + 0.5, "Edge table must fit within 343pt")
    check(edgeFrames[1 * 2]!.height > 0, "Empty row must preserve non-zero row height")

    let headerOnly = MarkdownTable(header: ["App", "Job"], alignments: [.leading, .leading], rows: [])
    let (headerOnlySize, headerOnlyFrames) = layoutGrid(table: headerOnly, availableWidth: 358)
    assertRectangularNonOverlappingGrid(table: headerOnly, size: headerOnlySize, frames: headerOnlyFrames, label: "HeaderOnly")

    // Unconstrained initial pass (before onGeometryChange supplies container width) still fits multiline rows.
    let (nilWidthSize, nilWidthFrames) = layoutGrid(table: codyTable, availableWidth: nil)
    assertRectangularNonOverlappingGrid(table: codyTable, size: nilWidthSize, frames: nilWidthFrames, label: "Cody-nil")
    let defaultView = MarkdownTableView(table: codyTable)
        .frame(width: 358, alignment: .leading)
        .environment(\.palette, .light)
    let defaultViewSize = NSHostingView(rootView: defaultView).fittingSize
    check(defaultViewSize.height >= nilWidthSize.height + 6, "Initial MarkdownTableView pass must fit multiline rows")

    // VoiceOver labels preserved.
    let tableView = MarkdownTableView(table: codyTable)
    check(tableView.accessibilityLabel("**Seerr**", column: 0, isHeader: false) == "App: Seerr", "Cell VoiceOver label")
    check(tableView.accessibilityLabel("", column: 1, isHeader: true) == "Column 2", "Empty header VoiceOver fallback")
}

@main
struct MarkdownTableCheck {
    @MainActor
    static func main() {
        _ = NSApplication.shared
        runSizingChecks()
        runSwiftUILayoutChecks()
        print("Markdown table checks passed (sizing, multiline rows, phone fit, wide scroll, large type, edge cases).")
    }
}

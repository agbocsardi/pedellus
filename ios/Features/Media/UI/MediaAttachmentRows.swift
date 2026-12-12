import SwiftUI
import UIKit

/// A wrapping row layout for attachment chips, so several files share a bubble width
/// instead of forcing a column.
public struct MediaFlowLayout: SwiftUI.Layout {
    public var horizontalSpacing: CGFloat
    public var verticalSpacing: CGFloat

    public init(horizontalSpacing: CGFloat = 6, verticalSpacing: CGFloat = 6) {
        self.horizontalSpacing = horizontalSpacing
        self.verticalSpacing = verticalSpacing
    }

    public struct Cache {
        var sizes: [CGSize] = []
    }

    public func makeCache(subviews: Subviews) -> Cache {
        Cache(sizes: subviews.map { $0.sizeThatFits(.unspecified) })
    }

    public func updateCache(_ cache: inout Cache, subviews: Subviews) {
        cache.sizes = subviews.map { $0.sizeThatFits(.unspecified) }
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        let maxWidth = proposal.width ?? 360
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widest: CGFloat = 0
        for size in cache.sizes {
            let width = min(size.width, maxWidth)
            if x > 0, x + width > maxWidth {
                x = 0
                y += rowHeight + verticalSpacing
                rowHeight = 0
            }
            rowHeight = max(rowHeight, size.height)
            widest = max(widest, x + width)
            x += width + horizontalSpacing
        }
        return CGSize(width: min(maxWidth, widest), height: y + rowHeight)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        let maxWidth = bounds.width
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        for (index, subview) in subviews.enumerated() {
            let size = cache.sizes.indices.contains(index) ? cache.sizes[index] : subview.sizeThatFits(.unspecified)
            let width = min(size.width, maxWidth)
            if x > 0, x + width > maxWidth {
                x = 0
                y += rowHeight + verticalSpacing
                rowHeight = 0
            }
            subview.place(
                at: CGPoint(x: bounds.minX + x, y: bounds.minY + y),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: width, height: size.height)
            )
            rowHeight = max(rowHeight, size.height)
            x += width + horizontalSpacing
        }
    }
}

/// A message's (or a queued send's) files: images, voice notes, artifacts and chips.
/// The list owns the two native presentations the PWA has: a full-screen artifact viewer
/// and a downloaded-file preview/share sheet.
@MainActor
public struct MediaAttachmentList: View {
    public let files: [MediaFileInfo]
    public let images: MediaImageLoader
    public let fetcher: MediaFileFetcher
    /// When the app wants to present its own artifact viewer, it handles the tap; the
    /// default presents this module's sandboxed viewer.
    public let onOpenArtifact: ((MediaFileInfo) -> Void)?

    @State private var previewFile: MediaFileInfo?
    @State private var artifactFile: MediaFileInfo?

    public init(
        files: [MediaFileInfo],
        images: MediaImageLoader,
        fetcher: MediaFileFetcher,
        onOpenArtifact: ((MediaFileInfo) -> Void)? = nil
    ) {
        self.files = Array(files.prefix(MediaLimits.standard.maxAttachments))
        self.images = images
        self.fetcher = fetcher
        self.onOpenArtifact = onOpenArtifact
    }

    public var body: some View {
        MediaPaletteReader { palette in
            MediaFlowLayout(horizontalSpacing: 6, verticalSpacing: 6) {
                ForEach(files) { file in
                    row(file, palette: palette)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .sheet(item: $previewFile) { file in
            MediaFilePreviewScreen(file: file, fetcher: fetcher)
        }
        .fullScreenCover(item: $artifactFile) { file in
            MediaArtifactViewer(file: file, fetcher: fetcher)
        }
    }

    @ViewBuilder
    private func row(_ file: MediaFileInfo, palette: MediaPalette) -> some View {
        switch file.kind {
        case .image:
            MediaImageAttachment(file: file, images: images, fetcher: fetcher, palette: palette)
        case .audio:
            MediaVoiceNoteRow(file: file, fetcher: fetcher, palette: palette)
        case .artifact:
            MediaArtifactCard(
                file: file,
                palette: palette,
                fetcher: fetcher,
                onOpen: {
                    if let onOpenArtifact {
                        onOpenArtifact(file)
                    } else {
                        artifactFile = file
                    }
                },
                onPreview: { previewFile = file }
            )
        case .file:
            MediaFileChip(file: file, palette: palette, onTap: { previewFile = file })
        }
    }
}

/// One attachment chip: icon, name, size, and a tap that downloads then previews.
@MainActor
public struct MediaFileChip: View {
    public let file: MediaFileInfo
    public let palette: MediaPalette
    /// A pick that is still uploading / has no id yet.
    public let pending: Bool
    public let onTap: (() -> Void)?

    public init(
        file: MediaFileInfo,
        palette: MediaPalette,
        pending: Bool = false,
        onTap: (() -> Void)? = nil
    ) {
        self.file = file
        self.palette = palette
        self.pending = pending
        self.onTap = onTap
    }

    public var body: some View {
        if let onTap {
            Button(action: onTap) { content }
                .buttonStyle(.plain)
                .accessibilityLabel("\(file.displayName), \(file.sizeText)")
                .accessibilityHint("Opens a preview")
        } else {
            content
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(file.displayName), \(file.sizeText)")
        }
    }

    private var content: some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(palette.primary)
                .frame(width: 32, height: 32)
                .background(palette.muted, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(file.displayName)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.foreground)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Text(file.sizeText)
                    .font(.system(size: 12))
                    .foregroundStyle(palette.mutedForeground)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 6)
        .padding(.horizontal, 10)
        .frame(maxWidth: 280, minHeight: 44, alignment: .leading)
        .background(pending ? palette.muted.opacity(0.7) : palette.card)
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(palette.border, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(Rectangle())
    }

    private var symbol: String {
        switch file.kind {
        case .image: return "photo"
        case .audio: return "waveform"
        case .artifact: return "doc.richtext"
        case .file: return "doc"
        }
    }
}

/// An inline image. With a gateway preview size, its box has the right aspect before the
/// bytes arrive; a tap opens the zoomable viewer.
@MainActor
public struct MediaImageAttachment: View {
    public let file: MediaFileInfo
    public let images: MediaImageLoader
    public let fetcher: MediaFileFetcher
    public let palette: MediaPalette

    @State private var image: UIImage?
    @State private var failed = false
    @State private var showViewer = false
    @State private var showFile = false

    public init(file: MediaFileInfo, images: MediaImageLoader, fetcher: MediaFileFetcher, palette: MediaPalette) {
        self.file = file
        self.images = images
        self.fetcher = fetcher
        self.palette = palette
    }

    public var body: some View {
        if failed {
            MediaFileChip(file: file, palette: palette, onTap: { showFile = true })
                .sheet(isPresented: $showFile) {
                    MediaFilePreviewScreen(file: file, fetcher: fetcher)
                }
        } else {
            Button { showViewer = true } label: { box }
                .buttonStyle(.plain)
                .accessibilityLabel("View \(file.displayName)")
                .task(id: file.id) {
                    guard image == nil else { return }
                    if let ready = images.cached(file, variant: .preview) {
                        image = ready
                        return
                    }
                    do {
                        image = try await images.image(file, variant: .preview)
                    } catch {
                        failed = true
                    }
                }
                .fullScreenCover(isPresented: $showViewer) {
                    MediaImageViewer(file: file, images: images, fetcher: fetcher)
                }
        }
    }

    @ViewBuilder
    private var box: some View {
        if let image {
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: 280, maxHeight: 320)
                .background(palette.muted)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        } else {
            ZStack {
                palette.muted
                ProgressView().tint(palette.mutedForeground)
            }
            .frame(width: placeholderSize.width, height: placeholderSize.height)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .accessibilityHidden(true)
        }
    }

    /// The reserved box for an image whose bytes have not arrived. Uses the gateway's
    /// display-preview pixels; an unknown image gets a modest 4:3 box.
    private var placeholderSize: CGSize {
        let ratio = file.preview?.aspectRatio ?? (4.0 / 3.0)
        let width: CGFloat = 230
        var height = min(320, width / CGFloat(max(ratio, 0.05)))
        height = max(48, height)
        let adjustedWidth = min(280, height * CGFloat(ratio))
        return CGSize(width: max(48, adjustedWidth), height: height)
    }
}

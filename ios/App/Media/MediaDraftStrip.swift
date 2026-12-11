import SwiftUI
import UIKit

/// The files waiting to be sent in one thread, above the composer.
///
/// One row per pick with real upload progress, an honest state line, Retry where trying
/// again could work, and Remove. The strip also carries the composer's one short notice
/// (a refused file, or why a recording ended), which is where the PWA puts its hint.
///
/// The strip applies the app's own gutter, so place it directly above `ComposerView`.
struct MediaDraftStrip: View {
    let composer: MediaComposer
    let thread: String

    @Environment(\.palette) private var palette

    var body: some View {
        let picks = composer.picks(thread: thread)
        let notice = composer.notice
        if !picks.isEmpty || notice != nil {
            VStack(alignment: .leading, spacing: 6) {
                if let notice {
                    Text(notice)
                        .font(Typography.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity)
                        .onAppear { AccessibilityNotification.Announcement(notice).post() }
                }
                if !picks.isEmpty {
                    strip(picks)
                }
            }
            .padding(.horizontal, Layout.gutter)
        }
    }

    private func strip(_ picks: [MediaPick]) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(picks) { pick in
                    MediaPickChip(
                        pick: pick,
                        palette: palette,
                        fileURL: composer.localFile(pick),
                        onRetry: { composer.retry(pick, thread: thread) },
                        onRemove: { composer.remove(pick, thread: thread) }
                    )
                }
            }
            .padding(.vertical, 2)
        }
        .scrollIndicators(.hidden)
        .mask {
            LinearGradient(
                stops: [
                    .init(color: .black, location: 0),
                    .init(color: .black, location: 0.94),
                    .init(color: .clear, location: 1),
                ],
                startPoint: .leading,
                endPoint: .trailing
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(
            picks.count == 1 ? "1 file to send" : "\(picks.count) files to send"
        )
    }
}

/// One staged pick: thumbnail or kind icon, name, state, Retry and Remove.
private struct MediaPickChip: View {
    let pick: MediaPick
    let palette: Palette
    let fileURL: URL?
    let onRetry: () -> Void
    let onRemove: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var thumbnail: UIImage?

    var body: some View {
        HStack(spacing: 8) {
            thumbnailView

            VStack(alignment: .leading, spacing: 1) {
                Text(pick.displayName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(caption)
                    .font(.caption)
                    .foregroundStyle(isFailed ? palette.destructive : palette.secondaryInk)
                    .lineLimit(1)
            }
            .frame(maxWidth: textLimit, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(pick.displayName), \(caption)")

            if canRetry {
                Button(action: onRetry) {
                    Text("Retry")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Retry \(pick.displayName)")
            }

            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 28, height: 28)
                    .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(palette.muted))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(pick.displayName)")
        }
        .padding(.leading, 4)
        .padding(.trailing, 2)
        .frame(minHeight: 44)
        .background(palette.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(
                    isFailed ? palette.destructive.opacity(0.55) : palette.border,
                    lineWidth: 0.5
                )
        )
        .overlay(alignment: .bottom) { progressBar }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .task(id: pick.localID) { loadThumbnail() }
    }

    @ViewBuilder
    private var thumbnailView: some View {
        if let thumbnail {
            Image(uiImage: thumbnail)
                .resizable()
                .scaledToFill()
                .frame(width: 34, height: 34)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityHidden(true)
        } else {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(palette.secondaryInk)
                .frame(width: 34, height: 34)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous).fill(palette.muted)
                )
                .accessibilityHidden(true)
        }
    }

    /// Determinate, because the transport reports real bytes: a made-up sweep would be a lie.
    @ViewBuilder
    private var progressBar: some View {
        if let fraction = pick.progress {
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Rectangle().fill(palette.muted)
                    Rectangle()
                        .fill(palette.accent)
                        .frame(width: proxy.size.width * CGFloat(min(1, max(0.02, fraction))))
                }
            }
            .frame(height: 2)
            .animation(reduceMotion ? nil : .linear(duration: 0.2), value: fraction)
            .accessibilityHidden(true)
        }
    }

    private var symbol: String {
        switch pick.kind {
        case .image: "photo"
        case .audio: "waveform"
        case .file: "doc"
        case .artifact: "doc.richtext"
        }
    }

    private var isFailed: Bool {
        if case .failed = pick.state { return true }
        return false
    }

    /// Room for the name: narrower while Retry shares the row, wider at accessibility sizes
    /// where a one-line name would otherwise be truncated to a few characters.
    private var textLimit: CGFloat {
        if dynamicTypeSize.isAccessibilitySize { return 220 }
        return canRetry ? 110 : 150
    }

    private var canRetry: Bool {
        switch pick.state {
        case .waiting, .failed: true
        default: false
        }
    }

    /// The PWA's state line: a recorded note shows its length once it has landed, and every
    /// other pick shows its size.
    private var caption: String {
        let label: String
        switch pick.state {
        case .staged:
            label = "Ready"
        case .uploading(let fraction):
            label = "Uploading \(Int((min(1, max(0, fraction)) * 100).rounded()))%"
        case .uploaded:
            label = "Ready"
        case .waiting(let error):
            label = error == .rateLimited ? "Too many uploads; tap Retry" : "Waiting for connection"
        case .failed(let error):
            label = error == .rateLimited ? "Too many uploads; tap Retry" : "Upload failed"
        }
        if pick.isVoiceNote {
            if pick.uploadID != nil, let length = pick.durationText { return length }
            return label
        }
        return "\(label) · \(pick.sizeText)"
    }

    /// A bounded local thumbnail. The bytes are this device's own copy, so no request and
    /// no gateway credential is involved.
    private func loadThumbnail() {
        guard pick.kind == .image, thumbnail == nil, let fileURL else { return }
        thumbnail = MediaImageLoader.downsampledImage(at: fileURL, maxPixel: 120)
    }
}

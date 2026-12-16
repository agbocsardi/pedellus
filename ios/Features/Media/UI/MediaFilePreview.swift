import QuickLook
import SwiftUI
import UIKit

/// Native Quick Look over a downloaded local file. Quick Look only ever sees the local
/// copy: no gateway URL and no authentication reaches the preview extension.
@MainActor
public struct MediaQuickLookView: UIViewControllerRepresentable {
    public let fileURL: URL

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    public func makeCoordinator() -> Coordinator { Coordinator(fileURL: fileURL) }

    public func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    public func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        context.coordinator.fileURL = fileURL
        controller.reloadData()
    }

    @MainActor
    public final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var fileURL: URL

        init(fileURL: URL) { self.fileURL = fileURL }

        public func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

        public func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            MediaPreviewItem(url: fileURL)
        }
    }
}

final class MediaPreviewItem: NSObject, QLPreviewItem {
    let previewItemURL: URL?
    let previewItemTitle: String?

    init(url: URL) {
        previewItemURL = url
        previewItemTitle = url.lastPathComponent
        super.init()
    }
}

/// A downloaded file: bounded authenticated fetch, then native Quick Look with a share
/// action over the same local copy. A missing file says so instead of showing an
/// authentication error page.
@MainActor
public struct MediaFilePreviewScreen: View {
    public let file: MediaFileInfo
    public let fetcher: MediaFileFetcher

    @Environment(\.dismiss) private var dismiss
    @State private var downloaded: DownloadedMediaFile?
    @State private var error: MediaError?
    @State private var showShare = false

    public init(file: MediaFileInfo, fetcher: MediaFileFetcher) {
        self.file = file
        self.fetcher = fetcher
    }

    public var body: some View {
        MediaPaletteReader { palette in
            ZStack {
                palette.background.ignoresSafeArea()
                VStack(spacing: 0) {
                    header(palette)
                    content(palette)
                }
            }
        }
        .task { await load() }
        .sheet(isPresented: $showShare) {
            if let downloaded {
                MediaShareSheet(fileURL: downloaded.url)
            }
        }
    }

    private func header(_ palette: MediaPalette) -> some View {
        HStack(spacing: 10) {
            Button { dismiss() } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.foreground)
                    .frame(width: 44, height: 44)
                    .background(palette.muted, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close")

            VStack(alignment: .leading, spacing: 1) {
                Text(file.displayName)
                    .font(.headline)
                    .foregroundStyle(palette.foreground)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(file.sizeText)
                    .font(.caption)
                    .foregroundStyle(palette.mutedForeground)
            }
            Spacer(minLength: 8)
            Button { showShare = true } label: {
                Image(systemName: "square.and.arrow.up")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.foreground)
                    .frame(width: 44, height: 44)
                    .background(palette.muted, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(downloaded == nil)
            .accessibilityLabel("Share")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(palette.card)
        .overlay(alignment: .bottom) { Divider().overlay(palette.border) }
    }

    @ViewBuilder
    private func content(_ palette: MediaPalette) -> some View {
        if let downloaded {
            MediaQuickLookView(fileURL: downloaded.url)
        } else if let error {
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(palette.mutedForeground)
                Text(error.ownerMessage(name: file.displayName))
                    .font(.callout)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(palette.foreground)
                    .padding(.horizontal, 28)
                Button("Try again") {
                    self.error = nil
                    Task { await load() }
                }
                .buttonStyle(.bordered)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ProgressView()
                .tint(palette.mutedForeground)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func load() async {
        guard downloaded == nil, error == nil else { return }
        do {
            downloaded = try await fetcher.download(
                file.id, name: file.name, mimeType: file.mimeType
            )
        } catch let mediaError as MediaError {
            error = mediaError
        } catch {
            self.error = .network
        }
    }
}

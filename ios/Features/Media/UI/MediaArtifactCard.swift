import SwiftUI
import UIKit
import WebKit

/// An artifact in the chat: the sandboxed artifact's inline preview, the two real actions,
/// and the size the gateway announced.
///
/// The preview is the same inert document the full-screen viewer loads, drawn in the tile's
/// fixed box and torn down when the card leaves the screen (see
/// `MediaArtifactInlinePreview`). Nothing in it is interactive: Open and Preview are the
/// only ways out of the bubble.
@MainActor
public struct MediaArtifactCard: View {
    public let file: MediaFileInfo
    public let palette: MediaPalette
    public let fetcher: MediaFileFetcher
    public let onOpen: () -> Void
    /// "Preview" downloads the original (after the agent's artifact bytes) for Quick Look
    /// and the share sheet; it never renders it as a live frame.
    public let onPreview: () -> Void

    public init(
        file: MediaFileInfo,
        palette: MediaPalette,
        fetcher: MediaFileFetcher,
        onOpen: @escaping () -> Void,
        onPreview: @escaping () -> Void
    ) {
        self.file = file
        self.palette = palette
        self.fetcher = fetcher
        self.onOpen = onOpen
        self.onPreview = onPreview
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MediaArtifactInlinePreview(file: file, fetcher: fetcher, palette: palette)
                .frame(height: 168)
                .frame(maxWidth: .infinity)
                .clipped()

            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(file.displayName)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.foreground)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Text("Artifact · \(file.sizeText)")
                    .font(.system(size: 12))
                    .foregroundStyle(palette.mutedForeground)
                    .fixedSize()
            }
            .padding(.top, 8)
            .padding(.horizontal, 12)

            HStack(spacing: 8) {
                Button(action: onOpen) {
                    Text("Open")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.primaryForeground)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(palette.primary, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the sandboxed artifact viewer")

                Button(action: onPreview) {
                    Text("Preview")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.foreground)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(palette.muted, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityHint("Downloads the file for Quick Look and sharing")
            }
            .padding(8)
        }
        .frame(width: 280)
        .background(palette.card)
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(palette.border, lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

/// Full-screen artifact viewer. The document is fetched with the app's authenticated
/// request (bounded 2 MiB), then rendered from a string in a non-persistent WebView with
/// no cookies, no bridge and no network. Close, Share and Download are native chrome
/// above the frame, so they are reachable by touch even when the artifact owns focus.
@MainActor
public struct MediaArtifactViewer: View {
    public let file: MediaFileInfo
    public let fetcher: MediaFileFetcher

    @Environment(\.dismiss) private var dismiss
    @State private var html: String?
    @State private var ruleList: WKContentRuleList?
    @State private var error: MediaError?
    @State private var shareURL: URL?
    @State private var showShare = false
    @State private var preparingShare = false
    @State private var note: String?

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
                    if let note {
                        Text(note)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(palette.foreground)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(palette.muted, in: Capsule())
                            .padding(.bottom, 16)
                    }
                }
            }
        }
        .task { await load() }
        .sheet(isPresented: $showShare) {
            if let shareURL {
                MediaShareSheet(fileURL: shareURL)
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

            Text(file.displayName)
                .font(.headline)
                .foregroundStyle(palette.foreground)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)

            if preparingShare {
                ProgressView().tint(palette.mutedForeground)
            }
            Button { prepareShare() } label: {
                Image(systemName: "square.and.arrow.up")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(palette.foreground)
                    .frame(width: 44, height: 44)
                    .background(palette.muted, in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(preparingShare)
            .accessibilityLabel("Share")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(palette.card)
        .overlay(alignment: .bottom) { Divider().overlay(palette.border) }
    }

    @ViewBuilder
    private func content(_ palette: MediaPalette) -> some View {
        if let html {
            ArtifactWebView(
                html: html,
                ruleList: ruleList,
                backgroundColor: UIColor(palette.background)
            )
            .accessibilityLabel("\(file.displayName) artifact")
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
        guard html == nil, error == nil else { return }
        do {
            if ruleList == nil {
                ruleList = await ArtifactSandbox.rules()
            }
            html = try await ArtifactSandbox.document(for: file, fetcher: fetcher)
        } catch let mediaError as MediaError {
            error = mediaError
        } catch {
            self.error = .unreadableData
        }
    }

    /// Sharing downloads the original (not the artifact view) and hands the share sheet a
    /// local file; the artifact frame never gets a URL to fetch.
    private func prepareShare() {
        preparingShare = true
        note = nil
        Task {
            defer { preparingShare = false }
            do {
                let downloaded = try await fetcher.download(
                    file.id, name: file.name, mimeType: file.mimeType
                )
                shareURL = downloaded.url
                showShare = true
            } catch let mediaError as MediaError {
                note = mediaError.ownerMessage(name: file.displayName)
            } catch {
                note = MediaError.shareUnavailable.ownerMessage()
            }
        }
    }
}

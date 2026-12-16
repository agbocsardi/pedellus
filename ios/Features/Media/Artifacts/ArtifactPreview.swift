import SwiftUI
import UIKit
import WebKit

/// The one way an artifact becomes something a WebView may display.
///
/// Both surfaces — the tile's inline preview and the full-screen viewer — go through this:
/// the bytes come from the bounded authenticated artifact request
/// (`LIMITS.artifactBytes`), and the only document that reaches WebKit is the inert one
/// `ArtifactPolicy` builds. The frame itself never receives a URL, a cookie or a bridge
/// (`ArtifactWebView`), so a preview can reuse the viewer's restrictions exactly.
@MainActor
public enum ArtifactSandbox {
    /// The compiled content-rule list, compiled once per process. A failed compile returns
    /// nil, and the CSP still refuses network, so the sandbox degrades rather than opens.
    public static func rules() async -> WKContentRuleList? {
        await ArtifactContentRules.compile()
    }

    /// The inert document for `file`, or the error the caller should report honestly.
    public static func document(for file: MediaFileInfo, fetcher: MediaFileFetcher) async throws -> String {
        let fetched = try await fetcher.artifactData(file.id)
        return try ArtifactPolicy.document(
            data: fetched.data,
            contentType: fetched.contentType ?? file.mimeType,
            fileName: file.displayName
        )
    }
}

/// An artifact's inline preview: the same sandboxed document the full-screen viewer shows,
/// in the tile's fixed box, and only while this card is on screen.
///
/// It is the PWA's still preview (`Attachments.tsx`, `ArtifactCard`): the frame takes no
/// pointer input, so a tap or drag over it still reaches the message list and only Open and
/// Preview act. The document is fetched when the card appears and dropped when it leaves, so
/// an artifact scrolled past keeps no live script context and no retained bytes; the card
/// leaves the screen for the full-screen viewer, so one artifact never keeps a second live
/// frame.
@MainActor
public struct MediaArtifactInlinePreview: View {
    public let file: MediaFileInfo
    public let fetcher: MediaFileFetcher
    public let palette: MediaPalette

    @State private var document: String?
    @State private var rules: WKContentRuleList?
    /// This instance could not show the artifact; the tile keeps its still placeholder.
    @State private var failed = false
    @State private var visible = false

    public init(file: MediaFileInfo, fetcher: MediaFileFetcher, palette: MediaPalette) {
        self.file = file
        self.fetcher = fetcher
        self.palette = palette
    }

    public var body: some View {
        ZStack {
            palette.muted
            if let document {
                ArtifactWebView(
                    html: document,
                    ruleList: rules,
                    backgroundColor: UIColor(palette.muted)
                )
                // A preview, not an editor: every gesture and every bit of accessibility
                // stays with the card's own actions.
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            } else {
                placeholder
            }
        }
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        .task(id: visible ? file.id : nil) {
            if visible { await load() } else { unload() }
        }
        .onDisappear { unload() }
    }

    private var placeholder: some View {
        VStack(spacing: 4) {
            Image(systemName: "doc.richtext")
                .font(.system(size: 26, weight: .regular))
            Text("Preview")
                .font(.system(size: 12))
        }
        .foregroundStyle(palette.mutedForeground)
        .accessibilityHidden(true)
    }

    private func load() async {
        guard document == nil, !failed else { return }
        do {
            let list = await ArtifactSandbox.rules()
            let html = try await ArtifactSandbox.document(for: file, fetcher: fetcher)
            guard !Task.isCancelled else { return }
            rules = list
            document = html
        } catch {
            guard !Task.isCancelled else { return }
            failed = true
        }
    }

    /// Leaving the screen drops the document and its frame; scrolling back in fetches again
    /// rather than keeping an artifact's script context alive out of view.
    private func unload() {
        failed = false
        document = nil
        rules = nil
    }
}

import PedellusCore
import SwiftUI

/// The bridge from the wire's `AttachmentInfo` to this app's display value.
///
/// Ids come from the gateway, so nothing becomes a URL until it has the protocol's
/// upload-id shape; `kind` is carried over as announced and never inferred from bytes.
enum MediaAttachmentAdapter {
    static func file(_ attachment: PedellusCore.AttachmentInfo) -> MediaFileInfo? {
        guard let id = MediaUploadID(rawValue: attachment.id) else { return nil }
        let preview = attachment.preview.flatMap {
            MediaPreviewSize(width: $0.width, height: $0.height)
        }
        return MediaFileInfo(
            id: id,
            name: attachment.name,
            mimeType: attachment.type,
            byteCount: attachment.size,
            kind: kind(of: attachment.kind),
            preview: preview
        )
    }

    /// Well-formed attachments only, bounded like the protocol (`LIMITS.maxAttachments`).
    static func files(
        _ attachments: [PedellusCore.AttachmentInfo],
        limits: MediaLimits = .standard
    ) -> [MediaFileInfo] {
        attachments.prefix(limits.maxAttachments).compactMap(file)
    }

    private static func kind(of kind: PedellusCore.AttachmentInfo.Kind) -> MediaKind {
        switch kind {
        case .image: .image
        case .audio: .audio
        case .artifact: .artifact
        case .file: .file
        }
    }
}

/// A message's files: inline images with a zoomable viewer, voice notes with real
/// duration and progress, file chips that download then open Quick Look, and artifacts
/// whose Open action presents the sandboxed artifact viewer.
struct MediaMessageAttachments: View {
    let services: MediaServices
    let attachments: [PedellusCore.AttachmentInfo]

    @Environment(\.palette) private var palette

    var body: some View {
        let files = MediaAttachmentAdapter.files(attachments)
        if !files.isEmpty {
            MediaAttachmentList(files: files, images: services.images, fetcher: services.files)
                .mediaPalette(MediaPalette(palette))
        }
    }
}

extension MediaPalette {
    /// The app's resolved palette. Both are the PWA's semantic hex values, so injecting this
    /// one keeps media chrome and the shell on the same palette in light and dark.
    init(_ palette: Palette) {
        self.init(
            background: palette.background,
            card: palette.card,
            foreground: palette.ink,
            muted: palette.muted,
            mutedForeground: palette.secondaryInk,
            border: palette.border,
            primary: palette.accent,
            primaryForeground: palette.accentInk,
            bubble: palette.bubble,
            bubbleInk: palette.bubbleInk,
            amber: palette.amber,
            destructive: palette.destructive
        )
    }
}

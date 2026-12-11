import SwiftUI

/// A recorded voice note in a message: one 44pt play/pause target, the kind label, and
/// the real length/progress the player reports (empty until known, never a guess).
@MainActor
public struct MediaVoiceNoteRow: View {
    public let file: MediaFileInfo
    public let fetcher: MediaFileFetcher
    public let palette: MediaPalette

    @StateObject private var player: VoiceNotePlayerModel
    @State private var showFile = false

    public init(file: MediaFileInfo, fetcher: MediaFileFetcher, palette: MediaPalette) {
        self.file = file
        self.fetcher = fetcher
        self.palette = palette
        _player = StateObject(wrappedValue: VoiceNotePlayerModel(fetcher: fetcher, file: file))
    }

    public var body: some View {
        if player.failed {
            MediaFileChip(file: file, palette: palette, onTap: { showFile = true })
                .sheet(isPresented: $showFile) {
                    MediaFilePreviewScreen(file: file, fetcher: fetcher)
                }
        } else {
            HStack(spacing: 8) {
                Button { player.toggle() } label: {
                    Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(palette.primaryForeground)
                        .frame(width: 44, height: 44)
                        .background(palette.primary, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(player.isPlaying ? "Pause voice note" : "Play voice note")
                .accessibilityValue(player.isPlaying ? "Playing" : "Paused")

                VStack(alignment: .leading, spacing: 2) {
                    Text(file.displayName)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.foreground)
                        .lineLimit(1)
                    Text(caption)
                        .font(.system(size: 12))
                        .foregroundStyle(palette.mutedForeground)
                        .monospacedDigit()
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, 4)
            .padding(.leading, 4)
            .padding(.trailing, 14)
            .frame(minHeight: 44)
            .background(palette.card)
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .strokeBorder(palette.border, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
            .task { await player.prepare() }
            .onDisappear { player.stop() }
        }
    }

    private var caption: String {
        guard let duration = player.duration else { return "" }
        if player.isPlaying || player.progress > 0 {
            let current = duration * player.progress
            return "\(MediaFormat.length(current)) / \(MediaFormat.length(duration))"
        }
        return MediaFormat.length(duration)
    }
}

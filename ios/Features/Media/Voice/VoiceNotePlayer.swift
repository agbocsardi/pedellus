import AVFoundation
import Foundation

/// Plays one voice note through `AVAudioPlayer`, from the same bounded authenticated
/// download as every other file. Duration and progress come from the player, never from
/// a guess; a file the device cannot decode surfaces as `failed` for a plain chip.
@MainActor
public final class VoiceNotePlayerModel: NSObject, ObservableObject, AVAudioPlayerDelegate {
    @Published public private(set) var isPlaying = false
    @Published public private(set) var duration: TimeInterval?
    @Published public private(set) var progress: Double = 0
    @Published public private(set) var failed = false

    private let fetcher: MediaFileFetcher
    private let file: MediaFileInfo
    private var player: AVAudioPlayer?
    private var ticker: Task<Void, Never>?
    private var preparing = false

    public init(fetcher: MediaFileFetcher, file: MediaFileInfo) {
        self.fetcher = fetcher
        self.file = file
        super.init()
    }

    /// Duration metadata for the row, without starting playback.
    public func prepare() async {
        await loadIfNeeded()
    }

    /// Play if paused, pause if playing.
    public func toggle() {
        Task { @MainActor in
            await loadIfNeeded()
            guard let player, !failed else { return }
            if player.isPlaying {
                player.pause()
                isPlaying = false
                stopTicker()
                deactivateSession()
            } else {
                guard activateSession() else {
                    failed = true
                    return
                }
                player.play()
                isPlaying = true
                startTicker()
            }
        }
    }

    /// Stop and release the audio session (the row disappeared or the app is leaving).
    public func stop() {
        player?.stop()
        player = nil
        isPlaying = false
        progress = 0
        stopTicker()
        deactivateSession()
    }

    // MARK: Internals

    private func loadIfNeeded() async {
        guard player == nil, !preparing, !failed else { return }
        preparing = true
        defer { preparing = false }
        do {
            let downloaded = try await fetcher.download(
                file.id, name: file.name, mimeType: file.mimeType
            )
            let player = try AVAudioPlayer(contentsOf: downloaded.url)
            player.delegate = self
            player.prepareToPlay()
            self.player = player
            if player.duration > 0 { duration = player.duration }
        } catch {
            failed = true
        }
    }

    private func activateSession() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true, options: [])
            return true
        } catch {
            return false
        }
    }

    private func deactivateSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    private func startTicker() {
        ticker?.cancel()
        ticker = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard let self, let player = self.player, player.isPlaying else { return }
                let total = self.duration ?? player.duration
                self.progress = total > 0 ? min(1, max(0, player.currentTime / total)) : 0
            }
        }
    }

    private func stopTicker() {
        ticker?.cancel()
        ticker = nil
    }
}

extension VoiceNotePlayerModel {
    nonisolated public func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            self.isPlaying = false
            self.progress = 1
            self.stopTicker()
            self.deactivateSession()
        }
    }

    nonisolated public func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor in
            self.isPlaying = false
            self.failed = true
            self.stopTicker()
        }
    }
}

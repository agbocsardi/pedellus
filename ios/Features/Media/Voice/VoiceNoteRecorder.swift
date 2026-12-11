import AVFoundation
import Foundation
import UIKit

/// Why a voice note stopped without the owner tapping Stop.
public enum VoiceNoteStopReason: String, Sendable, Equatable {
    case cap
    case size
    case audioInterruption
    case background
    case threadChange
    case writeAccess

    /// Fixed owner-facing line; never an exception description.
    public var hint: String {
        switch self {
        case .cap:
            return "Recording stopped at 5 minutes."
        case .size:
            return "Recording reached the upload limit and was discarded."
        case .audioInterruption:
            return "Recording stopped when audio was interrupted."
        case .background:
            return "Recording stopped when the app went to the background."
        case .threadChange:
            return "Recording stopped when you left the thread."
        case .writeAccess:
            return "Recording stopped when the thread became read-only."
        }
    }
}

/// A finished recording on disk, in this module's private temporary directory. The caller
/// uploads it (or keeps it as a composer chip) and eventually deletes it.
public struct VoiceNoteDraft: Sendable, Equatable {
    public let url: URL
    /// The upload name (`Voice note 14:32.m4a`), already bounded by the protocol.
    public let name: String
    public let mimeType: String
    public let duration: TimeInterval
    public let byteCount: Int
    /// The automatic reason it ended, or nil for an explicit Stop.
    public let stop: VoiceNoteStopReason?

    public func delete() {
        try? FileManager.default.removeItem(at: url)
    }

    public var sizeText: String { MediaFormat.bytes(byteCount) }
    public var durationText: String { MediaFormat.length(duration) }
}

/// Native voice-note recording with real metering and time, the PWA's five-minute and
/// upload-size caps, and honest ends when the app or the thread takes the recorder away.
///
/// The microphone permission prompt happens inside `start(threadID:)` — on the owner's
/// tap — and never at init. Drafts are preserved where the PWA preserves them (cap,
/// interruption, background, thread change, read-only) and discarded when they could not
/// be uploaded (size cap).
@MainActor
public final class VoiceNoteRecorder: NSObject, ObservableObject {
    public enum Phase: Sendable, Equatable {
        case idle
        case requestingPermission
        case recording
        case stopped(VoiceNoteStopReason)
        case failed(MediaError)
    }

    /// A voice note stops at five minutes: longer is a file transfer, not a message.
    public static let maxDuration: TimeInterval = 5 * 60

    @Published public private(set) var phase: Phase = .idle
    @Published public private(set) var elapsed: TimeInterval = 0
    /// `0…1` from `AVAudioRecorder`'s average power, for the recording row.
    @Published public private(set) var level: Double = 0
    /// The most recent finished recording that was kept (nil after a cancel or a discard).
    @Published public private(set) var draft: VoiceNoteDraft?

    public let limits: MediaLimits
    private let directory: URL
    private var recorder: AVAudioRecorder?
    private var startedAt: Date?
    private var currentThread: String?
    private var meterTask: Task<Void, Never>?
    private var ticks = 0
    private var observers: [NSObjectProtocol] = []

    public init(limits: MediaLimits = .standard, directory: URL? = nil) {
        self.limits = limits
        self.directory = directory ?? FileManager.default.temporaryDirectory
            .appendingPathComponent("PedellusMediaVoice", isDirectory: true)
        super.init()
    }

    public var isRecording: Bool { recorder != nil }

    /// Whether this device currently has an audio input; the composer can hide the mic.
    public static func microphoneAvailable() -> Bool {
        AVAudioSession.sharedInstance().isInputAvailable
    }

    // MARK: Start

    /// Ask for the microphone (first time only) and start one recording. A second call
    /// while a prompt or a recording is live is ignored rather than opening a second
    /// stream.
    public func start(threadID: String) async throws {
        guard recorder == nil, phase != .requestingPermission, phase != .recording else { return }
        phase = .requestingPermission
        let granted = await Self.requestPermission()
        guard phase == .requestingPermission else { throw MediaError.cancelled }
        guard granted else {
            phase = .failed(.microphoneDenied)
            throw MediaError.microphoneDenied
        }
        guard recorder == nil else { return }

        do {
            try prepareDirectory()
            pruneRecordings()
            try activateSession()
            let url = directory.appendingPathComponent("\(UUID().uuidString).m4a", isDirectory: false)
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 44_100.0,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 64_000,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
            ]
            let recorder = try AVAudioRecorder(url: url, settings: settings)
            recorder.isMeteringEnabled = true
            recorder.delegate = self
            guard recorder.record() else { throw MediaError.recordingUnavailable }
            self.recorder = recorder
            self.startedAt = Date()
            self.currentThread = threadID
            self.elapsed = 0
            self.level = 0
            self.ticks = 0
            self.draft = nil
            self.phase = .recording
            addObservers()
            startMetering()
        } catch let mediaError as MediaError {
            phase = .failed(mediaError)
            deactivateSession()
            throw mediaError
        } catch {
            phase = .failed(.recordingUnavailable)
            deactivateSession()
            throw MediaError.recordingUnavailable
        }
    }

    // MARK: Stop and lifecycle

    /// Stop and hand back the audio. `nil` when nothing usable was captured.
    @discardableResult
    public func stop() -> VoiceNoteDraft? {
        finish(reason: nil)
    }

    /// Discard the recording and let the microphone go.
    public func cancel() {
        guard let recorder else {
            phase = .idle
            return
        }
        recorder.stop()
        self.recorder = nil
        meterTask?.cancel()
        meterTask = nil
        removeObservers()
        try? FileManager.default.removeItem(at: recorder.url)
        deactivateSession()
        startedAt = nil
        currentThread = nil
        elapsed = 0
        level = 0
        phase = .idle
    }

    /// The app moved to another thread: end the note and keep it for the thread it
    /// belonged to (the caller shows it as a chip there).
    @discardableResult
    public func threadDidChange(to threadID: String) -> VoiceNoteDraft? {
        guard recorder != nil, let currentThread, currentThread != threadID else { return nil }
        return finish(reason: .threadChange)
    }

    /// The thread turned read-only while recording.
    @discardableResult
    public func writeAccessLost() -> VoiceNoteDraft? {
        guard recorder != nil else { return nil }
        return finish(reason: .writeAccess)
    }

    /// The app was backgrounded; iOS stops the microphone, so the note ends honestly.
    @discardableResult
    public func appDidEnterBackground() -> VoiceNoteDraft? {
        guard recorder != nil else { return nil }
        return finish(reason: .background)
    }

    /// Remove the kept draft (the app decided not to send it).
    public func clearDraft() {
        draft?.delete()
        draft = nil
    }

    public var durationText: String { MediaFormat.clock(elapsed) }

    // MARK: Internals

    @discardableResult
    private func finish(reason: VoiceNoteStopReason?) -> VoiceNoteDraft? {
        guard let recorder else { return nil }
        let started = startedAt ?? Date()
        let captured = elapsed
        recorder.stop()
        self.recorder = nil
        meterTask?.cancel()
        meterTask = nil
        removeObservers()
        deactivateSession()

        let url = recorder.url
        let size = fileSize(at: url)
        let duration = captured > 0 ? captured : max(0, Date().timeIntervalSince(started))
        startedAt = nil
        currentThread = nil
        elapsed = 0
        level = 0
        ticks = 0

        if size <= 0 || size > limits.uploadBytes {
            try? FileManager.default.removeItem(at: url)
            if size > limits.uploadBytes {
                phase = .failed(.fileTooLarge(limit: limits.uploadBytes))
            } else {
                phase = .failed(.nothingRecorded)
            }
            return nil
        }

        let draft = VoiceNoteDraft(
            url: url,
            name: MediaName.voiceNote(at: started),
            mimeType: "audio/mp4",
            duration: duration,
            byteCount: size,
            stop: reason
        )
        self.draft = draft
        let nextPhase: Phase = reason.map { .stopped($0) } ?? .idle
        phase = nextPhase
        return draft
    }

    private func startMetering() {
        meterTask?.cancel()
        meterTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(100))
                guard let self, self.recorder != nil else { return }
                self.tick()
            }
        }
    }

    private func tick() {
        guard let recorder, let startedAt else { return }
        recorder.updateMeters()
        let power = recorder.averagePower(forChannel: 0)
        level = max(0, min(1, (Double(power) + 55) / 55))
        elapsed = max(0, Date().timeIntervalSince(startedAt))
        ticks += 1
        if elapsed >= Self.maxDuration {
            finish(reason: .cap)
            return
        }
        // The file is the only place the true byte count exists mid-recording; polling it
        // every half second catches the size cap long before the five-minute one.
        if ticks % 5 == 0, fileSize(at: recorder.url) > limits.uploadBytes {
            finish(reason: .size)
        }
    }

    private func prepareDirectory() throws {
        do {
            try FileManager.default.createDirectory(
                at: directory, withIntermediateDirectories: true,
                attributes: [
                    .posixPermissions: 0o700,
                    .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
                ]
            )
        } catch {
            throw MediaError.recordingUnavailable
        }
    }

    /// Keep the temporary recording directory bounded: at most ten files, none older
    /// than a day. The app stages or deletes a draft promptly; pruning only reaps what
    /// was left behind.
    private func pruneRecordings(keeping limit: Int = 10, maxAge: TimeInterval = 24 * 60 * 60) {
        let manager = FileManager.default
        guard let names = try? manager.contentsOfDirectory(atPath: directory.path) else { return }
        var files: [(url: URL, modified: Date)] = names.map { name in
            let url = directory.appendingPathComponent(name)
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?
                .contentModificationDate ?? .distantPast
            return (url, modified)
        }
        files.sort { $0.modified < $1.modified }
        let cutoff = Date().addingTimeInterval(-maxAge)
        while let oldest = files.first, files.count > limit || oldest.modified < cutoff {
            try? manager.removeItem(at: oldest.url)
            files.removeFirst()
        }
    }

    private func activateSession() throws {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .default, options: [])
            try session.setActive(true, options: [])
        } catch {
            throw MediaError.recordingUnavailable
        }
    }

    private func deactivateSession() {
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }

    private func fileSize(at url: URL) -> Int {
        let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attributes?[.size] as? NSNumber)?.intValue ?? 0
    }

    private func removeObservers() {
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
        observers.removeAll()
    }

    private func addObservers() {
        removeObservers()
        let center = NotificationCenter.default
        observers.append(center.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] notification in
            let raw = (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue ?? 0
            guard AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            Task { @MainActor in
                guard let self, self.recorder != nil else { return }
                self.finish(reason: .audioInterruption)
            }
        })
        observers.append(center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in _ = self?.appDidEnterBackground() }
        })
    }

    private static func requestPermission() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        case .undetermined:
            return await withCheckedContinuation { continuation in
                AVAudioApplication.requestRecordPermission { granted in
                    continuation.resume(returning: granted)
                }
            }
        @unknown default:
            return false
        }
    }
}

extension VoiceNoteRecorder: AVAudioRecorderDelegate {
    nonisolated public func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        // The recorder ended without our Stop (an interruption, or the system reclaiming
        // audio). Keep what was captured rather than losing it silently.
        Task { @MainActor in
            guard self.recorder != nil else { return }
            self.finish(reason: .audioInterruption)
        }
    }

    nonisolated public func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        Task { @MainActor in
            guard self.recorder != nil else { return }
            self.cancel()
            self.phase = .failed(.recordingUnavailable)
        }
    }
}

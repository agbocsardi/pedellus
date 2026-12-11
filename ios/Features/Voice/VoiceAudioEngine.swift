import AVFAudio
import Foundation
import UIKit

/// Native call audio: AEC capture at the hardware format converted to 16 kHz
/// mono s16le, and playback of the gateway's PCM at its announced rate.
///
/// Everything is main-actor state. The input tap runs on Core Audio's render
/// thread; it only hands a copied mono block to `VoiceCapturePipeline` (a
/// `Sendable` value protected by a mutex) and hops the resulting frames back to
/// the main actor.
@MainActor
public final class VoiceAudioEngine {
    public enum StartError: Error, Sendable, Equatable {
        /// The audio session could not be configured or activated.
        case session
        /// Voice processing (echo cancellation) could not be enabled.
        case voiceProcessing
        /// The input format is not one this engine can read (hardware capture
        /// is float32; anything else is refused rather than misinterpreted).
        case unsupportedInputFormat
        /// `AVAudioEngine` refused to start.
        case engine
    }

    public enum PlaybackError: Error, Sendable, Equatable {
        /// More than `maxPlaybackQueuedSeconds` of agent audio waits to play.
        case overrun
        /// The engine is not running (call ended or a route change failed).
        case stopped
    }

    /// Internal playback format; the mixer converts to the current hardware route.
    private static let engineSampleRate = 48_000.0
    private static let captureBufferFrames: AVAudioFrameCount = 1_024
    private static let levelInterval: CFTimeInterval = 0.05

    public private(set) var isRunning = false
    public private(set) var playbackRate = VoiceProtocol.defaultPlaybackRate

    /// 16 kHz s16le capture frames for the uplink. Delivered on the main actor,
    /// in capture order, only while running and unmuted.
    public var onCaptureFrame: ((Data) -> Void)?
    /// Normalised 0…1 microphone level, throttled to 20 Hz.
    public var onInputLevel: ((Double) -> Void)?
    /// Agent audio became audible (first buffer of a reply queued).
    public var onPlaybackStarted: (() -> Void)?
    /// Everything queued has finished playing (or was stopped): the `idle` moment.
    public var onPlaybackDrained: (() -> Void)?
    /// An audio-session interruption began; the call cannot continue.
    public var onInterruption: (() -> Void)?
    /// The input route went away (headset unplugged, microphone taken).
    public var onMicrophoneLost: (() -> Void)?
    /// The engine could not recover its nodes after a route/configuration change.
    public var onFailure: (() -> Void)?

    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let session = AVAudioSession.sharedInstance()
    private let capture = VoiceCapturePipeline()

    private var observers: [NSObjectProtocol] = []
    private var active = false
    private var muted = false
    private var tapInstalled = false
    private var playerAttached = false
    private var restarting = false
    private var lastLevelAt: CFTimeInterval = 0

    /// Bumped whenever queued playback must be discarded, so a completion from
    /// a stopped buffer can never drain or stop a later reply.
    private var playbackGeneration = 0
    private var playbackResampler = VoiceLinearResampler(targetRate: VoiceAudioEngine.engineSampleRate)
    private var scheduledSeconds: Double = 0
    private var pendingBuffers = 0
    private var hasPlayedSinceIdle = false

    public init() {}

    // MARK: - Permission

    /// Ask once, from the explicit start action. Never at app launch.
    public static func requestRecordPermission() async -> Bool {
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

    // MARK: - Lifecycle

    /// Configure the session, enable voice processing, install the input tap,
    /// connect the player and start the engine. Synchronous by nature of
    /// `AVAudioEngine`; throws instead of leaving a half-started call.
    public func start(muted: Bool) throws {
        guard !active else { return }
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .allowBluetoothHFP]
            )
            try session.setActive(true)
        } catch {
            releaseSession()
            throw StartError.session
        }
        self.muted = muted
        capture.setMuted(muted)
        playbackResampler = VoiceLinearResampler(targetRate: Self.engineSampleRate)
        do {
            try configureNodes()
        } catch {
            teardown()
            throw error
        }
        active = true
        installObservers()
    }

    /// Release every resource once; safe to call from any failure path.
    public func teardown() {
        guard active || tapInstalled || playerAttached || engine.isRunning else {
            releaseSession()
            uninstallObservers()
            return
        }
        active = false
        playbackGeneration += 1
        player.stop()
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        engine.stop()
        if playerAttached {
            engine.detach(player)
            playerAttached = false
        }
        engine.reset()
        scheduledSeconds = 0
        pendingBuffers = 0
        hasPlayedSinceIdle = false
        playbackResampler.reset()
        capture.setMuted(true)
        releaseSession()
        uninstallObservers()
    }

    public func setMuted(_ muted: Bool) {
        guard self.muted != muted else { return }
        self.muted = muted
        capture.setMuted(muted)
        if muted, let onInputLevel { onInputLevel(0) }
    }

    // MARK: - Playback

    /// The gateway's announced rate. Already-queued audio is kept: it was
    /// converted to the engine's format at receipt.
    public func setPlaybackRate(_ rate: Int) {
        guard rate != playbackRate,
              (VoiceProtocol.minPlaybackRate...VoiceProtocol.maxPlaybackRate).contains(rate) else { return }
        playbackRate = rate
        playbackResampler.reset()
    }

    /// Schedule one agent audio frame. Throws `.overrun` when the 30-second
    /// bound would be exceeded (the caller hangs up); otherwise a malformed or
    /// empty frame is simply not scheduled.
    public func play(_ data: Data) throws {
        guard active, engine.isRunning else { throw PlaybackError.stopped }
        let floats = VoicePCM.floats(fromS16LE: data)
        guard !floats.isEmpty else { return }
        let converted = playbackResampler.process(floats, sampleRate: Double(playbackRate))
        guard !converted.isEmpty,
              let buffer = Self.makeBuffer(samples: converted, sampleRate: Self.engineSampleRate) else { return }
        let duration = Double(buffer.frameLength) / Self.engineSampleRate
        guard scheduledSeconds + duration <= VoiceProtocol.maxPlaybackQueuedSeconds else {
            throw PlaybackError.overrun
        }
        if !hasPlayedSinceIdle {
            hasPlayedSinceIdle = true
            onPlaybackStarted?()
        }
        scheduledSeconds += duration
        pendingBuffers += 1
        let generation = playbackGeneration
        player.scheduleBuffer(buffer, at: nil, options: [], completionCallbackType: .dataPlayedBack) {
            [weak self] _ in
            Task { @MainActor [weak self] in
                self?.bufferFinished(generation: generation, duration: duration)
            }
        }
        if !player.isPlaying { player.play() }
    }

    /// Barge-in: drop everything queued and playing. The drain is reported so
    /// the gateway knows a following utterance is not echo of audio that is gone.
    public func stopPlayback() {
        guard active else { return }
        playbackGeneration += 1
        player.stop()
        playbackResampler.reset()
        let wasAudible = scheduledSeconds > 0 || pendingBuffers > 0 || hasPlayedSinceIdle
        scheduledSeconds = 0
        pendingBuffers = 0
        hasPlayedSinceIdle = false
        player.play()
        if wasAudible { onPlaybackDrained?() }
    }

    private func bufferFinished(generation: Int, duration: Double) {
        guard generation == playbackGeneration else { return }
        scheduledSeconds = max(0, scheduledSeconds - duration)
        pendingBuffers = max(0, pendingBuffers - 1)
        guard pendingBuffers == 0 else { return }
        scheduledSeconds = 0
        guard hasPlayedSinceIdle else { return }
        hasPlayedSinceIdle = false
        onPlaybackDrained?()
    }

    // MARK: - Node configuration

    private func configureNodes() throws {
        // Voice processing (AEC) is mandatory for a speaker call: refuse a call
        // that would echo rather than pretend it has cancellation.
        do {
            try engine.inputNode.setVoiceProcessingEnabled(true)
        } catch {
            throw StartError.voiceProcessing
        }
        let inputFormat = engine.inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
              inputFormat.commonFormat == .pcmFormatFloat32 else {
            throw StartError.unsupportedInputFormat
        }
        let pipeline = capture
        let sampleRate = inputFormat.sampleRate
        engine.inputNode.installTap(
            onBus: 0,
            bufferSize: Self.captureBufferFrames,
            format: inputFormat
        ) { [weak self] buffer, _ in
            guard let mono = Self.monoSamples(from: buffer) else { return }
            let output = pipeline.process(mono: mono, sampleRate: sampleRate)
            guard !output.frames.isEmpty || output.level > 0 else { return }
            let frames = output.frames
            let level = output.level
            Task { @MainActor [weak self] in
                guard let self, output.generation == pipeline.generation else { return }
                self.deliverCapture(frames: frames, level: level)
            }
        }
        tapInstalled = true

        if !playerAttached {
            engine.attach(player)
            playerAttached = true
        }
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Self.engineSampleRate,
            channels: 1,
            interleaved: false
        ) else {
            throw StartError.engine
        }
        engine.connect(player, to: engine.mainMixerNode, format: format)
        engine.prepare()
        do {
            try engine.start()
        } catch {
            throw StartError.engine
        }
        player.play()
        isRunning = true
    }

    private func deliverCapture(frames: [Data], level: Float) {
        guard active else { return }
        if let onInputLevel {
            let now = CACurrentMediaTime()
            if now - lastLevelAt >= Self.levelInterval {
                lastLevelAt = now
                onInputLevel(Double(min(1, max(0, level))))
            }
        }
        guard !frames.isEmpty, let onCaptureFrame else { return }
        for frame in frames where !frame.isEmpty { onCaptureFrame(frame) }
    }

    /// Copy and downmix the tap buffer's float channels. The tap's buffer is
    /// only valid for the callback, so this copies before hopping to the actor.
    nonisolated private static func monoSamples(from buffer: AVAudioPCMBuffer) -> [Float]? {
        let frames = Int(buffer.frameLength)
        guard frames > 0, let channels = buffer.floatChannelData else { return nil }
        let channelCount = Int(buffer.format.channelCount)
        guard channelCount > 0 else { return nil }
        if channelCount == 1 {
            return Array(UnsafeBufferPointer(start: channels[0], count: frames))
        }
        var mixed = [Float](repeating: 0, count: frames)
        for channel in 0..<channelCount {
            let samples = channels[channel]
            for index in 0..<frames { mixed[index] += samples[index] }
        }
        let scale = 1 / Float(channelCount)
        for index in 0..<frames { mixed[index] *= scale }
        return mixed
    }

    nonisolated private static func makeBuffer(samples: [Float], sampleRate: Double) -> AVAudioPCMBuffer? {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: false
        ), let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
           let channel = buffer.floatChannelData else { return nil }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
            guard let base = source.baseAddress else { return }
            channel[0].update(from: base, count: samples.count)
        }
        return buffer
    }

    // MARK: - Session events

    private func installObservers() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: session,
            queue: .main
        ) { [weak self] note in
            let raw = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) ?? 0
            let began = AVAudioSession.InterruptionType(rawValue: raw) == .began
            Task { @MainActor [weak self] in
                guard began else { return }
                self?.onInterruption?()
            }
        })
        observers.append(center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: session,
            queue: .main
        ) { [weak self] note in
            let raw = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
            let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
            Task { @MainActor [weak self] in
                self?.handleRouteChange(reason)
            }
        })
        observers.append(center.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.restartAfterConfigurationChange()
            }
        })
    }

    private func uninstallObservers() {
        let center = NotificationCenter.default
        for observer in observers { center.removeObserver(observer) }
        observers.removeAll()
    }

    private func handleRouteChange(_ reason: AVAudioSession.RouteChangeReason?) {
        guard active, !restarting else { return }
        if reason == .oldDeviceUnavailable, session.currentRoute.inputs.isEmpty {
            onMicrophoneLost?()
            return
        }
        restartAfterConfigurationChange()
    }

    /// Rebuild the nodes after a route or engine configuration change. This is
    /// local audio recovery, not a retry of anything that reached the gateway;
    /// a failure ends the call honestly.
    private func restartAfterConfigurationChange() {
        guard active, !restarting else { return }
        restarting = true
        defer { restarting = false }
        let wasAudible = scheduledSeconds > 0 || pendingBuffers > 0 || hasPlayedSinceIdle
        playbackGeneration += 1
        player.stop()
        scheduledSeconds = 0
        pendingBuffers = 0
        hasPlayedSinceIdle = false
        playbackResampler.reset()
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        engine.stop()
        engine.reset()
        do {
            try configureNodes()
            // The rebuild dropped queued playback; tell the gateway the queue is
            // drained so a following utterance is not read as echo.
            if wasAudible { onPlaybackDrained?() }
        } catch {
            teardown()
            onFailure?()
        }
    }

    private func releaseSession() {
        isRunning = false
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }
}

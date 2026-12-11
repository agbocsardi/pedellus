import Foundation
import Synchronization

/// PCM conversion shared by capture and playback, free of AVFoundation so the
/// invariants can be exercised without audio hardware.
public enum VoicePCM {
    /// Decoded signed-16 little-endian mono. A trailing odd byte is ignored
    /// (the PWA floors to whole samples too).
    public static func floats(fromS16LE data: Data) -> [Float] {
        let samples = data.count / 2
        guard samples > 0 else { return [] }
        var out = [Float](repeating: 0, count: samples)
        data.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            for index in 0..<samples {
                let bits = UInt16(bytes[index * 2]) | (UInt16(bytes[index * 2 + 1]) << 8)
                out[index] = Float(Int16(bitPattern: bits)) / 32_768
            }
        }
        return out
    }

    /// Encoded signed-16 little-endian mono, explicitly little endian regardless
    /// of host byte order.
    public static func s16le(from samples: [Float]) -> Data {
        var data = Data(capacity: samples.count * 2)
        for sample in samples {
            let value = int16(clamping: sample)
            let bits = UInt16(bitPattern: value)
            data.append(UInt8(bits & 0xFF))
            data.append(UInt8(bits >> 8))
        }
        return data
    }

    public static func int16(clamping sample: Float) -> Int16 {
        if sample.isNaN { return 0 }
        if sample <= -1 { return -32_768 }
        if sample >= 1 { return 32_767 }
        return Int16(sample * 32_768)
    }

    /// Root-mean-square amplitude of a block, 0 for silence.
    public static func rms(_ samples: [Float]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sum: Double = 0
        for sample in samples { sum += Double(sample) * Double(sample) }
        return Float((sum / Double(samples.count)).squareRoot())
    }
}

/// Streaming linear-interpolation resampler, the same construction as the PWA's
/// capture worklet: positions run in input samples, the previous block's last
/// sample covers the boundary interval, and state carries across blocks so the
/// stream stays continuous.
public struct VoiceLinearResampler: Sendable {
    public let targetRate: Double
    private var phase: Double = 0
    private var tail: Float = 0

    public init(targetRate: Double) {
        self.targetRate = targetRate
    }

    public mutating func reset() {
        phase = 0
        tail = 0
    }

    /// Resample one mono block. `sampleRate` is the block's real rate (the
    /// hardware rate for capture, the gateway's announced rate for playback).
    public mutating func process(_ mono: [Float], sampleRate: Double) -> [Float] {
        guard sampleRate > 0, targetRate > 0, mono.count > 1 else {
            if let last = mono.last { tail = last }
            phase = 0
            return []
        }
        let step = sampleRate / targetRate
        guard step > 0, step.isFinite else { return [] }
        var out: [Float] = []
        out.reserveCapacity(Int(Double(mono.count) / step) + 2)
        var position = phase
        while position < Double(mono.count) - 1 {
            let index = Int(position.rounded(.down))
            let lower = index < 0 ? tail : mono[index]
            let fraction = Float(position - Double(index))
            out.append(lower + (mono[index + 1] - lower) * fraction)
            position += step
        }
        phase = position - Double(mono.count)
        return out
    }
}

/// Capture-side pipeline: hardware-format mono floats in, 16 kHz s16le frames
/// plus a level snapshot out. Mute is enforced here so the audio thread never
/// hands the engine audio from the muted side of a toggle, and a half-collected
/// chunk is dropped on every change.
public final class VoiceCapturePipeline: Sendable {
    /// One output frame: 100 ms of 16 kHz mono s16le (3 200 bytes), well under
    /// `VoiceProtocol.maxAudioFrameBytes`.
    public static let chunkSamples = 1_600
    public static let chunkBytes = chunkSamples * 2

    public struct Output: Sendable, Equatable {
        public let frames: [Data]
        let generation: UInt64
        /// Normalised 0…1 level for UI metering (RMS × 6, clamped).
        public let level: Float
    }

    private struct State: Sendable {
        var resampler = VoiceLinearResampler(targetRate: Double(VoiceProtocol.inputSampleRate))
        var muted = false
        var generation: UInt64 = 0
        var chunk: [Float] = []
    }

    private let state = Mutex(State())
    var generation: UInt64 { state.withLock { $0.generation } }

    public init() {}

    public func setMuted(_ muted: Bool) {
        state.withLock { state in
            if state.muted != muted {
                state.muted = muted
                state.generation &+= 1
                state.chunk.removeAll(keepingCapacity: true)
                state.resampler.reset()
            }
        }
    }

    /// Called from the input tap's audio thread. Allocates per block; this is a
    /// companion-app call capture, not a hard-realtime instrument, and the same
    /// work happens on the web's audio worklet.
    public func process(mono: [Float], sampleRate: Double) -> Output {
        let inputLevel = VoicePCM.rms(mono)
        return state.withLock { state in
            guard !state.muted else {
                state.chunk.removeAll(keepingCapacity: true)
                state.resampler.reset()
                return Output(frames: [], generation: state.generation, level: 0)
            }
            let resampled = state.resampler.process(mono, sampleRate: sampleRate)
            guard !resampled.isEmpty else {
                return Output(frames: [], generation: state.generation, level: Self.normalised(inputLevel))
            }
            var frames: [Data] = []
            for sample in resampled {
                state.chunk.append(sample)
                if state.chunk.count == Self.chunkSamples {
                    frames.append(VoicePCM.s16le(from: state.chunk))
                    state.chunk.removeAll(keepingCapacity: true)
                }
            }
            return Output(frames: frames, generation: state.generation, level: Self.normalised(inputLevel))
        }
    }

    private static func normalised(_ rms: Float) -> Float {
        min(1, max(0, rms * 6))
    }
}

import Foundation

/// Fixed wire contract for native voice calls (`GET /v1/voice`, protocol v2).
///
/// Source of truth: `pwa/protocol/v2.ts` (`VOICE`, `VoiceClientFrame`,
/// `VoiceServerFrame`) and `pwa/protocol/v2.md` ("Voice calls"), with the design
/// in `docs/VOICE.md`. Nothing here is durable, and nothing here carries a
/// credential: the caller supplies an already-authenticated URL request.
public enum VoiceProtocol {
    /// App → gateway audio: PCM s16le mono at this rate.
    public static let inputSampleRate = 16_000
    /// One binary audio frame from the app; one second of input.
    public static let maxAudioFrameBytes = 32_000
    /// One text frame in either direction.
    public static let maxTextFrameBytes = 4_096
    /// URLSession's ceiling for a single inbound message. Larger audio frames
    /// are refused rather than buffered; the gateway's own frames are small.
    public static let maxInboundMessageBytes = 1_048_576
    /// Playback until the gateway announces a rate (it announces before audio;
    /// the PWA uses the same default).
    public static let defaultPlaybackRate = 24_000
    public static let minPlaybackRate = 8_000
    public static let maxPlaybackRate = 48_000
    /// How much agent audio may wait to play before the call hangs up.
    public static let maxPlaybackQueuedSeconds = 30.0

    // Close codes (protocol v2, `CLOSE` and `VOICE`).
    public static let closeUnauthorized = 4_401
    public static let closeProtocolViolation = 4_400
    public static let closeVersion = 4_426
    public static let closeNotConfigured = 4_404
    public static let closeReplaced = 4_409
    public static let closeNormal = 1_000
    public static let closeNoStatus = 1_005

    /// The gateway's `ready` must arrive within this interval after the socket
    /// starts opening; past it the local resources are released.
    public static let readyTimeout = Duration.seconds(15)
    /// Bound on local audio setup once `ready` arrives.
    public static let localSetupTimeout = Duration.seconds(10)
    /// After a transport error without a known close code, wait this long for a
    /// delegate close before reporting a generic network failure.
    public static let closeFallbackTimeout = Duration.milliseconds(1_500)

    /// One second of input: newer capture frames are dropped past it rather
    /// than queued, so the gateway never hears stale speech.
    public static let maxPendingUplinkFrames =
        max(1, (inputSampleRate * 2) / VoiceCapturePipeline.chunkBytes)
}

/// Why a call ended badly. The engine never owns wording; `VoiceCallScreen`
/// (or the host app) turns one of these into a line of text, exactly as the PWA
/// call screen does.
public enum VoiceFailure: String, Sendable, Equatable, CaseIterable {
    /// The gateway has no `app.voice` (error frame `unavailable`, or close 4404).
    case unavailable
    /// The speech provider failed.
    case provider
    /// The gateway refused the call on this thread.
    case thread
    /// The call's duration or output budget was exhausted.
    case limit
    /// Close 4409: a newer call took over.
    case replaced
    /// Close 4401: this device is not paired.
    case unpaired
    /// Close 4400: a frame broke the contract.
    case protocolViolation = "protocol"
    /// Microphone permission was refused.
    case microphone
    /// The microphone went away mid-call.
    case micLost
    /// Local audio could not start.
    case audio
    /// Agent audio piled up faster than it could play.
    case playback
    /// The socket failed or closed without saying why.
    case network
    /// This device cannot capture/play audio for a call.
    case unsupported
    /// The call's own thread could not be created or switched to its preset.
    case callThread
    /// Every side-thread slot is taken, so the call has no thread of its own.
    case threadLimit
    /// The current episode has no answer after New context.
    case noForkPoint
    /// An audio-session interruption (call, alarm, other audio takeover) ended the call.
    /// Native-only: the web app ends on background instead.
    case interrupted
    /// The host supplied a request the engine refuses (not `wss`, userinfo in
    /// the URL, or an empty thread id). Native-only: the PWA builds its own URL.
    case invalidRequest
}

/// Where the call is. Mirrors the PWA's `VoicePhase` so the screens read alike.
public enum VoicePhase: String, Sendable, Equatable {
    case connecting
    case listening
    case speaking
    case ended
}

/// App → gateway text frames.
public enum VoiceClientFrame: Sendable, Equatable {
    case start(thread: String)
    case interrupt
    case idle(frames: Int)
    case end

    /// The frame as UTF-8 JSON, or `nil` if encoding failed (never expected).
    public var encodedText: String? {
        let object: [String: Any]
        switch self {
        case .start(let thread):
            object = ["type": "start", "thread": thread]
        case .interrupt:
            object = ["type": "interrupt"]
        case .idle(let frames):
            object = ["type": "idle", "frames": frames]
        case .end:
            object = ["type": "end"]
        }
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: []),
              let text = String(data: data, encoding: .utf8) else { return nil }
        return text
    }
}

/// The `error` frame's reason, exactly the four the gateway sends.
public enum VoiceErrorReason: String, Sendable, Equatable {
    case unavailable
    case provider
    case thread
    case limit
}

/// Gateway → app frames.
public enum VoiceServerFrame: Sendable, Equatable {
    case ready
    case heard(text: String, final: Bool)
    case format(sampleRate: Int)
    case stop
    case error(VoiceErrorReason)

    /// Strict parser: a malformed or oversized text frame is ignored, never
    /// fatal (the call lives on), matching the PWA's `onFrame`.
    public static func parse(_ text: String) -> VoiceServerFrame? {
        guard text.utf8.count <= VoiceProtocol.maxTextFrameBytes,
              let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String else { return nil }
        switch type {
        case "ready":
            return .ready
        case "heard":
            guard let heard = object["text"] as? String else { return nil }
            return .heard(text: heard, final: object["final"] as? Bool == true)
        case "format":
            guard let rate = object["sampleRate"] as? Int else { return nil }
            return .format(sampleRate: rate)
        case "stop":
            return .stop
        case "error":
            // An unrecognised reason reads as a plain provider failure, as on the web.
            let raw = object["error"] as? String
            return .error(raw.flatMap(VoiceErrorReason.init(rawValue:)) ?? .provider)
        default:
            return nil
        }
    }
}

public enum VoiceClose {
    /// A close code without an `error` frame: the 44xx codes are the contract,
    /// 1000 is a plain end. Anything else is an unreported network failure.
    public static func failure(for code: Int) -> VoiceFailure? {
        switch code {
        case VoiceProtocol.closeUnauthorized: return .unpaired
        case VoiceProtocol.closeProtocolViolation: return .protocolViolation
        case VoiceProtocol.closeNotConfigured: return .unavailable
        case VoiceProtocol.closeReplaced: return .replaced
        case VoiceProtocol.closeNormal, VoiceProtocol.closeNoStatus: return nil
        default: return .network
        }
    }

    public static let errorReasonFailure: [VoiceErrorReason: VoiceFailure] = [
        .unavailable: .unavailable,
        .provider: .provider,
        .thread: .thread,
        .limit: .limit,
    ]
}

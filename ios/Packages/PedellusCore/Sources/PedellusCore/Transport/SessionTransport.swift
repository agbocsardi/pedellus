import Foundation

/// Suspend for `duration`, or throw `CancellationError` when the caller cancels.
/// Injected so a test (or a future harness) decides which deadlines fire instead of
/// waiting on real time.
public protocol SessionScheduler: Sendable {
    func sleep(for duration: Duration) async throws
}

/// The shipped scheduler: real time.
public struct LiveSessionScheduler: SessionScheduler {
    public init() {}

    public func sleep(for duration: Duration) async throws {
        try await Task.sleep(for: duration)
    }
}

/// The end of one socket. `code` is the peer's close code when the platform reports one
/// (`Wire.Close`), and `nil` for a network drop or a platform that reports no code.
public struct SessionClosed: Error, Equatable, Sendable {
    public let code: Int?

    public init(code: Int?) {
        self.code = code
    }
}

/// One foreground socket. Exists behind a protocol so the replay, refusal-fence and outbox
/// behaviour can be exercised against synthetic frames with no network and no gateway.
public protocol SessionTransport: Sendable {
    func connect(_ request: URLRequest) async throws -> any SessionChannel
}

/// One open WebSocket. Frames are text (UTF-8 JSON) in both directions; `receive` suspends
/// until the gateway sends a frame or the stream ends.
public protocol SessionChannel: Sendable {
    func send(_ frame: Data) async throws
    func receive() async throws -> Data
    func close(code: Int) async
}

/// The shipped transport: an ephemeral `URLSession` with no cookie store, no cache and no
/// redirects. The device cookie is set as a request header by `GatewaySession`, so no other
/// request on the session can pick it up.
public struct URLSessionSessionTransport: SessionTransport {
    public init() {}

    public func connect(_ request: URLRequest) async throws -> any SessionChannel {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.waitsForConnectivity = false
        let recorder = SessionCloseRecorder()
        let session = URLSession(configuration: configuration, delegate: recorder, delegateQueue: nil)
        let task = session.webSocketTask(with: request)
        // Let the session, not URLSession's 1 MiB default, decide what an oversized frame is:
        // records stored before long messages were split replay unchanged.
        task.maximumMessageSize = SessionCloseRecorder.maximumInboundMessageBytes
        task.resume()
        return URLSessionSessionChannel(task: task, session: session, recorder: recorder)
    }
}

/// The peer's close code, reported by the delegate. `URLSessionWebSocketTask.closeCode` is a
/// typed enum that may not carry the gateway's non-standard 44xx codes on every platform build;
/// `didCloseWith` reports the raw code, which is what the session reacts to.
final class SessionCloseRecorder: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    /// Far above `Wire.Limit.frameBytes`: the session refuses what is larger, without a failed socket.
    static let maximumInboundMessageBytes = 32 * 1_024 * 1_024

    private let lock = NSLock()
    private var code: Int?

    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    var closeCode: Int? {
        lock.lock()
        defer { lock.unlock() }
        return code
    }

    func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
    ) {
        lock.lock()
        code = closeCode.rawValue
        lock.unlock()
    }
}

/// A `URLSessionWebSocketTask` as one `SessionChannel`.
final class URLSessionSessionChannel: SessionChannel, @unchecked Sendable {
    private let task: URLSessionWebSocketTask
    private let session: URLSession
    private let recorder: SessionCloseRecorder
    private let lock = NSLock()
    private var finished = false

    init(task: URLSessionWebSocketTask, session: URLSession, recorder: SessionCloseRecorder) {
        self.task = task
        self.session = session
        self.recorder = recorder
    }

    func send(_ frame: Data) async throws {
        try await task.send(.string(String(decoding: frame, as: UTF8.self)))
    }

    func receive() async throws -> Data {
        do {
            switch try await task.receive() {
            case .string(let text):
                return Data(text.utf8)
            case .data(let data):
                return data
            @unknown default:
                throw SessionClosed(code: nil)
            }
        } catch let closed as SessionClosed {
            finishIgnoringClose(code: Wire.Close.normal)
            throw closed
        } catch {
            // Read the peer's close code before invalidating the session: the delegate's report
            // is what distinguishes a revocation from a network drop. One yield lets a delegate
            // hop that raced the failed receive land first.
            var code = recorder.closeCode
            if code == nil {
                await Task.yield()
                code = recorder.closeCode
            }
            if code == nil, task.closeCode.rawValue != 0 {
                code = task.closeCode.rawValue
            }
            finishIgnoringClose(code: Wire.Close.normal)
            throw SessionClosed(code: code)
        }
    }

    func close(code: Int) async {
        finishIgnoringClose(code: code)
    }

    /// Close once; the session's teardown and a failed `receive` may both ask.
    private func finishIgnoringClose(code: Int) {
        lock.lock()
        let already = finished
        finished = true
        lock.unlock()
        guard !already else { return }
        task.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }
}

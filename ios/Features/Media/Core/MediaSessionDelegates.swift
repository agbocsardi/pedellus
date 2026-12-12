import Foundation

/// Shared URLSession delegate: never follows a redirect and never answers an
/// authentication challenge with credentials. A gateway answer that tries to move the
/// request off the trusted origin becomes a delivered response the caller refuses.
open class MediaSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    public override init() { super.init() }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // Protocol v2: credential-bearing requests never follow a redirect.
        completionHandler(nil)
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            completionHandler(.performDefaultHandling, nil)
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}

/// One HTTP answer as the delegates hand it back. Body bytes are bounded.
public struct MediaTransferResponse: Sendable {
    public let url: URL?
    public let status: Int?
    public let headerFields: [String: String]
    public let body: Data
    public let bodyOverflowed: Bool

}

/// Session delegate for one `POST /v1/upload`: byte progress, bounded response
/// accumulation and a resume-once continuation per task.
public final class MediaUploadSessionDelegate: MediaSessionDelegate, URLSessionDataDelegate, @unchecked Sendable {
    /// The most response bytes kept for validation; the gateway's answers are tiny.
    public static let responseBudget = 64 * 1024

    private struct Entry {
        let progress: @Sendable (Int64, Int64) -> Void
        let finish: @Sendable (Result<MediaTransferResponse, Error>) -> Void
    }

    private let lock = NSLock()
    private var entries: [Int: Entry] = [:]
    private var bodies: [Int: Data] = [:]
    private var responses: [Int: (url: URL?, status: Int?, headers: [String: String])] = [:]

    func register(
        _ task: URLSessionTask,
        progress: @escaping @Sendable (Int64, Int64) -> Void,
        finish: @escaping @Sendable (Result<MediaTransferResponse, Error>) -> Void
    ) {
        lock.lock()
        entries[task.taskIdentifier] = Entry(progress: progress, finish: finish)
        bodies[task.taskIdentifier] = Data()
        lock.unlock()
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        lock.lock()
        let http = response as? HTTPURLResponse
        responses[dataTask.taskIdentifier] = (response.url, http?.statusCode, headers(http))
        lock.unlock()
        completionHandler(.allow)
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive data: Data
    ) {
        lock.lock()
        defer { lock.unlock() }
        guard var body = bodies[dataTask.taskIdentifier] else { return }
        let room = Self.responseBudget - body.count
        if room > 0, body.count < Self.responseBudget {
            body.append(data.prefix(room))
            bodies[dataTask.taskIdentifier] = body
        }
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64,
        totalBytesExpectedToSend: Int64
    ) {
        lock.lock()
        let sink = entries[task.taskIdentifier]?.progress
        lock.unlock()
        sink?(totalBytesSent, totalBytesExpectedToSend)
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        lock.lock()
        let entry = entries.removeValue(forKey: task.taskIdentifier)
        let body = bodies.removeValue(forKey: task.taskIdentifier) ?? Data()
        let response = responses.removeValue(forKey: task.taskIdentifier)
        lock.unlock()
        guard let entry else { return }
        if let error {
            entry.finish(.failure(MediaError.fromTransport(error)))
            return
        }
        let overflowed = body.count >= Self.responseBudget
        entry.finish(.success(MediaTransferResponse(
            url: response?.url,
            status: response?.status,
            headerFields: response?.headers ?? [:],
            body: body,
            bodyOverflowed: overflowed
        )))
    }

    private func headers(_ response: HTTPURLResponse?) -> [String: String] {
        guard let all = response?.allHeaderFields else { return [:] }
        var result: [String: String] = [:]
        for (key, value) in all {
            if let name = key as? String, let text = value as? String { result[name] = text }
        }
        return result
    }
}

/// The bounded result of one downloaded file.
public struct DownloadResult: Sendable, Equatable {
    public let url: URL?
    public let status: Int
    public let byteCount: Int
    public let contentType: String?
}

/// Session delegate for one bounded `GET /v1/files/...`: streams to a file it owns,
/// cancels the moment the answer exceeds the caller's limit, and refuses non-200
/// statuses before any body byte is written.
public final class MediaDownloadSessionDelegate: MediaSessionDelegate, URLSessionDataDelegate, @unchecked Sendable {
    private struct Entry {
        let handle: FileHandle
        let limit: Int
        let progress: @Sendable (Int64, Int64) -> Void
        let finish: @Sendable (Result<DownloadResult, MediaError>) -> Void
        var responseURL: URL?
        var status: Int?
        var contentType: String?
        var received: Int
        /// Set when the transfer must abandon: too large, missing, unauthorized.
        var abortError: MediaError?
    }

    private let lock = NSLock()
    private var entries: [Int: Entry] = [:]

    func register(
        _ task: URLSessionTask,
        handle: FileHandle,
        limit: Int,
        progress: @escaping @Sendable (Int64, Int64) -> Void,
        finish: @escaping @Sendable (Result<DownloadResult, MediaError>) -> Void
    ) {
        lock.lock()
        entries[task.taskIdentifier] = Entry(
            handle: handle, limit: limit, progress: progress, finish: finish,
            responseURL: nil, status: nil, contentType: nil, received: 0, abortError: nil
        )
        lock.unlock()
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        lock.lock()
        var entry = entries[dataTask.taskIdentifier]
        let http = response as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        entry?.responseURL = response.url
        entry?.status = status
        entry?.contentType = http?.value(forHTTPHeaderField: "Content-Type")
        let expected = response.expectedContentLength
        let overLimit = expected > 0 && expected > Int64(entry?.limit ?? 0)
        var abort: MediaError?
        if status == 401 { abort = .unauthorized }
        else if status == 404 { abort = .missingRemoteFile }
        else if status != 200 { abort = .server(status: status) }
        else if overLimit { abort = .fileTooLarge(limit: entry?.limit ?? 0) }
        if let abort { entry?.abortError = abort }
        entries[dataTask.taskIdentifier] = entry
        lock.unlock()
        if abort == nil {
            completionHandler(.allow)
        } else {
            completionHandler(.cancel)
            dataTask.cancel()
        }
    }

    public func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive data: Data
    ) {
        lock.lock()
        guard var entry = entries[dataTask.taskIdentifier], entry.abortError == nil else {
            lock.unlock()
            return
        }
        if entry.received + data.count > entry.limit {
            entry.abortError = .fileTooLarge(limit: entry.limit)
            entries[dataTask.taskIdentifier] = entry
            lock.unlock()
            dataTask.cancel()
            return
        }
        do {
            try entry.handle.write(contentsOf: data)
            entry.received += data.count
            entries[dataTask.taskIdentifier] = entry
            lock.unlock()
            entry.progress(Int64(entry.received), -1)
        } catch {
            entry.abortError = .storageFull
            entries[dataTask.taskIdentifier] = entry
            lock.unlock()
            dataTask.cancel()
        }
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        lock.lock()
        let entry = entries.removeValue(forKey: task.taskIdentifier)
        lock.unlock()
        guard let entry else { return }
        try? entry.handle.close()
        if let abort = entry.abortError {
            entry.finish(.failure(abort))
            return
        }
        if let error {
            entry.finish(.failure(MediaError.fromTransport(error)))
            return
        }
        let status = entry.status ?? 0
        guard status == 200, let url = entry.responseURL else {
            entry.finish(.failure(.invalidResponse))
            return
        }
        entry.finish(.success(DownloadResult(
            url: url, status: status, byteCount: entry.received, contentType: entry.contentType
        )))
    }
}

extension MediaError {
    static func fromTransport(_ error: Error) -> MediaError {
        if error is CancellationError { return .cancelled }
        if let urlError = error as? URLError {
            return urlError.code == .cancelled ? .cancelled : .network
        }
        return .network
    }
}

import Foundation

/// The state of one local pick's upload, for a composer row.
public enum MediaUploadState: Sendable, Equatable {
    case idle
    case uploading(fraction: Double)
    case uploaded(MediaUploadID)
    case failed(MediaError)

    public var fraction: Double? {
        if case .uploading(let fraction) = self { return fraction }
        return nil
    }

    public var acceptedID: MediaUploadID? {
        if case .uploaded(let id) = self { return id }
        return nil
    }
}

/// `POST /v1/upload` for picks, one request per local id.
///
/// - Single flight: a second request for the same pick joins the first instead of
///   sending the bytes twice.
/// - Byte progress from the transport, never a simulated timer.
/// - Accepted ids are kept so a send queued while its file was uploading reuses the
///   request's result; `own`/`release` keep a queued send's ids from being reused or
///   discarded by the composer.
/// - Failures are typed and say honestly whether retrying is meaningful.
public actor MediaUploader {
    private nonisolated let boundary: MediaRequestBoundary
    private nonisolated let limits: MediaLimits
    private nonisolated let delegate: MediaUploadSessionDelegate
    private nonisolated let session: URLSession
    private nonisolated let progressBoard = MediaUploadProgressBoard()

    private var inflight: [String: Task<MediaUploadID, Error>] = [:]
    private var accepted: [String: MediaUploadID] = [:]
    private var owned: Set<String> = []
    private let acceptedLimit = 100
    private let ownedLimit = 200

    public init(boundary: MediaRequestBoundary, limits: MediaLimits = .standard) {
        self.boundary = boundary
        self.limits = limits
        let delegate = MediaUploadSessionDelegate()
        self.delegate = delegate
        self.session = boundary.makeSession(delegate: delegate)
    }

    // MARK: Uploading

    /// One pick's upload. The first caller's progress closure receives byte fractions;
    /// a joined caller simply awaits the same request.
    @discardableResult
    public func upload(
        _ file: StagedMediaFile,
        progress: @escaping @Sendable (Double) -> Void = { _ in }
    ) async throws -> MediaUploadID {
        if let done = accepted[file.localID] { return done }
        if let pending = inflight[file.localID] {
            return try await value(of: pending)
        }
        guard file.byteCount > 0, file.byteCount <= limits.uploadBytes else {
            throw MediaError.fileTooLarge(limit: limits.uploadBytes)
        }
        let attributes = try? FileManager.default.attributesOfItem(atPath: file.url.path)
        let onDisk = (attributes?[.size] as? NSNumber)?.intValue ?? 0
        guard onDisk > 0, onDisk <= limits.uploadBytes else { throw MediaError.missingFile }
        let request = try makeUploadRequest(file)
        progressBoard.set(.uploading(fraction: 0), for: file.localID)

        let task = Task<MediaUploadID, Error> {
            try await self.perform(file: file, request: request, progress: progress)
        }
        inflight[file.localID] = task
        do {
            let id = try await value(of: task)
            inflight[file.localID] = nil
            accepted[file.localID] = id
            trimAccepted()
            progressBoard.set(.uploaded(id), for: file.localID)
            return id
        } catch {
            inflight[file.localID] = nil
            let mediaError = (error as? MediaError) ?? .network
            progressBoard.set(.failed(mediaError), for: file.localID)
            throw mediaError
        }
    }

    /// Try a pick that failed: the local bytes are still staged, so this is an explicit
    /// owner action, not a blind background retry. A gateway may still have accepted an
    /// earlier attempt whose answer was lost; that upload is unreferenced and expires.
    @discardableResult
    public func retry(
        _ file: StagedMediaFile,
        progress: @escaping @Sendable (Double) -> Void = { _ in }
    ) async throws -> MediaUploadID {
        cancel(file.localID)
        return try await upload(file, progress: progress)
    }

    /// Cancel the network request for one pick. Nothing durable was promised, so an
    /// accepted-but-unknown upload simply expires unreferenced.
    public func cancel(_ localID: String) {
        if let task = inflight.removeValue(forKey: localID) {
            task.cancel()
        }
        if case .uploading = progressBoard.state(for: localID) {
            progressBoard.set(.idle, for: localID)
        }
    }

    public func state(for localID: String) -> MediaUploadState {
        progressBoard.state(for: localID)
    }

    /// The accepted id for a pick, once its upload has landed.
    public func acceptedID(for localID: String) -> MediaUploadID? {
        accepted[localID]
    }

    /// A queued send now owns these picks' upload ids; only `release` may consume them.
    public func own(_ localIDs: [String]) {
        for localID in localIDs {
            owned.insert(localID)
            if owned.count > ownedLimit, let oldest = owned.first { owned.remove(oldest) }
        }
    }

    /// Undo `own`: the send froze the id onto its entry (consumed) or never queued.
    public func release(_ localID: String) {
        owned.remove(localID)
        accepted.removeValue(forKey: localID)
    }

    /// The pick was dropped, so its accepted id must never be reused — unless a queued
    /// send owns it, in which case the outbox consumes it.
    public func forget(_ localID: String) {
        guard !owned.contains(localID) else { return }
        accepted.removeValue(forKey: localID)
    }

    /// Remove a pick entirely: stop its request and drop its bookkeeping.
    public func remove(_ localID: String) {
        cancel(localID)
        if !owned.contains(localID) { accepted.removeValue(forKey: localID) }
    }

    // MARK: Request building

    /// A 201 body is `{"id":"f_…"}`; anything else is a failure, never a phantom success.
    public static func validatedUploadID(
        status: Int?,
        body: Data,
        bodyOverflowed: Bool = false,
        limit: Int = MediaLimits.standard.uploadBytes
    ) throws -> MediaUploadID {
        let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        let errorName = json?["error"] as? String
        if status == 201, !bodyOverflowed, let raw = json?["id"] as? String,
           let id = MediaUploadID(rawValue: raw) {
            return id
        }
        switch errorName {
        case "rate_limited": throw MediaError.rateLimited
        case "unsupported": throw MediaError.unsupportedGateway
        case "unauthorized": throw MediaError.unauthorized
        case "too_large": throw MediaError.fileTooLarge(limit: limit)
        case "bad_request": throw MediaError.rejected
        default: break
        }
        switch status {
        case 401: throw MediaError.unauthorized
        case 413: throw MediaError.fileTooLarge(limit: limit)
        case 400: throw MediaError.rejected
        case 201: throw MediaError.invalidResponse
        case .some(let code): throw MediaError.server(status: code)
        case .none: throw MediaError.invalidResponse
        }
    }

    /// `Content-Type` and percent-encoded `X-Filename`, on a request the app's factory
    /// authenticated and this module validated.
    func makeUploadRequest(_ file: StagedMediaFile) throws -> URLRequest {
        guard let encodedName = MediaName.xFilename(file.name, limit: limits.uploadNameCharacters) else {
            throw MediaError.rejected
        }
        var request = try boundary.authenticatedRequest(path: MediaPath.upload())
        request.httpMethod = "POST"
        let type = file.mimeType.isEmpty ? "application/octet-stream" : file.mimeType
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.setValue(encodedName, forHTTPHeaderField: "X-Filename")
        return try boundary.validated(request)
    }

    // MARK: Transport

    private nonisolated func perform(
        file: StagedMediaFile,
        request: URLRequest,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws -> MediaUploadID {
        let expected = Int64(file.byteCount)
        let throttle = MediaUploadProgressThrottle()
        let response = try await send(request, fileURL: file.url) { sent, total in
            let denominator = total > 0 ? total : expected
            guard denominator > 0 else { return }
            let fraction = min(1, max(0, Double(sent) / Double(denominator)))
            if throttle.shouldReport(fraction) {
                progress(fraction)
                self.progressBoard.set(.uploading(fraction: fraction), for: file.localID)
            }
        }
        return try Self.validatedUploadID(
            status: response.status,
            body: response.body,
            bodyOverflowed: response.bodyOverflowed,
            limit: limits.uploadBytes
        )
    }

    private nonisolated func send(
        _ request: URLRequest,
        fileURL: URL,
        progress: @escaping @Sendable (Int64, Int64) -> Void
    ) async throws -> MediaTransferResponse {
        let taskBox = TransferTaskBox()
        let resumeBox = TransferResumeBox<MediaTransferResponse>()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<MediaTransferResponse, Error>) in
                resumeBox.store(continuation)
                let task = session.uploadTask(with: request, fromFile: fileURL)
                taskBox.adopt(task)
                delegate.register(task, progress: progress) { result in
                    resumeBox.resume(with: result.mapError { $0 as Error })
                }
                task.resume()
            }
        } onCancel: {
            taskBox.cancel()
        }
    }

    private func value(of task: Task<MediaUploadID, Error>) async throws -> MediaUploadID {
        do {
            return try await task.value
        } catch {
            throw (error as? MediaError) ?? MediaError.network
        }
    }

    private func trimAccepted() {
        while accepted.count > acceptedLimit, let oldest = accepted.keys.first {
            accepted.removeValue(forKey: oldest)
        }
    }
}

/// Holds a URLSession task so cancellation can reach it even while the continuation
/// is being set up.
final class TransferTaskBox: @unchecked Sendable {
    private let lock = NSLock()
    private var task: URLSessionTask?
    private var cancelled = false

    func adopt(_ task: URLSessionTask) {
        lock.lock()
        self.task = task
        let alreadyCancelled = cancelled
        lock.unlock()
        if alreadyCancelled { task.cancel() }
    }

    func cancel() {
        lock.lock()
        cancelled = true
        let task = self.task
        lock.unlock()
        task?.cancel()
    }
}

/// A continuation usable from the session delegate's `@Sendable` callbacks; resumes once.
final class TransferResumeBox<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Value, Error>?
    private var finished = false

    func store(_ continuation: CheckedContinuation<Value, Error>) {
        lock.lock()
        if finished {
            lock.unlock()
            continuation.resume(throwing: MediaError.cancelled)
            return
        }
        self.continuation = continuation
        lock.unlock()
    }

    func resume(with result: Result<Value, Error>) {
        lock.lock()
        guard !finished, let continuation = self.continuation else {
            lock.unlock()
            return
        }
        finished = true
        self.continuation = nil
        lock.unlock()
        continuation.resume(with: result)
    }
}

/// Latest upload fraction for a pick, readable without hopping onto the actor for
/// every URLSession progress callback.
final class MediaUploadProgressBoard: @unchecked Sendable {
    private let lock = NSLock()
    private var states: [String: MediaUploadState] = [:]

    func set(_ state: MediaUploadState, for localID: String) {
        lock.lock()
        states[localID] = state
        lock.unlock()
    }

    func state(for localID: String) -> MediaUploadState {
        lock.lock()
        defer { lock.unlock() }
        return states[localID] ?? .idle
    }
}

/// Limits progress callbacks to visible steps (1%), so a 20 MiB body does not flood
/// the main thread with cell updates.
final class MediaUploadProgressThrottle: @unchecked Sendable {
    private let lock = NSLock()
    private var last = -1

    func shouldReport(_ fraction: Double) -> Bool {
        let step = Int((fraction * 100).rounded(.down))
        lock.lock()
        defer { lock.unlock() }
        guard step > last || fraction >= 1 else { return false }
        last = step
        return true
    }
}

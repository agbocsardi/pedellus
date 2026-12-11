import Foundation
import Observation

public enum AvatarHTTPError: Error, Equatable, Sendable {
    case transport
    case status
    case tooLarge
}

/// Refuses every redirect. The avatar endpoints are static and same-origin, so a
/// redirect is never a legitimate answer and must not silently move the request
/// (or its cache key) somewhere else.
final class AvatarSessionDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// Unauthenticated static reads: ephemeral session, no cookies, no credential
/// storage, no URL cache, no redirects, bounded response bodies.
struct AvatarHTTPClient: Sendable {
    private let configuration: URLSessionConfiguration
    private let delegate: AvatarSessionDelegate
    private let session: URLSession

    init(configuration: URLSessionConfiguration) {
        self.configuration = configuration
        let delegate = AvatarSessionDelegate()
        self.delegate = delegate
        self.session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
    }

    var hardenedConfiguration: URLSessionConfiguration {
        (configuration.copy() as? URLSessionConfiguration) ?? configuration
    }

    /// Downloads to a temporary file and reads it only when it is within bounds,
    /// so an oversized body cannot be buffered in memory.
    func data(for request: URLRequest, maxBytes: Int) async throws -> Data {
        let (fileURL, response) = try await session.download(for: request)
        defer { try? FileManager.default.removeItem(at: fileURL) }
        guard let http = response as? HTTPURLResponse else { throw AvatarHTTPError.transport }
        guard (200...299).contains(http.statusCode) else { throw AvatarHTTPError.status }
        let attributes = try? FileManager.default.attributesOfItem(atPath: fileURL.path)
        guard let size = (attributes?[.size] as? NSNumber)?.intValue, size > 0 else {
            throw AvatarHTTPError.transport
        }
        guard size <= maxBytes else { throw AvatarHTTPError.tooLarge }
        let data = try Data(contentsOf: fileURL)
        guard !data.isEmpty, data.count <= maxBytes else { throw AvatarHTTPError.tooLarge }
        return data
    }
}

/// Loads the gateway's custom avatar manifest and sprite bytes.
///
/// Nothing here runs by itself: the app calls `start()` once for the remembered
/// manifest (offline first paint) and `refresh()` when it wants a fresh answer.
/// Sprite bytes are only fetched when a view asks for one.
@MainActor
@Observable
public final class CustomAvatarLoader {
    public let origin: AvatarOrigin

    /// What the gateway said, or `.unknown` before either call.
    public private(set) var payload: AvatarManifestPayload = .unknown

    /// The most recent fixed diagnostic codes, oldest first.
    public private(set) var diagnostics: [AvatarDiagnostic] = []

    /// Optional sink for the same codes; never receives URLs or host names.
    @ObservationIgnored public var onDiagnostic: ((AvatarDiagnostic) -> Void)?

    @ObservationIgnored private let cache: AvatarCache
    @ObservationIgnored private let client: AvatarHTTPClient
    @ObservationIgnored private var didStart = false
    @ObservationIgnored private var spriteTasks: [AvatarSpriteTarget: Task<SpriteOutcome, Never>] = [:]

    private static let maxDiagnostics = 8

    public init(
        origin: AvatarOrigin,
        cache: AvatarCache,
        sessionConfiguration: URLSessionConfiguration = .ephemeral
    ) {
        self.origin = origin
        self.cache = cache

        let configuration = (sessionConfiguration.copy() as? URLSessionConfiguration) ?? .ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 20
        configuration.waitsForConnectivity = false
        self.client = AvatarHTTPClient(configuration: configuration)
    }

    /// The hardened configuration the loader actually uses, for inspection.
    public var sessionConfiguration: URLSessionConfiguration { client.hardenedConfiguration }

    public var manifest: AvatarManifest? { payload.manifest }

    /// Restores the last successful manifest for offline first paint. Idempotent,
    /// synchronous and network-free; call it once when the origin becomes known.
    public func start() {
        guard !didStart else { return }
        didStart = true
        guard let data = try? cache.loadManifest(origin: origin) else { return }
        do {
            let result = try AvatarManifestDecoder.decode(data, origin: origin)
            payload = result.payload
        } catch {
            record(.cacheReadFailed)
        }
    }

    /// `GET /avatar/manifest.json` without credentials, cookies or a redirect hop.
    /// A failed or malformed answer keeps the manifest that is already displayed.
    public func refresh() async {
        guard let url = origin.manifestURL else {
            record(.originRejected)
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let fetched: Data
        do {
            fetched = try await client.data(for: request, maxBytes: cache.limits.maxManifestBytes)
        } catch AvatarHTTPError.tooLarge {
            record(.manifestTooLarge)
            return
        } catch {
            record(.manifestRequestFailed)
            return
        }

        let result: AvatarManifestDecodeResult
        do {
            result = try AvatarManifestDecoder.decode(fetched, origin: origin)
        } catch {
            record(.manifestRejected)
            return
        }
        if result.rejectedPaths > 0 { record(.manifestPathRejected) }

        switch result.payload {
        case .custom:
            do {
                try cache.storeManifest(fetched, origin: origin)
            } catch {
                record(.cacheWriteFailed)
            }
        case .none, .unknown:
            do {
                try cache.clearManifest(origin: origin)
            } catch {
                record(.cacheWriteFailed)
            }
        }

        if payload != result.payload { payload = result.payload }
    }

    /// Sprite bytes for one validated target: disk cache first, then an
    /// unauthenticated, cookieless, redirect-free fetch.
    public func spriteData(for target: AvatarSpriteTarget) async -> Data? {
        guard target.url.scheme == "https",
              target.url.host == origin.url.host,
              target.url.port == origin.url.port
        else {
            record(.originRejected)
            return nil
        }
        if let cached = try? cache.loadSprite(target, origin: origin) {
            return cached
        }
        if let existing = spriteTasks[target] {
            return await finish(existing, for: target)
        }

        let cache = self.cache
        let origin = self.origin
        let client = self.client
        let maxBytes = cache.limits.maxSpriteBytes
        let requestCachePolicy = client.hardenedConfiguration.requestCachePolicy
        let task = Task.detached(priority: .utility) { () -> SpriteOutcome in
            var request = URLRequest(url: target.url)
            request.httpMethod = "GET"
            request.cachePolicy = requestCachePolicy
            request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            request.setValue("image/*", forHTTPHeaderField: "Accept")
            do {
                let data = try await client.data(for: request, maxBytes: maxBytes)
                try? cache.storeSprite(data, target, origin: origin)
                return .data(data)
            } catch AvatarHTTPError.tooLarge {
                return .failed(.spriteTooLarge)
            } catch {
                return .failed(.spriteRequestFailed)
            }
        }
        spriteTasks[target] = task
        return await finish(task, for: target)
    }

    public func clearDiagnostics() {
        diagnostics.removeAll(keepingCapacity: true)
    }

    /// Lets the rendering layer report a fixed code (decoding or WebKit failure).
    public func report(_ diagnostic: AvatarDiagnostic) {
        record(diagnostic)
    }

    private func finish(_ task: Task<SpriteOutcome, Never>, for target: AvatarSpriteTarget) async -> Data? {
        let outcome = await task.value
        if spriteTasks[target] != nil { spriteTasks[target] = nil }
        switch outcome {
        case .data(let data):
            return data
        case .failed(let diagnostic):
            record(diagnostic)
            return nil
        }
    }

    private func record(_ diagnostic: AvatarDiagnostic) {
        if diagnostics.count >= Self.maxDiagnostics {
            diagnostics.removeFirst(diagnostics.count - Self.maxDiagnostics + 1)
        }
        diagnostics.append(diagnostic)
        onDiagnostic?(diagnostic)
    }
}

private enum SpriteOutcome: Sendable {
    case data(Data)
    case failed(AvatarDiagnostic)
}

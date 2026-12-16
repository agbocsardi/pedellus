import Foundation

/// Builds an authenticated request for one gateway path. The app owns credentials:
/// this module calls the factory, validates the result and sends it, and never reads,
/// stores or logs the token the factory attached.
public typealias MediaRequestFactory = @Sendable (String) -> URLRequest

/// The one origin this feature may talk to: HTTPS, a host, an optional port, and no
/// userinfo, query, fragment or non-root path.
public struct MediaOrigin: Sendable, Equatable {
    public let scheme: String
    public let host: String
    public let port: Int

    public init?(url: URL) {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == "https",
              let rawHost = components.host, !rawHost.isEmpty, rawHost.allSatisfy({ $0.isASCII }),
              components.user == nil, components.password == nil,
              components.percentEncodedQuery == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/",
              components.percentEncodedPath.isEmpty || components.percentEncodedPath == "/"
        else { return nil }
        let port = components.port ?? 443
        guard port > 0, port <= 65_535 else { return nil }
        self.scheme = "https"
        self.host = rawHost.lowercased()
        self.port = port
    }

    /// Whether `url` is an absolute HTTPS URL at exactly this origin, without credentials
    /// and without a fragment. Subresources and redirects are never followed by this module.
    public func contains(_ url: URL) -> Bool {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == "https",
              components.host?.lowercased() == host,
              (components.port ?? 443) == port,
              components.user == nil, components.password == nil,
              components.fragment == nil,
              components.path.hasPrefix("/")
        else { return false }
        return true
    }
}

/// The request boundary every piece of this feature shares: one trusted origin, one
/// app-supplied request factory, no ambient cookies or cache, and redirects refused.
public struct MediaRequestBoundary: Sendable {
    public let origin: MediaOrigin
    private let factory: MediaRequestFactory

    /// Fails for anything but a bare HTTPS origin (protocol v2 pairing rules).
    public init(origin url: URL, factory: @escaping MediaRequestFactory) throws {
        guard let origin = MediaOrigin(url: url) else { throw MediaError.untrustedRequest }
        self.origin = origin
        self.factory = factory
    }

    /// Validate a path this module built before it becomes a URL.
    public static func validatedPath(_ path: String) -> String? {
        guard path.hasPrefix("/v1/"), !path.hasPrefix("//"), !path.hasPrefix("/v1//") else { return nil }
        guard path.utf8.count <= 512 else { return nil }
        guard path.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        guard !path.contains("\\"), !path.contains("#"), !path.contains("\n"), !path.contains("\r") else { return nil }
        let pathOnly = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? path
        guard !pathOnly.contains(".."), !pathOnly.contains("//") else { return nil }
        return path
    }

    /// Validate a request the app factory produced. The module never rewrites or reads
    /// the credentials it carries; it only proves the request cannot leave the origin.
    public func validated(_ request: URLRequest) throws -> URLRequest {
        guard let url = request.url else { throw MediaError.untrustedRequest }
        guard origin.contains(url) else { throw MediaError.untrustedRequest }
        guard let method = request.httpMethod, method == "GET" || method == "POST" else {
            throw MediaError.untrustedRequest
        }
        if let headers = request.allHTTPHeaderFields {
            try Self.validateHeaders(headers)
        }
        return request
    }

    static func validateHeaders(_ headers: [String: String]) throws {
        for (name, value) in headers {
            guard !name.isEmpty,
                  name.rangeOfCharacter(from: .controlCharacters) == nil,
                  value.rangeOfCharacter(from: .newlines) == nil
            else { throw MediaError.untrustedRequest }
        }
    }

    /// Ask the app's factory for an authenticated request and validate it.
    public func authenticatedRequest(path: String) throws -> URLRequest {
        guard Self.validatedPath(path) != nil else { throw MediaError.invalidPath }
        return try validated(factory(path))
    }

    /// An ephemeral session: no cookie storage, no cache, no credential store, no proxy
    /// or URL-protocol tricks, and redirects are refused by the supplied delegate.
    public func makeSession(delegate: URLSessionTaskDelegate?) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 300
        configuration.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
    }
}

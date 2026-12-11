import Foundation

/// A gateway origin the avatar endpoints may be read from.
///
/// Only an HTTPS origin with a host, no credentials, no query, no fragment and a
/// root path is representable. Everything the avatar layer later fetches is built
/// from this value, so a remembered or fetched sprite can never point at another
/// origin than the one the owner paired with.
public struct AvatarOrigin: Hashable, Sendable, CustomStringConvertible {
    /// Normalized origin: `https://host[:port]`, no path, query or fragment.
    public let url: URL

    /// Stable namespace token, lowercased `host[:port]`, for cache namespacing only.
    public let identity: String

    public init?(_ candidate: URL) {
        guard let components = URLComponents(url: candidate, resolvingAgainstBaseURL: false) else { return nil }
        guard components.scheme?.lowercased() == "https" else { return nil }
        guard components.user == nil, components.password == nil else { return nil }
        guard components.query == nil, components.fragment == nil else { return nil }
        guard let host = components.host, !host.isEmpty, !host.contains("%") else { return nil }
        guard components.path.isEmpty || components.path == "/" else { return nil }

        let port = components.port == 443 ? nil : components.port
        var normalized = URLComponents()
        normalized.scheme = "https"
        normalized.host = host.lowercased()
        normalized.port = port
        normalized.path = ""
        guard let url = normalized.url else { return nil }

        self.url = url
        self.identity = port.map { "\(host.lowercased()):\($0)" } ?? host.lowercased()
    }

    /// Description is the origin itself: credentials cannot be part of it.
    public var description: String { identity }

    /// One endpoint inside this origin. The result is refused unless it stayed on
    /// the same scheme, host and port.
    public func endpoint(percentEncodedPath: String, percentEncodedQuery: String? = nil) -> URL? {
        var components = URLComponents()
        components.scheme = "https"
        components.host = url.host
        components.port = url.port
        components.percentEncodedPath = percentEncodedPath
        components.percentEncodedQuery = percentEncodedQuery
        guard let endpoint = components.url else { return nil }
        guard endpoint.scheme == "https", endpoint.host == url.host, endpoint.port == url.port else { return nil }
        return endpoint
    }

    /// `GET /avatar/manifest.json`, unauthenticated by contract.
    public var manifestURL: URL? {
        endpoint(percentEncodedPath: AvatarSpritePath.manifestPath)
    }
}

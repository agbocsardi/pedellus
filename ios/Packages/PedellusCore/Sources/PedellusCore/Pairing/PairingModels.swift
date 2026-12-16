import Foundation

/// A failure while pairing. Every description is fixed text: the pairing code, the device
/// token and the server's response body never appear in an error.
public enum PairingError: Error, Equatable, Sendable, CustomStringConvertible {
    public enum OriginProblem: String, Sendable, CaseIterable {
        case malformed
        case notHTTPS = "not https"
        case userinfo = "userinfo"
        case query = "query"
        case fragment = "fragment"
        case nonRootPath = "non-root path"
        case missingHost = "missing host"
    }

    public enum Rejection: String, Sendable, CaseIterable {
        case badRequest = "bad_request"
        case invalidCode = "invalid_code"
        case rateLimited = "rate_limited"
    }

    case invalidOrigin(OriginProblem)
    case invalidCode
    case invalidLabel
    case rejected(Rejection)
    case unexpectedStatus(Int)
    case redirectRefused
    case missingCookie
    case transport
    case keychain(Int32)
    case corruptCredential

    public var description: String {
        switch self {
        case .invalidOrigin(let problem): return "pairing origin is not allowed: \(problem.rawValue)"
        case .invalidCode: return "pairing code is not a valid code"
        case .invalidLabel: return "device label is not valid"
        case .rejected(let rejection): return "pairing rejected: \(rejection.rawValue)"
        case .unexpectedStatus(let status): return "pairing failed with HTTP \(status)"
        case .redirectRefused: return "pairing request was redirected"
        case .missingCookie: return "pairing response carried no device cookie"
        case .transport: return "pairing request could not be completed"
        case .keychain(let status): return "keychain error \(status)"
        case .corruptCredential: return "stored credential could not be read"
        }
    }
}

/// A gateway origin: HTTPS only, a root URL, no userinfo, query or fragment, and the
/// port the gateway is served on. `https://host/` is the only shape that pairs.
public struct GatewayOrigin: Sendable, Hashable, CustomStringConvertible {
    public let url: URL
    public let host: String
    public let port: Int?

    public init(parsing input: String) throws {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("https://") else {
            throw PairingError.invalidOrigin(lower.hasPrefix("http://") ? .notHTTPS : .malformed)
        }
        // Reject the parts a root origin must not have before URL parsing can normalize them away.
        let authorityAndUp = trimmed.dropFirst("https://".count)
        if authorityAndUp.contains("@") { throw PairingError.invalidOrigin(.userinfo) }
        if authorityAndUp.contains("?") { throw PairingError.invalidOrigin(.query) }
        if authorityAndUp.contains("#") { throw PairingError.invalidOrigin(.fragment) }
        guard !trimmed.contains(where: \.isWhitespace) else {
            throw PairingError.invalidOrigin(.malformed)
        }
        guard let parsed = URL(string: trimmed), parsed.scheme?.lowercased() == "https",
              let parsedHost = parsed.host, !parsedHost.isEmpty else {
            throw PairingError.invalidOrigin(.malformed)
        }
        // DNS names are case-insensitive: one origin has one spelling.
        let host = parsedHost.lowercased()
        guard parsed.user == nil, parsed.password == nil else { throw PairingError.invalidOrigin(.userinfo) }
        guard parsed.query == nil else { throw PairingError.invalidOrigin(.query) }
        guard parsed.fragment == nil else { throw PairingError.invalidOrigin(.fragment) }
        guard parsed.path.isEmpty || parsed.path == "/" else { throw PairingError.invalidOrigin(.nonRootPath) }
        if let port = parsed.port { guard (1...65_535).contains(port) else { throw PairingError.invalidOrigin(.malformed) } }

        var components = URLComponents()
        components.scheme = "https"
        components.host = host
        components.port = parsed.port
        guard let normalized = components.url else { throw PairingError.invalidOrigin(.malformed) }
        self.url = normalized
        self.host = host
        self.port = parsed.port
    }

    /// The pairing endpoint on this origin.
    public var pairURL: URL? { URL(string: "v1/pair", relativeTo: url)?.absoluteURL }

    public var description: String {
        if let port { return "https://\(host):\(port)/" }
        return "https://\(host)/"
    }
}

/// One paired device: the gateway origin, the durable device token, and the label the
/// gateway knows it by. The token is only ever rendered as `<redacted>`.
public struct PairCredential: Sendable, Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    public let origin: GatewayOrigin
    public let token: String
    public let label: String

    public init(origin: GatewayOrigin, token: String, label: String) throws {
        guard Self.validToken(token) else { throw PairingError.corruptCredential }
        guard Wire.validDeviceLabel(label) else { throw PairingError.invalidLabel }
        self.origin = origin
        self.token = token
        self.label = label
    }

    /// The gateway's token is 32 random bytes, base64url. Never emitted anywhere else.
    public static func validToken(_ token: String) -> Bool {
        guard (16...128).contains(token.utf16.count) else { return false }
        return token.unicodeScalars.allSatisfy { scalar in
            (0x41...0x5A).contains(scalar.value) || (0x61...0x7A).contains(scalar.value)
                || (0x30...0x39).contains(scalar.value) || scalar == "-" || scalar == "_"
        }
    }

    public var description: String {
        "PairCredential(origin: \(origin), label: \"\(label)\", token: <redacted>)"
    }

    public var debugDescription: String { description }
}

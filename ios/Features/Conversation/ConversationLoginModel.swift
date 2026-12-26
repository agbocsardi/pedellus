import Foundation

/// One live MCP login offer for a thread (protocol v2, "MCP login").
///
/// The gateway sends the `login` event once to connected devices; it is not
/// durable, not replayed and not pushed. This value therefore only ever exists in
/// memory: it is deliberately not `Codable`, it is never written to storage, and
/// its `description`/`debugDescription` redact the URL so an accidental log or
/// error message cannot carry the authorization link.
public struct ConversationLoginOffer: Sendable, Hashable, Identifiable {
    public let server: String
    /// The one-time authorization URL, in memory only.
    public let url: URL
    public let expiresAt: Date

    public init(server: String, url: URL, expiresAt: Date) {
        self.server = server
        self.url = url
        self.expiresAt = expiresAt
    }

    /// No URL in the identity: the server and the window name the offer.
    public var id: String { "\(server)#\(expiresAt.timeIntervalSince1970)" }

    /// Safe to print: the URL is redacted.
    public var description: String {
        "ConversationLoginOffer(server: \(server), url: <redacted>, expiresAt: \(expiresAt.timeIntervalSince1970))"
    }

    /// Safe to print: the URL is redacted.
    public var debugDescription: String { description }
}

extension ConversationLoginOffer: CustomStringConvertible, CustomDebugStringConvertible {}

/// Whether a login URL may be handed to the system browser.
///
/// These are the PWA's rules exactly (`openableLoginUrl` in
/// `pwa/app/src/store/store.ts`): any `https:` URL, or a plain `http:` URL whose host is
/// exactly `localhost` or `127.0.0.1` for local testing. Everything else — file,
/// data, custom schemes, other plain-HTTP hosts, lookalike hosts — is refused, so
/// a gateway cannot turn the card into an arbitrary-scheme opener.
public enum ConversationLoginURLPolicy {
    public static func isOpenable(_ url: URL) -> Bool {
        switch url.scheme?.lowercased() {
        case "https":
            return true
        case "http":
            guard let host = url.host?.lowercased() else { return false }
            return host == "localhost" || host == "127.0.0.1"
        default:
            return false
        }
    }
}

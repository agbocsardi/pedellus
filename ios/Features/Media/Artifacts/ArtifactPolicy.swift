import Foundation
import WebKit

/// The sandbox policy for agent artifacts (protocol v2, "Agent files and artifacts").
///
/// The gateway serves `?view=artifact` with an opaque-origin CSP. This module repeats
/// that reasoning locally because it fetches the bytes itself (bounded to
/// `LIMITS.artifactBytes`) and hands the WebView only a string: no authenticated URL,
/// no cookie, no bridge, no network.
public enum ArtifactPolicy {
    /// Deliberately the same restrictions the gateway announces, plus `form-action`,
    /// `base-uri` and `frame-src` so the local document cannot navigate or submit.
    public static let contentSecurityPolicy = [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src data: blob:",
        "font-src data:",
        "media-src data:",
        "connect-src 'none'",
        "frame-src 'none'",
        "child-src 'none'",
        "object-src 'none'",
        "worker-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        "manifest-src 'none'",
    ].joined(separator: "; ")

    /// Defense in depth beside the CSP: WebKit refuses every subresource that tries to
    /// reach the network, including absolute URLs to the gateway or anywhere else.
    public static let contentRuleListJSON = """
    [
      {"trigger":{"url-filter":"^https://"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^http://"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^ftp://"},"action":{"type":"block"}}
    ]
    """

    /// Only an inert `about:` document may be a navigation target. Anything with a real
    /// scheme — the gateway, a LAN host, `file:`, `data:`, `blob:` — is refused.
    public static func isInertDocumentURL(_ url: URL) -> Bool {
        url.scheme?.lowercased() == "about" && (url.host ?? "").isEmpty
    }

    /// `decidePolicyFor navigationAction` inputs, without WebKit objects so the rule can
    /// be exercised on a host test.
    public static func allowsNavigation(to url: URL?, targetIsMainFrame: Bool) -> Bool {
        guard targetIsMainFrame else { return false }
        guard let url else { return true }
        return isInertDocumentURL(url)
    }

    /// `decidePolicyFor navigationResponse` inputs. Only the main frame's inert document
    /// is displayable; everything else (including a download) is cancelled.
    public static func allowsResponse(url: URL?, isForMainFrame: Bool, canShowMIMEType: Bool) -> Bool {
        guard isForMainFrame, canShowMIMEType else { return false }
        guard let url else { return true }
        return isInertDocumentURL(url)
    }

    /// Whether the artifact is an SVG document (rendered as an inert `<img>` inside our
    /// own HTML, where its scripts cannot run).
    public static func isSVG(data: Data, contentType: String?) -> Bool {
        if let contentType, contentType.lowercased().contains("svg") { return true }
        guard let text = String(data: data.prefix(4096), encoding: .utf8) else { return false }
        var trimmed = Substring(text)
        while let first = trimmed.first, first.isWhitespace || first == "\u{FEFF}" {
            trimmed = trimmed.dropFirst()
        }
        let lowered = trimmed.lowercased()
        if lowered.hasPrefix("<svg") { return true }
        if lowered.hasPrefix("<?xml"), let end = lowered.range(of: "?>") {
            let rest = lowered[end.upperBound...]
            return rest.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("<svg")
        }
        return false
    }

    /// Build the only document the WebView ever loads. The prefix guarantees our CSP is
    /// in the real head before any artifact byte can execute; the artifact's own
    /// html/head/body tags are inert inside that body.
    public static func document(data: Data, contentType: String?, fileName: String) throws -> String {
        guard let text = String(data: data, encoding: .utf8), !text.isEmpty else {
            throw MediaError.unreadableData
        }
        let body: String
        if isSVG(data: data, contentType: contentType) {
            let encoded = data.base64EncodedString()
            // Scripts inside an SVG used as an image never run, and CSP has no network.
            body = "<img alt=\"\(escapeAttribute(fileName))\" src=\"data:image/svg+xml;base64,\(encoded)\">"
        } else {
            body = text
        }
        return """
        <!DOCTYPE html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="\(contentSecurityPolicy)">
        <meta name="referrer" content="no-referrer">
        <style>
        html,body{margin:0;padding:0;background:transparent;}
        img{max-width:100%;height:auto;}
        </style>
        </head>
        <body>\(body)</body>
        </html>
        """
    }

    /// Attribute-safe text; never used for anything but an `alt`.
    static func escapeAttribute(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}

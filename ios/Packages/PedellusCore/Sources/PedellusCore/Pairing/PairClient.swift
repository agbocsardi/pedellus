import Foundation

/// The one network request pairing needs: a cookie-less, cache-less POST that must not
/// follow redirects. A transport exists behind a protocol so the boundary checks can be
/// tested without a TLS server; the shipped transport is `URLSessionPairTransport`.
protocol PairTransport: Sendable {
    func post(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

/// `POST /v1/pair`: exchange a one-time console code for the durable device cookie.
public struct PairClient: Sendable {
    public let origin: GatewayOrigin
    private let transport: any PairTransport

    public init(origin: GatewayOrigin) {
        self.init(origin: origin, transport: URLSessionPairTransport())
    }

    init(origin: GatewayOrigin, transport: any PairTransport) {
        self.origin = origin
        self.transport = transport
    }

    /// Pair this device and return the credential to save. Nothing is persisted here.
    public func pair(code: String, label: String) async throws -> PairCredential {
        let normalized = Wire.normalizePairCode(code)
        guard Wire.validPairCode(normalized) else { throw PairingError.invalidCode }
        guard Wire.validDeviceLabel(label) else { throw PairingError.invalidLabel }
        guard let url = origin.pairURL else { throw PairingError.invalidOrigin(.malformed) }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpShouldHandleCookies = false
        request.httpBody = try JSON.encode(["code": normalized, "label": label])

        let result: (Data, HTTPURLResponse)
        do {
            result = try await transport.post(request)
        } catch let error as PairingError {
            throw error
        } catch {
            throw PairingError.transport
        }
        let response = result.1

        // The transport refuses redirects; this also catches one that reached us anyway.
        guard response.url == url else { throw PairingError.redirectRefused }
        switch response.statusCode {
        case 204:
            break
        case 400:
            throw PairingError.rejected(.badRequest)
        case 401:
            throw PairingError.rejected(.invalidCode)
        case 429:
            throw PairingError.rejected(.rateLimited)
        default:
            throw PairingError.unexpectedStatus(response.statusCode)
        }
        guard let token = Self.deviceToken(in: response) else { throw PairingError.missingCookie }
        return try PairCredential(origin: origin, token: token, label: label)
    }

    /// The `durable_device` value from `Set-Cookie`, and only that cookie. Cookies are parsed
    /// by hand so no ambient cookie store is involved and other cookies are never kept.
    static func deviceToken(in response: HTTPURLResponse) -> String? {
        for (key, value) in response.allHeaderFields where String(describing: key).lowercased() == "set-cookie" {
            let headers: [String]
            if let text = value as? String {
                headers = [text]
            } else if let list = value as? [String] {
                headers = list
            } else {
                headers = [String(describing: value)]
            }
            for header in headers {
                if let token = token(inSetCookie: header) { return token }
            }
        }
        return nil
    }

    private static func token(inSetCookie header: String) -> String? {
        let name = "durable_device="
        guard let range = header.range(of: name) else { return nil }
        // Only a cookie that starts a header or follows a separator, never `xdurable_device=`.
        if range.lowerBound != header.startIndex {
            let previous = header[header.index(before: range.lowerBound)]
            guard previous == ";" || previous == "," || previous == " " || previous == "\n" else { return nil }
        }
        let rest = header[range.upperBound...]
        let value = rest.prefix { character in
            character != ";" && character != "," && !character.isWhitespace
        }
        let token = String(value)
        return PairCredential.validToken(token) ? token : nil
    }
}

/// The shipped transport: an ephemeral session with no cookie store and no cache, a task
/// delegate that refuses redirects, and responses verified against the same policy.
struct URLSessionPairTransport: PairTransport {
    func post(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 30
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }

        let (data, response) = try await session.data(for: request, delegate: RedirectRefuser())
        guard let http = response as? HTTPURLResponse else { throw PairingError.transport }
        return (data, http)
    }
}

/// Refuses every redirect on a credential-bearing task: a pairing POST must never follow a
/// `Location`, even to another path on the same origin.
final class RedirectRefuser: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

import Foundation
import Testing
@testable import PedellusCore

private let token = String(repeating: "a", count: 43)

private func httpResponse(_ url: URL, status: Int, headers: [String: String]?) throws -> HTTPURLResponse {
    guard let response = HTTPURLResponse(
        url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers
    ) else {
        throw PairingError.transport
    }
    return response
}

private func jsonObject(_ data: Data?) -> [String: Any]? {
    guard let data else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}

/// Everything a boundary test needs from the request, without holding a `URLRequest`
/// across isolation domains.
private struct RecordedRequest: Sendable {
    let url: String?
    let method: String?
    let contentType: String?
    let handlesCookies: Bool
    let body: Data?
}

private actor RequestRecorder {
    private var requests: [RecordedRequest] = []

    func record(_ request: URLRequest) {
        requests.append(RecordedRequest(
            url: request.url?.absoluteString,
            method: request.httpMethod,
            contentType: request.value(forHTTPHeaderField: "Content-Type"),
            handlesCookies: request.httpShouldHandleCookies,
            body: request.httpBody
        ))
    }

    func first() -> RecordedRequest? { requests.first }
}

private struct StubTransport: PairTransport {
    let status: Int
    let headers: [String: String]?
    let responseURL: URL?
    let recorder: RequestRecorder?

    func post(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        await recorder?.record(request)
        guard let url = responseURL ?? request.url else { throw PairingError.transport }
        return (Data(), try httpResponse(url, status: status, headers: headers))
    }
}

private func originProblem(_ text: String) -> PairingError.OriginProblem? {
    do {
        _ = try GatewayOrigin(parsing: text)
        return nil
    } catch let error as PairingError {
        if case .invalidOrigin(let problem) = error { return problem }
        return nil
    } catch {
        return nil
    }
}

private func pairError(_ body: () async throws -> Void) async -> PairingError? {
    do {
        try await body()
        return nil
    } catch let error as PairingError {
        return error
    } catch {
        return nil
    }
}

@Test func gatewayOriginAcceptsOnlyRootHTTPS() throws {
    let origin = try GatewayOrigin(parsing: "  HTTPS://Pi.Example.ts.net/  ")
    #expect(origin.host == "pi.example.ts.net")
    #expect(origin.port == nil)
    #expect(origin.description == "https://pi.example.ts.net/")
    #expect(origin.pairURL?.absoluteString == "https://pi.example.ts.net/v1/pair")

    let port = try GatewayOrigin(parsing: "https://pi.example.ts.net:8443")
    #expect(port.port == 8443)
    #expect(port.pairURL?.absoluteString == "https://pi.example.ts.net:8443/v1/pair")

    #expect(originProblem("http://pi.example.ts.net") == .notHTTPS)
    #expect(originProblem("pi.example.ts.net") == .malformed)
    #expect(originProblem("https://") == .malformed)
    #expect(originProblem("https://host with space/") == .malformed)
    #expect(originProblem("https://user:secret@pi.example.ts.net/") == .userinfo)
    #expect(originProblem("https://pi.example.ts.net/?x=1") == .query)
    #expect(originProblem("https://pi.example.ts.net/#fragment") == .fragment)
    #expect(originProblem("https://pi.example.ts.net/v1/stream") == .nonRootPath)
}

@Test func pairClientExtractsOnlyTheDeviceCookie() async throws {
    let origin = try GatewayOrigin(parsing: "https://pi.example.ts.net")
    let recorder = RequestRecorder()
    let client = PairClient(
        origin: origin,
        transport: StubTransport(
            status: 204,
            headers: ["Set-Cookie": "durable_device=\(token); HttpOnly; Secure; SameSite=Strict; Path=/v1; Max-Age=34560000"],
            responseURL: nil,
            recorder: recorder
        )
    )

    let credential = try await client.pair(code: "abcd-2345", label: "iPhone")
    #expect(credential.token == token)
    #expect(credential.label == "iPhone")
    #expect(credential.origin.host == "pi.example.ts.net")
    #expect(!credential.description.contains(token))
    #expect(credential.description.contains("<redacted>"))
    #expect(!credential.debugDescription.contains(token))

    let recorded = await recorder.first()
    #expect(recorded?.url == "https://pi.example.ts.net/v1/pair")
    #expect(recorded?.method == "POST")
    #expect(recorded?.contentType == "application/json")
    #expect(recorded?.handlesCookies == false)

    let body = jsonObject(recorded?.body)
    var code: String?
    var label: String?
    if let body {
        code = body["code"] as? String
        label = body["label"] as? String
    }
    #expect(code == "ABCD2345")
    #expect(label == "iPhone")
}

@Test func pairClientIgnoresForeignCookies() async {
    guard let origin = try? GatewayOrigin(parsing: "https://pi.example.ts.net") else {
        Issue.record("origin should parse")
        return
    }

    // Another cookie is never mistaken for the device token.
    let foreign = PairClient(
        origin: origin,
        transport: StubTransport(
            status: 204, headers: ["Set-Cookie": "session=abc; Path=/"], responseURL: nil, recorder: nil
        )
    )
    let foreignError = await pairError {
        _ = try await foreign.pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(foreignError == .missingCookie)

    // Also when the token cookie is joined after another one on the same header.
    let joined = PairClient(
        origin: origin,
        transport: StubTransport(
            status: 204,
            headers: ["Set-Cookie": "other=1; Path=/, durable_device=\(token); Path=/v1"],
            responseURL: nil,
            recorder: nil
        )
    )
    let joinedCredential = try? await joined.pair(code: "ABCD2345", label: "iPhone")
    #expect(joinedCredential?.token == token)

    // A token that is not a token is never accepted.
    let malformed = PairClient(
        origin: origin,
        transport: StubTransport(
            status: 204, headers: ["Set-Cookie": "durable_device=bad; Path=/v1"], responseURL: nil, recorder: nil
        )
    )
    let malformedError = await pairError {
        _ = try await malformed.pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(malformedError == .missingCookie)
}

@Test func pairClientRefusesEveryNonSuccessOutcome() async {
    guard let origin = try? GatewayOrigin(parsing: "https://pi.example.ts.net") else {
        Issue.record("origin should parse")
        return
    }
    func client(status: Int, headers: [String: String]? = nil, url: URL? = nil) -> PairClient {
        PairClient(origin: origin, transport: StubTransport(
            status: status, headers: headers, responseURL: url, recorder: nil
        ))
    }

    let unauthorized = await pairError {
        _ = try await client(status: 401).pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(unauthorized == .rejected(.invalidCode))

    let badRequest = await pairError {
        _ = try await client(status: 400).pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(badRequest == .rejected(.badRequest))

    let throttled = await pairError {
        _ = try await client(status: 429).pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(throttled == .rejected(.rateLimited))

    let unexpected = await pairError {
        _ = try await client(status: 200).pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(unexpected == .unexpectedStatus(200))

    // 204 without the cookie is a failure, not a pairing.
    let noCookie = await pairError {
        _ = try await client(status: 204).pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(noCookie == .missingCookie)

    // A response that moved is refused even if it looks successful.
    let redirected = await pairError {
        _ = try await client(
            status: 204,
            headers: ["Set-Cookie": "durable_device=\(token); Path=/v1"],
            url: URL(string: "https://pi.example.ts.net/elsewhere")
        ).pair(code: "ABCD2345", label: "iPhone")
    }
    #expect(redirected == .redirectRefused)
}

@Test func pairClientValidatesLocallyBeforeAnyRequest() async {
    guard let origin = try? GatewayOrigin(parsing: "https://pi.example.ts.net") else {
        Issue.record("origin should parse")
        return
    }
    // A 500 would surface as unexpectedStatus if the request were ever made.
    let client = PairClient(origin: origin, transport: StubTransport(
        status: 500, headers: nil, responseURL: nil, recorder: nil
    ))

    let badCode = await pairError {
        _ = try await client.pair(code: "nope", label: "iPhone")
    }
    #expect(badCode == .invalidCode)

    let badLabel = await pairError {
        _ = try await client.pair(code: "ABCD2345", label: "")
    }
    #expect(badLabel == .invalidLabel)

    let tabbedLabel = await pairError {
        _ = try await client.pair(code: "ABCD2345", label: "bad\tlabel")
    }
    #expect(tabbedLabel == .invalidLabel)
}

@Test func redirectRefuserRefusesEveryRedirect() async throws {
    guard let url = URL(string: "https://pi.example.ts.net/v1/pair"),
          let target = URL(string: "https://evil.example/") else {
        Issue.record("test URLs should parse")
        return
    }
    let session = URLSession(configuration: .ephemeral)
    defer { session.finishTasksAndInvalidate() }
    let task = session.dataTask(with: url)
    let response = try httpResponse(url, status: 302, headers: ["Location": target.absoluteString])
    let request = URLRequest(url: target)

    let result: URLRequest? = await withCheckedContinuation { continuation in
        RedirectRefuser().urlSession(
            session, task: task, willPerformHTTPRedirection: response, newRequest: request
        ) { redirected in
            continuation.resume(returning: redirected)
        }
    }
    #expect(result == nil)
}

@Test func pairCredentialRejectsAShortTokenAndBadLabel() throws {
    let origin = try GatewayOrigin(parsing: "https://pi.example.ts.net")
    do {
        _ = try PairCredential(origin: origin, token: "short", label: "iPhone")
        Issue.record("a short token is not a credential")
    } catch let error as PairingError {
        #expect(error == .corruptCredential)
    }
    do {
        _ = try PairCredential(origin: origin, token: token, label: " ")
        Issue.record("a blank label is not a credential")
    } catch let error as PairingError {
        #expect(error == .invalidLabel)
    }
}

private final class MemoryKeychain: KeychainBackend, @unchecked Sendable {
    private var items: [String: Data] = [:]

    private func key(_ service: String, _ account: String) -> String { "\(service)\u{0}\(account)" }

    func read(service: String, account: String) throws -> Data? { items[key(service, account)] }

    func write(service: String, account: String, data: Data) throws {
        items[key(service, account)] = data
    }

    func delete(service: String, account: String) throws {
        items[key(service, account)] = nil
    }
}

@Test func keychainStoreRoundTripsAndCountsAsMissingWhenEmpty() throws {
    let backend = MemoryKeychain()
    let store = KeychainCredentialStore(backend: backend)
    let origin = try GatewayOrigin(parsing: "https://pi.example.ts.net")

    let empty = try store.load()
    #expect(empty == nil)

    let credential = try PairCredential(origin: origin, token: token, label: "iPhone")
    try store.save(credential)
    let loaded = try store.load()
    #expect(loaded == credential)

    let replacement = try PairCredential(origin: origin, token: String(repeating: "b", count: 43), label: "iPad")
    try store.save(replacement)
    let reloaded = try store.load()
    #expect(reloaded == replacement)

    try store.delete()
    let deleted = try store.load()
    #expect(deleted == nil)
}

@Test func corruptStoredCredentialIsRefused() throws {
    let backend = MemoryKeychain()
    let store = KeychainCredentialStore(backend: backend)
    try backend.write(
        service: KeychainCredentialStore.defaultService,
        account: KeychainCredentialStore.defaultAccount,
        data: Data("not a credential".utf8)
    )
    do {
        _ = try store.load()
        Issue.record("a corrupt stored credential must not be returned")
    } catch let error as PairingError {
        #expect(error == .corruptCredential)
    }
}

#if AVATAR_HOST_CHECKS
// Host-side checks for the avatar manifest/fetch/cache contract.
//
// Not part of the app target: compile with `-D AVATAR_HOST_CHECKS` on the host,
// which is why the whole file is behind the flag. See ../README.md for the
// command. It never talks to a real gateway; every request is served by the
// in-process stub below on synthetic fixture bytes.

import Foundation

// Host-side regression harness for the avatar manifest/security/cache layer.
// Compiled against the same Foundation-only sources the iOS app uses; the
// SwiftUI/WebKit files are typechecked separately with the simulator SDK.

// MARK: - Minimal test runner

final class Harness {
    private var failures: [String] = []
    private var checks = 0

    func expect(_ condition: Bool, _ label: String, file: StaticString = #fileID, line: UInt = #line) {
        checks += 1
        if !condition {
            failures.append("\(label) (\(file):\(line))")
            print("FAIL  \(label)")
        }
    }

    func expectEqual<T: Equatable>(_ value: T, _ expected: T, _ label: String, file: StaticString = #fileID, line: UInt = #line) {
        checks += 1
        if value != expected {
            failures.append("\(label): got \(value), expected \(expected) (\(file):\(line))")
            print("FAIL  \(label): got \(value), expected \(expected)")
        }
    }

    func section(_ name: String) { print("\n== \(name)") }

    func finish() -> Never {
        print("\n\(checks) checks, \(failures.count) failure(s)")
        for failure in failures { print("  - \(failure)") }
        exit(failures.isEmpty ? 0 : 1)
    }
}

// MARK: - Stub network

struct StubResponse {
    let status: Int
    var headers: [String: String] = [:]
    var body: Data = Data()
}

final class StubStore: @unchecked Sendable {
    static let shared = StubStore()
    private let lock = NSLock()
    private var routes: [String: StubResponse] = [:]
    private var recorded: [URLRequest] = []

    func reset() {
        lock.lock(); defer { lock.unlock() }
        routes = [:]
        recorded = []
    }

    func route(_ path: String, _ response: StubResponse) {
        lock.lock(); defer { lock.unlock() }
        routes[path] = response
    }

    func response(for path: String) -> StubResponse? {
        lock.lock(); defer { lock.unlock() }
        return routes[path]
    }

    func record(_ request: URLRequest) {
        lock.lock(); defer { lock.unlock() }
        recorded.append(request)
    }

    var requests: [URLRequest] {
        lock.lock(); defer { lock.unlock() }
        return recorded
    }
}

final class StubProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        StubStore.shared.record(request)
        let path = request.url?.path ?? ""
        guard let response = StubStore.shared.response(for: path) else {
            client?.urlProtocol(self, didFailWithError: URLError(.fileDoesNotExist))
            return
        }
        if (300...399).contains(response.status), let location = response.headers["location"], let url = URL(string: location) {
            let redirect = HTTPURLResponse(url: request.url!, statusCode: response.status, httpVersion: "HTTP/1.1", headerFields: response.headers)!
            var newRequest = request
            newRequest.url = url
            client?.urlProtocol(self, wasRedirectedTo: newRequest, redirectResponse: redirect)
            return
        }
        let http = HTTPURLResponse(
            url: request.url!,
            statusCode: response.status,
            httpVersion: "HTTP/1.1",
            headerFields: response.headers
        )!
        client?.urlProtocol(self, didReceive: http, cacheStoragePolicy: .notAllowed)
        if !response.body.isEmpty { client?.urlProtocol(self, didLoad: response.body) }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

// MARK: - Fixtures

let origin = AvatarOrigin(URL(string: "https://gateway.example:8443")!)!
let otherOrigin = AvatarOrigin(URL(string: "https://second.example")!)!

func manifestJSON(_ states: [String: [String: String]]) -> Data {
    var entries: [String: Any] = [:]
    for (state, sprite) in states { entries[state] = sprite }
    return try! JSONSerialization.data(withJSONObject: ["custom": true, "states": entries], options: [.sortedKeys])
}

func tempDirectory(_ name: String) -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("avatar-harness-\(name)-\(UUID().uuidString)", isDirectory: true)
    try! FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

func stubConfiguration() -> URLSessionConfiguration {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [StubProtocol.self]
    return configuration
}

func files(in directory: URL) -> [URL] {
    (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
}

// MARK: - main

@main
struct AvatarHarness {
    @MainActor
    static func main() async {
        let harness = Harness()

        originTests(harness)
        pathTests(harness)
        manifestTests(harness)
        cacheTests(harness)
        await loaderTests(harness)
        cadenceTests(harness)

        harness.finish()
    }

    // MARK: Origin

    static func originTests(_ harness: Harness) {
        harness.section("origin")
        harness.expect(AvatarOrigin(URL(string: "https://gateway.example")!) != nil, "https origin accepted")
        harness.expectEqual(AvatarOrigin(URL(string: "https://gateway.example:443")!)!.identity, "gateway.example", "default port dropped")
        harness.expectEqual(AvatarOrigin(URL(string: "https://gateway.example/")!)!.identity, "gateway.example", "root path accepted")
        harness.expectEqual(AvatarOrigin(URL(string: "https://Gateway.Example")!)!.identity, "gateway.example", "host lowercased")
        harness.expectEqual(AvatarOrigin(URL(string: "https://[::1]:8443")!)!.url.absoluteString, "https://[::1]:8443", "ipv6 literal kept")
        harness.expect(AvatarOrigin(URL(string: "http://gateway.example")!) == nil, "http refused")
        harness.expect(AvatarOrigin(URL(string: "https://user:pw@gateway.example")!) == nil, "userinfo refused")
        harness.expect(AvatarOrigin(URL(string: "https://gateway.example/app")!) == nil, "non-root path refused")
        harness.expect(AvatarOrigin(URL(string: "https://gateway.example?x=1")!) == nil, "query refused")
        harness.expect(AvatarOrigin(URL(string: "https://gateway.example#frag")!) == nil, "fragment refused")
        harness.expect(AvatarOrigin(URL(string: "ftp://gateway.example")!) == nil, "non-https scheme refused")
        harness.expectEqual(origin.manifestURL?.absoluteString, "https://gateway.example:8443/avatar/manifest.json", "manifest url")
        harness.expectEqual(origin.endpoint(percentEncodedPath: "/avatar/idle.svg")?.absoluteString,
                            "https://gateway.example:8443/avatar/idle.svg", "endpoint stays on origin")
        harness.expect(origin.description == "gateway.example:8443", "description is the origin, never credentials")
    }

    // MARK: Sprite paths

    static func pathTests(_ harness: Harness) {
        harness.section("sprite path resolution")

        let accepted: [(String, AvatarSpriteFormat, String?, String)] = [
            ("/avatar/idle.svg", .svg, nil, "idle.svg"),
            ("/avatar/thinking-accent.webp?v=1712345678-900", .webp, "1712345678-900", "thinking-accent.webp"),
            ("/avatar/error.png?v=1-2", .png, "1-2", "error.png"),
            ("/avatar/tool-accent.svg?v=9-10-11", .svg, "9-10-11", "tool-accent.svg"),
            ("/avatar/queued.svg?v=a.b_c", .svg, "a.b_c", "queued.svg"),
        ]
        for (raw, format, version, name) in accepted {
            let target = AvatarSpritePath.resolve(raw, origin: origin)
            harness.expectEqual(target?.format, format, "format for \(raw)")
            harness.expectEqual(target?.version, version, "version for \(raw)")
            harness.expectEqual(target?.name, name, "name for \(raw)")
            harness.expectEqual(target?.url.host, "gateway.example", "same host for \(raw)")
            harness.expectEqual(target?.url.scheme, "https", "https for \(raw)")
            harness.expectEqual(target?.url.port, 8443, "same port for \(raw)")
        }

        let refused = [
            "",
            "idle.svg",
            "avatar/idle.svg",
            "/icons/icon-192.png",
            "/avatar/manifest.json",
            "//evil.example/avatar/idle.svg",
            "https://evil.example/avatar/idle.svg",
            "/avatar/../secret.svg",
            "/avatar/..%2fsecret.svg",
            "/avatar/%2e%2e/secret.svg",
            "/avatar/idle%2esvg",
            "/avatar/sub/idle.svg",
            "/avatar//idle.svg",
            "/avatar/idle.svg#x",
            "/avatar/idle.svg?",
            "/avatar/idle.svg?x=1",
            "/avatar/idle.svg?v=1&b=2",
            "/avatar/idle.svg?v=",
            "/avatar/idle.svg?v=../../x",
            "/avatar/idle.svg?v=a/b",
            "/avatar/idle.svg?v=a\\b",
            "/avatar/idle.gif",
            "/avatar/idle",
            "/avatar/.svg",
            "/avatar/idle-accent-accent.svg",
            "/avatar/idle.svg ",
            "/avatar/idle.svg\n",
            "/avatar/idle.svg\t",
            "/avatar/idle.svg\u{0}",
            "/avatar/i\u{0651}dle.svg",
            "/avatar/" + String(repeating: "a", count: 600) + ".svg",
        ]
        for raw in refused {
            harness.expect(AvatarSpritePath.resolve(raw, origin: origin) == nil, "refused \(raw.debugDescription)")
        }
    }

    // MARK: Manifest decoding

    static func manifestTests(_ harness: Harness) {
        harness.section("manifest decoding")

        let full = manifestJSON([
            "idle": ["hold": "/avatar/idle.svg?v=1-2", "accent": "/avatar/idle-accent.svg?v=1-2"],
            "thinking": ["hold": "/avatar/thinking.png?v=3-4"],
        ])
        if case .success(let result) = Result(catching: { try AvatarManifestDecoder.decode(full, origin: origin) }) {
            harness.expectEqual(result.payload.manifest?.states.count, 2, "two states decoded")
            harness.expectEqual(result.rejectedPaths, 0, "no rejected paths")
            harness.expectEqual(result.payload.manifest?.states[.idle]?.accent?.name, "idle-accent.svg", "accent kept")
            harness.expectEqual(result.payload.manifest?.states[.thinking]?.accent, nil, "missing accent is nil")
            harness.expectEqual(result.payload.manifest?.sprite(for: .tool)?.hold.name, "idle.svg", "unknown state falls back to idle entry")
        } else {
            harness.expect(false, "full manifest decoded")
        }

        if case .success(let result) = Result(catching: { try AvatarManifestDecoder.decode(Data(#"{"custom":false}"#.utf8), origin: origin) }) {
            harness.expectEqual(result.payload, .none, "custom false is none")
        } else {
            harness.expect(false, "custom false decoded")
        }

        if case .success(let result) = Result(catching: { try AvatarManifestDecoder.decode(Data(#"{}"#.utf8), origin: origin) }) {
            harness.expectEqual(result.payload, .none, "missing custom is none")
        } else {
            harness.expect(false, "empty object decoded")
        }

        let rejected = manifestJSON([
            "idle": ["hold": "//evil.example/avatar/idle.svg"],
            "queued": ["hold": "https://evil.example/avatar/queued.svg"],
            "thinking": ["hold": "/avatar/thinking.svg", "accent": "/avatar/../x.svg"],
            "tool": ["accent": "/avatar/tool-accent.svg"],
        ])
        if case .success(let result) = Result(catching: { try AvatarManifestDecoder.decode(rejected, origin: origin) }) {
            harness.expectEqual(result.payload.manifest?.states.count, 1, "only the safe state survives")
            harness.expectEqual(result.payload.manifest?.states[.thinking]?.accent, nil, "unsafe accent dropped, hold kept")
            harness.expect(result.rejectedPaths >= 4, "unsafe hold/accent paths counted")
        } else {
            harness.expect(false, "rejected manifest decoded")
        }

        let allUnsafe = manifestJSON(["idle": ["hold": "/avatar/../idle.svg"]])
        if case .success(let result) = Result(catching: { try AvatarManifestDecoder.decode(allUnsafe, origin: origin) }) {
            harness.expectEqual(result.payload, .none, "all-unsafe manifest is none")
        } else {
            harness.expect(false, "all-unsafe manifest decoded")
        }

        let unknownState = manifestJSON(["sparkle": ["hold": "/avatar/idle.svg"]])
        if case .success(let result) = Result(catching: { try AvatarManifestDecoder.decode(unknownState, origin: origin) }) {
            harness.expectEqual(result.payload, .none, "unknown state names are ignored")
            harness.expectEqual(result.rejectedPaths, 0, "unknown state is not a rejected path")
        } else {
            harness.expect(false, "unknown state manifest decoded")
        }

        harness.expect(throwsFailure { _ = try AvatarManifestDecoder.decode(Data("not json".utf8), origin: origin) }, "non-json rejected")
        harness.expect(throwsFailure { _ = try AvatarManifestDecoder.decode(Data("[]".utf8), origin: origin) }, "array rejected")
        harness.expect(throwsFailure { _ = try AvatarManifestDecoder.decode(Data(#"{"custom":1}"#.utf8), origin: origin) }, "non-bool custom rejected")
    }

    // MARK: Cache

    static func cacheTests(_ harness: Harness) {
        harness.section("cache")

        let base = tempDirectory("cache")
        let limits = AvatarCacheLimits(maxOrigins: 2, maxManifestBytes: 1024, maxSpriteBytes: 64, maxSpritesPerOrigin: 2, maxBytesPerOrigin: 100)
        let cache = AvatarCache(directory: base, limits: limits)

        let manifest = Data(#"{"custom":false}"#.utf8)
        harness.expectEqual(try? cache.loadManifest(origin: origin), nil, "empty cache has no manifest")
        try? cache.storeManifest(manifest, origin: origin)
        harness.expectEqual(try? cache.loadManifest(origin: origin), manifest, "manifest round-trips")
        harness.expectEqual(try? cache.loadManifest(origin: otherOrigin), nil, "manifest is namespaced per origin")

        try? cache.clearManifest(origin: origin)
        harness.expectEqual(try? cache.loadManifest(origin: origin), nil, "cleared manifest is gone")

        let oversized = Data(repeating: 0x41, count: 2048)
        harness.expect(throwsFailure { try cache.storeManifest(oversized, origin: origin) }, "oversized manifest refused")

        let originDirectory = base.appendingPathComponent(AvatarCache.token(origin.identity))
        try? FileManager.default.createDirectory(at: originDirectory, withIntermediateDirectories: true)
        try? oversized.write(to: originDirectory.appendingPathComponent("manifest.json"))
        harness.expectEqual(try? cache.loadManifest(origin: origin), nil, "oversized manifest on disk is ignored")

        guard let idle = AvatarSpritePath.resolve("/avatar/idle.svg?v=1-2", origin: origin),
              let accent = AvatarSpritePath.resolve("/avatar/idle-accent.svg?v=1-2", origin: origin),
              let tool = AvatarSpritePath.resolve("/avatar/tool.svg?v=1-2", origin: origin)
        else {
            harness.expect(false, "sprite targets resolved")
            return
        }
        let sprite = Data(repeating: 0x42, count: 32)
        try? cache.storeSprite(sprite, idle, origin: origin)
        harness.expectEqual(try? cache.loadSprite(idle, origin: origin), sprite, "sprite round-trips")
        harness.expectEqual(try? cache.loadSprite(idle, origin: otherOrigin), nil, "sprite is namespaced per origin")
        harness.expect(throwsFailure { try cache.storeSprite(Data(repeating: 1, count: 65), idle, origin: origin) }, "oversized sprite refused")

        let spriteDirectory = originDirectory.appendingPathComponent("sprites")
        let names = Set(files(in: spriteDirectory).map(\.lastPathComponent))
        harness.expectEqual(names.count, 1, "hashed sprite file only")
        harness.expect(names.allSatisfy { $0.count == 32 + 4 && $0.hasSuffix(".bin") }, "sprite filenames are opaque tokens")

        // Bounds: two sprites per origin, so the third evicts the oldest.
        try? cache.storeSprite(sprite, accent, origin: origin)
        try? cache.storeSprite(sprite, tool, origin: origin)
        harness.expect(files(in: spriteDirectory).count <= 2, "sprite count bounded")

        // Origin count: a third origin evicts the oldest directory, keeping the current one.
        let third = AvatarOrigin(URL(string: "https://third.example")!)!
        try? cache.storeManifest(manifest, origin: otherOrigin)
        try? cache.storeManifest(manifest, origin: third)
        let directories = files(in: base).filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true }
        harness.expect(directories.count <= 2, "origin directories bounded")
        harness.expect(directories.contains { $0.lastPathComponent == AvatarCache.token(third.identity) }, "current origin kept")
    }

    // MARK: Loader

    @MainActor
    static func loaderTests(_ harness: Harness) async {
        harness.section("loader")
        StubStore.shared.reset()

        let base = tempDirectory("loader")
        let cache = AvatarCache(directory: base)
        let loader = CustomAvatarLoader(origin: origin, cache: cache, sessionConfiguration: stubConfiguration())

        let configuration = loader.sessionConfiguration
        harness.expect(configuration.httpCookieStorage == nil, "no cookie storage")
        harness.expectEqual(configuration.httpCookieAcceptPolicy, .never, "cookies never accepted")
        harness.expect(configuration.httpShouldSetCookies == false, "no cookies sent")
        harness.expect(configuration.urlCache == nil, "no url cache")
        harness.expect(configuration.urlCredentialStorage == nil, "no credential storage")
        harness.expectEqual(configuration.requestCachePolicy, .reloadIgnoringLocalCacheData, "no local cache reads")
        harness.expectEqual(configuration.timeoutIntervalForRequest, 10, "request timeout bounded")

        harness.expectEqual(loader.payload, .unknown, "nothing known before start")
        loader.start()
        harness.expectEqual(loader.payload, .unknown, "start without cache keeps unknown")
        harness.expect(StubStore.shared.requests.isEmpty, "start does no network work")

        let full = manifestJSON([
            "idle": ["hold": "/avatar/idle.svg?v=1-2", "accent": "/avatar/idle-accent.svg?v=1-2"],
            "thinking": ["hold": "/avatar/thinking.webp?v=3-4"],
        ])
        StubStore.shared.route("/avatar/manifest.json", StubResponse(
            status: 200,
            headers: ["content-type": "application/json"],
            body: full
        ))

        await loader.refresh()
        harness.expectEqual(loader.payload.manifest?.states.count, 2, "refresh publishes custom manifest")
        harness.expectEqual(loader.diagnostics, [], "clean refresh has no diagnostics")

        let request = StubStore.shared.requests.first
        harness.expectEqual(request?.url?.absoluteString, "https://gateway.example:8443/avatar/manifest.json", "manifest request url")
        harness.expectEqual(request?.httpMethod, "GET", "manifest request method")
        harness.expectEqual(request?.value(forHTTPHeaderField: "Cookie"), nil, "manifest request carries no cookie")
        harness.expectEqual(request?.value(forHTTPHeaderField: "Authorization"), nil, "manifest request carries no authorization")
        harness.expectEqual(request?.value(forHTTPHeaderField: "Cache-Control"), "no-store", "manifest request bypasses caches")

        // Offline first paint: a fresh loader against the same cache directory.
        let offline = CustomAvatarLoader(origin: origin, cache: cache, sessionConfiguration: stubConfiguration())
        StubStore.shared.reset()
        offline.start()
        harness.expectEqual(offline.payload.manifest?.states.count, 2, "start restores the cached manifest")
        harness.expect(StubStore.shared.requests.isEmpty, "cache restore is network-free")

        // A redirect is refused, not followed, and the last good manifest stays.
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/manifest.json", StubResponse(
            status: 302,
            headers: ["location": "https://evil.example/avatar/manifest.json"],
            body: Data()
        ))
        await loader.refresh()
        harness.expectEqual(loader.payload.manifest?.states.count, 2, "redirect keeps the previous manifest")
        harness.expectEqual(StubStore.shared.requests.count, 1, "redirect target never requested")
        harness.expect(loader.diagnostics.contains(.manifestRequestFailed), "redirect recorded as failure")

        // Malformed payload keeps the previous manifest.
        loader.clearDiagnostics()
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/manifest.json", StubResponse(status: 200, body: Data("not json".utf8)))
        await loader.refresh()
        harness.expectEqual(loader.payload.manifest?.states.count, 2, "malformed payload keeps previous manifest")
        harness.expect(loader.diagnostics.contains(.manifestRejected), "malformed payload recorded")

        // A real custom:false answer clears the manifest and the cache.
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/manifest.json", StubResponse(status: 200, body: Data(#"{"custom":false}"#.utf8)))
        await loader.refresh()
        harness.expectEqual(loader.payload, .none, "custom false publishes none")
        harness.expectEqual(try? cache.loadManifest(origin: origin), nil, "custom false clears the cached manifest")

        // A refused sprite path in an otherwise good manifest is reported.
        loader.clearDiagnostics()
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/manifest.json", StubResponse(
            status: 200,
            body: manifestJSON(["idle": ["hold": "/avatar/../idle.svg"], "tool": ["hold": "/avatar/tool.svg?v=5-6"]])
        ))
        await loader.refresh()
        harness.expect(loader.diagnostics.contains(.manifestPathRejected), "unsafe sprite path reported")
        harness.expectEqual(loader.payload.manifest?.states.count, 1, "safe entries survive")

        // Sprites: one request, then the disk cache answers.
        guard let tool = loader.payload.manifest?.states[.tool]?.hold else {
            harness.expect(false, "tool target present")
            return
        }
        let spriteBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02])
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/tool.svg", StubResponse(status: 200, body: spriteBytes))
        let first = await loader.spriteData(for: tool)
        harness.expectEqual(first, spriteBytes, "sprite bytes fetched")
        harness.expectEqual(StubStore.shared.requests.count, 1, "one sprite request")
        let spriteRequest = StubStore.shared.requests.first
        harness.expectEqual(spriteRequest?.value(forHTTPHeaderField: "Cookie"), nil, "sprite request carries no cookie")
        harness.expectEqual(spriteRequest?.value(forHTTPHeaderField: "Authorization"), nil, "sprite request carries no authorization")
        let second = await loader.spriteData(for: tool)
        harness.expectEqual(second, spriteBytes, "sprite served from cache")
        harness.expectEqual(StubStore.shared.requests.count, 1, "cached sprite needs no request")

        // A forged target on another host is refused before any request.
        StubStore.shared.reset()
        let forged = AvatarSpriteTarget(
            url: URL(string: "https://evil.example/avatar/tool.svg")!,
            name: "tool.svg",
            format: .svg,
            version: nil
        )
        harness.expectEqual(await loader.spriteData(for: forged), nil, "foreign-origin sprite refused")
        harness.expectEqual(StubStore.shared.requests.count, 0, "foreign-origin sprite never requested")
        harness.expect(loader.diagnostics.contains(.originRejected), "foreign-origin sprite recorded")

        // A 404 sprite falls back and is not cached.
        guard let queued = AvatarSpritePath.resolve("/avatar/queued.svg", origin: origin) else {
            harness.expect(false, "queued target resolved")
            return
        }
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/queued.svg", StubResponse(status: 404, body: Data("{}".utf8)))
        harness.expectEqual(await loader.spriteData(for: queued), nil, "missing sprite is nil")
        harness.expect(loader.diagnostics.contains(.spriteRequestFailed), "missing sprite recorded")
        harness.expectEqual(try? cache.loadSprite(queued, origin: origin), nil, "missing sprite never cached")

        // Oversized sprite bodies are refused and not cached.
        guard let big = AvatarSpritePath.resolve("/avatar/error.svg", origin: origin) else {
            harness.expect(false, "error target resolved")
            return
        }
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/error.svg", StubResponse(status: 200, body: Data(repeating: 0x43, count: 3 * 1024 * 1024)))
        harness.expectEqual(await loader.spriteData(for: big), nil, "oversized sprite is nil")
        harness.expect(loader.diagnostics.contains(.spriteTooLarge), "oversized sprite recorded")
        harness.expectEqual(try? cache.loadSprite(big, origin: origin), nil, "oversized sprite never cached")

        // Concurrent requests for one target share a single fetch.
        guard let shared = AvatarSpritePath.resolve("/avatar/thinking.svg", origin: origin) else {
            harness.expect(false, "thinking target resolved")
            return
        }
        StubStore.shared.reset()
        StubStore.shared.route("/avatar/thinking.svg", StubResponse(status: 200, body: spriteBytes))
        async let a = loader.spriteData(for: shared)
        async let b = loader.spriteData(for: shared)
        let pair = await (a, b)
        harness.expect(pair.0 == spriteBytes && pair.1 == spriteBytes, "concurrent sprite loads succeed")
        harness.expectEqual(StubStore.shared.requests.count, 1, "concurrent sprite loads share one request")

        // Diagnostics are bounded and carry no host text.
        for _ in 0..<20 { loader.report(.svgRenderFailed) }
        harness.expectEqual(loader.diagnostics.count, 8, "diagnostics bounded")
        harness.expect(loader.diagnostics.allSatisfy { !$0.rawValue.contains("gateway") }, "diagnostics never carry the host")

        try? FileManager.default.removeItem(at: base)
    }

    // MARK: Cadence

    static func cadenceTests(_ harness: Harness) {
        harness.section("cadence")
        let expectations: [AvatarState: AvatarCadence.Mode] = [
            .idle: .loop(hold: 6.8 * 0.96, accent: 6.8 * 0.04),
            .queued: .loop(hold: 4.4 * 0.96, accent: 4.4 * 0.04),
            .thinking: .loop(hold: 2.8 * 0.66, accent: 2.8 * 0.34),
            .tool: .loop(hold: 1.45 * 0.66, accent: 1.45 * 0.34),
            .error: .settle(0.26),
            .offline: .settle(0.26),
        ]
        for (state, mode) in expectations {
            harness.expectEqual(AvatarCadence.forState(state).mode, mode, "cadence for \(state.rawValue)")
        }
    }
}

func throwsFailure(_ body: () throws -> Void) -> Bool {
    do {
        try body()
        return false
    } catch {
        return true
    }
}
#endif

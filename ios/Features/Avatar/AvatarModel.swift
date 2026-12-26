import Foundation

/// The six avatar states the PWA supports (`pwa/app/src/ui/Avatar.tsx`).
public enum AvatarState: String, CaseIterable, Hashable, Sendable {
    case idle, queued, thinking, tool, error, offline
}

public enum AvatarSpriteFormat: String, CaseIterable, Hashable, Sendable {
    case svg, png, webp
}

/// One validated sprite file inside the gateway origin.
///
/// Only `AvatarSpritePath.resolve` builds these, so `name` is an allowlisted
/// filename, `version` is the gateway's `?v=` token and `url` is same-origin.
public struct AvatarSpriteTarget: Hashable, Sendable {
    public let url: URL
    public let name: String
    public let format: AvatarSpriteFormat
    public let version: String?

    init(url: URL, name: String, format: AvatarSpriteFormat, version: String?) {
        self.url = url
        self.name = name
        self.format = format
        self.version = version
    }
}

/// One state's two drawings: the resting hold and the optional accent frame.
public struct AvatarSprite: Hashable, Sendable {
    public let hold: AvatarSpriteTarget
    public let accent: AvatarSpriteTarget?

    public init(hold: AvatarSpriteTarget, accent: AvatarSpriteTarget?) {
        self.hold = hold
        self.accent = accent
    }
}

public struct AvatarManifest: Hashable, Sendable {
    public let states: [AvatarState: AvatarSprite]

    public init(states: [AvatarState: AvatarSprite]) {
        self.states = states
    }

    public var isCustom: Bool { !states.isEmpty }

    /// Exactly the PWA's choice: the state's own entry, else the idle entry.
    public func sprite(for state: AvatarState) -> AvatarSprite? {
        states[state] ?? states[.idle]
    }
}

/// What the gateway said about custom art.
public enum AvatarManifestPayload: Hashable, Sendable {
    /// Nothing has been fetched or restored yet.
    case unknown
    /// A real answer that carries no usable custom sprites; the app draws its robot.
    case none
    case custom(AvatarManifest)

    public var manifest: AvatarManifest? {
        guard case .custom(let manifest) = self, manifest.isCustom else { return nil }
        return manifest
    }
}

public struct AvatarManifestDecodeResult: Equatable, Sendable {
    public let payload: AvatarManifestPayload

    /// State entries whose sprite path the resolver refused (hold, or an accent
    /// that the PWA would have kept).
    public let rejectedPaths: Int

    init(payload: AvatarManifestPayload, rejectedPaths: Int) {
        self.payload = payload
        self.rejectedPaths = rejectedPaths
    }
}

/// Parses `/avatar/manifest.json`.
///
/// Contract (from `src/channels/app/app-listener.ts`): `{ "custom": true, "states": {
/// "<state>": { "hold": "/avatar/<name>", "accent": "/avatar/<name>" } } }` or
/// `{ "custom": false }`. Entries are accepted or skipped one by one like the PWA;
/// a payload that is not a manifest object at all throws so the caller keeps the
/// last good manifest instead of clearing it.
public enum AvatarManifestDecoder {
    public enum Failure: Error, Equatable, Sendable {
        case notAManifest
    }

    private struct RawManifest: Decodable {
        let custom: Bool?
        let states: [String: RawEntry]?
    }

    private struct RawEntry: Decodable {
        let hold: String?
        let accent: String?

        enum CodingKeys: String, CodingKey {
            case hold, accent
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            // A non-string hold or accent drops just that field, not the manifest.
            hold = (try? container.decodeIfPresent(String.self, forKey: .hold)) ?? nil
            accent = (try? container.decodeIfPresent(String.self, forKey: .accent)) ?? nil
        }
    }

    public static func decode(_ data: Data, origin: AvatarOrigin) throws -> AvatarManifestDecodeResult {
        let raw: RawManifest
        do {
            raw = try JSONDecoder().decode(RawManifest.self, from: data)
        } catch {
            throw Failure.notAManifest
        }

        guard raw.custom == true, let entries = raw.states else {
            return AvatarManifestDecodeResult(payload: .none, rejectedPaths: 0)
        }

        var states: [AvatarState: AvatarSprite] = [:]
        var rejected = 0
        for (key, entry) in entries {
            guard let state = AvatarState(rawValue: key) else { continue }
            guard let rawHold = entry.hold, let hold = AvatarSpritePath.resolve(rawHold, origin: origin) else {
                rejected += 1
                continue
            }
            let accent = entry.accent.flatMap { AvatarSpritePath.resolve($0, origin: origin) }
            if entry.accent != nil, accent == nil { rejected += 1 }
            states[state] = AvatarSprite(hold: hold, accent: accent)
        }

        let payload: AvatarManifestPayload = states.isEmpty ? .none : .custom(AvatarManifest(states: states))
        return AvatarManifestDecodeResult(payload: payload, rejectedPaths: rejected)
    }
}

/// Turns a manifest sprite path into a same-origin target, or refuses it.
///
/// Paths are relative to the paired origin by construction: the value must start
/// with the literal `/avatar/`, may not be absolute or scheme-relative, may not
/// carry a fragment, backslash, control character or any percent-escape, and must
/// name one allowlisted sprite file. The gateway emits plain versioned names, so
/// refusing escapes cannot drop a sprite the gateway actually serves.
public enum AvatarSpritePath {
    public static let manifestPath = "/avatar/manifest.json"

    private static let prefix = "/avatar/"
    private static let maxLength = 512
    private static let maxVersionLength = 64

    public static func resolve(_ raw: String, origin: AvatarOrigin) -> AvatarSpriteTarget? {
        guard !raw.isEmpty, raw.utf8.count <= maxLength, raw.hasPrefix(prefix) else { return nil }
        // Printable ASCII only: no control characters, no spaces, no non-ASCII.
        // Escape sequences (`%2f`, `%2e%2e`) are refused outright.
        guard raw.unicodeScalars.allSatisfy({ $0.value >= 0x21 && $0.value <= 0x7e }),
              !raw.contains("%"), !raw.contains("\\"), !raw.contains("#")
        else { return nil }

        let path: Substring
        let query: Substring?
        if let index = raw.firstIndex(of: "?") {
            path = raw[..<index]
            let candidate = raw[raw.index(after: index)...]
            guard !candidate.isEmpty, !candidate.contains("?") else { return nil }
            query = candidate
        } else {
            path = raw[...]
            query = nil
        }

        let name = path.dropFirst(prefix.count)
        guard !name.isEmpty, !name.contains("/"), !name.contains("?") else { return nil }
        let parts = name.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2,
              let format = AvatarSpriteFormat(rawValue: String(parts[1]))
        else { return nil }
        let stem = parts[0]
        let stateStem = stem.hasSuffix("-accent") ? stem.dropLast("-accent".count) : stem
        guard AvatarState(rawValue: String(stateStem)) != nil else { return nil }

        var version: String?
        if let query {
            guard query.hasPrefix("v=") else { return nil }
            let token = query.dropFirst(2)
            guard !token.isEmpty,
                  token.utf8.count <= maxVersionLength,
                  token.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "." || $0 == "_") })
            else { return nil }
            version = String(token)
        }

        guard let url = origin.endpoint(
            percentEncodedPath: String(path),
            percentEncodedQuery: query.map(String.init)
        ) else { return nil }

        return AvatarSpriteTarget(url: url, name: String(name), format: format, version: version)
    }
}

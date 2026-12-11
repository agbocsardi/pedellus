# Custom avatar (native iOS)

The configured custom avatar for the native app: reads the gateway's
`/avatar/manifest.json`, caches it for offline first paint, fetches the versioned
sprite files without credentials, and renders hold/accent frames with exactly the
PWA's two-frame cadence. The built-in robot is **not** in this folder; the caller
supplies it as the fallback, so this module stays free of app chrome and of
`PedellusCore`.

Reference behaviour: `pwa/app/src/Avatar.tsx`, the `.avatar` block in
`pwa/app/src/styles.css`, and the `/avatar/*` endpoints in
`src/channels/app-listener.ts` (unauthenticated, `no-store` manifest, immutable
`?v=`-versioned sprites, allowlisted filenames, ≤2 MiB per file).

## Files

| File | Role |
| --- | --- |
| `AvatarOrigin.swift` | Validated HTTPS gateway origin; every sprite URL is built from it. |
| `AvatarModel.swift` | `AvatarState`, sprite targets, manifest decoding and the sprite-path resolver. |
| `AvatarCache.swift` | Bounded per-origin disk cache (manifest + sprite bytes). |
| `AvatarLoader.swift` | `@MainActor @Observable CustomAvatarLoader`: `start()`, `refresh()`, `spriteData(for:)`, diagnostics. |
| `AvatarDiagnostic.swift` | Fixed diagnostic codes; never contain a host, URL, token or path. |
| `AvatarCadence.swift` | The PWA's step-end cadence as durations. |
| `AvatarArtwork.swift` | PNG/WebP decoding (ImageIO, bounded thumbnail) and SVG safety screening. |
| `AvatarSVGView.swift` | Isolated, non-persistent, non-interactive WKWebView for SVG sprites. |
| `CustomAvatarView.swift` | SwiftUI view with caller-supplied robot fallback. |
| `Checks/AvatarChecks.swift` | Host-only checks (`-D AVATAR_HOST_CHECKS`); never part of the app target. |

## Integration API

Foundation-only inputs, no app-model or package dependency:

```swift
import SwiftUI

// 1. The app supplies its already-validated paired origin.
guard let origin = AvatarOrigin(URL(string: "https://gateway.example")) else { return }

// 2. One loader per origin. Nothing happens at init: no request, no disk read.
let cache = AvatarCache.inCachesDirectory()!          // or your own directory
let loader = CustomAvatarLoader(origin: origin, cache: cache)
loader.onDiagnostic = { code in /* optional fixed-code logging */ }

// 3. Explicit lifecycle, both optional and independent.
loader.start()                    // synchronous, network-free: remembered manifest
await loader.refresh()            // GET /avatar/manifest.json, keep last good on failure

// 4. Draw the avatar wherever the robot would go.
CustomAvatarView(state: avatarState, loader: loader) {
    RobotView(state: avatarState)  // the app's built-in robot, per state
}
.frame(width: 44, height: 44)      // the caller owns the slot
```

- `loader.payload`: `.unknown`, `.none` (gateway says no custom art) or
  `.custom(AvatarManifest)`; `loader.manifest` is the non-empty manifest.
- `loader.spriteData(for:)` is what the view calls; the app does not need it
  directly. It is cache-first, deduplicated per target and cookieless.
- `loader.diagnostics` (last 8) and `onDiagnostic` carry fixed codes only.
  Decoding failures and WebKit failures arrive through `loader.report(_:)` from
  the view.
- `state` mapping is app-owned and must match the PWA's semantics
  (`idle/queued/thinking/tool/error/offline`). This module only draws what the
  manifest says for that state.
- `loader.sessionConfiguration` exposes a copy of the hardened session
  configuration for the app's own diagnostics/tests.

The fallback closure is evaluated when the view is initialised, so a normal
SwiftUI body (`CustomAvatarView(state: model.state) { RobotView(state:
model.state) }`) rebuilds it on every state change.

## Behaviour and parity

| Situation | Native | PWA |
| --- | --- | --- |
| No manifest yet / build without custom art | fallback | default robot |
| `{ "custom": false }` | fallback, manifest cache cleared | default robot, key removed |
| State missing, `idle` present | idle sprite | idle sprite |
| Hold fails to load or decode | fallback for that state | default robot |
| Accent fails to load or decode | fallback for that state | default robot |
| Hold without accent | hold only, no animation (`data-animated="false"`) | same |
| Reduce Motion | hold only, no timers | `prefers-reduced-motion` |
| Manifest fetch fails (404, network, redirect, bad JSON) | keep the manifest already shown | same |
| Sprite while its bytes are still loading | fallback | empty slot (see gaps) |

Cadence (`AvatarCadence`, derived from the CSS):

| State | CSS | Hold | Accent |
| --- | --- | --- | --- |
| idle | `avatar-glance 6.8s step-end infinite` | 6.528s | 0.272s |
| queued | `avatar-glance 4.4s` | 4.224s | 0.176s |
| thinking | `avatar-effort 2.8s` | 1.848s | 0.952s |
| tool | `avatar-effort 1.45s` | 0.957s | 0.493s |
| error, offline | `avatar-settle 260ms step-end` once | 260ms (accent first) | — |

The cadence restarts on state, sprite or Reduce Motion changes, exactly where the
PWA remounts its frame element.

## Security rules

Manifest paths (`AvatarSpritePath.resolve`) must be a relative `/avatar/<name>`
where `<name>` matches `^(idle|queued|thinking|tool|error|offline)(-accent)?\.(svg|png|webp)$`.
Refused: absolute URLs, scheme-relative `//host/...`, any other prefix
(`/icons/`, `/avatar/manifest.json`), traversal, nested slashes, fragments,
backslashes, control/non-ASCII characters, every percent-escape (`%2e`, `%2f`,
`%00`), unknown state names and extensions. A version query is accepted only as a
single `v=` token of `[A-Za-z0-9._-]` ≤64 bytes; no other query is accepted.
Targets are rebuilt from the paired origin and re-checked for scheme/host/port
before any request; `spriteData(for:)` re-checks the same-origin invariant even
for a forged target.

Manifest reading (`CustomAvatarLoader.refresh`) uses a session whose cookie
storage is `nil`, `httpCookieAcceptPolicy == .never`,
`httpShouldSetCookies == false`, `urlCredentialStorage == nil`, `urlCache == nil`
and `requestCachePolicy == .reloadIgnoringLocalCacheData`, sends
`Cache-Control: no-store`, sets no `Cookie`/`Authorization`, and refuses every
redirect in a task delegate (the redirect target is never requested). Responses
are downloaded to a temporary file and read only under the cache byte bounds. No
ambient cookies, no paired device token, no production connection.

SVG sprites are rendered in a `WKWebView` with content JavaScript off, an empty
content controller (no message bridge), a non-persistent data store, no user
interaction, a `default-src 'none'` CSP injected in the wrapper document, no base
URL, and a navigation delegate that cancels anything that is not `about:`. The
data store's records are removed when the view is dismantled. Markup containing
`<script`, `<foreignObject`, `<iframe`, `<embed`, `<object`, `<link`, `<!ENTITY`,
`javascript:` or an `on…=` handler attribute is refused before it reaches WebKit
(diagnostic `svgRejected`, fallback drawn instead).

PNG/WebP bytes must match their magic number and ImageIO type; the image is
thumbnailed to ≤1024px rather than decoded at full size.

## Cache

`AvatarCache` is namespaced per origin and every path component is a SHA-256
prefix, so no gateway string is ever used as a filename:

```
<directory>/<origin token>/manifest.json
<directory>/<origin token>/sprites/<sprite token>.bin
```

Defaults (`AvatarCacheLimits.standard`): 4 origins, 64 KiB manifest, 2 MiB
sprite, 24 sprites and 24 MiB per origin; the oldest files/directories are
evicted first. An oversized file on disk is ignored instead of read. Only a
successful custom manifest is stored (`{ "custom": false }` removes it), which is
what makes offline first paint show custom art without a request.

## Validated checks

Ran on 2026-12-11, host `macOS 27.2`, Xcode 27.2 (Swift 6.4), with no simulator
booted and no network use:

```bash
# 1. Full type check of the module against the iOS 26 simulator SDK (no boot).
xcrun swiftc -typecheck -swift-version 6 \
  -sdk $(xcrun --sdk iphonesimulator --show-sdk-path) \
  -target arm64-apple-ios26.0-simulator \
  ios/Features/Avatar/*.swift

# 2. Host-side checks: manifest decoding, path refusals, cache bounds and
#    namespacing, loader lifecycle, cookieless/redirect-free requests, sprite
#    caching and bounds, cadence constants.
xcrun swiftc -swift-version 6 -D AVATAR_HOST_CHECKS -O -o /tmp/avatar-checks \
  ios/Features/Avatar/Checks/AvatarChecks.swift \
  ios/Features/Avatar/AvatarOrigin.swift ios/Features/Avatar/AvatarModel.swift \
  ios/Features/Avatar/AvatarDiagnostic.swift ios/Features/Avatar/AvatarCache.swift \
  ios/Features/Avatar/AvatarLoader.swift ios/Features/Avatar/AvatarCadence.swift
/tmp/avatar-checks
```

Both pass; the check binary reports `158 checks, 0 failure(s)`. The checks cover:
origin validation (http/userinfo/path/query/fragment refused, default port
normalized, IPv6 kept), 32 refused sprite paths, manifest entry skipping and
`custom: false`, per-origin namespacing, oversized manifest/sprite refusal,
sprite/origin eviction, `start()` restoring from cache with no request, a clean
`refresh()` publishing the manifest with no `Cookie`/`Authorization` and
`Cache-Control: no-store`, a 302 that is never followed, malformed payloads
keeping the last good manifest, `{ "custom": false }` clearing the cache, unsafe
paths reported while safe entries survive, sprite cache hits without a request,
forged foreign-origin targets refused before any request, 404s, oversized sprite
bodies, single-flight sprite fetches, bounded diagnostics, and the cadence table.

Not run here (parent owns runtime testing, one device at a time): no simulator or
device was created, booted or launched; no visual/Reduce Motion/Dynamic Type pass
in a running app; no real gateway, production or owner-configured URL was
contacted.

## Known gaps and deliberate deviations

- **Sprite while loading**: the native view draws the caller's robot until the
  hold bytes arrive, then swaps to the custom sprite. The PWA paints an empty
  slot instead. This avoids a blank avatar but is a visible difference on a cold,
  uncached manifest.
- **Hero/robot art is not here**: no built-in robot, palette or sizing decisions
  live in this folder; the caller owns them per `docs/NATIVE_IOS_DESIGN.md`.
- **SVG needs WebKit**: each SVG sprite is its own `WKWebView` (hold and accent),
  created per state change and torn down with the view. PNG/WebP use ImageIO with
  no web content. Sprites are not rasterised to `UIImage`; there is no snapshot
  cache, so a long-lived view keeps at most two web contents.
- **Strictness beyond the PWA**: percent-escaped, fragment-bearing, control
  character and non-ASCII sprite paths are refused, and a state entry with a
  non-string `hold` is skipped. The gateway never emits such names, so no real
  sprite is lost.
- **Malformed manifests**: a payload that is not a manifest object (bad JSON,
  array, `"custom": 1`) is rejected and the previously shown manifest stays. The
  PWA's `parseManifest` would instead clear it, because it treats any non-custom
  object as "no custom art". Native prefers the last good answer.
- **No cache freshness check**: a cached manifest is used as-is for first paint
  until the app calls `refresh()`; there is no TTL, timestamp or conditional
  request, matching the PWA's one-shot fetch with `no-store`.
- **Response bounding is post-download**: bodies are downloaded to a temporary
  file and read only within the byte bounds; a hostile gateway could still make
  the device write an oversized temporary file before it is discarded. The
  gateway is the owner's own server.
- **Not wired into the app**: the app target, project file, `PedellusCore` and
  the rest of the shell belong to other workers; this folder only exposes the API
  above.

# Native media — `ios/Features/Media`

Building blocks for the PWA's Files, image/audio playback, artifact sandbox and voice-note
recording. **App and store wiring is a separate task**: this folder exposes views, models
and actors, and never reaches into Core, the gateway config or the production gateway.

Everything here is additive to the app target. There is no package, project file or
build script in this folder; add the `.swift` files in `Core/`, `Staging/`, `Upload/`,
`Files/`, `Artifacts/`, `UI/`, `Voice/` to the app target. **Do not add `HostChecks/` to
the app target** (it has top-level code).

## Trust boundary

The app supplies the only way this module can talk to the gateway:

```swift
let boundary = try MediaRequestBoundary(
    origin: URL(string: "https://gateway.example")!,     // bare HTTPS origin
    factory: { path in core.makeAppRequest(path) }        // your cookie-bearing request
)
```

* `MediaRequestBoundary` validates every request it will send: absolute HTTPS, exactly
  the supplied origin (scheme, host, port), no userinfo/fragment, `GET`/`POST` only, and
  no header values containing newlines.
* Paths this module builds must start with `/v1/`, contain no `//`, `..`, `#` or
  control characters.
* Sessions are ephemeral: no cookie storage, no URL cache, no credential store, no
  connectivity wait. `MediaSessionDelegate` refuses **all** redirects and refuses
  HTTP authentication challenges (server-trust verification still runs normally).
* The factory's header (for example `Cookie`) is treated as opaque: this module never
  reads, logs, stores or forwards the token. Keep the factory in Core; do not log its
  result.
* Downloads and Quick Look/share always use a downloaded **local file**, never the
  gateway URL or its cookie.

`MediaServices` composes the pieces once per app:

```swift
let media = try MediaServices(boundary: boundary)   // .standard limits by default
```

## Public API by area

### Picks, staging and upload (`Staging/`, `Upload/`)

* `MediaPickers.photo(_:)`, `.photos(_:)`, `.importedFile(at:)`, `.clipboardImage()`
  return `PickedMedia` bytes; the file importer reads inside its security scope, the
  Photos picker uses `loadTransferable(Data.self)`, and the clipboard helper is for an
  explicit paste button. Bounds are the protocol's 20 MiB / 120-character name, and the
  picker batch is capped at `maxAttachments` (10).
* `StagedMediaStore` writes private copies (`Application Support/PedellusMedia/Staged`,
  excluded from backup, file-protected), bounded by count/total/age
  (`MediaLimits.stagedFiles`, `.stagedTotalBytes`, `.stagedTTL`). Methods:
  `stage(_:)`, `stage(fileAt:name:mimeType:pixels:)` (a finished voice note or any local
  file), `file(_:)`, `all()`, `discard(_:)`, `discardAll()`, `consume(_:)` (moves the copy
  to a caller-owned URL that survives relaunch) and `pruneExpired()`.
  Staged copies are preserved until the caller consumes or discards them. A relaunch
  clears anything still staged: the app's own outbox owns persistence.
* `MediaUploader` (actor) is the single `POST /v1/upload` path per pick:
  `upload(_:progress:)`, `retry(_:progress:)`, `cancel(_:)`, `remove(_:)`,
  `state(for:)`, `acceptedID(for:)`, plus the send handoff `own(_:)`/`release(_:)`/
  `forget(_:)` (the PWA's rules: an accepted id is reused by a queued send and consumed
  exactly once). Byte progress comes from `URLSession`; a duplicate request for the same
  pick joins the in-flight one instead of resending. `Content-Type` is the announced
  type, `X-Filename` is `encodeURIComponent`-equivalent UTF-8, and only a `201` with a
  validated `f_…` id (22 URL-safe characters) is success — a malformed 201, a 200 or an
  overflowed body is a failure. Failures map to fixed errors with `mayRetry`/`retryDelay`
  (rate limit 10 s, transport/server 20 s). A rate/size/refusal is never retried silently.

### Files, images, audio and previews (`Files/`, `UI/`, `Voice/`)

* `MediaFileInfo` / `MediaFileInfoDecoder` decode `AttachmentInfo` independently of Core,
  bounded like the PWA (`maxAttachments`, valid ids, preview pixels, kind from the
  announced type). Names stay untrusted display metadata.
* `MediaFileFetcher` (actor) downloads and caches bounded copies
  (`GET /v1/files/<id>`, `?view=preview`): hard cap `uploadBytes`, `Content-Length`
  pre-check, mid-stream cancellation when the cap is exceeded, `200` only, final response
  URL re-checked against the origin, LRU cache (`downloadedCacheBytes`,
  `downloadedCacheFiles`), `cached`, `removeCached`, `clearCache`, `artifactData`
  (2 MiB, text only).
* `MediaImageLoader` downsamples previews (≤ 1600 px) and originals (≤ 4096 px) and
  caches decoded images with a memory cost limit.
* `MediaAttachmentList` renders a message's files: `MediaImageAttachment` (reserves the
  gateway preview's aspect before bytes arrive; tap opens the viewer),
  `MediaVoiceNoteRow` (`AVAudioPlayer`, real duration/progress, play/pause),
  `MediaFileChip` (opens `MediaFilePreviewScreen`: bounded download → Quick Look + share
  of the local file) and `MediaArtifactCard` (Open + Preview).
* `MediaImageViewer`: full-screen pinch/double-tap zoom, native Close, Share and Save.
  Share passes a downloaded local file to `UIActivityViewController`. Save asks for
  add-only photo permission **on tap** (`PHPhotoLibrary.requestAuthorization(for:.addOnly)`)
  and adds the local file to Photos.
* `MediaArtifactViewer`: fetches the original through the app request (bounded 2 MiB),
  wraps it in this module's own documentation shell, and renders it in a non-persistent
  `WKWebView` with no script message handlers. Inline scripts are allowed (CSP
  `script-src 'unsafe-inline'`); all subresource network, `connect-src`, forms, frames,
  workers, base rewriting, navigation, popups, redirects and downloads are refused by
  the CSP, a WebKit content-rule list and the navigation/response/UIDelegate policies.
  The artifact never receives a URL, cookie or bridge. Close and Share (which downloads
  the original and offers Save to Files) are native chrome above the WebView, always
  reachable.
* `VoiceNoteRecorder`: `start(threadID:)` (microphone permission only here, on the tap;
  `AVAudioRecorder`, AAC/m4a mono 44.1 kHz), published `phase`/`elapsed`/`level`/`draft`,
  `stop()` → `VoiceNoteDraft`, `cancel()`, `clearDraft()`, and the lifecycle methods the
  app thread changes call: `threadDidChange(to:)`, `writeAccessLost()`,
  `appDidEnterBackground()`. Extra ends are observed for `AVAudioSession` interruptions
  and backgrounding. Caps: five minutes and `uploadBytes` (the recording file is polled
  every half second and checked again on stop). A draft is **kept** on the cap,
  interruption, background, thread change and read-only, and **discarded** with a fixed
  error when it is over the upload bound. The upload name is `Voice note HH:MM.m4a`.

### Colours

`MediaPalette.pwaLight` / `.pwaDark` are the exact semantic hex values from
`pwa/app/src/styles.css`; every view falls back to them by color scheme. An app that
already owns the PWA palette injects it once with `.mediaPalette(yourPalette)`; views do
not introduce a second palette.

## What the app must wire

1. Construct `MediaRequestBoundary` with the Core-owned request factory and pass it to
   `MediaServices`. Never log or persist the factory's request headers.
2. Attach buttons: present `PhotosPicker`/`.fileImporter`, then
   `MediaPickers` → `StagedMediaStore.stage` → a composer row (or
   `staged.stage(fileAt:name:mimeType:)` for a voice draft) → `MediaUploader.upload`
   for progress. On send, pass the accepted ids as `send.attachments`, call
   `uploader.own` before handing ids to the outbox and `release` when consumed; keep a
   pick's accepted id across the composer→outbox handoff (`forget` only after it is
   dropped). `discard`/`consume` staged copies once the send is admitted.
3. Decode `message.attachments` with `MediaFileInfoDecoder`, then render
   `MediaAttachmentList(files:images:fetcher:)`. The list owns the artifact and file
   preview presentations; pass `onOpenArtifact` if the app presents its own.
4. Voice composer: create one `VoiceNoteRecorder`; call `start(threadID:)` from the mic
   tap, show `elapsed`/`level`, `stop()` on send (then stage + upload the draft), pass
   thread/background/read-only transitions to the lifecycle methods. Upload the returned
   draft through the same staged/upload path.
5. Do not add ATS exceptions; the boundary requires HTTPS. Do not attach the device
   cookie to external links or to anything the WebView/Quick Look/share sheet loads.

## Required Info.plist usage descriptions

The app target (not this folder) must provide:

* `NSMicrophoneUsageDescription` — voice-note recording. Without it the recorder's
  permission request fails and the module reports `microphoneDenied`.
* `NSPhotoLibraryAddUsageDescription` — "Save to Photos" in the image viewer.

No photo-library **read** description is needed: `PhotosPicker` grants access to the
chosen items only. No camera, background-audio or location keys are used here.

## Verification

Run by the parent (this module's author did not run these after the device/compiler
constraint was applied; an earlier iOS typecheck of the Foundation, boundary, staging,
upload and request-delegate files passed before the UI/voice/artifact files were added):

```bash
# iOS typecheck (no build, no simulator boot)
xcrun swiftc -typecheck \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  -target arm64-apple-ios26.0-simulator \
  $(find ios/Features/Media -name '*.swift' | sort)

# Host-side policy/limit checks (no network, no simulator, no device)
xcrun swiftc -o /tmp/media-host-checks \
  ios/Features/Media/Core/MediaLimits.swift \
  ios/Features/Media/Core/MediaUploadID.swift \
  ios/Features/Media/Core/MediaKind.swift \
  ios/Features/Media/Core/MediaFileInfo.swift \
  ios/Features/Media/Core/MediaError.swift \
  ios/Features/Media/Core/MediaName.swift \
  ios/Features/Media/Core/MediaRequestBoundary.swift \
  ios/Features/Media/Core/MediaSessionDelegates.swift \
  ios/Features/Media/Artifacts/ArtifactPolicy.swift \
  ios/Features/Media/Staging/PickedMedia.swift \
  ios/Features/Media/Upload/MediaUploader.swift \
  ios/Features/Media/HostChecks/main.swift \
  && /tmp/media-host-checks
```

`HostChecks/main.swift` covers: protocol bounds, upload-id validation, kind mapping,
name bounding and `X-Filename` encoding, voice-note naming, attachment decoding bounds,
origin/path/request validation (foreign origin, traversal, methods, header injection),
upload response classification (no phantom success), artifact navigation/response policy,
the CSP/wrapper (hostile HTML, inert SVG) and content-rule JSON. It performs no network
requests and never contacts a gateway.

### Not verified here

* No build, simulator boot, device launch or runtime exercise was performed in this
  worktree. WebKit sandbox behaviour (actual blocked subrequests in the WebView), Quick
  Look/share presentation, Photos save, microphone recording under interruptions, audio
  session routing, image decode costs and VoiceOver/Dynamic Type behaviour are
  **unverified** until the app runs on a device/simulator.
* The staged store, pickers, recorders and SwiftUI views are iOS-only and are therefore
  outside the host-check compilation. They are covered by review and the iOS typecheck
  only, not by the host harness.
* The artifact card shows a static preview tile, not a live mini-render of the document;
  the full-screen viewer is the sandboxed renderer. Live in-chat preview can be wired
  later with the same `artifactData` + `ArtifactWebView` pieces.
* `PhotosPickerItem.loadTransferable(Data.self)` reads a picked item into memory before
  the 20 MiB bound can be applied (the bound is enforced immediately after). Very large
  photo-library videos are better refused by the app's own picker configuration.
* Offline upload queue persistence, outbox retries and the send/attachment handoff are
  app/Core wiring; this folder only provides the per-pick upload state machine and its
  accepted-id ownership rules.

# Pedellus — app

The installable web app (PWA) that is the chat channel of the Pedellus
gateway. Vite + TypeScript + React 19, Streamdown for rendering answer markdown,
`vite-plugin-pwa` (injectManifest) + Workbox for the service worker, `idb` for
IndexedDB. The normative wire contract is
[`../protocol/v2.md`](../protocol/v2.md); the app imports its types from
[`../protocol/v2.ts`](../protocol/v2.ts). HTTP and WebSocket paths start with
`/v1`.

## Development

Two terminals (the mock prints a single-use pairing code; enter it in the
app's first-run screen):

```sh
npm run mock   # dev mock gateway on 127.0.0.1:8791
npm run dev    # vite on http://localhost:5173, proxying /v1 (incl. ws) to it
```

`npm run mock` accepts an explicit code as an argument (`node
dev/mock-gateway.mjs MYC2DE23`). For a different mock port, set `PORT` on the
mock and the same value as `MOCK_PORT` on Vite (dev or preview). Set
`AGENT_NAME` on the mock to override the default display name, "Pedellus"
(rejected over 40 characters). Set `IDLE_ARCHIVE_MS=3000` to try automatic
archiving after three seconds of idleness. Mock credentials, threads, cursors
and uploads are in memory; after a mock restart use a fresh browser profile or
clear site data before pairing again.

What the mock answers, all offline and with no real agent:

- Threads: create, rename, archive/restore, forks with a validated `from`
  origin that is recorded but not copied into the new thread, and title search
  through `threads {query}`. `DEMO_THREADS=1` seeds side threads for the
  phone's thread bubbles: badged and not, unread, one running until `/abort`,
  one empty and one archived.
- Model presets `fast`/`smart`/`deep` as `hello.presets` plus per-thread `model`
  events, and the command catalogue (`new`, `abort`, `status`, `model`, `digest`,
  `compact`, `help`), so the header chip, the wrench sheet and the `/` menu all
  have something to show.
- `use tools` → three non-durable `activity` steps (one failing) before the
  answer, which carries the same list as `steps`.
- `a long answer` → one durable message split into `part: {i, n}` frames
  (protocol v2, *Long messages*), including while it is only partly received.
- `ask me …` → an open owner question instead of a turn (protocol v2, *Owner
  questions*); tapping an option answers it.
- `start task` → one fake worker and one fake scheduled job in that thread, so
  the thread menu's **Tasks** sheet has something to list and to cancel.
- `make artifact` → an assistant message carrying one `kind: "artifact"`
  attachment (a small interactive HTML chart) served from
  `GET /v1/files/<id>?view=artifact` with the v2.md artifact CSP, so the preview
  card and the full-screen viewer have a real sandboxed document to show.
- `send image` → an assistant message carrying one 1600×900 `kind: "image"`
  PNG, so the inline image and its full-screen viewer can be exercised.
- `mcp login` → a fake non-durable `login` frame, so the "Sign in to …" card
  and its Open button can be exercised (protocol v2, *MCP login*).
- Files: the mock advertises `hello.uploads` and implements `POST /v1/upload`
  and `GET /v1/files/<id>` with the uploaded bytes in memory (protocol v2,
  *Files*); attach from Photos, Files or the camera. `NO_UPLOADS=1` makes it
  advertise `uploads: false` and answer `POST /v1/upload` with `400
  {"error":"unsupported"}`, which is what a gateway without media storage does.
- `REPLAY_BACKLOG=N` seeds N durable messages in Main before anyone
  connects, so a cold catch-up after a long absence can be tried locally (and
  with `dev/replay-catchup.mjs`).
- A voice note (an `audio/*` attachment with no text) is answered with
  "(heard a voice note)"; the mock does not transcribe.
- Reactions: the reaction button on any user or assistant message sends `react`
  and the mock stores and echoes a durable `reaction` event.
- Push: on by default. The mock makes throwaway VAPID keys at start, answers
  `push.key`, stores one subscription per device and really sends content-free
  pushes with `web-push` whenever an answer or notice is produced while that
  device has no open stream. A push to a made-up endpoint fails at the network,
  which is expected; the mock logs `push → …` before every send, drops a
  subscription the push service answers `404`/`410` for, and abandons a send
  that outlives `PUSH_TIMEOUT_MS` (default 10 s). `NO_PUSH=1` makes push look
  unconfigured (`unsupported`).

Not in the mock: agent-sent files and artifacts. There is no trigger that makes
the mock answer with an attachment, so the app's artifact card and viewer (in
review) and the `app` file tool's output can only be exercised against a real
gateway.

The production build, incl. the service worker and its precache manifest:

```sh
npm run build    # also runs tsc --noEmit for app and sw
npm run preview  # serves dist/ on http://localhost:4173, same /v1 proxy
```

The split-message "Incomplete" marker has a browser regression check. After
`npm run build`, `node dev/long-answer-partial.mjs [runs]` starts the mock and a
preview server on free ports, pairs a headless Chromium, asks for a long answer
on fresh threads, and fails if any `.msg-partial` is still in the DOM 800 ms
after the turn is idle (or if a message id has duplicate rows or a truncated
answer). Default is 10 runs.

The phone's thread bubbles have one too: `node dev/thread-bubbles.mjs [dir]`
runs the mock with `DEMO_THREADS=1` and checks the row's order, its cap of
five, that the open thread is left out, that a focused composer hides it and
that there is none from 900px; with a directory it also saves light and dark
screenshots. A cold catch-up has `node dev/replay-catchup.mjs [events]`: with
`REPLAY_BACKLOG` durable messages seeded in Main (default 600), a freshly
opened app must show the "Catching up…" pill, render the backlog in far fewer
frames than it has events, hold its scroll position instead of chasing every
append, and land at the bottom once when the replay finishes. Images too:
`node dev/image-viewer.mjs [dir]` checks that an
inline image fills the column and keeps the list pinned once it loads, that the
viewer fits it and a tap shows its actual size, and that Download as an iOS
home-screen app opens the share sheet instead of stranding the app on the file.
Offline compose has `node dev/offline-compose.mjs` (also
`npm run test:offline-compose`): with a throwaway browser profile and temp
data directory it verifies that an unsent draft is lost on reload (baseline),
that a message sent with the gateway connection blocked survives reload as a
queued outbox row and pending bubble, that reconnect sends it under the same
key and admits it exactly once, and that the pending and durable receipt
presentations stay distinct after reopening.
All of these need Playwright; set `PLAYWRIGHT_MODULE` to its entry point when
it is not installed here.

## Build output

`vite build` writes the complete app to `app/dist/` — `index.html`,
`manifest.webmanifest`, `sw.js`, `registerSW.js`, hashed assets and the icons.
From the repository root, `npm run install:pwa && npm run build:pwa` produces
it; point `app.staticRoot` at `<checkout>/pwa/app/dist` (absolute). The gateway
serves this directory statically on the same origin as `/v1` (behind
`tailscale serve`), so app and API share one origin and one cookie jar.

## Notes

- Both clients use the editable `src/Carpathians.xcassets` drawings.
  `Observer.imageset/Observer.svg` has six columns in avatar status order,
  with still poses above responses. Run `npm run icons` to render its first
  pose on opaque dusk into `public/icons/` and the iOS app icon. The renderer
  `@resvg/resvg-js` is a development dependency.
- The service worker precaches the app shell and handles Web Push: a
  content-free payload (`{v:2, thread, unread}`) shows a notification titled
  with the agent name cached from `hello` and, for a side thread, "New message
  in <cached title>", sets the app badge to `unread`, and on tap opens the
  app at that thread (`/?thread=<id>`) or, when a window is already open,
  focuses it and tells it to show that thread. Turn it on from the
  "Notifications" row in the thread menu; it hides itself when the gateway has
  no push configured. Enabling needs the built app (`npm run preview`), because
  the dev server serves no service worker.
- The store (`src/store/store.ts`) is a cache: IndexedDB loss means a full replay
  on the next `hello`, nothing more. Login URLs and tool activity are never
  persisted.
- **Tasks** (`src/ui/TasksSheet.tsx`) lists this thread's own workers and
  scheduled jobs and can cancel them. There is no task event stream: the sheet
  fetches when it opens and again after any durable event in the thread while
  it stays open. Cancelling asks in place first and reports the outcome the
  gateway returns, so an already-finished or foreign task never reads as a
  cancellation.
- **Artifacts** (`ArtifactCard`/`ArtifactViewer` in `src/chat/Attachments.tsx`): a card with a
  lazily mounted, pointer-inert preview and a full-screen viewer, both an
  iframe with `sandbox="allow-scripts"` only, loaded from `?view=artifact`.
- The gateway's Shortcuts `POST /v1/ask` endpoint has no app UI; see APP.md, *Shortcuts*.

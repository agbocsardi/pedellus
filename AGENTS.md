# Pedellus

Pedellus (formerly Durable Nanobot): a TypeScript port of Nanobot on the Pi
1.5.0 stack (`@earendil-works/pi-ai`, `pi-durable`, `chord`). The agent loop is
Durable's; this repo is the nanobot-specific layer (context, tools, execution,
automation, channels, providers).

- Independent project: the Python fork at `~/projects/pi-nanobot` is reference
  only — never merge/rebase onto it; port changes by hand.
- The running Pedellus gateway is production. Never stop, restart, reconfigure or
  connect to it during checks; give test listeners their own ephemeral ports. A
  legacy Python nanobot (an old hobby setup) may also be running; leave it alone.
- Never install a `nanobot` alias; the executable is `pedellus`.

## Obsidian project context

Before starting work, and when resuming after new owner input, read the private project note `projects/pedellus.md` (relative to the vault). Use the local vault: `~/gergos-notes` on the homelab or `~/Documents/g_personal_vault` on the Mac. Read its root `AGENTS.md` before accessing notes.

- Find incoming links to that note, then read the linking notes' contents for project ideas, decisions and open questions, especially captures in `_captains-log/daily-notes/`. A backlink list or matching line alone is not enough.
- Read `~/dotfiles/.agents/skills/vault-project-context/SKILL.md` and use its ready-to-run Ducksidian backlink query for the project note above. Open the returned notes and read their project-relevant contents; follow the skill's explicit fallback if Ducksidian is unavailable. Report a missing skill or failed lookup rather than treating it as no backlinks.
- Read project-relevant context, not unrelated private material. If the note moved, resolve its `repo:` property and Git common-directory identity, including worktrees and renamed checkouts; do not assume the current folder name is the vault note name.
- Vault notes record intent, not implemented behavior or blanket authorization. Compare them with current code and instructions; flag conflicts and distinguish ideas from explicit requests. Never turn every captured idea into a task.
- Keep vault reads read-only unless asked to edit. Do not copy private note contents into commits, public docs, fixtures or logs.
- Before proceeding, state briefly which project/backlink context informed the work. If the vault, note or backlink lookup is unavailable, report that gap rather than claiming no notes exist.

## Commands

```bash
npm ci --offline
npm run typecheck
npm run build
npm run test:behavior
npm run test:execution
npm run --silent test:core-acceptance   # see ACCEPTANCE.md
npm start -- gateway --config config.json
npm start -- agent --config config.json
```

`bin/pedellus.mjs` runs source via pinned `tsx`; code edits need only a
restart (unit edits also need daemon-reload). Keep the error boundary in
`src/interfaces/cli.ts:runCli` and diagnostics in `src/shared/diagnostics/failure-diagnostics.ts` — never log
raw exceptions/payloads.

## Layout

- `src/gateway/index.ts`, `src/gateway/hosts/` — `openGateway`: authority registry, storage, model/context/cron hosts, restore.
- `src/interfaces/cli.ts` — `gateway` (sole runtime owner), `agent` (attaches), recovery.
- `src/interfaces/local/` — private Unix-socket CLI protocol; no public listener.
- `src/channels/` — shared channel core (`contracts`, `controls`, `turn-runtime`, `session-runtime`, `outbox-drainer`, `markdown`) + Telegram, Discord, `app` (see `docs/TELEGRAM.md`, `docs/DISCORD.md`, `docs/APP.md`).
- `src/integrations/mcp/`, `src/automation/workers/`, `src/automation/`, `src/tasks/`, `src/history/`, `src/media/`,
  `src/context/`, `src/shared/execution/`, `src/models/auth/`, `src/shared/help/`, `src/config/init/`, `src/interfaces/doctor/` — one subsystem each.
- `pwa/` — the installable web app for the `app` channel and the shared wire
  protocol (`pwa/protocol/`); its own notes are in `pwa/AGENTS.md`.
- `docs/` — user onboarding (`docs/GETTING_STARTED.md`, `docs/SETUP_PROMPT.md`) and topic contracts (`docs/MCP.md`, `docs/WORKERS.md`, `docs/CRON.md`, `docs/MEMORY_RECALL.md`, `docs/HISTORY.md`, `docs/MODELS.md`, `docs/PROVIDERS.md`, `docs/CODEMODE.md`, `docs/WEB.md`, `docs/TOOLS.md`, `docs/EXECUTION.md`, `docs/VOICE.md`, …). Read the relevant one before changing a subsystem and keep it in sync.
- `plan/` — historical evidence, not a work queue.

## Core invariants

- **Config is the only authority.** Coding tools come from `toolAllowlist`;
  web, MCP, Code Mode, workers, media, Discord, app, email are separate opt-ins.
  Non-coding tools (`skill`, `cron`, memory recall, `worker`, `ask_user`, `mcp`,
  `telegram`, `email`) grant no coding authority.
- **Only authenticated mapped ordinary chats get foreground authority.** Root,
  fork, raw, state, task-owned and automation conversations never become chats,
  origins or tool scopes.
  Sole exception: an app side-thread fork made by `thread.create {from}` and
  admitted under its own exact registered key after exact cutoff checks (APP.md,
  "Fork admission"); every other fork stays denied.
- **Background work runs on captured, narrowing-only grants.** Workers, cron runs
  and digests capture a subset of their origin's authority; removal prunes it
  permanently, re-enabling never restores it. No recursive delegation.
- **Unknown external outcomes are held, never blindly retried or evicted.**
- **Secrets never reach model-facing surfaces, transcripts or channel state.**
  Reference credentials by env var name; no ambient fallback.
- **Nothing starts implicitly**: no model call at open, no digest/login/catalog
  refresh without an explicit owner command.
- Workspace Markdown is memory's source of truth; Durable owns transcript,
  runtime state and compaction.
- Bubblewrap is accidental-damage protection, not isolation; off by default.
- Document known gaps honestly rather than claiming them closed.

## Conventions

- Owner-facing receipts are terse; pending/failed/unknown outcomes stay honest.
- Implementers add small regression tests for their changes; no exhaustive matrices.
- Tests use synthetic providers, controlled clocks, explicit timeouts and
  guaranteed cleanup; no sleep-based waits. Register new files in the npm suite.
- Never write credential filenames, tokens or host paths into docs.

## deslop-please (2026-12-25)

Structural lint gate. Run deslop-please --allow .deslop-please.allow from the repo root. The baseline is frozen in .deslop-please.allow: no NEW findings may reach main. Fix flagged structure from first principles (deep modules, narrow interfaces); never mechanically hide a lint. When a finding class is fixed, delete its allow entries so the gate tightens — the allow file only ever shrinks.

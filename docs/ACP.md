# Agent Client Protocol (ACP) and Sesh Integration

Pedellus exposes an opt-in **Agent Client Protocol (ACP) v1** stdio adapter (`pedellus acp`) so ACP clients such as [Sesh](https://sesh.codes) can talk to your existing Pedellus gateway.

ACP is strictly another client surface over the running gateway's private Unix socket (`gateway.sock`), just like `pedellus agent`. It never starts a second Durable harness, database, memory store, or agent loop, and disconnecting the ACP subprocess never terminates the gateway or discards admitted durable work.

## Architecture

```
Sesh (phone / MacBook)
  └─ seshd (Linux host)
       └─ spawns `pedellus acp [--config <path>]` (ACP v1 JSON-RPC over stdin/stdout)
            └─ connects over private Unix socket (`<dataDir>/gateway.sock`)
                 └─ existing `pedellus gateway` (single Durable owner, workspace, memory, skills, cron, channels)
```

- **Protocol output** stays exclusively on `stdout` (newline-delimited JSON-RPC 2.0); diagnostics stay on `stderr`.
- **Session mapping**: `session/new` mints an opaque session ID (`acp_<24-hex>`) mapped to Pedellus session key `acp:<sessionId>` in the gateway's durable `SessionMap`. `session/load` only resumes an existing mapped `acp:<sessionId>` conversation, replays bounded transcript history as `session/update` notifications without submitting prompts, and refuses unknown or non-ACP keys.
- **Permanent home vs project context**: Pedellus's configured `workspace` (`SOUL.md`, `USER.md`, `AGENTS.md`, `memory/`, `skills/`) always remains its permanent home. The ACP client's `cwd` is stored in a per-conversation durable document (`AcpSessionDoc`) and rendered as a bounded informational `ACP Project Context` prompt section. Supplying `cwd` never grants filesystem or shell access outside your configured `toolAllowlist` and workspace rules.
- **Multimodal images**: `session/prompt` accepts ordered `text` and inline base64 `image` blocks. Images are validated (strict base64, decoded byte ceiling, magic-byte signature via `sniffImageMime`, pixel dimensions, and `prepareModelImage`), optionally archived under `<workspace>/<media.directory>/acp/`, and passed through Pedellus's existing native vision and `visionHandoff` pipeline. External `uri` fields on image blocks are never fetched.
- **Session-scoped client MCP**: When explicitly opted in via `acp.clientMcp.enabled`, MCP servers passed in `session/new` / `session/load` (stdio and Streamable HTTP) are connected in-memory for that exact ACP conversation only, exposed through Code Mode under `mcp__acp_<server>__<tool>`, rechecked on every call by `beforeTool` against `api.conversationId`, never persisted to config or SQLite, never inherited by background workers or other conversations, and torn down when the ACP attachment disconnects.

## Configuration

ACP is **off by default**. Enable it explicitly in your gateway `config.json`:

```json
{
  "acp": {
    "enabled": true,
    "allowedProjectRoots": [
      "/path/to/your/projects"
    ],
    "clientMcp": {
      "enabled": true,
      "allowedCommands": ["seshd"],
      "allowedUrlPrefixes": ["http://127.0.0.1:", "http://localhost:"],
      "maxServersPerSession": 8
    },
    "seshSessionsDir": "/path/to/.local/share/sesh/sessions"
  }
}
```

### Fields

- `acp.enabled` (`boolean`, required): Master switch. When `false` or omitted, `pedellus acp` and ACP socket attachments fail closed.
- `acp.allowedProjectRoots` (`string[]`, optional): Explicit directory roots under which client-supplied `cwd` values are accepted. When present, any `cwd` outside these canonical roots is rejected. When omitted, `cwd` is recorded as informational project metadata only and grants no filesystem access. Note for Sesh: `seshd` probes agent models (`sesh refresh-models`) by opening `session/new` with `$HOME` as `cwd`, and starts non-in-place git sessions in worktrees under its data directory (`$XDG_DATA_HOME/sesh/worktrees` or `~/.local/share/sesh/worktrees`); include those roots if you enable `allowedProjectRoots`, or omit it when you want Pedellus usable across any Sesh project/worktree.
- `acp.clientMcp.enabled` (`boolean`, required if `clientMcp` is set): Master switch for accepting client-supplied MCP servers in `session/new` and `session/load`. Off by default. When enabled (and `codemode.enabled` is not explicitly `false`), Code Mode is automatically enabled so the assistant can discover and call session-scoped orchestration tools.
- `acp.clientMcp.allowedCommands` (`string[]`, optional): Allowlist of stdio MCP executable basenames or absolute paths.
- `acp.clientMcp.allowedUrlPrefixes` (`string[]`, optional): Allowlist of HTTP MCP URL prefixes. Streamable HTTP URLs must always use `https:` or loopback `http:` without credentials or fragments; redirects are refused.
- `acp.clientMcp.maxServersPerSession` (`number`, optional): Bound on client-supplied MCP servers per session (`1`–`16`, default `8`).
- `acp.seshSessionsDir` (`string`, optional): Path to Sesh's `sessions/` directory (`~/.local/share/sesh/sessions`). ACP conversations do not use `idleRollover` because each Sesh session is a dedicated topic/project thread; when `seshSessionsDir` is configured, archiving or deleting a Sesh session automatically closes its Pedellus episode (`pi.reset`) so episode summaries and memory digestion process it. Also triggered immediately on ACP `session/close`.
- `acp.t3StateDbPath` (`string`, optional): Path to T3 Code's read-only SQLite state database (`~/.t3/userdata/statev2.sqlite`). When configured, settling, archiving, or deleting a T3 Code thread automatically closes its Pedellus ACP episode (`pi.reset`) for episode summaries and memory digestion.

## Supported ACP v1 Capabilities

Advertised during `initialize` (`protocolVersion: 1`):

- `loadSession: true` — resumes existing `acp:<sessionId>` conversations with bounded history replay (`user_message_chunk`, `agent_message_chunk`, `tool_call`).
- `promptCapabilities.image: true` — ordered text and inline base64 PNG/JPEG/WebP/GIF (plus local HEIC/HEIF transcode when `ffmpeg` is available). `audio` and `embeddedContext` are intentionally not advertised and are rejected if sent.
- `mcpCapabilities.http: true` — advertised when `acp.clientMcp.enabled` is `true` (stdio MCP is baseline in ACP v1). Legacy SSE is not advertised and is rejected.
- **Session config options**: Exposes a `model` select option (`session/set_config_option`) backed by Pedellus's configured `modelPresets` or `allowedModels`.
- **Streaming & tool feedback**: Emits incremental `agent_message_chunk` (deduplicated across retries and final settlement) and bounded `tool_call` / `tool_call_update` notifications.
- **Cancellation**: `session/cancel` aborts only the targeted session's foreground turn via Durable `abort()`.
- **Interactive questions & approvals**: Bridges `ask_user` and in-flight approvals (tool classifier / MCP elicitation) via `session/request_permission`, falling back to text output if the client does not support permission requests.

## Sesh Setup Walkthrough

1. **Run the Pedellus gateway on your Linux machine** with `acp.enabled: true` (and `acp.clientMcp.enabled: true` if you want Pedellus to invoke Sesh's orchestration MCP tools):
   ```sh
   pedellus gateway --config /path/to/config.json
   ```
2. **Create a small launcher script** (optional, useful when passing `--config` explicitly, since Sesh's custom agent dialog asks for an executable path):
   ```sh
   #!/usr/bin/env sh
   exec /path/to/pedellus acp --config /path/to/config.json
   ```
   Make it executable (`chmod +x /path/to/pedellus-acp.sh`).
3. **Register Pedellus as a Custom Agent in Sesh**:
   - Open **Settings → Machines**, select your Linux machine, and click **Details…**.
   - Click **Add an Agent… → Custom…**.
   - Enter Name `Pedellus` and the full path to your launcher script (or `pedellus` directly if using the default configuration path with `acp` as an argument).
4. **Enable Sesh orchestration tools**:
   - In the same machine's **Details…**, ensure **Sesh Tools for Agents** and **Let Agents Manage Sessions** are enabled.
5. **Recommended parent/child workflow**:
   - Open a project in Sesh using **Pedellus** as the agent.
   - Brainstorm, attach screenshots, recall personal/project memory, and draft an implementation plan in this long-lived Pedellus session.
   - Ask Pedellus to delegate implementation to Codex or Claude Code via Sesh's session-management MCP tools. Each child session runs in its own Git worktree and reports back to the parent Pedellus session.

## Verification Status & Known Limitations

- **Verified by automated tests** (`tests/gateway/acp.behavior.test.mjs`):
  - ACP v1 `initialize`, capability negotiation, and refusal before initialization.
  - `session/new`, `session/load`, session isolation, rejection of unknown/non-ACP keys, and bounded history replay without re-submitting prompts.
  - Incremental streaming with zero duplicated text, live `tool_call` / `tool_call_update` events, and `session/set_config_option` model switching.
  - Permanent workspace preservation (`SOUL.md`, `memory/MEMORY.md`) alongside validated `cwd` project context, and rejection of unauthorized paths outside `allowedProjectRoots`.
  - Multimodal prompts (single image, multiple ordered images, invalid base64 / spoofed signature / unsupported format rejection, private storage in `media/acp/`, and `visionHandoff` for text-only presets).
  - Targeted `session/cancel` without affecting sibling sessions, and clean adapter/gateway restart persistence.
  - Interactive `ask_user` via `session/request_permission`.
  - Session-scoped stdio and Streamable HTTP client MCP discovery, Code Mode execution, cross-session isolation, disconnect cleanup, and policy rejection.
- **Verified live against `seshd 0.74.0` on Linux** (isolated `seshd` instance + isolated Pedellus gateway):
  - `sesh refresh-models` discovers Pedellus's configured `model` presets via `configOptions`.
  - `sesh new` spawns `pedellus acp`, completes ACP v1 `initialize` and `session/new`, and injects Sesh's native orchestration MCP server (`name: "sesh"`, stdio `seshd mcp` with transient `SESH_MCP_TOKEN` and loopback `SESH_MCP_URL`) into Custom ACP agents.
  - Pedellus connects session-scoped to `seshd mcp`, exposes Sesh's orchestration tools via Code Mode under `mcp__acp_sesh__*` (`list_agents`, `list_projects`, `list_sessions`, `start_session`, `read_session`, `send_message`, `wait_for_sessions`, `stop_session`, `archive_session`, `reparent_session`, etc.), streams `tool_call` / `tool_call_update` progress, launches a child coding agent in an isolated Git worktree parented under the Pedellus session (`parentSessionId`, `reportsToParent: true`), and receives the child's completion report automatically back into the parent Pedellus session.
  - Restarting `seshd` and sending a follow-up (`sesh send`) invokes `session/load`, replays bounded transcript history without re-submitting prompts, re-binds `seshd mcp` with a fresh session token, and resumes the original Durable conversation.
- **Requires manual end-to-end validation in the Sesh iOS/macOS app UI**:
  - Attaching a screenshot/photo from the Sesh mobile or desktop UI and verifying visual discussion + `visionHandoff` with a live model provider.
  - Answering a `session/request_permission` card triggered by `ask_user` or an approval prompt from the Sesh app UI.

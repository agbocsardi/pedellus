/**
 * Shared gateway configuration data model and its field validators.
 *
 * Pure types, constants and a few value-only helpers, so subsystem modules can agree on the
 * configuration shape without depending on the parser (`config.ts`) that composes their validators.
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

/**
 * Provider spelling used by credentials, model references, classifier grants and
 * `providers` keys. It is not a closed list: any native Pi AI provider ID, legacy
 * alias or configured custom provider is valid. Kept as a named alias for SDK
 * compatibility with the earlier whitelist type.
 */
export type CredentialProvider = string;

/** Native Pi AI chat APIs a configured custom provider may use. */
export const CUSTOM_PROVIDER_APIS = Object.freeze([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
] as const);

export type CustomProviderApi = typeof CUSTOM_PROVIDER_APIS[number];

/** Operator-supplied metadata for one model on a custom OpenAI/Anthropic-compatible endpoint. */
export interface CustomModelConfig {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly input: readonly ("text" | "image")[];
  readonly contextWindow: number;
  readonly maxTokens: number;
  /** Display/accounting metadata supplied by the operator; it is not provider billing evidence. */
  readonly cost: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
}

/**
 * One custom compatible endpoint, registered through native `createProvider()`.
 * It uses a native Pi AI API implementation; no bespoke request client is added.
 */
export interface CustomProviderConfig {
  readonly name: string;
  readonly baseUrl: string;
  readonly api: CustomProviderApi;
  readonly models: readonly CustomModelConfig[];
}

/**
 * Largest default shell timeout the native host environment can represent:
 * `2_147_483_647` ms. Config values are integer seconds.
 */
export const TOOL_TIMEOUT_MAX_SECONDS = 2_147_483;

export interface ModelReference {
  provider: string;
  modelId: string;
}

/** One named model choice: provider, native model ID, and an optional thinking level. */
export interface ModelPreset extends ModelReference {
  readonly thinkingLevel?: ModelThinkingLevel;
  /**
   * The preset's model cannot take images. Its requests keep zero raw images:
   * every image is replaced by a describer preset's text description. Presets
   * that share a provider/model pair must agree, so the flag never collapses
   * ambiguously into pair-only matching at request time.
   */
  readonly needsVisionHandoff?: boolean;
}

/**
 * Configured vision handoff. Presence enables it; a preset marked
 * `needsVisionHandoff` is a startup error without it.
 */
export interface VisionHandoffConfig {
  /** Named preset whose vision-capable model describes images. */
  readonly describerPreset: string;
  /** Newest images kept raw for a vision-capable target. */
  readonly maxRawImages: number;
  /** Output token ceiling for one description. */
  readonly maxDescriptionTokens: number;
  /** Optional describer instruction override. */
  readonly prompt?: string;
}


/**
 * Where an owner's message goes while that conversation is already running: `followUp` (the default)
 * queues it for the next run, and `steer` places it after the current tool round so it joins the
 * running work. Internal worker, digest and scheduled events never use this setting.
 */
export const FOLLOW_UP_MODES = ["followUp", "steer"] as const;

export type FollowUpMode = typeof FOLLOW_UP_MODES[number];

export interface WorkspaceSkillsConfig {
  /** Explicit absolute builtin skills root; absent means workspace skills only. */
  readonly builtinSkillsRoot?: string;
  /** Configured-disabled names; discovered but never enabled. */
  readonly disabledSkills: readonly string[];
}

export interface CronConfig {
  /** Opt-in agent-callable scheduling; false installs no cron tool and registers no cron tasks. */
  readonly enabled: boolean;
  /** IANA zone used by calendar expressions that omit `tz`. Defaults to UTC. */
  readonly timeZone?: string;
  /**
   * Named opt-in delivery routes a job may choose. Absent or empty: no job can take a route, and
   * every result is delivered to its origin chat exactly as before.
   */
  readonly routes?: Readonly<Record<string, CronRouteConfig>>;
}

/**
 * One delivery route: which origin chats may use it, the alternate chat its results go to, and the
 * bounded local command that decides whether the origin is reachable. Nothing here sends anything;
 * the target chat's own channel still authorizes and sends the record.
 */
export interface CronRouteConfig {
  /** Exact chat session keys whose jobs may choose this route. */
  readonly origins: readonly string[];
  /** Exact chat session key the result goes to when the origin is unreachable or `direct` is chosen. */
  readonly target: string;
  /** Absent: only `direct` jobs may use this route. */
  readonly probe?: CronRouteProbeConfig;
}

export interface CronRouteProbeConfig {
  /** Executable and arguments, run without a shell; exit 0 means reachable. */
  readonly command: readonly string[];
  /** Kill the probe and treat the origin as unreachable after this long. */
  readonly timeoutMs: number;
}

export const CRON_ROUTE_LIMITS = Object.freeze({
  maxRoutes: 8,
  maxOrigins: 16,
  maxArgs: 32,
  maxArgChars: 1_024,
  minTimeoutMs: 100,
  maxTimeoutMs: 30_000,
  defaultTimeoutMs: 5_000,
});
export const CRON_ROUTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export interface WorkersConfig {
  /** Opt-in model-facing `worker` tool; false registers no worker task and offers no tool. */
  readonly enabled: boolean;
  /**
   * Live background workers allowed per spawning conversation. Defaults to 2; the bound is small because
   * each worker is an ordinary model run holding a conversation of its own.
   */
  readonly maxConcurrent?: number;
  /**
   * Optional named preset for worker model/thinking. Absent uses the spawning conversation's current
   * selection at launch. It is validated against the finite `modelPresets` catalog, not an open registry.
   */
  readonly preset?: string;
  /** Independent worker grants; absent inherits configured chat tools, empty grants no tools. */
  readonly toolAllowlist?: readonly string[];
}

export interface CodeModeConfig {
  /**
   * Explicit native Code Mode switch. Present `true` installs the native bundle even
   * without MCP; absent keeps the legacy rule (installed only when MCP is configured);
   * present `false` disables it even when MCP is configured. This grants no tool that
   * the conversation does not already hold.
   */
  readonly enabled: boolean;
  /**
   * Default and maximum wall-clock deadline of one Code Mode script, nested tool calls
   * included. Absent keeps 60 seconds; at most one hour.
   */
  readonly timeoutSeconds?: number;
}

export interface IdleRolloverConfig {
  /** Minutes a mapped chat must stay fully idle before its next owner message is classified. */
  readonly afterMinutes: number;
}

export type ToolClassifierScope = "unattended" | "all";

export interface ToolClassifierConfig {
  /** Opt-in classifier-based tool-call safety gate (`allow` / `ask` / `reject`). Requires `classifierModel`. */
  readonly enabled: boolean;
  /**
   * Which execution scopes are classified when `enabled` is true (default `"unattended"`):
   * - `"unattended"`: direct foreground chats and owner-spawned workers bypass classification;
   *   unattended scheduled/event runs and inbound-email-triggered chat turns are classified.
   * - `"all"`: classify every role (foreground chats, workers, scheduled runs, and digests).
   */
  readonly scope: ToolClassifierScope;
  /** Per-call deadline for the classifier model request in seconds (default 15, range 1-60). */
  readonly timeoutSeconds: number;
  /** How long an `ask` verdict waits for owner approval in seconds (default 120, range 5-900). */
  readonly approvalTtlSeconds: number;
  /**
   * Extra tool names or MCP wildcards (`mcp__*`, `mcp__<server>__*`) to classify even when they
   * would otherwise be exempt by default (for example `read` or `web_fetch` in full-host mode).
   */
  readonly includeTools?: readonly string[];
  /**
   * Tool names or MCP wildcards (`mcp__*`, `mcp__<server>__*`) to skip classification. Excluding
   * `bash` keeps `DEFAULT_SHELL_DENY_PATTERNS` active for classified shell scopes.
   */
  readonly excludeTools?: readonly string[];
}

export const TOOL_CLASSIFIER_DEFAULTS: Readonly<Pick<ToolClassifierConfig, "scope" | "timeoutSeconds" | "approvalTtlSeconds">> = Object.freeze({
  scope: "unattended",
  timeoutSeconds: 15,
  approvalTtlSeconds: 120,
});

export const TOOL_CLASSIFIER_LIMITS = Object.freeze({
  timeoutSecondsMin: 1,
  timeoutSecondsMax: 60,
  approvalTtlSecondsMin: 5,
  approvalTtlSecondsMax: 900,
  maxRuleEntries: 64,
  maxRuleChars: 128,
});

export interface ProactiveMemoryConfig {
  readonly timeoutMs?: number;
  readonly maxTopics?: number;
  readonly topicGateThreshold?: number;
  readonly topicMinProbability?: number;
  readonly historyGateThreshold?: number;
}

export const PROACTIVE_MEMORY_DEFAULTS: Required<ProactiveMemoryConfig> = Object.freeze({
  timeoutMs: 2000,
  maxTopics: 5,
  topicGateThreshold: 0.5,
  topicMinProbability: 0.08,
  historyGateThreshold: 0.6,
});

/**
 * Bounds for one explicitly started memory-digestion run. Absent fields keep the shared defaults;
 * the block itself neither enables nor schedules anything, and frequency stays with ordinary cron.
 * A started run captures the accepted values, so a reopen never widens them from current config.
 */
export interface DigestConfig {
  /**
   * Explicit curation model for a background digestion run. It never inherits the foreground
   * conversation's model or thinking level; absent both this and `preset`, starting a run is
   * refused. Mutually exclusive with `preset`.
   */
  readonly model?: ModelReference;
  /** Explicit named preset for a background digestion run; its thinking level applies as configured. */
  readonly preset?: string;
  /** Maximum closed episodes per invocation (default 1). The first is always admitted. */
  readonly episodesPerRun?: number;
  /**
   * Message and tool entries examined by one internal chunk. The minimum is 2: a one-entry chunk cannot
   * always advance past an episode's opening reset marker, so it would refuse its own
   * acknowledgement and wedge the cursor.
   */
  readonly entriesPerBatch?: number;
  /**
   * Extracted evidence characters in one internal chunk, in UTF-16 code units.
   * The minimum is 2 so one surrogate pair always fits.
   */
  readonly charsPerBatch?: number;
  /** Safety limit on tool calls per internal chunk, failed and refused calls included. */
  readonly maxToolCalls?: number;
  /** Soft invocation response target for admitting another episode, never a mid-episode stop. */
  readonly maxRequests?: number;
  /** Soft invocation input target including cached input; governs additional-episode admission only. */
  readonly maxInputTokens?: number;
  /** Internal chunk deadline in seconds. A timeout is a genuine failure, not successful partial work. */
  readonly runTimeoutSeconds?: number;
  /** Safety limit on distinct changed files per internal chunk. */
  readonly maxChangedFiles?: number;
  /** Safety limit on inserted-plus-removed text per internal chunk. */
  readonly maxDiffChars?: number;
}

export interface WorkspaceContextConfig {
  /** Additional memory files in output order; system Markdown is always discovered by the loader. Defaults to []. */
  readonly memoryFiles: readonly string[];
  /**
   * Topic discovery in the system prompt or as per-turn hints; absent defaults to off.
   * The legacy `memoryManifest: true` input is normalized to `"manifest"` at parse time.
   */
  readonly memory?: "off" | "manifest" | "proactive";
  /** Explicit opt-in for workspace/builtin skill discovery; absent means no skills are read. */
  readonly skills?: WorkspaceSkillsConfig;
}

/**
 * Operator-provisioned whisper.cpp engine. Every path is explicit and absolute;
 * nothing is discovered, built or downloaded at runtime.
 */
export interface WhisperCliEngineConfig {
  /** `whisper-cli` executable. */
  readonly binary: string;
  /** `ggml` Whisper model file. */
  readonly model: string;
  /** Silero VAD `ggml` model; required, VAD is mandatory on this route. */
  readonly vadModel: string;
  /** `ffmpeg` executable, used only to decode the local input. */
  readonly ffmpeg: string;
  /** `ffprobe` executable, used for the early duration refusal. */
  readonly ffprobe: string;
}

/**
 * Operator-installed Hex (`https://github.com/anomalyco/hex`) used only as a
 * local speech engine through its `model transcribe` file command. Every path is
 * explicit and absolute; nothing is discovered, downloaded or started at runtime.
 */
export interface HexEngineConfig {
  /** Hex executable; its own data directory (models, settings) is left untouched. */
  readonly binary: string;
  /** `ffmpeg` executable, used only to decode the local input into 16 kHz mono WAV. */
  readonly ffmpeg: string;
  /** `ffprobe` executable, used for the early duration refusal. */
  readonly ffprobe: string;
  /** Hex model id (for example `parakeet_unified_en`); absent uses Hex's own selection. */
  readonly model?: string;
}

export interface MediaTranscriptionConfig {
  /** Absent or true enables local transcription of stored audio. */
  readonly enabled?: boolean;
  /** Language hint for the local helper; absent means auto-detect. */
  readonly language?: string;
  /** Audio longer than this is not transcribed; defaults to 120 seconds. */
  readonly maxDurationSeconds?: number;
  /**
   * Wall-clock budget for the whole transcription, including decode and model
   * load; defaults to 180000 ms. Raise it for long recordings.
   */
  readonly timeoutMs?: number;
  /**
   * Explicit engine. Absent keeps the existing uv/faster-whisper helper exactly
   * as configured today; `whisper-cli` opts in to the Python-free route and `hex`
   * to the operator-installed Hex engine.
   */
  readonly backend?: "faster-whisper" | "whisper-cli" | "hex";
  /** Required with `backend: "whisper-cli"`, rejected otherwise. */
  readonly whisperCli?: WhisperCliEngineConfig;
  /** Required with `backend: "hex"`, rejected otherwise. */
  readonly hex?: HexEngineConfig;
}

/**
 * Channel-neutral attachment storage. Originals stay under the configured
 * workspace so the ordinary coding-tool policy applies to them; they are never
 * written to `dataDir` or an arbitrary external root.
 */
export interface MediaConfig {
  /** Workspace-relative directory for originals; default `media`. */
  readonly directory: string;
  readonly transcription?: MediaTranscriptionConfig;
}

export interface PortConfig {
  workspace: string;
  dataDir: string;
  /**
   * The file this configuration was loaded from. Set only by `loadConfig`, never by `parseConfig`, so
   * an SDK host that supplies an object has no file and no managed-write surface. It is not an
   * authority: an owner approval still decides every write.
   */
  configFile?: string;
  /**
   * Explicit opt-in for bounded workspace context. Absent means the gateway
   * installs no context extension; there is no implicit workspace discovery.
   */
  workspaceContext?: WorkspaceContextConfig;
  /**
   * Normalized default selection. In named-preset mode this is the configured preset's
   * provider/model pair; direct configs keep their explicit `model`.
   */
  model: ModelReference;
  /**
   * Explicit finite model choices. Missing means the legacy singleton [model]. Named-preset
   * mode derives this from the catalog, so users never repeat preset entries here.
   */
  allowedModels?: readonly ModelReference[];
  /**
   * The one classifier model native Code Mode `models.classify` and host features may use. Absent means
   * classifiers are unavailable: registering a provider, or naming one of its chat models,
   * never makes a classifier reachable. The pair must be a classifier-type model in the
   * registered native/custom catalog; there is no substitution or fallback.
   */
  classifierModel?: ModelReference;
  /**
   * Named model catalog. Present only in named-preset mode, together with `modelPreset`.
   * The catalog is the source of both the default and the allowed provider/model pairs.
   */
  modelPresets?: Readonly<Record<string, ModelPreset>>;
  /** Configured default preset name; absent means legacy direct `model` selection. */
  modelPreset?: string;
  /**
   * Harness-wide fallback preset: a chat request that fails before producing any output (not a
   * context overflow or an abort) is sent once more to this preset. Named-preset mode only.
   */
  fallbackPreset?: string;
  /**
   * Image handoff for flagged text-only presets and the raw-image bound for
   * vision-capable ones. Absent leaves model requests untouched.
   */
  visionHandoff?: VisionHandoffConfig;
  /**
   * Idle episode rollover; absent is off. A mapped chat idle this long gets a short handoff from the
   * named preset and starts a new episode, so digest and summaries see a closed episode.
   */
  idleRollover?: IdleRolloverConfig;
  /** Classifier bounds and thresholds, only for workspaceContext.memory: proactive. */
  proactiveMemory?: ProactiveMemoryConfig;
  /**
   * How an owner message is placed when its CLI or Telegram conversation is busy. Optional so a host
   * that builds `PortConfig` by hand stays source-compatible; `parseConfig` always normalizes it to
   * the default `followUp` (historical queueing), and `steer` joins the current run after its tool round.
   */
  followUpMode?: FollowUpMode;
  /** Host-owned global ceiling; conversations may only narrow it. Empty means tools are disabled. */
  toolAllowlist?: readonly string[];
  /**
   * Config-level default shell timeout in seconds for the host tool environment. `0` disables the
   * timeout. Absent keeps the shared policy default. This is not the per-call cap.
   */
  toolTimeoutSeconds?: number;
  /**
   * Shell backend for the opt-in coding tools. Absent or `host` keeps the guarded native shell;
   * `bwrap` runs shell commands under direct-workspace Bubblewrap and fails closed when unavailable.
   */
  toolSandbox?: "host" | "bwrap";
  /** Default true. False grants host-wide file/shell paths as the service user, except managed data. */
  restrictToWorkspace?: boolean;
  /**
   * Opt-in classifier-based tool-call safety gate (`allow` / `ask` / `reject`). Requires
   * `classifierModel`. When enabled, replaces the blanket `DEFAULT_SHELL_DENY_PATTERNS` filter
   * while preserving `protectedRoots` (`dataDir`), `restrictToWorkspace`, env allowlist and timeouts.
   */
  toolClassifier?: ToolClassifierConfig;
  /** Internal agent scheduling. Absent or disabled leaves the runtime without cron. */
  cron?: CronConfig;
  /**
   * Ordinary bounded background workers. Absent or disabled leaves the runtime without the `worker` tool
   * and without the worker task kind. Workers are native Durable tasks, never a second agent loop.
   */
  workers?: WorkersConfig;
  /**
   * Explicit MCP servers and the switch that connects them. This is a separate authority from
   * `toolAllowlist`: naming a server connects it, and its tools still reach only authenticated
   * mapped chat conversations. Absent or disabled installs no MCP client; Code Mode
   * still follows its own `codemode` switch.
   */
  mcp?: McpConfig;
  /** Native Code Mode composition; absent follows MCP auto-enablement. */
  codemode?: CodeModeConfig;
  /** Explicit memory-digestion bounds; absent keeps the defaults and starts nothing by itself. */
  digest?: DigestConfig;
  /**
   * Automatic episode summaries; by default use the conversation's current model.
   * `model` is the legacy direct selector; `preset` names an entry in `modelPresets`.
   */
  episodeSummary?: {
    readonly enabled?: boolean;
    readonly model?: ModelReference;
    readonly preset?: string;
  };
  thinkingLevel?: ModelThinkingLevel;
  extraAllowedDirs?: readonly string[];
  bwrapPath?: string;
  credentials?: Readonly<Record<CredentialProvider, string>>;
  /**
   * Explicit custom compatible providers. Each key is the provider spelling used by
   * `model`, `allowedModels`, `modelPresets` and `credentials`. Native provider IDs
   * and the documented legacy aliases cannot be redefined here.
   */
  providers?: Readonly<Record<string, CustomProviderConfig>>;
  /**
   * Native public web capabilities. Absent installs no web tool; `search` and
   * `fetch` enable independently. This is separate authority from `toolAllowlist`
   * and never grants filesystem or shell access.
   */
  web?: WebConfig;
  /**
   * Opt-in attachment ingress (photos, voice/audio, documents) for channels that
   * can download them. Absent means a channel keeps its attachment-disabled behavior.
   */
  media?: MediaConfig;
  /** Opt-in owner email channel (outbound host-pinned SMTP tool + optional inbound IMAP→App ingress). */
  email?: EmailConfig;
  /** Opt-in local ACP (Agent Client Protocol) surface for clients such as Sesh. */
  acp?: AcpConfig;
  telegram?: { tokenEnv: string; allowFrom: readonly string[]; pollTimeoutSeconds?: number };
  /**
   * Opt-in Discord channel. Absent keeps every Discord code path unloaded. The bot token is read
   * from `tokenEnv`; senders, channels and direct messages are explicitly allowlisted (there is no
   * wildcard), and a guild message is admitted only when this bot is mentioned or replied to unless
   * `groupPolicy` is `open`.
   */
  discord?: {
    readonly tokenEnv: string;
    readonly allowFrom: readonly string[];
    readonly dmAllowFrom?: readonly string[];
    readonly allowChannels?: readonly string[];
    readonly groupPolicy?: "mention" | "open";
    readonly streaming?: boolean;
    readonly receipts?: { readonly read?: string | false; readonly working?: string | false; readonly delayMs?: number };
  };
  /**
   * Opt-in installable web app channel. Absent keeps every `app` code path unloaded. The listener
   * binds 127.0.0.1 only (no other bind is configurable); `tailscale serve` publishes it on the
   * tailnet, and devices authenticate with one-time pairing codes from the owner's terminal.
   */
  app?: {
    readonly port: number;
    readonly staticRoot: string;
    readonly autoArchiveDays?: number;
    /** Agent display name in every hello reply; 1–40 printable characters. */
    readonly agentName?: string;
    /** Optional absolute directory holding custom avatar sprites and app icons. */
    readonly avatarDir?: string;
    /**
     * Opt-in classifier badges for side threads. One off-path classifier call picks an emoji and a
     * verb from fixed lists, and a thread still titled "New thread" becomes "<emoji> <verb>".
     * Requires `classifierModel`; absent means no classification at all.
     */
    readonly threadBadges?: boolean;
    /**
     * Optional Web Push: off unless this block exists and its private key variable is set at
     * gateway start. The private key itself is named here, never stored in config.
     */
    readonly push?: {
      readonly subject: string;
      readonly publicKey: string;
      readonly privateKeyEnv: string;
    };
    /**
     * Opt-in voice calls (docs/VOICE.md): Mistral realtime STT and TTS relayed by the gateway.
     * Absent keeps `/v1/voice` refusing. The API key is named here and read at call start.
     */
    readonly voice?: AppVoiceConfig;
  };
}


export interface AcpClientMcpConfig {
  /** Opt-in to accept session-scoped MCP servers passed in ACP `session/new` and `session/load`. */
  readonly enabled: boolean;
  /**
   * Optional allowlist of stdio MCP executables (exact basename or absolute path).
   * Absent allows any non-empty stdio command when `enabled` is true.
   */
  readonly allowedCommands?: readonly string[];
  /**
   * Optional allowlist of HTTP MCP URL prefixes (`https:` or loopback `http:`).
   * Absent allows any `https:` or loopback `http:` URL when `enabled` is true.
   */
  readonly allowedUrlPrefixes?: readonly string[];
  /** Maximum number of client-supplied MCP servers per ACP session (1-16, default 8). */
  readonly maxServersPerSession: number;
}

export interface AcpConfig {
  /** Master switch for the ACP local surface. */
  readonly enabled: boolean;
  /**
   * Optional directory roots under which a client-supplied `cwd` is accepted as session project
   * context. When present, any `cwd` outside these roots is rejected. Pedellus's permanent
   * configured `workspace` is never replaced.
   */
  readonly allowedProjectRoots?: readonly string[];
  /** Optional policy for client-supplied session-scoped MCP servers (e.g. Sesh orchestration MCP). */
  readonly clientMcp?: AcpClientMcpConfig;
  /**
   * Optional path to Sesh's `sessions/` directory (e.g. `~/.local/share/sesh/sessions`).
   * When configured, archiving or deleting a Sesh session automatically closes its Pedellus ACP
   * episode (`pi.reset`) so episode summaries and memory digest process it. Off by default.
   */
  readonly seshSessionsDir?: string;
  /**
   * Optional path to T3 Code's read-only state SQLite database (e.g. `~/.t3/userdata/statev2.sqlite`).
   * When configured, settling, archiving, or deleting a T3 Code thread automatically closes its
   * Pedellus ACP episode (`pi.reset`) so episode summaries and memory digest process it. Off by default.
   */
  readonly t3StateDbPath?: string;
}


export interface McpServerBase {
  /** Keep the entry without connecting it. Default true. */
  readonly enabled?: boolean;
  /** One line describing what the server offers; used as the Code Mode namespace summary. */
  readonly description?: string;
  /** Per-request timeout in seconds. Default 60. */
  readonly timeoutSeconds?: number;
}

/** A local server launched as one executable with its own argument vector (never a shell string). */
export interface McpStdioServerConfig extends McpServerBase {
  readonly command: string;
  readonly args?: readonly string[];
  /** Working directory; absolute or relative to the workspace, and confined to it. */
  readonly cwd?: string;
  /** Child environment: variable name -> host environment variable name that supplies its value. */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Pre-registered OAuth 2.0 client configuration for a Streamable HTTP MCP server whose provider
 * does not support dynamic client registration (for example Google Workspace MCP servers).
 *
 * Credentials are referenced by host environment variable name, never raw values.
 */
export interface McpOAuthClientConfig {
  /** Host environment variable name supplying the OAuth `client_id`. */
  readonly clientIdEnv: string;
  /** Optional host environment variable name supplying the OAuth `client_secret`. */
  readonly clientSecretEnv?: string;
  /** Optional explicit OAuth scopes (space-joined in authorization requests). */
  readonly scopes?: readonly string[];
  /** Optional fixed loopback port on `127.0.0.1` for `/callback` (1–65535). Default: ephemeral port. */
  readonly callbackPort?: number;
}

export type McpHttpOAuthConfig = boolean | McpOAuthClientConfig;

/** A remote Streamable HTTP server. Legacy HTTP+SSE is not supported. */
export interface McpHttpServerConfig extends McpServerBase {
  /** `https:` URL, or `http:` on a loopback host. */
  readonly url: string;
  /** Request headers: header name -> host environment variable name that supplies its value. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Use an OAuth bearer token from this runtime's private MCP token store instead of a configured
   * `Authorization` header. The token is obtained by an owner-approved browser login; the gateway
   * only reads it, and never prints it, at connect time. `true` uses dynamic client registration;
   * an object configures a pre-registered client via host environment variable names. `false` or
   * absent requires a static header or an unauthenticated server.
   */
  readonly oauth?: McpHttpOAuthConfig;
  /**
   * Enable stateless MCP 2026-07-28 form elicitation (MRTR) on `tools/call` for servers such as
   * Google Workspace `/mcp/v1` endpoints. Approval prompts are rendered via the chat's owner
   * question surface and replayed with `requestState` and `inputResponses`.
   */
  readonly elicitation?: boolean;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpConfig {
  /** Config-level opt-in. False installs no MCP client, no MCP tools and no product Code Mode. */
  readonly enabled: boolean;
  readonly servers: Readonly<Record<string, McpServerConfig>>;
}


export type EmailPostAction = "seen" | "none" | "move";

export interface EmailSmtpConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  /** STARTTLS is required when `secure` is false; cleartext submission is refused. */
  readonly requireTls: boolean;
  readonly user: string;
  /** Environment variable name holding the SMTP password; never stored in config. */
  readonly passwordEnv: string;
  /** Single `addr` or `Name <addr>` From value for outbound owner emails. */
  readonly from: string;
}

export interface EmailImapConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user: string;
  /** Environment variable name holding the IMAP password; never stored in config. */
  readonly passwordEnv: string;
  readonly mailbox: string;
}

export interface EmailAttachmentConfig {
  /** Exact `type/subtype` patterns, `type/*`, or `*`; empty stores nothing. */
  readonly allowedTypes: readonly string[];
  readonly maxBytes: number;
  readonly maxCount: number;
}

export interface EmailInboundConfig {
  readonly imap: EmailImapConfig;
  /** Exact lowercase sender addresses; defaults to `[ownerAddress]`. No wildcards or duplicates. */
  readonly allowFrom: readonly string[];
  readonly pollIntervalSeconds: number;
  readonly maxBodyChars: number;
  readonly postAction: EmailPostAction;
  /** Required exactly when `postAction` is `"move"`; must differ from `imap.mailbox`. */
  readonly postActionMailbox?: string;
  /** Optional attachment storage rules; requires top-level `media`. */
  readonly attachments?: EmailAttachmentConfig;
}

export interface EmailConfig {
  /** Host-pinned single owner recipient address (lowercase normalized). */
  readonly ownerAddress: string;
  readonly smtp: EmailSmtpConfig;
  /** Absent leaves inbound polling completely disabled. */
  readonly inbound?: EmailInboundConfig;
}


/**
 * Explicit `web` configuration: a native Brave search client and/or a public
 * URL reader. Presence enables a capability; absence installs nothing and
 * exposes no tool. The coding `toolAllowlist` is unrelated authority and never
 * names these tools.
 */

export interface WebSearchConfig {
  /**
   * Environment variable holding the Brave Search subscription token. The
   * variable is read once at gateway startup; its value is never logged,
   * persisted or returned.
   */
  readonly keyEnv: string;
}

export interface WebConfig {
  /** Brave web search, enabled by naming its credential variable. */
  readonly search?: WebSearchConfig;
  /** Public `http`/`https` page reading, enabled with `"fetch": true`. */
  readonly fetch?: true;
}


/** `app.voice`: every field but the key variable has a documented default. */
export interface AppVoiceConfig {
  readonly apiKeyEnv: string;
  readonly sttModel: string;
  readonly ttsModel: string;
  readonly voice: string;
  readonly streamingDelayMs: number;
  readonly maxCallMinutes: number;
  /** Speech pace every generation and filler starts at (a `SPEECH_TAGS.paces` value); absent is the voice's own. */
  readonly pace?: string;
  /** Named `modelPresets` entry the app selects on a call's own thread; absent keeps its model. */
  readonly preset?: string;
  /** Named `modelPresets` entry for one optional, tool-free summary on hang-up. */
  readonly summaryPreset?: string;
}


/** Validate the config-level shell default before any provider, storage or tool setup. */
export function parseToolTimeoutSeconds(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > TOOL_TIMEOUT_MAX_SECONDS) {
    throw new Error(`toolTimeoutSeconds must be an integer from 0 to ${TOOL_TIMEOUT_MAX_SECONDS}`);
  }
  return value;
}


/** Stable identity for a provider/model pair; shared by config validation and provider resolution. */
export function modelKey(model: ModelReference): string {
  return JSON.stringify([model.provider, model.modelId]);
}


/** Provider ID syntax shared by config keys and CLI provider arguments. */
export const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

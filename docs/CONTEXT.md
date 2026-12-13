# Opt-in context composition

`src/context/index.ts` is an opt-in Durable extension for composing context
from **host-supplied snapshots**. It does not access the filesystem, environment,
credential store, coding-agent resource loader, or extension discovery. `openGateway`
installs it only when the host supplies `contextSnapshotProvider`; without that option,
no context extension is installed. Before resume, the runtime explicitly selects no
extensions (its registry is empty) to clear stale context-extension selections. Tool
policy remains unchanged.

## API and scope

Import `createContextExtension()` from the package SDK (or `src/context/index.ts`).
Give it a snapshot array keyed by their Durable `conversationId` (the 256-snapshot
fan-out bound is the only count limit):

```ts
const context = createContextExtension([{
  conversationId: conversation.id,
  identity: { source: "builtin:identity", content: renderedIdentity },
  agents: { source: "workspace:AGENTS.md", content: agentsText },
  soul: { source: "workspace:SOUL.md", content: soulText },
  user: { source: "workspace:USER.md", content: userText },
  memory: [{ source: "memory/system/preferences.md", content: memoryText }],
  skills: [{
    name: "project-guide",
    source: "workspace:skills/project-guide/SKILL.md",
    enabled: true, // host has applied disabled-skill and availability policy
    content: skillMarkdown, // served only by the on-demand skill tool
  }],
  skillSummary: "- **weather** — Get current weather  `builtin:skills/weather/SKILL.md`",
}]);
```

When using `createContextExtension()` directly, the host installs/selects the
returned extension explicitly; `openGateway` manages that lifecycle when its provider
option is set. The extension copies and pre-renders snapshot values when constructed;
later mutations to caller objects do not change prompt content. Recreate/reinstall it
when host-owned snapshots or skill files change. A snapshot with no matching
conversation ID contributes no identity, document, memory, or skill content. There is no fallback to another
conversation, a parent/fork, or a default workspace. In the gateway, the host opts in
with `contextSnapshotProvider(sessionKey, conversationId, context)`, returning the
snapshot fields other than `conversationId` (or `undefined`). The runtime attaches
the mapped ID itself and reconstructs snapshots through the persisted session map.
Durable conversation IDs are only unique within one storage/Harness; independent
Harnesses can both have root ID `1`. `openGateway` creates a fresh extension and
dedicated registry per storage and never shares either across stores. Use
relative/opaque provenance labels rather than disclosing unnecessary absolute host
paths.

## Restart and fork lifecycle

The Durable agent document persists the selected extension name, not this
extension's captured snapshots. Before reopening/resuming a storage or accepting
new work, the host must enumerate that store's conversation IDs, reconstruct
same-store snapshots, create a fresh dedicated registry, install a fresh
`createContextExtension(snapshots)` in it, and pass that registry to `Harness.open()`.
`openGateway` performs this reconstruction by enumerating its persisted session map
and calling the provider before `harness.resume()`. It also binds a new conversation's
snapshot and installs the replacement extension before returning that conversation,
so the caller cannot submit first. The provider is called once per mapped session on
open and once for each new session; host changes to existing snapshots take effect
when the gateway is reopened, or after an explicit
`gateway.refreshContext(sessionKey, context)` for that session. Refresh re-runs the
provider, replaces the captured summary and skill table on the next turn, adds no
tool authority, and is rejected for a live run; a provider failure leaves the working
snapshot in place. The callback receives the mapped session key and
Durable ID established by the gateway. When context is opted out on reopen, the
runtime clears extension selection before resume; native section replay removes old
context from the effective prompt, but stored transcript history is not erased. Before
resume, the gateway finds live prepared dispatches (`pi.generation` request/poll or
`pi.compaction` summarize) whose pinned cutoff still contains a nonempty Nanobot
section. Generation request/poll replay pinned provider state; compaction summarize
may repeat an unrecorded request, though its body omits system sections. Neither is
treated as safe solely because a provider snapshot appears unchanged. After the
prepared-model authority scan accepts them, the gateway automatically cancels exactly
those dispatches through native `abortTask`, restores availability, and records one
bounded, deduplicated interruption notice for the originating mapped chat. It does
not replay, resubmit, retry a provider or tool, call a model, nudge continuation, or
rewrite a checkpoint; the owner asks to continue. A `pi.compaction` `retry` is not a
prepared replay (its previous attempt's error is stored and the attempt it schedules
was never dispatched), so it resumes natively. Abort-marked and terminal tasks are
skipped, so ordinary cancellations and already fenced jobs acquire no notice.
Explicit stopped-store recovery remains for cases automatic recovery cannot complete:
list the blocked tasks, then cancel selected task IDs with their state fingerprint.
Cancellation uses native `abortTask`, writes no checkpoint or transcript change, and
is completed by the next gateway open's abort protocol. An abort-marked generation
poll still passes the model guard because its abort can call `cancelDeferred`; a
revoked poll model remains fail-closed without a remote cancel and without gaining an
allowlist entry. See [prepared context recovery](./CONTEXT_RECOVERY.md).
Stores
with more than 256 mapped sessions fail closed when context is enabled rather than
silently leaving some sessions without their opted-in snapshot. A missing snapshot
intentionally renders no context for that conversation; native Durable section replay
then removes those keys from the effective current prompt. Reinstalling a changed
same-name extension updates current sections on the next request, while unchanged
snapshots require no section patch.

Forks inherit the parent's transcript, including historical `pi.system` context
entries, through the fork point. A fork has a new `conversationId`, so it receives
no captured context unless the host supplies a snapshot for that ID. Before its
first request it can still have the inherited effective prompt; when it first
renders without a snapshot, Durable clears those keys from the *current prompt*.
This is not transcript erasure: old system entries remain in stored history (and
may remain visible through a fork's inherited history). The host owns snapshot
mapping and any decision to copy context to a fork; clearing a section must not be
treated as securely deleting prior context or secrets.

Fixed Durable section keys/order are `nanobot_identity`, `nanobot_instructions`,
`nanobot_memory`, and `nanobot_skills`. Native sections keep unchanged content
stable for prompt-cache reuse; no timestamps or session data are added. There is
no tool section: the provider receives the exact model-facing tool list in the
native `tools` schema array on every turn, so repeating it in a prompt section
only duplicated authority. `nanobot_tools` is nonetheless still recognized by
prepared-context recovery, because historical transcripts may persist it; it is
never rendered. No legacy Python tool names are copied into the prompt.

## Bounds

This extension applies no context size budget. Everything the host selects is
composed in full: identity, `AGENTS.md`/`SOUL.md`/`USER.md`, every memory
document, and the whole skill summary. There is no per-section,
per-conversation or total character cap, no memory source count cap, and no
description cap, so no text can be silently shortened, omitted or rejected by a
size policy. This matches the Python reference, which loads those documents
completely.

What remains bounded are identifiers, never the content they identify: a
provenance label, a skill name, a memory locator segment or path length, and the
memory scan depth. A label is clipped with an ellipsis; a memory entry refused
by the locator shape is counted in the manifest's visible `refused` line, and a
refused skill directory name in the visible `skipped` list. Security refusals
(symlinked entries) are the documented exception: they are skipped and named in
[`MEMORY_CONTEXT.md`](./MEMORY_CONTEXT.md) and [`SKILLS_CONTEXT.md`](./SKILLS_CONTEXT.md).

The exported `CONTEXT_LIMITS` documents only what remains: 256 conversation
snapshots (a fan-out bound on the snapshot table, not a content budget), 256
code points per provenance label, and 128 code units per skill name. Labels and
names are metadata and locators; clipping one never removes the content it
identifies. The snapshot-count cap limits fan-out; aggregate retained strings
across all snapshots can be large.

The real limits that still apply are the model's own context window and Durable's
compaction, plus the operator's choice of what to include. Nothing in this
module re-imposes a content budget on top of them.

An optional host-rendered `skillSummary` is the entire skills section
(`## Available skills`): names, descriptions and locators. Skill bodies are
never rendered, whatever `always`, selection or enabled state says; they are
served on demand by the gateway's read-only `skill` tool. `skills` snapshots are
the tool's table only.

An enabled skill's body is never placed in a prompt by this extension: `always`
frontmatter, a config selection or `enabled: true` only decide whether the
gateway's separate read-only `skill` tool may return that body on demand. The
host applies Nanobot's disabled-skill configuration and requirement checks with
the loader in [`SKILLS_CONTEXT.md`](./SKILLS_CONTEXT.md); this extension
reads only the supplied summary and tool table. Skill frontmatter is stripped
when the tool returns a body; YAML is not parsed here.

## Python semantic reference and deliberate gaps

This is a context-composition slice, **not P3/P4 completion or full Python parity**.
The source-backed mapping is:

- Python `ContextBuilder` combines the rendered identity template, workspace
  `AGENTS.md`/`SOUL.md`/`USER.md`, memory, always-skill bodies, skill summaries,
  archived summaries, runtime annotations, and a tool contract. This extension
  accepts explicit bootstrap/memory/skill snapshots, including an already
  rendered identity document supplied by the host. It renders no identity
  template of its own: runtime, workspace and channel values are not consumed
  here, so there is no Jinja engine and no platform/environment discovery. It
  applies no size limit: accepted identity content is composed in full. It also
  has no tool contract section, because the model-facing tool declarations are
  already the provider's native `tools` schema. It deliberately omits Python
  identity's platform-policy template, memory/history/skill file claims,
  untrusted-web snippet, and tool-use contract: those capabilities are not
  established by this package's gateway. This slice also does not implement
  runtime/user-message metadata or archived summaries.
- `SkillsLoader` gives workspace skills precedence over built-ins, filters
  configured-disabled and requirement-unavailable entries, supports top-level or
  Nanobot/OpenClaw `always`, strips frontmatter from loaded bodies, and builds a
  progressive description/path summary. This extension does no discovery of its
  own: the host supplies the summary and an on-demand body table, and the
  extension renders neither `always` bodies nor any other skill body. The opt-in
  [`SKILLS_CONTEXT.md`](./SKILLS_CONTEXT.md) loader performs the
  explicit-root discovery, requirement checks and summary that the host passes
  in; no ambient roots are scanned and no paths are loaded here. Duplicate skill
  names in one supplied snapshot no longer need to be rejected because nothing is
  rendered; the on-demand tool keeps the first occurrence.
- `MemoryStore.get_memory_context()` loads system memory and non-template legacy
  `MEMORY.md` material with paragraph deduplication; `get_memory_tree_context()`
  indexes topic files. This extension only inserts memory snapshots explicitly
  supplied by the host; the opt-in workspace host can append the full tree
  from [`MEMORY_CONTEXT.md`](./MEMORY_CONTEXT.md). The extension itself does not
  discover/deduplicate topics, rank or retrieve them, build a memory tree, access
  `history.jsonl`, filter archived context by session/Dream cursor, or implement
  memory writes, archive/usage deltas, or Dream.
- Python's manifest retrieval mode, recent history injection, and subagent-specific
  prompt construction are also not ported. Durable compaction is not memory archive
  or Dream and is not changed here.

The pinned Pi `DefaultResourceLoader` / `loadSkills*` helpers discover and read
ambient resource paths, which this trust boundary forbids. The public
`formatSkillsForPrompt()` helper advertises a skill file path and a file-reading
tool, but this extension neither loads files nor assumes such a tool exists; it is
therefore not a compatible renderer for these snapshots. This slice instead uses
Durable's public `defineExtension()` and `section()` composition APIs, with no new
dependency. The Pi coding-agent prompt-template parser is unrelated to Nanobot's
identity/template conversion and is not used.

For provenance, semantic references are `nanobot/agent/context.py`,
`nanobot/agent/skills.py`, `nanobot/agent/memory.py`,
`nanobot/templates/agent/{identity,platform_policy,skills_section,tool_contract}.md`,
`nanobot/templates/{AGENTS,SOUL,USER}.md`, and
`nanobot/templates/memory/MEMORY.md`. The conversion decision is deliberate:

- the host supplies identity values and chooses trustworthy sources; the identity
  helper renders a deliberately reduced subset in full and reads no ambient state;
- this extension only composes supplied strings and never decides whether a file
  or skill is trusted;
- host-mapped snapshots in a dedicated per-Harness registry replace automatic
  ambient reads for this slice;
- search/ranking, archived history, memory-tree discovery, and Dream are explicitly
  deferred rather than implied by context inclusion.

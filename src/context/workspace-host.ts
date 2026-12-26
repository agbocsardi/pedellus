import type { PortConfig } from "../types/config.js";
import { tmpdir } from "node:os";

import { defaultShellEnvironment } from "../shared/execution/policy.js";
import { loadSkillsContext, type SkillsContextRequest } from "./skills.js";
import { loadMemoryContext } from "./memory.js";
import {
  createWorkspaceContextSnapshotProvider,
  loadWorkspaceContextSnapshot,
  type GatewayContextSnapshotProvider,
  type WorkspaceContextRequest,
  type WorkspaceContextSnapshot,
} from "./workspace.js";

/** The gateway options this host contributes; `openGateway` accepts them structurally. */
export interface WorkspaceContextGatewayOptions {
  readonly contextSnapshotProvider?: GatewayContextSnapshotProvider;
}

export type WorkspaceContextHostConfig = Pick<PortConfig, "workspace" | "workspaceContext">;

const PROACTIVE_MEMORY_NOTICE = Object.freeze({
  source: "memory:proactive",
  content: "Memory under memory/system/ and configured memory files above are always loaded. "
    + "Other workspace topic notes under memory/ and past conversations are outside this prompt. "
    + "Advisory recall hints may appear beside user messages; inspect sources with your available "
    + "memory or file tools before relying on a hint.",
});

/**
 * Gateway options for the local CLI/gateway host.
 *
 * `workspaceContext` is absent by default and yields `{}`, so the gateway
 * installs no context extension. When present, every session key receives the
 * same fixed selection: the explicit `workspace` root for the fixed bootstrap
 * files, explicitly named memory files and all Markdown beneath `memory/system/`.
 * Only an explicit `workspaceContext.skills` section adds Markdown skill discovery, from
 * `<workspace>/skills` and, when configured, an explicit builtin skills root.
 * Manifest mode adds the `# Memory Tree` after those files, while proactive mode
 * appends a static recall notice. Other topic bodies stay on disk.
 * No identity, ambient configuration, default memory file,
 * package skill path, or home directory is added. The selection is copied once
 * and the loaders are still called for each conversation, so snapshots remain
 * detached and conversation-scoped.
 *
 * A loader error rejects conversation setup; no partial snapshot is installed.
 * Memory manifests are composed in full (identifier and scan bounds are counted
 * visibly in the manifest, never applied to content).
 *
 * Skills are discovery and prompt inclusion only: this host never runs a skill
 * as code. A selected skill body reaches the model, and the configured
 * `read`/`bash` tools decide what can actually be done.
 */
export function workspaceContextGatewayOptions(
  config: WorkspaceContextHostConfig,
): WorkspaceContextGatewayOptions {
  if (config.workspaceContext === undefined) return {};
  const workspace: WorkspaceContextRequest = Object.freeze({
    workspaceRoot: config.workspace,
    memoryFiles: Object.freeze([...config.workspaceContext.memoryFiles]),
  });
  const memoryMode = config.workspaceContext.memory ?? "off";
  const skills = config.workspaceContext.skills;
  if (skills === undefined && memoryMode === "off") {
    return {
      contextSnapshotProvider: createWorkspaceContextSnapshotProvider(() => workspace),
    };
  }
  const skillsRequest: SkillsContextRequest | undefined = skills === undefined
    ? undefined
    : Object.freeze({
        workspaceRoot: config.workspace,
        ...(skills.builtinSkillsRoot === undefined ? {} : { builtinSkillsRoot: skills.builtinSkillsRoot }),
        disabledSkills: Object.freeze([...skills.disabledSkills]),
        // Gates see exactly the non-secret variables the guarded shell exports (PATH, HOME,
        // TMPDIR, LANG, TERM, PYTHONUNBUFFERED); no other host variable, so a `requires.env`
        // entry for a secret or host-only name stays unmet. TMPDIR here is the host temp root
        // standing in for the per-conversation private directory.
        environment: Object.freeze(defaultShellEnvironment(config.workspace, tmpdir(), process.env)),
      });
  return {
    contextSnapshotProvider: async () => {
      const snapshot = await loadWorkspaceContextSnapshot(workspace);
      const [discovered, memory] = await Promise.all([
        skillsRequest === undefined ? undefined : loadSkillsContext(skillsRequest),
        memoryMode === "manifest"
          ? loadMemoryContext({
              workspaceRoot: config.workspace,
              loadedFiles: injectedMemoryFiles(snapshot),
            })
          : undefined,
      ]);
      const document = memoryMode === "proactive" ? PROACTIVE_MEMORY_NOTICE : memory?.document;
      return {
        ...snapshot,
        ...(document === undefined ? {} : { memory: Object.freeze([...(snapshot.memory ?? []), document]) }),
        // The summary is what makes progressive loading work: the model learns that
        // unselected workspace and builtin skills exist, then loads a body on demand.
        ...(discovered === undefined || discovered.summary.length === 0
          ? {}
          : { skillSummary: discovered.summary }),
        ...(discovered === undefined ? {} : { skills: discovered.skills }),
      };
    },
  };
}

/**
 * Include explicit and discovered files actually injected, never omitted empty files.
 */
function injectedMemoryFiles(snapshot: WorkspaceContextSnapshot): readonly string[] {
  return Object.freeze((snapshot.memory ?? []).map((document) => document.source.slice("workspace:".length)));
}

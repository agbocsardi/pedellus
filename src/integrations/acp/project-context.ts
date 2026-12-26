import { realpath } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import type { Context } from "@earendil-works/chord";
import { defineDoc, defineExtension, section, type ConversationId, type Extension } from "@earendil-works/pi-durable";
import { inside } from "../../shared/storage/store.js";

/**
 * Durable per-conversation ACP project context.
 *
 * Pedellus's permanent configured `workspace` remains its home (SOUL.md, USER.md, AGENTS.md,
 * memory/, skills/). An ACP client's `cwd` is stored here strictly as bounded project context —
 * never as a replacement workspace and never as an implicit filesystem or shell grant.
 */

export const ACP_PROJECT_CONTEXT_LIMITS = Object.freeze({
  maxCwdChars: 1_024,
  maxProjectNameChars: 120,
});

export type AcpProjectContextRecord = {
  cwd: string;
  projectName: string;
  authorizedRoot: boolean;
  /** Optional host-side external session identifier (e.g. `SESH_SESSION_ID`), strictly validated. */
  externalSessionId?: string;
  /** Optional host-side T3 Code thread identifier (`T3CODE_THREAD_ID`), strictly validated. */
  t3ThreadId?: string;
  updatedAtMs: number;
};

const EXTERNAL_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const T3_THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/;

/** Return a safe external session identifier (no path separators or traversal), or `undefined`. */
export function validExternalSessionId(value: unknown): string | undefined {
  return typeof value === "string" && EXTERNAL_SESSION_ID_PATTERN.test(value) ? value : undefined;
}

/** Return a safe T3 Code thread identifier, or `undefined`. */
export function validT3ThreadId(value: unknown): string | undefined {
  return typeof value === "string" && T3_THREAD_ID_PATTERN.test(value) ? value : undefined;
}

export const AcpSessionDoc = defineDoc<AcpProjectContextRecord>({
  kind: "nanobot.acp-session",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ cwd: "", projectName: "", authorizedRoot: false, updatedAtMs: 0 }),
  checkpointWhen: () => true,
});

export class AcpProjectPathError extends Error {
  override name = "AcpProjectPathError";
  constructor(message: string) {
    super(message);
  }
}

export interface ValidatedProjectCwd {
  readonly cwd: string;
  readonly projectName: string;
  readonly authorizedRoot: boolean;
}

function sanitizeLabel(value: string, maxChars: number): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

async function canonicalOrResolved(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return resolve(target);
  }
}

/**
 * Validate a client-supplied ACP `cwd`.
 *
 * - Must be an absolute path without control characters, within the length bound.
 * - When `allowedProjectRoots` is configured (even if empty), `cwd` MUST resolve inside one of
 *   those canonical roots or it is rejected.
 * - When `allowedProjectRoots` is omitted, `cwd` is recorded as informational project metadata only
 *   (`authorizedRoot: false`) and grants no filesystem or shell access.
 */
export async function validateProjectCwd(
  rawCwd: string,
  allowedProjectRoots?: readonly string[],
): Promise<ValidatedProjectCwd> {
  if (typeof rawCwd !== "string" || rawCwd.trim() === "" || rawCwd.length > ACP_PROJECT_CONTEXT_LIMITS.maxCwdChars) {
    throw new AcpProjectPathError("project cwd is invalid or too long");
  }
  if (/[\u0000-\u001f\u007f]/.test(rawCwd) || !isAbsolute(rawCwd)) {
    throw new AcpProjectPathError("project cwd must be an absolute path without control characters");
  }
  const canonicalCwd = await canonicalOrResolved(rawCwd);
  let authorizedRoot = false;
  if (allowedProjectRoots !== undefined) {
    const canonicalRoots = await Promise.all(allowedProjectRoots.map((root) => canonicalOrResolved(root)));
    authorizedRoot = canonicalRoots.some((root) => inside(canonicalCwd, root));
    if (!authorizedRoot) {
      throw new AcpProjectPathError("project cwd is outside acp.allowedProjectRoots");
    }
  }
  const name = sanitizeLabel(basename(canonicalCwd) || "project", ACP_PROJECT_CONTEXT_LIMITS.maxProjectNameChars);
  return {
    cwd: canonicalCwd,
    projectName: name || "project",
    authorizedRoot,
  };
}

/**
 * Extension that renders the active ACP session's project context as a bounded, non-authoritative
 * prompt section. Only ACP conversations with a recorded `AcpSessionDoc` receive this section.
 */
export function createAcpProjectContextExtension(
  isAcpChat: (conversationId: ConversationId) => boolean,
  readProject: (conversationId: ConversationId, context: Context) => Promise<AcpProjectContextRecord | undefined>,
): Extension {
  return defineExtension({
    name: "nanobot-acp-project-context",
    sections: [
      section("nanobot_acp_project", async (input, context) => {
        if (!isAcpChat(input.conversationId)) return undefined;
        const record = await readProject(input.conversationId, context);
        if (record === undefined || typeof record.cwd !== "string" || record.cwd.trim() === "") return undefined;
        const safeName = sanitizeLabel(
          record.projectName && record.projectName.trim() !== "" ? record.projectName : (basename(record.cwd) || "project"),
          ACP_PROJECT_CONTEXT_LIMITS.maxProjectNameChars,
        );
        const safeCwd = sanitizeLabel(record.cwd, ACP_PROJECT_CONTEXT_LIMITS.maxCwdChars);
        const lines = [
          "## ACP Project Context",
          "",
          `Active client project: ${safeName}`,
          `Project directory (client cwd, informational metadata): ${safeCwd}`,
          "Your permanent home workspace (SOUL.md, USER.md, AGENTS.md, memory/, skills/) is unchanged.",
          "This project directory does not automatically grant filesystem or shell access outside your configured tools.",
          "Coordinate implementation tasks via available orchestration or delegation tools when present.",
        ];
        return lines.join("\n");
      }, { tag: false }),
    ],
  });
}

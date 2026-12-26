import { homedir } from "node:os";
import { sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { resolveDirectBwrapPath } from "../shared/execution/direct-bwrap.js";
import { createHostExecutionEnv, type HostExecutionEnv } from "../shared/execution/host.js";

export interface ToolEnvironmentOptions {
  /** Canonical actual workspace root. File tools operate here, not on a managed copy. */
  readonly workspaceRoot: string;
  /** Additional canonical roots the filesystem guard accepts. */
  readonly allowedRoots?: readonly string[];
  /** Explicit host-wide opt-in; omission preserves workspace containment. */
  readonly restrictToWorkspace?: boolean;
  /** Managed state remains unavailable through file tools, even with host-wide roots. */
  readonly protectedRoots?: readonly string[];
  /** Config-level shell timeout; absent keeps the shared policy default. */
  readonly timeoutSeconds?: number;
  /** Shell backend. Absent or "host" keeps the guarded native shell; "bwrap" fails closed without Bubblewrap. */
  readonly sandbox?: "host" | "bwrap";
  /** Absolute trusted Bubblewrap executable used when `sandbox` is "bwrap". */
  readonly bwrapPath?: string;
  /** Disable `DEFAULT_SHELL_DENY_PATTERNS` when the tool-call safety classifier is enabled. */
  readonly disableDefaultShellDenyPatterns?: boolean;
}

export interface ToolEnvironments {
  /** One stable environment per conversation, so scratch/spill space stays conversation-local. */
  forConversation(conversationId: ConversationId, context: Context): Promise<HostExecutionEnv>;
  close(context: Context): Promise<void>;
}

/**
 * Build and own the guarded host environments. Environments are long-lived per conversation and
 * cleaned up once the Gateway closes; no tool call cleans up or replaces another call's environment.
 */
export function createToolEnvironments(options: ToolEnvironmentOptions): ToolEnvironments {
  const environments = new Map<ConversationId, Promise<HostExecutionEnv>>();
  const hostAccess = options.restrictToWorkspace === false;
  if (hostAccess && options.sandbox === "bwrap") throw new Error("Host-wide tools cannot use the workspace-only bwrap shell");
  const shellSandbox =
    options.sandbox === "bwrap"
      ? { bwrapPath: resolveDirectBwrapPath(options.bwrapPath) }
      : undefined;
  let closed = false;

  return {
    forConversation(conversationId, _context) {
      if (closed) return Promise.reject(new Error("Tool environments are closed"));
      let pending = environments.get(conversationId);
      if (pending === undefined) {
        pending = createHostExecutionEnv({
          workspaceRoot: options.workspaceRoot,
          allowedRoots: hostAccess ? [sep] : options.allowedRoots ?? [],
          ...(options.protectedRoots === undefined ? {} : { protectedRoots: options.protectedRoots }),
          shell: {
            restrictToWorkspace: !hostAccess,
            ...(hostAccess ? { environment: { HOME: homedir() } } : {}),
            ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }),
            ...(options.disableDefaultShellDenyPatterns === true ? { disableDefaultDenyPatterns: true } : {}),
          },
          ...(shellSandbox === undefined ? {} : { shellSandbox }),
        });
        environments.set(conversationId, pending);
        void pending.catch(() => {
          if (environments.get(conversationId) === pending) environments.delete(conversationId);
        });
      }
      return pending;
    },

    async close(context) {
      if (closed) return;
      closed = true;
      const pending = [...environments.values()];
      environments.clear();
      const settled = await Promise.allSettled(pending);
      await Promise.all(
        settled.flatMap((result) =>
          result.status === "fulfilled" ? [result.value.cleanup(context)] : [],
        ),
      );
    },
  };
}

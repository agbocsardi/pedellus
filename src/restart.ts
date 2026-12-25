/**
 * Full-process replacement for the gateway's `/restart` control.
 *
 * A restart must load new code and a re-read configuration, so closing and reopening the Harness
 * inside the same Node process is not a restart. POSIX `execve` through Node's experimental
 * `process.execve` (absent on Windows and IBM i) replaces this process image and keeps the
 * foreground stdio descriptors. That is the only mechanism used: no shell respawn, supervisor,
 * service manager or replacement loop. Everything else (open handles, timers, the store lock) is
 * discarded by the system, so the gateway must finish its own graceful teardown first.
 */

import type { Context } from "@earendil-works/chord";
import type { BackgroundActiveWork } from "./background-status.js";

export type RestartPlan = {
  /** This process's own Node executable. */
  readonly file: string;
  /** This process's own argv, unchanged: the same script, subcommand and `--config <path>`. */
  readonly args: readonly string[];
  /** This process's current environment. Nothing is re-read from disk or discovered. */
  readonly env: NodeJS.ProcessEnv;
};

/** Fixed diagnostic for a restart that could not replace the process; carries no path, argv or env. */
export const RESTART_FAILURE_DIAGNOSTIC =
  "pedellus: process restart failed; this gateway has stopped and must be started again " +
  "(diagnostic details suppressed)";

/** Whether this platform and Node runtime can replace the current process image. */
export function restartSupported(): boolean {
  return typeof process.execve === "function";
}

/** Default polling cadence while waiting for live work to finish before restarting. */
export const DEFAULT_RESTART_POLL_MS = 500;
/** Default upper bound on a deferred restart before it expires without restarting. */
export const DEFAULT_RESTART_DEFER_TIMEOUT_MS = 10 * 60_000;

/**
 * Fixed refusal when a host explicitly refuses a restart while live work is active.
 * Kept for backwards-compatible hosts; the gateway coordinator now defers instead of refusing.
 */
export const RESTART_BUSY_MESSAGE =
  "Gateway restart refused: live work would be interrupted, so nothing was restarted and the gateway " +
  "keeps serving. Wait for that work to finish (it is counted in /status), or cancel it through its " +
  "existing controls where available, then retry /restart.";

/** Fixed confirmation when a pending deferred restart is cancelled by the owner. */
export const RESTART_CANCELLED_MESSAGE = "Pending restart cancelled. Gateway continues running.";
/** Fixed notice when `/restart cancel` is called with no deferred restart pending. */
export const RESTART_NOTHING_TO_CANCEL = "No restart is pending.";
/** Fixed notice when `/restart` is called again while a deferred restart is already waiting. */
export const RESTART_ALREADY_SCHEDULED_MESSAGE =
  "A restart is already scheduled and waiting for active work to finish. Send /restart cancel to cancel.";

function pluralActiveTasks(count: number): string {
  return `${count} ${count === 1 ? "active task" : "active tasks"}`;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1_000));
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  return `${seconds}s`;
}

/** Single clear notice when `/restart` is deferred until live work finishes. */
export function renderRestartDeferredMessage(activeTasks: number): string {
  return `Restart scheduled: waiting for ${pluralActiveTasks(activeTasks)} to finish before restarting. ` +
    "Send /restart cancel to cancel.";
}

/** Single clear notice when a deferred restart expires without restarting. */
export function renderRestartExpiredMessage(activeTasks: number, timeoutMs: number): string {
  return `Scheduled restart expired: ${pluralActiveTasks(activeTasks)} still active after ` +
    `${formatDuration(timeoutMs)}, so nothing was restarted and the gateway keeps serving. Retry /restart when ready.`;
}

/** A known no-effect host refusal: live work is active, so no teardown started. */
export class RestartBusyError extends Error {
  override name = "RestartBusyError";
  constructor() {
    super(RESTART_BUSY_MESSAGE);
  }
}

/** Another restart check or teardown is already in flight on this host coordinator. */
export class RestartInProgressError extends Error {
  override name = "RestartInProgressError";
  constructor() {
    super("gateway restart is already in progress");
  }
}

export type RestartRequestOutcome =
  | { readonly status: "restarting" }
  | {
      readonly status: "deferred";
      readonly activeTasks: number;
      readonly expiresAtMs: number;
      readonly alreadyPending?: boolean;
    };

export type RestartDeferredEnd =
  | { readonly reason: "cancelled" }
  | { readonly reason: "expired"; readonly activeTasks: number; readonly timeoutMs: number };

export type RestartCoordinatorState =
  | { readonly status: "idle" }
  | {
      readonly status: "deferred";
      readonly activeTasks: number;
      readonly requestedAtMs: number;
      readonly expiresAtMs: number;
    }
  | { readonly status: "restarting" };

export interface RestartTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const DEFAULT_RESTART_TIMERS: RestartTimers = {
  set(callback, ms) {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface RestartCoordinator {
  /**
   * Ask for this gateway's process replacement.
   *
   * - When no live work is active, flushes `acknowledge`, tears down, and returns `{ status: "restarting" }`.
   * - When live work is active, schedules a bounded deferred restart that polls until live work reaches
   *   zero and then tears down automatically; returns `{ status: "deferred", activeTasks, expiresAtMs }`.
   * - Calling again while deferred returns `{ status: "deferred", ..., alreadyPending: true }` without
   *   arming a second timer or tearing down.
   * - Calling once teardown has started throws.
   */
  request(acknowledge?: (outcome: RestartRequestOutcome) => Promise<void>): Promise<RestartRequestOutcome>;
  /** Cancel a pending deferred restart. Returns `true` if one was pending and cancelled. */
  cancel(): boolean;
  /** Subscribe to deferred-restart end events (`cancelled` or `expired`). */
  onDeferredEnd(listener: (end: RestartDeferredEnd) => void): () => void;
  /** Current observable state of the coordinator. */
  state(): RestartCoordinatorState;
  /** True once a restart teardown was actually triggered: the host replaces the process after teardown returns. */
  accepted(): boolean;
  /** Stop any pending deferred-restart timer on gateway shutdown without emitting end notices. */
  dispose(): void;
}

/**
 * The one host-side gate behind every owner `/restart` surface (the local CLI, Telegram, Discord and App).
 *
 * When live work is active, the request is deferred rather than bounced: a single bounded monitor
 * checks active work until it drains to zero, then triggers graceful teardown once. If the bounded
 * wait expires or the owner cancels, nothing is restarted and subscribers are notified once.
 */
export function createRestartCoordinator(options: {
  readonly activeWork: (context: Context) => Promise<BackgroundActiveWork>;
  /** Host owner context for the read-only inspection. */
  readonly context: Context;
  /** Stop this gateway's own surfaces; only called once teardown actually starts. */
  readonly teardown: () => void;
  /** Polling interval while deferred; default 500 ms. */
  readonly pollIntervalMs?: number;
  /** Maximum wait before a deferred restart expires; default 10 minutes. */
  readonly deferTimeoutMs?: number;
  readonly now?: () => number;
  readonly timers?: RestartTimers;
}): RestartCoordinator {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_RESTART_POLL_MS;
  const deferTimeoutMs = options.deferTimeoutMs ?? DEFAULT_RESTART_DEFER_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const timers = options.timers ?? DEFAULT_RESTART_TIMERS;

  let phase: "idle" | "deferred" | "restarting" = "idle";
  let checking = false;
  let disposed = false;
  let deferredInfo: { activeTasks: number; requestedAtMs: number; expiresAtMs: number } | undefined;
  let pollHandle: unknown;
  let polling = false;
  const listeners = new Set<(end: RestartDeferredEnd) => void>();

  const clearPoll = (): void => {
    if (pollHandle !== undefined) {
      timers.clear(pollHandle);
      pollHandle = undefined;
    }
  };

  const notifyEnd = (end: RestartDeferredEnd): void => {
    for (const listener of [...listeners]) {
      try {
        listener(end);
      } catch {
        // One subscriber failing must not prevent other surfaces from clearing their pending state.
      }
    }
  };

  const schedulePoll = (): void => {
    if (disposed || phase !== "deferred" || deferredInfo === undefined) return;
    clearPoll();
    const remaining = Math.max(0, deferredInfo.expiresAtMs - now());
    const delayMs = Math.min(pollIntervalMs, remaining);
    pollHandle = timers.set(() => {
      pollHandle = undefined;
      void pollOnce();
    }, delayMs);
  };

  const pollOnce = async (): Promise<void> => {
    if (disposed || phase !== "deferred" || deferredInfo === undefined || polling) return;
    polling = true;
    try {
      // Expiry wins at and after the deadline, even if work finished at or after expiry.
      if (now() >= deferredInfo.expiresAtMs) {
        clearPoll();
        const activeTasks = deferredInfo.activeTasks;
        deferredInfo = undefined;
        phase = "idle";
        notifyEnd({ reason: "expired", activeTasks, timeoutMs: deferTimeoutMs });
        return;
      }
      let interrupting: number;
      try {
        interrupting = (await options.activeWork(options.context)).interrupting;
      } catch {
        if (disposed || options.context.abortSignal?.aborted) {
          clearPoll();
          return;
        }
        interrupting = deferredInfo.activeTasks;
      }
      if (disposed || phase !== "deferred" || deferredInfo === undefined) return;
      if (now() >= deferredInfo.expiresAtMs) {
        clearPoll();
        const activeTasks = interrupting > 0 ? interrupting : deferredInfo.activeTasks;
        deferredInfo = undefined;
        phase = "idle";
        notifyEnd({ reason: "expired", activeTasks, timeoutMs: deferTimeoutMs });
        return;
      }
      if (interrupting === 0) {
        clearPoll();
        deferredInfo = undefined;
        phase = "restarting";
        options.teardown();
        return;
      }
      deferredInfo = { ...deferredInfo, activeTasks: interrupting };
      schedulePoll();
    } finally {
      polling = false;
    }
  };

  return {
    accepted: () => phase === "restarting",
    state(): RestartCoordinatorState {
      if (phase === "restarting") return { status: "restarting" };
      if (phase === "deferred" && deferredInfo !== undefined) {
        return { status: "deferred", ...deferredInfo };
      }
      return { status: "idle" };
    },
    onDeferredEnd(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    cancel() {
      if (phase !== "deferred") return false;
      clearPoll();
      deferredInfo = undefined;
      phase = "idle";
      notifyEnd({ reason: "cancelled" });
      return true;
    },
    dispose() {
      disposed = true;
      clearPoll();
      listeners.clear();
    },
    async request(acknowledge) {
      if (phase === "restarting" || checking) throw new RestartInProgressError();
      if (phase === "deferred" && deferredInfo !== undefined) {
        const outcome: RestartRequestOutcome = {
          status: "deferred",
          activeTasks: deferredInfo.activeTasks,
          expiresAtMs: deferredInfo.expiresAtMs,
          alreadyPending: true,
        };
        await acknowledge?.(outcome);
        return outcome;
      }
      checking = true;
      let interrupting: number;
      try {
        interrupting = (await options.activeWork(options.context)).interrupting;
        if (interrupting === 0) {
          phase = "restarting";
        } else {
          const requestedAtMs = now();
          deferredInfo = {
            activeTasks: interrupting,
            requestedAtMs,
            expiresAtMs: requestedAtMs + deferTimeoutMs,
          };
          phase = "deferred";
        }
      } finally {
        checking = false;
      }
      if (phase === "restarting") {
        const outcome: RestartRequestOutcome = { status: "restarting" };
        try { await acknowledge?.(outcome); }
        finally { options.teardown(); }
        return outcome;
      }
      const outcome: RestartRequestOutcome = {
        status: "deferred",
        activeTasks: deferredInfo!.activeTasks,
        expiresAtMs: deferredInfo!.expiresAtMs,
      };
      try {
        await acknowledge?.(outcome);
      } finally {
        schedulePoll();
      }
      return outcome;
    },
  };
}

/**
 * The plan for this exact process: the same executable, the same argv and the current environment.
 * No program, argument or credential source comes from configuration, a model or a chat message.
 */
export function restartPlan(): RestartPlan {
  return {
    file: process.execPath,
    args: [...process.argv],
    env: { ...process.env },
  };
}

/**
 * Replace this process with the same program and configuration. A successful call never returns;
 * a platform refusal or a rejected plan throws so the caller reports a stopped state instead of
 * pretending the restart happened.
 */
export function replaceProcess(plan: RestartPlan): never {
  const execve = process.execve;
  if (execve === undefined) throw new Error("process.execve is unavailable on this platform");
  return execve(plan.file, plan.args, plan.env);
}

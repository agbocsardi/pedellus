/**
 * Host router for opt-in cron delivery routes (see docs/CRON.md, "Delivery routes").
 *
 * A routed job's result is admitted to its origin's outbox as `routing`, which no channel sends.
 * This router makes the one durable decision for it: back to `pending` in the origin (reachable, or
 * the route can no longer be used), or `rerouted` in the origin plus one `pending` copy in the
 * route's configured target chat, both in a single commit. Every channel then drains its own
 * records with its own authorization and external-send protocol, so nothing here sends a message.
 *
 * The probe is a configured local command run without a shell, bounded by its timeout and killed
 * with its process group. Only exit 0 means reachable; a timeout, a non-zero exit or a probe that
 * could not run all mean "use the target", because a false offline is the acceptable error. A crash
 * before the decision commit re-probes on the next scan; a crash after it cannot decide again,
 * because the decision is conditioned on the record still being `routing`.
 */
import { spawn } from "node:child_process";
import type { Context } from "@earendil-works/chord";
import type { Conversation, ConversationId, Harness } from "@earendil-works/pi-durable";
import {
  CronDeliveriesDoc,
  CronDeliveryFaultsDoc,
  admitCronDelivery,
  recordCronDeliveryFault,
  type CronDeliveryRecord,
  type CronDeliveryRouteReason,
} from "../automation/cron-delivery.js";
import type { CronRouteConfig, CronRouteProbeConfig } from "../config.js";
import type { HistoryChatSession } from "../history/scope.js";
import { journalEvent } from "../observability.js";

export type CronRouteProbeResult = "reachable" | "unreachable" | "timeout" | "probe failed";
export type CronRouteProbe = (probe: CronRouteProbeConfig, signal: AbortSignal) => Promise<CronRouteProbeResult>;

const ROUTER_INTERVAL_MS = 2_000;

/**
 * Run one configured probe: no shell, no stdio, a minimal environment, and a hard deadline that
 * kills the whole process group. Never rejects.
 */
export const runCronRouteProbe: CronRouteProbe = (probe, signal) => new Promise((resolve) => {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const killGroup = () => {
    const pid = child?.pid;
    if (pid === undefined) return;
    try { process.kill(-pid, "SIGKILL"); } catch { try { child?.kill("SIGKILL"); } catch { /* already gone */ } }
  };
  const settle = (result: CronRouteProbeResult) => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    resolve(result);
  };
  const onAbort = () => {
    killGroup();
    settle("probe failed");
  };
  if (signal.aborted) return settle("probe failed");
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    child = spawn(probe.command[0]!, probe.command.slice(1), {
      stdio: "ignore",
      detached: true,
      shell: false,
      windowsHide: true,
      // Gateway credentials live in its environment; a probe needs only to find its executable.
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    });
  } catch {
    return settle("probe failed");
  }
  timer = setTimeout(() => {
    killGroup();
    settle("timeout");
  }, probe.timeoutMs);
  child.once("error", () => settle("probe failed"));
  child.once("exit", (code) => settle(code === 0 ? "reachable" : code === null ? "probe failed" : "unreachable"));
});

export interface CronRouterOptions {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly now: () => number;
  readonly routes: Readonly<Record<string, CronRouteConfig>>;
  /** Session prefixes of the channels enabled in this configuration. */
  readonly deliveryPrefixes: readonly string[];
  readonly sessions: (context: Context) => Promise<readonly HistoryChatSession[]>;
  readonly chatConversationIdFor: (sessionKey: string, context: Context) => Promise<ConversationId>;
  readonly context: Context;
  readonly probe?: CronRouteProbe;
  readonly intervalMs?: number;
}

export interface CronRouter {
  /** One pass over every mapped chat's `routing` records; single-flight, never rejects. */
  scan(): Promise<void>;
  /** Stop scanning, kill an in-flight probe and wait for the running pass. */
  close(): Promise<void>;
}

type Decision =
  | { readonly to: "origin"; readonly reason: CronDeliveryRouteReason; readonly fault?: string }
  | { readonly to: "target"; readonly reason: CronDeliveryRouteReason; readonly sessionKey: string; readonly conversationId: ConversationId };

const OCCURRENCE = /^cron:([^:]+):(-?\d+)$/;

/** Host check of a requested route, for the foundation's `validateRoute`. Fixed text only. */
export function cronRouteRefusal(
  routes: Readonly<Record<string, CronRouteConfig>> | undefined,
  route: { readonly name: string; readonly mode: "probe" | "direct" },
  originSessionKey: string,
): string | undefined {
  const config = routes !== undefined && Object.hasOwn(routes, route.name) ? routes[route.name] : undefined;
  if (config === undefined) return "route does not name a configured delivery route";
  if (!config.origins.includes(originSessionKey)) return "this chat may not use that delivery route";
  if (route.mode === "probe" && config.probe === undefined) {
    return "that delivery route has no reachability probe; use route mode 'direct'";
  }
  return undefined;
}

export function startCronRouter(options: CronRouterOptions): CronRouter {
  const probe = options.probe ?? runCronRouteProbe;
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  let closed = false;

  const decide = async (
    session: HistoryChatSession, record: CronDeliveryRecord, probes: Map<string, CronRouteProbeResult>,
  ): Promise<Decision> => {
    const route = record.route;
    const config = route !== undefined && typeof route.name === "string" && Object.hasOwn(options.routes, route.name)
      ? options.routes[route.name] : undefined;
    if (route === undefined || config === undefined) {
      return { to: "origin", reason: "route unavailable", fault: "delivery route is no longer configured; delivered to origin" };
    }
    if (record.sessionKey !== session.sessionKey || !config.origins.includes(session.sessionKey)) {
      return { to: "origin", reason: "route unavailable", fault: "delivery route no longer allows this origin; delivered to origin" };
    }
    if (!options.deliveryPrefixes.some((prefix) => config.target.startsWith(prefix))) {
      return { to: "origin", reason: "route unavailable", fault: "delivery route target channel is not enabled; delivered to origin" };
    }
    let targetId: ConversationId;
    try {
      targetId = await options.chatConversationIdFor(config.target, options.context);
    } catch {
      return { to: "origin", reason: "route unavailable", fault: "delivery route target is not a mapped chat; delivered to origin" };
    }
    if (targetId === session.conversationId) {
      return { to: "origin", reason: "route unavailable", fault: "delivery route target is its origin; delivered to origin" };
    }
    const target = { to: "target" as const, sessionKey: config.target, conversationId: targetId };
    if (route.mode === "direct") return { ...target, reason: "direct" };
    let result = probes.get(route.name);
    if (result === undefined) {
      result = config.probe === undefined ? "probe failed" : await probe(config.probe, controller.signal);
      probes.set(route.name, result);
    }
    return result === "reachable" ? { to: "origin", reason: "reachable" } : { ...target, reason: result };
  };

  const commit = async (session: HistoryChatSession, id: string, decision: Decision): Promise<void> => {
    const now = options.now();
    let outcome: { to: "origin" | "target"; reason: CronDeliveryRouteReason } | undefined;
    await options.root.commit(async (tx) => {
      const doc = await tx.doc(CronDeliveriesDoc, session.conversationId);
      if (!Array.isArray(doc.deliveries)) return;
      const entry = doc.deliveries.find((candidate) =>
        candidate !== null && typeof candidate === "object" && candidate.id === id);
      // Rechecked in the commit: an earlier pass (or process) may already have decided it.
      if (entry === undefined || entry.status !== "routing") return;
      let fault = decision.to === "origin" ? decision.fault : undefined;
      if (decision.to === "target") {
        const admission = admitCronDelivery(await tx.doc(CronDeliveriesDoc, decision.conversationId), {
          id: entry.id,
          sessionKey: decision.sessionKey,
          text: entry.text,
          createdAtMs: now,
          status: "pending",
          nextChunkIndex: 0,
          reroutedFrom: session.sessionKey,
        });
        // `duplicate` is this same occurrence already admitted there, so it is never sent twice.
        if (admission === "admitted" || admission === "duplicate") {
          entry.status = "rerouted";
          entry.settledAt = now;
          entry.routed = { to: "target", reason: decision.reason, decidedAt: now, sessionKey: decision.sessionKey };
          outcome = { to: "target", reason: decision.reason };
          return;
        }
        fault = admission === "full"
          ? "delivery route target outbox is full; delivered to origin"
          : "delivery route target outbox is malformed; delivered to origin";
      }
      entry.status = "pending";
      const reason: CronDeliveryRouteReason = fault === undefined ? decision.reason : "route unavailable";
      entry.routed = { to: "origin", reason, decidedAt: now };
      outcome = { to: "origin", reason };
      if (fault !== undefined) {
        const match = OCCURRENCE.exec(entry.id);
        recordCronDeliveryFault(await tx.doc(CronDeliveryFaultsDoc, session.conversationId), {
          jobId: match?.[1] ?? null,
          scheduledAtMs: match === null ? null : Number(match[2]),
          recordedAtMs: now,
          message: fault,
        });
      }
    }, options.context);
    if (outcome !== undefined) {
      journalEvent("gateway.cron.route", { "delivery.id": id, outcome: outcome.to, reason: outcome.reason });
    }
  };

  const scanOnce = async (): Promise<void> => {
    // One probe per route per pass, however many results are waiting on it.
    const probes = new Map<string, CronRouteProbeResult>();
    for (const session of await options.sessions(options.context)) {
      if (closed) return;
      const doc = await options.harness.snapshot(CronDeliveriesDoc, session.conversationId, options.context);
      const records: unknown = doc?.deliveries;
      if (!Array.isArray(records)) continue;
      for (const value of records as readonly CronDeliveryRecord[]) {
        if (closed) return;
        if (value === null || typeof value !== "object" || value.status !== "routing" || typeof value.id !== "string") continue;
        try {
          const decision = await decide(session, value, probes);
          // A probe killed by close() proves nothing about reachability: decide it next time.
          if (closed) return;
          await commit(session, value.id, decision);
        } catch (error) {
          // The record stays `routing`; the next pass decides it.
          if (!closed) journalEvent("gateway.cron.route.failed", { "delivery.id": value.id }, error);
        }
      }
    }
  };

  const scan = (): Promise<void> => {
    if (closed) return Promise.resolve();
    running ??= scanOnce().catch((error: unknown) => {
      if (!closed) journalEvent("gateway.cron.route.failed", {}, error);
    }).finally(() => { running = undefined; });
    return running;
  };

  const timer = setInterval(() => { void scan(); }, options.intervalMs ?? ROUTER_INTERVAL_MS);
  timer.unref?.();
  void scan();
  return {
    scan,
    async close() {
      closed = true;
      clearInterval(timer);
      controller.abort();
      await running;
    },
  };
}

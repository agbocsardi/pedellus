import { type ModelReference, modelKey } from "../types/config.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "@earendil-works/chord";
import type { Models } from "@earendil-works/pi-ai";
import { withAbortSignal } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { parseCodemodeSource, CODEMODE_OPTIONS_PREFIX } from "@earendil-works/pi-codemode/source";
import {
  CODEMODE_TOOL_NAME,
  CodemodeStoreDoc,
  createCodemodeExtension,
  type CodemodeNamespace,
} from "@earendil-works/pi-durable/codemode";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import {
  ToolTask,
  defineExtension,
  hook,
  type ConversationId,
  type Extension,
  type ToolExecutionApi,
  type ToolHookCall,
  type ToolRegistration,
  type Tx,
  wrapTool,
} from "@earendil-works/pi-durable";



export const CODEMODE_BUDGETS = Object.freeze({
  memoryLimitBytes: 128 * 1024 * 1024,
  timeoutMs: 60_000,
  maxOutputTokens: 4_000,
  maxWorkers: 2,
  maxQueued: 16,
});

/**
 * Pinned native internal tool names from `@earendil-works/pi-durable@1.4.0`.
 * They are never offered to the model or listed as script tools.
 */
export const CLASSIFIER_MODEL_TOOL_NAME = "pi.codemode.models.classify";
export const IMAGE_GENERATION_MODEL_TOOL_NAME = "pi.codemode.models.generateImages";

const IMAGE_GENERATION_UNAVAILABLE = "Image generation is not available from this deployment.";
const CLASSIFIER_AUTHORITY_NOTE =
  "Only the one classifier model configured by classifierModel is callable, and only from an authorized " +
  "mapped chat or a worker or background scheduled run whose durable capture still holds that model.";

/** The native `models.*` description with its image-generation helper removed. */
function classifierOnlyDescription(description: string): string {
  const lines = description
    .split("\n")
    .filter((line) => !line.includes("generateImages"))
    .map((line) => line.replace("classify/generateImages", "classify"));
  return `${lines.join("\n")}\n${CLASSIFIER_AUTHORITY_NOTE}\n${IMAGE_GENERATION_UNAVAILABLE}`;
}

function argumentRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Whether a native nested call names the one configured classifier model. A script can
 * forge any object; only an exact `{ provider, id }` pair passes, and the native resolver
 * then re-reads the catalog entry itself, so baseUrl/headers or other injected fields
 * never reach a request.
 */
function classifierAllowed(call: ToolHookCall, configured: string | undefined): boolean {
  const model = argumentRecord(argumentRecord(call.arguments)?.model);
  const provider = model?.provider;
  const id = model?.id;
  return configured !== undefined && typeof provider === "string" && typeof id === "string"
    && modelKey({ provider, modelId: id }) === configured;
}

/**
 * A read-only catalog view for one Code Mode execution: chat metadata unchanged, only
 * the one configured classifier, and no image models. Catalog discovery therefore cannot
 * list, select or describe model authority the configuration did not grant.
 */
function restrictedCatalog(models: Models, configured: string | undefined): Models {
  const granted = (model: unknown): boolean => {
    const entry = argumentRecord(model);
    return configured !== undefined && entry !== undefined
      && typeof entry.provider === "string" && typeof entry.id === "string"
      && modelKey({ provider: entry.provider, modelId: entry.id }) === configured;
  };
  const allow = <T>(type: unknown, values: readonly T[]): T[] =>
    type === "chat" ? [...values] : type === "classifier" ? values.filter(granted) : [];
  const against = <T>(method: string, ...args: unknown[]): T => {
    const fn = (models as unknown as Record<string, unknown>)[method];
    if (typeof fn !== "function") throw new Error(`Code Mode catalog method ${method} is unavailable`);
    return (fn as (...rest: unknown[]) => T).apply(models, args);
  };
  return new Proxy(models, {
    get(target, property) {
      switch (property) {
        case "getModelsOfType":
          return (type: unknown, provider?: string) =>
            allow(type, against<readonly unknown[]>("getModelsOfType", type, provider));
        case "getAvailableOfType":
          return async (type: unknown, provider?: string, options?: unknown) =>
            allow(type, await against<Promise<readonly unknown[]>>("getAvailableOfType", type, provider, options));
        case "getModelOfType":
          return (type: unknown, provider: string, id: string) => {
            const model = against<unknown>("getModelOfType", type, provider, id);
            if (type === "chat") return model;
            return type === "classifier" && granted(model) ? model : undefined;
          };
        default: {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      }
    },
  });
}

export interface CodeModeIntegrationOptions {
  /** Group deferred tools in the native code-mode declaration and search. */
  readonly namespaces?: readonly CodemodeNamespace[];
  /** Explicitly opt into Durable's non-LLM models.* capabilities. Default false. */
  readonly models?: boolean;
  /**
   * The one configured classifier model, already resolved against the same `Models`
   * catalog. Absent denies every classifier: no registered provider implies one, and
   * the native classifier nested tool is not registered at all.
   */
  readonly classifierModel?: ModelReference;
  /**
   * Host predicate for the outer `codemode` authority (and `tool_search`, which this bundle no
   * longer installs). When supplied, a dedicated hook extension is selected with the bundle and blocks them outside
   * authenticated mapped chats. Nested tool calls remain gated by each composed tool's
   * own hook and the conversation's actual callable set.
   */
  readonly isAuthorizedChat?: (conversationId: ConversationId) => boolean;
  /** Default and maximum script deadline; absent keeps `CODEMODE_BUDGETS.timeoutMs` (60 seconds). */
  readonly timeoutMs?: number;
}

/**
 * Empty one conversation's native Code Mode store (`store()`/`load()`) in the caller's commit. Hosts
 * call it with each episode boundary they place, so a script's scratch state lasts one episode and
 * cannot fill the store across episodes. The store document is rewindable, so a fork from before the
 * boundary still sees the values as they were.
 */
export async function clearCodeModeStore(tx: Tx, conversationId: ConversationId): Promise<void> {
  const store = await tx.doc(CodemodeStoreDoc, conversationId);
  if (Object.keys(store.values).length > 0) store.values = {};
}

/** The native tool names a host may need when it gates or delegates Code Mode authority. */
export { TOOL_SEARCH_TOOL_NAME, CODEMODE_TOOL_NAME };

/** Install these extensions explicitly; close the Harness before closing this host. */
export interface CodeModeIntegration {
  readonly extensions: readonly Extension[];
  /** Replace the MCP namespaces used by discovery, the section and new script starts. */
  updateNamespaces(namespaces: readonly CodemodeNamespace[]): void;
  /** Reject new executions and abort current Code Mode executions. */
  stopAdmission(): void;
  /** Stop admission, close the native sandbox, and wait for every worker thread to exit. */
  close(): Promise<void>;
}

interface ParsedBoundSource {
  readonly code: string;
  readonly hasOptionsLine: boolean;
  readonly timeoutMs: number;
  readonly maxOutputTokens: number;
}

function parseBoundedSource(source: string, maxTimeoutMs: number): ParsedBoundSource {
  const parsed = parseCodemodeSource(source);
  const timeoutMs = Math.min(parsed.options.timeoutMs ?? maxTimeoutMs, maxTimeoutMs);
  const maxOutputTokens = Math.min(
    parsed.options.maxOutputTokens ?? CODEMODE_BUDGETS.maxOutputTokens,
    CODEMODE_BUDGETS.maxOutputTokens,
  );
  const firstLine = source.split(/\r?\n/, 1)[0] ?? "";
  const hasOptionsLine = firstLine.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX);
  return { code: parsed.code, hasOptionsLine, timeoutMs, maxOutputTokens };
}

function formatBoundedSource(parsed: ParsedBoundSource, timeoutMs: number): string {
  const options = JSON.stringify({ max_output_tokens: parsed.maxOutputTokens, timeout_ms: timeoutMs });
  return `${CODEMODE_OPTIONS_PREFIX} ${options}${parsed.hasOptionsLine ? parsed.code : `\n${parsed.code}`}`;
}

class QueueTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Code Mode timed out after ${timeoutMs} ms waiting for a worker slot`);
    this.name = "QueueTimeoutError";
  }
}

interface AdmissionSlot {
  workerAcquired: boolean;
  executeFinished: boolean;
  released: boolean;
  release(): void;
}

interface QueuedWaiter {
  grant(): boolean;
  reject(error: unknown): void;
}

/**
 * Create an inert Durable Code Mode bundle; deferred tools are discovered only from scripts.
 * Native Durable remains responsible for validation, hooks, nested tasks, journaling, stores and forks.
 */
export function createCodeModeIntegration(options: CodeModeIntegrationOptions = {}): CodeModeIntegration {
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let reservedWorkers = 0;
  let activeSlots = 0;
  const shutdown = new AbortController();
  const activeExecutions = new Set<Promise<unknown>>();
  const workerExits = new Set<Promise<void>>();
  const waitQueue: QueuedWaiter[] = [];
  const admissionSlot = new AsyncLocalStorage<AdmissionSlot>();

  const releaseSlot = (slot: AdmissionSlot): void => {
    if (slot.released) return;
    slot.released = true;
    while (waitQueue.length > 0) {
      const next = waitQueue.shift()!;
      if (next.grant()) return;
    }
    activeSlots--;
  };

  const createSlot = (): AdmissionSlot => {
    const slot: AdmissionSlot = {
      workerAcquired: false,
      executeFinished: false,
      released: false,
      release: () => releaseSlot(slot),
    };
    return slot;
  };

  const acquireSlot = (timeoutMs: number, callerSignal: AbortSignal | undefined): Promise<AdmissionSlot> => {
    if (closed) return Promise.reject(new Error("Code Mode integration is closed"));
    if (callerSignal?.aborted) {
      return Promise.reject(callerSignal.reason ?? new Error("Code Mode execution aborted"));
    }
    if (activeSlots < CODEMODE_BUDGETS.maxWorkers && waitQueue.length === 0) {
      activeSlots++;
      return Promise.resolve(createSlot());
    }
    if (waitQueue.length >= CODEMODE_BUDGETS.maxQueued) {
      return Promise.reject(new Error(`Code Mode worker queue is full (limit ${CODEMODE_BUDGETS.maxQueued})`));
    }
    return new Promise<AdmissionSlot>((resolve, reject) => {
      let settled = false;
      const removeFromQueue = () => {
        const index = waitQueue.indexOf(waiter);
        if (index !== -1) waitQueue.splice(index, 1);
      };
      const cleanup = () => {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onCallerAbort);
        shutdown.signal.removeEventListener("abort", onShutdown);
        removeFromQueue();
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onCallerAbort = () => fail(callerSignal?.reason ?? new Error("Code Mode execution aborted"));
      const onShutdown = () => fail(shutdown.signal.reason ?? new Error("Code Mode integration is shutting down"));
      const timer = setTimeout(() => fail(new QueueTimeoutError(timeoutMs)), timeoutMs);
      const waiter: QueuedWaiter = {
        grant() {
          if (settled) return false;
          if (closed) {
            fail(shutdown.signal.reason ?? new Error("Code Mode integration is shutting down"));
            return false;
          }
          if (callerSignal?.aborted) {
            fail(callerSignal.reason ?? new Error("Code Mode execution aborted"));
            return false;
          }
          settled = true;
          cleanup();
          resolve(createSlot());
          return true;
        },
        reject: fail,
      };
      waitQueue.push(waiter);
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      shutdown.signal.addEventListener("abort", onShutdown, { once: true });
    });
  };

  const sandbox = new CodemodeSandbox({
    memoryLimitBytes: CODEMODE_BUDGETS.memoryLimitBytes,
    acquireWorker() {
      if (closed) throw new Error("Code Mode admission is closed");
      const slot = admissionSlot.getStore();
      if (slot !== undefined) {
        if (slot.executeFinished || slot.released) {
          throw new Error("Code Mode execution already finished");
        }
        if (slot.workerAcquired) {
          throw new Error("Code Mode execution already acquired a worker");
        }
      }
      if (reservedWorkers >= CODEMODE_BUDGETS.maxWorkers) {
        throw new Error(`Code Mode worker capacity exhausted (limit ${CODEMODE_BUDGETS.maxWorkers})`);
      }
      reservedWorkers++;
      if (slot !== undefined) slot.workerAcquired = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reservedWorkers--;
        slot?.release();
      };
    },
    onWorkerStarted(exited) {
      workerExits.add(exited);
      void exited.then(() => workerExits.delete(exited));
    },
  });

  const classifierKey = options.classifierModel === undefined ? undefined : modelKey(options.classifierModel);
  const maxTimeoutMs = options.timeoutMs ?? CODEMODE_BUDGETS.timeoutMs;

  let currentNamespaces: readonly CodemodeNamespace[] = options.namespaces ?? [];
  const native = createCodemodeExtension({
    sandbox,
    models: options.models === true,
    // The native extension reads this property for its prompt section and each new script start,
    // so a live MCP change is visible without replacing the sandbox or an in-flight execution.
    get namespaces() {
      return currentNamespaces;
    },
  });
  const nativeTool = native.tools?.find((tool) => tool.name === CODEMODE_TOOL_NAME);
  if (!nativeTool) throw new Error("Durable Code Mode extension did not register its codemode tool");
  // Classifiers are exposed through the native `models.*` globals and their
  // native nested ToolTask. Image generation is deliberately not registered, and
  // the classifier tool itself exists only with an explicit model grant.
  const nativeTools = (native.tools ?? []).filter((tool) =>
    tool.name !== IMAGE_GENERATION_MODEL_TOOL_NAME
    && (tool.name !== CLASSIFIER_MODEL_TOOL_NAME || classifierKey !== undefined));

  const boundedCodeMode = defineExtension({
    ...native,
    tools: nativeTools,
    wraps: [
      ...(native.wraps ?? []),
      wrapTool(nativeTool as ToolRegistration, (tool) => {
        const registration = tool as ToolRegistration;
        const execute = registration.execute;
        return {
          ...tool,
          description: classifierOnlyDescription(registration.description),
          async execute(args: { code: string }, api: ToolExecutionApi, context: Context) {
            const running = (async () => {
              if (closed) throw new Error("Code Mode integration is closed");
              context.abortSignal?.throwIfAborted();
              // Invalid source/options retain the native tool's error path without consuming a worker slot.
              let parsed: ParsedBoundSource | undefined;
              try {
                parsed = parseBoundedSource(args.code, maxTimeoutMs);
              } catch {
                // createCodemodeTool parses the same source and returns its normal error result.
              }
              const scopedContext = withAbortSignal(shutdown.signal, context);
              // Bound discovery to configured authority for the whole script execution.
              const scopedApi = { ...api, models: restrictedCatalog(api.models, classifierKey) };
              if (parsed === undefined) {
                return await execute(args, scopedApi, scopedContext);
              }
              const waitStartedAt = api.now();
              const wallStartedAt = Date.now();
              let slot: AdmissionSlot;
              try {
                slot = await acquireSlot(parsed.timeoutMs, context.abortSignal);
              } catch (error) {
                if (error instanceof QueueTimeoutError) {
                  return { output: [{ type: "text" as const, text: error.message }], isError: true };
                }
                throw error;
              }
              try {
                if (closed) throw new Error("Code Mode integration is closed");
                context.abortSignal?.throwIfAborted();
                const waitedMs = Math.max(0, api.now() - waitStartedAt, Date.now() - wallStartedAt);
                const remainingTimeoutMs = Math.floor(parsed.timeoutMs - waitedMs);
                if (remainingTimeoutMs <= 0) {
                  return {
                    output: [{
                      type: "text" as const,
                      text: `Code Mode timed out after ${parsed.timeoutMs} ms waiting for a worker slot`,
                    }],
                    isError: true,
                  };
                }
                const code = formatBoundedSource(parsed, remainingTimeoutMs);
                return await admissionSlot.run(slot, () => execute({ ...args, code }, scopedApi, scopedContext));
              } finally {
                slot.executeFinished = true;
                if (!slot.workerAcquired) slot.release();
              }
            })();
            activeExecutions.add(running);
            try {
              return await running;
            } finally {
              activeExecutions.delete(running);
            }
          },
        } as unknown as ToolRegistration;
      }),
    ],
  });

  // Native `tool_search` is deliberately not installed: it would load deferred (MCP) tools into the
  // model's own tool list. Deferred tools stay reachable only from scripts (`searchTools()`).
  const extensions: Extension[] = [boundedCodeMode];
  if (options.isAuthorizedChat !== undefined) {
    const isAuthorizedChat = options.isAuthorizedChat;
    // Outer Code Mode authority is independent of MCP connection state. Each nested tool
    // still runs its own ToolTask hook and resolves from the conversation's current
    // callable set, so this gate never grants a tool the conversation lacks.
    extensions.push(defineExtension({
      name: "nanobot-codemode-authority",
      hooks: [hook(ToolTask, {
        beforeTool(call, api) {
          if (call.name === IMAGE_GENERATION_MODEL_TOOL_NAME) {
            return { block: IMAGE_GENERATION_UNAVAILABLE };
          }
          if (call.name === CLASSIFIER_MODEL_TOOL_NAME) {
            if (!isAuthorizedChat(api.conversationId)) {
              return { block: `Tool ${call.name} is not enabled for this conversation` };
            }
            if (classifierKey === undefined) {
              return { block: "No classifier model is configured for this deployment" };
            }
            if (!classifierAllowed(call, classifierKey)) {
              return { block: "Classifier model is not the configured classifier model" };
            }
            return undefined;
          }
          if (call.name !== CODEMODE_TOOL_NAME && call.name !== TOOL_SEARCH_TOOL_NAME) return undefined;
          if (!isAuthorizedChat(api.conversationId)) {
            return { block: `Tool ${call.name} is not enabled for this conversation` };
          }
          return undefined;
        },
      })],
    }));
  }
  const stopAdmission = () => {
    if (closed) return;
    closed = true;
    const reason = new Error("Code Mode integration is shutting down");
    shutdown.abort(reason);
    while (waitQueue.length > 0) {
      waitQueue.shift()!.reject(reason);
    }
  };

  return {
    extensions,
    updateNamespaces(namespaces) {
      currentNamespaces = namespaces;
    },
    stopAdmission,
    close() {
      if (closePromise) return closePromise;
      stopAdmission();
      closePromise = (async () => {
        try {
          await sandbox.close();
        } finally {
          await Promise.allSettled([...activeExecutions]);
          // CodemodeSandbox.close() requests termination but deliberately does not await worker exit.
          while (workerExits.size > 0) await Promise.all([...workerExits]);
        }
      })();
      return closePromise;
    },
  };
}

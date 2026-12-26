/**
 * Harness-wide model fallback (`fallbackPreset`).
 *
 * The provider registry handed to Durable and every host feature is wrapped so a chat request
 * that ends in a provider error before producing any content is sent once more to the configured
 * fallback preset, inside the same request attempt. Only a definite, output-free failure qualifies:
 * a context overflow stays with Durable's compaction, an abort stays an abort, and a response that
 * already streamed content is never resent. When the fallback fails too, the returned error names
 * both failures so the owner sees the primary cause.
 */
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model } from "@earendil-works/pi-ai";
import type { Models, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream, type AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type { GatewayModelPresetEntry } from "./model-config.js";
import { journalEvent } from "../shared/diagnostics/observability.js";

/** A terminal error that produced nothing and is neither an overflow nor an abort. */
function needsFallback(message: AssistantMessage, signal: AbortSignal | undefined): boolean {
  return message.stopReason === "error" && message.content.length === 0
    && !isContextOverflow(message) && signal?.aborted !== true;
}

/** The registry with `streamSimple`/`completeSimple` falling back to `fallback`; unchanged without one. */
export function withModelFallback(models: Models, fallback: GatewayModelPresetEntry | undefined): Models {
  if (fallback === undefined) return models;
  const target = fallback.choice.native;

  const streamSimple = (model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): AssistantMessageEventStream => {
    const backup = models.getModel(target.provider, target.modelId);
    if (backup === undefined || (model.provider === backup.provider && model.id === backup.id)) {
      return models.streamSimple(model, context, options);
    }
    const out = createAssistantMessageEventStream();
    void (async () => {
      let failed: AssistantMessage | undefined;
      for await (const event of models.streamSimple(model, context, options)) {
        if (event.type === "error" && needsFallback(event.error, options?.signal)) {
          failed = event.error;
          break;
        }
        out.push(event);
      }
      if (failed === undefined) return;
      // The failed primary is the preceding `pi.ai.request` span; this names where the request goes.
      journalEvent("model.fallback", { provider: backup.provider, model: backup.id });
      // The preset's own level, else the request's when the fallback supports it.
      const requested = options?.reasoning;
      const level = fallback.thinkingLevel
        ?? (requested !== undefined && fallback.choice.thinkingLevels.includes(requested) ? requested : "off");
      // `onPayload` runs request hooks typed for the primary model's API; the fallback's body differs.
      const { onPayload: _primaryHooks, reasoning: _primaryLevel, ...rest } = options ?? {};
      const fallbackOptions: ModelsSimpleStreamOptions = { ...rest, ...(level === "off" ? {} : { reasoning: level }) };
      for await (const event of models.streamSimple(backup, context, fallbackOptions)) {
        if (event.type === "start") continue; // the primary already opened this stream
        out.push(event.type === "error" ? withPrimaryCause(event, failed, backup) : event);
      }
    })().catch((error: unknown) => {
      // Streams report provider failures as events; a throw here is a programming error. End the
      // stream with the primary's failure rather than leaving the request hanging.
      journalEvent("model.fallback_failed", {}, error);
      out.push({ type: "error", reason: "error", error: { ...emptyFailure(model), errorMessage: "Model fallback failed" } });
    });
    return out;
  };

  return new Proxy(models, {
    get(registry, property, receiver) {
      if (property === "streamSimple") return streamSimple;
      if (property === "completeSimple") {
        return (model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions) =>
          streamSimple(model, context, options).result();
      }
      const value = Reflect.get(registry, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(registry) : value;
    },
  });
}

/** The fallback's error, its text prefixed with the primary's so the first cause stays visible. */
function withPrimaryCause(
  event: Extract<AssistantMessageEvent, { type: "error" }>, primary: AssistantMessage, backup: Model<Api>,
): AssistantMessageEvent {
  const errorMessage = `${primary.errorMessage ?? "Model request failed"} ` +
    `(fallback ${backup.provider}/${backup.id}: ${event.error.errorMessage ?? "failed"})`;
  return { ...event, error: { ...event.error, errorMessage } };
}

function emptyFailure(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error", timestamp: Date.now(),
  };
}

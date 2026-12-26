import {
  completePrefix,
  isHighSurrogate,
  isLowSurrogate,
  sanitizePartialText,
  sanitizeTerminalText,
  stripTerminalControls,
} from "../../types/text.js";

export { sanitizeTerminalText } from "../../types/text.js";

/**
 * Terminal text hygiene shared by the terminal's renderers: every model, host and stored string is
 * stripped of terminal controls and bidi/format marks, unpaired surrogates become U+FFFD, and
 * bounds never cut a surrogate pair.
 */

export function safeLabel(value: string, max: number): string {
  return completePrefix(sanitizeTerminalText(value).replace(/\s+/gu, " ").trim(), max) || "(empty)";
}

/**
 * An exact session key usable as one CLI token in a printed hint, or `undefined` when printing it
 * would change it: whitespace, terminal sanitization (LRM/RLM/ALM, bidi isolates, C0/C1 controls,
 * unpaired surrogates) or more than 200 code units.
 */
export function historySessionToken(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0 || value.length > 200) return undefined;
  if (/\s/u.test(value)) return undefined;
  // The exact key must survive terminal sanitization unchanged: LRM/RLM/ALM, bidi
  // isolates, C0/C1 controls and unpaired surrogates would otherwise change it.
  return sanitizeTerminalText(value) === value ? value : undefined;
}

export function errorName(error: unknown): string {
  return error instanceof Error ? completePrefix(sanitizeTerminalText(error.name), 80) || "Error" : "unknown error";
}


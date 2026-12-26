/**
 * Safe SQLite FTS5 MATCH query compiler.
 *
 * Every word token is double-quoted before reaching SQLite, so column filters
 * (`col:term`), raw punctuation, or malformed FTS5 syntax cannot escape.
 * When `operators` is true, supports:
 * - `"exact phrase"`
 * - uppercase `OR`, `AND`, `NOT`
 * - `NEAR(a b)` / `NEAR(a b, N)` (distance 1–100)
 * - explicit prefix `word*`
 * - balanced parentheses `(...)`
 *
 * When a query has no explicit operators/phrases/wildcards, the final word gets
 * a trailing `*` prefix to preserve existing last-term-prefix semantics.
 */
import { HISTORY_INDEX_LIMITS } from "../types/history.js";

const WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
const MAX_NEAR_DISTANCE = 100;

function clampCodeUnits(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  const end = maxUnits;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) return value.slice(0, end - 1);
  }
  return value.slice(0, end);
}

function quoteWord(word: string): string {
  const clamped = clampCodeUnits(word, HISTORY_INDEX_LIMITS.maxQueryTermChars);
  return `"${clamped.replaceAll('"', '""')}"`;
}

export interface CompiledFtsQuery {
  /** Non-empty FTS5 MATCH expression, or undefined when the input has no searchable terms. */
  readonly match?: string;
  /** Number of searchable terms extracted. */
  readonly termCount: number;
}

type Token =
  | { kind: "term"; value: string; prefix: boolean }
  | { kind: "phrase"; words: string[] }
  | { kind: "op"; value: "AND" | "OR" | "NOT" }
  | { kind: "near"; items: ({ kind: "term"; value: string; prefix: boolean } | { kind: "phrase"; words: string[] })[]; distance?: number }
  | { kind: "lparen" }
  | { kind: "rparen" };

function extractWords(text: string): string[] {
  return text.normalize("NFC").match(WORD_RE) ?? [];
}

function tokenizeOperators(input: string): { tokens: Token[]; termCount: number; hasExplicitSyntax: boolean } {
  const s = input.normalize("NFC");
  const tokens: Token[] = [];
  let termCount = 0;
  let hasExplicitSyntax = false;
  let i = 0;

  const pushTermBudget = (count: number): void => {
    termCount += count;
    if (termCount > HISTORY_INDEX_LIMITS.maxQueryTerms) {
      throw new TypeError(`Search query exceeds the ${HISTORY_INDEX_LIMITS.maxQueryTerms}-term limit`);
    }
  };

  const skipWs = (): void => {
    while (i < s.length && /\s/u.test(s[i]!)) i++;
  };

  const readQuoted = (): string[] => {
    i++; // opening "
    let content = "";
    let closed = false;
    while (i < s.length) {
      if (s[i] === '"') {
        if (s[i + 1] === '"') {
          content += '"';
          i += 2;
          continue;
        }
        closed = true;
        i++;
        break;
      }
      content += s[i];
      i++;
    }
    if (!closed) throw new TypeError("Search query has an unclosed quote");
    const words = extractWords(content);
    if (words.length === 0) throw new TypeError("Quoted search phrase must contain at least one word");
    pushTermBudget(words.length);
    return words;
  };

  const readNear = (): Token => {
    hasExplicitSyntax = true;
    i += 4; // "NEAR"
    skipWs();
    if (s[i] !== "(") throw new TypeError("NEAR operator must be followed by (...)");
    i++; // "("
    const items: ({ kind: "term"; value: string; prefix: boolean } | { kind: "phrase"; words: string[] })[] = [];
    let distance: number | undefined;
    let closed = false;
    while (i < s.length) {
      skipWs();
      if (s[i] === ")") {
        closed = true;
        i++;
        break;
      }
      if (s[i] === ",") {
        if (distance !== undefined) throw new TypeError("NEAR accepts at most one distance argument");
        i++;
        skipWs();
        const start = i;
        while (i < s.length && /[0-9]/.test(s[i]!)) i++;
        if (i === start) throw new TypeError("NEAR distance must be a positive integer");
        const parsed = Number(s.slice(start, i));
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_NEAR_DISTANCE) {
          throw new TypeError(`NEAR distance must be between 1 and ${MAX_NEAR_DISTANCE}`);
        }
        distance = parsed;
        skipWs();
        if (s[i] !== ")") throw new TypeError("NEAR distance must be followed by ')'");
        closed = true;
        i++;
        break;
      }
      if (s[i] === '"') {
        items.push({ kind: "phrase", words: readQuoted() });
        continue;
      }
      const start = i;
      while (i < s.length && !/[\s(),*"]/u.test(s[i]!)) i++;
      if (i === start) throw new TypeError("Unexpected character inside NEAR(...)");
      const raw = s.slice(start, i);
      const prefix = s[i] === "*";
      if (prefix) i++;
      const words = extractWords(raw);
      if (words.length === 0) throw new TypeError("NEAR arguments must contain searchable words");
      pushTermBudget(words.length);
      if (words.length === 1) {
        items.push({ kind: "term", value: words[0]!, prefix });
      } else {
        items.push({ kind: "phrase", words });
      }
    }
    if (!closed) throw new TypeError("NEAR(...) is missing a closing ')'");
    if (items.length < 2) throw new TypeError("NEAR(...) requires at least two terms");
    return { kind: "near", items, ...(distance === undefined ? {} : { distance }) };
  };

  while (i < s.length) {
    skipWs();
    if (i >= s.length) break;
    const ch = s[i]!;
    if (ch === "(") {
      hasExplicitSyntax = true;
      tokens.push({ kind: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      hasExplicitSyntax = true;
      tokens.push({ kind: "rparen" });
      i++;
      continue;
    }
    if (ch === '"') {
      hasExplicitSyntax = true;
      tokens.push({ kind: "phrase", words: readQuoted() });
      continue;
    }
    if (s.startsWith("NEAR", i) && (i + 4 >= s.length || /[\s(]/u.test(s[i + 4]!))) {
      let look = i + 4;
      while (look < s.length && /\s/u.test(s[look]!)) look++;
      if (s[look] === "(") {
        tokens.push(readNear());
        continue;
      }
    }
    const start = i;
    while (i < s.length && !/[\s()"]/u.test(s[i]!)) i++;
    const raw = s.slice(start, i);
    if (raw === "AND" || raw === "OR" || raw === "NOT") {
      hasExplicitSyntax = true;
      tokens.push({ kind: "op", value: raw });
      continue;
    }
    const prefix = raw.endsWith("*") && raw.length > 1;
    const body = prefix ? raw.slice(0, -1) : raw;
    if (prefix) hasExplicitSyntax = true;
    const words = extractWords(body);
    if (words.length === 0) continue;
    pushTermBudget(words.length);
    for (let w = 0; w < words.length; w++) {
      tokens.push({ kind: "term", value: words[w]!, prefix: prefix && w === words.length - 1 });
    }
  }

  return { tokens, termCount, hasExplicitSyntax };
}

function validateAndRender(tokens: Token[], hasExplicitSyntax: boolean): string | undefined {
  if (tokens.length === 0) return undefined;

  // Validate operator placement and balanced parentheses.
  let depth = 0;
  let expectOperand = true;
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    if (tok.kind === "lparen") {
      if (!expectOperand) {
        // Implicit AND before '('
      }
      depth++;
      expectOperand = true;
    } else if (tok.kind === "rparen") {
      if (expectOperand || depth === 0) throw new TypeError("Search query has unbalanced parentheses");
      depth--;
      expectOperand = false;
    } else if (tok.kind === "op") {
      if (expectOperand) throw new TypeError(`Search operator ${tok.value} is missing a left-hand term`);
      expectOperand = true;
    } else {
      expectOperand = false;
    }
  }
  if (depth !== 0) throw new TypeError("Search query has unbalanced parentheses");
  if (expectOperand) throw new TypeError("Search query ends with an incomplete operator");

  // Preserve legacy last-term prefix when the query is plain words with no explicit FTS syntax.
  if (!hasExplicitSyntax) {
    const last = tokens[tokens.length - 1];
    if (last?.kind === "term") last.prefix = true;
  }

  const renderAtom = (atom: { kind: "term"; value: string; prefix: boolean } | { kind: "phrase"; words: string[] }): string => {
    if (atom.kind === "term") {
      const q = quoteWord(atom.value);
      return atom.prefix ? `${q}*` : q;
    }
    return `"${atom.words.map((w) => clampCodeUnits(w, HISTORY_INDEX_LIMITS.maxQueryTermChars).replaceAll('"', '""')).join(" ")}"`;
  };

  const parts: string[] = [];
  for (const tok of tokens) {
    if (tok.kind === "lparen") parts.push("(");
    else if (tok.kind === "rparen") parts.push(")");
    else if (tok.kind === "op") parts.push(tok.value);
    else if (tok.kind === "near") {
      const inner = tok.items.map(renderAtom).join(" ");
      parts.push(tok.distance === undefined ? `NEAR(${inner})` : `NEAR(${inner}, ${tok.distance})`);
    } else {
      parts.push(renderAtom(tok));
    }
  }
  return parts.join(" ");
}

/**
 * Compile normalized search text into a safe FTS5 MATCH string.
 * With `operators: false`, uses plain token/prefix extraction (identical to legacy behavior).
 */
export function compileFtsQuery(normalizedText: string, options: { operators?: boolean } = {}): CompiledFtsQuery {
  if (normalizedText.length === 0) return { termCount: 0 };
  if (!options.operators) {
    const matches = normalizedText.normalize("NFC").match(WORD_RE) ?? [];
    const terms: string[] = [];
    const seen = new Set<string>();
    for (const m of matches) {
      const term = clampCodeUnits(m, HISTORY_INDEX_LIMITS.maxQueryTermChars);
      if (term.length === 0 || seen.has(term)) continue;
      seen.add(term);
      terms.push(term);
      if (terms.length >= HISTORY_INDEX_LIMITS.maxQueryTerms) break;
    }
    if (terms.length === 0) return { termCount: 0 };
    const last = terms.length - 1;
    const match = terms.map((t, idx) => (idx === last ? `${quoteWord(t)}*` : quoteWord(t))).join(" ");
    return { match, termCount: terms.length };
  }
  const { tokens, termCount, hasExplicitSyntax } = tokenizeOperators(normalizedText);
  const match = validateAndRender(tokens, hasExplicitSyntax);
  return { ...(match === undefined ? {} : { match }), termCount };
}

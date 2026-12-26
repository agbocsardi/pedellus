import { SPEECH_TAGS } from "../protocol";

/**
 * Assistant text spoken on a voice call may carry inline speech tags (`[emotion=calm]`,
 * `[pace=slow]`, `[laugh]`; see the protocol's `SPEECH_TAGS`). The durable text keeps them so the
 * model sees its own tags; the chat hides exactly these forms when rendering. Fenced code blocks
 * and code spans are left untouched.
 */

const either = (values: readonly string[]) => values.join("|");
const TAG = `\\[(?:emotion=(?:${either(SPEECH_TAGS.emotions)})|pace=(?:${either(SPEECH_TAGS.paces)})|(?:${either(SPEECH_TAGS.sounds)}))\\]`;
/** A code span (kept as is), or a run of tags with the spaces around it. */
const PROSE = new RegExp(`((\`+)[\\s\\S]*?\\2(?!\`))|([ \\t]*)(?:${TAG})+([ \\t]*)`, "giu");
/** A fence opening at a line start, after any blockquote and list-item prefixes. */
const OPENING_FENCE = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*(`{3,}|~{3,})/u;
/** A closing fence, after any blockquote prefixes and indentation. */
const CLOSING_FENCE = /^(?:[ \t]*>)*[ \t]*(`+|~+)\s*$/u;

export function withoutSpeechTags(markdown: string): string {
  if (!markdown.includes("[")) return markdown;
  let out = "";
  let prose = "";
  let fence: string | undefined;
  for (const line of markdown.match(/[^\n]*\n|[^\n]+/gu) ?? []) {
    if (fence !== undefined) {
      out += line;
      const run = CLOSING_FENCE.exec(line)?.[1];
      if (run !== undefined && run[0] === fence[0] && run.length >= fence.length) fence = undefined;
      continue;
    }
    fence = OPENING_FENCE.exec(line)?.[1];
    if (fence === undefined) {
      prose += line;
      continue;
    }
    out += stripProse(prose) + line;
    prose = "";
  }
  return out + stripProse(prose);
}

function stripProse(text: string): string {
  return text.replace(PROSE, (match: string, code: string | undefined, _ticks, before: string, after: string,
    at: number) => {
    if (code !== undefined) return match;
    const prev = text[at - 1];
    const next = text[at + match.length];
    // At a line start the indentation stays; at a line end, or before punctuation, no space is left.
    if (prev === undefined || prev === "\n") return before;
    if (next === undefined || next === "\n" || /[.,!?;:…)\]]/u.test(next)) return "";
    return before !== "" || after !== "" ? " " : "";
  });
}

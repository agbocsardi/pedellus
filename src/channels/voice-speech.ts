/**
 * Turning one generation's growing markdown text into speakable sentences (docs/VOICE.md, Output).
 *
 * The segmenter is fed the generation's whole committed text each time it grows and returns only
 * the complete sentences it has not returned before, cleaned of markdown. A fenced code block is
 * never read out, also inside a blockquote or a list item: it becomes one fixed sentence per
 * generation. The final text flushes the rest.
 */

/** A run-on chunk longer than this is cut at its last space so speech is never held back long. */
const MAX_CHUNK_CHARS = 280;
const CODE_SENTENCE = "I've put the code in the chat.";
/** A fence opening at a line start, after any blockquote (`>`) and list-item (`-`, `1.`) prefixes. */
const OPENING_FENCE = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*(`{3,}|~{3,})/u;
/** A closing fence, after any blockquote prefixes and indentation. */
const CLOSING_FENCE = /^(?:[ \t]*>)*[ \t]*(`+|~+)\s*$/u;

export class SpeechSegmenter {
  /** Raw characters of the generation already turned into speech (or deliberately skipped). */
  #consumed = 0;
  /** The open fence's marker (``` or ~~~, at its opening length); only the same kind closes it. */
  #fence: string | undefined;
  #saidCode = false;

  /** New speakable sentences in `text` (the generation's full text so far). */
  update(text: string, final = false): string[] {
    const out: string[] = [];
    for (;;) {
      const rest = text.slice(this.#consumed);
      if (rest === "") break;
      const lineStart = this.#consumed === 0 || text[this.#consumed - 1] === "\n";
      if (this.#fence !== undefined) {
        const newline = rest.indexOf("\n");
        if (newline < 0) {
          if (final) this.#consumed = text.length;
          break;
        }
        if (closesFence(rest.slice(0, newline), this.#fence)) this.#fence = undefined;
        this.#consumed += newline + 1;
        continue;
      }
      const opening = lineStart ? OPENING_FENCE.exec(rest)?.[1] : undefined;
      if (opening !== undefined) {
        const newline = rest.indexOf("\n");
        if (newline < 0 && !final) break;
        this.#consumed += newline < 0 ? rest.length : newline + 1;
        if (newline >= 0) this.#fence = opening;
        if (!this.#saidCode) {
          this.#saidCode = true;
          out.push(CODE_SENTENCE);
        }
        continue;
      }
      // A list marker such as "1." at a line start is not a sentence end.
      const marker = lineStart ? /^\s*(?:[-*+]|\d{1,3}[.)])\s+/u.exec(rest)?.[0].length ?? 0 : 0;
      const end = sentenceEnd(rest, marker, final);
      let cut: number;
      if (end >= 0) cut = end;
      else if (final) cut = rest.length;
      else if (rest.length > MAX_CHUNK_CHARS) {
        const space = rest.lastIndexOf(" ", MAX_CHUNK_CHARS);
        if (space <= marker) break;
        cut = space + 1;
      } else break;
      this.#consumed += cut;
      const spoken = speakable(rest.slice(0, cut));
      if (spoken !== "") out.push(spoken);
    }
    return out;
  }
}

/** A closing fence: the opening marker's character, at least as many times, and nothing else. */
function closesFence(line: string, fence: string): boolean {
  const run = CLOSING_FENCE.exec(line)?.[1];
  return run !== undefined && run[0] === fence[0] && run.length >= fence.length;
}

/**
 * The length of the first complete sentence in `text`: through a newline, or through `.`, `!`,
 * `?` or `…` (with any closing quotes or brackets) followed by whitespace. -1 when none is complete.
 */
function sentenceEnd(text: string, from: number, final: boolean): number {
  for (let i = from; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === "\n") return i + 1;
    if (char !== "." && char !== "!" && char !== "?" && char !== "…") continue;
    let j = i + 1;
    while (j < text.length && /["'”’)\]]/u.test(text[j]!)) j += 1;
    if (j === text.length) return final ? j : -1;
    if (/\s/u.test(text[j]!)) return j + 1;
  }
  return -1;
}

/** One chunk of markdown as plain spoken text; `""` when nothing speakable remains. */
export function speakable(markdown: string): string {
  let text = markdown;
  // Table separator rows carry nothing; cell pipes become pauses.
  if (/^\s*\|?\s*:?-{3,}/u.test(text)) return "";
  text = text
    .replace(/^\s*#{1,6}\s+/u, "")
    .replace(/^\s*>\s?/u, "")
    .replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+/u, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/<?https?:\/\/[^\s>)]+>?/gu, "a link")
    .replace(/<\/?[A-Za-z][^>]*>/gu, "")
    .replace(/`+([^`]*)`+/gu, "$1")
    .replace(/(\*\*|__|~~)/gu, "")
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*)[*_](?=[\s).,!?:;]|$)/gu, "$1$2")
    .replace(/\s*\|\s*/gu, ", ")
    .replace(/\p{Extended_Pictographic}️?/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^,\s*|,\s*$/gu, "");
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

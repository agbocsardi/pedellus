/**
 * Turning one generation's growing markdown text into speakable sentences (docs/VOICE.md, Output).
 *
 * The segmenter is fed the generation's whole committed text each time it grows and returns only
 * the complete sentences it has not returned before, cleaned of markdown. A fenced code block is
 * never read out, also inside a blockquote or a list item: it becomes one fixed sentence per
 * generation. The final text flushes the rest.
 *
 * Mistral's inline speech tags (`[emotion=…]`, `[pace=…]`, sounds such as `[laugh]`) are kept
 * intact; a `[key=value]` bracket that is not one of them is dropped rather than read aloud. Each
 * sentence is its own TTS generation, where a tag ends with the input, so the segmenter carries
 * the generation's current emotion and pace into every following sentence. A chunk that is only
 * tags is never spoken as a sentence: its emotion and pace carry on, its sounds join the next
 * sentence. A sound right after a sentence end stays with that sentence.
 */

import { SPEECH_TAGS } from "./generated/protocol-v2.js";

/** A run-on chunk longer than this is cut at its last space so speech is never held back long. */
const MAX_CHUNK_CHARS = 280;
const CODE_SENTENCE = "I've put the code in the chat.";
/** A fence opening at a line start, after any blockquote (`>`) and list-item (`-`, `1.`) prefixes. */
const OPENING_FENCE = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*(`{3,}|~{3,})/u;
/** A closing fence, after any blockquote prefixes and indentation. */
const CLOSING_FENCE = /^(?:[ \t]*>)*[ \t]*(`+|~+)\s*$/u;

/** Mistral's `voxtral-mini-tts-3-0` tag values (docs/VOICE.md, Output; the PWA hides the same). */
export const SPEECH_EMOTIONS: ReadonlySet<string> = new Set(SPEECH_TAGS.emotions);
export const SPEECH_PACES: ReadonlySet<string> = new Set(SPEECH_TAGS.paces);
export const SPEECH_SOUNDS: ReadonlySet<string> = new Set(SPEECH_TAGS.sounds);
/** A tag-shaped bracket: `[key=value]`, or one or two words that may name a sound. */
const TAG_SHAPED = /\[([A-Za-z][\w-]*)=([^\]\s]*)\]|\[([A-Za-z]+(?: [A-Za-z]+)?)\]/gu;
/** The longest a bracket can grow before it cannot be a sound ("[throat clearing]"). */
const MAX_TAG_CHARS = 24;
/** A valid tag in canonical form, as speech shaping leaves it. */
const CANONICAL_TAG = /\[(?:(emotion|pace)=([a-z-]+)|([a-z]+(?: [a-z]+)?))\]/gu;

type TagKind = "emotion" | "pace" | "sound";

/** Strip valid speech tags without changing other transcript text. */
export function stripSpeechTags(text: string): string {
  return text.replace(TAG_SHAPED, (bracket: string, key?: string, value?: string, words?: string) => {
    const canonical = canonicalTag(bracket, key, value, words);
    return canonical !== "" && (key !== undefined || isSound(bracket)) ? "" : bracket;
  });
}

/** A valid tag's canonical form, `""` for an unknown `[key=value]`, the bracket itself otherwise. */
function canonicalTag(bracket: string, key?: string, value?: string, words?: string): string {
  if (key !== undefined) {
    const k = key.toLowerCase();
    const v = value!.toLowerCase();
    return (k === "emotion" && SPEECH_EMOTIONS.has(v)) || (k === "pace" && SPEECH_PACES.has(v)) ? `[${k}=${v}]` : "";
  }
  const sound = words!.toLowerCase();
  return SPEECH_SOUNDS.has(sound) ? `[${sound}]` : bracket;
}

/** The valid tags in shaped text, in order. */
function tagsIn(text: string): { kind: TagKind; tag: string; at: number }[] {
  const tags: { kind: TagKind; tag: string; at: number }[] = [];
  for (const match of text.matchAll(CANONICAL_TAG)) {
    if (match[1] !== undefined) tags.push({ kind: match[1] as TagKind, tag: match[0], at: match.index });
    else if (SPEECH_SOUNDS.has(match[3]!)) tags.push({ kind: "sound", tag: match[0], at: match.index });
  }
  return tags;
}

/** Whether `bracket` (a whole `[...]`) is a valid sound tag. */
function isSound(bracket: string): boolean {
  return SPEECH_SOUNDS.has(bracket.slice(1, -1).toLowerCase());
}

export class SpeechSegmenter {
  /** Raw characters of the generation already turned into speech (or deliberately skipped). */
  #consumed = 0;
  /** The open fence's marker (``` or ~~~, at its opening length); only the same kind closes it. */
  #fence: string | undefined;
  #saidCode = false;
  /** The generation's current emotion and pace tags, carried into every following sentence. */
  #emotion: string | undefined;
  #pace: string | undefined;
  /** Sounds of a chunk that had nothing to say, waiting for the next sentence. */
  #sounds = "";

  /** `pace`: the generation's starting pace tag value, until a `[pace=…]` of its own replaces it. */
  constructor(pace?: string) {
    if (pace !== undefined) this.#pace = `[pace=${pace}]`;
  }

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
          this.#emit(CODE_SENTENCE, out);
        }
        continue;
      }
      // A list marker such as "1." at a line start is not a sentence end. It never spans a line
      // break, so a blank line before a list item's fence cannot carry the fence off as prose.
      const marker = lineStart ? /^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+/u.exec(rest)?.[0].length ?? 0 : 0;
      const end = sentenceEnd(rest, marker, final);
      let cut: number;
      if (end >= 0) cut = end;
      else if (final) cut = rest.length;
      else if (rest.length > MAX_CHUNK_CHARS) {
        const space = outsideTag(rest, rest.lastIndexOf(" ", MAX_CHUNK_CHARS));
        if (space <= marker) break;
        cut = space + 1;
      } else break;
      this.#consumed += cut;
      this.#emit(shape(rest.slice(0, cut)), out);
    }
    return out;
  }

  /** One shaped chunk as a sentence that starts with the generation's carried tags. */
  #emit(shaped: string, out: string[]): void {
    const tags = tagsIn(shaped);
    if (!hasWords(shaped)) {
      for (const { kind, tag } of tags) this.#carry(kind, tag);
      return;
    }
    // Tags before the first word set their kind for this sentence themselves.
    let lead = 0;
    for (const { tag, at } of tags) {
      if (at !== lead) break;
      lead = at + tag.length;
      while (shaped[lead] === " ") lead += 1;
    }
    const own = new Set(tags.filter((tag) => tag.at < lead).map((tag) => tag.kind));
    const prefix = (own.has("emotion") ? "" : this.#emotion ?? "") + (own.has("pace") ? "" : this.#pace ?? "") +
      this.#sounds;
    this.#sounds = "";
    for (const { kind, tag } of tags) if (kind !== "sound") this.#carry(kind, tag);
    out.push(prefix === "" ? shaped : `${prefix}${lead === 0 ? " " : ""}${shaped}`);
  }

  #carry(kind: TagKind, tag: string): void {
    if (kind === "emotion") this.#emotion = tag;
    else if (kind === "pace") this.#pace = tag;
    else this.#sounds += tag;
  }
}

/**
 * `space` moved before a bracket it would split, when that bracket may still be a tag (a sound
 * such as "[throat clearing]" has a space in it).
 */
function outsideTag(text: string, space: number): number {
  const open = text.lastIndexOf("[", space);
  if (open < 0 || space - open > MAX_TAG_CHARS || text.lastIndexOf("]", space) > open) return space;
  return text.lastIndexOf(" ", open - 1);
}

/** A closing fence: the opening marker's character, at least as many times, and nothing else. */
function closesFence(line: string, fence: string): boolean {
  const run = CLOSING_FENCE.exec(line)?.[1];
  return run !== undefined && run[0] === fence[0] && run.length >= fence.length;
}

/**
 * The length of the first complete sentence in `text`: through a newline, or through `.`, `!`,
 * `?` or `…` (with any closing quotes or brackets) followed by whitespace, and any sound tags that
 * follow it on the same line. -1 when none is complete.
 */
function sentenceEnd(text: string, from: number, final: boolean): number {
  for (let i = from; i < text.length; i += 1) {
    const char = text[i]!;
    if (char === "\n") return i + 1;
    if (char !== "." && char !== "!" && char !== "?" && char !== "…") continue;
    let j = i + 1;
    while (j < text.length && /["'”’)\]]/u.test(text[j]!)) j += 1;
    if (j === text.length) return final ? j : -1;
    if (text[j] === "\n") return j + 1;
    if (/\s/u.test(text[j]!)) return trailingSounds(text, j + 1, final);
  }
  return -1;
}

/**
 * The end of a sentence that ended before `end`, past the sound tags (and spaces) that follow it;
 * -1 while a bracket that follows could still turn out to be one. A sentence is not held back for
 * text that has not begun yet: a sound arriving after it joins the next sentence instead.
 */
function trailingSounds(text: string, end: number, final: boolean): number {
  for (;;) {
    while (text[end] === " " || text[end] === "\t") end += 1;
    if (text[end] !== "[") return end;
    const close = text.indexOf("]", end);
    const newline = text.indexOf("\n", end);
    if (close < 0 || close - end > MAX_TAG_CHARS || (newline >= 0 && newline < close)) {
      const open = close < 0 && newline < 0 && text.length - end <= MAX_TAG_CHARS;
      return open && !final ? -1 : end;
    }
    if (!isSound(text.slice(end, close + 1))) return end;
    end = close + 1;
  }
}

/** One chunk of markdown as plain spoken text with its valid tags; `""` when nothing speakable remains. */
export function speakable(markdown: string): string {
  const text = shape(markdown);
  return hasWords(text) ? text : "";
}

/** Whether shaped text has anything to say besides its tags. */
function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text.replace(CANONICAL_TAG, (tag, key: string | undefined, _v, words: string | undefined) =>
    key !== undefined || SPEECH_SOUNDS.has(words!) ? "" : tag));
}

/** Markdown removed and tags made canonical (unknown `[key=value]` dropped); may be only tags. */
function shape(markdown: string): string {
  let text = markdown.replace(TAG_SHAPED, canonicalTag);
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
  return text;
}

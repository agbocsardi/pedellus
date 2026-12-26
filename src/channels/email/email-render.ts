/**
 * Safe email rendering helpers:
 * - Subject sanitization against CRLF/header injection and length bounds.
 * - Leading YAML frontmatter stripping.
 * - Escaped Markdown -> styled HTML email rendering (standard and `compact: true` mobile layout)
 *   with plain-text fallback.
 * - Safe HTML -> plain-text extraction via `htmlparser2`.
 */
import { Parser } from "htmlparser2";
import { EMAIL_LIMITS } from "./email-config.js";

/** Control, CR/LF, and bidi characters removed from single-line email subjects. */
const SUBJECT_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/** Sanitize and bound an email subject; returns `undefined` when empty after cleaning. */
export function sanitizeEmailSubject(value: unknown, maxChars: number = EMAIL_LIMITS.subjectMaxChars): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(SUBJECT_UNSAFE, " ").replace(/\s+/gu, " ").trim();
  if (cleaned === "") return undefined;
  let end = Math.min(cleaned.length, Math.max(1, maxChars));
  if (end < cleaned.length) {
    const code = cleaned.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  const result = cleaned.slice(0, end).trimEnd();
  return result === "" ? undefined : result;
}

/** Strip a leading YAML frontmatter block (`---\n...\n---`), leaving the rest untouched. */
export function stripYamlFrontmatter(input: string): string {
  const normalized = input.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return input.replace(/^\uFEFF/, "");
  const closeMatch = /\n---(?:\n|$)/.exec(normalized.slice(4));
  if (closeMatch === null) return input.replace(/^\uFEFF/, "");
  const after = normalized.slice(4 + closeMatch.index + closeMatch[0].length);
  return after.replace(/^\n+/, "");
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeLinkUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function renderInlineMarkdown(source: string): string {
  // Split inline code spans first so markers inside backticks stay literal.
  const parts = source.split(/(`[^`\n]+`)/g);
  return parts.map((part) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return `<code style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:0.9em;background:#f3f4f6;padding:1px 4px;border-radius:3px;">${escapeHtml(part.slice(1, -1))}</code>`;
    }
    let html = escapeHtml(part);
    // Links: [label](url) — stash rendered anchors before emphasis regexes so `_`/`*`/`~` inside
    // URLs cannot be mangled into HTML tags.
    const linkPlaceholders: string[] = [];
    html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => {
      const unescapedUrl = url.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      const safe = safeLinkUrl(unescapedUrl);
      if (safe === undefined) return label;
      const idx = linkPlaceholders.length;
      linkPlaceholders.push(`<a href="${escapeHtml(safe)}" style="color:#1d4ed8;text-decoration:underline;">${label}</a>`);
      return `\u0000LINK${idx}\u0000`;
    });
    // Strong, emphasis, strikethrough.
    html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    html = html.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    html = html.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    html = html.replace(/(^|[^A-Za-z0-9])_([^_\n]+)_(?=[^A-Za-z0-9]|$)/g, "$1<em>$2</em>");
    if (linkPlaceholders.length > 0) {
      html = html.replace(/\u0000LINK(\d+)\u0000/g, (_match, rawIdx: string) => linkPlaceholders[Number(rawIdx)] ?? "");
    }
    return html;
  }).join("");
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  const cells = trimmed.replace(/^\||\|$/g, "").split("|");
  return cells.length >= 1 && cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
}

/** Render escaped HTML body fragments from Markdown without executing or passing through raw HTML. */
export function markdownToHtmlFragment(markdown: string, compact = false): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  const gap = compact ? "8px" : "12px";
  const fontSize = compact ? "14px" : "15px";
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "") {
      i += 1;
      continue;
    }

    // Fenced code block.
    if (/^```/.test(trimmed)) {
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(
        `<pre style="margin:0 0 ${gap};padding:${compact ? "8px 10px" : "12px 14px"};background:#f3f4f6;border:1px solid #e5e7eb;border-radius:6px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:${compact ? "12px" : "13px"};line-height:1.45;"><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`,
      );
      continue;
    }

    // ATX headings.
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch !== null) {
      const level = headingMatch[1]!.length;
      const sizes = compact
        ? ["18px", "16px", "15px", "14px", "13px", "13px"]
        : ["22px", "18px", "16px", "15px", "14px", "14px"];
      const size = sizes[level - 1] ?? fontSize;
      out.push(
        `<h${level} style="margin:${level <= 2 ? (compact ? "12px" : "18px") : gap} 0 ${compact ? "4px" : "8px"};font-size:${size};line-height:1.3;font-weight:700;color:#111827;">${renderInlineMarkdown(headingMatch[2]!)}</h${level}>`,
      );
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      out.push(`<hr style="border:0;border-top:1px solid #e5e7eb;margin:${gap} 0;" />`);
      i += 1;
      continue;
    }

    // Markdown table.
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      const cellPad = compact ? "4px 6px" : "6px 10px";
      const thead = headers
        .map((h) => `<th style="text-align:left;padding:${cellPad};border-bottom:2px solid #d1d5db;font-weight:600;">${renderInlineMarkdown(h)}</th>`)
        .join("");
      const tbody = rows
        .map((row) =>
          `<tr>${row.map((cell) => `<td style="padding:${cellPad};border-bottom:1px solid #e5e7eb;vertical-align:top;">${renderInlineMarkdown(cell)}</td>`).join("")}</tr>`)
        .join("");
      out.push(
        `<table style="border-collapse:collapse;width:100%;margin:0 0 ${gap};font-size:${compact ? "13px" : "14px"};"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`,
      );
      continue;
    }

    // Blockquote.
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(
        `<blockquote style="margin:0 0 ${gap};padding:${compact ? "4px 10px" : "6px 12px"};border-left:3px solid #d1d5db;color:#4b5563;">${quoteLines.map((q) => renderInlineMarkdown(q)).join("<br />")}</blockquote>`,
      );
      continue;
    }

    // Unordered list.
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      out.push(
        `<ul style="margin:0 0 ${gap};padding-left:${compact ? "18px" : "22px"};">${items.map((item) => `<li style="margin:0 0 3px;">${renderInlineMarkdown(item)}</li>`).join("")}</ul>`,
      );
      continue;
    }

    // Ordered list.
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      out.push(
        `<ol style="margin:0 0 ${gap};padding-left:${compact ? "18px" : "22px"};">${items.map((item) => `<li style="margin:0 0 3px;">${renderInlineMarkdown(item)}</li>`).join("")}</ol>`,
      );
      continue;
    }

    // Paragraph (gather contiguous plain lines).
    const para: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrim = cur.trim();
      if (
        curTrim === ""
        || /^```/.test(curTrim)
        || /^#{1,6}\s+/.test(curTrim)
        || /^[-*+]\s+/.test(curTrim)
        || /^\d+\.\s+/.test(curTrim)
        || /^>\s?/.test(curTrim)
        || /^(?:---+|\*\*\*+|___+)$/.test(curTrim)
      ) {
        break;
      }
      para.push(curTrim);
      i += 1;
    }
    if (para.length > 0) {
      out.push(
        `<p style="margin:0 0 ${gap};font-size:${fontSize};line-height:${compact ? "1.45" : "1.6"};">${para.map((p) => renderInlineMarkdown(p)).join("<br />")}</p>`,
      );
    }
  }
  return out.join("\n");
}

function wrapEmailHtml(subject: string, bodyHtml: string, compact: boolean): string {
  const maxWidth = compact ? "520px" : "680px";
  const pad = compact ? "14px 14px" : "24px 28px";
  const fontSize = compact ? "14px" : "15px";
  return [
    "<!doctype html>",
    `<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escapeHtml(subject)}</title></head>`,
    `<body style="margin:0;padding:0;background:#f9fafb;color:#111827;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:${fontSize};line-height:${compact ? "1.45" : "1.6"};">`,
    `<div style="max-width:${maxWidth};margin:0 auto;padding:${pad};background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;">`,
    bodyHtml,
    "</div></body></html>",
  ].join("\n");
}

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

export function renderOutboundEmail(input: {
  readonly subject: string;
  readonly body: string;
  readonly format: "markdown" | "plain";
  readonly compact: boolean;
}): RenderedEmail {
  if (input.format === "plain") {
    return {
      subject: input.subject,
      text: input.body,
    };
  }
  const stripped = stripYamlFrontmatter(input.body);
  const fragment = markdownToHtmlFragment(stripped, input.compact);
  const html = wrapEmailHtml(input.subject, fragment, input.compact);
  return {
    subject: input.subject,
    text: stripped.trim() === "" ? input.body : stripped,
    html,
  };
}

const SKIP_TAGS = new Set(["script", "style", "head", "noscript", "svg", "template", "title", "iframe", "object", "math"]);
const BLOCK_TAGS = new Set([
  "p", "div", "section", "article", "header", "footer", "main", "aside",
  "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "tr", "hr",
]);

/** Safe HTML-to-text extraction using `htmlparser2` (strips scripts/styles, preserves blocks). */
export function htmlToText(html: string): string {
  const chunks: string[] = [];
  let skipDepth = 0;

  const ensureNewline = (): void => {
    const last = chunks.at(-1);
    if (last !== undefined && !last.endsWith("\n")) chunks.push("\n");
  };

  const parser = new Parser({
    onopentag(name) {
      const lower = name.toLowerCase();
      if (SKIP_TAGS.has(lower)) {
        skipDepth += 1;
        return;
      }
      if (skipDepth > 0) return;
      if (lower === "br") {
        chunks.push("\n");
      } else if (lower === "li") {
        ensureNewline();
        chunks.push("- ");
      } else if (BLOCK_TAGS.has(lower)) {
        ensureNewline();
      }
    },
    ontext(text) {
      if (skipDepth > 0) return;
      chunks.push(text);
    },
    onclosetag(name) {
      const lower = name.toLowerCase();
      if (SKIP_TAGS.has(lower)) {
        if (skipDepth > 0) skipDepth -= 1;
        return;
      }
      if (skipDepth > 0) return;
      if (lower === "li" || BLOCK_TAGS.has(lower)) {
        ensureNewline();
      }
    },
  }, { decodeEntities: true });

  parser.write(html);
  parser.end();

  return chunks
    .join("")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

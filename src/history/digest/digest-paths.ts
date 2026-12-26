/**
 * Lexical workspace path checks shared by the digest scope hook and the committed-turn verifier.
 *
 * Scope is SOUL.md, USER.md, memory/**.md (never the legacy MEMORY.md/HISTORY.md) and
 * skills/<name>/SKILL.md. The guard is lexical: it cannot defend against a symlink swapped in after
 * the check.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import { MEMORY_DIR, PROTECTED_MEMORY_NAMES, SAFE_ASCII_NAME } from "../../context/fs-safe.js";
import { isRecord } from "../../shared/transcript.js";

/**
 * Why a workspace-relative path is outside the memory curation scope, or undefined when it is in
 * scope. A naming guard only: it cannot defend against a symlink swapped in after the check.
 */
export function memoryDigestScopeProblem(path: string): string | undefined {
  if (typeof path !== "string" || path.length === 0) return "a workspace-relative path is required";
  if (path.includes("\u0000")) return "the path contains a NUL byte";
  if (path.includes("\\")) return "use forward slashes in a workspace-relative path";
  if (isAbsolute(path)) return "use a workspace-relative path";
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment.length === 0) return "the path has an empty segment";
    if (segment === "." || segment === "..") return "the path has a relative segment";
    if (!SAFE_ASCII_NAME.test(segment)) return "the path has an unsafe segment";
  }
  if (!path.endsWith(".md")) return "only Markdown files are curated";
  const base = segments[segments.length - 1]!;
  if (segments.length === 1) {
    return path === "SOUL.md" || path === "USER.md"
      ? undefined
      : "only SOUL.md, USER.md, memory/**/*.md and skills/<name>/SKILL.md are curated";
  }
  if (segments[0] === MEMORY_DIR) {
    return PROTECTED_MEMORY_NAMES.has(base) ? `${base} is a legacy name and is not curated` : undefined;
  }
  if (segments[0] === "skills") {
    if (segments.length !== 3 || base !== "SKILL.md") return "only skills/<name>/SKILL.md is curated";
    return undefined;
  }
  return "only SOUL.md, USER.md, memory/**/*.md and skills/<name>/SKILL.md are curated";
}

/** Match the execution hook's lexical resolution and containment rules. */
export function mutationPathOf(args: unknown, workspaceRoot: string): string | undefined {
  if (!isRecord(args) || typeof args.path !== "string" || args.path.length === 0) return undefined;
  const root = resolve(workspaceRoot);
  const inside = relative(root, resolve(root, args.path));
  if (inside.length === 0 || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  const path = inside.split(sep).join("/");
  return memoryDigestScopeProblem(path) === undefined ? path : undefined;
}

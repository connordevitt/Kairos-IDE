// KAI-338: pure path parsing and root matching for `file.resolve`.
// Maps chat file links (file:// URIs, absolute paths, ~/ paths, or relative paths)
// to either a normalized relative path or an absolute path while refusing NUL,
// backslashes, non-local file:// hosts, and .git segments.
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { isGitName } from "./paths.js";

export type ParsedLinkPath =
  | { kind: "absolute"; path: string }
  | { kind: "relative"; path: string }
  | { kind: "invalid"; reason: "invalid" | "git" };

export function hasGitSegment(path: string): boolean {
  return path.split("/").some((seg) => seg !== "" && isGitName(seg));
}

/**
 * Strips optional `file://` (localhost or empty host only), percent-decodes,
 * expands leading `~/`, and classifies as absolute or relative.
 */
export function parseLinkPath(raw: string): ParsedLinkPath {
  let value = raw.trim();
  if (value === "" || value.includes("\0") || value.includes("\\")) return { kind: "invalid", reason: "invalid" };
  if (/^file:/i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return { kind: "invalid", reason: "invalid" };
    }
    if (url.protocol !== "file:") return { kind: "invalid", reason: "invalid" };
    if (url.hostname !== "" && url.hostname.toLowerCase() !== "localhost") return { kind: "invalid", reason: "invalid" };
    try {
      value = decodeURIComponent(url.pathname);
    } catch {
      return { kind: "invalid", reason: "invalid" };
    }
    if (value === "" || value.includes("\0") || value.includes("\\")) return { kind: "invalid", reason: "invalid" };
  } else if (value === "~" || value.startsWith("~/")) {
    const home = homedir();
    value = value === "~" ? home : `${home}${value.slice(1)}`;
  }
  if (hasGitSegment(value)) return { kind: "invalid", reason: "git" };
  if (value.startsWith("/")) {
    const trimmed = value.length > 1 ? value.replace(/\/+$/u, "") : value;
    return { kind: "absolute", path: trimmed === "" ? "/" : trimmed };
  }
  if (value.startsWith("/") || isAbsolute(value)) return { kind: "invalid", reason: "invalid" };
  const parts = value.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) return { kind: "invalid", reason: "invalid" };
  if (parts.length === 0) return { kind: "invalid", reason: "invalid" };
  return { kind: "relative", path: parts.join("/") };
}

/** Normalized `/`-separated path of `target` inside `realRoot`, or null if outside (or `.git`). */
export function relativeUnder(realRoot: string, target: string): string | null {
  const rel = relative(realRoot, target);
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  const normalized = sep === "/" ? rel : rel.split(sep).join("/");
  if (hasGitSegment(normalized)) return null;
  return normalized;
}

export type CandidateRoot = {
  root: { kind: "workspace"; agent_id: string } | { kind: "task"; task_id: string } | { kind: "project"; project_id: string } | { kind: "repository"; project_id: string };
  realPath: string;
  /** Lower is higher priority on a tie (context roots before general storage roots). */
  priority: number;
};

/**
 * Picks the most specific root containing `targetReal`: longest realpath wins,
 * then lowest `priority` (context workspace > task > project > repository > other).
 */
export function matchBestRoot(candidates: readonly CandidateRoot[], targetReal: string): { root: CandidateRoot["root"]; path: string } | null {
  let best: { root: CandidateRoot["root"]; path: string; rootLen: number; priority: number } | null = null;
  for (const candidate of candidates) {
    const rel = relativeUnder(candidate.realPath, targetReal);
    if (rel === null) continue;
    const len = candidate.realPath.length;
    if (best === null || len > best.rootLen || (len === best.rootLen && candidate.priority < best.priority)) {
      best = { root: candidate.root, path: rel, rootLen: len, priority: candidate.priority };
    }
  }
  return best === null ? null : { root: best.root, path: best.path };
}

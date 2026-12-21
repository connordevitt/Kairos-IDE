// KAI-193 L7: the starter files Kairos creates by itself, and whether one still says nothing. Every Mac
// makes them, so a starter nobody wrote in must never replace what someone wrote on another Mac.
import { isSeedContent } from "@kairos/context";
import { MATCH_STRATEGIES, defaultStrategyFile, legacyStrategyFile, strategyFilePath } from "@kairos/domain/task-matching";
import type { FileScope } from "./paths.js";

/** The layout's files (M6 section 8), and the task matching defaults in the user folder. */
const STARTER_PATHS: Record<FileScope, ReadonlySet<string>> = {
  user: new Set(["data.md", ...MATCH_STRATEGIES.map((s) => strategyFilePath(s.id))]),
  project: new Set(["plan.md", "prd.md", "data.md", "dashboard.json"]),
  task: new Set(["plan.md", "data.md", "agent-log.md", "context.json"]),
};

export function isStarterPath(scope: FileScope, path: string): boolean {
  return STARTER_PATHS[scope].has(path);
}

/**
 * True when `bytes` are a starter file nobody has written to. `parent` is the version this one was
 * made on. An empty data.md or a default user file counts only without one: with a parent, someone
 * emptied the file or went back to the default, which is an edit like any other.
 */
export function isUntouchedStarter(scope: FileScope, path: string, bytes: Buffer, parent: string | null): boolean {
  if (!isStarterPath(scope, path)) return false;
  if ((scope === "user" || bytes.length === 0) && parent !== null) return false;
  const text = bytes.toString("utf8");
  if (scope === "user" && path !== "data.md") {
    return MATCH_STRATEGIES.some((s) => strategyFilePath(s.id) === path && (text === defaultStrategyFile(s) || text === legacyStrategyFile(s)));
  }
  return isSeedContent(scope, path, text);
}

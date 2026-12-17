// KAI-241: typed wrapper for `file.repo_status` and the Main branch tab's words. No React, so it
// tests under node.
import { formatAge } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import type { ErrorLike } from "./changes-model.js";
import type { DiffEntry } from "./diff-api.js";
import { remoteHost } from "@kairos/domain/host";

export type RepoCommit = { oid: string; subject: string; author: string; committed_at_ms: number };
export type RepoStatus = {
  path: string;
  main_branch: string;
  /** The branch the primary checkout is on; null when detached. */
  checked_out: string | null;
  main_oid: string | null;
  head_oid: string | null;
  /** "origin/main"; null when origin has no such branch. */
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  fetched_at_ms: number | null;
  fetch_error: string | null;
  incoming: RepoCommit[];
  outgoing: RepoCommit[];
  recent: RepoCommit[];
  files: DiffEntry[];
  files_truncated: boolean;
};

export async function readRepoStatus(bridge: KairosBridge, projectId: string, fetch: boolean): Promise<RepoStatus> {
  return (await bridge.ksp.call("file.repo_status", { project_id: projectId, ...(fetch ? { fetch: true } : {}) })) as RepoStatus;
}

/** A fetch this recent is not repeated when the tab shows again; Refresh always fetches. */
export const FETCH_FRESH_MS = 60_000;

export function fetchIsStale(status: Pick<RepoStatus, "fetched_at_ms">, now: number): boolean {
  return status.fetched_at_ms === null || now - status.fetched_at_ms > FETCH_FRESH_MS;
}

export type BranchTone = "success" | "warning" | "muted";

const commits = (n: number) => (n === 1 ? "1 commit" : `${n} commits`);

/** The headline: whether the main branch matches origin. */
export function branchSummary(s: Pick<RepoStatus, "main_branch" | "main_oid" | "upstream" | "ahead" | "behind">): { text: string; tone: BranchTone } {
  if (s.main_oid === null) return { text: `No local ${s.main_branch} branch`, tone: "warning" };
  if (s.upstream === null || s.ahead === null || s.behind === null) return { text: `No origin/${s.main_branch} to compare with`, tone: "muted" };
  if (s.behind > 0 && s.ahead > 0) return { text: `${commits(s.behind)} to pull, ${s.ahead} to push`, tone: "warning" };
  if (s.behind > 0) return { text: `${commits(s.behind)} to pull`, tone: "warning" };
  if (s.ahead > 0) return { text: `${commits(s.ahead)} to push`, tone: "warning" };
  return { text: `Up to date with ${s.upstream}`, tone: "success" };
}

/** How old the comparison with origin is. */
export function checkedLabel(s: Pick<RepoStatus, "upstream" | "fetched_at_ms">, checking: boolean, now: number): string | null {
  if (checking) return "Checking origin…";
  if (s.fetched_at_ms === null) return s.upstream === null ? null : "Origin not checked yet";
  const age = now - s.fetched_at_ms;
  return age < 60_000 ? "Checked just now" : `Checked ${formatAge(age)} ago`;
}

/** Set when the checkout (so Worktree and Docs) is not on the main branch. */
export function checkoutNote(s: Pick<RepoStatus, "main_branch" | "checked_out">): string | null {
  if (s.checked_out === s.main_branch) return null;
  return s.checked_out === null
    ? `The project folder is on a detached commit, so Worktree and Docs may differ from ${s.main_branch}.`
    : `The project folder is on ${s.checked_out}, so Worktree and Docs show that branch, not ${s.main_branch}.`;
}

/** An error as one actionable sentence. */
export function describeRepoError(error: ErrorLike): string {
  if (error.code === "E_NOT_FOUND" && error.details?.["reason"] === "no_repository") return `This project has no repository on this ${remoteHost()}. Add one from the project menu in the task queue.`;
  if (error.code === "E_UNKNOWN_TYPE") return "Kairos's background service is older than this app and cannot read the main branch yet. Worktree and Docs still work.";
  if (error.code === "E_REPO_UNSUPPORTED") return "The project's folder is not a Git repository.";
  return error.message ?? "The main branch could not be read.";
}

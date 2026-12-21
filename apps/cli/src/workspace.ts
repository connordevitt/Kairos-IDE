// `kairos workspace ...` (KAI-088 lane C; M9 sections 7.2 and 7.6): inspect an agent's workspace,
// and the explicit remote commands. Every remote mutation is one journaled command with a receipt,
// so a lost answer is retried with the same command_id and never pushes or opens a PR twice.
import { type Parsed, UsageError } from "./args.js";
import type { Connection } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation, type RunOptions } from "./runner.js";

/** A network round trip (fetch, push, gh) may outlast the 35 s session default; --timeout-ms still overrides. */
export const REMOTE_TIMEOUT_MS = 150_000;

export const WORKSPACE_USAGE = `  kairos workspace inspect --agent <id>
  kairos workspace fetch --agent <id> [--remote <name>]
  kairos workspace push --agent <id> [--remote <name>]
  kairos workspace pr --agent <id> [--remote <name>] [--title <title>] [--body <text>]
  kairos workspace pr-view --agent <id> [--remote <name>]
  kairos workspace remote-delete --agent <id> [--remote <name>]
  kairos project configure-repository <repository_id> --remote-branch-delete on|off`;

export interface WorkspaceDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[]; repeat?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>): Promise<T | ExitCode>;
  mutationFlags: readonly string[];
}

const VERBS: Readonly<Record<string, { type: string; flags: readonly string[] }>> = {
  fetch: { type: "workspace.fetch", flags: ["remote"] },
  push: { type: "workspace.push", flags: ["remote"] },
  pr: { type: "workspace.pr_create", flags: ["remote", "title", "body"] },
  "remote-delete": { type: "workspace.remote_delete", flags: ["remote"] },
};

const short = (oid: unknown) => (typeof oid === "string" ? oid.slice(0, 12) : String(oid));

/** Human lines for a workspace or repository.configure result (also used by `kairos retry`). */
export function workspaceLines(type: string, b: Record<string, unknown>): string[] {
  if (type === "workspace.fetch") {
    const c = b["counts"] as { created: number; updated: number; pruned: number };
    return [`remote      ${String(b["remote"])}`, `refs        ${c.created} created, ${c.updated} updated, ${c.pruned} pruned`, ...((b["updated"] as { ref: string; from: string; to: string }[]).map((u) => `  ${u.ref} ${short(u.from)}..${short(u.to)}`))];
  }
  if (type === "workspace.push") return [`branch      ${String(b["branch"])}`, `remote      ${String(b["remote"])}`, `status      ${String(b["status"])}`, `oid         ${String(b["oid"])}`, `upstream    ${String(b["upstream"])}`];
  if (type === "workspace.pr_create") {
    const pr = b["pr"] as { number: number; url: string; state: string };
    return [`pr          #${pr.number} ${pr.url}`, `state       ${pr.state}`, `created     ${String(b["created"])}`];
  }
  if (type === "workspace.remote_delete") return [`branch      ${String(b["branch"])}`, `remote      ${String(b["remote"])}`, `deleted     ${String(b["deleted"])}`, `lease       ${String(b["expected_oid"])}`];
  if (type === "repository.configure") return [`repository  ${String(b["repository_id"])}`, `remote branch delete  ${b["remote_branch_delete"] === true ? "on" : "off"}`];
  return [];
}

function inspectLines(w: Record<string, unknown>): string[] {
  const dirty = w["dirty"] as { staged: number; unstaged: number; untracked: number; conflicted: number } | null;
  const own = w["ownership"] as { ok: boolean; failed?: string[] };
  return [
    `workspace   ${String(w["workspace_id"])}`,
    `repository  ${String(w["repository_id"])}`,
    `agent       ${String(w["agent_id"])}`,
    `path        ${String(w["path"])}`,
    `branch      ${String(w["branch"])}`,
    `state       ${String(w["state"])}`,
    `ownership   ${own.ok ? "ok" : `failed ${(own.failed ?? []).join(", ")}`}`,
    `head        ${String(w["head_oid"])}`,
    `base        ${String(w["base_oid"])}`,
    `dirty       ${dirty === null ? "n/a" : `${dirty.staged} staged, ${dirty.unstaged} unstaged, ${dirty.untracked} untracked, ${dirty.conflicted} conflicted`}`,
    `ahead       ${String(w["ahead"])}  behind ${String(w["behind"])}  merged ${String(w["merged"])}`,
  ];
}

function agentOf(args: Parsed, verb: string): string {
  if (args.positionals.length || args.rest.length) throw new UsageError(`workspace ${verb} takes flags only`);
  const agent = args.value("agent");
  if (!agent?.trim()) throw new UsageError("--agent is required");
  return agent;
}

export async function workspaceCommand(verb: string | undefined, argv: string[], io: Io, deps: WorkspaceDeps): Promise<ExitCode> {
  if (verb === "inspect" || verb === "pr-view") {
    const args = deps.parse(argv, { value: ["agent", ...(verb === "pr-view" ? ["remote"] : [])] });
    const agent = agentOf(args, verb);
    const type = verb === "inspect" ? "workspace.inspect" : "workspace.pr_view";
    const body = await deps.query(deps.endpointOf(args), io, (c) => c.call(type, { agent_id: agent, ...(args.has("remote") ? { remote: args.value("remote") } : {}) }));
    if (typeof body === "number") return body;
    if (args.has("json")) io.out(`${JSON.stringify(body)}\n`);
    else if (verb === "inspect") io.out(`${inspectLines(body["workspace"] as Record<string, unknown>).join("\n")}\n`);
    else {
      const pr = body["pr"] as { number: number; url: string; state: string; merged: boolean } | null;
      io.out(pr === null ? `no pull request for ${String(body["branch"])}\n` : [`pr          #${pr.number} ${pr.url}`, `state       ${pr.state}`, `merged      ${String(pr.merged)}`, `branch      ${String(body["branch"])}`].join("\n") + "\n");
    }
    return EXIT.ok;
  }
  const entry = verb === undefined ? undefined : VERBS[verb];
  if (entry === undefined) throw new UsageError(`unknown workspace command ${verb ?? "(none)"}`);
  const args = deps.parse(argv, { value: ["agent", ...entry.flags, ...deps.mutationFlags] });
  const body: Record<string, unknown> = { agent_id: agentOf(args, verb!) };
  for (const flag of entry.flags) if (args.has(flag)) body[flag] = args.value(flag);
  const endpoint = deps.endpointOf(args);
  const options = deps.runOptions(args, endpoint);
  if (!args.has("timeout-ms")) options.timeoutMs = REMOTE_TIMEOUT_MS;
  return printResult(io, await runMutation(entry.type, body, options), args.has("json"), (b) => workspaceLines(entry.type, b));
}

/** `kairos project configure-repository <repository_id> --remote-branch-delete on|off`. */
export async function configureRepository(argv: string[], io: Io, deps: WorkspaceDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["remote-branch-delete", ...deps.mutationFlags] });
  if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("project configure-repository needs exactly one repository_id");
  const setting = args.value("remote-branch-delete");
  if (setting !== "on" && setting !== "off") throw new UsageError("--remote-branch-delete must be on or off");
  const endpoint = deps.endpointOf(args);
  const body = { repository_id: args.positionals[0], remote_branch_delete: setting === "on" };
  return printResult(io, await runMutation("repository.configure", body, deps.runOptions(args, endpoint)), args.has("json"), (b) => workspaceLines("repository.configure", b));
}

// KAI-193 L1 (M21 multi-host sync): `kairos sync status|catalog|add|remove` over the Sync group
// (sync.schema.json). status and catalog are queries; add and remove are Mutations with receipts,
// so a lost answer is retried with the same command_id. `sync add` clones a repository, or uses the
// clone already at <path>, only when --repo is given (the installer, M21 section 9); without it, it
// keeps the project's data on this Mac.
import { UsageError } from "./args.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation } from "./runner.js";
import type { WorkspaceDeps } from "./workspace.js";
import { THIS_HOST } from "@kairos/domain/host";

export const SYNC_USAGE = `  kairos sync status [--host <host_id>] [--json]
                                            this ${THIS_HOST} and every peer: online, versions, last sync,
                                            behind-by, clock skew, what needs an update
  kairos sync catalog [--project <project_id>] [--json]
                                            every project, and per ${THIS_HOST}: data kept, repositories cloned
  kairos sync add <project_id> [--repo <origin_url>=<path>]...
                                            keep a project's data on this ${THIS_HOST} ; --repo clones a
                                            repository into <path>, or uses its clone already there
  kairos sync remove <project_id>           stop syncing a project here; drops this ${THIS_HOST}'s copy, never clones`;

type Peer = {
  host_id: string;
  label: string;
  online: boolean;
  app_version: string | null;
  schema_version: number | null;
  last_sync_at: number | null;
  behind_by: number;
  missing_here: number;
  clock_skew_ms: number | null;
  clock_warning: boolean;
  needs_update: string | null;
  protocol_mismatch?: boolean;
  schema_skew?: boolean;
  last_error: string | null;
};

const ago = (at: number | null): string => {
  if (at === null) return "never";
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : new Date(at).toISOString();
};

export function syncLines(type: string, b: Record<string, unknown>): string[] {
  if (type === "sync.project.add") return [`project     ${String(b["project_id"])}`, `kept here   yes`, `snapshot    ${b["snapshot"] === "done" ? "done" : "waits for a peer that keeps it"}`];
  if (type === "sync.project.remove") return [`project     ${String(b["project_id"])}`, `kept here   no (clones untouched)`];
  return [];
}

function statusLines(b: Record<string, unknown>): string[] {
  const host = b["host"] as Record<string, unknown>;
  const peers = b["peers"] as Peer[];
  const pending = (host["pending"] as { reason: string; n: number }[] | undefined) ?? [];
  const lines = [
    `this ${THIS_HOST}    ${String(host["label"])} (${String(host["host_id"])})`,
    `versions    app ${String(host["app_version"])}, schema ${String(host["schema_version"])}, protocol ${String(host["protocol_version"])}`,
    `projects    ${(host["subscriptions"] as string[]).length} kept here${(host["needs_snapshot"] as string[]).length > 0 ? `, ${(host["needs_snapshot"] as string[]).length} waiting for a snapshot` : ""}`,
    ...(pending.length > 0 ? [`waiting     ${pending.map((p) => `${p.n} ${p.reason}`).join(", ")}`] : []),
  ];
  if (peers.length === 0) return [...lines, "peers       none yet"];
  for (const p of peers) {
    const who = p.needs_update === p.host_id ? p.label : `this ${THIS_HOST}`;
    const state = p.needs_update !== null
      ? p.protocol_mismatch === false && p.schema_skew === true
        ? `update available (${who}; still syncing)`
        : `needs update (${who})`
      : p.behind_by + p.missing_here === 0 ? "up to date" : `behind by ${p.behind_by}, missing here ${p.missing_here}`;
    lines.push(
      `peer        ${p.label} (${p.host_id}) ${p.online ? "online" : "offline"}`,
      `            ${state}; last sync ${ago(p.last_sync_at)}; app ${p.app_version ?? "?"}, schema ${p.schema_version ?? "?"}`,
      ...(p.clock_warning ? [`            clock off by ${Math.round((p.clock_skew_ms ?? 0) / 1000)} s`] : []),
      ...(p.last_error !== null ? [`            last error: ${p.last_error}`] : []),
    );
  }
  return lines;
}

function catalogLines(b: Record<string, unknown>): string[] {
  const projects = b["projects"] as { project_id: string; name: string; task_prefix: string | null; hosts: { label: string; subscribed: boolean; online?: boolean; repositories: { origin_url: string; present: boolean }[]; conflicts: number | null }[] }[];
  if (projects.length === 0) return ["no projects"];
  const out: string[] = [];
  for (const p of projects) {
    out.push(`${p.name}${p.task_prefix ? ` (${p.task_prefix})` : ""}  ${p.project_id}`);
    for (const h of p.hosts) {
      const missing = h.repositories.filter((r) => !r.present).length;
      const cell = !h.subscribed ? "not on this device" : missing > 0 ? `data only (${missing} repositories not cloned)` : "installed";
      out.push(`  ${h.label.padEnd(16)} ${cell}${h.conflicts ? `, ${h.conflicts} conflict copies` : ""}${h.online === false ? " (offline)" : ""}`);
    }
  }
  return out;
}

export async function syncCommand(verb: string | undefined, argv: string[], io: Io, deps: WorkspaceDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: [...deps.mutationFlags, "host", "project"], boolean: [], repeat: ["repo"] });
  if (args.rest.length) throw new UsageError("sync does not take a child command after --");
  const endpoint = deps.endpointOf(args);
  const [first, ...more] = args.positionals;
  switch (verb) {
    case "status": {
      if (first !== undefined) throw new UsageError("sync status takes no positional arguments");
      const host = args.value("host");
      const got = await deps.query(endpoint, io, (c) => c.call("sync.status", host === undefined ? {} : { host_id: host }));
      if (typeof got === "number") return got;
      io.out(args.has("json") ? `${JSON.stringify(got)}\n` : `${statusLines(got).join("\n")}\n`);
      return EXIT.ok;
    }
    case "catalog": {
      if (first !== undefined) throw new UsageError("sync catalog takes no positional arguments");
      const project = args.value("project");
      const got = await deps.query(endpoint, io, (c) => c.call("sync.catalog", project === undefined ? {} : { project_id: project }));
      if (typeof got === "number") return got;
      io.out(args.has("json") ? `${JSON.stringify(got)}\n` : `${catalogLines(got).join("\n")}\n`);
      return EXIT.ok;
    }
    case "add": {
      if (first === undefined || more.length > 0) throw new UsageError(`sync add takes one project_id\n${SYNC_USAGE}`);
      const repos = args.values("repo").map((spec) => {
        const at = spec.lastIndexOf("=");
        if (at <= 0 || at === spec.length - 1) throw new UsageError("--repo takes <origin_url>=<path>");
        return { origin_url: spec.slice(0, at), path: spec.slice(at + 1) };
      });
      const body = { project_id: first, ...(repos.length > 0 ? { choices: repos } : {}) };
      const options = deps.runOptions(args, endpoint);
      let result = await runMutation("sync.project.add", body, options);
      // A clone can take minutes: while kairosd says it is still running, keep asking with the same command_id.
      while (!args.has("retries") && result.status === "pending" && result.response?.ok === false && result.response.error.code === "E_IN_PROGRESS") {
        result = await runMutation("sync.project.add", body, { ...options, commandId: result.command_id });
      }
      return printResult(io, result, args.has("json"), (b) => syncLines("sync.project.add", b));
    }
    case "remove": {
      if (first === undefined || more.length > 0) throw new UsageError(`sync remove takes one project_id\n${SYNC_USAGE}`);
      return printResult(io, await runMutation("sync.project.remove", { project_id: first }, deps.runOptions(args, endpoint)), args.has("json"), (b) => syncLines("sync.project.remove", b));
    }
    default:
      throw new UsageError(`unknown sync command ${verb ?? "(none)"}\n${SYNC_USAGE}`);
  }
}

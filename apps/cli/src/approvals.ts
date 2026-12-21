// ECX-030: `kairos agent approvals` lists the permission prompts open on live agents' screens, and
// `kairos agent approve` answers them, for every provider. kairosd reads the screens and types the
// key (services/kairosd/src/approvals/service.ts); the CLI only names which agents.
//
// Approving is the user's decision, so it is for the user's shell and the QChat Orchestrator. In an
// agent's tool shell (KAIROS_REPORT_TOKEN set) `approve` refuses: no agent approves its own or
// another agent's prompt by mistake. That guards against accidents; it is not a security boundary.
import { joinDisplayParts } from "@kairos/domain/format-status";
import { type Parsed, UsageError } from "./args.js";
import type { Connection } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode } from "./errors.js";
import { hostOf } from "./hosts.js";
import { type Io, printResult } from "./render.js";
import { runMutation, type RunOptions } from "./runner.js";

export const APPROVALS_USAGE = `  kairos agent approvals [<agent_id>...] [--task <KEY|task_id>] [--project <id|name>] [--json]
                      permission prompts open on live agents' screens now (Claude, Codex, Copilot,
                      Gemini, Antigravity, Kimi), whatever their state says; no filter lists every one
  kairos agent approve (<agent_id>... | --task <KEY|task_id> | --project <id|name> | --all) [--always] [--risky]
                      approve those prompts: kairosd types the key and checks each prompt closed.
                      --always takes the provider's "don't ask again" option. A destructive command
                      (recursive delete, force push, ...) is held unless you name its agent with --risky`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A bulk approval reads every screen and waits for each prompt to close. */
const ANSWER_TIMEOUT_MS = 120_000;

export interface ApprovalsDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>): Promise<T | ExitCode>;
  findTask(connection: Connection, value: string): Promise<Record<string, unknown>>;
  findProject(connection: Connection, value: string): Promise<Record<string, unknown>>;
  env: NodeJS.ProcessEnv;
  mutationFlags: readonly string[];
}

type Row = Record<string, unknown>;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** The prompt in one line: the command when the dialog marks one, else its text. */
export function promptLine(row: Row): string {
  const detail = String(row["detail"] ?? "").replace(/\s+/g, " ").trim();
  const command = /(?:^|\s)\$ (.+)$/.exec(detail)?.[1];
  return clip(command === undefined ? detail : `$ ${command}`, 200) + (row["truncated"] === true ? " (cut short on screen)" : "");
}
const line = (row: Row): string => joinDisplayParts([String(row["task_key"]), `${String(row["agent_id"])}${row["agent_title"] ? ` "${clip(String(row["agent_title"]), 40)}"` : ""}`, String(row["provider"]), promptLine(row)]);
const unreadableLines = (body: Row): string[] => ((body["unreadable"] ?? []) as Row[]).map((u) => `unreadable  ${joinDisplayParts([String(u["task_key"]), String(u["agent_id"]), String(u["reason"])])}`);

export function listLines(body: Row): string[] {
  const prompts = (body["prompts"] ?? []) as Row[];
  return [
    `${prompts.length} open permission prompt${prompts.length === 1 ? "" : "s"}; ${String(body["scanned"])} live agents read`,
    ...prompts.map((p) => `${p["risk"] ? `held: ${String(p["risk"])}` : "open"}  ${line(p)}`),
    ...unreadableLines(body),
  ];
}

export function answerLines(body: Row): string[] {
  const results = (body["results"] ?? []) as Row[];
  const count = (outcome: string): number => results.filter((r) => r["outcome"] === outcome).length;
  const others = results.length - count("approved") - count("held");
  return [
    `approved ${count("approved")} of ${results.length} open permission prompt${results.length === 1 ? "" : "s"}${count("held") ? `, held ${count("held")}` : ""}${others ? `, not approved ${others}` : ""}; ${String(body["scanned"])} live agents read`,
    ...results.map((r) => `${String(r["outcome"])}${r["note"] ? ` (${String(r["note"])})` : ""}${r["asks_again"] === true ? " (asks again)" : ""}  ${line(r)}`),
    ...(count("held") ? ["held prompts: kairos agent approve <agent_id> --risky"] : []),
    ...unreadableLines(body),
  ];
}

/** The filter the arguments name; agent ids come first, then --task and --project, resolved by kairosd. */
async function filterOf(args: Parsed, endpoint: Endpoint, io: Io, deps: ApprovalsDeps): Promise<Row | ExitCode> {
  const ids = args.positionals;
  if (args.rest.length > 0) throw new UsageError("this command takes no arguments after --");
  for (const id of ids) if (!UUID.test(id)) throw new UsageError(`${JSON.stringify(id)} is not an agent_id; name a task with --task`);
  const filter: Row = ids.length > 0 ? { agent_ids: [...new Set(ids)] } : {};
  const task = args.value("task");
  const project = args.value("project");
  if (task === undefined && project === undefined) return filter;
  return deps.query(endpoint, io, async (c) => ({
    ...filter,
    ...(task === undefined ? {} : { task_id: (await deps.findTask(c, task))["task_id"] }),
    ...(project === undefined ? {} : { project_id: (await deps.findProject(c, project))["project_id"] }),
  }));
}

/**
 * KAI-193 L6: kairosd reads only this Mac's screens, so prompts of agents another Mac runs never show
 * here. For named agents and a named task, say which Mac reads them instead of a silent empty list.
 */
export async function elsewhereLines(c: Connection, filter: Row): Promise<string[]> {
  const ids = (filter["agent_ids"] ?? []) as string[];
  const byHost = new Map<string, string[]>();
  const add = (label: string, agentId: string) => byHost.set(label, [...(byHost.get(label) ?? []), agentId]);
  for (const id of ids) {
    try {
      const host = hostOf((await c.call("agent.get", { agent_id: id }))["agent"] as Row);
      if (host !== null) add(host.label, id);
    } catch { /* an unknown agent is kairosd's to report */ }
  }
  if (typeof filter["task_id"] === "string") {
    try {
      const agents = (((await c.call("task.get", { task_id: filter["task_id"] }))["task"] as Row)["agents"] ?? []) as Row[];
      for (const agent of agents) {
        const host = hostOf(agent);
        if (host !== null && agent["resolution"] == null && !ids.includes(String(agent["agent_id"]))) add(host.label, String(agent["agent_id"]));
      }
    } catch { /* the task's own read failed; the scan above still answered */ }
  }
  return [...byHost].map(([label, agents]) => `elsewhere   ${agents.length === 1 ? `${agents[0]} runs on ${label}; its screen is read there` : `${agents.length} agents run on ${label}; their screens are read there`}: run kairos agent approvals on ${label}`);
}

export async function agentApprovals(argv: string[], io: Io, deps: ApprovalsDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["task", "project"] });
  const endpoint = deps.endpointOf(args);
  const filter = await filterOf(args, endpoint, io, deps);
  if (typeof filter === "number") return filter;
  const read = await deps.query(endpoint, io, async (c) => {
    const body = await c.call("approval.list", filter, ANSWER_TIMEOUT_MS);
    return { body, elsewhere: args.has("json") ? [] : await elsewhereLines(c, filter) };
  });
  if (typeof read === "number") return read;
  io.out(args.has("json") ? `${JSON.stringify(read.body)}\n` : `${[...listLines(read.body), ...read.elsewhere].join("\n")}\n`);
  return EXIT.ok;
}

export async function agentApprove(argv: string[], io: Io, deps: ApprovalsDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["task", "project", ...deps.mutationFlags], boolean: ["all", "always", "risky"] });
  const named = args.positionals.length > 0;
  const scoped = named || args.value("task") !== undefined || args.value("project") !== undefined;
  if (!scoped && !args.has("all")) throw new UsageError("agent approve needs agent ids, --task, --project, or --all");
  if (scoped && args.has("all")) throw new UsageError("use --all alone, or name agents, a task or a project");
  if (args.has("risky") && !named) throw new UsageError("--risky approves destructive commands, so name each agent_id");
  if (deps.env["KAIROS_REPORT_TOKEN"]) throw new UsageError("an agent cannot approve permission prompts; the user or the QChat Orchestrator does. Ask with kairos notify");
  // KAI-227: a project's Orchestrator covers its own project only.
  const chat = deps.env["KAIROS_QCHAT_CONVERSATION"] ?? "";
  if (args.has("all") && chat.startsWith("project:")) throw new UsageError(`this Orchestrator covers one project; use --project ${chat.slice("project:".length)}`);
  const endpoint = deps.endpointOf(args);
  const filter = await filterOf(args, endpoint, io, deps);
  if (typeof filter === "number") return filter;
  const options = deps.runOptions(args, endpoint);
  // KAI-193 L6: named agents another Mac runs are approved on that Mac; say so before the answer.
  const elsewhere = named ? await deps.query(endpoint, io, (c) => elsewhereLines(c, filter)) : [];
  if (Array.isArray(elsewhere) && elsewhere.length > 0) io.err(`${elsewhere.map((l) => l.replace("approvals on", "approve on")).join("\n")}\n`);
  const result = await runMutation("approval.answer", { ...filter, ...(scoped ? {} : { all: true }), choice: args.has("always") ? "always" : "once", ...(args.has("risky") ? { risky: true } : {}) },
    { ...options, timeoutMs: options.timeoutMs ?? ANSWER_TIMEOUT_MS });
  return printResult(io, result, args.has("json"), answerLines);
}

// `kairos peer ...` (KAI-193 lane L2; M21 section 6): sync with the user's other Macs. The switch,
// the GitHub account, the members and candidates, joining with a six-digit code, approving or
// denying a join on a member Mac, and revocation. Changes are journaled mutations with receipts
// like every other CLI command.
import { uuidv7 } from "@kairos/storage";
import { type Parsed, UsageError } from "./args.js";
import type { Connection } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Activity, activityLine, readActivity } from "./hosts.js";
import { type Io, printResult } from "./render.js";
import { runMutation, type RunOptions } from "./runner.js";
import { THIS_HOST } from "@kairos/domain/host";

export const PEER_USAGE = `  kairos peer list [--refresh] [--json]
  kairos peer enable | disable
  kairos peer keep-evidence on | off
  kairos peer github [--json]
  kairos peer join <host-id>
  kairos peer approve <join-id>
  kairos peer deny <join-id>
  kairos peer revoke <host-id>`;

export interface PeerDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[]; repeat?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>): Promise<T | ExitCode>;
  mutationFlags: readonly string[];
  /** For tests: what `peer link-setup` reads. */
  stdin?: AsyncIterable<string | Uint8Array> | undefined;
}

const MAX_SETUP = 4_096;

async function readSetup(stdin: AsyncIterable<string | Uint8Array>): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.from(chunk as Uint8Array);
    if ((size += bytes.length) > MAX_SETUP) break;
    chunks.push(bytes);
  }
  try {
    const { password, github, from } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    return { password, github, from };
  } catch {
    // Never the text itself: it holds a password.
    throw new UsageError("peer link-setup reads its settings from standard input; kairos node link runs it");
  }
}

type Github = { state: string; login: string | null; user_id: number | null; guidance: string | null };
type Member = { host_id: string; label: string; self: boolean; revoked_at: string | null; online: boolean | null; connected: boolean };
type Candidate = { host_id: string; label: string; dns_name: string; same_account: boolean; member: boolean; peer_set_id: string | null };
type Join = { join_id: string; direction: string; host_id: string; label: string; member_label: string; code: string; state: string; expires_at: string };
type Sync = { enabled: boolean; available: boolean; note: string | null; host_id: string | null; label: string; peer_set_id: string | null; remote_phase: string; keep_all_evidence?: boolean };

export function githubLines(g: Github): string[] {
  return g.state === "signed_in" ? [`github      ${String(g.login)} (${String(g.user_id)})`] : [`github      ${g.state}`, ...(g.guidance === null ? [] : [`  ${g.guidance}`])];
}

export function syncLines(s: Sync): string[] {
  return [
    `sync        ${s.enabled ? "on" : "off"}${s.available ? "" : " (not available yet)"}  remote access ${s.remote_phase}`,
    `this mac    ${s.label}  ${s.host_id ?? "-"}`,
    `peer set    ${s.peer_set_id ?? "-"}`,
    `evidence    ${s.keep_all_evidence ? "keep all" : "recent only"}`,
    ...(s.note === null ? [] : [`  ${s.note}`]),
  ];
}

export function joinLines(j: Join): string[] {
  const who = j.direction === "in" ? `${j.label} wants to join` : `asked ${j.member_label}`;
  return [`join        ${j.join_id}  ${who}  code ${j.code}  ${j.state}${j.state === "pending" ? ` until ${j.expires_at}` : ""}`];
}

/** KAI-193 L6: `activity` (live agents and open attention per host_id, "" for this Mac) adds a line under each live member. */
export function listLines(b: Record<string, unknown>, activity: ReadonlyMap<string, Activity> | null = null): string[] {
  const members = (b["members"] as Member[]).flatMap((m) => {
    const line = `member      ${m.host_id}  ${m.label}${m.self ? ` (this ${THIS_HOST})` : ""}  ${m.revoked_at !== null ? `revoked ${m.revoked_at}` : m.self ? "" : m.connected ? "connected" : m.online === false ? "offline" : "not connected"}`.trimEnd();
    return activity === null || m.revoked_at !== null ? [line] : [line, activityLine(activity.get(m.self ? "" : m.host_id))];
  });
  const candidates = (b["candidates"] as Candidate[]).filter((c) => !c.member).map((c) => `candidate   ${c.host_id}  ${c.label}  ${c.dns_name}  ${c.same_account ? "same GitHub account" : "other GitHub account"}`);
  return [...syncLines(b["sync"] as Sync), ...githubLines(b["github"] as Github), ...members, ...candidates, ...(b["joins"] as Join[]).filter((j) => j.state === "pending").flatMap(joinLines)];
}

/** Result lines for peer mutations (also `kairos retry`). */
export function peerLines(type: string, b: Record<string, unknown>): string[] {
  if (type === "peer.configure") return syncLines(b["sync"] as Sync);
  if (type === "peer.join_request" || type === "peer.join_approve" || type === "peer.join_deny") {
    const lines = joinLines(b["join"] as Join);
    if (type === "peer.join_request" && (b["join"] as Join).state === "pending") lines.push(`Check that the other ${THIS_HOST} shows the same code, then approve it there.`);
    return lines;
  }
  if (type === "peer.revoke") {
    const m = b["member"] as Member | undefined;
    return m === undefined ? [] : [`member      ${m.host_id}  ${m.label}  revoked ${String(m.revoked_at)}`];
  }
  return [];
}

export async function peerCommand(verb: string | undefined, argv: string[], io: Io, deps: PeerDeps): Promise<ExitCode> {
  if (verb === "list" || verb === "github") {
    const args = deps.parse(argv, { boolean: verb === "list" ? ["refresh"] : [] });
    if (args.positionals.length || args.rest.length) throw new UsageError(`peer ${verb} takes flags only`);
    const read = await deps.query(deps.endpointOf(args), io, async (c) => {
      if (verb !== "list") return { body: await c.call("peer.github", {}), activity: null };
      const body = await c.call("peer.list", args.has("refresh") ? { refresh: true } : {});
      // KAI-193 L6: one place to look: each Mac's live agents and open attention, from this Mac's merged lists.
      return { body, activity: await readActivity(c) };
    });
    if (typeof read === "number") return read;
    const { body, activity } = read;
    const lines = verb === "list" ? listLines(body, activity) : githubLines(body["github"] as Github);
    const json = activity === null ? body : { ...body, activity: Object.fromEntries([...activity].map(([host, a]) => [host === "" ? "this" : host, a])) };
    io.out(args.has("json") ? `${JSON.stringify(json)}\n` : `${lines.join("\n")}\n`);
    return EXIT.ok;
  }
  // KAI-191: the linking Mac runs this here over SSH. Its password comes on stdin, never as an argument.
  if (verb === "link-setup") {
    const args = deps.parse(argv, {});
    if (args.positionals.length || args.rest.length) throw new UsageError("peer link-setup takes flags only");
    const setup = await readSetup(deps.stdin ?? process.stdin);
    const answer = await deps.query(deps.endpointOf(args), io, (c) => c.call("peer.link_setup", { command_id: uuidv7(), ...setup }));
    if (typeof answer === "number") return answer;
    io.out(`${JSON.stringify(answer)}\n`);
    return EXIT.ok;
  }
  const mutations: Record<string, { type: string; field: string | null; extra?: Record<string, unknown> }> = {
    enable: { type: "peer.configure", field: null, extra: { enabled: true } },
    disable: { type: "peer.configure", field: null, extra: { enabled: false } },
    "keep-evidence": { type: "peer.configure", field: "on|off" },
    join: { type: "peer.join_request", field: "host_id" },
    approve: { type: "peer.join_approve", field: "join_id" },
    deny: { type: "peer.join_deny", field: "join_id" },
    revoke: { type: "peer.revoke", field: "host_id" },
  };
  const spec = verb === undefined ? undefined : mutations[verb];
  if (spec === undefined) throw new UsageError(`unknown peer command ${verb ?? "(none)"}`);
  const args = deps.parse(argv, { value: [...deps.mutationFlags] });
  const want = spec.field === null ? 0 : 1;
  if (args.positionals.length !== want || args.rest.length) throw new UsageError(spec.field === null ? `peer ${verb} takes flags only` : `peer ${verb} needs exactly one ${spec.field.replace("_", "-")}`);
  const body: Record<string, unknown> = { ...spec.extra };
  if (spec.field === "on|off") {
    const value = args.positionals[0];
    if (value !== "on" && value !== "off") throw new UsageError("peer keep-evidence takes on or off");
    body["keep_all_evidence"] = value === "on";
  } else if (spec.field !== null) body[spec.field] = args.positionals[0];
  const endpoint = deps.endpointOf(args);
  return printResult(io, await runMutation(spec.type, body, deps.runOptions(args, endpoint)), args.has("json"), (b) => peerLines(spec.type, b));
}

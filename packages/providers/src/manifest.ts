// M8 section 7.3: the runtime capability manifest. One entry per provider, version range, and OS,
// versioned in packages/providers/manifest/*.json. KAI-026's evidence model: every leaf is a Fact
// with an evidence state, and only verified facts gate a feature (rule 1, "unknown stays unknown").
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { waitReasonsFor } from "./wait-reasons.js";
import type { PermissionMode } from "@kairos/domain/agent-permissions";
import { isRuntimeState, statusPolicy, type PolicyOverrides, type RuntimeState, type StatusPolicy, type StatusSource } from "@kairos/domain";

export const EVIDENCE_STATES = ["verified-source", "verified-local", "documented", "inferred", "reported", "unknown"] as const;
export type EvidenceState = (typeof EVIDENCE_STATES)[number];

export interface Fact<T> {
  value: T | "unknown";
  state: EvidenceState;
  /** URL, or path:line at the pinned provider commit, or the local command that showed it. */
  source?: string;
  /** Required for unknown, inferred, and reported facts: what settles it. */
  settle_by?: string;
  note?: string;
}

export type Os = "macos" | "windows" | "linux";

export interface StatusSourceEntry {
  kind: StatusSource;
  rank: number;
  available: Fact<boolean>;
  maps_to_runtime_states: Fact<Record<string, RuntimeState>>;
  expiry_seconds: Fact<number>;
  preconditions: Fact<string[]>;
}

export interface ManifestEntry {
  provider: string;
  adapter: "full" | "generic-pty";
  version_range: string;
  os: Os;
  version_probe: Fact<string[]>;
  launch: {
    supported: Fact<boolean>;
    argv_template: Fact<string[]>;
    forbidden_flags: Fact<string[]>;
    prerequisites: Fact<string[]>;
    /** KAI-026 draft 3.2 fields that the Codex launch spec reads one by one. */
    cwd_flag: Fact<string>;
    config_flag: Fact<string>;
    /** Config key which injects selected context into the provider, when verified for this version. */
    context_config_key?: Fact<string>;
    /** Flag that takes the selected context's file path (Claude's --append-system-prompt-file), when verified. */
    context_file_flag?: Fact<string>;
    sandbox_flag: Fact<string>;
    sandbox_mode: Fact<string>;
    approval_flag: Fact<string>;
    approval_policy: Fact<string>;
    no_alt_screen_flag: Fact<string>;
    /** The provider's home variable, inherited into the fresh environment so the user's login and settings stay visible. */
    home_env: Fact<string>;
    /**
     * What keeps a run one plain TUI whatever the user saved: flags and per-run settings. Antigravity 1.6's
     * shared server outlives the pane, and its Agent View hides the prompt; 1.5 refuses both settings.
     */
    standalone?: Fact<{ flags: string[]; settings: Record<string, unknown> }>;
    /** Flags per provider-specific agent permission mode, from the CLI's own help. */
    permission_modes?: Fact<Partial<Record<PermissionMode, string[]>>>;
  };
  identity: {
    conversation_id_sources: Fact<string[]>;
    id_in_child_env: Fact<string | null>;
    transcript_path_pattern: Fact<string>;
    /** The rollout's `session_meta.payload.id` is the thread id (KAI-026 draft 3.3). Gates binding from the rollout. */
    rollout_session_meta_is_thread_id: Fact<boolean>;
  };
  status_sources: StatusSourceEntry[];
  resume: { supported: Fact<boolean>; by: Fact<"conversation_id" | "relaunch">; argv_template: Fact<string[]> };
  approvals: { waiting_observable_via: Fact<string[]>; answer_in_terminal: Fact<boolean> };
  sandbox: { available: Fact<boolean>; modes: Fact<string[]>; default_mode: Fact<string> };
  hooks: {
    kairos_policy: Fact<"enabled" | "gated" | "none">;
    /** How a Kairos-owned hook travels in argv (`-c hooks.<Event>=…`). Unknown until live test E1. */
    config_override_shape: Fact<string>;
    /** Whether a sandboxed agent can reach the Kairos sink or list argv (forgery reach). Live test E3. */
    sandbox_reaches_sink: Fact<boolean>;
    /**
     * KAI-105 Claude Esc rule: whether a hook reports a user interrupt (Codex: Interrupt). A verified `false` lets a
     * newer transcript turn end supersede the hook's differing proposal (M8 section 8.2).
     */
    reports_interrupt?: Fact<boolean>;
  };
  /**
   * KAI-026 amendment A1, approved as conditional: the provider's structured stream may rank above
   * hooks only once `tui_thread_subscription` is verified (live test E5). Until then it is not a source.
   */
  structured_stream: { tui_thread_subscription: Fact<boolean> };
  reviewed: { by_task: string; at: string };
}

/** Rule 1: only verified facts gate a feature. Documented ones stay off until their live test passes. */
export function gates<T>(fact: Fact<T> | undefined): fact is Fact<T> & { value: T } {
  return fact !== undefined && fact.value !== "unknown" && (fact.state === "verified-source" || fact.state === "verified-local");
}

/** A fact's value when it gates, else null. Never a guess. */
export const gatedValue = <T>(fact: Fact<T> | undefined): T | null => (gates(fact) ? fact.value : null);

const NEEDS_SETTLE: readonly EvidenceState[] = ["unknown", "inferred", "reported"];

function isFact(value: unknown): value is Fact<unknown> {
  return typeof value === "object" && value !== null && "state" in value && "value" in value;
}

/** Problems with an entry's evidence; a shipped entry must have none. */
export function manifestProblems(entry: ManifestEntry): string[] {
  const problems: string[] = [];
  const visit = (node: unknown, path: string) => {
    if (isFact(node)) {
      if (!(EVIDENCE_STATES as readonly unknown[]).includes(node.state)) problems.push(`${path}: unknown evidence state ${String(node.state)}`);
      if (node.value === "unknown" && node.state !== "unknown") problems.push(`${path}: value unknown but state ${node.state}`);
      if (node.state === "unknown" && node.value !== "unknown") problems.push(`${path}: state unknown but a value is given`);
      if (NEEDS_SETTLE.includes(node.state) && !node.settle_by) problems.push(`${path}: ${node.state} needs settle_by`);
      if ((node.state === "verified-source" || node.state === "verified-local" || node.state === "documented") && !node.source) problems.push(`${path}: ${node.state} needs a source`);
      return;
    }
    if (Array.isArray(node)) node.forEach((child, i) => visit(child, `${path}[${i}]`));
    else if (typeof node === "object" && node !== null) for (const [k, v] of Object.entries(node)) visit(v, path ? `${path}.${k}` : k);
  };
  visit({ ...entry, provider: undefined, adapter: undefined, version_range: undefined, os: undefined, reviewed: undefined }, "");
  for (const source of entry.status_sources) {
    const map = source.maps_to_runtime_states.value;
    if (map !== "unknown") for (const [k, v] of Object.entries(map)) if (!isRuntimeState(v)) problems.push(`status_sources.${source.kind}.${k}: ${v} is not a runtime state`);
  }
  if (!parseRange(entry.version_range)) problems.push(`version_range ${entry.version_range} is not ">=a.b.c <x.y.z" or "*"`);
  return problems;
}

// ---------------------------------------------------------------- version ranges

type Semver = [number, number, number];
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseSemver(text: string): Semver | null {
  const m = SEMVER.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const cmp = (a: Semver, b: Semver) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function parseRange(range: string): { lo: Semver | null; hi: Semver | null } | null {
  if (range.trim() === "*") return { lo: null, hi: null };
  const m = /^>=(\S+)\s+<(\S+)$/.exec(range.trim());
  if (!m) return null;
  const lo = parseSemver(m[1]!);
  const hi = parseSemver(m[2]!);
  return lo && hi ? { lo, hi } : null;
}

export function inRange(version: string, range: string): boolean {
  const v = parseSemver(version);
  const r = parseRange(range);
  if (!v || !r) return false;
  return (r.lo === null || cmp(v, r.lo) >= 0) && (r.hi === null || cmp(v, r.hi) < 0);
}

// ---------------------------------------------------------------- loading and selection

export const MANIFEST_DIR = fileURLToPath(new URL("../manifest/", import.meta.url));

export function loadManifest(dir: string = MANIFEST_DIR): ManifestEntry[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as ManifestEntry);
}

/** The entry for this provider, version, and OS, or null when none covers it (rule 2). */
export function selectEntry(entries: readonly ManifestEntry[], provider: string, version: string | null, os: Os): ManifestEntry | null {
  return entries.find((e) => e.provider === provider && e.os === os && (e.version_range === "*" || (version !== null && inRange(version, e.version_range)))) ?? null;
}

/** The versions a provider's reviewed entries cover on this OS, in words: "1.5.30 to 1.6.0". Adjoining ranges join. */
export function reviewedVersions(entries: readonly ManifestEntry[], provider: string, os: Os): string {
  const ranges = entries.filter((e) => e.provider === provider && e.os === os).map((e) => parseRange(e.version_range))
    .flatMap((r) => (r?.lo && r.hi ? [{ lo: r.lo, hi: r.hi }] : [])).sort((a, b) => cmp(a.lo, b.lo));
  const joined: { lo: Semver; hi: Semver }[] = [];
  for (const r of ranges) {
    const before = joined.at(-1);
    if (before === undefined || cmp(r.lo, before.hi) > 0) joined.push(r);
    else if (cmp(r.hi, before.hi) > 0) before.hi = r.hi;
  }
  const text = joined.map(({ lo, hi }) => {
    if (hi[2] === 0) return `${lo.join(".")} or later, before ${hi.join(".")}`;
    const last = [hi[0], hi[1], hi[2] - 1].join(".");
    return cmp(lo, parseSemver(last)!) === 0 ? last : `${lo.join(".")} to ${last}`;
  });
  return text.join(" and ") || "none";
}

let reviewed: ManifestEntry[] | null = null;

/**
 * KAI-159 lane 1: the resume facts to use for a session recorded under `recorded`. A runtime records
 * its manifest entry at launch, and resume reads it later; when review has since verified resume for
 * the same provider, OS and version range (Claude and Kimi moved from relaunch to resume by
 * conversation id), the reviewed resume facts apply. Every other recorded fact stays as launched.
 */
export function reviewedResumeEntry(recorded: ManifestEntry, entries?: readonly ManifestEntry[]): ManifestEntry {
  if (recorded.adapter !== "full") return recorded;
  const all = entries ?? (reviewed ??= loadManifest());
  const now = all.find((e) => e.provider === recorded.provider && e.os === recorded.os && e.version_range === recorded.version_range && e.adapter === "full");
  if (now === undefined || !gates(now.resume.supported) || now.resume.supported.value !== true || gatedValue(now.resume.by) !== "conversation_id") return recorded;
  return { ...recorded, resume: now.resume };
}

const unknownFact = <T>(settle_by: string): Fact<T> => ({ value: "unknown", state: "unknown", settle_by });

/**
 * Rule 2: a version outside every range. Every field is unknown except the process source, which
 * is Kairos's own (M2). The agent runs with generic-adapter behavior, and its header says so.
 */
export function unknownEntry(provider: string, version: string | null, os: Os): ManifestEntry {
  const settle = `review a manifest entry covering ${provider} ${version ?? "(no version)"} on ${os}`;
  const u = <T>() => unknownFact<T>(settle);
  const kairos = { state: "verified-local" as const, source: "M2 kairos-pty host events, Kairos-owned" };
  return {
    provider,
    adapter: "generic-pty",
    version_range: version ?? "*",
    os,
    version_probe: u(),
    launch: { supported: u(), argv_template: u(), forbidden_flags: u(), prerequisites: u(), cwd_flag: u(), config_flag: u(), context_config_key: u(), sandbox_flag: u(), sandbox_mode: u(), approval_flag: u(), approval_policy: u(), no_alt_screen_flag: u(), home_env: u() },
    identity: { conversation_id_sources: u(), id_in_child_env: u(), transcript_path_pattern: u(), rollout_session_meta_is_thread_id: u() },
    status_sources: [
      { kind: "hook", rank: 4, available: u(), maps_to_runtime_states: u(), expiry_seconds: u(), preconditions: u() },
      { kind: "transcript", rank: 3, available: u(), maps_to_runtime_states: u(), expiry_seconds: u(), preconditions: u() },
      { kind: "process", rank: 2, available: { value: true, ...kairos }, maps_to_runtime_states: { value: {}, ...kairos }, expiry_seconds: { value: 5, state: "inferred", source: "M8 section 8.2", settle_by: "outline 4.3 re-baseline" }, preconditions: { value: [], ...kairos } },
      { kind: "heuristic", rank: 1, available: u(), maps_to_runtime_states: u(), expiry_seconds: u(), preconditions: u() },
    ],
    resume: { supported: u(), by: u(), argv_template: u() },
    approvals: { waiting_observable_via: u(), answer_in_terminal: u() },
    sandbox: { available: u(), modes: u(), default_mode: u() },
    hooks: { kairos_policy: u(), config_override_shape: u(), sandbox_reaches_sink: u() },
    structured_stream: { tui_thread_subscription: u() },
    reviewed: { by_task: "none", at: "never" },
  };
}

/** Kairos hooks change state only when the policy is `enabled` and that fact is verified (M8-C14). */
export function hookPolicy(entry: ManifestEntry): "enabled" | "gated" | "none" {
  const policy = entry.hooks.kairos_policy;
  if (policy.value === "none") return "none";
  return policy.value === "enabled" && gates(policy) ? "enabled" : "gated";
}

/**
 * The status engine's policy for this entry. A source ranks only when its `available` fact gates;
 * a hook source also needs the hook policy enabled. Expiries override the section 8.2 defaults
 * only when verified (rule 4 read with rule 1).
 */
export function statusPolicyFor(entry: ManifestEntry): StatusPolicy {
  const overrides: PolicyOverrides = {};
  for (const kind of ["hook", "transcript", "process", "heuristic"] as const) {
    const source = entry.status_sources.find((s) => s.kind === kind);
    let enabled = source !== undefined && gates(source.available) && source.available.value === true;
    if (kind === "hook" && entry.adapter === "full" && hookPolicy(entry) !== "enabled") enabled = false;
    // The process source is Kairos's own and never depends on the provider.
    if (kind === "process") enabled = true;
    const expiry = gatedValue(source?.expiry_seconds);
    overrides[kind] = { enabled, ...(expiry !== null ? { expiry_seconds: expiry } : {}) };
  }
  // KAI-105: the adapter's wait-reason map labels a waiting_input view Idle or Question (M8 section 8.5).
  const policy = { ...statusPolicy(overrides), waitReasons: waitReasonsFor(entry.provider) };
  const interrupt = entry.hooks.reports_interrupt;
  return gates(interrupt) && interrupt.value === false ? { ...policy, transcriptTurnEndSupersedesHook: true } : policy;
}

/** The provider-state map the status engine applies (section 8.3 rule 6), from verified sources only. */
export function stateMapFor(entry: ManifestEntry): Record<string, RuntimeState> {
  const map: Record<string, RuntimeState> = {};
  for (const source of entry.status_sources) {
    const value = gatedValue(source.maps_to_runtime_states);
    if (value !== null) Object.assign(map, value);
  }
  return map;
}

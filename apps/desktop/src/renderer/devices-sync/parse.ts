// KAI-193 L4: lenient readers from KSP bodies to the view model. Each reader takes
// `unknown`, keeps what it recognizes, and drops what it does not, so a row whose shape
// grows (or a field another lane has not shipped yet) never breaks the screen.
import type {
  CatalogHost, CatalogProject, Cell, CellKind, ConflictFile, DevicePlatform, GithubState, Host, JoinableSet, MyJoin, PendingJoin, Peers,
  PhoneDevice, ProposedRepo, Repository, SyncPhase, SyncStatus,
} from "./types.js";

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

/** L2's sync.remote_phase values ("paused" is the screen's own, from a version difference). */
const PHASES: readonly SyncPhase[] = ["off", "starting", "on", "degraded", "stopping"];
/** kairosd's names for cell states; "not_installed" and "not_here" both mean Not on this device. */
const CELL_KINDS: Readonly<Record<string, CellKind>> = {
  up_to_date: "up_to_date", syncing: "syncing", data_only: "data_only", not_installed: "not_here", not_here: "not_here",
  conflict: "conflict", needs_update: "needs_update", offline: "offline",
};

export function emptyCell(kind: CellKind): Cell {
  return { kind, syncedAt: null, pendingChanges: 0, pendingBytes: 0, conflicts: 0, updateHost: null, lastSeenAt: null, behindBy: null, via: null };
}

export function inferPlatform(label: string, explicit: unknown): DevicePlatform | null {
  if (explicit === "iphone" || explicit === "ipad" || explicit === "android" || explicit === "browser") return explicit;
  if (/iphone/i.test(label)) return "iphone";
  if (/ipad/i.test(label)) return "ipad";
  if (/android/i.test(label)) return "android";
  if (/browser/i.test(label)) return "browser";
  return null;
}

function parseHost(v: unknown): Host | null {
  const r = rec(v);
  const hostId = str(r?.["host_id"]);
  if (r === null || hostId === null) return null;
  return {
    hostId,
    kind: bool(r["self"]) === true ? "this" : "mac",
    label: str(r["label"]) ?? "Device",
    model: str(r["model"]),
    online: bool(r["online"]),
    lastSeenAt: str(r["last_seen_at"]),
    kairosVersion: str(r["kairos_version"]),
    schemaVersion: num(r["schema_version"]),
    syncProtocol: num(r["sync_protocol"]),
    githubLogin: str(r["github_login"]),
    lastSyncAt: str(r["last_sync_at"]),
    behindBy: num(r["behind_by"]),
    clockSkewMs: num(r["clock_skew_ms"]),
    pairedWith: null,
  };
}

function parseCell(v: unknown): [string, Cell] | null {
  const r = rec(v);
  const hostId = str(r?.["host_id"]);
  const kind = CELL_KINDS[str(r?.["state"]) ?? ""];
  if (r === null || hostId === null || kind === undefined) return null;
  return [hostId, {
    kind,
    syncedAt: str(r["synced_at"]),
    pendingChanges: num(r["pending_changes"]) ?? 0,
    pendingBytes: num(r["pending_bytes"]) ?? 0,
    conflicts: num(r["conflicts"]) ?? 0,
    updateHost: str(r["update_host"]),
    lastSeenAt: str(r["last_seen_at"]),
    behindBy: num(r["behind_by"]),
    via: null,
  }];
}

/** `sync.status`. Null when the body is not a status at all. */
export function parseSyncStatus(body: unknown): SyncStatus | null {
  const r = rec(body);
  if (r === null || (!Array.isArray(r["hosts"]) && !Array.isArray(r["projects"]))) return null;
  const hosts = arr(r["hosts"]).map(parseHost).filter((h): h is Host => h !== null);
  const cells = new Map<string, Map<string, Cell>>();
  for (const p of arr(r["projects"])) {
    const pr = rec(p);
    const projectId = str(pr?.["project_id"]);
    if (pr === null || projectId === null) continue;
    const row = new Map<string, Cell>();
    for (const c of arr(pr["cells"])) {
      const parsed = parseCell(c);
      if (parsed !== null) row.set(parsed[0], parsed[1]);
    }
    cells.set(projectId, row);
  }
  return { hostId: str(r["host_id"]), pendingChanges: num(r["pending_changes"]) ?? 0, hosts, cells };
}

function parseRepo(v: unknown): Repository | null {
  const r = rec(v);
  const originUrl = str(r?.["origin_url"]);
  if (r === null || originUrl === null) return null;
  return { originUrl, path: str(r["path"]), mainHead: str(r["main_head"]), ahead: num(r["ahead"]), behind: num(r["behind"]) };
}

function parseCatalogHost(v: unknown): CatalogHost | null {
  const r = rec(v);
  const hostId = str(r?.["host_id"]);
  if (r === null || hostId === null) return null;
  return {
    hostId, installed: bool(r["installed"]) ?? false,
    repositories: arr(r["repositories"]).map(parseRepo).filter((x): x is Repository => x !== null),
    runningAgents: num(r["running_agents"]) ?? 0,
  };
}

/** `sync.catalog`: every project any member holds, with each host's repositories. */
export function parseCatalog(body: unknown): CatalogProject[] | null {
  const r = rec(body);
  if (r === null || !Array.isArray(r["projects"])) return null;
  const out: CatalogProject[] = [];
  for (const p of r["projects"]) {
    const pr = rec(p);
    const projectId = str(pr?.["project_id"]);
    if (pr === null || projectId === null) continue;
    out.push({
      projectId, name: str(pr["name"]) ?? "Untitled project", prefix: str(pr["prefix"]),
      hosts: arr(pr["hosts"]).map(parseCatalogHost).filter((x): x is CatalogHost => x !== null),
    });
  }
  return out;
}

/** L2's GithubAccount, bare or wrapped as `peer.github` answers it ({ github: {...} }). */
export function parseGithub(body: unknown): GithubState | null {
  const outer = rec(body);
  const r = rec(outer?.["github"]) ?? outer;
  if (r === null || typeof r["state"] !== "string") return null;
  const state = r["state"];
  const known = state === "signed_in" || state === "signed_out" || state === "missing" || state === "failed" ? state : "unknown";
  return { state: known, login: str(r["login"]), guidance: str(r["guidance"]) };
}

const JOIN_STATES = ["pending", "approved", "denied", "expired"] as const;

/** One L2 PeerJoin as this Mac's own join. */
function parseMyJoin(v: unknown): MyJoin | null {
  const j = rec(v);
  const joinId = str(j?.["join_id"]);
  const code = str(j?.["code"]);
  if (j === null || joinId === null || code === null) return null;
  const state = JOIN_STATES.find((s) => s === j["state"]) ?? "pending";
  return { joinId, code, state, memberLabel: str(j["member_label"]) };
}

/** L2's `peer.list` (packages/ksp/schema/ksp/v1/peer.schema.json). */
export function parsePeers(body: unknown): Peers | null {
  const r = rec(body);
  if (r === null || rec(r["sync"]) === null) return null;
  // L2's own definition (peer.state.member): this Mac's set has another live member.
  const member = arr(r["members"]).some((m) => { const x = rec(m); return x !== null && x["self"] !== true && x["revoked_at"] == null; });
  const groups = new Map<string, JoinableSet>();
  for (const v of arr(r["candidates"])) {
    const c = rec(v);
    const peerSetId = str(c?.["peer_set_id"]);
    const label = str(c?.["label"]);
    if (c === null || peerSetId === null || label === null || c["same_account"] !== true || c["member"] === true) continue;
    const set = groups.get(peerSetId) ?? { peerSetId, hosts: [], githubLogin: null };
    set.hosts.push(label);
    groups.set(peerSetId, set);
  }
  const pendingJoins = arr(r["pending_joins"]).flatMap((v): PendingJoin[] => {
    const j = rec(v);
    const joinId = str(j?.["join_id"]);
    const code = str(j?.["code"]);
    if (j === null || joinId === null || code === null || (j["state"] !== undefined && j["state"] !== "pending")) return [];
    return [{ joinId, attentionId: str(j["attention_id"]), hostId: str(j["host_id"]) ?? "", label: str(j["label"]) ?? "A device", model: str(j["model"]), code, requestedAt: str(j["created_at"]) }];
  });
  return {
    ...parsePeerState({ ...r, member }, null),
    joinable: [...groups.values()],
    pendingJoins,
    github: parseGithub(r["github"]),
  };
}

/**
 * The switch, health, membership, own join, and live links: from `peer.list`, the `peer.state`
 * push, or `peer.configure`'s answer (each carries L2's SyncSwitch under `sync`). Fields the body
 * lacks keep `prev`'s values. `peer.state`'s pending_joins is a count, so the list is not read here.
 */
export function parsePeerState(body: unknown, prev: Peers | null): Pick<Peers, "available" | "note" | "enabled" | "keepAllEvidence" | "autoUpdatePeers" | "phase" | "member" | "peerSetId" | "myJoin" | "connected" | "label"> {
  const r = rec(body) ?? {};
  const s = rec(r["sync"]);
  const enabled = bool(s?.["enabled"]) ?? bool(r["enabled"]) ?? prev?.enabled ?? false;
  const phase = PHASES.find((p) => p === s?.["remote_phase"]) ?? prev?.phase ?? (enabled ? "starting" : "off");
  return {
    available: bool(s?.["available"]) ?? prev?.available ?? true,
    note: s !== null ? str(s["note"]) : prev?.note ?? null,
    enabled,
    keepAllEvidence: s !== null && "keep_all_evidence" in s ? bool(s["keep_all_evidence"]) : prev?.keepAllEvidence ?? null,
    autoUpdatePeers: s !== null && "auto_update_peers" in s ? bool(s["auto_update_peers"]) : prev?.autoUpdatePeers ?? null,
    phase,
    member: bool(r["member"]) ?? prev?.member ?? false,
    peerSetId: s !== null && "peer_set_id" in s ? str(s["peer_set_id"]) : "peer_set_id" in r ? str(r["peer_set_id"]) : prev?.peerSetId ?? null,
    myJoin: "my_join" in r ? parseMyJoin(r["my_join"]) : prev?.myJoin ?? null,
    connected: Array.isArray(r["connected"]) ? r["connected"].map(str).filter((x): x is string => x !== null) : prev?.connected ?? [],
    label: str(s?.["label"]) ?? prev?.label ?? null,
  };
}

/** `sync.project.add` with `preview: true`: the folders each repository would be cloned to. */
export function parseProposal(body: unknown): ProposedRepo[] | null {
  const r = rec(body);
  if (r === null || !Array.isArray(r["repositories"])) return null;
  return r["repositories"].flatMap((v): ProposedRepo[] => {
    const p = rec(v);
    const originUrl = str(p?.["origin_url"]);
    const path = str(p?.["path"]);
    if (p === null || originUrl === null || path === null) return [];
    return [{ originUrl, path, existing: bool(p["existing"]) ?? false }];
  });
}

/** L3's `sync.files.conflicts` answer, `{ conflicts: SyncFileConflict[] }`; resolved copies are left out. */
export function parseConflicts(body: unknown): ConflictFile[] | null {
  const r = rec(body);
  if (r === null || !Array.isArray(r["conflicts"])) return null;
  return r["conflicts"].flatMap((v): ConflictFile[] => {
    const f = rec(v);
    const path = str(f?.["path"]);
    const conflictPath = str(f?.["copy_path"]);
    if (f === null || path === null || conflictPath === null || str(f["resolved_at"]) !== null) return [];
    const scope = f["scope"] === "task" || f["scope"] === "user" ? f["scope"] : "project";
    return [{ scope, ownerId: str(f["owner_id"]), taskKey: str(f["task_key"]), path, conflictPath, copyOrigin: str(f["copy_origin"]), createdAt: str(f["created_at"]) }];
  });
}

/** M12 `device.list`: active companion devices (iPhone, iPad, Android, browser) only. */
export function parsePhones(body: unknown): PhoneDevice[] {
  const r = rec(body);
  return arr(r?.["devices"]).flatMap((v): PhoneDevice[] => {
    const d = rec(v);
    const deviceId = str(d?.["device_id"]);
    if (d === null || deviceId === null || d["revoked_at"] !== null && d["revoked_at"] !== undefined) return [];
    const label = str(d["label"]) ?? "Phone";
    return [{ deviceId, label, platform: inferPlatform(label, d["platform"]), lastSeenAt: str(d["last_seen_at"]), connected: bool(d["connected"]) ?? false }];
  });
}

// M21 section 8 (KAI-193 lane L5): reads over L1's `peer_*` mirror tables, on the storage reader
// worker's read-only connection (M5 section 5.2). A mirror row is the owner host's row with the
// owner's column names, plus `host_id` (the owner) and, when L1 adds it, `received_at` (ms, when
// this host applied it). Sync ships dark: until migration 0024 creates the mirrors, or when a
// column is missing, every query answers as if no other Mac had sent anything. Nothing here ever
// writes, and local recovery never imports this module (M21-C3).
import { StorageError, type Query, type QueryDb } from "@kairos/storage";

type Row = Record<string, unknown>;
type Params = Record<string, unknown>;
const paramsOf = (value: unknown): Params => (typeof value === "object" && value !== null ? (value as Params) : {});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const id = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !UUID.test(value)) throw new StorageError("S_CONSTRAINT", `invalid ${name}`);
  return value;
};
const limitOf = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) > 0 ? Math.min(value as number, 1_001) : 100);

/** The columns of a table, or null when it does not exist (yet). */
function columns(db: QueryDb, table: string): Set<string> | null {
  const rows = db.all("SELECT name FROM pragma_table_info(?)", table) as { name: string }[];
  return rows.length === 0 ? null : new Set(rows.map((r) => r.name));
}
/** A mirror is readable only with its owner column. */
function mirror(db: QueryDb, table: string): Set<string> | null {
  const cols = columns(db, table);
  return cols !== null && cols.has("host_id") && cols.has("id") ? cols : null;
}
/** The latest time a Date holds. A stored time past it reads as unknown: toISOString would throw and lose every other row. */
const MAX_TIME_MS = 8_640_000_000_000_000;
const iso = (ms: unknown): string | null => (typeof ms === "number" && Math.abs(ms) <= MAX_TIME_MS ? new Date(ms).toISOString() : typeof ms === "string" && ms !== "" ? ms : null);
/** When this host last heard of the row: `received_at` once L1 adds it, else the owner's `updated_at`. */
const heardAt = (row: Row): string | null => iso(row["received_at"] ?? row["updated_at"]);

/** `state` and `ended` are the owner's stored runtime state (M8 section 6), not KSP's SessionState; view.ts maps them. */
export type MirrorSessionState = { session_id: string; runtime_epoch: number; state: string; ended: string | null; terminating: boolean; at: string | null };
export type MirrorAgent = {
  host_id: string; heard_at: string | null;
  agent_id: string; task_id: string; provider: string; provider_session_id: string | null;
  title: string | null; description: string | null; stage: string | null; revision: number;
  cli: string | null; model: string | null; effort: string | null; activity: string | null; activity_at: string | null;
  resolution: string | null; resolved_at: string | null;
  /** KAI-236 (migration 0030): the owner's task role for the agent, as it last sent it. */
  role: string | null; role_source: string | null;
  /** The owner's latest session for this agent, as it last sent it. Never proof of a live process. */
  session: MirrorSessionState | null;
};
export type MirrorSession = {
  host_id: string; heard_at: string | null; session_id: string; task_id: string; agent_id: string; workspace_id: string | null;
  runtime_epoch: number; state: string; ended: string | null; terminating: boolean; created_at: string | null; updated_at: string | null;
};
export type MirrorHost = { host_id: string; label: string | null; revoked: boolean; last_seen: string | null };

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

function latestSession(db: QueryDb, agentId: string, hostId: string): MirrorSessionState | null {
  const cols = mirror(db, "peer_sessions");
  if (cols === null || !cols.has("agent_id")) return null;
  const row = db.get(`SELECT * FROM peer_sessions WHERE agent_id = ? AND host_id = ? ORDER BY ${cols.has("epoch") ? "epoch DESC," : ""} id DESC LIMIT 1`, agentId, hostId) as Row | undefined;
  return row === undefined ? null : { session_id: String(row["id"]), runtime_epoch: Number(row["epoch"] ?? 1), state: String(row["state"] ?? "unknown"), ended: str(row["ended"]), terminating: row["terminating"] === 1, at: heardAt(row) };
}

function agentOf(db: QueryDb, row: Row): MirrorAgent {
  const hostId = String(row["host_id"]);
  return {
    host_id: hostId, heard_at: heardAt(row),
    agent_id: String(row["id"]), task_id: String(row["task_id"]), provider: String(row["provider"] ?? "unknown"),
    provider_session_id: str(row["provider_session_id"]), title: str(row["title"]), description: str(row["description"]),
    stage: str(row["stage"]), revision: Number.isSafeInteger(row["revision"]) ? (row["revision"] as number) : 0,
    cli: str(row["cli"]), model: str(row["model"]), effort: str(row["effort"]), activity: str(row["activity"]), activity_at: iso(row["activity_at"]),
    resolution: str(row["resolution"]), resolved_at: str(row["resolved_at"]),
    role: str(row["role"]), role_source: str(row["role_source"]),
    session: latestSession(db, String(row["id"]), hostId),
  };
}

function sessionOf(row: Row): MirrorSession {
  return {
    host_id: String(row["host_id"]), heard_at: heardAt(row), session_id: String(row["id"]), task_id: String(row["task_id"]), agent_id: String(row["agent_id"]),
    workspace_id: str(row["workspace_id"]), runtime_epoch: Number(row["epoch"] ?? 1), state: String(row["state"] ?? "unknown"), ended: str(row["ended"]), terminating: row["terminating"] === 1,
    created_at: iso(row["created_at"]), updated_at: iso(row["updated_at"]),
  };
}

const isoOrNull = (ms: unknown): string | null => iso(ms);
/** The attention record shape `recordFromRow` gives local rows (M20 section 4), plus its owner. */
function attentionOf(row: Row): Row {
  return {
    attention_id: row["id"], scope: row["scope"], agent_id: row["agent_id"] ?? null, task_id: row["task_id"] ?? null, session_id: row["session_id"] ?? null,
    host_session_id: row["host_session_id"] ?? null, runtime_id: row["runtime_id"] ?? null, kind: row["kind"], reason: row["reason"] ?? null,
    dedupe_key: row["dedupe_key"], summary: row["summary"], raise_count: row["raise_count"] ?? 1, updated_at: iso(row["updated_at"]),
    source: row["source"], channel: row["channel"], raised_at: iso(row["raised_at"]), observed_at: iso(row["observed_at"] ?? row["raised_at"]),
    status_event_seq: row["status_event_seq"] ?? 0, completion_id: row["completion_id"] ?? null,
    acknowledged_at: isoOrNull(row["acknowledged_at"]), resolved_at: isoOrNull(row["resolved_at"]), resolution: row["resolution"] ?? null,
    ...(typeof row["notice_json"] === "string" ? { notice: JSON.parse(row["notice_json"]) as unknown } : {}),
    host_id: row["host_id"],
  };
}

/** Which mirror holds each kind of owned record a request can name. */
const OWNED: Record<string, string> = { agent: "peer_agents", session: "peer_sessions", attention: "peer_attention", schedule: "peer_schedules", workspace: "peer_workspaces" };

export const queries: Record<string, Query> = {
  /** The other Macs' agents on one task, by agent_id. */
  "peer_agents.of_task": (db, raw) => {
    const taskId = id(paramsOf(raw)["task_id"], "task_id");
    if (mirror(db, "peer_agents") === null) return [];
    return (db.all("SELECT * FROM peer_agents WHERE task_id = ? ORDER BY id", taskId) as Row[]).map((row) => agentOf(db, row));
  },
  "peer_agents.agent": (db, raw) => {
    const agentId = id(paramsOf(raw)["agent_id"], "agent_id");
    if (mirror(db, "peer_agents") === null) return null;
    const row = db.get("SELECT * FROM peer_agents WHERE id = ?", agentId) as Row | undefined;
    return row === undefined ? null : agentOf(db, row);
  },
  /** Mirrored sessions in session.list's order, optionally one task's. The caller filters by wire state (view.ts). */
  "peer_agents.sessions": (db, raw) => {
    const p = paramsOf(raw);
    const cols = mirror(db, "peer_sessions");
    if (cols === null) return [];
    const taskId = p["task_id"] === undefined || p["task_id"] === null ? null : id(p["task_id"], "task_id");
    const rows = db.all(
      `SELECT * FROM peer_sessions WHERE (? IS NULL OR task_id = ?) ORDER BY id, ${cols.has("epoch") ? "epoch" : "id"}`,
      taskId, taskId,
    ) as Row[];
    return rows.map(sessionOf);
  },
  /** Open host-scoped mirrored attention after the attention.list position `{ raised_at, attention_id }`. A record whose raised_at no Date holds has no place in that order. */
  "peer_agents.host_attention": (db, raw) => {
    const p = paramsOf(raw);
    if (mirror(db, "peer_attention") === null) return [];
    const limit = limitOf(p["limit"]);
    const after = p["after"] as { raised_at: number; attention_id: string } | null | undefined;
    const rows = (after === null || after === undefined
      ? db.all("SELECT * FROM peer_attention WHERE scope = 'host' AND resolved_at IS NULL AND raised_at BETWEEN 0 AND ? ORDER BY raised_at, id LIMIT ?", MAX_TIME_MS, limit)
      : db.all("SELECT * FROM peer_attention WHERE scope = 'host' AND resolved_at IS NULL AND raised_at BETWEEN 0 AND ? AND (raised_at > ? OR (raised_at = ? AND id > ?)) ORDER BY raised_at, id LIMIT ?",
        MAX_TIME_MS, after.raised_at, after.raised_at, after.attention_id, limit)) as Row[];
    return rows.map(attentionOf);
  },
  /** Open mirrored attention of one task's mirrored agents and the task itself (task.get). */
  "peer_agents.task_attention": (db, raw) => {
    const taskId = id(paramsOf(raw)["task_id"], "task_id");
    if (mirror(db, "peer_attention") === null) return [];
    return (db.all("SELECT * FROM peer_attention WHERE task_id = ? AND resolved_at IS NULL ORDER BY raised_at, id", taskId) as Row[]).map(attentionOf);
  },
  /** The owner host of a record named by kind and ID, with its task; null when no mirror holds it. */
  "peer_agents.owner": (db, raw) => {
    const p = paramsOf(raw);
    const table = typeof p["kind"] === "string" ? OWNED[p["kind"]] : undefined;
    if (table === undefined) throw new StorageError("S_CONSTRAINT", "invalid kind");
    const recordId = id(p["id"], "id");
    const cols = mirror(db, table);
    if (cols === null) return null;
    const row = db.get(`SELECT host_id${cols.has("task_id") ? ", task_id" : ""} FROM ${table} WHERE id = ?`, recordId) as Row | undefined;
    return row === undefined ? null : { host_id: String(row["host_id"]), task_id: str(row["task_id"]) };
  },
  /** M12 project scope for mirrored records: each ref's project through its task, null when unknown. */
  "peer_agents.projects_of": (db, raw) => {
    const refs = paramsOf(raw)["refs"];
    if (!Array.isArray(refs) || refs.length > 1_000) throw new StorageError("S_CONSTRAINT", "invalid refs");
    return refs.map((ref: unknown) => {
      const r = paramsOf(ref);
      const table = typeof r["kind"] === "string" ? OWNED[r["kind"]] : undefined;
      if (table === undefined || typeof r["id"] !== "string" || !UUID.test(r["id"])) return null;
      const cols = mirror(db, table);
      if (cols === null || !cols.has("task_id")) return null;
      const row = db.get(`SELECT t.project_id FROM ${table} m JOIN tasks t ON t.id = m.task_id WHERE m.id = ?`, r["id"]) as Row | undefined;
      return str(row?.["project_id"]);
    });
  },
  /** The other Macs this host knows: `peer_hosts` (L2) when present, L1's `sync_peers`, plus any owner a mirror names. */
  "peer_agents.hosts": (db) => {
    const hosts = new Map<string, MirrorHost>();
    const peerCols = columns(db, "peer_hosts");
    if (peerCols !== null && peerCols.has("host_id")) {
      for (const row of db.all("SELECT * FROM peer_hosts") as Row[]) {
        const hostId = String(row["host_id"]);
        hosts.set(hostId, { host_id: hostId, label: str(row["label"]), revoked: row["revoked_at"] !== null && row["revoked_at"] !== undefined, last_seen: iso(row["last_seen_at"] ?? null) });
      }
    }
    // L1's sync_peers (0024): every host this one synced with, its label, and when it last heard from it.
    const syncCols = columns(db, "sync_peers");
    if (syncCols !== null && syncCols.has("host_id")) {
      for (const row of db.all("SELECT * FROM sync_peers") as Row[]) {
        const hostId = String(row["host_id"]);
        const heard = [row["last_sync_at"], row["hello_at"]].filter((v): v is number => typeof v === "number");
        const seen = heard.length === 0 ? null : iso(Math.max(...heard));
        const known = hosts.get(hostId) ?? { host_id: hostId, label: null, revoked: false, last_seen: null };
        hosts.set(hostId, { ...known, label: known.label ?? str(row["label"]), last_seen: known.last_seen === null || (seen !== null && seen > known.last_seen) ? seen ?? known.last_seen : known.last_seen });
      }
    }
    for (const table of ["peer_agents", "peer_sessions"]) {
      const cols = mirror(db, table);
      if (cols === null) continue;
      const at = cols.has("received_at") ? "received_at" : cols.has("updated_at") ? "updated_at" : null;
      const rows = db.all(`SELECT host_id, ${at === null ? "NULL" : `max(${at})`} AS seen FROM ${table} GROUP BY host_id`) as Row[];
      for (const row of rows) {
        const hostId = String(row["host_id"]);
        const seen = iso(row["seen"]);
        const known = hosts.get(hostId) ?? { host_id: hostId, label: null, revoked: false, last_seen: null };
        hosts.set(hostId, { ...known, last_seen: known.last_seen === null || (seen !== null && seen > known.last_seen) ? seen ?? known.last_seen : known.last_seen });
      }
    }
    return [...hosts.values()];
  },
};

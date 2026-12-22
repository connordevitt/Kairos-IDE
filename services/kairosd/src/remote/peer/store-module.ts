// M21 section 6 storage handlers (KAI-193 lane L2, migration 0025-peer-hosts). They run inside the
// storage writer and reader workers: synchronous SQL in one transaction each. kairosd
// (peer/store.ts) validates shapes and does every signature first (the host key lives in the
// Keychain, never in a worker), so these checks only keep the tables honest.
//
// Handlers (writer):
//   peer.configure      command: the sync switch; the first Mac to turn it on creates the peer set
//                       and its own self-approved peer_hosts row
//   peer.join_receive   apply (POST /api/peer/join on a member): a pending inbound join plus the
//                       host attention item "<label> wants to sync your projects"
//   peer.join_send      apply (a joining Mac): records its outbound join and the member's nonce
//   peer.join_decide    command (peer.join_approve, peer.join_deny): approve writes the shared
//                       peer_hosts row; both resolve the attention item
//   peer.join_outcome   apply (a joining Mac): the member's answer; approved adopts the peer set
//                       and stores the member rows it was sent
//   peer.revoke         command: every live row of a host gets revoked_at (final, see 0025)
//   peer.sweep          apply: pending joins past expires_at expire, their attention clears
// Queries (reader):
//   peer.settings, peer.hosts, peer.joins, peer.join, peer.receipt
import { raiseAttention, resolveKey, type DomainTx } from "@kairos/domain";
import { THIS_HOST } from "@kairos/domain/host";

type Args = Record<string, unknown>;

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}

export class PeerStoreRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "PeerStoreRefusal";
    this.code = code;
    this.details = details;
  }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw new PeerStoreRefusal(code, message, details);
};

export type PeerSettingsRow = { enabled: 0 | 1; keep_all_evidence: 0 | 1; auto_update_peers?: 0 | 1; peer_set_id: string | null; updated_at: string | null };
export type PeerHostRow = {
  key_thumbprint: string; host_id: string; label: string; public_key_jwk: string; github_user_id: number; peer_set_id: string;
  approved_by: string; approved_at: string; approver_signature: string; revoked_at: string | null; revoked_by: string | null;
};
export type PeerJoinRow = {
  join_id: string; direction: "in" | "out"; host_id: string; label: string; public_key_jwk: string; key_thumbprint: string; github_user_id: number;
  joiner_nonce: string; member_nonce: string; member_host_id: string; member_label: string; member_key_jwk: string; member_origin: string | null;
  peer_set_id: string; state: "pending" | "approved" | "denied" | "expired"; attention_id: string | null; created_at: string; expires_at: string; decided_at: string | null;
};

const DEFAULTS: PeerSettingsRow = { enabled: 0, keep_all_evidence: 0, auto_update_peers: 1, peer_set_id: null, updated_at: null };
/** The attention item's reason; L4's approval sheet opens from it. */
export const JOIN_ATTENTION_REASON = "peer_join";
export const joinAttentionKey = (joinId: string) => `peer_join:${joinId}`;

const iso = (ms: number) => new Date(ms).toISOString();

function text(args: Args, field: string, max = 4096): string {
  const value = args[field];
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : refuse("E_INVALID_ARGUMENT", `${field} is required`);
}

function int(args: Args, field: string): number {
  const value = args[field];
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : refuse("E_INVALID_ARGUMENT", `${field} must be a positive integer`);
}

function hasAutoUpdateColumn(db: Pick<QueryDb, "all">): boolean {
  return (db.all("PRAGMA table_info(peer_settings)") as { name: string }[]).some((c) => c.name === "auto_update_peers");
}

function settings(db: Pick<QueryDb, "get" | "all">): PeerSettingsRow {
  const auto = hasAutoUpdateColumn(db);
  const sql = auto
    ? "SELECT enabled, keep_all_evidence, auto_update_peers, peer_set_id, updated_at FROM peer_settings WHERE id = 1"
    : "SELECT enabled, keep_all_evidence, peer_set_id, updated_at FROM peer_settings WHERE id = 1";
  const row = db.get(sql) as PeerSettingsRow | undefined;
  return row === undefined ? DEFAULTS : { ...row, auto_update_peers: row.auto_update_peers ?? 1 };
}

const hostRow = (db: Pick<QueryDb, "get">, thumbprint: unknown) => db.get("SELECT * FROM peer_hosts WHERE key_thumbprint = ?", thumbprint) as PeerHostRow | undefined;
const joinRow = (db: Pick<QueryDb, "get">, id: unknown) => db.get("SELECT * FROM peer_joins WHERE join_id = ?", id) as PeerJoinRow | undefined;

/** A host row's fields from args, for an insert; kairosd already checked the signature. */
function hostFields(raw: unknown): PeerHostRow {
  const a = raw as Args;
  return {
    key_thumbprint: text(a, "key_thumbprint", 64), host_id: text(a, "host_id", 64), label: text(a, "label", 64), public_key_jwk: text(a, "public_key_jwk", 512),
    github_user_id: int(a, "github_user_id"), peer_set_id: text(a, "peer_set_id", 64), approved_by: text(a, "approved_by", 64), approved_at: text(a, "approved_at", 64),
    approver_signature: text(a, "approver_signature", 128), revoked_at: null, revoked_by: null,
  };
}

/** Inserts an approved row; an existing row for the key is left as it is (a revocation stays). */
function insertHost(tx: DomainTx, row: PeerHostRow): void {
  tx.run(
    `INSERT INTO peer_hosts (key_thumbprint, host_id, label, public_key_jwk, github_user_id, peer_set_id, approved_by, approved_at, approver_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key_thumbprint) DO NOTHING`,
    row.key_thumbprint, row.host_id, row.label, row.public_key_jwk, row.github_user_id, row.peer_set_id, row.approved_by, row.approved_at, row.approver_signature,
  );
}

/**
 * R2 #3 (KAI-193): one live key per host_id. Approving a new key for a host_id that still has a live
 * row (a Mac that lost its key without being revoked) revokes the older row, by the approver; the
 * revocation syncs to every member, so each one authenticates that Mac by its new key only.
 */
function supersede(tx: DomainTx, row: PeerHostRow): void {
  const older = tx.all("SELECT * FROM peer_hosts WHERE host_id = ? AND key_thumbprint <> ? AND revoked_at IS NULL", row.host_id, row.key_thumbprint) as PeerHostRow[];
  const now = iso(tx.now());
  for (const old of older) {
    tx.run("UPDATE peer_hosts SET revoked_at = ?, revoked_by = ? WHERE key_thumbprint = ?", now, row.approved_by, old.key_thumbprint);
    tx.appendEvent("peer.host_revoked", { type: "peer_host", id: old.host_id }, { ...hostPayload({ ...old, revoked_at: now }), revoked_by: row.approved_by, superseded_by: row.key_thumbprint });
  }
}

/** An approved row from a member's answer: inserted, or its approval fields updated in place (a revocation is never undone). */
function upsertHost(tx: DomainTx, row: PeerHostRow): void {
  tx.run(
    `INSERT INTO peer_hosts (key_thumbprint, host_id, label, public_key_jwk, github_user_id, peer_set_id, approved_by, approved_at, approver_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key_thumbprint) DO UPDATE SET host_id = excluded.host_id, label = excluded.label, public_key_jwk = excluded.public_key_jwk,
       github_user_id = excluded.github_user_id, peer_set_id = excluded.peer_set_id, approved_by = excluded.approved_by,
       approved_at = excluded.approved_at, approver_signature = excluded.approver_signature
     WHERE peer_hosts.peer_set_id IS NOT excluded.peer_set_id OR peer_hosts.approved_at IS NOT excluded.approved_at OR peer_hosts.approved_by IS NOT excluded.approved_by`,
    row.key_thumbprint, row.host_id, row.label, row.public_key_jwk, row.github_user_id, row.peer_set_id, row.approved_by, row.approved_at, row.approver_signature,
  );
}

function hostPayload(row: PeerHostRow): Record<string, unknown> {
  return { host_id: row.host_id, label: row.label, github_user_id: row.github_user_id, peer_set_id: row.peer_set_id, approved_by: row.approved_by, revoked_at: row.revoked_at };
}

function configure(tx: DomainTx, raw: unknown): PeerSettingsRow {
  const args = raw as Args;
  // A patch: each boolean flag, when sent, is true or false; at least one is sent.
  for (const key of ["enabled", "keep_all_evidence", "auto_update_peers"]) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") return refuse("E_INVALID_ARGUMENT", `${key} must be true or false`);
  }
  if (args["enabled"] === undefined && args["keep_all_evidence"] === undefined && args["auto_update_peers"] === undefined) {
    return refuse("E_INVALID_ARGUMENT", "send enabled, keep_all_evidence, or auto_update_peers");
  }
  const before = settings(tx);
  const enabled = args["enabled"] === undefined ? before.enabled === 1 : args["enabled"] === true;
  const keepAll = args["keep_all_evidence"] === undefined ? before.keep_all_evidence === 1 : args["keep_all_evidence"] === true;
  const autoUpdate = args["auto_update_peers"] === undefined ? (before.auto_update_peers ?? 1) === 1 : args["auto_update_peers"] === true;
  let peerSetId = before.peer_set_id;
  // The first Mac to turn sync on creates the peer set, and its own row needs no approval.
  if (args["enabled"] === true && peerSetId === null) {
    const self = args["self"] === undefined ? refuse("E_INVALID_ARGUMENT", `the first ${THIS_HOST} in a peer set needs its self row`) : hostFields(args["self"]);
    peerSetId = self.peer_set_id;
    insertHost(tx, self);
  }
  const now = iso(tx.now());
  if (hasAutoUpdateColumn(tx)) {
    tx.run(
      `INSERT INTO peer_settings (id, enabled, keep_all_evidence, auto_update_peers, peer_set_id, updated_at) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, keep_all_evidence = excluded.keep_all_evidence, auto_update_peers = excluded.auto_update_peers, peer_set_id = excluded.peer_set_id, updated_at = excluded.updated_at`,
      enabled ? 1 : 0, keepAll ? 1 : 0, autoUpdate ? 1 : 0, peerSetId, now,
    );
  } else {
    tx.run(
      `INSERT INTO peer_settings (id, enabled, keep_all_evidence, peer_set_id, updated_at) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, keep_all_evidence = excluded.keep_all_evidence, peer_set_id = excluded.peer_set_id, updated_at = excluded.updated_at`,
      enabled ? 1 : 0, keepAll ? 1 : 0, peerSetId, now,
    );
  }
  tx.appendEvent("peer.configured", { type: "peer_settings", id: "1" }, { enabled, keep_all_evidence: keepAll, auto_update_peers: autoUpdate, peer_set_id: peerSetId });
  return settings(tx);
}

function joinReceive(tx: DomainTx, raw: unknown): { join: PeerJoinRow } {
  const a = raw as Args;
  const thumbprint = text(a, "key_thumbprint", 64);
  const known = hostRow(tx, thumbprint);
  if (known !== undefined) {
    return known.revoked_at !== null
      ? refuse("E_DEVICE_REVOKED", "this host key was revoked; rejoining needs a new key")
      : refuse("E_INVALID_ARGUMENT", "this host key is already a member of the peer set");
  }
  const now = tx.now();
  // One open request per joining host and key: a retry by the same Mac (same key) replaces the earlier
  // one and its attention item. A request with another key never expires it (R2 #2): host_id is public
  // on .well-known, so anyone could otherwise cancel a real join by posting one with that host_id.
  for (const open of tx.all("SELECT * FROM peer_joins WHERE direction = 'in' AND state = 'pending' AND host_id = ? AND key_thumbprint = ?", text(a, "host_id", 64), thumbprint) as PeerJoinRow[]) {
    tx.run("UPDATE peer_joins SET state = 'expired', decided_at = ? WHERE join_id = ?", iso(now), open.join_id);
    resolveKey(tx, joinAttentionKey(open.join_id), "superseded");
  }
  const joinId = tx.newId();
  const label = text(a, "label", 64);
  const raised = raiseAttention(tx, {
    scope: "host", agent_id: null, task_id: null, session_id: null, host_session_id: null, runtime_id: null,
    kind: "requested", reason: JOIN_ATTENTION_REASON, summary: `${label} wants to sync your projects`, source: "coordinator", channel: "peer",
    observed_at: now, completion_id: null, status_event_seq: "self", when_open: "update", dedupe_key: joinAttentionKey(joinId),
  });
  tx.run(
    `INSERT INTO peer_joins (join_id, direction, host_id, label, public_key_jwk, key_thumbprint, github_user_id, joiner_nonce, member_nonce,
       member_host_id, member_label, member_key_jwk, member_origin, peer_set_id, state, attention_id, created_at, expires_at)
     VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'pending', ?, ?, ?)`,
    joinId, text(a, "host_id", 64), label, text(a, "public_key_jwk", 512), thumbprint, int(a, "github_user_id"), text(a, "joiner_nonce", 64), text(a, "member_nonce", 64),
    text(a, "member_host_id", 64), text(a, "member_label", 64), text(a, "member_key_jwk", 512), text(a, "peer_set_id", 64), raised.attention_id, iso(now), iso(now + int(a, "ttl_ms")),
  );
  const join = joinRow(tx, joinId)!;
  tx.appendEvent("peer.join_requested", { type: "peer_join", id: joinId }, { join_id: joinId, host_id: join.host_id, label, attention_id: raised.attention_id, expires_at: join.expires_at });
  return { join };
}

function joinSend(tx: DomainTx, raw: unknown): { join: PeerJoinRow } {
  const a = raw as Args;
  const joinId = text(a, "join_id", 64);
  const now = tx.now();
  tx.run("UPDATE peer_joins SET state = 'expired', decided_at = ? WHERE direction = 'out' AND state = 'pending'", iso(now));
  tx.run(
    `INSERT INTO peer_joins (join_id, direction, host_id, label, public_key_jwk, key_thumbprint, github_user_id, joiner_nonce, member_nonce,
       member_host_id, member_label, member_key_jwk, member_origin, peer_set_id, state, created_at, expires_at)
     VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
     ON CONFLICT (join_id) DO NOTHING`,
    joinId, text(a, "host_id", 64), text(a, "label", 64), text(a, "public_key_jwk", 512), text(a, "key_thumbprint", 64), int(a, "github_user_id"), text(a, "joiner_nonce", 64),
    text(a, "member_nonce", 64), text(a, "member_host_id", 64), text(a, "member_label", 64), text(a, "member_key_jwk", 512), text(a, "member_origin", 512), text(a, "peer_set_id", 64),
    iso(now), text(a, "expires_at", 64),
  );
  return { join: joinRow(tx, joinId)! };
}

function joinDecide(tx: DomainTx, raw: unknown): { join: PeerJoinRow; host: PeerHostRow | null } {
  const a = raw as Args;
  const join = joinRow(tx, a["join_id"]);
  if (join === undefined || join.direction !== "in") return refuse("E_NOT_FOUND", "no join request with that join_id");
  const decision = a["decision"];
  if (decision !== "approve" && decision !== "deny") return refuse("E_INVALID_ARGUMENT", "decision must be approve or deny");
  const now = tx.now();
  if (join.state === "pending" && Date.parse(join.expires_at) <= now) {
    tx.run("UPDATE peer_joins SET state = 'expired', decided_at = ? WHERE join_id = ?", iso(now), join.join_id);
    resolveKey(tx, joinAttentionKey(join.join_id), "cleared");
    return refuse("E_PAIRING_EXPIRED", `this join request expired; ask the other ${THIS_HOST} to request again`, { join_id: join.join_id });
  }
  if (join.state !== "pending") {
    if ((join.state === "approved") === (decision === "approve") && join.state !== "expired") return { join, host: hostRow(tx, join.key_thumbprint) ?? null };
    return refuse("E_PAIRING_EXPIRED", `this join request is already ${join.state}`, { join_id: join.join_id });
  }
  let host: PeerHostRow | null = null;
  if (decision === "approve") {
    const row = hostFields(a["host"]);
    if (row.key_thumbprint !== join.key_thumbprint || row.host_id !== join.host_id) return refuse("E_INVALID_ARGUMENT", "the approval names another host or key than the join request");
    insertHost(tx, row);
    supersede(tx, row);
    host = hostRow(tx, row.key_thumbprint)!;
    tx.appendEvent("peer.host_approved", { type: "peer_host", id: host.host_id }, hostPayload(host));
  }
  const state = decision === "approve" ? "approved" : "denied";
  tx.run("UPDATE peer_joins SET state = ?, decided_at = ? WHERE join_id = ?", state, iso(now), join.join_id);
  resolveKey(tx, joinAttentionKey(join.join_id), "cleared");
  tx.appendEvent("peer.join_decided", { type: "peer_join", id: join.join_id }, { join_id: join.join_id, host_id: join.host_id, state });
  return { join: joinRow(tx, join.join_id)!, host };
}

function joinOutcome(tx: DomainTx, raw: unknown): { join: PeerJoinRow | null } {
  const a = raw as Args;
  const join = joinRow(tx, a["join_id"]);
  if (join === undefined || join.direction !== "out" || join.state !== "pending") return { join: join ?? null };
  const state = a["state"];
  if (state !== "approved" && state !== "denied" && state !== "expired") return refuse("E_INVALID_ARGUMENT", "state must be approved, denied, or expired");
  const now = iso(tx.now());
  tx.run("UPDATE peer_joins SET state = ?, decided_at = ? WHERE join_id = ?", state, now, join.join_id);
  if (state === "approved") {
    const rows = Array.isArray(a["hosts"]) ? (a["hosts"] as unknown[]).map(hostFields) : [];
    // Joining a set replaces the set this Mac made alone when it turned sync on (kairosd refuses a
    // join while that set has other members): one key belongs to one set. This Mac's own key row is
    // moved into the new set in place, never deleted and inserted again: a delete followed by an
    // insert of the same key would reach other members as a delete of the row they just approved.
    const before = settings(tx).peer_set_id;
    const incoming = new Set(rows.map((r) => r.key_thumbprint));
    if (before !== null && before !== join.peer_set_id) {
      for (const old of tx.all("SELECT key_thumbprint FROM peer_hosts WHERE peer_set_id = ?", before) as { key_thumbprint: string }[]) {
        if (!incoming.has(old.key_thumbprint)) tx.run("DELETE FROM peer_hosts WHERE key_thumbprint = ?", old.key_thumbprint);
      }
    }
    for (const row of rows) upsertHost(tx, row);
    for (const row of rows) if (hostRow(tx, row.key_thumbprint)?.revoked_at === null) supersede(tx, row);
    tx.run(
      `INSERT INTO peer_settings (id, enabled, peer_set_id, updated_at) VALUES (1, 1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET peer_set_id = excluded.peer_set_id, updated_at = excluded.updated_at`,
      join.peer_set_id, now,
    );
    tx.appendEvent("peer.joined", { type: "peer_settings", id: "1" }, { peer_set_id: join.peer_set_id, member_host_id: join.member_host_id });
  }
  return { join: joinRow(tx, join.join_id)! };
}

function revoke(tx: DomainTx, raw: unknown): { hosts: PeerHostRow[] } {
  const a = raw as Args;
  const hostId = text(a, "host_id", 64);
  const by = text(a, "revoked_by", 64);
  const rows = tx.all("SELECT * FROM peer_hosts WHERE host_id = ?", hostId) as PeerHostRow[];
  if (rows.length === 0) return refuse("E_NOT_FOUND", "no peer host with that host_id");
  const now = iso(tx.now());
  for (const row of rows.filter((r) => r.revoked_at === null)) {
    tx.run("UPDATE peer_hosts SET revoked_at = ?, revoked_by = ? WHERE key_thumbprint = ?", now, by, row.key_thumbprint);
    tx.appendEvent("peer.host_revoked", { type: "peer_host", id: hostId }, { ...hostPayload({ ...row, revoked_at: now }), revoked_by: by });
  }
  return { hosts: tx.all("SELECT * FROM peer_hosts WHERE host_id = ?", hostId) as PeerHostRow[] };
}

function sweep(tx: DomainTx): { expired: string[] } {
  const now = iso(tx.now());
  const expired: string[] = [];
  for (const join of tx.all("SELECT * FROM peer_joins WHERE state = 'pending' AND expires_at <= ?", now) as PeerJoinRow[]) {
    tx.run("UPDATE peer_joins SET state = 'expired', decided_at = ? WHERE join_id = ?", now, join.join_id);
    if (join.direction === "in") resolveKey(tx, joinAttentionKey(join.join_id), "cleared");
    expired.push(join.join_id);
  }
  return { expired };
}

export const handlers: Record<string, (tx: DomainTx, args: unknown) => unknown> = {
  "peer.configure": configure,
  "peer.join_receive": joinReceive,
  "peer.join_send": joinSend,
  "peer.join_decide": joinDecide,
  "peer.join_outcome": joinOutcome,
  "peer.revoke": revoke,
  "peer.sweep": sweep,
};

export const queries: Record<string, (db: QueryDb, params: unknown) => unknown> = {
  "peer.settings": (db) => settings(db),
  "peer.hosts": (db) => db.all("SELECT * FROM peer_hosts ORDER BY approved_at, key_thumbprint"),
  "peer.joins": (db, raw) => db.all(
    `SELECT * FROM peer_joins ${(raw as Args | undefined)?.["open"] === true ? "WHERE state = 'pending'" : ""} ORDER BY created_at DESC, join_id LIMIT 50`,
  ),
  "peer.join": (db, raw) => joinRow(db, (raw as Args)["join_id"]) ?? null,
  "peer.receipt": (db, raw) => db.get("SELECT * FROM command_receipts WHERE command_id = ?", (raw as Args)["command_id"]) ?? null,
};

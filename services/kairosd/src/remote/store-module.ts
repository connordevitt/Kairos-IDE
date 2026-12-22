// M12's storage handler module (KAI-094 strategy section 6.2): the saved remote switch, paired
// devices, and pairing offers. Every function is synchronous SQL in one P3 transaction inside the
// storage writer; the worker adds the receipt for a command (M5 section 5.2). kairosd
// (remote/store.ts) validates shapes first, so these checks only keep the table honest.
//
// Handlers (writer):
//   remote.configure     command: upsert remote_settings; event remote.configured
//   device.pair_begin    command: a new open offer holding only its code's hash; event pairing.opened
//   device.pair_cancel   command: an open offer becomes cancelled; event pairing.closed
//   device.pair_complete apply (the gateway's POST /api/pair): consume, or count a wrong try
//   device.update        command: label, access, project scope; event device.updated
//   device.revoke        command: revoked_at and reason; event device.revoked
//   device.settings_update  command (KAI-306): the Mac's changes for one phone; event device.settings_updated
//   device.settings_report  apply (KAI-306): a phone's own values and confirmations, and what it still has to apply
//   device.touch         apply: last_seen_at (no event: presence is telemetry, not a domain change)
//   remote.sweep         apply: expire offers past expires_at and revoke devices unused 30 days
// Queries (reader):
//   remote.settings      the one settings row, or the defaults before the first configure
//   device.list          devices (revoked only when asked) and open offers
//   device.get           one device row, revoked or not
//   device.settings      one live device's settings record (KAI-306), or null before its first report
//   remote.project_of    the project of each task, agent, session, workspace, or attention reference
//   remote.receipt       one command receipt, for replay

import { sameSettingValue } from "@kairos/domain/device-settings";

type Args = Record<string, unknown>;

interface RemoteTx {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
  run(sql: string, ...params: unknown[]): unknown;
  now(): number;
  newId(): string;
  appendEvent(type: string, aggregate: { type: string; id: string }, payload: unknown): number;
}

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}

/** A refusal with a KSP code; the storage worker keeps `code` and `details` across the boundary (M5 section 5.3). */
export class RemoteStoreRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RemoteStoreRefusal";
    this.code = code;
    this.details = details;
  }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw new RemoteStoreRefusal(code, message, details);
};

/** Strategy section 5: five wrong tries burn an open offer. */
export const MAX_FAILED_ATTEMPTS = 5;
/** Strategy section 8 item 2: a device unused this long is revoked by the sweep. */
export const IDLE_EXPIRY_MS = 30 * 24 * 3_600_000;
export const IDLE_EXPIRY_REASON = "expired after 30 days unused";

const ACCESS = ["observe", "respond", "operate"];
const PLATFORMS = ["iphone", "ipad", "android", "browser"] as const;
const iso = (ms: number) => new Date(ms).toISOString();

function hasPlatformColumn(db: Pick<QueryDb, "all">): boolean {
  return (db.all("PRAGMA table_info(devices)") as { name: string }[]).some((c) => c.name === "platform");
}

function normalizePlatform(value: unknown): string | null {
  return typeof value === "string" && (PLATFORMS as readonly string[]).includes(value) ? value : null;
}

export type SettingsRow = { enabled: 0 | 1; https_port: number; owner_only: 0 | 1; keep_awake: 0 | 1; ack_ct_notice: 0 | 1; updated_at: string | null };
export type DeviceRow = {
  device_id: string; label: string; public_key_jwk: string; key_thumbprint: string; access: string; project_scope: string;
  tailscale_login: string | null; tailscale_node: string | null; platform?: string | null; created_at: string; last_seen_at: string | null; revoked_at: string | null; revoked_reason: string | null;
};
export type OfferRow = { offer_id: string; code_hash: string; access: string; project_scope: string; created_at: string; expires_at: string; failed_attempts: number; state: string; device_id: string | null };

const DEFAULTS: SettingsRow = { enabled: 0, https_port: 8443, owner_only: 1, keep_awake: 0, ack_ct_notice: 0, updated_at: null };

function settings(db: Pick<QueryDb, "get">): SettingsRow {
  return (db.get("SELECT enabled, https_port, owner_only, keep_awake, ack_ct_notice, updated_at FROM remote_settings WHERE id = 1") as SettingsRow | undefined) ?? DEFAULTS;
}

function scopeText(value: unknown): string {
  if (value === "all") return JSON.stringify("all");
  if (Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string")) return JSON.stringify([...new Set(value as string[])].sort());
  return refuse("E_INVALID_ARGUMENT", 'project_scope must be "all" or a non-empty list of project IDs');
}

function access(value: unknown): string {
  return typeof value === "string" && ACCESS.includes(value) ? value : refuse("E_INVALID_ARGUMENT", "access must be observe, respond, or operate");
}

function text(args: Args, field: string): string {
  const value = args[field];
  return typeof value === "string" && value.length > 0 ? value : refuse("E_INVALID_ARGUMENT", `${field} is required`);
}

function device(db: Pick<QueryDb, "get">, id: unknown): DeviceRow | undefined {
  return db.get("SELECT * FROM devices WHERE device_id = ?", id) as DeviceRow | undefined;
}

/** Event payloads never carry a key, a code, or a code hash: subscribers and backups see only the facts. */
function devicePayload(row: DeviceRow): Record<string, unknown> {
  return { device_id: row.device_id, label: row.label, access: row.access, project_scope: JSON.parse(row.project_scope), tailscale_login: row.tailscale_login, revoked_at: row.revoked_at };
}

function closeOffer(tx: RemoteTx, offer: OfferRow, state: "consumed" | "cancelled" | "expired" | "burned", deviceId: string | null = null): void {
  tx.run("UPDATE pairing_offers SET state = ?, device_id = ? WHERE offer_id = ?", state, deviceId, offer.offer_id);
  tx.appendEvent("pairing.closed", { type: "pairing_offer", id: offer.offer_id }, { offer_id: offer.offer_id, state, device_id: deviceId });
}

function remoteConfigure(tx: RemoteTx, raw: unknown): SettingsRow {
  const args = raw as Args;
  const environmentId = text(args, "environment_id");
  const now = iso(tx.now());
  const before = settings(tx);
  const flag = (field: keyof SettingsRow) => (typeof args[field] === "boolean" ? (args[field] ? 1 : 0) : before[field]);
  const port = args["https_port"] === undefined ? before.https_port : args["https_port"];
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) return refuse("E_INVALID_ARGUMENT", "https_port must be 1 to 65535");
  tx.run(
    `INSERT INTO remote_settings (id, enabled, https_port, owner_only, keep_awake, ack_ct_notice, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, https_port = excluded.https_port, owner_only = excluded.owner_only,
       keep_awake = excluded.keep_awake, ack_ct_notice = excluded.ack_ct_notice, updated_at = excluded.updated_at`,
    flag("enabled"), port, flag("owner_only"), flag("keep_awake"), flag("ack_ct_notice"), now,
  );
  const after = settings(tx);
  tx.appendEvent("remote.configured", { type: "remote", id: environmentId }, {
    enabled: after.enabled === 1, https_port: after.https_port, owner_only: after.owner_only === 1, keep_awake: after.keep_awake === 1, ack_ct_notice: after.ack_ct_notice === 1,
  });
  return after;
}

/** The receipt keeps only the offer's ID and expiry: the code is returned to the caller once and never stored. */
function pairBegin(tx: RemoteTx, raw: unknown): { offer_id: string; expires_at: string } {
  const args = raw as Args;
  const codeHash = text(args, "code_hash");
  if (!/^[0-9a-f]{64}$/.test(codeHash)) return refuse("E_INVALID_ARGUMENT", "code_hash must be a SHA-256 hex digest");
  const ttl = args["ttl_ms"];
  if (!Number.isInteger(ttl) || (ttl as number) < 1) return refuse("E_INVALID_ARGUMENT", "ttl_ms must be a positive integer");
  const now = tx.now();
  const offerId = tx.newId();
  const expiresAt = iso(now + (ttl as number));
  const level = access(args["access"]);
  const scope = scopeText(args["project_scope"]);
  if (tx.get("SELECT 1 FROM pairing_offers WHERE code_hash = ? AND state = 'open'", codeHash) !== undefined) return refuse("E_INVALID_ARGUMENT", "an open offer already has this code; draw a new one");
  tx.run("INSERT INTO pairing_offers (offer_id, code_hash, access, project_scope, created_at, expires_at, failed_attempts, state) VALUES (?, ?, ?, ?, ?, ?, 0, 'open')",
    offerId, codeHash, level, scope, iso(now), expiresAt);
  tx.appendEvent("pairing.opened", { type: "pairing_offer", id: offerId }, { offer_id: offerId, access: level, project_scope: JSON.parse(scope), expires_at: expiresAt });
  return { offer_id: offerId, expires_at: expiresAt };
}

function pairCancel(tx: RemoteTx, raw: unknown): { offer_id: string; state: string } {
  const args = raw as Args;
  const offer = tx.get("SELECT * FROM pairing_offers WHERE offer_id = ?", args["offer_id"]) as OfferRow | undefined;
  if (offer === undefined) return refuse("E_NOT_FOUND", "no pairing offer with that offer_id");
  if (offer.state !== "open") return { offer_id: offer.offer_id, state: offer.state };
  closeOffer(tx, offer, "cancelled");
  return { offer_id: offer.offer_id, state: "cancelled" };
}

export type PairOutcome =
  | { outcome: "paired"; device: DeviceRow; offer_id: string }
  | { outcome: "invalid"; reason: string }
  | { outcome: "expired"; state: string };

/**
 * POST /api/pair. Returns its outcome instead of throwing, so a wrong try's count and a burn
 * commit: a throw would roll them back. A wrong code counts against every open offer, because it
 * cannot name one; offers are few and short-lived, so this costs a real user nothing.
 */
function pairComplete(tx: RemoteTx, raw: unknown): PairOutcome {
  const args = raw as Args;
  const now = tx.now();
  const codeHash = text(args, "code_hash");
  const matched = tx.get("SELECT * FROM pairing_offers WHERE code_hash = ? ORDER BY created_at DESC LIMIT 1", codeHash) as OfferRow | undefined;
  if (matched === undefined || matched.state !== "open") {
    if (matched !== undefined) return { outcome: "expired", state: matched.state };
    for (const offer of tx.all("SELECT * FROM pairing_offers WHERE state = 'open'") as OfferRow[]) {
      const tries = offer.failed_attempts + 1;
      tx.run("UPDATE pairing_offers SET failed_attempts = ? WHERE offer_id = ?", tries, offer.offer_id);
      if (tries >= MAX_FAILED_ATTEMPTS) closeOffer(tx, offer, "burned");
    }
    return { outcome: "invalid", reason: "no open pairing offer has that code" };
  }
  if (Date.parse(matched.expires_at) <= now) {
    closeOffer(tx, matched, "expired");
    return { outcome: "expired", state: "expired" };
  }
  const thumbprint = text(args, "key_thumbprint");
  // A key pairs once; a revoked device's key never comes back (the phone deletes it on revoke).
  if (tx.get("SELECT 1 FROM devices WHERE key_thumbprint = ?", thumbprint) !== undefined) return { outcome: "invalid", reason: "this device key is already paired" };
  const deviceId = tx.newId();
  const login = typeof args["tailscale_login"] === "string" ? args["tailscale_login"] : null;
  const node = typeof args["tailscale_node"] === "string" ? args["tailscale_node"] : null;
  const platform = normalizePlatform(args["platform"]);
  if (hasPlatformColumn(tx)) {
    tx.run(
      `INSERT INTO devices (device_id, label, public_key_jwk, key_thumbprint, access, project_scope, tailscale_login, tailscale_node, platform, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      deviceId, text(args, "label"), text(args, "public_key_jwk"), thumbprint, matched.access, matched.project_scope, login, node, platform, iso(now), iso(now),
    );
  } else {
    tx.run(
      `INSERT INTO devices (device_id, label, public_key_jwk, key_thumbprint, access, project_scope, tailscale_login, tailscale_node, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      deviceId, text(args, "label"), text(args, "public_key_jwk"), thumbprint, matched.access, matched.project_scope, login, node, iso(now), iso(now),
    );
  }
  const row = device(tx, deviceId)!;
  closeOffer(tx, matched, "consumed", deviceId);
  tx.appendEvent("device.paired", { type: "device", id: deviceId }, { ...devicePayload(row), offer_id: matched.offer_id });
  return { outcome: "paired", device: row, offer_id: matched.offer_id };
}

function deviceUpdate(tx: RemoteTx, raw: unknown): DeviceRow {
  const args = raw as Args;
  const row = device(tx, args["device_id"]) ?? refuse("E_NOT_FOUND", "no device with that device_id");
  if (row.revoked_at !== null) return refuse("E_DEVICE_REVOKED", "this device was revoked; pair it again instead", { device_id: row.device_id });
  const label = args["label"] === undefined ? row.label : text(args, "label");
  const level = args["access"] === undefined ? row.access : access(args["access"]);
  const scope = args["project_scope"] === undefined ? row.project_scope : scopeText(args["project_scope"]);
  tx.run("UPDATE devices SET label = ?, access = ?, project_scope = ? WHERE device_id = ?", label, level, scope, row.device_id);
  const updated = device(tx, row.device_id)!;
  tx.appendEvent("device.updated", { type: "device", id: row.device_id }, devicePayload(updated));
  return updated;
}

function revoke(tx: RemoteTx, row: DeviceRow, reason: string | null): DeviceRow {
  tx.run("UPDATE devices SET revoked_at = ?, revoked_reason = ? WHERE device_id = ?", iso(tx.now()), reason, row.device_id);
  // KAI-306: a revoked phone's settings go with it, for a manual revoke and for the idle sweep.
  tx.run("DELETE FROM device_settings WHERE device_id = ?", row.device_id);
  const revoked = device(tx, row.device_id)!;
  tx.appendEvent("device.revoked", { type: "device", id: row.device_id }, { ...devicePayload(revoked), reason });
  return revoked;
}

function deviceRevoke(tx: RemoteTx, raw: unknown): DeviceRow {
  const args = raw as Args;
  const row = device(tx, args["device_id"]) ?? refuse("E_NOT_FOUND", "no device with that device_id");
  if (row.revoked_at !== null) return row;
  return revoke(tx, row, typeof args["reason"] === "string" && args["reason"].length > 0 ? args["reason"] : null);
}

export type DeviceSettingsRow = { device_id: string; reported_json: string; reported_at: string; pending_json: string; revision: number };
export type PendingSetting = { value: unknown; set_at: number; revision: number };

const settingsRow = (db: Pick<QueryDb, "get">, id: unknown): DeviceSettingsRow | undefined =>
  db.get("SELECT * FROM device_settings WHERE device_id = ?", id) as DeviceSettingsRow | undefined;
const pendingOf = (row: DeviceSettingsRow | undefined): Record<string, PendingSetting> => (row === undefined ? {} : JSON.parse(row.pending_json) as Record<string, PendingSetting>);

function liveDevice(tx: RemoteTx, id: unknown): DeviceRow {
  const row = device(tx, id) ?? refuse("E_NOT_FOUND", "no device with that device_id");
  return row.revoked_at === null ? row : refuse("E_DEVICE_REVOKED", "this device was revoked", { device_id: row.device_id });
}

/**
 * KAI-306: the Mac's changes wait here until the phone confirms them. The receipt keeps only the
 * device and revision, and the event only the key names, so revoking the device removes every value.
 */
function deviceSettingsUpdate(tx: RemoteTx, raw: unknown): { device_id: string; revision: number } {
  const args = raw as Args;
  const { device_id } = liveDevice(tx, args["device_id"]);
  const row = settingsRow(tx, device_id) ?? refuse("E_INVALID_ARGUMENT", "this device has not reported its settings; update and open Kairos on it");
  const reported = JSON.parse(row.reported_json) as Record<string, unknown>;
  const changes = args["changes"] as Record<string, unknown>;
  const unsupported = Object.keys(changes).filter((key) => !Object.hasOwn(reported, key));
  if (unsupported.length > 0) return refuse("E_INVALID_ARGUMENT", `this device does not have its own ${unsupported.join(", ")}`);
  const revision = row.revision + 1;
  const pending = pendingOf(row);
  for (const [key, value] of Object.entries(changes)) pending[key] = { value, set_at: tx.now(), revision };
  tx.run("UPDATE device_settings SET pending_json = ?, revision = ? WHERE device_id = ?", JSON.stringify(pending), revision, device_id);
  tx.appendEvent("device.settings_updated", { type: "device", id: device_id }, { device_id, revision, keys: Object.keys(changes).sort() });
  return { device_id, revision };
}

/**
 * KAI-306: a phone's report. Its values replace the last ones. A waiting change ends when the phone
 * says it applied that revision, already has the value, no longer has the setting, or changed the
 * setting itself after the Mac did: the later change wins, one setting at a time. `changed_at` is
 * when the phone made each change, on this Mac's clock: the phone sends how long ago it was.
 */
function deviceSettingsReport(tx: RemoteTx, raw: unknown): { row: DeviceSettingsRow; changed: boolean } {
  const args = raw as Args;
  const { device_id } = liveDevice(tx, args["device_id"]);
  const values = args["values"] as Record<string, unknown>;
  const changedAt = args["changed_at"] as Record<string, number>;
  const applied = typeof args["applied_revision"] === "number" ? args["applied_revision"] : -1;
  const before = settingsRow(tx, device_id);
  const pending = pendingOf(before);
  const now = tx.now();
  const kept = Object.fromEntries(Object.entries(pending).filter(([key, change]) => {
    const phoneIsLater = (changedAt[key] ?? 0) > change.set_at;
    return Object.hasOwn(values, key) && change.revision > applied && !phoneIsLater && !sameSettingValue(values[key], change.value);
  }));
  tx.run(
    `INSERT INTO device_settings (device_id, reported_json, reported_at, pending_json, revision) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT (device_id) DO UPDATE SET reported_json = excluded.reported_json, reported_at = excluded.reported_at, pending_json = excluded.pending_json`,
    device_id, JSON.stringify(values), iso(now), JSON.stringify(kept),
  );
  const changed = before === undefined || !sameSettingValue(JSON.parse(before.reported_json), values) || Object.keys(kept).length !== Object.keys(pending).length;
  return { row: settingsRow(tx, device_id)!, changed };
}

function deviceTouch(tx: RemoteTx, raw: unknown): { touched: boolean } {
  const row = device(tx, (raw as Args)["device_id"]);
  if (row === undefined || row.revoked_at !== null) return { touched: false };
  tx.run("UPDATE devices SET last_seen_at = ? WHERE device_id = ?", iso(tx.now()), row.device_id);
  return { touched: true };
}

function sweep(tx: RemoteTx, raw: unknown): { expired_offers: string[]; revoked_devices: string[] } {
  const now = tx.now();
  const idle = Number.isInteger((raw as Args | undefined)?.["idle_ms"]) ? ((raw as Args)["idle_ms"] as number) : IDLE_EXPIRY_MS;
  const expired: string[] = [];
  for (const offer of tx.all("SELECT * FROM pairing_offers WHERE state = 'open' AND expires_at <= ?", iso(now)) as OfferRow[]) {
    closeOffer(tx, offer, "expired");
    expired.push(offer.offer_id);
  }
  const revoked: string[] = [];
  for (const row of tx.all("SELECT * FROM devices WHERE revoked_at IS NULL AND COALESCE(last_seen_at, created_at) <= ?", iso(now - idle)) as DeviceRow[]) {
    revoke(tx, row, IDLE_EXPIRY_REASON);
    revoked.push(row.device_id);
  }
  return { expired_offers: expired, revoked_devices: revoked };
}

const PROJECT_OF: Record<string, string> = {
  project: "SELECT id AS project_id FROM projects WHERE id = ?",
  task: "SELECT project_id FROM tasks WHERE id = ?",
  // KAI-119: canvas rows may name a task by key (case-insensitive, as canvas.task resolves it).
  // KAI-156 lane F: or by a former key (task_key_aliases) after a rekey.
  task_key: "WITH k(v) AS (SELECT upper(?)) SELECT t.project_id FROM tasks t, k WHERE upper(t.key) = k.v UNION ALL SELECT t.project_id FROM task_key_aliases a JOIN tasks t ON t.id = a.task_id, k WHERE upper(a.key) = k.v LIMIT 1",
  agent: "SELECT t.project_id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE a.id = ?",
  session: "SELECT t.project_id FROM sessions s JOIN tasks t ON t.id = s.task_id WHERE s.id = ?",
  workspace: "SELECT t.project_id FROM workspaces w JOIN tasks t ON t.id = w.task_id WHERE w.id = ?",
  attention: "SELECT t.project_id FROM attention a JOIN tasks t ON t.id = a.task_id WHERE a.id = ?",
  // KAI-128: a schedule belongs to its task's project.
  schedule: "SELECT t.project_id FROM schedules s JOIN tasks t ON t.id = s.task_id WHERE s.id = ?",
};

export const handlers: Record<string, (tx: RemoteTx, args: unknown) => unknown> = {
  "remote.configure": remoteConfigure,
  "device.pair_begin": pairBegin,
  "device.pair_cancel": pairCancel,
  "device.pair_complete": pairComplete,
  "device.update": deviceUpdate,
  "device.revoke": deviceRevoke,
  "device.settings_update": deviceSettingsUpdate,
  "device.settings_report": deviceSettingsReport,
  "device.touch": deviceTouch,
  "remote.sweep": sweep,
};

export const queries: Record<string, (db: QueryDb, params: unknown) => unknown> = {
  "remote.settings": (db) => settings(db),
  "device.list": (db, raw) => ({
    devices: db.all(`SELECT * FROM devices ${(raw as Args | undefined)?.["include_revoked"] === true ? "" : "WHERE revoked_at IS NULL"} ORDER BY created_at, device_id`),
    offers: db.all("SELECT offer_id, access, project_scope, expires_at, state FROM pairing_offers WHERE state = 'open' ORDER BY created_at, offer_id"),
  }),
  "device.get": (db, raw) => device(db, (raw as Args)["device_id"]) ?? null,
  "device.settings": (db, raw) => settingsRow(db, (raw as Args)["device_id"]) ?? null,
  /**
   * M12 project scope: the project each reference belongs to, or null (unknown record, or a
   * host-scoped one). Sessions here are durable ones; kairosd adds its in-memory Phase 0 records.
   */
  "remote.project_of": (db, raw) => {
    const refs = (raw as Args)["refs"] as { kind: string; id: string }[];
    return refs.map(({ kind, id }) => {
      // Before 0029 (a store migrated part way) a key is a current key only.
      const sql = kind === "task_key" && db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") === undefined
        ? "SELECT project_id FROM tasks WHERE upper(key) = upper(?) LIMIT 1"
        : PROJECT_OF[kind];
      if (sql === undefined) return null;
      return (db.get(sql, id) as { project_id: string } | undefined)?.project_id ?? null;
    });
  },
  "remote.receipt": (db, raw) => db.get("SELECT * FROM command_receipts WHERE command_id = ?", (raw as Args)["command_id"]) ?? null,
};

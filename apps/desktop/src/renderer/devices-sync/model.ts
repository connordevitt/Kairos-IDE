// KAI-193 L4: pure derivations for the Devices and sync screen (M21 section 10), so every
// wording rule and cell choice has a direct test. No dot-separator joins (M20-C14): each fact is its
// own string, and the views render them as separate spans.
import { ago } from "../remote/format.js";
import { emptyCell } from "./parse.js";
import type { CatalogProject, Cell, DevicePlatform, Host, Peers, PhoneDevice, RowState, SyncStatus } from "./types.js";

/** M21 section 5.2's skew limit `[Proposed]`: past it, the header warns. Display only, not a gate. */
export const SKEW_WARN_MS = 5 * 60_000;

/** This device first, then the other host devices by name, then mobile companion devices. */
export function columns(status: SyncStatus | null, phones: readonly PhoneDevice[], thisLabel = "This device"): Host[] {
  const hosts = status?.hosts ?? [];
  const self = hosts.find((h) => h.kind === "this" || h.hostId === status?.hostId) ?? null;
  const me: Host = self !== null ? { ...self, kind: "this" } : {
    hostId: status?.hostId ?? "this-mac", kind: "this", label: thisLabel, model: null, online: true, lastSeenAt: null,
    kairosVersion: null, schemaVersion: null, syncProtocol: null, githubLogin: null, lastSyncAt: null, behindBy: null, clockSkewMs: null, pairedWith: null,
  };
  const macs = hosts.filter((h) => h !== self && h.hostId !== me.hostId).map((h) => ({ ...h, kind: "mac" as const }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const phoneCols: Host[] = phones.map((p) => ({
    hostId: `phone:${p.deviceId}`, kind: "phone", label: p.label, model: null, online: p.connected, lastSeenAt: p.lastSeenAt,
    kairosVersion: null, schemaVersion: null, syncProtocol: null, githubLogin: null, lastSyncAt: null, behindBy: null, clockSkewMs: null,
    pairedWith: me.label, platform: p.platform ?? null,
  }));
  return [me, ...macs, ...phoneCols];
}

/** Human-readable platform tag for a companion mobile device. */
export function platformLabel(platform: DevicePlatform | null | undefined, label = ""): string {
  const resolved = platform ?? (/iphone/i.test(label) ? "iphone" : /ipad/i.test(label) ? "ipad" : /android/i.test(label) ? "android" : /browser/i.test(label) ? "browser" : null);
  switch (resolved) {
    case "iphone": return "iPhone";
    case "ipad": return "iPad";
    case "android": return "Android";
    case "browser": return "Browser";
    default: return "Mobile device";
  }
}

/** True when the peer's sync protocol major version differs from this device's (sync pauses). */
export function protocolDiffers(host: Host, me: Host): boolean {
  if (host.kind === "phone" || host === me) return false;
  return host.syncProtocol !== null && me.syncProtocol !== null && host.syncProtocol !== me.syncProtocol;
}

/** True when only the database schema version differs from this device's (sync continues). */
export function schemaDiffers(host: Host, me: Host): boolean {
  if (host.kind === "phone" || host === me || protocolDiffers(host, me)) return false;
  return host.schemaVersion !== null && me.schemaVersion !== null && host.schemaVersion !== me.schemaVersion;
}

/** True when the host runs a different schema or sync protocol from this device. */
export function versionDiffers(host: Host, me: Host): boolean {
  return protocolDiffers(host, me) || schemaDiffers(host, me);
}

/** The Mac to update when two versions differ: the one with the lower schema (or protocol). */
export function hostToUpdate(host: Host, me: Host): Host {
  const a = host.syncProtocol ?? 0;
  const b = me.syncProtocol ?? 0;
  if (a !== b) return a < b ? host : me;
  return (host.schemaVersion ?? 0) < (me.schemaVersion ?? 0) ? host : me;
}

/** A host's cell when kairosd did not report one: read from the catalog and the host's state. */
function derivedCell(project: CatalogProject, host: Host, me: Host): Cell {
  if (host.online === false && host.kind === "mac") return { ...emptyCell("offline"), lastSeenAt: host.lastSeenAt, behindBy: host.behindBy };
  if (protocolDiffers(host, me)) return { ...emptyCell("needs_update"), updateHost: hostToUpdate(host, me).label };
  const entry = project.hosts.find((h) => h.hostId === host.hostId);
  if (entry === undefined || !entry.installed) return emptyCell("not_here");
  if (entry.repositories.some((r) => r.path === null)) return emptyCell("data_only");
  return { ...emptyCell("up_to_date"), syncedAt: host.lastSyncAt };
}

/** Exactly one M21 section 10 state for (project, column). */
export function cellFor(project: CatalogProject, host: Host, all: readonly Host[], status: SyncStatus | null): Cell {
  const me = all[0]!;
  if (host.kind === "phone") {
    // A phone sees what its Mac holds; it never clones, so Data only reads as up to date there.
    const mac = cellFor(project, me, all, status);
    const kind = mac.kind === "syncing" || mac.kind === "data_only" || mac.kind === "conflict" ? "up_to_date" : mac.kind;
    return { ...mac, kind, via: me.label };
  }
  const reported = status?.cells.get(project.projectId)?.get(host.hostId);
  if (reported !== undefined) {
    if (reported.kind === "needs_update" && reported.updateHost === null) return { ...reported, updateHost: hostToUpdate(host, me).label };
    if (reported.kind === "offline" && reported.lastSeenAt === null) return { ...reported, lastSeenAt: host.lastSeenAt, behindBy: reported.behindBy ?? host.behindBy };
    return reported;
  }
  return derivedCell(project, host, me);
}

export type CellText = { label: string; detail: string | null; tone: "ok" | "busy" | "muted" | "warn" | "off" };

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function megabytes(bytes: number): string {
  const mb = bytes / 1_000_000;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/** "14:02" today, else "Dec 9, 14:02", in the viewer's locale and time zone. */
export function clockTime(iso: string | null, now: number): string | null {
  if (iso === null) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** "12 s ago" under a minute, else the Remote panel's wording. */
export function syncedAgo(iso: string | null, now: number): string {
  if (iso === null) return "not yet";
  const ms = now - Date.parse(iso);
  if (Number.isFinite(ms) && ms >= 0 && ms < 60_000) return `${Math.max(1, Math.round(ms / 1_000))} s ago`;
  return ago(iso, now);
}

export function cellText(cell: Cell, now: number): CellText {
  switch (cell.kind) {
    case "up_to_date":
      return { label: "Up to date", detail: cell.via !== null ? `Through ${cell.via}` : cell.syncedAt !== null ? `Synced ${syncedAgo(cell.syncedAt, now)}` : null, tone: "ok" };
    case "syncing": {
      const parts = [cell.pendingChanges > 0 ? plural(cell.pendingChanges, "change") : null, cell.pendingBytes > 0 ? megabytes(cell.pendingBytes) : null]
        .filter((p): p is string => p !== null);
      return { label: "Syncing", detail: parts.length === 0 ? null : `${parts.join(" and ")} to go`, tone: "busy" };
    }
    case "data_only": return { label: "Data only", detail: "No clone here, so agents cannot launch here", tone: "muted" };
    case "not_here": return { label: "Not on this device", detail: cell.via !== null ? `Not on ${cell.via}` : null, tone: "off" };
    case "conflict": return { label: "Conflict", detail: `${plural(cell.conflicts, "conflict copy", "conflict copies")}`, tone: "warn" };
    case "needs_update": return { label: "Needs update", detail: cell.updateHost !== null ? `Update Kairos on ${cell.updateHost}` : null, tone: "warn" };
    case "offline": {
      const seen = clockTime(cell.lastSeenAt, now);
      const behind = cell.behindBy === null ? null : cell.behindBy === 0 ? "up to date then" : `${plural(cell.behindBy, "change")} behind then`;
      return { label: "Offline", detail: [seen === null ? null : `Last seen ${seen}`, behind].filter((p): p is string => p !== null).join(", ") || null, tone: "off" };
    }
  }
}

/** The facts under a column's name, one string each (rendered as separate lines). */
export function headerFacts(host: Host, me: Host, now: number): { text: string; tone?: "warn" | "off" | "ok" }[] {
  const facts: { text: string; tone?: "warn" | "off" | "ok" }[] = [];
  if (host.kind === "phone") {
    facts.push({ text: platformLabel(host.platform, host.label) });
    facts.push({ text: "Cannot run sessions or host agent jobs", tone: "off" });
    facts.push({ text: `Paired with ${host.pairedWith ?? "this device"}` });
    facts.push(host.online === true ? { text: "Connected now", tone: "ok" } : { text: `Last seen ${ago(host.lastSeenAt, now)}`, tone: "off" });
    return facts;
  }
  if (host.online === true) facts.push({ text: "Tailscale online", tone: "ok" });
  else if (host.online === false) facts.push({ text: `Offline, last seen ${clockTime(host.lastSeenAt, now) ?? "never"}`, tone: "off" });
  else facts.push({ text: "Tailscale state unknown", tone: "off" });
  if (host.kairosVersion !== null || host.schemaVersion !== null) {
    const version = [host.kairosVersion === null ? null : `Kairos ${host.kairosVersion}`, host.schemaVersion === null ? null : `schema ${host.schemaVersion}`]
      .filter((p): p is string => p !== null).join(", ");
    if (protocolDiffers(host, me)) {
      facts.push({ text: `${version} (sync paused)`, tone: "warn" });
      facts.push({ text: `Update Kairos on ${hostToUpdate(host, me).label}`, tone: "warn" });
    } else if (schemaDiffers(host, me)) {
      facts.push({ text: `${version} (still syncing)`, tone: "warn" });
      facts.push({ text: `Update Kairos on ${hostToUpdate(host, me).label}`, tone: "warn" });
    } else {
      facts.push({ text: version });
    }
  }
  if (host.githubLogin !== null) facts.push({ text: `GitHub ${host.githubLogin}` });
  if (host.kind !== "this") {
    facts.push({ text: host.lastSyncAt === null ? "Never synced" : `Last sync ${syncedAgo(host.lastSyncAt, now)}` });
    if (host.behindBy !== null) facts.push(host.behindBy === 0 ? { text: "Up to date", tone: "ok" } : { text: `Behind by ${plural(host.behindBy, "change")}`, tone: "warn" });
  }
  if (host.clockSkewMs !== null && Math.abs(host.clockSkewMs) > SKEW_WARN_MS) {
    const min = Math.round(Math.abs(host.clockSkewMs) / 60_000);
    facts.push({ text: `Clock ${min} min ${host.clockSkewMs > 0 ? "ahead" : "behind"}`, tone: "warn" });
  }
  return facts;
}

export type PillTone = "ok" | "busy" | "off" | "attention";
export type SyncPillLabel = { text: string; tone: PillTone };

/**
 * The title-bar pill (M21 section 10): live health, not the saved switch. Hidden while sync is
 * off or peer.list is missing, so the screen ships dark. Health is L2's phase; changes and
 * peers come from L1's sync.status when it is there.
 */
export function syncPill(peers: Peers | null, peersRow: RowState, status: SyncStatus | null): SyncPillLabel | null {
  if (peersRow !== "ready" || peers === null || !peers.available) return null;
  // The user just switched sync off: say so until kairosd reports off.
  if (peers.phase === "stopping") return { text: "Turning off sync…", tone: "busy" };
  if (!peers.enabled) return null;
  const join = peers.pendingJoins[0];
  if (join !== undefined) return { text: `${join.label} wants to join`, tone: "attention" };
  const all = columns(status, []);
  const me = all[0]!;
  const macs = all.filter((h) => h.kind === "mac");
  if (peers.phase === "paused" || macs.some((h) => protocolDiffers(h, me))) return { text: "Sync paused: update needed", tone: "attention" };
  // L2's "degraded": switched on but this device cannot reach its peers (gateway or Tailscale down).
  if (peers.phase === "degraded") return { text: "Sync needs attention", tone: "attention" };
  const pending = status?.pendingChanges ?? 0;
  if (pending > 0) return { text: `Syncing ${plural(pending, "change")}…`, tone: "busy" };
  if (peers.phase === "starting") return { text: "Syncing…", tone: "busy" };
  if (macs.some((h) => schemaDiffers(h, me))) return { text: "Update available", tone: "attention" };
  const offline = macs.filter((h) => h.online === false);
  if (offline.length === 1) return { text: `${offline[0]!.label} offline`, tone: "off" };
  if (offline.length > 1) return { text: `${offline.length} devices offline`, tone: "off" };
  // R3 L4-m1: "Synced" only with L1's sync.status behind it; without it, say only that sync is on.
  return status === null ? { text: "Sync on", tone: "ok" } : { text: "Synced", tone: "ok" };
}

/** The switch's live line: health beside the saved intent, as M12's Remote panel words it. */
export function syncLiveLine(peers: Pick<Peers, "enabled" | "phase" | "peerSetId">): string {
  if (peers.phase === "stopping") return "Turning off sync…";
  if (!peers.enabled) return peers.phase === "off" ? "Off" : "Turning off sync…";
  switch (peers.phase) {
    case "on": return peers.peerSetId === null ? "On, no other devices yet" : "On";
    case "starting": return "Starting…";
    case "paused": return "Paused until every device runs the same sync version";
    case "degraded": return "On, but your other devices cannot reach this one. Check Remote access.";
    case "off": return "Starting…";
  }
}

/** Catalog rows sorted by name; falls back to the cell map's projects when the catalog is missing. */
export function projectRows(catalog: CatalogProject[] | null, status: SyncStatus | null, names: ReadonlyMap<string, string>): CatalogProject[] {
  if (catalog !== null) return [...catalog].sort((a, b) => a.name.localeCompare(b.name));
  const ids = status === null ? [...names.keys()] : [...status.cells.keys()];
  return ids.map((projectId) => ({ projectId, name: names.get(projectId) ?? projectId, prefix: null, hosts: [] }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** "MacBook at 4f357d4f, Mac Mini at 9f48ffd0 (2 behind)" as one entry per Mac. */
export function repoLine(label: string, head: string | null, ahead: number | null, behind: number | null): string {
  const counts = [ahead !== null && ahead > 0 ? `${ahead} ahead` : null, behind !== null && behind > 0 ? `${behind} behind` : null]
    .filter((p): p is string => p !== null);
  const at = head === null ? `${label}: no clone` : `${label} at ${head.slice(0, 8)}`;
  return counts.length === 0 ? at : `${at} (${counts.join(", ")})`;
}

/** Normalized repository name from an origin URL, for headings. */
export function repoName(originUrl: string): string {
  const tail = originUrl.replace(/\.git$/, "").split(/[/:]/).filter(Boolean);
  return tail.slice(-2).join("/") || originUrl;
}

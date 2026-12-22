// Display text for remote access (KAI-094 strategy sections 4.1 and 4.2).
// Pure functions, so every wording rule has a direct test.
import { joinDisplayParts } from "@kairos/domain/format-status";
import type { Access, Check, Device, ProjectScope, RemoteStatus } from "./types.js";
import { activeDevices, type RemoteView } from "./store.js";

export type PillTone = "off" | "on" | "attention";

/** The sidebar footer pill, or null when this coordinator has no remote access. */
export function pillLabel(view: RemoteView): { text: string; tone: PillTone } | null {
  const { status } = view;
  if (view.phase === "unsupported" || status === null) return null;
  if (!status.enabled) return { text: "Remote off", tone: "off" };
  if (status.phase === "starting") return { text: "Remote starting…", tone: "off" };
  if (status.phase === "on" && firstFailure(status.checks) === null) {
    const n = activeDevices(view.devices).length;
    return { text: `Remote on · ${n} ${n === 1 ? "device" : "devices"}`, tone: "on" };
  }
  return { text: "Remote needs attention", tone: "attention" };
}

export function firstFailure(checks: Check[]): Check | null {
  return checks.find((c) => c.state === "fail") ?? null;
}

/**
 * The checklist as shown: rows after the first failure render as skipped even
 * if a stale row says otherwise (strategy section 4.1 item 2).
 */
export function displayChecks(checks: Check[]): Check[] {
  let failed = false;
  return checks.map((check) => {
    if (failed) return check.state === "skipped" ? check : { ...check, state: "skipped", fix: null };
    if (check.state === "fail") failed = true;
    return check;
  });
}

/** The live line under the switch. It describes health; the switch itself shows saved intent. */
export function liveLine(status: RemoteStatus): { text: string; tone: "off" | "on" | "degraded"; url: string | null } {
  if (!status.enabled) {
    return status.phase === "off" ? { text: "Off", tone: "off", url: null } : { text: "Turning off…", tone: "off", url: null };
  }
  const failure = firstFailure(status.checks);
  if (failure !== null) return { text: `On, but not reachable: ${failure.summary}`, tone: "degraded", url: null };
  if (status.phase === "on" && status.url !== null) {
    const url = status.url.replace(/\/$/, "");
    return { text: `On · ${url}`, tone: "on", url };
  }
  if (status.phase === "starting" || status.phase === "off") return { text: "Starting…", tone: "off", url: null };
  return { text: "On, but not reachable: reconnecting to Tailscale", tone: "degraded", url: null };
}

export const ACCESS_LABEL: Record<Access, string> = { observe: "Observe", respond: "Respond", operate: "Operate" };

export const ACCESS_HELP: Record<Access, string> = {
  observe: "See tasks, agents, and terminals",
  respond: "…and answer approvals and questions, and create tasks",
  operate: "…and type into terminals and start or stop agents",
};

export function scopeLabel(scope: ProjectScope, projects: ReadonlyArray<{ project_id: string; name: string }>): string {
  if (scope === "all") return "All projects";
  if (scope.length === 0) return "No projects";
  return scope.map((id) => projects.find((p) => p.project_id === id)?.name ?? id).join(", ");
}

/** "just now", "2 min ago", "3 h ago", "2 days ago"; "never" without a time. */
export function ago(iso: string | null, now: number): string {
  if (iso === null) return "never";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown";
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} ${d === 1 ? "day" : "days"} ago`;
}

/** m:ss for the pairing countdown. */
export function countdown(ms: number): string {
  const s = Math.ceil(Math.max(0, ms) / 1_000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Human-readable platform tag for a paired mobile companion device. */
export function devicePlatformLabel(device: Pick<Device, "label" | "platform">): string {
  const explicit = device.platform ?? null;
  if (explicit === "iphone" || /iphone/i.test(device.label)) return "iPhone";
  if (explicit === "ipad" || /ipad/i.test(device.label)) return "iPad";
  if (explicit === "android" || /android/i.test(device.label)) return "Android";
  if (explicit === "browser" || /browser/i.test(device.label)) return "Browser";
  return "Mobile device";
}

export function deviceMeta(device: Device, projects: ReadonlyArray<{ project_id: string; name: string }>, now: number): string {
  const parts = [devicePlatformLabel(device), "cannot run sessions", device.tailscale_login, ACCESS_LABEL[device.access], scopeLabel(device.project_scope, projects), `last seen ${device.connected ? "now" : ago(device.last_seen_at, now)}`]
    .filter((part): part is string => part !== null);
  // M20-C14: display parts join through the shared formatter's separator.
  return joinDisplayParts(parts);
}

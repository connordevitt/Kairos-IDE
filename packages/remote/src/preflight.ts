// Strategy sections 4.1 and 6.1: the onboarding checklist. Pure: kairosd gathers the inputs (on
// user action, or every 30 s only while remote access is on) and appends the three live checks.
// Checks after the first failure are "skipped", so the user sees one thing to fix at a time.
import { isAppVariant, type TailscaleBinary } from "./locate.js";
import { normalizeTarget, type ServeRoute } from "./serve.js";
import type { TailscaleStatus } from "./status.js";
const THIS_HOST = process.platform === "darwin" ? "Mac" : process.platform === "win32" ? "PC" : "computer";

export type CheckId =
  | "tailscale_installed"
  | "daemon_running"
  | "logged_in"
  | "node_online"
  | "magicdns"
  | "https_certs"
  | "not_tagged"
  | "port_available"
  | "funnel_off"
  | "gateway_listening"
  | "route_published"
  | "route_reachable";

export type Fix = { kind: "open_url" | "copy_command" | "open_app" | "action"; label: string; value: string };
export type Check = { id: CheckId; state: "ok" | "fail" | "pending" | "skipped"; summary: string; fix: Fix | null };

export type PreflightInput = { bin: TailscaleBinary | null; status: TailscaleStatus | null; serve: ServeRoute[]; httpsPort: number; ownTarget: string | null };

/** The bundle ID `open -b` launches; the desktop allowlist (section 6.5) also accepts `io.tailscale.ipn.macos`. */
export const TAILSCALE_APP_ID = "io.tailscale.ipn.macsys";
const DOWNLOAD_URL = "https://tailscale.com/download/mac";
const ADMIN_DNS_URL = "https://login.tailscale.com/admin/dns";
const ADMIN_MACHINES_URL = "https://login.tailscale.com/admin/machines";

const openApp: Fix = { kind: "open_app", label: "Open Tailscale", value: TAILSCALE_APP_ID };
const dnsFix: Fix = { kind: "open_url", label: "Open DNS settings", value: ADMIN_DNS_URL };

/** One row per check: what it verifies (shown while skipped) and, when it fails, its summary and fix. */
type Rule = { id: CheckId; title: string; ok: (input: PreflightInput) => string | null; fail: (input: PreflightInput) => { summary: string; fix: Fix | null } };

const appLike = (input: PreflightInput) => input.bin !== null && isAppVariant(input.bin);

/** Backend states that mean no account is active on this Mac. */
const NOT_LOGGED_IN = new Set(["NoState", "NeedsLogin", "NeedsMachineAuth", "InUseOtherUser"]);

const RULES: Rule[] = [
  {
    id: "tailscale_installed",
    title: "Tailscale is installed",
    ok: ({ bin }) => (bin === null ? null : `Tailscale is installed (${bin.variant})`),
    fail: () => ({ summary: `Tailscale is not installed on this ${THIS_HOST}`, fix: { kind: "open_url", label: "Download Tailscale", value: DOWNLOAD_URL } }),
  },
  {
    id: "daemon_running",
    title: "Tailscale is running",
    ok: ({ status }) => (status === null ? null : "Tailscale is running"),
    fail: (input) => ({
      summary: "Tailscale is not running",
      fix: appLike(input) ? openApp : { kind: "copy_command", label: "Copy command", value: "brew services start tailscale" },
    }),
  },
  {
    id: "logged_in",
    title: "Signed in to Tailscale",
    ok: ({ status }) => (status === null || NOT_LOGGED_IN.has(status.backendState) || status.backendState === "Stopped" ? null : status.ownerLogin === null ? "Signed in to Tailscale" : `Signed in as ${status.ownerLogin}`),
    fail: (input) => ({
      summary:
        input.status?.backendState === "Stopped"
          ? `Tailscale is disconnected on this ${THIS_HOST}`
          : input.status?.backendState === "NeedsMachineAuth"
            ? `This ${THIS_HOST} is waiting for approval in the Tailscale admin console`
            : `This ${THIS_HOST} is not signed in to Tailscale`,
      fix: appLike(input) ? openApp : { kind: "copy_command", label: "Copy command", value: "tailscale up" },
    }),
  },
  {
    id: "node_online",
    title: "Connected to the tailnet",
    ok: ({ status }) => (status !== null && status.backendState === "Running" && status.online ? `This ${THIS_HOST} is connected to Tailscale` : null),
    fail: () => ({ summary: `This ${THIS_HOST} is not connected to Tailscale`, fix: null }),
  },
  {
    id: "magicdns",
    title: "MagicDNS is on",
    ok: ({ status }) => (status !== null && status.magicDnsEnabled && status.dnsName !== null ? `MagicDNS is on (${status.dnsName})` : null),
    fail: () => ({ summary: "MagicDNS is off for this tailnet", fix: dnsFix }),
  },
  {
    id: "https_certs",
    title: "HTTPS certificates are on",
    ok: ({ status }) => (status !== null && status.httpsEnabled ? "HTTPS certificates are on" : null),
    fail: () => ({ summary: "HTTPS certificates are off for this tailnet", fix: dnsFix }),
  },
  {
    id: "not_tagged",
    title: `This ${THIS_HOST} is not a tagged device`,
    // Serve sends no identity headers for tagged nodes, so the owner-only filter would refuse everyone.
    ok: ({ status }) => (status !== null && !status.tagged ? `This ${THIS_HOST} belongs to a person, not a tag` : null),
    fail: () => ({ summary: `This ${THIS_HOST} is a tagged device, so Tailscale cannot say who is connecting`, fix: { kind: "open_url", label: "Open Machines", value: ADMIN_MACHINES_URL } }),
  },
  {
    id: "port_available",
    title: "The HTTPS port is free",
    ok: ({ serve, httpsPort, ownTarget }) =>
      serve.every((route) => route.httpsPort !== httpsPort || isOwn(route, ownTarget)) ? `Port ${httpsPort} is free for Kairos` : null,
    fail: ({ httpsPort }) => ({ summary: `Another Tailscale Serve configuration already uses port ${httpsPort}`, fix: { kind: "action", label: "Use another port", value: "change_port" } }),
  },
  {
    id: "funnel_off",
    title: "Funnel is off for this port",
    ok: ({ serve, httpsPort }) => (serve.some((route) => route.httpsPort === httpsPort && route.funnel) ? null : `Port ${httpsPort} is not public`),
    fail: ({ httpsPort }) => ({
      summary: `Funnel makes port ${httpsPort} public on the internet`,
      fix: { kind: "copy_command", label: "Copy command", value: `tailscale funnel --https=${httpsPort} off` },
    }),
  },
];

/** Only Kairos's own foreground route may hold the port; a background route is someone else's. */
function isOwn(route: ServeRoute, ownTarget: string | null): boolean {
  return ownTarget !== null && route.foreground && normalizeTarget(route.target) === normalizeTarget(ownTarget);
}

export function preflight(input: PreflightInput): Check[] {
  const checks: Check[] = [];
  let failed = false;
  for (const rule of RULES) {
    if (failed) {
      checks.push({ id: rule.id, state: "skipped", summary: rule.title, fix: null });
      continue;
    }
    const ok = rule.ok(input);
    if (ok !== null) {
      checks.push({ id: rule.id, state: "ok", summary: ok, fix: null });
      continue;
    }
    failed = true;
    const { summary, fix } = rule.fail(input);
    checks.push({ id: rule.id, state: "fail", summary, fix });
  }
  return checks;
}

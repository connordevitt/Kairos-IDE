// Pairing (strategy 4.3 item 1, 6.4 POST /api/pair, 6.6). The Mac's QR code
// opens `https://<host>:8443/pair#c=ABCD-EFGH`. The code is in the fragment
// so it never reaches a server log or a Referer header; the page reads it
// once and removes it from the address bar and history straight away, before
// any rendering, so a screenshot, share sheet, or back button cannot leak it.
import type { DeviceStore, StoredDevice } from "./device-store.js";
import { GatewayError, type Access, type GatewayClient, type ProjectScope } from "./gateway.js";
import { exportPublicJwk, generateDeviceKey } from "./signing.js";
import { remoteHost } from "@kairos/domain/host";

/** Crockford base32, 8 symbols in two groups (strategy 6.3 `device.pair_begin`). */
const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

/**
 * Normalizes what a person types: case, spaces, a missing hyphen, and the
 * Crockford look-alikes (O to 0, I and L to 1). Returns null when it cannot be
 * a code, so the form can say so before a wasted try counts against the offer.
 */
export function normalizeCode(input: string): string | null {
  const raw = input.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1");
  if (raw.length !== 8) return null;
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
  return CODE_PATTERN.test(code) ? code : null;
}

type LocationLike = { pathname: string; search: string; hash: string };
type HistoryLike = { replaceState(data: unknown, unused: string, url?: string): void };

/**
 * Takes the pairing code out of the fragment and scrubs the URL, keeping
 * the path. Returns the code, or null when the fragment holds none.
 */
export function takePairFragment(location: LocationLike, history: HistoryLike): string | null {
  if (location.hash === "" || location.hash === "#") return null;
  const params = new URLSearchParams(location.hash.slice(1));
  const code = params.get("c");
  // Scrub whatever the fragment held, even when it is not a code.
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  return code === null ? null : normalizeCode(code) ?? code;
}

/** Structured platform from the user agent ("iphone", "ipad", "android", or "browser"). */
export function detectPlatform(userAgent: string): "iphone" | "ipad" | "android" | "browser" {
  if (/iPhone/.test(userAgent)) return "iphone";
  if (/iPad/.test(userAgent)) return "ipad";
  if (/Android/.test(userAgent)) return "android";
  return "browser";
}

/** A short device name from the user agent ("iPhone", "iPad", "Android phone", "Mac"). */
export function defaultLabel(userAgent: string): string {
  if (/iPhone/.test(userAgent)) return "iPhone";
  if (/iPad/.test(userAgent)) return "iPad";
  if (/Android/.test(userAgent)) return /Mobile/.test(userAgent) ? "Android phone" : "Android tablet";
  if (/Macintosh/.test(userAgent)) return "Mac";
  if (/Windows/.test(userAgent)) return "Windows PC";
  if (/Linux/.test(userAgent)) return "Linux computer";
  return "Browser";
}

export const LABEL_MAX = 64;

export type PairResult = { device: StoredDevice; access: Access; project_scope: ProjectScope };

/** The pair screen's copy for each refusal (strategy 4.3 item 1). */
export function pairErrorText(error: unknown): string {
  const code = error instanceof GatewayError ? error.code : "";
  if (code === "E_PAIRING_EXPIRED") return `This code expired. Make a new one on your ${remoteHost()}.`;
  if (code === "E_RATE_LIMITED" || (error instanceof GatewayError && error.status === 429)) return "Too many tries. Make a new code.";
  if (code === "E_PAIRING_INVALID") return "That code did not match. Check it and try again.";
  if (code === "E_UNREACHABLE") return `Your ${remoteHost()} is unreachable. It may be asleep or off Tailscale.`;
  if (error instanceof GatewayError && error.status === 403) return `This ${remoteHost()} only accepts devices signed in to its own Tailscale account.`;
  return `Pairing failed: ${(error as Error).message}`;
}

/**
 * Generates the device key, sends only its public half with the code, and
 * stores the pair once the gateway accepts. A key is generated per attempt:
 * a refused attempt leaves nothing behind.
 */
export async function pairDevice(gateway: GatewayClient, store: DeviceStore, code: string, label: string, now: () => Date = () => new Date()): Promise<PairResult> {
  const normalized = normalizeCode(code);
  if (normalized === null) throw new GatewayError("E_PAIRING_INVALID", "A code looks like ABCD-EFGH.", 400);
  const trimmed = label.trim().slice(0, LABEL_MAX) || "Browser";
  const key = await generateDeviceKey();
  const publicJwk = await exportPublicJwk(key);
  const ua = typeof globalThis.navigator?.userAgent === "string" ? globalThis.navigator.userAgent : "";
  const result = await gateway.pair(normalized, publicJwk, trimmed, ua ? detectPlatform(ua) : null);
  const device: StoredDevice = { device_id: result.device_id, key, label: trimmed, paired_at: now().toISOString() };
  await store.save(device);
  return { device, access: result.access, project_scope: result.project_scope };
}

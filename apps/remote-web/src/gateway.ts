// The gateway's HTTP half (strategy 6.4): pair, challenge, ticket. The
// WebSocket half is connect.ts. In the PWA every call is a same-origin POST,
// so the gateway's Origin check passes and its CSP `connect-src 'self'`
// allows it. The native app (KAI-094 lane D) posts cross-origin from
// `tauri://localhost`, which the gateway allows by name with CORS.
// fetch is injected so tests run against a fake gateway in Node.
import { signChallenge } from "./signing.js";

export type Access = "observe" | "respond" | "operate";
export type ProjectScope = "all" | string[];

export class GatewayError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; credentials: "same-origin"; cache: "no-store" }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The error code a status implies when the body names none. */
function codeForStatus(status: number): string {
  if (status === 401) return "E_PAIRING_INVALID";
  if (status === 403) return "E_FORBIDDEN";
  if (status === 410) return "E_PAIRING_EXPIRED";
  if (status === 429) return "E_RATE_LIMITED";
  if (status >= 500) return "E_GATEWAY";
  return "E_GATEWAY";
}

function errorOf(status: number, body: unknown): GatewayError {
  // KSP errors are `{ code, message }`; accept that bare or under `error`.
  const raw = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
  const inner = typeof raw["error"] === "object" && raw["error"] !== null ? raw["error"] as Record<string, unknown> : raw;
  const code = typeof inner["code"] === "string" ? inner["code"] : codeForStatus(status);
  const message = typeof inner["message"] === "string" ? inner["message"] : `gateway answered ${status}`;
  return new GatewayError(code, message, status);
}

export class GatewayClient {
  /**
   * The gateway's own origin, `https://<dns>:<port>`. It is what every
   * signature binds (6.4), never the page's origin: in the native app the
   * page is `tauri://localhost`, and kairosd verifies against the origin it
   * publishes.
   */
  readonly origin: string;
  private readonly fetch: Fetch;

  constructor(origin: string, fetchImpl: Fetch) {
    this.origin = origin.replace(/\/$/, "");
    this.fetch = fetchImpl;
  }

  private async post(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let response;
    try {
      response = await this.fetch(`${this.origin}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch (error) {
      // fetch rejects only when nothing answered: the Mac is asleep or off the tailnet.
      throw new GatewayError("E_UNREACHABLE", (error as Error).message, 0);
    }
    let parsed: unknown = null;
    try { parsed = await response.json(); } catch { /* A proxy error page is not JSON. */ }
    if (!response.ok) throw errorOf(response.status, parsed);
    if (typeof parsed !== "object" || parsed === null) throw new GatewayError("E_GATEWAY", `${path} answered without a JSON object`, response.status);
    return parsed as Record<string, unknown>;
  }

  async pair(code: string, publicKeyJwk: Record<string, unknown>, label: string, platform?: string | null): Promise<{ device_id: string; access: Access; project_scope: ProjectScope }> {
    const body = await this.post("/api/pair", { code, public_key_jwk: publicKeyJwk, label, ...(platform ? { platform } : {}) });
    if (typeof body["device_id"] !== "string") throw new GatewayError("E_GATEWAY", "pairing answered without a device_id", 200);
    return body as { device_id: string; access: Access; project_scope: ProjectScope };
  }

  async challenge(deviceId: string): Promise<{ challenge: string; expires_at: string }> {
    const body = await this.post("/api/challenge", { device_id: deviceId });
    if (typeof body["challenge"] !== "string") throw new GatewayError("E_GATEWAY", "challenge answered without a challenge", 200);
    return body as { challenge: string; expires_at: string };
  }

  async ticket(deviceId: string, challenge: string, signature: string): Promise<{ ticket: string; expires_at: string }> {
    const body = await this.post("/api/ticket", { device_id: deviceId, challenge, signature });
    if (typeof body["ticket"] !== "string") throw new GatewayError("E_GATEWAY", "ticket answered without a ticket", 200);
    return body as { ticket: string; expires_at: string };
  }

  /** Challenge, sign, ticket: one fresh single-use ticket for one WebSocket. */
  async issueTicket(deviceId: string, privateKey: CryptoKey): Promise<string> {
    const { challenge } = await this.challenge(deviceId);
    // The gateway origin, not location.origin (see `origin` above).
    const signature = await signChallenge(privateKey, this.origin, deviceId, challenge);
    return (await this.ticket(deviceId, challenge, signature)).ticket;
  }
}

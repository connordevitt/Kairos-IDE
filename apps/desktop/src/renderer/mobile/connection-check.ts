// Settings > Connection check (KAI-111): walks the phone's path to the Mac
// one hop at a time and says which hop failed, so "is Tailscale working?"
// gets a precise answer instead of a generic "can't connect" banner.
//
//   1. reach   - an HTTPS POST to the gateway over the tailnet. Any HTTP
//                answer (even 401) proves MagicDNS, the Tailscale route,
//                Tailscale Serve's certificate, and kairosd's gateway.
//   2. auth    - challenge, sign with this phone's key, ticket (strategy 6.4).
//   3. socket  - wss://<mac>/ksp and KSP hello as role remote: the same
//                opener the live connection uses (remoteOpener).
//   4. latency - remote.whoami round trips over that socket; the median and
//                what the Mac knows this phone as.
//
// Steps 2 to 4 need a paired device; unpaired, they are skipped and the
// check still proves the network path. Nothing here stores or logs a key,
// ticket, or challenge.
import { GatewayClient, GatewayError, remoteOpener, type DeviceCredentials, type Fetch, type SocketFactory } from "@kairos/remote-web/client";
import { remoteHost } from "@kairos/domain/host";

export type CheckStepId = "reach" | "auth" | "socket" | "latency";
export type CheckState = "pending" | "running" | "ok" | "fail" | "skipped";
export type CheckStep = { id: CheckStepId; label: string; state: CheckState; detail: string; ms: number | null };

export const CHECK_LABELS: Record<CheckStepId, string> = {
  get reach() { return `Tailscale reaches the ${remoteHost()}`; },
  auth: "This phone's key is accepted",
  socket: "Secure WebSocket opens",
  latency: "Round trip",
};

export type CheckDeps = {
  /** The gateway origin, https://<mac>.<tailnet>.ts.net:<port>. */
  gateway: string;
  fetch: Fetch;
  socket: SocketFactory;
  /** This phone's credentials, or null when it is not paired. */
  device: DeviceCredentials | null;
  client: { name: string; version: string };
  now?: () => number;
  /** Subscribes to content-policy violations, so a request the app itself blocked is not blamed on Tailscale. */
  onPolicyViolation?: (listener: (blockedUri: string) => void) => () => void;
  timeoutMs?: number;
  /** Round trips for the latency median. */
  pings?: number;
};

/** A nil device id: the gateway answers it 401, which still proves the path. */
const PROBE_DEVICE = "00000000-0000-0000-0000-000000000000";
const STEP_ORDER: readonly CheckStepId[] = ["reach", "auth", "socket", "latency"];

export function initialSteps(): CheckStep[] {
  return STEP_ORDER.map((id) => ({ id, label: CHECK_LABELS[id], state: "pending", detail: "", ms: null }));
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] ?? 0 : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Why nothing answered, in terms the person can act on. */
export function unreachableDetail(host: string, error: string, blocked: string | null): string {
  if (blocked !== null) return `This app's content policy blocked the request to ${blocked}; the app build is at fault, not Tailscale. (${error})`;
  return `Nothing answered at ${host} (${error}). Check that Tailscale is connected on this phone, the ${remoteHost()} is awake, and Remote access is on in Kairos on the ${remoteHost()}.`;
}

/**
 * Runs the check. `onUpdate` gets a fresh copy of every step after each
 * change; the resolved value is the final list. It never throws.
 */
export async function runConnectionCheck(deps: CheckDeps, onUpdate: (steps: CheckStep[]) => void = () => {}): Promise<CheckStep[]> {
  const now = deps.now ?? (() => performance.now());
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const steps = initialSteps();
  const host = (() => { try { return new URL(deps.gateway).host; } catch { return deps.gateway; } })();
  const set = (id: CheckStepId, patch: Partial<CheckStep>) => {
    const step = steps.find((s) => s.id === id);
    if (step !== undefined) Object.assign(step, patch);
    onUpdate(steps.map((s) => ({ ...s })));
  };
  const skipRest = (from: CheckStepId, why: string) => {
    for (const id of STEP_ORDER.slice(STEP_ORDER.indexOf(from))) set(id, { state: "skipped", detail: why });
  };

  // 1. reach
  let blocked: string | null = null;
  const off = deps.onPolicyViolation?.((uri) => { blocked = uri || host; }) ?? (() => {});
  set("reach", { state: "running" });
  let start = now();
  try {
    const response = await withTimeout(deps.fetch(`${deps.gateway}/api/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: deps.device?.device_id ?? PROBE_DEVICE }),
      credentials: "same-origin",
      cache: "no-store",
    }), timeoutMs, "HTTPS request");
    const ms = Math.round(now() - start);
    set("reach", { state: "ok", ms, detail: `${host} answered HTTPS ${response.status} in ${ms} ms.` });
  } catch (error) {
    off();
    set("reach", { state: "fail", ms: Math.round(now() - start), detail: unreachableDetail(host, (error as Error).message, blocked) });
    skipRest("auth", `Skipped: the ${remoteHost()} is not reachable.`);
    return steps.map((s) => ({ ...s }));
  }
  off();

  if (deps.device === null) {
    skipRest("auth", `Skipped: this phone is not paired. Pair it from Remote access on the ${remoteHost()}.`);
    return steps.map((s) => ({ ...s }));
  }

  // 2. auth
  const gateway = new GatewayClient(deps.gateway, deps.fetch);
  set("auth", { state: "running" });
  start = now();
  try {
    await withTimeout(gateway.issueTicket(deps.device.device_id, deps.device.privateKey), timeoutMs, "ticket");
    const ms = Math.round(now() - start);
    set("auth", { state: "ok", ms, detail: `Challenge signed and a ticket issued in ${ms} ms.` });
  } catch (error) {
    const gone = error instanceof GatewayError && (error.code === "E_DEVICE_REVOKED" || error.status === 401);
    set("auth", {
      state: "fail",
      ms: Math.round(now() - start),
      detail: gone ? `The ${remoteHost()} no longer accepts this phone (revoked or forgotten). Pair again from Remote access on the ${remoteHost()}.`
        : `${error instanceof GatewayError ? `${error.code}: ` : ""}${(error as Error).message}`,
    });
    skipRest("socket", "Skipped: the phone could not sign in.");
    return steps.map((s) => ({ ...s }));
  }

  // 3. socket
  const credentials = deps.device;
  // Its own client name, so kairosd's log tells this short-lived socket (hello, three
  // remote.whoami, close, no subscription) from the app's control link (KAI-094 lane D round 3).
  const open = remoteOpener({ gateway, socket: deps.socket, client: checkClient(deps.client), timeoutMs, device: async () => credentials });
  set("socket", { state: "running" });
  start = now();
  let conn;
  try {
    conn = (await withTimeout(open("control", { onEvent: () => {} }), timeoutMs, "WebSocket")).conn;
    const ms = Math.round(now() - start);
    set("socket", { state: "ok", ms, detail: `wss://${host}/ksp opened and hello answered in ${ms} ms (includes a fresh ticket).` });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    set("socket", { state: "fail", ms: Math.round(now() - start), detail: `${typeof code === "string" ? `${code}: ` : ""}${(error as Error).message}` });
    skipRest("latency", "Skipped: no WebSocket.");
    return steps.map((s) => ({ ...s }));
  }

  // 4. latency
  set("latency", { state: "running" });
  try {
    const samples: number[] = [];
    let who: Record<string, unknown> | null = null;
    for (let i = 0; i < (deps.pings ?? 3); i += 1) {
      const t0 = now();
      const response = await conn.request("remote.whoami", {}, { timeoutMs });
      samples.push(now() - t0);
      if (response.ok) who = response.body;
    }
    const ms = Math.round(median(samples));
    const as = who === null ? "" : ` The ${remoteHost()} knows this phone as "${String(who["label"] ?? "?")}" with ${String(who["access"] ?? "?")} access.`;
    set("latency", { state: "ok", ms, detail: `Median ${ms} ms over ${samples.length} round trips.${as}` });
  } catch (error) {
    set("latency", { state: "fail", detail: (error as Error).message });
  } finally {
    conn.close();
  }
  return steps.map((s) => ({ ...s }));
}

/** The hello `client` of the check's socket: the app's name with `-check`. */
export function checkClient(client: { name: string; version: string }): { name: string; version: string } {
  return { name: `${client.name}-check`.slice(0, 128), version: client.version };
}

/** One line for the whole check. */
export function checkSummary(steps: readonly CheckStep[]): { tone: "ok" | "warn" | "bad"; text: string } {
  const failed = steps.find((s) => s.state === "fail");
  if (failed !== undefined) return { tone: "bad", text: `Failed: ${failed.label.toLowerCase()}.` };
  if (steps.every((s) => s.state === "ok")) return { tone: "ok", text: "Connected end to end over Tailscale." };
  if (steps[0]?.state === "ok") return { tone: "warn", text: `Tailscale reaches the ${remoteHost()}; this phone is not paired.` };
  return { tone: "warn", text: "Not checked yet." };
}

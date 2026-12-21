// The coordinator's side of the M2 pty/v1 host link (m2-pty-host.md sections
// 4, 5, and 7). Framing and binary bodies come from @kairos/ksp/pty, the single
// M2 codec (M2 section 4; review S8), including its section 4.5 checks.
import { execFile, spawn } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import {
  BIN as PTY_BIN,
  BIN_HEADER,
  FRAME_BINARY,
  FRAME_CONTROL,
  FrameDecoder,
  checkBinaryRules,
  encodeBinary as encodePtyBinary,
  encodeControl,
  parseBinary as parsePtyBinary,
  parseControlBody,
  type BinaryFrame,
} from "@kairos/ksp/pty";

export const BIN = { output: PTY_BIN.output, input: PTY_BIN.input, snapshotChunk: PTY_BIN.snapshot_chunk } as const;
export const BINARY_HEADER_BYTES = BIN_HEADER;
/** M2 section 4.3 and M4 section 4.3: an `input` payload is at most `max_output_chunk`. */
export const MAX_INPUT_PAYLOAD = 65_536;
/** M2 section 4.5: what a controller accepts from its host. */
const FROM_HOST = [PTY_BIN.output, PTY_BIN.snapshot_chunk] as const;

export type Binary = {
  bin_type: number;
  bin_flags: number;
  session_id: string;
  runtime_epoch: number;
  position: number;
  lease_gen: number;
  payload: Buffer;
};

const fromFrame = (f: BinaryFrame): Binary => ({ bin_type: f.binType, bin_flags: f.flags, session_id: f.sessionId, runtime_epoch: f.runtimeEpoch, position: f.position, lease_gen: f.leaseGen, payload: f.payload });

/** M2 section 4.3. Returns null when the body breaks a section 4.3 or 4.5 rule. */
export function parseBinary(body: Buffer, allowed: readonly number[] = FROM_HOST): Binary | null {
  try {
    const frame = parsePtyBinary(body);
    checkBinaryRules(frame, allowed);
    return fromFrame(frame);
  } catch {
    return null;
  }
}

export function encodeBinary(b: Omit<Binary, "bin_flags"> & { bin_flags?: number }): Buffer {
  return encodePtyBinary({ binType: b.bin_type, flags: b.bin_flags ?? 0, sessionId: b.session_id, runtimeEpoch: b.runtime_epoch, position: b.position, leaseGen: b.lease_gen, payload: b.payload });
}

export type HostError = { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };
export type HostResponse = { ok: true; body: Record<string, unknown> } | { ok: false; error: HostError };
export type HostEvent = { type: string; body: Record<string, unknown> };

/**
 * An error this side made up because the host never answered: a timeout or a
 * closed link. `details.transport` marks it, because the request may still
 * have landed, so the outcome is unknown, not a failure (KAI-010 review B2).
 */
export function lostError(message: string): HostError {
  return { code: "E_HOST_LOST", message, retryable: true, details: { transport: true } };
}

export const isTransportLoss = (error: HostError) => error.details?.["transport"] === true;

export type HostConnection = {
  welcome: Record<string, unknown>;
  isClosed(): boolean;
  /** `onSettle` runs synchronously when the answer is read, before the next frame on the link is handled. */
  request(type: string, body: object, timeoutMs?: number, onSettle?: () => void): Promise<HostResponse>;
  sendBinary(frame: Buffer): void;
  close(): void;
  closed: Promise<void>;
};

export type HostHandlers = { onEvent(event: HostEvent): void; onBinary(binary: Binary): void };

function openSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.removeListener("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/**
 * Connects and sends `host.hello` (M2 section 7.2). On E_FENCED it retries
 * once at `highest_seen + 1` (section 5.2 rule 4).
 */
export async function connectHost(
  path: string,
  options: { token: string; controllerEpoch: number; version: string },
  handlers: HostHandlers,
): Promise<HostConnection> {
  let epoch = options.controllerEpoch;
  for (let attempt = 0; ; attempt += 1) {
    const socket = await openSocket(path);
    const reader = new FrameDecoder();
    const pending = new Map<string, { resolve(r: HostResponse): void; timer: NodeJS.Timeout; onSettle?: () => void }>();
    let next = 1;
    let resolveClosed!: () => void;
    const closed = new Promise<void>((r) => (resolveClosed = r));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      for (const { resolve, timer, onSettle } of pending.values()) {
        clearTimeout(timer);
        onSettle?.();
        resolve({ ok: false, error: lostError("host connection closed") });
      }
      pending.clear();
      resolveClosed();
    });
    socket.on("data", (chunk: Buffer) => {
      let frames;
      try {
        frames = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.frameType === FRAME_BINARY) {
          const binary = parseBinary(frame.body);
          if (binary) {
            handlers.onBinary(binary);
          }
          continue;
        }
        if (frame.frameType !== FRAME_CONTROL) {
          continue;
        }
        const message = parseControlBody(frame.body) as { kind?: string; id?: string; type?: string; ok?: boolean; body?: Record<string, unknown>; error?: HostError } | undefined;
        if (!message) {
          socket.destroy();
          return;
        }
        if (message.kind === "res" && typeof message.id === "string" && pending.has(message.id)) {
          const entry = pending.get(message.id)!;
          pending.delete(message.id);
          clearTimeout(entry.timer);
          entry.onSettle?.();
          entry.resolve(message.ok ? { ok: true, body: message.body ?? {} } : { ok: false, error: message.error as HostError });
        } else if (message.kind === "evt" && typeof message.type === "string") {
          handlers.onEvent({ type: message.type, body: message.body ?? {} });
        }
      }
    });
    const request = (type: string, body: object, timeoutMs = 15_000, onSettle?: () => void): Promise<HostResponse> =>
      new Promise((resolve) => {
        if (socket.destroyed) {
          onSettle?.();
          resolve({ ok: false, error: lostError("host connection closed") });
          return;
        }
        const id = String(next++);
        const timer = setTimeout(() => {
          const entry = pending.get(id);
          pending.delete(id);
          entry?.onSettle?.();
          resolve({ ok: false, error: lostError(`${type} timed out after ${timeoutMs} ms`) });
        }, timeoutMs);
        pending.set(id, onSettle === undefined ? { resolve, timer } : { resolve, timer, onSettle });
        socket.write(encodeControl({ v: 1, kind: "req", id, type, body }));
      });
    const hello = await request(
      "host.hello",
      {
        protocol: { major: 1, minor: 0 },
        role: "controller",
        controller_epoch: epoch,
        token: options.token,
        capabilities: [],
        client: { name: "kairosd", version: options.version },
      },
      5_000,
    );
    if (hello.ok) {
      return {
        welcome: hello.body,
        request,
        sendBinary: (frame) => {
          if (!socket.destroyed) socket.write(frame);
        },
        close: () => socket.destroy(),
        isClosed: () => socket.destroyed,
        closed,
      };
    }
    socket.destroy();
    const highest = hello.error.details?.["highest_seen"];
    if (hello.error.code === "E_FENCED" && attempt === 0 && typeof highest === "number") {
      epoch = highest + 1;
      continue;
    }
    throw Object.assign(new Error(`host.hello refused: ${hello.error.code} ${hello.error.message}`), { hostError: hello.error });
  }
}

/**
 * DEVELOPMENT ONLY. M1 section 6.2 starts the host through launchd
 * (`launchctl kickstart`). Until the LaunchAgent pair exists (KAI-010 R2),
 * `KAIROS_PTY_BIN` names a host binary that kairosd spawns detached, in its
 * own session, so it never shares the coordinator's process group. Runs
 * started this way are development evidence, never SC evidence.
 */
export function spawnDevHost(bin: string, args: { endpoint: string; tokenFile: string; logFile: string }): { pid: number | undefined; error(): Error | null } {
  let failure: Error | null = null;
  const child = spawn(bin, ["--endpoint", args.endpoint, "--token-file", args.tokenFile, "--model", "none", "--log-file", args.logFile], {
    detached: true,
    stdio: "ignore",
  });
  // A missing or unrunnable binary must fail the start, never crash kairosd (review S6).
  child.on("error", (error) => (failure = error));
  child.unref();
  return { pid: child.pid, error: () => failure };
}

/**
 * M1 section 6.2: start the host through launchd, as its own job, so a
 * coordinator stop never reaches it (M13 section 6.1). `kickstart` without
 * `-k` leaves a running host alone. Opt-in by label for now
 * (`KAIROS_PTY_LAUNCHD_LABEL`); the product label comes with the installer.
 * On a Mac without a desktop login the unit sets `KAIROS_PTY_LAUNCHD_DOMAIN=user` (KAI-191): both
 * services then live in `user/<uid>`, because there is no `gui/<uid>`.
 */
export const hostLaunchdDomain = (env: NodeJS.ProcessEnv = process.env): "gui" | "user" => (env["KAIROS_PTY_LAUNCHD_DOMAIN"] === "user" ? "user" : "gui");

export function kickstartHost(label: string): Promise<{ ok: true } | { ok: false; message: string }> {
  return new Promise((resolve) => {
    if (process.platform !== "darwin" || typeof process.getuid !== "function") {
      resolve({ ok: false, message: "launchd is macOS only" });
      return;
    }
    execFile("launchctl", ["kickstart", `${hostLaunchdDomain()}/${process.getuid()}/${label}`], { timeout: 5_000 }, (error, _stdout, stderr) => {
      resolve(error ? { ok: false, message: `launchctl kickstart ${label} failed: ${String(stderr).trim() || error.message}` } : { ok: true });
    });
  });
}

/**
 * The same start on an OS without launchd (KAI-240). The coordinator's service unit names the
 * command in `KAIROS_PTY_START_COMMAND` as a JSON argv array (Linux: `systemctl --user start
 * kairos-pty.service`). It must leave a running host alone, as `kickstart` does.
 */
export function startHostCommand(command: string): Promise<{ ok: true } | { ok: false; message: string }> {
  let argv: unknown;
  try { argv = JSON.parse(command); } catch { argv = null; }
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === "string")) {
    return Promise.resolve({ ok: false, message: "KAIROS_PTY_START_COMMAND is not a JSON array of strings" });
  }
  const [program, ...args] = argv as string[];
  return new Promise((resolve) => {
    execFile(program as string, args, { timeout: 5_000 }, (error, _stdout, stderr) => {
      resolve(error ? { ok: false, message: `${[program, ...args].join(" ")} failed: ${String(stderr).trim() || error.message}` } : { ok: true });
    });
  });
}

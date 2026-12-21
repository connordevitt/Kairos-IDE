// `kairos session attach`: a terminal view over KSP (M1 section 8, M3
// section 9, M4 section 6.4). Output frames go to stdout in `seq` order, and
// each is acknowledged after stdout accepted it (`terminal.ack` follows the
// write callback). Typing needs the session's writer lease. The holder is
// this connection plus its `view_id`, and closing the connection releases
// it, so detaching is just closing (M4 section 6.4 rules 1, 3 and 6).
//
// Input is sent one frame at a time: the next frame goes only after kairosd
// acknowledged the previous one. kairosd discards an `input_seq` at or below
// the last it accepted but accepts any higher one, so a frame refused with
// E_INPUT_WINDOW (retryable) while a later frame was in flight would arrive
// out of order. Stop-and-wait makes that impossible; the refused frame is
// resent after a short pause with the same `input_seq`.
// E_LEASE_FENCED means another view took the lease, so this view turns
// read-only and says so; it never retries into a lease it no longer holds.
import { type BinaryFrame, type KspEvent } from "@kairos/ksp/ksp";
import { open, type Connection } from "./connect.js";
import { AttachOutput } from "./attach-output.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, OWNER_CODES, type ExitCode, KspRequestError, TransportError, describeError, explainError } from "./errors.js";
import { THIS_HOST } from "@kairos/domain/host";

export type Key = { session_id: string; runtime_epoch: number };

type Input = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };
type Output = NodeJS.WritableStream & { isTTY?: boolean; columns?: number; rows?: number };

export type AttachOptions = {
  endpoint: Endpoint;
  key: Key;
  viewId: string;
  readOnly: boolean;
  takeover: boolean;
  stdin: Input;
  stdout: Output;
  /** Status lines for a person; they never mix with session output on stdout. */
  err: (text: string) => void;
  /** Legacy single-byte detach: Ctrl-] by default, as in telnet. The tmux-style Ctrl-b then d always works too. */
  detachByte?: number;
  /** For tests: resolves with the connection once attached. */
  onAttached?: (connection: Connection) => void;
  /**
   * KAI-193 L6: another of the user's Macs runs the session, and this Mac's kairosd relays its
   * terminal. Its link can drop while attached; the view then says so instead of a bare code.
   */
  host?: { label: string };
};

/** M4 section 4.3: one `input` payload is at most 65,536 B and is never split by kairosd. */
export const MAX_INPUT_PAYLOAD = 65_536;
const WINDOW_RETRY_MS = 100;
const ATTACH_TIMEOUT_MS = 20_000;
/** The tmux-style detach prefix and its key: Ctrl-b (0x02), then "d". */
export const DETACH_PREFIX = 0x02;
const DETACH_KEY = 0x64;

export async function attach(options: AttachOptions): Promise<ExitCode> {
  const { key, viewId, stdin, stdout, err } = options;
  const remote = options.host?.label ?? null;
  /** KAI-193 L6: an owner refusal (the other Mac is offline) is a failure with its reason, exit 1. */
  const refusedCode = (error: unknown): ExitCode => error instanceof TransportError ? EXIT.unavailable : error instanceof KspRequestError && OWNER_CODES.has(error.error.code) ? EXIT.failed : EXIT.refused;
  const detachByte = options.detachByte ?? 0x1d;
  const note = (text: string) => err(`\r\n[kairos: ${text}]\r\n`);

  let output: AttachOutput | null = null;
  let attaching = true;
  let needsAttach = false;
  let ackedSeq = 0;
  let finished: ((code: ExitCode) => void) | null = null;
  const done = new Promise<ExitCode>((resolve) => (finished = resolve));
  let ended = false;
  let connection: Connection | null = null;

  const sendAck = (through: number) => {
    if (ended || connection === null || through <= ackedSeq) return;
    ackedSeq = through;
    connection.client.event("terminal.ack", { ...key, view_id: viewId, through_seq: through });
  };

  const onBinary = (frame: BinaryFrame) => output?.frame(frame);

  // ---- input ----
  let leaseGen: number | null = null;
  let nextInputSeq = 1;
  let inFlight: { seq: number; payload: Buffer } | null = null;
  const queued: Buffer[] = [];
  let windowTimer: NodeJS.Timeout | null = null;
  let eof = false;
  let windowPaused = false;

  const pump = () => {
    if (ended || connection === null || leaseGen === null || output?.ready !== true) return;
    if (inFlight === null && queued.length > 0) {
      inFlight = { seq: nextInputSeq++, payload: queued.shift()! };
      connection.client.input(key, inFlight.seq, leaseGen, inFlight.payload);
    }
    if (eof && queued.length === 0 && inFlight === null) finish(EXIT.ok, "input finished; detached, and the session keeps running");
  };

  const resend = () => {
    windowTimer = null;
    if (ended || connection === null || leaseGen === null || inFlight === null) { windowPaused = false; return; }
    if (output?.ready !== true) { windowPaused = true; return; }
    windowPaused = false;
    connection.client.input(key, inFlight.seq, leaseGen, inFlight.payload);
  };

  const dropInput = () => {
    leaseGen = null;
    queued.length = 0;
    inFlight = null;
  };

  const onInputAck = (body: Record<string, unknown>) => {
    const through = Number(body["through_input_seq"]);
    if (inFlight !== null && inFlight.seq <= through) inFlight = null;
    const error = body["error"];
    if (typeof error !== "string") return pump();
    if (error === "E_INPUT_WINDOW") {
      // Retryable (M1 section 8): bounded and refused, never dropped. Resend after a short pause.
      if (windowTimer === null) windowTimer = setTimeout(resend, WINDOW_RETRY_MS);
      return;
    }
    const lost = (inFlight === null ? 0 : 1) + queued.length;
    dropInput();
    if (error === "E_HOST_LOST" && remote !== null) {
      note(`input refused: the link to ${remote}, which runs this session, closed${lost > 0 ? `, so ${lost} pending input frame${lost === 1 ? " was" : "s were"} not sent` : ""}. The session keeps running there`);
    } else if (error === "E_LEASE_FENCED") {
      note(`input refused (E_LEASE_FENCED): another view took the input lease${lost > 0 ? `, so ${lost} pending input frame${lost === 1 ? " was" : "s were"} not sent` : ""}. This view is read-only now; detach and attach again with --takeover to type`);
    } else {
      note(`input refused (${error}); this view is read-only now`);
    }
    if (eof) finish(EXIT.refused, "detached");
  };

  const onEvent = (event: KspEvent) => {
    const body = event.body;
    if (body["session_id"] !== key.session_id || body["runtime_epoch"] !== key.runtime_epoch) return;
    if (event.type === "terminal.input_ack") onInputAck(body);
    else if (event.type === "terminal.exit") {
      const exit = body["exit"] as { reason?: string; exit_code?: number | null; signal?: string | null };
      output?.end(Number(body["seq"]), () => finish(EXIT.ok, `session ended (${exit.reason ?? "exited"}${exit.signal ? `, signal ${exit.signal}` : exit.exit_code === null || exit.exit_code === undefined ? "" : `, exit ${exit.exit_code}`})`));
    } else if (event.type === "terminal.resized") output?.resized(Number(body["seq"]));
    else if (event.type === "terminal.resync") {
      note(remote !== null && body["lost_from_seq"] === body["lost_through_seq"]
        ? `output from ${remote} stopped (its link may have closed); attaching again`
        : `this view fell behind and missed output ${String(body["lost_from_seq"])} to ${String(body["lost_through_seq"])}; attaching again`);
      void reattach();
    }
  };

  const reattach = async () => {
    if (ended || connection === null || output === null) return;
    needsAttach = true;
    if (attaching) return; // A chunk stream has no transfer ID; never overlap snapshots.
    attaching = true;
    try {
      while (needsAttach && !ended) {
        needsAttach = false;
        output.begin();
        const started = performance.now();
        const body = await connection.call("session.attach", { ...key, after_seq: output.sequence, view_id: viewId });
        if (!await installResponse(body, started) || ended) return;
        if (windowPaused) resend();
        pump(); resize();
      }
    } catch (error) {
      const lostLink = remote !== null && error instanceof KspRequestError && OWNER_CODES.has(error.error.code);
      finish(refusedCode(error), lostLink ? `lost the link to ${remote}: ${explainError((error as KspRequestError).error)}` : `could not attach again: ${error instanceof KspRequestError ? explainError(error.error) : (error as Error).message}`);
    } finally { attaching = false; }
  };

  // ---- terminal size ----
  const resize = () => {
    if (ended || connection === null || leaseGen === null || output?.ready !== true || !stdout.isTTY || !stdout.columns || !stdout.rows) return;
    const cols = Math.min(500, Math.max(1, stdout.columns));
    const rows = Math.min(200, Math.max(1, stdout.rows));
    connection.call("terminal.resize", { ...key, cols, rows, lease_gen: leaseGen }).catch((error: unknown) => {
      if (error instanceof KspRequestError && error.error.code === "E_LEASE_FENCED") return; // The input path reports the lost lease.
      note(`resize refused: ${error instanceof KspRequestError ? describeError(error.error) : (error as Error).message}`);
    });
  };

  // ---- stdin ----
  const raw = stdin.isTTY === true && typeof stdin.setRawMode === "function";
  let warnedReadOnly = false;
  let prefixPending = false;
  /**
   * Splits typed input into bytes for the session and a detach request. Detach keys: the legacy
   * detachByte (Ctrl-]) and the tmux-style prefix Ctrl-b then d, which may span two chunks.
   * Ctrl-b Ctrl-b sends one literal Ctrl-b; Ctrl-b plus any other key forwards both bytes.
   * Everything after a detach key is dropped, as the single-byte binding always did.
   */
  const scanDetach = (input: Buffer): { bytes: Buffer; detach: boolean } => {
    const out: Buffer[] = [];
    let detach = false;
    let i = 0;
    while (i < input.length) {
      const b = input[i]!;
      if (prefixPending) {
        prefixPending = false;
        i += 1;
        if (b === DETACH_KEY) { detach = true; break; }
        out.push(b === DETACH_PREFIX ? Buffer.from([DETACH_PREFIX]) : Buffer.from([DETACH_PREFIX, b]));
        continue;
      }
      if (b === detachByte) { detach = true; break; }
      if (b === DETACH_PREFIX) { prefixPending = true; i += 1; continue; }
      let end = i + 1;
      while (end < input.length && input[end] !== DETACH_PREFIX && input[end] !== detachByte) end += 1;
      out.push(input.subarray(i, end));
      i = end;
    }
    return { bytes: Buffer.concat(out), detach };
  };
  const onData = (chunk: Buffer | string) => {
    let bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    let detach = false;
    if (raw) {
      const scanned = scanDetach(bytes);
      bytes = scanned.bytes;
      detach = scanned.detach;
    }
    if (bytes.length > 0) {
      if (leaseGen === null) {
        if (!warnedReadOnly) note("read-only view: input is not sent (attach with --takeover to type)");
        warnedReadOnly = true;
      } else {
        for (let at = 0; at < bytes.length; at += MAX_INPUT_PAYLOAD) queued.push(Buffer.from(bytes.subarray(at, at + MAX_INPUT_PAYLOAD)));
        pump();
      }
    }
    if (detach) finish(EXIT.ok, "detached; the session keeps running");
  };
  const onEnd = () => {
    // Piped input: once it is all acknowledged, detach. A read-only view ignores stdin, so its end changes nothing.
    if (leaseGen === null) return;
    if (raw && prefixPending) { prefixPending = false; queued.push(Buffer.from([DETACH_PREFIX])); }
    eof = true;
    pump();
  };

  function finish(code: ExitCode, message: string) {
    if (ended) return;
    ended = true;
    if (windowTimer) clearTimeout(windowTimer);
    dropInput(); windowPaused = false;
    process.off("SIGWINCH", resize);
    stdin.off("data", onData);
    stdin.off("end", onEnd);
    if (raw) stdin.setRawMode!(false);
    stdin.pause();
    output?.close();
    setImmediate(releaseOutputListener);
    connection?.close(); // Releases the lease (M4 section 6.4 rule 3).
    note(message);
    finished?.(code);
  }

  // ---- connect and attach ----
  let pendingWrites = 0;
  const onOutputError = (error: Error) => finish(EXIT.unavailable, `stdout failed: ${error.message}`);
  const releaseOutputListener = () => { if (ended && pendingWrites === 0) stdout.off("error", onOutputError); };
  stdout.on("error", onOutputError);
  const writeOutput = (bytes: Buffer, done: (error?: Error | null) => void) => {
    pendingWrites += 1;
    let completed = false;
    const complete = (error?: Error | null) => {
      if (completed) return;
      completed = true; pendingWrites -= 1;
      if (error) finish(EXIT.unavailable, `stdout failed: ${error.message}`);
      done(error);
      if (ended) setImmediate(releaseOutputListener);
    };
    try { stdout.write(bytes, complete); } catch (error) { complete(error as Error); }
  };
  const installResponse = async (body: Record<string, unknown>, started: number): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        output!.response(body),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => { finish(EXIT.unavailable, "snapshot installation exceeded the existing attach timeout"); resolve(false); }, Math.max(0, ATTACH_TIMEOUT_MS - (performance.now() - started))); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  };
  output = new AttachOutput(key, {
    write: writeOutput,
    prepare: (meta) => new Promise<void>((resolve, reject) => {
      // M3 installation starts from a reset viewer at snapshot dimensions.
      // This control prefix is emitted only after every payload byte/hash passed.
      writeOutput(Buffer.from(`\x1bc\x1b[8;${meta.rows};${meta.cols}t`), (error) => error ? reject(error) : resolve());
    }),
    acknowledge: sendAck,
    failed: (error) => finish(EXIT.refused, `terminal output refused: ${error.message}`),
    reattach: () => { note("terminal output sequence gap; attaching again"); void reattach(); },
    notice: note,
  });
  try {
    connection = await open(options.endpoint, { capabilities: ["terminal.stream"], onBinary, timeoutMs: ATTACH_TIMEOUT_MS });
  } catch (error) {
    finish(error instanceof KspRequestError && error.error.code === "E_PROTOCOL_MAJOR" ? EXIT.refused : EXIT.unavailable, error instanceof KspRequestError ? `kairosd refused the connection: ${describeError(error.error)}` : (error as Error).message);
    return done;
  }
  if (ended) { connection.close(); return done; }
  tapEvents(connection, onEvent);
  void connection.client.closed.then(() => finish(EXIT.unavailable, "the connection to kairosd closed; the session keeps running. Attach again to continue"));

  let attached: Record<string, unknown>;
  try {
    const started = performance.now();
    attached = await connection.call("session.attach", { ...key, after_seq: null, view_id: viewId });
    if (!await installResponse(attached, started) || ended) return done;
    attaching = false;
    if (needsAttach) await reattach();
    if (ended) return done;
  } catch (error) {
    finish(refusedCode(error), `attach ${error instanceof KspRequestError && OWNER_CODES.has(error.error.code) ? "not sent" : "refused"}: ${error instanceof KspRequestError ? explainError(error.error) : (error as Error).message}`);
    return done;
  }
  const state = String(attached["state"]);
  if (["exited", "failed", "orphaned"].includes(state)) {
    if (await output.drain() && !ended) finish(EXIT.ok, `session is ${state}; showed its retained output`);
    return done;
  }
  err(`[kairos: attached to ${key.session_id} epoch ${key.runtime_epoch} (${state})${remote === null ? "" : ` on ${remote}, through this ${THIS_HOST}`}; detach with Ctrl-b then d (or Ctrl-])]\r\n`);

  if (!options.readOnly) {
    try {
      const lease = await connection.call("lease.acquire", { ...key, view_id: viewId, takeover: options.takeover });
      leaseGen = Number(lease["lease_gen"]);
      resize();
    } catch (error) {
      if (error instanceof KspRequestError && error.error.code === "E_LEASE_HELD") {
        note("another view holds the input lease, so this view is read-only. Attach with --takeover to take it");
      } else if (error instanceof KspRequestError) {
        note(`input lease refused: ${explainError(error.error)}; this view is read-only`);
      } else {
        finish(EXIT.unavailable, (error as Error).message);
        return done;
      }
    }
  }

  options.onAttached?.(connection);
  if (raw) stdin.setRawMode!(true);
  stdin.on("data", onData);
  stdin.on("end", onEnd);
  stdin.resume();
  process.on("SIGWINCH", resize);
  return done;
}

/**
 * Delivers each event as it arrives and keeps none, so a long attach holds
 * no growing event list. @kairos/ksp's KspClient retains every event for
 * tests; an `onEvent` option there would replace this (requested of KAI-021).
 * Waiters registered with `waitEvent` still run: KspClient calls them after push.
 */
export function tapEvents(connection: Connection, handler: (event: KspEvent) => void): void {
  const events = connection.client.events;
  events.push = (...items: KspEvent[]) => {
    for (const item of items) handler(item);
    return events.length;
  };
}

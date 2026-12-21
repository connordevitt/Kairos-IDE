// The Tauri transport for the views' bridge (M13 section 9.3, client half).
// The Rust relay owns every KSP socket: `ksp_open` opens one, sends `hello`
// with the token (relay rule 1), and binds it to a `tauri::ipc::Channel`;
// `ksp_send`, `ksp_credit`, and `ksp_close` carry the rest. The browser-safe
// `@kairos/ksp` client (KAI-078) runs on a ChannelTransport over that channel,
// started pre-authenticated from the relay's `hello` result.
//
// This file names neither `@tauri-apps/api` nor `@kairos/ksp/browser`: the
// caller passes both (see tauri-entry.ts), so it compiles and tests before
// either reaches main, and tests run it on fakes.
//
// Relay command contract (KAI-080 agent log, "Relay command contract"):
// - `ksp_open { kind, channel }` resolves `{ conn_id: number, hello }`.
// - `ksp_send` takes one or more whole frames as the raw Uint8Array body,
//   with the connection id in the `kairos-conn-id` header; a JSON body is
//   refused. A refusal rejects the whole batch and writes nothing.
// - `ksp_credit { conn_id, bytes }`, `ksp_close { conn_id }`; keys are
//   snake_case. `ksp_close` is idempotent and sends no closed message.
// - The channel carries ArrayBuffers of whole frames, then at most one
//   `{ kind: "closed", reason }`. A new control `ksp_open` sends `limit` to
//   the old control connection.
// - A rejection carries `{ code, message }` or a "CODE: message" string.
import { BridgeError, type BannerClick, type DaemonStatus, type DropMessage, type DroppedStat, type KairosBridge, type OsBanner } from "../bridge.js";
import type { BridgeHost } from "./create.js";
import type { KspConnection, KspEvent, KspResponse, LinkBinary, LinkHandlers, OpenConnection, TerminalKey } from "./link.js";

/**
 * One message the relay sends on a connection's channel: relayed bytes or the
 * closed message (relay rules 4 and 7). Matches KAI-078's `ChannelMessage`.
 */
export type RelayMessage = ArrayBuffer | ArrayBufferView | number[] | { kind: "closed"; reason: string };
type RelayChannel = { onmessage: (message: RelayMessage) => void };

/** The part of `@tauri-apps/api/core` this file uses. */
export type TauriCore = {
  invoke<T>(cmd: string, args?: Record<string, unknown> | Uint8Array, options?: { headers: Record<string, string> }): Promise<T>;
  /** A new `Channel<RelayMessage>`; it is passed to `ksp_open` as an argument. */
  channel(): RelayChannel;
};

/** The byte pipe the KSP client runs on (KAI-078's `KspTransport`). */
type Transport = {
  start(sink: { data(bytes: Uint8Array): void; close(reason?: string): void }): void;
  write(bytes: Uint8Array): void | Promise<void>;
  close(): void;
  readonly closed: boolean;
};

/** The part of `@kairos/ksp/browser` this file uses. */
export type KspWeb = {
  ChannelTransport: new (options: {
    channel: RelayChannel;
    send(bytes: Uint8Array): Promise<void>;
    credit?(bytes: number): Promise<void> | void;
    close(): Promise<void> | void;
    onError?(error: unknown): void;
  }) => Transport;
  KspClientCore: new (transport: Transport, options: {
    timeoutMs?: number;
    onEvent?: (event: KspEvent) => void;
    onBinary?: (frame: { binType: number; sessionId: string; runtimeEpoch: number; position: number; payload: Uint8Array }) => void;
    preauthenticated?: { hello: Record<string, unknown> };
  }) => {
    request(type: string, body?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<KspResponse>;
    event(type: string, body: Record<string, unknown>): void;
    input(key: TerminalKey, inputSeq: number, leaseGen: number, payload: Uint8Array): void;
    close(): void;
    readonly closed: Promise<void>;
    readonly closeReason: string | undefined;
  };
  BIN: { readonly output: number; readonly snapshot_chunk: number; readonly input: number };
  FRAME_BINARY: number;
  FrameDecoder: new () => { push(bytes: Uint8Array): { frameType: number; body: Uint8Array }[] };
  parseBinary(body: Uint8Array): { binType: number };
  parseControlBody(body: Uint8Array): Record<string, unknown> | undefined;
};

/** A relay rejection as a BridgeError, keeping the KSP or IPC code. */
export function bridgeError(error: unknown): BridgeError {
  if (error instanceof BridgeError) return error;
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") {
    const e = error as { code: string; message?: unknown; retryable?: unknown; details?: Record<string, unknown> };
    return new BridgeError(e.code, String(e.message ?? e.code), e.retryable === true, e.details);
  }
  const text = error instanceof Error ? error.message : String(error);
  const match = /^(E_[A-Z_]+):\s*(.*)$/s.exec(text);
  return match ? new BridgeError(match[1]!, match[2]!) : new BridgeError("E_DAEMON_UNAVAILABLE", text);
}

function binaryOf(frame: { binType: number; sessionId: string; runtimeEpoch: number; position: number; payload: Uint8Array }, bin: KspWeb["BIN"]): LinkBinary | null {
  const kind = frame.binType === bin.output ? "output" : frame.binType === bin.snapshot_chunk ? "snapshot_chunk" : null;
  if (kind === null) return null;
  const { payload } = frame;
  // A view owns its ArrayBuffer (M15: bytes stay out of React state); copy out of the decoder's buffer.
  const bytes = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer;
  return { kind, session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch, position: frame.position, bytes };
}

export function tauriOpener(core: TauriCore, web: KspWeb): OpenConnection {
  return async (kind: "control" | "terminal", handlers: LinkHandlers) => {
    const channel = core.channel();
    // The transport must own the channel before ksp_open can deliver on it.
    let connId: number | null = null;
    const pendingClose: { requested: boolean } = { requested: false };
    const transport = new web.ChannelTransport({
      channel,
      send: async (bytes) => {
        if (connId === null) throw new BridgeError("E_DAEMON_UNAVAILABLE", "connection is not open");
        try { await core.invoke<void>("ksp_send", bytes, { headers: { "kairos-conn-id": String(connId) } }); }
        catch (error) { throw bridgeError(error); }
      },
      credit: (bytes) => { if (connId !== null) return core.invoke<void>("ksp_credit", { conn_id: connId, bytes }); },
      close: () => {
        if (connId === null) { pendingClose.requested = true; return; }
        return core.invoke<void>("ksp_close", { conn_id: connId });
      },
      onError: (error) => console.error("kairos: relay", bridgeError(error).code, bridgeError(error).message),
    });
    let opened: { conn_id: number; hello: Record<string, unknown> };
    try { opened = await core.invoke<{ conn_id: number; hello: Record<string, unknown> }>("ksp_open", { kind, channel }); }
    catch (error) { throw bridgeError(error); }
    connId = opened.conn_id;
    const client = new web.KspClientCore(transport, {
      timeoutMs: 10_000,
      onEvent: handlers.onEvent,
      onBinary: (frame) => {
        const binary = binaryOf(frame, web.BIN);
        if (binary !== null) handlers.onBinary?.(binary);
      },
      preauthenticated: { hello: opened.hello },
    });
    // A close before ksp_open resolved had no conn_id; the transport already ended, so close on the relay here.
    if (pendingClose.requested) void core.invoke<void>("ksp_close", { conn_id: connId }).catch(() => {});
    const conn: KspConnection = {
      request: (type, body, options) => client.request(type, body, options),
      event: (type, body) => client.event(type, body),
      input: (key, seq, leaseGen, payload) => client.input(key, seq, leaseGen, payload),
      close: () => client.close(),
      closed: client.closed,
      get closeReason() { return client.closeReason; },
    };
    return { conn, hello: opened.hello };
  };
}

export function tauriHost(core: TauriCore, web: KspWeb): BridgeHost {
  const call = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    try { return await (args === undefined ? core.invoke<T>(cmd) : core.invoke<T>(cmd, args)); }
    catch (error) { throw bridgeError(error); }
  };
  return {
    open: tauriOpener(core, web),
    daemonStatus: () => call<DaemonStatus>("daemon_status"),
    daemonEnsureStarted: () => call<DaemonStatus>("daemon_ensure_started"),
    securityReport: () => call<Record<string, unknown>>("security_report"),
    openExternal: async (target) => {
      try { await core.invoke<void>("open_external", { target }); }
      catch (error) { throw bridgeError(error); }
    },
    // KAI-102: the provider name is the only argument; the Rust side runs fixed scripts.
    accounts: {
      status: (provider) => call("provider_status", { provider }),
      signIn: (provider) => call<void>("provider_sign_in", { provider }),
      nodeSignIn: (node, provider) => call<void>("node_sign_in", { node, provider }),
      failureReports: (mode) => call("failure_reports", { mode: mode ?? null }),
    },
    // KAI-116 (M19): the workbench-only canvas commands (src-tauri/src/preview_canvas.rs).
    // The editor's uc: messages come back on a channel created per show.
    preview: {
      show: (key, html, bounds, onMessage) => {
        const channel = core.channel();
        channel.onmessage = (message) => {
          if (message !== null && typeof message === "object" && !ArrayBuffer.isView(message) && !(message instanceof ArrayBuffer) && !Array.isArray(message)) onMessage(message as Record<string, unknown>);
        };
        return call<void>("preview_canvas_show", { key, html, bounds, channel });
      },
      place: (bounds, visible, key) => call<void>("preview_canvas_bounds", { bounds, visible, key: key ?? null }),
      send: (key, message) => call<void>("preview_canvas_send", { key, message }),
      hide: (key) => call<void>("preview_canvas_hide", { key }),
    },
    // KAI-119: the compact queue window (outline 3.4). Rust checks which window may call each.
    windows: {
      openCompactQueue: () => call<void>("open_compact_queue"),
      focusWorkbench: () => call<void>("focus_workbench"),
      setGlass: (on) => call<void>("window_glass", { on }),
    },
    notifications: tauriNotifications(core),
    drops: tauriDrops(core),
  };
}

/**
 * KAI-174: file drags onto the workbench (src-tauri/src/drops.rs). Events arrive on one channel
 * bound with `file_drops` at the first listener (the Rust side keeps the latest binding, so a
 * reload binds again); `dropped_file_read` answers raw bytes, an ArrayBuffer here.
 */
export function tauriDrops(core: TauriCore): NonNullable<KairosBridge["drops"]> {
  const listeners = new Set<(message: DropMessage) => void>();
  let bound: Promise<void> | null = null;
  const bind = () => {
    if (bound !== null) return;
    const channel = core.channel() as unknown as { onmessage: (message: unknown) => void };
    channel.onmessage = (message) => { for (const listener of listeners) listener(message as DropMessage); };
    bound = core.invoke<void>("file_drops", { channel }).catch((error: unknown) => { bound = null; throw bridgeError(error); });
    bound.catch(() => { /* A failed binding retries at the next listener. */ });
  };
  return {
    onDrag: (listener) => {
      listeners.add(listener);
      bind();
      return () => { listeners.delete(listener); };
    },
    stat: async (path) => {
      try { return await core.invoke<DroppedStat>("dropped_file_stat", { path }); }
      catch (error) { throw bridgeError(error); }
    },
    read: async (path, offset, length) => {
      let bytes: unknown;
      try { bytes = await core.invoke<unknown>("dropped_file_read", { path, offset, length }); }
      catch (error) { throw bridgeError(error); }
      if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
      if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (Array.isArray(bytes)) return Uint8Array.from(bytes as number[]);
      throw new BridgeError("E_IO", "dropped_file_read answered no bytes");
    },
    write: async (path, text, expected) => {
      try { return await core.invoke<DroppedStat>("dropped_file_write", { path, text, expected }); }
      catch (error) { throw bridgeError(error); }
    },
  };
}

/**
 * KAI-118: native notifications through the Rust core (`notification_show`). Clicks arrive on one
 * channel bound with `notification_clicks` at the first listener; the Rust side keeps the latest
 * binding, so a reload simply binds again.
 */
export function tauriNotifications(core: TauriCore): NonNullable<KairosBridge["notifications"]> {
  const listeners = new Set<(click: BannerClick) => void>();
  let bound: Promise<void> | null = null;
  const bind = () => {
    if (bound !== null) return;
    const channel = core.channel() as unknown as { onmessage: (click: unknown) => void };
    channel.onmessage = (click) => { for (const listener of listeners) listener(click as BannerClick); };
    bound = core.invoke<void>("notification_clicks", { channel }).catch((error: unknown) => { bound = null; throw bridgeError(error); });
    bound.catch(() => { /* A failed binding retries at the next listener. */ });
  };
  return {
    show: async (banner: OsBanner) => {
      try { await core.invoke<void>("notification_show", { args: banner }); }
      catch (error) { throw bridgeError(error); }
    },
    onClick: (listener) => {
      listeners.add(listener);
      bind();
      return () => { listeners.delete(listener); };
    },
  };
}

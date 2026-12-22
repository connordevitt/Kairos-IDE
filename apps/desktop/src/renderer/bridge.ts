// The renderer's view of the bridge (M13 section 9.3, AP-D5-1). Views reach
// it through BridgeContext, so tests can run the components under
// renderToStaticMarkup with a fake.
import type { Options as NotificationOptions } from "@tauri-apps/plugin-notification";
import { createContext, useContext } from "react";
import type { KspEvent } from "@kairos/ksp/ksp";

export type LoadMessage =
  | { kind: "event"; load_id: string; event: KspEvent }
  | { kind: "reload_required"; load_id: string; reason: "connection_lost" | "daemon_epoch" | "cursor_expired" | "overrun" | "buffer_full" | "grant_changed" | "daemon_ready" };

/**
 * M13 section 8 state from the Rust core (daemon_status, daemon_ensure_started;
 * apps/desktop/src-tauri/src/lifecycle/daemon.rs, camelCase). The diagnostics
 * are optional so views and fakes need only state and remediation.
 */
export type DaemonStatus = {
  state: "absent" | "starting" | "recovering" | "ready" | "failed";
  remediation: string | null;
  /** The kairosd hello response body; it holds no secret. */
  hello?: Record<string, unknown> | null;
  startedBy?: "already-running" | "kairos-services" | "launchd" | null;
  elapsedMs?: number;
};

export type TerminalKey = { session_id: string; runtime_epoch: number };

/** A view's end of its terminal connection (bridge/terminal.ts). */
export interface TerminalPort {
  post(msg: Record<string, unknown>): void;
  postTransfer(msg: Record<string, unknown>, transfer: ArrayBuffer[]): void;
  close(): void;
  onMessage(cb: (msg: Record<string, unknown>) => void): () => void;
  onClose(cb: () => void): () => void;
}

export interface KairosBridge {
  daemon: {
    status(): Promise<DaemonStatus>;
    ensureStarted(): Promise<DaemonStatus>;
  };
  ksp: {
    call(type: string, body: object): Promise<Record<string, unknown>>;
    beginLoad(): Promise<{ load_id: string; subscribed?: boolean }>;
    onEvent(listener: (msg: LoadMessage) => void): () => void;
    openTerminal(key: TerminalKey): Promise<TerminalPort>;
  };
  security: { report(): Promise<Record<string, unknown>> };
  /**
   * Host actions outside KSP. Optional: the phone PWA's bridge (KAI-094
   * strategy section 6.6) has no desktop shell, so remote views fall back to
   * copying the target when it is absent.
   */
  shell?: {
    /** Opens an allowlisted URL or app bundle ID (strategy section 6.5); Rust refuses anything else. */
    openExternal(target: string): Promise<void>;
  };
  /**
   * KAI-102 provider sign-in (walkthrough Agents step). Optional: a host without it, such as
   * the phone demo, shows the rows without status. `status` runs the CLI's fixed status command
   * through the login shell and returns its raw result; `signIn` opens a terminal window running
   * the CLI's own login and resolves once the window opened.
   */
  /**
   * KAI-119 (outline 3.4): the compact queue window. Optional: only the desktop shell has
   * windows. `openCompactQueue` works from the workbench; `focusWorkbench` from the compact queue.
   * KAI-223: `setGlass` puts the native Liquid Glass behind the caller's own window, or removes it.
   */
  windows?: {
    openCompactQueue(): Promise<void>;
    focusWorkbench(): Promise<void>;
    setGlass?(on: boolean): Promise<void>;
  };
  accounts?: {
    status(provider: "claude" | "codex" | "kimi" | "copilot" | "gemini" | "antigravity" | "openrouter" | "grok" | "opencode" | "cursor" | "github"): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;
    signIn(provider: "claude" | "codex" | "kimi" | "copilot" | "gemini" | "antigravity" | "openrouter" | "grok" | "opencode" | "cursor" | "github"): Promise<void>;
    /**
     * KAI-306: opens a terminal window that signs the CLI in on a cluster node (the bundled
     * `kairos node sign-in`), and resolves once it opened. Optional: an older shell has no such command.
     */
    nodeSignIn?(node: string, provider: "claude" | "codex" | "kimi" | "copilot" | "antigravity"): Promise<void>;
    /**
     * KAI-240: whether a failed install or sign-in is filed as a GitHub issue without asking
     * ("auto"), after asking ("ask", the default), or never ("off"). A mode given is saved.
     */
    failureReports?(mode?: FailureReportMode): Promise<FailureReportMode>;
  };
  /**
   * KAI-118 M20 native OS notifications, shown by the Rust core (M13 section 9.6). Optional: the
   * phone and plain-browser hosts have none. `show` displays one banner; `onClick` hears the
   * banner the user clicked, with the IDs it was shown with.
   */
  notifications?: {
    show(banner: OsBanner): Promise<void>;
    onClick(listener: (click: BannerClick) => void): () => void;
  };
  /** KAI-116 (M19): the preview surface; absent where the host has none (the phone, a browser). */
  preview?: PreviewHost;
  /**
   * KAI-174: files dragged onto the window from Finder. Absent where the host has none (the phone,
   * a browser). The Rust core reads back only paths the user dropped in this app run.
   */
  drops?: FileDropHost;
}

/** KAI-240: `MODES` in scripts/report-failure.mjs. */
export type FailureReportMode = "auto" | "ask" | "off";

/** KAI-174: one dropped file (Rust `drops::DroppedFile`); `size` is null for a folder or a missing file. */
export type DroppedFile = { path: string; name: string; kind: "file" | "dir" | "other"; size: number | null };
/** KAI-174: the window's file-drag events (Rust `drops::DropMessage`), positioned in CSS pixels of the page. */
export type DropMessage =
  | { kind: "enter"; x: number; y: number; count: number }
  | { kind: "over"; x: number; y: number }
  | { kind: "drop"; x: number; y: number; files: DroppedFile[] }
  | { kind: "leave" };
/** KAI-174: a dropped path now (Rust `drops::DroppedStat`). */
export type DroppedStat = { path: string; exists: boolean; kind: "file" | "dir" | "other" | null; size: number | null; mtime_ms: number | null };

export interface FileDropHost {
  /** Hears every file drag over the window; the first listener binds the Rust channel. */
  onDrag(listener: (message: DropMessage) => void): () => void;
  stat(path: string): Promise<DroppedStat>;
  /** Up to `length` bytes from `offset` (the shell caps one read at 4 MiB); fewer at the end of the file. */
  read(path: string, offset: number, length: number): Promise<Uint8Array>;
  /**
   * Saves a dropped file in place. `expected` is the stat the text was read at; a file that has
   * changed since rejects with E_REVISION_CONFLICT. Null saves a file that no longer exists.
   */
  write(path: string, text: string, expected: { size: number; mtime_ms: number } | null): Promise<DroppedStat>;
}

/** KAI-116 (M19): where the canvas sits in the workbench, in CSS pixels, and the zoom that fits its viewport. */
export type PreviewBounds = { x: number; y: number; width: number; height: number; zoom: number };

/**
 * KAI-116 (M19) the preview surface (M13 section 9.4): a child webview on
 * preview://localhost with no IPC. The workbench hands it a mockup's HTML,
 * places it over the canvas panel's stage, sends the in-page editor a fixed
 * list of uc: messages, and hears the editor's uc: messages back.
 */
export interface PreviewHost {
  show(key: string, html: string, bounds: PreviewBounds, onMessage: (message: Record<string, unknown>) => void): Promise<void>;
  /** Moves or hides the surface; with `key`, only while that page is the one on it. */
  place(bounds: PreviewBounds, visible: boolean, key?: string): Promise<void>;
  send(key: string, message: Record<string, unknown>): Promise<void>;
  hide(key: string): Promise<void>;
}

/**
 * One native notification (Rust `notify::ShowArgs`). Title and body keep the plugin's own field
 * types (`@tauri-apps/plugin-notification` 2.8.1, pinned with the crate); only the Rust core calls
 * the plugin, so the webview imports its types and never its commands (M13 section 9.1).
 */
export type OsBanner = Required<Pick<NotificationOptions, "title" | "body">> & { attention_id: string; agent_id: string | null; task_id: string | null };
/** A clicked banner's IDs (Rust `notify::Click`). */
export type BannerClick = { attention_id: string; agent_id: string | null; task_id: string | null };

export class BridgeError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, retryable = false, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }
}

export const BridgeContext = createContext<KairosBridge | null>(null);

export function useBridge(): KairosBridge {
  const bridge = useContext(BridgeContext);
  if (bridge === null) throw new Error("KairosBridge is not available");
  return bridge;
}

let installed: KairosBridge | null = null;

/**
 * Installs the real bridge before the app renders. On Tauri the entry module
 * passes createBridge(tauriHost(core, web)) (bridge/create.ts, bridge/tauri.ts).
 */
export function installHostBridge(bridge: KairosBridge): void {
  installed = bridge;
}

/** The installed bridge; without one the app shows the daemon remediation path. */
export function hostBridge(): KairosBridge {
  if (installed === null) throw new BridgeError("E_DAEMON_UNAVAILABLE", "the Kairos bridge is not installed");
  return installed;
}

// Assembles the views' KairosBridge (M13 section 9.3, client API) from a
// transport: an OpenConnection for KSP and the Rust core's daemon and
// security commands. The client-side allowlist is a convenience; the relay's
// check in Rust is the gate (relay rule 2).
import { orderedPreview } from "./ordered-preview.js";
import { BridgeError, type DaemonStatus, type KairosBridge, type LoadMessage } from "../bridge.js";
import { ControlConnection } from "./control.js";
import type { OpenConnection } from "./link.js";
import { TerminalViews } from "./terminal.js";

/**
 * M13 section 9.3, 1.9a addition 1: what `ksp.call` offers (`event.subscribe` is internal),
 * plus the KAI-091 lane contract's control entries. It mirrors CONTROL_REQUESTS in
 * src-tauri/src/ksp/policy.rs minus event.subscribe; test/bridge-create.test.mjs keeps them equal.
 */
export const CALLABLE_TYPES: ReadonlySet<string> = new Set([
  "project.list", "task.list", "task.get", "agent.get",
  "attention.list", "session.create", "session.terminate", "session.resume",
  // KAI-220: an agent's Pause button (Play is session.resume).
  "session.pause",
  "attention.set", "attention.notice_view", "status.feedback",
  // KAI-094 strategy section 6.5: the Remote access panel's requests.
  "remote.status", "remote.configure", "device.pair_begin", "device.pair_cancel",
  "device.list", "device.update", "device.revoke",
  // KAI-091 (lane 1 owns this mirror and policy.rs).
  "task.create", "task.update", "project.create", "project.add_repository",
  "context.read", "session.list", "workspace.inspect",
  "file.list", "file.read", "file.stat", "file.save",
  // KAI-091 lane 9: read-only review diff.
  "file.diff",
  // KAI-091 Wave 2 lane 10: agent title and description.
  "agent.update",
  // KAI-104: an agent's live activity line.
  "agent.activity",
  // KAI-103: core agent settings and the sheets' launch prompt.
  "settings.get", "settings.update", "prompt.record",
  // KAI-306: a paired phone's own settings (Settings › the device menu).
  "settings.device.get", "settings.device.update",
  // KAI-295: Settings › Task cleaner.
  "cleaner.run", "cleaner.report", "cleaner.decide",
  // KAI-110 lane 3: the project wizard.
  "project.discover", "project.github_check", "project.setup", "project.choose_path", "project.validate", "project.repositories",
  // KAI-110 lane 1: the development process (Process view).
  "development.get", "development.mutate",
  // KAI-110 lane 5: Import from Focus Queue.
  "development.fq_projects", "development.import_fq",
  // KAI-110 lane 2: development steward, agent contracts, guidelines, and the project map.
  "development.guideline", "development.sync", "development.steward_state", "development.contracts",
  "development.contract_sign", "development.contract_revoke", "development.contract_discard_draft",
  "development.contract_generate", "development.map",
  // KAI-118: M20 device delivery claims and receipts (mirrors policy.rs).
  "notification.claim", "notification.report",
  // KAI-116 (M19): the canvas panel (open, ack, reply, and typing are the agent's side).
  "canvas.list", "canvas.get", "canvas.read", "canvas.watch", "canvas.feedback", "canvas.upload", "canvas.end",
  // KAI-119 (M19): the draft that survives a UI restart, Open in browser, and the phone's frame path.
  "canvas.draft.get", "canvas.draft.put", "canvas.browser", "canvas.frame",
  // KAI-127: Settings › Reports (M11) and Token analytics (M10); mirrors policy.rs.
  "report.generate", "report.cancel", "report.mark_read", "report.schedule_set", "report.schedule_delete",
  "report.list", "report.get", "report.schedules", "usage.query", "usage.sessions",
  // KAI-128: the Schedule panel.
  "schedule.list", "schedule.add", "schedule.cancel", "schedule.retime",
  // KAI-129: the capacity panel.
  "capacity.get",
  // KAI-173: the status bar's usage-limit meters.
  "usage.limits",
  // KAI-242: each provider CLI's own model list, for the launch menus.
  "models.list",
  // KAI-190: New Task's Device box.
  "launch.devices",
  // KAI-191: the chosen cluster node's screens, and the tunnel Open screen uses.
  "node.status", "node.screen.open", "node.link", "node.accounts",
  // KAI-195: Settings › Updates and its title-bar pill.
  "install.status", "install.drain",
  // KAI-193 L4: Settings › Devices and the title-bar sync pill (M21 section 10).
  "sync.status", "sync.catalog", "sync.project.add", "sync.project.remove", "sync.files.conflicts",
  "peer.list", "peer.github", "peer.configure", "peer.join_request", "peer.join_approve", "peer.join_deny", "peer.revoke",
  // KAI-193 L5: New Task's launch on another Mac (through this Mac's kairosd).
  "owner.request",
  // KAI-130: QChat.
  "qchat.get", "qchat.send", "qchat.stop", "qchat.clear", "qchat.tab.create", "qchat.tab.close", "qchat.tab.select",
  // KAI-122 lane H: the image and PDF viewers' byte read.
  "file.read_bytes",
  // KAI-241: Review's project view, the main branch against origin.
  "file.repo_status",
  // KAI-122 lane I: Review's LaTeX view.
  "file.compile_latex",
  // KAI-156 lane D: the task outputs view (list, read, reveal or open).
  "file.outputs.list", "file.outputs.read", "file.outputs.open",
  // KAI-338: chat file links (resolve) and Review Worktree double-click / outside-root open/reveal.
  "file.resolve", "file.open",
  // KAI-298: the Project Vault (Review's Vault tab and Vault Manager); mirrors policy.rs.
  "vault.status", "vault.list", "vault.set", "vault.delete", "vault.reveal", "vault.import_env", "vault.configure",
  "vault.unlock", "vault.lock", "vault.exec", "vault.request", "vault.dismiss_request", "vault.audit",
  // KAI-340: project archive, restore, preview, list, and permanent deletion; mirrors policy.rs.
  "project.lifecycle.preview", "project.archive.list", "project.archive", "project.restore", "project.delete",
]);

export type BridgeHost = {
  open: OpenConnection;
  daemonStatus(): Promise<DaemonStatus>;
  daemonEnsureStarted(): Promise<DaemonStatus>;
  securityReport(): Promise<Record<string, unknown>>;
  /** The Rust `open_external` command (KAI-094 strategy section 6.5). */
  openExternal?(target: string): Promise<void>;
  /** KAI-102 walkthrough sign-in (provider_status, provider_sign_in); absent on hosts without it. */
  accounts?: KairosBridge["accounts"];
  /** KAI-118 native notifications (notification_show, notification_clicks); absent off the desktop shell. */
  notifications?: KairosBridge["notifications"];
  /** KAI-119: open_compact_queue and focus_workbench (KAI-223: window_glass); absent on hosts without windows. */
  windows?: KairosBridge["windows"];
  /** KAI-116 (M19): the preview_canvas_* commands; absent on hosts without a preview surface. */
  preview?: KairosBridge["preview"];
  /** KAI-174: file_drops, dropped_file_stat, dropped_file_read, dropped_file_write; absent off the desktop shell. */
  drops?: KairosBridge["drops"];
};

export type HostedBridge = KairosBridge & { dispose(): void };

export function createBridge(host: BridgeHost): HostedBridge {
  const listeners = new Set<(msg: LoadMessage) => void>();
  const control = new ControlConnection(host.open, (msg) => { for (const listener of listeners) listener(msg); });
  const terminals = new TerminalViews(host.open);
  return {
    daemon: {
      status: () => host.daemonStatus(),
      ensureStarted: () => host.daemonEnsureStarted(),
    },
    ksp: {
      call: (type, body) => {
        if (!CALLABLE_TYPES.has(type)) return Promise.reject(new BridgeError("E_IPC_DENIED", `${type} is not on the desktop allowlist`));
        if (type === "attention.set" && (body as { op?: unknown }).op !== "acknowledge") {
          return Promise.reject(new BridgeError("E_IPC_DENIED", "attention.set allows only op acknowledge"));
        }
        return control.call(type, body as Record<string, unknown>);
      },
      beginLoad: () => control.beginLoad(),
      onEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      openTerminal: (key) => terminals.openTerminal(key),
    },
    security: { report: () => host.securityReport() },
    ...(host.openExternal === undefined ? {} : { shell: { openExternal: (target: string) => host.openExternal!(target) } }),
    ...(host.accounts === undefined ? {} : { accounts: host.accounts }),
    ...(host.notifications === undefined ? {} : { notifications: host.notifications }),
    ...(host.windows === undefined ? {} : { windows: host.windows }),
    ...(host.preview === undefined ? {} : { preview: orderedPreview(host.preview) }),
    ...(host.drops === undefined ? {} : { drops: host.drops }),
    dispose: () => { terminals.stop(); control.close(); listeners.clear(); },
  };
}

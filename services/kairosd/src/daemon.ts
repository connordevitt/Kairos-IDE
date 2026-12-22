// Phase 0 spike coordinator: M1 sections 3 to 8. With a reachable PTY host it
// creates, attaches, leases, and feeds sessions over M2 pty/v1; with none,
// mutations answer E_HOST_LOST. Until the Rust host is on main, every run
// against a host is development evidence (KAI-012, 2026-11-15).
// Spike daemon code may be discarded at outline 1.1 (KAI-010 R8). Outline 1.1
// (KAI-033) replaced the client endpoint with the KSP v1 server in ./ksp/.
import { join } from "node:path";
import { spawn } from "node:child_process";
import { homedir, hostname } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, statSync, unlinkSync, chmodSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { KSP_LIMITS, PROTOCOL as KSP_PROTOCOL, SENT_LIMITS, inputHash as requestHash, kspError, kspRegistry, type BinaryFrame, type KspErr } from "@kairos/ksp/ksp";
import { Git, gitChildEnvironment, locateGit } from "@kairos/git";
import type { Storage } from "@kairos/storage";
import type { ContextRuntime } from "./context/index.js";
import { EXIT, StartupError, ensurePrivateDir, protectSupportFolder, readOrCreateSecret, verifyPrivateDir } from "./files.js";
import { BIN, BINARY_HEADER_BYTES, connectHost, encodeBinary, hostLaunchdDomain, isTransportLoss, kickstartHost, spawnDevHost, startHostCommand, type Binary, type HostConnection, type HostEvent, type HostResponse } from "./host-link.js";
import { EventHub, EVENT_QUERY_MODULE } from "./ksp/events.js";
import { registerAttention, storageAttentionSource, type AttentionSource } from "./ksp/attention.js";
import { HandlerRegistry, KspFailure, failWith, type RequestContext, type RuntimeBinding } from "./ksp/handlers.js";
import { NO_RUNTIME_TOKENS, decodeCursor, encodeCursor, registerIdentity, storageIdentitySource, type IdentitySource, type RuntimeTokenSource } from "./ksp/identity.js";
import { HookObservationSink, registerObservations } from "./ksp/observations.js";
import { HeuristicSampler, TranscriptDriver } from "./ksp/status-drivers.js";
import { launchPromptText, antigravityAdapter, openrouterAdapter, openrouterInputIsReady, grokAdapter, grokInputIsReady, opencodeAdapter, opencodeInputIsReady, claudeAdapter, codexAdapter, copilotAdapter, geminiAdapter, kimiAdapter, type ManifestEntry } from "@kairos/providers";
import { hooksOff, type HooksFacts, type HooksOff } from "./launch/hooks-off.js";
import { StatusAnalyticsBridge } from "./ksp/status-analytics-bridge.js";
import { ApprovalService, registerApprovals, type LiveAgent } from "./approvals/service.js";
import { MAX_SNAPSHOT_BYTES, SnapshotBridge, SnapshotFailure } from "./snapshots.js";
import { terminalModelSpec } from "./model-spec.js";
import { openLog } from "./log.js";
import { isHookClient, KspServer, type KspConnection } from "./ksp/server.js";
import { registerUsage } from "./ksp/usage.js";
import { registerSetup } from "./ksp/setup-register.js";
import { REMOTE_HANDLER_MODULE, registerRemote } from "./workspace/remote-register.js";
import type { RemoteSource } from "./workspace/remote.js";
import { cleanupTaskTrigger, registerCleanup, type CleanupKsp } from "./ksp/cleanup-register.js";
import { registerRemoteAccess, type RemoteParts } from "./remote/register.js";
import { registerPeer } from "./remote/peer/register.js";
import { RemoteProjectScope, storageProjectResolver, type ProjectResolver } from "./remote/scope.js";
import type { TailscaleAdapter } from "./remote/adapter.js";
import type { RemoteBinding } from "./ksp/server.js";
import { registerContext } from "./context/register.js";
import { registerCoreAgents } from "./core-agents/register.js";
import { registerTaskCleaner, type TaskCleaner } from "./core-agents/cleaner.js";
import { registerNotifications, startNotificationDispatcher, type NotificationDispatcher, type NotificationParts } from "./notifications/index.js"; // KAI-118
import type { CoreAgents } from "./core-agents/index.js";
import { registerFiles } from "./files-api/register.js";
import { registerLatex } from "./latex/register.js"; // KAI-122 lane I
import type { LatexService } from "./latex/service.js";
import { registerLibrary } from "./library/register.js"; // KAI-115
import type { LibraryService } from "./library/service.js";
// KAI-116: the M19 canvas (canvas.*).
import { registerCanvas } from "./canvas/register.js";
import { registerVault } from "./vault/register.js"; // KAI-298
import type { VaultService, VaultServiceOptions } from "./vault/service.js";
import { CANVAS_HANDLER_MODULE } from "./canvas/store.js";
import type { CanvasService } from "./canvas/service.js";
// KAI-110 lane 3: the project wizard's methods (project.discover, github_check, setup, choose_path).
import { registerProjectSetup } from "./project-setup/register.js";
import type { ProjectSetupKsp } from "./project-setup/ksp.js";
// KAI-340: project archive, restore, and deletion (project.lifecycle.*, project.archive*, project.restore, project.delete).
import { registerProjectLifecycle, PROJECT_LIFECYCLE_HANDLER_MODULE, type ProjectLifecycleService } from "./project-lifecycle/index.js";
import { FILES_HANDLER_MODULE } from "./files-api/store.js";
import type { FilesService } from "./files-api/service.js";
// KAI-110 lane 1: the development process (development.get, development.mutate).
import { registerDevelopment } from "./development/register.js";
import { registerReports } from "./reports/register.js";
import type { ReportsService } from "./reports/service.js";
import { registerSchedules } from "./schedule/register.js";
// KAI-193 L1 (M21): the multi-host sync engine (sync.*).
import { registerSync } from "./sync/register.js";
import type { SyncEngineImpl } from "./sync/engine.js";
import { SYNC_HANDLER_MODULE } from "./sync/store.js";
import { SYNC_PROTOCOL, captureSpecs } from "./sync/registry.js";
import { registerPeerSync } from "./remote/peer/sync-tables.js"; // KAI-193 L2
import { registerSyncFiles, type SyncFilesKsp } from "./sync/files/register.js"; // KAI-193 L3
import type { SyncFilesEngine, SyncFilesService } from "./sync/files/service.js";
import type { PeerLinks } from "./remote/peer/contract.js";
/** The part of L2's PeerService file sync uses. */
type SyncFilesPeer = { links: PeerLinks; syncSettings(): { enabled: boolean; keep_all_evidence: boolean }; onSettings(cb: () => void): () => void };
import { SYNC_FILES_HANDLER_MODULE } from "./sync/files/store.js";
import { registerCapacity } from "./capacity.js";
import { registerUsageLimits } from "./usage-limits.js";
import { registerModelCatalog } from "./model-catalog.js";
import { InstallMonitor, registerInstall } from "./install.js";
import { registerLaunchDevices } from "./launch-devices.js";
import { linkedNodes, listJobs, listScreens, readNodeConfig, writeNodeConfig } from "@kairos/remote"; // KAI-191
import { NODE_PASSWORD_SERVICE, NodeLinks } from "./nodes/link.js"; // KAI-191: links to a node's own Kairos
import { OwnKeychain } from "./sync/own-keychain.js";
import { keychainKeyStore, type KeyStore } from "./sync/host-key.js";
import { registerLinkSetup, type LinkSetupParts } from "./remote/peer/link-setup.js";
import { NodeService, registerNodes } from "./nodes/service.js"; // KAI-191: cluster nodes over SSH
import { registerNodeScreen } from "./nodes/screen.js"; // KAI-191
import { installPeerAgents, NO_PEER_LINKS, PeerAgents, peerAwareResolver, PEER_AGENTS_QUERY_MODULE, type PeerLinksLike } from "./peer-agents/index.js"; // KAI-193 L5
import { maxSessionsFrom } from "./launch/slots.js";
// KAI-130: QChat, Focus Queue's orchestrator chat.
import { registerQChat } from "./qchat/register.js";
import type { QChatService } from "./qchat/service.js";
import type { ScheduleService } from "./schedule/service.js";
import { buildCacheDir, createBuildSource, type BuildSource } from "./schedule/builds.js";
import { SCHEDULE_HANDLER_MODULE } from "./schedule/store.js";
import { DELIVERY_READY_TIMEOUT_MS, DRAFT_REASON, NOT_READY_REASON, LAUNCH_POLL_MS, LAUNCH_READY_TIMEOUT_MS, DeliveryTurns, ScheduleWriter, deliverWith, sendKeysWith, antigravityInputIsReady, copilotInputIsReady, geminiInputIsReady, kimiInputIsReady, readinessCheck, readinessFor, screenLines, type DeliveryMode, type DeliveryPort } from "./schedule/deliver.js";
import { TYPING_SETTLE_MS, TypedInput, inputBoxText, showsDialog, withoutDim } from "./schedule/input-draft.js"; // KAI-240
import type { DeliveryResult } from "./schedule/service.js";
import { DEVELOPMENT_HANDLER_MODULE } from "./development/storage.js";
import type { DevelopmentService } from "./development/service.js";
import type { DevelopmentWatcher } from "./development/watcher.js";
// KAI-110 lane 2: steward, agent contracts, guidelines, and the project map.
import { registerDevelopmentTools } from "./development/tools/register.js";
import type { DevelopmentTools } from "./development/tools/service.js";
import { livePrompt, type ConceptRecorder } from "./development/concept-recorder.js";
// KAI-110 lane 5: the Focus Queue import (development.fq_projects, development.import_fq).
import { registerDevelopmentFq } from "./development/fq-register.js";
import { FQ_IMPORT_HANDLER_MODULE } from "./development/fq-storage.js";
import type { FqImportService } from "./development/fq-import.js";
import { COMPLETION_QUERY_MODULE } from "./ksp/completion-queries.js";
import type { ContextService } from "./context/placement.js";
import type { CaptureFeed } from "./context/capture-feed.js";
import type { SetupSource } from "./ksp/setup.js";
import type { PlacementService } from "./placement/index.js";
import type { UsageService } from "./usage.js";
import { createUsageAnalyticsAdapter } from "./usage-adapter.js";
import { LeaseTable, type LeaseKey } from "./lease.js";
import { defaultSupport, MAX_SOCKET_PATH_BYTES, kspEndpoint, layoutFor, ptyEndpoint, type Layout } from "./paths.js";
import { startBackupSchedule, type BackupTick } from "./backups.js";
import { acquireSingletonLock } from "./lock.js";
import type { HostPort, LaunchLifecycle } from "./launch/pipeline.js";
import type { LaunchRuntime } from "./launch/runtime.js";
import type { CleanupRuntime } from "./cleanup/runtime.js";
import {
  assessCrashLoop,
  completeIntent,
  finishIntentFromHost,
  incrementControllerEpoch,
  inputHash,
  kspState,
  loadSessions,
  markCleanStop,
  takeStopMarker,
  writeStopMarker,
  reconcileWithHost,
  reconcileWithoutHost,
  saveSessions,
  type HostSummary,
  type SessionFile,
  type SessionRecord,
} from "./state.js";

/** KAI-189, KAI-317: after an agent exits, the cleanup sweep waits this long for the exit to reach SQLite. */
const CLEANUP_AFTER_EXIT_MS = 10_000;

export const PROTOCOL = KSP_PROTOCOL;
export const HELLO_TIMEOUT_MS = KSP_LIMITS.hello_timeout_ms;
/** The limits hello sends: M1 section 8's KspLimits plus M4 section 5.1's three client-bound limits. */
export const LIMITS = SENT_LIMITS;

type HostLink = "absent" | "starting" | "attached" | "readonly" | "reconnecting" | "unresponsive" | "draining" | "lost";
type DaemonState = "recovering" | "ready" | "stopping";

const HOST_START_MS = 5_000;
const RECONNECT_EVERY_MS = 250;
const RECONNECT_FOR_MS = 5_000;
/** M2 section 4.4's input_window, used until the host's welcome names its own. */
const DEFAULT_INPUT_WINDOW = 1_048_576;
/** Bytes kairosd holds per session beyond the host's window; past it, new input gets E_INPUT_WINDOW. */
const HELD_INPUT_WINDOWS = 4;
const INPUT_RETRY_MIN_MS = 10;
const INPUT_RETRY_MAX_MS = 200;
/** A child that accepts no input for this long gets its held input refused, not held forever. */
export const INPUT_STALL_MS = 5_000;

export type DaemonOptions = {
  support: string;
  supportOverridden: boolean;
  version: string;
  /** Test hook: stay in `recovering` this long after binding (M1 section 5.1). */
  holdRecoveringMs?: number;
  /** Where trace lines go besides the log file. */
  echo?: (line: string) => void;
  /** DEVELOPMENT ONLY: a host binary to start on demand (default `KAIROS_PTY_BIN`). M1 section 6.2 uses launchd. */
  hostBin?: string;
  /** M1 section 6.2: the host's launchd label (default `KAIROS_PTY_LAUNCHD_LABEL`). Wins over `hostBin`. */
  hostLaunchdLabel?: string;
  /** Test hook: how long kairosd waits for a host answer to `pty.spawn` (default 15,000 ms). */
  hostRequestTimeoutMs?: number | undefined;
  /** M4 section 5.2 runtime tokens (test seed until outline 1.7). Default: none, so every hook-role hello is E_AUTH. Identity reads come from M5 storage, opened at step 4. */
  runtimeTokens?: RuntimeTokenSource | undefined;
  /** Validate every KSP send against its schema (tests and debug builds; default KAIROS_KSP_STRICT=1). */
  strictKsp?: boolean;
  /** Test hook: delay every KSP handler this long. */
  testRequestDelayMs?: number | undefined;
  /** Test hook (review S2): pause host adoption between session.list and publishing the link. */
  testAdoptDelayMs?: number | undefined;
  /** Test hook (outline 1.4): do not start the context-file watcher, so only rescans can notice a disk edit. */
  testNoContextWatch?: boolean | undefined;
  /** TEST ONLY: `project.choose_path` answers "cancelled" instead of opening a macOS folder dialog. */
  testNoDialogs?: boolean | undefined;
  /** Test hook (outline 1.4): distinct watcher hints in one window that count as a gap (default 1,024). */
  testContextHintOverflow?: number | undefined;
  /** Test-only flags a release build ignored (build-flags.ts); traced once, after the lock. */
  ignoredTestHooks?: string[];
  /** Test hook: M5 migrations from here (shipped plus kairos-pending, numbered), not the shipped set. */
  migrationsDir?: string | undefined;
  /** Outline 1.7: the Git binary (M9 section 4.2); default KAIROS_GIT or what locateGit finds (/usr/bin/git on macOS). */
  gitPath?: string | undefined;
  /** Test hook: how long session.create waits before E_IN_PROGRESS (default 30,000 ms). */
  launchWaitMs?: number | undefined;
  /** Outline 1.9's hook observation sink, bound before any provider spawn. */
  launchLifecycle?: LaunchLifecycle;
  /** Test hook (outline 1.5): receives the Context service once storage is open, so a test can feed captured items. */
  testContextService?: ((service: ContextService) => void) | undefined;
  /** Outline 2.4: delay before the first scheduled backup tick (default 5 minutes); tests pass 0. */
  testBackupFirstDelayMs?: number | undefined;
  /** Test hook: stands in for the `backups.enabled` setting. */
  testBackupsEnabled?: boolean | undefined;
  /** Test hook: receives the backup schedule so a test can run a tick. */
  testBackupSchedule?: ((schedule: { tick(): Promise<BackupTick> }) => void) | undefined;
  /** Test hook (KAI-088 lane 3): receives the automatic capture feed, so a test can report agent events. */
  testCaptureFeed?: ((feed: CaptureFeed) => void) | undefined;
  /** M12 (KAI-094): the Tailscale adapter (default: lane A1's @kairos/remote when installed). Tests pass a fake. */
  remoteAdapter?: (() => Promise<TailscaleAdapter | null>) | undefined;
  /** M12: the PWA directory the gateway serves (default KAIROS_REMOTE_WEB_DIR, else the daemon payload's remote-web/). */
  remoteWebDir?: string | undefined;
  /** Test hook (M12): the gateway's self-probe, instead of an HTTPS GET to the tailnet name. */
  remoteProbe?: ((url: string) => Promise<string | null>) | undefined;
  /** Test hook (M12): spawn for keep-awake's caffeinate. */
  remoteSpawn?: typeof import("node:child_process").spawn | undefined;
  /** KAI-119: how canvas.browser with open: true opens its URL (default: /usr/bin/open). Tests pass a recorder. */
  canvasOpenUrl?: ((url: string) => Promise<void>) | undefined;
  /** KAI-156 lane D: how file.outputs.open runs /usr/bin/open (default: execFile, no shell). Tests pass a recorder. */
  filesOpenPath?: ((args: readonly string[]) => Promise<void>) | undefined;
  /** Test hook (M12): receives the remote service once storage is open. */
  testRemote?: ((parts: RemoteParts) => void) | undefined;
  /**
   * M21 (KAI-193 lane L2): this Mac's host identity for peer sync (L1's host key). Until the sync
   * engine provides one, sync answers "not available yet". Tests pass a fake key.
   */
  peerIdentity?: (() => import("./remote/peer/service.js").PeerIdentity | null) | undefined;
  /** Test hooks (M21): `gh api user`, the tailnet reader, the .well-known probe, and routes to peers. */
  peerGithub?: import("./remote/peer/github.js").GithubSource | undefined;
  peerTailnet?: import("./launch-devices.js").TailnetSource | undefined;
  peerProbe?: import("./remote/peer/discovery.js").WellKnownProbe | undefined;
  peerRouteFor?: ((origin: string) => import("./remote/peer/links.js").PeerRoute) | undefined;
  /** Test hook (M21, KAI-193 L6): this Mac's label for its peers; default the host name. Two in-process Macs share one host name. */
  peerLabel?: (() => string) | undefined;
  /** Test hook (M21 section 9): HOME and KAIROS_GH for "Add to this Mac", so a test uses a fake gh and its own home folder. */
  testInstallerEnv?: NodeJS.ProcessEnv | undefined;
  /** Test hook (M21 section 9): how long sync.project.add waits before E_IN_PROGRESS (default 20,000 ms). */
  testAddAnswerMs?: number | undefined;
  /** Test hook (M21): receives the peer service once storage is open. */
  testPeer?: ((service: import("./remote/peer/service.js").PeerService) => void) | undefined;
  /** Test hook (KAI-103): replaces the core agents' model call, so a test needs no provider CLI. */
  testCoreAgentCall?: ((request: import("./core-agents/model-call.js").ModelRequest) => Promise<Record<string, unknown>>) | undefined;
  /** Test hook (KAI-110 lane 2): the steward's and contract generator's CLI run and binary lookup, so a test needs no provider CLI. */
  testDevelopmentModel?: { run?: import("./core-agents/model-call.js").ModelRun; resolve?: (provider: string) => string | null } | undefined;
  /** KAI-117 tests: report service overrides (a slowed generator, a results root, no timers). */
  testReports?: Partial<Pick<import("./reports/service.js").ReportsServiceOptions, "generate" | "resultsRoot" | "timers" | "now" | "transcripts">> | undefined;
  /** KAI-128 test seam: the schedule timer off (tests drive runDue), an injected clock, a fake delivery. */
  testSchedules?: Partial<Pick<import("./schedule/service.js").ScheduleServiceOptions, "timers" | "now" | "deliver" | "createSession" | "recordPrompt" | "launchJoinAttempts" | "timeZone" | "commandLogDir">> | undefined;
  /**
   * KAI-193 L3 test seam: the M21 sync engine (L1) and the peer service (L2: its links, and the
   * `sync.enabled` / `sync.keep_all_evidence` settings in peer_settings) for file sync. Until those
   * lanes build them into kairosd, file sync is off and its rows answer E_NOT_READY.
   */
  testSyncFiles?: { engine: SyncFilesEngine; peer: SyncFilesPeer | null; manual?: boolean; onService?: (service: SyncFilesService) => void } | undefined;
  /** KAI-128 test seam: receives the schedule service once it exists. */
  testScheduleService?: ((service: ScheduleService) => void) | undefined;
  /** KAI-173 test seam: the usage-limit readers (no Keychain, files, or network in tests). */
  testUsageLimits?: import("./usage-limits.js").UsageLimitsMonitor | undefined;
  /** KAI-242: tests supply the model catalogs, so no provider CLI runs. */
  testModelCatalog?: import("./model-catalog.js").ModelCatalog | undefined;
  /** KAI-195 test seam: the install monitor (a fake checkout's scripts and no launchctl in tests). */
  testInstall?: InstallMonitor | undefined;
  /** KAI-246: the heavy-build queue folder; by default only the user's own kairosd reads one. */
  testBuildsDir?: string | undefined;
  /** KAI-190 test seam: the launch-device reader (no Tailscale CLI in tests). */
  testLaunchDevices?: import("./launch-devices.js").LaunchDevicesMonitor | undefined;
  /** KAI-191 test seam: the cluster nodes (a fake ssh and SSH config in tests). */
  testNodes?: NodeService | undefined;
  /** KAI-191: stand-ins for ssh, this Mac's Keychain, and the Keychain of a Mac nobody is logged in to. */
  testNodeSpawn?: import("@kairos/remote").Spawn | undefined;
  testNodePasswords?: KeyStore | undefined;
  testOwnKeychain?: OwnKeychain | undefined;
  /** KAI-193 L5 seam: the other Macs connected now (L2's PeerLinks). Absent: none (sync off). */
  peerLinks?: (() => PeerLinksLike) | undefined;
  /** KAI-159 lane 2 test seam: the PTY host slot count auto-resume assumes, and the queue's retry period. */
  testRestart?: { capacity?: number; queueRetryMs?: number } | undefined;
  /** KAI-156 lane E test seam: the idle-exit watcher's sweep and quit timings. */
  testIdleExit?: import("./launch/idle-exit.js").IdleExitOptions;
  /** KAI-236 test seam: the role notices' sweep and quiet times. */
  testRoleNotices?: { sweepMs?: number; quietMs?: number };
  /** KAI-128 lane 5 test seam: receives kairosd's scheduled-prompt writer (deliverPrompt). */
  testDeliverPrompt?: ((deliver: DeliverPrompt) => void) | undefined;
  /** KAI-130 test seam: QChat's process runner and binary lookup (a fake provider), and its timers off. */
  testQChat?: Partial<Pick<import("./qchat/service.js").QChatServiceOptions, "runner" | "resolve" | "timers" | "now">> | undefined;
  /** KAI-298 test hook (in-process only): a key store or login-password check that never touches the real Keychain or OpenDirectory. */
  testVault?: Partial<Pick<VaultServiceOptions, "keyStore" | "verifySystemPassword" | "systemUser" | "now">> | undefined;
};

export type Daemon = { stopped: Promise<number>; stop(signal?: string): void };

/** KAI-128 lane 5: types `text` into a live session under kairosd's own audited writer lease (schedule/deliver.ts). */
export type DeliverPrompt = (key: LeaseKey, text: string, options: { scheduleId: string; ready: () => Promise<boolean>; authorize: () => Promise<string | null>; starting?: () => Promise<void>; readyTimeoutMs: number; pollMs?: number; enterGapMs?: number; stopAtDraft?: boolean }) => Promise<DeliveryResult>;

type Err = { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };
const err = (code: string, message: string, retryable: boolean, details?: Record<string, unknown>): Err => (details ? { code, message, retryable, details } : { code, message, retryable });

function sessionView(record: SessionRecord, host?: { head_seq?: unknown; lease_gen?: unknown; fidelity?: unknown }, leaseGen?: number | null) {
  return {
    session_id: record.session_id,
    runtime_epoch: record.runtime_epoch,
    cols: record.cols,
    rows: record.rows,
    state: record.state,
    head_seq: typeof host?.head_seq === "number" ? host.head_seq : null,
    fidelity: host?.fidelity === "declared" || host?.fidelity === "gap" ? host.fidelity : "none",
    lease_gen: leaseGen ?? (typeof host?.lease_gen === "number" ? host.lease_gen : null),
    exit: record.exit ?? null,
    remediation: record.remediation,
    // KAI-156: present only for a generation kairosd ended because it sat idle.
    ...(record.end_cause === undefined ? {} : { end_cause: record.end_cause }),
  };
}

const keyId = (k: LeaseKey) => `${k.session_id}\u0000${k.runtime_epoch}`;
const keyOf = (b: Record<string, unknown>): LeaseKey | null =>
  typeof b["session_id"] === "string" && Number.isInteger(b["runtime_epoch"]) ? { session_id: b["session_id"], runtime_epoch: b["runtime_epoch"] as number } : null;

/** Probes the host endpoint without speaking to it: refused or missing means `absent`. */
function probeHost(path: string): Promise<"refused" | "answered"> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve("answered");
    });
    socket.once("error", () => resolve("refused"));
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const hostOk = (res: HostResponse): Record<string, unknown> => (res.ok ? res.body : failWith(res.error));

/** One view of a session on one connection. `unacked` holds output sent since its last terminal.ack (M1 section 8 client_window). */
type ViewMessage = { frame: Buffer; seq: number } | { event: { type: string; body: object } };
type Attachment = { lastSeq: number; unacked: { seq: number; bytes: number }[]; unackedBytes: number; pending: ViewMessage[] | null; pendingBytes: number; snapshotFloor: number };
/** Who wrote an input frame: a client connection, or kairosd's own scheduled-prompt writer (KAI-128 lane 5). */
type InputHolder = Socket | ScheduleWriter;
/** A client input frame kairosd has validated but the host has not accepted yet. */
type HeldInput = { socket: InputHolder; clientSeq: number; leaseGen: number; payload: Buffer };
type SentInput = HeldInput & { hostSeq: number };
/**
 * One session's input toward the host (M2 section 7.4, review S4). `sent`
 * frames await the host's ack; `held` frames wait for window. After a refusal
 * the host refuses every later frame already sent (each reported once), so
 * `refusalsDue` counts those still to come and nothing new is sent until they
 * arrive: no later ack can then be mistaken for one of them.
 */
type InputStream = {
  hostSeq: number;
  sent: SentInput[];
  held: HeldInput[];
  refusalsDue: number;
  /** Bounds the wait for trailing refusals, in case a host reports fewer than it owes (KAI-012 review of e4296ab). */
  refusalTimer: NodeJS.Timeout | null;
  /** True while kairosd re-reads the host's last_input_seq; nothing is sent meanwhile. */
  rebasing: boolean;
  afterRefusals: "pump" | "retry";
  retry: NodeJS.Timeout | null;
  backoffMs: number;
  progressAt: number;
};

/** An executable regular file (QChat's runtime CLI check). */
const executableFile = (path: string): boolean => {
  try { accessSync(path, fsConstants.X_OK); return statSync(path).isFile(); } catch { return false; }
};

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  process.umask(0o077);
  const layout: Layout = layoutFor(options.support);
  mkdirSync(layout.support, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") protectSupportFolder(layout.support);
  ensurePrivateDir(layout.logs);
  const log = openLog(layout.log);
  // A core agent's model call can outlast the stop, which waits 5 s for it. The folder may be gone or
  // belong to the next kairosd by then, so a stopped one leaves the file alone (KAI-240).
  let logClosed = false;
  const trace = (event: string, fields: object) => {
    const line = JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, ...fields });
    if (!logClosed) log(line);
    options.echo?.(line);
  };
  const step = (n: number, name: string, outcome: string, detail?: object) => trace("startup.step", { step: n, name, outcome, ...detail });
  const hostBin = options.hostBin ?? process.env["KAIROS_PTY_BIN"];
  const hostLabel = options.hostLaunchdLabel ?? process.env["KAIROS_PTY_LAUNCHD_LABEL"];
  const hostCommand = process.env["KAIROS_PTY_START_COMMAND"];
  const hostRequestTimeoutMs = options.hostRequestTimeoutMs ?? 15_000;

  // The run directory must exist before the lock can live in it. Its full
  // ownership check is step 3, as ratified; creating it 0700 here is safe.
  ensurePrivateDir(layout.run);

  // Step 1: singleton lock.
  const lock = acquireSingletonLock(layout.lock);
  const lockAcquiredAt = Date.now();
  step(1, "singleton_lock", "held", { version: options.version }); // Which build started, for upgrade checks (SC9).
  if (options.ignoredTestHooks?.length) trace("startup.test_hooks_ignored", { flags: options.ignoredTestHooks, reason: "release build" });

  // M1 section 5.4 runs before the epoch moves, so a crash loop never inflates it.
  // KAI-159: the last kairosd's stop marker (written first thing on SIGTERM) is restart evidence.
  const stopMarker = takeStopMarker(layout.run);
  if (stopMarker !== null) trace("restart.stop_marker", { at: new Date(stopMarker.at).toISOString(), signal: stopMarker.signal, pid: stopMarker.pid });
  const crash = assessCrashLoop(layout, Date.now(), stopMarker !== null);
  if (crash.faulted) {
    trace("crash_loop.fault", { count: crash.count, action: "exit 0 so launchd stops relaunching" });
    lock.release();
    return { stopped: Promise.resolve(EXIT.clean), stop: () => {} };
  }
  if (crash.unclean) {
    trace("crash_loop.unclean_start", { count: crash.count });
  }

  // Step 2: controller epoch.
  const epoch = incrementControllerEpoch(layout.epoch);
  step(2, "controller_epoch", "incremented", { controller_epoch: epoch });

  // Step 3: verify endpoint ownership, then bind in `recovering`.
  verifyPrivateDir(layout.run);
  const installId = readOrCreateSecret(layout.installId, 16);
  const kspToken = readOrCreateSecret(layout.kspToken, 32);
  const ptyToken = readOrCreateSecret(layout.ptyToken, 32);
  const endpoint = kspEndpoint(layout, installId, { supportOverridden: options.supportOverridden });
  const hostPath = ptyEndpoint(layout, installId, { supportOverridden: options.supportOverridden });
  if (endpoint.dir) {
    if (Buffer.byteLength(endpoint.path) > MAX_SOCKET_PATH_BYTES) {
      throw new StartupError(EXIT.endpointUnsafe, `socket path is ${Buffer.byteLength(endpoint.path)} bytes, over ${MAX_SOCKET_PATH_BYTES}`);
    }
    ensurePrivateDir(endpoint.dir);
    if (existsSync(endpoint.path) || lstatExists(endpoint.path)) {
      unlinkSync(endpoint.path); // Stale: this process holds the singleton lock.
    }
  }

  let state: DaemonState = "recovering";
  let sessions: SessionFile = { version: 1, sessions: [] };
  let hostLink: HostLink = "absent";
  let host: HostConnection | null = null;
  let hostInstanceId: string | null = null;
  let hostStarting: Promise<HostConnection> | null = null;
  const summaries = new Map<string, Record<string, unknown>>();
  const spawnsPending = new Set<string>(); // Keys with a pty.spawn awaiting its answer.
  /** Generations whose exit the host reported. A command that ends at once does so before its launch is recorded (KAI-240). */
  const exits = new Map<string, unknown>();
  const noteExit = (id: string, exit: unknown): void => {
    // KAI-317: an agent that closed its own task kept its worktree until now. Every exit passes here,
    // whether the host reports it as a state or, on an attached stream, as stream.exit.
    if (!exits.has(id)) requestCleanupSweep();
    exits.set(id, exit);
    if (exits.size > 500) exits.delete(exits.keys().next().value!); // Only launches still being recorded need theirs.
  };
  const attachments = new Map<string, Map<Socket, Attachment>>();
  /** Highest output seq the host has pumped for a session (KAI-062 rewind detection). */
  const streamHead = new Map<string, number>();
  // KAI-159 D3 (lane 3): a resumed generation's stream starts with recorded history, up to the
  // pty.spawn answer's history_through_seq. That history is not the new process's output, so it
  // never reaches launchOutput (Codex hook health, the own-rollout probe). The host appends it
  // before it answers, so a spawning generation's frames wait for the answer here.
  const spawning = new Map<string, { key: { session_id: string; runtime_epoch: number }; payload: Uint8Array; position: number }[]>();
  const historyThrough = new Map<string, number>();
  const launchOutputAfterHistory = (key: { session_id: string; runtime_epoch: number }, payload: Uint8Array, position: number): void => {
    const id = keyId(key);
    const held = spawning.get(id);
    if (held !== undefined) { held.push({ key, payload, position }); return; }
    const through = historyThrough.get(id);
    if (through !== undefined) {
      if (position <= through) return;
      historyThrough.delete(id);
    }
    launch?.launchOutput(key, payload);
  };
  const spawnAnswered = (key: { session_id: string; runtime_epoch: number }, through: unknown): void => {
    const id = keyId(key);
    const held = spawning.get(id) ?? [];
    spawning.delete(id);
    if (typeof through === "number" && through > 0) {
      historyThrough.set(id, through);
      trace("launch.history_seeded", { ...key, history_through_seq: through, held: held.length });
    }
    for (const frame of held) launchOutputAfterHistory(frame.key, frame.payload, frame.position);
  };
  /** Backward re-subscribes awaiting their response; the session's incoming stream is discarded until then. */
  const rewinding = new Map<string, number>();
  const snapshots = new SnapshotBridge({ currentHost: () => host });
  const attaching = new Map<string, Promise<void>>();
  const inputs = new Map<string, InputStream>();
  const clientSeqs = new Map<InputHolder, Map<string, number>>();
  // M1 section 8: a writer lease ends when its holder's connection closes.
  const leases = new LeaseTable();
  const runtimeTokens = options.runtimeTokens ?? NO_RUNTIME_TOKENS;
  // Outline 1.7: Phase 1 launches and their runtime tokens; set at step 4 with storage.
  let launch: LaunchRuntime | null = null;
  // KAI-088 lane B: M9 cleanup (sections 6.3, 6.4, 7.3), built with the launch runtime at step 4.
  let cleanup: CleanupRuntime | null = null;
  let cleanupKsp: CleanupKsp | null = null;
  let purgeTimer: NodeJS.Timeout | null = null;
  let noticeSweepTimer: NodeJS.Timeout | null = null;
  // KAI-189 D5, KAI-317: a sweep requested after an agent exited.
  let requestCleanupSweep: () => void = () => {};
  let backupSchedule: { tick(): Promise<BackupTick>; stop(): void } | null = null;
  // KAI-105: M8 section 8.1's coordinator-internal status sources.
  let transcriptDriver: TranscriptDriver | null = null;
  let heuristicSampler: HeuristicSampler | null = null;
  let stopObservationTimers: (() => void) | null = null;
  // M5 storage opens at step 4; identity reads that arrive earlier (in `recovering`) wait for it.
  let storage: Storage | null = null;
  let eventHub: EventHub | null = null;
  // Outline 1.4: the central context files, built at step 4 once storage is open. The 1.7 launch lane reads through this.
  let context: ContextRuntime | null = null;
  /** KAI-088 lane 3: the automatic capture feed, built once the Context service exists. */
  let captureFeed: CaptureFeed | null = null;
  /** KAI-103: the task placement and data extraction agents and prompt history, built at step 4 with storage. */
  let coreAgents: CoreAgents | null = null;
  let resolveCoreAgents!: (agents: CoreAgents) => void;
  const coreAgentsReady = new Promise<CoreAgents>((resolve) => (resolveCoreAgents = resolve));
  let resolveTaskCleaner!: (cleaner: TaskCleaner) => void;
  const taskCleanerReady = new Promise<TaskCleaner>((resolve) => (resolveTaskCleaner = resolve));
  let stopContextWatch: (() => void) | null = null;
  let resolveIdentity!: (source: IdentitySource) => void;
  const identityReady = new Promise<IdentitySource>((resolve) => (resolveIdentity = resolve));
  // agent.report kind completion (outline 1.9, M8 section 9), built at step 4 with storage.
  let resolveCompletion!: (report: (binding: RuntimeBinding, body: Record<string, unknown>) => Promise<object>) => void;
  const completionReady = new Promise<(binding: RuntimeBinding, body: Record<string, unknown>) => Promise<object>>((resolve) => (resolveCompletion = resolve));
  let resolveContextService!: (service: ContextService) => void;
  /** Set once the Context service exists, so stop() can drain capture before storage closes. */
  let contextServiceRef: ContextService | null = null;
  const contextServiceReady = new Promise<ContextService>((resolve) => (resolveContextService = resolve));
  // KAI-091 lane 2: the Files group (draft M17), built at step 4 with storage.
  let resolveFiles!: (service: FilesService) => void;
  const filesReady = new Promise<FilesService>((resolve) => (resolveFiles = resolve));
  let resolveLatex!: (service: LatexService) => void;
  const latexReady = new Promise<LatexService>((resolve) => (resolveLatex = resolve));
  // KAI-115: the M7 library, built at step 4 with storage.
  let resolveLibrary!: (service: LibraryService) => void;
  const libraryReady = new Promise<LibraryService>((resolve) => (resolveLibrary = resolve));
  // KAI-116: the M19 canvas, built at step 4 with storage.
  let resolveCanvas!: (service: CanvasService) => void;
  let canvasRef: CanvasService | null = null;
  let canvasBrowser: import("./canvas/browser.js").CanvasBrowserServer | null = null; // KAI-119
  const canvasReady = new Promise<CanvasService>((resolve) => (resolveCanvas = resolve));
  // KAI-298: the per-project vault, built at step 4 with storage. Its keys are zeroed at stop.
  let resolveVault!: (service: VaultService) => void;
  let vaultRef: VaultService | null = null;
  const vaultReady = new Promise<VaultService>((resolve) => (resolveVault = resolve));
  // KAI-110 lane 3: the project wizard, built at step 4 with storage.
  let resolveProjectSetup!: (service: ProjectSetupKsp) => void;
  const projectSetupReady = new Promise<ProjectSetupKsp>((resolve) => (resolveProjectSetup = resolve));
  // KAI-340: project archive, restore, and deletion, built at step 4 with storage.
  let resolveProjectLifecycle!: (service: ProjectLifecycleService) => void;
  let projectLifecycleRef: ProjectLifecycleService | null = null;
  const projectLifecycleReady = new Promise<ProjectLifecycleService>((resolve) => (resolveProjectLifecycle = resolve));
  // KAI-110 lane 1: the Development group and its store, built at step 4 with storage.
  let resolveDevelopment!: (service: DevelopmentService) => void;
  const developmentReady = new Promise<DevelopmentService>((resolve) => (resolveDevelopment = resolve));
  let developmentWatcher: DevelopmentWatcher | null = null;
  // KAI-110 lane 5: the Focus Queue import, built at step 4 with the development store.
  let resolveDevelopmentFq!: (service: FqImportService) => void;
  const developmentFqReady = new Promise<FqImportService>((resolve) => (resolveDevelopmentFq = resolve));
  // KAI-110 lane 2: the development tools, built at step 4 with lane 1's store.
  let developmentTools: DevelopmentTools | null = null;
  let resolveDevelopmentTools!: (tools: DevelopmentTools) => void;
  const developmentToolsReady = new Promise<DevelopmentTools>((resolve) => (resolveDevelopmentTools = resolve));
  // KAI-117: the Reports group (M11), built at step 4 with storage; null when @kairos/reports
  // cannot load, so reports never block startup.
  let reports: ReportsService | null = null;
  let resolveReports!: (service: ReportsService | null) => void;
  const reportsReady = new Promise<ReportsService | null>((resolve) => (resolveReports = resolve));
  // KAI-128: the Schedules group (M8 section 3.7), built at step 4 with storage and started once
  // ready; null when it cannot be built, so schedules never block startup.
  let schedules: ScheduleService | null = null;
  let builds: BuildSource | null = null; // KAI-246
  /** KAI-156 lane E: ends sessions launched with provider_options.idle_exit_minutes once idle. */
  let idleExit: import("./launch/idle-exit.js").IdleExitWatcher | null = null;
  let roleNotices: import("./launch/role-notices.js").RoleNoticeTeller | null = null; // KAI-236
  let restartEngine: import("./launch/restart-engine.js").RestartEngine | null = null; // KAI-159 lane 2
  // KAI-193 L1: the sync engine, built at step 4 with storage; null when it cannot be built. It dials
  // nobody itself: L2 hands it peer links only while sync.enabled is on.
  let syncEngine: SyncEngineImpl | null = null;
  let resolveSync!: (engine: SyncEngineImpl | null) => void;
  const syncReady = new Promise<SyncEngineImpl | null>((resolve) => (resolveSync = resolve));
  let resolveSchedules!: (service: ScheduleService | null) => void;
  // KAI-193 L3: M21 file sync; null when no sync engine is built in (the rows answer E_NOT_READY).
  let syncFiles: SyncFilesService | null = null;
  let resolveSyncFiles!: (parts: SyncFilesKsp | null) => void;
  const syncFilesReady = new Promise<SyncFilesKsp | null>((resolve) => (resolveSyncFiles = resolve));
  const schedulesReady = new Promise<ScheduleService | null>((resolve) => (resolveSchedules = resolve));
  // KAI-130: QChat, built at step 4 with storage and started once ready; null when it cannot be built.
  let qchat: QChatService | null = null;
  let resolveQChat!: (service: QChatService | null) => void;
  const qchatReady = new Promise<QChatService | null>((resolve) => (resolveQChat = resolve));
  // The concept recorder (Kairos's concept step) runs after each stored prompt; set once storage is open.
  let conceptRecorder: ConceptRecorder | null = null;
  const storeAndRecordConcept = async (store: () => Promise<{ stored: boolean }>, projectId: string): Promise<{ stored: boolean }> => {
    const result = await store();
    if (result.stored) conceptRecorder?.schedule(projectId);
    return result;
  };
  let resolveSetup!: (source: SetupSource) => void;
  const setupReady = new Promise<SetupSource>((resolve) => (resolveSetup = resolve));
  // KAI-088 placement (M8 section 3.6), built at step 4 with storage.
  let resolvePlacementService!: (service: PlacementService) => void;
  const placementReady = new Promise<PlacementService>((resolve) => (resolvePlacementService = resolve));
  // M9 section 7.6 (KAI-088 lane C): explicit remote Git and gh commands, built at step 4 with storage.
  let resolveRemote!: (source: RemoteSource) => void;
  const remoteReady = new Promise<RemoteSource>((resolve) => (resolveRemote = resolve));
  // Analytics opens with storage. Earlier telemetry is dropped and counted without a backlog.
  let usage: UsageService | null = null;
  let statusBridge: StatusAnalyticsBridge | null = null;
  const usageAdapter = createUsageAnalyticsAdapter({
    current: () => usage,
    dropped: (stream, rows, reason) => trace("analytics.dropped", { stream, rows, reason }),
  });
  let resolveUsage!: (service: UsageService | null) => void;
  const usageReady = new Promise<UsageService | null>((resolve) => (resolveUsage = resolve));
  let resolveAttention!: (source: AttentionSource) => void;
  const attentionReady = new Promise<AttentionSource>((resolve) => (resolveAttention = resolve));
  // KAI-118: M20 device delivery. Claims and receipts wait for storage; the dispatcher sends email and iMessage.
  let resolveNotifications!: (parts: NotificationParts) => void;
  const notificationsReady = new Promise<NotificationParts>((resolve) => (resolveNotifications = resolve));
  let notifier: NotificationDispatcher | null = null;
  // agent.report observations from Kairos-owned hooks (outline 1.9). The coordinator (1.7) calls the
  // sink's launch and launchOutput for each generation it starts.
  let resolveObservations!: (sink: HookObservationSink) => void;
  const observationsReady = new Promise<HookObservationSink>((resolve) => (resolveObservations = resolve));
  // M12 remote access (KAI-094): built at step 4 with storage; the scope resolves through it.
  let resolveRemoteParts!: (parts: RemoteParts) => void;
  const remotePartsReady = new Promise<RemoteParts>((resolve) => (resolveRemoteParts = resolve));
  let remoteParts: RemoteParts | null = null;
  // M21 (KAI-193 lane L2): the peer service (sync switch, joins, peer links), built beside remote access.
  let resolvePeer!: (service: import("./remote/peer/service.js").PeerService) => void;
  const peerReady = new Promise<import("./remote/peer/service.js").PeerService>((resolve) => (resolvePeer = resolve));
  let peerService: import("./remote/peer/service.js").PeerService | null = null;
  // KAI-193: this Mac's peer identity from L1's sync engine (host_id and Keychain host key), set
  // before the peer service starts. Tests inject options.peerIdentity and never reach the Keychain.
  let engineIdentity: import("./remote/peer/service.js").PeerIdentity | null = null;
  let resolveProjects!: (resolver: ProjectResolver) => void;
  const projectsReady = new Promise<ProjectResolver>((resolve) => (resolveProjects = resolve));
  // KAI-193 L5 (M21 section 8): other Macs' mirrored agents, sessions, and attention, and forwarding to their owners.
  // KAI-193 L5: L2's live links once PeerService starts (sync on); a test daemon may pass its own.
  let nodeLinksRef: NodeLinks | null = null;
  let installMonitorRef: InstallMonitor | null = null;
  const nodeUpdates = new Map<string, { log: string; running: boolean }>();
  const peerAgents = new PeerAgents({
    storage: () => storage,
    links: () => options.peerLinks?.() ?? peerService?.links ?? NO_PEER_LINKS,
    headlessUpdate: {
      status: async (hostId, remote) => {
        const node = nodeLinksRef?.nodeForHost(hostId) ?? null;
        if (node === null) return null;
        const remoteObj = remote !== null && typeof remote === "object" ? remote as Record<string, unknown> : null;
        if (remoteObj?.["available"] === true) return null;
        const local = installMonitorRef ? await installMonitorRef.status(60_000).catch(() => null) : null;
        const sync = syncEngine ? await syncEngine.status().catch(() => null) : null;
        const peers = Array.isArray(sync?.["peers"]) ? sync["peers"] as { host_id?: string; needs_update?: string | null; schema_version?: number | null; app_version?: string | null }[] : [];
        const peer = peers.find((p) => p.host_id === hostId);
        const host = (sync?.["host"] ?? {}) as { schema_version?: number | null; app_version?: string | null };
        const owed = peer?.needs_update === hostId || (typeof peer?.app_version === "string" && typeof host.app_version === "string" && peer.app_version !== host.app_version);
        const job = nodeUpdates.get(node);
        return {
          available: true,
          note: `Headless SSH node (${node}) updated from this device.`,
          repository: local?.repository ?? null,
          target: local?.target ?? null,
          last_drain: null,
          drain_owed: owed && local?.target != null,
          commits: owed ? (local?.commits ?? []) : [],
          job: { running: job?.running === true, log: job?.log ?? null, waiting: false, ahead: [], expected_start: null, expected_end: null },
          checked_at: new Date().toISOString(),
        };
      },
      drain: async (hostId, expected) => {
        const node = nodeLinksRef?.nodeForHost(hostId) ?? null;
        if (node === null) return null;
        if (!/^[0-9a-f]{40}$/.test(expected)) return failWith(kspError("E_INVALID_ARGUMENT", "expected must be a 40-character commit SHA"));
        const active = nodeUpdates.get(node);
        if (active?.running) return { started: false, reason: "running", message: `An update for ${node} is already running.`, log: active.log };
        const local = installMonitorRef ? await installMonitorRef.status(60_000).catch(() => null) : null;
        if (!local?.repository) return { started: false, reason: "unavailable", message: "The canonical checkout is unknown.", log: null };
        const script = join(local.repository, "scripts", "update-node.mjs");
        if (!existsSync(script)) return { started: false, reason: "unavailable", message: `${script} is missing.`, log: null };
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
        const dir = join(homedir(), "Library", "Caches", "kairos", `node-update-${node}-${stamp}`);
        mkdirSync(dir, { recursive: true });
        const log = join(dir, "update.log");
        const fd = openSync(log, "a");
        nodeUpdates.set(node, { log, running: true });
        try {
          const child = spawn(process.execPath, [script, "--node", node, "--repo", local.repository, "--commit", expected], { detached: true, stdio: ["ignore", fd, fd] });
          child.once("exit", () => { nodeUpdates.set(node, { log, running: false }); });
          child.once("error", () => { nodeUpdates.set(node, { log, running: false }); });
          child.unref();
        } finally {
          closeSync(fd);
        }
        return { started: true, reason: null, message: `Updating headless node ${node} over SSH to ${expected.slice(0, 8)}.`, log };
      },
    },
    trace: (event, detail) => trace(event, detail),
  });
  const remoteScope = new RemoteProjectScope({ projectsOf: async (refs) => peerAwareResolver(await projectsReady, peerAgents).projectsOf(refs) });
  const handlers = new HandlerRegistry();
  const ksp = new KspServer({
    registry: kspRegistry(),
    handlers,
    kspToken,
    daemonEpoch: epoch,
    daemonState: () => (state === "ready" ? "ready" : "recovering"),
    hostLink: () => hostLink,
    runtimeToken: (hash) => launch?.tokens.runtimeToken(hash) ?? runtimeTokens.runtimeToken(hash),
    onInput: (connection, frame) => onClientInput(connection.socket, toHostBinary(frame)),
    onEvent: (connection, type, body) => onClientEvent(connection, type, body),
    onClose: (connection) => onClientClosed(connection),
    onResponseQueued: (connection, type, body) => {
      const id = (body as { subscription_id?: unknown }).subscription_id;
      if (type === "event.subscribe" && typeof id === "string") eventHub?.activate(connection, id);
    },
    // The hook client connects on every tool call; a full rescan each time cost half a core (KAI-240).
    onHello: (connection) => void (isHookClient(connection) ? context?.hookConnected() : context?.reconnect()),
    remoteScope,
    trace,
    strictSends: options.strictKsp ?? process.env["KAIROS_KSP_STRICT"] === "1",
    testRequestDelayMs: options.testRequestDelayMs,
  });
  const server: Server = createServer((socket) => {
    if (state === "stopping") {
      socket.destroy();
      return;
    }
    ksp.accept(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint.path, () => resolve());
  });
  if (endpoint.dir) {
    chmodSync(endpoint.path, 0o600);
  }
  step(3, "endpoint_bound", "recovering", { endpoint: endpoint.path });

  let resolveStopped!: (code: number) => void;
  const stopped = new Promise<number>((resolve) => (resolveStopped = resolve));

  // Phase 1 records live in M5; each change to one becomes a runtime trigger there (launch/runtime.ts).
  const save = () => {
    saveSessions(layout.sessions, { version: 1, sessions: sessions.sessions.filter((r) => r.durable !== true) });
    launch?.observe(sessions.sessions);
  };
  const findRecord = (key: LeaseKey) => sessions.sessions.find((s) => s.session_id === key.session_id && s.runtime_epoch === key.runtime_epoch);
  const viewOf = (record: SessionRecord) => {
    const key = { session_id: record.session_id, runtime_epoch: record.runtime_epoch };
    return sessionView(record, summaries.get(keyId(key)), leases.generation(key));
  };

  // Events go through the KSP connection, which withholds any event whose capability the client did not accept (M4 sections 5.3, 6.5).
  function sendTo(socket: Socket, message: { type: string; body: object }) {
    ksp.of(socket)?.sendEvent(message.type, message.body);
  }

  // KAI-193 L5: the live terminal of another Mac's session reaches this Mac's clients through here.
  peerAgents.relay.use({
    binary: (socket, frame) => !socket.destroyed && (ksp.of(socket)?.sendBinary(encodeBinary({
      bin_type: frame.kind === "output" ? BIN.output : BIN.snapshotChunk, bin_flags: 0, session_id: frame.sessionId,
      runtime_epoch: frame.runtimeEpoch, position: frame.position, lease_gen: 0, payload: Buffer.from(frame.payload),
    })) ?? false),
    event: (socket, type, body) => sendTo(socket, { type, body }),
  });

  function broadcast(message: { type: string; body: object }) {
    ksp.broadcast(message.type, message.body);
  }

  function toAttached(key: LeaseKey, message: { type: string; body: object }) {
    for (const [socket, view] of attachments.get(keyId(key)) ?? []) {
      const seq = (message.body as Record<string, unknown>)["seq"];
      if (typeof seq === "number" && seq <= view.snapshotFloor) continue;
      deliverView(key, socket, view, { event: message });
    }
  }

  // Snapshot restoration precedes its tail, including resize/exit events.
  function deliverView(key: LeaseKey, socket: Socket, view: Attachment, message: ViewMessage) {
    if (view.pending !== null) {
      const bytes = "frame" in message ? message.frame.length : Buffer.byteLength(JSON.stringify(message.event));
      if (view.pendingBytes + bytes > LIMITS.client_window) {
        sendTo(socket, { type: "terminal.resync", body: { ...key, lost_from_seq: view.lastSeq, lost_through_seq: view.lastSeq, head_seq: view.lastSeq } });
        trace("ksp.stream.resync", { ...key, connection: ksp.of(socket)?.id, lost_from_seq: view.lastSeq, reason: "snapshot_tail_window" });
        dropView(keyId(key), socket, "snapshot_tail_window");
        return;
      }
      view.pending.push(message);
      view.pendingBytes += bytes;
    } else if ("frame" in message) {
      ksp.of(socket)?.sendBinary(message.frame);
    } else {
      sendTo(socket, message.event);
    }
  }

  function publishState(record: SessionRecord) {
    broadcast({ type: "session.state", body: viewOf(record) });
  }

  // ---- Host events (M2 section 7) ----

  function onHostEvent(event: HostEvent) {
    const key = keyOf(event.body);
    if (event.type === "host.superseded") {
      trace("host.superseded", event.body);
      return;
    }
    if (!key) {
      return;
    }
    const id = keyId(key);
    const record = findRecord(key);
    if (event.type === "session.state") {
      summaries.set(id, event.body);
      if (event.body["exit"]) noteExit(id, event.body["exit"]);
      if (record?.intent) {
        // A spawn whose answer was lost has landed: finish its intent and write the receipt (review B2).
        // While our own pty.spawn is still waiting, its answer decides instead (review NB1).
        if (!spawnsPending.has(id) && finishIntentFromHost(record, event.body["state"])) {
          save();
          publishState(record);
        }
      } else if (record && record.state !== "orphaned") {
        const next = kspState(event.body["state"]);
        if (next !== record.state || (event.body["exit"] && !record.exit)) {
          record.state = next;
          if (event.body["exit"]) record.exit = event.body["exit"];
          save();
          publishState(record);
        }
      }
    } else if (event.type === "stream.exit") {
      noteExit(id, event.body["exit"]);
      if (record) {
        record.exit = event.body["exit"];
        record.state = "exited";
        save();
        publishState(record);
      }
      typedInput.forget(id);
      blockedInput.delete(id);
      toAttached(key, { type: "terminal.exit", body: { ...key, seq: event.body["seq"], exit: event.body["exit"] } });
    } else if (event.type === "stream.resize") {
      toAttached(key, { type: "terminal.resized", body: event.body });
    } else if (event.type === "stream.overrun") {
      toAttached(key, { type: "terminal.resync", body: event.body });
      attachments.delete(id); // The subscription ended; views must attach again.
    } else if (event.type === "pty.input_ack") {
      onInputAck(key, event.body);
    }
  }

  function onHostBinary(binary: Binary, sourceHost: HostConnection) {
    if (snapshots.accept(binary, sourceHost)) return;
    if (sourceHost !== host) return;
    if (binary.bin_type !== BIN.output) {
      return;
    }
    const key = { session_id: binary.session_id, runtime_epoch: binary.runtime_epoch };
    const id = keyId(key);
    streamHead.set(id, Math.max(streamHead.get(id) ?? 0, binary.position));
    if ((rewinding.get(id) ?? 0) > 0) {
      // A backward re-subscribe is waiting on its response: frames that arrive
      // first were pumped from the subscription's previous position. Delivering
      // them would advance views past the replay the new subscription is about
      // to send, and the replay would then be filtered as already seen: a
      // silent hole (KAI-062). The replay covers them in order for every view;
      // when the rewind fails, the views are resynced instead (attachView).
      trace("ksp.stream.stale_discard", { ...key, seq: binary.position });
      return;
    }
    // M2 (KAI-036 handoff): a hooks-enabled launch's first output decides its hook health.
    launchOutputAfterHistory(key, binary.payload, binary.position);
    const views = attachments.get(id);
    if (!views) {
      return;
    }
    const frame = encodeBinary({ ...binary, bin_flags: 0, lease_gen: 0 });
    for (const [socket, view] of views) {
      if (binary.position > view.lastSeq && !socket.destroyed) {
        if (view.unackedBytes + binary.payload.length > LIMITS.client_window) {
          // M1 section 8: a view more than client_window behind its last terminal.ack resyncs and attaches again; the agent never waits.
          sendTo(socket, { type: "terminal.resync", body: { ...key, lost_from_seq: binary.position, lost_through_seq: binary.position, head_seq: binary.position } });
          trace("ksp.stream.resync", { ...key, connection: ksp.of(socket)?.id, lost_from_seq: binary.position, reason: "client_window" });
          dropView(keyId(key), socket, "client_window");
          continue;
        }
        view.lastSeq = binary.position;
        view.unacked.push({ seq: binary.position, bytes: binary.payload.length });
        view.unackedBytes += binary.payload.length;
        deliverView(key, socket, view, { frame, seq: binary.position });
      }
    }
  }

  /** M1 section 8: terminal.ack follows the client's write callback and releases client_window. */
  function onClientEvent(connection: KspConnection, type: string, body: Record<string, unknown>) {
    if (type !== "terminal.ack") return;
    if (peerAgents.relay.ack(connection.socket, body)) return; // KAI-193 L5: another Mac's session
    const view = attachments.get(keyId(keyOf(body) as LeaseKey))?.get(connection.socket);
    if (!view) return;
    const through = body["through_seq"] as number;
    while (view.unacked.length > 0 && (view.unacked[0] as { seq: number }).seq <= through) {
      view.unackedBytes -= (view.unacked.shift() as { bytes: number }).bytes;
    }
  }

  function toHostBinary(frame: BinaryFrame): Binary {
    return { bin_type: frame.binType, bin_flags: frame.flags, session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch, position: frame.position, lease_gen: frame.leaseGen, payload: frame.payload };
  }

  /**
   * Review S5. M1 section 7: "kairosd subscribes only to sessions with
   * attached clients". When a session's last view leaves, its host
   * subscription ends, so an abandoned session stops streaming to kairosd.
   */
  function dropView(id: string, socket: Socket, reason: string) {
    const views = attachments.get(id);
    if (!views || !views.delete(socket) || views.size > 0) {
      return;
    }
    attachments.delete(id);
    const key = keyFromId(id);
    const link = host;
    if (!link || hostLink !== "attached") {
      return; // A reconnect subscribes only sessions that still have views.
    }
    void link.request("stream.unsubscribe", key).then((res) => trace("stream.unsubscribed", { ...key, reason, ok: res.ok }));
  }

  function onClientClosed(connection: KspConnection) {
    const socket = connection.socket;
    peerAgents.relay.closed(socket); // KAI-193 L5
    snapshots.abortOwner(socket);
    clientSeqs.delete(socket);
    for (const id of [...attachments.keys()]) dropView(id, socket, "connection closed");
    // M1 section 8: nothing from a closed holder is accepted, so its unsent input goes.
    for (const stream of inputs.values()) stream.held = stream.held.filter((h) => h.socket !== socket);
    for (const key of leases.releaseConnection(socket)) {
      trace("lease.released", { ...key, reason: "connection closed" });
    }
  }

  // ---- Input mapping: client input_seq per connection to the host's per session (M1 section 8) ----

  function lastClientSeq(socket: InputHolder, id: string) {
    return clientSeqs.get(socket)?.get(id) ?? 0;
  }

  function setClientSeq(socket: InputHolder, id: string, seq: number) {
    const map = clientSeqs.get(socket) ?? new Map<string, number>();
    map.set(id, Math.max(map.get(id) ?? 0, seq));
    clientSeqs.set(socket, map);
  }

  function inputAck(socket: InputHolder, key: LeaseKey, through: number, error?: string) {
    if (socket instanceof ScheduleWriter) return socket.ack(through, error); // kairosd's own writer: no socket.
    sendTo(socket, { type: "terminal.input_ack", body: error ? { ...key, through_input_seq: through, error } : { ...key, through_input_seq: through } });
  }

  function onClientInput(socket: Socket, binary: Binary) {
    const key = { session_id: binary.session_id, runtime_epoch: binary.runtime_epoch };
    // KAI-193 L5: keyboard input for a session another Mac runs goes to that Mac under its lease.
    if (!findRecord(key) && peerAgents.relay.input(socket, { sessionId: binary.session_id, runtimeEpoch: binary.runtime_epoch, position: binary.position, leaseGen: binary.lease_gen, payload: binary.payload })) return;
    const id = keyId(key);
    const last = lastClientSeq(socket, id);
    if (binary.position <= last) {
      inputAck(socket, key, last); // Duplicate after a reconnect: discard and acknowledge.
      return;
    }
    if (!findRecord(key)) {
      inputAck(socket, key, last, "E_SESSION_UNKNOWN");
      return;
    }
    if (!host || hostLink !== "attached") {
      inputAck(socket, key, last, "E_HOST_LOST");
      return;
    }
    const fenced = leases.check(key, socket, binary.lease_gen);
    if (fenced) {
      inputAck(socket, key, last, fenced);
      return;
    }
    const stream = inputStream(id);
    if (bytesOf(stream.held) + binary.payload.length > HELD_INPUT_WINDOWS * inputWindow()) {
      inputAck(socket, key, last, "E_INPUT_WINDOW"); // M1 section 8: bounded, and refused, never dropped.
      return;
    }
    stream.held.push({ socket, clientSeq: binary.position, leaseGen: binary.lease_gen, payload: Buffer.from(binary.payload) });
    pumpInput(id, key, stream);
    idleExit?.touch(key); // KAI-156: someone typed, so the session is not idle
    roleNotices?.touch(key); // KAI-236: never type over the user
    typedInput.note(id, binary.payload); // KAI-240: a draft kairosd must not submit
  }

  function inputStream(id: string): InputStream {
    let stream = inputs.get(id);
    if (!stream) {
      stream = { hostSeq: summaryNumber(id, "last_input_seq"), sent: [], held: [], refusalsDue: 0, refusalTimer: null, rebasing: false, afterRefusals: "pump", retry: null, backoffMs: INPUT_RETRY_MIN_MS, progressAt: Date.now() };
      inputs.set(id, stream);
    }
    return stream;
  }

  const bytesOf = (frames: HeldInput[]) => frames.reduce((sum, f) => sum + f.payload.length, 0);

  function inputWindow(): number {
    const window = (host?.welcome["limits"] as Record<string, unknown> | undefined)?.["input_window"];
    return typeof window === "number" && window > 0 ? window : DEFAULT_INPUT_WINDOW;
  }

  /**
   * M2 section 7.4: "A 1 MiB paste is 16 or more frames, paced by
   * input_window. The coordinator owns the pacing." Unacknowledged bytes stay
   * within the window; the host's own E_INPUT_WINDOW (bytes it still holds)
   * is retried with backoff.
   */
  function pumpInput(id: string, key: LeaseKey, stream: InputStream) {
    if (!host || hostLink !== "attached" || stream.refusalsDue > 0 || stream.retry || stream.rebasing) {
      return;
    }
    const window = inputWindow();
    let inFlight = bytesOf(stream.sent);
    while (stream.held.length > 0) {
      const next = stream.held[0] as HeldInput;
      if (stream.sent.length > 0 && inFlight + next.payload.length > window) {
        return;
      }
      stream.held.shift();
      // The lease may have moved while the frame waited (M1 section 8 rule 4).
      const fenced = leases.check(key, next.socket, next.leaseGen);
      if (fenced) {
        inputAck(next.socket, key, lastClientSeq(next.socket, id), fenced);
        continue;
      }
      stream.hostSeq += 1;
      stream.sent.push({ ...next, hostSeq: stream.hostSeq });
      inFlight += next.payload.length;
      host.sendBinary(encodeBinary({ bin_type: BIN.input, session_id: key.session_id, runtime_epoch: key.runtime_epoch, position: stream.hostSeq, lease_gen: next.leaseGen, payload: next.payload }));
    }
  }

  function retryInput(id: string, key: LeaseKey, stream: InputStream) {
    stream.retry = setTimeout(() => {
      stream.retry = null;
      if (!host || hostLink !== "attached" || inputs.get(id) !== stream) {
        return; // The link path refuses or re-bases this input.
      }
      if (Date.now() - stream.progressAt >= INPUT_STALL_MS) {
        refuseHeld(id, key, stream, "E_INPUT_WINDOW");
        stream.backoffMs = INPUT_RETRY_MIN_MS;
        stream.progressAt = Date.now();
        return;
      }
      pumpInput(id, key, stream);
    }, stream.backoffMs);
    stream.backoffMs = Math.min(stream.backoffMs * 2, INPUT_RETRY_MAX_MS);
  }

  /** Refuses held and unsent input with one ack per client, then forgets it. */
  function refuseHeld(id: string, key: LeaseKey, stream: InputStream, code: string) {
    const sockets = new Set([...stream.sent, ...stream.held].map((f) => f.socket));
    for (const socket of sockets) inputAck(socket, key, lastClientSeq(socket, id), code);
    stream.sent = [];
    stream.held = [];
  }

  /** Every session's input refused, for a link that dropped or ended (never silent: M4 section 6.4). */
  function refuseAllInput(code: string) {
    for (const [id, stream] of inputs) {
      if (stream.retry) clearTimeout(stream.retry);
      if (stream.refusalTimer) clearTimeout(stream.refusalTimer);
      refuseHeld(id, keyFromId(id), stream, code);
    }
    inputs.clear();
  }

  const keyFromId = (id: string): LeaseKey => {
    const [session_id, runtime_epoch] = id.split("\u0000");
    return { session_id: session_id as string, runtime_epoch: Number(runtime_epoch) };
  };

  function summaryNumber(id: string, field: string): number {
    const value = summaries.get(id)?.[field];
    return typeof value === "number" ? value : 0;
  }

  function onInputAck(key: LeaseKey, body: Record<string, unknown>) {
    const id = keyId(key);
    const stream = inputs.get(id);
    if (!stream) {
      return;
    }
    const through = typeof body["through_input_seq"] === "number" ? body["through_input_seq"] : 0;
    const error = typeof body["error"] === "string" ? body["error"] : null;
    if (error && stream.refusalsDue > 0) {
      // A frame sent before the first refusal, refused in turn. Already handled.
      stream.refusalsDue -= 1;
      if (stream.refusalsDue === 0) refusalsSettled(id, key, stream);
      return;
    }
    const accepted = stream.sent.filter((p) => p.hostSeq <= through);
    stream.sent = stream.sent.filter((p) => p.hostSeq > through);
    const bySocket = new Map<InputHolder, number>();
    for (const p of accepted) bySocket.set(p.socket, Math.max(bySocket.get(p.socket) ?? 0, p.clientSeq));
    for (const [socket, seq] of bySocket) {
      setClientSeq(socket, id, seq);
      inputAck(socket, key, seq);
    }
    if (accepted.length > 0) {
      stream.progressAt = Date.now();
      stream.backoffMs = INPUT_RETRY_MIN_MS;
    }
    if (!error) {
      pumpInput(id, key, stream);
      return;
    }
    // The frame after `through` was refused, and the host refuses each later
    // frame already sent (gap), reporting each once (M2 section 7.4).
    const refused = stream.sent;
    stream.sent = [];
    stream.hostSeq = through;
    stream.refusalsDue = Math.max(0, refused.length - 1);
    const first = refused[0];
    if (!first) {
      return;
    }
    if (error === "E_INPUT_WINDOW") {
      // Retryable: the host still holds a window of bytes. Hold these again, in order.
      stream.held.unshift(...refused.map(({ hostSeq: _seq, ...frame }) => frame));
      stream.afterRefusals = "retry";
    } else {
      // The refusal is the first frame's. Its client's later frames share it, as before;
      // another client's frames only gapped, so they go again.
      inputAck(first.socket, key, lastClientSeq(first.socket, id), error);
      stream.held.unshift(...refused.filter((f) => f.socket !== first.socket).map(({ hostSeq: _seq, ...frame }) => frame));
      stream.afterRefusals = "pump";
    }
    if (stream.refusalsDue === 0) {
      refusalsSettled(id, key, stream);
    } else {
      stream.refusalTimer = setTimeout(() => void refusalsOverdue(id, key, stream), INPUT_STALL_MS);
    }
  }

  function refusalsSettled(id: string, key: LeaseKey, stream: InputStream) {
    if (stream.refusalTimer) clearTimeout(stream.refusalTimer);
    stream.refusalTimer = null;
    if (stream.afterRefusals === "retry") retryInput(id, key, stream);
    else pumpInput(id, key, stream);
  }

  /**
   * The host owed more refusals than it sent. M2 section 7.4 reports each
   * one, so this is a host fault: re-base on the host's own last_input_seq,
   * refuse what kairosd holds, and let input flow again.
   */
  async function refusalsOverdue(id: string, key: LeaseKey, stream: InputStream) {
    stream.refusalTimer = null;
    if (stream.refusalsDue === 0 || inputs.get(id) !== stream || !host || hostLink !== "attached") {
      return;
    }
    trace("input.refusals_overdue", { ...key, missing: stream.refusalsDue });
    stream.refusalsDue = 0;
    stream.rebasing = true;
    refuseHeld(id, key, stream, "E_INPUT_WINDOW");
    try {
      const listed = await host.request("session.list", {});
      const report = listed.ok ? ((listed.body["sessions"] as Record<string, unknown>[]) ?? []).find((r) => r["session_id"] === key.session_id && r["runtime_epoch"] === key.runtime_epoch) : undefined;
      if (typeof report?.["last_input_seq"] === "number") stream.hostSeq = report["last_input_seq"];
    } finally {
      stream.rebasing = false;
    }
    if (inputs.get(id) !== stream) return; // A link change refused and cleared this stream meanwhile.
    stream.progressAt = Date.now();
    pumpInput(id, key, stream);
  }

  // ---- Host link (M1 section 6) ----

  /**
   * Hello, list, reconcile, then publish the link. `adopt` is restart adoption
   * (M1 section 7, row 1 raises lease_gen): at kairosd start or a host start.
   * `reconnect` is the same host after a dropped link: client leases survive
   * (M4 section 6.4 rules 3 and 5), and input_seq re-bases on the host's
   * `last_input_seq` (M2 section 10). Review S2 and S3.
   */
  async function attachHost(mode: "adopt" | "reconnect"): Promise<HostConnection> {
    let sourceHost: HostConnection | null = null;
    const connection = await connectHost(hostPath, { token: ptyToken, controllerEpoch: epoch, version: options.version }, {
      onEvent: onHostEvent,
      onBinary: (binary) => { if (sourceHost !== null) onHostBinary(binary, sourceHost); },
    });
    sourceHost = connection;
    try {
      const instance = String(connection.welcome["host_instance_id"]);
      if (mode === "reconnect" && instance !== hostInstanceId) {
        throw new Error(`a different host answered (${instance}, expected ${hostInstanceId})`);
      }
      const listed = hostOk(await connection.request("session.list", {}));
      const reports = (listed["sessions"] as HostSummary[]) ?? [];
      for (const r of reports) summaries.set(keyId(r), r as unknown as Record<string, unknown>);
      const { changed, adoptedRunning } = reconcileWithHost(sessions, reports);
      if (mode === "adopt") {
        for (const report of adoptedRunning) {
          const gen = leases.fence(report, report.lease_gen); // Row 1: raise lease_gen.
          const res = await connection.request("lease.set", { session_id: report.session_id, runtime_epoch: report.runtime_epoch, lease_gen: gen });
          trace("adopt.lease_raised", { session_id: report.session_id, runtime_epoch: report.runtime_epoch, lease_gen: gen, ok: res.ok });
        }
      } else {
        for (const report of adoptedRunning) {
          const gen = leases.generation(report);
          if (gen !== null && gen !== report.lease_gen) {
            await connection.request("lease.set", { session_id: report.session_id, runtime_epoch: report.runtime_epoch, lease_gen: gen });
          }
        }
        // Frames in flight when the link dropped: the host's last_input_seq says which it accepted.
        // Those are acknowledged, so a client never resends bytes the agent already got; later ones
        // are refused explicitly (review NS2). Then input_seq re-bases from session.list.
        for (const [id, stream] of inputs) {
          stream.refusalsDue = 0; // The old link's refusals never arrive now.
          if (stream.refusalTimer) clearTimeout(stream.refusalTimer);
          stream.refusalTimer = null;
          onInputAck(keyFromId(id), { through_input_seq: summaryNumber(id, "last_input_seq") });
        }
        refuseAllInput("E_HOST_LOST");
      }
      if (changed > 0) save();
      if (options.testAdoptDelayMs) {
        trace("test.adopt_delay", { mode, ms: options.testAdoptDelayMs });
        await sleep(options.testAdoptDelayMs);
      }
      if (connection.isClosed()) {
        throw new Error("the host link closed during adoption");
      }
      hostInstanceId = instance;
      host = connection;
      hostLink = "attached";
      void connection.closed.then(() => onHostClosed(connection));
      if (mode === "reconnect" && launch !== null) {
        // Only an attached host; pending termination never starts a host or resumes an agent.
        void launch.terminator.recover().catch(() => trace("attention.terminate_reconcile_failed", { mode }));
      }
      trace("host.attached", { mode, host_instance_id: instance, impl: (connection.welcome["host"] as { impl?: string })?.impl, sessions: reports.length, adopted_running: adoptedRunning.length, changed });
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  let reconnecting: Promise<HostConnection | null> | null = null;

  function onHostClosed(connection: HostConnection) {
    snapshots.abortHost(connection);
    if (host !== connection || state === "stopping") {
      return;
    }
    host = null;
    rewinding.clear(); // The link is gone; its in-flight subscribes reject, and a fresh link has no stale frames.
    hostLink = "reconnecting";
    trace("host.link", { state: "reconnecting" });
    reconnecting = (async () => {
      const deadline = Date.now() + RECONNECT_FOR_MS;
      while (Date.now() < deadline && (state as DaemonState) !== "stopping") {
        await sleep(RECONNECT_EVERY_MS);
        try {
          const again = await attachHost("reconnect");
          // Same host, same ring: resume each attached stream where its slowest view stopped.
          for (const [id, views] of attachments) {
            if (views.size === 0) continue;
            const [session_id, runtime_epoch] = id.split("\u0000");
            const key = { session_id: session_id as string, runtime_epoch: Number(runtime_epoch) };
            const from = Math.min(...[...views.values()].map((v) => v.lastSeq)) + 1;
            const res = await again.request("stream.subscribe", { ...key, mode: "lossy", from_seq: from, priority: "focused" });
            if (!res.ok) {
              const details = res.error.details ?? {};
              for (const socket of views.keys()) sendTo(socket, { type: "terminal.resync", body: { ...key, lost_from_seq: from, lost_through_seq: Number(details["oldest_seq"] ?? from) - 1, head_seq: details["head_seq"] ?? null } });
              attachments.delete(id);
            }
          }
          trace("host.link", { state: "attached", after: "reconnect" });
          void context?.reconnect();
          return again;
        } catch {
          // Keep retrying until the deadline.
        }
      }
      hostLink = "lost";
      trace("host.link", { state: "lost" });
      const lostAt = Date.now();
      const changed = reconcileWithoutHost(sessions);
      if (changed > 0) save();
      if (changed > 0) restartEngine?.hostLost(lostAt); // KAI-159 D1: a host loss resumes like a restart
      for (const record of sessions.sessions) publishState(record);
      attachments.clear();
      refuseAllInput("E_HOST_LOST");
      summaries.clear();
      hostInstanceId = null;
      hostLink = "absent";
      return null;
    })().finally(() => {
      reconnecting = null;
    });
  }

  /** A host that answered but refused hello: its sessions are not touched (review S1). */
  function refusedByHost(error: unknown): Err | null {
    const hostError = (error as { hostError?: { code: string; message: string } }).hostError;
    if (!hostError) return null;
    return err("E_HOST_LOST", `a PTY host is running but refused kairosd's hello (${hostError.code}: ${hostError.message}); its sessions were left unchanged`, hostError.code !== "E_AUTH", { host_error: hostError.code });
  }

  /** M1 section 6.1 transition 1: a host starts only when a session needs one. */
  function ensureHost(): Promise<HostConnection> {
    if (host && hostLink === "attached") {
      return Promise.resolve(host);
    }
    if (hostStarting) {
      return hostStarting;
    }
    hostStarting = (async () => {
      try {
        if (reconnecting) {
          const again = await reconnecting; // Never open a second controller link mid-reconnect (review S2).
          if (again) return again;
        }
        let spawned: ReturnType<typeof spawnDevHost> | null = null;
        if ((await probeHost(hostPath)) === "refused") {
          if (hostLabel) {
            hostLink = "starting";
            const started = await kickstartHost(hostLabel);
            trace("host.start", { method: "launchd", label: hostLabel, ok: started.ok });
            if (!started.ok) failWith(err("E_HOST_LOST", started.message, true));
          } else if (hostCommand && !options.hostBin) {
            hostLink = "starting";
            const started = await startHostCommand(hostCommand);
            trace("host.start", { method: "service-command", command: hostCommand, ok: started.ok });
            if (!started.ok) failWith(err("E_HOST_LOST", started.message, true));
          } else if (hostBin) {
            hostLink = "starting";
            spawned = spawnDevHost(hostBin, { endpoint: hostPath, tokenFile: layout.ptyToken, logFile: `${layout.logs}/kairos-pty.log` });
            trace("host.start", { method: "dev-spawn (not launchd; development evidence only)", pid: spawned.pid });
          } else {
            failWith(err("E_HOST_LOST", "no PTY host is reachable, and no host start method is configured (KAIROS_PTY_LAUNCHD_LABEL, KAIROS_PTY_START_COMMAND, or dev: KAIROS_PTY_BIN)", true));
          }
        }
        const deadline = Date.now() + HOST_START_MS;
        for (;;) {
          const spawnError = spawned?.error();
          if (spawnError) {
            failWith(err("E_HOST_LOST", `the PTY host could not be started: ${spawnError.message}`, true));
          }
          try {
            return await attachHost("adopt");
          } catch (error) {
            const refused = refusedByHost(error);
            if (refused) failWith(refused);
            if (error instanceof KspFailure || Date.now() > deadline) {
              throw error;
            }
            await sleep(50);
          }
        }
      } catch (error) {
        if (hostLink === "starting") hostLink = "absent";
        if (error instanceof KspFailure) throw error;
        throw new KspFailure(err("E_HOST_LOST", `no PTY host could be reached or started: ${(error as Error).message}`, true));
      } finally {
        hostStarting = null;
      }
    })();
    return hostStarting;
  }

  // ---- KSP requests that need the host ----

  function requireRecord(body: Record<string, unknown>): { key: LeaseKey; record: SessionRecord } {
    const key = keyOf(body) ?? failWith(err("E_SCHEMA", "session_id and runtime_epoch are required", false));
    const known = sessions.sessions.find((s) => s.session_id === key.session_id);
    if (!known) failWith(err("E_SESSION_UNKNOWN", "no such session", false));
    const record = findRecord(key) ?? failWith(err("E_STALE_EPOCH", "runtime_epoch does not match the record", false));
    return { key, record };
  }

  function requireHost(): HostConnection {
    return host && hostLink === "attached" ? host : failWith(err("E_HOST_LOST", "no PTY host is reachable", true));
  }

  /**
   * M5 section 5.2's replay rule, kept in the spike's receipts: a receipt or
   * an open intent holding this command_id must have the same command type and
   * input_hash. An exact replay returns the stored outcome. A mismatch is
   * E_IDEMPOTENCY_CONFLICT before any work: no receipt, nothing spawned or
   * ended (M4 section 7.3). Returns null when no receipt holds the command_id.
   */
  function replayOrConflict(commandId: string, type: string, hash: string): object | null {
    const conflict = () => failWith(err("E_IDEMPOTENCY_CONFLICT", `command_id ${commandId} was already used for a different request`, false));
    for (const record of sessions.sessions) {
      const intent = record.intent;
      if (intent?.command_id === commandId) {
        const intentType = intent.kind === "create" ? "session.create" : "session.resume";
        if (intentType !== type || (intent.input_hash !== undefined && intent.input_hash !== hash)) conflict();
      }
      const receipt = record.receipts[commandId];
      if (!receipt) continue;
      if (receipt.type !== type || (receipt.input_hash !== undefined && receipt.input_hash !== hash)) conflict();
      return receipt.error ? failWith(receipt.error) : (receipt.result as object);
    }
    return null;
  }

  /**
   * KAI-178: a plain command's place under the agent cap. `moved` says whether another send of the same
   * command started or ended while this one asked for room; then the caller joins that one, never refused.
   * A host that does not answer costs 5 s here and 15 s at the spawn, inside the 30 s the desktop waits.
   */
  async function placeForCommand(commandId: string, body: Record<string, unknown>, moved: () => boolean) {
    try { return await launch?.pipeline.reserve(commandId, body, Math.min(5_000, hostRequestTimeoutMs)); } catch (error) {
      if (!moved()) throw error;
      return undefined;
    }
  }

  async function sessionCreate(body: Record<string, unknown>, clientRole: string) {
    // D1 = A: a provider body takes pipeline P1 (outline 1.7); an argv body stays on the Phase 0 path.
    if (typeof body["provider"] === "string" && !("argv" in body)) {
      if (launch === null || state !== "ready") failWith(err("E_NOT_READY", "kairosd is still recovering", true));
      if (body["task_id"] === undefined && body["placement"] !== undefined) return placedCreate(body, clientRole);
      // KAI-156: the receipt hashes the body the client sent, not the one withEnvironment extends.
      return launch!.pipeline.create(await withEnvironment(body), clientRole, requestHash(body));
    }
    const commandId = body["command_id"];
    const argv = body["argv"];
    const cwd = body["cwd"];
    const env = body["env"];
    const cols = body["cols"];
    const rows = body["rows"];
    if (
      typeof commandId !== "string" ||
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !argv.every((a) => typeof a === "string") ||
      typeof cwd !== "string" ||
      typeof env !== "object" ||
      env === null ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      typeof body["task_id"] !== "string" ||
      typeof body["agent_id"] !== "string"
    ) {
      failWith(err("E_SCHEMA", "session.create body does not match its schema", false));
    }
    const hash = inputHash(body);
    const fromReceipt = () => replayOrConflict(commandId as string, "session.create", hash);
    const done = fromReceipt();
    if (done) return done;
    const connection = await ensureHost();
    const fullEnv: Record<string, string> = { ...(env as Record<string, string>), PWD: cwd as string };
    fullEnv["TERM"] ??= "xterm-256color";
    const opened = () => sessions.sessions.find((r) => r.intent?.kind === "create" && r.intent.command_id === commandId);
    // KAI-178: a plain command takes a slot under the same cap. An open intent already has its session.
    const place = opened() === undefined ? await placeForCommand(commandId as string, body, () => fromReceipt() !== null || opened() !== undefined) : undefined;
    try {
      const since = fromReceipt(); // Another send of this command may have ended while this one asked for room.
      if (since) return since;
      // Review B2: an intent left open by a lost answer is finished by its own key, never by a new session.
      let record = opened();
      let fresh = false;
      if (record) {
        const listed = await connection.request("session.list", {});
        const reported = listed.ok ? (listed.body["sessions"] as HostSummary[]).find((h) => h.session_id === record!.session_id && h.runtime_epoch === record!.runtime_epoch) : undefined;
        if (reported && finishIntentFromHost(record, reported.state)) {
          save();
          publishState(record);
          return fromReceipt() as object;
        }
        // Not on the host, or still spawning: re-send below, which waits for the outcome.
      } else {
        fresh = true;
        record = {
          session_id: randomUUID(),
          runtime_epoch: 1,
          state: "starting",
          argv: argv as string[],
          cwd: cwd as string,
          cols: cols as number,
          rows: rows as number,
          env_names: Object.keys(fullEnv).sort(),
          task_id: body["task_id"] as string,
          agent_id: body["agent_id"] as string,
          resume_argv: Array.isArray(body["resume_argv"]) ? (body["resume_argv"] as string[]) : null,
          receipts: {},
          intent: { kind: "create", command_id: commandId as string, runtime_epoch: 1, input_hash: hash },
          remediation: null,
        };
        sessions.sessions.push(record);
        save(); // The intent is durable before the spawn (M1 section 7 rows 13 and 14).
      }
      place?.started(record);
      return await spawnIntent(connection, record, fresh, { argv: argv as string[], cwd: cwd as string, env: fullEnv, cols: cols as number, rows: rows as number }, fromReceipt);
    } finally { place?.release(); }
  }

  /**
   * KAI-088: a provider launch with no task_id runs placement first (M8 section 3.6). Only
   * `placed` with a repository goes on to P1; `project-inbox` and `blocked-conflict` refuse with
   * the placement's remediation and start nothing. The placement's command_id derives from the
   * launch's, so a retry replays the same placement and never makes a second task.
   */
  /**
   * KAI-327: where a new agent of the project works (launch/project-workspace.ts): its own worktree when
   * the project has a repository, else the project's folder, unless the body's `provider_options.worktree`
   * or `.folder` says otherwise. Several repositories and no choice refuse before anything is written.
   */
  async function environmentFor(target: { project_id?: string; task_id?: string }, body: Record<string, unknown>, repositoryId?: string | null) {
    const { SEVERAL_REPOSITORIES, environmentChoice, environmentProblem, isDir, launchEnvironment } = await import("./launch/project-workspace.js");
    const refuse = (field: string, message: string, more: Record<string, unknown> = {}) => failWith(err("E_INVALID_ARGUMENT", `session.create: ${message}`, false, { field, ...more }));
    const given = body["provider_options"];
    const problem = typeof given === "object" && given !== null ? environmentProblem(given as Record<string, unknown>) : null;
    if (problem !== null) refuse(`provider_options.${problem.field}`, `provider_options.${problem.message}`);
    const choice = environmentChoice(body);
    if (choice.folder !== undefined) {
      if (choice.repository_id !== undefined) refuse("provider_options.folder", "name a repository or a folder, not both");
      try { choice.folder = await realpath(choice.folder); } catch { refuse("provider_options.folder", "folder does not exist"); }
      if (!isDir(choice.folder!)) refuse("provider_options.folder", "folder is not a directory");
    }
    if (body["base"] != null && (choice.folder !== undefined || choice.worktree === false)) refuse("base", "base needs a worktree");
    if (choice.repository_id === undefined && repositoryId != null && choice.folder === undefined) choice.repository_id = repositoryId;
    const setup = await setupReady;
    const environment = await launchEnvironment({
      query: (name, params) => storage!.query(name, params),
      addRepository: async (repoBody) => (await setup.mutate("project.add_repository", repoBody, "desktop")) as { repository_id: string },
      support: layout.support,
      gitPath: options.gitPath ?? locateGit(),
      env: process.env,
    }, target, choice);
    return environment.kind === "several" ? refuse("repository_id", SEVERAL_REPOSITORIES, { reason_code: "several_repositories" }) : environment;
  }

  /** The body the launch pipeline takes: `repository_id` for a worktree, or `folder` (kairosd's own field, never the client's). */
  function inEnvironment(body: Record<string, unknown>, environment: Awaited<ReturnType<typeof environmentFor>> | null): Record<string, unknown> {
    const { folder: _sent, ...rest } = body;
    if (environment === null || environment.kind === "no-project") return rest; // The launch's own checks name a missing task or project.
    if (environment.kind === "worktree") return { ...rest, repository_id: environment.repository_id };
    const { repository_id: _none, ...folderOnly } = rest;
    return { ...folderOnly, folder: environment.folder };
  }

  /**
   * KAI-156: the contract role the agent's current runtime launched with, by the launch's own rule
   * (development/tools/launch.ts launchRole): the user's appointment (KAI-236), else the launch's
   * explicit role, else the task placement
   * model's recorded answer, else the first prompt's, else engineering. A resumed runtime keeps the
   * explicit role but not the first prompt. Null before kairosd has storage.
   */
  async function agentLaunchRole(agentId: string, runtime: { session_id: string } | null): Promise<{ role: string; source: string } | null> {
    if (storage === null) return null;
    let options: Record<string, unknown> = {};
    if (runtime !== null) {
      const found = await storage.query<{ source: { provider_options: Record<string, unknown> } | null } | null>("launch.resume_source", { session_id: runtime.session_id });
      options = found?.source?.provider_options ?? {};
    }
    const prompt = launchPromptText("copilot", options["start_args"]) ?? launchPromptText("gemini", options["start_args"]) ?? launchPromptText("antigravity", options["start_args"]) ?? launchPromptText("generic", options["start_args"]);
    const { launchRole } = await import("./development/tools/launch.js");
    return launchRole({ agent_id: agentId, role: typeof options["role"] === "string" ? options["role"] : null, prompt }, (id) => coreAgents?.agentRole(id) ?? null, await roleContext(agentId));
  }

  /** KAI-240: why messages do not reach this agent's live session, or null when they do. */
  async function agentHooksOff(agentId: string): Promise<HooksOff | null> {
    return storage === null ? null : hooksOff(await storage.query<HooksFacts | null>("launch.hooks_facts", { agent_id: agentId }));
  }

  /** KAI-236: the agent row's recorded role and its task's other orchestrators. */
  async function roleContext(agentId: string): Promise<import("./development/tools/launch.js").RoleContext> {
    return storage!.query("agent.role_context", { agent_id: agentId });
  }

  /**
   * KAI-236: agents launched before migration 0030 have no recorded role. Each gets the one its
   * launch ran with, once, so an orchestrator that is already running shows as one. Says nothing to it.
   */
  async function recordEarlierRoles(store: NonNullable<typeof storage>): Promise<void> {
    for (const { agent_id, session_id } of await store.query<{ agent_id: string; session_id: string }[]>("agent.roles_unrecorded")) {
      const found = await agentLaunchRole(agent_id, { session_id });
      if (found !== null) await store.apply("agent.launch_role", { agent_id, role: found.role, source: found.source, told: true, read_at: 0 });
    }
    eventHub?.notify();
  }

  /** A new agent on a task gets its environment; an existing agent keeps its own (M9 section 3.3). */
  async function withEnvironment(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof body["task_id"] !== "string" || body["agent_id"] != null || storage === null) return inEnvironment(body, null);
    return inEnvironment(body, await environmentFor({ task_id: body["task_id"] }, body));
  }

  async function placedCreate(body: Record<string, unknown>, clientRole: string): Promise<object> {
    const { placementBody, placementCommandId } = await import("./placement/index.js");
    const commandId = body["command_id"];
    const given = body["placement"];
    if (typeof commandId !== "string" || typeof given !== "object" || given === null || Array.isArray(given)) {
      failWith(err("E_SCHEMA", "session.create: placement must be an object with cwd and prompt", false, { field: "placement" }));
    }
    let input = given as Record<string, unknown>;
    // KAI-099, KAI-327: a project-named placement runs from the checkout or the folder its agent will work in.
    let environment: Awaited<ReturnType<typeof environmentFor>> | null = null;
    if (typeof input["project_id"] === "string" && (input["cwd"] === undefined || input["cwd"] === null) && storage !== null) {
      environment = await environmentFor({ project_id: input["project_id"] }, body);
      if (environment.kind === "worktree" && environment.primary_path !== "") input = { ...input, cwd: environment.primary_path };
      if (environment.kind === "folder") input = { ...input, cwd: environment.folder };
    }
    // KAI-166: a full host refuses before placement creates the task, so nothing is left behind. The
    // place is held through the launch, so New Tasks sent together cannot each create a task for one slot.
    const place = await launch!.pipeline.reserve(commandId as string, body);
    try {
      const request = { ...placementBody({ ...input, command_id: placementCommandId(commandId as string), create: true }), ...(environment?.kind === "folder" ? { folder: true } : {}) };
      const { record } = await (await placementReady).resolve(request, clientRole);
      const refused = (code: string) => failWith(err(code, `placement is ${record.status} (${record.reason}): ${record.message}${record.remediation === null ? "" : ` ${record.remediation}`} Nothing was started.`, false, {
        placement_status: record.status, reason: record.reason, remediation: record.remediation, record_path: record.record_path, project_id: record.project_id, task_id: record.task_id,
      }));
      if (record.status === "blocked-conflict") refused("E_WORKSPACE_CONFLICT");
      if (record.status !== "placed" || (record.repository_id === null && environment?.kind !== "folder") || record.task_id === null) refused("E_WORKSPACE_UNAVAILABLE");
      const { placement: _placement, ...rest } = body;
      const agentId = body["agent_id"] ?? record.agent_id ?? null;
      const named = { ...rest, task_id: record.task_id, agent_id: agentId };
      // A found agent relaunches in its own workspace. A placement by directory settled its repository just now.
      const placed = agentId !== null ? inEnvironment({ ...named, ...(environment?.kind === "folder" ? {} : { repository_id: body["repository_id"] ?? record.repository_id }) }, null)
        : inEnvironment(named, environment ?? await environmentFor({ task_id: record.task_id! }, body, record.repository_id));
      // KAI-156: the receipt hashes the body the client sent (with placement), not the placed one.
      const result = await launch!.pipeline.create(placed, clientRole, requestHash(body));
      return { ...result, placement: record };
    } finally { place.release(); }
  }

  /**
   * Sends pty.spawn for a record whose intent is open and records the outcome
   * (M1 section 7 rows 13 to 16). Shared by session.create and session.resume.
   */
  async function spawnIntent(
    connection: HostConnection,
    record: SessionRecord,
    fresh: boolean,
    spawn: { argv: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number },
    fromReceipt: () => unknown,
  ): Promise<object> {
    const { argv, cwd, env: fullEnv, cols, rows } = spawn;
    const key = { session_id: record.session_id, runtime_epoch: record.runtime_epoch };
    const id = keyId(key);
    // pty.spawn is idempotent by key (M2 section 7.3), so re-sending it for an open intent cannot start a second agent.
    spawnsPending.add(id);
    let res: HostResponse;
    try {
      res = await connection.request("pty.spawn", { ...key, cols, rows, argv, cwd, env: fullEnv, lease_gen: 1, model: terminalModelSpec() }, hostRequestTimeoutMs);
    } finally {
      spawnsPending.delete(id);
    }
    if (record.intent === null) {
      return fromReceipt() as object; // Closed elsewhere while we waited (a restart-time reconcile cannot run here, but stay safe).
    }
    if (!res.ok && isTransportLoss(res.error)) {
      // The spawn may have landed. Keep the intent open; a retry with this command_id finishes it.
      record.state = "starting";
      save();
      failWith(err("E_HOST_LOST", `the host did not answer pty.spawn (${res.error.message}); the ${record.intent?.kind ?? "create"} stays open, so a retry with the same command_id cannot start a second agent`, true));
    }
    if (!res.ok && res.error.code === "E_SPAWN_FAILED") {
      // An outcome: the session failed, so it is receipted and a retry replays it (M4 section 6.3).
      completeIntent(record, { ok: false, error: res.error, remediation: "The PTY host could not start this command. Nothing was retried; check argv and cwd, then create it again." });
      save();
      publishState(record);
      return fromReceipt() as object;
    }
    if (!res.ok) {
      // A refusal (M4 section 6.3: E_INVALID_ARGUMENT, E_LIMIT_SESSIONS, E_TOO_MANY_REQUESTS, ...): no receipt (review NS1).
      if (fresh) {
        // The host created nothing for this new key, so the record goes too, and a retry starts clean.
        sessions.sessions.splice(sessions.sessions.indexOf(record), 1);
      }
      // A re-sent open intent stays open: an earlier attempt may still own that key.
      save();
      failWith(res.error);
    }
    if (!finishIntentFromHost(record, (res as { body: Record<string, unknown> }).body["state"])) {
      completeIntent(record, { ok: true, hostState: "spawning" });
    }
    save();
    publishState(record);
    return fromReceipt() as object;
  }

  /**
   * M1 section 7, explicit resume (KAI-010 SC14): spawns the record's
   * spike-only resume_argv under the same session_id at runtime_epoch + 1,
   * with the same task_id and agent_id, only when the earlier runtime is not
   * live. It never replays the original command. Idempotent by command_id.
   * Records keep env names, never values, so the resumed runtime gets PATH,
   * TERM, and PWD only; Phase 1 (outline 1.6) resumes through the provider.
   */
  async function sessionResume(body: Record<string, unknown>, clientRole: string) {
    const commandId = body["command_id"];
    const sessionId = body["session_id"];
    if (typeof commandId !== "string" || typeof sessionId !== "string") {
      failWith(err("E_SCHEMA", "session.resume body does not match its schema", false));
    }
    if (launch !== null && await launch.owns(sessionId as string)) {
      if (state !== "ready") failWith(err("E_NOT_READY", "kairosd is still recovering", true));
      const { pipeline } = launch;
      // KAI-220: Play. An agent paused mid-turn is told so once it is back at its prompt.
      return restartEngine === null ? pipeline.resume(body, clientRole) : restartEngine.played(sessionId as string, () => pipeline.resume(body, clientRole));
    }
    // M5 section 5.2: the body is { command_id, session_id }, so the hash pins the session.
    const hash = inputHash(body);
    const fromReceipt = () => replayOrConflict(commandId as string, "session.resume", hash);
    const done = fromReceipt();
    if (done) return done;
    const notAvailable = (why: string) => failWith(err("E_RESUME_NOT_AVAILABLE", why, false));
    const opened = () => sessions.sessions.find((r) => r.intent?.kind === "resume" && r.intent.command_id === commandId);
    /** The session's latest runtime, which a new one may follow only once it has ended. */
    const ended = () => {
      const latest = sessions.sessions.filter((r) => r.session_id === sessionId).sort((a, b) => a.runtime_epoch - b.runtime_epoch).at(-1) ?? notAvailable("no such session to resume");
      if (!latest.resume_argv || latest.resume_argv.length === 0) notAvailable("this session recorded no resume_argv");
      if (["starting", "running", "terminating"].includes(latest.state) || latest.intent) {
        notAvailable(`runtime ${latest.runtime_epoch} is still ${latest.intent ? "starting" : latest.state}; resume only follows a runtime that ended`);
      }
      return latest;
    };
    if (opened() === undefined) ended();
    const connection = await ensureHost();
    // KAI-178: the same cap as a create.
    const place = opened() === undefined ? await placeForCommand(commandId as string, body, () => fromReceipt() !== null || opened() !== undefined) : undefined;
    try {
      let record = opened();
      let fresh = false;
      // M4 section 6.3: an orphaned runtime the host still runs is live, so resuming past it would start a duplicate.
      const listed = record ? undefined : hostOk(await connection.request("session.list", {}));
      if (listed) {
        // Another send of this command, or another resume of the session, may have started or ended during the waits above.
        const since = fromReceipt();
        if (since) return since;
        record = opened();
      }
      if (!record) {
        const latest = ended();
        const live = ((listed?.["sessions"] as HostSummary[] | undefined) ?? []).find((h) => h.session_id === sessionId && ["running", "terminating", "exiting"].includes(String(h.state)));
        if (live) notAvailable(`the host still runs runtime ${live.runtime_epoch} of this session`);
        fresh = true;
        record = {
          session_id: latest.session_id,
          runtime_epoch: latest.runtime_epoch + 1,
          state: "starting",
          argv: latest.resume_argv as string[],
          cwd: latest.cwd,
          cols: latest.cols,
          rows: latest.rows,
          env_names: ["PATH", "PWD", "TERM"],
          task_id: latest.task_id,
          agent_id: latest.agent_id,
          resume_argv: latest.resume_argv,
          receipts: {},
          intent: { kind: "resume", command_id: commandId as string, runtime_epoch: latest.runtime_epoch + 1, input_hash: hash },
          remediation: null,
        };
        sessions.sessions.push(record);
        save(); // Durable before the spawn, as for a create (M1 section 7 rows 13 and 14).
        trace("session.resume", { session_id: record.session_id, from_epoch: latest.runtime_epoch, runtime_epoch: record.runtime_epoch });
      }
      const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TERM: "xterm-256color", PWD: record.cwd };
      place?.started(record);
      return await spawnIntent(connection, record, fresh, { argv: record.argv, cwd: record.cwd, env, cols: record.cols, rows: record.rows }, fromReceipt);
    } finally { place?.release(); }
  }

  async function captureSnapshot(socket: Socket, key: LeaseKey, maxBytes?: number, onMetadata?: (metadata: Record<string, unknown>) => void) {
    try {
      return await snapshots.capture(key, maxBytes, socket, onMetadata);
    } catch (error) {
      if (error instanceof SnapshotFailure) failWith(error.error);
      throw error;
    }
  }

  async function sessionAttach(socket: Socket, body: Record<string, unknown>) {
    // The socket opens before the sessions are loaded. "No such session" here would be wrong, and a view takes it as final (KAI-240).
    if (state === "recovering") failWith(err("E_NOT_READY", "kairosd is still recovering", true));
    const { key } = requireRecord(body);
    const id = keyId(key);
    const previous = attaching.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    attaching.set(id, current);
    await previous;
    try {
      if (socket.destroyed) failWith(err("E_HOST_LOST", "the client closed before attachment", true));
      return await attachView(socket, key, body);
    } finally {
      release();
      if (attaching.get(id) === current) attaching.delete(id);
    }
  }

  function releaseSnapshotTail(key: LeaseKey, socket: Socket, view: Attachment, frames: readonly Buffer[], floor: number) {
    // KSP sends its response in a microtask before this check-phase callback.
    setImmediate(() => {
      if (socket.destroyed || attachments.get(keyId(key))?.get(socket) !== view) return;
      for (const frame of frames) {
        if (!ksp.of(socket)?.sendBinary(frame)) { dropView(keyId(key), socket, "snapshot delivery closed"); return; }
      }
      const held = view.pending ?? [];
      view.pending = null;
      view.pendingBytes = 0;
      for (const message of held) {
        const seq = "frame" in message ? message.seq : (message.event.body as Record<string, unknown>)["seq"];
        if (typeof seq === "number" && seq <= floor) continue;
        deliverView(key, socket, view, message);
      }
    });
  }

  async function attachView(socket: Socket, key: LeaseKey, body: Record<string, unknown>) {
    const connection = requireHost();
    const afterSeq = body["after_seq"];
    if (afterSeq !== null && !Number.isInteger(afterSeq)) failWith(err("E_SCHEMA", "after_seq is a number or null", false));
    const id = keyId(key);
    // Only an explicitly disabled development host has tail-only compatibility.
    const modelDisabled = connection.welcome["model_state"] === "disabled";
    const views = attachments.get(id) ?? new Map<Socket, Attachment>();
    const wanted = afterSeq === null ? 0 : afterSeq as number;
    const view: Attachment = { lastSeq: wanted, unacked: [], unackedBytes: 0, pending: [], pendingBytes: 0, snapshotFloor: 0 };
    views.set(socket, view);
    attachments.set(id, views);
    const subscribe = () => {
      const from = Math.min(view.lastSeq, ...[...views.values()].map((v) => v.lastSeq));
      // A subscribe at or behind what the host already pumped rewinds the shared
      // subscription (KAI-062). Frames its previous position had in flight arrive
      // before the response and are stale; onHostBinary discards this session's
      // stream until the response, and the replay after it covers every view in
      // order. The host queues the response before any frame from the new
      // subscription (pumps run after the request batch), so the response is the
      // boundary.
      const head = streamHead.get(id) ?? 0;
      const rewinds = from === 0 ? head > 0 : from + 1 <= head;
      if (!rewinds) {
        return connection.request("stream.subscribe", { ...key, mode: "lossy", from_seq: from === 0 ? "oldest" : from + 1, priority: "focused" });
      }
      rewinding.set(id, (rewinding.get(id) ?? 0) + 1);
      trace("ksp.stream.rewind", { ...key, from_seq: from === 0 ? "oldest" : from + 1, head });
      // The flag lifts synchronously as the answer is read: replay frames that
      // share the answer's chunk arrive after it, never before (KAI-062). When
      // the rewind fails there is no replay, so what the window discarded is an
      // explicit loss for every other view: they resync and attach again.
      return connection
        .request(
          "stream.subscribe",
          { ...key, mode: "lossy", from_seq: from === 0 ? "oldest" : from + 1, priority: "focused" },
          undefined,
          () => {
            rewinding.set(id, Math.max(0, (rewinding.get(id) ?? 1) - 1));
          },
        )
        .then((res) => {
          if (!res.ok) {
            trace("ksp.stream.rewind_failed", { ...key, code: res.error.code });
            for (const [otherSocket, other] of attachments.get(id) ?? []) {
              if (other === view) continue;
              sendTo(otherSocket, { type: "terminal.resync", body: { ...key, lost_from_seq: other.lastSeq + 1, lost_through_seq: streamHead.get(id) ?? other.lastSeq, head_seq: streamHead.get(id) ?? null } });
              dropView(id, otherSocket, "attach_rewind_failed");
            }
          }
          return res;
        });
    };
    let captured: Awaited<ReturnType<typeof captureSnapshot>> | null = null;
    try {
      let res: HostResponse | null = null;
      if (afterSeq !== null || modelDisabled) res = await subscribe();
      if (!modelDisabled && (res === null || (!res.ok && res.error.code === "E_SEQ_EXPIRED"))) {
        // The model contract allows three bounded capture/subscribe attempts.
        // Subscribe immediately at metadata, before waiting for payload chunks.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const pending: { response?: Promise<HostResponse> } = {};
          captured = await captureSnapshot(socket, key, undefined, (metadata) => {
            view.lastSeq = Number(metadata["seq"]);
            view.snapshotFloor = view.lastSeq;
            view.pending = [];
            view.pendingBytes = 0;
            view.unacked = [];
            view.unackedBytes = 0;
            pending.response = subscribe();
          });
          const response = await (pending.response ?? failWith(err("E_INTERNAL", "snapshot supplied no metadata", false)));
          res = response;
          if (response.ok || response.error.code !== "E_SEQ_EXPIRED") break;
        }
        if (res !== null && !res.ok && res.error.code === "E_SEQ_EXPIRED") {
          failWith(err("E_SNAPSHOT_UNFAITHFUL", "the ring expired before the snapshot tail attached", true, { reason: "tail_expired" }));
        }
      }
      const sub = hostOk(res ?? failWith(err("E_INTERNAL", "attachment supplied no subscription", false)));
      if (socket.destroyed || attachments.get(id)?.get(socket) !== view) failWith(err("E_HOST_LOST", "attachment ended during snapshot or subscription", true));
      view.lastSeq = Math.max(view.lastSeq, Number(sub["first_seq"]) - 1);
      releaseSnapshotTail(key, socket, view, captured?.frames ?? [], captured === null ? -1 : Number(captured.snapshot["seq"]));
      return {
        mode: captured === null ? "tail" : "snapshot",
        snapshot: captured?.snapshot ?? null,
        first_seq: captured === null ? sub["first_seq"] : Math.max(Number(sub["first_seq"]), Number(captured.snapshot["seq"]) + 1),
        dims: captured === null ? sub["dims"] : { cols: captured.snapshot["cols"], rows: captured.snapshot["rows"] },
        lease_gen: leases.generation(key) ?? summaries.get(id)?.["lease_gen"] ?? null,
        state: kspState(sub["state"]),
      };
    } catch (error) {
      dropView(id, socket, "attach refused");
      throw error;
    }
  }

  async function terminalSnapshot(socket: Socket, body: Record<string, unknown>) {
    const { key } = requireRecord(body);
    requireHost();
    const view = attachments.get(keyId(key))?.get(socket);
    // A query from an attached viewer must not interleave its live tail with restore.
    if (view?.pending !== null && view?.pending !== undefined) failWith(err("E_TOO_MANY_REQUESTS", "this view is installing a snapshot", true));
    if (view) { view.pending = []; view.pendingBytes = 0; }
    try {
      const captured = await captureSnapshot(socket, key, Math.min(body["max_bytes"] as number, MAX_SNAPSHOT_BYTES));
      const cut = Number(captured.snapshot["seq"]);
      if (view) {
        if (attachments.get(keyId(key))?.get(socket) !== view) failWith(err("E_HOST_LOST", "snapshot view ended during capture", true));
        view.snapshotFloor = cut;
        view.lastSeq = Math.max(view.lastSeq, cut);
        view.unacked = view.unacked.filter((row) => row.seq > cut);
        view.unackedBytes = view.unacked.reduce((total, row) => total + row.bytes, 0);
        releaseSnapshotTail(key, socket, view, captured.frames, cut);
      } else {
        setImmediate(() => {
          if (socket.destroyed) return;
          for (const frame of captured.frames) if (!ksp.of(socket)?.sendBinary(frame)) return;
        });
      }
      return { snapshot: captured.snapshot };
    } catch (error) {
      if (view) releaseSnapshotTail(key, socket, view, [], view.snapshotFloor);
      throw error;
    }
  }

  async function leaseAcquire(socket: Socket, body: Record<string, unknown>) {
    const { key, record } = requireRecord(body);
    requireHost();
    if (typeof body["view_id"] !== "string") failWith(err("E_SCHEMA", "view_id is required", false));
    if (record.state !== "running") failWith(err("E_SESSION_EXITED", `session is ${record.state}`, false));
    // KAI-089: lease.acquire runs in the connection's serial queue, which keeps running after the
    // connection closes. A holder written then would never be released (M4 section 6.4 rule 3).
    if (ksp.of(socket) === undefined) failWith(err("E_LEASE_FENCED", "the connection closed before its lease.acquire ran", false));
    return { lease_gen: await takeLease(socket, key, body["view_id"] as string, body["takeover"] === true) };
  }

  /**
   * M1 section 8: makes `holder` (a client connection, or kairosd's own scheduled-prompt writer)
   * the writer, applies the generation on the host, and audits a takeover of a live holder.
   * Shared by lease.acquire and deliverPrompt (KAI-128 lane 5), so both take the same path.
   */
  async function takeLease(holder: InputHolder, key: LeaseKey, viewId: string, takeover: boolean): Promise<number> {
    const connection = requireHost();
    const startGen = summaryNumber(keyId(key), "lease_gen") || 1;
    const previous = leases.holder(key);
    const before = leases.generation(key);
    const got = leases.acquire(key, holder, viewId, takeover, startGen);
    if (!got.ok) {
      // KAI-240: kairosd's own hold ends by itself after the Enter, so a view waits for it instead of taking over.
      if (previous?.connection instanceof ScheduleWriter) failWith(err("E_LEASE_HELD", "Kairos is typing a message or prompt into this session; try again in a moment", true, { holder: previous.connection.role }));
      failWith(err("E_LEASE_HELD", "another view holds the lease; send takeover: true to take it", true));
    }
    const leaseGen = (got as { lease_gen: number }).lease_gen;
    const set = await connection.request("lease.set", { ...key, lease_gen: leaseGen });
    if (!set.ok) {
      // KAI-089: the host did not apply this generation (refused, timed out, or the link dropped), so
      // the acquire failed and must leave no holder. The raised lease_gen stays: it never goes down,
      // and a displaced holder is fenced either way. An idempotent re-acquire changed nothing to undo.
      if (leaseGen !== before && leases.abandon(key, holder, viewId, leaseGen)) {
        trace("lease.abandoned", { ...key, lease_gen: leaseGen, code: set.error.code });
      }
      failWith(set.error);
    }
    trace("lease.acquired", { ...key, lease_gen: leaseGen, takeover });
    const displaced = previous !== null && (previous.connection !== holder || previous.view_id !== viewId) ? previous : null;
    if (displaced !== null) {
      // Outline 2.6: a takeover is audited in the append-only event journal. The displaced holder
      // sees it on event.subscribe and is fenced (E_LEASE_FENCED) on its next input.
      const who = (s: object, viewId: string | null) => {
        if (s instanceof ScheduleWriter) return { view_id: viewId, role: s.role, connection: null };
        const c = ksp.of(s as Socket);
        return { view_id: viewId, role: c?.role ?? "unknown", connection: c?.id ?? null };
      };
      const audit = { ...key, lease_gen: leaseGen, holder: who(holder, viewId), displaced: who(displaced.connection, displaced.view_id) };
      if (storage === null) trace("attention.lease_audit_failed", { ...key, lease_gen: leaseGen, message: "storage is not open" });
      else {
        try {
          await storage.apply("launch.lease_audit", audit);
          eventHub?.notify();
        } catch (error) {
          trace("attention.lease_audit_failed", { ...key, lease_gen: leaseGen, message: (error as Error).message.slice(0, 300) });
        }
      }
    }
    return leaseGen;
  }

  /**
   * KAI-128 lane 5 (M8 section 3.7, lane 1 addendum decision 4): types a scheduled prompt into a
   * live session. kairosd holds the writer lease itself for the write (one ScheduleWriter per
   * delivery, view kairosd-schedule:<schedule_id>, takeover audited), sends through the session's
   * own input stream (pacing and host input_seq order hold), and releases the lease after.
   */
  const deliverPrompt: DeliverPrompt = (key, text, o) =>
    deliverWith({ ...deliveryPort(key, o.ready, o.authorize), ...(o.starting === undefined ? {} : { starting: o.starting }) }, new ScheduleWriter(o.scheduleId), text, { readyTimeoutMs: o.readyTimeoutMs, ...(o.pollMs === undefined ? {} : { pollMs: o.pollMs }), ...(o.enterGapMs === undefined ? {} : { enterGapMs: o.enterGapMs }), ...(o.stopAtDraft === true ? { stopAtDraft: true } : {}) });

  /** KAI-159 (D4): raw keys (an interrupt, a lone Enter) through the same writer path as deliverPrompt. */
  const deliverKeys = (key: LeaseKey, keys: string, writerId: string) =>
    sendKeysWith(deliveryPort(key, async () => true, async () => null), new ScheduleWriter(writerId), keys);

  /** ECX-030: permission prompts on live agents' screens (approvals/service.ts). Null until storage and the host are there. */
  const approvals = new ApprovalService({
    live: async () => {
      const { storageIdentity } = await import("./identity/index.js");
      const store = storageIdentity(storage!);
      const tasks = new Map<string, Awaited<ReturnType<typeof store.task>>>();
      const rows: LiveAgent[] = [];
      for (const r of sessions.sessions) {
        if (r.state !== "running" || typeof r.agent_id !== "string") continue;
        const agent = await store.agent(r.agent_id);
        if (agent === null) continue;
        if (!tasks.has(agent.task_id)) tasks.set(agent.task_id, await store.task(agent.task_id));
        const task = tasks.get(agent.task_id);
        if (task == null) continue;
        rows.push({ session_id: r.session_id, runtime_epoch: r.runtime_epoch, agent_id: agent.agent_id, agent_title: agent.title ?? null, provider: agent.provider, task_id: task.task_id, task_key: task.key, project_id: task.project_id });
      }
      return rows;
    },
    screen: readScreen,
    type: (key, frames, writerId, authorize) => sendKeysWith(deliveryPort(key, async () => true, authorize), new ScheduleWriter(writerId), frames),
    sleep: async (ms) => { await sleep(ms); },
    now: Date.now,
    trace,
  });

  /** The session's screen as text rows, top to bottom, from kairosd's own M3 snapshot. */
  async function readScreen(key: LeaseKey): Promise<string[]> {
    if (!host || hostLink !== "attached") failWith(err("E_HOST_LOST", "no PTY host is reachable", true));
    const owner = {};
    try {
      const captured = await snapshots.capture(key, MAX_SNAPSHOT_BYTES, owner);
      const payloads = captured.frames.map((f) => f.subarray(f.length - (f.readUInt32BE(0) - BINARY_HEADER_BYTES)));
      return screenLines(Buffer.concat(payloads).toString("utf8")).map((row) => row.trimEnd());
    } finally {
      snapshots.abortOwner(owner);
    }
  }

  /** KAI-240: one turn per session for every text and key kairosd types itself. */
  const deliveryTurns = new DeliveryTurns();

  /** KAI-240: what people typed and did not send, for a screen whose input box kairosd cannot read. */
  const typedInput = new TypedInput();
  const DRAFT_READ_TRIES = 3;

  /** The last thing that blocked a session, with the output and the key it was read at: the same until one changes. */
  const blockedInput = new Map<string, { what: "draft" | "dialog"; seq: number; typedAt: number | null }>();

  /** The newest output the host has for a session, or null: far cheaper than a snapshot of its screen. */
  async function hostHeadSeq(key: LeaseKey): Promise<number | null> {
    if (!host || hostLink !== "attached") return null;
    const res = await host.request("session.list", {});
    const found = res.ok ? ((res.body["sessions"] as Record<string, unknown>[]) ?? []).find((r) => r["session_id"] === key.session_id && r["runtime_epoch"] === key.runtime_epoch) : undefined;
    return typeof found?.["head_seq"] === "number" ? found["head_seq"] : null;
  }

  /**
   * What keeps an idle agent from taking text: a person's unsent text in its input box, or a dialog. The
   * screen decides; where it shows neither, what they typed does.
   */
  async function inputBlocked(key: LeaseKey): Promise<"draft" | "dialog" | null> {
    const id = keyId(key);
    const typedAt = typedInput.at(id);
    const fromKeys = () => (typedInput.pending(id) ? "draft" : null);
    if (typedAt !== null && Date.now() - typedAt < TYPING_SETTLE_MS && typedInput.pending(id)) return "draft";
    const before = blockedInput.get(id);
    if (before !== undefined && before.typedAt === typedAt && (await hostHeadSeq(key).catch(() => null)) === before.seq) return before.what;
    blockedInput.delete(id);
    for (let i = 1; ; i += 1) {
      const owner = {};
      try {
        const captured = await snapshots.capture(key, MAX_SNAPSHOT_BYTES, owner);
        const payloads = captured.frames.map((f) => f.subarray(f.length - (f.readUInt32BE(0) - BINARY_HEADER_BYTES)));
        const vt = Buffer.concat(payloads).toString("utf8");
        const rows = screenLines(withoutDim(vt));
        const box = inputBoxText(rows);
        const what = box !== null ? (box === "" ? null : "draft") : showsDialog(rows, screenLines(vt)) ? "dialog" : fromKeys();
        const seq = captured.snapshot["seq"];
        if (what !== null && typeof seq === "number") blockedInput.set(id, { what, seq, typedAt });
        return what;
      } catch (error) {
        // Another reader's snapshot is under way: a moment later it is done.
        if (i >= DRAFT_READ_TRIES) {
          trace("delivery.box_unread", { ...key, message: String((error as Error)?.message ?? error).slice(0, 300) });
          return fromKeys();
        }
        await sleep(100);
      } finally {
        snapshots.abortOwner(owner);
      }
    }
  }

  function deliveryPort(key: LeaseKey, ready: () => Promise<boolean>, authorize: () => Promise<string | null>): DeliveryPort {
    const id = keyId(key);
    return {
      turn: () => deliveryTurns.take(id),
      ready,
      blocked: () => inputBlocked(key),
      typedAt: () => typedInput.at(id),
      authorize,
      acquire: async (writer) => {
        const { record } = requireRecord({ ...key });
        if (record.state !== "running") failWith(err("E_SESSION_EXITED", `session is ${record.state}`, false));
        return takeLease(writer, key, writer.view_id, true);
      },
      send: (writer, leaseGen, seq, payload) => {
        if (!host || hostLink !== "attached") failWith(err("E_HOST_LOST", "no PTY host is reachable", true));
        const stream = inputStream(id);
        stream.held.push({ socket: writer, clientSeq: seq, leaseGen, payload: Buffer.from(payload) });
        pumpInput(id, key, stream);
      },
      release: (writer) => {
        for (const stream of inputs.values()) stream.held = stream.held.filter((h) => h.socket !== writer);
        clientSeqs.delete(writer);
        for (const released of leases.releaseConnection(writer)) trace("lease.released", { ...released, reason: "scheduled prompt written", view_id: writer.view_id });
      },
      now: Date.now,
      sleep: async (ms) => { await sleep(ms); },
      schedule: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); },
    };
  }

  /** The readiness signal for one scheduled delivery (deliver.ts readinessFor), read once. */
  function deliveryReady(key: LeaseKey, provider: string, mode: DeliveryMode): () => Promise<boolean> {
    const owner = {};
    const currentInput = async (matches: (lines: readonly string[]) => boolean): Promise<boolean> => {
      if (!host || hostLink !== "attached") return false;
      try {
        const captured = await snapshots.capture(key, MAX_SNAPSHOT_BYTES, owner);
        const payloads = captured.frames.map((f) => f.subarray(f.length - (f.readUInt32BE(0) - BINARY_HEADER_BYTES)));
        return matches(screenLines(Buffer.concat(payloads).toString("utf8")));
      } finally { snapshots.abortOwner(owner); }
    };
    return readinessCheck(readinessFor(provider, mode), mode, key.runtime_epoch, {
      session: async () => {
        const row = storage === null ? null : await storage.query<{ epoch: number; state: string; agent_id: string } | null>("session.get", { session_id: key.session_id });
        if (row === null || (provider !== "copilot" && provider !== "gemini" && provider !== "antigravity" && provider !== "openrouter" && provider !== "grok" && provider !== "opencode")) return row;
        const snapshot = await (await observationsReady).snapshot(row.agent_id);
        if (snapshot.status_runtime?.session_id !== key.session_id || snapshot.status_runtime.runtime_epoch !== key.runtime_epoch || snapshot.status === null) return null;
        return { ...row, state: snapshot.status.state, wait_reason: snapshot.status.wait_reason, status_source: snapshot.status.source, stale: snapshot.status.stale };
      },
      kimiInputBox: () => currentInput(kimiInputIsReady),
      copilotInputBox: () => currentInput(copilotInputIsReady),
      geminiInputBox: () => currentInput(geminiInputIsReady),
      antigravityInputBox: () => currentInput(antigravityInputIsReady),
      openrouterInputBox: () => currentInput(openrouterInputIsReady),
      grokInputBox: () => currentInput(grokInputIsReady),
      opencodeInputBox: () => currentInput(opencodeInputIsReady),
    });
  }

  async function terminalResize(socket: Socket, body: Record<string, unknown>) {
    const { key } = requireRecord(body);
    const connection = requireHost();
    const fenced = leases.check(key, socket, body["lease_gen"]);
    if (fenced) failWith(err(fenced, "lease generation is stale", false));
    return hostOk(await connection.request("pty.resize", { ...key, cols: body["cols"], rows: body["rows"], lease_gen: body["lease_gen"] }));
  }

  /** M1 section 8: idempotent by command_id, with a receipt matched on type and input_hash (M5 section 5.2). */
  async function sessionTerminate(body: Record<string, unknown>, clientRole: string) {
    const commandId = body["command_id"];
    if (typeof commandId !== "string") failWith(err("E_SCHEMA", "session.terminate needs a command_id", false));
    if (launch !== null && typeof body["session_id"] === "string" && await launch.owns(body["session_id"])) {
      if (state !== "ready") failWith(err("E_NOT_READY", "kairosd is still recovering", true));
      return launch.terminator.terminate(body, clientRole);
    }
    const hash = inputHash(body);
    const done = replayOrConflict(commandId as string, "session.terminate", hash);
    if (done) return done;
    const { key, record } = requireRecord(body);
    const connection = requireHost();
    const grace = Number.isInteger(body["grace_ms"]) ? body["grace_ms"] : 1_000;
    const res = hostOk(await connection.request("pty.terminate", { ...key, grace_ms: grace }));
    if (record.state === "running" || record.state === "starting") {
      record.state = "terminating";
      publishState(record);
    }
    const result = { state: kspState(res["state"]) };
    record.receipts[commandId as string] = { type: "session.terminate", result, input_hash: hash };
    save();
    return result;
  }

  /** M4 section 6.3: session.list filters by task and state and pages in (session_id, runtime_epoch) order. */
  function sessionList(body: Record<string, unknown>) {
    const limit = typeof body["limit"] === "number" ? body["limit"] : LIMITS.max_list_limit;
    const states = Array.isArray(body["states"]) && body["states"].length > 0 ? new Set(body["states"] as string[]) : null;
    const after = decodeCursor(body["cursor"] as string | null | undefined);
    const order = (r: SessionRecord) => `${r.session_id}\u0000${String(r.runtime_epoch).padStart(10, "0")}`;
    const rows = sessions.sessions
      .filter((r) => (typeof body["task_id"] === "string" ? r.task_id === body["task_id"] : true))
      .filter((r) => (states ? states.has(r.state) : true))
      .filter((r) => (after === null ? true : order(r) > after))
      .sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
    const page = rows.slice(0, limit);
    return { sessions: page.map(viewOf), next_cursor: rows.length > limit && page.length > 0 ? encodeCursor(order(page.at(-1) as SessionRecord)) : null };
  }

  /** AgentView.runtime: the agent's current process generation, if any (M4 section 6.2). */
  function runtimeFor(agentId: string) {
    const live = sessions.sessions.filter((r) => r.agent_id === agentId && (r.state === "starting" || r.state === "running" || r.state === "terminating"));
    const latest = live.sort((a, b) => b.runtime_epoch - a.runtime_epoch)[0];
    return latest ? { session_id: latest.session_id, runtime_epoch: latest.runtime_epoch } : null;
  }

  /** M9 section 7.2: a read-only Git inspection, served while recovering once storage is open (step 4). */
  async function workspaceInspect(body: Record<string, unknown>) {
    let workspaceId = body["workspace_id"];
    if (launch === null) failWith(err("E_NOT_READY", "kairosd is still recovering", true));
    if (typeof workspaceId !== "string" && typeof body["agent_id"] === "string" && storage !== null) {
      // By agent: the agent's one workspace (M9 section 3.3), for kairos workspace inspect --agent.
      const found = await storage.query<{ workspace: { id: string } | null } | null>("remote.agent", { agent_id: body["agent_id"] });
      if (found?.workspace == null) failWith(err("E_NOT_FOUND", "no workspace for that agent_id", false));
      workspaceId = found!.workspace!.id;
    }
    if (typeof workspaceId !== "string") failWith(err("E_SCHEMA", "workspace.inspect: workspace_id is missing or has the wrong type", false, { field: "workspace_id" }));
    let view;
    try {
      view = await launch!.inspectWorkspace(workspaceId as string);
    } catch (error) {
      const e = error as { code?: unknown; retryable?: unknown; details?: Record<string, unknown> };
      if (error instanceof Error && typeof e.code === "string" && e.code.startsWith("E_")) failWith(err(e.code, error.message, e.retryable === true, e.details));
      throw error;
    }
    if (view === null) failWith(err("E_NOT_FOUND", "no workspace with that workspace_id", false));
    return { workspace: view };
  }

  // ---- KSP handlers: every registry type this build serves (M4 section 6.1) ----
  registerIdentity(handlers, () => identityReady, runtimeFor, agentLaunchRole, (key) => {
    const record = findRecord(key);
    return record === undefined || ["starting", "running", "terminating"].includes(record.state) ? null : record.end_cause ?? null;
  }, agentHooksOff, async (agentId) => {
    const count = storage === null ? 0 : await storage.query<number>("schedule.waiting_for_draft", { agent_id: agentId, now: Date.now() });
    if (count === 0) return null;
    const { SCHEDULE_TEXT } = await import("@kairos/domain/schedule");
    return { count, text: SCHEDULE_TEXT.messagesWaiting(count) };
  });
  registerSetup(handlers, () => setupReady, cleanupTaskTrigger(() => cleanupKsp, () => state === "ready"));
  // KAI-236: a moved orchestrator role is told at once to the agents already waiting for input.
  handlers.wrap("agent.update", (inner) => async (request, body) => {
    const answered = await inner(request, body);
    if (body["role"] !== undefined) void roleNotices?.sweep();
    return answered;
  });
  handlers.register("placement.resolve", async (request, body) => {
    if (request.readonly) return failWith(err("E_PROTOCOL_MAJOR", "placement requires a compatible writable connection", false));
    if (request.role !== "cli" && request.role !== "desktop") return failWith(err("E_ROLE_FORBIDDEN", "only desktop and cli may resolve a placement", false));
    return (await placementReady).handle(body, request.role);
  });
  registerRemote(handlers, () => remoteReady);
  registerCleanup(handlers, () => cleanupKsp, () => state === "ready");
  registerContext(handlers, () => contextServiceReady);
  registerCoreAgents(handlers, layout.support, () => coreAgentsReady, (body) => broadcast({ type: "settings.changed", body }));
  registerTaskCleaner(handlers, () => taskCleanerReady); // KAI-295
  registerFiles(handlers, () => filesReady);
  registerLatex(handlers, () => latexReady); // KAI-122 lane I: file.compile_latex
  registerLibrary(handlers, () => libraryReady); // KAI-115
  registerCanvas(handlers, () => canvasReady); // KAI-116
  registerVault(handlers, () => vaultReady); // KAI-298
  registerProjectSetup(handlers, () => projectSetupReady); // KAI-110 lane 3
  registerProjectLifecycle(handlers, () => projectLifecycleReady); // KAI-340
  registerDevelopment(handlers, () => developmentReady); // KAI-110 lane 1
  registerDevelopmentFq(handlers, () => developmentFqReady); // KAI-110 lane 5
  registerDevelopmentTools(handlers, () => developmentToolsReady); // KAI-110 lane 2
  registerReports(handlers, () => reportsReady); // KAI-117
  registerSchedules(handlers, () => schedulesReady); // KAI-128
  registerSync(handlers, () => syncReady); // KAI-193 L1
  registerSyncFiles(handlers, () => syncFilesReady); // KAI-193 L3
  registerQChat(handlers, () => qchatReady); // KAI-130
  registerApprovals(handlers, () => (state === "ready" && storage !== null && host && hostLink === "attached" ? approvals : null)); // ECX-030
  // KAI-191: cluster nodes over SSH. A job list that fails (node down, broken nodes.json) reads as no jobs.
  const nodes = registerNodes(handlers, options.testNodes ?? new NodeService({
    listScreens,
    listJobs: (runner, node) => listJobs(runner, node, readNodeConfig(layout.support, node), { timeoutMs: 8_000 }),
    proxyOf: (node) => readNodeConfig(layout.support, node).proxy, // KAI-306
  }));
  const nodeScreens = registerNodeScreen(handlers);
  // KAI-191: on a Mac nobody is logged in to, sync keeps its key in a Keychain of Kairos's own.
  const ownKeychain = options.testOwnKeychain ?? (hostLaunchdDomain() === "user" ? new OwnKeychain(join(layout.support, "keys", "kairos.keychain-db")) : null);
  type LinkParts = Omit<LinkSetupParts, "keychain"> & { keychain: OwnKeychain | null };
  let resolveLinkParts!: (parts: LinkParts) => void;
  const linkParts = new Promise<LinkParts>((resolve) => (resolveLinkParts = resolve));
  registerLinkSetup(handlers, async () => { const parts = await linkParts; return parts.keychain === null ? null : { ...parts, keychain: parts.keychain }; });
  // KAI-129: the capacity panel. Live agents: those with a session runtimeFor would report.
  // KAI-166: plus the host's session slots, which the queue shows as "Agents N/M".
  registerCapacity(handlers, () => new Set(sessions.sessions
    .filter((r) => r.state === "starting" || r.state === "running" || r.state === "terminating")
    .map((r) => r.agent_id)).size, undefined, async () => (launch === null ? null : await launch.pipeline.slots()), nodes);
  registerUsageLimits(handlers, options.testUsageLimits); // KAI-173: the status bar's provider usage-limit meters
  registerModelCatalog(handlers, options.testModelCatalog); // KAI-242: each CLI's own model list, for the launch menus
  installMonitorRef = options.testInstall ?? new InstallMonitor({ support: layout.support, builds: async () => (await builds?.list()) ?? [] });
  registerInstall(handlers, installMonitorRef); // KAI-195: Settings › Updates
  const launchDevices = registerLaunchDevices(handlers, options.testLaunchDevices); // KAI-190: New Task's Device box (Tailscale desktops)
  launchDevices.usePeers(peerAgents); // KAI-193 L5
  launchDevices.useNodes(nodes); // KAI-191
  registerUsage(handlers, () => usage, () => usageReady, {
    dropped: (rows, reason) => trace("analytics.dropped", { stream: "usage_events", rows, reason }),
  });
  registerAttention(handlers, () => attentionReady);
  registerNotifications(handlers, () => notificationsReady); // KAI-118
  registerRemoteAccess(handlers, () => remotePartsReady);
  registerPeer(handlers, () => peerReady); // M21 (KAI-193 lane L2)
  registerObservations(handlers, () => observationsReady, () => completionReady);
  handlers
    .register("event.subscribe", (request, body) => {
      if (state !== "ready" || eventHub === null) return failWith(err("E_NOT_READY", "event reader is not ready", true));
      const connection = ksp.of(request.socket);
      if (connection === undefined) return failWith(err("E_NOT_READY", "subscribing connection closed", true));
      // M12: a remote device's stream drops admin events and, when scoped, other projects' events.
      const admit = request.role === "remote" ? remoteScope.admit(() => connection.remote?.grant() ?? null) : null;
      return eventHub.subscribe(request, connection, body, admit);
    })
    .register("workspace.inspect", (_request, body) => workspaceInspect(body))
    .register("session.list", (_request, body) => sessionList(body))
    .register("session.create", (request, body) => sessionCreate(body, request.role), { serial: true })
    .register("session.attach", (request, body) => sessionAttach(request.socket, body), { serial: true })
    .register("lease.acquire", (request, body) => leaseAcquire(request.socket, body), { serial: true })
    .register("terminal.resize", (request, body) => terminalResize(request.socket, body), { serial: true })
    .register("session.terminate", (request, body) => sessionTerminate(body, request.role), { serial: true })
    .register("session.resume", (request, body) => sessionResume(body, request.role), { serial: true })
    .register("session.suspend_for_restart", async (_request, body) => {
      // KAI-159 D4. Not serial: the app's quit waits on this answer, never on the connection's queue.
      if (restartEngine === null || state !== "ready") failWith(err("E_NOT_READY", "kairosd is still recovering", true));
      return restartEngine!.suspend(body);
    })
    .register("session.pause", async (_request, body) => {
      // KAI-220. Not serial: closing an agent takes seconds, and other requests must not wait for it.
      if (restartEngine === null || state !== "ready") failWith(err("E_NOT_READY", "kairosd is still recovering", true));
      return restartEngine!.pause(body);
    })
    .register("session.resume_paused", async (_request, body) => {
      // KAI-220. Not serial: answers at once; the resumes run in the background.
      if (restartEngine === null || state !== "ready") failWith(err("E_NOT_READY", "kairosd is still recovering", true));
      return restartEngine!.resumePaused(body);
    })
    .register("terminal.snapshot", (request, body) => terminalSnapshot(request.socket, body), { serial: true });
  // KAI-193 L5: after every handler exists, add the mirrors to the lists and forward owned-record actions.
  installPeerAgents(handlers, peerAgents);

  function stop(signal?: string) {
    // KAI-159: first, before anything the OS may cut short.
    if (signal !== undefined) writeStopMarker(layout.run, signal);
    if (state === "stopping") {
      return;
    }
    state = "stopping";
    // KAI-191: first. launchd kills a kairosd that takes over 5 s to stop, and these processes would outlive it.
    const nodesClosing = Promise.all([nodes.stop(), nodeScreens.stop()]).catch(() => {});
    if (purgeTimer !== null) clearInterval(purgeTimer);
    if (noticeSweepTimer !== null) clearInterval(noticeSweepTimer);
    backupSchedule?.stop();
    heuristicSampler?.stop();
    transcriptDriver?.stop();
    stopObservationTimers?.();
    developmentWatcher?.stop(); // KAI-110 lane 1
    developmentTools?.stop(); // KAI-110 lane 2
    void notifier?.stop(); // KAI-118: sends what the flood gates hold
    idleExit?.stop(); // KAI-156 lane E
    roleNotices?.stop(); // KAI-236
    restartEngine?.stop(); // KAI-159 lane 2
    const syncEngineClosing = (syncEngine?.stop() ?? Promise.resolve()).catch(() => {}); // KAI-193 L1: awaited below, so no catch-up logs after stop
    const reportsClosing = reports?.close().catch(() => {}) ?? Promise.resolve(); // KAI-117
    builds?.close(); // KAI-246
    const schedulesClosing = schedules?.close().catch(() => {}) ?? Promise.resolve(); // KAI-128
    const syncFilesClosing = syncFiles?.close().catch(() => {}) ?? Promise.resolve(); // KAI-193 L3
    canvasRef?.close(); // KAI-116: parked canvas long polls answer now
    vaultRef?.close(); // KAI-298: every vault locks and its cached keys are zeroed
    qchat?.close(); // KAI-130: parked QChat long polls answer now; running turns outlive kairosd
    void canvasBrowser?.close(); // KAI-119: the loopback browser editor stops with kairosd
    eventHub?.close();
    trace("shutdown", { reason: "stop requested" });
    server.close();
    for (const connection of ksp.connections) {
      connection.socket.destroy();
    }
    // M1 section 5.2: close the host connection and send it nothing that affects sessions.
    host?.close();
    if (endpoint.dir && lstatExists(endpoint.path)) {
      unlinkSync(endpoint.path);
    }
    stopContextWatch?.();
    // One bridge/service pair lives for this daemon. Stop offers before flushing its queues.
    statusBridge?.close();
    // Cleanup's queued remote deletions that have not started are dropped; one already running
    // finishes or is ended "outcome unknown" by the next start's remote recovery.
    void remoteReady.then((source) => source.close());
    // M12: stop Serve, close remote WebSockets (1001), stop keep-awake.
    const remoteClosing = (peerService?.close() ?? Promise.resolve()).catch(() => {}).then(() => remoteParts?.service.close());
    // Storage closes (checkpoint, both connections) while step 1's lock is still held.
    // Analytics flushes its queued rows first (bounded: one batch per 200 rows), then storage closes.
    const opened = storage;
    // Background context work reads storage and traces: the reconnect rescan every hello starts, and
    // capture items the feed or engine still hold (every item ends in a receipt, M6 section 4.4).
    // It finishes before storage closes, so nothing outlives stop (KAI-088). The connections are
    // already closed above, so no new work arrives.
    const service = contextServiceRef;
    const quiesced = Promise.all([
      context?.close() ?? Promise.resolve(),
      // KAI-103: core agent jobs write through storage; a model call can take 30 s, so wait at most 5 s.
      Promise.race([coreAgents?.settled() ?? Promise.resolve(), new Promise((resolve) => setTimeout(resolve, 5_000).unref())]),
      (captureFeed?.settled() ?? Promise.resolve()).then(() => service?.drain()),
    ]).catch((error: unknown) => trace("context.quiesce_failed", { message: (error as Error).message }));
    const closing = Promise.all([quiesced, remoteClosing.catch(() => {}), syncEngineClosing, reportsClosing, schedulesClosing, syncFilesClosing, nodesClosing]).then(() => (opened === null ? undefined : (usage?.close() ?? Promise.resolve()).catch(() => {}).then(() => opened.close())));
    void closing
      .catch((error: unknown) => trace("storage.close_failed", { message: (error as Error).message }))
      .finally(() => {
        markCleanStop(layout);
        logClosed = true;
        lock.release();
        resolveStopped(EXIT.clean);
      });
  }

  try {
    // Step 4: open data. M5 storage (kairos.db, with its startup assertions and migrations)
    // serves identity; sessions still load from spike-sessions.json until Phase 2 (M1 section 2).
    // The test hold overlaps the open: it sets a minimum time in `recovering` after binding and
    // never adds to it (an open with fullfsync takes ~300 ms at background priority).
    // Storage, M8's domain handlers, and better-sqlite3 load here, not at process start: a kairosd
    // that loses the singleton lock at step 1 exits without paying for them (SC7's 1 s bound).
    // Analytics remains optional; launch, context and observation/attention wiring retain their reviewed handlers.
    const [{ STORAGE_CODES, openStorage, uuidv7, UUID_V7 }, { IDENTITY_HANDLER_MODULES, storageIdentity }, { DEFAULT_GIT, LAUNCH_HANDLER_MODULE, LaunchRuntime }, { CONTEXT_HANDLER_MODULES, createCaptureFeed, createContext, createContextService, PROVISIONAL_CAPTURE_CLASSIFIER, storageScopeResolver }, { createLaunchContextSource }, { storageSetupSource }, { createCompletionHandler }, { createPlacementService }, { createRemoteSource, integrationTargets }, { CLEANUP_HANDLER_MODULE, CleanupRuntime, systemTrash }, { cleanupKspSource }, analytics] = await Promise.all([
      import("@kairos/storage"),
      import("./identity/index.js"),
      import("./launch/runtime.js"),
      import("./context/index.js"),
      import("./launch/context.js"),
      import("./ksp/setup.js"),
      import("./ksp/completion.js"),
      import("./placement/index.js"),
      import("./workspace/remote.js"),
      import("./cleanup/runtime.js"),
      import("./ksp/cleanup.js"),
      import("./usage.js").catch((error: unknown) => {
        trace("analytics.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
        return null;
      }),
    ]);
    const remoteRuntime = await import("./remote/runtime.js");
    const { REMOTE_STORE_MODULE, RemoteStore, RemoteService, environmentIdFor, loadTailscaleAdapter, DEFAULT_REMOTE_WEB_DIR, PEER_STORE_MODULE } = remoteRuntime;
    // KAI-115: the M7 library's storage handlers and service.
    const [{ LIBRARY_HANDLER_MODULE, redactSecrets }, libraryApi] = await Promise.all([import("@kairos/library"), import("./library/service.js")]);
    // KAI-110 lane 5: named, so a Focus Queue import rehearsal opens its copy with the same modules.
    // KAI-117: optional like analytics; a reports load failure leaves the group answering E_NOT_READY.
    const reportsApi = await import("@kairos/reports").catch((error: unknown) => {
      trace("reports.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      return null;
    });
    const storageHandlerModules = [...IDENTITY_HANDLER_MODULES, LAUNCH_HANDLER_MODULE, REMOTE_HANDLER_MODULE, REMOTE_STORE_MODULE, PEER_STORE_MODULE, CLEANUP_HANDLER_MODULE, EVENT_QUERY_MODULE, COMPLETION_QUERY_MODULE, PEER_AGENTS_QUERY_MODULE, ...CONTEXT_HANDLER_MODULES, FILES_HANDLER_MODULE, LIBRARY_HANDLER_MODULE, CANVAS_HANDLER_MODULE, DEVELOPMENT_HANDLER_MODULE, FQ_IMPORT_HANDLER_MODULE, SCHEDULE_HANDLER_MODULE, SYNC_FILES_HANDLER_MODULE, SYNC_HANDLER_MODULE, PROJECT_LIFECYCLE_HANDLER_MODULE, ...(analytics === null ? [] : [analytics.ANALYTICS_HANDLER_MODULE]), ...(reportsApi === null ? [] : [reportsApi.REPORTS_HANDLER_MODULE])];
    const opening = openStorage({
      supportDir: layout.support,
      lock: { path: layout.lock, acquiredAt: lockAcquiredAt },
      appVersion: options.version,
      handlerModules: storageHandlerModules,
      // KAI-193 L1: the writer installs the M21 change-capture triggers from these specs.
      syncCapture: captureSpecs(),
      hostLabel: hostname().replace(/\.local$/, ""),
      ...(options.migrationsDir === undefined ? {} : { migrationsDir: options.migrationsDir }),
      trace: (event, detail) => trace(event, detail ?? {}),
    }).then(
      (opened) => (storage = opened),
      (error: { code?: unknown; message: string }) => new StartupError(EXIT.dataError, `storage did not open (${String(error.code ?? "unknown")}): ${error.message}`),
    );
    if (options.holdRecoveringMs) {
      await new Promise((resolve) => setTimeout(resolve, options.holdRecoveringMs));
    }
    const opened = await opening;
    if (opened instanceof StartupError) throw opened;
    eventHub = new EventHub({ reader: opened, trace,
      cursorScope: createHash("sha256").update(`kairos-events:${installId}`).digest("hex"),
    });
    const setupSource = storageSetupSource(opened, { machineId: installId, gitPath: options.gitPath ?? locateGit(), env: process.env, support: layout.support,
      // KAI-156 lane F: a rekey moved task folders; file sync's key map and the context index follow.
      onTaskKeysChanged: (renames) => {
        syncFiles?.taskKeysChanged(renames.map((r) => r.to));
        for (const r of renames) context?.files.hint(`tasks/${r.to}`);
      } });
    resolveSetup(setupSource);
    // KAI-110 lane 1: the development store, kairosd's only writer of development.json. Every write that
    // changed bytes appends development.updated (development.mutate does it inside its receipt commit).
    const developmentApi = await import("./development/index.js");
    const development = developmentApi.createDevelopmentStore({
      support: layout.support,
      keyAliases: developmentApi.storageKeyAliases(opened), // KAI-156 lane F: old keys read as current
      written: async ({ projectId, process }) => {
        await opened.apply(developmentApi.DEVELOPMENT_UPDATED_APPLY, { event: { project_id: projectId, enabled: process.enabled, phase: process.currentPhase } });
      },
    });
    // KAI-110 lane 3: the project wizard, writing development.json through lane 1's DevelopmentStore.
    const { createProjectSetup } = await import("./project-setup/index.js");
    resolveProjectSetup(createProjectSetup({ support: layout.support, storage: opened, codes: STORAGE_CODES, machineId: installId, gitPath: options.gitPath ?? locateGit(), env: process.env, development,
      ...(options.testNoDialogs ? { chooser: async () => null } : {}) }));
    // KAI-152: the task matcher (Settings › Task matching) runs before placement would create a task.
    const { createTaskMatcher } = await import("./placement/matcher.js");
    const { ProviderCooldowns } = await import("./core-agents/fallback.js");
    const cooldowns = new ProviderCooldowns(); // one memory of refusing providers for every core agent
    const matcher = createTaskMatcher({ support: layout.support, env: process.env, development, trace, cooldowns,
      ...(options.testCoreAgentCall === undefined ? {} : { call: options.testCoreAgentCall }) });
    void matcher.seed();
    resolvePlacementService(createPlacementService(opened, { support: layout.support, gitPath: options.gitPath ?? locateGit(), env: process.env, matcher, trace }));
    const observationSink = new HookObservationSink({
      storage: opened,
      codes: STORAGE_CODES,
      ...(analytics === null ? {} : { observer: {
        resolved: (frame: Parameters<StatusAnalyticsBridge["resolved"]>[0]) => statusBridge?.resolved(frame),
        invalidated: (...args: Parameters<StatusAnalyticsBridge["invalidated"]>) => statusBridge?.invalidated(...args),
      } }),
      dropped: (reason) => trace("analytics.dropped", { stream: "status_samples", rows: 1, reason }),
      // KAI-088 decision D1: the user's typed prompt, peeled off the observation. KAI-103: it goes to
      // the core agents (prompts.md, user_prompts, and the model-based data extraction agent),
      // which replace placement-v1 for user prompts; agent events still use the capture feed.
      userPrompt: (prompt) => coreAgents?.userPrompt(prompt),
      // KAI-105: the transcript driver follows each runtime's provider conversation (M8 section 8.1).
      hookSeen: (key, conversation) => transcriptDriver?.hookSeen(key, conversation),
      generations: {
        started: (key, entry) => void transcriptDriver?.start(key, entry),
        ended: (key) => transcriptDriver?.end(key),
      },
    });
    stopObservationTimers = () => observationSink.stop();
    transcriptDriver = new TranscriptDriver({
      sink: observationSink,
      adapters: { codex: codexAdapter, copilot: copilotAdapter, gemini: geminiAdapter, antigravity: antigravityAdapter, openrouter: openrouterAdapter, grok: grokAdapter, opencode: opencodeAdapter, kimi: kimiAdapter, claude: claudeAdapter },
      facts: (key) => opened.query<{ runtime_epoch: number; provider: string; cwd: string; provider_home: string | null; started_at: number | null; entry: ManifestEntry | null; resumed_provider_session_id: string | null } | null>("launch.own_identity_source", { session_id: key.session_id })
        .then((row) => (row === null || row.runtime_epoch !== key.runtime_epoch ? null : row)),
      trace,
    });
    if (analytics !== null) {
      statusBridge = new StatusAnalyticsBridge({
        source: observationSink,
        providerVersion: async (ref) => {
          const recorded = await launch?.recordedVersion(ref);
          return recorded?.provider === ref.provider ? recorded.version : null;
        },
        recordResolved: usageAdapter.recordResolved,
        pendingCapacity: analytics.TELEMETRY_LIMITS.capacity,
        dropped: (reason, rows) => trace("analytics.dropped", { stream: "status_samples", rows, reason }),
      });
    }
    resolveIdentity(storageIdentitySource(storageIdentity(opened), STORAGE_CODES, (agentId) => observationSink.snapshot(agentId)));
    // KAI-156: notices store their file in the task folder. KAI-155: a notice can leave the Mac (email,
    // iMessage), so its title and body pass M7's secret redactor first.
    resolveAttention(storageAttentionSource(opened, STORAGE_CODES, layout.support, redactSecrets));
    resolveNotifications({ storage: opened, codes: STORAGE_CODES });
    notifier = startNotificationDispatcher(opened, layout.support, trace);
    // M12: Phase 0 sessions live in spike-sessions.json; the scope resolves them through their task.
    resolveProjects(storageProjectResolver(opened, (sessionId) => sessions.sessions.find((r) => r.session_id === sessionId)?.task_id ?? null));
    {
      const environmentId = environmentIdFor(installId);
      const store = new RemoteStore(opened, { environmentId });
      let adapter: Promise<TailscaleAdapter | null> | null = null;
      const service = new RemoteService({
        store,
        adapter: options.remoteAdapter ?? (() => (adapter ??= loadTailscaleAdapter())),
        environmentId,
        protocol: { major: KSP_PROTOCOL.major, minor: KSP_PROTOCOL.minor },
        webDir: options.remoteWebDir ?? process.env["KAIROS_REMOTE_WEB_DIR"] ?? DEFAULT_REMOTE_WEB_DIR,
        ksp: {
          // The gateway's in-process duplex stands in for a socket; KspConnection uses only stream methods.
          accept: (socket: unknown, binding: RemoteBinding) => ksp.accept(socket as Socket, binding),
          closeDevice: (id: string) => ksp.closeDevice(id),
          broadcast: (type: string, body: object) => ksp.broadcast(type, body),
        },
        trace,
        // KAI-119: the phone's sandboxed canvas frame, served by the gateway at /canvas/frame/<token>/index.html.
        canvasFrame: async (token: string) => (await canvasReady).serveFrame(token),
        ...(options.remoteProbe === undefined ? {} : { probe: options.remoteProbe }),
        ...(options.remoteSpawn === undefined ? {} : { spawn: options.remoteSpawn }),
      });
      remoteParts = { service, store };
      options.testRemote?.(remoteParts);
      resolveRemoteParts(remoteParts);
      // M21 (KAI-193 lane L2): sync with the user's other Macs rides this gateway (role peer).
      const { PeerService, PeerStore, PeerDiscovery, PeerSocket, LentGithub, GithubIdentity, ghGithubSource, cliTailnetSource } = remoteRuntime;
      const remoteService = service;
      // KAI-191: the same peer surface on a private socket, for a Mac that SSH reaches and Tailscale does not.
      const lentGithub = new LentGithub(options.peerGithub ?? ghGithubSource());
      const peerSocket = new PeerSocket({
        dir: layout.run, environmentId, protocol: { major: KSP_PROTOCOL.major, minor: KSP_PROTOCOL.minor }, store, trace,
        accept: (socket, binding) => ksp.accept(socket as unknown as Socket, binding),
        hooks: () => peerService?.hooks ?? null,
        hostId: () => (options.peerIdentity ?? (() => engineIdentity))()?.hostId() ?? null,
        closeKsp: (id) => ksp.closeDevice(id),
      });
      peerService = new PeerService({
        store: new PeerStore(opened),
        remote: {
          status: () => remoteService.status(),
          enable: async (role) => { await remoteService.configure({ command_id: uuidv7(Date.now()), enabled: true }, role); },
          attachPeer: (hooks) => remoteService.attachPeer(hooks),
          origin: () => remoteService.origin(),
          closePeer: (hostId) => Math.max(remoteService.closePeer(hostId), peerSocket.closePeer(hostId)),
          connectedPeers: () => new Set([...remoteService.connectedPeers(), ...peerSocket.connectedPeers()]),
        },
        socket: peerSocket,
        identity: options.peerIdentity ?? (() => engineIdentity),
        // The Keychain host key is read only when sync is on or turning on (never by a test daemon).
        ...(options.peerIdentity === undefined ? { loadIdentity: async () => {
          const engine = await syncReady;
          if (engine === null || engineIdentity !== null) return;
          let key = await engine.hostKey();
          engineIdentity = { hostId: () => engine.hostId(), key: () => key, rotateKey: async () => (key = await engine.rotateHostKey()) };
        } } : {}),
        github: new GithubIdentity(lentGithub),
        discovery: new PeerDiscovery({ tailnet: options.peerTailnet ?? cliTailnetSource(), port: () => remoteService.status().https_port, far: () => peerSocket.far(), ...(options.peerProbe === undefined ? {} : { probe: options.peerProbe }) }),
        syncProtocol: SYNC_PROTOCOL.major,
        newId: () => uuidv7(Date.now()),
        clientVersion: options.version,
        trace,
        broadcast: (type: string, body: object) => ksp.broadcast(type, body),
        ...(options.peerRouteFor === undefined ? {} : { routeFor: options.peerRouteFor }),
        ...(options.peerLabel === undefined ? {} : { label: options.peerLabel }),
      });
      options.testPeer?.(peerService);
      resolvePeer(peerService);
      resolveLinkParts({ keychain: ownKeychain, github: lentGithub, peer: peerService, socket: peerSocket, dir: layout.run });
      // KAI-191: links this Mac keeps to a Kairos on a cluster node, over SSH (M21 section 6.2).
      const linkedPeer = peerService;
      const keepLink = (node: string, enabled: boolean): void => {
        const { link: _was, ...config } = readNodeConfig(layout.support, node);
        writeNodeConfig(layout.support, node, enabled ? { ...config, link: true } : config);
      };
      const links = new NodeLinks({
        dir: layout.run, peerSocket: peerSocket.path, passwords: options.testNodePasswords ?? keychainKeyStore(NODE_PASSWORD_SERVICE), trace,
        spawn: options.testNodeSpawn,
        peer: {
          enabled: () => linkedPeer.enabled,
          hostId: () => linkedPeer.switchView().host_id,
          github: async () => { const g = await linkedPeer.github(false); return g.user_id === null || g.login === null ? null : { login: g.login, id: g.user_id }; },
          far: (hostId) => linkedPeer.far(hostId),
          rescan: () => linkedPeer.rescan(),
        },
      });
      nodeLinksRef = links;
      nodes.useLinks(links, keepLink);
      try {
        for (const node of linkedNodes(layout.support)) links.link(node, false);
      } catch (error) {
        trace("node.links_unreadable", { message: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    }
    resolveObservations(observationSink);
    usage = analytics === null ? null : new analytics.UsageService(opened, {
      newId: () => uuidv7(Date.now()),
      trace: (event, detail) => trace(event, detail),
      ...(statusBridge === null ? {} : { captureStatus: statusBridge.captureStatus }),
    });
    resolveUsage(usage);
    const reader = opened;
    context = createContext({
      support: layout.support, storage: opened, identity: storageIdentity(opened), trace, hintOverflow: options.testContextHintOverflow,
      // KAI-193 L7: no starter files for what another Mac made or this Mac does not keep.
      filesElsewhere: async () => {
        const ids = await reader.query<{ projects: string[]; tasks: string[] }>("sync_files.elsewhere");
        return { projects: new Set(ids.projects), tasks: new Set(ids.tasks) };
      },
    });
    await context.start();
    // Outline 1.5: data.place, data.ensure, context.read and the capture engine, over the same files.
    const usageEvents = analytics === null ? null : await import("@kairos/analytics").catch(() => null);
    const contextService = createContextService({
      files: context.files,
      storage: opened,
      identity: storageIdentity(opened),
      newId: () => uuidv7(Date.now()),
      trace,
      // KAI-088: placement-v1 wired unchanged as the capture classify, provisional while the 97%
      // gate (M6-C1, M6-C2) stays open; receipts carry placement-v1-provisional.
      ...PROVISIONAL_CAPTURE_CLASSIFIER,
      recordUsage: (event) => {
        if (usage === null || usageEvents === null) {
          trace("analytics.dropped", { stream: "usage_events", rows: 1, reason: "unavailable" });
          return;
        }
        usage.usage.record(usageEvents.scopedPlacementEvent(event));
      },
    });
    options.testContextService?.(contextService);
    // KAI-088 lane 3: agent events become P4 capture items (M6 section 4.2), off the agent's path.
    captureFeed = createCaptureFeed({
      submit: () => (item) => contextService.capture(item),
      resolve: storageScopeResolver(opened),
      newId: () => uuidv7(Date.now()),
      trace,
      // KAI-088 decision D1: the typed prompt is stored under capture.store_user_prompts (lane 1).
      // KAI-110 lane 1: a stored prompt then reaches the project's concept record.
      storePrompt: (record) => storeAndRecordConcept(() => contextService.recordUserPrompt(record), record.project_id),
    });
    options.testCaptureFeed?.(captureFeed);
    const { createCoreAgents, readCoreSettings } = await import("./core-agents/index.js");
    // KAI-316: Hybrid Dynamic 3-Tier Scopes store and background steward (gated off by default via Settings scopes.enabled).
    const { createScopeSteward, createScopeStore } = await import("./scopes/index.js");
    const { FILE_REFUSALS_QUERY } = await import("./context/store.js");
    const { LONG_ENTRY_BYTES } = await import("./context/full-notice.js");
    const { OPEN_TASK_STATUSES, isTaskStatus } = await import("@kairos/domain");
    const scopeStore = createScopeStore({ support: layout.support });
    const scopeSteward = createScopeSteward({
      store: scopeStore,
      support: layout.support,
      globalSettings: () => {
        const s = readCoreSettings(layout.support);
        return { enabled: s["scopes.enabled"], autoStructure: s["scopes.auto_structure"] };
      },
      refusals: async (relPath) => (await opened.query<{ refused: number }>(FILE_REFUSALS_QUERY, { path: relPath, room: LONG_ENTRY_BYTES })).refused,
      tasks: async (projectId) => {
        const rows = [];
        for (let after: string | null = null; ;) {
          const page = await storageIdentity(opened).tasksAfter(projectId, after, 500);
          for (const t of page) {
            rows.push({
              taskKey: t.key,
              title: t.title,
              ...(t.summary === null ? {} : { summary: t.summary }),
              paths: [],
              updatedAt: t.updated_at,
              isOpen: isTaskStatus(t.status) && OPEN_TASK_STATUSES.includes(t.status),
            });
          }
          if (page.length < 500) break;
          after = page[page.length - 1]!.task_id;
        }
        return rows;
      },
      trace,
    });
    coreAgents = createCoreAgents({
      support: layout.support,
      identity: storageIdentity(opened),
      mutate: (type, body, role) => setupSource.mutate(type, body, role),
      place: (body, role) => contextService.place(body, role),
      scopes: {
        load: (projectId) => scopeStore.load(projectId),
        onFactPlaced: (projectId) => scopeSteward.schedule(projectId),
      },
      storePrompt: (record) => storeAndRecordConcept(() => contextService.recordUserPrompt(record), record.project_id), // KAI-110 lane 1
      // KAI-110 lane 1: a New Task prompt with no agent session goes to the concept record directly.
      taskPrompt: (prompt) => conceptRecorder?.schedule(prompt.project_id, [livePrompt({ taskKey: prompt.task_key, text: prompt.text, receivedAt: prompt.received_at, truncated: prompt.truncated, source: "new task", launch: prompt.launch })]),
      newId: () => uuidv7(Date.now()),
      trace,
      env: process.env,
      recordUsage: (event) => usage?.usage.record(event),
      cooldowns,
      ...(options.testCoreAgentCall === undefined ? {} : { call: options.testCoreAgentCall }),
    });
    resolveCoreAgents(coreAgents);
    contextServiceRef = contextService;
    resolveContextService(contextService);
    const filesApi = await import("./files-api/index.js");
    // KAI-091 lane 9: file.diff runs read-only Git through the same binary the launch runtime uses.
    const gitApi = await import("@kairos/git");
    const diffGit = filesApi.cliDiffGit(new gitApi.Git({ gitPath: options.gitPath ?? process.env["KAIROS_GIT"] ?? locateGit(), env: gitApi.gitChildEnvironment(process.env, {}, null) }));
    // KAI-241: file.repo_status may fetch origin, so its Git reaches the SSH agent, as workspace.fetch's does.
    const repoGit = new gitApi.Git({ gitPath: options.gitPath ?? process.env["KAIROS_GIT"] ?? locateGit(), env: gitApi.gitChildEnvironment(process.env, {}, process.env["SSH_AUTH_SOCK"] ?? null) });
    // KAI-295: the task cleaner. It reads each project's main branch for commits that name a task.
    const { createTaskCleaner } = await import("./core-agents/cleaner.js");
    resolveTaskCleaner(createTaskCleaner({
      support: layout.support,
      identity: storageIdentity(opened),
      // KAI-317: a task it archives loses its worktrees at once, and Undo brings them back, as for the user's own task.update.
      mutate: async (type, body, role) => {
        const updated = (await setupSource.mutate(type, body, role)) as Record<string, unknown>;
        return cleanupKsp?.afterTaskUpdate(updated, body, role) ?? updated;
      },
      commits: async (projectId) => {
        const root = await opened.query<{ repository?: { primary_path: string; integration_ref?: string } | null } | null>(filesApi.FILES_ROOT_QUERY, { kind: "repository", project_id: projectId, machine_id: installId });
        if (root?.repository == null) return [];
        const log = await repoGit.run(["log", "--max-count=4000", "--since=120.days", "--no-show-signature", "--format=%cs %s", root.repository.integration_ref ?? "refs/heads/main", "--"], { cwd: root.repository.primary_path, read: true, env: { ...filesApi.READ_ENV } });
        return log.code === 0 ? log.stdout.split("\n").filter((line) => line !== "") : [];
      },
      scheduled: async (projectId) => {
        const { schedules: rows } = await opened.query<{ schedules: { task_id: string; state: string }[] }>("schedule.list", { task_id: null, project_id: projectId, limit: 1000, runs_limit: 0, now: Date.now() });
        return new Set(rows.filter((s) => s.state === "pending" || s.state === "claimed").map((s) => s.task_id));
      },
      newId: () => uuidv7(Date.now()),
      env: process.env,
      trace,
      recordUsage: (event) => usage?.usage.record(event),
      cooldowns,
      ...(options.testCoreAgentCall === undefined ? {} : { call: options.testCoreAgentCall }),
    }));
    resolveFiles(filesApi.createFilesService({ resolver: filesApi.storageRootResolver(opened, { support: layout.support, machineId: installId }), storage: opened, trace, git: diffGit, repoGit,
      // KAI-193 L3: a large synced file arrives when it is first opened.
      beforeRead: (path) => syncFiles?.ensureLocal(path) ?? Promise.resolve(),
      ...(options.filesOpenPath === undefined ? {} : { openPath: options.filesOpenPath }) }));
    // KAI-122 lane I: LaTeX to PDF with Tectonic (an external process), cached under <support>/cache/latex.
    const latexApi = await import("./latex/index.js");
    resolveLatex(latexApi.createLatexService({ resolver: filesApi.storageRootResolver(opened, { support: layout.support, machineId: installId }), cacheDir: `${layout.support}/cache/latex`, trace }));
    // KAI-115: the M7 library (docs/modules/m7-library.md).
    // Resources belong to projects and modules; the development store names a task's module and its design file.
    const library = libraryApi.createLibraryService({ support: layout.support, storage: opened, codes: STORAGE_CODES, appVersion: options.version, newId: () => uuidv7(), trace, development });
    void library.start();
    resolveLibrary(library);
    // KAI-116: the M19 canvas. Mutations reuse the generic files receipt; Save and Finish commits
    // through library.commit (KAI-115) when that handler is registered.
    const canvasApi = await import("./canvas/index.js");
    const { createReceipted } = await import("./development/tools/receipts.js");
    // KAI-119: the loopback browser editor runs the bound canvas's rows as the desktop would:
    // registry schema check, readiness for Mutations, then the registered handler.
    const canvasDispatch = async (type: string, body: Record<string, unknown>): Promise<{ ok: true; body: object } | { ok: false; error: KspErr }> => {
      const row = ksp.registry.lookup(type, body);
      const entry = handlers.get(type);
      if (row === undefined || entry === undefined) return { ok: false, error: kspError("E_UNKNOWN_TYPE", `unknown request type ${type}`) };
      if ((row.class === "Mutation" || row.class === "Control") && state !== "ready") return { ok: false, error: kspError("E_NOT_READY", "kairosd is not ready; reads work, writes do not") };
      const violation = ksp.registry.validateBody(type, "request", body);
      if (violation !== null) return { ok: false, error: kspError("E_SCHEMA", `${type} body does not match its schema`, { pointer: violation.pointer, keyword: violation.keyword }) };
      const request = { connectionId: 0, socket: null, role: "desktop", capabilities: new Set<string>(), binding: null, readonly: false, remote: null } as unknown as RequestContext;
      try {
        return { ok: true, body: await entry.handler(request, body) };
      } catch (error) {
        return { ok: false, error: error instanceof KspFailure ? error.error : kspError("E_INTERNAL", (error as Error).message) };
      }
    };
    canvasRef = canvasApi.createCanvasService({
      support: layout.support,
      storage: opened,
      receipted: createReceipted(opened),
      library: canvasApi.registryLibrarySink(handlers, () => uuidv7(Date.now())),
      trace,
      browser: () => canvasBrowser!.ensure(),
      ...(options.canvasOpenUrl === undefined ? {} : { openUrl: options.canvasOpenUrl }),
    });
    canvasBrowser = new canvasApi.CanvasBrowserServer({ support: layout.support, service: canvasRef, dispatch: canvasDispatch, trace });
    resolveCanvas(canvasRef);
    // KAI-298: the vault. Values live encrypted in <support>/vault, never in kairos.db; mutations
    // reuse the generic files receipt with values and passwords left out of the input hash.
    const vaultApi = await import("./vault/index.js");
    vaultRef = vaultApi.createVaultService({
      support: layout.support,
      storage: opened,
      keyStore: vaultApi.defaultKeyStore({ support: layout.support, supportOverridden: options.supportOverridden }),
      receipted: createReceipted(opened),
      machineId: installId,
      trace,
      notify: async ({ task_id, title, body, agent }) => {
        const source = await attentionReady;
        try {
          await source.notify({ command_id: uuidv7(), task_id, title, body }, agent === null ? "desktop" : "hook", agent);
        } catch (error) {
          // An agent record that is gone (ended, cleaned up) still leaves the notice on its task.
          if (agent === null || (error as KspFailure).error?.code !== "E_NOT_FOUND") throw error;
          await source.notify({ command_id: uuidv7(), task_id, title, body }, "desktop", null);
        }
        eventHub?.notify();
        return true;
      },
      ...(options.testVault === undefined ? {} : options.testVault),
    });
    resolveVault(vaultRef);
    // KAI-340: project archive, restore, and permanent deletion service + startup recovery.
    const lifecycleApi = await import("./project-lifecycle/index.js");
    projectLifecycleRef = new lifecycleApi.ProjectLifecycleService({
      support: layout.support,
      storage: {
        query: (name, params) => opened.query(name, params),
        apply: async (name, args) => {
          const out = await opened.apply(name, args);
          return { result: out.result };
        },
      },
      terminateSession: async (agent) => {
        if (launch === null) return;
        await launch.terminator.terminate(
          { command_id: uuidv7(Date.now()), session_id: agent.session_id, runtime_epoch: agent.runtime_epoch, grace_ms: 5000 },
          "kairosd",
        );
      },
      onChanged: () => {
        eventHub?.notify();
      },
      trace: (event, detail) => trace(event, detail ?? {}),
    });
    resolveProjectLifecycle(projectLifecycleRef);
    await projectLifecycleRef.recoverTransient().catch((error: unknown) => {
      trace("project_lifecycle.recovery_failed", { error: (error as Error).message });
    });
    // KAI-110 lane 1: the concept recorder and the development service, over the store built above.
    const { readBooleanSetting, STORE_PROMPTS_SETTING } = await import("./context/placement.js");
    conceptRecorder = developmentApi.createConceptRecorder({
      store: development,
      storage: opened,
      support: layout.support,
      storePrompts: () => {
        try {
          return readBooleanSetting(layout.support, STORE_PROMPTS_SETTING);
        } catch {
          return false; // a malformed settings file means off, as for every other prompt copy
        }
      },
      trace,
    });
    const developmentService = developmentApi.createDevelopmentService({ store: development, storage: opened, machineId: installId, trace, concept: conceptRecorder });
    resolveDevelopment(developmentService);
    // KAI-110 lane 5: the Focus Queue import (master plan C2). It reads Focus Queue only when called;
    // a rehearsal opens storage on a copy in a temporary support root with the same modules.
    resolveDevelopmentFq(developmentApi.createFqImportService({
      support: layout.support,
      fqSupport: process.env["KAIROS_FQ_SUPPORT"] ?? developmentApi.FQ_SUPPORT_DEFAULT,
      store: development,
      storage: opened,
      machineId: installId,
      gitPath: options.gitPath ?? locateGit(),
      env: process.env,
      trace,
      openRehearsal: (supportDir) => openStorage({
        supportDir,
        lock: { path: `${supportDir}/run/kairosd.lock`, acquiredAt: Date.now() },
        appVersion: options.version,
        handlerModules: storageHandlerModules,
        syncCapture: captureSpecs(),
        ...(options.migrationsDir === undefined ? {} : { migrationsDir: options.migrationsDir }),
      }),
    }));
    developmentWatcher = await developmentApi.startDevelopmentWatcher({ storage: opened, reconcile: (projectId) => developmentService.reconcileProject(projectId), trace });
    // KAI-110 lane 2: the background steward (placement model, usage source `development`), agent
    // contracts, the guideline install, and the project map, over lane 1's store.
    const developmentToolsApi = await import("./development/tools/host.js");
    developmentTools = developmentToolsApi.createDaemonDevelopmentTools({
      support: layout.support, storage: opened, identity: storageIdentity(opened), machineId: installId, env: process.env,
      newId: () => uuidv7(Date.now()), store: development, discoverModuleFiles: developmentApi.discoverModuleFiles,
      tickets: (projectId) => developmentService.tickets(projectId), trace, cooldowns,
      ...(options.testDevelopmentModel?.run === undefined ? {} : { run: options.testDevelopmentModel.run }),
      ...(options.testDevelopmentModel?.resolve === undefined ? {} : { resolve: options.testDevelopmentModel.resolve }),
      recordUsage: (event) => {
        if (usage === null) trace("analytics.dropped", { stream: "usage_events", rows: 1, reason: "unavailable" });
        else usage.usage.record(event);
      },
    });
    developmentTools.start();
    resolveDevelopmentTools(developmentTools);
    // KAI-117: reports. Runs left `running` by an exit end `interrupted`; missed schedules run once.
    if (reportsApi !== null) {
      try {
        const { createReportsService } = await import("./reports/service.js");
        // The transcript scan needs @kairos/analytics; without it user reports say so in provenance.
        const transcripts = usageEvents === null ? null : (await import("./reports/transcripts.js")).reportTranscripts(usageEvents, opened);
        reports = createReportsService({
          transcripts,
          storage: opened,
          support: layout.support,
          newId: () => uuidv7(Date.now()),
          kairosVersion: options.version,
          trace,
          ...(options.testReports === undefined ? {} : options.testReports),
        });
        await reports.start();
      } catch (error) {
        trace("reports.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
        reports = null;
      }
    }
    resolveReports(reports);
    // KAI-128: schedules. Built here with storage; started only once kairosd is ready (step 10).
    try {
      const { createScheduleService } = await import("./schedule/service.js");
      // KAI-246: this Mac's heavy builds. Only the user's own kairosd reads the real queue: a test or
      // drill daemon (its own support folder) has none unless it names one.
      const buildsDir = options.testBuildsDir ?? (layout.support === defaultSupport() ? buildCacheDir() : null);
      const buildQueue = buildsDir === null ? null : createBuildSource({
        dir: buildsDir,
        owners: (query) => opened.query("schedule.build_owners", query),
        changed: () => {
          void opened.apply("schedule.builds_changed", {}).then(() => eventHub?.notify(), (error: unknown) => trace("schedule.builds_event_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }));
        },
      });
      builds = buildQueue;
      schedules = createScheduleService({
        builds: buildQueue === null ? null : () => buildQueue.list(),
        storage: opened,
        trace,
        live: () => state === "ready",
        notify: () => eventHub?.notify(),
        // KAI-156: command schedules record their output here with script(1), one log per run.
        commandLogDir: `${layout.support}/schedules/logs`,
        // The provider path of session.create, as `kairos session create --task` sends it (role cli).
        createSession: async (body) => (await sessionCreate(body, "cli")) as Record<string, unknown>,
        optionWarnings: async (provider, launchOptions) => (await launch?.pipeline.optionWarnings(provider, launchOptions)) ?? [],
        hooksOff: agentHooksOff,
        recordPrompt: async ({ task_id, agent_id, prompt }) => {
          // Best effort, as the CLI does after a launch: the prompt reaches the task placement agent.
          // The schedule's title already names the agent, so only its description is asked for.
          await (await coreAgentsReady).record({ command_id: uuidv7(Date.now()), task_id, agent_id, prompt, task_created: false, name_agent: ["description"] }, "cli");
        },
        deliver: async (request) => {
          const key = { session_id: request.session_id, runtime_epoch: request.runtime_epoch };
          trace("schedule.deliver_wait", { schedule_id: request.schedule_id, ...key, provider: request.provider, mode: request.mode, signal: readinessFor(request.provider, request.mode) });
          const result = await deliverPrompt(key, request.text, {
            scheduleId: request.schedule_id,
            ready: deliveryReady(key, request.provider, request.mode),
            authorize: request.authorize,
            ...(request.starting === undefined ? {} : { starting: request.starting }),
            readyTimeoutMs: request.mode === "launch" ? LAUNCH_READY_TIMEOUT_MS : DELIVERY_READY_TIMEOUT_MS,
            ...(readinessFor(request.provider, request.mode) === "kimi_input_box" ? { pollMs: LAUNCH_POLL_MS } : {}),
            ...(request.stop_at_draft === true ? { stopAtDraft: true } : {}),
          });
          // KAI-240: Copilot, Gemini and Antigravity are ready only at an empty prompt, so a draft there reads as not ready.
          if (result.outcome === "not_sent" && result.reason === NOT_READY_REASON && ["copilot", "gemini", "antigravity", "openrouter", "grok", "opencode"].includes(request.provider) && typedInput.pending(keyId(key))) {
            const row = await opened.query<{ epoch: number; state: string } | null>("session.get", { session_id: key.session_id }).catch(() => null);
            if (row?.epoch === key.runtime_epoch && row.state === "waiting_input") return { outcome: "not_sent", reason: DRAFT_REASON };
          }
          return result;
        },
        ...(options.testSchedules === undefined ? {} : options.testSchedules),
      });
      options.testScheduleService?.(schedules);
      options.testDeliverPrompt?.(deliverPrompt);
    } catch (error) {
      trace("schedule.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      schedules = null;
    }
    resolveSchedules(schedules);
    // KAI-130: QChat. Settings are read again for every turn; the provider and `kairos` are found
    // the way launches find them (login shell, then common folders).
    try {
      const qchatApi = await import("./qchat/service.js");
      const { processRunner } = await import("./qchat/runner.js");
      const { readCoreSettings, permissionDefault, qchatModel, qchatOrchestratorColor, qchatOrchestratorPermission } = await import("./core-agents/settings.js");
      const { resolveBinary, providerProgram } = await import("./launch/resolve-binary.js");
      const { sendEscalations } = await import("./notifications/index.js");
      const { QCHAT_WATCH } = await import("@kairos/domain/qchat");
      const tools = developmentTools;
      const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
      qchat = qchatApi.createQChatService({
        support: layout.support,
        storage: opened,
        identity: storageIdentity(opened),
        contract: async (projectId) => (await tools?.launchContract(projectId, "orchestrator"))?.text || null,
        settings: () => {
          const current = readCoreSettings(layout.support);
          const model = qchatModel(current);
          const orchestrator = qchatModel(current, "orchestrator");
          return {
            ...model, auto_clear_minutes: current["qchat.auto_clear_minutes"], permission: permissionDefault(current, model.provider),
            provider_order: current["models.provider_order"],
            permissionFor: (provider) => permissionDefault(current, provider),
            // KAI-154: the Orchestrator's own model and switches. KAI-165: its own permission mode, bypass by default.
            orchestrator: {
              ...orchestrator, permission: qchatOrchestratorPermission(current),
              watch: current["qchat.orchestrator.watch"], quiet: current["qchat.orchestrator.quiet"], color: qchatOrchestratorColor(current),
            },
          };
        },
        cooldowns,
        values: () => {
          const { malformed: _malformed, ...values } = readCoreSettings(layout.support);
          return values;
        },
        // KAI-154: a watch turn reads each stopped agent's screen from kairosd's own M3 snapshot.
        screen: async (agent) => {
          if (agent.runtime === null || !host || hostLink !== "attached") return null;
          try {
            const rows = await readScreen({ session_id: agent.runtime.session_id, runtime_epoch: agent.runtime.runtime_epoch });
            while (rows.length > 0 && rows.at(-1) === "") rows.pop();
            let text = rows.slice(-QCHAT_WATCH.screenRows).join("\n");
            if (text.length > QCHAT_WATCH.screenChars) text = text.slice(-QCHAT_WATCH.screenChars);
            return text;
          } catch {
            return null;
          }
        },
        approvals: async () => (state === "ready" && host && hostLink === "attached" ? approvals.list() : null),
        notify: (escalations) => { void sendEscalations(layout.support, escalations, trace); },
        runner: processRunner,
        // KAI-154: turns run the CLI of this kairosd's own runtime when it has one, else PATH's. KAI-301: map antigravity -> agy.
        resolve: (name) => (name === "kairos" ? qchatApi.runtimeCli(process.argv[1], executableFile) : null) ?? resolveBinary(providerProgram(name), process.env),
        env,
        trace,
        // KAI-180: each turn's prompt and reported tokens, for Token analytics' QChat section.
        recordUsage: (event) => {
          if (usage === null) trace("analytics.dropped", { stream: "usage_events", rows: 1, reason: "unavailable" });
          else usage.usage.record(event);
        },
        ...(options.testQChat === undefined ? {} : options.testQChat),
      });
    } catch (error) {
      trace("qchat.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      qchat = null;
    }
    resolveQChat(qchat);
    resolveCompletion(createCompletionHandler({
      storage: opened,
      support: layout.support,
      inspect: async (workspaceId) => {
        const view = await launch?.inspectWorkspace(workspaceId);
        return view ? { head_oid: view.head_oid, base_oid: view.base_oid, ahead: view.ahead, behind: view.behind, dirty: view.dirty } : null;
      },
      // The capture feed (KAI-088 lane 3): the claimed outcome as an agent event, origin agent.
      capture: (completion) => captureFeed?.report(
        { task_key: completion.task_key, project_id: completion.project_id, agent_id: completion.agent_id },
        completion.claimed_outcome,
        `completion:${completion.completion_id}`,
      ),
      observer: observationSink,
      trace,
    }));
    sessions = loadSessions(layout.sessions);
    const hostPort = (connection: HostConnection): HostPort => ({
      spawn: async (body) => {
        const key = { session_id: String(body["session_id"]), runtime_epoch: Number(body["runtime_epoch"]) };
        spawning.set(keyId(key), []);
        let res: Awaited<ReturnType<HostConnection["request"]>> | undefined;
        try {
          res = await connection.request("pty.spawn", body, hostRequestTimeoutMs);
          return res;
        } finally {
          spawnAnswered(key, res?.ok === true ? res.body["history_through_seq"] : undefined);
        }
      },
      terminate: (body) => connection.request("pty.terminate", body),
      list: async (timeoutMs = hostRequestTimeoutMs) => {
        const res = await connection.request("session.list", {}, timeoutMs);
        return res.ok ? (res.body["sessions"] as HostSummary[]) : null;
      },
      maxSessions: maxSessionsFrom(connection.welcome),
    });
    const coreSettings = await import("./core-agents/settings.js");
    launch = new LaunchRuntime({
      storage: opened,
      installId,
      runtimesDir: `${layout.support}/runtimes`,
      supportDir: layout.support,
      socketPath: endpoint.path,
      // KAI-110 lane 1: Focus Queue's development-process brief lines follow the selected context.
      // KAI-110 lane 2: then the launch role's signed agent contract (Essentials, capped).
      // KAI-124: Kairos's brief leads every launch; an orchestrator also gets the built-in rules. The
      // role is explicit, else the task placement model's recorded answer, else the first prompt's.
      context: (await import("./development/tools/launch.js")).withDevelopmentContract(
        developmentApi.withDevelopmentBrief(
          createLaunchContextSource(context.files, undefined, {
            enabled: () => coreSettings.readCoreSettings(layout.support)["scopes.enabled"],
            load: (projectId) => scopeStore.load(projectId),
          }),
          (projectId) => development.load(projectId),
          layout.support,
          trace,
          (projectId) => development.keyAliases(projectId),
        ),
        () => developmentTools,
        { support: layout.support, recordedRole: (agentId) => coreAgents?.agentRole(agentId) ?? null, roleContext, trace,
          structuredOutput: () => coreSettings.readCoreSettings(layout.support)["output.structured"] }),
      recordRole: async (launched) => { await opened.apply("agent.launch_role", launched); eventHub?.notify(); },
      usage: usageAdapter,
      ...(statusBridge === null ? {} : { statusObserver: observationSink }),
      host: async ({ start }) => hostPort(start ? await ensureHost() : requireHost()),
      publish: (read) => {
        // The host already reported this generation's exit, so a row that says otherwise is older.
        const exit = ["exited", "failed"].includes(read.state) ? undefined : exits.get(keyId(read));
        const record: SessionRecord = exit === undefined ? read : { ...read, state: "exited", exit };
        const at = sessions.sessions.findIndex((r) => r.session_id === record.session_id && r.runtime_epoch === record.runtime_epoch);
        if (at === -1) sessions.sessions.push(record);
        else sessions.sessions[at] = { ...record, receipts: sessions.sessions[at]!.receipts };
        if (exit !== undefined) save(); // Sends the exit to SQLite again: it drops one that comes before host_running.
        publishState(record);
      },
      trace,
      newId: uuidv7,
      lifecycle: options.launchLifecycle ?? observationSink,
      suspended: (ref) => restartEngine?.isSuspended(ref) === true, // KAI-159 D4
      ...(options.gitPath === undefined ? {} : { gitPath: options.gitPath }),
      ...(options.launchWaitMs === undefined ? {} : { waitMs: options.launchWaitMs }),
    });
    // Remote commands share the launch pipeline's repository mutex (M9 section 4.1 rule 7). A remote
    // operation a stopped kairosd left open ends failed with an "outcome unknown" receipt; nothing reruns.
    const remote = createRemoteSource({ storage: opened, installId, gitPath: options.gitPath ?? DEFAULT_GIT, env: process.env, mutex: launch.repoMutex, trace });
    const recoveredRemote = await remote.recover();
    if (recoveredRemote > 0) trace("workspace.remote_recover", { operations: recoveredRemote });
    resolveRemote(remote);
    sessions.sessions.push(...(await launch.load({ settledOnly: true })));
    // M8 section 8.3: every 30 s, head_seq from the host for agents whose best source is process.
    heuristicSampler = new HeuristicSampler({ sink: observationSink, list: async () => {
      if (host === null) return null;
      const res = await host.request("session.list", {});
      return res.ok ? (res.body["sessions"] as Array<{ session_id: string; runtime_epoch: number; state: string; head_seq?: unknown }>) : null;
    }, trace });
    heuristicSampler.start();
    const macTrash = systemTrash();
    cleanup = new CleanupRuntime({
      storage: opened,
      git: launch.git,
      mutex: launch.repoMutex,
      installId,
      newId: uuidv7,
      trace,
      // Spike records (generic sessions with an explicit cwd) are not in SQLite; their live cwds also refuse a worktree.
      // Durable sessions are judged from SQLite, never from their in-memory mirror, which can lag an instant exit.
      liveCwds: () => sessions.sessions.filter((r) => r.durable !== true && (r.state === "starting" || r.state === "running" || r.state === "terminating")).map((r) => r.cwd),
      // Lane C (M9 sections 7.6 and 13, HR1: C): work integrated into the last fetched origin
      // integration branch counts too, and an opted-in repository's integrated branches are also
      // deleted on origin, lease-guarded, after the cleanup commits. The preview shows that step.
      integrationTargets: (repo) => integrationTargets(repo),
      remoteStep: (repo, branch) => remote.remoteStep(repo.id, branch),
      afterLocalRetire: (result) => remote.afterLocalRetire(result),
      // KAI-159 D2: kairos-pty records under <support>/recordings (next to run/pty.token); a closed task keeps 2 MiB per session.
      recordingsDir: `${layout.support}/recordings`,
      // KAI-189 D6: a completed task's integration is judged after a fetch of origin, when reachable.
      refresh: (repo) => remote.refreshIntegration(repo),
      ...(macTrash === undefined ? {} : { trash: macTrash }),
    });
    cleanupKsp = cleanupKspSource(cleanup, uuidv7);
    // KAI-193 L1 (M21): the sync engine. Capture already runs in the writer; the engine records
    // pre-0024 rows, backfills repositories.origin_url from Git in the background, and waits for
    // L2's peer links. A task resolved on another Mac cleans this Mac's own worktrees (KAI-189).
    try {
      const syncApi = await import("./sync/engine.js");
      const { systemKeyStore } = await import("./sync/host-key.js");
      const cleanupRuntime = cleanup;
      // M21 section 9: only sync.project.add reaches the installer, with the repositories and folders
      // a person chose; syncing, joining and starting never clone.
      const { GhRepoInstaller } = await import("./remote/peer/repo-installer.js");
      const { kairosdGh } = await import("./remote/peer/github.js");
      const installEnv = options.testInstallerEnv ?? process.env;
      const installGit = new Git({ gitPath: options.gitPath ?? locateGit(), env: gitChildEnvironment(process.env, {}, null) });
      const installer = new GhRepoInstaller({
        catalog: {
          sourceRepositories: async (projectId) => {
            const { projects } = await opened.query<{ projects: { project_id: string; hosts: { repositories: { origin_url: string; path: string | null }[] }[] }[] }>("sync.catalog");
            const [own, ...others] = projects.find((p) => p.project_id === projectId)?.hosts ?? [];
            return [...others, ...(own === undefined ? [] : [own])].flatMap((h) => h.repositories.flatMap((r) => (r.path === null ? [] : [{ origin_url: r.origin_url, path: r.path }])));
          },
          localRepositories: async () => (await opened.query<{ rows: { origin_url: string | null; path: string }[] }>("sync.local_repositories")).rows,
          addRepository: async (projectId, path) => {
            // Agents start from the integration branch: main, else the branch the clone is on (a default branch with another name).
            const main = await installGit.refOid(path, "refs/heads/main");
            const head = main !== null ? "" : (await installGit.run(["symbolic-ref", "--quiet", "HEAD"], { cwd: path, read: true })).stdout.trim();
            const integration = head !== "" && (await installGit.refOid(path, head)) !== null ? { integration_ref: head } : {};
            await setupSource.mutate("project.add_repository", { command_id: uuidv7(Date.now()), project_id: projectId, path, ...integration }, "desktop");
          },
        },
        gh: () => kairosdGh(installEnv),
        git: installGit,
        ...(installEnv["HOME"] === undefined ? {} : { home: installEnv["HOME"] }),
      });
      syncEngine = new syncApi.SyncEngineImpl({
        storage: opened,
        appVersion: options.version,
        installer,
        activeHostIds: () => peerService?.currentHostIds() ?? null,
        ...(options.testAddAnswerMs === undefined ? {} : { addAnswerMs: options.testAddAnswerMs }),
        keyStore: ownKeychain ?? systemKeyStore(),
        trace: (event, detail) => trace(event, detail ?? {}),
        originUrlOf: syncApi.gitOriginUrl(options.gitPath ?? locateGit()),
        taskClosed: (taskId) => void cleanupRuntime.cleanupTask(taskId, "kairosd", uuidv7, UUID_V7).catch((error: unknown) => trace("sync.cleanup_failed", { task_id: taskId, message: String((error as Error)?.message ?? error).slice(0, 300) })),
        taskReopened: (taskId) => void cleanupRuntime.restoreTask(taskId).catch((error: unknown) => trace("sync.cleanup_failed", { task_id: taskId, message: String((error as Error)?.message ?? error).slice(0, 300) })),
        projectLifecycleChanged: (projectId, nextState) => void projectLifecycleRef?.handlePeerStateChange(projectId, nextState).catch((error: unknown) => trace("sync.project_lifecycle_failed", { project_id: projectId, state: nextState, message: String((error as Error)?.message ?? error).slice(0, 300) })),
      });
      await syncEngine.start();
    } catch (error) {
      trace("sync.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      syncEngine = null;
    }
    resolveSync(syncEngine);
    // KAI-193 L3: file sync (M21 section 7), built when the sync engine exists; it does nothing while
    // `sync.enabled` (L2's peer_settings) is off. Rebuilt indexes: a written file is a context-files hint.
    // The engine is L1's (built just above); the peer service is L2's (links plus the two settings).
    const filesEngine = options.testSyncFiles?.engine ?? syncEngine;
    const syncPeer: SyncFilesPeer | null = options.testSyncFiles?.peer ?? peerService;
    if (filesEngine !== null) {
      try {
        const syncFilesApi = await import("./sync/files/service.js");
        syncFiles = new syncFilesApi.SyncFilesService({
          support: layout.support,
          storage: opened,
          engine: filesEngine,
          links: syncPeer?.links ?? null,
          enabled: () => syncPeer?.syncSettings().enabled ?? false,
          keepAllEvidence: () => syncPeer?.syncSettings().keep_all_evidence ?? false,
          ...(syncPeer === null ? {} : { onSettings: (cb: () => void) => syncPeer.onSettings(cb) }),
          reindex: (relative) => context?.files.hint(relative),
          trace,
          ...(options.testSyncFiles?.manual ? { manual: true } : {}),
        });
        options.testSyncFiles?.onService?.(syncFiles);
      } catch (error) {
        trace("sync.files.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
        syncFiles = null;
      }
    }
    resolveSyncFiles(syncFiles === null ? null : { service: syncFiles, storage: opened, codes: STORAGE_CODES });
    step(4, "load_records", "ok", { sessions: sessions.sessions.length, storage: "open" });
    // Open launches need the host's report (M1 section 7 rows 13 and 14), so they recover after step 6.
    step(5, "journal", "deferred", { reason: "agent.launch recovery runs after the host link (step 7)" });
    // Step 6: connect to the PTY host and adopt. A host never starts here (section 6.2, on demand only).
    const probe = await probeHost(hostPath);
    let adopted = false;
    if (probe === "answered") {
      try {
        await attachHost("adopt");
        adopted = true;
      } catch (error) {
        const refused = refusedByHost(error);
        if (refused && (error as { hostError?: { code?: string } }).hostError?.code === "E_PROTOCOL_MAJOR") {
          hostLink = "readonly"; // M1 section 6.1 and 6.4 rule 4.
        }
        // A host answered, so it is not absent: section 7 rows 6 and 10 do not apply (review S1).
        trace("attention.host_unadoptable", { message: (error as Error).message, host_error: refused?.details ?? null, records: "unchanged" });
      }
    }
    step(6, "host_link", hostLink, { probe, adopted });
    // Step 7: reconcile sessions only. With a host, step 6 already applied section 7; a host
    // that answered but could not be adopted leaves every record as it was.
    const changed = probe === "refused" ? reconcileWithoutHost(sessions) : 0;
    if (changed > 0) {
      save();
    }
    const recovered = await launch.recover();
    // KAI-233: resumes an older kairosd stored as failed launches go back to sleeping, before any client reads them.
    const repaired = ((await opened.apply("restart.repair_refused_resumes", {})).result as { repaired: string[] }).repaired;
    if (repaired.length > 0) trace("restart.repaired_refused_resumes", { sessions: repaired });
    // M9 section 6.3: open cleanups resume forward, open purges resume, after launches settle.
    const cleanupRecovered = await cleanup.recover();
    sessions.sessions = [...sessions.sessions.filter((r) => r.durable !== true), ...(await launch.load())];
    step(7, "reconcile", "ok", { changed, launches_recovered: recovered.length, cleanups_recovered: cleanupRecovered.executes, purges_recovered: cleanupRecovered.purges });
    if (options.testNoContextWatch) {
      step(8, "watchers", "skipped", { reason: "test hook" });
    } else {
      stopContextWatch = context.watch();
      step(8, "watchers", "ok", { watching: "context files" });
    }
    if (syncFiles !== null) {
      syncFiles.start(); // KAI-193 L3: no I/O until sync.enabled is on
    }
    // Step 9: summary, then ready.
    state = "ready";
    step(9, "ready", "ok", { sessions: sessions.sessions.length, host_link: hostLink, controller_epoch: epoch });
    broadcast({ type: "daemon.state", body: { state: "ready", daemon_epoch: epoch } });
    // Step 10: finished tasks the trigger missed, stray worktrees, then the old trash; again once a day (M9 section 6.4).
    // KAI-189: one sweep at a time; a request during a sweep runs once more after it.
    let sweeping = false;
    let sweepAgain = false;
    const runSweep = () => {
      const active = cleanup;
      if (active === null || state !== "ready") return;
      if (sweeping) {
        sweepAgain = true;
        return;
      }
      sweeping = true;
      void active.sweep({ uuid: uuidv7, pattern: UUID_V7 }).then(
        (out) => {
          trace("cleanup.swept", out);
        },
        (error: unknown) => trace("cleanup.sweep_failed", { message: (error as Error).message }),
      ).finally(() => {
        sweeping = false;
        if (sweepAgain) {
          sweepAgain = false;
          runSweep();
        }
      });
    };
    // KAI-189 D5, KAI-317: after an agent exits, its finished task's worktree cleanup runs once the exit has settled.
    let requested: NodeJS.Timeout | null = null;
    requestCleanupSweep = () => {
      if (requested !== null) return;
      requested = setTimeout(() => { requested = null; runSweep(); }, CLEANUP_AFTER_EXIT_MS);
      requested.unref();
    };
    runSweep();
    purgeTimer = setInterval(runSweep, 24 * 3_600_000);
    purgeTimer.unref();
    step(10, "deferred_cleanup", "ok", { sweep: "started", interval_hours: 24 });
    // KAI-231: auto-clear task notices (`kairos notify`) after their configured delay (default 3 days after viewed).
    if (opened !== null) {
      const noticeStore = opened;
      const runNoticeSweep = async () => {
        if (state !== "ready") return;
        try {
          const { readNotifySettings } = await import("@kairos/domain/notifications");
          const { readSettingsObject } = await import("./core-agents/settings.js");
          const ns = readNotifySettings(readSettingsObject(layout.support));
          const outcome = await noticeStore.apply("attention.sweep_notices", {
            enabled: ns["notify.auto_clear.enabled"],
            default_minutes: ns["notify.auto_clear.minutes"],
            require_viewed: ns["notify.auto_clear.require_viewed"],
          });
          const res = outcome.result as { cleared?: number; attention_ids?: string[] } | null;
          if (res && (res.cleared ?? 0) > 0) {
            trace("attention.notices_auto_cleared", { cleared: res.cleared, attention_ids: res.attention_ids });
            eventHub?.notify();
          }
        } catch (error) {
          trace("attention.notice_sweep_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) });
        }
      };
      void runNoticeSweep();
      noticeSweepTimer = setInterval(() => void runNoticeSweep(), 60_000);
      noticeSweepTimer.unref();
    }
    // Outline 2.4 (P8), KAI-317: one daily online backup while the setting is on, plus the retention sweep, off the startup path.
    if (storage !== null) {
      const backupStorage = storage;
      backupSchedule = startBackupSchedule({
        support: layout.support,
        storage: backupStorage,
        trace,
        growth: () => (backupStorage as Storage).query<Record<string, number>>("launch.storage_growth", {}),
        live: () => state === "ready",
        enabled: () => options.testBackupsEnabled ?? coreSettings.readCoreSettings(layout.support)["backups.enabled"],
        ...(options.testBackupFirstDelayMs === undefined ? {} : { firstDelayMs: options.testBackupFirstDelayMs }),
      });
      options.testBackupSchedule?.(backupSchedule);
    }
    // KAI-128: scheduled launches and resumes fire only now, after launch recovery and ready. start()
    // catches its own errors; the catch here is a second guard so nothing escapes into startup.
    builds?.start(); // KAI-246
    void schedules?.start().catch((error: unknown) => trace("schedule.start_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }));
    // KAI-156 lane E: a launch with provider_options.idle_exit_minutes ends once its agent sits idle:
    // the provider's own quit typed through the scheduled-prompt writer, then the terminate path.
    try {
      const { IdleExitWatcher, QUIT_READY_MS } = await import("./launch/idle-exit.js");
      const { readCoreSettings } = await import("./core-agents/settings.js");
      const store = opened;
      const runtime = launch;
      if (runtime === null) throw new Error("no launch runtime");
      idleExit = new IdleExitWatcher({
        // KAI-166: Settings › Suspend idle agents, read on every sweep so a change applies within one.
        candidates: (now) => store.query("launch.idle_candidates", { now, default_minutes: readCoreSettings(layout.support)["sessions.idle_suspend_minutes"] }),
        record: async (c, info) => {
          const outcome = await store.apply("launch.idle_exit", { session_id: c.session_id, runtime_epoch: c.runtime_epoch, ...info });
          const recorded = (outcome.result as { recorded?: boolean } | null)?.recorded === true;
          const record = recorded ? findRecord(c) : undefined;
          if (record !== undefined) {
            record.end_cause = { reason: "idle_exit", idle_minutes: info.idle_minutes, idle_since: new Date(info.idle_since).toISOString() };
            publishState(record);
          }
          eventHub?.notify();
          return recorded;
        },
        quit: async (c, text, authorize) => {
          const key = { session_id: c.session_id, runtime_epoch: c.runtime_epoch };
          const result = await deliverPrompt(key, text, { scheduleId: `idle-exit-${c.session_id}`, ready: deliveryReady(key, c.provider, "resume"), authorize, readyTimeoutMs: QUIT_READY_MS, stopAtDraft: true });
          return result.outcome === "not_sent" && result.reason === DRAFT_REASON ? "draft" : result.outcome;
        },
        ended: async (c) => {
          const record = findRecord(c);
          return record === undefined || (record.state !== "running" && record.state !== "terminating");
        },
        terminate: async (c, graceMs) => {
          await runtime.terminator.terminate({ command_id: uuidv7(Date.now()), session_id: c.session_id, runtime_epoch: c.runtime_epoch, grace_ms: graceMs }, "kairosd");
        },
        // KAI-189 D5: a closed task's agent left; rerun cleanup so its worktree does not wait a day.
        exited: (c) => { if (c.source === "task_closed") requestCleanupSweep(); },
        now: Date.now,
        sleep: async (ms) => { await sleep(ms); },
        timer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); },
        trace,
      }, options.testIdleExit ?? {});
      idleExit.start();
    } catch (error) {
      trace("launch.idle_exit_unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
    }
    // KAI-236: agents hear that their task's orchestrator changed once they wait for input.
    try {
      const { RoleNoticeTeller } = await import("./launch/role-notices.js");
      const store = opened;
      roleNotices = new RoleNoticeTeller({
        owed: () => store.query("agent.role_notices"),
        contract: async (projectId) => (await developmentTools?.launchContract(projectId, "orchestrator"))?.text || null,
        type: (n, text, authorize) => {
          const key = { session_id: n.session_id, runtime_epoch: n.runtime_epoch };
          return deliverPrompt(key, text, { scheduleId: `role-${n.agent_id}`, ready: deliveryReady(key, n.provider, "resume"), authorize, readyTimeoutMs: 0 });
        },
        told: async (n) => { await store.apply("agent.role_told", { agent_id: n.agent_id, notice_at: n.notice_at }); eventHub?.notify(); },
        now: Date.now,
        timer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); },
        trace,
      }, options.testRoleNotices ?? {});
      roleNotices.start();
      void recordEarlierRoles(store).catch((error: unknown) => trace("role.backfill_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }));
    } catch (error) {
      trace("role_notice.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
    }
    // KAI-159 lane 2 (D1, D4, D5): sessions a restart, logout, or host loss ended resume on their own,
    // and session.suspend_for_restart closes every agent safely before a restart.
    try {
      const { pausedCause } = await import("./launch/runtime.js");
      const restart = await import("./launch/restart.js");
      const { RestartEngine } = await import("./launch/restart-engine.js");
      const { readCoreSettings } = await import("./core-agents/settings.js");
      const store = opened;
      const runtime = launch;
      if (runtime === null) throw new Error("no launch runtime");
      const facts = async (key: LeaseKey) => {
        const row = await store.query<{ runtime_epoch: number; provider: string; provider_session_id: string | null; cwd: string; provider_home: string | null } | null>("launch.own_identity_source", { session_id: key.session_id });
        return row === null || row.runtime_epoch !== key.runtime_epoch ? null : row;
      };
      const turnAtStop = async (c: Parameters<typeof restart.turnStateOf>[0], endedAt = Infinity) => {
        const turn = restart.turnStateOf(c);
        // KAI-218: Antigravity writes no line for a turn cancelled or failed mid-answer; its status line does report idle.
        return c.provider === "antigravity" && turn === "mid_turn" && await (await observationsReady).reportedIdle(c, endedAt).catch(() => false) ? "idle" : turn;
      };
      const durableState = async (key: LeaseKey) => {
        const row = await store.query<{ epoch: number; state: string } | null>("session.get", { session_id: key.session_id });
        return row === null || row.epoch !== key.runtime_epoch ? null : row.state;
      };
      // The D5 note waits for restart.noteReady; Kimi's input box must show as well.
      const resumedReady = (key: LeaseKey, provider: string): (() => Promise<boolean>) => restart.noteReady({
        state: () => durableState(key), headSeq: () => hostHeadSeq(key), now: Date.now,
        ...(provider === "kimi" ? { box: deliveryReady(key, "kimi", "resume") } : {}),
      });
      restartEngine = new RestartEngine({
        resume: {
          settingOn: () => readCoreSettings(layout.support)["sessions.resume_after_restart"] !== false,
          candidates: (since, pausedSince) => store.query("restart.candidates", pausedSince === undefined ? { since } : { since, paused_since: pausedSince }),
          reclassify: async (c, why, ctx) => {
            const out = await store.apply("restart.reclassify", { session_id: c.session_id, runtime_epoch: c.runtime_epoch, cause: why,
              evidence: { boot_at: ctx.bootAt, stop_at: ctx.stopAt, stop_marker: ctx.marker?.signal ?? null } });
            const changed = (out.result as { changed?: boolean } | null)?.changed === true;
            if (changed) {
              const record = findRecord(c);
              if (record !== undefined && record.durable === true) { record.state = "exited"; publishState(record); }
              eventHub?.notify();
            }
            return changed;
          },
          resume: async (c) => {
            const answer = await runtime.pipeline.resume({ command_id: uuidv7(Date.now()), session_id: c.session_id }, "kairosd") as { runtime_epoch?: unknown };
            if (typeof answer.runtime_epoch !== "number") throw new Error("session.resume answered no generation");
            eventHub?.notify();
            return { session_id: c.session_id, runtime_epoch: answer.runtime_epoch };
          },
          note: async (key, provider, text) => (await deliverPrompt(key, text, { scheduleId: `restart-note-${key.session_id}`, ready: resumedReady(key, provider),
            authorize: async () => null, readyTimeoutMs: restart.NOTE_READY_TIMEOUT_MS, pollMs: 1_000 })).outcome,
          turnState: turnAtStop,
          liveCount: async () => await store.query<number>("restart.live_count"),
          capacity: options.testRestart?.capacity ?? (async () => (await runtime.pipeline.slots())?.max ?? restart.HOST_MAX_SESSIONS),
          sleep: async (ms) => { await sleep(ms); },
          trace,
        },
        suspend: {
          live: () => store.query("restart.live"),
          record: async (t, reason, turn) => {
            const recorded = ((await store.apply("restart.suspend_record", { ...t, reason, turn, command_id: uuidv7(Date.now()) })).result as { recorded?: boolean } | null)?.recorded === true;
            const cause = recorded ? pausedCause(reason, Date.now()) : null;
            const record = cause === null ? undefined : findRecord(t);
            if (record !== undefined) { record.end_cause = cause!; publishState(record); }
            return recorded;
          },
          turnState: async (t) => {
            const f = await facts(t);
            return f === null ? "unknown" : turnAtStop({ ...f, session_id: t.session_id, runtime_epoch: t.runtime_epoch });
          },
          keys: async (t, keys) => {
            const out = await deliverKeys(t, keys, `restart-${t.session_id}`);
            if (out.outcome === "not_sent") throw new Error(out.reason ?? "not sent");
          },
          type: async (t, text) => {
            const out = await deliverPrompt(t, text, { scheduleId: `restart-${t.session_id}`, ready: async () => true, authorize: async () => null, readyTimeoutMs: 0, enterGapMs: 150 });
            if (out.outcome === "not_sent") throw new Error(out.reason ?? "not sent");
          },
          ended: async (t) => {
            const record = findRecord(t);
            return record === undefined || (record.state !== "running" && record.state !== "terminating" && record.state !== "starting");
          },
          atPrompt: async (t) => (await durableState(t)) === "waiting_input",
          terminate: async (t, graceMs) => {
            await runtime.terminator.terminate({ command_id: uuidv7(Date.now()), session_id: t.session_id, runtime_epoch: t.runtime_epoch, grace_ms: graceMs }, "kairosd");
          },
          // Every queued trigger, then a writer round trip: each committed transaction is fsynced (fullfsync).
          flush: async () => {
            await runtime.settled();
            await store.health();
            save();
          },
          now: Date.now,
          sleep: async (ms) => { await sleep(ms); },
          trace,
        },
        session: (id) => store.query("restart.session", { session_id: id }),
        lastEventBefore: (at) => store.query<number | null>("restart.last_event_before", { before: at }),
        settled: () => runtime.settled(),
        running: () => state === "ready",
        trace,
        ...(options.testRestart?.queueRetryMs !== undefined ? { queueRetryMs: options.testRestart.queueRetryMs } : {}),
      });
      void restartEngine.startup(lockAcquiredAt, stopMarker);
    } catch (error) {
      trace("restart.unavailable", { message: String((error as Error)?.message ?? error).slice(0, 300) });
    }
    // KAI-130: collect QChat turns the last kairosd left running, and start the auto-clear sweep.
    try { qchat?.start(); } catch (error) { trace("qchat.start_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }); }
    // M12: saved remote intent resumes once ready; off by default, so a fresh install runs no Tailscale CLI.
    void remoteParts?.service.start().catch((error: unknown) => trace("remote.start_failed", { message: (error as Error).message.slice(0, 300) }));
    // M21: saved sync intent resumes too; off by default, so a fresh install runs no discovery.
    // KAI-193: L1's engine syncs over L2's links; L2 registers its own tables (peer_hosts shared) and
    // reloads membership after each applied peer_hosts batch, which closes a revoked Mac's links.
    void (async () => {
      const engine = await syncReady;
      const peer = peerService;
      if (engine !== null && peer !== null) {
        registerPeerSync(engine, () => peerService);
        engine.attach(peer.links);
      }
      await peer?.start();
    })().catch((error: unknown) => trace("peer.start_failed", { message: (error as Error).message.slice(0, 300) }));
  } catch (error) {
    // Data errors preserve the files: nothing above rewrote them before failing.
    server.close();
    for (const connection of ksp.connections) {
      connection.socket.destroy();
    }
    (host as HostConnection | null)?.close();
    if (endpoint.dir && lstatExists(endpoint.path)) {
      unlinkSync(endpoint.path);
    }
    statusBridge?.close();
    await (usage as UsageService | null)?.close().catch(() => {});
    await (storage as Storage | null)?.close().catch(() => {});
    lock.release();
    throw error;
  }

  return { stopped, stop };
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

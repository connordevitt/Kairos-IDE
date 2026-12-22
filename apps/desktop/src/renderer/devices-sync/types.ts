// KAI-193 lane L4: the Devices and sync screen's view model (M21 section 10).
//
// The screen reads KSP rows owned by other lanes: L1's sync.*, L2's peer.*, and L3's
// sync.files.*. Those rows ship dark and may be missing (lane not landed, or an older
// kairosd). parse.ts maps whatever body arrives into these types, and a row that is not
// there yet becomes "unavailable" rather than an error.

/** The rows this screen calls. The desktop relay (policy.rs CONTROL_REQUESTS) must pass each. */
export const SYNC_REQUESTS = [
  "sync.status", "sync.catalog", "sync.project.add", "sync.project.remove",
  "peer.list", "peer.github", "peer.configure", "peer.join_request", "peer.join_approve", "peer.join_deny", "peer.revoke",
  "sync.files.conflicts",
] as const;
export type SyncRequest = (typeof SYNC_REQUESTS)[number];

/** A row's availability: "missing" means kairosd or the relay does not know it yet. */
export type RowState = "loading" | "ready" | "missing" | "failed";

/** M21 section 10 cell states, one per (project, device). */
export type CellKind = "up_to_date" | "syncing" | "data_only" | "not_here" | "conflict" | "needs_update" | "offline";

export type Cell = {
  kind: CellKind;
  /** up_to_date: when this host last applied a change for the project. */
  syncedAt: string | null;
  /** syncing: changes and eager-file bytes still arriving. */
  pendingChanges: number;
  pendingBytes: number;
  /** conflict: conflict copies saved for the project on this host. */
  conflicts: number;
  /** needs_update: the device to update (label). */
  updateHost: string | null;
  /** offline: when the peer was last seen, and how far behind it was then. */
  lastSeenAt: string | null;
  behindBy: number | null;
  /** Phones: the Mac that serves this phone's copy. */
  via: string | null;
};

export type HostKind = "this" | "mac" | "phone";

export type DevicePlatform = "iphone" | "ipad" | "android" | "browser";

export type Host = {
  hostId: string;
  kind: HostKind;
  label: string;
  model: string | null;
  online: boolean | null;
  lastSeenAt: string | null;
  kairosVersion: string | null;
  schemaVersion: number | null;
  syncProtocol: number | null;
  githubLogin: string | null;
  lastSyncAt: string | null;
  behindBy: number | null;
  /** Milliseconds this host's clock runs ahead (+) or behind (-) of this device's; null if unknown. */
  clockSkewMs: number | null;
  /** Phones only: the device the phone is paired with. */
  pairedWith: string | null;
  /** Phones only: structured platform type ("iphone", "ipad", "android", "browser"). */
  platform?: DevicePlatform | null;
};

/** L2's live sync health (peer.list and the peer.state push). */
export type SyncPhase = "off" | "starting" | "on" | "paused" | "degraded" | "stopping";

/** L1's `sync.status`: this host, the other hosts, and the per-project cells. */
export type SyncStatus = {
  hostId: string | null;
  pendingChanges: number;
  hosts: Host[];
  /** project_id → host_id → cell, as kairosd reports it. */
  cells: Map<string, Map<string, Cell>>;
};

export type Repository = {
  originUrl: string;
  path: string | null;
  mainHead: string | null;
  ahead: number | null;
  behind: number | null;
};

export type CatalogHost = { hostId: string; installed: boolean; repositories: Repository[]; runningAgents: number };

export type CatalogProject = {
  projectId: string;
  name: string;
  prefix: string | null;
  hosts: CatalogHost[];
};

/** L2's GithubAccount. "missing": the GitHub CLI is not installed; "failed": `gh api user` failed. */
export type GithubState = { state: "signed_in" | "signed_out" | "missing" | "failed" | "unknown"; login: string | null; guidance: string | null };

/** A peer set this Mac can ask to join: L2's same-account candidates grouped by peer_set_id. */
export type JoinableSet = { peerSetId: string; hosts: string[]; githubLogin: string | null };

/** A Mac asking to join. `attentionId` is L2's host attention item (reason "peer_join") for it. */
export type PendingJoin = { joinId: string; attentionId: string | null; hostId: string; label: string; model: string | null; code: string; requestedAt: string | null };

/** This Mac's newest outbound join (L2 keeps it current). `memberLabel`: the Mac that decides. */
export type MyJoin = { joinId: string; code: string; state: "pending" | "approved" | "denied" | "expired"; memberLabel: string | null };

/** L2's `peer.list`: the saved switch, live health, membership, and joins. */
export type Peers = {
  /** False while this kairosd has no sync engine or host key yet (ships dark); `note` says why. */
  available: boolean;
  note: string | null;
  /** Saved intent (the switch). Live health is `phase` (L2's sync.remote_phase), kept apart as M12 keeps them. */
  enabled: boolean;
  /** M21 section 7: fetch large evidence files eagerly. Null until kairosd reports it (L2's SyncSwitch.keep_all_evidence). */
  keepAllEvidence: boolean | null;
  /** KAI-343: automatically update connected devices and linked nodes after a drain succeeds. Null until kairosd reports it. */
  autoUpdatePeers?: boolean | null;
  phase: SyncPhase;
  member: boolean;
  peerSetId: string | null;
  joinable: JoinableSet[];
  pendingJoins: PendingJoin[];
  myJoin: MyJoin | null;
  /** Hosts this Mac holds a live peer link to. */
  connected: string[];
  /** KAI-300: this Mac's name as other Macs see it (L2's SyncSwitch.label: the peer label, else the host name). Null until kairosd reports it. */
  label?: string | null;
  /** The GitHub account, as peer.list reports it. */
  github: GithubState | null;
};

export type ProposedRepo = { originUrl: string; path: string; existing: boolean };

/** A conflict copy (M21 section 7). Paths are relative to the scope's folder: a project's or a task's. */
/**
 * L3's SyncFileConflict (sync-files.schema.json): `path` kept the later version and `conflictPath`
 * (L3's copy_path, beside it in the same scope folder) holds the other. For scope task, `ownerId` is
 * the task ID; for project, the project ID. `copyOrigin` is the host ID the copy's version came from.
 */
export type ConflictFile = { scope: "project" | "task" | "user"; ownerId: string | null; taskKey: string | null; path: string; conflictPath: string; copyOrigin: string | null; createdAt: string | null };

/** A mobile/companion device paired with this host (M12 device.list), shown as a column. */
export type PhoneDevice = { deviceId: string; label: string; platform?: DevicePlatform | null; lastSeenAt: string | null; connected: boolean };

export type AddProgress = { projectId: string; step: string; done: number; total: number; finished: boolean; error: string | null };

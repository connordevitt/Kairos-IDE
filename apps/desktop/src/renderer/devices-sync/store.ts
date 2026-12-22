// KAI-193 L4: state behind the Devices and sync screen and its title-bar pill (M21 section 10).
// A plain class with subscribe/current like RemoteStore, so tests drive it with a fake bridge.
//
// Probing rule (as M12's Remote panel): the app reads once when the daemon is ready, then
// follows sync and peer events; the 5 s poll runs only while the screen holds a `watch()`.
//
// Ships dark (KAI-193 common brief): every row this screen reads may be missing. A row that
// answers E_UNKNOWN_TYPE (older kairosd) or E_IPC_DENIED (older relay) is marked "missing"
// and the views say "not available yet"; nothing here raises a dialog.
import type { KairosBridge, LoadMessage } from "../bridge.js";
import { asCommandError, runCommand, type CommandPhase } from "../commands.js";
import { eventMeaning } from "../load.js";
import { uuidv7 } from "../uuid.js";
import { systemClock, type Clock } from "../remote/store.js";
import { parseCatalog, parseConflicts, parseGithub, parsePeers, parsePeerState, parsePhones, parseProposal, parseSyncStatus } from "./parse.js";
import type { AddProgress, CatalogProject, ConflictFile, GithubState, Host, Peers, PhoneDevice, ProposedRepo, RowState, SyncStatus } from "./types.js";
import type { InstallStatus } from "../updates/store.js";
import { remoteHost } from "@kairos/domain/host";

export const SYNC_POLL_MS = 5_000;
/** Codes that mean "this row does not exist here yet". */
export const MISSING_CODES: ReadonlySet<string> = new Set(["E_UNKNOWN_TYPE", "E_IPC_DENIED"]);

export type SyncView = {
  status: SyncStatus | null;
  statusRow: RowState;
  catalog: CatalogProject[] | null;
  catalogRow: RowState;
  peers: Peers | null;
  peersRow: RowState;
  github: GithubState | null;
  githubRow: RowState;
  phones: PhoneDevice[];
  /** A peer.configure is in flight; the switch waits for the saved intent. */
  saving: boolean;
  /** Add to this Mac progress, by project. */
  adds: ReadonlyMap<string, AddProgress>;
  /** A join the app asked the screen to open for approval (a clicked peer_join attention item). */
  approval: string | null;
  /** The last read failure (each reread replaces it). */
  readError: string | null;
  /**
   * R3 L4-M1: the last failed save (`peer.configure`: the switch or Keep all evidence), in kairosd's
   * words. Rereads never touch it; the next save clears it.
   */
  error: string | null;
};

/** L2's join attention item: scope host, kind requested, reason peer_join (orchestrator, 2026-12-11). */
export function isPeerJoinAttention(record: { reason?: unknown; scope?: unknown } | null | undefined): boolean {
  return record?.reason === "peer_join";
}

/** A mutation's outcome: "missing" when the row is not on this kairosd yet. */
export type SyncResult = { ok: true; body: Record<string, unknown> } | { ok: false; missing: boolean; message: string; code?: string; detail?: string };

/**
 * L1's B3 guard (KAI-193 drain 2): `sync.project.remove` refuses while no other Mac holds a full
 * copy, because removing it here would delete the only copy. The screen shows L1's sentence as is.
 */
export const ONLY_COPY_TEXT = `No other ${remoteHost()} has a full copy of this project yet; removing it here would delete its only copy.`;

/** True when a failed remove is L1's only-copy refusal (matched on its sentence, whatever its code). */
export function isOnlyCopyRefusal(result: SyncResult | null): boolean {
  return result !== null && !result.ok && /full copy of this project/i.test(result.message);
}

type Listener = (view: SyncView) => void;

const isMissing = (code: string): boolean => MISSING_CODES.has(code);
const missingMessage = (message: string): boolean => [...MISSING_CODES].some((code) => message.startsWith(`${code}:`));

export class SyncStore {
  private view: SyncView = {
    status: null, statusRow: "loading", catalog: null, catalogRow: "loading", peers: null, peersRow: "loading",
    github: null, githubRow: "loading", phones: [], saving: false, adds: new Map(), approval: null, readError: null, error: null,
  };
  private readonly listeners = new Set<Listener>();
  private watchers = 0;
  private timer: unknown = null;
  private offEvents: (() => void) | null = null;
  private inFlight = false;
  private opener: (() => void) | null = null;

  readonly bridge: KairosBridge;
  readonly clock: Clock;

  constructor(bridge: KairosBridge, clock: Clock = systemClock) {
    this.bridge = bridge;
    this.clock = clock;
  }

  get current(): SyncView {
    return this.view;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private patch(next: Partial<SyncView>): void {
    this.view = { ...this.view, ...next };
    for (const listener of this.listeners) listener(this.view);
  }

  start(): () => void {
    if (this.offEvents === null) this.offEvents = this.bridge.ksp.onEvent((msg) => this.handleMessage(msg));
    void this.refresh();
    return () => {
      this.offEvents?.();
      this.offEvents = null;
    };
  }

  handleMessage(msg: LoadMessage): void {
    if (msg.kind !== "event") return;
    const { type, payload } = eventMeaning(msg);
    if (type === "sync.project.progress") {
      this.progress(payload);
      return;
    }
    if (type === "peer.state" && this.view.peers !== null) {
      // L2's push of the switch and live health: applied at once, then the rest rereads.
      this.patch({ peers: { ...this.view.peers, ...parsePeerState(payload, this.view.peers) } });
    }
    // Any other sync or peer event (a change applied, a peer online, a join request) rereads.
    if (type.startsWith("sync.") || type.startsWith("peer.") || type.startsWith("device.")) void this.refresh();
  }

  /** Starts the 5 s poll for as long as any watcher holds it. */
  watch(): () => void {
    this.watchers += 1;
    if (this.timer === null) this.timer = this.clock.setInterval(() => void this.refresh(), SYNC_POLL_MS);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.watchers -= 1;
      if (this.watchers === 0 && this.timer !== null) {
        this.clock.clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  get polling(): boolean {
    return this.timer !== null;
  }

  /** One read of a row: the parsed body, or the row's state when it has none. */
  private async read<T>(type: string, body: Record<string, unknown>, parse: (b: unknown) => T | null): Promise<{ row: RowState; value: T | null; error?: string }> {
    try {
      const value = parse(await this.bridge.ksp.call(type, body));
      return value === null ? { row: "failed", value: null, error: `${type} returned an unexpected shape` } : { row: "ready", value };
    } catch (error) {
      const e = asCommandError(error);
      return isMissing(e.code) ? { row: "missing", value: null } : { row: "failed", value: null, error: `${e.code}: ${e.message}` };
    }
  }

  async refresh(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      // The GitHub account arrives inside peer.list; peer.github (a fresh `gh api user`) runs only on Check again.
      const [status, catalog, peers, phones] = await Promise.all([
        this.read("sync.status", {}, parseSyncStatus),
        this.read("sync.catalog", {}, parseCatalog),
        this.read("peer.list", {}, parsePeers),
        this.read("device.list", {}, (b) => parsePhones(b)),
      ]);
      const readError = [status, catalog, peers].map((r) => r.error).find((e) => e !== undefined) ?? null;
      const github = peers.value !== null ? { row: "ready" as const, value: peers.value.github } : { row: peers.row, value: null };
      // A failed reread keeps the last good value: the screen goes stale, never blank.
      this.patch({
        status: status.value ?? (status.row === "failed" ? this.view.status : null), statusRow: status.row === "failed" && this.view.status !== null ? "ready" : status.row,
        catalog: catalog.value ?? (catalog.row === "failed" ? this.view.catalog : null), catalogRow: catalog.row === "failed" && this.view.catalog !== null ? "ready" : catalog.row,
        peers: peers.value ?? (peers.row === "failed" ? this.view.peers : null), peersRow: peers.row === "failed" && this.view.peers !== null ? "ready" : peers.row,
        github: github.value ?? (github.row === "failed" ? this.view.github : null), githubRow: github.row === "failed" && this.view.github !== null ? "ready" : github.value === null && github.row === "ready" ? "failed" : github.row,
        phones: phones.value ?? this.view.phones,
        readError,
      });
    } finally {
      this.inFlight = false;
    }
  }

  private async mutate(type: string, label: string, body: Record<string, unknown>): Promise<SyncResult> {
    const phase: CommandPhase = await runCommand({
      type, progressLabel: label,
      call: (t, b) => this.bridge.ksp.call(t, b),
      body: (commandId) => ({ command_id: commandId, ...body }),
      onPhase: () => undefined,
    });
    if (phase.phase === "done") return { ok: true, body: phase.body };
    const message = phase.phase === "failed" ? phase.message : "Needs a human";
    // runCommand words a failure "E_CODE: text"; keep both halves so a sheet can show kairosd's own sentence.
    const split = /^(E_[A-Z0-9_]+): ([\s\S]*)$/.exec(message);
    return { ok: false, missing: missingMessage(message), message, ...(split !== null ? { code: split[1]!, detail: split[2]! } : {}) };
  }

  /** The sync switch (L2's receipted `peer.configure`): saves intent, then shows kairosd's answer. */
  async setEnabled(enabled: boolean): Promise<SyncResult> {
    return this.configure({ enabled });
  }

  /** "Keep all evidence on this device": a peer.configure patch without `enabled`. */
  async setKeepAllEvidence(keep: boolean): Promise<SyncResult> {
    return this.configure({ keep_all_evidence: keep });
  }

  /** "Auto-update connected devices after a drain": a peer.configure patch without `enabled`. */
  async setAutoUpdatePeers(auto: boolean): Promise<SyncResult> {
    return this.configure({ auto_update_peers: auto });
  }

  private async configure(patch: { enabled?: boolean; keep_all_evidence?: boolean; auto_update_peers?: boolean }): Promise<SyncResult> {
    this.patch({ saving: true, error: null });
    const result = await this.mutate("peer.configure", "Saving…", patch);
    if (result.ok) {
      // L2's answer carries the saved SyncSwitch under `sync`.
      if (this.view.peers !== null && typeof result.body["sync"] === "object" && result.body["sync"] !== null) {
        this.patch({ peers: { ...this.view.peers, ...parsePeerState(result.body, this.view.peers) } });
      }
    } else {
      this.patch({ error: result.missing ? `Saving this setting is not available yet on this ${remoteHost()}.` : result.detail ?? result.message });
    }
    this.patch({ saving: false });
    await this.refresh();
    return result;
  }

  /**
   * `sync.project.add` preview: the proposed clone folders. The row is a Mutation, so strict KSP
   * needs a command_id even for the preview (L1, 2026-12-11); a fresh one per preview.
   */
  async propose(projectId: string): Promise<{ repos: ProposedRepo[] } | { missing: true } | { error: string }> {
    const r = await this.read("sync.project.add", { command_id: uuidv7(), project_id: projectId, preview: true }, parseProposal);
    if (r.value !== null) return { repos: r.value };
    return r.row === "missing" ? { missing: true } : { error: r.error ?? "No proposal" };
  }

  private setAdd(projectId: string, next: AddProgress | null): void {
    const adds = new Map(this.view.adds);
    if (next === null) adds.delete(projectId);
    else adds.set(projectId, next);
    this.patch({ adds });
  }

  private progress(payload: Record<string, unknown>): void {
    const projectId = typeof payload["project_id"] === "string" ? payload["project_id"] : null;
    if (projectId === null) return;
    const prev = this.view.adds.get(projectId);
    const done = typeof payload["done"] === "number" ? payload["done"] : prev?.done ?? 0;
    const total = typeof payload["total"] === "number" ? payload["total"] : prev?.total ?? 0;
    const step = typeof payload["step"] === "string" ? payload["step"] : prev?.step ?? "Working…";
    const error = typeof payload["error"] === "string" ? payload["error"] : null;
    const finished = payload["finished"] === true || error !== null;
    this.setAdd(projectId, { projectId, step, done, total, finished, error });
    if (finished) void this.refresh();
  }

  /** Add to this Mac with the chosen folders. Progress follows `sync.project.progress`. */
  async add(projectId: string, choices: ReadonlyArray<{ originUrl: string; path: string }>): Promise<SyncResult> {
    this.setAdd(projectId, { projectId, step: "Starting…", done: 0, total: choices.length, finished: false, error: null });
    const result = await this.mutate("sync.project.add", "Adding…", { project_id: projectId, choices: choices.map((c) => ({ origin_url: c.originUrl, path: c.path })) });
    if (!result.ok) this.setAdd(projectId, { projectId, step: "Not added", done: 0, total: choices.length, finished: true, error: result.missing ? `Not available yet on this ${remoteHost()}` : result.message });
    else if (result.body["finished"] === true) this.setAdd(projectId, { projectId, step: "Added", done: choices.length, total: choices.length, finished: true, error: null });
    await this.refresh();
    return result;
  }

  /**
   * Add all: every catalog project not on this Mac whose repositories are already cloned here, one
   * after another. It never clones: that needs a person to confirm the repository and its folder, so a
   * project with one to clone stays "Not on this device", where Add to this Mac asks.
   */
  async addAll(projectIds: readonly string[]): Promise<number> {
    let added = 0;
    for (const projectId of projectIds) {
      const proposal = await this.propose(projectId);
      if (!("repos" in proposal)) {
        this.setAdd(projectId, { projectId, step: "Not added", done: 0, total: 0, finished: true, error: "missing" in proposal ? `Not available yet on this ${remoteHost()}` : proposal.error });
        continue;
      }
      if (proposal.repos.some((repo) => !repo.existing)) {
        this.setAdd(projectId, { projectId, step: "Not added", done: 0, total: 0, finished: true, error: `Choose its folders with Add to this ${remoteHost()}` });
        continue;
      }
      const result = await this.add(projectId, proposal.repos);
      if (result.ok) added += 1;
    }
    return added;
  }

  dismissAdd(projectId: string): void {
    this.setAdd(projectId, null);
  }

  async remove(projectId: string): Promise<SyncResult> {
    const result = await this.mutate("sync.project.remove", "Removing…", { project_id: projectId });
    await this.refresh();
    return result;
  }

  async joinRequest(peerSetId: string): Promise<SyncResult> {
    const result = await this.mutate("peer.join_request", "Asking to join…", { peer_set_id: peerSetId });
    await this.refresh();
    return result;
  }

  async approve(joinId: string): Promise<SyncResult> {
    const result = await this.mutate("peer.join_approve", "Approving…", { join_id: joinId });
    await this.refresh();
    return result;
  }

  async deny(joinId: string): Promise<SyncResult> {
    const result = await this.mutate("peer.join_deny", "Denying…", { join_id: joinId });
    await this.refresh();
    return result;
  }

  /** The app's way to show Settings › Devices; requestApproval calls it on a match. Returns the unset. */
  setOpener(open: () => void): () => void {
    this.opener = open;
    return () => { if (this.opener === open) this.opener = null; };
  }

  /**
   * Deep link from a peer_join attention item (a notification click, or L5's host banner Review):
   * finds the pending join whose attention_id matches (rereading peer.list once if it is not there
   * yet), opens Settings › Devices through the app's opener, and asks the screen for its approval
   * sheet. False when no pending join matches, so the caller can try its other targets.
   * Stable seam (KAI-193): L5 calls it as is.
   */
  async requestApproval(attentionId: string): Promise<boolean> {
    const find = () => this.view.peers?.pendingJoins.find((j) => j.attentionId === attentionId) ?? null;
    let join = find();
    if (join === null) {
      await this.refresh();
      join = find();
    }
    if (join === null) return false;
    this.patch({ approval: join.joinId });
    this.opener?.();
    return true;
  }

  /** The screen took the approval request (it opened the sheet). */
  clearApproval(): void {
    if (this.view.approval !== null) this.patch({ approval: null });
  }

  /** M21 section 6: any member may revoke another Mac; it must rejoin with a new key and approval. */
  async revoke(hostId: string): Promise<SyncResult> {
    const result = await this.mutate("peer.revoke", "Revoking…", { host_id: hostId });
    await this.refresh();
    return result;
  }

  /** Check again: `peer.github` re-reads `gh api user` now (after the user signs in). */
  async recheckGithub(): Promise<void> {
    const r = await this.read("peer.github", {}, parseGithub);
    if (r.value !== null) this.patch({ github: r.value, githubRow: "ready" });
  }

  async conflicts(projectId: string): Promise<{ files: ConflictFile[] } | { missing: true } | { error: string }> {
    const r = await this.read("sync.files.conflicts", { project_id: projectId }, parseConflicts);
    if (r.value !== null) return { files: r.value };
    return r.row === "missing" ? { missing: true } : { error: r.error ?? "No list" };
  }

  /** KAI-343: reads install/drain status for this device or any connected peer/linked node. */
  async installStatus(host: Pick<Host, "hostId" | "kind">): Promise<InstallStatus | { error: string }> {
    try {
      const body = host.kind === "this"
        ? await this.bridge.ksp.call("install.status", { max_age_ms: 0 })
        : await this.bridge.ksp.call("owner.request", { command_id: uuidv7(), host_id: host.hostId, type: "install.status", body: { max_age_ms: 0 } });
      return body as unknown as InstallStatus;
    } catch (error) {
      const e = asCommandError(error);
      return { error: `${e.code}: ${e.message}` };
    }
  }

  /** KAI-343: starts a drain/update on this device or any connected peer/linked node. */
  async drainHost(host: Pick<Host, "hostId" | "kind">, expected: string): Promise<SyncResult> {
    if (host.kind === "this") return this.mutate("install.drain", "Starting drain…", { expected });
    try {
      const body = await this.bridge.ksp.call("owner.request", {
        command_id: uuidv7(), host_id: host.hostId, type: "install.drain", body: { command_id: uuidv7(), expected },
      });
      return { ok: true, body: body as Record<string, unknown> };
    } catch (error) {
      const e = asCommandError(error);
      return { ok: false, missing: isMissing(e.code), message: `${e.code}: ${e.message}`, code: e.code, detail: e.message };
    }
  }
}

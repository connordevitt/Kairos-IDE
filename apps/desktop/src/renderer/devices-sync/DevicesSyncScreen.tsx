// KAI-193 L4: the Devices and sync screen (M21 section 10), under Settings › Devices next to
// M12's phone pairing. Your Macs (switch, GitHub, join and approve), the device-by-project
// matrix, and a project's detail. It reads through SyncStore, which marks rows a kairosd does
// not have yet as missing; those parts say "not available yet" and never raise a dialog.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useNow } from "../hooks.js";
import { IconRefresh } from "../queue/icons.js";
import type { FileRoot, WorkbenchIntents } from "../workbench/intents.js";
import { cellFor, cellText, clockTime, columns, headerFacts, platformLabel, projectRows, repoLine, repoName, schemaDiffers, syncLiveLine, versionDiffers } from "./model.js";
import { AddToMacSheet, ApproveSheet, DeviceUpdateSheet, JoinSheetBody, RemoveSheet, RevokeSheet, SyncSheet } from "./sheets.js";
import type { SyncStore, SyncView } from "./store.js";
import type { CatalogProject, Cell, ConflictFile, Host, PendingJoin, Peers } from "./types.js";

export function useSyncView(store: SyncStore): SyncView {
  return useSyncExternalStore((notify) => store.subscribe(notify), () => store.current, () => store.current);
}

export const NOT_YET = "not available yet";

export type ScreenSheet =
  | { kind: "add"; projectId: string }
  | { kind: "remove"; projectId: string }
  | { kind: "join" }
  | { kind: "approve"; joinId: string }
  | { kind: "revoke"; hostId: string }
  | { kind: "update"; hostId: string };

export function DevicesSyncScreen(props: {
  store: SyncStore;
  /** Project names from the queue, for rows when sync.catalog is missing. */
  projectNames?: ReadonlyMap<string, string>;
  intents?: Pick<WorkbenchIntents, "openDocument">;
  /** Opens M12's Remote access (phone pairing). */
  onOpenPhones?: () => void;
  /** KAI-231: reloads the queue from the coordinator; a user action, never polling. */
  onReloadQueue?: () => void;
  reloading?: boolean;
  /** Test and harness seeds; the app passes none. */
  initial?: { detail?: string; sheet?: ScreenSheet; conflicts?: ConflictFile[] | "missing" };
  now?: number;
}) {
  const { store } = props;
  const view = useSyncView(store);
  const liveNow = useNow(10_000);
  const now = props.now ?? liveNow;
  const [detail, setDetail] = useState<string | null>(props.initial?.detail ?? null);
  // A clicked peer_join attention item (App.tsx) asks for its approval sheet through the store:
  // taken at mount if it came first, else from the store's notification.
  const [sheet, setSheet] = useState<ScreenSheet | null>(() => {
    if (props.initial?.sheet !== undefined) return props.initial.sheet;
    const joinId = store.current.approval;
    return joinId === null ? null : { kind: "approve", joinId };
  });

  useEffect(() => {
    void store.refresh();
    return store.watch();
  }, [store]);
  useEffect(() => {
    store.clearApproval();
    return store.subscribe((next) => {
      if (next.approval === null) return;
      setSheet({ kind: "approve", joinId: next.approval });
      store.clearApproval();
    });
  }, [store]);

  const names = props.projectNames ?? EMPTY_NAMES;
  const cols = useMemo(() => columns(view.status, view.phones), [view.status, view.phones]);
  const rows = useMemo(() => projectRows(view.catalog, view.status, names), [view.catalog, view.status, names]);
  const me = cols[0]!;
  const detailProject = rows.find((r) => r.projectId === detail) ?? null;
  const sheetProject = sheet !== null && (sheet.kind === "add" || sheet.kind === "remove") ? rows.find((r) => r.projectId === sheet.projectId) ?? null : null;
  const notHere = rows.filter((p) => cellFor(p, me, cols, view.status).kind === "not_here");

  return (
    <div className="devices-sync" data-testid="devices-sync">
      <YourMacs view={view} store={store} onJoin={() => setSheet({ kind: "join" })} onReview={(j) => setSheet({ kind: "approve", joinId: j.joinId })}
        reloading={props.reloading === true} {...(props.onReloadQueue !== undefined ? { onReloadQueue: props.onReloadQueue } : {})} />

      <section className="settings-card ds-matrix-card" aria-label="Projects on each device">
        <div className="settings-card-title"><h3>Projects on each device</h3></div>
        {view.statusRow === "missing" && view.catalogRow === "missing" ? (
          <p className="ds-muted" data-state="missing">The device matrix is {NOT_YET} on this device. It arrives with a Kairos update.</p>
        ) : view.statusRow === "loading" && view.catalogRow === "loading" ? (
          <p className="ds-muted">Loading…</p>
        ) : (
          <Matrix cols={cols} rows={rows} view={view} now={now} selected={detail}
            onSelect={(id) => setDetail((d) => (d === id ? null : id))}
            onAdd={(id) => setSheet({ kind: "add", projectId: id })}
            onUpdate={(hostId) => setSheet({ kind: "update", hostId })}
            {...(view.peers?.member === true ? { onRevoke: (hostId: string) => setSheet({ kind: "revoke", hostId }) } : {})} />
        )}
        {/* R3 L4-m2: the reason is on the line itself, and "previous reading" only when there is one. */}
        {view.readError !== null ? (
          <p className="ds-muted ds-error-line">{view.status !== null || view.catalog !== null ? "Last read failed; showing the previous reading" : "Did not load"}: {view.readError}</p>
        ) : null}
      </section>

      {detailProject !== null ? (
        <ProjectDetail project={detailProject} cols={cols} view={view} store={store} now={now} intents={props.intents}
          initialConflicts={props.initial?.conflicts}
          onRemove={() => setSheet({ kind: "remove", projectId: detailProject.projectId })}
          onAdd={() => setSheet({ kind: "add", projectId: detailProject.projectId })}
          onClose={() => setDetail(null)} />
      ) : null}

      <section className="settings-card" aria-label="Mobile devices (iPhone & Android)">
        <div className="settings-card-title"><h3>Mobile devices (iPhone &amp; Android)</h3></div>
        <p className="settings-card-detail">iPhone and Android apps connect to one device through Remote access and see the projects that device holds. They cannot run a session persistence daemon or host their own agent jobs.</p>
        {props.onOpenPhones !== undefined ? <div className="settings-card-body"><button type="button" onClick={props.onOpenPhones}>Open Remote access</button></div> : null}
      </section>

      {sheet?.kind === "add" && sheetProject !== null ? <AddToMacSheet store={store} project={sheetProject} onClose={() => setSheet(null)} /> : null}
      {sheet?.kind === "remove" && sheetProject !== null ? <RemoveSheet store={store} project={sheetProject} onClose={() => setSheet(null)} /> : null}
      {sheet?.kind === "join" ? <JoinSheet store={store} view={view} notHere={notHere} onClose={() => setSheet(null)} /> : null}
      {sheet?.kind === "revoke" ? (() => {
        const host = cols.find((h) => h.hostId === sheet.hostId);
        return host === undefined ? null : <RevokeSheet store={store} hostId={host.hostId} label={host.label} onClose={() => setSheet(null)} />;
      })() : null}
      {sheet?.kind === "update" ? (() => {
        const host = cols.find((h) => h.hostId === sheet.hostId && h.kind !== "phone");
        return host === undefined ? null : <DeviceUpdateSheet store={store} host={host} view={view} onClose={() => setSheet(null)} />;
      })() : null}
      {sheet?.kind === "approve" ? (() => {
        const join = view.peers?.pendingJoins.find((j) => j.joinId === sheet.joinId);
        return join === undefined ? null : <ApproveSheet store={store} join={join} onClose={() => setSheet(null)} />;
      })() : null}
    </div>
  );
}

const EMPTY_NAMES: ReadonlyMap<string, string> = new Map();

export function YourMacs(props: {
  view: SyncView; store: SyncStore; onJoin: () => void; onReview: (join: PendingJoin) => void;
  onReloadQueue?: () => void; reloading?: boolean;
}) {
  const { view, store } = props;
  // The switch and live health are L2's (peer.list); L1's sync.status feeds the matrix.
  const peers = view.peers;
  return (
    <section className="settings-card" aria-label="Your devices">
      <div className="settings-card-title">
        <h3>Your devices</h3>
        {/* Outside the peer states below, so it works while sync is missing, loading, or failed. */}
        {props.onReloadQueue !== undefined ? (
          <>
            <span className="ds-spacer" />
            <button type="button" className="ds-reload" aria-label="Reload queue" title="Reload the queue from the coordinator"
              disabled={props.reloading === true} onClick={props.onReloadQueue}><IconRefresh />Reload queue</button>
          </>
        ) : null}
      </div>
      <p className="settings-card-detail">Keep the same projects, tasks, and task documents on every device signed in to your GitHub account. Devices sync directly over Tailscale. Only current Tailnet devices and linked nodes are listed.</p>
      <div className="settings-card-body">
        {view.peersRow === "missing" ? (
          <p className="ds-muted" data-state="missing">Syncing between devices is {NOT_YET} on this device. It arrives with a Kairos update.</p>
        ) : peers !== null && !peers.available ? (
          <p className="ds-muted" data-state="missing">{peers.note ?? `Syncing between devices is ${NOT_YET} on this device.`}</p>
        ) : peers === null ? (
          <p className="ds-muted">{view.peersRow === "failed" ? `Sync status did not load${view.readError !== null ? `: ${view.readError}` : "."}` : "Loading…"}</p>
        ) : (
          <>
            <div className="ds-switch-row">
              <label className="settings-toggle-inline">
                <input type="checkbox" role="switch" aria-label="Sync projects with my other devices" checked={peers.enabled} disabled={view.saving}
                  onChange={(e) => void store.setEnabled(e.target.checked)} />
                <span>Sync projects with my other devices</span>
              </label>
              {view.saving ? <span className="ds-muted">Saving…</span> : null}
            </div>
            {view.error !== null ? <p className="mark-error" role="alert">Could not save: {view.error}</p> : null}
            {/* Live health, kept apart from the saved switch as M12 keeps them. */}
            <div className={`ds-live ${peers.phase}`} data-phase={peers.phase}>{syncLiveLine(peers)}</div>
            {peers.enabled ? <p className="ds-muted">Sync also keeps Remote access on, so your other devices can reach this one.</p> : null}
            {/* M21 section 7: large evidence files arrive when opened, unless this is on. */}
            <div className="ds-switch-row ds-sub" data-state={peers.keepAllEvidence === null ? "missing" : undefined}>
              {peers.keepAllEvidence === null ? (
                <span className="ds-muted">Keep all evidence on this device: {NOT_YET}</span>
              ) : (
                <label className="settings-toggle-inline">
                  <input type="checkbox" role="switch" aria-label="Keep all evidence on this device" checked={peers.keepAllEvidence} disabled={view.saving}
                    onChange={(e) => void store.setKeepAllEvidence(e.target.checked)} />
                  <span>Keep all evidence on this device</span>
                </label>
              )}
              <small className="ds-muted">Otherwise large screenshots and recordings download when you open them.</small>
            </div>
            <div className="ds-switch-row ds-sub" data-state={peers.autoUpdatePeers == null ? "missing" : undefined}>
              {peers.autoUpdatePeers == null ? (
                <span className="ds-muted">Auto-update connected devices after a drain: {NOT_YET}</span>
              ) : (
                <label className="settings-toggle-inline">
                  <input type="checkbox" role="switch" aria-label="Auto-update connected devices after a drain" checked={peers.autoUpdatePeers} disabled={view.saving}
                    onChange={(e) => void store.setAutoUpdatePeers(e.target.checked)} />
                  <span>Auto-update connected devices after a drain</span>
                </label>
              )}
              <small className="ds-muted">After a drain finishes here, connected devices and linked nodes update automatically.</small>
            </div>
          </>
        )}
        <GithubLine view={view} onRecheck={() => void store.recheckGithub()} />
        {peers !== null && peers.available && peers.enabled ? <JoinLine peers={peers} onJoin={props.onJoin} onReview={props.onReview} /> : null}
      </div>
    </section>
  );
}

function GithubLine(props: { view: SyncView; onRecheck: () => void }) {
  const { github, githubRow } = props.view;
  if (githubRow === "missing") return <div className="ds-line" data-state="missing"><span className="ds-key">GitHub</span><span className="ds-muted">Account status {NOT_YET}</span></div>;
  if (github === null) return null;
  return (
    <div className="ds-line">
      <span className="ds-key">GitHub</span>
      {github.state === "signed_in" ? <span>Signed in as {github.login ?? "your account"}</span>
        : github.state === "missing" ? <span className="ds-warn">GitHub CLI is not installed. In Terminal, run <code>brew install gh</code>, then <code>gh auth login</code>.</span>
        : github.state === "signed_out" ? <span className="ds-warn">Not signed in. In Terminal, run <code>gh auth login</code> with the account your other devices use.</span>
        : <span className="ds-warn">{github.guidance ?? "Kairos could not read your GitHub account."}</span>}
      {github.state !== "signed_in" ? <button type="button" onClick={props.onRecheck}>Check again</button> : null}
    </div>
  );
}

function JoinLine(props: { peers: Peers; onJoin: () => void; onReview: (join: PendingJoin) => void }) {
  const { peers } = props;
  return (
    <>
      {peers.pendingJoins.map((join) => (
        <div key={join.joinId} className="ds-line ds-request" role="status">
          <span className="ds-key">Request</span>
          <span>{join.label} wants to sync your projects</span>
          <button type="button" className="primary" onClick={() => props.onReview(join)}>Review</button>
        </div>
      ))}
      {!peers.member ? (
        <div className="ds-line">
          <span className="ds-key">Other devices</span>
          <span>{peers.myJoin?.state === "pending" ? `Waiting for approval on ${peers.myJoin.memberLabel ?? "another device"}` : peers.joinable.length > 0 ? "Your other devices are syncing" : "No other device is syncing yet"}</span>
          <button type="button" onClick={props.onJoin}>{peers.myJoin?.state === "pending" ? "Show code" : "Join"}</button>
        </div>
      ) : null}
    </>
  );
}

export function JoinSheet(props: { store: SyncStore; view: SyncView; notHere: CatalogProject[]; onClose: () => void }) {
  const { store, view } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addAll, setAddAll] = useState(true);
  const peers = view.peers;
  // Add all is offered after joining, checked by default (M21 section 9). Only the sheet's own
  // button runs it: Escape, a backdrop click or Close dismisses without cloning anything (R3 L4-M3).
  const done = () => {
    if (peers?.myJoin?.state === "approved" && addAll && props.notHere.length > 0) void store.addAll(props.notHere.map((p) => p.projectId));
    props.onClose();
  };
  return (
    <SyncSheet title="Join your other devices" onClose={props.onClose}>
      <JoinSheetBody joinable={peers?.joinable ?? []} myJoin={peers?.myJoin ?? null} busy={busy} error={error} addAll={addAll} notInstalled={props.notHere.length}
        onAddAll={setAddAll} onClose={props.onClose} onDone={done}
        onJoin={(id) => {
          setBusy(true);
          void store.joinRequest(id).then((r) => { setBusy(false); if (!r.ok) setError(r.missing ? `Joining is ${NOT_YET} on this device.` : r.message); });
        }} />
    </SyncSheet>
  );
}

export function Matrix(props: {
  cols: readonly Host[];
  rows: readonly CatalogProject[];
  view: Pick<SyncView, "status">;
  now: number;
  selected: string | null;
  onSelect: (projectId: string) => void;
  onAdd: (projectId: string) => void;
  /** Present on a member device: each other host's header offers Stop syncing (peer.revoke). */
  onRevoke?: (hostId: string) => void;
  /** Opens drain & install options for any host device (this device or a connected peer/node). */
  onUpdate?: (hostId: string) => void;
}) {
  const { cols, rows, now } = props;
  const me = cols[0]!;
  return (
    <div className="ds-matrix-scroll">
      <table className="ds-matrix">
        <thead>
          <tr>
            <th scope="col" className="ds-corner">Project</th>
            {cols.map((host) => (
              <th key={host.hostId} scope="col" className={`ds-host ${host.kind}`} data-host={host.hostId}>
                <span className="ds-host-name">{host.kind === "this" ? `${host.label} (this device)` : host.kind === "phone" ? `${host.label} (${platformLabel(host.platform, host.label)})` : host.label}</span>
                {host.model !== null ? <span className="ds-fact">{host.model}</span> : null}
                {headerFacts(host, me, now).map((f) => <span key={f.text} className={`ds-fact${f.tone !== undefined ? ` ${f.tone}` : ""}`}>{f.text}</span>)}
                {host.kind !== "phone" && (props.onUpdate !== undefined || (host.kind === "mac" && props.onRevoke !== undefined)) ? (
                  <div className="ds-host-actions">
                    {props.onUpdate !== undefined ? (
                      <button type="button" className={`ds-link ds-update${versionDiffers(host, me) || schemaDiffers(host, me) ? " warn" : ""}`}
                        onClick={() => props.onUpdate!(host.hostId)}>
                        {versionDiffers(host, me) ? "Drain / Update…" : "Drain options…"}
                      </button>
                    ) : null}
                    {host.kind === "mac" && props.onRevoke !== undefined ? (
                      <button type="button" className="ds-link ds-revoke" onClick={() => props.onRevoke!(host.hostId)}>Stop syncing</button>
                    ) : null}
                  </div>
                ) : null}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? <tr><td colSpan={cols.length + 1} className="ds-muted">No projects yet.</td></tr> : null}
          {rows.map((project) => (
            <tr key={project.projectId} className={props.selected === project.projectId ? "selected" : undefined}>
              <th scope="row">
                <button type="button" className="ds-project" aria-expanded={props.selected === project.projectId} onClick={() => props.onSelect(project.projectId)}>
                  {project.name}
                </button>
              </th>
              {cols.map((host) => (
                <MatrixCell key={host.hostId} cell={cellFor(project, host, cols, props.view.status)} host={host} now={now}
                  onAdd={() => props.onAdd(project.projectId)} onOpen={() => props.onSelect(project.projectId)} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MatrixCell(props: { cell: Cell; host: Host; now: number; onAdd?: () => void; onOpen?: () => void }) {
  const { cell, host } = props;
  const text = cellText(cell, props.now);
  return (
    <td className={`ds-cell ${cell.kind} ${text.tone}`} data-state={cell.kind}>
      <span className="ds-cell-label">{text.label}</span>
      {text.detail !== null ? <span className="ds-cell-detail">{text.detail}</span> : null}
      {cell.kind === "not_here" && host.kind === "this" && props.onAdd !== undefined ? (
        <button type="button" className="ds-add" onClick={props.onAdd}>Add to this device</button>
      ) : null}
      {cell.kind === "conflict" && props.onOpen !== undefined ? <button type="button" className="ds-link" onClick={props.onOpen}>Show copies</button> : null}
    </td>
  );
}

/** "from Mac mini": the Mac the copy's version came from (L3's copy_origin host ID). */
function conflictFrom(file: ConflictFile, macs: readonly Host[]): string | null {
  const label = macs.find((h) => h.hostId === file.copyOrigin)?.label ?? null;
  return label === null ? null : `from ${label}`;
}

function conflictRoot(file: ConflictFile, projectId: string): FileRoot | null {
  if (file.scope === "task") return file.ownerId === null ? null : { kind: "task", task_id: file.ownerId };
  if (file.scope === "project") return { kind: "project", project_id: file.ownerId ?? projectId };
  return null;
}

export function ProjectDetail(props: {
  project: CatalogProject;
  cols: readonly Host[];
  view: Pick<SyncView, "status">;
  store: SyncStore;
  now: number;
  intents?: Pick<WorkbenchIntents, "openDocument"> | undefined;
  initialConflicts?: ConflictFile[] | "missing" | undefined;
  onAdd: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const { project, cols, store } = props;
  const macs = cols.filter((h) => h.kind !== "phone");
  const me = cols[0]!;
  const [conflicts, setConflicts] = useState<ConflictFile[] | "missing" | "loading" | string>(props.initialConflicts ?? "loading");
  useEffect(() => {
    if (props.initialConflicts !== undefined) return;
    const run = { live: true };
    void store.conflicts(project.projectId).then((r) => {
      if (run.live) setConflicts("files" in r ? r.files : "missing" in r ? "missing" : r.error);
    });
    return () => { run.live = false; };
  }, [store, project.projectId, props.initialConflicts]);

  const origins = [...new Set(project.hosts.flatMap((h) => h.repositories.map((r) => r.originUrl)))].sort();
  const hereKind = cellFor(project, me, cols, props.view.status).kind;
  const installedHere = hereKind !== "not_here" && hereKind !== "offline";

  return (
    <section className="settings-card ds-detail" aria-label={`${project.name} on each device`}>
      <div className="settings-card-title">
        <h3>{project.name}</h3>
        <span className="ds-spacer" />
        {installedHere ? <button type="button" className="danger" onClick={props.onRemove}>Remove from this device</button>
          : hereKind === "not_here" ? <button type="button" className="primary" onClick={props.onAdd}>Add to this device</button> : null}
        <button type="button" onClick={props.onClose} aria-label="Close project detail">Close</button>
      </div>
      <h4>Repositories</h4>
      {origins.length === 0 ? <p className="ds-muted">No repository details yet.</p> : null}
      {origins.map((origin) => (
        <div key={origin} className="ds-repo">
          <div className="ds-repo-name">{repoName(origin)}</div>
          <ul>
            {macs.map((host) => {
              const repo = project.hosts.find((h) => h.hostId === host.hostId)?.repositories.find((r) => r.originUrl === origin) ?? null;
              return (
                <li key={host.hostId}>
                  <span>{repoLine(host.label, repo?.path == null ? null : repo.mainHead, repo?.ahead ?? null, repo?.behind ?? null)}</span>
                  {repo?.path != null ? <code className="ds-path">{repo.path}</code> : null}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      <h4>Running agents</h4>
      <ul className="ds-agents">
        {macs.map((host) => {
          const n = project.hosts.find((h) => h.hostId === host.hostId)?.runningAgents ?? 0;
          return <li key={host.hostId}>{host.label}: {n === 0 ? "none" : `${n} running`}</li>;
        })}
      </ul>
      <h4>Conflict copies</h4>
      {conflicts === "loading" ? <p className="ds-muted">Loading…</p>
        : conflicts === "missing" ? <p className="ds-muted" data-state="missing">Conflict copies are {NOT_YET} on this device.</p>
        : typeof conflicts === "string" ? <p className="ds-muted">Did not load: {conflicts}</p>
        : conflicts.length === 0 ? <p className="ds-muted">None</p>
        : (
          <ul className="ds-conflicts">
            {conflicts.map((file) => {
              const root = conflictRoot(file, project.projectId);
              return (
                <li key={`${file.scope}/${file.ownerId ?? ""}/${file.conflictPath}`}>
                  <span>{file.taskKey !== null ? `${file.taskKey}: ${file.path}` : file.path}</span>
                  <span className="ds-muted">{[conflictFrom(file, macs), clockTime(file.createdAt, props.now)].filter((p) => p !== null).join(", ")}</span>
                  {root !== null && props.intents !== undefined ? (
                    <button type="button" className="ds-link" onClick={() => props.intents!.openDocument(root, file.conflictPath, file.conflictPath.split("/").pop())}>Open copy</button>
                  ) : root === null && file.scope === "user" ? (
                    // R3 L4-m3: no file root reaches the support folder's user/ files yet, so say where the copy is.
                    <code className="ds-path" title="In the Kairos support folder">user/{file.conflictPath}</code>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}

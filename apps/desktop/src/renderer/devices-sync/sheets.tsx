// KAI-193 L4: the Devices and sync sheets (M21 sections 6, 9, and 10): Add to this Mac,
// Remove from this Mac, Join a peer set (new Mac), and Approve a join (member Mac).
// Each sheet is a pure view over props plus a few callbacks, so tests render every state.
import { useEffect, useState, type ReactNode } from "react";
import type { SyncResult, SyncStore } from "./store.js";
import { isOnlyCopyRefusal, ONLY_COPY_TEXT } from "./store.js";
import { repoName } from "./model.js";
import type { AddProgress, CatalogProject, Host, JoinableSet, MyJoin, PendingJoin, ProposedRepo } from "./types.js";
import type { InstallStatus } from "../updates/store.js";
import { DRAIN_WARNING } from "../updates/UpdatesCard.js";

export function SyncSheet(props: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  return (
    <div className="fq-sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div className={`fq-sheet ds-sheet${props.wide === true ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={props.title}
        onKeyDown={(e) => { if (e.key === "Escape") props.onClose(); }}>
        <h2>{props.title}</h2>
        {props.children}
      </div>
    </div>
  );
}

/** "123 456": the six-digit short authentication string, split for reading aloud. */
export function codeText(code: string): string {
  const digits = code.replace(/\D/g, "");
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : code;
}

export function JoinCode(props: { code: string }) {
  return <div className="ds-code" aria-label={`Code ${props.code}`}>{codeText(props.code)}</div>;
}

// ---- Add to this Mac (M21 section 9) ----

export type AddSheetState =
  | { phase: "loading" }
  | { phase: "missing" }
  | { phase: "error"; message: string }
  | { phase: "choose"; repos: ProposedRepo[] }
  | { phase: "adding"; progress: AddProgress | null };

export function AddSheetBody(props: {
  project: Pick<CatalogProject, "name">;
  state: AddSheetState;
  onPath?: (index: number, path: string) => void;
  onAdd?: () => void;
  onClose: () => void;
}) {
  const { state } = props;
  if (state.phase === "loading") return <><p className="ds-muted">Reading where each repository would go…</p><SheetButtons onClose={props.onClose} /></>;
  if (state.phase === "missing") {
    return <><p className="ds-muted" data-state="missing">Adding projects is not available yet on this device. It arrives with a Kairos update.</p><SheetButtons onClose={props.onClose} /></>;
  }
  if (state.phase === "error") return <><p className="mark-error" role="alert">{state.message}</p><SheetButtons onClose={props.onClose} /></>;
  if (state.phase === "adding") {
    const p = state.progress;
    const pct = p !== null && p.total > 0 ? Math.round((p.done / p.total) * 100) : null;
    return (
      <>
        <p>{p?.error ?? p?.step ?? "Starting…"}</p>
        {p?.error == null ? <progress max={100} value={pct ?? undefined} aria-label="Add progress" /> : null}
        {p?.finished === true && p.error === null ? <p className="ds-ok">{props.project.name} is on this device. Its tasks appear in the queue.</p> : null}
        <SheetButtons onClose={props.onClose} closeLabel={p?.finished === true ? "Done" : "Hide"} />
      </>
    );
  }
  return (
    <>
      <p className="ds-muted">Kairos clones each repository with GitHub, then copies the project&apos;s tasks and documents from your other devices. Change a folder if you keep clones elsewhere.</p>
      <div className="ds-repos">
        {state.repos.length === 0 ? <p className="ds-muted">This project has no repositories. Only its tasks and documents are copied.</p> : null}
        {state.repos.map((repo, i) => (
          <label key={repo.originUrl} className="ds-repo-field">
            <span className="ds-repo-name">{repoName(repo.originUrl)}</span>
            <input type="text" value={repo.path} spellCheck={false} disabled={repo.existing} aria-label={`Folder for ${repoName(repo.originUrl)}`}
              onChange={(e) => props.onPath?.(i, e.target.value)} />
            {repo.existing ? <small className="ds-muted">Already cloned here, so Kairos uses this clone</small> : null}
          </label>
        ))}
      </div>
      <SheetButtons onClose={props.onClose} primary={{ label: "Add to this device", onClick: () => props.onAdd?.(), disabled: state.repos.some((r) => r.path.trim() === "") }} />
    </>
  );
}

export function AddToMacSheet(props: { store: SyncStore; project: CatalogProject; onClose: () => void }) {
  const { store, project } = props;
  const [state, setState] = useState<AddSheetState>({ phase: "loading" });
  const [progress, setProgress] = useState<AddProgress | null>(store.current.adds.get(project.projectId) ?? null);
  useEffect(() => store.subscribe((v) => setProgress(v.adds.get(project.projectId) ?? null)), [store, project.projectId]);
  useEffect(() => {
    const run = { live: true };
    void store.propose(project.projectId).then((r) => {
      if (!run.live) return;
      setState("repos" in r ? { phase: "choose", repos: r.repos } : "missing" in r ? { phase: "missing" } : { phase: "error", message: r.error });
    });
    return () => { run.live = false; };
  }, [store, project.projectId]);
  const shown: AddSheetState = state.phase === "adding" ? { phase: "adding", progress } : state;
  return (
    <SyncSheet title={`Add ${project.name} to this device`} onClose={props.onClose}>
      <AddSheetBody project={project} state={shown} onClose={props.onClose}
        onPath={(i, path) => setState((s) => s.phase === "choose" ? { phase: "choose", repos: s.repos.map((r, j) => (j === i ? { ...r, path } : r)) } : s)}
        onAdd={() => {
          if (state.phase !== "choose") return;
          const choices = state.repos;
          setState({ phase: "adding", progress: null });
          void store.add(project.projectId, choices);
        }} />
    </SyncSheet>
  );
}

// ---- Remove from this Mac ----

export function RemoveSheetBody(props: { project: Pick<CatalogProject, "name">; busy: boolean; result: SyncResult | null; onRemove: () => void; onClose: () => void }) {
  const onlyCopy = isOnlyCopyRefusal(props.result);
  return (
    <>
      <p>Kairos stops syncing {props.project.name} here and deletes this device&apos;s copy of its tasks and documents.</p>
      {/* After L1's only-copy refusal, no other device has a copy to keep, so that half is left out. */}
      <p className="ds-ok">{onlyCopy ? "Your repository clones stay where they are." : "Your repository clones stay where they are, and your other devices keep their copies."}</p>
      {props.result !== null && !props.result.ok ? (
        <p className={props.result.missing ? "ds-muted" : "mark-error"} role="alert">
          {props.result.missing ? "Removing projects is not available yet on this device." : onlyCopy ? ONLY_COPY_TEXT : props.result.message}
        </p>
      ) : null}
      {onlyCopy ? <p className="ds-muted">Add it on another device and let it finish syncing, then remove it here.</p> : null}
      {/* Retrying cannot pass the only-copy guard, so Remove stays off until the sheet is reopened. */}
      <SheetButtons onClose={props.onClose} primary={{ label: props.busy ? "Removing…" : "Remove from this device", onClick: props.onRemove, disabled: props.busy || onlyCopy, danger: true }} />
    </>
  );
}

export function RemoveSheet(props: { store: SyncStore; project: CatalogProject; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  return (
    <SyncSheet title={`Remove ${props.project.name} from this device?`} onClose={props.onClose}>
      <RemoveSheetBody project={props.project} busy={busy} result={result} onClose={props.onClose}
        onRemove={() => {
          setBusy(true);
          void props.store.remove(props.project.projectId).then((r) => {
            setBusy(false);
            if (r.ok) props.onClose();
            else setResult(r);
          });
        }} />
    </SyncSheet>
  );
}

// ---- Revoke another Mac (M21 section 6) ----

export function RevokeSheetBody(props: { label: string; busy: boolean; result: SyncResult | null; onRevoke: () => void; onClose: () => void }) {
  return (
    <>
      <p>{props.label} stops syncing with your devices at once. Its copy of your projects stays on it but no longer updates.</p>
      <p className="ds-muted">To sync again, {props.label} must ask to join and be approved, with a new code.</p>
      {props.result !== null && !props.result.ok ? (
        <p className={props.result.missing ? "ds-muted" : "mark-error"} role="alert">{props.result.missing ? "Revoking devices is not available yet on this device." : props.result.message}</p>
      ) : null}
      <SheetButtons onClose={props.onClose} primary={{ label: props.busy ? "Revoking…" : `Stop syncing with ${props.label}`, onClick: props.onRevoke, disabled: props.busy, danger: true }} />
    </>
  );
}

export function RevokeSheet(props: { store: SyncStore; hostId: string; label: string; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncResult | null>(null);
  return (
    <SyncSheet title={`Stop syncing with ${props.label}?`} onClose={props.onClose}>
      <RevokeSheetBody label={props.label} busy={busy} result={result} onClose={props.onClose}
        onRevoke={() => {
          setBusy(true);
          void props.store.revoke(props.hostId).then((r) => {
            setBusy(false);
            if (r.ok) props.onClose();
            else setResult(r);
          });
        }} />
    </SyncSheet>
  );
}

// ---- Join (new Mac) and approve (member Mac), M21 section 6 ----

export function JoinSheetBody(props: {
  joinable: readonly JoinableSet[];
  myJoin: MyJoin | null;
  busy: boolean;
  error: string | null;
  addAll: boolean;
  notInstalled: number;
  onAddAll: (next: boolean) => void;
  onJoin: (peerSetId: string) => void;
  /** Dismiss (Escape, the backdrop, Close): never adds anything. */
  onClose: () => void;
  /** The approved sheet's explicit button: adds every project when the box is checked. */
  onDone: () => void;
}) {
  const { myJoin } = props;
  if (myJoin !== null && myJoin.state === "pending") {
    return (
      <>
        <p>On {myJoin.memberLabel ?? "a device already syncing"}, open the request and check that it shows this code. Then choose Approve there.</p>
        <JoinCode code={myJoin.code} />
        <p className="ds-muted">Waiting for approval…</p>
        <SheetButtons onClose={props.onClose} closeLabel="Hide" />
      </>
    );
  }
  if (myJoin !== null && myJoin.state === "approved") {
    return (
      <>
        <p className="ds-ok">This device now syncs with your other devices.</p>
        <label className="ds-check">
          <input type="checkbox" checked={props.addAll} onChange={(e) => props.onAddAll(e.target.checked)} />
          <span>Add all projects to this device ({props.notInstalled} not here yet)</span>
        </label>
        <p className="ds-muted">Kairos clones nothing yet. For a project whose repositories are not here, choose Add to this device on its row and confirm the folders.</p>
        {/* R3 L4-M3: only this button adds; dismissing the sheet adds nothing. Neither clones. */}
        <SheetButtons onClose={props.onClose} closeLabel="Close"
          primary={{ label: props.addAll && props.notInstalled > 0 ? `Add ${props.notInstalled === 1 ? "1 project" : `${props.notInstalled} projects`}` : "Done", onClick: props.onDone }} />
      </>
    );
  }
  return (
    <>
      {myJoin !== null ? <p className="mark-error" role="alert">{myJoin.state === "denied" ? "The request was denied." : "The request expired."} You can ask again.</p> : null}
      {props.joinable.length === 0 ? (
        <p className="ds-muted">No device signed in to your GitHub account is syncing on your tailnet right now. Open Kairos on one of your devices and turn on sync there.</p>
      ) : (
        <ul className="ds-joinable">
          {props.joinable.map((set) => (
            <li key={set.peerSetId}>
              <span>{set.hosts.length === 0 ? "Your devices" : set.hosts.join(", ")}</span>
              {set.githubLogin !== null ? <small className="ds-muted">GitHub {set.githubLogin}</small> : null}
              <button type="button" className="primary" disabled={props.busy} onClick={() => props.onJoin(set.peerSetId)}>Ask to join</button>
            </li>
          ))}
        </ul>
      )}
      {props.error !== null ? <p className="mark-error" role="alert">{props.error}</p> : null}
      <SheetButtons onClose={props.onClose} />
    </>
  );
}

export function ApproveSheetBody(props: { join: PendingJoin; busy: boolean; error: string | null; onApprove: () => void; onDeny: () => void; onClose: () => void }) {
  const { join } = props;
  return (
    <>
      <p>{join.label}{join.model !== null && !join.model.startsWith(join.label) ? ` (${join.model})` : ""} wants to sync your projects. Approve only if its screen shows this same code.</p>
      <JoinCode code={join.code} />
      <p className="ds-muted">Approving lets it read and change every synced project, task, and document. You can revoke it later.</p>
      {props.error !== null ? <p className="mark-error" role="alert">{props.error}</p> : null}
      <div className="ds-sheet-buttons">
        <button type="button" onClick={props.onClose}>Later</button>
        <button type="button" className="danger" disabled={props.busy} onClick={props.onDeny}>Deny</button>
        <button type="button" className="primary" disabled={props.busy} onClick={props.onApprove}>Approve</button>
      </div>
    </>
  );
}

export function ApproveSheet(props: { store: SyncStore; join: PendingJoin; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = (fn: () => Promise<SyncResult>) => {
    setBusy(true);
    void fn().then((r) => {
      setBusy(false);
      if (r.ok) props.onClose();
      else setError(r.missing ? "Approving devices is not available yet on this device." : r.message);
    });
  };
  return (
    <SyncSheet title={`Let ${props.join.label} join?`} onClose={props.onClose}>
      <ApproveSheetBody join={props.join} busy={busy} error={error} onClose={props.onClose}
        onApprove={() => act(() => props.store.approve(props.join.joinId))} onDeny={() => act(() => props.store.deny(props.join.joinId))} />
    </SyncSheet>
  );
}

// ---- Per-device drain and install options (KAI-343) ----

export function DeviceUpdateSheet(props: { store: SyncStore; host: Host; view: { peers: { autoUpdatePeers?: boolean | null } | null; saving: boolean }; onClose: () => void }) {
  const { store, host } = props;
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<InstallStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const check = () => {
    setLoading(true);
    setError(null);
    void store.installStatus(host).then((res) => {
      setLoading(false);
      if ("error" in res) { setStatus(null); setError(res.error); }
      else setStatus(res);
    });
  };
  useEffect(() => {
    let live = true;
    void store.installStatus(host).then((res) => {
      if (!live) return;
      setLoading(false);
      if ("error" in res) { setStatus(null); setError(res.error); }
      else setStatus(res);
    });
    return () => { live = false; };
  }, [store, host]);

  const canDrain = status !== null && status.available && status.drain_owed && !status.job.running && status.target !== null;
  const runDrain = () => {
    if (!status?.target) return;
    setBusy(true);
    setMessage(null);
    void store.drainHost(host, status.target).then((r) => {
      setBusy(false);
      setConfirming(false);
      if (r.ok) {
        setMessage(typeof r.body["message"] === "string" ? r.body["message"] : "Update started.");
        check();
      } else setError(r.message);
    });
  };

  return (
    <SyncSheet title={`Updates and drain options: ${host.label}`} onClose={props.onClose} wide>
      {loading && status === null ? <p className="ds-muted">Checking {host.label}…</p> : null}
      {error !== null ? <p className="mark-error" role="alert">{error}</p> : null}
      {status !== null ? (
        <>
          <p>
            <strong>
              {!status.available ? "Updates unavailable"
                : status.job.running ? (status.job.waiting ? "Drain waiting in queue" : "Drain running")
                : status.drain_owed ? "Drain / update available"
                : "Up to date"}
            </strong>
            {status.note !== null ? <> — {status.note}</> : null}
          </p>
          <dl className="general-info">
            {host.kairosVersion !== null ? <div><dt>Running version</dt><dd>{host.kairosVersion}</dd></div> : null}
            {host.schemaVersion !== null ? <div><dt>Schema</dt><dd>{host.schemaVersion}</dd></div> : null}
            {status.last_drain !== null ? <div><dt>Last drain</dt><dd>{status.last_drain.commit.slice(0, 8)}</dd></div> : null}
            {status.target !== null ? <div><dt>Target commit</dt><dd>{status.target.slice(0, 8)}</dd></div> : null}
            {status.job.log !== null ? <div><dt>Log</dt><dd><code>{status.job.log}</code></dd></div> : null}
          </dl>
          {status.drain_owed && status.commits.length > 0 ? (
            <ul className="updates-commits" aria-label="Commits waiting for a drain">
              {status.commits.slice(0, 8).map((c) => <li key={c.sha}><code>{c.sha.slice(0, 8)}</code> {c.subject}</li>)}
              {status.commits.length > 8 ? <li>and {status.commits.length - 8} more</li> : null}
            </ul>
          ) : null}
        </>
      ) : null}
      {props.view.peers?.autoUpdatePeers != null ? (
        <label className="ds-check">
          <input type="checkbox" checked={props.view.peers.autoUpdatePeers} disabled={props.view.saving}
            onChange={(e) => void store.setAutoUpdatePeers(e.target.checked)} />
          <span>Auto-update connected devices after a drain</span>
        </label>
      ) : null}
      {message !== null ? <p className="ds-ok" role="status">{message}</p> : null}
      {confirming ? (
        <div className="updates-confirm">
          <span>{DRAIN_WARNING}</span>
          <div className="ds-sheet-buttons">
            <button type="button" onClick={() => setConfirming(false)} disabled={busy}>Cancel</button>
            <button type="button" className="danger" onClick={runDrain} disabled={busy}>{busy ? "Starting…" : `Drain ${host.label} now`}</button>
          </div>
        </div>
      ) : (
        <div className="ds-sheet-buttons">
          <button type="button" onClick={check} disabled={loading}>Check again</button>
          <button type="button" onClick={props.onClose}>Close</button>
          <button type="button" className={canDrain ? "primary" : undefined} disabled={!canDrain || busy} onClick={() => setConfirming(true)}>
            {host.kind === "this" ? "Drain now…" : `Drain ${host.label}…`}
          </button>
        </div>
      )}
    </SyncSheet>
  );
}

function SheetButtons(props: { onClose: () => void; closeLabel?: string; primary?: { label: string; onClick: () => void; disabled?: boolean; danger?: boolean } }) {
  return (
    <div className="ds-sheet-buttons">
      <button type="button" onClick={props.onClose}>{props.closeLabel ?? "Cancel"}</button>
      {props.primary !== undefined ? (
        <button type="button" className={props.primary.danger === true ? "danger" : "primary"} disabled={props.primary.disabled} onClick={props.primary.onClick}>{props.primary.label}</button>
      ) : null}
    </div>
  );
}

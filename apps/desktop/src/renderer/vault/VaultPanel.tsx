// KAI-298: the Vault tab of Review's project view (Main branch | Worktree | Docs | Vault), and the parts
// the full Vault Manager (VaultManagerPanel.tsx) shares with it: the lock screen, pending agent
// requests, the filter bar, entry rows, and the Add/Edit form.
//
// Every value shows masked. Only the user's View click reveals one (vault.reveal), with a countdown
// that hides it again; Hide, locking, switching projects and closing the panel hide it sooner. Agents
// never see values: they run `kairos vault run --keys KEY -- <command>`, which each row copies.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { VAULT_KIND_LABELS, type VaultEntryKind, type VaultEntryMeta, type VaultSecretRequest, type VaultStatus } from "@kairos/domain/vault";
import type { KairosBridge } from "../bridge.js";
import { IconCheck, IconClose, IconCopy, IconGear, IconPlus, IconSearch, IconTerminal } from "../queue/icons.js";
import {
  VAULT_FILTERS, VAULT_FILTER_LABELS, VAULT_KIND_PILLS, VAULT_MASK, draftFromEntry, draftFromRequest, emptyEntryDraft, entryDraftError, filterVaultEntries, revealSecondsLeft,
  unlockPrompt, vaultCounts, vaultRunCommand, vaultStatusPill, vaultStoreFor, vaultWhen,
  type VaultEntryDraft, type VaultFilter, type VaultSnapshot, type VaultStore,
} from "./model.js";

// ------------------------------------------------------------------ icons (currentColor, the queue rail's style)

function Svg(props: { size?: number; children: ReactNode }) {
  const size = props.size ?? 14;
  return <svg className="fq-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{props.children}</svg>;
}
export const IconShield = (p: { size?: number }) => <Svg size={p.size ?? 14}><path d="M8 1.75l5 2v4c0 3.1-2.1 5.5-5 6.5-2.9-1-5-3.4-5-6.5v-4z" /><path d="M5.8 8.1l1.6 1.6 2.9-3" /></Svg>;
export const IconLock = (p: { size?: number }) => <Svg size={p.size ?? 14}><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2" /></Svg>;
export const IconUnlock = (p: { size?: number }) => <Svg size={p.size ?? 14}><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.2 7V5a2.8 2.8 0 0 1 5.4-1" /></Svg>;
export const IconEye = () => <Svg size={13}><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></Svg>;
export const IconEyeOff = () => <Svg size={13}><path d="M2.5 2.5l11 11M6.6 3.7A6.6 6.6 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11.4 11.4 0 0 1-1.9 2.5M4.4 4.9A11 11 0 0 0 1.5 8S3.9 12.5 8 12.5a6.3 6.3 0 0 0 2.6-.6" /></Svg>;
export const IconOpenFull = () => <Svg size={13}><path d="M9.5 2.5h4v4M13.5 2.5L8.5 7.5M6.5 13.5h-4v-4M2.5 13.5l5-5" /></Svg>;
export const IconTrash = () => <Svg size={13}><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9" /></Svg>;
export const IconEdit = () => <Svg size={13}><path d="M10.5 2.5l3 3-7.5 7.5H3v-3z" /></Svg>;

// ------------------------------------------------------------------ shared hooks

/** The project's store, read live; reads on mount and again each time the panel shows. */
export function useVaultStore(bridge: KairosBridge, projectId: string, visible: boolean): { store: VaultStore; snap: VaultSnapshot } {
  const store = vaultStoreFor(bridge, projectId);
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => { if (visible) void store.refresh(); }, [store, visible]);
  return { store, snap };
}

/** Copies text; true when the clipboard took it. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** A button that copies and says so for a moment. */
export function CopyButton(props: { text: () => string; label: string; title: string; className?: string; icon?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button type="button" className={`vault-btn${props.className !== undefined ? ` ${props.className}` : ""}`} title={props.title} aria-label={props.title}
      onClick={() => { void copyText(props.text()).then(setCopied); }}>
      {copied ? <IconCheck /> : props.icon ?? <IconCopy />}<span>{copied ? "Copied" : props.label}</span>
    </button>
  );
}

// ------------------------------------------------------------------ status, notices, lock screen

export function VaultStatusPill(props: { status: Pick<VaultStatus, "locked" | "protection"> }) {
  const pill = vaultStatusPill(props.status);
  return (
    <span className="vault-pills">
      <span className={`vault-pill vault-pill-${pill.tone}`}>{pill.tone === "locked" ? <IconLock size={11} /> : <IconUnlock size={11} />}{pill.text}</span>
      {pill.badge !== null ? <span className="vault-pill vault-pill-mode">{pill.badge}</span> : null}
    </span>
  );
}

export function VaultNotice(props: { snap: VaultSnapshot; store: VaultStore }) {
  const { notice } = props.snap;
  if (notice === null) return null;
  return (
    <div className={`vault-notice vault-notice-${notice.tone}`} role={notice.tone === "danger" ? "alert" : "status"}>
      <span>{notice.text}</span>
      <button type="button" className="vault-icon-btn" aria-label="Dismiss" title="Dismiss" onClick={() => props.store.dismissNotice()}><IconClose /></button>
    </div>
  );
}

/** What shows instead of the vault when it cannot load: the update hint, or the error with Retry. */
export function VaultUnavailable(props: { snap: VaultSnapshot; store: VaultStore }) {
  const { snap } = props;
  if (snap.phase === "loading") return <div className="vault-empty">Opening the vault…</div>;
  return (
    <div className="vault-empty" role="alert">
      <IconShield size={22} />
      <p>{snap.error ?? "The vault could not be read."}</p>
      {snap.phase === "error" ? <button type="button" className="vault-btn" onClick={() => void props.store.refresh()}>Retry</button> : null}
    </div>
  );
}

export function VaultLockScreen(props: { snap: VaultSnapshot; store: VaultStore; wide?: boolean }) {
  const { snap, store } = props;
  const [password, setPassword] = useState("");
  const id = useId();
  const status = snap.status!;
  const prompt = unlockPrompt(status.protection);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password === "" || snap.busy !== null) return;
    const typed = password;
    setPassword(""); // The password never outlives the attempt.
    void store.unlock(typed);
  };
  const failed = snap.notice?.tone === "danger" ? snap.notice.text : null;
  return (
    <form className={`vault-lock${props.wide === true ? " wide" : ""}`} onSubmit={submit} aria-label="Unlock the vault">
      <div className="vault-lock-icon"><IconLock size={26} /></div>
      <h3>Vault locked</h3>
      <p className="vault-muted">{status.protection === "system_password" ? "This vault is protected by your Mac login password." : "This vault is protected by its own password."} Agents never read values, locked or not.</p>
      <label className="vault-field" htmlFor={id}><span>{prompt}</span></label>
      <input id={id} className="vault-input" type="password" autoComplete="current-password" spellCheck={false} value={password} placeholder={prompt}
        onChange={(e) => setPassword(e.target.value)} disabled={snap.busy !== null} />
      {failed !== null ? <div className="vault-field-error" role="alert">{failed}</div> : null}
      <button type="submit" className="vault-btn primary" disabled={password === "" || snap.busy !== null}><IconUnlock />{snap.busy === "Unlocking…" ? "Unlocking…" : "Unlock Vault"}</button>
    </form>
  );
}

// ------------------------------------------------------------------ pending agent requests

export function VaultPendingRequests(props: { requests: readonly VaultSecretRequest[]; store: VaultStore; busy: boolean; now: number; onAdd(request: VaultSecretRequest): void }) {
  if (props.requests.length === 0) return null;
  return (
    <section className="vault-requests" aria-label="Pending agent requests">
      <h4 className="vault-requests-head"><IconTerminal />Agents are asking for {props.requests.length === 1 ? "a key" : `${props.requests.length} keys`}</h4>
      <ul>
        {props.requests.map((r) => (
          <li key={r.request_id} className="vault-request">
            <div className="vault-request-text">
              <span className="vault-key mono">{r.key}</span>
              <span className={`vault-kind vault-kind-${r.kind}`}>{VAULT_KIND_PILLS[r.kind]}</span>
              {r.task_key !== null ? <span className="vault-request-task">{r.task_key}</span> : null}
              <span className="vault-muted vault-request-when">{vaultWhen(r.requested_at, props.now)}</span>
              <div className="vault-request-reason">{r.reason}</div>
            </div>
            <div className="vault-request-actions">
              <button type="button" className="vault-btn primary" disabled={props.busy} onClick={() => props.onAdd(r)}><IconPlus size={12} />Add</button>
              <button type="button" className="vault-btn" disabled={props.busy} onClick={() => void props.store.dismissRequest(r.request_id)}>Dismiss</button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ------------------------------------------------------------------ filters and rows

export function VaultFilterBar(props: { entries: readonly VaultEntryMeta[]; filter: VaultFilter; onFilter(f: VaultFilter): void; query: string; onQuery(q: string): void }) {
  const counts = vaultCounts(props.entries);
  return (
    <div className="vault-filters">
      <div className="vault-filter-pills" role="tablist" aria-label="Show">
        {VAULT_FILTERS.map((f) => (
          <button key={f} type="button" role="tab" aria-selected={props.filter === f} className={`vault-filter${props.filter === f ? " on" : ""}`} onClick={() => props.onFilter(f)}>
            {VAULT_FILTER_LABELS[f]} ({counts[f]})
          </button>
        ))}
      </div>
      <label className="vault-search">
        <IconSearch />
        <input type="search" value={props.query} placeholder="Search keys" aria-label="Search vault keys and descriptions" spellCheck={false}
          onChange={(e) => props.onQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") props.onQuery(""); }} />
      </label>
    </div>
  );
}

/** One entry: masked value with View (then Hide with its countdown, and Copy), Edit, the agent command, Delete. */
export function VaultEntryRow(props: { entry: VaultEntryMeta; snap: VaultSnapshot; store: VaultStore; onEdit(entry: VaultEntryMeta): void; wide?: boolean }) {
  const { entry, snap, store } = props;
  const [confirming, setConfirming] = useState(false);
  const revealed = snap.revealed.get(entry.key);
  const left = revealed !== undefined ? revealSecondsLeft(revealed.until, snap.now) : 0;
  const busy = snap.busy !== null;
  return (
    <li className={`vault-entry${props.wide === true ? " wide" : ""}`} data-key={entry.key}>
      <div className="vault-entry-head">
        <span className="vault-key mono" title={entry.key}>{entry.key}</span>
        <span className={`vault-kind vault-kind-${entry.kind}`} title={VAULT_KIND_LABELS[entry.kind]}>{VAULT_KIND_PILLS[entry.kind]}</span>
      </div>
      {entry.description !== "" || props.wide === true ? (
        <div className="vault-entry-desc">
          {entry.description !== "" ? <span>{entry.description}</span> : null}
          {props.wide === true ? <span className="vault-entry-used" title={entry.last_used_at ?? undefined}>{entry.use_count > 0 ? joinDisplayParts([`Used ${entry.use_count}×`, vaultWhen(entry.last_used_at, snap.now)]) : "Not used yet"}</span> : null}
        </div>
      ) : null}
      <div className="vault-entry-value">
        {revealed !== undefined
          ? <code className="vault-value revealed mono" aria-label={`${entry.key} value, hides in ${left} seconds`}>{revealed.value}</code>
          : <code className="vault-value mono" aria-label={`${entry.key} value hidden`}>{VAULT_MASK}</code>}
        {revealed !== undefined ? (
          <>
            <button type="button" className="vault-btn" title="Hide the value now" onClick={() => store.hide(entry.key)}><IconEyeOff /><span>Hide ({left}s)</span></button>
            <CopyButton text={() => store.current.revealed.get(entry.key)?.value ?? ""} label="Copy" title={`Copy ${entry.key}'s value`} />
          </>
        ) : (
          <button type="button" className="vault-btn" title="Show the value for a short time" disabled={busy || !entry.has_value} onClick={() => void store.reveal(entry.key)}><IconEye /><span>View</span></button>
        )}
      </div>
      <div className="vault-entry-actions">
        <button type="button" className="vault-btn ghost" disabled={busy} onClick={() => props.onEdit(entry)}><IconEdit /><span>Edit</span></button>
        <CopyButton className="ghost" icon={<IconTerminal />} text={() => vaultRunCommand([entry.key])} label="Copy agent cmd" title={`Copy: ${vaultRunCommand([entry.key])}`} />
        {confirming ? (
          <span className="vault-confirm" role="group" aria-label={`Delete ${entry.key}?`}>
            <span>Delete {entry.key}?</span>
            <button type="button" className="vault-btn danger" disabled={busy} onClick={() => { setConfirming(false); void store.remove(entry.key); }}>Delete</button>
            <button type="button" className="vault-btn ghost" onClick={() => setConfirming(false)}>Cancel</button>
          </span>
        ) : (
          <button type="button" className="vault-btn ghost danger-text" disabled={busy} onClick={() => setConfirming(true)}><IconTrash /><span>Delete</span></button>
        )}
      </div>
    </li>
  );
}

export function VaultEntryList(props: { snap: VaultSnapshot; store: VaultStore; filter: VaultFilter; query: string; onEdit(entry: VaultEntryMeta): void; onAdd(): void; wide?: boolean }) {
  const { snap } = props;
  const shown = filterVaultEntries(snap.entries, props.filter, props.query);
  if (snap.entries.length === 0) {
    return (
      <div className="vault-empty">
        <IconShield size={22} />
        <p>No secrets or env vars yet.</p>
        <p className="vault-muted">Add API keys, tokens and settings here. Agents use them through <code className="mono">kairos vault run</code> and never see the values.</p>
        <button type="button" className="vault-btn primary" onClick={props.onAdd}><IconPlus size={12} />Add Secret / Env Var</button>
      </div>
    );
  }
  if (shown.length === 0) return <div className="vault-empty vault-muted">Nothing matches.</div>;
  return <ul className={`vault-entries${props.wide === true ? " wide" : ""}`}>{shown.map((e) => <VaultEntryRow key={e.key} entry={e} snap={snap} store={props.store} onEdit={props.onEdit} {...(props.wide === true ? { wide: true } : {})} />)}</ul>;
}

// ------------------------------------------------------------------ Add / Edit

export type VaultEditorState = { draft: VaultEntryDraft; editing: string | null };

export function VaultEntryEditor(props: { state: VaultEditorState; snap: VaultSnapshot; store: VaultStore; onClose(): void }) {
  const { snap, store } = props;
  const [draft, setDraft] = useState(props.state.draft);
  const [showValue, setShowValue] = useState(false);
  const [tried, setTried] = useState(false);
  const editing = props.state.editing;
  const keyRef = useRef<HTMLInputElement | null>(null);
  const valueRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { (editing !== null || draft.key !== "" ? valueRef : keyRef).current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const error = entryDraftError(draft, snap.entries.map((e) => e.key), editing);
  const set = (part: Partial<VaultEntryDraft>) => setDraft((d) => ({ ...d, ...part }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (error !== null || snap.busy !== null) return;
    if (await store.save(draft, editing)) props.onClose();
  };
  const kinds: VaultEntryKind[] = ["secret", "env"];
  return (
    <div className="vault-modal-backdrop" role="presentation" onKeyDown={(e) => { if (e.key === "Escape") props.onClose(); }}>
      <form className="vault-modal" role="dialog" aria-modal="true" aria-label={editing === null ? "Add to the vault" : `Edit ${editing}`} onSubmit={(e) => void submit(e)}>
        <header className="vault-modal-head">
          <h3>{editing === null ? "Add Secret / Env Var" : `Edit ${editing}`}</h3>
          <button type="button" className="vault-icon-btn" aria-label="Close" title="Close" onClick={props.onClose}><IconClose /></button>
        </header>
        <label className="vault-field"><span>Name</span>
          <input ref={keyRef} className="vault-input mono" value={draft.key} placeholder="OPENAI_API_KEY" spellCheck={false} autoComplete="off" readOnly={editing !== null}
            onChange={(e) => set({ key: e.target.value.replace(/\s/g, "") })} />
        </label>
        <div className="vault-field"><span>Kind</span>
          <div className="vault-segmented" role="radiogroup" aria-label="Kind">
            {kinds.map((k) => (
              <button key={k} type="button" role="radio" aria-checked={draft.kind === k} className={draft.kind === k ? "on" : ""} onClick={() => set({ kind: k })}>{VAULT_KIND_LABELS[k]}</button>
            ))}
          </div>
        </div>
        <label className="vault-field"><span>Value{editing !== null ? " (leave empty to keep the current value)" : ""}</span>
          <textarea ref={valueRef} className={`vault-input mono vault-value-input${showValue ? "" : " masked"}`} value={draft.value} rows={3} spellCheck={false} autoComplete="off"
            placeholder={editing !== null ? "Unchanged" : "Paste the value"} onChange={(e) => set({ value: e.target.value })} />
        </label>
        <label className="vault-check"><input type="checkbox" checked={showValue} onChange={(e) => setShowValue(e.target.checked)} /> Show while typing</label>
        <label className="vault-field"><span>Description (optional)</span>
          <input className="vault-input" value={draft.description} placeholder="What it is for" onChange={(e) => set({ description: e.target.value })} />
        </label>
        {tried && error !== null ? <div className="vault-field-error" role="alert">{error}</div> : null}
        {snap.notice?.tone === "danger" ? <div className="vault-field-error" role="alert">{snap.notice.text}</div> : null}
        <footer className="vault-modal-foot">
          <span className="vault-muted mono vault-modal-hint">{draft.key !== "" ? vaultRunCommand([draft.key.trim()]) : ""}</span>
          <button type="button" className="vault-btn" onClick={props.onClose}>Cancel</button>
          <button type="submit" className="vault-btn primary" disabled={snap.busy !== null}>{snap.busy === "Saving…" ? "Saving…" : editing === null ? "Add" : "Save"}</button>
        </footer>
      </form>
    </div>
  );
}

export function editorForRequest(request: VaultSecretRequest): VaultEditorState {
  return { draft: draftFromRequest(request), editing: null };
}
export function editorForEntry(entry: VaultEntryMeta): VaultEditorState {
  return { draft: draftFromEntry(entry), editing: entry.key };
}
export function editorForNew(): VaultEditorState {
  return { draft: emptyEntryDraft(), editing: null };
}

// ------------------------------------------------------------------ the Review tab

export type VaultPanelProps = {
  bridge: KairosBridge;
  projectId: string;
  visible: boolean;
  /** Opens the full Vault Manager in the center column (WorkbenchIntents.openProjectVault). */
  onOpenManager?: (() => void) | undefined;
};

export function VaultPanel(props: VaultPanelProps) {
  const { store, snap } = useVaultStore(props.bridge, props.projectId, props.visible);
  return <VaultPanelView store={store} snap={snap} onOpenManager={props.onOpenManager} />;
}

/** The tab's view over a store; split out so tests render it without a bridge. */
export function VaultPanelView(props: { store: VaultStore; snap: VaultSnapshot; onOpenManager?: (() => void) | undefined }) {
  const { store, snap } = props;
  const [filter, setFilter] = useState<VaultFilter>("all");
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<VaultEditorState | null>(null);
  const status = snap.status;
  const busy = snap.busy !== null;
  const openManager = (tab: "entries" | "security") => { store.setManagerTab(tab); props.onOpenManager?.(); };
  const root = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={root} className="vault vault-tab" role="region" aria-label="Project vault" aria-busy={busy}>
      <div className="vault-toolbar">
        <span className="vault-title"><IconShield />Vault</span>
        {status !== null ? <VaultStatusPill status={status} /> : null}
        <span className="vault-spacer" />
        {props.onOpenManager !== undefined ? <button type="button" className="vault-icon-btn" title="Full View: the Vault Manager" aria-label="Full View" onClick={() => openManager("entries")}><IconOpenFull /></button> : null}
        {status !== null ? (
          status.locked
            ? <button type="button" className="vault-icon-btn" title={unlockPrompt(status.protection)} aria-label="Unlock" onClick={() => root.current?.querySelector<HTMLInputElement>(".vault-lock input")?.focus()}><IconUnlock /></button>
            : <button type="button" className="vault-icon-btn" title="Lock the vault now" aria-label="Lock" disabled={busy} onClick={() => void store.lock()}><IconLock /></button>
        ) : null}
        {props.onOpenManager !== undefined ? <button type="button" className="vault-icon-btn" title="Encryption settings" aria-label="Encryption settings" onClick={() => openManager("security")}><IconGear /></button> : null}
        <button type="button" className="vault-btn primary compact" disabled={status === null || status.locked || busy} onClick={() => setEditor(editorForNew())}><IconPlus size={12} />Add</button>
      </div>
      {snap.phase !== "ready" || status === null ? <VaultUnavailable snap={snap} store={store} /> : status.locked ? <VaultLockScreen snap={snap} store={store} /> : (
        <div className="vault-body">
          {editor === null ? <VaultNotice snap={snap} store={store} /> : null}
          <VaultPendingRequests requests={status.pending_requests} store={store} busy={busy} now={snap.now} onAdd={(r) => setEditor(editorForRequest(r))} />
          <VaultFilterBar entries={snap.entries} filter={filter} onFilter={setFilter} query={query} onQuery={setQuery} />
          <VaultEntryList snap={snap} store={store} filter={filter} query={query} onEdit={(e) => setEditor(editorForEntry(e))} onAdd={() => setEditor(editorForNew())} />
          <div className="vault-footnote vault-muted">Agents run <code className="mono">kairos vault run --keys KEY -- &lt;command&gt;</code>; values stay out of their context.</div>
        </div>
      )}
      {editor !== null ? <VaultEntryEditor key={`${editor.editing ?? "new"}:${editor.draft.key}`} state={editor} snap={snap} store={store} onClose={() => { setEditor(null); store.dismissNotice(); }} /> : null}
    </div>
  );
}

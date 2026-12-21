// KAI-298: the full Vault Manager (panel kind "vaultview"), opened in Review's center column beside the
// project's Main branch | Worktree | Docs | Vault group. Four sub-tabs: Secrets & Env Vars, Import .env,
// Encryption & Security, Agent Audit Log. Values stay masked until View, as in the Vault tab, and share
// its store, so a reveal or a lock shows in both.
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { parseDotEnv, VAULT_KIND_LABELS, type VaultEntryKind, type VaultStatus } from "@kairos/domain/vault";
import type { KairosBridge } from "../bridge.js";
import { IconPlus, IconRefresh } from "../queue/icons.js";
import {
  VAULT_AUDIT_LABELS, VAULT_AUTO_LOCK_CHOICES, VAULT_MANAGER_TABS, VAULT_PROTECTION_CHOICES, auditActor, auditOutcome, configureInputFrom, importItems, importRows,
  needsCurrentPassword, protectionLabel, securityDraftError, securityDraftFrom, vaultRunCommand, vaultWhen,
  type VaultFilter, type VaultSecurityDraft, type VaultSnapshot, type VaultStore,
} from "./model.js";
import {
  CopyButton, IconLock, IconShield, VaultEntryEditor, VaultEntryList, VaultFilterBar, VaultLockScreen, VaultNotice, VaultPendingRequests, VaultStatusPill, VaultUnavailable,
  editorForEntry, editorForNew, editorForRequest, useVaultStore, type VaultEditorState,
} from "./VaultPanel.js";
import { remoteHost } from "@kairos/domain/host";

export type VaultManagerPanelProps = { bridge: KairosBridge; projectId: string; projectName: string | null; visible: boolean };

export function VaultManagerPanel(props: VaultManagerPanelProps) {
  const { store, snap } = useVaultStore(props.bridge, props.projectId, props.visible);
  return <VaultManagerView store={store} snap={snap} projectName={props.projectName} />;
}

/** The manager's view over a store; split out so tests render it without a bridge. */
export function VaultManagerView(props: { store: VaultStore; snap: VaultSnapshot; projectName: string | null }) {
  const { store, snap } = props;
  const [editor, setEditor] = useState<VaultEditorState | null>(null);
  const status = snap.status;
  const busy = snap.busy !== null;
  const tab = snap.managerTab;
  return (
    <div className="vault vault-manager" role="region" aria-label="Project Vault" aria-busy={busy}>
      <header className="vault-manager-head">
        <div className="vault-manager-title">
          <span className="vault-manager-icon"><IconShield size={20} /></span>
          <div>
            <h2>{props.projectName !== null ? `${props.projectName} Vault` : "Project Vault"}</h2>
            <div className="vault-posture"><IconShield size={12} />Agents run via <code className="mono">kairos vault run</code> without seeing values</div>
          </div>
        </div>
        <div className="vault-manager-actions">
          {status !== null ? <VaultStatusPill status={status} /> : null}
          {status !== null && !status.locked ? <button type="button" className="vault-btn" disabled={busy} onClick={() => void store.lock()}><IconLock />Lock</button> : null}
          <button type="button" className="vault-btn primary" disabled={status === null || status.locked || busy} onClick={() => { store.setManagerTab("entries"); setEditor(editorForNew()); }}><IconPlus size={12} />Add Secret / Env Var</button>
        </div>
      </header>
      <nav className="vault-subtabs" role="tablist" aria-label="Vault sections">
        {VAULT_MANAGER_TABS.map((t) => (
          <button key={t.tab} type="button" role="tab" aria-selected={tab === t.tab} className={`vault-subtab${tab === t.tab ? " on" : ""}`} onClick={() => store.setManagerTab(t.tab)}>{t.label}</button>
        ))}
      </nav>
      <div className="vault-manager-body">
        {snap.phase !== "ready" || status === null ? <VaultUnavailable snap={snap} store={store} />
          : status.locked && tab !== "audit" ? <VaultLockScreen snap={snap} store={store} wide />
          : (
            <>
              {editor === null ? <VaultNotice snap={snap} store={store} /> : null}
              {tab === "entries" ? <EntriesSection snap={snap} store={store} status={status} onEditor={setEditor} /> : null}
              {tab === "import" ? <ImportSection snap={snap} store={store} /> : null}
              {tab === "security" ? <SecuritySection key={`${status.protection}:${status.auto_lock_minutes}`} snap={snap} store={store} status={status} /> : null}
              {tab === "audit" ? <AuditSection snap={snap} store={store} /> : null}
            </>
          )}
      </div>
      {editor !== null ? <VaultEntryEditor key={`${editor.editing ?? "new"}:${editor.draft.key}`} state={editor} snap={snap} store={store} onClose={() => { setEditor(null); store.dismissNotice(); }} /> : null}
    </div>
  );
}

function EntriesSection(props: { snap: VaultSnapshot; store: VaultStore; status: VaultStatus; onEditor(state: VaultEditorState): void }) {
  const { snap, store, status } = props;
  const [filter, setFilter] = useState<VaultFilter>("all");
  const [query, setQuery] = useState("");
  return (
    <section className="vault-section" aria-label="Secrets and env vars">
      <VaultPendingRequests requests={status.pending_requests} store={store} busy={snap.busy !== null} now={snap.now} onAdd={(r) => props.onEditor(editorForRequest(r))} />
      <VaultFilterBar entries={snap.entries} filter={filter} onFilter={setFilter} query={query} onQuery={setQuery} />
      <VaultEntryList snap={snap} store={store} filter={filter} query={query} onEdit={(e) => props.onEditor(editorForEntry(e))} onAdd={() => props.onEditor(editorForNew())} wide />
      {snap.entries.length > 0 ? (
        <div className="vault-snippet">
          <div className="vault-snippet-head">For agents</div>
          <p className="vault-muted">Agents inject keys into one command inside Kairos; the output comes back with every value scrubbed.</p>
          <SnippetLine text={vaultRunCommand(snap.entries.slice(0, 2).map((e) => e.key), "npm run deploy")} />
          <SnippetLine text={vaultRunCommand([], "pytest")} />
          <SnippetLine text={'kairos vault request NEW_KEY --reason "what it is for"'} />
        </div>
      ) : null}
    </section>
  );
}

function SnippetLine(props: { text: string }) {
  const { text } = props;
  return (
    <div className="vault-snippet-line">
      <code className="mono">{text}</code>
      <CopyButton className="ghost" text={() => text} label="Copy" title={`Copy: ${text}`} />
    </div>
  );
}

function ImportSection(props: { snap: VaultSnapshot; store: VaultStore }) {
  const { snap, store } = props;
  const [text, setText] = useState("");
  const [kinds, setKinds] = useState<Record<string, VaultEntryKind>>({});
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [overwrite, setOverwrite] = useState(false);
  const parsed = useMemo(() => parseDotEnv(text), [text]);
  const rows = useMemo(() => importRows(parsed, snap.entries.map((e) => e.key), kinds, excluded), [parsed, snap.entries, kinds, excluded]);
  const items = importItems(rows, overwrite);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (items.length === 0 || snap.busy !== null) return;
    if (await store.importEnv(items, overwrite)) { setText(""); setKinds({}); setExcluded(new Set()); }
  };
  const toggle = (key: string, on: boolean) => setExcluded((prev) => { const next = new Set(prev); if (on) next.delete(key); else next.add(key); return next; });
  return (
    <form className="vault-section vault-import" aria-label="Import .env" onSubmit={(e) => void submit(e)}>
      <p className="vault-muted">Paste a <code className="mono">.env</code> file. Names that look secret (TOKEN, KEY, PASSWORD…) import as secrets; switch any row before importing. Nothing is saved until Import.</p>
      <textarea className="vault-input mono vault-import-text" rows={8} value={text} spellCheck={false} autoComplete="off" placeholder={"# .env\nOPENAI_API_KEY=sk-…\nNODE_ENV=production"}
        aria-label=".env text" onChange={(e) => setText(e.target.value)} />
      {parsed.errors.length > 0 ? (
        <ul className="vault-import-errors" role="alert">
          {parsed.errors.map((e) => <li key={e.line}>Line {e.line}: {e.message}</li>)}
        </ul>
      ) : null}
      {rows.length > 0 ? (
        <table className="vault-table">
          <thead><tr><th scope="col">Import</th><th scope="col">Name</th><th scope="col">Kind</th><th scope="col">Value</th><th scope="col">Line</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className={r.include ? "" : "off"}>
                <td><input type="checkbox" checked={r.include} aria-label={`Import ${r.key}`} onChange={(e) => toggle(r.key, e.target.checked)} /></td>
                <td><span className="vault-key mono">{r.key}</span>{r.exists ? <span className="vault-exists" title="Already in the vault">{overwrite ? "replaces" : "exists, skipped"}</span> : null}</td>
                <td>
                  <div className="vault-segmented small" role="radiogroup" aria-label={`${r.key} kind`}>
                    {(["secret", "env"] as const).map((k) => (
                      <button key={k} type="button" role="radio" aria-checked={r.kind === k} className={r.kind === k ? "on" : ""} onClick={() => setKinds((prev) => ({ ...prev, [r.key]: k }))}>{VAULT_KIND_LABELS[k]}</button>
                    ))}
                  </div>
                </td>
                <td><code className="vault-value mono">{r.kind === "secret" ? "••••••" : r.value.length > 40 ? `${r.value.slice(0, 40)}…` : r.value}</code></td>
                <td className="vault-muted">{r.line}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <div className="vault-form-foot">
        <label className="vault-check"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> Overwrite keys already in the vault</label>
        <span className="vault-spacer" />
        <button type="button" className="vault-btn" disabled={text === ""} onClick={() => { setText(""); setKinds({}); setExcluded(new Set()); }}>Clear</button>
        <button type="submit" className="vault-btn primary" disabled={items.length === 0 || snap.busy !== null}>{snap.busy === "Importing…" ? "Importing…" : `Import ${items.length}`}</button>
      </div>
    </form>
  );
}

function SecuritySection(props: { snap: VaultSnapshot; store: VaultStore; status: VaultStatus }) {
  const { snap, store, status } = props;
  const [draft, setDraft] = useState<VaultSecurityDraft>(() => securityDraftFrom(status));
  const [tried, setTried] = useState(false);
  const set = (part: Partial<VaultSecurityDraft>) => setDraft((d) => ({ ...d, ...part }));
  const error = securityDraftError(status, draft);
  const changing = draft.protection !== status.protection;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (error !== null || snap.busy !== null) return;
    const ok = await store.configure(configureInputFrom(status, draft));
    // Passwords never stay in the form, applied or not.
    setDraft((d) => ({ ...d, password: "", confirm: "", currentPassword: "" }));
    if (ok) setTried(false);
  };
  return (
    <form className="vault-section vault-security" aria-label="Encryption and security" onSubmit={(e) => void submit(e)}>
      <p className="vault-muted">Every value is encrypted with AES-256-GCM in a file of its own, outside the database, backups and sync. Now: <strong>{protectionLabel(status.protection)}</strong>.</p>
      <div className="vault-protection" role="radiogroup" aria-label="Protection">
        {VAULT_PROTECTION_CHOICES.map((c) => {
          const unavailable = c.mode === "system_password" && !status.system_password_supported;
          return (
            <label key={c.mode} className={`vault-protection-choice${draft.protection === c.mode ? " on" : ""}${unavailable ? " disabled" : ""}`}>
              <input type="radio" name="vault-protection" value={c.mode} checked={draft.protection === c.mode} disabled={unavailable} onChange={() => set({ protection: c.mode, password: "", confirm: "" })} />
              <span className="vault-protection-text">
                <span className="vault-protection-label">{c.label}{c.mode === status.protection ? <span className="vault-pill vault-pill-mode">Current</span> : null}</span>
                <span className="vault-muted">{unavailable ? `Not available on this ${remoteHost()}.` : c.detail}</span>
              </span>
            </label>
          );
        })}
      </div>
      {changing && needsCurrentPassword(status, draft) ? (
        <label className="vault-field"><span>{status.protection === "system_password" ? "Current Mac login password" : "Current vault password"}</span>
          <input className="vault-input" type="password" autoComplete="current-password" value={draft.currentPassword} onChange={(e) => set({ currentPassword: e.target.value })} />
        </label>
      ) : null}
      {changing && draft.protection === "passphrase" ? (
        <div className="vault-field-row">
          <label className="vault-field"><span>New vault password</span>
            <input className="vault-input" type="password" autoComplete="new-password" value={draft.password} onChange={(e) => set({ password: e.target.value })} />
          </label>
          <label className="vault-field"><span>Confirm</span>
            <input className="vault-input" type="password" autoComplete="new-password" value={draft.confirm} onChange={(e) => set({ confirm: e.target.value })} />
          </label>
        </div>
      ) : null}
      {changing && draft.protection === "system_password" ? (
        <label className="vault-field"><span>Mac login password (verified by macOS, never stored)</span>
          <input className="vault-input" type="password" autoComplete="current-password" value={draft.password} onChange={(e) => set({ password: e.target.value })} />
        </label>
      ) : null}
      <label className="vault-field vault-field-inline"><span>Auto-lock after</span>
        <select className="vault-input" value={draft.autoLockMinutes} onChange={(e) => set({ autoLockMinutes: Number(e.target.value) })}>
          {VAULT_AUTO_LOCK_CHOICES.map((c) => <option key={c.minutes} value={c.minutes}>{c.label}</option>)}
        </select>
      </label>
      <p className="vault-muted">{status.protection === "standard" && !changing ? "Standard vaults stay readable while Kairos runs; the auto-lock applies to password-protected vaults." : "A locked vault asks for its password again; agents' commands wait until you unlock it."}</p>
      {tried && error !== null ? <div className="vault-field-error" role="alert">{error}</div> : null}
      <div className="vault-form-foot">
        <span className="vault-spacer" />
        <button type="button" className="vault-btn" onClick={() => { setDraft(securityDraftFrom(status)); setTried(false); }}>Reset</button>
        <button type="submit" className="vault-btn primary" disabled={snap.busy !== null}>{snap.busy === "Applying…" ? "Applying…" : "Apply"}</button>
      </div>
    </form>
  );
}

function AuditSection(props: { snap: VaultSnapshot; store: VaultStore }) {
  const { snap, store } = props;
  const audit = snap.audit;
  useEffect(() => { void store.loadAudit(); }, [store]);
  return (
    <section className="vault-section" aria-label="Agent audit log">
      <div className="vault-form-foot">
        <p className="vault-muted">Every command an agent ran with vault keys, every view, change and denial. Values are never logged.</p>
        <span className="vault-spacer" />
        <button type="button" className="vault-btn" disabled={audit?.loading === true} onClick={() => void store.loadAudit()}><IconRefresh />Refresh</button>
      </div>
      {audit?.error != null ? <div className="vault-notice vault-notice-danger" role="alert"><span>{audit.error}</span></div> : null}
      {audit === null || (audit.loading && audit.entries.length === 0) ? <div className="vault-empty vault-muted">Reading the audit log…</div>
        : audit.entries.length === 0 ? <div className="vault-empty vault-muted">No vault activity yet.</div> : (
          <table className="vault-table vault-audit">
            <thead><tr><th scope="col">Time</th><th scope="col">Action</th><th scope="col">Who</th><th scope="col">Keys</th><th scope="col">Command</th><th scope="col">Outcome</th></tr></thead>
            <tbody>
              {audit.entries.map((e) => (
                <tr key={e.id} className={e.action === "exec_denied" || e.denied_reason !== null ? "denied" : ""}>
                  <td title={e.at}>{vaultWhen(e.at, snap.now)}</td>
                  <td>{VAULT_AUDIT_LABELS[e.action] ?? e.action}</td>
                  <td>{auditActor(e)}</td>
                  <td className="mono">{e.keys.length === 0 ? "—" : e.keys.join(", ")}</td>
                  <td className="mono vault-audit-command" title={e.command ?? undefined}>{e.command ?? "—"}</td>
                  <td>{auditOutcome(e) || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </section>
  );
}

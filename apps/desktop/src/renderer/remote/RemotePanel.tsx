// The Remote access panel (KAI-094 strategy section 4.1): the saved-intent
// switch and its live line, the setup checklist with one fix per failed row,
// the once-only Certificate Transparency notice, paired devices, and the
// collapsed advanced settings. It polls `remote.status` every 5 s only while
// it is mounted (RemoteStore.watch).
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNow } from "../hooks.js";
import { PairModal } from "./PairModal.js";
import { ACCESS_LABEL, ago, deviceMeta, displayChecks, liveLine } from "./format.js";
import { activeDevices, type RemoteStore, type RemoteView } from "./store.js";
import type { Access, Check, Fix } from "./types.js";
import { remoteHost } from "@kairos/domain/host";

export type ProjectRef = { project_id: string; name: string };

const CHECK_ICON: Record<Check["state"], string> = { ok: "✓", fail: "✕", pending: "…", skipped: "–" };
const CHECK_WORD: Record<Check["state"], string> = { ok: "passed", fail: "failed", pending: "checking", skipped: "skipped" };

export const CT_NOTICE =
  `Turning on HTTPS certificates publishes this ${remoteHost()}'s tailnet name (for example mac.tailnet.ts.net) in public Certificate Transparency logs. Your files and traffic stay private.`;

export function useRemoteView(store: RemoteStore): RemoteView {
  return useSyncExternalStore((notify) => store.subscribe(notify), () => store.current, () => store.current);
}

/** Copies text with the async clipboard, falling back to a hidden textarea for older webviews. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (globalThis.navigator?.clipboard !== undefined) {
      await globalThis.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  if (typeof document === "undefined") return false;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.className = "offscreen";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  return ok;
}

function FixControl(props: { fix: Fix; onOpen: (target: string) => void; onAction: (action: string) => void }) {
  const { fix } = props;
  const [copied, setCopied] = useState(false);
  if (fix.kind === "copy_command") {
    return (
      <span className="fix">
        <code>{fix.value}</code>
        <button onClick={() => void copyText(fix.value).then(setCopied)}>{copied ? "Copied" : fix.label}</button>
      </span>
    );
  }
  if (fix.kind === "action") {
    return <span className="fix"><button className="primary" onClick={() => props.onAction(fix.value)}>{fix.label}</button></span>;
  }
  return <span className="fix"><button className="primary" onClick={() => props.onOpen(fix.value)}>{fix.label}</button></span>;
}

export function Checklist(props: { checks: Check[]; onOpen: (target: string) => void; onAction: (action: string) => void }) {
  const rows = displayChecks(props.checks);
  if (rows.length === 0) return <div className="remote-empty">Not checked yet.</div>;
  return (
    <ul className="remote-checklist">
      {rows.map((check) => (
        <li key={check.id} className={`remote-check ${check.state}`} data-check={check.id} data-state={check.state}>
          <span className="icon" aria-label={CHECK_WORD[check.state]} title={CHECK_WORD[check.state]}>{CHECK_ICON[check.state]}</span>
          <span className="summary">{check.summary}</span>
          {check.state === "fail" && check.fix !== null ? <FixControl fix={check.fix} onOpen={props.onOpen} onAction={props.onAction} /> : <span />}
        </li>
      ))}
    </ul>
  );
}

export function RemotePanel(props: {
  store: RemoteStore;
  projects: ReadonlyArray<ProjectRef>;
  onClose?: () => void;
  /** Test seeds for state a click would set; the app never passes them. */
  initial?: { advancedOpen?: boolean; enableRequested?: boolean; pairOpen?: boolean };
}) {
  const { store } = props;
  const view = useRemoteView(store);
  const now = useNow(30_000);
  const [advancedOpen, setAdvancedOpen] = useState(props.initial?.advancedOpen ?? false);
  const [enableRequested, setEnableRequested] = useState(props.initial?.enableRequested ?? false);
  const [pairOpen, setPairOpen] = useState(props.initial?.pairOpen ?? false);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [focusPort, setFocusPort] = useState(0);
  const portField = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void store.refresh();
    return store.watch();
  }, [store]);
  useEffect(() => {
    if (focusPort > 0) portField.current?.focus();
  }, [focusPort]);

  const open = (target: string) => {
    const shell = store.bridge.shell;
    if (shell === undefined) void copyText(target);
    else void shell.openExternal(target).catch(() => void copyText(target));
  };
  const action = (name: string) => {
    if (name === "change_port") {
      setAdvancedOpen(true);
      setFocusPort((n) => n + 1);
    }
  };

  const header = (
    <div className="header remote-header">
      <h2>Remote access</h2>
      {props.onClose !== undefined ? <button onClick={props.onClose}>Close</button> : null}
    </div>
  );

  if (view.phase === "unsupported") {
    return <div className="pane">{header}<div className="remote-panel muted">This Kairos coordinator does not offer remote access yet.</div></div>;
  }
  const status = view.status;
  if (status === null) {
    return (
      <div className="pane">
        {header}
        <div className="remote-panel">
          {view.phase === "failed" ? <div className="banner bad">Remote access status unavailable: {view.error} <button onClick={() => void store.refresh()}>Retry</button></div> : <div className="muted">Loading…</div>}
        </div>
      </div>
    );
  }

  const live = liveLine(status);
  const devices = activeDevices(view.devices);
  const showNotice = !status.ack_ct_notice && (status.enabled || enableRequested);
  const port = portDraft ?? String(status.https_port);
  const portValue = Number(port);
  const portValid = Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535;

  const toggle = () => {
    // The switch flips saved intent only. Turning off never waits on health.
    if (status.enabled) {
      setEnableRequested(false);
      void store.configure({ enabled: false });
    } else if (!status.ack_ct_notice) {
      setEnableRequested(true);
    } else {
      void store.configure({ enabled: true });
    }
  };

  return (
    <div className="pane">
      {header}
      <div className="remote-panel">
        <section className="remote-section">
          <div className="remote-switch-row">
            <button
              className="remote-switch"
              role="switch"
              aria-checked={status.enabled}
              aria-label="Allow my tailnet devices to reach Kairos"
              disabled={view.saving}
              onClick={toggle}
            />
            <span>Allow my tailnet devices to reach Kairos</span>
            {view.saving ? <span className="muted">Saving…</span> : null}
          </div>
          <div className={`remote-live ${live.tone}`} data-tone={live.tone}>
            {live.url !== null ? <>On · <a href={live.url} onClick={(e) => { e.preventDefault(); void copyText(live.url!); }} title="Click to copy">{live.url}</a></> : live.text}
          </div>
          {view.error !== null ? <div className="mark-error">{view.error}</div> : null}
        </section>

        {showNotice ? (
          <section className="remote-section remote-notice" data-notice="ct">
            <p>{CT_NOTICE}</p>
            {status.enabled ? (
              <button className="primary" disabled={view.saving} onClick={() => void store.configure({ ack_ct_notice: true })}>I understand</button>
            ) : (
              <>
                <button className="primary" disabled={view.saving} onClick={() => { setEnableRequested(false); void store.configure({ enabled: true, ack_ct_notice: true }); }}>Turn on</button>
                <button onClick={() => setEnableRequested(false)}>Not now</button>
              </>
            )}
          </section>
        ) : null}

        {/* the maintainer, canvas review 2026-12-01: the switch and the certificate notice lead, then Devices, then setup. */}
        <section className="remote-section">
          <h3>Mobile devices (iPhone &amp; Android)</h3>
          <p className="muted">iPhone and Android apps view and control this device over Tailscale. They cannot run a session persistence daemon or host their own agent jobs.</p>
          <div className="remote-devices">
            {devices.length === 0 ? <div className="remote-empty">No paired mobile devices yet.</div> : null}
            {devices.map((device) => (
              <div className="remote-device" key={device.device_id} data-device-id={device.device_id}>
                <div>
                  <span className="label">{device.label}</span>
                  {device.connected ? <span className="connected">● connected</span> : null}
                  <div className="meta">{deviceMeta(device, props.projects, now)}</div>
                </div>
                <div className="remote-device-actions">
                  <select
                    aria-label={`Access for ${device.label}`}
                    value={device.access}
                    onChange={(e) => void store.updateDevice(device.device_id, { access: e.target.value as Access })}
                  >
                    {(["observe", "respond", "operate"] as const).map((a) => <option key={a} value={a}>{ACCESS_LABEL[a]}</option>)}
                  </select>
                  {confirmRevoke === device.device_id ? (
                    <button className="danger" onClick={() => { setConfirmRevoke(null); void store.revoke(device.device_id); }}>Confirm revoke</button>
                  ) : (
                    <button className="danger" onClick={() => setConfirmRevoke(device.device_id)}>Revoke</button>
                  )}
                </div>
              </div>
            ))}
          </div>
          <div className="remote-device-footer">
            <button
              className="primary"
              disabled={status.phase !== "on" || !status.enabled}
              title={status.phase === "on" ? undefined : "Remote access must be on and reachable"}
              onClick={() => setPairOpen(true)}
            >
              Pair a device
            </button>
            {confirmRevoke === "*" ? (
              <button className="danger" onClick={() => { setConfirmRevoke(null); void store.revokeAll(); }}>Confirm revoke all</button>
            ) : (
              <button className="danger" disabled={devices.length === 0} onClick={() => setConfirmRevoke("*")}>Revoke all</button>
            )}
          </div>
        </section>

        <section className="remote-section">
          <h3>Setup checklist</h3>
          <Checklist checks={status.checks} onOpen={open} onAction={action} />
          <div className="muted remote-checked">
            Checked {ago(status.checked_at, now)} <button onClick={() => void store.refreshStatus()}>Check again</button>
          </div>
        </section>

        <section className="remote-section">
          <details className="remote-advanced" open={advancedOpen} onToggle={(e) => setAdvancedOpen((e.target as HTMLDetailsElement).open)}>
            <summary>Advanced</summary>
            <div className="remote-adv-row">
              <label htmlFor="remote-port">HTTPS port</label>
              <input
                id="remote-port"
                ref={portField}
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPortDraft(e.target.value)}
              />
              <button
                disabled={!portValid || portValue === status.https_port || view.saving}
                onClick={() => void store.configure({ https_port: portValue }).then(() => setPortDraft(null))}
              >
                Save
              </button>
            </div>
            <div className="remote-adv-row">
              <input id="remote-keep-awake" type="checkbox" checked={status.keep_awake} disabled={view.saving} onChange={(e) => void store.configure({ keep_awake: e.target.checked })} />
              <label htmlFor="remote-keep-awake">Keep this {remoteHost()} awake while remote access is on</label>
            </div>
            <div className="remote-adv-row">
              <input id="remote-others" type="checkbox" checked={!status.owner_only} disabled={view.saving} onChange={(e) => void store.configure({ owner_only: !e.target.checked })} />
              <label htmlFor="remote-others">Allow other people on my tailnet</label>
            </div>
            <div className="remote-adv-warn">Anyone you share this {remoteHost()} with on Tailscale could pair if they see a code.</div>
          </details>
        </section>
      </div>
      {pairOpen ? <PairModal store={store} projects={props.projects} onClose={() => setPairOpen(false)} /> : null}
    </div>
  );
}

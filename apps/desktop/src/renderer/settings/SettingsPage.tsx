// KAI-127: Settings as Focus Queue's full Settings page (QueueSettingsView.swift) in place of the
// old modal sheet. A header with a back chevron, a tab bar of the four Focus Queue tabs (the last
// one chosen reopens), and a scrolling column of cards that starts at the top of each tab. Token
// analytics opens in place of the tabs and returns to them. Lane 1 owns this file.
//
// KAI-306: the header's device menu chooses whose settings are on screen: this computer, a paired
// phone, another computer, or a cluster node. Each device's page is mounted fresh (keyed by the
// device), so one device's late answer can never show under another. Settings opens on this computer.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { KairosBridge } from "../bridge.js";
import type { ListModel } from "../load.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { SyncStore } from "../devices-sync/store.js";
import type { UpdatesStore } from "../updates/store.js";
import { AnalyticsPage } from "./analytics/AnalyticsPage.js";
import { adjacentSettingsTab, readSettingsTab, saveSettingsTab, SETTINGS_TAB_INFO, SETTINGS_TABS, type SettingsContext, type SettingsTabId } from "./model.js";
import { SettingsSection } from "./primitives.js";
import { SettingsTabIcon } from "./shell/tab-icons.js";
import { AgentConfigsTab } from "./sections/AgentConfigsTab.js";
import { AppearanceTab } from "./sections/AppearanceTab.js";
import { GeneralTab } from "./sections/GeneralTab.js";
import { HarnessTab } from "./sections/HarnessTab.js";
import { DevicesTab } from "../devices-sync/DevicesTab.js"; // KAI-193 L4
import { parseLaunchDevices, type LaunchDevice } from "../queue/LaunchDevices.js";
import { ComputerSettingsStore } from "./device/computer-store.js";
import { DevicePicker } from "./device/DevicePicker.js";
import { NodeSettings } from "./device/NodeSettings.js";
import { OnlyThere } from "./device/OnlyThere.js";
import { PhoneSettings } from "./device/PhoneSettings.js";
import { goneText, settingsTargets, THIS_KEY, whoseSettings, type SettingsTarget } from "./device/targets.js";

function browserStorage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

type Status = { saving: boolean; message: string | null };
type ReportStatus = (saving: boolean, message: string | null) => void;
type PageProps = {
  bridge: KairosBridge; model: ListModel; intents: WorkbenchIntents; onClose: () => void;
  /** KAI-193: the app's sync store and Remote access opener, for Settings › Devices. */
  sync?: SyncStore; updates?: UpdatesStore; openRemote?: () => void;
};

/** Another computer's kairosd sends this one no settings events, so its page reads again this often. */
const PEER_POLL_MS = 15_000;

/** The tabs: this computer's settings, or with `peer` another one's, read and saved there. */
function ComputerSettings(props: PageProps & { peer: Extract<SettingsTarget, { kind: "host" }> | null; onStatus: ReportStatus; openAnalytics: () => void }) {
  const { model, intents, onClose, onStatus, peer } = props;
  const peerHost = peer?.hostId ?? null;
  const peerLabel = peer?.label ?? "";
  const store = useMemo(() => new ComputerSettingsStore(props.bridge, peerHost === null ? null : { hostId: peerHost, label: peerLabel }), [props.bridge, peerHost, peerLabel]);
  const read = () => store.current;
  const { settings, malformed, problem, saving, message } = useSyncExternalStore((listener) => store.subscribe(listener), read, read);
  const storage = useMemo(() => browserStorage(), []);
  const [tab, setTab] = useState<SettingsTabId>(() => readSettingsTab(storage));
  useEffect(() => { onStatus(saving, message); }, [onStatus, saving, message]);
  useEffect(() => store.start(), [store]);
  useEffect(() => {
    if (peerHost === null) return;
    const again = () => { if (document.visibilityState === "visible") void store.load(); };
    const timer = setInterval(again, PEER_POLL_MS);
    window.addEventListener("focus", again);
    return () => { clearInterval(timer); window.removeEventListener("focus", again); };
  }, [store, peerHost]);

  const choose = (next: SettingsTabId) => { setTab(next); saveSettingsTab(storage, next); };
  const tabRefs = useRef(new Map<SettingsTabId, HTMLButtonElement>());
  const onTabKey = (e: ReactKeyboardEvent) => {
    const next = adjacentSettingsTab(tab, e.key);
    if (next === null) return;
    e.preventDefault();
    choose(next);
    tabRefs.current.get(next)?.focus();
  };

  if (peer !== null && settings === null) {
    return (
      <div className="settings-scroll"><div className="settings-column">
        <SettingsSection title={problem === null ? `Reading ${peer.label}'s settings…` : `${peer.label}'s settings cannot be shown now`} detail={problem ?? "They are read from that computer."} />
      </div></div>
    );
  }

  const ctx: SettingsContext = {
    bridge: store.bridge, model, intents, malformed, settings,
    disabled: settings === null || malformed || problem !== null,
    change: (changes) => store.change(changes),
    openAnalytics: props.openAnalytics,
    close: onClose,
    ...(peer !== null ? { otherDevice: peer.label } : {}),
    ...(props.sync !== undefined ? { sync: props.sync } : {}),
    ...(props.updates !== undefined ? { updates: props.updates } : {}),
    ...(props.openRemote !== undefined ? { openRemote: props.openRemote } : {}),
  };

  return (
    <>
      <nav className="settings-tabs" role="tablist" aria-label="Settings tabs" onKeyDown={onTabKey}>
        {SETTINGS_TABS.map((id) => (
          <button key={id} type="button" role="tab" id={`settings-tab-${id}`} aria-selected={id === tab} aria-controls="settings-tabpanel" tabIndex={id === tab ? 0 : -1}
            ref={(el) => { if (el === null) tabRefs.current.delete(id); else tabRefs.current.set(id, el); }}
            className={id === tab ? "on" : ""} title={SETTINGS_TAB_INFO[id].help} onClick={() => choose(id)}>
            <SettingsTabIcon tab={id} />
            <span>{SETTINGS_TAB_INFO[id].title}</span>
          </button>
        ))}
      </nav>
      {problem !== null ? <div className="fq-card-message" role="alert">{problem.replace(/\.$/, "")}. These are the settings it had when last read; they cannot be changed now.</div> : null}
      {malformed ? <div className="fq-card-message" role="alert">settings.json in Kairos&apos;s support folder{peer !== null ? ` on ${peer.label}` : ""} does not parse. Extraction is off until you fix or remove it.</div> : null}
      {/* Keyed by tab, so each tab starts at its top instead of the previous tab's offset. */}
      <div className="settings-scroll" key={tab} id="settings-tabpanel" role="tabpanel" aria-labelledby={`settings-tab-${tab}`}>
        <div className={tab === "devices" && peer === null ? "settings-column wide" : "settings-column"}>
          {tab === "agents" ? <AgentConfigsTab ctx={ctx} />
            : tab === "appearance" ? <AppearanceTab ctx={ctx} />
            : tab === "general" ? <GeneralTab ctx={ctx} />
            : tab === "devices" ? (peer === null ? <DevicesTab ctx={ctx} /> : <OnlyThere device={peer.label} items={["Which projects it syncs", "The phones paired with it"]} />)
            : <HarnessTab ctx={ctx} />}
        </div>
      </div>
    </>
  );
}

const IDLE: Status = { saving: false, message: null };

export function SettingsPage(props: PageProps) {
  const { bridge, onClose } = props;
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);

  // The app's sync store when it has one; it lists the phones and the other computers.
  const own = useMemo(() => (props.sync === undefined ? new SyncStore(bridge) : null), [props.sync, bridge]);
  const sync = props.sync ?? own!;
  useEffect(() => (own === null ? undefined : own.start()), [own]);
  const readSync = () => sync.current;
  const devices = useSyncExternalStore((listener) => sync.subscribe(listener), readSync, readSync);
  const [launch, setLaunch] = useState<LaunchDevice[]>([]);
  useEffect(() => {
    const run = { live: true };
    // No answer (an older kairosd, no Tailscale): the menu leaves the nodes out.
    bridge.ksp.call("launch.devices", {}).then((body) => { if (run.live) setLaunch(parseLaunchDevices(body)?.devices ?? []); }, () => undefined);
    return () => { run.live = false; };
  }, [bridge]);

  const [chosen, setChosen] = useState<{ key: string; label: string } | null>(null);
  // "Last seen 5 min ago" in the menu moves on with the clock.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  const targets = settingsTargets(devices, launch, now);
  const target = targets.find((t) => t.key === chosen?.key) ?? targets[0]!;
  const gone = chosen !== null && chosen.key !== target.key ? chosen.label : null;
  const pick = (key: string) => { const next = targets.find((t) => t.key === key); setChosen(next === undefined || key === THIS_KEY ? null : { key, label: next.label }); };
  // Connected, offline, and revoked show within seconds while another device is on screen.
  const elsewhere = target.kind !== "this";
  useEffect(() => (elsewhere ? sync.watch() : undefined), [sync, elsewhere]);

  const [status, setStatus] = useState<Status & { key: string }>({ ...IDLE, key: THIS_KEY });
  const onStatus = useCallback<ReportStatus>((saving, message) => setStatus({ key: target.key, saving, message }), [target.key]);
  const { saving, message } = status.key === target.key ? status : IDLE;

  // Opening Settings is the user's act, so the page takes focus: Escape and the arrow keys work at once.
  useEffect(() => { pageRef.current?.focus({ preventScroll: true }); }, []);
  // Escape returns to the workbench while focus is on the page (or nowhere), unless a control
  // claimed it first: an open menu, a sheet, or the command palette over the page.
  useEffect(() => {
    if (analyticsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      const target = e.target instanceof Node ? e.target : null;
      if (target !== null && target !== document.body && pageRef.current?.contains(target) !== true) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [analyticsOpen, onClose]);

  if (analyticsOpen) return <AnalyticsPage bridge={bridge} onClose={() => setAnalyticsOpen(false)} />;
  const whose = whoseSettings(target);

  return (
    <div className="settings-page" role="region" aria-label={target.kind === "this" ? "Settings" : `Settings for ${target.label}`} ref={pageRef} tabIndex={-1}>
      <header className="settings-header">
        <button type="button" className="settings-back" aria-label="Back to Kairos" title="Return to the workbench (Escape)" onClick={onClose}>
          <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 3L5 8l5 5" /></svg>
        </button>
        <h1>Settings</h1>
        <DevicePicker targets={targets} value={target.key} onChange={pick} />
        <span className={`settings-status${message !== null && message !== "Saved" && !saving ? " error" : ""}`} role="status" title={saving ? undefined : message ?? undefined}>{saving ? "Saving…" : message ?? ""}</span>
        <span className="settings-app">Kairos</span>
      </header>
      {gone !== null ? <p className="settings-whose problem" role="alert">{goneText(gone)}</p> : null}
      {whose !== null ? <p className="settings-whose">{whose}</p> : null}
      {target.kind === "this" || target.kind === "host" ? (
        <ComputerSettings key={target.key} {...props} sync={sync} peer={target.kind === "host" ? target : null} onStatus={onStatus} openAnalytics={() => setAnalyticsOpen(true)} />
      ) : (
        <div className="settings-scroll" key={target.key}>
          <div className="settings-column">
            {target.kind === "phone"
              ? <PhoneSettings bridge={bridge} deviceId={target.deviceId} label={target.label} connected={target.connected} onStatus={onStatus} onShowThis={() => setChosen(null)} openRemote={props.openRemote} />
              : <NodeSettings bridge={bridge} node={target.node} />}
          </div>
        </div>
      )}
    </div>
  );
}

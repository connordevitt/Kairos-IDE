// Settings (KAI-111 / KAI-161): the gear at the top right of every mobile screen.
// Replicates the full desktop tabbed Settings page (Agent Configs, Appearance, General, Devices,
// Harness Configs) on iPhone / Android, backed by kairosd's settings.get / settings.update and
// live settings.changed events. Paired phones at Observe read every setting; Operate is required
// to change Mac settings. Appearance syncs automatically with desktop unless "Separate theme on
// this device" is ticked on the Appearance tab.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { gatewayOrigin, type LinkState } from "@kairos/remote-web/client";
import { NOTIFY_CLASSES, NOTIFY_CLASS_HELP, NOTIFY_CLASS_LABELS } from "@kairos/domain/notifications";
import { checkSummary, initialSteps, type CheckStep } from "./connection-check.js";
import { Segmented } from "./common.js";
import { accessReason, allows, useDeviceAccess } from "./device-access.js";
import type { KairosBridge } from "../bridge.js";
import { loadCoreSettings, resumeAfterRestart, saveCoreSettings, type CoreSettings } from "../api/core-agents.js";
import { ListModel } from "../load.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { AnalyticsPage } from "../settings/analytics/AnalyticsPage.js";
import {
  adjacentSettingsTab, readSettingsTab, saveSettingsTab, SETTINGS_TAB_INFO, SETTINGS_TABS,
  type SettingsContext, type SettingsTabId,
} from "../settings/model.js";
import { SettingsTabIcon } from "../settings/shell/tab-icons.js";
import { SettingsSection } from "../settings/primitives.js";
import { AgentConfigsTab } from "../settings/sections/AgentConfigsTab.js";
import { AppearanceTab } from "../settings/sections/AppearanceTab.js";
import { GeneralTab } from "../settings/sections/GeneralTab.js";
import { appVersionLabel } from "../settings/general-model.js";
import { HarnessTab } from "../settings/sections/HarnessTab.js";
import {
  TEXT_SIZE_MAX, TEXT_SIZE_MIN, readCheckGateway, readTerminalPrefs, readTheme, saveCheckGateway, saveTerminalPrefs, saveTheme,
  type LineBreaks, type TerminalPrefs, type ThemeChoice,
} from "./preferences.js";
import { readForceDom, writeForceDom } from "../terminal-renderer.js";
import { densityPrefs, type CardMode } from "../queue/density-prefs.js";
import { terminalColorVars, useTerminalTheme } from "./terminal-theme.js";
import { capital, remoteHost } from "@kairos/domain/host";

export type PairedMac = { mac: string; gateway: string; label: string; deviceId: string; pairedAt: string };

export type ConnectionInfo = {
  /** Null while this phone is not paired (demo data). */
  paired: PairedMac | null;
  /** The live control link; null when unpaired. */
  link: LinkState | null;
  notice: string | null;
  /** Runs the check against a gateway origin; the native root supplies fetch, the socket, and this phone's key. */
  check: (gateway: string, onUpdate: (steps: CheckStep[]) => void) => Promise<CheckStep[]>;
  retryNow?: () => void;
  forget?: () => Promise<void>;
};

/** The link state in a few words, with the pill tone MobileShell's pills use. */
export function linkLabel(link: LinkState | null, now: number = Date.now()): { tone: "ok" | "warn" | "bad"; text: string } {
  if (link === null) return { tone: "warn", text: "Not paired · demo data" };
  switch (link.state) {
    case "online": return { tone: "ok", text: "Online" };
    case "connecting": return { tone: "warn", text: "Connecting…" };
    case "reconnecting": {
      const wait = Math.max(0, Math.ceil((link.retry_at - now) / 1000));
      return { tone: link.unreachable ? "bad" : "warn", text: `${link.unreachable ? `${capital(remoteHost())} unreachable` : "Reconnecting"}${wait > 0 ? ` · retry in ${wait} s` : ""}` };
    }
    case "revoked": return { tone: "bad", text: "Access removed" };
    case "stopped": return { tone: "warn", text: "Stopped" };
  }
}

const STEP_MARK: Record<CheckStep["state"], string> = { pending: "○", running: "…", ok: "✓", fail: "✕", skipped: "–" };

export function CheckSteps(props: { steps: readonly CheckStep[] }) {
  return (
    <ol className="m-check-steps">
      {props.steps.map((s) => (
        <li key={s.id} className={`m-check-step ${s.state}`}>
          <span className="m-check-mark" aria-hidden="true">{STEP_MARK[s.state]}</span>
          <span className="m-check-body">
            <span className="m-check-label">{s.label}{s.ms !== null && s.state === "ok" ? <span className="muted"> · {s.ms} ms</span> : null}</span>
            {s.detail !== "" ? <span className="m-check-detail">{s.detail}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Row(props: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="m-set-row">
      <span className="m-set-label">{props.label}</span>
      <span className={props.mono === true ? "m-set-value m-path" : "m-set-value"}>{props.value}</span>
    </div>
  );
}

function formatPaired(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function ConnectionSection(props: { connection: ConnectionInfo | null }) {
  const { connection } = props;
  const paired = connection?.paired ?? null;
  const [steps, setSteps] = useState<CheckStep[] | null>(null);
  const [running, setRunning] = useState(false);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [address, setAddress] = useState(() => readCheckGateway());
  const [confirmForget, setConfirmForget] = useState(false);
  const target = paired?.gateway ?? gatewayOrigin(address.trim());
  const status = linkLabel(connection?.link ?? null);

  const run = async () => {
    if (connection === null || target === null || running) return;
    if (paired === null) saveCheckGateway(target);
    setRunning(true);
    setSteps(initialSteps());
    try {
      setSteps(await connection.check(target, setSteps));
    } finally {
      setCheckedAt(new Date().toLocaleTimeString());
      setRunning(false);
    }
  };
  const summary = steps === null || running ? null : checkSummary(steps);

  return (
    <section className="m-card m-set" aria-labelledby="set-connection">
      <div className="m-card-head">
        <h2 id="set-connection" className="m-set-title">Connection</h2>
        <span className={`m-pill ${status.tone}`}>{status.text}</span>
      </div>
      {connection?.notice != null ? <p className="m-set-note warn">{connection.notice}</p> : null}
      {paired !== null ? (
        <div className="m-set-rows">
          <Row label={capital(remoteHost())} value={paired.mac} />
          <Row label="Address" value={paired.gateway} mono />
          <Row label="This phone" value={paired.label} />
          <Row label="Paired" value={formatPaired(paired.pairedAt)} />
          {connection?.link?.state === "online" ? <Row label="Access" value={connection.link.whoami.access} /> : null}
          {connection?.link?.state === "reconnecting" ? <Row label="Last error" value={connection.link.error} /> : null}
        </div>
      ) : (
        <>
          <p className="m-set-note">This phone is not paired, so it shows demo data. To pair, open Remote access in Kairos on the {remoteHost()}, choose Pair a device, and scan the code with the iPhone Camera.</p>
          <label className="m-set-field">
            <span>{capital(remoteHost())} address to check</span>
            <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="https://your-mac.tailnet.ts.net:8443"
              inputMode="url" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
          </label>
          {address.trim() !== "" && target === null ? <p className="m-set-note bad">Use the https://….ts.net:port address shown in Remote access on the {remoteHost()}.</p> : null}
        </>
      )}
      <div className="m-set-actions">
        <button className="primary" onClick={() => void run()} disabled={connection === null || target === null || running}>{running ? "Checking…" : "Check connection"}</button>
        {paired !== null && connection?.retryNow !== undefined && connection.link?.state === "reconnecting"
          ? <button onClick={() => connection.retryNow?.()}>Reconnect now</button> : null}
      </div>
      {connection === null ? <p className="m-set-note">The connection check runs in the Kairos iPhone app.</p> : null}
      {steps !== null ? <CheckSteps steps={steps} /> : null}
      {summary !== null ? <p className={`m-set-summary ${summary.tone}`} role="status">{summary.text}{checkedAt !== null ? <span className="muted"> · {checkedAt}</span> : null}</p> : null}
      {paired !== null && connection?.forget !== undefined ? (
        confirmForget ? (
          <div className="m-set-actions">
            <button className="danger" onClick={() => { setConfirmForget(false); void connection.forget?.(); }}>Forget {paired.mac}</button>
            <button onClick={() => setConfirmForget(false)}>Keep</button>
          </div>
        ) : <button className="m-set-quiet" onClick={() => setConfirmForget(true)}>Forget this {remoteHost()}…</button>
      ) : null}
    </section>
  );
}

export function AppearanceSection() {
  const [theme, setTheme] = useState<ThemeChoice>(() => readTheme());
  return (
    <section className="m-card m-set" aria-labelledby="set-appearance">
      <h2 id="set-appearance" className="m-set-title">Appearance</h2>
      <Segmented label="Theme" value={theme} onChange={(next) => { setTheme(next); saveTheme(next); }}
        options={[{ value: "system", label: "System" }, { value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} />
    </section>
  );
}

const CARD_MODES = [{ value: "maximal", label: "Maximal" }, { value: "minimal", label: "Minimal" }] as const satisfies readonly { value: CardMode; label: string }[];
const densitySubscribe = (listener: () => void) => densityPrefs.subscribe(listener);
const densityCurrent = () => densityPrefs.current;

/** KAI-133: the desktop's Settings › Appearance › Task cards, for this phone's task list. A card's ⋯ menu overrides either for that card. */
export function TaskCardsSection() {
  const density = useSyncExternalStore(densitySubscribe, densityCurrent, densityCurrent);
  return (
    <section className="m-card m-set" aria-labelledby="set-task-cards">
      <h2 id="set-task-cards" className="m-set-title">Task cards</h2>
      <span className="m-set-label">Task layout</span>
      <Segmented label="Task layout" value={density.layout} onChange={(layout) => densityPrefs.update({ layout })} options={CARD_MODES} />
      <span className="m-set-label">Task view</span>
      <Segmented label="Task view" value={density.view} onChange={(view) => densityPrefs.update({ view })} options={CARD_MODES} />
      <p className="m-set-note">Minimal layout is the smaller card; minimal view opens cards compressed to their title. A card's ⋯ menu changes its own.</p>
    </section>
  );
}

/**
 * KAI-118 parity with the desktop's Settings › Notifications. The phone gets no OS banners of its
 * own until M20's companion push (post-MVP); until then the Mac's email and iMessage channels
 * reach it. The preferences live on the Mac (settings.get is not a remote row), so this section
 * explains where they are and lists the event classes they cover.
 */
export function NotificationsSection() {
  return (
    <section className="m-card m-set" aria-labelledby="set-notifications">
      <h2 id="set-notifications" className="m-set-title">Notifications</h2>
      <p className="m-set-note">Your {remoteHost()} tells you when an agent finishes with evidence or waits on you. To get these on this phone, turn on Email or iMessage in Kairos on the {remoteHost()}, under Settings › Notifications.</p>
      <div className="m-set-rows">
        {NOTIFY_CLASSES.map((cls) => <Row key={cls} label={NOTIFY_CLASS_LABELS[cls]} value={NOTIFY_CLASS_HELP[cls]} />)}
      </div>
      <p className="m-set-note">Notifications from this app itself arrive with phone push, after the MVP.</p>
    </section>
  );
}

export const LINE_BREAK_LABELS: Record<LineBreaks, string> = { wrap: "Wrap for this phone", get mac() { return `Match the ${remoteHost()}`; } };

/**
 * Line breaks and text size (KAI-094 lane D round 4) are this phone's alone:
 * wrapping changes only how the phone shows the agent's terminal, never the
 * Mac's terminal size. Renderer is the desktop Settings › Terminal switch
 * (M15 section 5.2): the agent screen reuses TerminalView, so it honors it too.
 */
export function TerminalSection() {
  const [prefs, setPrefs] = useState<TerminalPrefs>(() => readTerminalPrefs());
  const theme = useTerminalTheme(); // KAI-176: the sample is drawn in the terminal's colors.
  const [renderer, setRenderer] = useState<"gpu" | "dom">(() => (readForceDom() ? "dom" : "gpu"));
  const update = (next: TerminalPrefs) => { setPrefs(next); saveTerminalPrefs(next); };
  const wrap = prefs.lineBreaks === "wrap";
  return (
    <section className="m-card m-set" aria-labelledby="set-terminal">
      <h2 id="set-terminal" className="m-set-title">Terminal</h2>
      <span className="m-set-label">Line breaks</span>
      <Segmented label="Line breaks" value={prefs.lineBreaks} onChange={(lineBreaks) => update({ ...prefs, lineBreaks })}
        options={[{ value: "wrap", label: LINE_BREAK_LABELS.wrap }, { value: "mac", label: LINE_BREAK_LABELS.mac }]} />
      <p className="m-set-note">{wrap
        ? `Agent text wraps at this phone's width at the size below. The ${remoteHost()}'s terminal keeps its own width.`
        : `Shows the ${remoteHost()}'s lines as they are, scaled down to fit this phone.`}</p>
      <div className="m-set-row m-text-size">
        <span className="m-set-label">Text size</span>
        <button aria-label="Smaller text" disabled={!wrap || prefs.textSize <= TEXT_SIZE_MIN} onClick={() => update({ ...prefs, textSize: prefs.textSize - 1 })}>A−</button>
        <span className="m-set-value" aria-live="polite">{prefs.textSize} px</span>
        <button aria-label="Larger text" disabled={!wrap || prefs.textSize >= TEXT_SIZE_MAX} onClick={() => update({ ...prefs, textSize: prefs.textSize + 1 })}>A+</button>
      </div>
      {wrap ? <p className="m-text-sample" style={{ ...terminalColorVars(theme), fontSize: `${prefs.textSize}px` }}>⏺ The agent's reply reads like this.</p> : null}
      <span className="m-set-label">Renderer</span>
      <Segmented label="Renderer" value={renderer} onChange={(next) => { setRenderer(next); writeForceDom(next === "dom"); }}
        options={[{ value: "gpu", label: "GPU (WebGL)" }, { value: "dom", label: "DOM" }]} />
    </section>
  );
}

/** What the phone knows about the Mac's Resume after restart setting. */
export type RestartSetting = { state: "loading" } | { state: "unavailable"; message: string } | { state: "ready"; on: boolean; saving: boolean; error: string | null };

/** KAI-159: why the phone shows the setting read-only, or null when it can change it. */
export function restartNote(setting: RestartSetting, writeReason: string | null): string | null {
  if (setting.state === "unavailable") return `Kairos on the ${remoteHost()} did not share this setting (${setting.message}). Change it there, under Settings › General › ${capital(remoteHost())} restarts.`;
  if (setting.state === "ready" && setting.error !== null) return `Not saved: ${setting.error}`;
  return writeReason;
}

/**
 * KAI-159 (D1): the desktop's Settings › General › Mac restarts switch, through kairosd's
 * settings (settings.get, settings.update). Changing it needs Operate, as starting agents does.
 */
export function RestartSection(props: { bridge: KairosBridge | null; initial?: RestartSetting }) {
  const { bridge } = props;
  const [setting, setSetting] = useState<RestartSetting>(props.initial ?? (bridge === null ? { state: "unavailable", message: `no ${remoteHost()}` } : { state: "loading" }));
  const device = useDeviceAccess(bridge ?? NO_BRIDGE);
  useEffect(() => {
    if (bridge === null || props.initial !== undefined) return;
    let live = true;
    loadCoreSettings(bridge).then(
      (view) => { if (live) setSetting({ state: "ready", on: resumeAfterRestart(view.settings), saving: false, error: null }); },
      (error: unknown) => { if (live) setSetting({ state: "unavailable", message: (error as { code?: string; message?: string }).code ?? String((error as Error).message ?? error) }); },
    );
    return () => { live = false; };
  }, [bridge, props.initial]);
  const writeReason = bridge === null ? null : accessReason(device, "operate", "Changing this");
  const canWrite = bridge !== null && setting.state === "ready" && !setting.saving && allows(device, "operate");
  const change = (on: boolean) => {
    if (!canWrite || bridge === null || setting.state !== "ready" || setting.on === on) return;
    setSetting({ ...setting, on, saving: true, error: null });
    saveCoreSettings(bridge, { "sessions.resume_after_restart": on }).then(
      (view) => setSetting({ state: "ready", on: resumeAfterRestart(view.settings), saving: false, error: null }),
      (error: unknown) => setSetting({ state: "ready", on: !on, saving: false, error: (error as Error).message ?? String(error) }),
    );
  };
  const value = setting.state === "ready" ? (setting.on ? "on" : "off") : "on";
  const note = restartNote(setting, writeReason);
  return (
    <section className="m-card m-set" aria-labelledby="set-restart">
      <h2 id="set-restart" className="m-set-title">{capital(remoteHost())} restarts</h2>
      <span className="m-set-label">Resume agents after a restart</span>
      {setting.state === "loading" ? <p className="m-set-note">Loading…</p> : null}
      {setting.state === "ready" ? (
        <div aria-disabled={!canWrite} className={canWrite ? undefined : "m-set-readonly"}>
          <Segmented label="Resume agents after a restart" value={value} onChange={(next) => change(next === "on")}
            options={[{ value: "on", label: "On" }, { value: "off", label: "Off" }]} />
        </div>
      ) : null}
      <p className="m-set-note">Before the {remoteHost()} restarts, logs out, or shuts down, Kairos closes every agent safely. On: each one comes back by itself in its own conversation. Off: each waits for Resume.</p>
      {note !== null ? <p className="m-set-note warn">{note}</p> : null}
    </section>
  );
}

/** useDeviceAccess needs a bridge; with none the section is read-only anyway. */
const NO_BRIDGE = {
  daemon: { status: () => Promise.resolve({ state: "failed", remediation: `Not paired with a ${remoteHost()}.` }), ensureStarted: () => Promise.resolve({ state: "failed", remediation: `Not paired with a ${remoteHost()}.` }) },
  ksp: { call: () => Promise.reject(new Error(`no ${remoteHost()}`)), beginLoad: () => Promise.reject(new Error(`no ${remoteHost()}`)), onEvent: () => () => {}, openTerminal: () => Promise.reject(new Error(`no ${remoteHost()}`)) },
  security: { report: () => Promise.resolve({}) },
} as unknown as KairosBridge;

const NOOP_INTENTS: WorkbenchIntents = {
  openAgent() {},
  openDocument() {},
  openFiles() {},
  setMode() {},
};

function browserStorage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** Mobile Devices tab: this phone's paired Mac connection plus guidance for Mac-side device & peer sync admin. */
function MobileDevicesTab(props: { connection: ConnectionInfo | null }) {
  return (
    <>
      <ConnectionSection connection={props.connection} />
      <SettingsSection title="Devices and paired phones"
        detail={`Device pairing, access levels, revocations, and device-to-device peer sync are managed from a host computer under Settings › Devices and Remote access for security. Mobile apps (iPhone and Android) cannot run a session persistence daemon or host their own agent jobs.`}>
        <p className="m-set-note">To raise or lower this phone&apos;s access level (Observe, Respond, Operate) or pair another device, open Kairos on your {remoteHost()}.</p>
      </SettingsSection>
    </>
  );
}

export function SettingsScreen(props: {
  connection: ConnectionInfo | null;
  bridge?: KairosBridge | null;
  model?: ListModel | null;
  initialTab?: SettingsTabId;
  onClose?: () => void;
}) {
  const bridge = props.bridge ?? null;
  const effectiveBridge = bridge ?? NO_BRIDGE;
  const storage = useMemo(() => browserStorage(), []);
  const fallbackModel = useMemo(() => new ListModel(effectiveBridge), [effectiveBridge]);
  const model = props.model ?? fallbackModel;
  const device = useDeviceAccess(effectiveBridge);
  const canWrite = bridge !== null && allows(device, "operate");
  const readOnlyReason = bridge === null
    ? `Demo data: pair with your ${remoteHost()} to change ${remoteHost()} settings.`
    : accessReason(device, "operate", `Changing ${remoteHost()} settings`);

  const [tab, setTab] = useState<SettingsTabId>(() => props.initialTab ?? readSettingsTab(storage));
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [settings, setSettings] = useState<CoreSettings | null>(null);
  const [malformed, setMalformed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const tabRefs = useRef(new Map<SettingsTabId, HTMLButtonElement>());

  useEffect(() => {
    if (bridge === null) return;
    const run = { live: true };
    loadCoreSettings(bridge)
      .then((view) => { if (run.live) { setSettings(view.settings); setMalformed(view.malformed); setMessage(null); } })
      .catch((error: unknown) => { if (run.live) setMessage(`Settings did not load: ${(error as Error).message}`); });
    const off = typeof bridge.ksp.onEvent === "function"
      ? bridge.ksp.onEvent((msg) => {
        if (!run.live || msg.kind !== "event" || msg.event.type !== "settings.changed") return;
        const body = msg.event.body as { settings?: CoreSettings; malformed?: boolean };
        if (body.settings !== undefined) {
          setSettings(body.settings);
          if (typeof body.malformed === "boolean") setMalformed(body.malformed);
        }
      })
      : () => {};
    return () => { run.live = false; off(); };
  }, [bridge]);

  const change = useCallback((changes: Partial<CoreSettings>) => {
    if (!canWrite || bridge === null) return;
    setSettings((current) => (current === null ? current : { ...current, ...changes }));
    setSaving(true);
    saveCoreSettings(bridge, changes)
      .then((view) => { setSettings(view.settings); setMalformed(view.malformed); setMessage("Saved"); })
      .catch((error: unknown) => {
        setMessage(`Not saved: ${(error as Error).message}`);
        loadCoreSettings(bridge).then((view) => setSettings(view.settings)).catch(() => undefined);
      })
      .finally(() => setSaving(false));
  }, [bridge, canWrite]);

  const choose = (next: SettingsTabId) => { setTab(next); saveSettingsTab(storage, next); };
  const onTabKey = (e: ReactKeyboardEvent) => {
    const next = adjacentSettingsTab(tab, e.key);
    if (next === null) return;
    e.preventDefault();
    choose(next);
    tabRefs.current.get(next)?.focus();
  };

  const ctx: SettingsContext = {
    bridge: effectiveBridge,
    model,
    intents: NOOP_INTENTS,
    settings,
    malformed,
    disabled: !canWrite || settings === null || malformed,
    change,
    openAnalytics: () => setAnalyticsOpen(true),
    close: () => props.onClose?.(),
    mobile: true,
    canWrite,
    readOnlyReason,
  };

  if (analyticsOpen) {
    return (
      <div className="m-screen m-settings m-settings-analytics">
        <AnalyticsPage bridge={effectiveBridge} onClose={() => setAnalyticsOpen(false)} />
      </div>
    );
  }

  return (
    <div className="m-screen m-settings settings-page m-settings-page" role="region" aria-label="Settings">
      <nav className="settings-tabs m-settings-tabs" role="tablist" aria-label="Settings tabs" onKeyDown={onTabKey}>
        {SETTINGS_TABS.map((id) => (
          <button key={id} type="button" role="tab" id={`m-settings-tab-${id}`} aria-selected={id === tab} aria-controls="m-settings-tabpanel" tabIndex={id === tab ? 0 : -1}
            ref={(el) => { if (el === null) tabRefs.current.delete(id); else tabRefs.current.set(id, el); }}
            className={id === tab ? "on" : ""} title={SETTINGS_TAB_INFO[id].help} onClick={() => choose(id)}>
            <SettingsTabIcon tab={id} />
            <span>{SETTINGS_TAB_INFO[id].title}</span>
          </button>
        ))}
      </nav>
      {saving || message !== null ? (
        <div className={`settings-status m-settings-status${message !== null && message !== "Saved" && !saving ? " error" : ""}`} role="status">
          {saving ? "Saving…" : message}
        </div>
      ) : null}
      {malformed ? <div className="fq-card-message" role="alert">settings.json in Kairos&apos;s support folder does not parse. Extraction is off until you fix or remove it on your {remoteHost()}.</div> : null}
      {readOnlyReason !== null && tab !== "devices" && tab !== "appearance" ? (
        <p className="m-set-note warn m-settings-access">{readOnlyReason}</p>
      ) : null}
      <div className="settings-column m-settings-column" key={tab} id="m-settings-tabpanel" role="tabpanel" aria-labelledby={`m-settings-tab-${tab}`}>
        {tab === "agents" ? <AgentConfigsTab ctx={ctx} />
          : tab === "appearance" ? <AppearanceTab ctx={ctx} />
          : tab === "general" ? (
            <>
              <ConnectionSection connection={props.connection} />
              <GeneralTab ctx={ctx} />
              <section className="m-card m-set" aria-labelledby="set-about">
                <h2 id="set-about" className="m-set-title">About this app</h2>
                <div className="m-set-rows">
                  <Row label="App" value={`Kairos ${appVersionLabel()}`} />
                </div>
              </section>
            </>
          )
          : tab === "devices" ? <MobileDevicesTab connection={props.connection} />
          : <HarnessTab ctx={ctx} />}
      </div>
    </div>
  );
}

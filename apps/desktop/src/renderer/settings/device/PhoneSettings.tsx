// KAI-306: a paired phone's settings, shown and changed from the desktop. Only what is the phone's own
// is editable here; the rest of the phone's Settings screen edits this computer's settings, so the page
// says so instead of showing those as the phone's.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { DEVICE_TEXT_SIZE_MAX, DEVICE_TEXT_SIZE_MIN, type DeviceSettingKey, type DeviceSettingValues } from "@kairos/domain/device-settings";
import { capital, remoteHost } from "@kairos/domain/host";
import type { CoreSettings } from "../../api/core-agents.js";
import type { KairosBridge } from "../../bridge.js";
import type { LineBreaks } from "../../mobile/preferences.js";
import { Segmented, SettingCaption, SettingRow, SettingsSection, SettingToggle } from "../primitives.js";
import { DeviceAppearance } from "../sections/AppearanceTab.js";
import { PhoneSettingsStore, type PhoneRecord } from "./phone-store.js";

const lineBreaks = (): readonly { value: LineBreaks; label: string }[] => [
  { value: "wrap", label: "Wrap to fit" },
  { value: "mac", label: `Match this ${remoteHost()}` },
];

const OWN_LABELS: Partial<Record<DeviceSettingKey, string>> = {
  "terminal.line_breaks": "line breaks", "terminal.text_size": "wrapped text size", "terminal.gpu": "GPU rendering", "appearance.separate": "separate theme",
};

/** "line breaks, theme and colors": each waiting setting once. */
export function waitingText(keys: readonly DeviceSettingKey[]): string {
  return [...new Set(keys.map((key) => OWN_LABELS[key] ?? "theme and colors"))].join(", ");
}

/** Whether changes reach the phone now, and which ones have not yet. */
export function DeliveryNote(props: { label: string; connected: boolean; waiting: readonly DeviceSettingKey[] }) {
  const { label, connected, waiting } = props;
  if (waiting.length === 0) {
    return <p className="settings-device-note" role="status">{connected ? `${label} is connected. Changes apply on it at once.` : `${label} is not connected. Changes you make here apply when it next connects.`}</p>;
  }
  return (
    <p className="settings-device-note waiting" role="status">
      {connected ? `Waiting for ${label} to apply: ` : `Saved. Applies when ${label} next connects: `}{waitingText(waiting)}.
    </p>
  );
}

export function PhoneSettingsView(props: {
  label: string; record: PhoneRecord; wanted: DeviceSettingValues; waiting: readonly DeviceSettingKey[];
  change(changes: DeviceSettingValues): void; onShowThis(): void; openRemote?: (() => void) | undefined;
}) {
  const { label, record, wanted, waiting, change } = props;
  const host = remoteHost();
  if (record.reportedAt === null) {
    return (
      <SettingsSection title={`Update the Kairos app on ${label}`}
        detail={record.connected
          ? `${label} is connected, but its Kairos app does not send its settings yet. Install the current app on it, and they appear here.`
          : `${label} has not sent its settings. Open Kairos on it while it can reach this ${host}. If they still do not appear here, install the current app on it.`} />
    );
  }
  const wrap = wanted["terminal.line_breaks"] === "wrap";
  const size = typeof wanted["terminal.text_size"] === "number" ? wanted["terminal.text_size"] : DEVICE_TEXT_SIZE_MIN;
  const separate = wanted["appearance.separate"] === true;
  const sizes = Array.from({ length: DEVICE_TEXT_SIZE_MAX - DEVICE_TEXT_SIZE_MIN + 1 }, (_, i) => DEVICE_TEXT_SIZE_MIN + i);
  return (
    <>
      <DeliveryNote label={label} connected={record.connected} waiting={waiting} />
      <SettingsSection title="Mobile companion device"
        detail={`${label} connects through Remote access to view and control this ${host}. Mobile apps (iPhone and Android) cannot run a session persistence daemon or host their own agent jobs.`} />
      <SettingsSection title="Terminals on this phone" detail={`How agent terminals are drawn on ${label}. They never resize this ${host}'s terminals.`}>
        <SettingRow label="Line breaks" detail={wrap ? "Agent text wraps at the phone's width." : `Shows this ${host}'s lines as they are, scaled down to fit the phone.`}>
          <div className="settings-line-breaks"><Segmented<LineBreaks> label="Line breaks" value={wrap ? "wrap" : "mac"} choices={lineBreaks()} onChange={(next) => change({ "terminal.line_breaks": next })} /></div>
        </SettingRow>
        <SettingRow label="Wrapped text size" detail={wrap ? undefined : "Used only while lines wrap for the phone."}>
          <select aria-label="Wrapped text size" value={String(size)} disabled={!wrap} onChange={(e) => change({ "terminal.text_size": Number(e.target.value) })}>
            {sizes.map((n) => <option key={n} value={String(n)}>{n} px</option>)}
          </select>
        </SettingRow>
        <SettingToggle label="Use GPU (WebGL) rendering for visible terminals" checked={wanted["terminal.gpu"] === true} onChange={(next) => change({ "terminal.gpu": next })}
          detail="Off draws every terminal with the slower DOM renderer. Try it if terminal text looks wrong on the phone." />
      </SettingsSection>
      <SettingsSection title="Theme on this phone" detail={separate ? `${label} keeps its own theme, colors, and terminal look.` : `${label} follows this ${host}'s theme, colors, and terminal look.`}>
        <SettingToggle label="Separate theme" checked={separate} onChange={(next) => change({ "appearance.separate": next })}
          detail={`On: the appearance cards below are the phone's own. Off: it looks like this ${host}.`} />
        {separate && !("appearance.theme" in record.values) ? <SettingCaption>The phone&apos;s own theme appears here once it has turned this on.</SettingCaption> : null}
      </SettingsSection>
      {separate && "appearance.theme" in record.values
        ? <DeviceAppearance device={label} settings={wanted as Partial<CoreSettings>} change={(patch) => change(patch as DeviceSettingValues)} /> : null}
      <SettingsSection title={`Shared with this ${host}`}
        detail={`Everything else in Settings on ${label} shows and changes this ${host}'s settings. A change on either one is the same change.`}>
        <ul className="settings-only-there">
          {separate ? null : <li>Theme, colors, and terminal look, while Separate theme is off</li>}
          <li>Agent permissions</li>
          <li>Notifications, idle agents, and restarts</li>
          <li>QChat, task placement, and the other core agents</li>
        </ul>
        <div className="settings-actions">
          <button type="button" onClick={props.onShowThis}>Show this {host}&apos;s settings</button>
          {props.openRemote !== undefined ? <button type="button" onClick={props.openRemote} title={`What ${label} may do on this ${host}, and unpairing it`}>Access and pairing</button> : null}
        </div>
      </SettingsSection>
    </>
  );
}

export function PhoneSettings(props: {
  bridge: KairosBridge; deviceId: string; label: string; connected: boolean;
  onStatus(saving: boolean, message: string | null): void; onShowThis(): void; openRemote?: (() => void) | undefined;
}) {
  const { bridge, deviceId, label, connected, onStatus } = props;
  const store = useMemo(() => new PhoneSettingsStore(bridge, { deviceId, label }), [bridge, deviceId, label]);
  const read = () => store.current;
  const view = useSyncExternalStore((listener) => store.subscribe(listener), read, read);
  useEffect(() => store.start(), [store]);
  // It connected or left: read again, for `connected` and for what it applied on connecting.
  useEffect(() => { void store.load(); }, [store, connected]);
  useEffect(() => { onStatus(view.saving, view.message); }, [onStatus, view.saving, view.message]);
  if (view.record === null) {
    return <SettingsSection title={`${label}'s settings`} detail={view.error === null ? "Loading…" : `They did not load: ${view.error}`} />;
  }
  return (
    <>
      {view.error !== null ? <div className="fq-card-message" role="alert">{capital(label)}&apos;s settings may be out of date: {view.error}</div> : null}
      <PhoneSettingsView label={label} record={view.record} wanted={store.wanted} waiting={store.waiting} change={(changes) => store.change(changes)}
        onShowThis={props.onShowThis} openRemote={props.openRemote} />
    </>
  );
}

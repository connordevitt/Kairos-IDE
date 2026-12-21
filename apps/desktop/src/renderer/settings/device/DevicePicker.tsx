// KAI-306: the device menu at the top of Settings. A native select, like every other picker on the
// page: it opens on a click, Space, or an arrow key, and type-ahead finds a device by name.
import { targetGroups, THIS_KEY, type SettingsTarget } from "./targets.js";

export function DevicePicker(props: { targets: readonly SettingsTarget[]; value: string; onChange(key: string): void }) {
  const here = props.targets.find((t) => t.key === THIS_KEY);
  return (
    <label className="settings-device-picker" title="Choose the device whose settings you see and change">
      <span>for</span>
      <select aria-label="Show settings for" value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {here !== undefined ? <option value={here.key}>{here.label}</option> : null}
        {targetGroups(props.targets).map((group) => (
          <optgroup key={group.title} label={group.title}>
            {group.targets.map((t) => <option key={t.key} value={t.key}>{t.label} ({t.status})</option>)}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

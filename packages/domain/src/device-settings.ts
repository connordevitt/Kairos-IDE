// KAI-306: a paired phone's own settings, which the Mac can show and change. This is the closed list:
// kairosd and the phone both check every key and value here, so nothing else in the phone's storage
// ever leaves it. Pure and browser-safe.
import { APPEARANCE_SETTING_KEYS, appearanceSettingProblem, type AppearanceSettingKey } from "./appearance-settings.js";

/** The wrapped terminal text size a phone takes, in px. */
export const DEVICE_TEXT_SIZE_MIN = 11;
export const DEVICE_TEXT_SIZE_MAX = 17;
export const DEVICE_LINE_BREAKS = ["wrap", "mac"] as const;

/** The settings that are always the phone's own. */
export const DEVICE_OWN_KEYS = ["terminal.line_breaks", "terminal.text_size", "terminal.gpu", "appearance.separate"] as const;
/**
 * Every key a phone may report. The `appearance.*` ones are its own only while `appearance.separate`
 * is on; with it off the phone follows its Mac and leaves them out of its report.
 */
export const DEVICE_SETTING_KEYS = [...DEVICE_OWN_KEYS, ...APPEARANCE_SETTING_KEYS] as const;
export type DeviceSettingKey = (typeof DEVICE_SETTING_KEYS)[number];
export type DeviceSettingValues = Partial<Record<DeviceSettingKey, unknown>>;

export const isDeviceSettingKey = (key: string): key is DeviceSettingKey => (DEVICE_SETTING_KEYS as readonly string[]).includes(key);

/** Why a value is refused, or null when the key may take it. */
export function deviceSettingProblem(key: string, value: unknown): string | null {
  if (!isDeviceSettingKey(key)) return `unknown device setting ${key.slice(0, 80)}`;
  switch (key) {
    case "terminal.line_breaks":
      return (DEVICE_LINE_BREAKS as readonly unknown[]).includes(value) ? null : `${key} must be one of ${DEVICE_LINE_BREAKS.join(", ")}`;
    case "terminal.text_size":
      return Number.isInteger(value) && (value as number) >= DEVICE_TEXT_SIZE_MIN && (value as number) <= DEVICE_TEXT_SIZE_MAX
        ? null : `${key} must be whole px from ${DEVICE_TEXT_SIZE_MIN} to ${DEVICE_TEXT_SIZE_MAX}`;
    case "terminal.gpu":
    case "appearance.separate":
      return typeof value === "boolean" ? null : `${key} must be true or false`;
    default:
      return appearanceSettingProblem(key as AppearanceSettingKey, value);
  }
}

/** Keeps the known keys (M4-C12: unknown fields are ignored) and names the first refused value. */
export function pickDeviceSettings(raw: unknown): { values: DeviceSettingValues; problem: string | null } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { values: {}, problem: "device settings must be an object" };
  const values: DeviceSettingValues = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isDeviceSettingKey(key)) continue;
    const problem = deviceSettingProblem(key, value);
    if (problem !== null) return { values: {}, problem };
    values[key] = value;
  }
  return { values, problem: null };
}

/** Compares two setting values by content, whatever the order of an object's fields. */
export function sameSettingValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => sameSettingValue(left[key], right[key]));
}

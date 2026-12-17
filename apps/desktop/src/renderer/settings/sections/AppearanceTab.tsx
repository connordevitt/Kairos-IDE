// KAI-127 lane 2: Settings › Appearance, Focus Queue's appearanceTab (QueueSettingsView.swift):
// the Appearance card (Light, Dark, or System; accent colors; Advanced › Opaque backgrounds),
// then the Terminal card (KAI-128). Every choice is per device (theme/appearance-prefs.ts) and
// applies at once. Focus Queue's "Screen location" card is left out: Kairos is a normal window,
// not a floating panel.
// KAI-131: the Background picker (BackgroundPicker.tsx) sits under the light and dark choice, then
// the Highlight color (HighlightPicker.tsx), the app accent.
import { useEffect, useState, useSyncExternalStore } from "react";
import { TerminalSettings } from "../../queue/TerminalSettings.js";
import { densityPrefs, type CardMode } from "../../queue/density-prefs.js";
import { ACCENT_LABELS, ACCENT_STYLES, appearancePrefs, type AccentStyle, type ThemeChoice } from "../../theme/appearance-prefs.js";
import type { SettingsContext } from "../model.js";
import { BackgroundPicker } from "./BackgroundPicker.js";
import { HighlightPicker } from "./HighlightPicker.js";
import { useViewPrefs, viewPrefs, type ViewStyle } from "../../shell/view-prefs.js";
import { applyViewStyle, customizeView } from "../../shell/view-style.js";
import { Segmented, SettingRow, SettingsSection, SettingToggle } from "../primitives.js";
import { remoteHost } from "@kairos/domain/host";

const THEME_SEGMENTS: readonly { value: ThemeChoice; label: string; title: string }[] = [
  { value: "light", label: "☀︎ Light", title: "Always light" },
  { value: "dark", label: "☾ Dark", title: "Always dark" },
  { value: "system", label: "System", title: "Follow macOS: light or dark with the system appearance" },
];

const ACCENT_SEGMENTS = ACCENT_STYLES.map((value) => ({ value, label: ACCENT_LABELS[value] }));

const LAYOUT_SEGMENTS: readonly { value: CardMode; label: string; title: string }[] = [
  { value: "maximal", label: "Maximal", title: "The full card: summary, View Context, agents and the details row" },
  { value: "minimal", label: "Minimal", title: "Smaller type, a ▸ Summary disclosure, View Context in the badge row, one-line agents" },
];
const VIEW_SEGMENTS: readonly { value: CardMode; label: string; title: string }[] = [
  { value: "maximal", label: "Maximal", title: "Cards open expanded" },
  { value: "minimal", label: "Minimal", title: "Cards open compressed to their title row" },
];

const STYLE_SEGMENTS: readonly { value: ViewStyle; label: string; title: string }[] = [
  { value: "minimal", label: "Minimal", title: "Compressed cards, name-and-state Supervise panes, no capacity panel" },
  { value: "custom", label: "Custom", title: "Your own mix of the settings below" },
  { value: "maximal", label: "Maximal", title: "Full cards, full Supervise panes, and the capacity panel" },
];
const PANE_SEGMENTS: readonly { value: CardMode; label: string; title: string }[] = [
  { value: "maximal", label: "Maximal", title: "The task, its lead agent, the state, and the Done button" },
  { value: "minimal", label: "Minimal", title: "The name, agent count, state, and time; the agent's icon sits at the bottom left" },
];

/** The four roles an accent style recolors, as small swatches under the picker. */
const SWATCHES: readonly { token: string; label: string }[] = [
  { token: "--fq-agent-working", label: "Working" },
  { token: "--fq-agent-needs-you", label: "Needs you" },
  { token: "--fq-agent-review", label: "Ready for review" },
  { token: "--fq-agent-error", label: "Error" },
];

const subscribe = (listener: () => void) => appearancePrefs.subscribe(listener);
const current = () => appearancePrefs.current;
const densitySubscribe = (listener: () => void) => densityPrefs.subscribe(listener);
const densityCurrent = () => densityPrefs.current;

export function AppearanceTab(props: { ctx: SettingsContext }) {
  void props.ctx;
  const prefs = useSyncExternalStore(subscribe, current, current);
  const view = useViewPrefs();
  const density = useSyncExternalStore(densitySubscribe, densityCurrent, densityCurrent);
  // Another window may have changed the choice since this one read it.
  useEffect(() => { appearancePrefs.refresh(); densityPrefs.refresh(); }, []);
  const [advanced, setAdvanced] = useState(prefs.opaque);

  return (
    <>
      <SettingsSection title="Appearance"
        detail="System follows macOS. Background sets the window, card, and gray text colors. Highlight color sets buttons, selection, links, and focus rings. Accent colors change status, priority, attention, sync, and progress colors.">
        <Segmented<ThemeChoice> label="Appearance" value={prefs.theme} choices={THEME_SEGMENTS} onChange={(theme) => appearancePrefs.update({ theme })} />
        <BackgroundPicker />
        <HighlightPicker />
        <Segmented<AccentStyle> label="Accent colors" value={prefs.accent} choices={ACCENT_SEGMENTS} onChange={(accent) => appearancePrefs.update({ accent })} />
        <ul className="appearance-swatches" aria-label="Accent color preview">
          {SWATCHES.map((s) => (
            <li key={s.token}><span className="appearance-swatch" style={{ background: `var(${s.token})` }} aria-hidden="true" />{s.label}</li>
          ))}
        </ul>
        <details className="appearance-advanced" open={advanced} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
          <summary>Advanced</summary>
          <SettingToggle label="Opaque backgrounds" checked={prefs.opaque} onChange={(opaque) => appearancePrefs.update({ opaque })}
            detail="Replace translucent surfaces, such as the toolbar and status bar, with solid dark gray or white backgrounds." />
        </details>
      </SettingsSection>
      {/* KAI-133: the queue's card defaults; a card's ⋯ menu overrides them for that card. */}
      <SettingsSection title="Task appearance"
        detail="How tasks look in the queue and in Supervise. A card's ⋯ menu changes its own layout and view; changing a default here applies it to every card again.">
        <SettingRow label="Style" detail="Minimal and Maximal set everything below at once. Changing one setting makes the style Custom.">
          <Segmented<ViewStyle> label="Style" value={view.viewStyle} choices={STYLE_SEGMENTS} onChange={applyViewStyle} />
        </SettingRow>
        <SettingRow label="Task layout" detail="Minimal: smaller type, the summary behind ▸ Summary, View Context beside the badges, one-line agents.">
          <Segmented<CardMode> label="Task layout" value={density.layout} choices={LAYOUT_SEGMENTS} onChange={(layout) => customizeView({ layout })} />
        </SettingRow>
        <SettingRow label="Task view" detail="Minimal: cards open compressed to their title row.">
          <Segmented<CardMode> label="Task view" value={density.view} choices={VIEW_SEGMENTS} onChange={(next) => customizeView({ view: next })} />
        </SettingRow>
        <SettingRow label="Supervise panes" detail="Minimal: only the name, agent count, state, and time. Click the agent's icon at the bottom left to pause or play; right-click it for Done and the rest.">
          <Segmented<CardMode> label="Supervise panes" value={view.supervisePanes} choices={PANE_SEGMENTS} onChange={(supervisePanes) => customizeView({ supervisePanes })} />
        </SettingRow>
        <SettingToggle label="Task notifications" checked={view.taskNotices}
          detail="Show agents' notices on task cards. Off hides them here; banners, email, and iMessage keep their own switches in General › Notifications."
          onChange={(taskNotices) => viewPrefs.update({ taskNotices })} />
      </SettingsSection>
      {/* KAI-129's section, moved from General (KAI-231). */}
      <SettingsSection title="Capacity and scheduling"
        detail={`A live read of this ${remoteHost()}'s CPU, memory, and token use above the queue and in the new task window, with a rough launch recommendation. It is an estimate for orientation only and never blocks a launch.`}>
        <SettingToggle label="Capacity panel" checked={view.capacityPanel}
          detail="Show live CPU, memory, and 5-hour token estimates plus a cycling launch recommendation above the queue and in the new task window."
          onChange={(capacityPanel) => customizeView({ capacityPanel })} />
      </SettingsSection>
      <TerminalSettings />
    </>
  );
}

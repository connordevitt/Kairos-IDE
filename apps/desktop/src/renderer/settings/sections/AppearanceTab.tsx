// KAI-127 lane 2: Settings › Appearance, Focus Queue's appearanceTab (QueueSettingsView.swift):
// the Appearance card (Light, Dark, or System; accent colors; Advanced › Opaque backgrounds),
// then the Terminal card (KAI-128). Every choice is per device (theme/appearance-prefs.ts) and
// applies at once. Focus Queue's "Screen location" card is left out: Kairos is a normal window,
// not a floating panel.
// KAI-131: the Background picker (BackgroundPicker.tsx) sits under the light and dark choice, then
// the Highlight color (HighlightPicker.tsx), the app accent.
import { useEffect, useState, useSyncExternalStore } from "react";
import { TerminalSettings } from "../../queue/TerminalSettings.js";
import type { CoreSettings } from "../../api/core-agents.js";
import { densityPrefs, type CardMode } from "../../queue/density-prefs.js";
import { ACCENT_LABELS, ACCENT_STYLES, appearancePrefs, type AccentStyle, type ThemeChoice } from "../../theme/appearance-prefs.js";
import { separateThemePrefs, snapshotFromSettings, snapshotToSettingsPatch, useSeparateTheme } from "../../theme/appearance-sync.js";
import {
  TEXT_SIZE_MAX, TEXT_SIZE_MIN, onTerminalPrefs, saveTerminalPrefs, terminalPrefsSnapshot,
  type LineBreaks, type TerminalPrefs,
} from "../../mobile/preferences.js";
import { terminalColorVars, useTerminalTheme } from "../../mobile/terminal-theme.js";
import type { SettingsContext } from "../model.js";
import { BackgroundPicker } from "./BackgroundPicker.js";
import { HighlightPicker } from "./HighlightPicker.js";
import { StylePicker } from "./StylePicker.js";
import type { ViewStyle } from "../../shell/view-prefs.js";
import { AppearanceEditing, useAppearanceChoice, useAppearanceEditor, useCardsChoice } from "../appearance-editor.js"; // KAI-306
import { OnlyThere } from "../device/OnlyThere.js";
import { Segmented, SettingCaption, SettingRow, SettingsSection, SettingToggle } from "../primitives.js";
import { AgentViewSection } from "../../chat/AgentViewSettings.js"; // KAI-299
import { remoteHost } from "@kairos/domain/host";

const THEME_SEGMENTS: readonly { value: ThemeChoice; label: string; title: string }[] = [
  { value: "light", label: "☀︎ Light", title: "Always light" },
  { value: "dark", label: "☾ Dark", title: "Always dark" },
  { value: "system", label: "System", title: "Follow macOS: light or dark with the system appearance" },
];

const ACCENT_SEGMENTS = ACCENT_STYLES.map((value) => ({ value, label: ACCENT_LABELS[value] }));

const LAYOUT_SEGMENTS: readonly { value: CardMode; label: string; title: string }[] = [
  { value: "maximal", label: "Maximal", title: "The full card: summary, View Context, agents and the details row" },
  { value: "minimal", label: "Minimal", title: "Minimal cards with View Context, ▸ Summary, and one-line agents; click a task or agent to expand details" },
];
const VIEW_SEGMENTS: readonly { value: CardMode; label: string; title: string }[] = [
  { value: "maximal", label: "Maximal", title: "Cards open expanded" },
  { value: "minimal", label: "Minimal", title: "Cards open compressed to their title row" },
];

const STYLE_SEGMENTS: readonly { value: ViewStyle; label: string; title: string }[] = [
  { value: "minimal", label: "Minimal", title: "Condensed cards, name-and-state Supervise panes, no capacity panel" },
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

const phoneLineBreaks = (): readonly { value: LineBreaks; label: string }[] => [
  { value: "wrap", label: "Wrap for this phone" },
  { value: "mac", label: `Match the ${remoteHost()}` },
];

/** KAI-161: phone-only terminal wrapping & text size, shown alongside the synced Terminal settings on mobile. */
function PhoneTerminalLayoutSection() {
  // KAI-306: the Mac can change these too, so the card follows the store.
  const prefs = useSyncExternalStore(onTerminalPrefs, terminalPrefsSnapshot, terminalPrefsSnapshot);
  const theme = useTerminalTheme();
  const update = (next: TerminalPrefs) => saveTerminalPrefs(next);
  const wrap = prefs.lineBreaks === "wrap";
  return (
    <SettingsSection title="Phone terminal layout"
      detail={`Line wrapping and wrapped text size apply only to this phone and never resize your ${remoteHost()}'s terminal.`}>
      <SettingRow label="Line breaks">
        <Segmented<LineBreaks> label="Line breaks" value={prefs.lineBreaks} choices={phoneLineBreaks()}
          onChange={(lineBreaks) => update({ ...prefs, lineBreaks })} />
      </SettingRow>
      <SettingCaption>
        {wrap
          ? `Agent text wraps at this phone's width at the size below. The ${remoteHost()}'s terminal keeps its own width.`
          : `Shows the ${remoteHost()}'s lines as they are, scaled down to fit this phone.`}
      </SettingCaption>
      <div className="m-set-row m-text-size">
        <span className="m-set-label">Wrapped text size</span>
        <button type="button" aria-label="Smaller text" disabled={!wrap || prefs.textSize <= TEXT_SIZE_MIN}
          onClick={() => update({ ...prefs, textSize: prefs.textSize - 1 })}>A−</button>
        <span className="m-set-value" aria-live="polite">{prefs.textSize} px</span>
        <button type="button" aria-label="Larger text" disabled={!wrap || prefs.textSize >= TEXT_SIZE_MAX}
          onClick={() => update({ ...prefs, textSize: prefs.textSize + 1 })}>A+</button>
      </div>
      {wrap ? <p className="m-text-sample" style={{ ...terminalColorVars(theme), fontSize: `${prefs.textSize}px` }}>⏺ The agent&apos;s reply reads like this.</p> : null}
    </SettingsSection>
  );
}

/**
 * The Appearance cards. They edit this window's own look, or another device's inside
 * <AppearanceEditing.Provider> (KAI-306). `agentView`: the Agent view card, kept per window.
 */
export function AppearanceCards(props: { detail?: string | undefined; agentView?: boolean }) {
  const [prefs, update] = useAppearanceChoice();
  const [cards, actions] = useCardsChoice();
  const device = useAppearanceEditor()?.device ?? `this ${remoteHost()}`;
  const [advanced, setAdvanced] = useState(prefs.opaque);
  return (
    <>
      <SettingsSection title="Appearance"
        detail={props.detail ?? "System follows your OS appearance. Background sets the window, card, and gray text colors. Highlight color sets buttons, selection, links, and focus rings. Accent colors change status, priority, attention, sync, and progress colors."}>
        <Segmented<ThemeChoice> label="Appearance" value={prefs.theme} choices={THEME_SEGMENTS} onChange={(theme) => update({ theme })} />
        <BackgroundPicker />
        <StylePicker />
        <HighlightPicker />
        <Segmented<AccentStyle> label="Accent colors" value={prefs.accent} choices={ACCENT_SEGMENTS} onChange={(accent) => update({ accent })} />
        <ul className="appearance-swatches" aria-label="Accent color preview">
          {SWATCHES.map((s) => (
            <li key={s.token}><span className="appearance-swatch" style={{ background: `var(${s.token})` }} aria-hidden="true" />{s.label}</li>
          ))}
        </ul>
        <details className="appearance-advanced" open={advanced} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
          <summary>Advanced</summary>
          <SettingToggle label="Opaque backgrounds" checked={prefs.opaque} onChange={(opaque) => update({ opaque })}
            detail="Replace translucent surfaces, such as the toolbar and status bar, with solid dark gray or white backgrounds." />
        </details>
      </SettingsSection>
      {/* KAI-299: Terminal or Chat for agent panes, and the Chat view's reading font. Desktop only for now. */}
      {props.agentView === true ? <AgentViewSection /> : null}
      {/* KAI-133: the queue's card defaults; a card's ⋯ menu overrides them for that card. */}
      <SettingsSection title="Task appearance"
        detail="How tasks look in the queue and in Supervise. A card's ⋯ menu changes its own layout and view; changing a default here applies it to every card again.">
        <SettingRow label="Style" detail="Minimal and Maximal set everything below at once. Changing one setting makes the style Custom.">
          <Segmented<ViewStyle> label="Style" value={cards.viewStyle} choices={STYLE_SEGMENTS} onChange={actions.style} />
        </SettingRow>
        <SettingRow label="Task layout" detail="Minimal: ultra-minimal cards with View Context, ▸ Summary, and one-line agents; click a task or agent to expand details.">
          <Segmented<CardMode> label="Task layout" value={cards.taskLayout} choices={LAYOUT_SEGMENTS} onChange={(layout) => actions.customize({ layout })} />
        </SettingRow>
        <SettingRow label="Task view" detail="Minimal: cards open compressed to their title row.">
          <Segmented<CardMode> label="Task view" value={cards.taskView} choices={VIEW_SEGMENTS} onChange={(next) => actions.customize({ view: next })} />
        </SettingRow>
        <SettingRow label="Supervise panes" detail="Minimal: only the name, agent count, state, and time. Click the agent's icon at the bottom left to pause or play; right-click it for Done and the rest.">
          <Segmented<CardMode> label="Supervise panes" value={cards.supervisePanes} choices={PANE_SEGMENTS} onChange={(supervisePanes) => actions.customize({ supervisePanes })} />
        </SettingRow>
        <SettingToggle label="Task notifications" checked={cards.taskNotices}
          detail="Show agents' notices on task cards. Off hides them here; banners, email, and iMessage keep their own switches in General › Notifications."
          onChange={actions.notices} />
      </SettingsSection>
      {/* KAI-129's section, moved from General (KAI-231). */}
      <SettingsSection title="Capacity and scheduling"
        detail={`A live read of ${device}'s CPU, memory, and token use above the queue and in the new task window, with a rough launch recommendation. It is an estimate for orientation only and never blocks a launch.`}>
        <SettingToggle label="Capacity panel" checked={cards.capacityPanel}
          detail="Show live CPU, memory, and 5-hour token estimates plus a cycling launch recommendation above the queue and in the new task window."
          onChange={(capacityPanel) => actions.customize({ capacityPanel })} />
      </SettingsSection>
      <TerminalSettings />
    </>
  );
}

/** KAI-306: the look in another device's settings; `change` gets only what changed. */
export function DeviceAppearance(props: { device: string; settings: Partial<CoreSettings>; change(patch: Partial<CoreSettings>): void; detail?: string }) {
  const value = snapshotFromSettings(props.settings);
  return (
    <AppearanceEditing.Provider value={{ device: props.device, value, change: (next) => props.change(snapshotToSettingsPatch(next, value)) }}>
      <AppearanceCards detail={props.detail ?? `How Kairos looks on ${props.device}. System follows that device's own light or dark setting.`} />
    </AppearanceEditing.Provider>
  );
}

export function AppearanceTab(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const mobile = ctx.mobile === true;
  const separateTheme = useSeparateTheme();
  // Another window may have changed the choice since this one read it.
  useEffect(() => { appearancePrefs.refresh(); densityPrefs.refresh(); separateThemePrefs.refresh(); }, []);
  if (ctx.otherDevice !== undefined) {
    return (
      <div aria-disabled={ctx.disabled || undefined} className={ctx.disabled ? "m-set-readonly" : undefined}>
        <DeviceAppearance device={ctx.otherDevice} settings={ctx.settings ?? {}} change={ctx.change} />
        <OnlyThere device={ctx.otherDevice} items={["Agent view and the Chat font", "GPU rendering for terminals"]} />
      </div>
    );
  }
  // On mobile, synced appearance writes go to the Mac (requiring Operate access); ticking
  // "Separate theme on this device" decouples appearance so any phone can customize locally.
  const syncedReadOnly = mobile && !separateTheme && ctx.canWrite === false;

  const syncedBody = (
    <div aria-disabled={syncedReadOnly || undefined} className={syncedReadOnly ? "m-set-readonly" : undefined}>
      <AppearanceCards agentView={!mobile}
        detail={mobile && !separateTheme ? `Synced with your ${remoteHost()}. System follows this device's OS appearance. Background, highlight color, accent colors, and opaque backgrounds stay in step with desktop.` : undefined} />
    </div>
  );

  return (
    <>
      {mobile ? (
        <SettingsSection title="Desktop appearance sync"
          detail={`By default this device automatically matches your ${remoteHost()}'s theme, background, colors, fonts, and terminal appearance. Tick below to keep an independent theme on this device.`}>
          <SettingToggle label="Separate theme on this device" checked={separateTheme}
            detail={separateTheme
              ? `Independent: appearance changes stay on this device and stay out of sync with your ${remoteHost()}.`
              : `Synced: theme, background, highlight, accent, font, and appearance changes sync automatically with your ${remoteHost()}.`}
            onChange={(next) => separateThemePrefs.set(next)} />
          {syncedReadOnly ? (
            <SettingCaption tone="warning">
              Synced with your {remoteHost()} ({ctx.readOnlyReason ?? `Needs Operate access to change your ${remoteHost()}'s theme`}). Tick Separate theme on this device to customize locally.
            </SettingCaption>
          ) : null}
        </SettingsSection>
      ) : null}
      {/* KAI-158: this phone's own choice, so it stays open to a phone that only reads. */}
      {mobile ? <AgentViewSection mobile /> : null}
      {syncedBody}
      {mobile ? <PhoneTerminalLayoutSection /> : null}
    </>
  );
}

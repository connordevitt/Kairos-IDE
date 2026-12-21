// KAI-131: Settings › Appearance › Background (theme/background-theme.ts). A grid of preset
// backgrounds, each drawn as a small task card in its own colors for the appearance on screen,
// then Custom: any color for dark and any color for light. Choices apply to the whole app at
// once and are saved per device, like the rest of the Appearance card. The color fields stay
// folded away until a card is picked (the maintainer 2026-12-04), so the tab opens on the grid alone.
import { useEffect, useState, type CSSProperties } from "react";
import {
  BACKGROUND_PRESETS, GLASS_OPACITY_MIN, GLASS_OPACITY_STEP, SAGE_TOKENS, backgroundPrefs, glassOpacityOf, glassTokens, tokensFor,
  type BackgroundChoice, type Mode, type NeutralTokens,
} from "../../theme/background-theme.js";
import { useAppearanceChoice, useAppearanceEditor, useBackgroundChoice } from "../appearance-editor.js"; // KAI-306
import { SettingCaption } from "../primitives.js";

/** The appearance on screen: the forced one, or the OS's under System. */
export function useShownMode(): Mode {
  const [{ theme }] = useAppearanceChoice();
  const [osDark, setOsDark] = useState(() => {
    try { return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true; } catch { return true; }
  });
  useEffect(() => {
    let media: MediaQueryList | undefined;
    try { media = globalThis.matchMedia?.("(prefers-color-scheme: dark)"); } catch { media = undefined; }
    if (media === undefined) return undefined;
    const listener = (e: MediaQueryListEvent) => setOsDark(e.matches);
    media.addEventListener("change", listener);
    return () => media?.removeEventListener("change", listener);
  }, []);
  return theme === "system" ? (osDark ? "dark" : "light") : theme;
}

/** Inline --fq-* variables, so a preview draws in its own colors whatever the page's. */
const tokenStyle = (t: NeutralTokens) =>
  Object.fromEntries(Object.entries(t).map(([k, v]) => [`--fq-${k}`, v])) as CSSProperties;

/** KAI-223: Liquid Glass's card shows its translucent fills over a stand-in desktop. */
const glassStyle = (background: string, opacity: number | undefined) => {
  const g = glassTokens(background, opacity);
  return { ...tokenStyle(g.tokens), "--fq-window": g.window } as CSSProperties;
};

/** A sidebar strip and one queue card: the background, sidebar, card, title, gray text, and a status. */
export function BackgroundPreview(props: { tokens: NeutralTokens; glass?: boolean; glassOpacity?: number }) {
  return (
    <div className={`bg-preview${props.glass === true ? " glass" : ""}`}
      style={props.glass === true ? glassStyle(props.tokens.bg, props.glassOpacity) : tokenStyle(props.tokens)} aria-hidden="true">
      <div className="bg-preview-side"><i /><i /><i /></div>
      <div className="bg-preview-card">
        <span className="bg-preview-key">KAI-131</span>
        <span className="bg-preview-title">Fix tab order</span>
        <span className="bg-preview-status tone-working"><b />Working <em>· 2 agents</em></span>
      </div>
    </div>
  );
}

function ColorField(props: { mode: Mode; choice: BackgroundChoice; shown: Mode }) {
  const [, update] = useBackgroundChoice();
  const value = props.choice.custom[props.mode];
  const fallback = SAGE_TOKENS[props.mode].bg;
  const label = props.mode === "dark" ? "Dark background" : "Light background";
  return (
    <label className={`bg-color-field${props.shown === props.mode ? " shown" : ""}`}>
      <input type="color" aria-label={label} value={value ?? fallback}
        onChange={(e) => update({ preset: "custom", custom: { [props.mode]: e.target.value.toLowerCase() } })} />
      <span>{label}</span>
      <code>{value ?? "Sage"}</code>
      {value !== null
        ? <button type="button" className="appearance-link" onClick={() => update({ custom: { [props.mode]: null } })}>Reset</button>
        : null}
    </label>
  );
}

/** KAI-223: Liquid Glass's opacity, from GLASS_OPACITY_MIN to solid; every fill and terminal follows it. */
export function GlassOpacity(props: { choice: BackgroundChoice }) {
  const [{ opaque }] = useAppearanceChoice();
  const [, update] = useBackgroundChoice();
  const percent = Math.round(glassOpacityOf(props.choice) * 100);
  return (
    <div className="bg-glass-opacity">
      <label>
        <span>Glass opacity</span>
        <input type="range" min={GLASS_OPACITY_MIN} max={1} step={GLASS_OPACITY_STEP} value={glassOpacityOf(props.choice)}
          aria-valuetext={`${percent}%`} disabled={opaque}
          onChange={(e) => update({ glassOpacity: Number(e.target.value) })} />
        <output>{percent}%</output>
      </label>
      <SettingCaption>
        {opaque
          ? "Opaque backgrounds is on, so Liquid Glass shows solid. Turn it off under Advanced to see through the window."
          : "How much of the window's gray covers the apps behind it, terminals included. The gray stays the same; text and menus stay solid."}
      </SettingCaption>
    </div>
  );
}

/** What a picked card unfolds: the Dark and Light color fields, a Hide link, and how Custom works. */
export function BackgroundDetails(props: { choice: BackgroundChoice; shown: Mode; onHide: () => void }) {
  return (
    <div className="bg-details" id="bg-details">
      <div className="bg-custom">
        <ColorField mode="dark" choice={props.choice} shown={props.shown} />
        <ColorField mode="light" choice={props.choice} shown={props.shown} />
        <button type="button" className="appearance-link" aria-expanded="true" aria-controls="bg-details" onClick={props.onHide}>Hide</button>
      </div>
      <SettingCaption>
        Custom takes any color for each appearance; cards, borders, and text follow its tint and stay readable.
        An appearance left unset uses Sage.
      </SettingCaption>
    </div>
  );
}

export function BackgroundPicker() {
  const [choice, update] = useBackgroundChoice();
  const own = useAppearanceEditor() === null;
  useEffect(() => { if (own) backgroundPrefs.refresh(); }, [own]);
  const shown = useShownMode();
  const [open, setOpen] = useState(false);
  const pick = (preset: BackgroundChoice["preset"]) => { setOpen(true); update({ preset }); };
  const customChoice: BackgroundChoice = { preset: "custom", custom: choice.custom };

  return (
    <div className="bg-picker">
      <div className="bg-picker-heading">
        <span>Background</span>
        <SettingCaption>
          Sets the window, sidebar, cards, and gray text. Previews show the {shown} appearance.
        </SettingCaption>
      </div>
      <div className="bg-grid" role="radiogroup" aria-label="Background">
        {BACKGROUND_PRESETS.map((preset) => {
          const on = choice.preset === preset.id;
          return (
            <button key={preset.id} type="button" role="radio" aria-checked={on} className={`bg-option${on ? " on" : ""}`}
              title={preset.detail} onClick={() => pick(preset.id)}>
              <BackgroundPreview tokens={tokensFor({ preset: preset.id, custom: choice.custom }, shown)} />
              <span className="bg-option-label">{preset.label}</span>
            </button>
          );
        })}
        <button type="button" role="radio" aria-checked={choice.preset === "custom"} className={`bg-option${choice.preset === "custom" ? " on" : ""}`}
          title="Any color for dark and for light" onClick={() => pick("custom")}>
          <BackgroundPreview tokens={tokensFor(customChoice, shown)} />
          <span className="bg-option-label">Custom</span>
        </button>
      </div>
      {open ? <BackgroundDetails choice={choice} shown={shown} onHide={() => setOpen(false)} /> : null}
    </div>
  );
}

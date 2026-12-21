// KAI-131: Settings › Appearance › Highlight color (theme/highlight-color.ts), the app's accent: a
// row of round swatches, Apple's system colors, then Custom, any color through the system picker.
// A small preview draws a New Agent button, a selected row, a link, and a focused field in the
// choice's colors on the chosen background, for the appearance on screen.
import { useEffect, type CSSProperties } from "react";
import { tokensFor, type NeutralTokens } from "../../theme/background-theme.js";
import {
  BLUE_TOKENS, HIGHLIGHT_PRESETS, highlightPrefs, highlightSwatch, highlightTokensFor,
  type HighlightChoice, type HighlightTokens,
} from "../../theme/highlight-color.js";
import { useAppearanceEditor, useBackgroundChoice, useHighlightChoice } from "../appearance-editor.js"; // KAI-306
import { SettingCaption } from "../primitives.js";
import { useShownMode } from "./BackgroundPicker.js";

const tokenStyle = (t: NeutralTokens | HighlightTokens) =>
  Object.fromEntries(Object.entries(t).map(([k, v]) => [`--fq-${k}`, v]));

/** A New Agent button, a selected row, a link, and a focused field, in their own colors. */
export function HighlightPreview(props: { neutral: NeutralTokens; highlight: HighlightTokens }) {
  const style = { ...tokenStyle(props.neutral), ...tokenStyle(props.highlight) } as CSSProperties;
  return (
    <div className="hl-preview" style={style} aria-hidden="true">
      <span className="hl-preview-button">New Agent</span>
      <span className="hl-preview-row"><b>KAI-131</b> Selected task</span>
      <span className="hl-preview-link">Open plan</span>
      <span className="hl-preview-field">Focused field</span>
    </div>
  );
}

export function HighlightPicker() {
  const [choice, update] = useHighlightChoice();
  const [background] = useBackgroundChoice();
  const own = useAppearanceEditor() === null;
  useEffect(() => { if (own) highlightPrefs.refresh(); }, [own]);
  const shown = useShownMode();
  const customOn = choice.preset === "custom";
  const customSwatch = choice.custom ?? BLUE_TOKENS[shown].accent;
  const name = customOn ? `Custom ${choice.custom ?? ""}` : (HIGHLIGHT_PRESETS.find((p) => p.id === choice.preset)?.label ?? "Blue");

  return (
    <div className="hl-picker">
      <div className="bg-picker-heading">
        <span>Highlight color</span>
        <SettingCaption>
          Buttons such as New Agent, selection, toggles, links, and focus rings. Status colors such as Working follow Accent colors below.
        </SettingCaption>
      </div>
      <div className="hl-row">
        <div className="hl-swatches" role="radiogroup" aria-label="Highlight color">
          {HIGHLIGHT_PRESETS.map((preset) => {
            const on = choice.preset === preset.id;
            const sample: HighlightChoice = { preset: preset.id, custom: null };
            return (
              <button key={preset.id} type="button" role="radio" aria-checked={on} aria-label={preset.label} title={preset.label}
                className={`hl-swatch${on ? " on" : ""}`} style={{ background: highlightSwatch(sample, shown) }}
                onClick={() => update({ preset: preset.id })} />
            );
          })}
          <label className={`hl-swatch hl-custom${customOn ? " on" : ""}${choice.custom === null ? " unset" : ""}`}
            title="Custom: any color" style={choice.custom === null ? undefined : { background: choice.custom }}>
            <input type="color" aria-label="Custom highlight color" value={customSwatch}
              onClick={() => { if (choice.custom !== null) update({ preset: "custom" }); }}
              onChange={(e) => update({ preset: "custom", custom: e.target.value.toLowerCase() })} />
          </label>
        </div>
        <span className="hl-name">{name}</span>
      </div>
      <HighlightPreview neutral={tokensFor(background, shown)} highlight={highlightTokensFor(choice, shown, background)} />
    </div>
  );
}

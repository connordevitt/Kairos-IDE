// KAI-131: Settings › Appearance › Highlight color, the app accent. The token derivation (links stay
// readable on every background and on extreme custom colors; text on a filled button reads), the
// stylesheet's scoping, the per-device store and its tie to the background, and the picker's render.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BACKGROUND_PRESETS, DEFAULT_BACKGROUND, tokensFor } from "../dist/renderer/theme/background-theme.js";
import {
  BLUE_TOKENS, DEFAULT_HIGHLIGHT, HIGHLIGHT_KEY, HIGHLIGHT_PRESETS, HighlightStore, TEXT_CONTRAST, contrast,
  highlightAttribute, highlightCss, highlightTokensFor, parseHighlight,
} from "../dist/renderer/theme/highlight-color.js";
import { HighlightPicker } from "../dist/renderer/settings/sections/HighlightPicker.js";
import { AppearanceTab } from "../dist/renderer/settings/sections/AppearanceTab.js";
import { MemoryStore } from "./workbench-fakes.mjs";

class FakeRoot {
  constructor() { this.attrs = new Map(); }
  setAttribute(name, value) { this.attrs.set(name, value); }
  removeAttribute(name) { this.attrs.delete(name); }
}

const backgrounds = [
  DEFAULT_BACKGROUND,
  ...BACKGROUND_PRESETS.map((p) => ({ preset: p.id, custom: { dark: null, light: null } })),
  { preset: "custom", custom: { dark: "#5a5a5a", light: "#9a9aa0" } }, // the mid-tones hardest to read on
];
const customs = ["#000000", "#ffffff", "#808080", "#ffff00", "#000080", "#ff00ff", "#3a5a3a"];

test("Blue is tokens.css's own accent: no stylesheet, no attribute, Blue's tokens", () => {
  assert.equal(HIGHLIGHT_PRESETS[0].id, "blue");
  assert.equal(new Set(HIGHLIGHT_PRESETS.map((p) => p.id)).size, HIGHLIGHT_PRESETS.length);
  assert.equal(highlightCss(DEFAULT_HIGHLIGHT, DEFAULT_BACKGROUND), "");
  assert.equal(highlightAttribute(DEFAULT_HIGHLIGHT), null);
  for (const mode of ["dark", "light"]) assert.deepEqual(highlightTokensFor(DEFAULT_HIGHLIGHT, mode, DEFAULT_BACKGROUND), BLUE_TOKENS[mode]);
});

test("every preset and extreme custom color reads on every background: links 4.5:1, button text 3:1 or better", () => {
  const choices = [
    ...HIGHLIGHT_PRESETS.filter((p) => p.id !== "blue").map((p) => ({ preset: p.id, custom: null })),
    ...customs.map((c) => ({ preset: "custom", custom: c })),
  ];
  for (const background of backgrounds) {
    for (const mode of ["dark", "light"]) {
      const n = tokensFor(background, mode);
      for (const choice of choices) {
        const t = highlightTokensFor(choice, mode, background);
        const label = `${choice.preset} ${choice.custom ?? ""} on ${background.preset} ${mode}`;
        assert.ok(contrast(t["accent-text"], n.bg) >= TEXT_CONTRAST, `${label}: link ${t["accent-text"]} ${contrast(t["accent-text"], n.bg).toFixed(2)}`);
        assert.ok(contrast(t["accent-text"], n.surface) >= TEXT_CONTRAST, `${label}: link on card`);
        assert.ok(contrast(t["on-accent"], t.accent) >= 3, `${label}: button text ${t["on-accent"]} on ${t.accent}`);
        assert.match(t["accent-soft"], /^rgba\(\d+, \d+, \d+, 0\.1[28]\)$/);
        assert.match(t["focus-ring"], /^0 0 0 1px rgba\(/);
      }
    }
  }
});

test("a color that already reads is kept as the link color; one that cannot moves only in lightness", () => {
  const orange = highlightTokensFor({ preset: "orange", custom: null }, "dark", DEFAULT_BACKGROUND);
  assert.equal(orange["accent-text"], "#ff9f0a");
  assert.equal(orange["on-accent"], "#1c1c1e", "near-black text on a bright fill");
  const yellow = highlightTokensFor({ preset: "yellow", custom: null }, "light", DEFAULT_BACKGROUND);
  assert.notEqual(yellow["accent-text"], "#ffcc00");
  assert.equal(yellow.accent, "#ffcc00", "the fill stays the chosen color");
});

test("the stylesheet scopes each appearance so neither reaches the other, and follows the background", () => {
  const css = highlightCss({ preset: "purple", custom: null }, DEFAULT_BACKGROUND);
  assert.match(css, /@media \(prefers-color-scheme: dark\) \{ :root:root:not\(\[data-theme="light"\]\) \{ --fq-accent: #bf5af2;/);
  assert.match(css, /:root:root\[data-theme="light"\] \{ --fq-accent: #af52de;/);
  for (const rule of css.split("\n")) assert.match(rule, /prefers-color-scheme|data-theme=/);
  for (const name of ["accent", "accent-text", "accent-soft", "on-accent", "focus-ring"]) assert.match(css, new RegExp(`--fq-${name}: `));
  // A darker custom background needs a lighter link: the sheet differs with the background.
  const gray = highlightCss({ preset: "custom", custom: "#3355aa" }, { preset: "custom", custom: { dark: "#4a4a4a", light: null } });
  assert.notEqual(gray, highlightCss({ preset: "custom", custom: "#3355aa" }, DEFAULT_BACKGROUND));
});

test("parse: malformed storage and Custom without a color read as Blue; colors are lowercased", () => {
  for (const bad of [null, undefined, "", "{", "[]", "\"red\"", JSON.stringify({ preset: "teal-ish" }), JSON.stringify({ preset: "custom", custom: "red" })]) {
    assert.deepEqual(parseHighlight(bad), DEFAULT_HIGHLIGHT, String(bad));
  }
  assert.deepEqual(parseHighlight(JSON.stringify({ preset: "custom", custom: "#ABCDEF" })), { preset: "custom", custom: "#abcdef" });
  assert.deepEqual(parseHighlight(JSON.stringify({ preset: "green", custom: "#123456" })), { preset: "green", custom: "#123456" });
  assert.equal(highlightAttribute({ preset: "custom", custom: "#123456" }), "custom #123456");
});

test("the store saves, applies, keeps the custom color across presets, and rewrites the sheet for a new background", () => {
  const storage = new MemoryStore();
  const root = new FakeRoot();
  const sheets = [];
  let background = DEFAULT_BACKGROUND;
  const store = new HighlightStore(storage, root, (css) => sheets.push(css), () => background);
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.update({ preset: "green" });
  store.update({ preset: "green" });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(storage.getItem(HIGHLIGHT_KEY)).preset, "green");
  assert.equal(root.attrs.get("data-highlight"), "green");
  assert.match(sheets.at(-1), /--fq-accent: #30d158;/);
  store.update({ preset: "custom", custom: "#3355aa" });
  assert.equal(root.attrs.get("data-highlight"), "custom #3355aa");
  store.update({ preset: "pink" });
  assert.equal(store.current.custom, "#3355aa", "Custom is still there when chosen again");
  store.update({ preset: "custom" });
  assert.equal(store.current.preset, "custom");
  const before = sheets.at(-1);
  background = { preset: "custom", custom: { dark: "#4a4a4a", light: "#a0a0a0" } };
  store.apply();
  assert.notEqual(sheets.at(-1), before);
  // Blue with no custom color left is the default: nothing stored, nothing applied.
  const fresh = new HighlightStore(storage, root, (css) => sheets.push(css), () => background);
  assert.equal(fresh.current.preset, "custom", "a new window reads the saved choice");
  const plain = new HighlightStore(new MemoryStore(), new FakeRoot(), (css) => sheets.push(css), () => background);
  plain.update({ preset: "red" });
  plain.update({ preset: "blue" });
  assert.equal(sheets.at(-1), "");
});

test("refresh follows another window; a storage error never throws", () => {
  const storage = new MemoryStore();
  const store = new HighlightStore(storage, new FakeRoot(), null, () => DEFAULT_BACKGROUND);
  storage.setItem(HIGHLIGHT_KEY, JSON.stringify({ preset: "teal", custom: null }));
  store.refresh();
  assert.equal(store.current.preset, "teal");
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("denied"); } };
  const fragile = new HighlightStore(broken, new FakeRoot(), () => { throw new Error("no document"); }, () => DEFAULT_BACKGROUND);
  fragile.update({ preset: "indigo" });
  assert.equal(fragile.current.preset, "indigo");
});

test("the picker renders every swatch, Custom, and a preview with a New Agent button, on the Appearance tab", () => {
  const html = renderToStaticMarkup(createElement(HighlightPicker));
  assert.ok(html.includes('aria-label="Highlight color"'));
  for (const p of HIGHLIGHT_PRESETS) assert.ok(html.includes(`aria-label="${p.label}"`), p.label);
  assert.equal((html.match(/role="radio"/g) ?? []).length, HIGHLIGHT_PRESETS.length);
  assert.ok(html.includes('aria-label="Custom highlight color"'));
  assert.match(html, /aria-checked="true"[^>]*aria-label="Blue"/);
  for (const text of ["New Agent", "Selected task", "Open plan", "Focused field"]) assert.ok(html.includes(text), text);
  assert.ok(html.includes("--fq-accent:#0a84ff") || html.includes("--fq-accent: #0a84ff"), "the preview draws in Blue");
  assert.ok(renderToStaticMarkup(createElement(AppearanceTab, { ctx: {} })).includes('class="hl-picker"'));
});

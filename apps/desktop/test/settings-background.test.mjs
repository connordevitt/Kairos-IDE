// KAI-131: Settings › Appearance › Background. The token generator (it reproduces Kairos's own
// Sage palette and keeps text readable on every preset and on extreme custom colors), the
// stylesheet's scoping, the per-device store, and the picker's render.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BACKGROUND_KEY, BACKGROUND_PRESETS, BackgroundStore, DEFAULT_BACKGROUND, GLASS_OPACITY_DEFAULT, GLASS_OPACITY_MIN, SAGE_TOKENS,
  backgroundAttribute, backgroundCss, backgroundFor, glassTokens, hexToOklch, isDarkBackground, isGlass, neutralTokens, oklchToHex, parseBackground, presetById, tokensFor,
} from "../dist/renderer/theme/background-theme.js";
import { GLASS_WINDOW_ATTRIBUTE, followGlassWindow } from "../dist/renderer/theme/glass-window.js";
import { BackgroundDetails, BackgroundPicker } from "../dist/renderer/settings/sections/BackgroundPicker.js";
import { StylePicker } from "../dist/renderer/settings/sections/StylePicker.js";
import { SURFACE_STYLES } from "../dist/renderer/theme/surface-style.js";
import { AppearanceTab } from "../dist/renderer/settings/sections/AppearanceTab.js";
import { MemoryStore } from "./workbench-fakes.mjs";

class FakeRoot {
  constructor() { this.attrs = new Map(); }
  setAttribute(name, value) { this.attrs.set(name, value); }
  removeAttribute(name) { this.attrs.delete(name); }
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const channel = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (hex) => { const [r, g, b] = rgb(hex).map(channel); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const distance = (a, b) => Math.max(...rgb(a).map((v, i) => Math.abs(v - rgb(b)[i])));

test("OKLCH round-trips, and an out-of-gamut color keeps its lightness and hue", () => {
  for (const hex of ["#141816", "#eef2f0", "#000000", "#ffffff", "#3366cc", "#ff8800"]) assert.ok(distance(oklchToHex(hexToOklch(hex)), hex) <= 1, hex);
  const wild = hexToOklch(oklchToHex({ L: 0.7, C: 0.4, h: 150 }));
  assert.ok(Math.abs(wild.L - 0.7) < 0.02);
  assert.ok(Math.abs(wild.h - 150) < 4);
});

test("the generator reproduces Kairos's Sage palette from its two backgrounds", () => {
  for (const mode of ["dark", "light"]) {
    const made = neutralTokens(SAGE_TOKENS[mode].bg);
    for (const key of ["sidebar-bg", "surface", "surface-2", "surface-hover", "surface-sunken", "chrome-solid", "text", "text-muted", "text-faint", "status-backlog", "status-cancelled"]) {
      assert.ok(distance(made[key], SAGE_TOKENS[mode][key]) <= 3, `${mode} ${key}: ${made[key]} vs ${SAGE_TOKENS[mode][key]}`);
    }
  }
});

test("every preset, and extreme custom colors, keep text readable and surfaces distinct", () => {
  const presets = BACKGROUND_PRESETS.flatMap((p) => [p.dark, p.light]);
  const backgrounds = [...presets, "#000000", "#ffffff", "#808080", "#767676", "#8a8a8a", "#5a6a7a", "#9a9aa0", "#ff0000", "#0000ff", "#003300", "#fff4cc"];
  for (const bg of backgrounds) {
    const t = neutralTokens(bg);
    // Presets reach 7:1 (WCAG AAA); a mid-tone custom color cannot, so it must reach 4.5:1 (AA).
    assert.ok(contrast(t.text, t.bg) >= (presets.includes(bg) ? 7 : 4.5), `${bg} text ${t.text}: ${contrast(t.text, t.bg).toFixed(2)}`);
    assert.ok(contrast(t.text, t.surface) >= (presets.includes(bg) ? 6 : 4), `${bg} text on surface`);
    assert.ok(contrast(t["text-muted"], t.bg) >= (presets.includes(bg) ? 3 : 2.2), `${bg} muted ${t["text-muted"]}: ${contrast(t["text-muted"], t.bg).toFixed(2)}`);
    assert.ok(contrast(t["text-faint"], t.bg) >= 1.8, `${bg} faint`);
    assert.notEqual(t["surface-2"], t.bg, `${bg} surface-2`);
    assert.equal(isDarkBackground(bg), hexToOklch(bg).L < 0.565);
  }
});

test("a blue-gray background gives blue-gray cards; a saturated one still gives near-gray text", () => {
  const slate = BACKGROUND_PRESETS.find((p) => p.id === "slate");
  const card = hexToOklch(neutralTokens(slate.dark).surface);
  assert.ok(card.h > 230 && card.h < 280 && card.C > 0.01, JSON.stringify(card));
  const text = hexToOklch(neutralTokens("#0000ff").text);
  assert.ok(text.C <= 0.023, JSON.stringify(text));
});

test("presets: Neutral default first, Sage emits nothing, unique ids, both appearances on the right side", () => {
  assert.deepEqual(BACKGROUND_PRESETS.map((p) => p.id), ["neutral", "sage", "slate", "midnight", "black"]);
  assert.equal(DEFAULT_BACKGROUND.preset, "neutral");
  assert.equal(new Set(BACKGROUND_PRESETS.map((p) => p.id)).size, BACKGROUND_PRESETS.length);
  for (const p of BACKGROUND_PRESETS) {
    assert.ok(isDarkBackground(p.dark), `${p.id} dark`);
    assert.ok(!isDarkBackground(p.light), `${p.id} light`);
  }
  assert.equal(backgroundCss({ preset: "sage", custom: { dark: null, light: null } }), "");
  assert.equal(backgroundAttribute({ preset: "sage", custom: { dark: null, light: null } }), null);
  assert.deepEqual(tokensFor({ preset: "sage", custom: { dark: null, light: null } }, "dark"), SAGE_TOKENS.dark);
  assert.match(backgroundCss(DEFAULT_BACKGROUND), /--fq-bg: /);
  assert.equal(backgroundAttribute(DEFAULT_BACKGROUND), "neutral");
  assert.notEqual(presetById("black").dark, "#000000", "Black and white uses almost-black dark gray");
});

test("the stylesheet scopes each appearance so neither reaches the other", () => {
  const darkOnly = backgroundCss({ preset: "custom", custom: { dark: "#101820", light: null } });
  assert.match(darkOnly, /@media \(prefers-color-scheme: dark\) \{ :root:root:not\(\[data-theme="light"\]\)/);
  assert.match(darkOnly, /:root:root\[data-theme="dark"\] \{/);
  assert.doesNotMatch(darkOnly, /prefers-color-scheme: light|data-theme="light"\] \{/);
  // No rule may apply in both appearances: every rule names one.
  for (const rule of darkOnly.split("\n")) assert.match(rule, /prefers-color-scheme: dark|data-theme="dark"/);
  assert.match(darkOnly, /--fq-bg: #101820;/);
  assert.match(darkOnly, /:root:root\[data-opaque="on"\]\[data-theme="dark"\] \{ --fq-chrome: #[0-9a-f]{6}; \}/);
  const both = backgroundCss({ preset: "slate", custom: { dark: null, light: null } });
  assert.match(both, /prefers-color-scheme: light\) \{ :root:root:not\(\[data-theme="dark"\]\) \{ color-scheme: light;/);
  assert.match(both, /:root:root\[data-theme="dark"\] \{ color-scheme: dark;/);
});

test("parse: malformed storage reads as Neutral; bad custom colors drop to null", () => {
  for (const bad of [null, undefined, "", "{", "[]", "\"slate\"", JSON.stringify({ preset: "teal" })]) {
    assert.deepEqual(parseBackground(bad), DEFAULT_BACKGROUND);
  }
  assert.deepEqual(parseBackground(JSON.stringify({ preset: "glass", custom: { dark: null, light: null } })), DEFAULT_BACKGROUND);
  assert.deepEqual(parseBackground(JSON.stringify({ preset: "custom", custom: { dark: "#ABCDEF", light: "red" } })),
    { preset: "custom", custom: { dark: "#abcdef", light: null } });
  assert.equal(backgroundFor({ preset: "custom", custom: { dark: null, light: "#ffffff" } }, "dark"), null);
});

test("the store saves, applies the stylesheet then the attribute, and notifies once per change", () => {
  const storage = new MemoryStore();
  const root = new FakeRoot();
  const sheets = [];
  const store = new BackgroundStore(storage, root, (css) => sheets.push(css));
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.update({ preset: "slate" });
  store.update({ preset: "slate" });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(storage.getItem(BACKGROUND_KEY)).preset, "slate");
  assert.equal(root.attrs.get("data-background"), "slate");
  assert.match(sheets.at(-1), /--fq-bg: /);
  // A new custom color is a new attribute value, so the terminal's observer restyles.
  store.update({ preset: "custom", custom: { dark: "#202830" } });
  const first = root.attrs.get("data-background");
  store.update({ custom: { dark: "#203040" } });
  assert.notEqual(root.attrs.get("data-background"), first);
  // Custom colors survive choosing a preset, for when Custom is chosen again.
  store.update({ preset: "midnight" });
  assert.equal(store.current.custom.dark, "#203040");
  store.update({ preset: "sage", custom: { dark: null } });
  assert.equal(root.attrs.has("data-background"), false);
  assert.equal(sheets.at(-1), "");
  store.update({ preset: "neutral" });
  assert.equal(storage.getItem(BACKGROUND_KEY), null);
  assert.equal(calls, 6);
});

test("refresh follows another window; a storage error never throws", () => {
  const storage = new MemoryStore();
  const store = new BackgroundStore(storage, new FakeRoot(), null);
  storage.setItem(BACKGROUND_KEY, JSON.stringify({ preset: "midnight", custom: {} }));
  store.refresh();
  assert.equal(store.current.preset, "midnight");
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("denied"); } };
  const fragile = new BackgroundStore(broken, new FakeRoot(), () => { throw new Error("no document"); });
  fragile.update({ preset: "slate" });
  assert.equal(fragile.current.preset, "slate");
});

test("the picker opens on the preset cards and Custom alone; Style picker exposes Liquid Glass and blank placeholders", () => {
  const html = renderToStaticMarkup(createElement(BackgroundPicker));
  for (const p of BACKGROUND_PRESETS) assert.ok(html.includes(`>${p.label}<`), p.label);
  for (const text of ["Custom", "KAI-131", "Working", 'aria-label="Background"']) assert.ok(html.includes(text), text);
  for (const text of ["bg-details", "Dark background", "Light background", "An appearance left unset"]) assert.ok(!html.includes(text), text);
  const details = renderToStaticMarkup(createElement(BackgroundDetails, {
    choice: { preset: "custom", custom: { dark: "#202830", light: null } }, shown: "dark", onHide: () => {},
  }));
  for (const text of ["Dark background", "Light background", ">#202830<", ">Sage<", ">Reset<", ">Hide<", "An appearance left unset"]) assert.ok(details.includes(text), text);
  assert.equal((details.match(/>Reset</g) ?? []).length, 1, "only the set appearance offers Reset");
  assert.equal((html.match(/class="bg-preview"/g) ?? []).length, BACKGROUND_PRESETS.length + 1);
  assert.ok(html.includes("--fq-bg:#141816") || html.includes("--fq-bg: #141816"), "Sage's card draws in Sage");
  const styleHtml = renderToStaticMarkup(createElement(StylePicker));
  for (const s of SURFACE_STYLES) assert.ok(styleHtml.includes(`>${s.label}<`), s.label);
  assert.equal((styleHtml.match(/class="bg-preview glass"/g) ?? []).length, 1, "only Liquid Glass draws as glass");
  assert.equal((styleHtml.match(/class="bg-preview blank"/g) ?? []).length, 2, "Liquid Metal and Dark Water are blank placeholders");
  const tabHtml = renderToStaticMarkup(createElement(AppearanceTab, { ctx: {} }));
  assert.ok(tabHtml.includes('class="bg-picker"'));
  assert.ok(tabHtml.includes('style-picker'));
});

// ---------------------------------------------------------------- KAI-223: Liquid Glass

const parseColor = (c) => {
  if (c.startsWith("#")) return { rgb: rgb(c), a: 1 };
  const [r, g, b, a] = c.match(/[\d.]+/g).map(Number);
  return { rgb: [r, g, b], a };
};
/** A translucent color over an opaque one, blended in sRGB as the webview does. */
const over = (top, under) => {
  const t = parseColor(top), u = rgb(under);
  return `#${t.rgb.map((v, i) => Math.round(v * t.a + u[i] * (1 - t.a)).toString(16).padStart(2, "0")).join("")}`;
};

test("Liquid Glass applies translucent fills over the chosen background with opaque text", () => {
  const neutral = presetById("neutral");
  assert.equal(isGlass({ preset: "neutral", custom: { dark: null, light: null } }), false);
  for (const mode of ["dark", "light"]) {
    const g = glassTokens(neutral[mode]);
    const n = neutralTokens(neutral[mode]);
    for (const key of ["bg", "text", "text-muted", "text-faint", "accent"].filter((k) => k in n)) assert.equal(g.tokens[key], n[key], `${mode} ${key} stays opaque`);
    for (const key of ["surface", "surface-2", "sidebar-bg", "chrome"]) assert.match(g.tokens[key], /^rgba\(/, `${mode} ${key} is translucent`);
    assert.match(g.window, /^rgba\(/);
  }
});

test("Liquid Glass at its default opacity keeps text readable over the worst desktop", () => {
  assert.equal(GLASS_OPACITY_DEFAULT, 0.8);
  for (const mode of ["dark", "light"]) {
    const g = glassTokens(presetById("neutral")[mode]);
    const desktop = mode === "dark" ? "#ffffff" : "#000000";
    const window = over(g.window, desktop);
    const card = over(g.tokens.surface, window);
    for (const [name, ground] of [["window", window], ["card", card], ["menu", g.float]]) {
      assert.ok(contrast(g.tokens.text, ground) >= 4.5, `${mode} text on ${name} ${ground}: ${contrast(g.tokens.text, ground).toFixed(2)}`);
    }
    for (const [name, ground] of [["card", card], ["menu", g.float]]) {
      assert.ok(contrast(g.tokens["text-muted"], ground) >= 3, `${mode} muted on ${name}: ${contrast(g.tokens["text-muted"], ground).toFixed(2)}`);
    }
  }
});

test("Liquid Glass keeps Neutral's gray: the slider changes only the window layer, and 100% is Neutral exactly", () => {
  for (const mode of ["dark", "light"]) {
    const background = presetById("neutral")[mode];
    const neutral = neutralTokens(presetById("neutral")[mode]);
    const solid = glassTokens(background, 1);
    for (const key of ["chrome", "sidebar-bg", "surface", "surface-2", "surface-hover", "surface-sunken"]) {
      const want = rgb(neutral[key === "chrome" ? "chrome-solid" : key]);
      rgb(over(solid.tokens[key], neutral.bg)).forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 1, `${mode} ${key}`));
    }
    for (const opacity of [GLASS_OPACITY_MIN, 0.35, 0.65]) {
      const g = glassTokens(background, opacity);
      assert.deepEqual(g.tokens, solid.tokens, "no layer but the window follows the slider");
      assert.equal(g.window, `rgba(${rgb(neutral.bg).join(", ")}, ${opacity})`);
    }
    assert.match(solid.float, /^#/, "menus are solid");
  }
  assert.equal(glassTokens(presetById("neutral").dark, 0).window, glassTokens(presetById("neutral").dark, GLASS_OPACITY_MIN).window, "clamped to the minimum");
});

test("glass.css stays cheap: no blur, filter, text shadow, or gradient", () => {
  const css = readFileSync(new URL("../src/renderer/theme/glass.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /filter|text-shadow|gradient/);
});

test("the glass opacity is saved with the background, clamped to the slider's steps, and marked on <html> for terminals", () => {
  assert.deepEqual(parseBackground(JSON.stringify({ preset: "neutral", custom: { dark: null, light: null }, glassOpacity: 0.42 })),
    { preset: "neutral", custom: { dark: null, light: null }, glassOpacity: 0.4 });
  assert.deepEqual(parseBackground(JSON.stringify({ preset: "neutral", custom: { dark: null, light: null }, glassOpacity: 0.8 })),
    { preset: "neutral", custom: { dark: null, light: null } }, "the default is not stored");
  assert.equal(parseBackground(JSON.stringify({ preset: "neutral", custom: { dark: null, light: null }, glassOpacity: "x" })).glassOpacity, undefined);
  const storage = new Map();
  const fake = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) };
  const root = new FakeRoot();
  let css = "";
  const store = new BackgroundStore(fake, root, (text) => { css = text; });
  store.setGlassStyle(true);
  assert.equal(root.attrs.get("data-glass-opacity"), "80");
  store.update({ glassOpacity: 0.35 });
  assert.equal(root.attrs.get("data-glass-opacity"), "35");
  assert.equal(JSON.parse(storage.get("kairos.appearance.background")).glassOpacity, 0.35);
  assert.match(css, new RegExp(`--fq-window: ${glassTokens(presetById("neutral").dark, 0.35).window.replace(/[()]/g, "\\$&")};`));
  store.setGlassStyle(false);
  assert.equal(root.attrs.has("data-glass-opacity"), false);
  assert.equal(JSON.parse(storage.get("kairos.appearance.background")).glassOpacity, 0.35, "kept for when glass comes back");
});

test("Liquid Glass's stylesheet sets the glass layers, and Opaque backgrounds makes every one solid", () => {
  const css = backgroundCss(DEFAULT_BACKGROUND, true);
  assert.match(css, /--fq-window: rgba\(/);
  assert.match(css, /--fq-glass-float: #/);
  const opaque = [...css.matchAll(/\[data-opaque="on"\][^{]*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.equal(opaque.length, 4);
  for (const body of opaque) {
    for (const v of ["chrome", "sidebar-bg", "surface", "surface-2", "surface-hover", "surface-sunken", "window", "glass-float"]) {
      assert.match(body, new RegExp(`--fq-${v}: #[0-9a-f]{6};`), `opaque ${v}`);
    }
    assert.match(body, /--fq-glass-terminal: 1;/);
  }
  assert.doesNotMatch(backgroundCss(DEFAULT_BACKGROUND, false), /--fq-window/);
});

test("the glass window controller turns the native layer on before the window goes clear, and off after it is opaque", async () => {
  const root = new FakeRoot();
  const calls = [];
  let wanted = false;
  const listeners = new Set();
  const store = { subscribe: (l) => { listeners.add(l); return () => listeners.delete(l); } };
  let fail = false;
  const stop = followGlassWindow({
    setGlass: async (on) => { calls.push([on, root.attrs.get(GLASS_WINDOW_ATTRIBUTE) ?? null]); if (fail) throw new Error("no"); },
    wanted: () => wanted, stores: [store], root,
  });
  const change = async () => { for (const l of listeners) l(); await new Promise((r) => setTimeout(r, 0)); };
  await change();
  assert.deepEqual(calls, [], "nothing to do while glass is off");
  wanted = true; await change();
  assert.deepEqual(calls, [[true, null]]);
  assert.equal(root.attrs.get(GLASS_WINDOW_ATTRIBUTE), "on");
  wanted = false; await change();
  assert.deepEqual(calls[1], [false, null], "the attribute goes before the native layer");
  assert.equal(root.attrs.has(GLASS_WINDOW_ATTRIBUTE), false);
  fail = true; wanted = true; await change();
  assert.equal(root.attrs.has(GLASS_WINDOW_ATTRIBUTE), false, "a failed effect leaves the window opaque");
  stop();
  assert.equal(listeners.size, 0);
});

/// <reference types="vite/client" />
// Entry of the phone build (mobile.html, vite.mobile.config.ts): the native
// iOS app (tauri.ios.conf.json) and the static prototype (serve-mobile.mjs).
// It renders the same App as the desktop, forced to the mobile layout, over
// the gateway bridge once this phone is paired with a Mac and over the
// read-only demo bridge until then (KAI-094 lane D, native-session.ts).
import { createRoot } from "react-dom/client";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { defaultLabel, IndexedDbDeviceStore, type DeviceStore } from "@kairos/remote-web/client";
import "../styles.js";
import { migrateLegacyMobileTheme } from "../theme/appearance-sync.js";
import { appearancePrefs } from "../theme/appearance-prefs.js";
import "../theme/appearance-boot.js"; // KAI-161: full Appearance (theme, background, highlight, accent, opaque) before first paint
import { NativeSession, type DeepLinkSource } from "./native-session.js";
import { NativeRoot } from "./NativeRoot.js";
import { trackVisualViewport } from "./viewport.js";

migrateLegacyMobileTheme();
appearancePrefs.refresh();
trackVisualViewport(window.visualViewport, document.documentElement.style);

/** A store that refuses, where the webview has no IndexedDB: the app then stays on demo data and says why. */
const noStore: DeviceStore = {
  load: () => Promise.reject(new Error("IndexedDB is unavailable")),
  save: () => Promise.reject(new Error("IndexedDB is unavailable")),
  clear: () => Promise.resolve(),
};

// Only the Tauri app has the deep-link plugin; the static prototype in a browser has none.
const deepLinks: DeepLinkSource | null = "__TAURI_INTERNALS__" in window
  ? { current: () => getCurrent(), listen: (handler) => onOpenUrl(handler) }
  : null;

const session = new NativeSession({
  store: typeof indexedDB === "undefined" ? noStore : new IndexedDbDeviceStore(indexedDB),
  fetch: (url, init) => fetch(url, init),
  socket: (url, protocols) => new WebSocket(url, protocols),
  deepLinks,
  client: { name: "kairos-ios", version: "0.0.0" },
  policyViolations: (listener) => {
    const handler = (event: SecurityPolicyViolationEvent) => { if ((event.effectiveDirective || event.violatedDirective).startsWith("connect-src")) listener(event.blockedURI); };
    document.addEventListener("securitypolicyviolation", handler);
    return () => document.removeEventListener("securitypolicyviolation", handler);
  },
});
void session.start();

const root = document.getElementById("root");
if (root) createRoot(root).render(<NativeRoot session={session} defaultLabel={defaultLabel(navigator.userAgent)} />);

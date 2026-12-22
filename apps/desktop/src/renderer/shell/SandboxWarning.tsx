// M13 section 9.2 (KAI-290): on Linux the web view's sandbox can be off. The app then says so for as
// long as it runs; there is nothing to dismiss. The Rust core measures it (src-tauri/src/sandbox.rs).
import { useEffect, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { installPlatform, type InstallPlatform } from "../walkthrough/accounts.js";

export const SANDBOX_OFF_LABEL = "Web sandbox off";
export const SANDBOX_OFF_DETAIL = "Linux is not confining this app's web view, so harmful content shown in Kairos could reach your files. Open only content you trust.";

/** True once the app reports its web view runs without a sandbox. Only Linux asks. */
export function useSandboxOff(bridge: KairosBridge, platform: InstallPlatform = installPlatform()): boolean {
  const [off, setOff] = useState(false);
  useEffect(() => {
    if (platform !== "linux") return;
    let current = true;
    // A phone's or another device's bridge has no such report, and then there is nothing to say.
    void Promise.resolve().then(() => bridge.security.report()).then((report) => { if (current) setOff(report["sandboxDisabled"] === true); }).catch(() => {});
    return () => { current = false; };
  }, [bridge, platform]);
  return off;
}

/** `full` adds the explanation, for places with room; the status bar has it as a tooltip. */
export function SandboxWarning(props: { bridge: KairosBridge; full?: boolean; platform?: InstallPlatform }) {
  if (!useSandboxOff(props.bridge, props.platform)) return null;
  return props.full === true
    ? <div className="banner" role="status"><strong>{SANDBOX_OFF_LABEL}.</strong> {SANDBOX_OFF_DETAIL}</div>
    : <span className="status-sandbox" role="status" title={SANDBOX_OFF_DETAIL}>{SANDBOX_OFF_LABEL}</span>;
}

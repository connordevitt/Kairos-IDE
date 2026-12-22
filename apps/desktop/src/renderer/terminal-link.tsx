// A link clicked in a terminal: the prompt shows its real address, and Open hands it to the system
// browser. xterm's own handler cannot: window.confirm is a no-op in WKWebView, and the shell denies
// every window.open (lib.rs `guarded`). Agent output is untrusted, so only plain web addresses open.
import { useState } from "react";
import type { KairosBridge } from "./bridge.js";

/** The address the browser would load, or null for one Kairos does not open: not http(s), or with a user name that can pose as the host. */
export function webAddress(text: string): string | null {
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.username === "" && url.password === "" ? url.href : null;
}

/** Null when it opened, else the sentence to show. In a plain browser (no shell) it is a new tab. */
export async function openWebAddress(shell: KairosBridge["shell"], url: string): Promise<string | null> {
  try {
    if (shell === undefined) window.open(url, "_blank", "noopener,noreferrer");
    else await shell.openExternal(url);
    return null;
  } catch (error) {
    return `The link did not open: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Mount it with a new `key` for each click. */
export function TerminalLinkPrompt(props: { text: string; shell: KairosBridge["shell"]; onClose: () => void }) {
  const url = webAddress(props.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = async (address: string) => {
    setBusy(true);
    setError(null);
    const failed = await openWebAddress(props.shell, address);
    if (failed === null) return props.onClose();
    setBusy(false);
    setError(failed);
  };
  return (
    <div className="chat-file-notice terminal-link" role="alertdialog" aria-label="Open link in your browser"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); props.onClose(); } }}>
      <div className="chat-file-notice-text">
        <strong>{url === null ? "Kairos does not open this address:" : "Open in your browser?"}</strong> <span className="mono">{url ?? props.text}</span>
        {error !== null ? <div className="chat-file-notice-error" role="alert">{error}</div> : null}
      </div>
      <div className="chat-file-notice-actions">
        {url !== null ? <button type="button" className="primary" autoFocus disabled={busy} onClick={() => void open(url)}>Open</button> : null}
        <button type="button" autoFocus={url === null} onClick={props.onClose}>{url === null ? "Close" : "Cancel"}</button>
      </div>
    </div>
  );
}

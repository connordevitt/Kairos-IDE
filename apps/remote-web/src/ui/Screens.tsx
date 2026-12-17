// The small screens: device settings with Forget (strategy 4.3), the revoked
// state (item 5), and the iOS install hint (item 6).
import { useState } from "react";
import { ACCESS_LABEL } from "../access.js";
import type { Whoami } from "../control.js";
import { capital, remoteHost } from "@kairos/domain/host";

export function SettingsScreen(props: { whoami: Whoami | null; label: string; pairedAt: string; origin: string; onBack: () => void; onForget: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const scope = props.whoami === null ? "unknown until connected" : props.whoami.project_scope === "all" ? "All projects" : `${props.whoami.project_scope.length} project${props.whoami.project_scope.length === 1 ? "" : "s"}`;
  return (
    <main className="screen settings">
      <header className="bar">
        <button className="back" onClick={props.onBack} aria-label="Back to tasks">‹ Tasks</button>
        <div className="bar-title"><span className="title">This device</span></div>
      </header>
      <dl className="facts">
        <dt>Name</dt><dd>{props.whoami?.label ?? props.label}</dd>
        <dt>Access</dt><dd>{props.whoami === null ? "unknown until connected" : ACCESS_LABEL[props.whoami.access]}</dd>
        <dt>Projects</dt><dd>{scope}</dd>
        <dt>Paired</dt><dd>{new Date(props.pairedAt).toLocaleString()}</dd>
        <dt>{capital(remoteHost())}</dt><dd className="mono">{new URL(props.origin).host}</dd>
      </dl>
      <p className="fine dim">Change this device's access or projects in Kairos on your {remoteHost()}: Settings, Remote access.</p>
      <section className="danger">
        <h2>Forget this device</h2>
        <p className="dim">Deletes this phone's key. Your {remoteHost()} keeps the device listed until you revoke it there.</p>
        {confirming ? (
          <div className="actions">
            <button className="danger-button" onClick={() => void props.onForget()}>Forget</button>
            <button onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        ) : <button className="danger-button" onClick={() => setConfirming(true)}>Forget this device…</button>}
      </section>
    </main>
  );
}

export function RevokedScreen(props: { onPairAgain: () => void }) {
  return (
    <main className="screen revoked">
      <img className="logo" src="./icons/icon.svg" alt="" width={56} height={56} />
      <h1>Access removed</h1>
      <p>This device's access was removed. Pair again from your {remoteHost()}.</p>
      <p className="fine dim">Its key and device ID were deleted from this browser.</p>
      <button className="primary" onClick={props.onPairAgain}>Enter a new code</button>
    </main>
  );
}

/** iOS Safari outside a Home Screen app: Safari evicts site data unused for 7 days unless installed (strategy 9). */
export function shouldShowInstallHint(userAgent: string, standalone: boolean, dismissed: boolean): boolean {
  if (standalone || dismissed) return false;
  const ios = /iPhone|iPad|iPod/.test(userAgent);
  const safari = /Safari\//.test(userAgent) && !/CriOS|FxiOS|EdgiOS/.test(userAgent);
  return ios && safari;
}

export function InstallHint(props: { onDismiss: () => void }) {
  return (
    <div className="install-hint" role="note">
      <span>Add to Home Screen to keep Kairos one tap away. Tap Share, then Add to Home Screen.</span>
      <button className="link" onClick={props.onDismiss} aria-label="Dismiss install hint">Not now</button>
    </div>
  );
}

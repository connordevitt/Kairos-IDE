// Pair screen (strategy 4.3 item 1). The code arrives prefilled from the QR
// link's fragment, which main.tsx already scrubbed from the address bar.
// With a code, it also offers the same pairing in the native Kairos app
// (KAI-094 lane D): the `kairos://pair` link opens the app's pair screen.
import { useState } from "react";
import { LABEL_MAX, normalizeCode, pairErrorText, type PairResult } from "../pairing.js";
import { remoteHost } from "@kairos/domain/host";

export function PairScreen(props: {
  initialCode: string | null;
  defaultLabel: string;
  alreadyPaired: boolean;
  pair: (code: string, label: string) => Promise<PairResult>;
  onPaired: (result: PairResult) => void;
  /** `kairos://pair?gateway=…#c=…` for the code from the link; null hides the button. */
  appLink?: string | null;
}) {
  const [code, setCode] = useState(props.initialCode ?? "");
  const [label, setLabel] = useState(props.defaultLabel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = normalizeCode(code) !== null;

  const submit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true); setError(null);
    try {
      props.onPaired(await props.pair(code, label));
    } catch (failure) {
      setError(pairErrorText(failure));
      setBusy(false);
    }
  };

  return (
    <main className="screen pair">
      <img className="logo" src="./icons/icon.svg" alt="" width={56} height={56} />
      <h1>Pair this device</h1>
      <p className="dim">Connect this phone to Kairos on your {remoteHost()}. Use the code shown on your {remoteHost()}.</p>
      {props.alreadyPaired ? <p className="note">This device is already paired. Pairing again replaces its key.</p> : null}
      <form onSubmit={(e) => void submit(e)}>
        <label>
          <span>Code</span>
          <input className="code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCD-EFGH"
            autoCapitalize="characters" autoComplete="one-time-code" autoCorrect="off" spellCheck={false} inputMode="text" maxLength={11} />
        </label>
        <label>
          <span>Device name</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={LABEL_MAX} autoComplete="off" />
        </label>
        {error !== null ? <p className="error" role="alert">{error}</p> : null}
        <button className="primary" type="submit" disabled={!valid || busy}>{busy ? "Pairing…" : "Pair this device"}</button>
      </form>
      {props.appLink != null ? <a className="app-link" href={props.appLink}>Open in the Kairos app</a> : null}
      <p className="fine dim">Your phone must be signed in to the same Tailscale account as your {remoteHost()}. The key this creates never leaves this browser.</p>
    </main>
  );
}

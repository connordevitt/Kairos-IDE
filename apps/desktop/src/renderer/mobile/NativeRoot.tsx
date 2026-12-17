// The native app's root (KAI-094 lane D): the KAI-097 mobile shell over live
// data once paired, demo data until then, and the "Pair with your Mac"
// screen when a kairos://pair link opens the app. State lives in
// NativeSession (native-session.ts); this only renders it.
import { useEffect, useState, useSyncExternalStore } from "react";
import { bannerText, LABEL_MAX, normalizeCode, pairErrorText, type LinkState } from "@kairos/remote-web/client";
import { App } from "../App.js";
import { demoBridge } from "./demo-bridge.js";
import type { LiveSession, NativeSession, PairRequest } from "./native-session.js";
import { ConnectionSection, type ConnectionInfo } from "./SettingsScreen.js";
import { remoteHost } from "@kairos/domain/host";

export function NativeRoot(props: { session: NativeSession; defaultLabel: string }) {
  const { session } = props;
  const view = useSyncExternalStore((notify) => session.subscribe(notify), () => session.current, () => session.current);
  switch (view.view) {
    case "loading":
      return <main className="m-native"><p className="m-native-dim">Opening Kairos…</p></main>;
    case "pair":
      // Keyed by the link, so a second link while the screen is open starts it afresh.
      return <PairWithMac key={JSON.stringify(view.request)} request={view.request} pairedWith={view.pairedWith} defaultLabel={props.defaultLabel}
        pair={(code, label) => session.pair(code, label)} onCancel={() => session.cancelPair()} />;
    case "revoked":
      return <RevokedNotice onOk={() => session.acknowledgeRevoked()} />;
    case "live":
      return <Live key={view.session.device.device_id} live={view.session} session={session} />;
    case "demo":
      return (
        <>
          {view.notice !== null ? <div className="m-native-notice" role="alert">{view.notice}</div> : null}
          <App key="demo" bridge={demoBridge()} layout="mobile"
            mobileConnection={{ paired: null, link: null, notice: view.notice, check: (gateway, onUpdate) => session.checkConnection(gateway, onUpdate) }} />
        </>
      );
  }
}

/** Pair with your Mac: code and Mac name from the link, a device name, and Pair. */
export function PairWithMac(props: {
  request: PairRequest;
  pairedWith: string | null;
  defaultLabel: string;
  pair: (code: string, label: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [code, setCode] = useState(props.request.code ?? "");
  const [label, setLabel] = useState(props.defaultLabel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = normalizeCode(code) !== null;
  const submit = async (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true); setError(null);
    try {
      await props.pair(code, label);
    } catch (failure) {
      setError(pairErrorText(failure));
      setBusy(false);
    }
  };
  return (
    <main className="m-native m-pair">
      <h1>Pair with your {remoteHost()}</h1>
      <p className="m-native-mac">{props.request.mac}</p>
      <p className="m-native-dim">Kairos on this {remoteHost()} shares its tasks and agents with this phone over Tailscale.</p>
      {props.pairedWith !== null ? <p className="m-native-note">This phone is paired with {props.pairedWith}. Pairing replaces it.</p> : null}
      <form onSubmit={(e) => void submit(e)}>
        <label>
          <span>Code</span>
          <input className="m-pair-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCD-EFGH"
            autoCapitalize="characters" autoComplete="one-time-code" autoCorrect="off" spellCheck={false} maxLength={11} />
        </label>
        <label>
          <span>This phone's name</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={LABEL_MAX} autoComplete="off" />
        </label>
        {error !== null ? <p className="m-native-error" role="alert">{error}</p> : null}
        <button className="primary" type="submit" disabled={!valid || busy}>{busy ? "Pairing…" : "Pair"}</button>
        <button type="button" onClick={props.onCancel} disabled={busy}>Not now</button>
      </form>
      <p className="m-native-fine">{new URL(props.request.gateway).host}. Your phone must be signed in to the same Tailscale account as your {remoteHost()}. The key this creates stays on this phone.</p>
    </main>
  );
}

export function RevokedNotice(props: { onOk: () => void }) {
  return (
    <main className="m-native">
      <h1>Access removed</h1>
      <p className="m-native-dim">This device's access was removed. Pair again from your {remoteHost()}.</p>
      <button className="primary" onClick={props.onOk}>OK</button>
    </main>
  );
}

function useLink(live: LiveSession): LinkState {
  return useSyncExternalStore((notify) => live.control.onState(notify), () => live.control.state, () => live.control.state);
}

/**
 * The shell over the gateway bridge. It mounts once the first connection is
 * up, because the shell reads the bridge's status once at start; after that
 * the bridge reconnects underneath it and the banner shows the gap.
 */
function Live(props: { live: LiveSession; session: NativeSession }) {
  const link = useLink(props.live);
  const { live, session } = props;
  const connection: ConnectionInfo = {
    paired: { mac: live.mac, gateway: live.gateway, label: live.device.label, deviceId: live.device.device_id, pairedAt: live.device.paired_at },
    link,
    notice: null,
    check: (gateway, onUpdate) => session.checkConnection(gateway, onUpdate),
    retryNow: () => live.control.retryNow(),
    forget: () => session.forget(),
  };
  const mounted = link.state === "online" || props.live.wasOnline();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (link.state !== "reconnecting") return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [link]);
  // Coming back to the foreground skips the backoff wait, as the PWA does,
  // and checks that a connection the app still holds answers: iOS cuts the
  // sockets of a backgrounded app without always telling the page.
  useEffect(() => {
    const wake = () => { if (document.visibilityState === "visible") void props.live.control.probe(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => { document.removeEventListener("visibilitychange", wake); window.removeEventListener("online", wake); };
  }, [props.live]);
  const banner = bannerText(link, now);
  const bannerRow = banner === null ? null : (
    <div className={`m-native-banner ${banner.tone}`} role="status" aria-live="polite">
      <span>{banner.text}{banner.retryIn !== null && banner.retryIn > 0 ? ` Retrying in ${banner.retryIn} s.` : ""}</span>
      {banner.retryIn !== null ? <button onClick={() => props.live.control.retryNow()}>Retry</button> : null}
    </div>
  );
  if (!mounted) {
    return (
      <main className="m-native">
        <h1>{props.live.mac}</h1>
        <p className="m-native-dim">{banner?.text ?? `Connecting to your ${remoteHost()}…`}</p>
        {banner?.retryIn != null ? <button onClick={() => props.live.control.retryNow()}>Retry now</button> : null}
        <ConnectionSection connection={connection} />
      </main>
    );
  }
  return (
    <>
      {bannerRow}
      <App bridge={props.live.bridge} layout="mobile" mobileConnection={connection} />
    </>
  );
}

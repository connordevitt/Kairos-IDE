// The connection banner (strategy 4.3 item 4). Nothing shows while online.
import { useEffect, useState } from "react";
import type { LinkState } from "../control.js";
import { remoteHost } from "@kairos/domain/host";

export function bannerText(link: LinkState, now: number): { tone: "warn" | "bad"; text: string; retryIn: number | null } | null {
  if (link.state === "online" || link.state === "stopped" || link.state === "revoked") return null;
  if (link.state === "connecting") return { tone: "warn", text: `Connecting to your ${remoteHost()}…`, retryIn: null };
  const retryIn = Math.max(0, Math.ceil((link.retry_at - now) / 1000));
  if (link.unreachable) return { tone: "bad", text: `Your ${remoteHost()} is unreachable. It may be asleep or off Tailscale.`, retryIn };
  return { tone: "warn", text: "Reconnecting…", retryIn };
}

export function ConnectionBanner(props: { link: LinkState; onRetry: () => void; now?: number }) {
  const [now, setNow] = useState(() => props.now ?? Date.now());
  useEffect(() => {
    if (props.link.state !== "reconnecting") return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [props.link]);
  const banner = bannerText(props.link, props.now ?? now);
  if (banner === null) return null;
  return (
    <div className={`banner ${banner.tone}`} role="status" aria-live="polite">
      <span>{banner.text}</span>
      {banner.retryIn !== null ? (
        <>
          <span className="retry-in">{banner.retryIn > 0 ? ` Retrying in ${banner.retryIn} s.` : " Retrying…"}</span>
          <button className="link" onClick={props.onRetry}>Retry now</button>
        </>
      ) : null}
    </div>
  );
}

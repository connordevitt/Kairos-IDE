// Small parts every mobile screen shares. Styles live in mobile.css, which
// the entry modules import (CSS stays out of modules the tests load).
import type { ReactNode } from "react";
import { MOBILE_PARITY, type MobileTab } from "./parity.js";

/** Marks a screen (or, on Review, its file browser) whose desktop viewer is unbuilt, so demo data never passes for real data. */
export function DraftBanner(props: { tab: MobileTab }) {
  const row = MOBILE_PARITY.find((r) => r.tab === props.tab && r.status === "draft");
  if (row === undefined) return null;
  return <div className="m-draft" role="note">Draft · {row.module.startsWith("M") ? `${row.module} ` : ""}{row.viewer}: the desktop viewer is not built yet, so this screen shows demo data.</div>;
}

export function Segmented<T extends string>(props: { value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void; label: string }) {
  return (
    <div className="m-segmented" role="tablist" aria-label={props.label}>
      {props.options.map((o) => (
        <button key={o.value} role="tab" aria-selected={o.value === props.value} className={o.value === props.value ? "on" : ""} onClick={() => props.onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

export function Empty(props: { children: ReactNode }) {
  return <div className="m-empty">{props.children}</div>;
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

const ICON_PATHS: Record<MobileTab, string> = {
  tasks: "M4 6h16M4 12h16M4 18h10",
  agent: "M4 5h16v14H4zM7 9l3 3-3 3M12 15h5",
  review: "M6 3h9l4 4v14H6zM9 10h6M12 7v6M9 17h6",
  plans: "M6 3h9l4 4v14H6zM9 11h7M9 15h7",
  prototype: "M3 5h18v12H3zM8 21h8M12 17v4",
};

export function TabIcon(props: { tab: MobileTab }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICON_PATHS[props.tab]} />
    </svg>
  );
}

/** KAI-128: the Tasks tab's Schedule button (Focus Queue's calendar.day.timeline.left). */
export function ScheduleIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="16" rx="3" />
      <path d="M8 2.5v4M16 2.5v4M3 9.5h18M7 13.5h7M7 17h4.5" />
    </svg>
  );
}

/** The Settings gear at the top right of the Tasks tab (KAI-111, KAI-158). */
export function GearIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </svg>
  );
}

// Small inline SVG icons drawn for the queue rail (no icon packages, no SF
// Symbols). Each uses currentColor so tokens set its color.
import type { ReactNode } from "react";

function Svg(props: { size?: number; children: ReactNode; label?: string; className?: string }) {
  const size = props.size ?? 14;
  return (
    <svg className={`fq-icon${props.className ? ` ${props.className}` : ""}`} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden={props.label === undefined} {...(props.label !== undefined ? { role: "img", "aria-label": props.label } : {})}>
      {props.children}
    </svg>
  );
}

export const IconChevronDown = (p: { size?: number }) => <Svg size={p.size ?? 12}><path d="M4 6l4 4 4-4" /></Svg>;
export const IconChevronRight = (p: { size?: number }) => <Svg size={p.size ?? 12}><path d="M6 4l4 4-4 4" /></Svg>;
export const IconPlus = (p: { size?: number }) => <Svg size={p.size ?? 14}><path d="M8 3v10M3 8h10" /></Svg>;
export const IconSearch = () => <Svg size={13}><circle cx="7" cy="7" r="4.25" /><path d="M10.2 10.2L13.5 13.5" /></Svg>;
export const IconSort = () => <Svg size={14}><path d="M5 3v10M2.5 10.5L5 13l2.5-2.5M11 13V3M8.5 5.5L11 3l2.5 2.5" /></Svg>;
export const IconEllipsis = () => (
  <svg className="fq-icon" width={16} height={16} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="12.5" cy="8" r="1.4" /></svg>
);
export const IconGear = () => <Svg size={14}><circle cx="8" cy="8" r="2.2" /><path d="M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2" /></Svg>;
export const IconRefresh = () => <Svg size={14}><path d="M13 8a5 5 0 1 1-1.5-3.55" /><path d="M13 2.5v3h-3" /></Svg>;
export const IconFolderPlus = () => <Svg size={14}><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.4 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" /><path d="M8 7v4M6 9h4" /></Svg>;
export const IconCollapse = () => <Svg size={14}><path d="M3 3v10M13 8H6M9 5L6 8l3 3" /></Svg>;
export const IconExpand = () => <Svg size={14}><path d="M13 3v10M3 8h7M7 5l3 3-3 3" /></Svg>;
export const IconDocument = () => <Svg size={14}><path d="M4 2h5l3 3v9H4z" /><path d="M9 2v3h3M6 8h4M6 10.5h4" /></Svg>;
export const IconFolder = () => <Svg size={14}><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.4 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" /></Svg>;
export const IconAgentPlus = () => <Svg size={14}><circle cx="6" cy="5.5" r="2.5" /><path d="M1.5 13.5c.6-2.4 2.3-3.5 4.5-3.5s3.9 1.1 4.5 3.5M12.5 5v4M10.5 7h4" /></Svg>;
/** KAI-236: a task's orchestrator: one agent above the ones it directs. */
export const IconOrchestrator = (p: { size?: number; label?: string }) => <Svg size={p.size ?? 14} {...(p.label === undefined ? {} : { label: p.label })}><circle cx="8" cy="3.75" r="2.25" fill="currentColor" /><path d="M8 6v2.5M3.25 11V8.5h9.5V11" /><circle cx="3.25" cy="12.5" r="1.5" /><circle cx="12.75" cy="12.5" r="1.5" /></Svg>;
export const IconPin = () => <Svg size={12}><path d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6z" /><path d="M8 8.5V14" /></Svg>;

/** The completion circle: open, or checked (filled) for a closed task. */
export function CompletionCircle(props: { checked: boolean; cancelled?: boolean }) {
  return (
    <svg className="fq-icon" width={20} height={20} viewBox="0 0 20 20" aria-hidden="true">
      {props.checked ? (
        <>
          <circle cx="10" cy="10" r="9" fill="currentColor" />
          {props.cancelled ? <path d="M7 7l6 6M13 7l-6 6" stroke="var(--fq-bg)" strokeWidth={2} strokeLinecap="round" /> : <path d="M6 10.2l2.7 2.7L14 7.6" fill="none" stroke="var(--fq-bg)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />}
        </>
      ) : (
        <circle cx="10" cy="10" r="8.5" fill="none" stroke="currentColor" strokeWidth={1.6} />
      )}
    </svg>
  );
}

/** Provider glyphs: drawn marks, not vendor logos. */
export function ProviderGlyph(props: { provider: string }) {
  const p = props.provider;
  if (p === "codex") return <Svg size={14} label="Codex"><path d="M3 4.5l3 3.5-3 3.5M8 12h5" /></Svg>;
  if (p === "copilot") return <Svg size={14} label="Copilot"><rect x="2" y="4" width="12" height="9" rx="4" /><path d="M5 7v2M11 7v2M6 11h4M8 2v2" /></Svg>;
  if (p === "gemini") return <Svg size={14} label="Gemini"><path d="M8 1.5C8 5.5 5.5 8 1.5 8 5.5 8 8 10.5 8 14.5 8 10.5 10.5 8 14.5 8 10.5 8 8 5.5 8 1.5Z" /></Svg>;
  if (p === "antigravity") return <Svg size={14} label="Antigravity"><path d="M2 13C5 13 5.5 3 8 3s3 10 6 10M5.5 9.5h5" /></Svg>;
  if (p === "openrouter") return <Svg size={14} label="OpenRouter"><path d="M2 8h3c3 0 3-4 6-4h2M5 8c3 0 3 4 6 4h2M11.5 2.5L13.5 4l-2 1.5M11.5 10.5l2 1.5-2 1.5" /></Svg>;
  if (p === "grok") return <Svg size={14} label="Grok"><path d="M3 13L13 3M12.5 8a4.5 4.5 0 0 1-6.6 4M3.5 8a4.5 4.5 0 0 1 6.6-4" /></Svg>;
  if (p === "opencode") return <Svg size={14} label="OpenCode"><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M5 7l2 1.5L5 10M8.5 10.5h2.5" /></Svg>;
  if (p === "cursor") return <Svg size={14} label="Cursor"><path d="M3 2l10 7-5 1-2 5z" /></Svg>;
  if (p === "claude") return <Svg size={14} label="Claude"><path d="M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4" /></Svg>;
  return <Svg size={14} label={p === "generic" ? "Command" : p}><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M5 7l2 1.5L5 10M8.5 10.5h2.5" /></Svg>;
}

/** Toolbar toggles: a window with its left (queue) or right (inspector) pane filled. */
export const IconPaneLeft = () => <Svg size={16}><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" /><path d="M6 2.75v10.5" /><path d="M3.4 5.5h1.2M3.4 7.5h1.2M3.4 9.5h1.2" /></Svg>;
export const IconPaneRight = () => <Svg size={16}><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" /><path d="M10 2.75v10.5" /><path d="M11.4 5.5h1.2M11.4 7.5h1.2M11.4 9.5h1.2" /></Svg>;
// KAI-129: the capacity panel's SF Symbols (CapacityView.swift), redrawn: arrow.up.right,
// arrow.right, arrow.down.right, bolt.fill, person.fill, and arrow.triangle.swap.
export const IconTrendRising = () => <Svg size={10}><path d="M4 12L12 4M6 4h6v6" /></Svg>;
export const IconTrendSteady = () => <Svg size={10}><path d="M2.5 8h11M9.5 4l4 4-4 4" /></Svg>;
export const IconTrendEasing = () => <Svg size={10}><path d="M4 4l8 8M12 6v6H6" /></Svg>;
export const IconBolt = () => <Svg size={10}><path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z" fill="currentColor" /></Svg>;
export const IconPerson = () => <Svg size={10}><circle cx="8" cy="5" r="2.75" fill="currentColor" /><path d="M2.75 14.25a5.25 5.25 0 0 1 10.5 0z" fill="currentColor" /></Svg>;
export const IconSwap = () => <Svg size={10}><path d="M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13" /></Svg>;
// KAI-130 QChat port: Focus Queue's chat glyphs (bubble.left.and.bubble.right, terminal, person, doc.on.doc).
export const IconChat = (p: { size?: number }) => <Svg size={p.size ?? 14}><path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h6A1.5 1.5 0 0 1 11 3.5v3.5A1.5 1.5 0 0 1 9.5 8.5H6L3.5 10.5V8.5A1.5 1.5 0 0 1 2 7z" /><path d="M11 5.5h1.5A1.5 1.5 0 0 1 14 7v3.5a1.5 1.5 0 0 1-1.5 1.5V14L10 12H8a1.5 1.5 0 0 1-1.5-1.5" /></Svg>;
export const IconTerminal = (p: { size?: number }) => <Svg size={p.size ?? 11}><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" /><path d="M4.5 6l2 2-2 2M8.5 10.5h3" /></Svg>;
export const IconPersonCircle = (p: { size?: number }) => <Svg size={p.size ?? 11}><circle cx="8" cy="8" r="6.25" /><circle cx="8" cy="6.5" r="2" /><path d="M4.2 12.4c.8-1.4 2.1-2.1 3.8-2.1s3 .7 3.8 2.1" /></Svg>;
export const IconCopy = (p: { size?: number }) => <Svg size={p.size ?? 11}><rect x="5.25" y="5.25" width="8" height="8.5" rx="1.5" /><path d="M10.75 5.25V3.75a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v6a1.5 1.5 0 0 0 1.5 1.5h1.5" /></Svg>;
export const IconCheck = (p: { size?: number }) => <Svg size={p.size ?? 11}><path d="M3 8.5l3.2 3L13 4.5" /></Svg>;
export const IconClose = (p: { size?: number }) => <Svg size={p.size ?? 12}><path d="M4 4l8 8M12 4l-8 8" /></Svg>;
export const IconArrowLeft = (p: { size?: number }) => <Svg size={p.size ?? 13}><path d="M13 8H3.5M7.5 4l-4 4 4 4" /></Svg>;
export const IconArrowUp = (p: { size?: number }) => <Svg size={p.size ?? 13}><path d="M8 13V3.5M4 7.5l4-4 4 4" /></Svg>;
export const IconStopSquare = (p: { size?: number }) => <Svg size={p.size ?? 11}><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" /></Svg>;
/** KAI-220: an agent's Pause and Play. */
export const IconPause = (p: { size?: number }) => <Svg size={p.size ?? 12}><path d="M4 3h2.75v10H4zM9.25 3H12v10H9.25z" fill="currentColor" stroke="none" /></Svg>;
export const IconPlay = (p: { size?: number }) => <Svg size={p.size ?? 12}><path d="M5 3.25v9.5L12.5 8z" fill="currentColor" /></Svg>;
/** KAI-233: the glyph of an agent's Pause, Play or Restart. */
export const RunIcon = (p: { action: "pause" | "play" | "restart" }) => p.action === "pause" ? <IconPause /> : p.action === "restart" ? <IconRefresh /> : <IconPlay />;
export const IconSidePanel = (p: { size?: number }) => <Svg size={p.size ?? 14}><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" /><path d="M9.5 2.75v10.5" /><path d="M4 8h3.2M5.8 6.2L7.6 8l-1.8 1.8" /></Svg>;

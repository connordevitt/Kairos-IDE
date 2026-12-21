// KAI-299: Settings › Appearance › Agent view. How agent panes show their session: the terminal as
// it is, or the Chat view (terminal-chat.ts) in a reading font. Per device in localStorage, in the
// view-prefs.ts pattern: a lost or malformed value reads as the defaults, storage errors never throw.
// Another window's change arrives through the storage event.
import { useSyncExternalStore } from "react";

export type AgentView = "terminal" | "chat";
export type ChatFont = "system" | "arial" | "serif";
export type ChatPrefs = { view: AgentView; font: ChatFont; size: number; leading: number };

export const CHAT_PREFS_KEY = "kairos.agent-view.prefs";
export const CHAT_SIZE_MIN = 12;
export const CHAT_SIZE_MAX = 22;
export const CHAT_SIZES: readonly number[] = [13, 14, 15, 16, 18];
export const CHAT_LEADINGS: readonly number[] = [1.3, 1.5, 1.75];

/** Terminal stays the default: Chat is a choice (the maintainer, 2026-12-17). 1.5 line spacing as asked. */
export const DEFAULT_CHAT_PREFS: ChatPrefs = { view: "terminal", font: "system", size: 15, leading: 1.5 };

/** The font stacks. System is the platform's UI font, the one the Claude and Codex apps read in. */
export const CHAT_FONTS: Readonly<Record<ChatFont, { label: string; stack: string; title: string }>> = {
  system: { label: "System", stack: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Helvetica Neue", Arial, sans-serif', title: "The system's interface font (San Francisco on a Mac)" },
  arial: { label: "Arial", stack: "Arial, Helvetica, sans-serif", title: "Arial" },
  serif: { label: "Serif", stack: '"Iowan Old Style", Charter, Georgia, "Times New Roman", serif', title: "A book serif for long replies" },
};

export function parseChatPrefs(raw: string | null | undefined): ChatPrefs {
  if (typeof raw !== "string" || raw === "") return DEFAULT_CHAT_PREFS;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return DEFAULT_CHAT_PREFS; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return DEFAULT_CHAT_PREFS;
  const r = value as Record<string, unknown>;
  const size = typeof r["size"] === "number" && Number.isFinite(r["size"]) ? Math.round(Math.min(CHAT_SIZE_MAX, Math.max(CHAT_SIZE_MIN, r["size"]))) : DEFAULT_CHAT_PREFS.size;
  const leading = typeof r["leading"] === "number" && Number.isFinite(r["leading"]) ? Math.min(2, Math.max(1.1, r["leading"])) : DEFAULT_CHAT_PREFS.leading;
  const font = r["font"] === "arial" || r["font"] === "serif" ? r["font"] : "system";
  return { view: r["view"] === "chat" ? "chat" : "terminal", font, size, leading };
}

/** The CSS variables chat.css reads. */
export function chatStyle(prefs: ChatPrefs): Record<string, string> {
  return { "--chat-font": CHAT_FONTS[prefs.font].stack, "--chat-size": `${prefs.size}px`, "--chat-leading": String(prefs.leading) };
}

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export class ChatPrefsStore {
  #current: ChatPrefs;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  constructor(storage: Storage | null) {
    this.#storage = storage;
    this.#current = parseChatPrefs(this.#read());
  }
  #read(): string | null {
    try { return this.#storage?.getItem(CHAT_PREFS_KEY) ?? null; } catch { return null; }
  }
  get current(): ChatPrefs { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #set(next: ChatPrefs): void {
    const cur = this.#current;
    if (next.view === cur.view && next.font === cur.font && next.size === cur.size && next.leading === cur.leading) return;
    this.#current = next;
    for (const listener of this.#listeners) listener();
  }
  update(patch: Partial<ChatPrefs>): void {
    const next = parseChatPrefs(JSON.stringify({ ...this.#current, ...patch }));
    try {
      const same = (Object.keys(next) as (keyof ChatPrefs)[]).every((k) => next[k] === DEFAULT_CHAT_PREFS[k]);
      if (same) this.#storage?.removeItem(CHAT_PREFS_KEY);
      else this.#storage?.setItem(CHAT_PREFS_KEY, JSON.stringify(next));
    } catch { /* Kept for this run only. */ }
    this.#set(next);
  }
  /** Re-reads storage: another window may have changed it. */
  refresh(): void {
    this.#set(parseChatPrefs(this.#read()));
  }
}

function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

export const chatPrefs = new ChatPrefsStore(browserStorage());
try {
  if (typeof window !== "undefined") window.addEventListener("storage", (e) => { if (e.key === CHAT_PREFS_KEY || e.key === null) chatPrefs.refresh(); });
} catch { /* No window: tests. */ }

const subscribe = (listener: () => void) => chatPrefs.subscribe(listener);
const current = () => chatPrefs.current;

export function useChatPrefs(): ChatPrefs {
  return useSyncExternalStore(subscribe, current, current);
}

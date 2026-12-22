// KAI-299: an agent's terminal with the Chat view over it. The terminal stays mounted and keeps its
// size under the chat (hidden, its WebGL renderer released), so switching views never resizes the
// agent's PTY, never reconnects, and never loses a line. In Terminal mode this is TerminalView alone.
// Used by the agent pane (AgentPane.tsx), the Supervise tiles (supervise/SupervisePanel.tsx), and
// (KAI-158) the phone's agent screen and Sessions grid (mobile/AgentScreen.tsx, mobile/SessionGrid.tsx).
import { useCallback, useMemo, useRef, useState, type ComponentProps } from "react";
import { isApprovalProvider, parseApprovalDialog, parseChoiceDialog } from "@kairos/domain/approval-dialog";
import { TerminalView, type EarlierState, type TerminalViewHandle } from "../TerminalView.js";
import { chatTranscript, dialogRow, type ChatSnapshot } from "../terminal-chat.js";
import { ChatView } from "./ChatView.js";
import { chatStyle, useChatPrefs, type AgentView } from "./chat-prefs.js";
import type { ChatFileLink } from "./file-links.js";
import type { ReactNode } from "react";

/** Providers whose screens the chat reads (terminal-chat.ts); a plain command stays a terminal. */
export const CHAT_PROVIDERS: ReadonlySet<string> = new Set(["claude", "codex", "kimi", "copilot", "gemini", "antigravity", "openrouter", "grok", "opencode"]);
export const chatSupported = (provider: string): boolean => CHAT_PROVIDERS.has(provider);

const AGENT_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude", codex: "Codex", kimi: "Kimi", copilot: "Copilot", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode", cursor: "Cursor",
};
export const agentName = (provider: string): string => AGENT_NAMES[provider] ?? "Agent";

/** Esc: Claude Code, Codex, Kimi, Copilot, Gemini and Antigravity all stop a running turn with it. */
const INTERRUPT = "\u001b";

/** Sends the composer's text; null once it is on its way, else why not. */
export function sendChat(handle: Pick<TerminalViewHandle, "sendMessage"> | null, text: string, provider: string): string | null {
  return handle === null ? "The terminal is not connected yet." : handle.sendMessage(text, provider);
}

type TerminalProps = ComponentProps<typeof TerminalView>;

/** The Chat | Terminal switch of one agent's view. */
export function AgentViewSwitch(props: { view: AgentView; onChange: (view: AgentView) => void }) {
  return (
    <span className="agent-view-switch" role="group" aria-label="Agent view">
      {(["chat", "terminal"] as const).map((v) => (
        <button key={v} type="button" aria-pressed={props.view === v}
          title={v === "chat" ? "Only what you and the agent say, in a reading font" : "The agent's terminal, commands and all"}
          onClick={() => props.onChange(v)}>{v === "chat" ? "Chat" : "Terminal"}</button>
      ))}
    </span>
  );
}

export function AgentTerminal(props: TerminalProps & {
  provider: string;
  /** This pane's view; the Settings default when absent. */
  view?: AgentView;
  /** The agent works now, by its status (the chat also reads the CLI's own spinner). */
  busy?: boolean;
  /** The session ended: the chat stays readable and the composer is off. */
  ended?: boolean;
  compact?: boolean;
  /** False: the chat is read only (ChatView composer). */
  composer?: boolean;
  /** The empty composer's hint. */
  placeholder?: string | undefined;
  /** KAI-338: clickable file links in the Chat view. */
  onOpenFileLink?: ((link: ChatFileLink) => void) | undefined;
  fileLinkNotice?: ReactNode;
  /** Switches the host pane to Terminal view when Chat cannot format output. */
  onShowTerminal?: (() => void) | undefined;
}) {
  const { provider, view, busy, ended, compact, composer, placeholder, handleRef, onOpenFileLink, fileLinkNotice, onShowTerminal, ...terminal } = props;
  const prefs = useChatPrefs();
  const chat = chatSupported(provider) && (view ?? prefs.view) === "chat";
  const [snapshot, setSnapshot] = useState<ChatSnapshot | null>(null);
  const [draft, setDraft] = useState("");
  const [earlier, setEarlier] = useState<EarlierState>(null);
  const handle = useRef<TerminalViewHandle | null>(null);
  const onHandle = useCallback((h: TerminalViewHandle | null) => {
    handle.current = h;
    handleRef?.(h);
  }, [handleRef]);

  const dialog = useMemo(() => (snapshot !== null && isApprovalProvider(provider) ? parseApprovalDialog(provider, snapshot.screen) : null), [snapshot, provider]);
  const choice = useMemo(() => (snapshot !== null && dialog === null && isApprovalProvider(provider) ? parseChoiceDialog(provider, snapshot.screen) : null), [snapshot, dialog, provider]);
  const activeDialog = dialog ?? choice;
  const transcript = useMemo(() => {
    if (snapshot === null) return { entries: [], working: null };
    return chatTranscript(snapshot.lines, {
      inputRow: snapshot.inputRow,
      dialogAt: activeDialog === null ? null : dialogRow(snapshot, activeDialog.detail),
      fromStart: snapshot.fromStart,
    });
  }, [snapshot, activeDialog]);
  const working = transcript.working ?? (busy === true ? "Working…" : null);

  return (
    <div className={`agent-surface${chat ? " chat-on" : ""}`}>
      <TerminalView {...terminal} visible={terminal.visible !== false && !chat} handleRef={onHandle} chat={chat} onChat={setSnapshot} onEarlier={setEarlier} />
      {chat ? (
        <ChatView
          transcript={transcript}
          agentName={agentName(provider)}
          dialog={dialog}
          choice={choice}
          working={ended === true ? null : working}
          canSend={ended !== true}
          draft={draft}
          onDraft={setDraft}
          onSend={(text) => sendChat(handle.current, text, provider)}
          onOption={(n) => { handle.current?.sendMessage(String(n), provider); }}
          onStop={() => handle.current?.sendText(INTERRUPT)}
          compact={compact === true}
          composer={composer !== false}
          placeholder={placeholder}
          onUserScroll={terminal.onUserScroll}
          earlier={earlier}
          onEarlier={() => handle.current?.showEarlier()}
          onOpenFileLink={onOpenFileLink}
          fileLinkNotice={fileLinkNotice}
          onShowTerminal={onShowTerminal}
          style={chatStyle(prefs)}
        />
      ) : null}
    </div>
  );
}

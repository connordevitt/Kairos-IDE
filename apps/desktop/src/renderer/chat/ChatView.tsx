// KAI-299: the Chat view of an agent (Settings › Appearance › Agent view › Chat). It shows the turns
// terminal-chat.ts reads from the agent's terminal: the person's messages as bubbles, the agent's
// replies as reading text in the chosen font, size, and line spacing (chat-prefs.ts), never the
// commands it ran. Below them, the agent's working line, an open permission prompt as a card whose
// options answer it, and the composer: a rounded box without the CLI's ">" and an up-arrow send
// button that becomes Stop (Esc) while the agent works. Return sends, Shift+Return adds a line.
// Sending goes through TerminalViewHandle.sendMessage (agent-message.ts), as the phone's prompt line.
// Prototype: apps/desktop/prototypes/agent-chat-view.html (class names match chat.css).
import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ApprovalDialog, ChoiceDialog } from "@kairos/domain/approval-dialog";
import { IconArrowUp, IconCopy, IconStopSquare } from "../queue/icons.js";
import type { EarlierState } from "../TerminalView.js";
import { chatText, type ChatEntry, type ChatLine, type ChatRun, type ChatTranscript } from "../terminal-chat.js";
import { chatFileLinkTitle, splitChatLinks, type ChatFileLink } from "./file-links.js";

const LIST_ITEM = /^([-*•◦▪‣]|\d{1,3}[.)])\s+/u;
/** The composer grows with its text up to this height, then scrolls. */
const COMPOSER_MAX_PX = 200;
/** Within this many pixels of the end, the log follows new text. */
const PIN_SLACK = 24;

function Runs(props: { runs: readonly ChatRun[]; onOpenFileLink?: ((link: ChatFileLink) => void) | undefined }): ReactNode {
  const { onOpenFileLink } = props;
  return props.runs.map((run, i) => {
    const content: ReactNode = onOpenFileLink === undefined ? run.text : splitChatLinks(run.text).map((seg, j) => (
      seg.kind === "text" ? <Fragment key={j}>{seg.text}</Fragment> : (
        <button key={j} type="button" className="chat-file-link" title={chatFileLinkTitle(seg.link)} onClick={() => onOpenFileLink(seg.link)}>
          {seg.label}
        </button>
      )
    ));
    let node: ReactNode = content;
    if (run.code) node = <code>{node}</code>;
    if (run.italic) node = <em>{node}</em>;
    if (run.bold) node = <strong>{node}</strong>;
    return <Fragment key={i}>{node}</Fragment>;
  });
}

/** The runs of a list item without its marker. */
function withoutMarker(line: ChatLine, marker: string): ChatRun[] {
  let left = [...marker].length;
  const out: ChatRun[] = [];
  for (const run of line.runs) {
    if (left <= 0) { out.push(run); continue; }
    const cs = [...run.text];
    if (cs.length <= left) { left -= cs.length; continue; }
    out.push({ ...run, text: cs.slice(left).join("") });
    left = 0;
  }
  return out;
}

/** An agent's reply as paragraphs, list items, and monospace blocks (tables, code). */
export function ReplyBody(props: { lines: readonly ChatLine[]; onOpenFileLink?: ((link: ChatFileLink) => void) | undefined }): ReactNode {
  const out: ReactNode[] = [];
  const lines = props.lines;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.text.trim() === "") continue;
    if (line.mono) {
      const block: string[] = [];
      while (i < lines.length && lines[i]!.mono) { block.push(lines[i]!.text); i += 1; }
      i -= 1;
      out.push(<pre key={i}>{block.join("\n")}</pre>);
      continue;
    }
    const item = LIST_ITEM.exec(line.text);
    if (item !== null) {
      const mark = /^[-*•◦▪‣]$/u.test(item[1]!) ? "•" : item[1]!;
      out.push(
        <div key={i} className="chat-li" style={line.indent > 0 ? { marginLeft: `${line.indent * 0.5}em` } : undefined}>
          <span className="chat-li-mark" aria-hidden={mark === "•" || undefined}>{mark}</span>
          <span><Runs runs={withoutMarker(line, item[0])} onOpenFileLink={props.onOpenFileLink} /></span>
        </div>,
      );
      continue;
    }
    out.push(<p key={i} style={line.indent > 0 ? { marginLeft: `${line.indent * 0.5}em` } : undefined}><Runs runs={line.runs} onOpenFileLink={props.onOpenFileLink} /></p>);
  }
  return out;
}

function CopyButton(props: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="chat-copy" title={done ? "Copied" : "Copy"} aria-label="Copy message"
      onClick={() => { void navigator.clipboard?.writeText(props.text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }, () => undefined); }}>
      <IconCopy /> {done ? "Copied" : null}
    </button>
  );
}

function Entry(props: { entry: ChatEntry; agentName: string; showName: boolean; onOpenFileLink?: ((link: ChatFileLink) => void) | undefined }) {
  const { entry } = props;
  if (entry.role === "user") return <div className="chat-user">{chatText(entry)}</div>;
  return (
    <div className="chat-agent">
      {props.showName ? <div className="chat-who"><span className="chat-who-dot" aria-hidden="true" />{props.agentName}</div> : null}
      <ReplyBody lines={entry.lines} onOpenFileLink={props.onOpenFileLink} />
      <div className="chat-agent-tools"><CopyButton text={chatText(entry)} /></div>
    </div>
  );
}

export type ChatViewProps = {
  transcript: ChatTranscript;
  /** The agent's name over its replies ("Claude", "Codex", …). */
  agentName: string;
  /** An open permission prompt, from the screen (@kairos/domain/approval-dialog). */
  dialog: ApprovalDialog | null;
  /** An open non-permission interactive menu (e.g. Claude's resume-from-summary prompt). */
  choice?: ChoiceDialog | null;
  /** Whether the agent works now: its spinner, or its status. Shows the working line and offers Stop. */
  working: string | null;
  /** Switches the pane to Terminal view (used by the unparsed-output fallback). */
  onShowTerminal?: (() => void) | undefined;
  /** False once the session ended: the composer is off. */
  canSend: boolean;
  /** Sends a message; returns why it was not sent, or null. */
  onSend: (text: string) => string | null;
  /** Answers the permission prompt with option `n` (1-based). */
  onOption: (n: number) => void;
  /** Interrupts the agent (Esc). */
  onStop: () => void;
  /** A first-time hint when nothing has been said yet. */
  empty?: string;
  /** Mounted text in the composer (kept by the host across mode switches). */
  draft: string;
  onDraft: (text: string) => void;
  /** Smaller paddings for Supervise tiles. */
  compact?: boolean;
  style?: Record<string, string>;
  /** False: read only, without a composer, and a permission prompt's options are off (a phone below Operate, a preview tile). */
  composer?: boolean;
  /** The empty composer's hint; "Message the agent" when absent. */
  placeholder?: string | undefined;
  /** The person scrolled the conversation (touch or wheel); the phone expands the view. */
  onUserScroll?: (() => void) | undefined;
  /** An agent on the alternate screen has messages from before this view opened: offered, or loading. */
  earlier?: EarlierState;
  onEarlier?: () => void;
  /** KAI-338: clickable file links open in Review (or prompt when outside Kairos roots). */
  onOpenFileLink?: ((link: ChatFileLink) => void) | undefined;
  fileLinkNotice?: ReactNode;
};

export function ChatView(props: ChatViewProps) {
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);
  const [error, setError] = useState<string | null>(null);
  const { transcript, dialog, working } = props;
  const choice = props.choice ?? null;
  const openDialog = dialog ?? choice;
  const readOnly = props.composer === false;
  const earlier = props.earlier ?? null;
  // The log's height when earlier messages were asked for: they come in above what the person reads.
  const asked = useRef<number | null>(null);

  // Follow new text while the person is at the end; stay put while they read above it.
  useLayoutEffect(() => {
    const log = logRef.current;
    if (log === null) return;
    if (asked.current !== null) {
      if (earlier === "loading") return;
      log.scrollTop += log.scrollHeight - asked.current;
      asked.current = null;
      pinned.current = log.scrollTop + log.clientHeight >= log.scrollHeight - PIN_SLACK;
    } else if (pinned.current) log.scrollTop = log.scrollHeight;
  });
  const onScroll = () => {
    const log = logRef.current;
    if (log !== null) pinned.current = log.scrollTop + log.clientHeight >= log.scrollHeight - PIN_SLACK;
  };

  // The composer grows with its text.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el === null) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(COMPOSER_MAX_PX, el.scrollHeight)}px`;
  }, [props.draft]);

  const text = props.draft.trim();
  const stop = working !== null && text === "" && openDialog === null;
  const send = () => {
    if (!props.canSend) return;
    if (stop) { props.onStop(); return; }
    if (text === "") return;
    const refused = props.onSend(text);
    if (refused !== null) { setError(refused); return; }
    pinned.current = true;
    setError(null);
    props.onDraft("");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (text !== "") send();
  };

  const entries = transcript.entries;
  return (
    <div className={`chat${props.compact === true ? " compact" : ""}`} style={props.style}>
      <div ref={logRef} className="chat-log" onScroll={onScroll} onTouchMove={props.onUserScroll} onWheel={props.onUserScroll} role="log" aria-label="Conversation" aria-live="polite">
        <div className="chat-column">
          {earlier !== null ? (
            <button type="button" className="chat-earlier" disabled={earlier === "loading"}
              onClick={() => { asked.current = logRef.current?.scrollHeight ?? null; props.onEarlier?.(); }}>
              {earlier === "loading" ? "Loading earlier messages…" : "Show earlier messages"}
            </button>
          ) : null}
          {entries.length === 0 && working === null && openDialog === null ? <p className="chat-empty">{props.empty ?? "Nothing said yet. Messages you send and the agent's replies show here; its commands stay in Terminal."}</p> : null}
          {entries.map((entry, i) => (
            <Entry key={entry.key} entry={entry} agentName={props.agentName} showName={entry.role === "agent" && entries[i - 1]?.role !== "agent"} onOpenFileLink={props.onOpenFileLink} />
          ))}
          {transcript.unparsedOutput === true && working === null && openDialog === null ? (
            <div className="chat-unparsed" role="status">
              <span>The agent produced output that couldn&apos;t be formatted for Chat.</span>
              {props.onShowTerminal !== undefined ? (
                <button type="button" onClick={props.onShowTerminal}>View in Terminal</button>
              ) : null}
            </div>
          ) : null}
          {dialog !== null ? (
            <div className="chat-ask" role="group" aria-label="Permission request">
              <div className="chat-ask-title">The agent is asking for permission</div>
              {dialog.detail.length > 0 ? <div className="chat-ask-detail">{dialog.detail.join("\n")}</div> : null}
              <div className="chat-ask-options">
                {dialog.options.map((option, i) => (
                  <button key={i} type="button" className={i === dialog.once ? "primary" : undefined} disabled={!props.canSend || readOnly} onClick={() => props.onOption(i + 1)}>
                    {i + 1}. {option}
                  </button>
                ))}
              </div>
            </div>
          ) : choice !== null ? (
            <div className="chat-ask" role="group" aria-label="Interactive menu">
              <div className="chat-ask-title">Choose an option to continue</div>
              {choice.detail.length > 0 ? <div className="chat-ask-detail">{choice.detail.join("\n")}</div> : null}
              <div className="chat-ask-options">
                {choice.options.map((option, i) => (
                  <button key={i} type="button" className={i === choice.selected ? "primary" : undefined} disabled={!props.canSend || readOnly} onClick={() => props.onOption(i + 1)}>
                    {i + 1}. {option}
                  </button>
                ))}
                {choice.cancelable ? (
                  <button type="button" disabled={!props.canSend || readOnly} onClick={props.onStop}>Cancel (Esc)</button>
                ) : null}
              </div>
            </div>
          ) : null}
          {working !== null && openDialog === null ? (
            <div className="chat-working" aria-label="Agent working"><span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>{working}</div>
          ) : null}
        </div>
      </div>
      {props.fileLinkNotice}
      {readOnly ? null : <div className="chat-dock">
        <form className="chat-composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <textarea ref={inputRef} rows={1} value={props.draft} disabled={!props.canSend} spellCheck enterKeyHint="send"
            placeholder={props.canSend ? props.placeholder ?? "Message the agent" : "The session ended"} aria-label="Message the agent"
            onChange={(e) => { setError(null); props.onDraft(e.target.value); }} onKeyDown={onKeyDown} />
          <button type="submit" className={`chat-send${stop ? " stop" : ""}`} disabled={!props.canSend || (!stop && text === "")}
            aria-label={stop ? "Stop the agent" : "Send"} title={stop ? "Stop (Esc)" : "Send (Return)"}>
            {stop ? <IconStopSquare size={12} /> : <IconArrowUp size={16} />}
          </button>
        </form>
        {error !== null ? <div className="chat-error" role="alert">{error}</div> : null}
      </div>}
    </div>
  );
}

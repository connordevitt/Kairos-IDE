// KAI-299: Settings › Appearance › Agent view. Terminal or Chat for every agent pane and Supervise
// tile (a pane's own Chat | Terminal switch overrides it for that pane), and the Chat view's font,
// text size, and line spacing, with a sample that restyles as they change. KAI-158: on the phone the
// same card sets that phone's agent screen and Sessions grid; each device keeps its own choice.
import { useEffect } from "react";
import { Segmented, SettingCaption, SettingRow, SettingsSection } from "../settings/primitives.js";
import { CHAT_FONTS, CHAT_LEADINGS, CHAT_SIZES, chatPrefs, chatStyle, useChatPrefs, type AgentView, type ChatFont } from "./chat-prefs.js";
import { remoteHost } from "@kairos/domain/host";

const VIEW_CHOICES: readonly { value: AgentView; label: string; title: string }[] = [
  { value: "terminal", label: "Terminal", title: "The agent's terminal as the CLI draws it: commands, output, and all" },
  { value: "chat", label: "Chat", title: "Only what you and the agent say, in a reading font, with a chat box" },
];
const FONT_CHOICES = (Object.keys(CHAT_FONTS) as ChatFont[]).map((value) => ({ value, label: CHAT_FONTS[value].label, title: CHAT_FONTS[value].title }));
const SIZE_CHOICES = CHAT_SIZES.map((n) => ({ value: String(n), label: String(n) }));
const LEADING_CHOICES = CHAT_LEADINGS.map((n) => ({ value: String(n), label: String(n) }));

export function AgentViewSection(props: { mobile?: boolean }) {
  const prefs = useChatPrefs();
  useEffect(() => { chatPrefs.refresh(); }, []);
  const chat = prefs.view === "chat";
  return (
    <SettingsSection title="Agent view"
      detail={props.mobile === true
        ? `How the Agent tab and its Sessions grid show a session. Chat shows only what you and the agent say: its commands and their output stay in Terminal. The Chat | Terminal switch over an agent changes that agent alone. Your ${remoteHost()} keeps its own choice.`
        : "How agent panes and Supervise tiles show a session. Chat shows only what you and the agent say: its commands and their output stay in Terminal. Each pane's Chat | Terminal switch changes that pane alone."}>
      <SettingRow label="View">
        <Segmented<AgentView> label="Agent view" value={prefs.view} choices={VIEW_CHOICES} onChange={(view) => chatPrefs.update({ view })} />
      </SettingRow>
      <SettingRow label="Chat font" detail={`System is ${props.mobile === true ? "this phone" : `your ${remoteHost()}`}'s interface font, the one the Claude and Codex apps use.`}>
        <Segmented<ChatFont> label="Chat font" value={prefs.font} choices={FONT_CHOICES} onChange={(font) => chatPrefs.update({ font })} />
      </SettingRow>
      <SettingRow label="Text size">
        <Segmented<string> label="Chat text size" value={String(prefs.size)} choices={SIZE_CHOICES} onChange={(size) => chatPrefs.update({ size: Number(size) })} />
      </SettingRow>
      <SettingRow label="Line spacing">
        <Segmented<string> label="Chat line spacing" value={String(prefs.leading)} choices={LEADING_CHOICES} onChange={(leading) => chatPrefs.update({ leading: Number(leading) })} />
      </SettingRow>
      <div className="chat agent-view-sample" style={chatStyle(prefs)} aria-label="Chat view sample">
        <div className="chat-user">Can you check why the build fails?</div>
        <div className="chat-agent"><p>The build fails because <code>tsconfig.json</code> points at a folder that moved. I&apos;ve updated the path, and the build passes now.</p></div>
      </div>
      {!chat ? <SettingCaption>Chat works with Claude, Codex, Kimi, Copilot, Gemini, and Antigravity agents; a plain command always shows its terminal.</SettingCaption> : null}
    </SettingsSection>
  );
}

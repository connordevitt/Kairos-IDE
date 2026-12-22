// The prototype tab's chat column (KAI-116 follow-up): the chat is the agent's
// own terminal, not a canvas UI. The picker on top chooses which agent of the
// prototype's task the user is talking to — the agent that created the session
// (matched by the agent_name it gave canvas.open) preselected, the task's lead
// agent otherwise. Picking an element in the mockup types its reference into
// that terminal. An old prototype whose task has no agents left offers to
// start a new agent; an agent whose session ended offers Resume and Relaunch
// in its own header (AgentPane).
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { useBridge } from "../bridge.js";
import { AgentPane } from "../AgentPane.js";
import { NewAgentButton } from "../queue/NewAgentButton.js";
import { isLive, leadAgent } from "../supervise/model.js";
import { useWorkbenchServices } from "../workbench/services.js";
import type { QueueAgent, QueueTask } from "../api/tasks.js";
import type { TerminalViewHandle } from "../TerminalView.js";
import { anchorInsert, type SelectionAnchor } from "./model.js";

/** What the canvas panel hands the column for the chosen canvas. */
export type CanvasAgentColumnArgs = {
  /** The prototype's task. */
  taskId: string;
  /** The name the agent gave canvas.open ("Claude Code", "Codex", …), used to preselect its provider. */
  agentName: string | null;
  /** The element picked in the mockup; each new selection is typed into the terminal. */
  selection: SelectionAnchor | null;
  visible: boolean;
};

/** The provider an agent_name likely belongs to ("Claude Code" → "claude"); null when it names none. */
export function providerOfAgentName(name: string | null): string | null {
  const text = (name ?? "").toLowerCase();
  if (text.includes("claude")) return "claude";
  if (text.includes("codex")) return "codex";
  if (text.includes("copilot")) return "copilot";
  if (text.includes("kimi")) return "kimi";
  if (text.includes("openrouter")) return "openrouter";
  if (text.includes("opencode")) return "opencode";
  if (text.includes("grok")) return "grok";
  if (text.includes("cursor")) return "cursor";
  if (text.includes("antigravity")) return "antigravity";
  if (text.includes("gemini")) return "gemini";
  return null;
}

/** The agent of the task the column defaults to: the one whose provider matches the canvas's agent_name, else the task's lead agent. */
export function defaultAgent(agents: readonly QueueAgent[], agentName: string | null): string | null {
  const provider = providerOfAgentName(agentName);
  return (provider !== null ? agents.find((a) => a.provider === provider)?.agent_id : undefined) ?? leadAgent(agents)?.agent_id ?? null;
}

/** The picker's label for one agent: its own title, else its short id, plus the provider. */
export function agentOptionLabel(agent: QueueAgent): string {
  return joinDisplayParts([agent.title?.trim() || agent.agent_id.slice(0, 8), agent.provider]);
}

/** The canvas's task, searched in the open tasks and then the closed ones (an old prototype's task may be resolved). */
function columnTask(state: { tasks: QueueTask[]; closedTasks?: QueueTask[] | null }, taskId: string): QueueTask | null {
  return [...state.tasks, ...(state.closedTasks ?? [])].find((t) => t.task_id === taskId) ?? null;
}

export function CanvasAgentColumn(props: CanvasAgentColumnArgs) {
  const bridge = useBridge();
  const { model, onTerminalHandle } = useWorkbenchServices();
  const list = useSyncExternalStore((notify) => model.subscribe(notify), () => model.current, () => model.current);
  const task = useMemo(() => columnTask(list, props.taskId), [list, props.taskId]);
  const agents = useMemo(() => task?.agents ?? [], [task]);
  const [picked, setPicked] = useState<string | null>(null);
  const preferred = useMemo(() => defaultAgent(agents, props.agentName), [agents, props.agentName]);
  const agentId = picked !== null && agents.some((a) => a.agent_id === picked) ? picked : preferred;
  const handle = useRef<TerminalViewHandle | null>(null);
  const onHandle = useCallback((h: TerminalViewHandle | null) => {
    handle.current = h;
    if (agentId !== null) onTerminalHandle(agentId, h);
  }, [agentId, onTerminalHandle]);
  useEffect(() => () => { if (agentId !== null) onTerminalHandle(agentId, null); }, [agentId, onTerminalHandle]);

  // Picking an element types its reference into the terminal: the chat is this terminal.
  const selectionKey = props.selection === null ? null : JSON.stringify(props.selection.members?.map((member) => member.selector) ?? [props.selection.selector]);
  useEffect(() => {
    if (props.selection === null) return;
    handle.current?.sendText(anchorInsert(props.selection));
    // Style/size reports refresh the same selection; type its anchor only on a new pick.
  }, [selectionKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (task === null) {
    return <div className="cv-agent-empty muted">This prototype's task is not in the current list.</div>;
  }
  if (agents.length === 0) {
    return (
      <div className="cv-agent-empty">
        <p className="muted">The agent that created this prototype is no longer running.</p>
        <NewAgentButton bridge={bridge} task={task} onLaunched={(id) => setPicked(id)} />
      </div>
    );
  }
  const live = agents.some(isLive);
  return (
    <div className="cv-agent">
      <div className="cv-agent-head">
        <span className="cv-agent-label">Talking to</span>
        {agents.length > 1 ? (
          <select aria-label="Agent" value={agentId ?? ""} onChange={(e) => setPicked(e.target.value)}>
            {agents.map((a) => <option key={a.agent_id} value={a.agent_id}>{agentOptionLabel(a)}</option>)}
          </select>
        ) : <span className="cv-agent-name">{agentOptionLabel(agents[0]!)}</span>}
        {!live ? <span className="badge">not running</span> : null}
      </div>
      {!live ? (
        <div className="cv-agent-note muted">
          The agent that created this prototype is no longer running. Resume or relaunch it in its header below, or start a new agent:
          <NewAgentButton bridge={bridge} task={task} onLaunched={(id) => setPicked(id)} />
        </div>
      ) : null}
      <div className="cv-agent-term">
        {agentId !== null ? <AgentPane bridge={bridge} agentId={agentId} loads={model} visible={props.visible} onTerminalHandle={onHandle} /> : null}
      </div>
    </div>
  );
}

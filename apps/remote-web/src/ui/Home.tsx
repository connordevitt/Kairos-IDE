// Home (strategy 4.3 item 2): "Needs you" first, then each project's open
// tasks with their agents' status markers, source, and age.
import { useState, useSyncExternalStore } from "react";
import type { AgentView, AttentionRecord, TaskView } from "@kairos/ksp/browser";
import { abilities } from "../access.js";
import { attentionTone, urgentTone, type StatusTone } from "@kairos/domain/format-status";
import { agentSummary } from "@kairos/domain/notifications";
import { kindLabel, waitsOnAgent } from "../attention.js";
import type { Access } from "../gateway.js";
import { needsYou, type HomeModel, type HomeState, type NeedsYou } from "../model.js";
import { ageSince, StatusLine, useNow } from "./common.js";
import { remoteHost } from "@kairos/domain/host";

type Notice = { title: string; body: string; file: { name: string } | null };
/** KAI-156: the notice a `kairos notify` record carries, or null. */
const noticeOf = (record: AttentionRecord): Notice | null => {
  const notice = record["notice"] as Notice | undefined;
  return record["kind"] === "requested" && record["reason"] === "notify" && typeof notice?.title === "string" ? notice : null;
};

export function useHome(model: HomeModel): HomeState {
  return useSyncExternalStore((notify) => model.subscribe(notify), () => model.current, () => model.current);
}

function NeedsYouCard(props: { item: NeedsYou; access: Access; now: number; onOpen: (agentId: string) => void; onDismiss: (record: AttentionRecord) => Promise<void> }) {
  const { record, task, agent } = props.item;
  const [phase, setPhase] = useState<"idle" | "busy" | "failed">("idle");
  const kind = String(record["kind"]);
  const can = abilities(props.access);
  const notice = noticeOf(record);
  const dismiss = async () => {
    setPhase("busy");
    try { await props.onDismiss(record); setPhase("idle"); } catch { setPhase("failed"); }
  };
  return (
    <li className={`card needs tone-${attentionTone(record)}${waitsOnAgent(record) ? " waiting" : ""}`}>
      <div className="card-head">
        <span className={`kind ${kind} tone-${attentionTone(record)}`}>{kindLabel(record)}</span>
        <span className="age dim">{ageSince(record["raised_at"], props.now)}</span>
      </div>
      {/* KAI-156: a kairos notify notice shows its title, body, and attached file's name. */}
      {notice !== null ? (
        <>
          <p className="summary"><strong>{notice.title}</strong></p>
          {notice.body.trim() !== "" ? <p className="summary notice-body">{notice.body}</p> : null}
          {notice.file !== null ? <p className="fine dim">Attached: <span className="notice-file-pill">{notice.file.name}</span> (open it from the task in the Kairos app)</p> : null}
        </>
      ) : /* KAI-127: Kairos's own summary would only repeat the label; the agent's is shown. */
        agentSummary(record) !== null ? <p className="summary">{agentSummary(record)}</p> : null}
      <p className="where dim">{task?.title ?? `This ${remoteHost()}`}{agent !== null ? ` · ${agent.provider}` : ""}</p>
      <div className="actions">
        {agent !== null ? <button className="primary" onClick={() => props.onOpen(agent.agent_id)}>{waitsOnAgent(record) && can.takeControl ? "Open and reply" : "Open agent"}</button> : null}
        {can.dismiss ? <button onClick={() => void dismiss()} disabled={phase === "busy"}>{phase === "busy" ? "Dismissing…" : "Dismiss"}</button> : null}
      </div>
      {phase === "failed" ? <p className="error">Could not dismiss. Try again.</p> : null}
      {waitsOnAgent(record) && !can.takeControl ? <p className="fine dim">Reply on your {remoteHost()}, or from a device with Operate access.</p> : null}
    </li>
  );
}

function AgentRow(props: { agent: AgentView; now: number; onOpen: (agentId: string) => void }) {
  return (
    <li>
      <button className="agent-row" onClick={() => props.onOpen(props.agent.agent_id)}>
        <span className="provider">{props.agent.provider}</span>
        <StatusLine status={props.agent.status} now={props.now} records={props.agent.attention} />
        <span className="chev" aria-hidden="true">›</span>
      </button>
    </li>
  );
}

function TaskCard(props: { task: TaskView; now: number; onOpen: (agentId: string) => void }) {
  const agents = props.task.agents ?? [];
  return (
    <li className="card task">
      <div className="card-head">
        <span className="title">{props.task.title}</span>
        <span className={`task-status ${props.task.status}`}>{props.task.status}</span>
      </div>
      {agents.length === 0 ? <p className="dim fine">No agents</p> : <ul className="agents">{agents.map((a) => <AgentRow key={a.agent_id} agent={a} now={props.now} onOpen={props.onOpen} />)}</ul>}
    </li>
  );
}

export function HomeView(props: {
  state: HomeState;
  access: Access;
  now?: number;
  onOpenAgent: (agentId: string) => void;
  onDismiss: (record: AttentionRecord) => Promise<void>;
  onRetry: () => void;
}) {
  const liveNow = useNow();
  const now = props.now ?? liveNow;
  const { state } = props;
  const items = needsYou(state);
  // KAI-127: the count takes the most urgent item's color (error, then needs-you, then review).
  const countTone = items.reduce<StatusTone | null>((tone, item) => urgentTone(tone, attentionTone(item.record)), null);
  if (state.phase === "idle" || (state.phase === "loading" && state.projects.length === 0)) {
    return <p className="placeholder dim">Loading your tasks…</p>;
  }
  if (state.phase === "failed" && state.projects.length === 0) {
    return (
      <div className="placeholder">
        <p className="error">Could not load tasks: {state.error}</p>
        <button onClick={props.onRetry}>Try again</button>
      </div>
    );
  }
  return (
    <div className="home">
      <section aria-labelledby="needs-you">
        <h2 id="needs-you">Needs you {items.length > 0 ? <span className={`count tone-${countTone ?? "needs-you"}`}>{items.length}</span> : null}</h2>
        {items.length === 0 ? <p className="dim empty">Nothing needs you right now.</p> : (
          <ul className="cards">{items.map((item) => <NeedsYouCard key={String(item.record["attention_id"])} item={item} access={props.access} now={now} onOpen={props.onOpenAgent} onDismiss={props.onDismiss} />)}</ul>
        )}
      </section>
      {state.projects.map((project) => {
        const tasks = state.tasks.get(project.project_id) ?? [];
        return (
          <section key={project.project_id} aria-label={project.name}>
            <h2>{project.name}</h2>
            {tasks.length === 0 ? <p className="dim empty">No open tasks.</p> : <ul className="cards">{tasks.map((task) => <TaskCard key={task.task_id} task={task} now={now} onOpen={props.onOpenAgent} />)}</ul>}
          </section>
        );
      })}
      {state.projects.length === 0 ? <p className="dim empty">This device can see no projects. Change its project access on your {remoteHost()}.</p> : null}
      {state.error !== null && state.phase === "ready" ? <p className="fine dim">Some rows may be out of date: {state.error}</p> : null}
    </div>
  );
}

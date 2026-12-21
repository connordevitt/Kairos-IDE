// KAI-239: the launches New Task and New Agent handed over when their sheets closed: waiting, being
// placed, asking which task they belong to (KAI-152), failed, or just finished. It shows in the queue
// rail's footer, floating over the workbench while the rail is hidden, and on the phone's Tasks screen.
import type { KairosBridge } from "../bridge.js";
import type { TaskMatch } from "../launch-options.js";
import { IconClose } from "./icons.js";
import { placementQueueFor, usePlacements, type PlacementJob, type PlacementQueue } from "./placement-queue.js";

/** KAI-152: task matching found a likely open task but is not sure, so the user decides before the agent starts. */
export function MatchQuestion(props: { match: TaskMatch; onJoin: () => void; onKeep: () => void }) {
  const { task_key: key, title } = props.match;
  return (
    <div className="fq-match-question" role="group" aria-label="Likely open task">
      <span>This may belong to <strong>{key}</strong> · {title}</span>
      <div className="fq-match-actions">
        <button type="button" className="primary" onClick={props.onJoin}>Add to {key}</button>
        <button type="button" onClick={props.onKeep}>Create a new task</button>
      </div>
    </div>
  );
}

const TONE: Record<PlacementJob["state"]["phase"], string> = { queued: "wait", running: "busy", ask: "warn", done: "ok", failed: "bad", review: "warn" };

function stateText(state: PlacementJob["state"]): string {
  switch (state.phase) {
    case "queued": return "Queued";
    case "running": return state.label;
    case "ask": return "Waiting for your answer";
    case "done": return state.text;
    case "failed": return state.message;
    case "review": return "Needs a human: Kairos could not tell whether this launch finished. Check the task list before launching it again.";
  }
}

export function PlacementRow(props: { job: PlacementJob; queue: PlacementQueue }) {
  const { job, queue } = props;
  const { state } = job;
  const dismissTitle = state.phase === "done" ? "Dismiss" : state.phase === "queued" ? "Cancel this launch; the prompt stays in Drafts" : "Dismiss; the prompt stays in Drafts";
  return (
    <li className={`fq-placement tone-${TONE[state.phase]}`}>
      <div className="fq-placement-head">
        <span className="fq-placement-dot" aria-hidden="true" />
        <span className="fq-placement-title" title={job.title}>{job.title}</span>
        {job.open !== null ? <button type="button" className="fq-link" onClick={() => queue.open(job.id)}>Open</button> : null}
        {state.phase === "failed" ? <button type="button" className="fq-link" onClick={() => queue.retry(job.id)}>Retry</button> : null}
        {state.phase !== "running" ? <button type="button" className="fq-placement-close" aria-label={dismissTitle} title={dismissTitle} onClick={() => queue.dismiss(job.id)}><IconClose /></button> : null}
      </div>
      <div className="fq-placement-meta"><span>{job.context}</span><span className="fq-placement-state">{stateText(state)}</span></div>
      {state.phase === "ask" ? <MatchQuestion match={state.match} onJoin={() => queue.answer(job.id, { join: state.match })} onKeep={() => queue.answer(job.id, { join: null })} /> : null}
    </li>
  );
}

export function PlacementList(props: { bridge: KairosBridge; floating?: boolean }) {
  const queue = placementQueueFor(props.bridge);
  const jobs = usePlacements(queue);
  if (jobs.length === 0) return null;
  return (
    <ul className={`fq-placements${props.floating === true ? " floating" : ""}`} aria-label="Agents being placed" aria-live="polite">
      {jobs.map((job) => <PlacementRow key={job.id} job={job} queue={queue} />)}
    </ul>
  );
}

// KAI-195: Settings › General › Updates, and the title-bar pill that opens it. The card always shows
// whether this Mac needs a drain, so "none needed" never looks like a broken feature; Drain now asks
// first, and the confirmed press is the maintainer's approval of the drain (master plan section 5.1).
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { SettingCaption, SettingsSection } from "../settings/primitives.js";
import type { SettingsContext } from "../settings/model.js";
import { drainState, drainTasks, updatesPill, UpdatesStore, type DrainState, type UpdatesView } from "./store.js";

export const UPDATES_CARD_ID = "updates-settings";
export const DRAIN_WARNING = "Every agent pauses, Kairos.app closes, and kairosd and the terminal host restart on the latest main. Agents resume and Kairos reopens when it finishes; a notice reports the result.";

const TITLES: Readonly<Record<DrainState, string>> = {
  checking: "Checking…",
  unsupported: "Drain status is not available",
  unknown: "Cannot tell whether a drain is needed",
  none: "No drain needed",
  needed: "Drain needed",
  waiting: "Drain waiting its turn",
  running: "Drain running",
};

const when = (iso: string | null): string | null => {
  const at = iso === null ? NaN : Date.parse(iso);
  return Number.isNaN(at) ? null : new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

function useUpdatesView(store: UpdatesStore): UpdatesView {
  return useSyncExternalStore((notify) => store.subscribe(notify), () => store.current, () => store.current);
}

/** One sentence under the state. */
function explain(state: DrainState, view: UpdatesView): string | null {
  const { status, phase } = view;
  if (state === "unsupported") return "The running kairosd is too old to report it. Update Kairos.";
  if (state === "unknown") return status?.note ?? view.error;
  if (state === "none") return "Nothing merged since the last drain changes the terminal host or the database.";
  if (state === "waiting") {
    const { ahead = [], expected_start: start = null } = status!.job;
    const behind = ahead.length === 0 ? "another heavy job" : ahead.length === 1 ? ahead[0] : `${ahead[0]} and ${ahead.length - 1} more`;
    const at = when(start);
    return `Agents keep working until it starts. It runs after ${behind}${at === null ? "" : `, around ${at}`}. The Schedule shows the whole queue.`;
  }
  if (state === "running") return phase.kind === "started" ? phase.message : "Agents pause, then the install runs. Kairos.app closes and reopens.";
  if (state === "needed") {
    const count = status!.commits.length;
    const tasks = drainTasks(status!);
    return `${count} ${count === 1 ? "commit is" : "commits are"} waiting for a drain${tasks.length > 0 ? `: ${tasks.join(", ")}` : ""}.`;
  }
  return null;
}

export function UpdatesCardView(props: { view: UpdatesView; canWrite?: boolean | undefined; onCheck: () => void; onAsk: () => void; onCancel: () => void; onDrain: () => void }) {
  const { view } = props;
  const canDrain = props.canWrite !== false;
  const { status, phase } = view;
  const state = drainState(view);
  const sentence = explain(state, view);
  const log = phase.kind === "started" ? phase.log : status?.job.log ?? null;
  const asking = state === "needed" && (phase.kind === "confirm" || phase.kind === "busy");
  const lastDrain = status?.last_drain ?? null;
  const finished = when(lastDrain?.finished ?? null);
  const checked = when(status?.checked_at ?? null);
  return (
    <SettingsSection title="Updates" id={UPDATES_CARD_ID}
      detail="Most changes install while agents keep working. Changes to the terminal host or the database wait for a drain, which pauses every agent and starts only when you press Drain now.">
      <div className={`updates-state ${state}`} role="status">
        <span className="updates-dot" aria-hidden="true" />
        <strong>{TITLES[state]}</strong>
        {sentence !== null ? <span className="updates-sentence">{sentence}</span> : null}
      </div>
      {state === "needed" ? (
        <ul className="updates-commits" aria-label="Commits waiting for a drain">
          {status!.commits.slice(0, 8).map((c) => (
            <li key={c.sha} title={c.reasons.join("\n")}><code>{c.sha.slice(0, 8)}</code> {c.subject}</li>
          ))}
          {status!.commits.length > 8 ? <li>and {status!.commits.length - 8} more</li> : null}
        </ul>
      ) : null}
      {status !== null ? (
        <dl className="general-info">
          {lastDrain !== null ? <div><dt>Last drain</dt><dd>{lastDrain.commit.slice(0, 8)}{finished !== null ? `, ${finished}` : ""}</dd></div> : null}
          {status.target !== null ? <div><dt>Latest main</dt><dd>{status.target.slice(0, 8)}</dd></div> : null}
          {checked !== null ? <div><dt>Checked</dt><dd>{checked}</dd></div> : null}
          {log !== null ? <div><dt>Drain log</dt><dd>{log}</dd></div> : null}
        </dl>
      ) : null}
      {asking ? (
        <div className="updates-confirm">
          <span>{DRAIN_WARNING}</span>
          <button type="button" className="danger" onClick={props.onDrain} disabled={phase.kind === "busy"}>{phase.kind === "busy" ? "Starting…" : "Drain now"}</button>
          <button type="button" onClick={props.onCancel} disabled={phase.kind === "busy"}>Cancel</button>
        </div>
      ) : (
        <div className="settings-actions">
          <button type="button" className={state === "needed" && canDrain ? "updates-drain primary" : "updates-drain"} onClick={props.onAsk} disabled={state !== "needed" || !canDrain}
            title={state === "needed" ? DRAIN_WARNING : TITLES[state]}>Drain now…</button>
          <button type="button" className="updates-check" onClick={props.onCheck} disabled={view.checking} title="Compare the last drain with the latest main again">{view.checking ? "Checking…" : "Check again"}</button>
        </div>
      )}
      {phase.kind === "refused" || phase.kind === "failed" ? <SettingCaption tone="warning">{phase.message}</SettingCaption> : null}
      {view.error !== null && status !== null ? <SettingCaption tone="warning">The last check failed: {view.error}</SettingCaption> : null}
    </SettingsSection>
  );
}

export function UpdatesCard(props: { ctx: SettingsContext }) {
  const { bridge, updates, canWrite } = props.ctx;
  const store = useMemo(() => updates ?? new UpdatesStore(bridge), [bridge, updates]);
  const view = useUpdatesView(store);
  useEffect(() => { void store.refresh(0); }, [store]);
  return <UpdatesCardView view={view} canWrite={canWrite} onCheck={() => void store.refresh(0)} onAsk={() => store.ask()} onCancel={() => store.cancel()} onDrain={() => void store.drain()} />;
}

/** The title-bar pill, beside the sync pill; it opens Settings › Updates. */
export function UpdatesPill(props: { store: UpdatesStore; onOpen: () => void }) {
  const label = updatesPill(useUpdatesView(props.store));
  if (label === null) return null;
  return (
    <button type="button" className={`chrome sync-pill updates-pill ${label.tone}`} data-tone={label.tone} onClick={props.onOpen} title="Open Settings › Updates">
      <span className="sync-pill-dot" aria-hidden="true" />
      {label.text}
    </button>
  );
}

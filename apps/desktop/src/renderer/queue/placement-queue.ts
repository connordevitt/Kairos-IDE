// KAI-239 (the maintainer, 2026-12-16): the New Task and New Agent sheets close as soon as Launch is
// pressed; the launch goes on here. One queue per bridge (so per window). Jobs in one lane (the Mac
// that runs them) go one at a time, in the order they were pressed: kairosd runs a connection's
// session.create calls one by one anyway, and a later prompt can then match the task an earlier
// launch just made. A job gives its lane up once it is placed, asks a question, or ends, so saving
// a task's fields, or a question nobody has answered, never holds back the launches behind it.
import { useSyncExternalStore } from "react";
import type { KairosBridge } from "../bridge.js";
import type { TaskMatch } from "../launch-options.js";
import { holdTaskDraft, releaseTaskDraft, TaskDraftStore } from "./task-drafts.js";

/** The user's answer to "This may belong to KAI-012": that task, or a new one. */
export type MatchAnswer = { join: TaskMatch | null };

export type PlacementOutcome =
  /** `keep` leaves the row until it is dismissed: something in `text` needs reading. */
  | { kind: "done"; text: string; keep?: boolean }
  | { kind: "ask"; match: TaskMatch }
  | { kind: "failed"; message: string }
  /** kairosd cannot tell whether the command finished. */
  | { kind: "review" };

export type PlacementRun = {
  answer: MatchAnswer | null;
  label(text: string): void;
  /**
   * The agent exists: the lane is free, and `open` shows it (null when its terminal is on another
   * Mac). True when the agent was opened at once, false when the row offers Open.
   */
  placed(open: (() => void) | null): boolean;
};

export type PlacementSpec = {
  /** The first line of the prompt, or the agent's name. */
  title: string;
  /** Where it goes: "New task in Kairos". */
  context: string;
  /** Jobs with the same lane run one at a time. */
  lane: string;
  /** The prompt's saved draft. It stays stored until the job succeeds, hidden from the Drafts lists. */
  draft: { project_id: string; draft_id: string } | null;
  /** One attempt. A retry, and the attempt after an answer, calls it again. */
  run(run: PlacementRun): Promise<PlacementOutcome>;
};

export type PlacementState =
  | { phase: "queued" }
  | { phase: "running"; label: string }
  | { phase: "ask"; match: TaskMatch }
  | { phase: "done"; text: string }
  | { phase: "failed"; message: string }
  | { phase: "review" };

export type PlacementJob = { id: number; title: string; context: string; state: PlacementState; open: (() => void) | null };

/** How long a finished row stays before it goes by itself. */
export const PLACEMENT_DONE_MS = 8_000;

type Entry = { job: PlacementJob; spec: PlacementSpec; answer: MatchAnswer | null; activity: number };
export type PlacementQueueOptions = {
  later?: (work: () => void, ms: number) => unknown;
  /** Counts the user's key presses and clicks; a launch opens its agent only when the count has not moved. */
  activity?: () => number;
  drafts?: () => TaskDraftStore;
};

export class PlacementQueue {
  private entries: Entry[] = [];
  private snapshot: readonly PlacementJob[] = [];
  private readonly busyLanes = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private readonly later: (work: () => void, ms: number) => unknown;
  private readonly activity: () => number;
  private readonly drafts: () => TaskDraftStore;

  constructor(options: PlacementQueueOptions = {}) {
    this.later = options.later ?? ((work, ms) => setTimeout(work, ms));
    this.activity = options.activity ?? userActivity;
    this.drafts = options.drafts ?? (() => TaskDraftStore.browser());
  }

  get current(): readonly PlacementJob[] { return this.snapshot; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Queues a launch and returns at once. Its first request goes out after the caller's event, so the sheet closes first. */
  add(spec: PlacementSpec): number {
    const id = this.nextId++;
    if (spec.draft !== null) holdTaskDraft(spec.draft.draft_id);
    this.entries.push({ job: { id, title: spec.title, context: spec.context, state: { phase: "queued" }, open: null }, spec, answer: null, activity: this.activity() });
    this.publish();
    this.later(() => this.pump(), 0);
    return id;
  }

  /** Runs a failed launch again, behind the ones already waiting. */
  retry(id: number): void {
    const entry = this.find(id);
    if (entry?.job.state.phase === "failed") this.requeue(entry);
  }

  answer(id: number, answer: MatchAnswer): void {
    const entry = this.find(id);
    if (entry?.job.state.phase !== "ask") return;
    entry.answer = answer;
    this.requeue(entry);
  }

  /** Shows the launched agent and clears its row. */
  open(id: number): void {
    const open = this.find(id)?.job.open ?? null;
    if (open === null) return;
    this.dismiss(id);
    open();
  }

  /** Takes a row away. A launch that has not finished goes back to the Drafts list; one being placed cannot be withdrawn. */
  dismiss(id: number): void {
    const entry = this.find(id);
    if (entry === undefined || entry.job.state.phase === "running") return;
    if (entry.job.state.phase !== "done" && entry.spec.draft !== null) releaseTaskDraft(entry.spec.draft.draft_id);
    this.entries = this.entries.filter((e) => e !== entry);
    this.publish();
  }

  private find(id: number): Entry | undefined { return this.entries.find((e) => e.job.id === id); }

  private requeue(entry: Entry): void {
    entry.activity = this.activity();
    this.entries = [...this.entries.filter((e) => e !== entry), entry];
    this.set(entry, { phase: "queued" });
    this.later(() => this.pump(), 0);
  }

  private set(entry: Entry, state: PlacementState, open: (() => void) | null = entry.job.open): void {
    entry.job = { ...entry.job, state, open };
    this.publish();
  }

  private publish(): void {
    this.snapshot = this.entries.map((e) => e.job);
    for (const listener of this.listeners) listener();
  }

  private pump(): void {
    for (const entry of [...this.entries]) {
      if (entry.job.state.phase !== "queued" || this.busyLanes.has(entry.spec.lane)) continue;
      this.busyLanes.set(entry.spec.lane, entry);
      void this.start(entry);
    }
  }

  private free(entry: Entry): void {
    if (this.busyLanes.get(entry.spec.lane) !== entry) return;
    this.busyLanes.delete(entry.spec.lane);
    this.pump();
  }

  private async start(entry: Entry): Promise<void> {
    this.set(entry, { phase: "running", label: "Placing…" });
    let opened = false;
    let outcome: PlacementOutcome;
    try {
      outcome = await entry.spec.run({
        answer: entry.answer,
        label: (label) => this.set(entry, { phase: "running", label }),
        placed: (open) => {
          this.free(entry);
          if (open === null) return false;
          // The sheet used to cover the window, so opening the agent was what the user waited for. Now they
          // may be writing the next prompt or typing to another agent: then the row offers Open instead.
          if (this.activity() === entry.activity && this.entries.at(-1) === entry) { opened = true; open(); }
          else this.set(entry, entry.job.state, open);
          return opened;
        },
      });
    } catch (error) {
      outcome = { kind: "failed", message: (error as Error).message };
    }
    if (outcome.kind === "done") {
      if (entry.spec.draft !== null) {
        this.drafts().remove(entry.spec.draft.project_id, entry.spec.draft.draft_id);
        releaseTaskDraft(entry.spec.draft.draft_id);
      }
      this.set(entry, { phase: "done", text: outcome.text });
      if (outcome.keep !== true) {
        if (opened) this.dismiss(entry.job.id);
        else this.later(() => this.dismiss(entry.job.id), PLACEMENT_DONE_MS);
      }
    } else if (outcome.kind === "ask") this.set(entry, { phase: "ask", match: outcome.match });
    else if (outcome.kind === "failed") this.set(entry, { phase: "failed", message: outcome.message });
    else this.set(entry, { phase: "review" });
    this.free(entry);
  }
}

let activityCount = 0;
let watching = false;
const MODIFIERS = new Set(["Meta", "Control", "Shift", "Alt", "CapsLock"]);
/**
 * Key presses and clicks so far. Read while Launch's own event is handled: that event already passed
 * the window's capture phase, so it is never counted against its own launch.
 */
function userActivity(): number {
  if (!watching && typeof window !== "undefined") {
    watching = true;
    window.addEventListener("pointerdown", () => { activityCount += 1; }, true);
    window.addEventListener("keydown", (e) => { if (!e.repeat && !MODIFIERS.has(e.key)) activityCount += 1; }, true);
  }
  return activityCount;
}

const queues = new WeakMap<KairosBridge, PlacementQueue>();
export function placementQueueFor(bridge: KairosBridge): PlacementQueue {
  let queue = queues.get(bridge);
  if (queue === undefined) queues.set(bridge, queue = new PlacementQueue());
  return queue;
}

export function usePlacements(queue: PlacementQueue): readonly PlacementJob[] {
  return useSyncExternalStore((notify) => queue.subscribe(notify), () => queue.current, () => queue.current);
}

import type { DraftStorage } from "../files/drafts.js";
import { uuidv7 } from "../uuid.js";

export type TaskPromptDraft = {
  draft_id: string;
  project_id: string;
  /** The task an agent-prompt draft (New Agent) belongs to; absent on a task-prompt draft (New Task). */
  task_id?: string;
  prompt: string;
  saved_at: number;
};

export const TASK_DRAFT_AUTOSAVE_MS = 3_000;
export const TASK_DRAFT_STORAGE_KEY = "kairos.task-prompt-drafts.v1";
export const TASK_DRAFT_CHANGE_EVENT = "kairos:task-prompt-drafts-changed";

/**
 * KAI-239: drafts whose launch this window is still placing. They stay stored, so a failed launch or a
 * closed app never loses a prompt, but the Drafts lists leave them out until the launch gives them back.
 */
const held = new Set<string>();
const draftsChanged = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(TASK_DRAFT_CHANGE_EVENT)); };
export function holdTaskDraft(draftId: string): void { held.add(draftId); draftsChanged(); }
export function releaseTaskDraft(draftId: string): void { if (held.delete(draftId)) draftsChanged(); }

function validDraft(value: unknown): value is TaskPromptDraft {
  if (typeof value !== "object" || value === null) return false;
  const draft = value as Partial<TaskPromptDraft>;
  return typeof draft.draft_id === "string" && draft.draft_id !== ""
    && typeof draft.project_id === "string" && draft.project_id !== ""
    && (draft.task_id === undefined || (typeof draft.task_id === "string" && draft.task_id !== ""))
    && typeof draft.prompt === "string" && draft.prompt.trim() !== ""
    && typeof draft.saved_at === "number" && Number.isFinite(draft.saved_at);
}

export class TaskDraftStore {
  private readonly storage: DraftStorage | null;

  constructor(storage: DraftStorage | null) {
    this.storage = storage;
  }

  static browser(): TaskDraftStore {
    try {
      return new TaskDraftStore(typeof globalThis.localStorage === "undefined" ? null : globalThis.localStorage);
    } catch {
      return new TaskDraftStore(null);
    }
  }

  private read(): TaskPromptDraft[] {
    if (this.storage === null) return [];
    try {
      const parsed = JSON.parse(this.storage.getItem(TASK_DRAFT_STORAGE_KEY) ?? "[]") as unknown;
      return Array.isArray(parsed) ? parsed.filter(validDraft) : [];
    } catch {
      return [];
    }
  }

  private write(drafts: TaskPromptDraft[]): boolean {
    if (this.storage === null) return false;
    try {
      this.storage.setItem(TASK_DRAFT_STORAGE_KEY, JSON.stringify(drafts));
      // The browser's storage event only reaches other windows. Refresh entry buttons in this one too.
      draftsChanged();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Drafts of one scope: a project's task prompts (taskId null, New Task), or one task's agent
   * prompts (New Agent). The two never mix: a task prompt would route oddly as an agent prompt.
   */
  list(projectId: string, taskId: string | null = null): TaskPromptDraft[] {
    return this.read().filter((draft) => draft.project_id === projectId && (draft.task_id ?? null) === taskId && !held.has(draft.draft_id)).sort((a, b) => b.saved_at - a.saved_at);
  }

  put(projectId: string, draftId: string | null, prompt: string, savedAt = Date.now(), taskId: string | null = null): TaskPromptDraft | null {
    if (prompt.trim() === "") return null;
    const draft: TaskPromptDraft = { draft_id: draftId ?? uuidv7(savedAt), project_id: projectId, ...(taskId === null ? {} : { task_id: taskId }), prompt, saved_at: savedAt };
    const drafts = this.read().filter((item) => item.draft_id !== draft.draft_id);
    return this.write([draft, ...drafts]) ? draft : null;
  }

  remove(projectId: string, draftId: string): void {
    const drafts = this.read();
    this.write(drafts.filter((draft) => !(draft.project_id === projectId && draft.draft_id === draftId)));
  }
}

/** How long the draft menu stays open after the pointer leaves the submit button or the drafts. */
export const TASK_DRAFT_MENU_CLOSE_MS = 400;

type HoverTimers = { set: (fn: () => void, ms: number) => unknown; clear: (id: unknown) => void };
const realTimers: HoverTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

/**
 * Hover intent for the draft menu under the sheet's submit button (Create Task or New Agent's
 * Launch): the pointer entering the button or the drafts opens it, and leaving only schedules a
 * close, which re-entering either one cancels. So the menu stays open while the pointer travels
 * from the button down to a draft, or briefly strays off the list. `close()` shuts it at once
 * (a draft was chosen, or Escape).
 */
export class HoverIntent {
  private timer: unknown = null;
  private shown = false;
  private readonly onChange: (open: boolean) => void;
  private readonly closeMs: number;
  private readonly timers: HoverTimers;

  constructor(onChange: (open: boolean) => void, closeMs = TASK_DRAFT_MENU_CLOSE_MS, timers: HoverTimers = realTimers) {
    this.onChange = onChange;
    this.closeMs = closeMs;
    this.timers = timers;
  }

  get open(): boolean { return this.shown; }

  enter(): void {
    this.cancel();
    this.set(true);
  }

  leave(): void {
    this.cancel();
    if (!this.shown) return;
    this.timer = this.timers.set(() => { this.timer = null; this.set(false); }, this.closeMs);
  }

  close(): void {
    this.cancel();
    this.set(false);
  }

  dispose(): void { this.cancel(); }

  private cancel(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private set(open: boolean): void {
    if (this.shown === open) return;
    this.shown = open;
    this.onChange(open);
  }
}

/**
 * Where the drafts line up: below the submit button, unless the window has no room there. `side`
 * keeps an already-open menu on the side it opened on while it follows the button.
 */
export function taskDraftMenuPlacement(anchor: { top: number; bottom: number }, viewportHeight: number, side?: "below" | "above", margin = 12): { side: "below" | "above"; maxHeight: number } {
  const below = viewportHeight - anchor.bottom - margin;
  const above = anchor.top - margin;
  const chosen = side ?? (below >= 160 || below >= above ? "below" : "above");
  return { side: chosen, maxHeight: Math.max(96, Math.min(300, Math.floor(chosen === "below" ? below : above))) };
}

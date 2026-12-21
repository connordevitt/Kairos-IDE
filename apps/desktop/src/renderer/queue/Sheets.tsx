// New Task, New Agent, and New Project sheets (Focus Queue's TaskCreatorView,
// TaskAgentCreatorSheet, and project sheet). New Task and New Agent only check their form: the press
// hands a job to the placement queue and closes the sheet (KAI-239), and placements.ts mints one
// command_id per command through runCommand. A new task's card appears from the task.created event,
// not a refetch loop; in degraded mode (no subscription) the model re-reads the one new task.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject, type FocusEvent as ReactFocusEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { KairosBridge } from "../bridge.js";
import { runCommand, type CommandPhase } from "../commands.js";
import type { ListModel } from "../load.js";
import type { TaskView } from "@kairos/ksp/ksp";
import {
  addRepositoryBody, AGENT_DESCRIPTION_MAX, AGENT_TITLE_MAX, createProjectBody,
  type TaskPriority,
} from "../api/tasks.js";
import {
  LAUNCH_PROFILE_ORDER, LAUNCH_PROFILES, PROFILE_CAPS, effortChoices, modelChoices, nodePlan,
  profilePlan, rememberChoices, rememberedChoices, rememberedProfile, rememberProfile, validChoices,
  PERMISSION_HELP, PERMISSION_LABELS, PROVIDER_PERMISSION_MODES, PERMISSION_PROVIDERS, isProviderPermissionMode, permissionProvider,
  type LaunchChoices, type LaunchProfile, type PermissionMode, type PermissionProvider, type ProfilePlan,
} from "../launch-options.js";
import { useFreshModels } from "../model-catalog.js"; // KAI-242
import { placementQueueFor } from "./placement-queue.js";
import { WorkspaceField, useWorkspaceChoice, workspaceNote, type WorkspaceChoice } from "./workspace-choice.js";
import { createTaskJob, launchAgentJob, launchTaskJob, orchestratorPlan, scheduleTaskJob, type NewTaskRequest } from "./placements.js";
import { ProjectWizard } from "./ProjectWizard.js";
import { activityEnabled, loadCoreSettings, permissionSetting } from "../api/core-agents.js";
import { KairosSandboxLaunchStatus } from "../settings/kairos-sandboxing.js";
import { PRIORITIES, SUMMARY_PLACEHOLDER } from "./queue-view.js";
import { OptionalCapacityPanel } from "../capacity/CapacityPanel.js"; // KAI-129
import {
  launchSchedule, localInputValue, parseLocalInput, REPEAT_AMOUNT_MAX, REPEAT_UNITS, scheduleProblem, unitLabel, type LaunchTiming, type RepeatUnit,
} from "./launch-schedule.js";
import { HoverIntent, TASK_DRAFT_AUTOSAVE_MS, TASK_DRAFT_CHANGE_EVENT, TaskDraftStore, taskDraftMenuPlacement, type TaskPromptDraft } from "./task-drafts.js";
import { IconClose, IconDocument, IconOrchestrator } from "./icons.js";
import { insertIntoField, useFileDropZone } from "../file-drop/useFileDrop.js"; // KAI-174
import { promptDropText } from "../file-drop/text.js";
import { choiceKey, LaunchDeviceField, launchTarget, rememberDevice, useLaunchDevices, type LaunchTarget } from "./LaunchDevices.js"; // KAI-190; KAI-193 L5 launchTarget; KAI-191 nodes
import { remoteHost } from "@kairos/domain/host";

function Sheet({ sheetRef, ...props }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; sheetRef?: RefObject<HTMLDivElement | null> }) {
  return (
    <div className="fq-sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div ref={sheetRef} className={`fq-sheet${props.wide === true ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={props.title} onKeyDown={(e) => { if (e.key === "Escape") props.onClose(); }}>
        <h2>{props.title}</h2>
        {props.children}
      </div>
    </div>
  );
}

/**
 * KAI-239: takes a pressed sheet off the screen in the next frame, then runs `work`, which hands the
 * launch over and unmounts the sheet. Unmounting re-renders the whole rail, which on a busy Mac took
 * longer than the 0.1 s the sheet may stay. The timer covers a hidden window, which paints no frames.
 */
function leaveSheet(sheet: HTMLElement | null, work: () => void): void {
  const backdrop = sheet?.parentElement ?? null;
  if (backdrop === null) { work(); return; }
  backdrop.style.display = "none";
  let ran = false;
  const once = () => { if (!ran) { ran = true; work(); } };
  requestAnimationFrame(() => setTimeout(once, 0));
  setTimeout(once, 100);
}

/** KAI-193 L5: Kimi takes its first prompt in its terminal, which opens on the Mac that runs it. */
export const remoteFirstPromptMessage = (name: string): string =>
  `Kimi takes its first prompt in its terminal, which opens on ${name}. Launch it on This ${remoteHost()}, or from ${name}.`;

const call = (bridge: KairosBridge) => (type: string, body: Record<string, unknown>) => bridge.ksp.call(type, body);

async function run(bridge: KairosBridge, type: string, label: string, body: (commandId: string) => Record<string, unknown>, onPhase: (p: CommandPhase) => void): Promise<CommandPhase> {
  return runCommand({ type, progressLabel: label, call: call(bridge), body, onPhase });
}

/**
 * KAI-174: a file dropped anywhere on a New task or New agent sheet goes into its prompt, as its
 * path, at the caret (the end when the prompt lacks focus). The agent reads the file itself.
 */
function usePromptDrop(sheet: RefObject<HTMLDivElement | null>, field: RefObject<HTMLTextAreaElement | null>, prompt: string, change: (next: string) => void): void {
  useFileDropZone(sheet, {
    label: "Add to the prompt",
    accepts: () => true,
    onDrop: (files) => insertIntoField(field.current, prompt, change, promptDropText(files)),
  });
}

function useTaskPromptDrafts(projectId: string, taskId: string | null = null, initialDraft?: TaskPromptDraft | null) {
  const initial = initialDraft?.project_id === projectId && (initialDraft.task_id ?? null) === taskId ? initialDraft : null;
  const store = useMemo(() => TaskDraftStore.browser(), []);
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  // The sheet lists the other drafts, never the one being edited: choosing it would do nothing,
  // and the first save of a new prompt (blur on Cancel, autosave) must not insert a Drafts
  // button that shifts Cancel from under the pointer mid-click.
  const others = useCallback((id: string | null) => store.list(projectId, taskId).filter((draft) => draft.draft_id !== id), [store, projectId, taskId]);
  const [drafts, setDrafts] = useState(() => others(initial?.draft_id ?? null));
  const promptRef = useRef(initial?.prompt ?? "");
  const savedPrompt = useRef(initial?.prompt ?? "");
  const activeId = useRef<string | null>(initial?.draft_id ?? null);
  const submitted = useRef(false);

  const refresh = useCallback(() => setDrafts(others(activeId.current)), [others]);
  const save = useCallback((updateList = true) => {
    if (submitted.current) return;
    const text = promptRef.current;
    if (text.trim() === "") {
      if (activeId.current !== null) {
        store.remove(projectId, activeId.current);
        activeId.current = null;
        savedPrompt.current = "";
        if (updateList) refresh();
      }
      return;
    }
    if (activeId.current !== null && text === savedPrompt.current) return;
    const draft = store.put(projectId, activeId.current, text, Date.now(), taskId);
    if (draft === null) return;
    activeId.current = draft.draft_id;
    savedPrompt.current = text;
    if (updateList) refresh();
  }, [store, projectId, taskId, refresh]);

  useEffect(() => {
    const interval = window.setInterval(() => save(), TASK_DRAFT_AUTOSAVE_MS);
    const pageHide = () => save(false);
    const visibilityChange = () => { if (document.visibilityState === "hidden") save(false); };
    window.addEventListener("pagehide", pageHide);
    document.addEventListener("visibilitychange", visibilityChange);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("pagehide", pageHide);
      document.removeEventListener("visibilitychange", visibilityChange);
      save(false);
    };
  }, [save]);

  const change = useCallback((text: string) => {
    promptRef.current = text;
    setPrompt(text);
  }, []);
  const choose = useCallback((draft: TaskPromptDraft) => {
    save();
    activeId.current = draft.draft_id;
    promptRef.current = draft.prompt;
    savedPrompt.current = draft.prompt;
    setPrompt(draft.prompt);
    refresh();
  }, [save, refresh]);
  const remove = useCallback((draftId: string) => {
    store.remove(projectId, draftId);
    if (activeId.current === draftId) {
      activeId.current = null;
      promptRef.current = "";
      savedPrompt.current = "";
      setPrompt("");
    }
    refresh();
  }, [store, projectId, refresh]);
  /** Saves the prompt and gives its draft to the launch, which removes it once the launch succeeds (KAI-239). */
  const submit = useCallback(() => {
    save(false);
    submitted.current = true;
    return activeId.current === null ? null : { project_id: projectId, draft_id: activeId.current };
  }, [save, projectId]);

  return { prompt, drafts, change, save, choose, remove, submit };
}

type DraftMenuSpot = { side: "below" | "above"; maxHeight: number; right: number; top: number; bottom: number };

/**
 * KAI-153: a creation entry or sheet submit button with its saved prompt drafts.
 * Hovering the button (or the Drafts count) slides the drafts out beneath it, one card
 * per draft; they stay open while the pointer is on the button or the drafts, and close
 * TASK_DRAFT_MENU_CLOSE_MS after it leaves both, so the pointer can travel from the button to a
 * draft. Keyboard focus opens them too; Escape closes. The cards render in a body portal at
 * fixed coordinates: the wide sheet scrolls (max-height 84vh), and a list inside it would be
 * clipped below the button.
 */
function TaskCreateActions(props: { drafts: TaskPromptDraft[]; disabled: boolean; submitDisabled?: boolean; label?: string; children?: ReactNode; onChoose: (draft: TaskPromptDraft) => void; onRemove: (draftId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [spot, setSpot] = useState<DraftMenuSpot | null>(null);
  const anchor = useRef<HTMLDivElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const intent = useMemo(() => new HoverIntent(setOpen), []);
  useEffect(() => () => intent.dispose(), [intent]);
  const hasDrafts = props.drafts.length > 0;
  useEffect(() => { if (!hasDrafts || props.disabled) intent.close(); }, [hasDrafts, props.disabled, intent]);
  const measure = useCallback((keepSide: boolean) => {
    const rect = anchor.current?.getBoundingClientRect();
    if (rect === undefined) return;
    setSpot((prev) => ({
      ...taskDraftMenuPlacement(rect, window.innerHeight, keepSide ? prev?.side : undefined),
      right: Math.max(16, Math.min(window.innerWidth - rect.right, window.innerWidth - Math.min(340, window.innerWidth - 32) - 16)),
      top: rect.bottom, bottom: window.innerHeight - rect.top,
    }));
  }, []);
  // While open, the cards follow the button when the sheet scrolls or the window resizes.
  useEffect(() => {
    if (!open) return;
    const follow = (e: Event) => { if (!(e.target instanceof Node && menu.current?.contains(e.target))) measure(true); };
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => { window.removeEventListener("scroll", follow, true); window.removeEventListener("resize", follow); };
  }, [open, measure]);
  const show = () => {
    if (!hasDrafts || props.disabled) return;
    if (!intent.open) measure(false);
    intent.enter();
  };
  const leave = () => intent.leave();
  const inside = (node: Node | null) => node !== null && (anchor.current?.contains(node) === true || menu.current?.contains(node) === true);
  // Focus keeps the drafts open only when it came from the keyboard: a clicked button keeps
  // focus, and that must not pin the menu open after the pointer leaves.
  const focusIn = (e: ReactFocusEvent) => { if ((e.target as HTMLElement).matches?.(":focus-visible") === true) show(); };
  const focusOut = (e: ReactFocusEvent) => { if (!inside(e.relatedTarget as Node | null)) leave(); };
  const keyDown = (e: ReactKeyboardEvent) => { if (e.key === "Escape" && intent.open) { e.stopPropagation(); intent.close(); } };
  const style: Record<string, string | number> = { "--fq-draft-max": `${spot?.maxHeight ?? 300}px`, right: spot?.right ?? 0 };
  if (spot?.side === "above") style.bottom = spot.bottom; else style.top = spot?.top ?? 0;
  const popover = hasDrafts ? (
    <div ref={menu} className={`fq-draft-popover ${spot?.side ?? "below"}${open ? " open" : ""}`} style={style as CSSProperties} aria-hidden={!open}
      onPointerEnter={show} onPointerLeave={leave} onFocus={focusIn} onBlur={focusOut} onKeyDown={keyDown}>
      <ul className="fq-draft-list" aria-label="Saved prompt drafts">
        {props.drafts.map((draft, i) => (
          <li key={draft.draft_id} style={{ "--i": Math.min(i, 7) } as CSSProperties}>
            <button type="button" className="fq-draft-restore" title="Restore this prompt" tabIndex={open ? 0 : -1}
              onClick={() => { intent.close(); props.onChoose(draft); }} disabled={props.disabled}>
              <IconDocument />
              <span>{draft.prompt}</span>
            </button>
            <button type="button" className="fq-draft-delete" aria-label={`Delete draft: ${draft.prompt.trim().replace(/\s+/g, " ").slice(0, 60)}`} title="Delete draft" tabIndex={open ? 0 : -1}
              onClick={() => props.onRemove(draft.draft_id)} disabled={props.disabled}>
              <IconClose />
            </button>
          </li>
        ))}
      </ul>
    </div>
  ) : null;
  return (
    <div className={`fq-task-create${props.children !== undefined ? " fq-draft-entry" : ""}`} ref={anchor}
      onPointerEnter={show} onPointerLeave={leave} onFocus={focusIn} onBlur={focusOut} onKeyDown={keyDown}
      onClick={(e) => { if (props.children !== undefined && e.currentTarget.contains(e.target as Node)) intent.close(); }}>
      <div className="fq-task-create-buttons">
        {hasDrafts && props.children === undefined ? <button type="button" className="fq-drafts-trigger" aria-expanded={open} aria-haspopup="true" disabled={props.disabled} onClick={show}>Drafts <span>{props.drafts.length}</span></button> : null}
        {props.children ?? <button type="submit" className="primary" disabled={props.submitDisabled}>{props.label}</button>}
      </div>
      {popover !== null && typeof document !== "undefined" ? createPortal(popover, document.body) : popover}
    </div>
  );
}

/** Draft recovery at the actual entry point, before a prompt sheet is open. Shared by Mac and phone. */
export function PromptDraftEntry(props: {
  projectId: string | null; taskId?: string; disabled?: boolean; onChoose: (draft: TaskPromptDraft) => void; children: ReactNode;
}) {
  const store = useMemo(() => TaskDraftStore.browser(), []);
  const taskId = props.taskId ?? null;
  const [drafts, setDrafts] = useState(() => store.list(props.projectId ?? "", taskId));
  useEffect(() => {
    const refresh = () => setDrafts(store.list(props.projectId ?? "", taskId));
    refresh();
    window.addEventListener(TASK_DRAFT_CHANGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(TASK_DRAFT_CHANGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [store, props.projectId, taskId]);
  return <TaskCreateActions drafts={drafts} disabled={props.disabled === true || props.projectId === null}
    onChoose={props.onChoose} onRemove={(id) => store.remove(props.projectId ?? "", id)}>{props.children}</TaskCreateActions>;
}

// KAI-239: the KAI-236 orchestrator helpers moved with the launch work into placements.ts.
export { announceOrchestrator, orchestratorPlan } from "./placements.js";

/**
 * Focus Queue's + New Task (TaskCreatorView.swift TaskCreatorSheet, KAI-099). The prompt is the
 * only required field. With "Launch an agent now" on, the sheet sends session.create with no
 * task_id and `placement { project_id, prompt }`: kairosd routes it (M8 section 3.6), adding the
 * agent to an open task the prompt names (`Continue KAI-012`) or creating `<PREFIX>-NNN` titled
 * from the prompt's first line, and provisions the agent's worktree, if it gets one (KAI-327). A new task then takes the
 * optional title, summary, and priority through task.update. With it off, task.create makes the
 * task from the same fields and the prompt becomes its summary.
 */
export function NewTaskSheet(props: {
  bridge: KairosBridge; model: ListModel; projectId: string; projectName: string; onClose: () => void; onLaunched?: (agentId: string) => void; dimensions?: (() => { cols: number; rows: number }) | undefined;
  /**
   * False on a paired phone without Operate access (KAI-094 round 2): the same sheet creates the
   * task, and "Launch an agent now" is replaced by `launchNote` saying why. Default true.
   */
  canLaunch?: boolean;
  launchNote?: string | null;
  /** KAI-129: false hides the capacity panel (a paired phone cannot read the Mac's load). Default true; Settings still gates it. */
  capacity?: boolean;
  /** KAI-129: the capacity panel's "· N scheduled" count (plain text here, as in Focus Queue's task creator). */
  scheduledCount?: number;
  initialDraft?: TaskPromptDraft | null;
  /** KAI-190: false hides the Device box (a paired phone cannot read this Mac's tailnet). Default true. */
  devices?: boolean;
}) {
  const canLaunch = props.canLaunch !== false;
  const taskDrafts = useTaskPromptDrafts(props.projectId, null, props.initialDraft);
  const prompt = taskDrafts.prompt;
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [priority, setPriority] = useState<TaskPriority | "auto">("auto");
  const [launchChoice, setLaunches] = useState(true);
  const launches = canLaunch && launchChoice;
  const launch = useLaunchChoices(props.bridge);
  // KAI-236: launch the agent as its task's orchestrator. A shell has no prompt to read, so it cannot be one.
  const [orchestratorChoice, setOrchestrator] = useState(false);
  const orchestrates = launches && orchestratorChoice && LAUNCH_PROFILES[launch.profile].provider !== "generic";
  // KAI-190: the Device box under the Agent box, read once when the launch form shows.
  const showDevices = props.devices !== false && launches;
  const devices = useLaunchDevices(props.bridge, showDevices, props.projectId);
  const workspace = useWorkspaceChoice(props.bridge, props.projectId, { active: launches, picker: props.devices !== false }); // KAI-327
  // KAI-128: Focus Queue's Start and Repeat (TaskCreatorView launchSchedule). Start defaults to now.
  const [start, setStart] = useState(() => localInputValue(Date.now()));
  const [repeats, setRepeats] = useState(false);
  const [repeatAmount, setRepeatAmount] = useState(1);
  const [repeatUnit, setRepeatUnit] = useState<RepeatUnit>("hours");
  // Date.now() may not run during render, so the timing is recomputed in each field's onChange;
  // submit recomputes it fresh, so a sheet left open across the start time still does the right thing.
  const timingFor = (startValue: string, repeatOn: boolean, amount: number, unit: RepeatUnit, launchOn: boolean): LaunchTiming | null =>
    (launchOn ? launchSchedule(parseLocalInput(startValue) ?? Date.now(), Date.now(), repeatOn ? { amount, unit } : null) : null);
  const [timing, setTiming] = useState<LaunchTiming | null>(() => timingFor(start, repeats, repeatAmount, repeatUnit, launches));
  const { extraction, activity, permissions } = useLaunchFeatures(props.bridge);
  const [message, setMessage] = useState<string | null>(null);
  const promptText = prompt.trim();
  const submitted = useRef(false);
  const close = () => { taskDrafts.save(); props.onClose(); };
  const sheetRef = useRef<HTMLDivElement | null>(null);

  /**
   * KAI-239: checks the form, hands the launch to the placement queue, and closes at once. Matching,
   * placement, and any question or failure go on in the queue's list (PlacementList.tsx).
   */
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (submitted.current) return;
    if (promptText === "") { setMessage("Enter a prompt; it names and routes the task."); return; }
    const when = timingFor(start, repeats, repeatAmount, repeatUnit, launches);
    // KAI-193 L5: the Device box's choice. Another Mac's launch, task fields, and prompt record go to it.
    const target = launchTarget(props.bridge, launches && showDevices ? devices : null);
    if (when !== null && target.remote) { setMessage(`Scheduled launches run on this ${remoteHost()}. Choose This ${remoteHost()}, or launch now on ${target.name}.`); return; }
    // Contract rule (KAI-128 addendum): a scheduled prompt never rides in provider_options. Its plan is built
    // with no prompt, so it carries neither start_args nor Kimi's firstPrompt; kairosd adds the prompt
    // from schedule.add's `prompt` when the launch fires.
    const planned = launches ? launch.plan(when === null ? promptText : "") : null;
    if (planned !== null && !planned.ok) { setMessage(planned.message); return; }
    const plan = planned === null ? null : workspace.apply(nodePlan(planned, target.remote ? undefined : target.node), target.remote); // KAI-191, KAI-327
    if (target.remote && plan?.firstPrompt !== undefined) { setMessage(remoteFirstPromptMessage(target.name)); return; }
    const problem = when === null ? null : scheduleProblem(when, promptText);
    if (problem !== null) { setMessage(problem); return; }
    submitted.current = true;
    if (plan !== null) {
      launch.remember();
      if (showDevices && devices.state.phase !== "hidden") rememberDevice(choiceKey(devices));
    }
    const request: NewTaskRequest = {
      bridge: props.bridge, model: props.model, projectId: props.projectId, projectName: props.projectName, prompt: promptText,
      fields: { title: title.trim(), summary: summary.trim(), priority: priority === "auto" ? undefined : priority },
      extraction: extraction.override, draft: taskDrafts.submit(),
    };
    const sent = plan === null ? null : orchestrates ? orchestratorPlan(plan) : plan; // KAI-236
    const job = sent === null ? createTaskJob(request)
      : when !== null ? scheduleTaskJob({ ...request, plan: sent, when })
      : launchTaskJob({ ...request, target, plan: sent, orchestrates, dims: props.dimensions?.() ?? { cols: 80, rows: 24 }, activity: activity.override, onLaunched: props.onLaunched });
    leaveSheet(sheetRef.current, () => { placementQueueFor(props.bridge).add(job); props.onClose(); });
  };
  const label = timing !== null ? "Schedule ⌘↩" : launches ? "Launch ⌘↩" : "Create Task ⌘↩";
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  usePromptDrop(sheetRef, promptRef, prompt, taskDrafts.change);
  const shown = launchTarget(props.bridge, showDevices ? devices : null); // KAI-191: whose load the panel shows
  return (
    <Sheet title={`New task in ${props.projectName}`} onClose={close} wide sheetRef={sheetRef}>
      {props.capacity !== false ? <OptionalCapacityPanel bridge={props.bridge} scheduledCount={props.scheduledCount ?? 0} {...capacitySubject(shown)} /> : null}
      <form onSubmit={submit} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}>
        <label className="fq-field">
          <span>Prompt</span>
          <textarea ref={promptRef} value={prompt} onChange={(e) => taskDrafts.change(e.target.value)} onBlur={() => taskDrafts.save()} placeholder="Enter prompt" aria-label="Task prompt" rows={6} autoFocus />
          <small className="muted">{launches
            ? "Kairos routes it: a prompt naming an open task (such as “Continue KAI-012”) adds the agent there; with Task matching on in Settings, so does a prompt that belongs to an open task, and Kairos asks you when it is not sure. Anything else becomes a new task. The task placement agent names blank fields."
            : "The task is created without an agent. The task placement agent names blank fields from the prompt."}</small>
        </label>
        <TaskFieldsBlock title={title} summary={summary} onTitle={setTitle} onSummary={setSummary} />
        <div className="fq-field">
          <span>Priority</span>
          <div className="fq-segmented" role="radiogroup" aria-label="Priority">
            {(["auto", ...PRIORITIES] as const).map((p) => (
              <button key={p} type="button" role="radio" aria-checked={p === priority} className={`${p === priority ? "on " : ""}priority-${p}`} onClick={() => setPriority(p)}>
                {p === "auto" ? "Automatic" : p[0]!.toUpperCase() + p.slice(1)}
              </button>
            ))}
          </div>
        </div>
        {canLaunch ? (
          <div className="fq-toggle-row">
            <label className="fq-toggle">
              <input type="checkbox" checked={launches} onChange={(e) => { setLaunches(e.target.checked); setTiming(timingFor(start, repeats, repeatAmount, repeatUnit, canLaunch && e.target.checked)); }} />
              <span>Launch an agent now</span>
            </label>
            <label className="fq-toggle" title={launches && LAUNCH_PROFILES[launch.profile].provider === "generic" ? "A shell cannot orchestrate. Pick another agent below." : "The agent gets Kairos's orchestrator prompt, and the task's other agents are told to take assignments from it. You can hand the role to another agent later."}>
              <input type="checkbox" checked={orchestrates} onChange={(e) => setOrchestrator(e.target.checked)} disabled={!launches || LAUNCH_PROFILES[launch.profile].provider === "generic"} />
              <IconOrchestrator /><span>Orchestrator</span>
            </label>
          </div>
        ) : props.launchNote != null ? <p className="muted fq-launch-note">{props.launchNote}</p> : null}
        {launches ? <AgentLaunchFields choices={launch} permissionDefaults={permissions} node={shown.remote ? undefined : shown.node} workspace={workspace} remote={shown.remote} /> : null}
        {showDevices ? <LaunchDeviceField devices={devices} bridge={props.bridge} terminal={LAUNCH_PROFILES[launch.profile].provider === "generic"} /> : null}
        {launches ? (
          <StartRepeatFields start={start} onStart={(v) => { setStart(v); setTiming(timingFor(v, repeats, repeatAmount, repeatUnit, launches)); }}
            repeats={repeats} onRepeats={(v) => { setRepeats(v); setTiming(timingFor(start, v, repeatAmount, repeatUnit, launches)); }}
            amount={repeatAmount} onAmount={(v) => { setRepeatAmount(v); setTiming(timingFor(start, repeats, v, repeatUnit, launches)); }}
            unit={repeatUnit} onUnit={(v) => { setRepeatUnit(v); setTiming(timingFor(start, repeats, repeatAmount, v, launches)); }}
            scheduled={timing !== null} />
        ) : null}
        <AdvancedFeatures extraction={extraction} activity={launches ? activity : undefined} subject={launches ? "agent" : "task"} />
        {message !== null ? <div className="fq-card-message" role="status">{message}</div> : null}
        <div className="fq-row-end">
          <button type="button" className="fq-task-cancel" onClick={close}>Cancel</button>
          <TaskCreateActions drafts={taskDrafts.drafts} disabled={false} submitDisabled={promptText === ""} label={label}
            onChoose={taskDrafts.choose} onRemove={taskDrafts.remove} />
        </div>
      </form>
    </Sheet>
  );
}

/**
 * KAI-190 (the maintainer, 2026-12-11): the optional title and summary as one block, collapsed by default
 * with a one-line preview; expanding it shows both fields for editing. Blank fields are still named
 * from the prompt by the task placement agent.
 */
export function TaskFieldsBlock(props: { title: string; summary: string; onTitle(v: string): void; onSummary(v: string): void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const title = props.title.trim();
  const summary = props.summary.trim().replace(/\s+/g, " ");
  const parts = title === "" && summary === "" ? ["Named from the prompt"] : [title === "" ? "Title from the prompt" : title, ...(summary === "" ? [] : [summary])];
  const preview = parts.join(", ");
  return (
    <details className="fq-task-fields" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary aria-label={`Title and summary: ${preview}`}>
        <span className="fq-task-fields-label">Title and summary</span>
        <span className="fq-task-fields-preview muted">{parts.map((part, i) => <span key={i}>{part}</span>)}</span>
      </summary>
      <label className="fq-field">
        <span>Title (optional)</span>
        <input value={props.title} onChange={(e) => props.onTitle(e.target.value)} placeholder="Leave blank for a prompt-derived title" maxLength={200} disabled={props.disabled} />
      </label>
      <label className="fq-field">
        <span>Summary (optional)</span>
        <textarea value={props.summary} onChange={(e) => props.onSummary(e.target.value)} placeholder={SUMMARY_PLACEHOLDER} maxLength={2000} rows={2} disabled={props.disabled} />
      </label>
    </details>
  );
}

/**
 * KAI-128: Focus Queue's Start date-time and Repeat toggle with "Every N minutes|hours|days"
 * (TaskCreatorView.swift). The footer is Focus Queue's, with Kairos's coordinator in place of the app:
 * kairosd fires scheduled launches, so they run with the app closed.
 */
export function StartRepeatFields(props: {
  start: string; onStart: (value: string) => void; repeats: boolean; onRepeats: (on: boolean) => void;
  amount: number; onAmount: (n: number) => void; unit: RepeatUnit; onUnit: (unit: RepeatUnit) => void; scheduled: boolean; disabled?: boolean;
}) {
  return (
    <div className="fq-launch-fields fq-schedule-fields">
      <label className="fq-field">
        <span>Start</span>
        <input type="datetime-local" aria-label="Start" value={props.start} onChange={(e) => { if (e.target.value !== "") props.onStart(e.target.value); }} disabled={props.disabled} />
      </label>
      <label className="fq-toggle">
        <input type="checkbox" checked={props.repeats} onChange={(e) => props.onRepeats(e.target.checked)} disabled={props.disabled} />
        <span>Repeat</span>
      </label>
      {props.repeats ? (
        <div className="fq-repeat-row">
          <span>Every</span>
          <input type="number" aria-label="Repeat every" min={1} max={REPEAT_AMOUNT_MAX} step={1} value={props.amount} disabled={props.disabled}
            onChange={(e) => { const n = Math.floor(Number(e.target.value)); if (Number.isFinite(n)) props.onAmount(Math.min(REPEAT_AMOUNT_MAX, Math.max(1, n))); }} />
          <select aria-label="Repeat unit" value={props.unit} onChange={(e) => props.onUnit(e.target.value as RepeatUnit)} disabled={props.disabled}>
            {REPEAT_UNITS.map((unit) => <option key={unit} value={unit}>{unitLabel(unit, props.amount)}</option>)}
          </select>
        </div>
      ) : null}
      <small className="muted">{props.scheduled
        ? "The task is created now; the agent starts at the time above. Kairos's coordinator fires scheduled launches at their time, even with this app closed."
        : "Starts at the time above; leave it at now to launch at once."}</small>
    </div>
  );
}

/** KAI-191: whose load the capacity panel shows for the sheet's choice. */
const capacitySubject = (target: LaunchTarget): { node?: string; otherMac?: string } =>
  (target.node !== undefined ? { node: target.node } : target.remote ? { otherMac: target.name } : {});

/**
 * One launch form's state: profile, model, effort, permissions, and the prompt toggle. KAI-184
 * (the maintainer, 2026-12-10): there is no Settings default agent. The form starts at the provider, model,
 * and effort this device last launched (per provider), else LAUNCH_START's concrete model, and a
 * launch saves them. Permissions are never remembered.
 */
export type LaunchChoicesState = {
  profile: LaunchProfile; choices: LaunchChoices;
  choose(profile: LaunchProfile): void; setChoices(choices: LaunchChoices): void;
  plan(prompt: string): ProfilePlan; remember(): void;
};
export function useLaunchChoices(bridge: KairosBridge): LaunchChoicesState {
  useFreshModels(bridge);
  const [profile, setProfile] = useState<LaunchProfile>(() => rememberedProfile());
  const [picked, setChoices] = useState<LaunchChoices>(() => rememberedChoices(profile));
  // KAI-242: the CLI's list can arrive while the form is open, so the form shows what a launch would run.
  const choices = validChoices(profile, picked);
  return {
    profile, choices,
    setChoices: (next) => setChoices(validChoices(profile, next)),
    // A provider switch keeps the form's prompt choice.
    choose: (next) => { setProfile(next); setChoices({ ...rememberedChoices(next), includePrompt: choices.includePrompt }); },
    plan: (prompt) => profilePlan(profile, choices, prompt),
    remember: () => { rememberProfile(profile); rememberChoices(profile, choices); },
  };
}

/**
 * Provider, its binary or command, model, effort, and "Start the agent with this prompt": Focus
 * Queue's AgentLaunchOptions, shared by New Task and New Agent. Fields a CLI cannot take are hidden,
 * with a note saying why.
 */
export function AgentLaunchFields(props: { choices: LaunchChoicesState; disabled?: boolean; permissionDefaults?: Record<PermissionProvider, PermissionMode> | null; node?: string | undefined; workspace?: WorkspaceChoice; remote?: boolean }) {
  const { profile, choices } = props.choices;
  const caps = PROFILE_CAPS[profile];
  const models = modelChoices(profile);
  const efforts = effortChoices(profile, choices.model);
  const set = (patch: Partial<LaunchChoices>) => props.choices.setChoices({ ...choices, ...patch });
  const permProvider = permissionProvider(profile);
  // KAI-327: another Mac decides by its own copy of the project, so nothing is claimed for it.
  const note = props.workspace === undefined || props.remote === true ? null : workspaceNote(props.workspace.places, props.workspace.edit);
  const permDefault = permProvider === null ? null : props.permissionDefaults?.[permProvider] ?? null;
  return (
    <div className="fq-launch-fields">
      <div className="fq-field">
        <span>Agent</span>
        <div className="fq-segmented" role="radiogroup" aria-label="Provider">
          {LAUNCH_PROFILE_ORDER.map((p) => (
            <button key={p} type="button" role="radio" aria-checked={p === profile} className={p === profile ? "on" : ""} onClick={() => props.choices.choose(p)} disabled={props.disabled}>
              {LAUNCH_PROFILES[p].label}
            </button>
          ))}
        </div>
      </div>
      {models.length > 0 || efforts.length > 0 || permProvider !== null ? (
        <div className="fq-launch-row">
          {models.length > 0 ? (
            <label className="fq-field">
              <span>Model</span>
              <select aria-label="Model" value={choices.model} onChange={(e) => set({ model: e.target.value })} disabled={props.disabled}>
                {models.map((m) => <option key={m.model} value={m.model}>{m.label}</option>)}
              </select>
            </label>
          ) : null}
          {efforts.length > 0 ? (
            <label className="fq-field">
              <span>Effort</span>
              <select aria-label="Effort" value={choices.effort} onChange={(e) => set({ effort: e.target.value })} disabled={props.disabled}>
                {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
              </select>
            </label>
          ) : null}
          {permProvider !== null ? (
            <label className="fq-field">
              <span>Permissions</span>
              <select aria-label="Permissions" value={choices.permissions ?? ""} title={choices.permissions ? PERMISSION_HELP[permProvider][choices.permissions] : "The default from Settings › Agent Configs › Permissions"}
                onChange={(e) => set({ permissions: isProviderPermissionMode(permProvider, e.target.value) ? e.target.value : "" })} disabled={props.disabled}>
                <option value="">Default ({permDefault === null ? "Settings" : PERMISSION_LABELS[permProvider][permDefault]})</option>
                {PROVIDER_PERMISSION_MODES[permProvider].map((mode) => <option key={mode} value={mode}>{PERMISSION_LABELS[permProvider][mode]}</option>)}
              </select>
            </label>
          ) : null}
        </div>
      ) : null}
      <KairosSandboxLaunchStatus />
      {caps.prompt ? (
        <label className="fq-toggle">
          <input type="checkbox" checked={choices.includePrompt} onChange={(e) => set({ includePrompt: e.target.checked })} disabled={props.disabled} />
          <span>Start the agent with this prompt</span>
        </label>
      ) : null}
      {props.workspace === undefined ? null : <WorkspaceField choice={props.workspace} remote={props.remote === true} disabled={props.disabled} />}
      <small className="muted">{profile === "shell" && props.node !== undefined ? `Shell opens a login shell on ${props.node}; the prompt is not sent to it.` : caps.note ?? "Kairos runs the installed CLI with the model and effort picked here; each provider starts at the ones you last launched it with."}{note === null ? null : ` ${note}`}</small>
    </div>
  );
}

/**
 * Focus Queue's card New Agent sheet (TaskAgentCreatorSheet): the same prompt and launch options
 * as New Task, for one agent on this task, so placement is skipped. KAI-153: the prompt autosaves as a draft scoped to this task, restorable
 * from the drafts that slide out under Launch; a task's drafts never mix with the project's
 * New Task drafts.
 */
export function NewAgentSheet(props: {
  bridge: KairosBridge; task: TaskView; onClose: () => void; onLaunched: (agentId: string) => void; onSucceeded?: (() => void) | undefined;
  dimensions?: (() => { cols: number; rows: number }) | undefined;
  initialDraft?: TaskPromptDraft | null;
}) {
  const taskDrafts = useTaskPromptDrafts(props.task.project_id, props.task.task_id, props.initialDraft);
  const prompt = taskDrafts.prompt;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const launch = useLaunchChoices(props.bridge);
  const devices = useLaunchDevices(props.bridge, true, props.task.project_id); // KAI-190: the same Device box as New Task
  const workspace = useWorkspaceChoice(props.bridge, props.task.project_id, { active: true, picker: devices.state.phase !== "hidden" }); // KAI-327
  const { extraction, activity, permissions } = useLaunchFeatures(props.bridge);
  const submitted = useRef(false);
  const close = () => { taskDrafts.save(); props.onClose(); };
  // KAI-239: as New Task, the sheet only checks the form; the placement queue launches the agent.
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (submitted.current) return;
    const planned = launch.plan(prompt);
    if (!planned.ok) { setMessage(planned.message); return; }
    const target = launchTarget(props.bridge, devices); // KAI-193 L5
    const plan = workspace.apply(nodePlan(planned, target.remote ? undefined : target.node), target.remote);
    if (target.remote && plan.firstPrompt !== undefined) { setMessage(remoteFirstPromptMessage(target.name)); return; }
    submitted.current = true;
    launch.remember();
    if (devices.state.phase !== "hidden") rememberDevice(choiceKey(devices));
    const job = launchAgentJob({
      task: props.task, target, plan, dims: props.dimensions?.() ?? { cols: 80, rows: 24 }, prompt, name, description,
      extraction: extraction.override, activity: activity.override, draft: taskDrafts.submit(), onLaunched: props.onLaunched, onSucceeded: props.onSucceeded,
    });
    leaveSheet(sheetRef.current, () => { placementQueueFor(props.bridge).add(job); props.onClose(); });
  };
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  usePromptDrop(sheetRef, promptRef, prompt, taskDrafts.change);
  const shown = launchTarget(props.bridge, devices);
  return (
    <Sheet title={`New agent on ${props.task.title}`} onClose={close} wide sheetRef={sheetRef}>
      {/* KAI-191: a paired phone, whose Device box is hidden, cannot read the Mac's load either. */}
      {devices.state.phase !== "hidden" ? <OptionalCapacityPanel bridge={props.bridge} {...capacitySubject(shown)} /> : null}
      <form onSubmit={(e) => submit(e)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}>
        <label className="fq-field">
          <span>Prompt</span>
          <textarea ref={promptRef} value={prompt} onChange={(e) => taskDrafts.change(e.target.value)} onBlur={() => taskDrafts.save()} placeholder="Enter prompt" aria-label="Agent prompt" rows={5} autoFocus />
        </label>
        <div className="fq-launch-row">
          <label className="fq-field">
            <span>Name (optional)</span>
            <input aria-label="Agent name (optional)" placeholder="Leave blank to name it from the prompt" value={name} maxLength={AGENT_TITLE_MAX} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="fq-field">
            <span>Description (optional)</span>
            <input aria-label="Agent description (optional)" placeholder="Leave blank to describe it from the prompt" value={description} maxLength={AGENT_DESCRIPTION_MAX} onChange={(e) => setDescription(e.target.value)} />
          </label>
        </div>
        <AgentLaunchFields choices={launch} permissionDefaults={permissions} node={shown.remote ? undefined : shown.node} workspace={workspace} remote={shown.remote} />
        <LaunchDeviceField devices={devices} bridge={props.bridge} terminal={LAUNCH_PROFILES[launch.profile].provider === "generic"} />
        <AdvancedFeatures extraction={extraction} activity={activity} subject="agent" />
        {message !== null ? <div className="fq-card-message" role="status">{message}</div> : null}
        <div className="fq-row-end">
          <button type="button" onClick={close}>Cancel</button>
          <TaskCreateActions drafts={taskDrafts.drafts} disabled={false} label="Launch ⌘↩"
            onChoose={taskDrafts.choose} onRemove={taskDrafts.remove} />
        </div>
      </form>
    </Sheet>
  );
}

export type ProjectSetupResult =
  | { ok: true; projectId: string }
  | { ok: false; projectId: string | null; message: string };

/**
 * project.create (unless projectId names an existing project), then
 * project.add_repository. A project created here is returned even when the
 * repository step fails, so a retry resumes it instead of creating another.
 */
export async function setUpProject(
  bridge: KairosBridge,
  input: { projectId: string | null; name: string; path: string; ref: string },
  // A blank path creates the project only (KAI-099: the repository is optional).
  onPhase: (p: CommandPhase) => void = () => {},
): Promise<ProjectSetupResult> {
  const failed = (error: unknown) => ({ phase: "failed", message: (error as Error).message }) as CommandPhase;
  let projectId = input.projectId;
  if (projectId === null) {
    const made = await run(bridge, "project.create", "Creating project…", (id) => createProjectBody(id, input.name), onPhase).catch(failed);
    if (made.phase !== "done") return { ok: false, projectId: null, message: made.phase === "failed" ? made.message : "Needs a human" };
    projectId = String(made.body["project_id"]);
  }
  const target = projectId;
  if (input.path.trim() === "") return { ok: true, projectId };
  const added = await run(bridge, "project.add_repository", "Adding repository…", (id) => addRepositoryBody(id, target, input.path, input.ref), onPhase).catch(failed);
  if (added.phase !== "done") return { ok: false, projectId, message: added.phase === "failed" ? added.message : "Needs a human" };
  return { ok: true, projectId };
}

/**
 * New Project, or with `existing`, Add Repository to that project. A
 * project created here is selected at once, so closing the sheet after a
 * failed repository step leaves it reachable; the header's "Add
 * repository…" reopens this sheet for it.
 */
// KAI-110 lane 3: New project opens Focus Queue's 5-step wizard; Add repository keeps this form.
export function NewProjectSheet(props: { bridge: KairosBridge; model: ListModel; onClose: () => void; existing?: { project_id: string; name: string } }) {
  return props.existing === undefined ? <ProjectWizard bridge={props.bridge} model={props.model} onClose={props.onClose} /> : <RepositorySheet {...props} />;
}

function RepositorySheet(props: { bridge: KairosBridge; model: ListModel; onClose: () => void; existing?: { project_id: string; name: string } }) {
  const [name, setName] = useState(props.existing?.name ?? "");
  const [path, setPath] = useState("");
  const [ref, setRef] = useState("refs/heads/main");
  const [created, setCreated] = useState<string | null>(props.existing?.project_id ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const locked = useRef(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked.current) return;
    if (name.trim() === "") { setMessage("Give the project a name."); return; }
    // KAI-099: like Focus Queue, a project needs only a name; the repository is optional.
    const optional = props.existing === undefined && path.trim() === "";
    if (!optional && !path.trim().startsWith("/")) { setMessage("Enter the repository's absolute path, such as /Users/you/code/app."); return; }
    if (!optional && ref.trim() === "") { setMessage("Enter the integration ref, such as refs/heads/main."); return; }
    locked.current = true; setMessage(null);
    try {
      const wasNew = created === null;
      const result = await setUpProject(props.bridge, { projectId: created, name: name.trim(), path: path.trim(), ref: ref.trim() }, (p) => { if (p.phase === "running") setBusy(p.label); });
      if (result.projectId !== null && wasNew) {
        setCreated(result.projectId);
        void props.model.selectProject(result.projectId);
      }
      if (!result.ok) {
        setMessage(result.projectId === null ? result.message : `The project exists, but the repository was not added: ${result.message}. Fix the path and try again, or later use "Add repository…" in the project menu.`);
        return;
      }
      props.onClose();
    } finally { locked.current = false; setBusy(null); }
  };
  const adding = props.existing !== undefined;
  return (
    <Sheet title={adding ? `Add a repository to ${props.existing!.name}` : "New project"} onClose={props.onClose}>
      <form onSubmit={(e) => void submit(e)}>
        {adding ? null : (
          <label className="fq-field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name" maxLength={200} autoFocus disabled={busy !== null || created !== null} />
          </label>
        )}
        <label className="fq-field">
          <span>{adding ? "Repository path" : "Repository path (optional)"}</span>
          <input className="mono" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/absolute/path/to/repository" spellCheck={false} autoFocus={adding} disabled={busy !== null} />
          {adding ? null : <small className="muted">Suggested for code work. Without one, agents work directly in the project's folder, with no worktree.</small>}
        </label>
        <label className="fq-field">
          <span>Integration ref</span>
          <input className="mono" value={ref} onChange={(e) => setRef(e.target.value)} spellCheck={false} disabled={busy !== null} />
          <small className="muted">The branch agents integrate into. Agents work in their own worktrees.</small>
        </label>
        {message !== null ? <div className="fq-card-message" role="status">{message}</div> : null}
        <div className="fq-row-end">
          <button type="button" onClick={props.onClose}>{created !== null && !adding ? "Close" : "Cancel"}</button>
          <button type="submit" className="primary" disabled={busy !== null}>{busy ?? (created !== null ? "Add Repository" : "Create Project")}</button>
        </div>
      </form>
    </Sheet>
  );
}

/**
 * KAI-103: "Advanced features" under New Task and New Agent. Proactive data extraction starts at the
 * global setting (Settings › Data placement agent) and, when changed, overrides it for this agent
 * (or, with no agent, this task) in kairosd.
 */
export type FeatureToggle = { value: boolean; set(next: boolean): void; loaded: boolean; override: boolean | undefined };

/** One Advanced features switch: it starts at the Settings value and, once changed, overrides it for this launch. */
function useFeatureToggle(initial: boolean | null): FeatureToggle {
  const [value, setValue] = useState(true);
  const touched = useRef(false);
  useEffect(() => { if (initial !== null && !touched.current) setValue(initial); }, [initial]);
  // Only a choice that differs from the Settings default becomes this launch's override.
  const base = initial ?? true;
  return { value, loaded: initial !== null, override: value === base ? undefined : value, set: (next) => { touched.current = true; setValue(next); } };
}

/**
 * The Advanced features switches of New Task and New Agent, from one settings.get: Proactive Data
 * Extraction (KAI-103, `capture.enabled`) and Live agent status (KAI-104, `activity.enabled`).
 */
export function useLaunchFeatures(bridge: KairosBridge): { extraction: FeatureToggle; activity: FeatureToggle; permissions: Record<PermissionProvider, PermissionMode> | null } {
  const [defaults, setDefaults] = useState<{ extraction: boolean; activity: boolean; permissions: Record<PermissionProvider, PermissionMode> | null } | null>(null);
  useEffect(() => {
    const run = { live: true };
    loadCoreSettings(bridge)
      .then((view) => {
        if (!run.live) return;
        const permissions = Object.fromEntries(PERMISSION_PROVIDERS.map((p) => [p, permissionSetting(view.settings, p)])) as Record<PermissionProvider, PermissionMode>;
        setDefaults({ extraction: view.settings["capture.enabled"], activity: activityEnabled(view.settings), permissions });
      })
      .catch(() => { if (run.live) setDefaults({ extraction: true, activity: true, permissions: null }); });
    return () => { run.live = false; };
  }, [bridge]);
  return { extraction: useFeatureToggle(defaults?.extraction ?? null), activity: useFeatureToggle(defaults?.activity ?? null), permissions: defaults?.permissions ?? null };
}

/** KAI-103's single-switch hook, kept for callers that only need extraction. */
export function useProactiveExtraction(bridge: KairosBridge): FeatureToggle {
  return useLaunchFeatures(bridge).extraction;
}

export const LIVE_STATUS_HELP = "Each prompt updates the agent's one-phrase status in its task card.";

export function AdvancedFeatures(props: { extraction: { value: boolean; set(next: boolean): void }; activity?: { value: boolean; set(next: boolean): void } | undefined; disabled?: boolean; subject: "agent" | "task" }) {
  return (
    <details className="fq-advanced">
      <summary>Advanced features</summary>
      <label className="fq-toggle">
        <input type="checkbox" aria-label="Proactive Data Extraction" checked={props.extraction.value} onChange={(e) => props.extraction.set(e.target.checked)} disabled={props.disabled} />
        <span>Proactive Data Extraction</span>
      </label>
      <small className="muted">Saves lasting preferences and deferred requirements from this {props.subject}&apos;s prompts to user, project, or task data. The default comes from Settings.</small>
      {props.activity !== undefined ? (
        <>
          <label className="fq-toggle">
            <input type="checkbox" aria-label="Live agent status" checked={props.activity.value} onChange={(e) => props.activity?.set(e.target.checked)} disabled={props.disabled} />
            <span>Live agent status</span>
          </label>
          <small className="muted">{LIVE_STATUS_HELP} The default comes from Settings.</small>
        </>
      ) : null}
    </details>
  );
}


// KAI-091 lane 10: mounts the command registry and the Cmd+K palette (M14 focus rules B).
// One keydown listener in the capture phase sees each key first. A key that is an enabled
// reserved shortcut runs its command and stops there; every other key, and a reserved one
// whose command is disabled, continues untouched to the focused element, so a focused
// terminal receives it. Nothing here moves focus except a user's command: opening the
// palette focuses its field, and closing it returns focus to where it was.
import { isAppProject } from "@kairos/domain/project-rules";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import type { ListModel, ListState } from "../load.js";
import { NewTaskSheet } from "../queue/Sheets.js";
import type { WorkbenchController } from "../workbench/controller.js";
import type { TaskMapView } from "../taskmap/model.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { defaultTitle } from "../workbench/panels.js";
import { appRegistry, commandTitle, type AppActions, type FocusContext } from "./app-commands.js";
import { readFocusContext } from "./focus.js";
import { detectPlatform, formatShortcut, SWALLOWED_WHEN_DISABLED, type Platform } from "./keyboard.js";
import { Palette } from "./Palette.js";
import { agentLabel, paletteItems, type PaletteItem, type PalettePanel, type PaletteTask } from "./palette-model.js";

export type CommandHostProps = {
  bridge: KairosBridge;
  model: ListModel;
  controller: WorkbenchController;
  intents: WorkbenchIntents;
  listState: ListState;
  toggleRail: () => void;
  toggleInspector: () => void;
  /** KAI-127: opens the Settings page (⌘, and "Settings…" in the palette). Without it the command does nothing. */
  openSettings?: () => void;
  /** KAI-130: opens a task map view over the workbench. Without it the palette offers no task map commands. */
  openTaskMap?: (view: TaskMapView) => void;
  /** KAI-128: the Schedule page is open; the palette then offers Close schedule. */
  scheduleOpen?: boolean;
  /** KAI-128: opens or closes the Schedule page. Without it the palette offers no schedule commands. */
  toggleSchedule?: () => void;
  /** KAI-130 QChat port: Queue chat is open beside the queue; the palette then offers Close Queue chat. */
  qchatSideOpen?: boolean;
  /** KAI-130 QChat port: opens or closes the Queue chat side panel. Without it the palette offers no Queue chat command. */
  toggleQChat?: () => void;
};

const PANEL_KIND_LABELS: Readonly<Record<string, string>> = { agent: "Terminal", document: "Document", editor: "Editor", files: "Files", evidence: "Evidence", placeholder: "Placeholder", welcome: "Welcome" };

/** Open panels with readable titles (an agent panel shows the agent's label) and where they belong. */
export function panelEntries(controller: Pick<WorkbenchController, "openPanels">, state: Pick<ListState, "tasks">): PalettePanel[] {
  const agents = new Map(state.tasks.flatMap((task) => (task.agents ?? []).map((agent) => [agent.agent_id, agent] as const)));
  const taskName = (taskId: string) => { const task = state.tasks.find((t) => t.task_id === taskId); return task === undefined ? null : task.key ?? task.title; };
  return controller.openPanels().map((panel) => {
    const params = panel.params;
    const agent = params.kind === "agent" ? agents.get(params.agentId) : undefined;
    const kind = PANEL_KIND_LABELS[panel.kind] ?? panel.kind;
    const root = params.kind === "document" || params.kind === "editor" || params.kind === "files" ? params.root : null;
    const owner = root?.kind === "task" ? taskName(root.task_id) : params.kind === "evidence" ? taskName(params.taskId)
      : root?.kind === "workspace" ? (agents.has(root.agent_id) ? agentLabel(agents.get(root.agent_id)!) : null) : null;
    return { id: panel.id, kind: panel.kind, title: agent !== undefined ? agentLabel(agent) : defaultTitle(params), detail: owner === null ? kind : `${kind} in ${owner}` };
  });
}

type PaletteState = { ctx: FocusContext; items: PaletteItem[] } | null;

/**
 * The host's non-React half: the registry, the keydown context, and the focus to return
 * to. Its mutable fields live in this closure, not in React refs, and React state changes
 * only through the two setters it is given.
 */
export function createCommandHub(deps: {
  controller: WorkbenchController;
  intents: WorkbenchIntents;
  platform: Platform;
  setPalette: (state: PaletteState) => void;
  setNewTask: (open: boolean) => void;
  /** KAI-119: the host's window API; without it the compact queue command is not registered. */
  windows?: KairosBridge["windows"];
}) {
  const { controller, intents, platform } = deps;
  let props: CommandHostProps | null = null;
  let paletteOpen = false;
  let returnFocus: HTMLElement | null = null;

  const context = (): FocusContext => ({
    ...readFocusContext({
      activePanelId: controller.current.activePanelId,
      paletteOpen,
      hasProject: props?.listState.selectedProjectId != null,
    }),
    appScope: isAppProject(props?.listState.selectedProjectId), // KAI-187
    scheduleOpen: props?.scheduleOpen === true, // KAI-128
    qchatSideOpen: props?.qchatSideOpen === true, // KAI-130 QChat port
  });
  const rememberFocus = () => {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
  };
  const restoreFocus = () => {
    const target = returnFocus;
    returnFocus = null;
    if (target !== null && target.isConnected) target.focus({ preventScroll: true });
  };
  const closePalette = () => { paletteOpen = false; deps.setPalette(null); restoreFocus(); };

  const actions: AppActions = {
    togglePalette: () => {
      if (paletteOpen) { closePalette(); return; }
      const ctx = { ...context(), paletteOpen: false };
      rememberFocus();
      paletteOpen = true;
      deps.setPalette({ ctx, items: snapshotItems(ctx) });
    },
    setMode: (mode) => intents.setMode(mode),
    newTask: () => {
      // From the palette, the focus to return to was saved when it opened.
      if (!paletteOpen) rememberFocus();
      deps.setNewTask(true);
    },
    toggleRail: () => props?.toggleRail(),
    closePanel: (panelId) => controller.closePanel(panelId),
    resetLayout: () => controller.resetLayout(),
    toggleInspector: () => props?.toggleInspector(),
    ...(deps.windows === undefined ? {} : { openCompactQueue: () => { void deps.windows?.openCompactQueue().catch(() => {}); } }),
    // KAI-110 lane 4. KAI-127: through the intent when there is one, so it also closes Settings.
    openProcess: () => (intents.openDevelopment !== undefined ? intents.openDevelopment() : controller.openDevelopment()),
    openSettings: () => props?.openSettings?.(), // KAI-127
    openTaskMap: (view) => props?.openTaskMap?.(view), // KAI-130
    toggleSchedule: () => props?.toggleSchedule?.(), // KAI-128
    toggleQChat: () => props?.toggleQChat?.(), // KAI-130 QChat port
  };
  const registry = appRegistry(actions);

  const snapshotItems = (ctx: FocusContext): PaletteItem[] => {
    const tasks = props?.listState.tasks ?? [];
    return paletteItems({
      commands: registry.list().filter((spec) => spec.id !== "palette.toggle").map((spec) => ({
        id: spec.id, title: commandTitle(spec, ctx), ...(spec.group === undefined ? {} : { group: spec.group }),
        ...(spec.keywords === undefined ? {} : { keywords: spec.keywords }),
        ...(spec.shortcut === undefined ? {} : { shortcut: formatShortcut(spec.shortcut, platform) }),
        enabled: spec.enabled?.(ctx) ?? true, run: () => { spec.run(ctx); },
      })),
      tasks: tasks as readonly PaletteTask[],
      panels: panelEntries(controller, { tasks }),
      activePanelId: ctx.activePanelId,
      openPlan: (task) => intents.openDocument({ kind: "task", task_id: task.task_id }, "plan.md", `${task.key ?? task.title} plan`),
      openAgent: (agentId) => intents.openAgent(agentId),
      focusPanel: (panelId) => controller.focusPanel(panelId),
    });
  };

  return {
    registry,
    update(next: CommandHostProps) { props = next; },
    /**
     * The keyboard contract: an enabled reserved shortcut runs and the key stops; a disabled
     * one passes, except Cmd+W, which is always swallowed (SWALLOWED_WHEN_DISABLED); any
     * other key is never touched.
     */
    onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return; // Someone earlier claimed it.
      const spec = registry.matchKey(event, platform); // No match: the focused element (a terminal, an editor) gets the key.
      if (spec === null) return;
      const ctx = context();
      const enabled = spec.enabled?.(ctx) ?? true;
      if (!enabled && !SWALLOWED_WHEN_DISABLED.has(spec.id)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!enabled || (event.repeat && spec.id === "palette.toggle")) return;
      spec.run(ctx);
    },
    closePalette,
    /** A palette pick: close and give focus back first, so a command that opens a panel can move focus itself. */
    runItem(item: PaletteItem) {
      const target = returnFocus;
      closePalette();
      returnFocus = target; // New Task returns focus here when its sheet closes.
      item.run();
    },
    closeNewTask() { deps.setNewTask(false); restoreFocus(); },
  };
}

export function CommandHost(props: CommandHostProps) {
  const { bridge, model, controller, intents, listState } = props;
  const platform = useMemo(() => detectPlatform(), []);
  const [palette, setPalette] = useState<PaletteState>(null);
  const [newTask, setNewTask] = useState(false);
  const windows = bridge.windows;
  const hub = useMemo(() => createCommandHub({ controller, intents, platform, setPalette, setNewTask, ...(windows === undefined ? {} : { windows }) }), [controller, intents, platform, windows]);
  useLayoutEffect(() => { hub.update(props); });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => hub.onKeyDown(event);
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [hub]);

  const projectId = listState.selectedProjectId;
  const project = listState.projects.find((p) => p.project_id === projectId) ?? null;

  return (
    <>
      {palette !== null ? <Palette items={palette.items} onRun={hub.runItem} onClose={hub.closePalette} /> : null}
      {newTask && project !== null ? (
        <NewTaskSheet bridge={bridge} model={model} projectId={project.project_id} projectName={project.name} onClose={hub.closeNewTask} onLaunched={(id) => intents.openAgent(id)} />
      ) : null}
    </>
  );
}

// KAI-091 lane 10: the app's commands and their enabled rules. The host supplies actions
// and reads a FocusContext at keydown (or when the palette opened); this file only decides.
// Rules (M14 focus rules, decision B): app shortcuts wait while a modal sheet is open;
// while the palette is open only Cmd+K (close) is live; Cmd+W closes a panel only when
// the focused panel is not a terminal, or that terminal does not hold the input lease.
import { RESERVED_SHORTCUTS } from "./keyboard.js";
import { CommandRegistry, type CommandSpec } from "./registry.js";
import type { TaskMapView } from "../taskmap/model.js";
import type { WorkMode } from "../workbench/intents.js";

export type FocusContext = {
  /** Keyboard focus is inside a terminal view. */
  terminalFocused: boolean;
  /** That terminal holds the writer lease, so its keys reach the agent's PTY. */
  terminalHasLease: boolean;
  /** The workbench's active panel, if any. */
  activePanelId: string | null;
  /** A modal sheet (New Task, New Project) is open. */
  modalOpen: boolean;
  paletteOpen: boolean;
  /** A project is selected, so New Task has somewhere to go. */
  hasProject: boolean;
  /** KAI-187: the shown project is All, which spans every project and has no development process. */
  appScope?: boolean;
  /** KAI-128: the Schedule page is open, so the palette offers Close schedule instead of Open schedule. */
  scheduleOpen?: boolean;
  /** KAI-130 QChat port: Queue chat is open beside the queue, so the palette offers Close Queue chat. */
  qchatSideOpen?: boolean;
};

export const IDLE_CONTEXT: FocusContext = { terminalFocused: false, terminalHasLease: false, activePanelId: null, modalOpen: false, paletteOpen: false, hasProject: false };

export type AppActions = {
  togglePalette(): void;
  setMode(mode: WorkMode): void;
  newTask(): void;
  toggleRail(): void;
  closePanel(panelId: string): void;
  resetLayout(): void;
  toggleInspector(): void;
  /** KAI-119 (outline 3.4): open the compact queue window. Absent on hosts without windows. */
  openCompactQueue?(): void;
  /** KAI-110 lane 4: opens the full-screen Process view of the selected project. */
  openProcess?(): void;
  /** KAI-127: opens the Settings page over the workbench (⌘,, the macOS convention). */
  openSettings?(): void;
  /** KAI-130: opens a task map view (dependency tree, Kanban board, grid list, board by device) over the workbench. */
  openTaskMap?(view: TaskMapView): void;
  /** KAI-128: opens or closes the Schedule page (Focus Queue's toggleSchedule). */
  toggleSchedule?(): void;
  /** KAI-130 QChat port: opens or closes the Queue chat side panel (Focus Queue's side-by-side Queue chat). */
  toggleQChat?(): void;
};

const TASK_MAP_COMMANDS: readonly { view: TaskMapView; title: string; keywords: string }[] = [
  { view: "tree", title: "Show dependency tree", keywords: "task map graph dependencies waits on prerequisites" },
  { view: "board", title: "Show Kanban board", keywords: "task map columns status board" },
  { view: "grid", title: "Show task grid", keywords: "task map grid list cards" },
  { view: "devices", title: "Show tasks by device", keywords: "task map kanban board devices macs cluster nodes computers hosts" },
];

const free = (ctx: FocusContext): boolean => !ctx.modalOpen && !ctx.paletteOpen;

/** Cmd+W's rule: a panel is active, and keyboard focus is not in a terminal that holds input. */
export const canClosePanel = (ctx: FocusContext): boolean => ctx.activePanelId !== null && !ctx.modalOpen && !(ctx.terminalFocused && ctx.terminalHasLease);

const MODE_COMMANDS: readonly { mode: WorkMode; title: string }[] = [
  { mode: "supervise", title: "Supervise mode" },
  { mode: "review", title: "Review mode" },
  { mode: "prototype", title: "Prototype mode" },
];

export function appCommands(actions: AppActions): CommandSpec<FocusContext>[] {
  return [
    { id: "palette.toggle", title: "Command palette", group: "General", shortcut: RESERVED_SHORTCUTS["palette.toggle"]!, enabled: (ctx) => !ctx.modalOpen, run: () => actions.togglePalette() },
    ...MODE_COMMANDS.map(({ mode, title }): CommandSpec<FocusContext> => ({
      id: `mode.${mode}`, title, group: "Layout", keywords: "work mode layout template", shortcut: RESERVED_SHORTCUTS[`mode.${mode}`]!,
      enabled: free, run: () => actions.setMode(mode),
    })),
    { id: "task.new", title: "New task", group: "Task", keywords: "create add", shortcut: RESERVED_SHORTCUTS["task.new"]!, enabled: (ctx) => free(ctx) && ctx.hasProject, run: () => actions.newTask() },
    { id: "rail.toggle", title: "Toggle queue rail", group: "View", keywords: "sidebar hide show tasks", shortcut: RESERVED_SHORTCUTS["rail.toggle"]!, enabled: free, run: () => actions.toggleRail() },
    {
      id: "panel.close", title: "Close panel", group: "View", keywords: "detach tab", shortcut: RESERVED_SHORTCUTS["panel.close"]!,
      enabled: (ctx) => canClosePanel(ctx) && !ctx.paletteOpen, run: (ctx) => { if (ctx.activePanelId !== null) actions.closePanel(ctx.activePanelId); },
    },
    { id: "layout.reset", title: "Reset layout", group: "Layout", keywords: "template default", enabled: free, run: () => actions.resetLayout() },
    { id: "inspector.toggle", title: "Toggle inspector", group: "View", keywords: "details side", enabled: free, run: () => actions.toggleInspector() },
    ...(actions.openCompactQueue === undefined ? [] : [
      { id: "queue.compact", title: "Open compact queue window", group: "View", keywords: "mini floating always on top window queue", enabled: free, run: () => actions.openCompactQueue?.() } satisfies CommandSpec<FocusContext>,
    ]),
    { id: "process.open", title: "Open Process view (experimental)", group: "View", keywords: "development process phase steps modules full screen", shortcut: RESERVED_SHORTCUTS["process.open"]!,
      enabled: (ctx) => free(ctx) && ctx.hasProject && ctx.appScope !== true, run: () => actions.openProcess?.() },
    ...(actions.openTaskMap === undefined ? [] : TASK_MAP_COMMANDS.map(({ view, title, keywords }): CommandSpec<FocusContext> => ({
      id: `taskmap.${view}`, title, group: "View", keywords, enabled: (ctx) => free(ctx) && ctx.hasProject, run: () => actions.openTaskMap?.(view),
    }))),
    // KAI-128: Focus Queue's Schedule row toggles the timeline; the palette names the way it goes
    // (commandTitle: "Open schedule", or "Close schedule" while the page is open).
    ...(actions.toggleSchedule === undefined ? [] : [
      { id: "schedule.toggle", title: "Open schedule", group: "View", keywords: "timeline scheduled launches timers repeats resumes reports retime close",
        enabled: free, run: () => actions.toggleSchedule?.() } satisfies CommandSpec<FocusContext>,
    ]),
    ...(actions.toggleQChat === undefined ? [] : [
      { id: "qchat.toggle", title: "Open Queue chat", group: "View", keywords: "qchat chat orchestrator agent ask side panel close",
        enabled: free, run: () => actions.toggleQChat?.() } satisfies CommandSpec<FocusContext>,
    ]),
    { id: "settings.open", title: "Settings…", group: "General", keywords: "preferences options configure permissions default agent placement appearance",
      shortcut: RESERVED_SHORTCUTS["settings.open"]!, enabled: free, run: () => actions.openSettings?.() },
  ];
}

/** A command's title as the palette shows it in this context: a toggle names the way it goes. */
export function commandTitle(spec: Pick<CommandSpec<FocusContext>, "id" | "title">, ctx: FocusContext): string {
  if (spec.id === "schedule.toggle") return ctx.scheduleOpen === true ? "Close schedule" : "Open schedule";
  if (spec.id === "qchat.toggle") return ctx.qchatSideOpen === true ? "Close Queue chat" : "Open Queue chat";
  return spec.title;
}

export function appRegistry(actions: AppActions): CommandRegistry<FocusContext> {
  const registry = new CommandRegistry<FocusContext>();
  for (const spec of appCommands(actions)) registry.register(spec);
  return registry;
}

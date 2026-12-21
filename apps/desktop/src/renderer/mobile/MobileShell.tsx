// The mobile layout: one screen at a time with a bottom tab bar, one tab per
// desktop viewer (parity.ts). App.tsx renders it in place of the sidebar and
// agent pane when chooseLayout() answers "mobile". Selection state (the open
// agent) is the same state the desktop layout keeps, owned by App.
// KAI-186 (the maintainer, 2026-12-10): five tabs. Files became Review (the selected task's changes, then
// the file browser); the old Review and the Process tabs are gone. On the Agent tab a pinch in shows
// the task's sessions (SessionGrid), and the Orchestrator opens from there read-only.
// KAI-158 (the maintainer, 2026-12-18): no top bar on the Agent tab, whose screens name their task
// themselves, and the Settings gear is on the Tasks tab only.
import { useRef, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { useListState } from "../hooks.js";
import type { ListModel } from "../load.js";
import type { TerminalViewHandle } from "../TerminalView.js";
import { AgentScreen } from "./AgentScreen.js";
import { GearIcon, ScheduleIcon, TabIcon } from "./common.js";
import { demoMessage } from "./demo-bridge.js";
import type { DraftData } from "./draft-sources.js";
import type { MobileTab } from "./parity.js";
import { PlansScreen } from "./PlansScreen.js";
import { PrototypeScreen } from "./PrototypeScreen.js";
import { ReviewScreen } from "./ReviewScreen.js";
import { sessionTaskOf } from "./review-model.js";
import { OrchestratorView, SessionGrid } from "./SessionGrid.js";
import { SettingsScreen, type ConnectionInfo } from "./SettingsScreen.js";
import { ScheduleScreen } from "./ScheduleScreen.js";
import { accessReason, allows, useDeviceAccess } from "./device-access.js";
import { scheduleModelFor } from "../schedule/model.js";
import { useScheduleSnapshot } from "../schedule/entry.js";
import { openAttentionCount, openAttentionTone, TasksScreen } from "./TasksScreen.js";

const TAB_KEY = "kairos.mobileTab";

export const MOBILE_TABS: readonly { tab: MobileTab; label: string }[] = [
  { tab: "tasks", label: "Tasks" },
  { tab: "agent", label: "Agent" },
  { tab: "review", label: "Review" },
  { tab: "plans", label: "Plans" },
  { tab: "prototype", label: "Prototype" },
];

function rememberedTab(): MobileTab {
  try {
    const stored = globalThis.localStorage?.getItem(TAB_KEY);
    const saved = stored === "files" ? "review" : stored; // KAI-186: Files became Review.
    return MOBILE_TABS.some((t) => t.tab === saved) ? (saved as MobileTab) : "tasks";
  } catch {
    return "tasks";
  }
}

export function MobileShell(props: {
  bridge: KairosBridge;
  model: ListModel;
  selectedAgentId: string | null;
  onOpenAgent: (agentId: string) => void;
  onCloseAgent: () => void;
  onTerminalHandle?: (handle: TerminalViewHandle | null) => void;
  /** Draft-screen data; the demo build passes demoDrafts(). */
  drafts: DraftData;
  /** True on the demo bridge: actions are disabled and a banner says so. */
  demo: boolean;
  initialTab?: MobileTab;
  /** Settings > Connection: the native app's pairing and link; null elsewhere (KAI-111). */
  connection?: ConnectionInfo | null;
  initialSettings?: boolean;
  /** KAI-128: open on the Schedule screen (tests). */
  initialSchedule?: boolean;
  /** KAI-186: open the Agent tab on its session grid (tests). */
  initialSessions?: boolean;
}) {
  const state = useListState(props.model);
  const [tab, setTabState] = useState<MobileTab>(() => props.initialTab ?? rememberedTab());
  const [settings, setSettings] = useState(props.initialSettings === true);
  // KAI-128: the Schedule screen opens from the Tasks tab's top-bar button, over the Tasks tab.
  const [scheduleShown, setSchedule] = useState(props.initialSchedule === true);
  const scheduleModel = scheduleModelFor(props.bridge);
  const scheduleSnap = useScheduleSnapshot(scheduleModel);
  const device = useDeviceAccess(props.bridge);
  // KAI-114: View Context on a task card opens Plans for that task.
  const [contextTaskId, setContextTaskId] = useState<string | null>(null);
  const bodyRef = useRef<HTMLElement>(null);
  // KAI-186: the Agent tab's session grid, or a task's Orchestrator opened from it.
  const [sessions, setSessions] = useState<{ kind: "grid" } | { kind: "orchestrator"; key: string } | null>(props.initialSessions === true ? { kind: "grid" } : null);
  const setTab = (next: MobileTab) => {
    setSettings(false);
    setSchedule(false);
    setSessions(null);
    // KAI-122: every tab opens at its top, so leaving the agent view resets it.
    if (next !== tab && bodyRef.current !== null) bodyRef.current.scrollTop = 0;
    setTabState(next);
    try { globalThis.localStorage?.setItem(TAB_KEY, next); } catch { /* A lost tab only reopens Tasks. */ }
  };
  const project = state.projects.find((p) => p.project_id === state.selectedProjectId)?.name ?? "Kairos";
  // KAI-114: the project name is the project switcher (a native picker), on every tab with a top bar.
  const canSwitch = state.projects.length > 1 && !settings;
  const attention = openAttentionCount(props.model);
  const attentionTone = openAttentionTone(props.model); // KAI-127: the Tasks badge's color
  const badges: Partial<Record<MobileTab, number>> = { tasks: attention };
  const sessionTask = sessionTaskOf(state.tasks, props.selectedAgentId);
  const libraryTask = (contextTaskId !== null && state.tasks.some((t) => t.task_id === contextTaskId) ? contextTaskId : null) ?? (state.tasks.find((t) => t.agents?.some((a) => a.agent_id === props.selectedAgentId)) ?? state.tasks[0])?.task_id ?? null; // KAI-115
  const schedule = scheduleShown && !settings && tab === "tasks";
  const shownSessions = tab === "agent" && !settings && sessionTask !== null ? sessions : null;
  const title = settings ? "Settings" : schedule ? "Schedule" : MOBILE_TABS.find((t) => t.tab === tab)?.label ?? "";

  let screen;
  if (settings) screen = <SettingsScreen connection={props.connection ?? null} bridge={props.demo ? null : props.bridge} model={props.model} onClose={() => setSettings(false)} />;
  else if (schedule) screen = <ScheduleScreen bridge={props.bridge} actionsEnabled={!props.demo && allows(device, "operate")} actionsNote={accessReason(device, "operate", "Cancelling a schedule")} />;
  else switch (tab) {
    case "tasks":
      screen = <TasksScreen bridge={props.bridge} model={props.model} selectedAgentId={props.selectedAgentId} onOpenAgent={(id) => { setContextTaskId(null); props.onOpenAgent(id); setTab("agent"); }}
        onOpenContext={(taskId) => { setContextTaskId(taskId); setTab("plans"); }} />;
      break;
    case "agent":
      if (shownSessions?.kind === "grid" && sessionTask !== null) {
        screen = <SessionGrid bridge={props.bridge} model={props.model} task={sessionTask} currentAgentId={props.selectedAgentId} onClose={() => setSessions(null)}
          onOpenAgent={(id) => { setSessions(null); props.onOpenAgent(id); }} onOpenOrchestrator={(key) => setSessions({ kind: "orchestrator", key })} />;
      } else if (shownSessions?.kind === "orchestrator" && sessionTask !== null) {
        screen = <OrchestratorView bridge={props.bridge} taskKey={shownSessions.key} taskTitle={sessionTask.title} onBack={() => setSessions({ kind: "grid" })} />;
      } else {
        screen = <AgentScreen bridge={props.bridge} model={props.model} agentId={props.selectedAgentId} onBack={() => setTab("tasks")}
          onClose={() => { props.onCloseAgent(); setTab("tasks"); }} {...(props.onTerminalHandle === undefined ? {} : { onTerminalHandle: props.onTerminalHandle })}
          {...(sessionTask === null ? {} : { onZoomOut: () => setSessions({ kind: "grid" }) })} />;
      }
      break;
    case "review":
      screen = <ReviewScreen bridge={props.bridge} model={props.model} selectedAgentId={props.selectedAgentId} files={props.drafts.files} fileContents={props.drafts.fileContents} />;
      break;
    case "plans":
      // KAI-115: the library reads live for the open agent's task (else the first task) off the demo bridge.
      // KAI-156 lane D: Outputs reads the same task; the demo bridge answers it with demo files.
      screen = <PlansScreen plans={props.drafts.plans} evidence={props.drafts.evidence} library={props.drafts.library} live={props.demo || libraryTask === null ? null : { bridge: props.bridge, taskId: libraryTask }}
        outputs={libraryTask === null ? null : { bridge: props.bridge, taskId: libraryTask }} />;
      break;
    case "prototype":
      // KAI-119: the paired gateway serves the editable canvas frame.
      screen = <PrototypeScreen sessions={props.drafts.canvases} actionsEnabled={!props.demo} {...(props.demo ? {} : { bridge: props.bridge, gatewayOrigin: props.connection?.paired?.gateway ?? null })} />;
      break;
  }

  return (
    <div className="m-shell" data-tab={settings ? "settings" : tab}>
      {tab === "agent" && !settings ? null : <header className="m-top">
        <span className="m-top-title">{title}</span>
        {canSwitch ? (
          <label className="m-top-project m-project-picker">
            <span className="m-project-name">{project}</span>
            <svg className="m-project-caret" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" /></svg>
            <select aria-label={`Project: ${project}`} value={state.selectedProjectId ?? ""} onChange={(e) => void props.model.selectProject(e.target.value)}>
              {state.projects.map((p) => <option key={p.project_id} value={p.project_id}>{p.name}</option>)}
            </select>
          </label>
        ) : <span className="m-top-project">{project}</span>}
        {props.demo ? <span className="m-pill warn">Demo</span> : null}
        {tab === "tasks" && !settings ? (
          <button className={schedule ? "m-top-gear m-top-schedule on" : "m-top-gear m-top-schedule"} aria-pressed={schedule}
            aria-label={schedule ? "Close schedule" : `Open schedule, ${scheduleSnap.scheduledCount} scheduled`} onClick={() => setSchedule((v) => !v)}>
            <ScheduleIcon />
            {scheduleSnap.scheduledCount > 0 ? <span className="m-top-count">{scheduleSnap.scheduledCount}</span> : null}
          </button>
        ) : null}
        {tab === "tasks" || settings ? (
          <button className={settings ? "m-top-gear on" : "m-top-gear"} aria-label={settings ? "Close settings" : "Settings"} aria-pressed={settings} onClick={() => setSettings((v) => !v)}>
            <GearIcon />
          </button>
        ) : null}
      </header>}
      {props.demo && (tab === "tasks" || tab === "agent") && !settings && !schedule ? <div className="m-demo">{demoMessage()}</div> : null}
      <main className="m-body" ref={bodyRef}>{screen}</main>
      <nav className="m-tabs" aria-label="Views">
        {MOBILE_TABS.map((t) => (
          <button key={t.tab} className={t.tab === tab && !settings ? "on" : ""} aria-current={t.tab === tab && !settings ? "page" : undefined} onClick={() => { if (t.tab === tab) setSchedule(false); setTab(t.tab); }}>
            <TabIcon tab={t.tab} />
            <span>{t.label}</span>
            {(badges[t.tab] ?? 0) > 0 ? <span className={t.tab === "tasks" && attentionTone !== null ? `m-badge tone-${attentionTone}` : "m-badge"}>{badges[t.tab]}</span> : null}
          </button>
        ))}
      </nav>
    </div>
  );
}

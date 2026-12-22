// Desktop-to-mobile parity map. Every desktop viewer has one mobile screen,
// and a change to either side updates the other in the same commit
// (developer guide "Mobile parity"). test/mobile-parity.test.mjs fails when a
// renderer view file is missing from this map or a listed file is missing.
//
// status:
//   live  - the mobile screen reads real data through the bridge.
//   draft - the desktop viewer is not built yet; the mobile screen renders
//           demo data from mobile/demo-data.ts through the same view props a
//           real source will fill. Replace the draft source when the desktop
//           viewer lands, and flip the row to live.
export type ParityRow = {
  /** Master plan module that owns the viewer. */
  module: "M15" | "M16" | "M17" | "M18" | "M19" | "M20" | "review" | "development" | "schedule";
  viewer: string;
  /** Desktop view files under src/renderer, or [] while the desktop viewer is unbuilt. */
  desktop: string[];
  /** Mobile screen file under src/renderer/mobile. */
  mobile: string;
  /** Bottom-tab ID in MobileShell. */
  tab: MobileTab;
  status: "live" | "draft";
};

// KAI-186 (the maintainer, 2026-12-10): Files became Review (changes first, then the file browser); the
// old Review tab (completion cards) and the Process tab are gone.
export type MobileTab = "tasks" | "agent" | "review" | "plans" | "prototype";

export const MOBILE_PARITY: readonly ParityRow[] = [
  { module: "M16", viewer: "Sidebar task tracker", desktop: ["Sidebar.tsx", "queue/CompactQueue.tsx"], mobile: "TasksScreen.tsx", tab: "tasks", status: "live" },
  { module: "M20", viewer: "Attention surfaces (badges, host banner)", desktop: ["Sidebar.tsx", "AgentPane.tsx"], mobile: "TasksScreen.tsx", tab: "tasks", status: "live" },
  { module: "M15", viewer: "Agent pane and terminal", desktop: ["AgentPane.tsx", "TerminalView.tsx"], mobile: "AgentScreen.tsx", tab: "agent", status: "live" },
  // KAI-186: the Agent tab's pinch-out grid, a task's sessions (Orchestrator included) as previews.
  { module: "M15", viewer: "Supervise (a task's sessions side by side)", desktop: ["supervise/SupervisePanel.tsx"], mobile: "SessionGrid.tsx", tab: "agent", status: "live" },
  { module: "M17", viewer: "File browser and editor", desktop: [], mobile: "FilesScreen.tsx", tab: "review", status: "draft" },
  { module: "M18", viewer: "Plan, evidence, and library viewers", desktop: [], mobile: "PlansScreen.tsx", tab: "plans", status: "draft" },
  { module: "M19", viewer: "Prototype canvas", desktop: ["canvas/CanvasPanel.tsx"], mobile: "PrototypeScreen.tsx", tab: "prototype", status: "live" },
  // KAI-186: Review mode's Changes and Diff panels: the selected task's changed files and diffs (file.diff).
  { module: "review", viewer: "Review mode (changed files, diff)", desktop: ["review/ChangesPanel.tsx", "review/DiffPanel.tsx"], mobile: "ReviewScreen.tsx", tab: "review", status: "live" },
  // KAI-128: Focus Queue's Schedule. The phone reaches it from the Tasks tab's top-bar button, not a
  // bottom tab, so its row's tab is "tasks".
  { module: "schedule", viewer: "Schedule", desktop: ["schedule/SchedulePage.tsx"], mobile: "ScheduleScreen.tsx", tab: "tasks", status: "live" },
];

/**
 * Renderer files that are not viewers of their own: entry points, the layout
 * switch, and parts both layouts reuse unchanged. A file listed here needs no
 * mobile row, so add one only when the mobile shell imports it as is.
 */
export const SHARED_VIEW_FILES: readonly string[] = [
  "main.tsx", // entry
  "App.tsx", // picks the layout
  "StatusMarker.tsx", // status feedback popover; the mobile shell reuses it through AgentPane
  "agent-notices.tsx", // KAI-240: why messages do not reach an agent; AgentScreen and SessionGrid import it
  "terminal-link.tsx", // The prompt of a link clicked in a terminal; TerminalView renders it on both
  "agent-role.tsx", // KAI-236: the orchestrator's icon; AgentRow shows it read-only on the phone's task cards
  "peer-host.tsx", // KAI-193 L5: another Mac's host badge; AgentRow (phone task cards) and mobile/AgentScreen import it
  "device-origin.tsx", // KAI-300: the device each agent runs on; AgentRow (phone task cards) and Supervise import it
];

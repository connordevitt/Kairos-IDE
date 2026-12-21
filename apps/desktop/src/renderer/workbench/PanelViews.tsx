// The workbench panel kinds as React components (M14 panel registry). Each
// receives HostPanelProps from WorkbenchHost; none imports Dockview.
import { useCallback, useEffect, useSyncExternalStore, type ComponentType } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { useBridge } from "../bridge.js";
import { AgentPane } from "../AgentPane.js";
import { DocsPanel, EditorPanel, FileTreePanel } from "../files/index.js";
import { DocumentPanel, EvidencePanel, LibraryPanel } from "../viewers/index.js";
import { BranchPanel, ChangesPanel, DiffPanel } from "../review/index.js";
import type { TerminalViewHandle } from "../TerminalView.js";
import { useWorkbenchIntents } from "./intents.js";
import { MODE_LABELS } from "./modes.js";
import type { HostPanelProps } from "./panel-props.js";
import { defaultTitle, isMarkdownPath, type PanelKind, type PanelParams } from "./panels.js";
import { useWorkbenchServices } from "./services.js";
import { namedAgentTitle } from "../commands/palette-model.js";
import { taskHandle } from "../queue/queue-view.js";
import type { ListState } from "../load.js";
import { SupervisePanel } from "../supervise/SupervisePanel.js";
import { DevelopmentPanel } from "../development/ProcessView.js"; // KAI-110 lane 4
import { GuidelinePanel, ProjectMapPanel } from "../development/panels.js";
import { CanvasAgentColumn, CanvasPanel, type CanvasAgentColumnArgs } from "../canvas/index.js";
import { VaultManagerPanel, VaultPanel, vaultStoreFor } from "../vault/index.js"; // KAI-298

type Props<K extends PanelParams["kind"]> = HostPanelProps<Extract<PanelParams, { kind: K }>>;

/** A readable agent tab title from the loaded list: task title plus provider. */
export function agentTitle(model: { current: { tasks: { title: string; agents?: { agent_id: string; provider: string }[] }[] } }, agentId: string): string | null {
  for (const task of model.current.tasks) {
    const agent = task.agents?.find((a) => a.agent_id === agentId);
    if (agent !== undefined) return joinDisplayParts([task.title, agent.provider]);
  }
  return null;
}

/** KAI-179: a task's key (or short ID) from the loaded list, open tasks then closed ones; null when the list lacks it. */
export function taskLabel(model: { current: Pick<ListState, "tasks" | "closedTasks"> }, taskId: string): string | null {
  for (const list of [model.current.tasks, model.current.closedTasks ?? []]) {
    const task = list.find((t) => t.task_id === taskId);
    if (task !== undefined) return taskHandle(task);
  }
  return null;
}

/** Re-renders on list changes, so a label appears once the list loads. */
function useTaskLabel(taskId: string | null): string | null {
  const { model } = useWorkbenchServices();
  useSyncExternalStore(useCallback((notify: () => void) => model.subscribe(() => notify()), [model]), () => model.current, () => model.current);
  return taskId === null ? null : taskLabel(model, taskId);
}

function AgentPanel(props: Props<"agent">) {
  const bridge = useBridge();
  const { model, controller, onTerminalHandle } = useWorkbenchServices();
  const { agentId } = props.params;
  const handle = useCallback((h: TerminalViewHandle | null) => onTerminalHandle(agentId, h), [agentId, onTerminalHandle]);
  useEffect(() => () => onTerminalHandle(agentId, null), [agentId, onTerminalHandle]);
  useEffect(() => model.subscribe(() => {
    const title = namedAgentTitle(model.current, agentId) ?? agentTitle(model, agentId); // KAI-091 lane 10: the agent's own title first
    if (title !== null) controller.setTitle(props.panelId, title);
  }), [model, controller, agentId, props.panelId]);
  // "Close view" detaches: the panel closes and the session keeps running (M14 decision C).
  return (
    <div className="wb-fill wb-agent">
      <AgentPane bridge={bridge} agentId={agentId} loads={model} visible={props.visible} active={props.active} onTerminalHandle={handle} onClose={() => controller.closePanel(props.panelId)} />
    </div>
  );
}

// KAI-181 (the maintainer, 2026-12-10): a Markdown file is one panel, as in Obsidian: Reading,
// Live Preview, and Source views over one editor session (files/EditorPanel.tsx).
function DocumentView(props: Props<"document">) {
  if (isMarkdownPath(props.params.path)) return <EditorView {...(props as unknown as Props<"editor">)} />;
  return <DocumentPanel root={props.params.root} path={props.params.path} visible={props.visible} />;
}

function EditorView(props: Props<"editor">) {
  const bridge = useBridge();
  const { controller } = useWorkbenchServices();
  const name = defaultTitle(props.params);
  const onDirtyChange = useCallback((dirty: boolean) => controller.setTitle(props.panelId, dirty ? `● ${name}` : name), [controller, props.panelId, name]);
  // KAI-183 (the maintainer, 2026-12-14): Markdown opens in Live Preview, editable; ⌘E or the switch shows Reading.
  const initialView = "live";
  return <div className="wb-fill"><EditorPanel bridge={bridge} root={props.params.root} path={props.params.path} onDirtyChange={onDirtyChange} visible={props.visible} initialView={initialView} /></div>;
}

function FilesView(props: Props<"files">) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  return <div className="wb-fill"><FileTreePanel bridge={bridge} root={props.params.root} intents={intents} visible={props.visible} /></div>;
}

function EvidenceView(props: Props<"evidence">) {
  const label = useTaskLabel(props.params.taskId);
  return <EvidencePanel taskId={props.params.taskId} visible={props.visible} {...(label !== null ? { taskLabel: label } : {})} />;
}

// KAI-115: a task's M7 artifact library.
function LibraryView(props: Props<"library">) {
  return <LibraryPanel taskId={props.params.taskId} visible={props.visible} />;
}

// KAI-091 lane 9: Review mode's changed files and per-file diff.
function ChangesView(props: Props<"changes">) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  const { model, controller } = useWorkbenchServices();
  const owner = agentTitle(model, props.params.agentId);
  // KAI-221: the header's "Edit files" toggle is the window's, so every Changes list agrees.
  const editing = useSyncExternalStore(useCallback((notify: () => void) => controller.subscribe(() => notify()), [controller]), () => controller.current.reviewEdit, () => controller.current.reviewEdit);
  const { agentId } = props.params;
  const onEditing = useCallback((on: boolean, except: readonly string[]) => {
    if (on) controller.editFiles(agentId, except);
    else controller.setReviewEdit(false);
  }, [controller, agentId]);
  return <div className="wb-fill"><ChangesPanel bridge={bridge} agentId={agentId} intents={intents} visible={props.visible} title={owner === null ? "Changes" : joinDisplayParts(["Changes", owner])} editing={editing} onEditing={onEditing} /></div>;
}

function DiffView(props: Props<"diff">) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  return <div className="wb-fill"><DiffPanel bridge={bridge} agentId={props.params.agentId} path={props.params.path} oldPath={props.params.oldPath} intents={intents} visible={props.visible} /></div>;
}

// KAI-241: Review's project view: the main branch against origin, and the project's documentation.
function BranchView(props: Props<"branch">) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  return <div className="wb-fill"><BranchPanel key={props.params.projectId} bridge={bridge} projectId={props.params.projectId} intents={intents} visible={props.visible} /></div>;
}

function DocsView(props: Props<"docs">) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  return <div className="wb-fill"><DocsPanel bridge={bridge} projectId={props.params.projectId} intents={intents} visible={props.visible} /></div>;
}

// KAI-298: the project's vault: Review's Vault tab, and the full Vault Manager in the center column.
/** An agent's vault request raises attention: the open vault refreshes its pending requests. */
function useVaultEvents(projectId: string): void {
  const bridge = useBridge();
  const { model } = useWorkbenchServices();
  useEffect(() => {
    const store = vaultStoreFor(bridge, projectId);
    return model.onEvent((msg) => store.onEvent(msg.event.type));
  }, [bridge, model, projectId]);
}

function VaultView(props: Props<"vault">) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  const { projectId } = props.params;
  useVaultEvents(projectId);
  const openManager = intents.openProjectVault !== undefined ? () => intents.openProjectVault?.(projectId) : undefined;
  return <div className="wb-fill"><VaultPanel key={projectId} bridge={bridge} projectId={projectId} visible={props.visible} onOpenManager={openManager} /></div>;
}

function VaultManagerView(props: Props<"vaultview">) {
  const bridge = useBridge();
  const { model } = useWorkbenchServices();
  const { projectId } = props.params;
  useVaultEvents(projectId);
  const projects = useSyncExternalStore(useCallback((notify: () => void) => model.subscribe(() => notify()), [model]), () => model.current.projects, () => model.current.projects);
  const name = projects.find((p) => p.project_id === projectId)?.name ?? null;
  return <div className="wb-fill"><VaultManagerPanel key={projectId} bridge={bridge} projectId={projectId} projectName={name} visible={props.visible} /></div>;
}

export function WelcomePanel() {
  const { controller } = useWorkbenchServices();
  return (
    <div className="wb-welcome">
      <h2>Kairos workbench</h2>
      <p>Pick an agent in the queue to watch and type into its terminal. Its task plan opens beside it.</p>
      <ul>
        <li><strong>{MODE_LABELS.supervise}</strong>: every task's agents side by side; open a task to see all of its agents.</li>
        <li><strong>{MODE_LABELS.review}</strong>: the agent's changes, worktree, and evidence as tabs, files beside them, and the terminal. With no task picked, the project's main branch, worktree, docs, and vault.</li>
        <li><strong>{MODE_LABELS.prototype}</strong>: the agent's mockup canvas beside its workspace files; the canvas's side column is the agent's terminal.</li>
      </ul>
      <p className="muted">Drag tabs to rearrange. The layout is kept until you reset it or switch modes.</p>
      <button type="button" onClick={() => controller.resetLayout()}>Reset layout</button>
    </div>
  );
}

function PlaceholderPanel(props: Props<"placeholder">) {
  // KAI-116: the preview slot is the M19 canvas panel; its side column is the agent's terminal.
  const renderAgentColumn = useCallback((args: CanvasAgentColumnArgs) => <CanvasAgentColumn {...args} />, []);
  // KAI-179: Review of a task with no agent (one a planning agent created) says so, naming the task.
  const { controller } = useWorkbenchServices();
  const shownTaskId = useSyncExternalStore(useCallback((notify: () => void) => controller.subscribe(() => notify()), [controller]), () => controller.current.shownTaskId, () => controller.current.shownTaskId);
  const label = useTaskLabel(shownTaskId);
  if (props.params.slot === "preview") return <div className="wb-fill"><CanvasPanel visible={props.visible} renderAgentColumn={renderAgentColumn} /></div>;
  if (props.params.slot === "diff" && shownTaskId !== null) return <AgentlessTaskNote label={label ?? "This task"} />;
  return (
    <div className="wb-placeholder" role="note">
      <div className="wb-placeholder-tag">Placeholder</div>
      <h3>{defaultTitle(props.params)}</h3>
      <p>Pick an agent in the queue, then switch to Review again to see its changed files and diffs.</p>
    </div>
  );
}

/** KAI-179: Review's Changes slot for a task with no agent: nothing to diff, and where its files are. */
export function AgentlessTaskNote(props: { label: string }) {
  return (
    <div className="wb-placeholder" role="note">
      <h3>No agent on {props.label} yet</h3>
      <p>{props.label} has no agent, so it has no worktree or changes to review. Its task context (plan.md, data.md, evidence) is in the Evidence tab.</p>
      <p className="muted">Start an agent on the task from the queue to review its changes here.</p>
    </div>
  );
}

export const PANEL_COMPONENTS: Record<PanelKind, ComponentType<HostPanelProps>> = {
  agent: AgentPanel as ComponentType<HostPanelProps>,
  document: DocumentView as ComponentType<HostPanelProps>,
  editor: EditorView as ComponentType<HostPanelProps>,
  files: FilesView as ComponentType<HostPanelProps>,
  evidence: EvidenceView as ComponentType<HostPanelProps>,
  welcome: WelcomePanel as ComponentType<HostPanelProps>,
  placeholder: PlaceholderPanel as ComponentType<HostPanelProps>,
  changes: ChangesView as ComponentType<HostPanelProps>,
  diff: DiffView as ComponentType<HostPanelProps>,
  multiplexer: SupervisePanel as ComponentType<HostPanelProps>,
  library: LibraryView as ComponentType<HostPanelProps>, // KAI-115
  development: DevelopmentPanel as ComponentType<HostPanelProps>,
  guideline: GuidelinePanel as ComponentType<HostPanelProps>,
  projectmap: ProjectMapPanel as ComponentType<HostPanelProps>,
  branch: BranchView as ComponentType<HostPanelProps>, // KAI-241
  docs: DocsView as ComponentType<HostPanelProps>,
  vault: VaultView as ComponentType<HostPanelProps>, // KAI-298
  vaultview: VaultManagerView as ComponentType<HostPanelProps>,
};

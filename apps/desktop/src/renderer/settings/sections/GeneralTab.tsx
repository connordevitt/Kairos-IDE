// KAI-127 lane 2: Settings › General, in Focus Queue's order (QueueSettingsView.swift generalTab),
// mapped to Kairos: Updates (KAI-195: owed drains) and About Kairos (for FQ's Updates), Projects, Keyboard shortcuts, Supervise (for
// FQ's Terminals), Notifications
// (KAI-118; Capacity and scheduling is on Appearance since KAI-231), Reports (Lane 5), and Tools › Diagnostics. Left out: Markdown files, Bulletin board,
// weekly cleanup, and Connector diagnostics; the lane's result gives the reason for each.
import { isAppProject } from "@kairos/domain/project-rules";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { DaemonStatus } from "../../bridge.js";
import { getDevelopment } from "../../api/development.js";
import { detectPlatform } from "../../commands/keyboard.js";
import { useListState } from "../../hooks.js";
import { NotificationSettings } from "../../queue/NotificationSettings.js";
import { ProjectWizard } from "../../queue/ProjectWizard.js";
import { SandboxWarning } from "../../shell/SandboxWarning.js"; // KAI-290
import { viewPrefs } from "../../shell/view-prefs.js";
import { TILES_PER_PAGE_CHOICES } from "../../supervise/model.js";
import { IDLE_SUSPEND_CHOICES, idleDurationText, idleSuspendMinutes, MAX_AGENTS_CHOICES, maxAgentsSetting, resumeAfterRestart, type CoreSettings } from "../../api/core-agents.js";
import { aboutRows, KAIROSD_LOG_PATH, SETTINGS_FILE_PATH, shortcutGroups } from "../general-model.js";
import type { HostSlots } from "../../load.js";
import type { SettingsContext } from "../model.js";
import { OnlyThere } from "../device/OnlyThere.js"; // KAI-306
import { GroupHeading, Segmented, SettingCaption, SettingRow, SettingsSection, SettingToggle } from "../primitives.js";
import { ReportsSettings } from "./ReportsSettings.js";
import { DataFullNotice } from "../../viewers/DataFullNotice.js";
import { UpdatesCard } from "../../updates/UpdatesCard.js";
import { capital, remoteHost } from "@kairos/domain/host";
import { listArchivedProjects, type ArchivedProjectItem } from "../../api/project-lifecycle.js";
import { ArchivedProjectsList, ArchiveProjectDialog, DeleteProjectDialog } from "./ProjectLifecycleDialogs.js";

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* The webview may refuse; fall back. */ }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch { return false; }
}

/** A path Kairos cannot open for you: shown in full, selectable, with a Copy button. */
function PathRow(props: { label: string; path: string; detail: string }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <div className="general-path">
      <div className="general-path-head">
        <span>{props.label}</span>
        <button type="button" aria-label={`Copy the path of ${props.label}`} onClick={() => { void copyText(props.path).then((ok) => setCopied(ok ? "copied" : "failed")); }}>
          {copied === "copied" ? "Copied" : "Copy path"}
        </button>
      </div>
      <code className="general-code">{props.path}</code>
      <SettingCaption tone={copied === "failed" ? "warning" : "muted"}>{copied === "failed" ? "Copy failed; select the path instead." : props.detail}</SettingCaption>
    </div>
  );
}

function AboutCard(props: { ctx: SettingsContext }) {
  const { bridge } = props.ctx;
  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [checks, setChecks] = useState(0);
  useEffect(() => {
    const run = { live: true };
    bridge.daemon.status()
      .then((next) => { if (run.live) setStatus(next); })
      .catch((error: unknown) => { if (run.live) setStatus({ state: "failed", remediation: (error as Error).message }); });
    return () => { run.live = false; };
  }, [bridge, checks]);
  return (
    <SettingsSection title="About Kairos" detail={`The version this ${remoteHost()} runs and the coordinator it talks to.`}>
      <dl className="general-info">
        {aboutRows(status).map((row) => (
          <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>
        ))}
      </dl>
      <div className="settings-actions">
        <button type="button" onClick={() => { setStatus(null); setChecks((n) => n + 1); }} title="Ask kairosd again">Check again</button>
      </div>
    </SettingsSection>
  );
}

function ProjectsCard(props: { ctx: SettingsContext; onWizard: () => void }) {
  const { ctx } = props;
  const list = useListState(ctx.model);
  const projects = list.projects;
  const [chosen, setChosen] = useState<string | null>(null);
  // Focus Queue: the queue's project first, then the first one; a removed project falls back.
  const projectId = chosen !== null && projects.some((p) => p.project_id === chosen) ? chosen : list.selectedProjectId ?? projects[0]?.project_id ?? null;
  const project = projects.find((p) => p.project_id === projectId) ?? null;
  const [folder, setFolder] = useState<{ projectId: string; path: string | null; error: string | null } | null>(null);
  const [archived, setArchived] = useState<ArchivedProjectItem[]>([]);
  const [dialog, setDialog] = useState<{ kind: "archive" | "delete"; projectId: string; name: string; isArchived?: boolean } | null>(null);
  const [lifecycleNote, setLifecycleNote] = useState<{ text: string; preservedWorkspace: string | null } | null>(null);
  // KAI-187: All has no project folder or process; its folder is the user scope.
  const appScope = isAppProject(projectId);
  const mobile = ctx.mobile === true;
  const loadArchived = useCallback(() => {
    if (mobile) return;
    listArchivedProjects(ctx.bridge)
      .then((items) => setArchived(items))
      .catch(() => { /* Older kairosd without archive support: keep list hidden. */ });
  }, [ctx.bridge, mobile]);
  useEffect(() => { loadArchived(); }, [loadArchived]);
  useEffect(() => {
    if (mobile || projectId === null || isAppProject(projectId)) return;
    const run = { live: true };
    getDevelopment(ctx.bridge, projectId)
      .then((view) => { if (run.live) setFolder({ projectId, path: typeof view.project_dir === "string" ? view.project_dir : null, error: null }); })
      .catch((error: unknown) => { if (run.live) setFolder({ projectId, path: null, error: (error as Error).message }); });
    return () => { run.live = false; };
  }, [ctx.bridge, projectId, mobile]);
  const shownFolder = folder !== null && folder.projectId === projectId ? folder : null;

  /** Settings covers the workbench, so opening something returns to it. */
  const open = (action: () => void) => { action(); ctx.close(); };
  const root = projectId === null ? null : { kind: "project" as const, project_id: projectId };
  /** KAI-183: project files open in Review's project layout (the project folder's tree), not beside a selected task. */
  const openProjectFile = (path: string | null, title: string) => {
    if (root === null) return;
    if (ctx.intents.openProjectDocument !== undefined) ctx.intents.openProjectDocument(root.project_id, path, path === null ? undefined : title);
    else if (path === null) ctx.intents.openFiles(root, title);
    else ctx.intents.openDocument(root, path, title);
  };

  return (
    <SettingsSection title="Projects" id="project-settings"
      detail={mobile ? `Projects paired from your ${remoteHost()}. Add or edit project folders on your ${remoteHost()} under Settings › General › Projects.` : "Choose a project to see its folder and files. Opening a file or view returns to the workbench to show it."}>
      {project === null || root === null ? (
        <SettingCaption>Add a project to organize tasks by repository.</SettingCaption>
      ) : (
        <>
          <div className="general-project-head">
            <select aria-label={`Project: ${project.name}`} value={project.project_id} onChange={(e) => setChosen(e.target.value)}>
              {projects.map((p) => <option key={p.project_id} value={p.project_id}>{p.name}</option>)}
            </select>
            {mobile ? null : <button type="button" onClick={props.onWizard} title="Create a project with the setup wizard">Add project</button>}
          </div>
          <div className="general-project-facts">
            {project.task_prefix !== undefined && project.task_prefix !== null && project.task_prefix !== "" ? <span>Task IDs: {project.task_prefix}-###</span> : null}
            {appScope ? <span className="general-project-folder">All shows every project's tasks and holds tasks that belong to no project. Its data.md is your user preferences, read by every agent in every project.</span> : mobile ? null : <span className="general-project-folder">
              {shownFolder === null ? "Project folder: loading…"
                : shownFolder.path !== null ? <>Project folder: <code className="general-code">{shownFolder.path}</code></>
                : `Project folder unavailable: ${shownFolder.error ?? "kairosd did not report it"}`}
            </span>}
            {project.project_id === list.selectedProjectId ? <span className="general-active">✓ Active in the queue</span> : null}
          </div>
          {mobile ? null : <DataFullNotice bridge={ctx.bridge} root={root} />}{/* KAI-240 */}
          {mobile ? null : (
            <div className="settings-actions" role="group" aria-label="Open project files">
              <button type="button" onClick={() => open(() => openProjectFile(null, `${project.name} files`))} title="The project folder: plan, data, and documents">Files</button>
              {appScope ? null : <button type="button" onClick={() => open(() => openProjectFile("plan.md", `${project.name} plan`))} title="plan.md in the project folder">Plan</button>}
              <button type="button" onClick={() => open(() => openProjectFile("data.md", appScope ? "All data · user preferences" : `${project.name} data`))}
                title={appScope ? "data.md: your preferences, read by every agent in every project" : "data.md: durable facts saved from prompts"}>Data</button>
              {appScope ? null : <button type="button" onClick={() => open(() => ctx.intents.openFiles({ kind: "repository", project_id: project.project_id }, `${project.name} repository`))} title="The project's repository, read-only">Repository</button>}
              {ctx.intents.openDevelopment !== undefined && !appScope ? (
                <button type="button" title="The project's development process, full screen (experimental)"
                  onClick={() => open(() => {
                    if (project.project_id !== list.selectedProjectId) void ctx.model.selectProject(project.project_id);
                    ctx.intents.openDevelopment?.();
                  })}>Process view</button>
              ) : null}
            </div>
          )}
          {!mobile && project.project_id !== list.selectedProjectId && !appScope ? <SettingCaption>Process view makes this project active in the queue; the other buttons do not.</SettingCaption> : null}
          {!mobile && !appScope ? (
            <div className="settings-actions general-lifecycle-row" role="group" aria-label="Project lifecycle">
              <button type="button" onClick={() => setDialog({ kind: "archive", projectId: project.project_id, name: project.name })} title="Condense into cold storage and stop agents/schedules">Archive project…</button>
              <button type="button" className="general-danger-text" onClick={() => setDialog({ kind: "delete", projectId: project.project_id, name: project.name })} title="Permanently delete Kairos app data and vault secrets for this project">Delete project…</button>
            </div>
          ) : null}
        </>
      )}
      {lifecycleNote !== null ? (
        <div className="general-lifecycle-warn" role="status">
          <span>{lifecycleNote.text}</span>
          {lifecycleNote.preservedWorkspace !== null ? (
            <span> Preserved workspace: <code className="general-code">{lifecycleNote.preservedWorkspace}</code> <button type="button" onClick={() => void copyText(lifecycleNote.preservedWorkspace!)}>Copy path</button></span>
          ) : null}
        </div>
      ) : null}
      <ArchivedProjectsList
        bridge={ctx.bridge}
        items={archived}
        mobile={mobile}
        onRestored={(name) => {
          setLifecycleNote({ text: `Restored "${name}".`, preservedWorkspace: null });
          loadArchived();
          void ctx.model.load();
        }}
        onDelete={(item) => setDialog({ kind: "delete", projectId: item.project_id, name: item.name, isArchived: true })}
      />
      {dialog?.kind === "archive" ? (
        <ArchiveProjectDialog
          bridge={ctx.bridge}
          projectId={dialog.projectId}
          projectName={dialog.name}
          onClose={() => setDialog(null)}
          onArchived={(info) => {
            setDialog(null);
            setLifecycleNote({ text: info.message, preservedWorkspace: info.preservedWorkspace });
            loadArchived();
            void ctx.model.load();
          }}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <DeleteProjectDialog
          bridge={ctx.bridge}
          projectId={dialog.projectId}
          projectName={dialog.name}
          {...(dialog.isArchived !== undefined ? { archived: dialog.isArchived } : {})}
          onClose={() => setDialog(null)}
          {...(dialog.isArchived ? {} : { onSwitchToArchive: () => setDialog({ kind: "archive", projectId: dialog.projectId, name: dialog.name }) })}
          onCopyPath={(p) => void copyText(p)}
          onDeleted={(info) => {
            setDialog(null);
            setLifecycleNote({ text: info.message, preservedWorkspace: info.preservedWorkspace });
            loadArchived();
            void ctx.model.load();
          }}
        />
      ) : null}
      {mobile ? null : (
        <div className="settings-actions">
          <button type="button" onClick={props.onWizard}>Open setup wizard</button>
        </div>
      )}
    </SettingsSection>
  );
}

function ShortcutsCard() {
  const groups = useMemo(() => shortcutGroups(detectPlatform()), []);
  return (
    <SettingsSection title="Keyboard shortcuts"
      detail="Shortcuts that work while Kairos is in front. Every other key goes to the focused terminal or editor. They cannot be changed yet, and global hotkeys that work from any app would need a native module Kairos does not have.">
      {groups.map((group) => (
        <div key={group.title} className="general-shortcut-group">
          <h4 className="general-subheading">{group.title}</h4>
          {group.rows.map((row) => (
            <SettingRow key={row.id} label={row.title} detail={row.detail === "" ? undefined : row.detail}>
              <kbd className="general-kbd">{row.keys}</kbd>
            </SettingRow>
          ))}
        </div>
      ))}
    </SettingsSection>
  );
}

const PANES_CHOICES = TILES_PER_PAGE_CHOICES.map((n) => ({ value: String(n), label: String(n), title: `${n} agent pane${n === 1 ? "" : "s"} per page` }));

function SuperviseCard(props: { ctx: SettingsContext }) {
  const prefs = useSyncExternalStore(useCallback((listener: () => void) => viewPrefs.subscribe(listener), []), () => viewPrefs.current, () => viewPrefs.current);
  return (
    <SettingsSection title="Supervise" detail="Supervise mode shows the agents' own terminals inside Kairos, a page at a time.">
      <SettingRow label="Agent panes per page" detail="More agents than this become page tabs. The same choice as the View menu's.">
        <Segmented<string> label="Agent panes per page" value={String(prefs.panesPerPage)} choices={PANES_CHOICES}
          onChange={(next) => viewPrefs.update({ panesPerPage: Number(next) })} />
      </SettingRow>
      {props.ctx.mobile === true ? null : (
        <div className="settings-actions">
          <button type="button" title="Every task's agents, a page at a time" onClick={() => { props.ctx.intents.setMode("supervise"); props.ctx.close(); }}>Browse sessions</button>
        </div>
      )}
    </SettingsSection>
  );
}

/**
 * KAI-159 (D1, D4): what happens to the agents when this Mac restarts, logs out, or shuts down.
 * Kairos always closes them safely first; this switch decides whether they come back on their own.
 */
export function RestartCard(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  return (
    <SettingsSection title={`${capital(remoteHost())} restarts`}
      detail="Before macOS restarts, logs out, or shuts down, Kairos interrupts each agent, ends its CLI, and closes its terminal, so nothing is cut off mid-write.">
      <SettingToggle label="Resume agents after a restart" checked={resumeAfterRestart(ctx.settings)} disabled={ctx.disabled}
        detail="On: every agent a restart, logout, or lost terminal host ended comes back by itself, in its own pane and conversation. Work that was running is not replayed. Off: each one waits for you to press Resume."
        onChange={(next) => ctx.change({ "sessions.resume_after_restart": next })} />
    </SettingsSection>
  );
}

/** KAI-317: the live database is the only copy unless this is on (backups.enabled); kairosd then keeps exactly one. */
export function BackupCard(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  return (
    <SettingsSection title="Database backup" detail="Kairos keeps one database on each device, always up to date.">
      <SettingToggle label="Keep a daily backup" checked={ctx.settings?.["backups.enabled"] ?? false} disabled={ctx.disabled}
        detail="On: one extra copy stays on this device and is replaced every day; it takes as much space as the database. Off: there is no extra copy, and earlier ones are deleted within the hour."
        onChange={(next) => ctx.change({ "backups.enabled": next })} />
    </SettingsSection>
  );
}

/** KAI-166: the one-sentence tradeoff under Settings › Suspend idle agents. */
export const IDLE_SUSPEND_TRADEOFF = "Closes agents that have waited for you this long to free their session slot and memory; Resume brings back the same conversation in a few seconds, but anything still running in their terminal stops, and they can't receive messages until resumed.";

/**
 * KAI-166: Settings › Suspend idle agents (sessions.idle_suspend_minutes). Off by default. kairosd
 * applies it only to agents a resume brings back into the same conversation; an agent launched with
 * its own --exit-when-idle keeps that.
 */
export function IdleAgentsCard(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const current = idleSuspendMinutes(ctx.settings);
  const choices = IDLE_SUSPEND_CHOICES.includes(current) ? IDLE_SUSPEND_CHOICES : [...IDLE_SUSPEND_CHOICES, current];
  return (
    <SettingsSection title="Idle agents" detail="Each running agent takes one of the terminal host's session slots (the Agents count above the queue) whether or not it is working.">
      <SettingRow label="Suspend idle agents after" detail={IDLE_SUSPEND_TRADEOFF}>
        <select aria-label="Suspend idle agents after" value={current === null ? "off" : String(current)} disabled={ctx.disabled}
          onChange={(e) => ctx.change({ "sessions.idle_suspend_minutes": e.target.value === "off" ? null : Number(e.target.value) })}>
          {choices.map((minutes) => <option key={minutes ?? "off"} value={minutes === null ? "off" : String(minutes)}>{idleDurationText(minutes)}</option>)}
        </select>
      </SettingRow>
    </SettingsSection>
  );
}

/**
 * KAI-178: Settings › Maximum agents (sessions.max_agents). Auto, the default, scales with the
 * computer's memory. `slots` is the queue's own reading, so this asks kairosd for nothing. It is about
 * this computer, so another device's page (KAI-306) passes null and the card names that device.
 */
export function MaxAgentsSetting(props: { ctx: SettingsContext; slots: HostSlots | null }) {
  const { ctx, slots } = props;
  const current = maxAgentsSetting(ctx.settings);
  const choices = MAX_AGENTS_CHOICES.includes(current) ? MAX_AGENTS_CHOICES : [...MAX_AGENTS_CHOICES, current];
  const wanted = current ?? slots?.auto;
  // A host started before KAI-178 keeps its 64 until it restarts, whatever is chosen here.
  const held = slots?.hostMax !== undefined && wanted !== undefined && wanted > slots.hostMax ? slots.hostMax : null;
  return (
    <SettingsSection title="Maximum agents" detail={ctx.otherDevice === undefined
      ? `How many agents this ${remoteHost()} runs at once. An agent launched for a cluster node runs here too, so it counts.`
      : `How many agents ${ctx.otherDevice} runs at once. An agent launched there for a cluster node runs on ${ctx.otherDevice} too, so it counts.`}>
      <SettingRow label="Run at most" detail={`Auto allows about 4 agents per GB of memory, and at least 64. A waiting agent holds roughly 115 MB; a working one holds more. Lowering this stops nothing that is running.${held === null ? "" : ` The terminal host running now stops at ${held}; the higher limit starts when an update restarts it.`}`}>
        <select aria-label="Maximum agents" value={current === null ? "auto" : String(current)} disabled={ctx.disabled}
          onChange={(e) => ctx.change({ "sessions.max_agents": e.target.value === "auto" ? null : Number(e.target.value) })}>
          {choices.map((n) => <option key={n ?? "auto"} value={n === null ? "auto" : String(n)}>{n === null ? slots?.auto === undefined ? "Auto" : `Auto (${slots.auto})` : String(n)}</option>)}
        </select>
      </SettingRow>
    </SettingsSection>
  );
}

function MaxAgentsCard(props: { ctx: SettingsContext }) {
  return <MaxAgentsSetting ctx={props.ctx} slots={useListState(props.ctx.model).hostSlots} />;
}

function DiagnosticsCard(props: { ctx: SettingsContext }) {
  return (
    <SettingsSection title="Diagnostics" detail="Inspect token use, or find the configuration file for options that have no control here.">
      <div className="settings-actions">
        <button type="button" onClick={props.ctx.openAnalytics} title="Local prompt and agent token measurements">Token analytics</button>
      </div>
      <SandboxWarning bridge={props.ctx.bridge} full />
      <PathRow label="Advanced configuration" path={SETTINGS_FILE_PATH}
        detail="kairosd's settings.json. Open it in an editor; kairosd reads it again on the next prompt or launch and drops keys it does not know." />
      <PathRow label="kairosd log" path={KAIROSD_LOG_PATH}
        detail="What the coordinator did, with its errors. Open it in Console or a terminal." />
    </SettingsSection>
  );
}

export function GeneralTab(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const [wizard, setWizard] = useState(false);
  if (ctx.otherDevice !== undefined) {
    return (
      <>
        <RestartCard ctx={ctx} />
        <BackupCard ctx={ctx} />
        <IdleAgentsCard ctx={ctx} />
        {/* Absent from a Kairos older than KAI-178, which would refuse the change. */}
        {ctx.settings !== null && "sessions.max_agents" in ctx.settings ? <MaxAgentsSetting ctx={ctx} slots={null} /> : null}
        <NotificationSettings device={ctx.otherDevice} settings={ctx.settings as Record<string, unknown> | null} disabled={ctx.disabled}
          change={(changes) => ctx.change(changes as Partial<CoreSettings>)} />
        <OnlyThere device={ctx.otherDevice} items={["Updates and the installed version", "Project folders", "Keyboard shortcuts", "Agent panes per page", "Reports", "Diagnostics"]} />
      </>
    );
  }
  return (
    <>
      <UpdatesCard ctx={ctx} />
      <AboutCard ctx={ctx} />
      <ProjectsCard ctx={ctx} onWizard={() => setWizard(true)} />
      <ShortcutsCard />
      <SuperviseCard ctx={ctx} />
      <RestartCard ctx={ctx} />
      <BackupCard ctx={ctx} />
      <IdleAgentsCard ctx={ctx} />
      <MaxAgentsCard ctx={ctx} />
      <NotificationSettings settings={ctx.settings as Record<string, unknown> | null} disabled={ctx.disabled}
        change={(changes) => ctx.change(changes as Partial<CoreSettings>)} />
      <GroupHeading title="Reports" />
      <ReportsSettings ctx={ctx} />
      <GroupHeading title="Tools" />
      <DiagnosticsCard ctx={ctx} />
      {/* Portaled out of the page, so the page's control styles leave the wizard's alone. The wizard
          closes on Escape without claiming the key; claim it here (React events still bubble through
          the portal) so Settings stays open. */}
      {wizard && typeof document !== "undefined" ? createPortal(
        <div className="general-wizard" onKeyDown={(e) => { if (e.key === "Escape") e.preventDefault(); }}>
          <ProjectWizard bridge={ctx.bridge} model={ctx.model} onClose={() => setWizard(false)} />
        </div>, document.body) : null}
    </>
  );
}

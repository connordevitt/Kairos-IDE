// KAI-127 lane 1: Settings › Harness Configs › Agent contracts. Focus Queue's card opens its
// built-in contracts; Kairos's role contracts are per project (api/development-tools.ts), so this
// card shows the selected project's engineering and orchestrator contracts, their state (the Process
// view's contract chip, development/view.ts), an Open button for each, and the way to the Process
// view, where they are generated and signed off.
import { isAppProject } from "@kairos/domain/project-rules";
import { useEffect, useState } from "react";
import { loadContracts, type ContractsView } from "../api/development-tools.js";
import { contractChip, contractOpenPath, CONTRACT_TITLES } from "../development/view.js";
import { useListState } from "../hooks.js";
import type { SettingsContext } from "./model.js";
import { SettingCaption, SettingRow, SettingsSection } from "./primitives.js";
import { remoteHost } from "@kairos/domain/host";

export const CONTRACTS_DETAIL = "The rules Kairos gives agents by role: engineering launches get the project's engineering contract (agent-contract.md), and orchestrators get its orchestration contract (orchestration.md). Only a signed-off contract reaches agents. Each generated contract ends with a Kairos CLI section: left as written it follows your installed version, and edited and signed it replaces the CLI instructions agents get.";

export function AgentContractsSection(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const list = useListState(ctx.model);
  // KAI-187: All has no development process, so it has no contracts of its own.
  const projectId = isAppProject(list.selectedProjectId) ? null : list.selectedProjectId ?? null;
  const project = list.projects.find((p) => p.project_id === projectId) ?? null;
  // One answer per project, so a switch never shows the previous project's contracts or error.
  const [view, setView] = useState<{ projectId: string; contracts: ContractsView | null; error: string | null } | null>(null);
  const mobile = ctx.mobile === true;
  useEffect(() => {
    if (mobile || projectId === null) return;
    const run = { live: true };
    loadContracts(ctx.bridge, projectId)
      .then((contracts) => { if (run.live) setView({ projectId, contracts, error: null }); })
      .catch((e: unknown) => { if (run.live) setView({ projectId, contracts: null, error: `Contracts did not load: ${(e as Error).message}` }); });
    return () => { run.live = false; };
  }, [ctx.bridge, projectId, mobile]);
  const current = view !== null && view.projectId === projectId ? view : null;
  const contracts = current?.contracts?.contracts ?? null;
  const error = current?.error ?? null;
  const openProcess = ctx.intents.openDevelopment;
  // KAI-183: a contract opens in Review's project layout (the project folder's tree beside it), editable.
  const openContract = (path: string) => {
    if (projectId === null) return;
    if (ctx.intents.openProjectDocument !== undefined) ctx.intents.openProjectDocument(projectId, path);
    else ctx.intents.openDocument({ kind: "project", project_id: projectId }, path);
  };

  return (
    <SettingsSection title="Agent contracts" badge="Experimental" detail={CONTRACTS_DETAIL}>
      {mobile ? (
        <SettingCaption>Review, generate, and sign off project role contracts on your {remoteHost()} under Settings › Harness Configs or in the Process view.</SettingCaption>
      ) : (
        <>
          {projectId === null ? <SettingCaption>Select a project in the queue to see its contracts.</SettingCaption> : null}
          {projectId !== null && contracts === null && error === null ? <SettingCaption>Loading {project?.name ?? "the project"}&apos;s contracts…</SettingCaption> : null}
          {contracts?.map((status) => {
            const chip = contractChip(status);
            const path = contractOpenPath(status);
            return (
              <SettingRow key={status.role} label={CONTRACT_TITLES[status.role]}
                detail={<span title={chip.help}><span className="settings-mono">{status.file}</span> · <span className={`settings-contract-state ${chip.tone}`}>{chip.label}</span>{status.has_draft && status.state !== "missing" ? " · draft" : ""}</span>}>
                <button type="button" disabled={!chip.openable} title={chip.openable ? chip.help : "Not written yet. Generate drafts in the Process view."}
                  aria-label={`Open the ${CONTRACT_TITLES[status.role].toLowerCase()} contract`}
                  onClick={() => openContract(path)}>Open</button>
              </SettingRow>
            );
          }) ?? null}
          {error !== null ? <SettingCaption tone="warning">{error}</SettingCaption> : null}
          {projectId !== null && openProcess !== undefined ? (
            <div className="settings-actions">
              <button type="button" onClick={() => openProcess()} title="Generate, review, and sign off contracts in the Process view">Open Process view</button>
            </div>
          ) : null}
          <SettingCaption>{project !== null ? `${project.name}'s contracts. ` : ""}Generate, review, and sign them off in the Process view; saving one in the viewer signs it off.</SettingCaption>
        </>
      )}
    </SettingsSection>
  );
}

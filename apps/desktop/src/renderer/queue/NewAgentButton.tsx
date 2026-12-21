// Focus Queue's card "New Agent" (KAI-099). The button opens the New Agent
// sheet (Sheets.tsx NewAgentSheet): a prompt, a name, and the launch options
// New Task shares (Codex, Claude, Kimi, Shell with model, effort, and "Start
// the agent with this prompt"). KAI-239: the sheet closes on Launch and the
// placement queue shows the launch's progress, so the button is ready for the next agent.
import { useState } from "react";
import type { TaskView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";
import { LAUNCH_PROFILES, rememberedProfile } from "../launch-options.js";
import { NewAgentSheet, PromptDraftEntry } from "./Sheets.js";
import type { TaskPromptDraft } from "./task-drafts.js";
import { IconAgentPlus } from "./icons.js";

export function NewAgentButton(props: {
  bridge: KairosBridge;
  task: TaskView;
  onLaunched: (agentId: string) => void;
  onSucceeded?: () => void;
  dimensions?: (() => { cols: number; rows: number }) | undefined;
  /** Opens the sheet at first render (the 1.9a LaunchButton shape). */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(props.defaultOpen === true);
  const [initialDraft, setInitialDraft] = useState<TaskPromptDraft | null>(null);
  return (
    <div className="fq-new-agent" onClick={(e) => e.stopPropagation()}>
      <div className="fq-split">
        <PromptDraftEntry projectId={props.task.project_id} taskId={props.task.task_id}
          onChoose={(draft) => { setInitialDraft(draft); setOpen(true); }}>
          <button type="button" className="fq-split-main primary" onClick={() => { setInitialDraft(null); setOpen(true); }} title="Start an agent on this task with a prompt">
            <IconAgentPlus />
            <span>New Agent</span>
          </button>
        </PromptDraftEntry>
        <span className="fq-new-agent-provider">{LAUNCH_PROFILES[rememberedProfile()].label}</span>
      </div>
      {open ? (
        <NewAgentSheet key={props.task.task_id} bridge={props.bridge} task={props.task} initialDraft={initialDraft} onClose={() => setOpen(false)} onLaunched={props.onLaunched}
          onSucceeded={props.onSucceeded} dimensions={props.dimensions} />
      ) : null}
    </div>
  );
}

// KAI-110 lane 2: the signed agent contract in the launch context (Focus Queue's launch brief).
// Wraps the daemon's launch ContextSource: the selected scoped data comes first, then the role's
// signed Essentials (capped at 1,500 characters, 1,600 for the orchestrator) and one path line for
// the other role. A contract failure never blocks or empties a launch.
//
// KAI-124: Kairos's own lines ride every launch, project or not: the agent's task, agent ID, task
// folder, the `kairos` CLI, and how to start a sub-agent lead the block, and an orchestrator also
// gets Kairos's built-in orchestrator rules after its contract (Focus Queue's TaskContext order).
// The role is the user's appointment (KAI-236: agent.update `role`), else the launch's explicit
// `provider_options.role`, else the role the task placement model recorded for this agent, else what
// the launch prompt asks for, else the role its last launch recorded, else engineering. An
// engineering agent on a task with an orchestrator is also told who that is.
//
// KAI-255: the contract's Kairos CLI section, edited and signed by the owner, replaces the brief's
// CLI lines; `output.structured` ends the block with the structured report format.
import { join } from "node:path";
import { characters, estimateTokens } from "@kairos/context";
import { KAIROS_ORCHESTRATOR_RULES_LINES, contractRoleForLaunch, kairosBriefLines, launchRoleFromPrompt, orchestratorBriefLine, STRUCTURED_OUTPUT_LINES, type AgentContractRole, type RoleMessageAgent } from "@kairos/domain/development";
import type { ContextSource, LaunchContextBlock } from "../../launch/pipeline.js";
import type { DevelopmentTools } from "./service.js";

export interface LaunchRoleOptions {
  /** `<support>`: the task folder named in the brief is `<support>/tasks/<KEY>`. */
  support: string;
  /** The role the task placement model recorded for an agent, or null. */
  recordedRole?: (agentId: string) => string | null;
  /** KAI-236: the agent row's own role and the task's other orchestrators (`agent.role_context`). */
  roleContext?: (agentId: string) => Promise<RoleContext>;
  /** KAI-255: `output.structured`, read at each launch: adds the structured report format. */
  structuredOutput?: () => boolean;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
}

/** KAI-236: what the agent row records. `source: "appointed"` is the user's own choice. */
export interface RoleContext { role: string | null; source: string | null; orchestrators: readonly RoleMessageAgent[] }
export type LaunchRoleSource = "appointed" | "explicit" | "placement" | "prompt" | "default";
const NO_ROLE: RoleContext = { role: null, source: null, orchestrators: [] };
const SOURCES: readonly string[] = ["appointed", "explicit", "placement", "prompt", "default"];

/** The user's appointment, the explicit role, the placement model's, the prompt's, the last launch's, then engineering. */
export function launchRole(input: { agent_id: string; role?: string | null; prompt?: string | null }, recorded?: (agentId: string) => string | null, stored: Pick<RoleContext, "role" | "source"> = NO_ROLE): { role: AgentContractRole; source: LaunchRoleSource } {
  if (stored.role !== null && stored.source === "appointed") return { role: contractRoleForLaunch(stored.role), source: "appointed" };
  if (typeof input.role === "string" && input.role.trim() !== "") return { role: contractRoleForLaunch(input.role), source: "explicit" };
  let fromModel: string | null = null;
  try {
    fromModel = recorded?.(input.agent_id) ?? null;
  } catch { /* A broken lookup never blocks a launch. */ }
  if (fromModel !== null) return { role: contractRoleForLaunch(fromModel), source: "placement" };
  const fromPrompt = launchRoleFromPrompt(input.prompt);
  if (fromPrompt !== null) return { role: fromPrompt, source: "prompt" };
  // A resume carries no first prompt, so an agent that a prompt made the orchestrator stays it.
  if (stored.role !== null && stored.source !== null && SOURCES.includes(stored.source)) return { role: contractRoleForLaunch(stored.role), source: stored.source as LaunchRoleSource };
  return { role: "engineering", source: "default" };
}

export function withDevelopmentContract(source: ContextSource, tools: () => DevelopmentTools | null, options?: LaunchRoleOptions): ContextSource {
  return async (input) => {
    const block = await source(input);
    const readAt = (options?.now ?? Date.now)();
    // A failed read never blocks a launch: the launch's own rule still decides.
    const stored = await options?.roleContext?.(input.agent_id).catch(() => NO_ROLE) ?? NO_ROLE;
    const { role, source: roleSource } = launchRole(input, options?.recordedRole, stored);
    const launched = { role, source: roleSource, read_at: readAt };
    options?.trace?.("launch.role", { agent_id: input.agent_id, task_id: input.task_key, role, source: roleSource });
    const contract = await tools()?.launchContract(input.project_id, role);
    const tail = [
      ...(contract === null || contract === undefined || contract.text === "" ? [] : [contract.text]),
      ...(role === "orchestrator" ? KAIROS_ORCHESTRATOR_RULES_LINES : [orchestratorBriefLine(stored.orchestrators)].filter((line) => line !== null)),
      ...(options?.structuredOutput?.() === true ? STRUCTURED_OUTPUT_LINES : []),
    ].join("\n");
    const head = options === undefined ? "" : kairosBriefLines({ taskKey: input.task_key, agentId: input.agent_id, taskDir: join(options.support, "tasks", input.task_key), role, cli: contract?.cli ?? null, node: input.node ?? null }).join("\n");
    if (head === "" && tail === "") return { ...block, launch_role: launched };
    const text = [head, block.text.replace(/\n+$/, ""), tail].filter((part) => part !== "").join("\n\n");
    const chars = characters(text);
    const next: LaunchContextBlock = { ...block, text, characters: chars, estimated_tokens: estimateTokens(chars), launch_role: launched };
    return next;
  };
}

// A read-only KairosBridge over demo-data.ts for the phone app while it is
// not paired with a Mac (native-session.ts, KAI-094 lane D). Reads answer from the demo
// snapshot; every command and terminal attach fails with E_DEMO, so no screen
// can imply that an action happened.
import type { KairosBridge, TerminalPort } from "../bridge.js";
import { BridgeError } from "../bridge.js";
import { demoDiffs, demoOutputs, demoSchedules, demoSnapshot, demoTaskChat, type DemoSnapshot } from "./demo-data.js";
import { remoteHost } from "@kairos/domain/host";

export const demoMessage = (): string => `Demo data. To see your ${remoteHost()}, open Remote access in Kairos on the ${remoteHost()}, choose Pair a device, and scan the code.`;

export function demoBridge(snapshot: DemoSnapshot = demoSnapshot()): KairosBridge & { demo: true } {
  const all = [...snapshot.tasks, ...snapshot.closed];
  const agents = snapshot.tasks.flatMap((t) => t.agents ?? []);
  const outputs = demoOutputs();
  const diffs = demoDiffs();
  const reads: Record<string, (body: Record<string, unknown>) => Record<string, unknown>> = {
    "project.list": () => ({ projects: snapshot.projects, next_cursor: null }),
    "task.list": (body) => {
      const statuses = body["statuses"] as string[] | undefined;
      const rows = all.filter((t) => t.project_id === body["project_id"] && (statuses === undefined || statuses.includes(t.status)));
      return { tasks: rows.map(({ agents: _a, attention: _t, ...row }) => row), next_cursor: null };
    },
    "task.get": (body) => {
      const task = all.find((t) => t.task_id === body["task_id"]);
      if (task === undefined) throw new BridgeError("E_NOT_FOUND", "no such task");
      return { task };
    },
    "agent.get": (body) => {
      const agent = agents.find((a) => a.agent_id === body["agent_id"]);
      if (agent === undefined) throw new BridgeError("E_NOT_FOUND", "no such agent");
      return { agent };
    },
    "attention.list": () => ({ records: snapshot.host, next_cursor: null }),
    // KAI-128: the Schedule screen's list. Report reads stay unanswered (E_DEMO), as on a paired phone.
    "schedule.list": () => demoSchedules(),
    // KAI-156 lane D: the Plans screen's Outputs segment (any task shows the same demo files).
    "file.outputs.list": () => outputs.listing,
    "file.outputs.read": (body) => {
      const path = String(body["path"]);
      const text = outputs.texts[path];
      if (text === undefined) throw new BridgeError("E_NOT_FOUND", `"${path}" does not exist`);
      const bytes = new TextEncoder().encode(text).length;
      return { path, tier: "full", encoding: "utf-8", eol: "lf", text, bytes, disk_revision: `sha256:${"0".repeat(64)}`, truncated: false, long_lines: false, offset: 0, length: bytes, mtime_ms: Date.now() };
    },
    // KAI-186: the Review tab's changes (every agent shows the same demo files) and the session grid's Orchestrator.
    "file.diff": (body) => {
      const path = body["path"];
      if (typeof path !== "string") return diffs.list;
      const file = diffs.files[path];
      if (file === undefined) throw new BridgeError("E_NOT_FOUND", `"${path}" did not change`);
      return { path, old_path: null, base_oid: diffs.list["base_oid"], ...file, binary: false, too_large: false };
    },
    // KAI-327: New Task's worktree field (one real repository).
    "project.repositories": (body) => ({ project_id: String(body["project_id"]), repositories: [{ repository_id: "01900000-0000-7000-8000-0000000000a1", path: "/Users/demo/Code/kairos" }], folder: "/Users/demo/Kairos/projects/demo/workspace" }),
    "qchat.get": (body) => demoTaskChat(String(body["conversation"] ?? "task:KAI-097").replace(/^task:/, "")),
  };
  return {
    demo: true,
    daemon: {
      status: async () => ({ state: "ready", remediation: null }),
      ensureStarted: async () => ({ state: "ready", remediation: null }),
    },
    ksp: {
      call: async (type, body) => {
        const read = reads[type];
        if (read === undefined) throw new BridgeError("E_DEMO", demoMessage());
        return read(body as Record<string, unknown>);
      },
      beginLoad: async () => ({ load_id: "demo-load", subscribed: true }),
      onEvent: () => () => {},
      openTerminal: async (): Promise<TerminalPort> => {
        throw new BridgeError("E_DEMO", demoMessage());
      },
    },
    security: { report: async () => ({ demo: true }) },
  };
}

export function isDemoBridge(bridge: KairosBridge): boolean {
  return (bridge as { demo?: unknown }).demo === true;
}

// An in-memory stand-in for kairosd (KAI-091 lane 7), seen from the renderer's
// OpenConnection seam (bridge/link.ts). The app's own ControlConnection and
// TerminalViews talk to it, so the subscribe-then-snapshot load contract and
// the terminal port protocol are the real ones. Domain behavior mirrors
// kairosd: task rules from packages/domain, task.update and the card fields
// from lane 1 (7754027), the Files group from lane 2 (a8a8835).
//
// Differences from kairosd, on purpose: state lives for one page load, no
// process runs, and a new task or project gets starter context files at once.
import { activityText, launchLabels } from "@kairos/domain/agent-fields";
import { DemoFiles, READ_WINDOW_MAX } from "./demo-files.mjs";
import { createFixtures, IDS, newProjectFiles, newRepositoryFiles, newTaskFiles } from "./demo-fixtures.mjs";
import { DemoSession } from "./demo-terminal.mjs";
import { createScheduleState } from "./demo-schedules.mjs";
import { createQChatState } from "./demo-qchat.mjs";
import { invalid, Refusal, refuse, sha256Hex } from "./demo-errors.mjs";

const OPEN = ["backlog", "in-progress", "qa"];
const STATUSES = [...OPEN, "resolved", "cancelled"];
const PRIORITIES = ["critical", "high", "medium", "low"];
const UPDATE_FIELDS = ["title", "status", "summary", "priority", "pinned", "archived", "order_key"];
const SUMMARY_MAX = 2_000;
const MAX_CONTROL_BODY = 262_144;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LIMITS = { max_control_body: MAX_CONTROL_BODY, max_binary_body: 1_048_576, client_window: 2_097_152, max_requests_in_flight: 64, max_list_limit: 500, max_subscriptions: 4, max_input_payload: 65_536 };
const REMEDIATION = "kairosd is not running. This is the demo's failed-start state; Retry starts it.";

const hex = (length) => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(length)), (byte) => (byte & 15).toString(16)).join("");
const schema = (condition, pointer, message = `the request body does not match its schema at ${pointer}`) => {
  if (!condition) refuse("E_SCHEMA", message, { pointer, keyword: "type" });
};
const isText = (value) => typeof value === "string" && value.length >= 1 && value.length <= 200 && /\S/.test(value);
const stable = (value) => Array.isArray(value) ? `[${value.map(stable).join(",")}]`
  : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`
  : JSON.stringify(value);
const ROOT_ID_FIELD = { workspace: "agent_id", task: "task_id", project: "project_id", repository: "project_id" };
const rootKey = (root) => {
  const field = ROOT_ID_FIELD[root?.kind];
  schema(field !== undefined && typeof root[field] === "string", "/root");
  return `${root.kind}:${root[field]}`;
};
function page(rows, idOf, cursor, limit = 100) {
  schema(Number.isInteger(limit) && limit >= 1, "/limit");
  const sorted = rows.toSorted((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
  const from = cursor === null || cursor === undefined ? sorted : sorted.filter((row) => `demo:${idOf(row)}` > cursor);
  const rowsOut = from.slice(0, Math.min(limit, LIMITS.max_list_limit));
  return { rows: rowsOut, next_cursor: from.length > rowsOut.length ? `demo:${idOf(rowsOut.at(-1))}` : null };
}

/** KAI-240: context.read's `full`, worded as kairosd words it (services/kairosd/src/context/full-notice.ts). */
const dataFull = (scope, bytes) => ({
  refused: 132, since: "2026-12-02T17:15:47.017Z", last_at: "2026-12-16T23:55:27.324Z",
  text: `This ${scope}'s data file is full: ${bytes.toLocaleString("en-US")} of 8,192 bytes used. Kairos refused 132 new entries since 2026-12-02. Entries that do not fit are not saved until you remove or shorten lines in data.md.`,
});

export function createDemoDaemon(options = {}) {
  const {
    now = () => Date.now(),
    latencyMs = 0,
    transitionMs = 700,
    streamMs = 120,
    daemonState = "ready",
    empty = false,
    hostAttention = false,
    sessions: sessionCount = 0,
    tones = false,
    allProject = false,
    providers = false,
    drain = false,
    builds = false, // KAI-246
    nodes = false, // KAI-191
    pauseMs = 2_000,
    pauseFails = false,
    registry = null,
    warn = () => {},
  } = options;
  const iso = () => new Date(now()).toISOString();
  const uuidv7 = () => {
    const time = Math.max(0, Math.floor(now())).toString(16).padStart(12, "0");
    return `${time.slice(0, 8)}-${time.slice(8)}-7${hex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
  };

  // ---------------------------------------------------------------- state
  let drainStarted = false;
  const notices = new Map(); // KAI-240: messages_waiting and hooks_off, on agent.get only, as in kairosd
  const fixtures = createFixtures({ now, empty, hostAttention, sessions: sessionCount, tones, providers, allProject, nodes });
  const projects = new Map(fixtures.projects.map((row) => [row.project_id, { ...row }]));
  const repositories = new Map(fixtures.repositories.map((row) => [row.project_id, { ...row }]));
  const tasks = new Map(fixtures.tasks.map((row) => [row.task_id, { ...row }]));
  const agents = new Map(fixtures.agents.map((row) => [row.agent_id, { ...row }]));
  const attention = new Map(fixtures.attention.map((row) => [row.attention_id, { ...row }]));
  const files = new DemoFiles(now);
  for (const root of fixtures.roots) files.addRoot(root.key, root.files, { age: root.age, symlinks: root.symlinks, base: root.base ?? null });
  const receipts = new Map();
  const feedback = [];
  const sessions = new Map();
  const connections = new Set();
  const timers = new Set();
  let disposed = false;
  let state = daemonState;
  let eventSeq = 200;
  let pending = 0;
  let activity = now();
  /** Requests by type, for drivers that must prove nothing restarted (KAI-119 four-panel test). */
  const requestCounts = new Map();

  const later = (work, ms = 0) => {
    if (disposed) return;
    const timer = setTimeout(() => { timers.delete(timer); if (!disposed) work(); }, ms);
    timers.add(timer);
  };

  for (const agent of agents.values()) {
    if (agent.runtime === null) continue;
    sessions.set(agent.runtime.session_id, new DemoSession({ key: agent.runtime, transcript: agent.transcript, later, streamMs }));
  }

  // ---------------------------------------------------------------- events
  function emit(type, aggregate, payload) {
    eventSeq += 1;
    const at = iso();
    for (const connection of connections) {
      if (connection.subscription === null) continue;
      connection.push("event", { subscription_id: connection.subscription, cursor: `demo-cursor-${eventSeq}`, type,
        aggregate_type: aggregate.type, aggregate_id: aggregate.id, occurred_at: at, schema_version: 1, payload: structuredClone(payload) });
    }
  }
  const broadcastSession = (session) => {
    for (const connection of connections) if (connection.kind === "control") connection.push("session.state", session.view());
  };

  // ---------------------------------------------------------------- views
  const wireTask = ({ task_id, project_id, key, title, status, order_key, revision, summary, priority, pinned, archived = false, created_at, updated_at }) =>
    ({ task_id, project_id, key, title, status, order_key, revision, summary, priority, pinned, archived, created_at, updated_at });
  const openRecords = (filter) => [...attention.values()].filter((row) => row.resolved_at === null && filter(row));
  const agentView = (agent) => ({
    agent_id: agent.agent_id, task_id: agent.task_id, provider: agent.provider, provider_session_id: agent.provider_session_id,
    runtime: agent.runtime, status: agent.status, status_runtime: agent.status_runtime,
    ...(agent.runtime === null && agent.end_cause != null ? { end_cause: agent.end_cause } : {}), // KAI-220
    attention: openRecords((row) => row.agent_id === agent.agent_id), latest_completion: agent.latest_completion,
    title: agent.title ?? null, description: agent.description ?? null, revision: agent.revision ?? 0, ...agentLabels(agent),
    ...(agent.host === undefined ? { node: agent.node ?? null } : { host: agent.host }), // KAI-307
  });
  /** KAI-104: launch labels and the activity line, as kairosd's AgentView carries them. */
  const agentLabels = (agent) => ({ cli: agent.cli ?? null, model: agent.model ?? null, effort: agent.effort ?? null, activity: agent.activity ?? null, activity_at: agent.activity_at ?? null });
  /** agent.update's wire AgentView (lane 10): no status fields, as kairosd's receipted answer. */
  const wireAgent = (agent) => ({ agent_id: agent.agent_id, task_id: agent.task_id, provider: agent.provider, provider_session_id: agent.provider_session_id,
    runtime: agent.runtime, title: agent.title ?? null, description: agent.description ?? null, revision: agent.revision ?? 0, ...agentLabels(agent) });
  const taskDetail = (task) => {
    const own = [...agents.values()].filter((agent) => agent.task_id === task.task_id).map(agentView);
    return { ...wireTask(task), agents: own, attention: own.flatMap((agent) => agent.attention) };
  };
  const taskOf = (taskId) => tasks.get(taskId) ?? refuse("E_NOT_FOUND", "no task with that task_id", { task_id: taskId });
  const projectOf = (projectId) => projects.get(projectId) ?? refuse("E_NOT_FOUND", "no project with that project_id", { project_id: projectId });
  const agentOf = (agentId) => agents.get(agentId) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });

  // ---------------------------------------------------------------- commands (M4 section 7)
  const inFlight = new Map();
  async function mutate(type, body, fields, effect) {
    const commandId = body.command_id;
    schema(typeof commandId === "string" && UUID_V7.test(commandId), "/command_id", "command_id must be a lowercase UUIDv7");
    while (inFlight.has(commandId)) await inFlight.get(commandId);
    let release;
    inFlight.set(commandId, new Promise((resolve) => { release = resolve; }));
    try {
      const hash = await sha256Hex(new TextEncoder().encode(stable(Object.fromEntries(fields.map((field) => [field, body[field]])))));
      const prior = receipts.get(commandId);
      if (prior !== undefined) {
        if (prior.receipt.type !== type || prior.receipt.input_hash !== hash) refuse("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: prior.receipt.committed_at });
        return { ...prior.result, receipt: { ...prior.receipt, replayed: true } };
      }
      // A refusal throws here and leaves no receipt, so the same command_id may run again.
      const result = structuredClone(await effect());
      const receipt = { command_id: commandId, type, input_hash: hash, committed_at: iso(), replayed: false };
      receipts.set(commandId, { result, receipt });
      return { ...result, receipt };
    } finally {
      inFlight.delete(commandId);
      release();
    }
  }

  // ---------------------------------------------------------------- agent labels (lane 10)
  function checkAgentLabels(body) {
    for (const [field, max] of [["title", 80], ["description", 200]]) {
      const value = body[field];
      if (value !== undefined && value !== null) schema(typeof value === "string" && value.trim() !== "" && [...value].length <= max, `/${field}`, `${field} must be null or a non-blank string of at most ${max} characters`);
    }
  }

  // ---------------------------------------------------------------- task rules
  function checkCardFields(body) {
    if (body.title !== undefined) schema(isText(body.title), "/title", "title must be a non-blank string of at most 200 characters");
    if (body.summary !== undefined) schema(body.summary === null || (typeof body.summary === "string" && [...body.summary].length <= SUMMARY_MAX), "/summary", `summary must be null or at most ${SUMMARY_MAX} characters`);
    if (body.priority !== undefined) schema(PRIORITIES.includes(body.priority), "/priority");
    if (body.status !== undefined) schema(STATUSES.includes(body.status), "/status");
    if (body.pinned !== undefined) schema(typeof body.pinned === "boolean", "/pinned");
    if (body.archived !== undefined) schema(typeof body.archived === "boolean", "/archived");
    if (body.order_key !== undefined) schema(isText(body.order_key), "/order_key");
  }

  // ---------------------------------------------------------------- sessions
  function changeSession(session, agent, to, statusState, extra = {}) {
    const from = session.state;
    const at = iso();
    agent.status = { ...agent.status, state: statusState, since: at, confirmed_at: at, stale: false, ...extra };
    emit("session.state_changed", { type: "session", id: session.key.session_id }, {
      session_id: session.key.session_id, agent_id: agent.agent_id, task_id: agent.task_id, runtime_id: agent.status_runtime.runtime_id,
      runtime_epoch: session.key.runtime_epoch, from, to, terminating: to === "terminating", source: "process", channel: "kairosd:process", observed_at: now(),
    });
  }
  const runtimeEvent = (type, session, agent) => emit(type, { type: "session", id: session.key.session_id }, {
    session_id: session.key.session_id, agent_id: agent.agent_id, task_id: agent.task_id, runtime_id: agent.status_runtime.runtime_id, runtime_epoch: session.key.runtime_epoch, pid: null,
  });
  /** A new runtime for `agent`: starting now, running after `transitionMs`. */
  function startRuntime(agent, key, { cols, rows, command }) {
    const transcript = { screen: [`\x1b[2m$ ${command}\x1b[0m`, "\x1b[2mThe demo daemon starts no process; type to see the echo shell.\x1b[0m"], stream: ["\x1b[32mdemo@kairos\x1b[0m:\x1b[34m~/work\x1b[0m $ "], prompt: true };
    const session = new DemoSession({ key, cols, rows, transcript, later, streamMs });
    sessions.set(key.session_id, session);
    session.state = "starting";
    agent.runtime = key;
    agent.status_runtime = { ...key, runtime_id: uuidv7() };
    const at = iso();
    agent.status = { state: "starting", activity: "unknown", source: "process", channel: "kairosd:process", since: at, confirmed_at: at, stale: false,
      provider_state: null, corroboration: "not_required", ended: null, exit_code: null, completion: null, wait_reason: null };
    agent.latest_completion = null;
    broadcastSession(session);
    later(() => {
      if (session.state !== "starting") return;
      changeSession(session, agent, "running", "running", { activity: "output_recent" });
      session.run();
      runtimeEvent("runtime.started", session, agent);
      broadcastSession(session);
    }, transitionMs);
    return session;
  }
  const currentSession = (body) => {
    const session = sessions.get(body.session_id) ?? refuse("E_SESSION_UNKNOWN", "no session with that session_id");
    if (session.key.runtime_epoch !== body.runtime_epoch) refuse("E_STALE_EPOCH", "that runtime_epoch is not the session's current one");
    return session;
  };

  /** The file tree a request's root names, or kairosd's E_NOT_FOUND saying which part is missing. */
  function fileRoot(root) {
    const key = rootKey(root);
    if (files.hasRoot(key)) return key;
    const owner = { workspace: agents, task: tasks, project: projects, repository: projects }[root.kind];
    const missing = !owner.has(root[ROOT_ID_FIELD[root.kind]]) ? {}
      : { reason: root.kind === "repository" ? "no_repository" : root.kind === "workspace" ? "no_workspace" : "root_missing" };
    return refuse("E_NOT_FOUND", `no ${root.kind} root for that id`, { root_kind: root.kind, ...missing });
  }

  // KAI-295: the task cleaner. A run lasts one poll; it archives nothing in the demo's queue.
  let cleaner = { running: false, started_at: null, finished_at: null, model: null, checked: 0, held_back: 0, error: null, items: [] };
  const cleaned = (n, key, title, outcome, reason) => ({ task_id: `0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c0${n}`, key, title, project_name: "Kairos", outcome, reason });
  // The two questions are tasks of the demo's queue, one in each project, so Complete and the sidebar link act on them.
  const doubtful = (alias, project_name, reason) => { const { task_id, key, title } = taskOf(IDS.tasks[alias]); return { task_id, key, title, project_name, outcome: "ask", reason }; };

  // ---------------------------------------------------------------- request handlers
  const handlers = {
    // KAI-173: the status bar's usage-limit meters. Claude's 5-hour window resets 2 page minutes
    // after the read, inside the no-polling gate's 5 idle page minutes: the reset must turn the
    // window unknown locally and send no request (review finding 1).
    // KAI-242: the CLIs' own model lists. "Demo Next" is in no built-in list, so seeing it proves the menus read this.
    "models.list": () => ({ providers: [
      { provider: "codex", models: [
        { model: "gpt-demo-next", label: "GPT Demo Next", efforts: ["low", "medium", "high"] },
        { model: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] },
        { model: "gpt-6.1-terra", label: "GPT-6.1 Terra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      ], observed_at: new Date().toISOString(), stale: false },
    ], unread: [] }),
    "cleaner.report": () => {
      const now = cleaner;
      if (cleaner.running) cleaner = { ...cleaner, running: false, finished_at: new Date().toISOString(), model: "claude-sonnet-5-5", checked: 92, held_back: 3, items: [
        cleaned("01", "KAI-254", "Add DCO and CLA", "archived", "Commit \"docs: add the DCO, a CLA and a contributing guide\" does what this asks."),
        cleaned("02", "KAI-210", "Push L1 B2", "archived", "Repeats KAI-206: push L1 B2 after the freeze."),
        doubtful("release", "Kairos", "Its log says \"task delivered\" and installed; only your click-through of the build remains."),
        doubtful("network", "ECC Focus Queue", "The nightly cut ended in November, but an agent is still open on it."),
      ] };
      return { ...now, items: now.items.filter((i) => i.outcome === "archived" || !tasks.has(i.task_id) || OPEN.includes(tasks.get(i.task_id).status)) };
    },
    "cleaner.run": () => (cleaner = { ...cleaner, running: true, started_at: new Date().toISOString(), finished_at: null, checked: 0, held_back: 0, items: [] }),
    "cleaner.decide": (body) => (cleaner = { ...cleaner, items: body.archive
      ? cleaner.items.map((i) => (body.task_ids.includes(i.task_id) ? { ...i, outcome: "archived" } : i))
      : cleaner.items.filter((i) => !body.task_ids.includes(i.task_id)) }),
    "usage.limits": () => {
      const at = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
      return { providers: [
        { provider: "claude", windows: [{ window: "five_hour", used_percent: 29, resets_at: at(2 / 60) }, { window: "weekly", used_percent: 74, resets_at: at(100) }], observed_at: at(0), stale: false, note: null },
        { provider: "codex", windows: [{ window: "weekly", used_percent: 15, resets_at: at(67) }], observed_at: at(-4), stale: false, note: null },
        { provider: "kimi", windows: [{ window: "five_hour", used_percent: 93, resets_at: at(1) }, { window: "monthly", used_percent: 41, resets_at: at(400) }], observed_at: at(-0.5), stale: true, note: "Kimi sign-in expired; it renews when Kimi Code runs" },
        { provider: "copilot", windows: [{ window: "monthly", used_percent: 42.3, resets_at: at(410) }], observed_at: at(0), stale: false, note: null },
        { provider: "antigravity", windows: [{ window: "five_hour", used_percent: 12, resets_at: at(3) }, { window: "weekly", used_percent: 6.2, resets_at: at(150) }], observed_at: at(0), stale: false, note: null },
      ] };
    },
    // KAI-195: Settings › Updates. `?drain=1` owes a drain (a migration and a kairos-pty change);
    // pressing Drain now starts a pretend job, after which the card reads Drain running.
    "install.status": () => ({
      available: true, note: null, repository: "/Users/demo/Kairos", target: "f".repeat(40),
      last_drain: { commit: "a".repeat(40), finished: iso() }, drain_owed: drain && !drainStarted,
      commits: drain && !drainStarted ? [
        { sha: "b1".repeat(20), subject: "KAI-193: migration 0026 adds the sync receipts table", tasks: ["KAI-193"], reasons: ["services/kairosd/migrations/0026-sync-receipts.sql"] },
        { sha: "c2".repeat(20), subject: "KAI-166: kairos-pty flushes scrollback before a restart", tasks: ["KAI-166"], reasons: ["services/kairos-pty/src/host.rs"] },
      ] : [],
      job: { running: drainStarted, waiting: drainStarted && builds, ahead: drainStarted && builds ? ["KAI-236: iPhone app build"] : [], expected_start: drainStarted && builds ? new Date(Date.now() + 7 * 60_000).toISOString() : null, expected_end: null, log: drainStarted ? "/Users/demo/Library/Caches/kairos/drain-20261214T190000Z/drain.log" : null }, checked_at: iso(),
    }),
    "install.drain": () => {
      drainStarted = true;
      return { started: true, reason: null, message: "Drain queued: when its turn comes, agents pause, kairosd and kairos-pty stop, and install-cli installs origin/main. Kairos.app closes and reopens.", log: "/Users/demo/Library/Caches/kairos/drain-20261214T190000Z/drain.log" };
    },
    // KAI-190: New Task's Device box: this Mac, an online Mac mini Kairos cannot launch on yet, and
    // an offline Linux tower.
    "launch.devices": () => ({
      tailscale: { state: "running", note: null },
      devices: [
        { device_id: "nDemo1CNTRL", name: "demo-mac", dns_name: "demo-mac.example-tailnet.ts.net", os: "macOS", online: true, self: true, last_seen: null, launchable: true, reason: null },
        { device_id: "nDemo2CNTRL", name: "Mac mini", dns_name: "mac-mini.example-tailnet.ts.net", os: "macOS", online: true, self: false, last_seen: null, launchable: false, reason: "Kairos cannot launch on another device yet" },
        { device_id: "nDemo3CNTRL", name: "linux-tower", dns_name: "linux-tower.example-tailnet.ts.net", os: "linux", online: false, self: false, last_seen: new Date(Date.now() - 3 * 86_400_000).toISOString(), launchable: false, reason: "Offline" },
        // KAI-191: `?nodes=1` adds a gateway that cannot launch itself, with SSH nodes behind it.
        ...(nodes ? [{ device_id: "nDemo4CNTRL", name: "Gateway MacBook Pro", dns_name: "gateway.example-tailnet.ts.net", os: "macOS", online: true, self: false, last_seen: null, launchable: false, reason: "Shared from another Tailscale account: Kairos launches only on your own devices", nodes: [
          { node: "build-2", gateway: true, host: "192.0.2.2", launchable: true, reason: null },
          { node: "build-3", gateway: true, host: "192.0.2.3", launchable: true, reason: null },
          { node: "build-4", gateway: true, host: "192.0.2.4", launchable: false, reason: "SSH asks for a password" },
        ] }] : []),
      ],
      observed_at: new Date().toISOString(),
    }),
    // KAI-191: build-2 answers after a second, build-3 never does.
    ...(nodes ? {
      "capacity.get": async (body) => {
        if (body.node !== undefined) await new Promise((done) => later(done, 1_000));
        if (body.node === "build-3") refuse("E_NODE_UNREACHABLE", "build-3 did not answer over SSH");
        const there = body.node !== undefined;
        return { sampled_at: new Date().toISOString(), cpu_used_fraction: there ? 0.34 : 0.81, cpu_core_count: there ? 12 : 10, memory_used_fraction: there ? 0.41 : 0.79,
          memory_used_bytes: there ? 14_100_000_000 : 20_300_000_000, memory_total_bytes: there ? 34_400_000_000 : 25_800_000_000, swap_used_bytes: there ? 0 : 1_200_000_000, live_agent_count: there ? 1 : 6, trend: "steady" };
      },
      "node.status": async (body) => {
        await new Promise((done) => later(done, 600));
        if (body.node === "build-3") refuse("E_NODE_UNREACHABLE", "build-3 did not answer over SSH");
        return { node: body.node, reachable: true, note: null, model: "Mac18,5", os: "macOS 27.2.1", arch: "arm64", disk_free_bytes: 196_353_306_624, jobs: [], screens: [
          { label: body.node, kind: "node", port: 5900, available: false, note: "Screen Sharing allows admins only" },
          { label: "ubuntu", kind: "vm", port: 5901, available: true, note: null },
        ], observed_at: new Date().toISOString() };
      },
      // KAI-306: one row per state.
      "node.accounts": async (body) => {
        await new Promise((done) => later(done, 600));
        const rows = [["codex", "signed_in", null, "0.177.4"], ["claude", "unknown", "The keychain on build-2 is locked, so the CLI could not read its sign-in over SSH", "2.1.352"], ["kimi", "not_installed", null, null], ["copilot", "signed_out", null, "1.0.121"], ["antigravity", "setup_unfinished", null, "1.6.0"]];
        return { node: body.node, reachable: true, note: null, accounts: rows.filter(([p]) => body.provider === undefined || body.provider === p).map(([provider, state, reason, version]) => ({ provider, state, reason, version })), observed_at: new Date().toISOString() };
      },
      "node.screen.open": () => ({ url: "vnc://127.0.0.1:52291", local_port: 52291, reused: false }),
    } : {}),
    "event.subscribe": (body, connection) => {
      connection.subscription = uuidv7();
      return { subscription_id: connection.subscription, cursor: `demo-cursor-${eventSeq}` };
    },
    "project.list": (body) => {
      const { rows, next_cursor } = page([...projects.values()], (row) => row.project_id, body.cursor, body.limit);
      return { projects: rows.map(({ project_id, name }) => ({ project_id, name })), next_cursor };
    },
    "project.create": (body) => mutate("project.create", body, ["name", "settings_scope"], () => {
      schema(isText(body.name), "/name", "name must be a non-blank string of at most 200 characters");
      const project = { project_id: uuidv7(), name: body.name, revision: 0 };
      projects.set(project.project_id, project);
      files.addRoot(`project:${project.project_id}`, newProjectFiles(project.name));
      emit("project.created", { type: "project", id: project.project_id }, { project_id: project.project_id, name: project.name, settings_scope: body.settings_scope ?? null });
      return { ...project };
    }),
    "project.add_repository": (body) => mutate("project.add_repository", body, ["project_id", "path", "integration_ref"], () => {
      schema(typeof body.path === "string" && body.path.length > 0, "/path");
      const project = projectOf(body.project_id);
      if (!body.path.startsWith("/")) invalid("path must be absolute");
      const existing = repositories.get(project.project_id);
      if (existing !== undefined && existing.path === body.path) return { project_id: project.project_id, repository_id: existing.repository_id, created_repository: false, added: false, revision: project.revision };
      const repository = { project_id: project.project_id, repository_id: uuidv7(), path: body.path, integration_ref: body.integration_ref ?? "refs/heads/main" };
      // The demo keeps one repository per project: the primary one.
      if (existing === undefined) {
        repositories.set(project.project_id, repository);
        files.addRoot(`repository:${project.project_id}`, newRepositoryFiles(body.path.split("/").filter(Boolean).at(-1) ?? project.name));
      }
      project.revision += 1;
      emit("project.repository_added", { type: "project", id: project.project_id }, { project_id: project.project_id, repository_id: repository.repository_id, created_repository: true, revision: project.revision });
      return { project_id: project.project_id, repository_id: repository.repository_id, created_repository: true, added: true, revision: project.revision };
    }),
    "task.list": (body) => {
      const wanted = body.statuses;
      if (wanted !== undefined) schema(Array.isArray(wanted) && wanted.every((status) => STATUSES.includes(status)), "/statuses");
      const rows = [...tasks.values()].filter((task) => (body.project_id === undefined || task.project_id === body.project_id) && (!wanted?.length || wanted.includes(task.status)));
      const found = page(rows, (row) => row.task_id, body.cursor, body.limit);
      return { tasks: found.rows.map(wireTask), next_cursor: found.next_cursor };
    },
    "task.get": (body) => ({ task: taskDetail(taskOf(body.task_id)) }),
    "task.create": (body) => mutate("task.create", body, ["project_id", "title", "key", "summary", "priority"], () => {
      schema(body.title !== undefined, "/title");
      checkCardFields({ title: body.title, summary: body.summary, priority: body.priority });
      if (body.key !== undefined) schema(typeof body.key === "string" && TASK_KEY.test(body.key), "/key");
      const project = projectOf(body.project_id);
      const taken = (key) => [...tasks.values()].some((task) => task.key === key);
      if (body.key !== undefined && taken(body.key)) invalid("another task already has that key; keys are unique per install", { field: "key" });
      const taskId = uuidv7();
      const at = iso();
      const task = { task_id: taskId, project_id: project.project_id, key: body.key ?? `task-${hex(12)}`, title: body.title, status: "backlog", order_key: taskId,
        revision: 0, summary: body.summary ?? null, priority: body.priority ?? "medium", pinned: false, created_at: at, updated_at: at };
      tasks.set(taskId, task);
      files.addRoot(`task:${taskId}`, newTaskFiles(task, project));
      emit("task.created", { type: "task", id: taskId }, wireTask(task));
      return wireTask(task);
    }),
    "task.update": (body) => mutate("task.update", body, ["task_id", "expected_revision", ...UPDATE_FIELDS], () => {
      schema(Number.isInteger(body.expected_revision) && body.expected_revision >= 0, "/expected_revision");
      schema(UPDATE_FIELDS.some((field) => body[field] !== undefined), "", "task.update names no field to change");
      checkCardFields(body);
      const task = taskOf(body.task_id);
      if (task.revision !== body.expected_revision) refuse("E_REVISION_CONFLICT", "stale expected_revision", { current_revision: task.revision });
      const changed = {};
      if (body.status !== undefined) {
        // M8 section 5.1: an open task moves anywhere; a closed one only reopens (this is the user).
        if (!OPEN.includes(task.status) && !OPEN.includes(body.status)) refuse("E_TASK_CLOSED", `the task is ${task.status}`, { task_id: task.task_id, status: task.status });
        if (body.status !== task.status) changed.status = body.status;
      }
      for (const field of UPDATE_FIELDS) if (field !== "status" && body[field] !== undefined) changed[field] = body[field];
      Object.assign(task, changed, { revision: task.revision + 1, updated_at: iso() });
      emit("task.updated", { type: "task", id: task.task_id }, { task_id: task.task_id, changed, revision: task.revision, cause: "update" });
      return { task: wireTask(task) };
    }),
    "agent.get": (body) => ({ agent: { ...agentView(agentOf(body.agent_id)), ...notices.get(body.agent_id) } }),
    // KAI-091 lane 10: same rules as kairosd (receipt replay, revision, no-op, one agent.updated event).
    "agent.update": (body) => mutate("agent.update", body, ["agent_id", "expected_revision", "title", "description"], () => {
      schema(Number.isInteger(body.expected_revision) && body.expected_revision >= 0, "/expected_revision");
      schema(body.title !== undefined || body.description !== undefined, "", "agent.update names no field to change");
      checkAgentLabels(body);
      const agent = agentOf(body.agent_id);
      if ((agent.revision ?? 0) !== body.expected_revision) refuse("E_REVISION_CONFLICT", "stale expected_revision", { current_revision: agent.revision ?? 0 });
      const changed = {};
      for (const field of ["title", "description"]) if (body[field] !== undefined && body[field] !== (agent[field] ?? null)) changed[field] = body[field];
      if (Object.keys(changed).length === 0) return { agent: wireAgent(agent) };
      Object.assign(agent, changed, { revision: (agent.revision ?? 0) + 1 });
      emit("agent.updated", { type: "agent", id: agent.agent_id }, { agent_id: agent.agent_id, task_id: agent.task_id, changed, revision: agent.revision, cause: "update" });
      return { agent: wireAgent(agent) };
    }),
    // KAI-104: same rules as kairosd (receipt replay, no revision, no-op, one agent.updated event).
    "agent.activity": (body) => mutate("agent.activity", body, ["agent_id", "text"], () => {
      schema(Object.hasOwn(body, "text"), "/text");
      let text;
      try { text = activityText(body.text); } catch (error) { invalid(error.message); }
      const agent = agentOf(body.agent_id);
      if (text === (agent.activity ?? null)) return { agent: wireAgent(agent) };
      Object.assign(agent, { activity: text, activity_at: text === null ? null : iso() });
      emit("agent.updated", { type: "agent", id: agent.agent_id }, { agent_id: agent.agent_id, task_id: agent.task_id, changed: { activity: text }, revision: agent.revision ?? 0, cause: "activity" });
      return { agent: wireAgent(agent) };
    }),
    "attention.list": (body) => {
      if (body.scope !== "host" || body.open !== true) invalid("Phase 1 lists open host records only");
      const found = page(openRecords((row) => row.scope === "host"), (row) => row.attention_id, body.cursor, body.limit);
      return { records: found.rows, next_cursor: found.next_cursor };
    },
    "attention.set": (body) => {
      if (body.op !== "acknowledge") refuse("E_ROLE_FORBIDDEN", "the desktop may only acknowledge");
      return mutate("attention.set", body, ["op", "attention_id"], () => {
        const record = attention.get(body.attention_id) ?? refuse("E_NOT_FOUND", "no attention record with that attention_id");
        const at = iso();
        const routing = { attention_id: record.attention_id, scope: record.scope, agent_id: record.agent_id, task_id: record.task_id };
        const changed = record.acknowledged_at === null;
        if (changed) {
          record.acknowledged_at = at;
          record.updated_at = at;
          emit("attention.acknowledged", { type: "attention", id: record.attention_id }, { ...routing, acknowledged_at: at, client_role: "desktop", updated_at: at });
        }
        // Acknowledging resolves completed, failed, requested, and runtime_fault records (M20 section 4).
        if (["completed", "failed", "requested", "runtime_fault"].includes(record.kind) && record.resolved_at === null) resolve(record, "acknowledged");
        // KAI-094 A2: the registry resolves attention.set responses by their op variant, so the
        // response carries op, plus changed (false when the record was already acknowledged).
        return { op: "acknowledge", attention_id: record.attention_id, acknowledged_at: record.acknowledged_at, resolution: record.resolution, changed };
      });
    },
    "status.feedback": (body) => {
      for (const field of ["agent_id", "verdict", "correct", "note", "surface", "shown"]) schema(body[field] !== undefined, `/${field}`);
      schema(["wrong", "right"].includes(body.verdict), "/verdict");
      agentOf(body.agent_id);
      const feedbackId = uuidv7();
      feedback.push({ feedback_id: feedbackId, ...structuredClone(body) });
      return { feedback_id: feedbackId, observation_cursor: null };
    },
    "session.create": (body) => mutate("session.create", body, ["task_id", "agent_id", "provider", "provider_options", "cols", "rows", "title", "description"], () => {
      checkAgentLabels(body);
      for (const field of ["task_id", "provider", "provider_options"]) schema(body[field] !== undefined, `/${field}`);
      schema(Number.isInteger(body.cols) && body.cols >= 2, "/cols");
      schema(Number.isInteger(body.rows) && body.rows >= 1, "/rows");
      const task = taskOf(body.task_id);
      if (!OPEN.includes(task.status)) refuse("E_TASK_CLOSED", `the task is ${task.status}`);
      const launch = body.provider_options ?? {};
      const argv = Array.isArray(launch.argv) ? launch.argv : [];
      if (body.provider === "generic") {
        if (argv.length === 0 || !argv.every((word) => typeof word === "string")) invalid("generic needs a non-empty argv");
      } else if (body.provider === "codex") {
        if (typeof launch.binary !== "string" || !launch.binary.startsWith("/")) invalid("codex needs the binary's absolute path");
      } else invalid(`unknown provider ${String(body.provider)}`);
      const repository = repositories.get(task.project_id) ?? invalid("the project has no repository; add one before launching");
      let agent = body.agent_id === null || body.agent_id === undefined ? null : agentOf(body.agent_id);
      if (agent !== null && agent.task_id !== task.task_id) invalid("that agent belongs to another task");
      if (agent !== null && agent.runtime !== null) invalid("that agent already has a live session");
      const created = agent === null;
      if (agent === null) {
        agent = { agent_id: uuidv7(), task_id: task.task_id, provider: body.provider, provider_session_id: null, runtime: null, status: null, status_runtime: null, latest_completion: null,
          title: body.title ?? null, description: body.description ?? null, revision: 0, ...launchLabels(body.provider, launch), activity: null, activity_at: null };
        agents.set(agent.agent_id, agent);
        const base = files.hasRoot(`repository:${repository.project_id}`) ? fixtures.roots.find((root) => root.key === `repository:${repository.project_id}`) : undefined;
        const tree = base?.files ?? newRepositoryFiles(task.title);
        files.addRoot(`workspace:${agent.agent_id}`, tree, { symlinks: base?.symlinks, base: tree });
        emit("agent.created", { type: "agent", id: agent.agent_id }, { agent_id: agent.agent_id, task_id: task.task_id, provider: body.provider });
      }
      const key = { session_id: uuidv7(), runtime_epoch: 1 };
      const command = body.provider === "generic" ? argv.join(" ") : [launch.binary, ...argv].join(" ");
      agent.command = command;
      startRuntime(agent, key, { cols: body.cols, rows: body.rows, command });
      later(() => emit("session.state_changed", { type: "session", id: key.session_id }, {
        session_id: key.session_id, agent_id: agent.agent_id, task_id: task.task_id, runtime_id: agent.status_runtime.runtime_id, runtime_epoch: 1,
        from: "created", to: "starting", terminating: false, source: "process", channel: "kairosd:process", observed_at: now() }));
      return { ...key, created, agent_id: agent.agent_id };
    }),
    "session.terminate": (body) => mutate("session.terminate", body, ["session_id", "runtime_epoch", "grace_ms"], () => {
      schema(Number.isInteger(body.grace_ms) && body.grace_ms >= 0 && body.grace_ms <= 30_000, "/grace_ms");
      const session = currentSession(body);
      if (session.state === "exited") return { state: "exited" };
      const agent = [...agents.values()].find((row) => row.runtime?.session_id === session.key.session_id);
      if (agent === undefined) return { state: "exited" };
      session.state = "terminating";
      emit("session.terminate_requested", { type: "session", id: session.key.session_id }, { session_id: session.key.session_id, runtime_epoch: session.key.runtime_epoch, grace_ms: body.grace_ms });
      later(() => {
        if (session.state !== "terminating") return;
        changeSession(session, agent, "exited", "cancelled", { ended: "terminated" });
        session.end("exited", { reason: "terminated", exit_code: null, signal: "SIGTERM", output_complete: true, tree_clean: true, survivors: [] });
        agent.runtime = null;
        for (const record of openRecords((row) => row.agent_id === agent.agent_id)) resolve(record, "superseded");
        runtimeEvent("runtime.ended", session, agent);
        broadcastSession(session);
      }, transitionMs);
      return { state: "terminating" };
    }),
    // KAI-220: the agent quits after a moment, then sleeps with a `paused` end cause until session.resume.
    "session.pause": (body) => mutate("session.pause", body, ["session_id"], async () => {
      const session = sessions.get(body.session_id);
      const agent = [...agents.values()].find((row) => row.status_runtime?.session_id === body.session_id);
      if (agent === undefined || session === undefined) refuse("E_SESSION_UNKNOWN", "no session with that session_id");
      if (agent.provider === "generic") refuse("E_INVALID_ARGUMENT", "only agent sessions pause");
      const runtime_epoch = session.key.runtime_epoch;
      if (agent.runtime === null) return { outcome: "already_ended", runtime_epoch };
      await new Promise((done) => later(done, pauseMs));
      if (pauseFails) refuse("E_INTERNAL", "the agent did not quit before the deadline");
      agent.end_cause = { reason: "paused", by: "user", paused_at: iso() };
      agent.runtime = null;
      changeSession(session, agent, "exited", "sleeping", { ended: "exited", exit_code: 0 });
      session.end("exited", { reason: "exited", exit_code: 0, signal: null, output_complete: true, tree_clean: true, survivors: [] });
      runtimeEvent("runtime.ended", session, agent);
      broadcastSession(session);
      return { outcome: "suspended", runtime_epoch };
    }),
    "session.resume": (body) => mutate("session.resume", body, ["session_id"], () => {
      const session = sessions.get(body.session_id);
      const agent = [...agents.values()].find((row) => row.status_runtime?.session_id === body.session_id);
      if (agent === undefined) refuse("E_SESSION_UNKNOWN", "no session with that session_id");
      if (agent.runtime !== null) refuse("E_RESUME_NOT_AVAILABLE", "the current runtime has not ended");
      const key = { session_id: body.session_id, runtime_epoch: agent.status_runtime.runtime_epoch + 1 };
      startRuntime(agent, key, { cols: session?.cols ?? 100, rows: session?.rows ?? 30, command: agent.command ?? `${agent.provider} resume` });
      later(() => runtimeEvent("runtime.started", sessions.get(key.session_id), agent));
      return { ...key };
    }),
    "session.list": (body) => {
      const rows = [...sessions.values()].filter((session) => {
        const agent = [...agents.values()].find((row) => row.status_runtime?.session_id === session.key.session_id);
        return (body.task_id === undefined || agent?.task_id === body.task_id) && (!body.states?.length || body.states.includes(session.state));
      });
      const found = page(rows, (row) => row.key.session_id, body.cursor, body.limit);
      return { sessions: found.rows.map((session) => session.view()), next_cursor: found.next_cursor };
    },
    // KAI-240: a data file over the demo's limit carries kairosd's notice.
    "context.read": async (body) => {
      schema(body.kind === "facts", "/kind");
      const key = body.scope === "task" ? `task:${[...tasks.values()].find((task) => task.key === body.target_id)?.task_id ?? body.target_id}` : body.scope === "project" ? `project:${body.target_id}` : refuse("E_UNKNOWN_SCOPE", "the demo holds task and project facts");
      const text = files.text(key, "data.md") ?? refuse("E_UNKNOWN_TARGET", "no facts file for that target");
      const bytes = new TextEncoder().encode(text);
      return { path: "data.md", lines: text.split("\n").filter((line) => line !== ""), sha256: await sha256Hex(bytes), bytes: bytes.length, limit_bytes: 8_192, ...(bytes.length > 8_192 - 203 ? { full: dataFull(body.scope, bytes.length) } : {}) };
    },
    "file.list": (body) => {
      schema(typeof body.path === "string", "/path");
      if (body.depth !== undefined) schema(Number.isInteger(body.depth) && body.depth >= 1 && body.depth <= 32, "/depth");
      return files.list(fileRoot(body.root), body.path, body.depth ?? 1);
    },
    "file.read": (body) => {
      schema(typeof body.path === "string" && body.path !== "", "/path");
      if (body.offset !== undefined) schema(Number.isInteger(body.offset) && body.offset >= 0, "/offset");
      if (body.length !== undefined) schema(Number.isInteger(body.length) && body.length >= 1, "/length");
      return files.read(fileRoot(body.root), body.path, body.offset ?? 0, body.length ?? READ_WINDOW_MAX);
    },
    // KAI-122 lane H: one base64 page of a file's bytes (kairosd files-api file.read_bytes).
    "file.read_bytes": (body) => {
      schema(typeof body.path === "string" && body.path !== "", "/path");
      if (body.offset !== undefined) schema(Number.isInteger(body.offset) && body.offset >= 0, "/offset");
      if (body.length !== undefined) schema(Number.isInteger(body.length) && body.length >= 1 && body.length <= 147_456, "/length");
      return files.readBytes(fileRoot(body.root), body.path, body.offset ?? 0, body.length ?? 147_456);
    },
    // KAI-091 lane 9: the review diff, workspace roots only.
    "file.diff": (body) => {
      schema(typeof body.root === "object" && body.root !== null && body.root.kind === "workspace", "/root/kind");
      if (body.path !== undefined) schema(typeof body.path === "string" && body.path !== "", "/path");
      if (body.old_path !== undefined) schema(typeof body.old_path === "string" && body.old_path !== "", "/old_path");
      const key = fileRoot(body.root);
      return body.path === undefined ? files.diffList(key) : files.diffFile(key, body.path, body.old_path);
    },
    // KAI-241: Review's project view. Main is two commits behind origin, which only a fetch shows.
    "file.repo_status": (body) => {
      const repo = repositories.get(body.project_id);
      if (repo === undefined) refuse("E_NOT_FOUND", "that project has no repository on this machine", { root_kind: "repository", reason: "no_repository" });
      const commit = (n, subject, hours) => ({ oid: String(n).repeat(40), subject, author: "Demo", committed_at_ms: now() - hours * 3_600_000 });
      const incoming = body.fetch === true ? [commit(4, "fix(git): keep the private index copy on the same volume", 1), commit(3, "feat(desktop): the project view in Review", 2)] : [];
      return {
        path: repo.path, main_branch: "main", checked_out: "main", main_oid: "2".repeat(40), head_oid: "2".repeat(40), upstream: "origin/main",
        ahead: 0, behind: incoming.length, fetched_at_ms: body.fetch === true ? now() : now() - 3 * 3_600_000, fetch_error: null, incoming, outgoing: [],
        recent: [commit(2, "docs: the M14 work modes", 20), commit(1, "feat(ksp): file.diff lists an agent's changes", 30)], files: [], files_truncated: false,
      };
    },
    "file.stat": (body) => {
      schema(Array.isArray(body.paths) && body.paths.length >= 1 && body.paths.length <= 64, "/paths");
      return files.stat(fileRoot(body.root), body.paths);
    },
    "file.save": (body) => {
      // The whole request must fit one control frame (M4 section 8.1).
      if (new TextEncoder().encode(JSON.stringify(body)).length > MAX_CONTROL_BODY) refuse("E_FRAME", "the save is larger than one control frame");
      return mutate("file.save", body, ["root", "path", "text", "expected_disk_revision"], () => {
        const key = fileRoot(body.root);
        if (body.root.kind === "repository") refuse("E_READ_ONLY", "the repository root is read-only", { root_kind: "repository" });
        schema(typeof body.path === "string" && body.path !== "", "/path");
        schema(body.expected_disk_revision !== undefined, "/expected_disk_revision");
        return files.save(key, body.path, body.text, body.expected_disk_revision);
      });
    },
    // ------------------------------------------------ terminal connections (M4 section 6.4)
    "session.attach": async (body, connection) => {
      const session = currentSession(body);
      connection.session = session;
      return session.attach(connection, body.view_id);
    },
    "terminal.snapshot": (body, connection) => currentSession(body).snapshot(connection),
    "lease.acquire": (body, connection) => currentSession(body).acquireLease(connection, body.view_id, body.takeover === true),
    "terminal.resize": (body, connection) => currentSession(body).resize(connection, body.cols, body.rows, body.lease_gen),
  };

  // KAI-128 lane 3: schedules and report schedules, for the Schedule page.
  Object.assign(handlers, createScheduleState({ now, iso, uuidv7, mutate, ids: IDS, tasks, agents, builds, drainQueued: () => drainStarted }));
  // KAI-130 QChat port: QChat tabs, task chats, and the settings they read.
  // KAI-154: with the Orchestrator's tab, watch turn, live view, and Needs-you cards.
  Object.assign(handlers, createQChatState({ now, iso, uuidv7, tasks, ids: IDS }));

  function resolve(record, resolution) {
    const at = iso();
    Object.assign(record, { resolved_at: at, resolution, updated_at: at });
    emit("attention.resolved", { type: "attention", id: record.attention_id },
      { attention_id: record.attention_id, scope: record.scope, agent_id: record.agent_id, task_id: record.task_id, resolution, resolved_at: at, updated_at: at });
  }

  // ---------------------------------------------------------------- transport
  /** Types answered as unknown, to act out an older kairosd (KAI-122 lane H). */
  const disabled = new Set();
  async function handle(type, body, connection) {
    const handler = (disabled.has(type) ? undefined : handlers[type]) ?? refuse("E_UNKNOWN_TYPE", `unknown request type ${type}`);
    // kairosd checks the request schema before its handler. A type the checked-in
    // schema does not know yet (a lane not merged here) relies on the checks above.
    const known = registry?.lookup(type, body) !== undefined && registry !== null;
    if (known) {
      const violation = registry.validateBody(type, "request", body);
      if (violation !== null) refuse("E_SCHEMA", `${type} body does not match its schema`, { pointer: violation.pointer, keyword: violation.keyword });
    }
    const result = structuredClone(await handler(body, connection));
    if (known) {
      const violation = registry.validateBody(type, "response", result);
      if (violation !== null) warn(`demo: ${type} fails the KSP response schema at ${violation.path ?? violation.pointer} (${violation.reason ?? violation.keyword})`);
    }
    return result;
  }

  function open(kind, linkHandlers) {
    if (disposed || state !== "ready") return Promise.reject(Object.assign(new Error(REMEDIATION), { code: "E_DAEMON_UNAVAILABLE" }));
    let finish;
    const connection = {
      kind,
      subscription: null,
      session: null,
      open: true,
      closed: new Promise((resolve_) => { finish = resolve_; }),
      closeReason: undefined,
      async request(type, body) {
        if (!connection.open) throw new Error("the connection is closed");
        // KAI-130 QChat port: a waiting long poll (qchat.get with a revision) is idle by design,
        // so it does not hold the screenshot harness's settle; its answer still changes the page.
        const busy = !(type === "qchat.get" && typeof body?.revision === "number" && typeof body?.wait_ms === "number");
        if (busy) pending += 1;
        activity = now();
        requestCounts.set(type, (requestCounts.get(type) ?? 0) + 1);
        try {
          if (latencyMs > 0) await new Promise((done) => later(done, latencyMs));
          return { ok: true, body: await handle(type, structuredClone(body), connection) };
        } catch (error) {
          if (!(error instanceof Refusal)) warn(`demo: ${type} crashed: ${error?.stack ?? error}`);
          const known = error instanceof Refusal;
          return { ok: false, error: { code: known ? error.code : "E_INTERNAL", message: String(error?.message ?? error), retryable: known && error.retryable,
            ...(known && error.details !== undefined ? { details: error.details } : {}) } };
        } finally {
          if (busy) pending -= 1;
          activity = now();
        }
      },
      /** A client event frame (`terminal.ack`): the demo has no flow window. */
      event() {},
      input(key, inputSeq, leaseGen, payload) {
        const bytes = new Uint8Array(payload);
        later(() => {
          if (connection.session?.key.session_id === key.session_id) connection.session.input(connection, inputSeq, leaseGen, bytes);
        });
      },
      close() { drop("closed"); },
      // Daemon to client, in order, never re-entering the caller.
      push(type, body) {
        later(() => { if (connection.open) linkHandlers.onEvent({ v: 1, kind: "evt", type, body: structuredClone(body) }); });
      },
      binary(frameKind, key, position, bytes) {
        const copy = new Uint8Array(bytes).slice().buffer;
        later(() => { if (connection.open) linkHandlers.onBinary?.({ kind: frameKind, session_id: key.session_id, runtime_epoch: key.runtime_epoch, position, bytes: copy }); });
      },
      drop,
    };
    function drop(reason) {
      if (!connection.open) return;
      connection.open = false;
      connection.closeReason = reason;
      connections.delete(connection);
      for (const session of sessions.values()) session.detach(connection);
      finish();
    }
    connections.add(connection);
    return Promise.resolve({ conn: connection, hello: { protocol: { major: 1, minor: 0 }, daemon_epoch: 1, daemon_state: "ready", capabilities: [], limits: LIMITS, host_link: "attached" } });
  }

  const status = () => state === "ready"
    ? { state: "ready", remediation: null, hello: null, startedBy: "already-running", elapsedMs: 0 }
    : { state, remediation: state === "failed" ? REMEDIATION : null };

  return {
    ids: IDS,
    open,
    status: async () => status(),
    ensureStarted: async () => { state = "ready"; return status(); },
    /** Changes a file behind the app's back, to provoke a save conflict or a refresh. */
    writeExternal(root, path, text) { files.write(rootKey(root), path, text); },
    /** Deletes a file behind the app's back. */
    removeExternal(root, path) { files.remove(rootKey(root), path); },
    /** Answers `type` with E_UNKNOWN_TYPE from now on (on: true) or again normally, as an older kairosd would. */
    disableType(type, on = true) { if (on) disabled.add(type); else disabled.delete(type); },
    /** Ends every control connection, as a daemon restart would. */
    dropControlConnections() {
      for (const connection of [...connections]) if (connection.kind === "control") connection.drop("daemon_lost");
    },
    /** KAI-240: gives an agent agent.get's notices (`{}` takes them away), with the schedule event kairosd sends. */
    setNotices(agentId, fields) {
      notices.set(agentId, fields);
      emit("schedule.updated", { type: "schedule", id: uuidv7() }, { task_id: agentOf(agentId).task_id, action: "resume", state: "pending", revision: 1 });
    },
    transcriptTail: (sessionId) => sessions.get(sessionId)?.tail ?? "",
    /** A session's daemon-side view (dims, state, head_seq), or null. */
    sessionView: (sessionId) => sessions.get(sessionId)?.view() ?? null,
    /** How many requests of each type the app has sent since the page loaded. */
    requestCounts: () => Object.fromEntries(requestCounts),
    /** For the screenshot harness: requests in flight and milliseconds since the last one. */
    activity: () => ({ pending, idleMs: now() - activity }),
    feedback: () => structuredClone(feedback),
    dispose() {
      disposed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const connection of [...connections]) connection.drop("closed");
    },
  };
}

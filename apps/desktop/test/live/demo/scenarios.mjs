// The screenshot scenarios (KAI-091 lane 7). `query` goes to the demo page
// (README.md lists the parameters). Steps run in order; each waits a few seconds
// for its target. A scenario with `needs: "step"` is skipped, not failed, when
// its first step finds nothing: that view does not exist on the branch yet.
//
// Step forms:
//   { agent: "working" }            click that fixture agent's row
//   { click: "css selector" }       click the first match
//   { clickAll: "css selector" }    click every match (none is fine)
//   { clickText: "View Context" }   click the first button, tab, menu or tree item with that text
//   { type: "ls" }                  type into the focused element
//   { press: "Enter" }              press Enter, Escape, or Tab
//   { waitFor: "css selector" }     wait for a visible match (larger than 1 px)
//   { eval: "js expression" }       run in the page; window.__kairosDemo is available

/** Lane 3 folds each card's agents under a toggle; open the closed ones first. */
const showAgents = { clickAll: ".fq-agents-toggle[aria-expanded=false]" };
/** The task plan, switched from the rendered view to the editor. */
const editPlan = [{ clickText: "View Context" }, { clickText: "plan.md" }, { clickText: "Edit" }, { waitFor: ".cm-content" }];
/** An agent changes the same file the editor holds with unsaved text. */
const changeOnDisk = `window.__kairosDemo.daemon.writeExternal({ kind: "task", task_id: window.__kairosDemo.ids.tasks.workbench }, "plan.md", "# Rewritten by an agent\\n")`;

/** Lane 9: open the working agent, then Review mode, which leads with its Changes panel. */
const reviewWorking = [showAgents, { agent: "working" }, { waitFor: ".xterm-rows" }, { clickText: "Review" }, { waitFor: ".review-row" }];
const reviewRow = (path) => `.review-row[title='${path}']`;
/** KAI-091 lane 10: Cmd+K through the app's one capture-phase keydown listener. */
const openPalette = [{ eval: "window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', metaKey: true, bubbles: true, cancelable: true }))" }, { waitFor: ".cmd-palette" }];

/** KAI-130 QChat port: the rail's QChat tab, the side panel, and the selected task's chat. */
const skipTour = { clickText: "Skip" };
const openSettings = { eval: "window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true, cancelable: true }))" };
const cleanerRun = [skipTour, openSettings, { clickText: "Harness" }, { clickText: "Clean up tasks" }, { waitFor: "[aria-label='Archive KAI-094']" }];
const openRow = (key) => ({ clickText: key });
/** Fails the scenario unless the sidebar shows this task's card while Settings stays open. */
const shownInRail = (alias) => ({ eval: `(() => { const id = window.__kairosDemo.ids.tasks.${alias}; const card = document.querySelector('.queue-rail [data-task-id="' + id + '"]'); const box = card?.getBoundingClientRect();
  if (!box || box.height < 1 || box.top < 0 || box.top > innerHeight) throw new Error("${alias} is not shown in the sidebar"); if (!document.querySelector(".settings-page")) throw new Error("Settings closed"); })()` });
/** KAI-295: the order the Provider order card shows, checked. */
const orderIs = (...names) => ({ eval: `(() => { const shown = [...document.querySelectorAll(".settings-provider-order li:not(.off) label span")].map((s) => s.textContent).join(" "); if (shown !== ${JSON.stringify(names.map((n, i) => `${i + 1}. ${n}`).join(" "))}) throw new Error("order is " + shown); })()` });
const providerCard = [skipTour, openSettings, { clickText: "Harness" }, { waitFor: ".settings-provider-order" }, { eval: "document.querySelector('.settings-provider-order').scrollIntoView({ block: 'center' })" }, orderIs("Claude", "Codex", "Copilot")];
const row = (provider) => `.settings-provider-order [data-provider=${provider}]`;
const qchatTab = [skipTour, { click: "[title^='Queue chat:']" }, { waitFor: ".qchat-msg" }];
/** KAI-231: dock QChat on the right in Settings, then open it beside the queue from its tab. */
const qchatSide = [skipTour, openSettings, { clickText: "Harness" }, { click: "[aria-label='QChat position'] [role=radio]:nth-child(2)" }, { click: ".settings-back" },
  { click: "[title^='Queue chat:']" }, { waitFor: ".qchat-side .qchat-msg" }];
/** KAI-154: QChat opens on the Orchestrator; the App assistant's tabs are one switch away. */
const assistantMode = [{ click: ".qchat-mode.assistant" }, { waitFor: ".qchat-tabs" }];
const taskChat = [skipTour, showAgents, { agent: "working" }, { click: "[aria-label='Show inspector']" }, { waitFor: ".inspector-switch" }, { click: ".inspector-switch [role=tab]:nth-child(2)" }, { waitFor: ".inspector-chat .qchat-msg" }];

/** KAI-241: Review with no task picked: the project's main branch, worktree and docs, and the title's search. */
const pressTab = (title) => ({ eval: `(() => { const tab = [...document.querySelectorAll(".dv-tab")].find((el) => el.textContent.trim() === ${JSON.stringify(title)}); for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) tab.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0 })); })()` });
const projectView = [skipTour, { clickText: "Review" }, { waitFor: "[aria-label='To pull']" }];

/** KAI-240: fill the demo project's and tasks' data.md past the demo's limit, so the full notice shows. */
const fillData = { eval: `(() => { const { daemon, ids } = window.__kairosDemo; const text = "# data\\n\\n" + Array.from({ length: 125 }, (_, i) => "- Demo entry " + i + ": heavy jobs run one at a time through the queue.").join("\\n") + "\\n";
  for (const id of Object.values(ids.projects)) daemon.writeExternal({ kind: "project", project_id: id }, "data.md", text);
  for (const id of Object.values(ids.tasks)) daemon.writeExternal({ kind: "task", task_id: id }, "data.md", text); })()` };

export const SCENARIOS = [
  { name: "data-full-project", query: { fresh: 1 }, steps: [fillData, ...projectView, pressTab("Docs"), { waitFor: ".files-docs .data-full-notice" }, { clickText: "data.md" }, { waitFor: ".files-editor .data-full-notice" }] },
  { name: "data-full-task", query: { fresh: 1 }, steps: [fillData, skipTour, { clickText: "View Context" }, { clickText: "data.md" }, { waitFor: ".files-editor .data-full-notice" }] },
  { name: "data-full-settings", query: { fresh: 1 }, steps: [fillData, skipTour, openSettings, { waitFor: ".data-full-notice" }] },
  { name: "review-project", query: { fresh: 1 }, needs: "step", steps: projectView },
  { name: "review-project-worktree", query: { fresh: 1 }, needs: "step", steps: [...projectView, pressTab("Worktree"), { waitFor: ".files-tree-row" }] },
  { name: "review-project-docs", query: { fresh: 1 }, needs: "step", steps: [...projectView, pressTab("Docs"), { waitFor: ".files-docs .files-tree-row" }, { click: ".files-docs .files-tree-row" }, { eval: "new Promise((r) => setTimeout(r, 800))" }] },
  { name: "review-search", query: { fresh: 1 }, needs: "step", steps: [...projectView, { click: ".task-badge" }, { waitFor: ".scope-option" }, { type: "kai" }] },
  { name: "review-search-light", query: { fresh: 1 }, colorScheme: "light", needs: "step", steps: [...projectView, { click: ".task-badge" }, { waitFor: ".scope-option" }] },
  { name: "supervise", query: {} },
  // KAI-231: Settings › Appearance › Task appearance › Style.
  { name: "appearance-tasks", query: {}, needs: "step", steps: [skipTour, openSettings, { clickText: "Appearance" }, { waitFor: "[aria-label='Style']" }, { eval: "document.querySelector(\"[aria-label='Style']\").scrollIntoView({ block: 'start' })" }] },
  { name: "supervise-minimal", query: {}, needs: "step", steps: [skipTour, openSettings, { clickText: "Appearance" }, { click: "[aria-label='Style'] [role=radio]:nth-child(1)" }, { click: ".settings-back" }, { waitFor: ".sv-tile-foot" }] },
  { name: "agent-working", query: { agent: "working" }, steps: [showAgents, { agent: "working" }, { waitFor: ".xterm-rows" }] },
  { name: "agent-approval", query: {}, steps: [showAgents, { agent: "approval" }, { waitFor: ".xterm-rows" }] },
  { name: "agent-blocked", query: {}, steps: [showAgents, { agent: "blocked" }, { waitFor: ".xterm-rows" }] },
  { name: "agent-done", query: {}, steps: [showAgents, { agent: "done" }, { waitFor: ".xterm-rows" }] },
  { name: "terminal-typing", query: {}, steps: [showAgents, { agent: "idle" }, { waitFor: ".xterm-rows" }, { eval: "new Promise((r) => setTimeout(r, 400))" },
    { click: ".xterm-helper-textarea" }, { eval: "document.querySelector('.xterm-helper-textarea').focus()" }, { type: "git status" }, { press: "Enter" }] },
  { name: "supervise-light", query: {}, colorScheme: "light" },
  { name: "agent-light", query: { agent: "working" }, colorScheme: "light", steps: [showAgents, { agent: "working" }, { waitFor: ".xterm-rows" }] },
  { name: "task-plan", query: {}, needs: "step", steps: [{ clickText: "View Context" }, { clickText: "plan.md" }] },
  { name: "plan-and-terminal", query: {}, needs: "step", steps: [{ clickText: "View Context" }, { clickText: "plan.md" }, showAgents, { agent: "working" }] },
  { name: "task-context-files", query: {}, needs: "step", steps: [{ clickText: "View Context" }] },
  { name: "new-task", query: {}, needs: "step", steps: [{ click: "[aria-label='New task']" }] },
  { name: "new-project", query: {}, needs: "step", steps: [{ click: "[aria-label='New project']" }] },
  { name: "completed-tab", query: {}, needs: "step", steps: [{ clickText: "Completed" }] },
  { name: "file-source", query: {}, needs: "step", steps: [{ clickText: "View Context" }, { clickText: "context.json" }, { waitFor: ".cm-content" }] },
  { name: "editor", query: {}, needs: "step", steps: editPlan },
  { name: "editor-conflict", query: {}, needs: "step", steps: [...editPlan, { click: ".cm-content" }, { eval: "document.querySelector('.cm-content').focus()" },
    { type: "Unsaved note. " }, { eval: changeOnDisk }, { waitFor: "[role=alert]" }] },
  { name: "review-mode", query: {}, needs: "step", steps: [showAgents, { agent: "done" }, { clickText: "Review" }] }, // KAI-122: Review hides the rail, so select first.
  { name: "prototype-mode", query: {}, needs: "step", steps: [{ clickText: "Prototype" }] },
  // KAI-091 lane 9: Review mode on the working agent's worktree (demo-fixtures WORKING_REVIEW_CHANGES).
  { name: "review-changes", query: {}, needs: "step", steps: reviewWorking },
  { name: "review-diff", query: {}, needs: "step", steps: [...reviewWorking, { click: reviewRow("apps/desktop/src/renderer/queue/TaskCard.tsx") }, { waitFor: ".cm-mergeView" }] },
  { name: "review-diff-unified", query: {}, needs: "step", steps: [...reviewWorking, { click: reviewRow("apps/desktop/src/renderer/queue/TaskCard.tsx") }, { waitFor: ".cm-mergeView" }, { click: "[aria-label='Unified']" }, { waitFor: ".review-merge-unified .cm-content" }] },
  { name: "review-rename", query: {}, needs: "step", steps: [...reviewWorking, { click: ".review-row.status-renamed" }, { waitFor: ".cm-mergeView" }] },
  { name: "review-binary", query: {}, needs: "step", steps: [...reviewWorking, { click: reviewRow("apps/desktop/assets/icon.png") }, { waitFor: ".review-diff .review-notice" }] },
  { name: "review-light", query: {}, needs: "step", colorScheme: "light", steps: [...reviewWorking, { click: reviewRow("apps/desktop/src/renderer/queue/TaskCard.tsx") }, { waitFor: ".cm-mergeView" }] },
  { name: "review-entry", query: {}, needs: "step", steps: [{ click: ".fq-details-toggle" }, { waitFor: ".fq-detail-agent" }, { eval: "document.querySelector('.fq-detail-agent:last-of-type').scrollIntoView({ block: 'center' })" }] },
  { name: "review-from-details", query: {}, needs: "step", steps: [{ click: ".fq-details-toggle" }, { waitFor: ".fq-detail-agent" }, { clickText: "Review changes" }, { waitFor: ".review-row" }] },
  { name: "closed-group", query: {}, needs: "step", steps: [{ click: ".group-header" }] },
  { name: "agent-names", query: {}, steps: [showAgents, { waitFor: ".fq-agent-desc" }] },
  { name: "command-palette", query: {}, needs: "step", steps: openPalette },
  { name: "palette-search", query: {}, needs: "step", steps: [...openPalette, { type: "rev" }, { waitFor: ".cmd-item.selected" }] },
  { name: "palette-agents", query: {}, needs: "step", steps: [...openPalette, { type: "queue" }, { waitFor: ".cmd-agent" }] },
  { name: "palette-over-terminal", query: {}, needs: "step", steps: [showAgents, { agent: "working" }, { waitFor: ".xterm-rows" }, { eval: "document.querySelector('.xterm-helper-textarea').focus()" }, ...openPalette, { type: "plan" }] },
  { name: "qchat-tab", query: {}, needs: "step", steps: qchatTab },
  { name: "qchat-orchestrator", query: {}, needs: "step", steps: [...qchatTab, { waitFor: ".qchat-live-lines" }, { waitFor: ".qchat-needs-line" }] },
  { name: "qchat-all", query: { allproject: "1" }, needs: "step", steps: [...qchatTab, { waitFor: ".qchat-projects" }] },
  { name: "qchat-project", query: { allproject: "1" }, needs: "step", steps: [...qchatTab, { waitFor: ".qchat-projects" }, { click: ".qchat-project" }, { waitFor: ".qchat-scope.covers .fq-link" }, { waitFor: ".qchat-live-lines" }] },
  { name: "qchat-other-project", query: { allproject: "1" }, needs: "step", steps: [...qchatTab, { waitFor: ".qchat-projects" }, { click: ".qchat-project:nth-child(2)" }, { waitFor: ".qchat-empty" }] },
  { name: "qchat-orchestrator-light", query: {}, needs: "step", colorScheme: "light", steps: [...qchatTab, { waitFor: ".qchat-live-lines" }] },
  { name: "qchat-responding", query: {}, needs: "step", steps: [...qchatTab, ...assistantMode, { click: ".qchat-composer textarea" }, { eval: "document.querySelector('.qchat-composer textarea').focus()" }, { type: "What goes first now?" }, { press: "Enter" }, { waitFor: ".qchat-live" }] },
  { name: "qchat-new-tab", query: {}, needs: "step", steps: [...qchatTab, ...assistantMode, { click: ".qchat-tab-add" }, { waitFor: ".qchat-empty" }] },
  { name: "qchat-side", query: {}, needs: "step", steps: qchatSide },
  // KAI-165: with the Orchestrator's chat open beside Supervise, the pane its running turn looks at wears its color.
  { name: "supervise-orchestrator-looking", query: {}, needs: "step", steps: [...qchatSide, { waitFor: ".sv-tile.orchestrator .sv-orchestrator" }] },
  { name: "qchat-task", query: {}, needs: "step", steps: taskChat },
  { name: "qchat-light", query: {}, needs: "step", colorScheme: "light", steps: qchatSide },
  // KAI-295: Settings › Task cleaner: the report after a run, then after one Archive and one Undo.
  { name: "task-cleaner-report", query: {}, steps: cleanerRun },
  { name: "task-cleaner-decided", query: {}, steps: [...cleanerRun, { click: "[aria-label='Archive KAI-094']" }, { eval: "document.querySelector('.settings-cleaner-group summary').click()" },
    { waitFor: "[aria-label='Undo archiving KAI-094']" }, { click: "[aria-label='Undo archiving KAI-210']" }, { click: "[aria-label='Keep FOC-164']" }] },
  // Complete closes the task; its name shows it under Completed, Undo gives the old status back.
  { name: "task-cleaner-completed", query: {}, steps: [...cleanerRun, { click: "[aria-label='Complete KAI-094']" }, { clickText: "Completed (1)" }, { waitFor: "[aria-label='Undo completing KAI-094']" }, openRow("KAI-094"), shownInRail("release")] },
  { name: "task-cleaner-reopened", query: {}, steps: [...cleanerRun, { click: "[aria-label='Complete KAI-094']" }, { clickText: "Completed (1)" }, { click: "[aria-label='Undo completing KAI-094']" }, { waitFor: "[aria-label='Complete KAI-094']" }] },
  { name: "task-cleaner-other-project", query: {}, steps: [...cleanerRun, openRow("FOC-164"), shownInRail("network")] },
  { name: "provider-order-dragging", query: {}, steps: [...providerCard, { drag: row("copilot"), by: -62, hold: true }, { waitFor: ".settings-provider-order .held" }] },
  { name: "provider-order-dropped", query: {}, steps: [...providerCard, { drag: row("copilot"), by: -62 }, orderIs("Copilot", "Claude", "Codex"),
    // A drag back to its place and a plain click on a row's name: the first saves nothing, the second unticks.
    { drag: row("claude"), by: 8 }, orderIs("Copilot", "Claude", "Codex"), { click: `${row("codex")} label` }, orderIs("Copilot", "Claude")] },
  { name: "qchat-settings", query: {}, needs: "step", steps: [skipTour, openSettings, { clickText: "Harness" }, { waitFor: ".settings-qchat-clear" }, { eval: "document.querySelector('[aria-label=\"QChat Orchestrator\"]').scrollIntoView({ block: 'start' })" }] },
  { name: "host-attention", query: { host: "1" } },
  { name: "empty", query: { empty: "1" } },
  { name: "daemon-failed", query: { daemon: "failed" } },
  // KAI-203: a status-bar provider's usage details, rising from the bar.
  { name: "usage-details", query: { providers: "1" }, needs: "step", steps: [skipTour, { click: ".usage-meters > .usage-meters-inner .usage-provider[data-provider=kimi]" }, { waitFor: ".usage-details" }] },
  { name: "usage-details-light", query: { providers: "1" }, needs: "step", colorScheme: "light", steps: [skipTour, { click: ".usage-meters > .usage-meters-inner .usage-provider[data-provider=claude]" }, { waitFor: ".usage-details" }] },
  { name: "usage-copilot", query: { providers: "1" }, needs: "step", steps: [skipTour, { click: ".usage-meters > .usage-meters-inner .usage-provider[data-provider=copilot]" }, { waitFor: ".usage-details" }] },
  // No agents, so every signed-in provider shows, Antigravity included.
  { name: "usage-antigravity", query: { empty: "1" }, needs: "step", steps: [skipTour, { click: ".usage-meters > .usage-meters-inner .usage-provider[data-provider=antigravity]" }, { waitFor: ".usage-details" }] },
  // KAI-195: Settings › Updates says whether a drain is needed; the pill opens it, and Drain now asks first.
  { name: "updates-none", query: {}, needs: "step", steps: [skipTour, openSettings, { waitFor: ".updates-state.none" }] },
  { name: "updates-pill", query: { drain: "1" }, needs: "step", steps: [skipTour, { waitFor: ".updates-pill" }] },
  { name: "updates-needed", query: { drain: "1" }, needs: "step", steps: [skipTour, { click: ".updates-pill" }, { waitFor: ".updates-state.needed" }] },
  { name: "updates-needed-light", query: { drain: "1" }, needs: "step", colorScheme: "light", steps: [skipTour, { click: ".updates-pill" }, { waitFor: ".updates-state.needed" }] },
  { name: "updates-confirm", query: { drain: "1" }, needs: "step", steps: [skipTour, { click: ".updates-pill" }, { click: ".updates-drain" }, { waitFor: ".updates-confirm" }] },
  { name: "updates-waiting", query: { drain: "1", builds: "1" }, needs: "step", steps: [skipTour, { click: ".updates-pill" }, { click: ".updates-drain" }, { click: ".updates-confirm button.danger" }, { waitFor: ".updates-state.waiting" }] },
  { name: "updates-running", query: { drain: "1" }, needs: "step", steps: [skipTour, { click: ".updates-pill" }, { click: ".updates-drain" }, { click: ".updates-confirm button.danger" }, { waitFor: ".updates-state.running" }] },
];

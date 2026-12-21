// Every renderer stylesheet, in cascade order. Both entries import this one
// module (main.tsx for the desktop, mobile/entry.tsx for the phone build and
// the native iOS app), so the phone cannot ship without the theme tokens
// again (KAI-111: it had only app.css and mobile.css, which read --fq-*
// variables nothing defined, so it rendered unstyled). Tests never load it.
import "@xterm/xterm/css/xterm.css";
import "./theme/tokens.css";
import "./workbench-host/workbench-host.css";
import "./app.css";
import "./shell/shell.css";
import "./files/files.css";
import "./review/review.css";
import "./walkthrough/walkthrough.css";
import "./commands/commands.css"; // KAI-091 lane 10: the command palette
import "./mobile/mobile.css";
import "./settings/settings.css"; // KAI-127: Focus Queue's Settings page
import "./settings/device/device.css"; // KAI-306: the device menu and a phone's settings
import "./settings/analytics/analytics.css"; // KAI-127: Token analytics
import "./settings/sections/appearance.css"; // KAI-127 lane 2
import "./settings/sections/general.css"; // KAI-127 lane 2
import "./settings/sections/reports.css"; // KAI-127 lane 5
import "./supervise/supervise.css"; // KAI-107: the Supervise multiplexer
import "./viewers/library.css"; // KAI-115: the task library panel
import "./queue/compact-queue.css"; // KAI-119: the compact queue window
import "./development/development.css"; // KAI-110 lane 4: the development process
import "./file-drop/file-drop.css"; // KAI-174: files dragged onto the window
import "./taskmap/taskmap.css"; // KAI-130: dependency tree, Kanban board, grid list
import "./schedule/schedule.css"; // KAI-128 lane 3: the Schedule timeline page
import "./capacity/capacity.css"; // KAI-129: Focus Queue's capacity panel
import "./usage-limits/usage-limits.css"; // KAI-173: the status bar's usage-limit meters
import "./qchat/qchat.css"; // KAI-130 QChat port: Focus Queue's queue chat
import "./viewers/latex.css"; // KAI-122 lane I: the LaTeX views
import "./devices-sync/devices-sync.css"; // KAI-193 L4: Devices and sync
import "./updates/updates.css"; // KAI-195: Settings › Updates and its title-bar pill
import "./agent-notices.css"; // KAI-240: why messages do not reach an agent, over its terminal
import "./agent-role.css"; // KAI-236: the task orchestrator's icon, its drag, and its card
import "./vault/vault.css"; // KAI-298: the Project Vault tab and Vault Manager
import "./chat/chat.css"; // KAI-299: the Chat view of an agent (Settings › Appearance › Agent view)
import "./theme/glass.css"; // KAI-223: Liquid Glass, last so it overrides the containers it clears
import "./theme/no-outlines.css"; // KAI-325 staging preview: remove outlines, borders, and dividers

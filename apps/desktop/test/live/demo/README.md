# Demo bridge and screenshot harness

The real renderer, running in a browser against an in-memory stand-in for `kairosd`. Use it to see UI work without a daemon or a Tauri build. Dev-only: nothing here reaches the production bundle.

## Take screenshots

Needs Node, installed dependencies (`pnpm install`), and Google Chrome in `/Applications` (or set `KAIROS_CHROME`). Run from the repository root:

```sh
node apps/desktop/test/live/demo/screenshot.mjs --out /tmp/kai091-shots
```

The script builds the workspace packages, starts the demo server, and writes 1440x900 PNGs plus `manifest.json`. The manifest records the commit, each scenario's steps, console errors, and demo warnings.

| Option | Effect |
|---|---|
| `--only supervise,agent-light` | Run some scenarios |
| `--ref <branch or sha>` | Screenshot another commit with this harness: export, offline install, build, run |
| `--scenarios my.mjs` | Use your own `SCENARIOS` list (step forms: top of `scenarios.mjs`) |
| `--no-build` | Skip `tsc -b apps/desktop` |

`--scenarios apps/desktop/test/live/demo/scenarios.toolbar.mjs` checks the top bar at 900, 1024 and 1440 px: one line, nothing overlapping, and every control still reachable.
`scenarios.menu-focus.mjs` checks that a choice in a menu gives the keyboard focus back to its button, unless the choice opens a field or dialog.

`scenarios.status-menu.mjs` checks that the status in an agent's pane and in a Supervise pane opens the agent's menu, whole and on top (KAI-335).

Exit status 1 means a page failed: the bridge never installed, a required step found nothing, the page threw, or a PNG had the wrong size. Scenarios marked `needs: "step"` report `skip` on branches that lack the view.

`--scenarios apps/desktop/test/live/demo/scenarios.notices.mjs` checks the notices over a terminal (a waiting message, hooks off) in Supervise and on the phone: one line, and the terminal keeps its size.

## Use it in a browser

```sh
pnpm exec tsc -b apps/desktop
pnpm --filter @kairos/desktop exec vite --config test/live/demo/vite.demo.config.mjs
open "http://127.0.0.1:5199/test/live/demo/index.html"
```

| Query parameter | Effect |
|---|---|
| `fresh=1` | Clear saved view state first |
| `agent=working` | Preselect a fixture agent (the 1.9a shell's saved selection) |
| `daemon=failed` | Start with the coordinator unavailable; Retry recovers |
| `empty=1` | No projects |
| `allproject=1` | Add the built-in All project |
| `host=1` | Add a host attention record |
| `live=0` | Replay transcripts at once; short session transitions |
| `latency=400` | Delay every request, to see loading states |
| `tones=1` | KAI-127 status colors: an unread turn end (`idle`) and completion (`done`) read green until viewed, and `blocked` ends on a Claude API error (red) |
| `providers=1` | KAI-203 usage meters: three agents use Claude, Kimi, and Copilot, so the status bar shows four providers (the default project's agents are Codex only, so it shows Codex) |
| `pause=20000` | KAI-220: how long an agent's Pause takes, in ms (default 2000); `pause=fail` refuses it |
| `nodes=1` | KAI-191: a gateway with three SSH nodes in the Device box (`build-2` answers, `build-3` is unreachable, `build-4` is off), the capacity panel on, and Open screen recorded in `window.__kairosDemo.opened` |
| `drain=1` | KAI-195 Settings › Updates: two commits since the last drain need one (a migration and a kairos-pty change), so the title-bar pill and the card say Drain needed; Drain now starts a pretend job |

State lives for one page load. In the browser console:

```js
const d = window.__kairosDemo;
// Change a file behind the app, to provoke a save conflict.
d.daemon.writeExternal({ kind: "task", task_id: d.ids.tasks.workbench }, "plan.md", "# Changed by an agent\n");
// Delete a file behind the app (writeExternal also takes a Uint8Array).
d.daemon.removeExternal({ kind: "task", task_id: d.ids.tasks.workbench }, "evidence/handoff.md");
// End the control connection, as a daemon restart would.
d.daemon.dropControlConnections();
```

## Fixtures

| Project | Task alias (key) | Status, priority | Agent aliases (state) |
|---|---|---|---|
| Kairos | `workbench` (KAI-091, pinned) | in-progress, critical | `working` (running), `approval` (waiting_approval) |
| Kairos | `terminal` (KAI-056) | in-progress, high | `blocked` (blocked), `idle` (waiting_input) |
| Kairos | `shell` (KAI-087) | qa, medium | `done` (completed, verified) |
| Kairos | `release` (KAI-094) | backlog, low | none |
| Kairos | `providers` (KAI-075) | resolved, medium | none |
| ECC Focus Queue | `network` (FOC-164) | in-progress, high | `quiet` (running, stale), `sleeping` (no runtime) |

Every task and project has Markdown context files. Each repository and workspace has a small source tree with a binary file and a CRLF file. Kairos trees add `docs/samples/` (a log too large for one `file.read`, and a very long line); the Kairos repository adds two symlinks.

## What is real

- The app's own `ControlConnection` and `TerminalViews` (`bridge/`), so load IDs, subscribe-then-snapshot, and the terminal port protocol match the app.
- The KSP schema check on every request and response the checked-in schema knows.
- Task, revision, receipt, and file rules copied from `kairosd` (lane 1 commit `7754027`, lane 2 commit `4d59daa`).

## Where it differs from `kairosd`

- No process runs. Terminals replay a canned transcript, then a line echo shell answers.
- The demo refuses no request type. A call outside `CALLABLE_TYPES` logs a warning, because the app would refuse it.
- A new task or project gets starter context files immediately.
- Symlinks are simplified: a link either points inside its root or is refused.
- No agent uses the primary checkout as its workspace, so only the repository root is read-only.
- QChat (`demo-qchat.mjs`) has two seeded tabs and two seeded task chats. A message gets a canned reply after 1.5 s, with no provider turn. A waiting `qchat.get` long-poll does not count as pending, so `settle()` can finish while QChat is open.

## Tests

```sh
pnpm exec tsc -b apps/desktop
(cd apps/desktop && node --test test/demo-bridge.test.mjs)
```

`test/renderer.test.mjs` refuses demo strings and files in `dist-renderer`.

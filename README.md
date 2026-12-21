# Kairos

**Kairos is a workbench for running many coding agents that share one memory.** Its context engine saves the decisions, rules and preferences you give one agent, then briefs future agents with the context that matters for its task. You don't have to explain your project again each time.

Around that, Kairos gives you side-by-side agent terminals, a canvas for UI prototypes, and orchestrators that run other agents for you. It works with Claude Code, Codex, GitHub Copilot, Gemini, Antigravity and Kimi, using the sign-ins you already have. Your projects, tasks and context are stored on your own computer.

> [!WARNING]
> **Kairos is alpha software.** It is developed and used every day on one Mac. Installing it on another Mac has not been tested, and the Windows and Linux integrations have not been tested at all. Expect bugs, and keep your work committed. There are no signed downloads: you build it from source.

## The context engine

This is what sets Kairos apart. The memory belongs to your projects, not to one agent or one provider, so something you tell Claude Code today can brief Codex tomorrow.

1. **Capture.** As you type prompts to your agents, Kairos picks out what will still matter later, such as a rule, a decision or a preference, and saves it as a one-line fact. Agents can save facts too.
2. **Scope.** Each fact is filed under you (every project), one project, or one task. A personal preference follows you everywhere, and a detail of one task doesn't clutter the others.
3. **Select.** When an agent starts, Kairos chooses facts for that task within a fixed budget of about 800 tokens. Each scope gets a share, and the newest facts go first. If some don't fit, the agent is told how many and where to read them.
4. **Protect.** Likely secrets are refused. Instructions hidden in files or tool output are not saved as facts, so they can't steer later agents.

**You stay in control.** Facts are lines in ordinary Markdown files that you can read, edit or delete. Kairos records why it kept or refused each one, and you can turn capture off. Each task also has its own folder for the plan, log and evidence, so a new agent can pick up where the last one stopped.

Automatic capture is still being tuned, so check what it saves.

## What else it does

- **Agent multiplexer.** Watch up to six live agent terminals at once, with more on further pages. Drag panes to rearrange them, zoom into one, and see who is working, waiting for you, or finished. Agents keep running when you close the window.
- **UI prototyping.** An agent opens a mockup in the canvas. You edit it directly on the page and leave comments, and the agent gets your changes back as structured data it can act on.
- **Orchestration.** Make one agent a task's orchestrator and it starts and directs the others, each in its own Git worktree. A project-wide Orchestrator can also watch your open agents (*experimental*), answer routine questions, nudge ones that stop early, and bring you only what needs a decision.
- **Process view (*experimental*).** Track a project's development plan by phase, step and module, with a project map and agent contracts.
- **Task matching.** Kairos files new work under the task it belongs to, or starts a new one, so related agents share context.
- **Review and scheduling.** Read an agent's changes and evidence in one place, and schedule agents to start later.
- **Phone access.** Check on agents, answer them and start new ones from your [iPhone or Android phone](#use-it-on-your-phone).

## Status

| Platform | State |
|---|---|
| macOS 15 or later, Apple silicon | Works on the development Mac. A fresh install is untested |
| macOS on Intel | Untested |
| Linux | Untested. An install script exists; it has only run in test containers. The desktop app has opened on one Ubuntu 24.04 computer, in development mode |
| Windows | Untested. An install script exists; nothing has run on a Windows computer. No desktop app package yet |
| iPhone app | Works on the development iPhone. You build it with Xcode |
| Android | No native app yet. The web app should work in Chrome, but is untested |

## Install

Every system needs Git and at least one agent CLI, already signed in. Start by getting the code:

```sh
git clone https://github.com/haelyra/Kairos-IDE.git
cd Kairos-IDE
```

Then run the script for your system. It checks what you have, shows each tool it wants to install, and asks before it does. If it stops, it names the step and the log, and you can run it again.

### macOS

```sh
scripts/install.sh
open ~/Applications/Kairos.app
```

A short walkthrough helps you connect an agent, create a project and start your first task.

### Linux (untested)

For Ubuntu 24.04 and Debian 13 or newer. On older ones such as Debian 12, and on Fedora, Rocky Linux and RHEL, the same script installs the background services and the `kairos` command, without the desktop app.

```sh
scripts/install.sh
```

Then open Kairos from your applications menu. To install only the background services and the `kairos` command, add `--skip-app`. To run the app from source, follow [Desktop app on Linux](docs/install.md#desktop-app-on-linux-experimental).

### Windows 11 (untested)

In PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

This is written to install the background services and the `kairos` command. Nobody has run it on a Windows computer, and there is no desktop app package yet.

The [install guide](docs/install.md) has the requirements for each system, updating, uninstalling and common problems.

## Use it on your phone

Your phone connects to Kairos on your Mac over [Tailscale](https://tailscale.com/download), a private network between your own devices. The Mac must be on and awake.

- **iPhone or Android, web app:** pair in the browser, then add Kairos to your Home Screen. There is nothing to build.
- **iPhone, native app:** build it with Xcode and install it over a cable. A free Apple account works, but the app must be renewed every 7 days.

Steps for each are in the [phone guide](docs/phone.md). Neither app is in the App Store or Google Play.

## Documentation

| Read | For |
|---|---|
| [Install guide](docs/install.md) | Requirements, updating, uninstalling, troubleshooting |
| [Phone guide](docs/phone.md) | iPhone and Android setup |
| [Command line](docs/usage-cli.md) | Every `kairos` command |
| [Developer guide](docs/developer-guide.md) | Building, testing and the rules for changes |
| [Technical design](docs/technical-design-master-plan.md) | How Kairos is designed, with one document per part in [docs/modules](docs/modules) |
| [Product requirements](prd.md), [decisions](plan.md) | What Kairos is meant to do, and why |

Kairos is written in TypeScript (the background service, command line and interface) and Rust (the terminal host and the Tauri 2 desktop app), with SQLite for storage.

## Feedback

If an install step fails, Kairos can file a public GitHub issue for you. The first time, it shows you the text and asks; see [failure reports](docs/install.md#failure-reports).

For anything else, please [open an issue](https://github.com/haelyra/Kairos-IDE/issues) with your system version, the step that failed and its output. Remove any tokens or private paths first.

## Security

Found a vulnerability? Please don't open a public issue. [Report it privately](https://github.com/haelyra/Kairos-IDE/security/advisories/new) instead. [SECURITY.md](SECURITY.md) covers what to include, what happens next, what's in scope and the safe harbor for good-faith research.

## Contributing

Pull requests are welcome, and the maintainer reviews and merges them. Sign off your commits under the [DCO](DCO) and accept the [CLA](CLA.md) when you open the pull request. [CONTRIBUTING.md](CONTRIBUTING.md) explains how.

## Licence

Kairos is licensed under the GNU Affero General Public License v3.0 only. See [LICENSE](LICENSE).

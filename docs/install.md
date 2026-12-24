# Install Kairos

**Kairos is alpha software.** It runs every day on the development Mac. Nobody has yet installed it on another computer, so please [report](#failure-reports) anything that does not match.

| System | Can you install it today? |
|---|---|
| macOS 15 or later, Apple silicon | From source. A fresh install on another Mac is untested |
| macOS on Intel | Untested |
| Linux (Ubuntu, Debian, Fedora) | Untested. The script exists, and has only run in Ubuntu 24.04 arm64 containers. The desktop app needs Ubuntu 24.04, Debian 13 or newer; elsewhere you get the [services only](#linux-untested) |
| Windows 11 | Experimental. Contributors have installed the services and command on x64 computers; the maintainer has not. There is no desktop app package |

## What you need

`node scripts/doctor.mjs` checks all of this and prints the command for anything missing. It changes nothing. The full list, with the reason for each entry, is [`scripts/dependencies.json`](../scripts/dependencies.json).

| | macOS | Ubuntu, Debian | Fedora | Windows 11 |
|---|---|---|---|---|
| Compiler | Xcode command line tools | C compiler and C library headers (`gcc`, `libc6-dev`) | `gcc`, `glibc-devel` | Visual Studio Build Tools 2022 with the C++ workload |
| System tools | included above | Git, curl, CA certificates and ps (`git`, `curl`, `ca-certificates`, `procps`) | the same, with `procps-ng` | Git |
| For the app only | nothing more | pkg-config, WebKitGTK 4.1 headers (`libwebkit2gtk-4.1-dev`) | no app package yet | WebView2 runtime (part of Windows 11) |
| To start at login | nothing more | a systemd user session | a systemd user session | nothing more |

Every system also needs Node.js 24.22.2, pnpm 11.28.9 and Rust 1.99.1. The install script can fetch those into your own folders. It does not touch a Node you already have.

**Optional:**

- An agent CLI you have signed in to: Claude Code, Codex, GitHub Copilot, Gemini, Antigravity or Kimi. Without one, Kairos runs plain terminals.
- The GitHub CLI `gh`, for GitHub sign-in, creating repositories and failure reports.
- Tailscale, for [using Kairos from your phone](phone.md).

The first build downloads and compiles several GB.

## Install

```sh
git clone https://github.com/haelyra/Kairos-IDE.git
cd Kairos-IDE
```

### macOS

```sh
scripts/install.sh
```

### Linux (untested)

```sh
scripts/install.sh
```

The desktop app needs glibc 2.39 or newer, and WebKitGTK 4.1 from your system's package manager. The script checks both before it builds anything. Without them, as on Debian 12, it installs the background services and the `kairos` command, and says in one sentence why the app was left out. Fedora, Rocky Linux and RHEL also get only those, because there is no app package for them yet.

The script may ask to run `chmod go-w ~/.local ~/.local/share`. Ubuntu lets your group change those folders, and Kairos then does not connect to agents, so your messages would not reach them. An agent started that way says so in the app and in `kairos agent get`, with the command that fixes it.

So far Kairos has only run a stand-in agent on Linux, not a real one. Please report it if Kairos can't tell whether your agent is working or waiting for you.

**Known limit:** on Linux systems that run `systemd-oomd`, very low memory can end all running agents at once, because `systemd-oomd` stops a whole service, not one process.

### Desktop app on Linux (experimental)

The workbench also runs from source in Tauri's development mode. A contributor has run it on Ubuntu 24.04 x86_64 under X11, with a service started by hand:

1. Install the libraries Tauri builds against:
   ```sh
   sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev librsvg2-dev
   ```
2. Make sure `pnpm` itself is on your `PATH`, because the dev command runs it. If you only use pnpm through Corepack, run `corepack enable pnpm` once.
3. In the `Kairos-IDE` folder, build and start the service, and leave it running:
   ```sh
   pnpm install --frozen-lockfile
   pnpm run build
   cargo build --release --locked -p kairos-pty
   KAIROS_PTY_BIN="$PWD/target/release/kairos-pty" \
     node_modules/.bin/node services/kairosd/dist/main.js --support ~/.local/share/kairos-dev
   ```
4. Start the app from a second terminal:
   ```sh
   cd Kairos-IDE/apps/desktop
   KAIROS_SUPPORT=~/.local/share/kairos-dev CARGO_TARGET_DIR=~/.cache/kairos/cargo-target-tauri pnpm exec tauri dev
   ```
   The first run compiles the app, which takes a few minutes. `KAIROS_SUPPORT` must match the service's `--support` folder: the service then keeps its socket in that folder, and without it the app looks in `$XDG_RUNTIME_DIR/kairos` instead.

`kairos-dev` keeps this copy apart from an installed Kairos. Closing the window leaves the service and your agents running.

On Linux, the remote access buttons still open the Tailscale Mac pages, and the window is opaque.

Under Wayland with NVIDIA's driver (for example Hyprland on Omarchy), WebKitGTK's DMABUF renderer stops the app at its first frame with `Error 71 (Protocol error) dispatching to Wayland display`. There, the app sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` for itself before it opens a window. Set the variable yourself to choose otherwise; the app then leaves it as it is.

### Windows 11 (experimental)

In PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

This installs the background services and the `kairos` command, and ends with exit code 3 because there is no desktop app package. Contributors have run it on Windows 11 x64; it is not tested regularly.

### What the script does

The script runs six steps: `dependencies`, `packages`, `build`, `terminal-host`, `services` and `app`. It shows each command that installs a tool or needs administrator rights, and runs it only if you agree.

| To | macOS, Linux | Windows |
|---|---|---|
| Leave out the desktop app | `--skip-app` | `-SkipApp` |
| Continue after a failure | `--from <step>` | `-From <step>` |
| Agree to everything in advance | `--yes` | `-Yes` |

**Exit codes,** for scripts: 0 means everything you asked for is installed. 3 means Kairos is installed, but its services are not running or your system cannot take the desktop app. 4 means nothing was installed, because agents or terminals are open in Kairos. Anything else is a failure.

**If you copy the app to another Mac,** macOS blocks it, because it is not signed by a registered developer. If you trust the copy, clear the block with `xattr -dr com.apple.quarantine ~/Applications/Kairos.app`.

## First launch

- **macOS:** `open ~/Applications/Kairos.app`
- **Linux:** open Kairos from your applications menu, or run `Kairos`.

Kairos uses two background services: `kairosd` (projects, tasks and agents) and `kairos-pty` (terminals). A short walkthrough connects the agents you have installed and offers a GitHub sign-in, which you can skip. Then create a project from a folder on your computer, add a task, and start an agent on it.

## The `kairos` command

The script puts it in `~/.local/bin`. If your shell does not find it, add that folder to your `PATH`. Try `kairos --help`; the [command line guide](usage-cli.md) lists every command.

## Update

Let your agents finish, close their terminals and quit Kairos. Then, in the `Kairos-IDE` folder:

```sh
git pull
scripts/install.sh
```

If something is still open, the `services` step lists the tasks it belongs to and stops nothing. Close them, then run `scripts/install.sh --from services`. On a Mac, the old app goes to the Trash.

## Failure reports

When an install step or an agent sign-in fails, Kairos can file a GitHub issue about it.

- **It is public.** The issue goes to this repository, from your own GitHub account, through the `gh` command.
- **You decide.** The first time, Kairos shows the whole text and asks. Nothing is sent unless you agree, and nothing can be sent if `gh` is not signed in. The report is then only saved on your computer.
- **What it holds:** the step that failed, its exit code, your system and tool versions, and the end of the log. Tokens, email addresses, account and computer names, and home folder paths are removed first. Read the text before you agree, since no filter is perfect.
- **Once per failure.** The same failure is not filed twice.

Turn reports off, or change your mind, with:

```sh
node scripts/report-failure.mjs --mode off    # or: ask, auto
```

To skip it for one install, use `--no-report` (`-NoReport` on Windows).

## Problems

| You see | Try |
|---|---|
| `FAILED: step "…"` | Open the log it names, fix the cause, then run the command it prints. Finished work is kept |
| Something is still missing after `dependencies` | Run `node scripts/doctor.mjs`. On macOS, finish the Xcode tools window first |
| The build stops with "no space left" | Free several GB, then run the same command again |
| "its services are NOT running" (Linux) | There is no systemd user session. Run the start command the script printed, and again after each restart. To avoid that, log in as a normal user, not through `sudo` or `su`. On WSL, set `systemd=true` under `[boot]` in `/etc/wsl.conf` and restart WSL |
| Kairos does not come back after a full disk (Linux) | Free some space, then open the app, log in again, or run `"$(dirname "$(readlink ~/.local/bin/kairos)")/kairos-services" ensure` |
| Services stop when you log out (Linux) | Run `loginctl enable-linger` |
| The install says terminals are still open | Close the agents and terminals it lists, then run `scripts/install.sh --from services`. They keep running until you do. If one has already ended but is still listed, find its ID with `kairos session list --state running --all` and clear it with `kairos session terminate <ID>` |
| The install cannot tell whether agents are still open (always on Windows) | Close them, restart the computer, then run the script again |
| The app opens but cannot reach its service | Quit and reopen it, then read the service logs |
| An agent never gets your messages or scheduled prompts (Linux) | Kairos does not connect to agents while your group can change a folder it runs from, which is how Ubuntu sets up home folders. Run `chmod go-w ~/.local ~/.local/share`, then start the agent again |
| An agent does not start | Run its CLI once in a normal terminal and sign in there |

Service logs are in the `logs` folder of Kairos's data folder: `~/Library/Application Support/Kairos` on macOS, `~/.local/share/kairos` on Linux, `%LOCALAPPDATA%\Kairos` on Windows. Read `kairosd.log` first, then `kairosd.stderr.log`, which says why a service could not start. Kairos keeps at most 50 MB of `kairosd.log`. An older version had no limit: you can delete a `kairosd.kept-….log` it left, and a large `kairosd.stderr.log` while Kairos is stopped.

## Uninstall

1. Close your agents and quit Kairos.
2. Stop and remove the two services. On macOS and Linux:
   ```sh
   "$(dirname "$(readlink ~/.local/bin/kairos)")/kairos-services" remove
   ```
   On Windows, in PowerShell:
   ```powershell
   $version = [regex]::Match((Get-Content -Raw "$HOME\.local\bin\kairos.cmd"), 'runtime\\([^\\]+)').Groups[1].Value
   $runtime = "$env:LOCALAPPDATA\Kairos\runtime\$version"
   & "$runtime\node\bin\node.exe" "$runtime\bin\kairos-services.js" remove
   ```
   If this fails with `ENOENT`, the installed version is too old to remove its services: update Kairos, then run it again.
3. Delete the app (`~/Applications/Kairos.app`, or `sudo apt remove kairos` on Ubuntu) and `~/.local/bin/kairos`. On Windows, delete `kairos` and `kairos.cmd` in `%USERPROFILE%\.local\bin`.

Your projects, tasks and agent history stay in the data folder named above. Delete it only if you want them gone. The tools the script fetched are in `~/.local/share/kairos-toolchain`, or on Windows in the data folder's own `toolchain` folder. Rust is in `~/.rustup` and `~/.cargo`, which other projects may use.

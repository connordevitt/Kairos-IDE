# M13: Desktop shell (Tauri)

**Status:** Phase 0 contract, draft 2026-11-06 (KAI-005), amended 2026-11-23 for the Tauri shell (KAI-073). The Electron shell KAI-008 built (`apps/desktop/src/main`) is gone: outline 0.7 ported it to Tauri (KAI-081), and KAI-084 deleted the Electron code. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Amendment 2026-11-23 (KAI-073).** Tauri 2 replaces Electron 45.2.3 as the desktop shell (the maintainer, 2026-11-23, KAI-073).

- **Why.** (1) Cheapest now: the Electron shell is 525 lines and the renderer a stub on main, so the switch costs least before the workbench (M14 to M20) exists. (2) No lost functionality: the web front end (React, Dockview, CodeMirror 6, xterm.js, HTML previews) carries over unchanged. (3) Mobile: the maintainer requires native iOS and Android integration; Tauri 2 ships both targets, and Electron has none. (4) Fit and footprint: the Rust core matches the Rust PTY host, and no Chromium ships in the bundle. (5) Accepted cost: the one-engine qualification FOC-079 §2 chose Electron for is lost. Phases 0 to 5 gate on WKWebView only; WebView2 and WebKitGTK qualify in Phase P, and late webview defects there are an accepted risk.
- **What changed here.** Sections 1 to 4 (Tauri bundler, `tauri-plugin-updater`, the update-signing key), section 9 (capabilities, CSP, and a Rust-side allowlist replace the preload bridge; the Rust core relays KSP over `tauri::ipc::Channel`; preview surface candidates; the WKWebView qualification list; notifications), section 11 (criteria keep their IDs, intent, and thresholds; only Electron mechanisms changed; M13-C15 to C17 added for the outline 0.7 gate), and sections 12 to 15.
- **What did not change.** The daemon side: staged standalone Node, `kairosd`, `kairos-pty`, `kairos-term`, LaunchAgents, the versioned runtime folder, update rules U1 to U8, and the daemon lifecycle contract (sections 5 to 8). The app never parents a daemon.
- **Evidence.** KAI-008 proved M13-C5, the daemon half of C6, and C7 to C12 on Electron (outline 0.3). That evidence is Electron-era and stays on record. Outline 0.7 re-proves those criteria on the Tauri build.
- **GPUI** stays out of v1 (master plan M13). It may return later as a second native KSP client.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Proposals live in the [amendment register](phase-0-amendment-proposals.md).

**Consumers.** KAI-008 built and proved the Electron-era contract. Outline 0.7 ports it to Tauri and re-proves it. Outline 1.9a extends the bridge, and depends on 0.7. KAI-010 installs from it.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` with an outline item is not tested in Phase 0. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Decisions (2026-11-06).** D1 = C: `kairos-term` is a separate process, owned and supervised by the PTY host. D2 = A + T1: standalone Node 24.22.2, and the PTY host is its own service unit, so two units per OS. D5 = A: deb is the supported Ubuntu path, needing admin at install and at every update; AppImage is best effort with its sandbox state reported; the no-admin guarantee covers macOS and Windows only. D5's hard rule: never ship an AppImage that disables the sandbox (no `--no-sandbox`). Under electron-builder it read `appImage.executableArgs: []` (restated in Tauri terms, the maintainer, 2026-11-23, KAI-073). D5 is decided on paper and verified at `Phase P: P.4`. If deb proves unworkable on real 24.04/26.04, a signed apt repository is reconsidered at Phase P entry.

**Signing timing (the maintainer, 2026-11-11).** Developer ID signing, notarization, the update feed (F1 to F4), the clean-account install, and the real-updater install move to `Phase 5: 5.4`. Phase 0 proves the rest with ad hoc builds on the development Mac. An ad hoc build never goes to another machine or account. Anything labeled `Phase 5: 5.4` is not tested in Phase 0. Outline 0.7 tests whether the Tauri updater installs an ad hoc build (M13-C6).

**Limits policy.** Every numeric limit in this file (installer size, cold-start time, timeouts, restart limits) is a provisional budget for experimentation, implemented with instrumentation and re-baselined at outline 0.6 and 4.3. None is a hard product cap.

**Evidence labels.** No Tauri behavior in this file has been read from source or run. Each one is marked "not verified, qualified in outline 0.7", or `Phase P` where only Windows or Linux can show it. "Electron-era" marks a KAI-008 source read (app-builder-lib 26.18.0 and electron-updater 6.8.12, 2026-11-06) or result on the Electron build. It stays on record, and outline 0.7 re-proves the criterion on Tauri.

## 1. Purpose

M13 is the cross-platform native container: windows, updates, installers, and the security boundary between the system webview and everything else. It has two parts:

- **The Rust core** (`apps/desktop/src-tauri`): window lifecycle, runtime staging, daemon discovery and start, the KSP relay, updates, and notifications.
- **The web front end** (`apps/desktop/src/renderer`): React and the workbench, unchanged by the shell switch. It runs in the system webview: WKWebView on macOS, WebView2 on Windows, and WebKitGTK on Linux (Phase P).

Phase 0 needs its packaging, install layout, update rules, and sandbox requirements. Outline 0.7 ports them to Tauri. Workbench UI is later-phase content.

## 2. Owned state

| State | Location |
|---|---|
| Application binary and resources | Per target, section 3 |
| Staged daemons | `<support>/runtime/<version>/`, section 5 |
| Service unit definitions | Per OS, section 6 |
| Update state | `tauri-plugin-updater`'s own download (location not verified, qualified in outline 0.7) |
| Open KSP connections and their channels | Rust core memory, section 9.3. Never persisted |
| Window placement | Later phase, section 15 |

## 3. Packaging matrix

Built with the Tauri bundler (`tauri build`). The Tauri CLI, crates, and plugins are pinned exactly at outline 0.7 start with the maintainer's approval. The bundle `identifier` is `io.github.haelyra.kairos`, and `productName` is `Kairos`.

| Target | Tested in | First install | Location | Admin needed? | Update path | Signing |
|---|---|---|---|---|---|---|
| macOS DMG | Outline 0.7 (ad hoc); signed at `Phase 5: 5.4` | Drag to `~/Applications` | `~/Applications/Kairos.app` | No | Through the updater archive | Developer ID, hardened runtime, notarized, stapled (`Phase 5: 5.4`); ad hoc without hardened runtime before then |
| macOS updater archive | Outline 0.7 (ad hoc); signed at `Phase 5: 5.4` | Update payload only | Same | No | `tauri-plugin-updater` replaces the `.app` | Same, plus the update signature (section 4) |
| Windows NSIS | `Phase P: P.4` | Per-user installer | `%LOCALAPPDATA%\Programs\Kairos`, set explicitly | No | `tauri-plugin-updater` runs the new NSIS installer | Route from `Phase P: P.1`; every PE signed and timestamped |
| Ubuntu deb (D5: A) | `Phase P: P.4` | `apt install ./kairos.deb` | System paths set by the Tauri deb bundle; P.4 records them | **Yes, install and every update** | Not verified whether `tauri-plugin-updater` updates a deb install. Otherwise a new package through `apt` | Detached GPG signature and SHA-256 |
| Ubuntu AppImage (D5: A, best effort) | `Phase P: P.4` | Download, mark executable | Any user path | No, best effort; sandbox state is reported | `tauri-plugin-updater` replaces the file | Detached GPG signature and SHA-256 |

On macOS, `tauri-plugin-updater` installed an ad hoc v2 updater archive over an ad hoc v1 with daemons live (outline 0.7, KAI-081 drill run 5, 2026-11-24, merged 2b2b486). The Windows and Linux paths are not verified, `Phase P: P.4`.

**The updater archive is the macOS update path.** The DMG is first install only. Tauri's updater installs from a compressed `.app` archive with a detached signature (`.app.tar.gz` and `.sig`), built when the bundle config asks for updater artifacts. Not verified, qualified in outline 0.7. The Electron-era rule (ZIP through electron-updater, `MacUpdater.js:81`, AP-08) is historical.

**Pins.** Approved at outline 0.7 start (KAI-073 decision D1, option A, 2026-11-23): `tauri` =2.12.7, `tauri-build` =2.7.6, `tauri-plugin-single-instance` =2.5.5, `serde` =1.0.229, `serde_json` =1.0.154, `@tauri-apps/api` 2.12.5, and `@tauri-apps/cli` 2.12.6. `tauri-plugin-updater` and `tauri-plugin-notification` are pre-approved and pinned exactly when first used. `sha2` =0.10.9 and `libc` =0.2.191 are approved for runtime staging (the maintainer, 2026-11-24). `apps/desktop/src-tauri/Cargo.lock` locks transitive crates; any other direct crate needs the maintainer's approval. The electron-builder 26.18.0 and electron-updater 6.8.11 pins retire when the port lands. AP-15 is historical.

**Windows install folder.** The Tauri NSIS per-user default may be `%LOCALAPPDATA%\Kairos`, which is `<support>` (section 5). Kairos sets the install folder explicitly, so app files and `<support>` never share a folder. Not verified, `Phase P: P.4`.

**macOS location.** A standard user cannot write `/Applications`. Updates also need a user-writable location. A first run from a quarantined, translocated, or read-only path tells the user to move the app to `~/Applications`. Electron's `app.moveToApplicationsFolder` is gone, and Tauri has no built-in equivalent (not verified, qualified in outline 0.7). The OS prompts are recorded at `Phase 5: 5.4` (M13-C1).

**Linux signing (`Phase P: P.1`).** "Signed" means a detached GPG signature plus SHA-256 sums, as KAI-003 SC7 defines it.

**The version (KAI-290).** The Git tag is the only place a version is set, and `scripts/version.mjs` reads it: `0.2.0` on the tag `v0.2.0`, `0.2.1-dev.5` five commits later, `0.1.0-dev.<commits>` before the first tag. Every manifest in the repository stays at `0.0.0`, which means "not set here". The packages, `kairos --version`, `kairosd --version` and Settings › General › About show the version, all but the packages with the commit (`0.2.0+0123456789ab`). A CLI-installed runtime keeps its `cli-<commit>` folder name and records `app_version` beside `source_commit` in its `manifest.json`. `kairos-pty` still says `0.0.0`: a version compiled into it would change the program at every install, and macOS then asks for its folder access again (KAI-113).

**Releases (KAI-290).** `.github/workflows/release.yml` builds the deb and the AppImage for a tag `v*`, checks and starts both, and prepares a draft GitHub pre-release with SHA-256 sums. A person publishes it. Started by hand, or on a pull request that changes packaging, it only uploads the packages to the run. macOS builds stay out until Developer ID signing (`Phase 5: 5.4`).

**The update feed.** The proposed feed is GitHub Releases: the repository is public (since 2026-12-16), so the app can read a release's files with no credential, as F2 asks. It is not decided or built. It needs the update-signing key (F3), and where that key lives is the maintainer's open decision (section 13). The feed is chosen at `Phase 5: 5.4`; KAI-008 R3 logged the options. Until then, drills use a loopback HTTP feed, a drill-only F1 exception. Tauri's updater refuses plain HTTP unless the build sets an insecure-transport flag (not verified, qualified in outline 0.7). Only drill builds may set it, and release builds never carry it. The feed must meet F1 to F4:

| ID | Requirement |
|---|---|
| F1 | HTTPS, serving the static JSON manifest that `tauri-plugin-updater` reads |
| F2 | No credential or token embedded in the shipped app |
| F3 | Every update artifact carries a signature from the Kairos update-signing key. The app refuses any artifact whose signature fails against the public key built into it (was SHA-512 `latest*.yml` hashes under electron-updater; the maintainer, 2026-11-23, KAI-073) |
| F4 | Choosing it changes no GitHub setting, visibility, or plan, and buys nothing. Any such change or purchase needs the maintainer's clearance first. |

## 4. Payload and signing

The build ships the real payload, because size and signing gates mean little without it. `resources/` below is the bundle's resource folder (`Contents/Resources` on macOS), filled through Tauri's `bundle.resources` map.

| Component | Source | Goes to |
|---|---|---|
| Tauri 2 Rust core and web front end | `apps/desktop` (`src-tauri`, `src/renderer`) | App bundle. Front-end assets are compiled into the executable (not verified, qualified in outline 0.7) |
| Standalone Node 24.22.2 (D2: A + T1) | Official archive, pinned by hash | `resources/daemon/node/` |
| `kairosd`, `kairos-term` bundles | `services/` | `resources/daemon/` |
| `kairos-pty` | Node entry, or Rust binary after KAI-006 | `resources/daemon/` |
| node-pty 1.2.0-beta.18, better-sqlite3 13.0.3 | N-API builds | `resources/daemon/native/` |
| node-pty `spawn-helper` (macOS) | Inside node-pty 1.2.0-beta.18, beside the addon | `resources/daemon/native/`, executable mode preserved |
| `kairos-services` | `services/` | `resources/daemon/bin/` |
| `manifest.json` | Generated at build | `resources/daemon/` |

The app itself never loads node-pty or better-sqlite3. Only daemons do. If KAI-006 has not selected a host, KAI-008 sizes both candidates (R1).

**Addons.** Both use N-API (package metadata). better-sqlite3 13.0.3 ships prebuilds for `darwin`, `linux`, `linuxmusl`, and `win32`. node-pty 1.2.0-beta.18 ships them for `darwin`, `linux`, and `win32` (1.1.0 had no Linux prebuild, so Linux compiled from source).

**`native/` layout and `spawn-helper`.** `native/` keeps each package's own structure (`build/` or `prebuilds/<platform>-<arch>`), because node-pty's loader looks only there. On macOS every spawn runs node-pty's `spawn-helper`, a separate Mach-O found beside the addon. The package ships it with mode `0644`; packaging must set it executable (`0755`), and `manifest.json` records the mode so staging can check it.

**`manifest.json`.**

```ts
{ version: string, node_version: string, host_impl: "node-pty" | "portable-pty",
  ksp_major: number, pty_ipc_major: number,
  files: { path: string, sha256: string, bytes: number, mode: string }[] }  // mode is octal Unix permission bits, for example "100755"
```

**macOS signing rules.**

1. Sign inside out: `.node` files, `spawn-helper`, the Node binary, then the app.
2. Use hardened runtime on every Mach-O file of a Developer ID build. Ad hoc builds leave it off, because library validation rejects ad hoc addons ("different Team IDs", KAI-008, 2026-11-10).
3. Start with exactly one entitlement on the Node binary: `com.apple.security.cs.allow-jit`, because V8 needs it. Add another only with a failing test and a recorded reason.
4. Sign addons with the same Team ID, so library validation needs no exception.
5. The Tauri app executable starts with no entitlement. WKWebView runs JavaScript in Apple's own web content processes, so the Electron-era `allow-jit` on the app and its helpers retires. Not verified, qualified in outline 0.7. Rule 3's test-and-reason rule applies to any addition.

**Windows signing rules (`Phase P: P.1`).** Sign and timestamp every PE file: `.exe`, `.dll`, `.node`, and the installer. P.1 proves the route. Artifact Signing accepts individual developers only in the US and Canada.

**Secrets.** Code-signing material stays in the macOS keychain in Phase 0, and it never enters the repo. The Tauri update-signing private key is a secret too. It lives in the OS credential store or a local CI secret, never in the repo, logs, or evidence. Its public key is built into every shipped app, so a lost private key strands installed builds on their current version (not verified, qualified in outline 0.7). Custody and backup are a section 13 question.

## 5. Install layout

`<support>` is the per-user Kairos root.

| OS | `<support>` |
|---|---|
| macOS | `~/Library/Application Support/Kairos` |
| Windows | `%LOCALAPPDATA%\Kairos` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/kairos` |

```text
<support>/
  runtime/
    <version>/             # immutable once in place
      manifest.json
      node/                # standalone Node
      kairosd/
      kairos-pty/
      kairos-term/
      native/
      bin/                 # kairos-services
    .staging-<uuid>/       # in-progress copy; never executed
  run/                     # tokens, lock, epoch, sockets; 0700
  logs/
  user/  projects/  tasks/ # M6 layout
  data/                  # kairos.db, index.db (M5); 0700
  backups/               # one daily copy with backups.enabled on; pre-migration while one runs (M5); 0700
```

`<support>` must be on a local disk. Daemons run only from `runtime/<version>/`, never from inside the app. That is what makes "an app update never replaces a running daemon binary" true by construction (D2).

## 6. Service units

Two units per OS. `<rt>` is the absolute `runtime/<version>` path. Phase 0 builds and tests only the LaunchAgents.

| Property | `kairosd` | `kairos-pty` |
|---|---|---|
| Starts at login | Yes | No, on demand |
| Restarts after a crash | Yes | **Never** |
| Runs from | `<rt>`, rewritten at activation | `<rt>`, rewritten only when no host runs |

### 6.1 macOS LaunchAgents

Files: `~/Library/LaunchAgents/io.github.haelyra.kairos.kairosd.plist` and `io.github.haelyra.kairos.kairos-pty.plist`.

| Key | `kairosd` | `kairos-pty` |
|---|---|---|
| `ProgramArguments` | `<rt>/node/bin/node`, `<rt>/kairosd/main.js` | `<rt>/kairos-pty/kairos-pty`, flags from [M2](m2-pty-host.md) section 3. Node host alternative: `<rt>/node/bin/node`, `<rt>/kairos-pty/main.js`, the same flags |
| `RunAtLoad` | `true` | `false` |
| `KeepAlive` | `{ SuccessfulExit: false }` | `false` |
| `ThrottleInterval` | `5` | Default |
| `ProcessType` | `Interactive` | `Interactive` |
| `LimitLoadToSessionType` | `Aqua`; `Background` without a desktop login | The same |
| `AbandonProcessGroup` | Default, `false` | Default, `false` |

Register with `launchctl bootstrap gui/<uid> <plist>`. Each unit is its own job, so launchd's group cleanup never crosses from one to the other. The payload manifest's `host_impl` picks the host's `ProgramArguments`: `portable-pty` (the selected Rust host, [conformance/pty/SELECTION.md](../../conformance/pty/SELECTION.md)) names its binary, and `node-pty` names Node and `main.js`. The flags include `--model process --model-entry <rt>/kairos-term/main.js --node-path <rt>/node/bin/node` either way.

**Without a desktop login (KAI-191).** A Mac that is only reached over SSH, such as a cluster node, has no `gui/<uid>` domain, and launchd refuses an `Aqua` unit there. `scripts/service-manager/launchd.mjs` then writes `Background` units and loads them in `user/<uid>`, where they outlive the SSH connection. It does so only when `launchctl print` answers that `gui/<uid>` does not exist and `user/<uid>` does. An installed `Background` unit stays one after somebody logs in at the screen, so an upgrade never starts a second copy in the other domain. `kairosd` starts the PTY host in the same domain (`KAIROS_PTY_LAUNCHD_DOMAIN=user` in its unit). launchd does not load these units again by itself after a restart of the Mac while nobody logs in.

No login shell sets an environment for such units, so `<support>/headless.json` (`{ "environment": { ... } }`) may name `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (and their lowercase forms), `PATH`, and `KAIROS_MACOS_GIT`, the absolute path of a Git for a Mac without Apple's developer tools. Any other name, or a proxy with a user name or password, stops the install. Agents get the proxy variables from `kairosd`. `Aqua` units ignore the file.

Such a Mac has no login Keychain either. Antigravity CLI then keeps its sign-in in a file, which it reads only in an SSH session, so where `KAIROS_PTY_LAUNCHD_DOMAIN=user` `kairosd` sets `SSH_CONNECTION` whenever it runs `agy`: for an agent, the model list, and the usage check (`launch/antigravity-sign-in.ts`). No other agent gets the variable.

**Stable programs (KAI-113).** macOS privacy protection (TCC) records an unbundled program by its absolute path. An ad-hoc signature also pins the record to the binary's CDHash, so a program inside `<rt>` becomes a new System Settings → Files & Folders entry with every runtime. `scripts/install-cli.mjs` therefore runs each unit's program from a fixed path: `<support>/exec/kairosd`, which is a copy of `<rt>/node/bin/node`, and `<support>/exec/kairos-pty`. The remaining arguments still name `<rt>`. The installer replaces a stable program only while both units are stopped, and only when its bytes differ, by renaming a new file over it. A failed activation restores the previous file. Children such as Git, workers and the host's model inherit their launchd program's TCC identity, so they add no entries. The app's `kairos-services` still writes `<rt>` programs. It reads the runtime from `kairosd/main.js` or `--model-entry`, so it accepts either form.

### 6.2 Linux systemd user units `Phase P: P.5`

Files: `~/.config/systemd/user/kairosd.service` and `kairos-pty.service`.

```ini
# kairosd.service
[Unit]
Description=Kairos coordinator
StartLimitIntervalSec=60
StartLimitBurst=5
[Service]
ExecStart=<rt>/node/bin/node <rt>/kairosd/main.js
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=20 21 22
KillMode=process
OOMPolicy=continue
[Install]
WantedBy=default.target
```

```ini
# kairos-pty.service
[Unit]
Description=Kairos PTY host
[Service]
ExecStart=<rt>/kairos-pty/kairos-pty <flags>
# Node host alternative: ExecStart=<rt>/node/bin/node <rt>/kairos-pty/main.js <flags>
Restart=no
KillMode=control-group
OOMPolicy=continue
TimeoutStopSec=35
```

`systemctl --user enable kairosd.service` runs at setup. `kairos-pty.service` has no `[Install]` section and is never enabled. `KillMode=control-group` is correct for the host: when the host dies, its cgroup cleanup removes orphans. `kairosd.service` uses `KillMode=process`, because QChat turns outlive a kairosd restart. Both set `OOMPolicy=continue` (KAI-240): by default, when the kernel kills one process for memory, systemd stops the whole unit, which would end every agent. After five starts in a minute, or at once on exit `20`, `21` or `22`, systemd leaves kairosd stopped; `kairos-services ensure`, the app or the next login starts it again. `RestartSec=5` matches launchd's `ThrottleInterval`.

**Linger.** systemd stops user units at logout unless linger is on. Kairos offers `loginctl enable-linger`, and it never enables it silently. P.5 records behavior both ways.

**Documented fallback.** With no working user manager, the app starts `kairosd` detached through `setsid`, and registers `~/.config/autostart/kairos.desktop`. `kairosd` starts the host the same way. Crash restart is then lost, and the app says so.

### 6.3 Windows scheduled tasks `Phase P: P.5`

Tasks: `\Kairos\kairosd` and `\Kairos\kairos-pty`. Both are per-user, `LogonType=InteractiveToken`, `RunLevel=LeastPrivilege`.

| Setting | `kairosd` | `kairos-pty` |
|---|---|---|
| Trigger | Logon of this user | None |
| `ExecutionTimeLimit` | `PT0S` | `PT0S` |
| `DisallowStartIfOnBatteries` | `false` | `false` |
| `StopIfGoingOnBatteries` | `false` | `false` |
| `MultipleInstancesPolicy` | `IgnoreNew` | `IgnoreNew` |
| `RestartOnFailure` | Interval `PT1M`, count 3 | None |

The Windows default is a 72-hour limit, and Microsoft pages disagree on battery defaults. P.5 reads every setting back.

The Task Scheduler service starts both tasks, so neither inherits a job object from any app process. That is the D2 launch path that `Phase P: P.2` tests (KAI-006 SC12).

Fallback, if a standard user cannot register a logon task: an `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` entry, and a detached start. `Phase P: P.4` reports which path works.

### 6.4 Uninstall

Uninstall removes both units, keeps user data unless asked otherwise, and warns before ending running agents.

| Target | Path |
|---|---|
| NSIS | The uninstaller runs `kairos-services remove` as the user |
| macOS | App menu item, or `<rt>/bin/kairos-services remove`. **Dragging to Trash runs no code**, so units would remain. |
| deb | `apt remove` runs as root and cannot reach user units. The postrm message tells the user to run the command above. |
| AppImage | App menu item, or the command above |

`kairos-services remove` runs while `kairosd` is still up, in this order: it asks `kairosd` to drain the host (the drain request needs a live coordinator), stops `kairosd`, then removes both units. Without `--drain` it refuses when live sessions exist, and a refusal removes nothing: no drain, no stop, no unit removal. Only this Mac's own sessions count and are drained, never those of a Mac it syncs with (KAI-191). KAI-008 SC9 tested the macOS path on Electron, outline 0.7 re-tests it on Tauri, and `Phase P: P.4` tests the others. Because macOS and deb cannot trigger it automatically, section 14 carries that gap.

## 7. Update rules

The Rust core implements these rules. They are unchanged by the shell switch.

| ID | Rule |
|---|---|
| U1 | An app update never touches `runtime/`. Daemons keep running on their own version. |
| U2 | At app start, if `resources/daemon/manifest.json` names a version missing from `runtime/`, the app stages it. |
| U3 | Staging is all-or-nothing, as below. Any failure leaves the old version running. |
| U4 | Activation rewrites the `kairosd` unit and restarts that unit only. It runs at the next `kairosd` unit restart after staging completes, never mid-session ([M1](m1-coordinator.md) section 6.4). |
| U5 | The `kairos-pty` unit is rewritten only while no host runs. |
| U6 | `runtime/<version>` is deleted only when neither unit names it, no process runs from it, and it is not one of the two newest. A locked file on Windows defers deletion. |
| U7 | A major mismatch between app and daemon refuses mutation with upgrade guidance. It never kills a daemon. |
| U8 | Quitting the app to install an update stops no daemon. |

**Staging steps.**

1. Check free disk space for twice the payload size. If short, stop and report the exact shortfall.
2. Copy to `runtime/.staging-<uuid>/`.
3. Verify every file's SHA-256 and mode against `manifest.json`. A wrong mode (for example a non-executable `spawn-helper`) fails staging.
4. On macOS, verify signatures on the staged copy.
5. Flush to disk, then rename atomically to `runtime/<version>/`.
6. Remove any stale `.staging-*` left by an earlier crash.

A partial copy, a full disk, or a locked file stops at its step, removes the staging folder, and leaves the old version working (KAI-008 R5).

**Why deb updates do not disturb daemons.** A deb update replaces the app's system paths. Daemons run from `<support>`, so they are untouched, even though the update needs admin (D5: A). `Phase P: P.4`

## 8. Daemon lifecycle contract

The Rust core discovers or starts `kairosd`. The daemon's lifetime stays independent, and quitting the app stops nothing. This contract is unchanged by the shell switch.

1. Connect to the KSP endpoint ([M1](m1-coordinator.md) section 4) and send `hello`.
2. On success, use it. A `recovering` state shows progress.
3. On connection refused, ensure the runtime is staged and the units exist, then start the unit through `<rt>/bin/kairos-services ensure`, run under the staged Node. It starts the unit with `launchctl kickstart`, `systemctl --user start`, or `schtasks /run`.
4. Poll the endpoint every 100 ms for up to 5,000 ms.
5. On failure, the window still opens and shows remediation.

On Windows and Linux the window's first check runs steps 1 to 5, so a new package's first launch stages its runtime and starts `kairosd` with no click (Linux: KAI-290). On macOS the first check runs steps 1 and 2 only, and **Retry** runs the rest. Only one start runs at a time, because staging deletes the partial copies it finds.

`kairos-services` is a short-lived child of the app that exits after `ensure`. The OS service manager starts `kairosd`, never the app. The first window never waits on the daemon, so the cold-start gate measures only the app.

## 9. Webview security and the bridge

### 9.1 Webview baseline

The workbench webview has no Node or OS access by construction. Tauri capabilities, the content security policy, and the Rust-side allowlist (section 9.3) are the release gate. They replace the Electron-era baseline (sandbox, context isolation, no Node integration, a narrow preload API, validated IPC senders). M13-C10 checks this section in the packaged build. Every row is not verified, qualified in outline 0.7.

| Setting | Value |
|---|---|
| Workbench capability | `src-tauri/capabilities/workbench.json` names only the workbench webviews (`workbench` and, for the windows File › New Window opens, `workbench-*`; KAI-330) and grants only the Kairos command permissions (section 9.3) |
| Other webviews | The compact queue webview `queue` has its own capability, `src-tauri/capabilities/queue.json` (outline 3.4, KAI-119): the four relay commands, `focus_workbench`, and `window_glass` (KAI-223), nothing else. Its relay connections are read-only (section 9.3 rule 3). No other capability names a webview; the preview surface (section 9.4) has zero permissions |
| App commands | Declared in the app manifest (`tauri_build`'s `AppManifest`), so capabilities gate them. Without that declaration, Tauri lets every webview call app commands |
| Plugins | No fs, shell, http, or other plugin permission is granted to any webview. `tauri-plugin-updater` and `tauri-plugin-notification` run from Rust only |
| Core permissions | No `core:default` set. Each core permission the workbench needs is added only with a failing test and a recorded reason |
| Remote origins | No capability lists a remote URL. Only the bundled front end can call commands |
| Asset protocol | `app.security.assetProtocol` stays disabled, so the webview reads no file outside the bundle. The one exception is a file the user drops on the window: the Rust core grants that exact path, and the webview reads it through `dropped_file_read` and saves it in place through `dropped_file_write` (section 9.7, KAI-174) |
| Prototype freeze | `app.security.freezePrototype` is `true`, so `Object.prototype` is frozen before page scripts run. It was `false` by recorded exception from 2026-11-23 (KAI-075 decision D1, option A): unpatched `@xterm/xterm` 6.0.0 throws at module load with the prototype frozen ("TypeError: Attempted to assign to readonly property"; its keycode namespace assigns `toString`, the JavaScript override mistake). The patched xterm is what makes the freeze work: KAI-082's pnpm patches (`patches/@xterm__xterm@6.0.0.patch`, `patches/@xterm__addon-webgl@0.19.0.patch`, listed in `pnpm-workspace.yaml` `patchedDependencies`) replace each `toString` assignment with an equivalent `defineProperty`. With the freeze on, all six terminal jobs pass on WKWebView with the same outcome as Electron (parity 305 of 305; sync 52 cuts, 0 failed; `conformance/terminal/tauri/results/freeze-on/`, merged d0366e8). The exception closed 2026-11-24. Upgrading xterm needs the patches re-made or dropped, with all six jobs passing frozen |
| Devtools | Off in release builds; the `devtools` Cargo feature stays off |
| Navigation | The workbench webview refuses navigation away from the app origin in every frame (`security::workbench_may_navigate`) and opens no new window. The per-call origin depends on this guard (section 9.3 relay rule 3, "Limit") |
| Caller check | Every command checks the calling webview's label, its window's label, and its origin in Rust (section 9.3 relay rule 3). The origin comes from the webview's current URL, which can lag a navigation |
| Background throttling | The workbench window sets `backgroundThrottling` to `disabled` (KAI-075, 2026-11-23). Under WebKit's default policy a hidden or occluded workbench webview was suspended (WebContent at 0.0% CPU), so terminal query replies stalled and relayed output stopped draining (KAI-056 M16 live run; KAI-082 replies and mouse jobs hung, then passed with throttling off). The idle CPU cost is a performance target, re-measured at outline 4.4 |

**Content security policy.** Set in `tauri.conf.json` (`app.security.csp`): `default-src 'none'; script-src 'self'; connect-src ipc: http://ipc.localhost; img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, with `app.security.dangerousDisableAssetCspModification` set to `["style-src"]`. `devCsp` is the same plus `ws://localhost:5173` in `connect-src`. Tauri applies the policy only to assets it serves itself (source read by KAI-077: `tauri` `protocol/tauri.rs:182`), so `tauri dev`, which loads the Vite server, runs with no CSP. Every CSP check therefore runs on a `tauri build` app (debug or release), never on `tauri dev`.

- `connect-src` names only Tauri's IPC origins, never a network origin. Tauri's IPC travels over that custom protocol; the webview opens no socket.
- Tauri adds hashes or nonces for bundled scripts at build time. It adds none to `style-src`, because a nonce makes WebKit ignore `'unsafe-inline'`.
- `'unsafe-eval'` and remote origins are never allowed. `'unsafe-inline'` for styles is added only if a test shows xterm needs it, with the reason recorded.
- **Recorded exception (KAI-075, 2026-11-23):** `style-src` allows `'unsafe-inline'`. Reason: the xterm.js 6.0.0 DOM renderer writes `<style>` elements (`DomRenderer.ts:138`, `:158`; `Viewport.ts:79`) and inline style attributes for true color (`DomRendererRowFactory.ts:517`), so `style-src 'self'` renders terminals without their colors (source read by KAI-056; inventory risk 6). The test: KAI-082's WKWebView harness counted 520 `style-src-elem` violations in one sync-job run under `style-src 'self'`. `script-src` stays `'self'` with no `'unsafe-inline'` or `'unsafe-eval'`, enforced by tests in `src-tauri/src/security.rs`. Runtime proof (zero CSP violations and a colored cell with a terminal open, on a built app) is not verified, owned by KAI-056 and qualification item Q1.
- The preview surface (section 9.4) needs no workbench CSP change: the chosen candidate A is a separate child webview, so the workbench CSP has no `frame-src` (candidate C, the iframe that would have needed one, was rejected).
- The exact IPC origins and Tauri's CSP rewriting are not verified, qualified in outline 0.7.

**Electron fuses (retired).** The Rust core embeds no Node and no V8. The Electron-era fuses (`RunAsNode`, `NODE_OPTIONS`, inspect arguments, asar integrity, asar-only loading) have no Tauri counterpart. The front end is compiled into the executable, so the code signature covers it (not verified, qualified in outline 0.7).

### 9.2 Linux sandbox (D5: A) `Phase P: P.4`

| Rule | Why |
|---|---|
| Kairos never passes `--no-sandbox`, and never sets any switch or environment variable that disables the webview sandbox | Ratified |
| Never ship an AppImage that disables the sandbox (hard rule, D5) | Under electron-builder this read `appImage.executableArgs: []`; restated for Tauri (the maintainer, 2026-11-23, KAI-073) |
| Report sandbox state at runtime | Measured on a hosted Ubuntu 24.04 x64 with `kernel.apparmor_restrict_unprivileged_userns=1` (KAI-290, 2026-12-21): **off in the deb and in the AppImage**. WebKitGTK 4.1 turns it on only when the app asks, and Tauri does not. Forced on, both apps crash at start: AppArmor stops `bwrap` in the deb, and the AppImage looks for a `bwrap` it does not carry. A pre-release may ship like this if its release notes and the app say so; the deb must run with the sandbox on before Linux is called supported (the maintainer, 2026-12-21). 26.04 is not verified. `release.yml` measures it in every run (`linux-launch-check.mjs`) |
| A required sysctl change is never acceptable | It fails review |

**Sandbox reporting.** The Rust core checks its own command line for a sandbox-disabling switch. On Linux it also reads its web page processes: a page in the app's own user namespace has no sandbox (`src-tauri/src/sandbox.rs`, KAI-290). `SecurityReport.sandboxDisabled` is true for either. P.4 defines the running-process check for WebKitGTK's sandbox. If the sandbox is off, the app shows a persistent warning and records it in diagnostics. On Linux the warning is in the status bar, above "Coordinator starting", and in Settings › General › Diagnostics, and each app start adds a line to `<support>/logs/desktop.log`; `linux-launch-check.mjs` fails if that line differs from what it measures itself. P.4 verifies this from running processes, not from a successful launch (M13-C4).

**Electron-era notes.** electron-builder's deb `afterInstall` (AppArmor profile, `chrome-sandbox` permissions) and AppRun's automatic `--no-sandbox` (source reads, 2026-11-06) applied to Chromium only. They retire with Electron.

**Daemons need no webview sandbox.** They are Node and Rust processes outside the webview.

### 9.3 Rust core bridge (Phase 0 subset, plus outline 1.9a)

The Rust core is the only owner of KSP sockets. It speaks the [M1](m1-coordinator.md) section 8 endpoints, and M13 adds no KSP endpoint of its own. The bridge has two halves.

| Half | Runs in | Trusted? | Does |
|---|---|---|---|
| Relay | Rust core | Yes. It is the gate | Opens and closes KSP connections, sends `hello` with the token, checks every outgoing frame against the allowlist, and relays frames over one `tauri::ipc::Channel` per connection |
| Client | Workbench webview, TypeScript | No. The relay never trusts it | Runs a browser-safe build of the `@kairos/ksp` codec and client (no `node:net`, `Buffer`, or `node:fs`; outline 0.7) on a channel transport, and exposes `KairosBridge` (below) to views |

**Relay rules.**

1. **The token never enters the webview.** The relay reads `<support>/run/ksp.token` and sends `hello` itself, with role `desktop`. The webview cannot send `hello`. `ksp_open` returns the `hello` response body, which holds no secret.
2. **Every outgoing frame is checked in Rust.** The relay decodes each frame's header and, for a control frame, the envelope's `kind` and `type` (M4 §4.2). It refuses with `E_IPC_DENIED` a `kind` other than `req` (one exception: the client event `terminal.ack`, `kind` `evt`, on a terminal connection, M4 §6.4), a type outside the allowlist for that connection kind, a body that breaks a body rule, and any binary type other than `input`. A refused frame never reaches the socket. The relay reuses the Rust M2 frame codec (`services/kairos-pty/rust/src/frame.rs`, byte for byte with `packages/ksp/src/pty/frame.ts`) and passes the shared frame fixtures.
3. **Every command checks its caller.** Capabilities gate each command first (section 9.1). Then the command checks, in Rust, that the calling webview's label is a workbench's (`workbench`, or `workbench-<n>` with n from 2, matched exactly by `security::is_workbench`, KAI-330), its window has that same label, and its origin is the app origin. Otherwise it fails with `E_IPC_SENDER`. The webview label matters, because a child webview's calls also come from the workbench window (section 9.4).

   **Limit: the origin check can lag a navigation** (source read of `tauri` 2.12.7 by KAI-077, 2026-11-24). The check reads `webview.url()`, the webview's current URL, not the URL of the frame that sent the call. KAI-083's preview probe showed the lag (M13-C16 run 3, on a build whose navigation guard allowed the preview origin). A preview-origin document ran as the main frame and called a command, while `webview.url()` still read the app origin. Tauri reads the sending frame's URL only for its ACL and drops it before the command runs (`webview/mod.rs:2007`, `:2042`). On the `ipc:` protocol that URL is WebKit's `Origin` header; on the `postMessage` fallback it is the frame's request URL (wry `wry_web_view_delegate.rs:49`). A command receives only the body and headers (`tauri::ipc::Request`, `ipc/mod.rs:148`). The `Origin` in those headers is no substitute. On the fallback the page chooses every header (`ipc/protocol.rs:307`), and a page can force the fallback by making `fetch` fail (`scripts/ipc-protocol.js:66`). Two other guards therefore carry the per-call origin:

   - **The ACL.** No capability lists a remote origin (section 9.1), so Tauri refuses a call from a frame that is not local. Tauri counts as local the app origin and every URI scheme the app registers (`webview/mod.rs:1961`). Kairos registers none, so local means the app origin. A change that registers a scheme must show that the workbench cannot load it and that its webview fails the label check (section 9.4).
   - **The navigation guard.** `security::workbench_may_navigate` refuses any load off the app origin, in every frame, so foreign content never becomes the workbench's document. `security::tests::workbench_navigation_stays_on_the_app_origin` checks the guard and its wiring in `lib.rs`.

   The label checks do not read the URL and are unaffected.

   **The compact queue window (outline 3.4, KAI-119).** The four relay commands (`ksp_open`, `ksp_send`, `ksp_credit`, `ksp_close`) also accept the webview `queue` in the window `queue` on the app origin (`security::check_relay_caller`); a `queue` label in any other pairing fails with `E_IPC_SENDER`. The relay gives that window's connections the read-only allowlist `ksp::policy::QUEUE_CONTROL_REQUESTS`: `project.list`, `task.list`, `task.get`, `agent.get`, `attention.list`, and `event.subscribe`. Any other type fails with `E_IPC_DENIED` before it reaches the socket, and `ksp_open` refuses it a terminal connection. Every other command refuses the queue webview, except `focus_workbench`, which serves only it, and `window_glass`, which serves both windows (KAI-223). Both windows are built through one navigation guard (`lib.rs` `guarded`), which `security::tests::workbench_navigation_stays_on_the_app_origin` checks.
4. **Inbound frames pass through unchanged** on the connection's channel: responses, events, and binary `output` and `snapshot_chunk` frames. Binary frames cross as raw bytes and reach the webview as `ArrayBuffer`s, never as JSON number arrays. Outgoing `input` frames cross as a raw command body. Not verified, qualified in outline 0.7.
5. **The relay is bounded.** The client returns credit (`ksp_credit`) after it handles relayed bytes. A terminal connection that runs out of credit stops being read, so `kairosd`'s own bound (`client_window`, M4 §8.1 and §8.2) resyncs the slow view. A control connection that runs out of credit closes with `buffer_full`. The credit bound is set and instrumented at outline 0.7 under the limits policy.
6. **A lost webview closes its connections.** The relay closes every connection a webview opened when that webview reloads or navigates, when its window is destroyed, and when its web content process ends. Whether Tauri reports a web content process termination on macOS is not verified, qualified in outline 0.7.
7. **Closures are reported.** When a connection closes, the relay sends a closed message with a reason (`daemon_lost`, `limit`, `error`, or `buffer_full`) on its channel, then drops the channel. The client derives `daemon_epoch` by comparing the epoch in each new `hello` result. The TypeScript client sends the view `closed` with `daemon_epoch` when a reconnect's `hello` shows a new epoch.
8. **A terminal connection is bound to one view.** The first frame on a terminal connection must be `session.attach`. On it, the relay records the connection's `{session_id, runtime_epoch}` and `view_id`. It refuses with `E_IPC_DENIED` any later frame on that connection whose body names another session, epoch, or view. On Electron, main built these bodies itself, so the binding came free; the frame relay must enforce it (KAI-073 code inventory, section 1.1).

**Commands.** The workbench capability grants all of these except `focus_workbench`; the queue capability grants the four `ksp_*` commands, `focus_workbench`, and `window_glass`.

| Command | Input | Result | Does |
|---|---|---|---|
| `daemon_status` | None | `DaemonStatus` | Section 8 state |
| `daemon_ensure_started` | None | `DaemonStatus` | Section 8 steps 3 to 5 |
| `ksp_open` | `kind: "control" \| "terminal"`, a `Channel` | `{ conn_id, hello }` | Opens a KSP connection, sends `hello` (rule 1), and binds the connection to the channel. Control asks for `event.push`; terminal asks for `terminal.stream`. A new control connection closes the webview's previous one |
| `ksp_send` | `conn_id`, one frame as raw bytes | Nothing | Checks the frame (rule 2), then writes it or refuses it |
| `ksp_credit` | `conn_id`, `bytes` | Nothing | Returns relay credit (rule 5) |
| `ksp_close` | `conn_id` | Nothing | Closes the connection |
| `window_ready` | None | Nothing | Shows the window at first paint and records the cold-start mark (M13-C12) |
| `security_report` | None | The Rust-side fields of `SecurityReport` | Section 9.1 read-back (M13-C10) |
| `provider_status` | `provider: "claude" \| "codex" \| "kimi" \| "copilot" \| "gemini" \| "antigravity" \| "github"` | `{ exitCode, stdout, stderr, timedOut }` | Runs that CLI's fixed status command (`claude auth status`, `codex login status`, `kimi provider list`; for Copilot, Gemini CLI and Antigravity a fixed script that prints one marker, the last from `agy login --status`, KAI-148 and KAI-218) through the account's login shell (`-lic`, absolute zsh or bash only), 20 s deadline, stdin closed, 16 KiB per stream. Exit 127 means the CLI is not installed. The walkthrough decides what the output means (KAI-102, decision D1 option A). On Linux its row for a missing CLI names the vendor's installer from `@kairos/domain/cli-install`, the list kairosd's refusal of a launch reads too (KAI-240). GitHub (KAI-240) is the walkthrough's own optional step, not an agent: its script prints one marker, signed in, expired, offline or none, from one live `gh api user` request, without GH_TOKEN or GITHUB_TOKEN. Windows has no login shell, so `accounts_windows.rs` runs the same fixed commands through `cmd.exe` |
| `provider_sign_in` | Same | Nothing | Writes a 0700 `.command` file running that CLI's own login (`claude auth login`, `codex login`, `kimi login`, `copilot login`, `agy login`; Gemini CLI opens its own first-run dialog) and opens it with `open -a Terminal` (KAI-102). GitHub runs `gh auth login --web` (KAI-240). Linux opens the first terminal program it finds, and Windows a console window. After a failed agent sign-in the same window runs the payload's `bin/report-failure.mjs`, which offers to file a GitHub issue; the CLI's screen is never captured |
| `node_sign_in` | `node`, `provider: "codex" \| "claude" \| "kimi" \| "copilot" \| "antigravity"` | Nothing | Opens a terminal window, as `provider_sign_in` does, that runs the bundled `kairos node sign-in <provider> --node <node>`: the CLI's own login on a cluster node ([M12](m12-remote.md) section 13). The node's name must be a plain SSH alias, and the CLI refuses one that is not in `~/.ssh/config`. The screen is never captured. Windows answers with the command to run. Workbench only (KAI-306) |
| `failure_reports` | `mode: "auto" \| "ask" \| "off"`, or null to read | The saved mode | Whether a failed install or sign-in is filed as a GitHub issue without asking. Saved in `<support>/reports/mode`, which `scripts/report-failure.mjs` reads; "ask" until the user chooses. Workbench only (KAI-240) |
| `open_compact_queue` | None | Nothing | Opens the compact queue window (label `queue`, 340 by 560, always on top, the same bundle), or brings it forward when it is open. Workbench only (outline 3.4, KAI-119) |
| `focus_workbench` | None | Nothing | Unminimizes, shows, and focuses the workbench window. Compact queue only (KAI-119) |
| `window_glass` | `on: boolean` | Nothing | Settings › Appearance › Background › Liquid Glass. On: makes the caller's own window see-through: the NSWindow is not opaque, with a clear background (the title bar stays the system's), and the WKWebView has `drawsBackground` NO and a clear `underPageBackgroundColor`. No native material goes behind it, because a full-window `NSGlassEffectView` draws nearly solid and hid the apps behind, and a blur re-renders with whatever moves there. Off: restores the AppKit and WebKit defaults (opaque window, `drawsBackground` YES, `underPageBackgroundColor` nil). It does not use wry's `set_background_color(None)`, which paints the under-page color white and left a white title bar in dark mode. Fails off macOS, and the renderer then stays opaque. Workbench and compact queue (KAI-223) |
| `file_drops` | A `Channel` | Nothing | Binds the channel that file drags on the workbench window arrive on (section 9.7). A second call replaces the first. Workbench only (KAI-174) |
| `dropped_file_stat` | `path` (absolute) | `{ path, exists, kind, size, mtime_ms }` | Stats a path dropped in this app run. Any other path: `E_NOT_DROPPED` (KAI-174) |
| `dropped_file_read` | `path`, `offset`, `length` | Raw bytes (`tauri::ipc::Response`, an `ArrayBuffer` in the webview) | Reads at most 4 MiB from a dropped regular file. Any other path: `E_NOT_DROPPED`; a folder: `E_INVALID_ARGUMENT` (KAI-174) |
| `dropped_file_write` | `path`, `text`, `expected: { size, mtime_ms } \| null` | `{ path, exists, kind, size, mtime_ms }` | Saves a dropped file in place, at most 16 MiB, only while it still has the size and time the caller read it at (null: only while no file is there); otherwise `E_REVISION_CONFLICT`. Any other path: `E_NOT_DROPPED`; a file that refuses writing: `E_READ_ONLY` (KAI-174) |

The provider is the only input either command takes, checked against a closed set; no webview text reaches a shell. Both run Focus Queue's ProviderAccounts scripts, so `command X` bypasses aliases and shell functions.

**Client API.** Views use only this TypeScript surface. It replaces the Electron-era preload API with the same names.

```ts
interface KairosBridge {
  daemon: {
    status(): Promise<DaemonStatus>
    ensureStarted(): Promise<DaemonStatus>
  }
  ksp: {
    call(type: AllowedKspType, body: object): Promise<object>
    onEvent(listener: (event: KspEvent) => void): () => void
    openTerminal(key: Key): Promise<TerminalPort>
  }
  security: { report(): Promise<SecurityReport> }
  accounts?: {                  // KAI-102: provider_status, provider_sign_in; KAI-240: failure_reports
    status(provider: "claude"|"codex"|"kimi"|"copilot"|"gemini"|"antigravity"|"github"): Promise<{ exitCode: number | null,
      stdout: string, stderr: string, timedOut: boolean }>
    signIn(provider: "claude"|"codex"|"kimi"|"copilot"|"gemini"|"antigravity"|"github"): Promise<void>
    nodeSignIn?(node: string, provider: "codex"|"claude"|"kimi"|"copilot"|"antigravity"): Promise<void>   // KAI-306: node_sign_in
    failureReports?(mode?: "auto"|"ask"|"off"): Promise<"auto"|"ask"|"off">
  }
  windows?: {                   // KAI-119: open_compact_queue, focus_workbench; KAI-223: window_glass
    openCompactQueue(): Promise<void>
    focusWorkbench(): Promise<void>
    setGlass?(on: boolean): Promise<void>
  }
  drops?: {                     // KAI-174: file_drops, dropped_file_stat, dropped_file_read, dropped_file_write
    onDrag(listener: (message: DropMessage) => void): () => void
    stat(path: string): Promise<DroppedStat>
    read(path: string, offset: number, length: number): Promise<Uint8Array>
    write(path: string, text: string, expected: { size: number, mtime_ms: number } | null): Promise<DroppedStat>
  }
}
interface TerminalPort {        // replaces the Electron-era MessagePort; one per view
  post(msg: ViewMessage): void
  onMessage(listener: (msg: BridgeMessage) => void): () => void
  close(): void
}
type DaemonStatus = { state: "absent"|"starting"|"recovering"|"ready"|"failed",
                      remediation: string | null }
type SecurityReport = { webview: string, origin: string, permissions: string[],
                        webviewPlugins: string[], csp: string, cspBlocksEval: boolean,
                        nodeGlobalsAbsent: boolean, devtools: boolean, sandboxDisabled: boolean }
```

`AllowedKspType` is an allowlist of the [M1](m1-coordinator.md) section 8 endpoints. The client's own allowlist is a convenience; the relay's check in Rust is the gate. `openTerminal` returns a `TerminalPort` over its own channel, so terminal bytes stay out of React state, as M15 requires. `ViewMessage` and `BridgeMessage` are the rows of the port table in item 3 of the outline 1.9a additions below.

| Error | Meaning |
|---|---|
| `E_IPC_SENDER` | The caller is not the workbench webview, its origin is not the app origin, or the `conn_id` belongs to another webview |
| `E_IPC_DENIED` | The frame's type is not on the allowlist for its connection kind, or its body breaks a body rule |
| `E_DAEMON_UNAVAILABLE` | No connection; `status` gives remediation |

KSP errors pass through unchanged.

#### Outline 1.9a additions (AP-D5-1)

The maintainer approved HR-D5-1 Option A and AP-D5-1 on 2026-11-15. Outline 1.9a, "Minimal usable-slice app", builds a project and task list ([M16](m16-sidebar-tracker.md)) and one agent terminal view with its header ([M15](m15-agent-panes.md)) on this bridge. It depends on outline 0.7. Three things change.

**1. Allowlist.** In 1.9a, the relay accepts exactly these request types on the control connection, and `ksp.call` offers the same set except `event.subscribe`. Every other type is refused with `E_IPC_DENIED`.

| Type | Used by |
|---|---|
| `project.list`, `task.list`, `task.get`, `agent.get` | M16 snapshot (§3.2), M15 header (§4) |
| `attention.list` with `{ scope: "host", open: true, cursor, limit }` | M16 host banner (§4.3) |
| `session.create`, `session.terminate`, `session.resume` | M16 Launch, M15 actions (§6.3), under M15 §6.5's command rule |
| `attention.set` with `op: "acknowledge"` only | M15 and M16 Acknowledge |
| `status.feedback` | M15 and M16 status marker (AP-D5-6, approved 2026-11-15; callable once M4 adds its row) |
| `event.subscribe` | The client's load contract (item 2 below). Control connection only; not offered by `ksp.call` |
| `task.create`, `task.update`, `project.create`, `project.add_repository`, `context.read`, `session.list`, `workspace.inspect`, `file.list`, `file.read`, `file.stat`, `file.save` | KAI-091, pending the maintainer's confirmation: the IDE MVP's task cards, project setup, context documents, and M17 files. `policy.rs` `CONTROL_REQUESTS` and `bridge/create.ts` `CALLABLE_TYPES` carry them; `test/bridge-create.test.mjs` keeps the two lists equal. kairosd still checks each one's role, schema, and scope |
| `project.discover`, `project.github_check`, `project.validate`, `project.setup`, `project.choose_path` | KAI-110 lane 3: the "Create a project" wizard. Same lists and test; `policy_tests.rs` keeps them off the terminal connection |

- `task.list` and `attention.list` are KAI-024's P-1 and P-7. The maintainer approved them on 2026-11-15, and they are in force in M4 §6.1 "Rows added by approved amendments" (`d415b71`).
- The webview never sends `agent.report` or `attention.set` with `op: "raise"`. These are `hook` operations (M4 §5.2, role table). The relay refuses both in Rust, whatever the body: `agent.report` is off the list, and `attention.set` passes only with `op: "acknowledge"`.
- On a terminal connection the relay accepts exactly `session.attach`, `terminal.snapshot`, `lease.acquire`, `terminal.resize`, `terminal.ack`, and binary `input` frames. None of these is callable through `ksp.call`; the client sends them only through item 3 below.

**2. Load contract.** Subscribe-then-snapshot crosses the boundary between the Rust core and the webview, so `ksp` gains `beginLoad`, and `onEvent` carries load-tagged messages. The contract is unchanged by the shell switch.

```ts
ksp: {
  // call and openTerminal as above
  beginLoad(): Promise<{ load_id: string }>
  onEvent(listener: (msg: LoadMessage) => void): () => void   // replaces onEvent(KspEvent)
}
type LoadMessage =
  | { kind: "event", load_id: string, event: KspEvent }
  | { kind: "reload_required", load_id: string,
      reason: "connection_lost" | "daemon_epoch" | "cursor_expired" | "overrun" | "buffer_full" | "daemon_ready" }
```

- The relay holds one control connection per workbench webview.
- `beginLoad` first replaces that connection if an earlier subscription may still be live: the client calls `ksp_open` with kind `control`, and the relay closes the old connection. M4 has no unsubscribe: a subscription ends only by `event.overrun` or when its connection closes (M4 §7.5). The client then sends `event.subscribe` with `after: null`. It resolves with a new `load_id` once the response arrives, and from then on tags every relayed event with that `load_id`.
- The client sends `reload_required` whenever its subscription stops being gap-free. The relay reports a lost connection or `buffer_full` (relay rule 7). The client reads a new `daemon_epoch`, `E_CURSOR_EXPIRED`, and `event.overrun` from the relayed frames. A webview reload starts a new load the same way.
- The full order, the reasons, and the view's side are in [M16](m16-sidebar-tracker.md) §3.1.

**3. Terminal port: one KSP connection per view.**

- `openTerminal(key)` makes the client call `ksp_open` with kind `terminal`. The relay opens a new KSP connection, sends `hello` with role `desktop` and capability `terminal.stream`, and binds the connection to a new channel. `openTerminal` returns a `TerminalPort` over that channel.
- The client encodes each request with `@kairos/ksp`, and tracks `input_seq` and the held `lease_gen`. The relay checks each frame in Rust (relay rule 2).
- Closing the port, a webview reload or navigation, the window's destruction, or the end of its web content process closes that connection (relay rule 6). Closing the connection ends the view's writer lease and its stream (M4 §6.4, lease lifetime and fencing). M4 has no `lease.release`.
- Binary bodies cross the channel as raw bytes and reach the view as `ArrayBuffer`s (relay rule 4).
- The port carries this table; [M15](m15-agent-panes.md) §3.2 and §5 give each message's use.

| Direction | Message | Bridge action or source |
|---|---|---|
| View → bridge | `{ kind: "attach", after_seq: number \| null, view_id }` | `session.attach` |
| View → bridge | `{ kind: "snapshot", max_bytes }` | `terminal.snapshot` |
| View → bridge | `{ kind: "lease", takeover: boolean }` | `lease.acquire` |
| View → bridge | `{ kind: "input", bytes }` | Binary `input` frame with its `input_seq` and the held `lease_gen` |
| View → bridge | `{ kind: "resize", cols, rows }` | `terminal.resize` with the held `lease_gen` |
| View → bridge | `{ kind: "ack", through_seq }` | `terminal.ack` |
| Bridge → view | `{ kind: "attached", mode, snapshot, first_seq, dims, state }` | The `session.attach` response |
| Bridge → view | `{ kind: "snapshot_chunk", index, bytes }` | Snapshot frames |
| Bridge → view | `{ kind: "output", seq, bytes }` | Live output frames |
| Bridge → view | `resized`, `exit`, `resync`, `input_ack` | The `terminal.*` events of [M1](m1-coordinator.md) section 8 |
| Bridge → view | `{ kind: "lease", lease_gen }` · `{ kind: "lease_error", code }` | `lease.acquire` result: `E_LEASE_HELD` or `E_LEASE_FENCED` |
| Bridge → view | `{ kind: "error", code, request }` | Any other error on the terminal connection |
| Bridge → view | `{ kind: "closed", reason }` | The connection closed: `daemon_lost`, `daemon_epoch`, `limit`, or `error` |
| Either | Port close | The client calls `ksp_close`, and the relay closes the terminal connection. The view has ended |

### 9.4 Unprivileged preview surface (chosen at outline 0.7)

M19's canvas and HTML previews run agent-written HTML. That content runs on its own origin with zero capabilities, and it never receives the bridge (master plan §2.2). Outline 0.7 chooses one mechanism, qualifies it on WKWebView against M13-C16, and records the choice here. Phase 3 (M19) builds on it.

| Candidate | How | For | Against |
|---|---|---|---|
| A. Child webview in the workbench window | Tauri multi-webview, loading a custom-protocol origin of its own | Its own origin and its own web content process; docks over a Dockview panel; needs no workbench navigation or CSP change | Needs Tauri's `unstable` feature, so it ships gated off behind the `preview` cargo feature (the maintainer, 2026-11-24). A native view cannot sit under DOM overlays (menus, drag previews) and must track its panel's bounds. Its calls come from the workbench window, so checks key on the webview label (section 9.3 relay rule 3). **Chosen and qualified 2026-11-24 (KAI-083)** |
| B. Separate window | A second webview window with its own label and origin | Stable API; the simplest isolation | Not dockable in Dockview, so it breaks the M14 `preview` panel model. Not qualified: A passed |
| C. Sandboxed iframe in the workbench webview | `<iframe sandbox="allow-scripts">` without `allow-same-origin`, on a custom-protocol origin | Docks like any panel, and matches M14's `always` render mode for previews | **Rejected 2026-11-24 (KAI-083, evidence below).** The frame's own isolation held (opaque origin, no injected internals, forged IPC refused), but enabling it fails C16: the iframe's load needs the preview origin allowed in the workbench's `on_navigation`, wry's navigation policy passes no frame identity (wry 0.57.3 `wkwebview/navigation.rs`), so the allowance also lets the workbench MAIN frame load preview content with Tauri's real injected internals; a page-load-time guard cannot run before that content's scripts, and during the race window `webview.url()` already read the app origin, so the section 9.3 caller check passed and a command executed |

**Chosen: A** `[Ratified]` (KAI-083, 2026-11-24, commit 3f4169d). The child webview runs the `preview://localhost` origin (Rust scheme handler in `apps/desktop/src-tauri/src/preview.rs`), is pinned to that origin by its own `on_navigation`, and is named by a capability that grants nothing. The workbench webview's navigation rule (section 9.1) is unchanged: app origin only, no preview allowance. Because the choice is not the iframe, the M14 module document re-derives M14's iframe-based preview rule and the master plan records it (KAI-075 owns both).

**On by default since M19 (KAI-116, 2026-12-02).** The `preview` feature is in `default`; `--no-default-features` builds the gated-off shape described next. With it on, the six terminal jobs on a harness built with `tauri/unstable` (`conformance/terminal/tauri/run.mjs --unstable`) match the freeze-on WKWebView baseline line for line (`conformance/terminal/tauri/results/preview-on/`), and the launch smoke passes. The canvas content, its CSP, and the workbench-only canvas commands are in [M19](m19-canvas.md) section 6.

**Gated off until Phase 3 (the maintainer, 2026-11-24).** The qualification above ran with the feature on, but the merged code gates the whole surface behind the off-by-default `preview` cargo feature (`preview = ["tauri/unstable"]`): a default build has no preview scheme, capability, module, or child webview, and compiles on stable tauri APIs only (tested in `lib.rs` against the compiled ACL). Turning the feature on in Phase 3 (M19) requires re-running the six terminal jobs and the launch smoke, because `unstable` switches the main webview from window content to a rate-tracked child view.

**How A holds against C16 (tauri 2.12.7 source reads, confirmed by the run).** A child webview is a main frame of its own, so Tauri injects its real internals and invoke key there — C16 rests on the gates, not on missing injection. Tauri's ACL treats the app origin and every app-registered scheme as local (`Webview::is_local_url`, `tauri/src/webview/mod.rs:1961-1984`), so `preview://` is a local origin and the capability's webview-label scoping is what denies:

1. No capability names the `preview` webview with any permission, so every command dies in the ACL before dispatch. `capabilities/preview.json` grants nothing; a Rust test fails if any bundled capability grants a non-workbench surface or names a remote origin.
2. Kairos commands would additionally fail `E_IPC_SENDER`: the section 9.3 caller check keys on the webview label, and the child's label is `preview`, not `workbench` (unit-tested in `preview.rs`).
3. The child's own `on_navigation` allows only the preview origin (exact scheme, host, no port, no userinfo), so it cannot navigate itself to the app origin; the workbench's handler is untouched and refuses preview URLs in any frame, so candidate C's main-frame hole does not exist.
4. The child is a native sibling view, not a DOM frame: no `postMessage` path, no `window.opener`, no shared storage with the workbench.

**M13-C16 qualification (KAI-083, 2026-11-24, Mac16,8).** Probe build (`tauri build --debug --no-bundle --features probe`, packaged CSP in force), preview child webview created in probe builds only. The probe page attempted all 9 Kairos commands and 7 representative core/plugin commands through the real injected `invoke` plus hand-forged `ipc://localhost` POSTs and forged `webkit.messageHandlers.ipc` / `window.ipc` postMessages with a dummy invoke key. Outcome: 64/64 attempts refused — every real-path call rejected by the ACL ("not allowed on window \"workbench\", webview \"preview\", URL: local; allowed on: [webviews: \"workbench\"]"), every forged postMessage dropped at the invoke-key check (48 rejections logged), every forged fetch answered HTTP 500 or nothing. The child's escape navigation to the app origin was refused (its `href` stayed on the preview origin), and a fresh same-origin load still had no grant (round 2 denied). Execution detectors were clean: no probe-written breach line, no staged runtime in the isolated support dir. The page ran with `__TAURI_INTERNALS__` present and `window.origin === "preview://localhost"`. Evidence: tasks/KAI-083/evidence/c16-probe/ (probe.jsonl, app.log, run-c16.sh, assert-c16.mjs; candidate C's failure in run3-analysis.md).

**Rules the choice depends on.** The preview webview never holds a capability grant. Its navigation handler stays pinned to the preview origin. Default builds serve no executable preview page (404 on every path) until M19 adds content resolution and the preview's own CSP. `unstable` is off by default behind the `preview` feature (the maintainer chose that on 2026-11-24, merged in KAI-083's merge). Turning it on is a Phase 3 (M19) decision with a known cost: `unstable` gates multi-webview (`Window::add_child` and child bounds tracking) and switches the main webview from window content to a rate-tracked child view; the docking limits above are inherent to a native view.

### 9.5 WKWebView qualification (outline 0.7)

Phases 0 to 5 gate on WKWebView only. Outline 0.7 runs this list on the Tauri build on Mac16,8. Each item passes or has a logged, owned defect (M13-C17). Each is not verified until 0.7 reports. `Phase P: P.4` runs the same list on WebView2 and WebKitGTK.

| # | Item | Pass rule |
|---|---|---|
| Q1 | xterm.js DOM renderer | M15-C1's fidelity check passes in the Tauri webview |
| Q2 | xterm.js WebGL renderer (addon-webgl 0.19.0) | The Q1 check passes with WebGL on. A forced context loss falls back to the DOM renderer with no lost output. WebKit's WebGL context cap is found and recorded for outline 3.2 |
| Q3 | IME composition | Text composed with the macOS Japanese and Chinese input methods reaches the PTY once, with nothing lost or doubled. The candidate window follows the cursor |
| Q4 | Clipboard | Copy from a terminal selection, and paste into the terminal and into CodeMirror, work through the system clipboard. Bracketed paste reaches the PTY intact. No clipboard plugin permission is granted unless a test shows it is needed, with the reason recorded |
| Q5 | KSP channel throughput under the terminal flood workload | The M15-C2 flood fixture runs through the relay and meets M15-C2's thresholds. The relay stays within its credit bound (section 9.3 relay rule 5). Input-to-echo time during the flood is measured and recorded |

0.7 also checks the bridge assumptions marked not verified in sections 9.3 and 9.6: raw binary transport (relay rule 4), webview-loss detection (relay rule 6), and notification click delivery. Each result is recorded in this file.

### 9.6 Native notifications

M20's native OS channel uses `tauri-plugin-notification`, which replaces the Electron Notification API. The Rust core shows each notification on M20's dispatch; Phase 3 defines the trigger. No webview holds the plugin's permissions. Notifications never take focus (master plan M20). The first-use permission prompt is recorded verbatim. **Click delivery, answered (KAI-118, 2026-12-02):** `tauri-plugin-notification` 2.8.1 (released 2026-11-10, pinned with its npm counterpart) reports a click on macOS. Its desktop `show` waits on each banner through notify-rust and reports a click as action `tap` to a Rust `on_action` handler, provided the handler exists before the banner is shown. Kairos registers it in `setup` (`src/notify.rs`). The renderer calls two app commands, `notification_show` (title, body, and the record's IDs, checked for length and shape) and `notification_clicks` (the channel clicks arrive on). A click shows and focuses the workbench, then the renderer selects the agent's project and opens the agent. Showing never changes focus. Development builds post as the Terminal app; packaged builds post as Kairos. First use on the installed 0.0.19 (2026-12-02, unified log): `usernoted` sent "request for permission for io.github.haelyra.kairos" and presented the system permission alert (`com.apple.notificationcenter.askpermissions`, pinned until answered), and filed the first Kairos notification in Notification Center. With a Focus mode active, macOS resolved it as "delay delivery", so no banner appeared until Focus ends; the entry stays in Notification Center and its click still reports `tap`.

### 9.7 File drops (KAI-174)

Files and images dragged from Finder (or any app) onto the workbench window reach five surfaces (the maintainer, 2026-12-08; Prototype and editing in place, 2026-12-15):

| Surface | Zone | What a drop does |
|---|---|---|
| New task and New Agent sheets | The whole sheet ("Add to the prompt") | Inserts the paths into the prompt at the caret (at the end when the field lacks focus), each in double quotes when it holds whitespace or a quote |
| Queue chat | The whole chat panel ("Add to the message") | The same, into the composer. Only while the chat has loaded |
| Agent and shell terminals, Supervise panes included | The terminal ("Paste path into the terminal") | Pastes the paths as shell words (Terminal.app's escaping: a backslash before every character outside `[A-Za-z0-9_-./:@%+,=]`, `$'…'` for control characters), then a space. It goes through xterm's paste, so a program that turned on bracketed paste (Claude Code) receives it inside `ESC[200~ … ESC[201~` and reads an image path as an attached image. Read-only and ended terminals are not zones, so a drop over one falls through to the zone around it |
| Review | The workbench outside any terminal ("Open in Review") | Opens each dropped file (up to 8) in Review's file column, rendered by the normal viewers: images, PDF, Markdown, HTML, and text. Edit opens the editor on the same file. Folders and missing files are not opened; a note says so |
| Prototype | The workbench outside any terminal, the canvas included ("Open in Prototype") | Opens each dropped file (up to 8) as a tab beside the canvas, rendered, and stays in Prototype. An HTML file opens running, with Design and Source views to edit it (below) |

**Native path.** Tauri's drag-and-drop handler (`dragDropEnabled`, on by default) takes every OS drag before the page sees it, so HTML5 `drop` events never fire. The Rust core forwards the workbench window's drags over the `file_drops` channel as `enter { x, y, count }`, `over { x, y }`, `drop { x, y, files }`, and `leave`, with positions in CSS pixels from the webview's top left (macOS reports logical points; other platforms divide physical pixels by the scale factor). A drag that carries no files is not forwarded. Each dropped file comes with its name, kind (`file`, `dir`, or `other`), and size; at most 64 per drop. Which Tauri event a drag arrives as depends on a Cargo feature: with `tauri/unstable`, which the default `preview` feature turns on, the runtime builds every webview as a child of its window and reports drags as `WebviewEvent::DragDrop`; without it, as `WindowEvent::DragDrop`. `lib.rs` hooks both. (Until 2026-12-15 only the window event was hooked, so in shipped builds macOS showed the plus cursor and every real drop was lost.) The canvas preview is its own webview over the workbench page, so a drag over it reports there, and `drops.rs` converts that position to the page's.

**Grants.** A drop grants exactly the paths it carried, absolute and UTF-8 only, for the rest of the app run; the newest 512 are kept. `dropped_file_stat`, `dropped_file_read`, and `dropped_file_write` answer only for a granted path, matched exactly, so a folder's children are not granted with it and a relative path is `E_INVALID_ARGUMENT`. No fs plugin or asset-protocol scope is added; `kairosd`'s root confinement is unchanged, and dropped files never pass through it. The grant lives in the Rust core because only it sees the native drop.

**Renderer.** `file-drop/router.ts` hit-tests each position with `document.elementFromPoint`; the innermost registered zone that accepts wins, so a terminal inside Review takes the drop before the workbench. A fixed overlay with the zone's label marks the target while the drag is over it. Review opens a dropped file as a document on the file root `{ kind: "dropped" }` with its absolute path. `api/dropped-files.ts` reproduces `file.read`, `file.read_bytes`, and `file.stat` for that root from `dropped_file_read` (the same tiers, binary sniff, windows, and revisions) and `file.save` from `dropped_file_write`. A dropped panel restored after a restart shows `E_NOT_DROPPED` until the file is dropped again.

**Editing in place.** The editor (M17) opens a dropped file as it opens any other: drafts, the 2 s disk check, three-way merge, and the conflict choices all apply, and Save writes the file where it is, with its byte order mark and CRLF endings kept. The differences: the limit for editing is 2 MiB, since no control frame carries the text, and Save copy and Save as another name are not offered, since the drop grants that one path. `dropped_file_write` writes a copy beside the file and renames it over the original, so permissions, Finder tags, and symlinks stay and a crash leaves no half file; where the folder refuses a new file it writes the original directly.

**Dropped HTML pages.** The editor shows a dropped HTML file on the canvas's preview surface (section 9.4; no IPC) in two views beside Source. Preview runs the page. Design opens it in the canvas's in-page editor ([M19](m19-canvas.md) section 6) with its scripts and `on*` handlers paused, because the editor returns the live page and anything the scripts had built would otherwise be saved into the file. Each design edit goes into the editor's buffer with the scripts put back (`files/page-scripts.ts`), and Save writes it like a typed edit. The browser's own HTML parsing still normalizes the markup it returns (attribute quoting, for example), so the first design edit of an irregular page can touch more lines than the one edited. Agents' mockups keep their canvas flow.

**Tests.** `apps/desktop/test/file-drop.test.mjs` (router, text, reads, saves, routing); `src-tauri/src/drops.rs` unit tests (grants, messages, reads, saves, both event hooks). The live run is the KAI-091 QA harness's `drop-*` flows (`apps/desktop/test/live/kai091-qa/README.md`). Nothing here can post a real Finder drag without Accessibility access, so a probe build (cargo feature `probe`) follows the file `KAIROS_PROBE_DROPS` names and plays each line on the app's own view with AppKit's drag calls and a real pasteboard (`src-tauri/src/drops_native_probe.rs`), so wry's capture and Tauri's event run too. Only the mouse and Finder are not exercised.

## 10. Failure behavior

| Failure | Behavior | Evidence required |
|---|---|---|
| Daemon will not start | Window opens with remediation | M13-C8 |
| Staging fails | Old version keeps running; the exact failure is reported | M13-C7 |
| Update download fails | Current app keeps running; retried on the next check | M13-C6 |
| Update signature fails | Update refused; current app keeps running; the failure is reported | M13-C6 |
| Update applied with live agents | Agents unaffected; PID and binary hash unchanged | M13-C6 |
| Sandbox unavailable under AppImage | App warns persistently. It never hides it. | M13-C4 |
| Gatekeeper or SmartScreen warning | Recorded verbatim, not assumed | M13-C2, M13-C3 |
| Uninstall with live agents | Warns; ends nothing without `--drain` | M13-C9 |
| Webview sends a frame outside the allowlist | Refused with `E_IPC_DENIED`; nothing reaches the socket | M13-C15 |

## 11. Success criteria

Every criterion runs in `conformance/packaging/` on a fresh macOS account or VM, never a developer's configured account, unless labeled. KAI-008 owned C1 to C14 on Electron. Outline 0.7 re-runs the Phase 0 ones on Tauri and adds C15 to C17. The last column names the task criterion, then the evidence state: "Electron-era evidence" means KAI-008 proved it on Electron, and outline 0.7 re-proves it on Tauri.

| ID | Criterion | Threshold | Method | Task SC and evidence |
|---|---|---|---|---|
| M13-C1 | Clean-account install works | `Phase 5: 5.4`. Fresh standard macOS account: installs and reaches first painted window with no admin or security override; every prompt captured verbatim. `Phase P: P.4`: NSIS, and Ubuntu per D5 (deb needs admin at install and each update; AppImage is best effort with sandbox state reported). | Clean VM drill | KAI-008 SC1. Not yet run |
| M13-C2 | macOS trust passes | `Phase 5: 5.4`. `codesign --verify --deep --strict` passes on every nested binary; `spctl -a -vv` reports notarized Developer ID; `stapler validate` passes; launches on a fresh account with networking off | Tool output | KAI-008 SC2. Not yet run |
| M13-C3 | `Phase P: P.4` Windows trust passes | `signtool verify /pa` passes on the installer and every PE file, each timestamped; SmartScreen behavior recorded | Tool output | KAI-008 SC3. Not yet run |
| M13-C4 | `Phase P: P.4` Linux trust and sandbox pass | `gpg --verify` and SHA-256 pass; with `kernel.apparmor_restrict_unprivileged_userns=1`, the deb's WebKitGTK web processes run sandboxed on 24.04 and 26.04, and no process runs with a sandbox-disabling switch or environment variable (`--no-sandbox` or WebKitGTK's equivalent); AppImage's state is read from running processes and reported; Wayland included | Process inspection | KAI-008 SC4, R4. Not yet run |
| M13-C5 | Daemons run from the versioned folder | Executable paths under `<support>/runtime/<version>/`; addons load there; on macOS, signatures verify on the staged copy and launchd starts it with no Gatekeeper prompt | Process inspection | KAI-008 SC7. Electron-era evidence; re-proven on Tauri in outline 0.7 (KAI-081 drill run 5 on 5e07d16, merged 2b2b486; C7 by KAI-079's Rust fault tests, f8cf045) |
| M13-C6 | Updates never touch a running daemon | Real `tauri-plugin-updater` run from the signed updater archive with v1 daemons live. Before activation: both daemons' PIDs and binary hashes unchanged. After activation: the PTY host and agents still unchanged; only `kairosd` restarts, at its next unit restart, never mid-session. v2 sits side by side; v1 stays until unused. A Developer ID build runs it at `Phase 5: 5.4`. Whether the updater installs an ad hoc build is not verified: outline 0.7 tries it on the development Mac. If it fails there, 0.7 proves the daemon half with a bundle swap. `Phase P: P.4`: NSIS, deb, AppImage. | Update drill | KAI-008 SC8. Electron-era evidence for the daemon half (bundle swap; Squirrel.Mac refused the ad hoc update); re-proven on Tauri in outline 0.7 (KAI-081 drill run 5 on 5e07d16, merged 2b2b486; C7 by KAI-079's Rust fault tests, f8cf045) |
| M13-C7 | Staging failures are safe | Partial copy, full disk, and locked file each leave the old version running and report the cause | Fault injection | KAI-008 R5. Electron-era evidence; re-proven on Tauri in outline 0.7 (KAI-081 drill run 5 on 5e07d16, merged 2b2b486; C7 by KAI-079's Rust fault tests, f8cf045) |
| M13-C8 | App and daemon lifetimes are separate | App quit stops zero daemons; app start with a stopped daemon reaches `ready` within 5,000 ms | Process inspection | KAI-008 R6. Electron-era evidence; re-proven on Tauri in outline 0.7 (KAI-081 drill run 5 on 5e07d16, merged 2b2b486; C7 by KAI-079's Rust fault tests, f8cf045) |
| M13-C9 | Uninstall is clean and honest | No unit remains in `launchctl` after the supported path; user data kept unless asked; agents never ended without a warning. `Phase P: P.4`: Task Scheduler and `systemctl --user`. | OS lists | KAI-008 SC9. Electron-era evidence (developer account); re-proven on Tauri in outline 0.7 (KAI-081 drill run 5 on 5e07d16, merged 2b2b486; C7 by KAI-079's Rust fault tests, f8cf045) |
| M13-C10 | Packaged webview meets the baseline | Section 9.1 holds in the shipped macOS artifact, including its recorded exception (`style-src 'unsafe-inline'`) and `freezePrototype` true, which the patched xterm (`patches/@xterm__*.patch`) makes work: the workbench webview holds only the Kairos command permissions; no plugin permission reaches any webview; the CSP is in force and blocks eval; Node globals are absent; devtools are off; a command called from any other webview label or origin fails. `Phase P: P.4`: Windows and Ubuntu. | `security.report()` and caller probes in the packaged build | KAI-008 SC12. Electron-era evidence (renderer probe 0.0.2); re-proven on Tauri in outline 0.7 (KAI-081 drill run 5 on 5e07d16, merged 2b2b486; C7 by KAI-079's Rust fault tests, f8cf045) |
| M13-C11 | Installer under 300 MiB `[MP]` | DMG and updater archive each under 314,572,800 bytes with the real payload; per-component breakdown recorded. `Phase P: P.4`: the other targets. | File size | KAI-008 SC5. Electron-era evidence (DMG 160,068,471 B, ZIP 154,878,042 B); re-proven on Tauri in outline 0.7 (KAI-081 drill run 5 on 5e07d16, merged 2b2b486; C7 by KAI-079's Rust fault tests, f8cf045) |
| M13-C12 | Cold start under 3 s `[MP]` | Process launch to first painted window: first launch after reboot and worst of 10 later runs each under 3 s on Mac16,8. First paint is the front end's `window_ready` call (section 9.3); whether it matches the frame the user sees is not verified, qualified in outline 0.7. `Phase P: P.7`: Windows and Ubuntu. | Timed, quiet-state check passing | KAI-008 SC6. Electron-era evidence (pass, 2026-11-18); re-proof outline 0.7 |
| M13-C13 | The pipeline is repeatable | `Phase 5: 5.4`. A clean local checkout rebuilds every signed artifact and each passes M13-C2; a canary finds no secret in logs, including the update-signing key; a runbook exists | Local run record | KAI-008 SC10. Not yet run |
| M13-C14 | No gate is waived quietly | Any unsigned or unnotarized target fails unless the maintainer's approval is recorded. Recorded: ad hoc builds through Phase 4, development Mac only (the maintainer, 2026-11-11) | Audit of the result record | KAI-008 SC11. Approval recorded; applies to Tauri builds unchanged |
| M13-C15 | The bridge allowlist holds | In the packaged build, every request type in the M4 registry that is off the section 9.3 allowlist for its connection kind, sent from the workbench webview, gets `E_IPC_DENIED`, and a socket capture shows none reached `kairosd`. `hello` from the webview is refused. The `ksp.token` value appears in no frame relayed to the webview | Bridge probe with a recording `kairosd` stub | Outline 0.7 gate; M15-C7 in 1.9a |
| M13-C16 | The preview surface has no IPC access | From the chosen section 9.4 surface in the packaged build, every Kairos command and every core and plugin command call fails; its origin differs from the workbench origin; no capability names it | Probe page in the preview surface | Outline 0.7 gate |
| M13-C17 | WKWebView qualification holds | Each section 9.5 item passes or has a logged, owned defect. `Phase P: P.4`: WebView2 and WebKitGTK | Section 9.5 checks | Outline 0.7 gate |

**Suites.** `conformance/packaging/` (suite ID `packaging`) holds these drills. KAI-010's `conformance/survival/` covers service behavior under failure.

### 11.1 Master plan gate map

No §1.1 cell names M13. Its gates are the packaging row of §5.2, M13's own packaging gates, and the outline 0.7 gate.

| Gate | Refined by |
|---|---|
| Installer under 300 MiB | M13-C11 |
| Cold start under 3 s | M13-C12 |
| Signed and notarized in Phase 5, outline 5.4 (the maintainer, 2026-11-11) | M13-C2, M13-C3, M13-C4, M13-C14 |
| Per-user install without admin | M13-C1. The no-admin guarantee covers macOS and Windows (D5: A); deb needs admin at install and each update, and AppImage is best effort. |
| App update never replaces a running binary | M13-C5, M13-C6 |
| Outline 0.7: update and uninstall drills leave running daemons untouched | M13-C6, M13-C9 |
| Outline 0.7: the webview cannot reach any KSP method outside the allowlist | M13-C15 |
| Outline 0.7: the preview surface has no IPC access | M13-C16 |
| Outline 0.7: the qualification list passes or has logged, owned defects | M13-C17 |

## 12. Master plan trace

| Master plan M13 text | Section here |
|---|---|
| Purpose: native container and security boundary between the system webview and everything else | 1, 9 |
| Owns: application lifecycle | 8 |
| Owns: window management, compact-queue window | 15 |
| Owns: auto-update | 3, 7 |
| Owns: packaging | 3, 4 |
| Owns: Rust core bridge, Tauri commands and channels | 9.3 |
| Shell decision (the maintainer, 2026-11-23, KAI-073) and its rationale | Amendment note |
| No Node or OS access; capabilities; no fs, shell, or http plugin; strict CSP; webview label, window label, and origin check | 9.1, 9.3 rule 3 |
| Rust core owns KSP sockets; allowlisted frame relay over `tauri::ipc::Channel`; `@kairos/ksp` on a channel transport; one connection per terminal view; subscribe-then-snapshot unchanged | 9.3 |
| Unprivileged preview surface: candidates here, chosen and qualified at outline 0.7 | 9.4, M13-C16 |
| Tauri bundler: .app and DMG; NSIS, deb, AppImage in Phase P | 3 |
| Per-user install without admin rights | 3. **D5 decided 2026-11-06 (A); AP-05 scopes the guarantee to macOS and Windows.** |
| Developer ID signing and notarization in Phase 5 (outline 5.4) | 3, 4 |
| `tauri-plugin-updater`; the update-signing key is a secret; the ad hoc updater drill is not verified | 3, 4, M13-C6 |
| Artifact Signing eligibility note | 4, KAI-003 |
| Daemon lifecycle contract (unchanged) | 8 |
| Compact queue as a separate window | 15 |
| Native OS notifications through `tauri-plugin-notification` | 9.6 |
| Qualification on macOS (outline 0.7) | 9.5, M13-C17 |
| Packaging gates: installer, cold start | 11, 11.1 |
| Post-MVP mobile through Tauri 2's iOS and Android targets | 15 |
| MVP: enables F1 to F4 | 15 |
| §2.3: daemon packaging row | 5, 7 |
| §2.3: service ownership row | 6. **AP-02.** |

## 13. Open questions and §9 rows

| Item | Owner | Gate |
|---|---|---|
| Windows and Linux test lanes | The maintainer | Master plan §9 row; `Phase P: P.0` |
| Apple identity and lead time | The maintainer | `Phase 5: 5.4`; enroll at Phase 5 entry (the maintainer, 2026-11-11). Enrollment needs separate approval. |
| Resource targets for packaging | KAI-011 | Master plan §9 row, unchanged |
| Ubuntu deb sandbox and update prompts on real hardware | Phase P | AP-05, `Phase P: P.4` |
| Update feed choice. Proposed: GitHub Releases (KAI-290, section 3), which needs the update-signing key below | The maintainer | `Phase 5: 5.4`, under F1 to F4; options in KAI-008's log |
| Can a standard user register a Windows logon task? | Phase P | `Phase P: P.4`; section 6.3 fallback |
| How does the Rust core detect a translocated or read-only app path and guide the move to `~/Applications`? (**Not verified.**) | `Phase 5: 5.4` | M13-C1 |
| Must the AppImage build tools be pinned? Answered yes (KAI-290, 2026-12-21): Tauri 2.12.6 fetches one from a release page whose files are replaced in place, so `package-appimage.mjs` supplies all four by SHA-256 and fails if Tauri fetches another | Phase P | Done |
| Exact Tauri 2.x, CLI, `@tauri-apps/api`, and plugin pins | The maintainer | Outline 0.7 start |
| Preview surface mechanism | Outline 0.7 | Section 9.4; M13-C16 |
| Does `tauri-plugin-updater` install an ad hoc build on the development Mac? Answered yes (KAI-081 drill, 2026-11-24): 0.3.1 to 0.3.2, no bundle swap | Outline 0.7 | M13-C6 |
| Update-signing key custody, backup, and rotation. Recommendation: 0.7 drills use a drill-only key, so the release key first signs at 5.4 | The maintainer | Outline 0.7 (drill key); `Phase 5: 5.4` (release key) |
| Does Tauri report a WebKit web content process termination, so the relay can close that webview's connections? | Outline 0.7 | Section 9.3 rule 6; M15-C6 |
| Does `tauri-plugin-notification` report a click on macOS, so a click can navigate (M20)? Answered yes for 2.8.1 (KAI-118, 2026-12-02): an `on_action` handler registered before the banner receives `tap`; section 9.6 | Outline 0.7 | M20 Phase 3 notification gate |
| Which test driver runs M15's `desktop-slice` suite on macOS? Tauri documents macOS WebDriver testing through an embedded server, while `tauri-driver` covers only Windows and Linux (not verified) | Outline 0.7 | M15 §10 |
| WebKit and WebView2 WebGL context caps | Outline 0.7 (WebKit, Q2); Phase P (WebView2) | Outline 3.2 terminal gate |
| Tauri NSIS per-user install folder versus `<support>` | Phase P | `Phase P: P.4`; section 3 |
| Does `tauri-plugin-updater` update a deb install? | Phase P | `Phase P: P.4`; section 3 |

## 14. Known gaps

- **Trash and `apt remove` cannot remove user units.** A macOS user who drags the app to Trash, or a deb user who runs `apt remove`, leaves `kairosd` registered. It still runs from `<support>`. M13-C9 tests the supported path only, and the runbook states this limit. Outline 0.7 decides whether the first run after removal needs more (KAI-008 owned this on Electron).
- **A bad deb update needs admin to repair.** That follows from D5 (decided 2026-11-06: A). `Phase P: P.4`
- **One engine gates Phases 0 to 5.** Only WKWebView is qualified before Phase P. WebView2 and WebKitGTK defects found in Phase P are an accepted risk (the maintainer, 2026-11-23, KAI-073).

## 15. Later-phase content

- **Windows and Linux packaging.** `Phase P: P.4`, through the Tauri bundler, with the section 9.5 list on WebView2 and WebKitGTK. Their service units are `Phase P: P.5`.
- **Window management, more workbench windows (the maintainer, 2026-12-21, KAI-330).** On macOS, File › New Window (⌘N, `src-tauri/src/menu.rs`) opens another full workbench. It is a second window of the one app process, so the single-instance rule stands and every window uses the same relay and the same `kairosd`.
  - **Labels.** The windows are `workbench`, `workbench-2`, `workbench-3`. A new one takes the lowest free number, so a workbench opened after the first one closed is `workbench` again.
  - **Per window.** KSP connections (section 9.3 rule 6), file drops (section 9.7), banner-click channels (section 9.6), the preview webview (`preview` in `workbench`, `preview-2` in `workbench-2`, each with no permission), show at first paint, and the saved layout (`App.tsx` `windowIdFor`; the first window keeps the ID `main`).
  - **Shared.** Appearance, drafts, launch choices, and the last project, all in the one `localStorage`. Two windows on one agent follow the writer lease: one types, the other offers Take control.
  - **Coming forward.** A banner click, `focus_workbench`, and a second launch bring forward the workbench used last (`src-tauri/src/front.rs`).
  - **Not built.** Extra windows do not reopen after the app restarts, and Windows and Linux have no menu entry. Moving one panel into its own OS window stays post-MVP (M14 popout scope).
- **Window management, compact queue window.** Shipped in outline 3.4 (KAI-119): the `queue` window, its capability, and its read-only relay (sections 9.1 and 9.3). The renderer picks its view from the webview label, so the window loads the same bundle. Saving the window's position and size is not built.
- **Full bridge command surface.** Phase 3, M14 to M20, beyond the outline 1.9a surface. The outline 5.3 audit reviews the webview CSP, the Tauri capabilities, and the Rust bridge command surface.
- **Unprivileged preview surface.** Outline 0.7 chooses and qualifies the mechanism (section 9.4); Phase 3 (M19) builds on it.
- **Device notifications.** Phase 3, M20, through section 9.6.
- **Release rehearsal.** Phase 5, outline 5.4.
- **Signed apt repository.** The D5 backup plan: reconsidered at Phase P entry only if deb proves unworkable on real 24.04/26.04.
- **Mobile companion (post-MVP).** Tauri 2's iOS and Android targets are the planned route: a thin remote client over M12 that reuses the web UI. Mobile UI is a webview, not SwiftUI or Kotlin views, and some desktop plugins lack mobile versions. The companion's surface is scoped when it is scheduled.

# Kairos developer guide

## Set up

[`scripts/dependencies.json`](../scripts/dependencies.json) is the one list of what Kairos needs on each system, with the reason for each entry. Check your computer against it, let the install script fetch the tools, then verify:

```sh
node scripts/doctor.mjs                                 # what is present, missing or the wrong version; changes nothing
scripts/install.sh --only dependencies                  # macOS and Linux; Windows: scripts\install.ps1 -Only dependencies
pnpm run verify                                         # also needs python3, for the terminal conformance tests
```

The script puts the pinned Node and pnpm in `~/.local/share/kairos-toolchain` and does not change your `PATH`. Any pnpm from version 10 on works too: it switches itself to the pinned version inside the repository.

To add or drop a system package, edit `dependencies.json`, then run the [install checks](#install-checks). `scripts/test/dependencies.test.mjs` fails when a pin there differs from `package.json` or `rust-toolchain.toml`, or when the [install guide](install.md) leaves out a requirement.

That one command takes a fresh clone to green. It installs from the frozen lockfile, then runs pin and toolchain checks, lint, build, typecheck, tests, the Rust candidate (`kairos-pty` only), and `system-info`.

**Desktop shell: Tauri 2 (the maintainer, 2026-11-23, KAI-073).** The desktop app is a Tauri 2 app; see [Desktop app (Tauri)](#desktop-app-tauri). The previous shell is gone (KAI-084; history in the master plan's M13 shell decision). Real-xterm checks run in WKWebView (`conformance/terminal/tauri`, KAI-082), and SC6 reattach timing runs on the Tauri app through KAI-062's UI-kill reconnect harness (`apps/desktop/test/live/m15-uikill-reconnect.mjs`; the four-pane rig was retired, the maintainer, 2026-12-03).

## Pinned toolchain

| Tool | Pin | Set in |
|---|---|---|
| pnpm | 11.28.9 | `package.json` `packageManager` |
| Node | 24.22.2, the staged `kairosd` runtime (D2) and the build and test runtime. The Tauri app embeds no Node | `package.json` `devEngines.runtime`; pnpm downloads it |
| Rust | 1.99.1 | `rust-toolchain.toml` |
| Runner images (parked) | `macos-15`, `windows-2025`, `ubuntu-24.04`, `ubuntu-26.04` | `.github/parked-workflows/ci.yml` |

**Why pnpm:** its content-addressed store is shared across worktrees, so parallel agents do not each hold a copy of `node_modules`. It also blocks dependency install scripts unless `pnpm-workspace.yaml` lists them, and it pins Node itself.

**Why not pnpm 12:** the Corepack bundled with Node 24 cannot launch it. Corepack expects `bin/pnpm.cjs`, and pnpm 12 ships `bin/pnpm.mjs`.

**Why oxlint:** `typescript-eslint` requires TypeScript below 6.1, and dependency-cruiser cannot parse TypeScript 7. It reports "no violations" after reading zero files.

## Run one lane locally

A lane is `pnpm run verify` on one OS, so your machine runs its own lane. `pnpm run ci:local` runs it from a clean clone. To run one step:

```sh
pnpm run check:pins      # exact pins (npm, and Cargo in both lockfiles), runner images, advisory lanes
pnpm run check:toolchain # running node, pnpm, and rustc match their pins
pnpm run lint            # oxlint, including the boundary rules
pnpm run test            # every workspace and preflight; zero tests fails
pnpm run rust            # build, test, and run the Rust candidate (-p kairos-pty)
pnpm run rust:fmt        # format every Rust crate (under a second; compiles nothing)
pnpm run rust:lint       # clippy on both shipped crates, warnings denied (it compiles: run it through `pnpm run heavy`)
```

Run one workspace's tests from its folder: `node --test "test/**/*.test.mjs"`. Tests import built output, so run `pnpm run build` first.

### Rust format and lints (KAI-290)

- **Style:** `rustfmt.toml`. The width is 160 because that is how this code was already written.
- **Lints:** the `[lints]` table in `services/kairos-pty/rust/Cargo.toml` and the identical one in `apps/desktop/src-tauri/Cargo.toml`: clippy's `pedantic` group, no `unwrap` or `expect` in shipped code, and a `SAFETY` comment on every `unsafe` block. Each allowed lint has its reason beside it. At one place, use `#[expect(lint, reason = "...")]`, which fails once it is no longer needed.
- **Where it runs:** `ci:fast` checks the format when a `.rs` file changed. `ci:quick` adds the lints. `.github/workflows/rust.yml` runs both and the tests on macOS, Linux and Windows, for pull requests and for pushes to main. A Mac never compiles the terminal host's Windows code, so read that lane after changing a `*_windows.rs` file or `win32.rs`.
- **Errors:** when you change a module whose functions return `Result<_, String>`, give it a small error enum with a `Display` text for each case. Write it by hand: the error crates (`thiserror` and the like) are not approved dependencies. Errors that cross a protocol keep their code, message and details. Do not convert modules you are not otherwise changing (the maintainer, 2026-12-21).
- **Coverage report:** `.github/workflows/rust-coverage.yml` runs weekly and by hand, on macOS. Its summary lists the terminal host's complex functions that tests miss, and what changed since `scripts/rust-coverage-baseline.json`. It is advisory: a worse score does not fail the run. To accept new scores, download the run's `rust-coverage` artifact and commit its `baseline.json` as that file. Plain `cargo test` coverage is misleading, because most of the host is tested by the Node suites.
- **A plain `cargo build` never fails on a lint.** Only these checks deny warnings.
- **Not linted:** code behind the `probe` and `update-drill` features, the iPhone shell (`src/mobile.rs`), and the desktop's Windows and Linux branches.

## Desktop app (Tauri)

The desktop app is the Rust crate `apps/desktop/src-tauri`, which loads the Vite and React renderer in `apps/desktop`. The crate has its own Cargo workspace and `Cargo.lock`, so the root `cargo` commands never build it. Its design is [M13](modules/m13-desktop-shell.md), the desktop shell module.

`tauri:dev`, `tauri:build`, and the launch smoke compile Rust, so run them as heavy jobs (see [Heavy jobs](#heavy-jobs)), for example `pnpm run heavy -- --label "tauri dev" -- pnpm --filter @kairos/desktop run tauri:dev`.

```sh
pnpm --filter @kairos/desktop run tauri:dev    # dev app on the Vite server; build:deps runs first
pnpm --filter @kairos/desktop run tauri:build  # release Kairos.app, ad hoc signed, at <target>/release/bundle/macos/
pnpm --filter @kairos/desktop run build:deps   # tsc -b over the workspace packages apps/desktop/tsconfig.json references
node apps/desktop/scripts/launch-smoke.mjs --build  # probe build, hidden launch, baseline and kairosd checks
pnpm --filter @kairos/desktop run package:mac  # distributable .app and DMG with the real payload
```

- **Workspace packages first.** The renderer imports `@kairos/domain`, `@kairos/ksp`, and `@kairos/terminal-state` from their built `dist/`. `tauri:dev` and `tauri:build` run `build:deps` first, so a fresh checkout works. A package added to the renderer needs only a reference in `apps/desktop/tsconfig.json`.
- **Packaging.** `package:mac` (`apps/desktop/scripts/package-mac.mjs`, KAI-081) builds the distributable app and DMG with the real `kairosd` runtime payload into `apps/desktop/release/<version>/`; run it as a heavy job. Drill and gate commands are in `conformance/packaging/RUNBOOK.md`.
- **Probe builds.** The Cargo feature `probe` is off by default. It adds the test-only `probe_report` command, which appends each report to the file named by `KAIROS_PROBE_OUT`. A default build has no probe command, permission, or capability. The launch smoke (`apps/desktop/scripts/launch-smoke.mjs`) builds with `--features probe,tauri/custom-protocol`, launches the app hidden, and asserts the probe's report. `ci:quick` runs it whenever `apps/desktop/src-tauri/` or `rust-toolchain.toml` changes; `--binary <path>` reuses a probe build.
- **Dev-app probe.** `test/live/vite.probe.config.mjs` relays driver commands to the dev webview and writes its reports to `KAIROS_PROBE_OUT` (JSONL). Run it from `apps/desktop` with `KAIROS_PROBE_OUT=<file> pnpm run tauri:dev --config '{"build":{"beforeDevCommand":"pnpm run build:deps && pnpm exec vite --config test/live/vite.probe.config.mjs"}}'`. The override replaces the whole `beforeDevCommand`, so keep `build:deps` in it.
- **Shared target directory.** `tauri:dev`, `tauri:build`, `ci:quick`, and the launch smoke share `~/Library/Caches/kairos/cargo-target-tauri`, unless you set `CARGO_TARGET_DIR`. The crate's `Cargo.lock` holds about 470 packages, and a private target per worktree would compile them again for every agent.
- **Touch before cargo.** In the shared target, `kairos-desktop`'s own artifacts have the same names in every worktree, and cargo judges them fresh by file time alone. A newer build from another worktree therefore passes as fresh, and your test or app runs that worktree's code (found by KAI-080, 2026-11-23). Before any `cargo` or `tauri` command on the crate, mark its sources newer, then confirm the test list or binary contains your change:

  ```sh
  find apps/desktop/src-tauri -path '*/target' -prune -o -path '*/gen' -prune -o -type f -exec touch {} +
  ```

  `ci:quick` does this itself. The launch smoke copies its binary out of the shared target before running it.
- **No CSP in `tauri dev`.** Tauri applies the content security policy only to assets it serves itself, and `tauri dev` loads the Vite server. Run every CSP check on a built app: `tauri:build`, or a probe build.
- **Recorded security settings.** The webview baseline is [M13 section 9.1](modules/m13-desktop-shell.md#91-webview-baseline). It records one exception and two settings, and tests in `apps/desktop/src-tauri/src/security.rs` assert all three. Change them only with an M13 update.
  - `style-src` allows `'unsafe-inline'`, with `dangerousDisableAssetCspModification` set to `["style-src"]`. xterm's DOM renderer writes style elements and attributes. A Tauri style nonce would make WebKit ignore `'unsafe-inline'`. `script-src` stays `'self'`.
  - `freezePrototype` is `true`. Unpatched `@xterm/xterm` 6.0.0 throws at load with `Object.prototype` frozen, so the pnpm patches in `patches/@xterm__*.patch` are what make the freeze work. An xterm upgrade must re-make or drop them and pass the six terminal jobs frozen.
  - The workbench window sets `backgroundThrottling` to `"disabled"`. WebKit's default policy suspended a hidden or covered workbench, and its terminals stopped answering. The cost is idle CPU, a performance target.

## Mobile parity

**Rule (the maintainer, 2026-11-27, KAI-097):** every change to a desktop viewer updates its mobile screen in the same commit. The phone companion (M12 PWA now, Tauri iOS and Android later) runs the same renderer, so a viewer changed on one side only is a bug.

- **Where:** `apps/desktop/src/renderer/mobile/`. `App.tsx` renders `MobileShell` when `layout.ts` `chooseLayout()` answers `mobile`: a narrow touch screen, or `?layout=mobile` in the URL.
- **Parity map:** `mobile/parity.ts` maps each viewer module (M15 to M20 and review) to its desktop files, its mobile screen, and its status. `live` screens read real data; `draft` screens render `mobile/demo-data.ts` through the shapes in `mobile/draft-sources.ts` because the desktop viewer is not built yet.
- **Guard:** `apps/desktop/test/mobile.test.mjs` fails when a `.tsx` file in `src/renderer/` has no parity row (or `SHARED_VIEW_FILES` entry), a row names a missing file, a draft row has desktop files, or a desktop view's header lacks its "Mobile counterpart" line.
- **When you build a desktop viewer:** add its files to the row, flip it to `live`, feed the mobile screen the real source instead of demo data, and run the mobile tests. Prefer one shared part over two copies, as the M15 row does by reusing `AgentPane`.
- **Phone prototype:** `pnpm --filter @kairos/desktop run build:mobile` builds `dist/mobile-web/` (demo bridge, read-only); `pnpm --filter @kairos/desktop run serve:mobile` serves it on this Mac's Tailscale IPv4 address, port 8765, for Safari's Add to Home Screen. The M12 gateway replaces both.
- **Native iOS app (Tauri):** `src-tauri/gen/apple/` is the generated Xcode project (`tauri ios init`), and `src-tauri/tauri.ios.conf.json` points it at the phone bundle. `src/mobile.rs` is the phone shell: one window, no daemon, KSP relay, or commands; everything desktop-only in `src/lib.rs` sits behind `cfg(desktop)`. Homebrew's Rust has no iOS standard library, so `scripts/with-ios-toolchain.sh` runs commands with a private rustup home and its own target directory (setup lines at the top of the script). Build for a connected iPhone as a heavy job: `pnpm run heavy -- --label "ios build" -- pnpm --filter @kairos/desktop run ios:build`, then install with `pnpm --filter @kairos/desktop run ios:install` (see "Install on this Mac and the iPhone" below). Signing uses `APPLE_DEVELOPMENT_TEAM`, which the wrapper reads from the Apple ID signed into Xcode when unset, so no team ID enters the repository. A free team's install expires after 7 days, and the first launch needs Settings > General > VPN & Device Management > trust the developer. After that iOS calls the app "no longer available". `scripts/ios-renew.mjs` (KAI-226) prevents it: a launchd agent (`node scripts/ios-renew.mjs --install-agent`, log in `~/Library/Application Support/Kairos/ios-renew/renew.log`) re-signs the last installed app with a fresh profile and reinstalls it, without a rebuild, and notifies when it cannot. Renew by hand with `pnpm --filter @kairos/desktop run ios:renew --force`. `ios:build` runs `ios-renew.mjs --profile-only` first, which registers the phone (fixing "Your team has no devices") and gives each build a full 7 days. One-time Mac setup, all checked on 2026-11-27: Xcode matching the phone's iOS major version (accept its license); Apple's WWDR G3 intermediate certificate in the login keychain, or the signing identity shows as invalid; and an iOS Simulator runtime (`xcodebuild -downloadPlatform iOS`, about 8 GB), because `tauri ios build` stops with "iOS platform not installed" without one, even for a phone build. Keep the phone unlocked for the first build, so Xcode can register it with the team; `tauri ios xcode-script` only runs under `tauri ios build`, so plain `xcodebuild` cannot replace it. The wrapper restores `project.pbxproj` and `Info.plist` after each build, because Tauri writes the team ID into them.
- **Tabs (KAI-186, the maintainer 2026-12-10):** Tasks, Agent, Review, Plans, Prototype. A tab may hold a live viewer and a draft one (Review: the live changes, then the draft M17 file browser); the draft banner then marks only the draft part. The Agent tab's session grid (`SessionGrid.tsx`, a two-finger pinch in) is the phone counterpart of Supervise. The Agent tab has no top bar, since its screens name their task themselves, and the Settings gear is on the Tasks tab only (KAI-158, the maintainer 2026-12-18).
- **Check on a phone-sized screen** before you commit a viewer change: open the built page with `?layout=mobile`, or the served prototype on the phone.

## Install on this Mac and the iPhone

Every push to main is followed by installing **both** apps, so the change is live on this Mac and on the phone (the maintainer, 2026-12-03). Install only from a clean canonical checkout at origin/main, or from a clone of that commit; never from a feature worktree. The phone app bundles its UI (`dist/mobile-web`) when it is built, so a pushed phone change is not on the phone until it is rebuilt and installed.

1. **Fast-forward canonical main.** In the canonical checkout: on `main`, clean, and `main` an ancestor of `origin/main` (otherwise another lane has unpushed commits: stop). Then `git fetch` and `git merge --ff-only origin/main`. Clone that commit into a scratch directory (`git clone --no-hardlinks <canonical> <dir>`, `git checkout --detach <sha>`) and run `pnpm install --frozen-lockfile` there.
2. **iPhone** (do it first: it is what people usually check). Keep the phone unlocked and paired (`xcrun devicectl list devices` shows it as `available (paired)`). From the clone:
   ```sh
   pnpm run heavy -- --label "ios build <sha>" -- pnpm --filter @kairos/desktop run ios:build
   pnpm --filter @kairos/desktop run ios:install
   ```
   `ios:install` (`apps/desktop/scripts/ios-install.mjs`) finds the paired iPhone, refuses an ipa older than HEAD's commit (the usual reason a phone "does not show the fix"), installs, and relaunches the app. Pass `--device <udid>` when several phones are paired.
3. **Desktop app** (`~/Applications/Kairos.app`). If nothing under `*.rs`, `Cargo.*`, `services` or `packages/ksp` changed since the installed runtime (`~/Library/Application Support/Kairos/runtime/cli-<sha>`), a frontend-only install is enough and leaves kairosd and running agents alone:
   ```sh
   pnpm run heavy -- --label "package-mac <sha>" -- node apps/desktop/scripts/package-mac.mjs \
     --host "$HOME/Library/Application Support/Kairos/runtime/cli-<installed sha>/kairos-pty/kairos-pty" --out <dir>
   osascript -e 'tell application id "io.github.haelyra.kairos" to quit'
   ditto <dir>/Kairos.app ~/Applications/Kairos.app && open ~/Applications/Kairos.app
   ```
   Otherwise run `node scripts/install-cli.mjs --commit <sha>` in the canonical checkout first, inside the same heavy job as the fast-forward, so canonical main cannot move while the job waits. Then package against the new runtime's `kairos-pty`.
4. **Check both.** Open the changed screen on the phone and in the app. The version comes from the Git tags (`node scripts/version.mjs`): never type one, because a hand-numbered `0.0.x` sorts below what is installed. The installed desktop version is `PlistBuddy -c 'Print CFBundleShortVersionString' ~/Applications/Kairos.app/Contents/Info.plist`.

### Install tiers and batched drains (KAI-195)

`scripts/install-tier.mjs` is the one place that decides how a change installs. The install steps, the drain scripts, kairosd's `install.status` and the `ci:quick` guard all ask it.

| Tier | Paths | Install |
|---|---|---|
| drain | `migrations/**`, `services/kairos-pty/**`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` | Waits for the next batched drain |
| coordinator | `services/`, `packages/`, `apps/cli/`, `apps/remote-web/`, `patches/`, root `package.json`, the lockfile, the install scripts | kairosd restarts; agents keep running |
| frontend | `apps/desktop/**` | Kairos.app (and the iPhone app) |
| none | tests, fixtures, checks, Markdown, anything else | Nothing |

- **Mark drain commits.** A commit whose files need a drain carries the trailer `Install-Tier: drain` (`git commit --trailer "Install-Tier: drain"`). `pnpm run ci:quick` fails a branch with a drain commit that lacks the trailer, or with a trailer below what its files need. A trailer may raise a commit's tier, never lower it.
- **See what is owed.** `node scripts/install-tier.mjs pending --repo <canonical checkout>` lists the commits since the last drain (the newest installed `cli-install-*.json` receipt) that need one. `classify <from> <to>` shows any range.
- **Drain.** Agents never drain on their own: a drain-tier change stays owed until the maintainer approves a drain. **Settings › General › Updates** always says whether one is needed. While one is, it lists the commits, and a **Drain needed** pill in the title bar opens it. **Drain now…** asks before it starts. The press is her approval (master plan section 5.1). kairosd's `install.drain` then runs `scripts/drain-launch.mjs`, which registers a one-shot launchd job (`local.kairos.drain`) that outlives kairosd:
  1. it waits for the heavy queue;
  2. it pauses every agent (`scripts/drain.mjs`, KAI-220);
  3. it runs `scripts/drain-install.mjs`: guards, a database backup, quit Kairos.app, suspend sessions, stop kairosd and kairos-pty, fast-forward the canonical checkout to `origin/main`, `pnpm install --frozen-lockfile` and `install-cli`, restoring the old services on failure. A successful drain deletes its database copies (KAI-317);
  4. it resumes the agents and writes a receipt (`drain-<cutoff>-<ms>.json` in Application Support) listing the drained commits and any that arrived after the press. A Kairos notice reports the result.

  The cutoff is `origin/main` once every agent is paused, so the drain takes everything merged until then. Rebuild and install Kairos.app afterwards as in step 3: launchd jobs cannot build the apps.
- **First drain from an older coordinator.** A running kairosd from before KAI-220 has neither `install.drain` nor the pause, so the notice stays hidden and step 2 cannot run. Once the maintainer approves, start the drain by hand from the canonical checkout: `node scripts/drain-launch.mjs --repo <canonical checkout> --notify-task <KEY>`. The job sees that the coordinator cannot pause and skips step 2. `drain-install`'s restart suspend closes the agents, and the new kairosd resumes them.
- **Dry run.** `node scripts/drain-launch.mjs --repo <canonical checkout> --dry-run` runs the job's guards without pausing or stopping anything. Its log and `report.md` are in `~/Library/Caches/kairos/drain-<stamp>/`.

## Release (KAI-290)

A release is a Git tag, and pushing one is the maintainer's decision. `git tag v0.1.0-rc.1 && git push origin v0.1.0-rc.1` starts `.github/workflows/release.yml`, which builds, checks and starts the deb and the AppImage, then prepares a draft pre-release with SHA-256 sums for a person to publish. Only `vX.Y.Z` and `vX.Y.Z-rc.N` count as versions. To build the packages without a release, run the workflow by hand (`gh workflow run release.yml --ref <branch>`); a pull request that changes packaging does the same.

## Add a package

Only add a package that master plan §6 names, or amend §6 first.

1. Copy `packages/remote` and rename it `@kairos/<name>` in `package.json` and `src/index.ts`.
2. Add it to the root `tsconfig.json` references.
3. Add dependencies at exact versions: `pnpm --filter @kairos/<name> add --save-exact <dep>@<version>`.
4. Keep at least one real test in `test/`.
5. Run `pnpm run verify`, and commit `pnpm-lock.yaml`.

A dependency with an install script fails `pnpm install` until you list it under `allowBuilds` in `pnpm-workspace.yaml`. Approve one only with a stated reason.

pnpm holds back versions published in the last day. When a new install meets that hold, pnpm can write a `minimumReleaseAgeExclude` list into `pnpm-workspace.yaml` by itself. Delete the list and pin an older version; `check:pins` rejects it.

## Dependency rules

Master plan §6 and M14 set these. `.oxlintrc.json` enforces the import-based rules, and `scripts/test/boundary-fixtures/` holds a negative control for each.

| Rule | Enforced by |
|---|---|
| Domain never imports a desktop shell (Tauri), Git, SQLite, or provider SDKs | `no-restricted-imports`, `no-require-imports` |
| The UI imports only `@kairos/ksp` and `@kairos/domain`, never service implementations | `no-restricted-imports` |
| Only `apps/desktop/src/renderer/bridge/**` imports `@tauri-apps/api` (M13 section 9.3) | `no-restricted-imports` |
| Only `WorkbenchHost` imports `dockview-react` | `no-restricted-imports` |
| Only `packages/terminal-state` imports `@xterm/headless` or `@xterm/addon-serialize` | `no-restricted-imports` |

Two type-level rules have no code to check yet. Each names the check that will enforce it, and the module adding that code owns adding the check.

| Rule | Check to add | When |
|---|---|---|
| Database rows are not API types | A `no-restricted-imports` override stopping `packages/ksp` from importing `@kairos/storage`, with row types kept in `packages/storage` | With the first KSP message backed by a stored row |
| Services never read each other's tables | `scripts/check-table-ownership.mjs`: map each table in `migrations/` to one owning package and fail on SQL naming another package's table | With the first migration |

Lint sees literal specifiers only. A computed `import(name)` is not detected.

## Local CI

Hosted GitHub CI is parked until a GitHub Pro or repository visibility decision. Three tiers run on Mac16,8:

| Tier | When | Runs | Typical time |
|---|---|---|---|
| `ci:fast` | every commit | pins, toolchain, lint, typecheck, build, 162 core test files plus changed ones | 17 to 20 s; hard cap 120 s |
| `ci:quick` | before a lane is handed off | the above for every changed workspace and its consumers, plus Rust when Rust inputs change | minutes; queues on the heavy lock |
| `ci:local` | once per merge batch | full `verify` from a fresh clone, release PTY host, every test | about 15 min |

```sh
pnpm run ci:fast                         # two-minute smoke gate; no heavy lock
pnpm run ci:fast --plan                  # list what it would run and why
pnpm run ci:quick                        # lint, typecheck, selected workspace tests
pnpm run ci:quick --base origin/main     # compare against the merge base with this ref
pnpm run ci:quick --base HEAD --plan     # explain current local changes without running
pnpm run ci:local [commit]                 # defaults to HEAD; waits up to 60 min to start
pnpm run ci:local [commit] --no-wait       # refuse instead of waiting
pnpm run ci:local [commit] --max-wait 15   # wait at most 15 minutes
pnpm run ci:local [commit] --rerun "load-bound timeout in untouched code"
```

`ci:fast` (KAI-101) is the per-commit gate. It runs in your checkout, not a snapshot. Pins, toolchain, lint, and typecheck run beside an incremental `tsc -b`. Before the build it deletes any `dist` output whose `src` file is gone, since `tsc -b` leaves those behind and a stale import would pass. When the build finishes, a pool of 4 workers (`KAIROS_FAST_WORKERS`) runs one `node --test` per file. The core files live in `scripts/ci-fast-tests.json`, grouped by why each group is there: the areas fix commits touched most since 2026-11-01, and the cheap contract tests of every workspace. Every core file is deterministic under load, with no PTY floods, daemon restart races, release host, vite bundle, or Rust. Changed test files run first, then the core set slowest first. Two triggers add a slow file only when its inputs change: `migrations/` or storage source adds the migrations test, and KSP schema or source adds the schema test. A changed test file is named and left to `ci:quick` when it is on the `defer` list (over 15 s, or load-bound), or when it reads `KAIROS_PTY_BIN` or `../dist-renderer/`, inputs this lane never provides. Each test keeps the repository's 120 s per-test timeout. Everything dies at 120 s (`KAIROS_FAST_CAP_SECONDS`), and an overrun fails as "over budget". After the first failure no new test file starts. It does not take the heavy lock: it keeps at most 4 test files busy for well under a minute, below the heavy-job threshold, and waiting behind a 15-minute run would defeat it. Measured 2026-11-30 on the 162-file core: 16.9 s at load 8 to 10, 20.3 s at load 24 to 31 with every core busy. It runs no Rust, so a Rust change still needs `ci:quick`. To re-time the list, run each test file alone through `pnpm run heavy` and update the seconds in the JSON.

`ci:quick` prints selected workspaces and the reasons for selection. It compares committed, staged, unstaged, and untracked files against `git merge-base HEAD origin/main`, or the supplied base ref. Selection includes changed workspaces and their transitive consumers. Changes under `scripts/` select scripts tests. Migrations select storage and its consumers, including context, kairosd, and conformance. The selector includes undeclared conformance imports from context and kairosd. Root manifest, lockfile, workspace configuration, or shared tsconfig changes select every workspace. Rust input changes also run the crate's `cargo test --locked -p kairos-pty`. Changes under `apps/desktop/src-tauri/` (or to `rust-toolchain.toml`) run `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml` and the desktop launch smoke, in the shared desktop target, after the touch step; the desktop crate has its own Cargo workspace and lockfile. The quick gate skips the release host build, and clears `KAIROS_PTY_BIN`.

Run `pnpm install --frozen-lockfile` before the quick gate. It reuses installed external dependencies in a disposable source snapshot, retargets workspace links into that snapshot, and builds selected test inputs there. Internal pnpm commands disable automatic dependency installation and do not write build outputs into your source checkout. pnpm 11 can auto-install before entering any root script when dependencies are missing or stale; use `pnpm --config.verify-deps-before-run=false run ci:quick` to prevent that outer behavior too. The gate enters through `pnpm run heavy`, taking the same machine lock, load guard, and background priority as full CI. Workspace tests run serially with a shared file-worker budget. The snapshot workload has a 60-minute total cap. `--no-wait` and `--max-wait <minutes>` control guard waiting; `--plan` only prints selection.

`ci:local` clones the commit fresh, never touching your working tree, and runs `pnpm run verify` from the frozen lockfile. There are no automatic retries, and any failure exits nonzero. The clone is always deleted, pass or fail. Completed runs append their full SHA, result, finish time, and log path to `<cache dir>/ci-local-history.jsonl`, shared across all worktrees. A SHA with any recorded result, pass or fail, refuses with exit 75 and names the earlier log. `--rerun "<reason>"` permits an explicit rerun and adds `rerunReason` to result labels and history. Missing history means no previous runs; corrupt rows warn and are skipped. Guard refusals record no run.

It also protects the machine. On 2026-11-06, parallel runs pushed the load near 190 and forced a restart.

- **One run at a time.** A run holds the lock directory `~/Library/Caches/kairos/ci-local.lock` (`KAIROS_CI_CACHE` moves it). A second run waits or, with `--no-wait`, refuses. Waiters take the lock in arrival order (first in, first out): each leaves a ticket in `ci-local.lock.queue`. A lock whose owner process died is taken over, and a dead waiter's ticket is removed.
- **Quiet start.** A run does not start while the 1-minute load is above 24 (`KAIROS_CI_MAX_LOAD`). It waits, or refuses with `--no-wait`. A refusal exits 1 and records no result.
- **Background priority.** On macOS the script re-runs itself under `taskpolicy -b`. Elsewhere it lowers its own priority. The result's `priority` label records which.
- **No shared Rust target directory for `kairos-pty`.** A `CARGO_TARGET_DIR` cache was tried and dropped (KAI-031): cargo fingerprints key on absolute source paths, and each run clones into a fresh temp directory, so the cache never hits. The desktop crate is different. Its builds share one target and need the touch step (see [Desktop app (Tauri)](#desktop-app-tauri)).
- **Per-step wall-clock cap.** Every step dies at its cap — 120 s for clone and checkout, 30 min for the release host build, 15 min for verify — and the run fails naming the step. On 2026-11-16 a hung test held the machine lock for 2h16m; the cap converts that into a 15-minute failure. `KAIROS_CI_MAX_STEP_SECONDS` overrides every cap, for drills and tests only.
- **Rust host provided.** ci:local builds the release `kairos-pty` (`cargo build --release --locked -p kairos-pty`, so a desktop crate never joins this build) from the commit under test and exports `KAIROS_PTY_BIN` for verify, so the host tests always run. The binary is cached in `~/Library/Caches/kairos/kairos-pty-release/<sha>/`, keyed by the last commit to touch the Rust inputs (`services/kairos-pty/rust`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`), and reused only while those inputs are unchanged.
- **Skips are named.** The log lists every skipped test with its workspace, file, name, and reason, and the result JSON carries the same list in its `skips` label. A run that skips the host tests is visible at a glance.
- **Bounded test fanout.** `KAIROS_TEST_CONCURRENCY` is one total file-worker budget, default 3. Full CI runs at most three test files at once across the pool; conformance runs alone with up to three files. A workspace with 32 or more test files (only `services/kairosd` on 2026-11-26) runs as one `node --test` per file, queued after the other workspaces, so every free worker takes its remaining files instead of idling, and its short files fill the end of the run. Every other workspace runs as one `node --test`, one file at a time. Per-workspace durations print beside test counts; a split workspace also prints its summed file time and its three slowest files. Existing test timeouts and hard workspace caps still apply: a split workspace's 10-minute cap counts its wall time from its first file's start, kills its running files, and fails the files not yet started.

- **Result:** `benchmarks/results/ci-local/<date>-<lane>-<sha>-<time>.json`, in the shared result format.
- **Log:** `.ci-local/<same name>.log`, which Git ignores.
- **Merge rule:** Every commit runs `ci:fast`. Lanes gate on `ci:quick`. The integrator merges every reviewed lane that is ready, then runs one `ci:local` on the integrated head and writes one "Record ci:local PASS" commit per batch. On FAIL, drop the owning lane from the batch and test the new head. Preserve integration ancestry when dropping a lane. The recorded load-bound timeout exception in `plan.md` still applies: every timeout must be outside the change and the same test must pass in another run of the same commit. Include every run's log; any rerun needs `--rerun "<reason>"`. Wrong results and hangs block integration.

Timings on a busy machine are operational durations, not benchmarks. Timing gates need the quiet-state check in `benchmarks/preflight/` and a night explicitly named by the maintainer.

### Heavy jobs

Run every other heavy job through `pnpm run heavy`. It takes the same lock as `ci:local`, waits for the same load limit, and runs at the same background priority. So agents sharing one Mac never stack their jobs on each other or on a CI run.

```sh
pnpm run heavy -- --label "pty flood x20" -- node --test conformance/test/pty-flood.test.mjs
```

- **Heavy means:** floods, stress and leak loops, repeat runs, soaks, packaging builds, notarization, Rust release builds, and anything that keeps more than two cores busy for over a minute.
- **Say why (KAI-246):** start the label with your task key and add `--why "<one sentence>"`. Kairos's Schedule (Mac, iPhone and `kairos schedule list`) shows every running and waiting job with its agent, task, reason and rough times. Times are the median of the job's earlier successful runs, else of similar jobs, read from `~/Library/Caches/kairos/heavy-history.jsonl`, which the queue scripts write when a job ends.
- **Exit codes:** the job's own code, or 75 when a guard refused to start it. `--no-wait` refuses at once instead of waiting; `--max-wait <minutes>` (default 120) bounds the wait.
- **Long jobs:** a 24-hour soak holds the lock for its whole run. Schedule it overnight and say so in your task log first.
- **Queue order:** waiters take the lock first in, first out. A job that gives up and re-queues goes to the back.
- **Never wrap CI in heavy.** Run `pnpm run ci:quick` and `pnpm run ci:local` plain. They take the heavy lock themselves, so inside `pnpm run heavy` the inner run waits for the lock the outer job holds, and the whole machine queue deadlocks.
- **Drains (KAI-220):** don't wait for agents to finish. `pnpm run heavy -- --label drain -- node scripts/drain.mjs -- <command>` pauses every agent once the job holds the lock, runs the command, and resumes them; build first, because the command must not enter heavy itself. A drain that stops the PTY host runs outside it, as a launchd job. Details: [usage-cli.md](usage-cli.md) `kairos session pause-all`.

| Hosted lane step (`ci.yml`) | Local step |
|---|---|
| `actions/checkout` | Fresh `git clone` and detached checkout of the commit |
| `pnpm/action-setup` | `packageManager` pin; `check:toolchain` proves the version |
| `rust-toolchain.toml` through rustup | `check:toolchain`, because Homebrew's cargo ignores that file |
| `actions/cache` | pnpm's shared store. Compiled addons are never cached. |
| `pnpm run verify` | The same `pnpm run verify`, with `CI=true` |
| Record system info | Written into the result JSON; `verify` also runs `system-info` |
| `upload-artifact` | Result JSON and log, kept locally |
| Lane matrix | **Dropped:** only macOS arm64 runs. Windows and Linux wait for Phase P. |

`verify` adds two checks the hosted lane did not have: `check:toolchain`, and `benchmarks/preflight`'s Python tests, which `pnpm run test` runs. A test file outside the runners' folders fails `scripts/test/test-coverage.test.mjs`.

Rules for any future lane stay the same. Every lane blocks, and `check:pins` rejects `continue-on-error` and retries. Never put a timing gate on a hosted runner. `windows-2025` is a Windows Server proxy, so it never counts as a Windows 11 result.

### Install checks

`scripts/install-check/run.mjs` runs `scripts/install.sh` the way a user does, one step per Podman container, and prints a table at the end. A step that did not run says `NOT RUN`; only a step that ran and succeeded says `passed`.

```sh
node scripts/install-check/run.mjs                      # every step on a bare Ubuntu 24.04
node scripts/install-check/run.mjs --resume             # continue a failed run; same commit keeps its passes
node scripts/install-check/run.mjs --from services      # from one step on, with the current commit
node scripts/install-check/run.mjs --distro debian-12   # or debian-13, ubuntu-26.04, fedora-45
node scripts/install-check/run.mjs clean                # delete its containers, volume and images
pwsh scripts/install-check/windows.ps1                  # parse install.ps1 and test its logic, on any system
```

- **Space:** a full run uses several GiB inside the Podman machine. Each container is stopped when this computer has under 300 MiB free (`--floor-mib`). A run that passes deletes everything it made.
- **Heavy jobs:** the steps that compile Rust take the [heavy lock](#heavy-jobs) themselves, so do not start the command through `pnpm run heavy`.
- **What it does not show:** other processors than this computer's, a real desktop session, a reboot, or Windows. `windows.ps1` uses stand-ins for winget, MSVC and the services.

`.github/parked-workflows/install.yml` runs the same scripts on hosted macOS, Windows and Ubuntu. It is parked, and one command in its first lines enables it. Turning on hosted CI is the maintainer's decision.

### Restore hosted CI

Two small workflows already run on GitHub:

- `.github/workflows/pull-request.yml` runs `pnpm run ci:fast` on every pull request to `main`, on Linux and macOS. Its time limit is 15 minutes instead of two, because hosted runners are slower. It runs no Rust, no desktop app build and no full suites. It reports a result but does not block a merge.
- `.github/workflows/contributor-terms.yml` checks each outside pull request for DCO sign-offs and CLA acceptance ([CONTRIBUTING.md](../CONTRIBUTING.md)). It builds and tests nothing.

The full workflow is parked at `.github/parked-workflows/ci.yml`, where GitHub does not run it. Tag `saved/hosted-ci-kai-004` also holds a copy. The return waits on the decision in the [master plan](technical-design-master-plan.md#8-decision-register-traceability) section 8 "Hosted CI timing" row.

1. Confirm the GitHub Pro or visibility decision.
2. Run `mkdir -p .github/workflows && git mv .github/parked-workflows/ci.yml .github/workflows/ci.yml`.
3. Check the `on:` branch list. It names `focus-queue/kai-004-*`, so replace that with the branches you want. A branch pushed with no pull request gets no CI.
4. Re-check every pinned action SHA and runner image, because they date from 2026-11-06.
5. Hosted Windows and Linux have never run. Expect first-run failures; `benchmarks/preflight` is macOS-only and `python3` may be absent on Windows.

## Native addons

- **`node-pty`:** macOS, Windows and Linux (arm64 and x64, glibc) all use prebuilds, so no Python, `make` or C++ compiler is needed. On any other system it compiles from source and needs all three. Version 1.1.0 publishes the macOS `spawn-helper` without its exec bit, so `scripts/fix-node-pty-helper.mjs` restores it after install. Packaging must preserve that mode.
- **`better-sqlite3`:** it uses Node-API and ships prebuilds, so one binary serves standalone Node with no rebuild.
- **Smoke tests:** they run in `pnpm run test` on standalone Node and assert the runtime. The Tauri app runs no addon in its own process (KAI-073); addons load only in the daemon's standalone Node.

## Results

`benchmarks/README.md` covers the result format, schema versioning, and where raw results live.

# Provider Integration Checklist and Playbook: How to Add a New Agent Provider to Kairos

Created for KAI-148 (GitHub Copilot), 2026-12-04. Reuse this checklist for every new provider. This is the reusable process and corrections register; provider acceptance is tracked separately. First case study: [GitHub Copilot Native Integration Plan and Evidence](evidence/copilot-native-integration-plan.md). Second: [Google Gemini CLI Native Integration Plan and Evidence](evidence/gemini-native-integration-plan.md) (KAI-218).

**Start with the [step-by-step checklist](#step-by-step-checklist).** The later sections hold the details behind each step.

## Step-by-step checklist

Copy this list into the new provider's plan document and tick each box there, with its evidence. Every box needs a result: done, "already generic" with proof, or "not supported" with the reason. Steps 1 and 2 come first because the rest uses their findings; steps 3 to 7 can run in parallel.

### 1. Prepare

- [ ] Create the provider's plan and evidence document (`docs/evidence/<provider>-native-integration-plan.md`) and record the request and success criteria.
- [ ] Record the CLI version, OS, install path, and how the CLI updates itself.
- [ ] Ask which account or plan the owner has. Decide what can be tested live and what needs a local stub with a scratch `HOME`.
- [ ] Read the CLI's help and vendor docs. Mark each capability as tested, documented only, or unknown.

### 2. Launch adapter

- [ ] Add the adapter and a reviewed manifest entry with a closed version range. An unreviewed version must be refused with a clear message.
- [ ] Find the installed binary under the coordinator's own `PATH`, not only the user's shell.
- [ ] Launch in a fresh managed worktree without stopping at a folder-trust or first-run question.
- [ ] Send the first prompt exactly once, including one that starts with a dash.
- [ ] Resume the exact conversation without replaying the first prompt.
- [ ] Map every permission mode, and reject flags that Kairos owns or has not reviewed.

### 3. Instructions and project data

Details: [Instruction delivery check](#instruction-delivery-check).

- [ ] Kairos rules and the task and agent IDs reach the model.
- [ ] User, project and task facts reach the model.
- [ ] The engineering or orchestrator contract, matching the agent's role, reaches the model.
- [ ] The user's global instructions reach the model from the provider's own global file.
- [ ] The repository's own instruction files still load beside the Kairos context.
- [ ] Context longer than the provider's size limit arrives whole, to its last line.
- [ ] A resumed agent gets the current context, and no outdated copy stays beside it.
- [ ] The live comparison against an existing provider passes, and real agents are seen following the rules.

### 4. Status, messages and lifecycle

- [ ] Working, waiting for approval, asking a question, and idle each show correctly.
- [ ] The idle state at startup is not read as a finished turn. Test `--exit-when-done` several times: the reply must arrive before the session closes.
- [ ] Typed and scheduled messages arrive exactly once.
- [ ] Approval prompts are read in full, or marked as cut off, and can be answered from Kairos.
- [ ] Pause, resume, terminate, crash and restart recovery work. Pausing never accepts an open approval.

### 5. App and command line

- [ ] New Task, New Agent, relaunch and schedules offer the provider, with its real model and effort lists.
- [ ] Name, icon and labels are right everywhere; no raw provider ID shows.
- [ ] Settings covers sign-in state, permissions, provider order and the built-in prompt list.
- [ ] CLI commands, help and `docs/usage-cli.md` include the provider.
- [ ] Every protocol schema that lists providers includes it.

### 6. Kairos's own agents and usage

- [ ] QChat Orchestrator, app assistant, watcher and automatic backup switching work with the provider.
- [ ] Internal model agents (placement, extraction, activity, contracts) either support it or safely skip it.
- [ ] Usage, limits and reports are attributed to it, and unknown values stay unknown.

### 7. Terminal and phone

- [ ] Every row of [Terminal, phone and message checks](#terminal-phone-and-message-checks) has a result at phone width.

### 8. Verify and deliver

- [ ] Every row of the [coverage matrix](#coverage-matrix) has evidence.
- [ ] Focused tests and `pnpm run ci:quick` pass, and another reviewer has checked the evidence.
- [ ] Live verification passes on the real CLI. See [Live verification and delivery](#live-verification-and-delivery).
- [ ] The change is merged and installed, and a live agent from the installed app passes step 3 again.
- [ ] New lessons are in the [corrections register](#corrections-and-lessons-register), and this document is mirrored and republished. See [Durable publication](#durable-publication).

**After a provider CLI upgrade:** repeat steps 2, 3, 4 and 7 before widening the version range.

## Instruction delivery check

An agent gets its instructions from separate sources, and each can fail alone. In December 2026 Antigravity received everything Kairos sends but not the user's global instructions, because nobody had created its global file.

| Source | Who delivers it | What to check |
|---|---|---|
| Kairos context: rules, IDs, facts and contract | Kairos, on every launch | The text sent to the provider matches `kairos-context.md` in the agent's runtime folder |
| The user's global instructions | The provider CLI, from its own global file. Kairos does not create or sync these | The file exists and matches the user's other copies |
| The repository's instruction files | The provider CLI | They still load, and Kairos did not change them |

Known global files:

| Provider | Global file |
|---|---|
| Claude Code | `~/.claude/CLAUDE.md` |
| Codex | `~/.codex/AGENTS.md` |
| Copilot | `~/.copilot/copilot-instructions.md` |
| Kimi | `~/.kimi-code/AGENTS.md` |
| Antigravity | `~/.gemini/GEMINI.md` (loading checked on 1.6.0) |
| Gemini CLI | `~/.gemini/GEMINI.md`, shared with Antigravity (not checked live) |
| OpenRouter (Ori) | `~/.ori/AGENTS.md` (checked against stub on 0.20.3; `~/.ori/CLAUDE.md` only when absent; cut near 64 KiB) |
| OpenCode | `$XDG_CONFIG_HOME/opencode/AGENTS.md` (default `~/.config/opencode/AGENTS.md`, checked live on 2.6.6; `~/.opencode/AGENTS.md` ignored; falls back to `~/.claude/CLAUDE.md`) |
| Grok Build | `~/.grok/AGENTS.md` (also loads `~/.claude/CLAUDE.md` and `~/.cursor/AGENTS.md` by default; do not duplicate identical copy unless `GROK_CLAUDE_AGENTS_ENABLED=0`) |
| Cursor Agent CLI | None qualified on 2026.12.15 (`~/.cursor/AGENTS.md` and `~/.cursor/rules/global.mdc` both absent in TLS/protobuf capture; repo `AGENTS.md`, `CLAUDE.md`, and `.cursor/rules/*.mdc` load) |

For a new provider, find the file it really loads: put a different marker in each candidate path under a scratch `HOME`, then see which markers reach the request. Create the user's real file only with their approval, and never overwrite an existing one.

**Live test.** Launch the new provider and one that already works on the same task, each in an empty scratch folder. Use `--exit-when-idle 1`, and give both this prompt:

> Do not use any tools and do not open any file. Answer only from the instructions already in your context: 1) your Kairos task key and agent ID; 2) the facts under "User"; 3) how many facts are under "Project", and the first one word for word; 4) the facts under "Task"; 5) the headings of the engineering contract; 6) the title and first line of your global instructions, or "none".

It passes when both answers match each other and the launch context (the agent ID differs), no tool was used, and answer 6 is not "none". A reply proves delivery, not obedience: also check in a few real agents that they opened the task's `plan.md` and started no in-process sub-agents.

## Authority and terminology

Read the [master plan](technical-design-master-plan.md), [decision register](../plan.md), [development plan](development-plan-outline.md), [requirements](../prd.md), task plan, applicable AGENTS.md instructions, and the project's signed `agent-contract.md` and `orchestration.md` in its Kairos project folder. The master plan wins design conflicts. Raise attention for a departure; update the master plan with the approved decision in the same implementation change.

Read the assignment's development phase. Planning produces artifacts, not implementation. Keep the full integration goal open when only a planning pass is permitted. A provider picker entry or generic terminal launch is not full native integration.

When the owner explicitly moves the task into implementation, update that task's linked step through `kairos development <project> link <task> build`. Do not change the project-wide phase merely to unblock one task. Verify the task link and start implementation in a fresh managed capsule so its instructions reflect the new phase. A stale Planning capsule is a workflow mismatch to resolve, not a reason to keep rescheduling read-only checks after implementation is authorized.

Terminology used below:

- M8: task/agent identity, provider adapters, capabilities and lifecycle.
- M6: scoped user/project/task context, capture and Markdown files.
- M4 / KSP: Kairos Session Protocol, its schemas, codecs, receipts and clients.
- M9: managed Git workspaces and ownership.
- M10/M11: analytics and reports; M7/M20: library resources and attention.
- M13/M15/M16: native shell, agent panes and tracker.
- P1: the journaled launch pipeline, from intent through workspace/context preparation to runtime registration.

Clarify material scope ambiguity: local CLI, cloud coding service, or both. A CLI using cloud models is not necessarily a cloud coding agent. Inventory Claude Code and Codex independently as references. Do not infer a cloud-job design from ambiguous speech such as “cloud codecs.”

## Repeatable process

1. Preserve the request and success criteria in the task folder. Record questions, answers and provisional assumptions. Establish an evidence record per criterion: command, sanitized output, fixture/live distinction, commit, reviewer and limitation.
2. Pin repository commit, OS, executable and CLI version. Inspect help and primary vendor sources. Separate advertised support from observed behavior. Never inspect or copy credentials to prove installation.
3. Audit every row below. Each needs an owner, changed files or an evidenced “already generic,” automated checks, live checks where applicable and a commit. Repeat the inventory after implementation for provider unions, maps, enums, branches and visible strings.
4. Keep adapters pure and preserve P1, M9 ownership and token separation. Declare unverified capabilities unknown with a concrete experiment to settle them.
5. Qualify context injection, hook ownership, authentication and permissions in isolation before wiring dependent features. Do not write global settings or agent-editable repository hooks merely to get a test passing. Escalate an actual authority-boundary change through attention.
6. Parallelize independent work with clear file ownership. UI/schema/runtime lanes consume an agreed options contract; live integration consumes their integrated code; installation consumes the reviewed remote integration commit. Add no other ordering gates without naming the required input.
7. Run focused regressions and the actual affected workflow sanity check. Preserve raw failures. Run `pnpm run ci:quick` directly; never nest it inside heavy. Full CI is nightly. Rust/Tauri and heavy jobs use `pnpm run heavy`, one at a time, capped at 60 minutes, expected end logged first. Never change timeouts or thresholds.
8. Have another reviewer verify the evidence before closure. A fixture pass is not live verification. Follow integration rules below.
9. Publish the guide, provider-specific audit, evidence and links into project resources. Append user corrections immediately and republish; do not wait until task closure.

## Coverage matrix

Paths are audit entry points, not an exhaustive frozen file list. Re-discover current paths. Every row needs positive and failure-path evidence.

| Surface | Source entry points | Required evidence |
|---|---|---|
| Adapter and manifest | `packages/providers/src/{adapter,manifest,permissions,index}.ts`, existing provider adapters, `packages/providers/manifest/` | Version/OS gating, launch/resume, forbidden flags, unknown-version notice, truthful capabilities |
| Discovery and registration | `services/kairosd/src/launch/{resolve-binary,runtime,pipeline,provision,module}.ts`, provider bindings | Installed binary discovery, absolute override, missing binary, alias exclusion, prepared runtime facts |
| Workspace and capsule | daemon `launch/{project-workspace,pipeline,context}.ts`, `placement/`, `packages/git/` | Correct task/project/agent/runtime identity and worktree; durable replay does not duplicate spawn |
| Context and signed contracts | daemon `development/tools/{launch,service,contracts}.ts`, domain development contract/brief code, context selection | Engineering/orchestrator contracts, phase, scoped facts, task-folder/CLI brief; unsigned or revoked contracts excluded |
| Instruction files and customizations | `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, provider instruction directories, skills, custom agents and MCP sources | Every row of the [Instruction delivery check](#instruction-delivery-check), including the user's global file. Actual discovery/precedence, user files preserved, generated Kairos context outside writable worktrees where required; no unintended hook/plugin activation |
| Protocol and codecs | `packages/ksp/schema/ksp/v1/`, generation scripts, fixtures, browser/native consumers | Round-trip settings/session/schedule messages; regenerate types; change only real constraints, not every provider-name comment |
| CLI and documentation | `apps/cli/src/{cli,bodies,schedule}.ts`, `docs/usage-cli.md` | Task/placement launches, first prompt, role, resume, terminate, errors and help; first prompt never replays |
| Desktop launch and identity | renderer `launch-options.ts`, queue sheets, `AgentPane.tsx`, labels/icons, domain `agent-fields.ts` | New Task/New Agent, advanced options, relaunch, model/effort choices and remembered selection; the CLI's own model list as a source in kairosd's `model-catalog.ts` (KAI-242) |
| Native accounts | `apps/desktop/src-tauri/src/accounts.rs`, renderer walkthrough accounts and bridge | Missing/installed/signed-out/error states, provider-owned login, closed allowlist; no secret persistence in Kairos. Without a status command, check each credential source the CLI itself documents, for presence only, and print a fixed marker; never read CLI or profile output as auth. Skip credentials the CLI itself ignores (Copilot ignores classic `ghp_` tokens) and detect a login whichever store holds its token |
| Built-in prompt catalog | domain `builtin-prompts.ts`, `builtin-agent-instructions.ts`; Settings › Harness Configs | Every prompt or instruction file the provider receives is listed from the same constants the daemon sends; an entry stays unavailable only when no such workflow runs |
| Folder trust | Adapter launch spec, daemon binding (`launch/{codex,kimi,copilot,gemini,antigravity}.ts`) | A fresh managed worktree must not stop at a provider's trust question before the first prompt. Trust it for the run without writing the user's provider settings when the CLI has a per-run switch (Codex `projects.<cwd>.trust_level`, Kimi `KIMI_CODE_TRUST_WORKSPACE`, Gemini `GEMINI_CLI_TRUST_WORKSPACE` plus a Kairos-owned `GEMINI_CLI_TRUSTED_FOLDERS_PATH` file for the included context folder); when the only switch also widens tool approval (Copilot `COPILOT_ALLOW_ALL`), use it only in the matching permission mode and give the other modes a notice |
| Permissions | providers `permissions.ts`, daemon `core-agents/settings.ts`, renderer settings/API, KSP settings schema | Verified ask/auto/bypass semantics, settings/launch override, persisted defaults and resumed elevated sessions |
| Lifecycle and identity | Adapter normalization, providers hook clients, daemon launch tokens, observation consumers | Runtime-token and epoch checks, exact conversation binding, source/expiry, parent/subagent isolation, malformed events and hook loss |
| Prompt capture and activity | daemon `context/capture-feed.ts`, `core-agents/{prompt-log,activity}.ts`, context capture | Initial and typed prompts exactly once; capture overrides; no prompt contents in analytics or general observations |
| Scheduler | domain `schedule/rules.ts`, daemon `schedule/{service,deliver}.ts`, CLI and desktop scheduling | Launch/first prompt, exact-session resume, readiness/approval, deadlines, writer lease, no retry after ambiguous write; app-closed operation |
| Internal Kairos model agents | daemon `core-agents/{settings,model-call,fallback}.ts`, development host/contracts/steward, renderer harness core-agent/model settings and API | Placement, extraction, activity, contract generation and steward; tool-free structured output, parsing/refusal/auth failure, usage; preserve defaults. Non-core providers in `models.provider_order` must be safely ignored by tool-free core agents |
| QChat Orchestrator, Watcher and provider fallback | domain `qchat.ts` (`QCHAT_PROVIDERS`, defaults, `qchatLiveLines`), daemon `qchat/{command,service,store,copilot-gateway}.ts`, `launch/resolve-binary.ts` (`providerProgram`), `core-agents/{settings,fallback}.ts`, KSP `qchat.schema.json` & `context.schema.json`, CLI `apps/cli/src/cli.ts` (`QCHAT_PROVIDERS`), desktop `harness-qchat.tsx`, `harness-provider-order.tsx`, `QChatPanel.tsx`, `qchat/model.ts` | Required for every new provider (including future Grok, OpenRouter, etc.): qualify non-interactive prompt mode live (`stream-json`/JSON events, final reply, usage, live tool/command lines, leading-dash prompt, workspace trust, prompt-mode permission flags, binary alias resolution via `providerProgram`, restart recovery in `store.ts`); add provider to `QCHAT_PROVIDERS`, Settings › Harness Configs › QChat Orchestrator, QChat App assistant, QChat panel menus, Provider order (`models.provider_order`), and CLI handoff allowlist; verify automatic backup-chain switching through `models.provider_order` with shared `ProviderCooldowns` on limit, exit-0 quota refusal, error, or missing binary, updating live `turn_provider` and honoring Stop/Clear |
| Analytics and reports | analytics provider/accounting/aggregate/session/transcript code, daemon usage and report readers, renderer analytics | Provider/model/session attribution, reported versus estimated counts, cache semantics, deduplication and late corrections; unknown stays unknown |
| Terminal and remote/mobile | terminal conformance corpus, desktop agent/mobile code, `apps/remote-web/`, `packages/remote/` | Resize/restore/attach/reconnect, shared provider rendering and controls; every row of [Terminal, phone and message checks](#terminal-phone-and-message-checks) |
| Attention and cleanup | Lifecycle/attention consumers, termination and workspace cleanup | Questions versus approvals versus turn end, auth errors, crashes and recovery; exit is not completion; provider background tools release workspaces |
| Documentation and discovery | Master/module docs when behavior changes, CLI guide, this playbook, provider evidence, project mirrors/library | Fresh agent can repeat the process; evidence links to reviewed commit and installed build |

Useful discovery commands:

```sh
rg -n 'claude|codex|kimi|copilot|gemini|antigravity|CoreProvider|QCHAT_PROVIDERS|LaunchProfile|PERMISSION_PROVIDERS|SCHEDULED_LAUNCH_PROVIDERS' packages services apps docs
rg -n '"codex"' packages/ksp/schema  # every provider enum, one value per line included
rg --files --hidden -g AGENTS.md -g '!node_modules' -g '!.git' -g '!.worktrees'
```

Also inspect case variants and dynamic registries. Discover filenames before using globs. A codec may be provider-neutral; document that finding instead of adding unnecessary protocol branches.

## Terminal, phone and message checks

Added for KAI-158 (2026-12-17), after Copilot showed on the iPhone as one small screen that would not scroll. Each row is a way a provider's terminal UI broke the phone or message delivery. Check every row for each new provider, including CLIs that reach many models through one service (an OpenRouter-style CLI), and again after a CLI upgrade. Record the result per row in the provider's evidence: the CLI version, the pane size, and what you saw.

Test on the real phone screen, not only on the Mac: the phone pane is about 40 to 60 columns wide, so the narrow-width layouts below only appear there. A quick way that needs no phone: render the mobile agent screen (`apps/desktop/src/renderer/mobile/AgentScreen.tsx`) in headless Chrome at iPhone size, with a stand-in bridge whose terminal is the live CLI in node-pty, and take screenshots. Use made-up prompts; never paste real transcripts into fixtures or evidence.

| Check | What went wrong (provider, version) | How to verify |
|---|---|---|
| Which screen buffer the CLI draws on | Copilot 1.0.121, Codex 0.177.4 and Kimi 2.10.1 draw their whole UI on the alternate screen (`ESC[?1049h`), which keeps no scrollback. On the phone they showed one screen height and nothing above it. Claude and Antigravity 1.5.30 and 1.6.0 use the normal buffer and scroll as usual | Record `?1049h`, mouse modes (`?1000`/`?1002`/`?1003`, `?1006` SGR) and synchronized output (`?2026`) from a raw capture. An alternate-screen CLI needs the phone's **Show earlier output** path (`terminal-alt-history.ts`) |
| Earlier output on an alternate-screen CLI | The phone loads earlier output by sending wheel-up reports and joining the frames the CLI redraws, then scrolls back down. It needs SGR mouse reporting and a wheel that scrolls the transcript | Tap **Show earlier output** until the first message shows; the text must appear once, in order, and the agent's screen must come back as it was. Repeat while the agent is writing |
| Rows that stay put while scrolled | Codex and Kimi pin the current prompt on the first row while scrolled. Copilot keeps a 2-row tab bar and lays "Jump to latest ↓" over the last transcript row. Copilot and Kimi draw a scrollbar glyph in the last column, which the phone read as box art, so no line wrapped | List every fixed row, column and overlay. The joined history must not repeat them or let them overwrite text; add a test in `apps/desktop/test/terminal-alt-history.test.mjs` with a simulated screen, not real text |
| Whole frames | Copilot, Codex, Kimi and Antigravity wrap each redraw in `ESC[?2026h` … `ESC[?2026l`. Reading the screen mid-frame mixes two frames | Capture only at the end of a synchronized update; check a CLI that does not use `?2026` separately |
| Wrapping on a narrow pane | The phone joins rows the CLI wrapped itself. Copilot sets a prompt's time at the right edge of its first row ("…   16:46"); the empty prompt's dim hint (Codex's "Ask Codex to do anything", Antigravity's mode hint) showed on the phone as a draft typed on the Mac; nested list markers such as "• 1. " | Read the 40 to 60 column screenshots: no time inside a sentence, no hint shown as a draft, list items keep their indent, and the prompt row is not joined into the answer. Add a `terminal-reflow.test.mjs` case for each new layout |
| Short screens | With a few lines of output the text sat at the top of the phone and the prompt in mid-screen | The prompt and footer stay at the bottom like on the Mac |
| Ready for input at the phone's width | At narrow widths Copilot's footer is one row that begins `Interactive` (or `← open sidebar · Interactive`). kairosd's readiness check only knew the wide footer, so scheduled messages waited | Check the readiness rule in `services/kairosd/src/schedule/deliver.ts` at the narrowest and widest widths, with a test in `schedule-delivery.test.mjs` |
| Sending a message | Text typed and Enter 120 ms later stayed in Kimi's box (twice). Text and Enter in one write read as a paste in Gemini | Send what kairosd sends: bracketed paste, 400 ms, then Enter (`agent-message.ts` on the phone, `deliver.ts` for schedules). Check that the message is sent, not left in the box, at least three times |
| Completion pop-ups | A message ending in `@word` was not sent by Codex or Antigravity: Enter picked a file from the `@` pop-up. A trailing space fixed it | Send messages ending in `@word`, `/word`, `#word` and `!word`; each must be sent as typed. Add any new trigger to `bracketedPaste` |
| Slash and shell commands | The phone types a one-line `/` or `!` command as keys instead of pasting it, so the CLI's command handling sees it. Tested with Copilot, Kimi, Antigravity (`/help`) and Codex 0.177.4, which has no `/help` and answers `/status` | Send `/help` and a `!` command from the phone in a fresh session with an empty prompt |
| Open dialogs | Enter from a phone message picks a dialog's default answer. Claude's folder-trust dialog defaults to "No, exit" and quits | While a permission dialog is open the phone accepts only an option's number (`parseApprovalDialog`). Trust and sign-in dialogs are not recognised yet: record each provider's dialogs and their defaults |
| Terminal query replies | Since a 2026-12-17 restart, three live Copilot prompts held a stray `[?2`; a lone `ESC[?2` written to Copilot reproduces it. The sender is not known yet | Write each query the CLI sends at start (device attributes, `DECRQM`, OSC colour queries) into a capture and check that the replies arrive whole. A prompt that is not empty also blocks message delivery |
| Keyboard ownership | Loading earlier output and sending both take the keyboard from the Mac (writer lease, only on a person's act) | Check the Mac can take it back, and that nothing on the phone takes it without a tap |
| Display names | The phone showed raw IDs ("copilot") | Every visible label uses the display name (`cliLabel`) |
| Quota and account errors | Copilot answers "You have exceeded your monthly quota" as a transcript line and goes back to an empty prompt | Check what Kairos shows for the provider's quota, sign-in and plan errors; the attention row above covers whether one is raised |

Live runs use the owner's real CLI accounts. Before each key, read the screen: Enter in a first-run, trust or sign-in dialog changes the user's own CLI settings (see the 2026-12-17 register row). Run first-run checks with a scratch `HOME`.

## Live verification and delivery

Walk through selection/sign-in, task creation, managed launch, harmless context/contract marker checks, a second typed prompt, working/question/approval/turn-end states, termination and exact conversation resume without initial-prompt replay. Exercise scheduled launch and deadline-bounded resume. Inspect prompt capture, resource access, usage/report labels and remote rendering. Concurrent agents must remain isolated. Cover missing binary, auth failure, unsupported version, stale hook, malformed transcript, restart and cleanup. If offered to internal model agents, exercise every structured consumer; an ordinary chat answer does not verify extraction.

Before Cargo/Tauri commands under `apps/desktop/src-tauri`, touch the files as required by project instructions. Copy built binaries out of the shared target before running them. Never install the shared app from a feature worktree.

Commit reviewed work in the owning managed checkout. Fetch remote and require a clean canonical integration checkout. Under the documentation rule, commit pending canonical documentation first; never silently stash/reset or absorb unrelated work. Fast-forward if ancestry permits; otherwise review the new remote changes and create an explicit reviewed merge. Push without bypassing guards and verify the remote integration ref equals the local commit. Only that clean canonical checkout can build/install the shared app. Documentation-only changes need no app install. Refresh project mirrors from integrated sources.

### Drain and install handoff

A native provider change needs the desktop and coordinator/runtime installed together. A documentation-only publication does not. An owner request to install now authorizes the necessary drain; do not substitute another readiness reminder for installation.

Since KAI-195, a drain normally runs as a batch: mark drain-tier commits `Install-Tier: drain`, and the maintainer's **Drain now** press in Settings › Updates starts `scripts/drain-launch.mjs`, which performs steps 3 to 6 for everything owed (developer guide, "Install tiers and batched drains"). The steps below remain the checklist for a drain run by hand.

1. Before stopping anything, build the clean, reviewed remote integration commit, verify the bundle signature and payload manifest, and stage the matching CLI/host runtime. Recheck the canonical commit, competing install jobs, service state, permission defaults and automatic resume setting.
2. Save a database backup, original service definitions and resumable session identities outside published evidence. Preserve provider conversation IDs and runtime epochs; no credential copies.
3. Register a one-shot managed schedule that hands execution to a process independent of the terminal host, such as a launchd job. Pin reviewed script hashes and source commit, refuse duplicate execution, and record outcomes durably. A schedule receipt alone is not proof that the installation ran.
4. Quit and verify exit of the old desktop. Pause agents with `kairos session pause-all` (`session.suspend_for_restart` with reason `pause`, KAI-220), or run the drain through `scripts/drain.mjs`, which pauses before the command and resumes after it; then require no live sessions before stopping coordinator and host. The new coordinator's start resumes the paused agents. Record attempted stops before awaiting completion so a partially successful stop can be recovered.
5. Activate through the canonical installer, replace the desktop, and require a new desktop PID. Restore unchanged original services on pre-activation failure. Once a new coordinator may have migrated the database, follow the installer's forward-recovery rule; do not restart an incompatible old coordinator.
6. Verify actual desktop, CLI, coordinator and host provenance; unchanged defaults; and every eligible suspended conversation's new, live runtime with matching current status. Record the existing restart policy's intentional skips (closed tasks, resolved agents or unready workspaces) separately. Missing runtime, stale status or preserved metadata alone cannot count as recovery. Run both installed native-session sanity and internal model/chat workflow sanity.
7. Publish sanitized acceptance evidence and refresh the project guide. Retire an overlapping future install only after the immediate installation is verified and includes that job's intended source changes.

The first Copilot implementation retains its task-local delivery scripts, simulated failure checks and actual execution receipts as separate evidence. Future integrations should inspect the current canonical installer instead of blindly reusing old commits, paths, windows or recovery assumptions.

## Durable publication

Version this file as `docs/provider-integration-playbook.md`, mirror it into the project folder under the same name, and keep an obviously named provider plan/evidence document beside it. Publish with task provenance and project-wide visibility, for example:

```sh
kairos library document /absolute/project/provider-integration-playbook.md --name provider-integration-playbook.md --role guide --task KAI-148 --project-wide
kairos library document /absolute/project/copilot-native-integration-plan.md --name copilot-native-integration-plan.md --role plan --task KAI-148 --project-wide
kairos library commit evidence/copilot-native-integration-audit.md --file /absolute/task/evidence/copilot-native-integration-audit.md --kind evidence --retention pinned --task KAI-148 --project-wide
kairos library link /absolute/project/provider-integration-playbook.md --label "Provider Integration Checklist: how to add a new agent provider" --task KAI-148 --project-wide
kairos library list --task KAI-148 --verify
```

Paths above are placeholders. Add repository/vendor links and update the project evidence index. An optional discovery pointer through `kairos data place` must fit its 200-character fact limit and the project's 3,000-byte scoped-data budget. If the budget is full, retain library/index discovery; do not remove existing facts or raise limits to fit the pointer. Never publish real transcripts, prompts, credential/config dumps or tokens as evidence.

## Corrections and lessons register

Every later correction gets: date, faithful user request, missed connection, cause, changed files, evidence/commit and new checklist rule. Distinguish a proposed fix from a verified one. Mirror and republish after changes, and add a box to the [checklist](#step-by-step-checklist) when the lesson applies to every provider. Update master/decision docs when an approved correction changes ratified behavior.

| Date / origin | Finding and process change | State |
|---|---|---|
| 2026-12-04, initial request | User requires all connections and a reusable record of future corrections; coverage matrix and this register accompany every provider | Recorded; no subsequent user correction received in initial audit |
| 2026-12-04, source audit | Internal model agents and native sign-in have independent provider registries; audit both separately from terminal launch | Planning only; Copilot not wired |
| 2026-12-04, CLI help | Resume preserves allow-all state; qualify ask against elevated persisted sessions | Live verification pending |
| 2026-12-04, task constraints | Implementation requested but supplied development instruction restricts this run to Planning; state mismatch and keep full task open | Implementation pending |
| 2026-12-04, audit tooling | Guessed globs and an index patch with incomplete context failed; discover paths and match exact text, then recheck writes | Corrected audit/document workflow; no product defect |
| 2026-12-04, publication | Discovery pointer rejected first at 208 characters, then because scoped data would exceed 3,000 bytes; respect both limits and retain project library/index discovery | Guide, plan, evidence and links published; optional scoped-data pointer not added |
| 2026-12-07, user direction | User explicitly requested finishing full integration and draining/installing now or ASAP; the prior follow-up only launched a readiness check and produced no delivered implementation | Task linked to implementation/build through Kairos; fresh managed implementation lanes launched; installation acceptance still pending |
| 2026-12-07, provider availability | Three Claude lanes hit account usage limits before making edits | Verified their checkouts clean, terminated those new lane sessions, and relaunched the same scoped work through managed Codex sessions; no subscription or credential changes |
| 2026-12-07, managed authentication | Copilot reported no authentication in the daemon's minimal PATH although GitHub CLI was signed in; a managed synthetic call succeeded after including the installed Homebrew helper directory | Qualify provider authentication under the exact daemon child environment, including credential-helper discovery; do not request new credentials until testing existing provider-supported authentication |
| 2026-12-07, managed session permissions | Codex default sandbox blocked the Kairos socket and shared Git metadata despite a correctly assigned worktree | Relaunched the same agents in their own checkouts with an explicit per-session permission override; preserved global defaults. Verify socket, task evidence, Git and heavy queue access before delegating implementation. |
| 2026-12-07, credential review | Draft Copilot plugin transported the hook token through the child environment, contrary to the hook/report separation contract | Rejected during review; implementation must use existing approved transport or verified transcript fallback. An owner-only file is not permission to persist a memory-only token. |
| 2026-12-07, native argument experiment | `-i -text` is parsed as an option; `--interactive=-text` preserves the literal prompt | Surfaces qualified the installed parser. Every producer and adapter validator must share the encoding, including CLI and scheduler. |
| 2026-12-07, chat scope review | Tool-free internal JSON calls do not satisfy action-capable QChat assistant and orchestrator behavior | Both chat modes require their own tool-policy and live action qualification; provisional limitations must not become silent omissions. |
| 2026-12-07, model discovery | The authenticated installed SDK advertised 30 models and model-specific reasoning efforts; generic copied effort lists would be wrong | Surface lane records a sanitized version-pinned catalog. Qualify configured default, Auto, concrete model IDs, policy-disabled entries and per-model efforts separately. |
| 2026-12-07, scoped instruction discovery | Copilot extra directories discover `*.instructions.md`; the tested AGENTS.md and copilot-instructions.md layouts were ignored | Runtime uses an owned kairos.instructions.md and qualifies actual model consumption separately from discovery. Always test the provider's real file discovery rules. |
| 2026-12-07, live permission qualification | CLI help/version parsing accepted Assisted approval, but a real interactive launch exits with “only supported in non-interactive prompt mode or direct workflow mode” | Native terminal picker/manifest must offer configured default and Allow all only; reject auto before spawn. Qualify modes in each execution style, not with --version. |
| 2026-12-07, delegated continuation | Managed message schedules remained waiting because the installed daemon exposed only process status for the Codex lane, even after its actual terminal showed an idle prompt | A schedule receipt is not delivery evidence. Parent verified a fresh terminal snapshot and sent once through the managed writer lease without takeover, then verified the new turn. Never retry ambiguous input; keep later corrections in a shared coordination resource. |
| 2026-12-07, actual core workflow | Ordinary Copilot prompt mode ignored piped stdin; disabling all process spawning also blocked credential-helper discovery | Pass the actual native prompt through a qualified transport, and prove tool isolation from visible tools rather than an incompatible global process switch. Assert the requested synthetic result, not merely exit 0 or parseable JSON. |
| 2026-12-07, independent review | Replacing a journal could retain the old conversation identity; malformed successful structured replies could echo private response content through parse exceptions | Add journal confinement/inode/nonregular-file regressions and fixed content-free parse errors. Independently re-run the reproductions before delivery. |
| 2026-12-07, installer review | A stop command may take effect before reporting failure; a flag set only after successful completion loses the recovery path | Record attempted stops and original loaded states before each unload. Failure-inject partial-stop recovery and preserve forward-only behavior once a new coordinator may have migrated storage. Quit/verify replacement of the desktop process as well as its bundle. |
| 2026-12-07, installed recovery verification | Optional-chaining inequality treated a missing runtime as a changed session and falsely certified recovery | Require a nonnull validated runtime, new epoch/session, matching current status runtime, active nonstale state and preserved provider/conversation. Inject missing, old, failed and starting states as negative checks. |
| 2026-12-07, current resume readiness | Historical journal idle can precede a new TUI's startup or Session in use dialog | Require a current empty native prompt snapshot in addition to exact-generation transcript idle; real resumed prompt accepted and actual concurrent-session dialog rejected. Never type into a resume-anyway dialog. |
| 2026-12-07, multilingual boundaries | A launch prompt measured in characters and a native capture capped in UTF-8 bytes produced two dedup hashes; task edits also measured characters against a byte limit | Normalize captured text to the unchanged UTF-8 cap before cross-source dedup; test both arrival orders, partial code points and non-ASCII write/edit refusal without truncating original files. |
| 2026-12-07, combined baseline check | The existing capacity feature caused compact windows to request an endpoint excluded by their read-only relay | Disable unused capacity reads in the actual compact-window model factory; preserve the relay allowlist and its test. Record baseline defects found by provider integration rather than hiding failed gates. |
| 2026-12-07, user correction ("ensure that all system prompts and agent contracts properly exist, especially sign-in options", using Claude/Codex/Kimi as reference) | Copilot sign-in was install-only, so onboarding could never show signed out and a Sign in click stopped waiting on the first poll; the Settings prompt catalog still listed Copilot as unavailable after Copilot launches, core calls and QChat shipped. Cause: the account and catalog registries were checked for presence of the provider, not for parity of states and texts. The host status script now checks Copilot's documented sources (token variables, `copilot login` keychain item `copilot-cli`, GitHub CLI login) for presence only; the catalog renders the constants kairosd sends. Launch contracts were already provider-neutral. Review of `533ba5d6` then found a classic `ghp_` token read as signed in (Copilot ignores it) and a file-stored login read as signed out; the status script now skips `ghp_` values and reads `loggedInUsers` presence in Copilot's config.json. A live probe also found interactive Copilot stops at a folder-trust question in every untrusted worktree (Codex and Kimi trust theirs per run): Allow all now sets `COPILOT_ALLOW_ALL=true`, and the configured default gets a notice | Commits `533ba5d6`, `299b3c60` and the review-fix commit; focused 40/40, 54/54, 28/28 |
| 2026-12-07, actual drain inventory | Four live sessions belonged to closed tasks, which existing restart policy intentionally does not resume | Snapshot eligibility metadata before suspension; verify every eligible conversation and report intentional policy skips separately. Do not change restart policy or mislabel expected skips as failed recovery. |
| 2026-12-07, legacy migration gate | A preexisting migration test called current domain handlers against schema 0010, requiring an unavailable task_prefix column; failure left its worker alive | Seed only the historical schema's required rows and register cleanup immediately. Preserve every migration assertion and all timeouts. The full five-test workflow passes; combined gate must be rerun on the corrected source. |
| 2026-12-07, event-stream soak fixture | Subscription activation may finish its only page read before the client receives the subscribe response; sampling a counter afterward waited for a nonexistent second read | Capture the counter before opening. A deterministic real storage/socket ordering proof and all three soak scenarios pass; all original assertions, volumes and deadlines remain. |
| 2026-12-07, identity compatibility fixture | The storage project row gained a nullable prefix while the established pre-wizard wire shape intentionally omits a null prefix | Assert the fixture has null prefixes and compare the exact documented wire object. Seven identity/token workflow tests pass; do not change production compatibility behavior to match a stale fixture. |
| 2026-12-07, gate timing failures | An unchanged conformance run exceeded descendant-cleanup and coordinator-ready deadlines; exact focused reproduction and the subsequent full conformance run passed | Preserve failed and passing logs, use existing bounded startup diagnostics, and keep thresholds unchanged. A later pass does not erase the original failure. |
| 2026-12-07, remote test isolation | A real prompt-record request in an in-process remote fixture launched background model calls that could finish after bounded daemon shutdown and log into a deleted fixture | Use the existing deterministic model-call test seam while keeping real gateway, storage, authorization and prompt-record behavior. Preserve every permission/limit assertion and require successful prompt recording. The full18-case remote suite passes without late asynchronous work. |
| 2026-12-14, provider availability (KAI-218) | Gemini CLI stopped serving consumer Google accounts (free, AI Pro, Ultra) on 2026-06-18, so the owner's account can't qualify it live | Ask which plan the owner has before planning live checks. When the CLI's API base URL is configurable (`GOOGLE_GEMINI_BASE_URL`), qualify against a local stub with a dummy key and a scratch HOME; never borrow credentials. |
| 2026-12-14, missed protocol enum (KAI-218) | KAI-148 added Copilot everywhere except the analytics `UsageSessionRow.provider` enum, so Copilot usage rows would fail validation | Search the schemas for an existing provider's quoted name (command above), not only the TypeScript unions. Fixed with Gemini's entry. |
| 2026-12-14, PTY harness (KAI-218) | Text and Enter in one write read as a paste in Gemini's TUI: Enter became a newline and nothing was sent | Drive live checks with kairosd's own delivery bytes (bracketed paste, gap, Enter), so the harness tests what Kairos does. |
| 2026-12-14, provider defaults (KAI-218) | The manifest said Gemini's plan mode needs `general.plan.enabled`; the runtime default is on (`params.plan ?? true`) | Read the runtime's default in the bundle, not the settings schema; confirm live. |
| 2026-12-14, usage limits (KAI-218) | Gemini CLI's quota read needs a Code Assist project and a Google OAuth token that Kairos would have to refresh with Gemini's own client | No limits source until one can be read without refreshing another app's tokens and qualified live; the meter slot goes to Antigravity. |
| 2026-12-14, fixture limits (KAI-218) | A valid KSP fixture with a non-empty schema map fails M4-C12, which injects unknown keys into every map except `env` | Cover map-bearing responses in daemon tests validated against the schema; keep the M4-C12 rule unchanged. |
| 2026-12-15, hooks without a per-run switch (KAI-218) | Antigravity's `--settings` rejects `hooks`, so lifecycle hooks would need a file in the user's home or the worktree | Look for any other per-run command the CLI runs on a state change. Antigravity's `statusLine` command gets the state and conversation ID as JSON, so the shared hook client reports from there. |
| 2026-12-15, hidden command rows (KAI-218) | Antigravity shows four rows of a long command, then "(N lines hidden)"; the hidden rows held an `rm -rf`, and the approval reader called the prompt complete | Capture each provider's dialogs with a long command and a narrow pane. Anything the provider cuts must set `truncated`. |
| 2026-12-15, instruction size caps (KAI-218) | Antigravity silently cuts a rule file at 24,000 bytes, below a full Kairos contract | Send a context longer than the CLI's documented cap and check that its last line reaches the model. Split it across files when the cap is per file. |
| 2026-12-17, phone terminal (KAI-158) | The user reported that Copilot on the iPhone was small and would not scroll, and asked for Copilot, Kimi and Antigravity bugs to become checks for future providers. Copilot, Codex and Kimi draw on the alternate screen, so the phone had one screen of text and no history; the matrix row named only resize and attach | Added [Terminal, phone and message checks](#terminal-phone-and-message-checks). The phone now loads earlier output on a tap, docks short screens and reflows Copilot's layouts; tested live with Copilot, Codex, Kimi and Antigravity |
| 2026-12-17, phone messages (KAI-158) | The phone typed a message and Enter itself: Kimi kept it in the box, a final `@word` made Codex and Antigravity pick a file, and Enter could answer an open dialog | The phone sends kairosd's bytes (paste, 400 ms, Enter), adds a space after a final `@word` and accepts only an option's number while a permission dialog is open. Trust and sign-in dialogs remain open |
| 2026-12-17, live test on the owner's account (KAI-158) | A scripted send typed Enter into Gemini CLI's trust and sign-in dialogs and set its sign-in type, which KAI-218 had cleared with the owner's approval | The setting was removed the same day. Rule: read the screen before every key in a live run, and run first-run checks with a scratch `HOME` |
| 2026-12-17, open: stray `[?2` (KAI-158) | Three live Copilot prompts held `[?2`, which looks like a typed draft and blocks message delivery; a lone `ESC[?2` reproduces it | Not fixed; the sender is unknown. Check terminal query replies for every provider (table above) |
| 2026-12-17, user correction: watcher options and backup switching (KAI-301) | The user reported that the watcher (QChat Orchestrator) had no options for Antigravity or Kimi, did not automatically switch down the Settings backup chain (`models.provider_order`) when the orchestrator's provider reached its limit or could not answer, and required every future provider (e.g., Grok, OpenRouter) to include watcher and fallback integration. Cause: `QCHAT_PROVIDERS`, `qchatCommand`, `qchatLiveLines`, `store.ts`, KSP `qchat.schema.json`/`context.schema.json`, `models.provider_order`, and desktop Settings/QChat menus stayed hardcoded to `claude`/`codex`/`copilot`, `QChatService` did not consume `models.provider_order` or shared `ProviderCooldowns`, and `daemon.ts` did not map `antigravity` to `agy` for QChat. Added `antigravity` (`agy --print=... --output-format stream-json --disable-slash-commands --settings ...`) and `kimi` (`kimi --prompt=... --output-format stream-json`, without `--auto`/`--yolo`/`--plan` which Kimi 2.10.1 rejects with `--prompt`, plus `KIMI_CODE_TRUST_WORKSPACE`/`KIMI_MODEL_THINKING_EFFORT`), wired QChat/Watcher fallback through `models.provider_order` + shared `ProviderCooldowns` (including exit-0 bare quota refusals), and added the dedicated **QChat Orchestrator, Watcher and provider fallback** coverage-matrix row above | Implemented in KAI-301; verified with unit, schema, renderer, daemon fallback, and live `agy`/`kimi` prompt-mode checks |
| 2026-12-18, CLI upgrade (KAI-305) | Homebrew moved `agy` to 1.6.0 and every launch was refused. Requalifying found two saved settings new in 1.6 that break a Kairos pane (a shared server that outlives it, an Agent View that hides the prompt), and an older fault in 1.5.30 too: at an edit approval Esc does nothing, so the Enter after a pause's typed `/quit` accepted the edit | A 1.6 manifest entry with per-run overrides; a pause types the quit only at the prompt. Rules: on an upgrade, diff `--help` and the changelog, and test each new saved setting that changes how a session starts. For every dialog, try Kairos's interrupt and quit keys and check the file or command afterwards |
| 2026-12-21, user correction: instructions in Antigravity (KAI-222) | The user reported that Antigravity seemed to get no project data or to ignore it, then asked for a findable checklist. A live comparison with Codex showed the Kairos context arrived whole; only the user's global instructions were missing, because no `~/.gemini/GEMINI.md` existed. This playbook named instruction files but had no check for the user's global one | File added and the live test repeated: all sections quoted. Added the [step-by-step checklist](#step-by-step-checklist) and the [Instruction delivery check](#instruction-delivery-check) |
| 2026-12-21, open: early exit (KAI-222) | One of two Antigravity launches with `--exit-when-done` was closed about half a second after its prompt was sent, before any reply: the idle state at startup counted as a finished turn | Not fixed. Until then use `--exit-when-idle 1` in Antigravity tests |
| 2026-12-21, open: outdated context after a resume (KAI-222) | Kairos gives each runtime a new context folder, and Antigravity 1.6.0 keeps the first launch's folder in the conversation. Over 12 stubbed launches and resumes the current context always arrived, with the first copy beside it | Not fixed. Emptying or removing the old file stopped it from loading in the same stub |
| 2026-12-21, binary collision (`agent`) & install path (KAI-344) | Grok Build 1.0.116 and Cursor Agent CLI 2026.12.15-99da7c2 both install `~/.local/bin/agent` (Cursor overwrote Grok's symlink), and `/usr/local/bin/cursor` is the IDE launcher. OpenCode 2.6.6 installs to `~/.opencode/bin/opencode` (not `~/.local/bin`) | Grok resolves `grok`, Cursor resolves `cursor-agent` (never `agent`), OpenRouter resolves `ori`, and `resolve-binary.ts` adds `.opencode/bin` |
| 2026-12-21, global instructions & macOS Keychain isolation (KAI-344) | Grok loads `~/.claude/CLAUDE.md` and `~/.cursor/AGENTS.md` by default (duplicating identical `~/.grok/AGENTS.md`). OpenCode loads `$XDG_CONFIG_HOME/opencode/AGENTS.md` (ignores `~/.opencode/AGENTS.md`) and requires `OPENCODE_CLI_CONFIG_CONTENT={"highlights":false}` so release notes don't swallow messages. Cursor ignores `--add-dir` `AGENTS.md` and both tested home global files, truncates `AGENTS.md` at 100 KiB (130 KB `.mdc` arrived intact), and uses macOS Keychain independently of `HOME` (`AGENT_CLI_CREDENTIAL_STORE=memory` isolates scratch runs). Ori keeps a background server alive past pane exit, reads prompt hints as drafts unless filtered in `input-draft.ts`, and requires UUID-shaped prompt event IDs | Recorded in all four `docs/evidence/*-native-integration-plan.md` docs; created `~/.ori/AGENTS.md` and `~/.config/opencode/AGENTS.md` only; kept Cursor `launch.supported=false` until reserved `.cursor/rules/kairos-runtime.mdc` symlink lifecycle lands |

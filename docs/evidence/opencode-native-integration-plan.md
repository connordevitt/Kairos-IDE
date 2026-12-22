# OpenCode CLI 2.6.6 native integration — KAI-344

2026-12-21, macOS arm64. Base `1dd95167`. This is the OpenCode lane, coordinated by Provider Integration Coordinator. **Provider files implemented; shared wiring, independent review and installed-app acceptance remain open.** A passing local stub is not a live authenticated OpenRouter test.

Request: qualify the installed `~/.opencode/bin/opencode`, prioritize OpenRouter and free models, keep adapters pure, and change only OpenCode-owned files. No real home, configuration, credentials or global instructions were read, copied or written. Every CLI process received scratch HOME and XDG config/data/state/cache paths, an allowlisted environment and the requested PATH prefix. `opencode --version` returned `opencode v2.6.6`. Updates are provider-owned `opencode upgrade [version]` / `update`; never update automatically to widen this manifest. Launches set `OPENCODE_DISABLE_AUTOUPDATE=true`; the installed bundle explicitly recognizes `1` and `true` and skips update checks, including saved auto-update policy.

Success means reviewed-version gating, safe launch/exact resume/context delivery, explicit permissions, correct lifecycle and usage, phone-width delivery, and a concrete shared-wiring handoff. This lane cannot certify the integrated app because its shared files are explicitly excluded.

## Reproduction and evidence

Sanitized captures and executable qualification scripts are in the KAI-344 task evidence directory, under `opencode/`. `qualification-summary.md` indexes commands, outputs, limitations and hashes. All prompts there are invented qualification prompts. API stubs use a literal dummy key against loopback. Do not run `auth export`, read credential values, copy the user's data folder, or run probes with the real HOME. Version probes in the binding also allocate and remove scratch HOME/XDG.

Reference commands (prefix each with the scratch environment):

```text
opencode --version
opencode --help
opencode {run,mini,acp,auth,models,session,stats,service,plugin,mcp,debug,api} --help
opencode debug paths
opencode debug config --standalone
opencode auth list --standalone
opencode models --standalone
opencode run --standalone --format json -- '-Reply only DASH_OK'
opencode run --standalone --format json --session <exact ses_ ID> -- <next prompt>
opencode stats --standalone --json --all
```

Observed: `auth list` says `No authenticated integrations` in scratch; the default free model answers READY. A clean-stdin rerun answers the instruction markers. Initial Python subprocess probes inadvertently inherited the harness's script stdin; those two runs are excluded from exact-prompt evidence. Every subsequent run uses DEVNULL or a PTY. `run` consumes stdin in addition to positional message text: QChat must close stdin deliberately.

The catalog with no credentials lists 10 `opencode/*` entries and an Ollama entry. Setting only a dummy `OPENROUTER_API_KEY` makes hundreds of `openrouter/*` entries appear, including `openrouter/openrouter/free`; listing models proves neither authentication nor model availability. Only `opencode/deepseek-v4.1-flash-free` was live-verified. It needs no login while free quota remains. A later request returned JSON `provider.free-limit`, status 429, with a retry interval; the CLI may exit 0 despite failure. The root UI displays a free-limit subscription dialog. Other free models and paid OpenRouter calls remain catalog-only.

## Launch, trust, permissions and identity

- Reviewed range is **`>=2.6.6 <2.6.7`, macOS only**. Unknown/failed version probes and other versions refuse native launch. Do not substitute generic launch for this lane's unsupported version.
- Standard terminal launch: `opencode --standalone --session ses_<Kairos UUID without hyphens> --prompt=<text>`. `--prompt=` preserves a leading dash. Root model/agent selection travels in per-run `OPENCODE_CONFIG_CONTENT` (`model`, `default_agent`). The root CLI has no reviewed `--model` flag. Adapter accepts one model spelling `--model value` or `--model=value` as Kairos input and translates it into config.
- Resume passes only the **recorded exact** `--session` ID; no `--continue`, fork or first-prompt replay. A custom `ses_123456781234423482341234567890ab` was created successfully by the real binary against the stub. Standalone creates a private server; no `service start`, user service stop, service settings or real-provider daemon PID manipulation was used. The `plugin list` discovery command lacks a standalone flag and started a service confined to scratch HOME; its open database/cwd were checked with lsof before terminating that scratch-only PID during cleanup. SQLite storage is still shared within that HOME; private server is not private data.
- Fresh root launches have no folder-trust/auth setup blocker when using the free model. They **can** open release highlights, swallowing a first typed message. Per-run `OPENCODE_CLI_CONFIG_CONTENT={"highlights":false}` suppresses that dialog. It does not suppress quota or login dialogs. Never send into those dialogs.
- Ask: per-run `permissions:[{action:"*",resource:"*",effect:"ask"}]`, default agent build. Plan: built-in `default_agent:"plan"`, Ask rule plus deny edit and shell; it is not an OS sandbox. Auto: native `--auto`, preserving explicit provider denies. Plan's prompt mode answered PLAN_OK. Ask's prompt mode rejected a requested shell command instead of waiting for input. Auto's prompt mode executed harmless `printf TOOL_OK` and answered FINISHED. Interactive Ask shows an approval; Esc interrupts without executing it. Additional same-session stub probes ran Auto successfully, then resumed Ask and auto-rejected the tool; Plan/all-deny and Auto with an explicit deny removed shell from the available tool list. These are native prompt-mode negatives; root saved Always allow grants still need separate QA.
- Bypass, acceptEdits and dontAsk have no qualified mapping in this adapter and refuse. `run --bypass` and `run --plan` are rejected by the binary. Hidden `--yolo` and `--dangerously-skip-permissions` spellings exist in the bundle but were not qualified and are forbidden. Do not alias Auto to Bypass. Existing native saved grants and an Auto-to-Ask resumed session need integrated permission QA before declaring reset semantics complete.
- Extra user arguments are closed to the reviewed model option. All subcommands, session/continue/prompt/server/auto/agent/worktree/output/config controls and unknown options refuse. Root `#variant` semantics are not qualified; no invented effort list is offered.
- `mini --standalone` is a separate terminal interface, with model, agent, prompt, resume and replay controls. It uses normal scrollback, but lacks Auto. The native binding therefore launches the root interface consistently.

## Instruction delivery check

| Source | Probe and result |
|---|---|
| Global instructions | Distinct markers in `$XDG_CONFIG_HOME/opencode/AGENTS.md`, `$HOME/.config/opencode/AGENTS.md`, `$HOME/.opencode/AGENTS.md`. Clean live model returned XDG_GLOBAL only, plus project/config markers. With XDG config unset, stub request loaded DEFAULT_GLOBAL. OLD_GLOBAL never loaded. Exact default to create separately with authorization: **`~/.config/opencode/AGENTS.md`**, not `.opencode/AGENTS.md`. Nothing created there. |
| Repository instructions | Worktree AGENTS.md PROJECT marker remained alongside global and configured instruction markers. With the XDG global AGENTS.md absent, a loopback request loaded `$HOME/.claude/CLAUDE.md` FALLBACK_GLOBAL_66AC. That is a verified global fallback, not the file Kairos should create. Nested exploration rules remain vendor-documented, not all branches locally tested. |
| Scoped Kairos context | Per-run config `instructions:[<runtime_dir>/opencode-context.md]`; generated file mode 0600 outside worktree. Stub request includes task/agent identity and synthetic User, Project, Task, engineering-contract and orchestrator-contract markers. Actual signed contract selection is already generic pipeline input; integrated role-specific model comparison still required. |
| Per-file size limit | A **440,032-byte** local instruction file (10,000 padding lines) reached the API request including LARGE_START_B21 and final LARGE_END_8321. No truncation observed at that size; no finite cap established. A live attempt of this size hit free quota and proves no live model consumption. Do not claim unlimited context; model token budgets remain separate. |
| Resume refresh | Live session answered CONFIG_REFRESH_2211 after the same configured file changed. Stub exact-session resume switched runtime-1 to runtime-2 and changed global XDG location. Request contained a privileged `<system-update>` saying old global/runtime-1 instructions **no longer apply**, then introduced runtime-2 and DEFAULT_GLOBAL. Old text stays in initial history, explicitly retired. The adapter supplies only the new runtime path, not a growing list. |
| User files/customizations | No settings, hook, plugin, MCP or global rule files modified. `plugin list` in scratch returned No plugins found. Built-in plugins and user-selected customization coexist; no Kairos hook installed. Plugin/skill/MCP discovery and permission interactions on a customized real account remain QA. |
| Existing-provider comparison | Not supported in this lane: no shared registry/installed app integration yet. Coordinator must run the playbook comparison against Codex after wiring, then verify actual agents read plan.md and honor no-subagent contracts. |

Instruction evidence follows [OpenCode instructions](https://opencode.ai/docs/instructions/) for assembly/refresh and [V2 config](https://opencode.ai/docs/config/) for the per-run-compatible field shapes. Local probes, rather than changing vendor docs, qualify the pinned version. The V2 permission schema uses **`permissions` / `shell`**, not V1 `permission` / `bash`.

## Authentication and storage — presence only

`debug paths` identifies `$XDG_DATA_HOME/opencode/opencode.db` (default `~/.local/share/opencode/opencode.db`). This 2.6.6 binary uses **V2 SQLite**, not a new JSON transcript per conversation. Schema-only inspection of our scratch database found `credential` (integration_id, active, value), `account`, `control_account`, and `env_secret`; no real database was opened. The source reader queries only `session_v2` and `session_message`. It never queries credential, account, secret or instruction-blob tables.

Auth sources to check, in provider order where available:

1. `opencode auth list --standalone`: reports integrations and credential source, not secret values. Scratch baseline: no integrations. Dummy-key probe: `OpenRouter  OPENROUTER_API_KEY  environment`. Never parse this output as an account email/profile or publish it on a real account; reduce to a fixed presence marker inside the account-check process.
2. `OPENROUTER_API_KEY`: nonempty presence, never its value. `opencode.json(c)` `providers.openrouter.settings.apiKey` and supported config substitutions can also supply it. [Provider docs](https://opencode.ai/docs/providers/) describe provider connections and native OpenRouter support. Native login: `opencode auth login` or interactive `/connect`; choices belong to the user.
3. V2 saved credentials in the provider-owned SQLite database, as exposed by `auth list`; use its status rather than reading value columns. Legacy `auth.json` migrations/compatibility are **not** established as live auth sources on 2.6.6. Do not certify sign-in merely because an old auth.json exists.
4. Free models are usable signed out, but quota is finite. Account status must distinguish **free-ready**, authenticated provider-ready, missing binary, and probe error. `models` listing alone is not readiness.

The binding preserves HOME and XDG locations. It deliberately does not put API keys into persisted literal environment values or an unimplemented secret reference. The coordinator must forward the key only at the existing spawn-time environment boundary (see handoff); otherwise saved native login/free models work, environment-only OpenRouter login does not. A server-backed `auth list` real-account check needs an explicit read-only/privacy review: a private server still opens the provider's existing database.

## Session, lifecycle, usage and prompt mode

Database `session_v2` binds ID, directory, parent ID, model, cumulative cost/tokens, busy/idle times and idle_outcome. `session_message` has ID, session_id, type, seq, time_created/time_updated and JSON data. Observed message types: user, assistant, system, idle. `session_part` stores reasoning/text/tool parts; `instruction_state/entry/blob` stores privileged instruction history. Scratch `event` was empty: do not assume durable hook/event records exist.

The reader opens SQLite read-only, disables trusted schema/extensions, uses zero busy wait, confines the regular database to the provider home outside the worktree, rejects symlinks/inode replacement, validates exact main session plus physical working directory, and bounds batches/JSON/input. It never chooses newest conversation or consumes children. User records propose running and capture typed input once; successful idle records propose waiting_input; failed/cancelled idle is `idle_error`, never successful completion. Assistant text/finish alone never ends a turn. Old prompts are filtered at spawn, and malformed rows never enter observations. Explicitly resumed old idle can propose `resume:idle` once; it must **not** count as a newly completed turn or authorize input without a current empty screen.

Approvals/questions are not observable from the two stable SQLite tables this reader uses. Terminal classification or a separately reviewed API subscription is required to show them; no synthetic hook was invented. While a pending tool exists without an idle record, the last user keeps the state running. Crash/kill is process lifecycle, never a successful reply.

For QChat Orchestrator, app assistant and Watcher (all shared-owner wiring):

```text
opencode run --standalone --format json [--model provider/model] [--auto] [--agent plan] -- <complete prompt>
```

Use closed stdin; `--` safely carries a leading dash. No separate workspace-trust flag needed. JSONL events observed: `step_start`, `text` with `part.text`, `tool_use` with `part.tool` and `part.state` input/output/status, `step_finish` with reason/cost/tokens, and `error` with error.type/status/retry interval. Tool-use lines in the observed stream arrived on completion, not a guaranteed start notification for a slow command. `step_finish` reason `tool-calls` is not final reply. Sum step usage once per part/message ID and preserve provider/model/session attribution. Raw counters are input/output/reasoning/cache.read/cache.write/cost; do not infer absent counts or undocumented cached-input inclusion. `stats --json --all` worked, but it is aggregate usage, not an account limit and not a per-turn replacement.

Exit 0 plus `provider.free-limit` is failure: trigger shared ProviderCooldowns and provider_order fallback, update turn_provider, and honor Stop/Clear. Do not display a partial tool-step as final reply. `opencodeStreamEvent` provides a pure decoder with content-free error classification and absent unknown usage. Structured tool-free internal-agent calls are not qualified; safely skip this provider until the coordinator proves tool exclusion and extraction/refusal handling. ACP/API are available in help but no authenticated TUI subscription or token-safe Kairos hook is qualified.

## Terminal, phone and message checks

Node-pty 1.2.0-beta.18 and xterm-headless 6.0.0 captured 28-row terminals at **40, 60, 120 columns**. These are real CLI PTYs and synthetic prompts/stub model responses, not a phone-browser screenshot or an installed mobile bridge test.

| Playbook check | Result / limitation |
|---|---|
| Screen buffer | Root emits ?1049h, ?2026h/l, mouse ?1000/?1002/?1003/?1006h, bracketed-paste ?2004, focus and extended terminal modes. Mini has no alternate screen or mouse modes; does synchronize output. |
| Earlier output | Root needs Kairos alternate-history wheel/restore path; native replay/resize was exercised. Real phone Show earlier output and active-generation scroll capture remain shared-owner QA. Mini normal scrollback works, but it is not this binding. |
| Fixed rows/overlays | Root top tab row contains all scratch sessions; bottom prompt has three blank `┃` rows, model/agent row, heavy `╹▀...` border and footer. Approval overlays replace lower output. Do not join these into answer text. |
| Whole frames | Capture after ?2026l; xterm-headless decoded frames. No mid-frame readiness decisions. |
| Narrow wrapping | 40 columns can omit Build/provider and keyboard hints, leaving just model text. Paths are ellipsized. 60+ show Build · model; wide footer shows shift+tab agents / ctrl+p commands. Do not rely on those wide-only labels. A phone reflow fixture remains shared-owner work. |
| Short screens | Root pins prompt/footer at bottom. Mini grows in normal buffer instead. |
| Input readiness | Require current exact-generation waiting_input, no open question/dialog, and empty bordered root prompt. Reject Permission required, Free limit reached, OpenCode account, What's new, Thinking, esc interrupt and any draft. Footer alone is insufficient; the 40-col footer may contain only a path/model. Exact proposed predicate below. |
| Paste + 400 ms + Enter | Three sends per width tested with root and Mini. Initial 40-col root trial lost a send into release highlights; invalid trial retained. Corrected isolated stub trials disable highlights and check exact database user records, including leading-dash first prompt. Live 60/120 root and Mini runs captured three database user records each. |
| Completion triggers | Root and Mini sent trailing `@word ` with a space. Corrected stub trial also sends /word, #word, !word inside a message. Preserve the existing trailing-@ space mitigation; bare final @word without space remains unqualified. |
| Slash/shell commands | Mini `/help` opens “No matching items”; it is not a help command there. Root slash palette and shell `!` require dedicated integrated phone checks; no claim that a literal command is a model prompt. |
| Open dialogs | Captured long shell Ask approvals at all three widths; Allow once / Always allow / Reject are horizontal, not numbered. **40/60 silently clip command text**. Mark truncated; do not bulk approve or assume options have numeric keyboard shortcuts. Esc interrupted the pending harmless command; no command ran. |
| Terminal queries | Captured XTGETTCAP, cursor/color/device queries. Harness answered cursor-position requests whole. Full production query-response conformance and stray ESC[?2 injection remain shared-owner checks. |
| Keyboard ownership | No real mobile writer-lease exercise in this lane; generic lease implementation must be tested through the installed bridge. |
| Display names | Handoff uses OpenCode everywhere; no owned UI registry changed. |
| Quota/account errors | Live free quota exhausted and displayed a subscription/login overlay. A deliberately invalid blind-send scratch trial selected login instead of sending text; no login completed. It is failure evidence for the screen gate, not a successful send. No real account touched. |

## Shared-File Wiring Handoff

All edits below belong to the coordinator. Do not install this feature checkout. Review and integrate the lane commit first, then build/install only the clean canonical checkout at the verified remote main commit.

1. **Provider exports and registry** (`packages/providers/src/index.ts`): export `opencodeAdapter`, `OPENCODE_CONTEXT_FILE`, `OPENCODE_CONTEXT_DESCRIPTION`, `OPENCODE_PERMISSION_MODES` from `./opencode.js`; export `opencodeTranscriptSource`, `opencodeSessionId`, `OPENCODE_SESSION_ID`, `opencodeStreamEvent` from `./opencode-transcript.js`; add `{opencode: opencodeAdapter}` to the adapter registry. Update `packages/providers/test/manifest.test.mjs`'s exact provider inventory to include `opencode/macos`. The conformance C2 adapter-kind test also fails until the shared export/registry is wired. Its current first inventory test fails solely because the new manifest is intentionally absent from that shared expected list; do not remove the manifest or weaken the assertion.
2. **Binary discovery** (`services/kairosd/src/launch/resolve-binary.ts`): in `candidateDirs`, alongside the kimi special case, add exactly `...(name === "opencode" && home !== "" ? [join(home, ".opencode", "bin")] : []),`. `providerProgram("opencode")` already returns opencode by generic fallback. Add INSTALL help: `Install OpenCode CLI, connect OpenRouter with opencode auth login or /connect, or select an available free model.` Tests must cover launchd-minimal PATH, missing binary, absolute override and alias exclusion. Do not change GitHub/settings or install more CLIs.
3. **Binding** (`services/kairosd/src/launch/runtime.ts`, `daemon.ts`): import `opencodeBinding` from `./opencode.js`; register `opencode: opencodeBinding({adapter: opencodeAdapter, env})`. `adapter` is intentionally injected, so owned files compile without editing the shared package export. Both launch/restart registries need the binding. The binding returns provider_home for the transcript driver and scratch-probes version. It prefixes `/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.opencode/bin`.
4. **Spawn secrets and paths** (`providers/src/adapter.ts` resolveLaunch and QChat provider env): preserve `OPENROUTER_API_KEY` only in the transient child environment for `m.provider === "opencode"`; never add it as a literal stored LaunchSpec.env. Current pipeline secret resolver throws “has no broker yet”; do not use secret_ref without implementing an ephemeral broker. Preserve XDG locations. Adapter owns OPENCODE_CONFIG_CONTENT and OPENCODE_CLI_CONFIG_CONTENT; never forward a competing user launch override. Native provider login remains in provider storage. No key value may reach runtime files, stored argv, observations or logs.
5. **Prompt/context** (`adapter.ts` launchPromptText, domain builtin-agent-instructions.ts/builtin-prompts.ts, pipeline context, CLI/schedule/renderer producers): use start_args `["--prompt", text]` everywhere; decode exactly those two words for role selection, rather than treating `--prompt` as prompt prose. Config generated by the adapter references `opencode-context.md`; context-file name/description constants currently live in owned opencode.ts. Move/import the same authoritative constants into the prompt catalog without creating a domain↔providers cycle. Add catalog ID `opencode-instructions`, title `OpenCode instructions`, available=true, actual scoped rules/facts/role-contract text plus provider guidance. Preserve generic signed contract validation/context selection; render QChat prompts from their existing real constants when enabled. Global instructions path is `~/.config/opencode/AGENTS.md` (XDG-aware). Create the real global file only under the separately authorized coordinator workflow, never overwrite.
6. **Identity, restart and state** (`launch/own-rollout-identity.ts`, `ksp/status-drivers.ts`, restart.ts, provider wait-reasons.ts): preallocated ID is `opencodeSessionId(Kairos session UUID)`; exact recorded ID wins on resume. Pass `resumed_provider_session_id` for an actual resumed `--session` launch, including OpenCode in status-drivers' provider allowlist. Add wait-reason map `idle:"turn_end"`; **do not map `resume:idle` or `idle_error` to a completed turn**. Register transcript driver from adapter. Require a current empty screen before a scheduled resume message. Version refusal, process exit/crash and SQLite unavailable must not synthesize completion. Re-run exit-when-done several times after a real reply; first startup idle must not close a session.
7. **Permissions** (domain agent-permissions.ts, providers permission catalog, settings defaults/schema/API and renderer): add `opencode` to PERMISSION_PROVIDERS and modes `["ask","plan","auto"]`; labels `{ask:"Ask",plan:"Plan",auto:"Auto (preserve denies)"}`; default ask. Help: Ask requests tool approval; Plan denies edit/shell and is not sandboxed; Auto approves requests except explicit provider denies. Reject bypass/acceptEdits/dontAsk before spawn rather than silently widening. Add settings key `permissions.opencode`, retain saved default when absent. Test resumed Auto→Ask against native saved permissions.
8. **Protocol/CLI/schedule**: append `opencode` to every actual provider enum/union, including KSP context/qchat/schedule/session/analytics schemas and generated types; regenerate. Add it to CLI provider allowlists, session create/help, schedule provider validation and docs/usage-cli.md. Keep role/start_args through relaunch/schedule paths and preserve first-prompt exactly-once behavior. Re-discover quoted provider enums, not comments only.
9. **Desktop labels/models** (`launch-options.ts`, AgentPane, provider icons/order, remembered defaults, Settings/queue sheets, walkthrough/accounts and native accounts.rs): profile/provider/storageKey `opencode`, display `OpenCode`, field label `OpenCode binary (absolute path)`, placeholder `/Users/<user>/.opencode/bin/opencode`, default binary empty for automatic discovery. Add OPENCODE_MODEL_CHOICES from owned opencode-models.ts; no effort choices; default model `opencode/deepseek-v4.1-flash-free` or configured default with quota-aware notice. Root model producer emits `--model`, not `-m`. Add to LAUNCH_PROFILE_ORDER and every profile validation/default map, queue/relaunch/schedule picker, cliLabel, model/effort extraction. Use existing terminal/code icon with accessible label OpenCode (no unlicensed fetched logo). Account check: resolve binary then fixed-marker `auth list` status; distinguish free-ready/signed-in/error, use native `auth login` in user-owned sign-in UI; never auth export or copy credentials. Rust tests run through heavy after touching sources.
10. **Terminal/mobile/readiness/approval** (`schedule/deliver.ts`, daemon terminal predicates, agent-message, remote terminal reflow/history/approval parser tests): add ReadinessSignal `opencode_prompt` and reader `opencodeInputBox`. Candidate rejection regex `/Permission required|Free limit reached|OpenCode account|Waiting for authorization|What's new|Thinking|esc interrupt/i`. Require the bottom heavy border `/^[\s╹▀]+$/u`, the adjacent empty prompt rows `/^\s*┃\s*$/u`, exact current idle and no draft; do not use only model/Build footer because 40-col root may omit Build. Validate full box boundaries against captured frames before enabling production sends. Keep trailing @word space; paste, wait 400ms, Enter. Root approval options are horizontal text; numeric-only phone handling is not yet supported. Narrow/long dialogs default to truncated=true. Esc is the qualified interrupt; use Ctrl+C for quit only from idle prompt and preserve existing writer lease. Root has alternate history, synchronized frames and top-tab/bottom-prompt overlays; add 40/60/120 fixtures and actual phone screenshots.
11. **QChat/Watcher/fallback** (domain qchat.ts QCHAT_PROVIDERS/labels/defaults/qchatLiveLines, daemon qchat/command.ts/service.ts/store.ts, launch resolver, core settings/fallback, CLI QCHAT_PROVIDERS, KSP qchat/context schemas, Settings harness-qchat/provider-order, QChatPanel and qchat/model): add `opencode` and label OpenCode; defaults `{model:"opencode/deepseek-v4.1-flash-free",effort:null}` for assistant and orchestrator, with real configured OpenRouter selection. Command and events are specified above; use `opencodeStreamEvent` or equivalent exact field decoder. Noninteractive Ask auto-rejects tools; orchestrator action mode needs explicit reviewed permission/tool policy, not an unqualified generic --auto. Enforce task/support write scope and no unintended plugin/MCP/tool activation before claiming parity. On JSON error even exit 0, or quota/error/missing binary, share ProviderCooldowns + models.provider_order; update live turn_provider, persist provider-specific store recovery, honor Stop/Clear, ignore late-generation output. No core structured agents until tool-free qualification; safely skip OpenCode in those consumers while retaining it in QChat fallback.
12. **Usage/reporting** (analytics provider/accounting/session/transcript readers, daemon launch usage and reports, renderer labels): accept `opencode` provider and native `openrouter/...` model IDs without relabeling it as Ori. Use per-step message/part dedup and raw reported counters from step_finish; SQLite cumulative session totals can reconcile but must not double-count steps/restarts/subagents. Unknown cache inclusion, spend limits and plan quota remain unknown. Add quota JSON recognition plus native account/limit attention, not stats-as-quota.
13. **Delivery**: run focused/provider/shared schema/CLI/renderer/schedule/analytics/fallback tests and ci:quick without changing tests/thresholds to hide failures. Independent reviewer checks lane evidence, then coordinator integrates shared files, performs role-context comparison, real OpenRouter account QA, lifecycle/scheduler/phone matrix and installs canonical integrated remote main. Publish/mirror provider plan and task evidence alongside the playbook. This lane does not edit shared correction/master docs; add the release-highlights, V2 SQLite and clipped-approval lessons there.

### Exact registry and account additions

These are proposed coordinator-owned snippets, to be combined with the other lanes rather than pasted over their work:

```ts
// launch-options.ts maps (alongside each existing provider)
opencode: { label: "OpenCode", provider: "opencode", storageKey: "opencode",
  defaultField: "", fieldLabel: "OpenCode binary (absolute path)",
  placeholder: "/Users/<user>/.opencode/bin/opencode" }
// queue/agent-labels.ts: CLI_NAMES.opencode = "OpenCode"; MODEL_CLIS.add("opencode")
// usage-limits/model.ts PROVIDER_LABELS; settings/agents-permissions.tsx PERMISSION_PROVIDER_LABEL:
opencode: "OpenCode"
// domain/provider-accounts.ts ACCOUNT_LABEL, ACCOUNT_CLI:
opencode: "OpenCode" // ACCOUNT_LABEL
opencode: "opencode" // ACCOUNT_CLI
// renderer/walkthrough/accounts.ts PLAN:
opencode: "OpenRouter or free models"
// domain/provider-accounts.ts + native accounts.rs + bridge account-provider union:
// add "opencode" / Provider::OpenCode; parse("opencode"), as_str(), binary=opencode,
// login argv ["auth", "login"], docs https://opencode.ai/docs/providers/
// Add to local ACCOUNT_PROVIDERS; cluster NODE_ACCOUNT_PROVIDERS stays out of scope on this Mac lane.
```

ProviderGlyph in `apps/desktop/src/renderer/queue/icons.tsx` can reuse its existing terminal drawing with the exact accessible label:

```tsx
if (p === "opencode") return <Svg size={14} label="OpenCode"><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M5 7l2 1.5L5 10M8.5 10.5h2.5" /></Svg>;
```

The `packages/domain/src/provider-scripts.json` status entry needs fixed output such as `kairos-opencode-auth=environment|login|none|error`. Check nonempty environment presence with `[ -n "${OPENROUTER_API_KEY:-}" ]` without printing it. Otherwise run `command opencode auth list --standalone </dev/null` with captured output **consumed only inside the status checker**, and exit 127 if binary discovery fails. `No authenticated integrations` maps to none; a recognized OpenRouter row maps to login; nonzero/unknown output maps to error/unverified, never signed-in by default. The Rust/native and remote account states must parse the fixed marker, never forward raw auth-list output. This source-format parser needs synthetic real-CLI status fixtures before shipping because only the environment row and no-integration row were observed here. Free models are described as available without login with quota unverified, not as an authenticated paid account.

## Verification record and limits

- `pnpm install --frozen-lockfile`: completed from locked dependencies; node-pty prebuild/postinstall succeeded. No dependency manifest/lock edits.
- `pnpm exec tsc -b services/kairosd`: passes, including provider adapter/transcript and binding. Binding dependency injection removes the need for an uncommitted shared export. Initial build before injection failed on missing shared opencodeAdapter export; preserved in task evidence.
- Focused `node --test packages/providers/test/opencode.test.mjs packages/providers/test/opencode-transcript.test.mjs`: **13 pass, 0 fail**, recorded in task evidence after final edits. Tests cover exact identity/worktree, no prompt replay, stale history, permission refusals, closed flags/version range, input caps, malformed data, symlink/replacement, unknown usage and scratch probe environment.
- `manifestProblems(opencodeEntry)` returns `[]`; ManifestEntry TypeScript shape checks. No external manifest JSON schema exists in this baseline; strict field conventions match manifest.ts.
- Shared `manifest.test.mjs`: first inventory assertion fails because this lane cannot edit its exact list; remaining tests pass. Coordinator must add OpenCode to that reviewed list.
- `pnpm run ci:quick`: lint/typecheck/build pass; conformance **360 pass, 1 fail, 7 skip** in 284 seconds. Failure C2: “no adapter implementation for provider opencode”, because shared index.ts registry is intentionally not edited in this lane. The gate stopped before package tests. This is an expected integration blocker, not a waived check. A later bounded-reader/error-decoder hardening and auto-update env addition were rechecked with focused tests, TypeScript and lint; no second broad gate can pass until the shared registry is wired. Independent review, real OpenRouter login, installed app and physical-phone acceptance remain coordinator follow-up. Do not close the full task from owned-file tests alone.

## Full playbook step-by-step checklist

Each box has an explicit local result. “Not supported in this lane” identifies the excluded shared-file owner or unperformed acceptance check; it is **not** a declaration that OpenCode cannot support the workflow.

### 1. Prepare

- [x] Create the provider's plan and evidence document (`docs/evidence/<provider>-native-integration-plan.md`) and record the request and success criteria. **done** — This plan records scope/success/evidence.
- [x] Record the CLI version, OS, install path, and how the CLI updates itself. **done** — Pinned version/install/update above.
- [x] Ask which account or plan the owner has. Decide what can be tested live and what needs a local stub with a scratch `HOME`. **done** — Assignment limits credentials to scratch; free live model then loopback stub; real plan/login remains unknown.
- [x] Read the CLI's help and vendor docs. Mark each capability as tested, documented only, or unknown. **done** — Help inventory, vendor references and capability limits above.
### 2. Launch adapter

- [x] Add the adapter and a reviewed manifest entry with a closed version range. An unreviewed version must be refused with a clear message. **done** — Owned adapter + exact closed-range manifest; refusal tests.
- [ ] Find the installed binary under the coordinator's own `PATH`, not only the user's shell. **not supported in this lane** — Shared discovery needs .opencode/bin; binding has the required PATH; see handoff 2.
- [x] Launch in a fresh managed worktree without stopping at a folder-trust or first-run question. **done locally** — Fresh scratch project root launch; highlights disabled per-run. Managed capsule delivery requires coordinator wiring.
- [x] Send the first prompt exactly once, including one that starts with a dash. **done** — Fixed-session stub PTY at 40/60/120: exact leading-dash first user record once.
- [x] Resume the exact conversation without replaying the first prompt. **done** — Live exact-session refresh and pure resume argv omit first prompt.
- [x] Map every permission mode, and reject flags that Kairos owns or has not reviewed. **done** — Ask/Plan/Auto mapped; other modes and unknown flags refuse. Resumed saved-grant QA remains open.
### 3. Instructions and project data

- [x] Kairos rules and the task and agent IDs reach the model. **done against stub** — Synthetic identity/rules present in request; actual capsule IDs require installed comparison.
- [x] User, project and task facts reach the model. **done against stub** — All three synthetic scoped fact markers present.
- [x] The engineering or orchestrator contract, matching the agent's role, reaches the model. **already generic / local delivery done** — Pipeline selects signed role contract; adapter transports full context. Real signed-selection/obedience remains integrated QA.
- [x] The user's global instructions reach the model from the provider's own global file. **done with synthetic global instructions** — Live model quotes XDG marker; default global path verified against stub. No user global file created.
- [x] The repository's own instruction files still load beside the Kairos context. **done** — PROJECT marker coexists with global/config context.
- [x] Context longer than the provider's size limit arrives whole, to its last line. **done against stub at 440032 bytes** — Final marker reached request. No finite cap established; model token budget separate.
- [x] A resumed agent gets the current context, and no outdated copy stays beside it. **done with explicit retirement** — Live current marker plus stub system-update retires old file. Old text remains historical.
- [ ] The live comparison against an existing provider passes, and real agents are seen following the rules. **not supported in this lane** — Requires registered/installed provider and existing-provider live comparison.
### 4. Status, messages and lifecycle

- [ ] Working, waiting for approval, asking a question, and idle each show correctly. **not supported fully** — Reader provides working/idle. Native approval captured; question/approval observation needs shared terminal/API wiring.
- [ ] The idle state at startup is not read as a finished turn. Test `--exit-when-done` several times: the reply must arrive before the session closes. **not supported end-to-end** — Fresh old idle suppressed, resume:idle never maps turn_end. Installed repeated exit gate remains coordinator QA.
- [x] Typed and scheduled messages arrive exactly once. **done for typed prompts / scheduled not supported yet** — Corrected stub database has first + 3 sends once each at all widths; scheduling consumes shared readiness wiring.
- [ ] Approval prompts are read in full, or marked as cut off, and can be answered from Kairos. **not supported fully** — Native captured approval works with Esc; long narrow commands silently clip. Shared parser must flag truncated and map horizontal options.
- [x] Pause, resume, terminate, crash and restart recovery work. Pausing never accepts an open approval. **done for native interrupt/quit/exact resume / integrated recovery open** — Esc rejects pending tool; Ctrl+C from prompt exits. Shared crash/restart leases need coordinator QA.
### 5. App and command line

- [ ] New Task, New Agent, relaunch and schedules offer the provider, with its real model and effort lists. **not supported in this lane** — Owned real catalog delivered; all pickers belong to shared owner.
- [ ] Name, icon and labels are right everywhere; no raw provider ID shows. **not supported in this lane** — OpenCode label/icon contract in handoff.
- [ ] Settings covers sign-in state, permissions, provider order and the built-in prompt list. **not supported in this lane** — Exact sources/modes/catalog/prompt entries in handoff.
- [ ] CLI commands, help and `docs/usage-cli.md` include the provider. **not supported in this lane** — Shared CLI enums/help/docs in handoff.
- [ ] Every protocol schema that lists providers includes it. **not supported in this lane** — Shared schemas/regeneration in handoff.
### 6. Kairos's own agents and usage

- [ ] QChat Orchestrator, app assistant, watcher and automatic backup switching work with the provider. **not supported end-to-end** — Real JSON prompt mode/tool/error qualified; shared command/parser/fallback/stop/recovery still required.
- [ ] Internal model agents (placement, extraction, activity, contracts) either support it or safely skip it. **not supported / safely skip required** — No qualified tool-free structured consumer; handoff explicitly forbids pretending otherwise.
- [x] Usage, limits and reports are attributed to it, and unknown values stay unknown. **done for raw native data / shared reporting open** — JSON usage/stats/SQLite recorded; unknown semantics retained; shared attribution/dedup required.
### 7. Terminal and phone

- [x] Every row of [Terminal, phone and message checks](#terminal-phone-and-message-checks) has a result at phone width. **done as evidence inventory** — Every row records observed PTY result or concrete missing phone/integration check below.
### 8. Verify and deliver

- [x] Every row of the [coverage matrix](#coverage-matrix) has evidence. **done as coverage inventory** — Every surface below has evidence and shared-owner limitation.
- [ ] Focused tests and `pnpm run ci:quick` pass, and another reviewer has checked the evidence. **not supported fully yet** — Focused tests/typecheck/lint results above; shared adapter registry blocks conformance C2 (360 pass, 1 fail, 7 skip); shared manifest inventory also needs its OpenCode entry; independent review pending.
- [x] Live verification passes on the real CLI. See [Live verification and delivery](#live-verification-and-delivery). **done partially** — Real free-model replies/tools/resume/usage qualified; quota exhausted; real OpenRouter remains login QA.
- [ ] The change is merged and installed, and a live agent from the installed app passes step 3 again. **not supported in this lane** — Feature commit handoff only; canonical coordinator integration/install required.
- [ ] New lessons are in the [corrections register](#corrections-and-lessons-register), and this document is mirrored and republished. See [Durable publication](#durable-publication). **not supported in this lane** — Coordinator owns shared playbook/mirrors/publication; lessons listed in handoff 13.

## Coverage matrix

| Surface | Positive / negative evidence and remaining owner |
|---|---|
| Adapter and manifest | Owned specs, manifest validation and focused refusal tests; shared exact-inventory assertion needs new entry. |
| Discovery and registration | Absolute binary known, scratch binding probe and PATH tested; shared missing/override/alias/candidateDirs integration pending. |
| Workspace and capsule | Adapter validates absolute runtime outside worktree and deterministic identity; managed workspace/capsule uses generic pipeline; installed ancestry/replay check pending. |
| Context and signed contracts | Synthetic rules/identity/scoped contracts reached stub, live global/project markers observed; generic signed selection consumed as context; real role comparison pending. |
| Instruction files and customizations | Global/XDG candidate markers, 440032-byte final marker, config merge and resume retirement verified. Custom real plugins/nested skills not qualified. |
| Protocol and codecs | No owned schema mutation; coordinator must add every real OpenCode enum and regenerate/round-trip shared fixtures. |
| CLI and documentation | Native launch/resume/leading dash and unknown flags tested; CLI routing/help/docs remain shared-owner work. |
| Desktop launch and identity | Owned model catalog includes native/free/OpenRouter IDs, no invented effort; picker/labels/icon/relaunch wiring pending. |
| Native accounts | Scratch auth list baseline and dummy env presence source verified; V2 DB schema identified, no values read. Shared native sign-in/free-ready/error handling pending. |
| Built-in prompt catalog | Owned context constants + exact OpenCode instructions/QChat entry contract supplied; shared prompt catalog pending. |
| Folder trust | No trust question on fresh native scratch project; per-run highlights disabled. No global trust/settings mutated. Integrated managed launch pending. |
| Permissions | Ask/Auto prompt tool behavior and Plan prompt answer observed; unsupported modes refuse. Native resumed grants/Plan mutation negative QA pending. |
| Lifecycle and identity | Exact ses_/directory/parent/inode binding, malformed/oversize/foreign negatives tested; no hook transport; approvals/questions require shared observer. |
| Prompt capture and activity | User SQLite capture dedup and no old-prompt replay tested; initial+typed user rows verified. Integrated capture source/dedup wiring pending. |
| Scheduler | Phone-width current-screen predicate specified; scheduled exact-session deadline/writer-lease paths need shared tests. |
| Internal Kairos model agents | Not qualified for tool-free structured calls. Coordinator must safely skip in core consumers and test skip with provider_order. |
| QChat Orchestrator, Watcher and provider fallback | Live JSON reply/tool/error/usage and leading dash qualified; run consumes stdin; exit-0 quota error requires shared fallback/Stop/Clear/recovery tests. |
| Analytics and reports | Raw native counters/stats/session totals observed, pure stream helper keeps unknown fields absent; report attribution/cache semantics/dedup remain shared-owner tests. |
| Terminal and remote/mobile | Actual CLI node-pty/xterm frames at 40/60/120, modes and long approval clipping captured; installed phone bridge/history/lease/reflow pending. |
| Attention and cleanup | Esc at native approval interrupts; free-limit/login overlays captured; no error considered completed reply. Integrated attention/workspace-release/restart QA pending. |
| Documentation and discovery | This provider plan and task evidence supplied; master/shared corrections/mirrors/library publication belongs to coordinator. |

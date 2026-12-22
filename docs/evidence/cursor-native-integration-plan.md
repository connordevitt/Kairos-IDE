# Cursor Agent CLI qualification — KAI-344

2026-12-21, macOS arm64. Base `1dd95167`. **Qualification and gated adapter delivered; native integration is not complete.** No account was confirmed. The CLI was exercised against a local TLS/Connect-protobuf stub, with synthetic prompts and credentials, plus node-pty at 40, 50, 60 and 120 columns. No global instructions were created in the real HOME. Shared source files were intentionally left to the Provider Integration Coordinator.

The shipped manifest refuses native launch (`launch.supported=false`). Scoped instructions have no qualified launch binding yet, permission reset semantics are unknown, and native lifecycle/transcript binding is incomplete. Do not flip this fact merely because prompt-mode smoke tests pass. A scratch worktree rule symlink is a promising, separately tested path; shared ownership and cleanup must be implemented first.

Sources: [integration playbook](../provider-integration-playbook.md), [Antigravity reference](antigravity-native-integration-plan.md), installed Cursor bundle and help. Online Cursor [usage](https://cursor.com/docs/cli/using) and [permissions](https://cursor.com/docs/cli/reference/permissions) URLs redirected to Grok documentation on this date; they are **not version-specific Cursor evidence**. No Grok behavior was imported into this adapter.

## Reproduce and evidence index

Durable task artifacts: `<Kairos support>/tasks/KAI-344/evidence/cursor/`. `qualify.cjs` contains the TLS stub and PTY driver; `extra.cjs` covers size limits, external rule links and global candidates; `controls.cjs` covers completion triggers, shell entry and quit. All captured content is synthetic. The stub certificate/key remain disposable scratch data and are not copied into evidence or committed.

Each harness expects a scratch root `/tmp/kai-cursor-Pae3dM`, its own `home`, `work`, `context` folders and a local self-signed TLS certificate. Recreate those with a fresh scratch directory when repeating; adapt the harness root and installed node-pty path. Seed repository `AGENTS.md` with `REPO_AGENTS_CANARY`, `CLAUDE.md` with `REPO_CLAUDE_CANARY`, and `.cursor/rules/project.mdc` with `alwaysApply: true` and `PROJECT_RULE_CANARY`. Also seed scratch `home/.cursor/AGENTS.md` with `HOME_AGENTS_CANARY` and `home/.cursor/rules/global.mdc` with `alwaysApply: true` plus `HOME_RULE_CANARY`. The scripts themselves create the other size/link candidates. Generate an ephemeral local test certificate with `openssl req -x509 -newkey rsa:2048 -nodes -keyout <scratch>/stub-key.pem -out <scratch>/stub-cert.pem -subj /CN=localhost -days 1` (suppress command output; never publish the key). They use the pinned real CLI, not a reimplementation. TLS `--insecure` is for loopback qualification only and is never a launch option in the adapter.

Always use an explicit environment allowlist:

```text
HOME=<scratch>/home
PATH=/opt/homebrew/bin:/usr/local/bin:~/.local/bin:~/.opencode/bin:/usr/bin:/bin
AGENT_CLI_CREDENTIAL_STORE=memory
NO_OPEN_BROWSER=1
TERM=xterm-256color
```

Synthetic `CURSOR_AUTH_TOKEN` plus explicit loopback `--endpoint` and `--agent-endpoint` are added only by the stub driver. Do not inherit real credentials, copy auth files or run login/logout on the real home. Important correction: the earliest signed-out probes used scratch HOME before the independent Keychain store was discovered. They reported no login and printed no credential values, but **HOME alone is not an isolation guarantee**; all later probes explicitly use the memory store. The initial invalid synthetic API key was rejected before model discovery. A synthetic auth token plus binary protobuf model responses reached the native agent transport.

| Evidence | Command / artifact | Result |
|---|---|---|
| C1 — binary and command inventory | Absolute `cursor-agent --version`, `--help`, every top-level subcommand `--help`, MCP child help; `version.json`, `help.json`, `subcommands.json` | `2026.12.15-99da7c2`; installed symlink points to versioned `cursor-agent`; help exit 0 |
| C2 — auth and first run | `status --format json`, signed-out PTY with/without `--trust`; `pty-results.jsonl` | Signed out; login splash at all widths; no key pressed on it |
| C3 — prompt protocol | `roundtrip-result.json`, `qualification-results.json`, `extra-results.json` | Stub-backed final reply and exit 0; exact UUID; leading-dash text intact; tool events; reported usage |
| C4 — instruction discovery | `instruction-marker-summary.json`, `extra-results.json` | Repository files present; global candidates and add-dir instructions absent; reserved external `.mdc` link refreshes on resume |
| C5 — hooks and storage | Installed bundle `129.index.js` hook paths, `index.js` credential/path implementation; scratch directory inventory | Global/project beforeSubmitPrompt hooks executed in scratch; no per-run lifecycle override or native transcript parser qualified |
| C6 — terminal controls | `live-pty-{40,50,60,120}.txt`, `qualification-results.json`, `controls-results.json` | Normal buffer, 3 bracketed-paste sends at each width; narrow hint/footer; controls findings below |
| C7 — owned code checks | Commands in validation section | Pure adapter, closed manifest, binding and documented-only catalog compile; focused tests pass |

The HTTP-only stub initially failed with unsupported content type and reconnection. TLS with HTTP/2 support, `application/proto` unary replies and `application/connect+proto` streaming replies worked. The server sends `ExecServerMessage.request_context_args`; the actual Cursor client reads the files and returns the context. Large replies use gzip-compressed Connect frames: decompress them before checking a missing tail. The stub sends synthetic assistant, tool-start/tool-complete and turn-ended events. This qualifies serialization and UI delivery; it does not qualify a real model's reasoning, account entitlements or real tool permissions.

## Version, binary and command surface

Only `~/.local/bin/cursor-agent` (target `~/.local/share/cursor-agent/versions/2026.12.15-99da7c2/cursor-agent`) is qualified. **Never resolve `agent`**: Grok and Cursor collide on that name. `/usr/local/bin/cursor` is the IDE launcher, not this CLI. The binding and adapter refuse binary basenames other than `cursor-agent` before even running a version probe.

The manifest parser accepts only numeric triplets. The manifest uses the closed range `>=2026.12.15 <2026.12.16`, while `cursorManifest` and `probe` separately require the complete build string `2026.12.15-99da7c2`. Probe returns the raw build, and launch checks it again. Another hash on the same date is refused. Never select this manifest directly with a normalized date in shared code; use the adapter probe.

Top-level help lists `persist`, shell-integration install/uninstall, `login`, `logout`, `mcp`, `plugin`, `worker`, `status|whoami`, `models`, `team`, `bedrock`, `about`, `update`, `create-chat`, `generate-rule|rule`, `agent`, `ls`, `resume`, `help`. All were inspected with `--help`; mutating commands were not run. MCP child commands are `login`, `list`, `list-tools`, `enable`, `disable`. Updates are exposed through `update --channel cursor|prod|lab`; automatic-update behavior is not qualified. Do not auto-update during a native launch because the exact build is gated.

Relevant flags: `--trust`, `--force|-f`, `--yolo`, `--auto-review`, `--mode ask|plan`, `--plan`, `--sandbox enabled|disabled`, `--resume [chatId]`, `--continue`, `--workspace`, repeatable `--add-dir`, `--approve-mcps`, `--plugin-dir`, `--worktree`, `--worktree-base`, `--skip-worktree-setup`, `--model`, `--list-models`, `-p|--print`, `--output-format text|json|stream-json`, `--stream-partial-output`, `--api-key`, `--api-key-file`, `--endpoint|-e`, `--header|-H`.

Hidden flags found in the pinned source include `--auth-token`, `--agent-endpoint`, `--insecure`, `--system-prompt <file>` and `--disable-project-configs`. `--system-prompt` replaces the system prompt and is restricted to Anysphere/OpenAI teams: it is not an acceptable general scoped-context solution. These flags remain excluded from user launch argv. Only `--model <value>`/`--model=<value>` are accepted by the adapter's extra-argument allowlist.

## Instruction delivery check

| Source/candidate | Local request-context result | Consequence |
|---|---|---|
| Worktree `AGENTS.md` | Marker present; always-apply rule | Preserve repository file |
| Worktree `CLAUDE.md` | Distinct marker present beside AGENTS | No precedence inferred from transport order; both delivered |
| Worktree `.cursor/rules/project.mdc` | Distinct `alwaysApply: true` marker present | Qualified repository rule source |
| Scratch `~/.cursor/AGENTS.md` | Marker absent | **Do not create this as a claimed global instruction file** |
| Scratch `~/.cursor/rules/global.mdc` | Marker absent | Shared bundle's `HomeCursorRulesService` exists but is not evidence this CLI uses it |
| Scratch `~/AGENTS.md` | Marker absent (HOME is not an ancestor of scratch worktree) | No qualified global source |
| Scratch `~/.grok/AGENTS.md`, `~/.grok/rules/global.md` | Markers absent | Do not borrow Grok's globals |
| `--add-dir <owned external folder>` containing `AGENTS.md` | Folder appears in environment paths; instruction markers absent, including second root | Access does not imply rule discovery; adapter refuses scoped launches |
| Repo `.cursor/rules/kairos.mdc` symlink to owned external `instructions.mdc` | `EXTERNAL_LINK_CURRENT` present | Viable shared pipeline design; not installed by this lane |
| Same symlink target rewritten, exact `--resume <UUID>` | `EXTERNAL_LINK_REFRESHED` present; old marker absent | Current context can replace old copy through a stable reserved link |
| Oversize repository `AGENTS.md` | First 102,400 bytes plus truncation notice; `SIZE_START` present, `SIZE_TAIL` absent | 100 KiB cap verified locally and in `cursor-rule-bodies` source |
| Repository `.mdc` with 130,000-byte body | `MDC_START` and `MDC_TAIL` present | This size is verified; no universal `.mdc` limit claimed |

**Exact global file paths loaded: none qualified among the tested candidates.** Do not create a real-home file based on a guess. Account-hosted User Rules/Team Rules are untested. A future design can read an explicitly approved Kairos-owned instruction source and include it in the scoped reserved rule, but that is a coordinator/owner decision, not an existing provider global-file capability.

The marker tests establish bytes delivered to the harness, not model obedience. Full rules/task ID/agent ID/scoped facts/engineering or orchestrator contract/global instructions comparison against Codex remains blocked until the coordinator supplies the stable rule-link lifecycle. Contracts must still be selected and verified by the existing generic context/contract services; never put unverified contracts into the rule.

## Trust, permissions, sessions and hooks

`--trust` removes the workspace question in the stub TUI. It does **not** skip sign-in. The scratch provider data acquired `projects/<workspace slug>/.workspace-trusted`; therefore do not promise this switch is ephemeral or writes no provider trust state. It did not require Kairos to edit user settings. Scope trust to the owned worktree; inspect fresh-home state as part of final shared wiring.

| Kairos permission | Cursor evidence | Integration decision |
|---|---|---|
| `ask` (approval mode) | Default stream says `permissionMode: default`; saved allowlists/config may affect it | Unknown reset semantics; **do not map to `--mode ask`**, which is read-only Q&A execution mode |
| `plan` | `--mode plan` parses and completes text-only stub roundtrip | Tool restrictions and saved elevated-state interaction still need QA |
| `acceptEdits` | `--mode acceptEdits` rejected with exit 1 | Not supported by that flag; no equivalent qualified |
| `auto` | `--mode auto` rejected; `--auto-review` parses but warns classifier/team capability unavailable and falls back to Allowlist | Do not advertise silent auto support |
| `bypass` | `--mode bypass` rejected; `--force` and `--yolo` parse and complete; help says explicit denials remain | No real tool/deny/resumed-session semantics verified |

The shipped permission table stays unknown, rather than mapping unlike concepts or falling back silently. Adapter returns a refusal for an unqualified mode.

`create-chat` printed a UUID but stayed alive until the 12-second harness deadline; do not assume it is a short-lived process. `--resume <UUID>` preserved the exact UUID in print-mode init. The explicit follow-up appeared once. A symlink-target refresh delivered only the new marker. `--continue` returned `No previous chats found.` after stub turns without conversation checkpoints; no latest-chat or crash recovery guarantee follows. Native idle resume without a prompt, full checkpoint persistence, elevated-session downgrades and restart recovery remain unqualified.

Observed scratch storage: `~/.cursor/chats/<workspace hash>/<UUID>/meta.json`, `~/.cursor/agent-cli-state.json`, `~/.cursor/projects/<workspace slug>/worker.log`, `.workspace-trusted`. Request context also advertises `agent-transcripts`, `agent-notes/shared`, and `terminals` under that project folder. The stub does not create a real persistent conversation checkpoint/transcript, so no `cursor-transcript.ts` was invented. Native identity has no qualified hook/transcript source; print stream's `system.init.session_id` cannot be treated as a TUI subscription.

Pinned `129.index.js` identifies hook sources: `/Library/Application Support/Cursor/hooks.json`, `~/.cursor/hooks.json`, `<workspace>/.cursor/hooks.json`, and `~/.cursor/managed/active-team-hooks/hooks.json`; third-party Claude/plugin hooks are also implemented. A scratch `beforeSubmitPrompt` hook configured in each of `~/.cursor/hooks.json` and `<workspace>/.cursor/hooks.json` ran through a native ExecuteHook request: the synthetic marker file contained `GLOBALPROJECT`, proving both were loaded and executed in that fixture (`hooks-result.json`, `hooks.cjs`). Each test config used `{"version":1,"hooks":{"beforeSubmitPrompt":[{"command":"printf GLOBAL >> <scratch>/hook-markers"}]}}` (PROJECT in the project file). This does not establish all-event precedence or interrupt reporting. No safe per-run hook override is established. Kairos hooks remain `none`. Existing user/project hooks may still run in Cursor; do not rewrite or silently enable them.

## Authentication sources — presence only

Do not inspect a real auth file or retrieve a Keychain value. Probe the provider's fixed status booleans in an isolated parser; discard email/profile/message fields.

| Source | Evidence and check |
|---|---|
| `--api-key`, `CURSOR_API_KEY`, legacy `GROK_BUILD_API_KEY` | Help/source; synthetic invalid key rejected; check only nonempty environment presence |
| `--api-key-file`, `CURSOR_API_KEY_FILE`, legacy `GROK_BUILD_API_KEY_FILE` | Help/source; flag and env paths select a regular key file, reread on refresh. Presence/readability only; no content copied or logged |
| `--auth-token`, `CURSOR_AUTH_TOKEN` | Source and successful synthetic-token local roundtrip |
| `CURSOR_AUTH_TOKEN_FILE`, `GROK_BUILD_AUTH_TOKEN`, `GROK_BUILD_AUTH_TOKEN_FILE`, `CURSOR_SERVICE_ACCOUNT_KEY`, `GROK_BUILD_SERVICE_ACCOUNT_KEY` | Credential environment names in pinned bundle; end-to-end precedence/consumer behavior unqualified; do not assume every name authenticates ordinary local sessions |
| Stored credentials | Credential manager initialized for domain `cursor`; file-store macOS path `~/.cursor/auth.json`; memory/default stores selectable with `AGENT_CLI_CREDENTIAL_STORE`. Keychain support/error handling present; exact production store selection/Keychain record not qualified |
| `status --format json` | Scratch outputs `isAuthenticated:false`, `hasAccessToken:false`, `hasRefreshToken:false`, including when a supplied synthetic auth token successfully authenticates the local transport. **Status alone does not detect env-only auth** |
| Config/data dirs | Source supports `CURSOR_CONFIG_DIR`, `CURSOR_DATA_DIR` and `XDG_CONFIG_HOME` for relevant config/data paths. These do not prove credential-store isolation; use memory for tests |

CLI flag precedence for API keys in source: nonempty `--api-key` wins; `--api-key` plus `--api-key-file` is a conflict; otherwise explicit key file, environment API key, then environment key-file path. An empty explicit API key suppresses the normal source. Never print values. Account-hosted login, expiration, Keychain lock/denial, actual API-key refresh and logout await human account QA. Launch binding deliberately does not materialize secret environment values in prepared metadata; shared spawn-time secret references are still needed for env-only auth.

## QChat / Watcher prompt mode

Qualified command shape (binary is always the resolved `cursor-agent`):

```text
cursor-agent -p --trust --output-format stream-json --stream-partial-output -- <prompt>
```

Add the chosen `--model <id>` before `--`. Never place a leading-dash prompt before the terminator. The stub echoed `-LEADING_CANARY` exactly once as a `type:user` text block. Successful result emits `type:result`, `subtype:success`, `is_error:false`, `result`, `session_id`, `request_id`, and `usage`. Partial assistant text was emitted with a timestamp, followed by the final assistant text without it; use the final result for the reply and avoid double-counting incremental snapshots.

Actual local stream example:

```json
{"type":"result","subtype":"success","is_error":false,"result":"STUB_REPLY","usage":{"inputTokens":6,"outputTokens":7,"cacheReadTokens":3,"cacheWriteTokens":2}}
```

The server sent input 11, cache-read 3 and cache-write 2; Cursor reports **uncached input 6**. Total input is `inputTokens + cacheReadTokens + cacheWriteTokens` (11 in this controlled fixture), with cache categories retained separately. Do not add cache a second time in accounting. No real billing or cost estimates were qualified.

Live tool-line stream shape (synthetic server tool event, not a real shell execution): `type:tool_call`, `subtype:started|completed`, `call_id`, `tool_call.shellToolCall.args.command`; sample command `printf CURSOR_TOOL_CANARY`. Parser should emit/update one live line per call ID, cap/redact display text using existing policy, and handle unknown tools safely. Connection/retry events are transport notices, not assistant replies or completed turns. QChat fallback on missing binary, auth failure, nonzero exit, exit-zero refusal/quota and shared cooldowns still needs shared service tests. Never advertise QChat as integrated merely because this protocol test passes.

`--mode ask|plan`, `--force`, `--yolo`, and `--auto-review` are accepted in print mode; real tool permissions remain unqualified. QChat permission choice must not quietly become bypass. Scratch `--auto-review` explicitly warned and fell back. Default tool approval can hang a noninteractive call; timeout is failure/fallback, not a successful reply. The selected scoped contract/global instructions need the same qualified rule-link delivery as native agents.

## Terminal, phone and message checks

These are real Cursor PTY captures against the synthetic local backend, not screenshots from the installed Kairos phone UI. Device rendering and lease checks remain open. Widths: 40/50/60/120, height 30.

| Playbook check | Result / remaining work |
|---|---|
| Screen buffer | C6: no `?1049h`, `?2026h`, `?1000`, `?1002`, `?1003`, or `?1006` observed in either signed-out or stub TUI |
| Earlier output on alternate screen | Not applicable to observed normal-buffer layout; installed phone scrolling still needs QA |
| Fixed rows/columns/overlays | Prompt has `→`; two footer content rows are model and workspace path, separated by blanks. `/help` opens a command menu with `↓ more below`; at 40 columns descriptions truncate with ellipses. No scrollbar column observed |
| Whole frames | No synchronized-output bracket; process complete escape sequences and allow the normal rendering pipeline to coalesce redraws. No claim that a raw chunk is a complete frame |
| Narrow wrapping | Captures at 40/50/60 columns show `Plan, search, build anything` initially and `Add a follow-up` after a turn. Hide those as placeholders, not typed drafts. Reflow fixture and actual phone screenshot remain shared work |
| Short screens | PTY shows prompt/footer near content, with ordinary normal-buffer scrolling. Phone docking needs installed UI check |
| Readiness at narrow and wide widths | Same prompt hints at every tested width. Working footer additionally says `ctrl+c to stop`. Use contextual readiness below; a `→` alone is insufficient |
| Sending a message | Three sends per width, bracketed paste then 400 ms then CR, produced three distinct native requests and stub replies. No duplicate model request for those prompts |
| Completion pop-ups | Padded final `@word ` sent at all widths. At width 50 bare `@word`, `/word`, `#word`, `!word` in ordinary text sent; `/word` briefly displayed `No matches`. Keep generic trailing-space mitigation for `@word` because a real repository may offer matches |
| Slash/shell commands | `/help` opens command help. Literal keystrokes `!printf CURSOR_SHELL_CANARY` were submitted as a model prompt and got the stub reply; do not claim a local shell shortcut. `/quit` menu entry is `Exit`; graceful exit code was not recorded separately from harness cleanup |
| Open dialogs | Signed-out splash says `Press any key to log in...`; never send a message there. Real tool approvals/long clipped command dialogs not yet captured; do not enable phone numeric approval automation |
| Terminal queries | OSC `11;?` background-colour query and OSC title `0;Cursor Agent` observed. No device-attribute query or `DECRQM` observed in these captures; test the real terminal reply bridge before release |
| Keyboard ownership | Already generic writer lease in Kairos; real Mac/phone handoff not exercised by node-pty |
| Display names | CLI prints `Cursor Agent`; proposed Kairos display is `Cursor`, account label `Cursor Agent CLI`. Shared label/icon registration pending |
| Quota/account errors | Signed-out splash and prompt-mode auth failure recorded. Real quota/plan error and fallback UI not verified; classify as failure, never successful empty reply |

Candidate readiness rule for shared tests, **not deployed**:

```ts
const prompt = /^\s*→\s*(?:Plan, search, build anything|Add a follow-up)\s*$/u;
const busy = /ctrl\+c to stop|Working|Press any key to log in|Press Ctrl\+C again to exit/i;
```

Require a real empty prompt row plus the model/workspace footer and no busy/login/approval/command-menu state in the current parsed terminal screen. These hints also appear while working; never match arbitrary scrollback or the placeholder alone. Add cases for both initial idle and turn-end idle at 40 and 120 columns. A normal-buffer screen is not itself a status or completion source.

## Shared-File Wiring Handoff

This is the exact integration work for the coordinator. **All files below were deliberately unmodified by this lane.** Registering enum values may proceed independently; enabling launches consumes the qualified context-link lifecycle, permission tests and native identity/status evidence. QChat's protocol is separately qualified, but account/fallback/instruction tests remain required.

### Adapter, binary and runtime registration

```ts
// packages/providers/src/index.ts
export * from "./cursor.js";
// services/kairosd/src/launch/runtime.ts
import { cursorBinding } from "./cursor.js";
// provider bindings map:
cursor: cursorBinding({ env })
// services/kairosd/src/launch/resolve-binary.ts PROGRAM
cursor: "cursor-agent"
```

`services/kairosd/src/launch/cursor.ts` currently imports the provider through a relative project reference so this lane compiles without editing `index.ts`; after export, switch that import to `@kairos/providers`. Its own binary resolution already passes `cursor-agent` directly, bypassing the unmodified shared `PROGRAM` map. The adapter refuses `/usr/local/bin/cursor` and any `agent` basename. Add resolver tests for the Grok/Cursor collision, explicit bad override, missing binary, spaces in path and another same-date build hash. Never normalize the exact hash away on probe/restart.

`pipeline.ts`/`resolveLaunch` start with a scrubbed environment. Env-only authentication needs **spawn-time secret references**, not values copied into prepared metadata. Preserve provider-owned stored login through HOME; forward selected config/data path controls only intentionally. Source-selected auth file paths are not secret values but must never be blindly copied. Do not add broad `CURSOR_*` or `GROK_*` inheritance. `daemon.ts` must use `providerProgram("cursor")` for QChat too, so it resolves `cursor-agent`.

### Context and instructions: blocking implementation

Do not use `--add-dir` for instructions. The adapter explicitly refuses nonempty selected context. Proposed shared constants, after ownership design is reviewed:

```ts
export const CURSOR_CONTEXT_FOLDER = "cursor";
export const CURSOR_CONTEXT_FILE = "instructions.mdc";
export const CURSOR_CONTEXT_RULE = ".cursor/rules/kairos-runtime.mdc";
```

Generate `---\nalwaysApply: true\n---\n` plus the selected scoped contract/facts in the owned runtime file. The shared pipeline must install a **reserved worktree link** to that file; reject a preexisting foreign/user file instead of overwriting it. Check every parent directory/link and runtime target ownership, avoid traversal and foreign/symlink substitutions, and make resume replace exactly the previous Kairos-owned target. Removing the old runtime must not delete the newly linked target. Large context can use multiple reserved `.mdc` links; 130 KB is tested, not an unlimited guarantee. `cursorContextParts` is a tested lossless UTF-8 helper available if choosing bounded pieces.

The binding/pipeline must convey verified delivery facts before adapter launch; the current `LaunchRequest` has no rule-link ownership field. Introduce a provider-specific prepared fact (or generic owned-rule facility), update this adapter to generate rule files through it, and only then promote `launch.context_*` and `launch.supported` with new evidence. Do not invent a context flag string to make a gate true. Signed-engineering/orchestrator contract selection remains in the existing context pipeline. Initial and resumed rules, user/project/task facts, IDs and the last byte of an oversize contract must all be captured again.

Global instructions are a separate blocker: none of the tested global file candidates loaded. **There is no recommended real-home path to create.** Account-hosted rules may work but are untested. The coordinator should choose an approved explicit global source merged into the scoped rule, or leave this unavailable with a clear reason. Do not claim `~/.cursor/AGENTS.md` works.

`packages/domain/src/builtin-agent-instructions.ts` and `builtin-prompts.ts`: add `cursor-instructions`, label `Cursor instructions`, but keep unavailable until this workflow runs. Its exact explanation should say it uses the reserved project rule pointing to an owned runtime `.mdc`, preserves Cursor's system prompt, and lists the global-instruction limitation. After QChat also uses this delivery, catalog it as received there. Do not copy Antigravity's `--add-dir` description.

### Labels, permissions, schemas and account checks

Add provider ID literal `"cursor"` to relevant closed unions/enums. Display `Cursor` in `cliLabel`/launch/provider-order/QChat labels; `Cursor Agent CLI` in account/setup details. Binary is `cursor-agent`. There is no qualified standalone effort flag: model bracket parameters must remain part of the model ID. `cursor-models.ts` lists only help examples, marked `documented-only`; do not present those as verified availability. `services/kairosd/src/model-catalog.ts` should run `cursor-agent --list-models`, parse `id - Label (current, default)` and optional tags, ignore headings/tips, and keep an empty/failed list unavailable. The stub ID `scratch-model` must never enter product defaults. Source `models` and `--list-models` are equivalent account catalog commands.

Exact shared surfaces:

- `packages/domain/src/agent-fields.ts`: add `case "cursor"`, `{ cli:"cursor", model:label(flagValue(argv,["--model"])), effort:null }`; detect binary only by `cursor-agent`, not `agent`.
- `packages/domain/src/agent-permissions.ts`: add Cursor to `PERMISSION_PROVIDERS` only with modes proven by tool tests. Candidates: default allowlist (not `--mode ask`), `--mode plan`, `--auto-review`, `--force`. `acceptEdits` has no qualified equivalent; unsupported modes must refuse. Stored/default elevated sessions and downgrade tests block enabling any modes here.
- `packages/domain/src/provider-accounts.ts`: `AccountProvider`, `NodeAccountProvider`, account labels, CLI map, node account list and status parser. Local login action is `cursor-agent login`; logout is provider-owned `cursor-agent logout` only on human request. `NO_OPEN_BROWSER=1` is documented for browser suppression; device-code flow/URL behavior is not qualified.
- `packages/domain/src/provider-scripts.json`, `apps/desktop/src-tauri/src/accounts.rs`, `packages/remote/src/nodes/accounts.ts`: closed command allowlists and presence-only status wrappers. Proposed output markers: `kairos-cursor-auth=env`, `login`, `none`, `error`. Check nonempty supported env sources/file presence first; `status --format json` alone misses env-only credentials. Parse only `isAuthenticated === true` for stored login; discard every other profile field. Preserve installation/missing/error distinction and do not dump raw status output. Keychain source selection still needs QA; do not probe guessed Keychain records.
- `apps/desktop/src/renderer/walkthrough/accounts.ts`, `walkthrough/Walkthrough.tsx`, `bridge.ts`, `api/core-agents.ts`: account type/label, installed/signed-out/error states and sign-in command binding. Keep account-required UI honest until login QA.
- `apps/desktop/src/renderer/launch-options.ts`: add provider ID, model choices/dynamic source, binary arguments and first prompt exactly `["--", prompt]`; resume has no first prompt. Keep native option unavailable with the blocker rather than offering a launch that drops instructions.
- `queue/agent-labels.ts`, `queue/icons.tsx`, `AgentPane.tsx`, `chat/AgentTerminal.tsx`, `canvas/AgentColumn.tsx`: visible label `Cursor` and a cursor-arrow icon with accessible `Cursor` label. Proposed SVG path: `M3 2l10 7-5 1-2 5z` (UI symbol, not a claimed official brand asset). Include `cursor` in model CLI sets.
- `settings/agents-permissions.tsx`, `settings/harness-provider-order.tsx`, usage-limit and analytics selectors: include Cursor only where workflow is supported; limits remain unavailable because no source is qualified.
- `apps/cli/src/{cli,bodies,schedule,node}.ts`, `docs/usage-cli.md`: allowlist/help text, first-prompt terminator, exact resume, install/readiness error. User-facing labels say Cursor; shell command always says cursor-agent.
- `packages/domain/src/cli-install.ts`: existing CLI is already installed; public install URL/update approval was not exercised by this lane. Do not execute remote install scripts based on analogy.
- `packages/ksp/schema/ksp/v1/{context,qchat,capacity,approvals,analytics,remote}.schema.json`: inspect every provider enum/permission/settings field and add `cursor` only where valid. Session/schedule schemas may refer to shared definitions rather than duplicate enums; change actual restrictions, then regenerate KSP types/fixtures. Include analytics `UsageSessionRow.provider`.
- `packages/domain/src/notifications.ts`, `schedule/{rules,timeline}.ts`; daemon `nodes/service.ts`, `schedule/{service,deliver}.ts`, `ksp/{observations,status-drivers}.ts`: provider registries, labels/readiness and account capability gates. Existing placement/workspace/capsule/contract code remains generic; verify new enum passes through without prompt replay.

### QChat, watcher, fallback and analytics snippets

`packages/domain/src/qchat.ts`: add `"cursor"` to `QCHAT_PROVIDERS`, label map, settings help provider lists, handoff prompt provider lists and any complete provider records. Do not fabricate an account default model. Use provider default/auto selection only after that syntax is qualified, or require a live catalog model. Add both assistant and orchestrator/watcher settings in renderer `settings/harness-qchat.tsx`, `QChatPanel.tsx` and `qchat/model.ts`; CLI handoff allowlist and KSP `qchat`/`context` enums must agree. Preserve `models.provider_order` backup order and shared `ProviderCooldowns` behavior in daemon `qchat/service.ts`; native support and tool-free core support are independent.

`services/kairosd/src/qchat/command.ts` command branch:

```ts
// Resolve binary with providerProgram("cursor"), not providerProgram's old fallback.
[absoluteCursorAgent, "-p", "--trust", "--output-format", "stream-json",
 "--stream-partial-output", ...selectedModelArgs, "--", prompt]
```

This branch still needs the scoped instructions and explicit prompt-mode permission design. Never silently append `--force` just to avoid an approval. `store.ts` must recognize Cursor on restart. Reply parser selects the last `type:result`; require `is_error === false`, valid text and a successful process result. Handle structured error/refusal and empty output through existing fallback; never mistake `system`, `user`, `connection` or `retry` events for a reply. Live-line branch in `qchatLiveLines` uses `tool_call` subtype and `call_id`; for shell take `tool_call.shellToolCall.args.command`, other tool types get a bounded safe name. De-duplicate by call ID and do not echo prompt events as assistant text.

Usage branch reads the successful final result's camelCase `usage` numbers, validates finite nonnegative counts, keeps all cache categories and supplies total input once: `inputTokens + cacheReadTokens + cacheWriteTokens`. Stub fixture is 6/7/3/2 => total input 11, output 7. Do not reuse snake_case Claude usage keys or attribute Cursor's routed model to a different harness provider. `packages/analytics/src/{sessions,transcript}.ts`, daemon `usage-sessions.ts`, `reports/transcripts.ts` and analytics UI need the provider enum/label. Native usage/transcript source is **unknown**, not zero. `usage-limits.ts` and renderer limit maps must explicitly leave Cursor unsupported. Tool-free core agents (`core-agents/{settings,model-call,fallback}.ts`) should safely skip Cursor until their own schema-output call is qualified; do not route a terminal tool harness as a core model automatically.

### Terminal, lifecycle and restart gates

Add renderer reflow/prompt-placeholder cases and scheduler readiness cases from C6, using the proposed regex only with parsed-screen/model/footer guards. QChat final result is not a native TUI lifecycle source. No native conversation binding is established by this adapter; `own-rollout-identity.ts`, `ksp/status-drivers.ts`, `launch/restart.ts`, `launch/idle-exit.ts` and `hooks-off.ts` need explicit safe behavior. Do not announce startup idle as a finished turn or enable `--exit-when-done` until a real turn-end source exists. Native crash recovery should refuse ambiguous identity, never pick `--continue` as a fallback.

Ctrl+C at an idle/help screen says `Press Ctrl+C again to exit`; this is not proof of working-turn cancellation. `/quit` is an Exit menu item, but approval safety and exit code remain unqualified. Do not add restart interrupt/quit mappings without tests at a running tool and an open approval. Until then terminate through the generic host path and leave semantic pause/recovery unavailable.

The manifest-list assertion in `packages/providers/test/manifest.test.mjs` enumerates every manifest and will require adding the new Cursor entry (alongside the other lanes) during shared integration. Also import `cursorAdapter` from `@kairos/providers` in `conformance/test/seam-phase1-daemon.test.mjs` and add `cursor: cursorAdapter` to C2's `implementations` map. The quick gate currently fails there because that shared map omits Cursor. Update expected inventory, not evidence/thresholds. No shared test was changed by this lane.


## Full playbook checklist — honest completion state

Checked items indicate the stated qualification work, not acceptance of the whole native integration. Unchecked rows are open blockers; the coordinator owns shared integration and release.

### 1. Prepare

- [x] Create the provider's plan and evidence document (`docs/evidence/<provider>-native-integration-plan.md`) and record the request and success criteria. **Done: this document; C1–C7.**
- [x] Record the CLI version, OS, install path, and how the CLI updates itself. **Done: exact build, macOS, installed path, update help; C1.**
- [x] Ask which account or plan the owner has. Decide what can be tested live and what needs a local stub with a scratch `HOME`. **Done: task states account unconfirmed; all tests use scratch/stub, live QA remains open.**
- [x] Read the CLI's help and vendor docs. Mark each capability as tested, documented only, or unknown. **Done: help/subcommand inventory and docs redirect caveat; C1.**
### 2. Launch adapter

- [x] Add the adapter and a reviewed manifest entry with a closed version range. An unreviewed version must be refused with a clear message. **Done: gated pure adapter, closed numeric manifest plus exact hash gate; eight focused tests.**
- [x] Find the installed binary under the coordinator's own `PATH`, not only the user's shell. **Done: explicit cursor-agent resolution in owned binding; shared registry handoff.**
- [ ] Launch in a fresh managed worktree without stopping at a folder-trust or first-run question. **Blocked: stub first-run/trust exercised; managed context-link pipeline and login QA not integrated.**
- [x] Send the first prompt exactly once, including one that starts with a dash. **Done at CLI boundary: -- terminator preserves leading dash; stream emits prompt once. Managed workflow pending.**
- [ ] Resume the exact conversation without replaying the first prompt. **Partial: CLI exact UUID/updated link tested; native idle resume and checkpoint/no-replay not yet qualified.**
- [x] Map every permission mode, and reject flags that Kairos owns or has not reviewed. **Done as qualification: unsupported modes refuse, distinctions documented. Tool semantics remain gated.**
### 3. Instructions and project data

- [ ] Kairos rules and the task and agent IDs reach the model. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] User, project and task facts reach the model. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] The engineering or orchestrator contract, matching the agent's role, reaches the model. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] The user's global instructions reach the model from the provider's own global file. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [x] The repository's own instruction files still load beside the Kairos context. **Done at request-context boundary: distinct AGENTS/CLAUDE/mdc markers preserved; C4.**
- [ ] Context longer than the provider's size limit arrives whole, to its last line. **Blocked in managed workflow: cap measured and 130 KB mdc tail received; scoped runtime rule wiring pending.**
- [ ] A resumed agent gets the current context, and no outdated copy stays beside it. **Partial: scratch stable external mdc link refreshed with no old marker; managed lifecycle missing.**
- [ ] The live comparison against an existing provider passes, and real agents are seen following the rules. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
### 4. Status, messages and lifecycle

- [ ] Working, waiting for approval, asking a question, and idle each show correctly. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] The idle state at startup is not read as a finished turn. Test `--exit-when-done` several times: the reply must arrive before the session closes. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Typed and scheduled messages arrive exactly once. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Approval prompts are read in full, or marked as cut off, and can be answered from Kairos. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Pause, resume, terminate, crash and restart recovery work. Pausing never accepts an open approval. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
### 5. App and command line

- [ ] New Task, New Agent, relaunch and schedules offer the provider, with its real model and effort lists. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Name, icon and labels are right everywhere; no raw provider ID shows. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Settings covers sign-in state, permissions, provider order and the built-in prompt list. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] CLI commands, help and `docs/usage-cli.md` include the provider. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Every protocol schema that lists providers includes it. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
### 6. Kairos's own agents and usage

- [ ] QChat Orchestrator, app assistant, watcher and automatic backup switching work with the provider. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Internal model agents (placement, extraction, activity, contracts) either support it or safely skip it. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] Usage, limits and reports are attributed to it, and unknown values stay unknown. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
### 7. Terminal and phone

- [x] Every row of [Terminal, phone and message checks](#terminal-phone-and-message-checks) has a result at phone width. **Done: every row has an observed result or explicit device/live QA gap; C6.**
### 8. Verify and deliver

- [x] Every row of the [coverage matrix](#coverage-matrix) has evidence. **Done: complete coverage audit below, with blocked shared surfaces explicit.**
- [ ] Focused tests and `pnpm run ci:quick` pass, and another reviewer has checked the evidence. **Partial: focused checks pass; quick-CI result below; independent review awaits coordinator.**
- [ ] Live verification passes on the real CLI. See [Live verification and delivery](#live-verification-and-delivery). **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] The change is merged and installed, and a live agent from the installed app passes step 3 again. **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**
- [ ] New lessons are in the [corrections register](#corrections-and-lessons-register), and this document is mirrored and republished. See [Durable publication](#durable-publication). **Blocked: shared integration or live account/release validation pending; see wiring handoff and QA.**

## Coverage matrix

| Surface | Lane evidence / disposition |
|---|---|
| Adapter and manifest | Done C7: exact build/hash/OS gate, forbidden flags, explicit refusal for unknown capabilities. |
| Discovery and registration | Owned binding done; cursor-agent-only resolver. Shared export/runtime registry pending. |
| Workspace and capsule | Already generic in pipeline/project-workspace; Cursor enum/managed end-to-end launch pending. |
| Context and signed contracts | Already generic contract selection; BLOCKED on safe reserved rule-link materialization and real contract capture. |
| Instruction files and customizations | C4: repo markers/cap/symlink refresh measured; no tested global candidate loaded. Hooks/plugins customizations not fully qualified. |
| Protocol and codecs | Shared enum/schema/type generation handoff; no schema edited. |
| CLI and documentation | Evidence done; shared CLI prompt/resume/help/usage wiring pending. |
| Desktop launch and identity | Owned documented-only model catalog done; dynamic account catalog and shared menus/labels/icons pending. |
| Native accounts | C2 plus exact sources/limitations; real login/Keychain/QA and account wrappers pending. |
| Built-in prompt catalog | Proposed cursor-instructions constants and unavailable-until-wired entry; shared edit pending. |
| Folder trust | C2/C6 --trust tested, persists provider workspace-trusted marker; not an ephemeral-switch claim. |
| Permissions | C3 distinctions and invalid flags recorded; actual tool approval/reset semantics unavailable, adapter refuses. |
| Lifecycle and identity | Print init UUID verified; native hook/transcript identity/status unavailable. Process and heuristic only. |
| Prompt capture and activity | Initial print prompt once; 3 typed requests per PTY width; managed native capture bridge pending. |
| Scheduler | Generic delivery exists; Cursor parsed-screen readiness, once-only integration, deadline/lease tests pending. |
| Internal Kairos model agents | Not supported yet: shared tool-free fallback must skip Cursor safely. |
| QChat Orchestrator, Watcher and provider fallback | C3 protocol/reply/tool-line/usage verified against stub; exact shared command/parser/settings/fallback handoff above. |
| Analytics and reports | C3 prompt usage cache semantics measured; native transcripts/limits unknown. Shared attribution/enum edits pending. |
| Terminal and remote/mobile | C6 real node-pty 40/50/60/120; device/UI reflow/lease/approval checks explicitly open. |
| Attention and cleanup | Instruction blocker reported to coordinator and attention; native pause/quit/crash semantics not supported yet. |
| Documentation and discovery | This document and task raw evidence; main/mirrors/release publication belongs to coordinator. |

## Validation and live-login QA

- `pnpm install --offline --frozen-lockfile`: passed, lockfile unchanged; installed local dependency links only.
- `pnpm exec tsc -b packages/providers services/kairosd`: passed, including the new adapter/binding without editing index.ts.
- `node --test packages/providers/test/cursor.test.mjs`: 8 passed, 0 failed. Fixture-enabled spec tests are explicitly synthetic; they do not promote unknown manifest capabilities.
- `pnpm exec tsc -p apps/desktop/tsconfig.json --noEmit`: initial failure because terminal-state/remote-web declaration dependencies were not built; downstream missing-type errors were recorded in the session; no source change was needed.
- `pnpm exec tsc -b apps/desktop`: passed after building project references, including cursor-models.ts.
- `pnpm exec oxlint --deny-warnings packages/providers/src/cursor.ts services/kairosd/src/launch/cursor.ts apps/desktop/src/renderer/cursor-models.ts`: passed, no diagnostics.
- `node --test packages/providers/test/manifest.test.mjs`: 3 passed, 1 failed because its shared fixed inventory omits `cursor/macos`. Raw diff preserved in `manifest-suite.log`; no shared assertion was changed.
- `pnpm run ci:quick`: exit 1 after 292.361 seconds of execution (plus queue wait). Lint, typecheck, test-input build and renderer build passed. Conformance: 360 passed, 1 failed, 7 skipped; failure is C2, `no adapter implementation for provider cursor`, in the shared hardcoded `implementations` map. Later selected suites were not reached. Raw output: `ci-quick.log`. The snapshot preceded the final binary pre-probe guard; final owned build/lint/8-test checks were rerun after that guard (`validation.log`). No threshold/test/timeout was changed.
- Final owned checks and exit codes are preserved together in `validation.log`.

Human account QA after shared integration: sign in using provider-owned login; run account status without exposing profile/credentials; refresh real model catalog; test ask/default/plan/auto/force with read, edit, shell and explicit deny; resume an elevated conversation under a restricted mode; inspect full/narrow approvals and interrupt/pause/quit without accidentally accepting them; verify real checkpoint identity and native transcript/status; capture contracts/global instructions on first turn and resume; test phone rendering, keyboard handoff, quota/auth failure and watcher backup chain. Confirm a model reply arrives before idle exit. No installation or live account acceptance is claimed by this lane.

## Corrections for the shared playbook register

1. A scratch HOME does not isolate a macOS provider Keychain. Use an explicit memory credential store where supported, plus a fresh environment allowlist.
2. Colliding binary names need explicit provider programs: Cursor and Grok both use agent, and cursor is an IDE launcher.
3. A source bundle can contain an unused global-rule service. Actual marker delivery beats symbol discovery; neither tested Cursor global candidate loaded.
4. An added access root does not necessarily add its instruction files. Cursor --add-dir did not deliver external AGENTS.md.
5. Decode compressed Connect frames before declaring an oversize instruction absent. Cursor capped AGENTS at 100 KiB; 130 KB mdc arrived whole.
6. Cursor status misses env-only auth in this fixture. Presence checks and provider status need separate handling.
7. Prompt-stream cache accounting differs from raw turn-end totals: inputTokens excludes read/write cache in the observed fixture.
8. Current vendor URLs can redirect to another CLI. Pin local help/source and do not import successor documentation as this version's behavior.

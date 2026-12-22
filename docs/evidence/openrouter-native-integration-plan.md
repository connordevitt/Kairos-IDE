# OpenRouter (Ori CLI) Native Integration Plan and Evidence — KAI-344

Written 2026-12-21 (America/New_York). Status: **adapter, manifest, binding, model list and tests are written; Ori 0.20.3 is qualified against a local OpenRouter stand-in. The shared-file wiring was rehearsed in a scratch copy and is not on this branch. Nothing has run on a signed-in OpenRouter account.**

Process: [Kairos Provider Integration Playbook](../provider-integration-playbook.md). Sibling: [Antigravity](antigravity-native-integration-plan.md).

Request: qualify OpenRouter's official CLI, Ori, with its own agent (Ori Code), the other CLIs it can run through OpenRouter, and direct OpenRouter keys for Claude Code and Codex.

**Merge order:** `services/kairosd/src/launch/openrouter.ts` imports the adapter from `@kairos/providers`, as every binding does. Until the handoff's `index.ts` lines land, `tsc -b services/kairosd` fails on this branch, and `packages/providers/test/manifest.test.mjs` fails because its list of entries has no `openrouter/macos`. Merge this branch and the handoff together.

## Scope

- **Ori Code** (`ori ori-code`) is the new Kairos provider `openrouter`.
- **Other CLIs through Ori** (`ori claude`, `codex`, `grok`, `opencode`, `antigravity`): `throughOri` rewrites a finished launch. No Kairos option uses it yet.
- **Direct keys** for Claude Code and Codex: `openrouterDirect`. Documented by OpenRouter, not run live.
- The community `openrouter-cli` (Rust) is an API helper with no agent, so it is not a provider.
- macOS only.

## Design

| Concern | Ori Code 0.20 design |
|---|---|
| Version gate | `ori --version` prints JSON when piped; `data.version` `0.20.3+9e38eb1` reads as 0.20.3. One entry, `>=0.20.3 <0.20.4`. `ORI_DISABLE_AUTOUPDATER=1` is set (documented by the CLI, not tested) |
| Why a runner | Ori Code's TUI takes no first prompt and no instructions. It also works through a background server that outlives the pane and keeps the first launcher's environment. So the pane runs `ori-run.mjs`, a script Kairos writes into the runtime folder, with kairosd's own Node |
| What the runner does | Starts a private server on this conversation's own store and a private socket, creates the conversation with its instructions, model, effort and first prompt, shows the TUI on it, and stops the server when the TUI or the pane ends. If the runner itself is killed outright, `--until-idle` ends the server about 15 seconds after its work ends |
| Identity | Kairos assigns a UUID from the session and epoch. Resume names the recorded one |
| Store | `<Kairos support>/openrouter/<conversation id>`, in a 0700 folder, because Ori writes its files 0644. Not deleted yet: see Open decisions |
| Context | `createSession.instructions`, from an owner-only file. A resume keeps the first launch's copy, because Ori cannot replace it (`context_in_conversation`, as Codex) |
| First prompt | Kairos's plain form, `[text]` or `["--", text]`. It travels as JSON, so a leading dash is safe |
| Permissions | **Allow all only.** Ori Code never asks before a command or an edit. Every other mode is refused with that reason, never widened |
| Trust | No folder-trust question in a fresh repository |
| Status | The store's `state.json`: a turn is running; `ask_user` is a question; completed, cancelled and any other result end the turn |
| Prompt capture | The person's inputs from `state.json`, once each, with UUID-shaped event ids, since kairosd drops any other |
| Typed messages | Ready only when Ori's hint row shows between its two rules and the footer says neither `running` nor `parked` |
| Restart and pause | SIGTERM, with no typed keys. Esc can put the old prompt back in the box, and Enter in a question picks its first choice, so typing `/quit` is unsafe |
| After a stop mid-turn | Ori leaves the turn open and **continues it by itself** when reopened, so Kairos must send no "continue" note |

## Qualification record

Ori 0.20.3 (`9e38eb1`), Ori Code `0.1-9e38eb17`, macOS 26 (Darwin 25.6), scratch `HOME`, `ORI_TELEMETRY=0`, a dummy key and a local stand-in for the OpenRouter API. No real credential was read.

| Row | Finding | Result |
|---|---|---|
| O1 | Version is a JSON envelope. The first Ori Code run downloads a 126 MB binary into `~/.ori/code/bin` | Tested |
| O2 | Ori Code has no approval, sandbox, hook, trust, instructions or output-format flag | Tested (help) |
| O3 | `ori auth --json` signed out: exit 1, `data.authenticated: false`. An unauthenticated prompt fails with `ORI_CLI_OPENROUTER_CREDENTIAL_MISSING`. With only an exported key the TUI opens a sign-in menu; `ORI_FORCE_OPENROUTER_API_KEY=1` skips it | Tested |
| O4 | Prompt mode: answer on stdout, session line on stderr, exit 0. A leading dash needs `--` | Tested |
| O5 | A caller's UUID is accepted; the same id resumes with its history; an unknown id fails | Tested |
| O6 | Store layout: `sessions/<id>.json`, `threads/<thr>/{state.json,history.jsonl,usage.jsonl}` | Tested |
| O7 | Instructions of 240 KB arrived whole, once, as the first message; `PATCH` cannot change them | Tested |
| O8 | A shell command that wrote a file ran with no prompt | Tested |
| O9 | `ask_user` opens a numbered dialog with choice 1 marked, and is in `state.json` | Tested |
| O10 | Esc interrupts (`cancelled`). Before any reply it also restores the prompt as a draft | Tested |
| O11 | A SIGKILLed pane's tool still finished, and its server was alive minutes later. This is the reason for the runner | Tested |
| O12 | With a shared server, a second agent's tools saw the first agent's environment. Separate stores fix it | Tested |
| O13 | `ori <cli> [--model X] -- <args>` keeps every argument, the folder and the Kairos variables for all five CLIs. Claude's hooks survive in the merged `--settings`; Codex's hook and trust settings are kept | Tested with recorder stand-ins, not the real CLIs |
| O14 | With an exported key, five `OPENROUTER` variables are visible to the agent's shell commands. Treat the key as readable by the agent | Tested (count only) |
| O15 | Runner with real Ori: 120 KB of context, repository instructions, a dash prompt, model, effort and Kairos variables all reached the request; typed message sent; `/quit` exit 0; resume sent nothing by itself; SIGTERM 143 and SIGHUP 129; no process left | Tested |
| O16 | A real in-process kairosd and PTY host with real Ori, in the wired scratch copy: question shown as a question; pause, then resume in the same conversation in under a second with the question restored; a scheduled message ending in `@README.md` delivered | Tested |

## Instruction delivery check

- **Global file: `~/.ori/AGENTS.md`**; `~/.ori/CLAUDE.md` only when that is absent. Markers in `~/.ori/agent/AGENTS.md`, `~/.ori/code`, `~/AGENTS.md`, `~/.agents`, `~/.claude/CLAUDE.md`, `~/.codex`, `~/.config/ori` and `~/.gemini` did not reach the request. Not created on the real home.
- CLIs run through Ori read their own global files, not Ori's.
- **Repository files:** each folder from the Git root to the working folder, with `AGENTS.override.md` before `AGENTS.md` before `CLAUDE.md`. They load beside Kairos's context.
- **Size limit:** an instruction file is cut near 64 KiB with no notice. Kairos's context does not use a file, and has no such limit up to the 240 KB tested.
- **Refresh:** a resume re-sends changed `AGENTS.md` files. Kairos's own context is not refreshed (O7).
- Not done: the live comparison with another provider. It needs a sign-in.

## Terminal, phone and message checks

node-pty at 40, 46, 50, 60, 100, 140 and 200 columns. The phone itself was not tested.

| Check | Result |
|---|---|
| Screen buffer | Alternate screen, SGR mouse reports, `?2026` frames, kitty keyboard. The phone must load earlier output by wheel |
| Earlier output, rows that stay put | Not tested. The first row is a header (` ori   …path   ⌥R sessions`); two rules, the prompt and a footer stay at the bottom |
| Wrapping, short screens | Compact at 46 columns. The hint loses ` · / commands` at 40. The prompt stays at the bottom |
| Ready for input | The rule matched fresh and after a turn at 40, 46, 60, 100 and 200 columns |
| Empty box read as a draft | **Found in O16:** the hint is colored, not dim, so kairosd took it for a person's draft and never sent. One line in `input-draft.ts` fixes it |
| Sending | Paste, 400 ms, Enter was sent every time. While a turn runs, a message is queued as "Steering next" |
| Completion pop-ups | Trailing `/word`, `#word` and `!word` are sent as typed. Trailing `@word` picks a file; the space `bracketedPaste` already adds fixes it |
| Slash and shell commands | `/help` typed as keys opens the shortcuts overlay. `!cmd` has no shell mode and goes to the model as text |
| Open dialogs | The question dialog and the sign-in menu both have a default that Enter picks |
| Query replies | Sends OSC 10 and 11 color queries; stray replies were not tested |
| Quota and account errors | Not tested |

## Checklist

**1. Prepare:** done; which account and plan will be used is unknown.
**2. Launch adapter:** done, except that a launch in a managed worktree was seen only in the scratch copy (O16).
**3. Instructions:** done by stand-in, except the refresh on resume (not supported by Ori) and the live comparison (open).
**4. Status and lifecycle:** working, question, idle, messages, pause, resume and terminate done. Approvals: not supported, Ori has none. `--exit-when-done` and crash recovery inside kairosd: open.
**5. App and CLI:** in the handoff patch; compiled and unit-tested there, never seen on screen.
**6. Kairos's own agents and usage:** open; findings below.
**7. Terminal and phone:** the table above; the phone is open.
**8. Verify and deliver:** focused tests done. `pnpm run ci:quick` was not run: it cannot pass before the handoff lands. Reviewer, live run and install: open.

### Coverage matrix

| Surface | State |
|---|---|
| Adapter, manifest, folder trust | Done |
| Discovery, lifecycle, prompt capture, scheduler, permissions, desktop launch, labels | Handoff patch, rehearsed |
| Workspace, contracts, provider codecs | Already generic: O16 used the normal launch path and no codec changed |
| Built-in prompt catalog, CLI help and `docs/usage-cli.md` | Handoff notes |
| Native accounts | Handoff notes; signed-in output not seen |
| QChat, Watcher, internal model agents | Not wired; must skip `openrouter` |
| Analytics, limits, reports | Not wired; format known (O6) |
| Remote and mobile | Not tested |

## Prompt mode for QChat and the Watcher

`ori ori-code prompt --store jsonl:<dir> --session <uuid> -- "<text>"` answers in plain text and exits 0. There is no JSON or streaming output, no option to turn tools off, no permission flag and no trust question. Live tool lines and token counts would come from the store: `usage.jsonl` has input (cached tokens included), cached, output and reasoning tokens, and `cost_nano_usd`. Because it always runs tools without asking, **do not use it for the internal agents that must be tool-free.**

## Credentials

Ori looks, by its own help, in the workspace's `.ori/credentials.json`, `~/.ori/credentials.json`, `~/.openrouter/credentials.json`, its encrypted store (or the macOS keychain with `ORI_CREDENTIAL_STORAGE=protected`), `OPENROUTER_API_KEY`, a project dotenv file it asks about, and OIDC. Kairos should ask `ori auth --json` and read none of them.

kairosd does not pass `OPENROUTER_API_KEY` to agents, so the default is the saved `ori login`. To use a key instead, `oriKeyEnvironment({ secret_ref })` sets it and skips the menu.

### Direct OpenRouter keys

From OpenRouter's [Claude Code](https://openrouter.ai/docs/guides/coding-agents/claude-code-integration) and [Codex](https://openrouter.ai/docs/guides/coding-agents/codex-cli) guides, read 2026-12-21:

| CLI | Settings |
|---|---|
| Claude Code | `ANTHROPIC_BASE_URL=https://openrouter.ai/api` (no `/v1`), `ANTHROPIC_AUTH_TOKEN=<key>`, `ANTHROPIC_API_KEY` set but empty |
| Codex | `-c model_provider="kairos_openrouter"`, and for that provider `base_url="https://openrouter.ai/api/v1"`, `env_key="OPENROUTER_API_KEY"`, `wire_api="responses"` |

OpenRouter says that with `env_key` Codex does not load OpenRouter's model catalog, so non-OpenAI models show an "Unknown model" warning; its alternative is an `auth` command. Codex's reviewed argument list in Kairos must allow these `-c` keys first. Internal agents that call Claude Code or Codex can use the same settings.

## Shared-File Wiring Handoff

The full patch is `evidence/openrouter-shared-wiring.patch` in the KAI-344 task folder: 32 files, applies to base `1dd95167`. Then run `node packages/ksp/scripts/gen-schema-documents.mjs` and `node packages/ksp/scripts/gen-types.mjs`. In the scratch copy, with it applied, `tsc -b` and the desktop typecheck were clean, and these suites passed: all providers and KSP tests, and the affected kairosd, domain, CLI and desktop files.

| File | Change |
|---|---|
| `packages/providers/src/index.ts` | `export * from "./openrouter.js"; export * from "./openrouter-transcript.js";` |
| `packages/providers/src/launch-warnings.ts` | `openrouter: "OpenRouter (Ori)"` |
| `packages/providers/src/wait-reasons.ts` | `turn.completed`, `turn.cancelled`, `turn.failed` → `turn_end`; `wait.ask_user`, `wait.other` → `question` |
| `packages/domain/src/agent-permissions.ts` | `openrouter: ["bypass"]`, label "Allow all (Ori never asks)", help text |
| `packages/domain/src/{agent-fields,notifications,schedule/rules,schedule/timeline}.ts` | Labels from `--model` and `--effort`; name "OpenRouter"; both schedule lists. `promptArgs` is unchanged |
| `packages/ksp/schema/ksp/v1/context.schema.json` | `permissions.openrouter`: `["bypass"]`, and `null` in the update |
| `services/kairosd/src/launch/resolve-binary.ts` | Program `openrouter` → `ori`; install hint |
| `services/kairosd/src/launch/runtime.ts` | `openrouter: openrouterBinding({ supportDir, env, node })` |
| `services/kairosd/src/launch/own-rollout-identity.ts` | `openrouterResumedSessionId(...)` |
| `services/kairosd/src/ksp/{status-drivers,observations}.ts` | Add `openrouter` to the providers with a resumed id and with transcript prompts |
| `services/kairosd/src/schedule/deliver.ts`, `daemon.ts` | Signal `openrouter_prompt`: `waiting_input`, not a question, and `openrouterInputIsReady(screen)`; adapter registration |
| `services/kairosd/src/schedule/input-draft.ts` | Drop `/^Ask anything · @ .*$/` from the box text |
| `services/kairosd/src/core-agents/settings.ts`, `schedule/service.ts` | Setting `permissions.openrouter`, default `bypass`; known provider |
| `apps/cli/src/{bodies,cli}.ts` | Accept `--provider openrouter` and its `--prompt` |
| Desktop renderer | Profile "OpenRouter (Ori)", models from `openrouter-models.ts`, start `openrouter/auto`, icon, labels, chat, relaunch, walkthrough note |
| `packages/providers/test/manifest.test.mjs`, `packages/domain/test/schedule-rules.test.mjs` | The new provider in three expected lists |

Leave `openrouter` out of these on purpose:

- `launch/restart.ts` `INTERRUPT_KEYS`, `QUIT_KEYS` and `TURN_READERS`, and `idle-exit.ts` `QUIT_INPUT`: SIGTERM closes it cleanly, and it continues its own turn. A pause therefore reports `forced`, and a resume in the same instant can be refused once with "the host still runs this session".
- `APPROVAL_PROVIDERS`: it has no approvals.
- `QCHAT_PROVIDERS`, `models.provider_order`, `LIMIT_PROVIDERS`: not qualified.

Not in the patch, still to write:

- **Sign-in row** (`provider-scripts.json`, `provider-accounts.ts`, `accounts.rs`, `accounts_windows.rs`, `walkthrough/accounts.ts`, `bridge.ts`): log in with `ori login`; label "OpenRouter"; status script `command -v ori >/dev/null || exit 127; case "$(ori auth --json 2>/dev/null)" in *'"authenticated":true'*|*'"authenticated": true'*) a=login ;; *'"authenticated":false'*|*'"authenticated": false'*) a=none ;; *) exit 1 ;; esac; printf 'kairos-openrouter-auth=%s\n' "$a"`. The signed-in form is not verified.
- **Prompt catalog** (`builtin-prompts.ts`): "OpenRouter instructions": the same launch instructions, facts and contract, sent as the conversation's instructions, on a new conversation only.
- **CLI help, `docs/usage-cli.md` and the playbook's global-file table** (`~/.ori/AGENTS.md`).
- **Live model list** (`model-catalog.ts`): `https://openrouter.ai/api/v1/models` answers without a key.
- **Analytics**: read `usage.jsonl`; `data.model_step.purpose` separates the main steps from side requests.

## Open decisions

1. Offer a provider that can only run with Allow all? The patch does, says so in the sheet and the walkthrough, and starts it in that mode.
2. Telemetry: Ori has it, and `ORI_TELEMETRY=0` turns it off. The adapter leaves the user's own setting alone.
3. When to delete a finished conversation's store. Nothing deletes it now.

## Open live checks (need `ori login`)

1. A first launch in a new worktree, with the 126 MB download, and one with no sign-in.
2. The instruction delivery comparison with a working provider, after `~/.ori/AGENTS.md` exists.
3. Real models and efforts, a denied model, and a 402 or quota error on screen.
4. An MCP or other wait besides `ask_user`.
5. `--exit-when-done`, a crash, and a restart in mid-turn: the turn continues once.
6. On the phone: Show earlier output, sending, `@word`, and the question dialog.
7. `ori claude` and `ori codex` with the real CLIs, and both direct-key setups.

## Repeatable checks

- `pnpm exec tsc -b packages/providers && node --test packages/providers/test/openrouter.test.mjs`: 13 tests. The runner tests use a stand-in `ori`.

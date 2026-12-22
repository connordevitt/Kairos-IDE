# Grok Build CLI Native Integration Plan and Evidence — KAI-344

xAI's Grok Build CLI (`grok`) as a native Kairos agent on macOS. This lane wrote only Grok's own files; the shared files every provider touches are listed in [Shared-file wiring handoff](#shared-file-wiring-handoff). Steps follow the [provider playbook](../provider-integration-playbook.md).

**Where it stands (2026-12-21).** Launch, resume, permissions, status, prompts and message delivery work with the real `grok` 1.0.116 against a local API stub. **Nothing has been tested with a signed-in account.** Grok has two ways to run a session:

- **API-key route** (its guide says "shell route"): what every check below used.
- **Daemon route**: a background service that runs sessions for signed-in accounts. The guide says such a session has no transcript path, so the event log Kairos reads its status from may not exist there.

Kairos agents never inherit `XAI_API_KEY`, so most real agents will use a sign-in. **Do not offer Grok in the app until live checks L1 to L4 pass.** If the event log is missing, status falls back to "process running"; scheduled messages would then be held as not ready. Neither reports anything false.

## Decisions

| Choice | Why |
| --- | --- |
| Always run `grok`, never `agent` | xAI also installs an `agent` command, and Cursor's CLI uses the same name. On the test Mac `agent` was Cursor's. The version check also requires the word `grok`. |
| Kairos picks the session ID (`--session-id`) | The conversation is known before the first turn, with no hook. |
| Context goes in `--rules=<text>` | `--add-dir` is refused on the API-key route. Like Codex's instructions, the text is visible in the local process list. |
| A resume replaces the saved system prompt | Otherwise the old Kairos context stays and the new one is ignored (G7). |
| Status comes from `events.jsonl`; no hooks | Grok reads hooks only from the user's home or the worktree, and Kairos writes to neither. |
| `GROK_FOLDER_TRUST=0` | Trusts the worktree for one run and saves nothing. `--trust` would save it. |
| `GROK_PROMPT_SUGGESTIONS=0` | Grok otherwise draws a suggested prompt in its empty input box, which looks like a draft and costs a model call. |
| `GROK_DISABLE_AUTOUPDATER=1` | An update would leave the reviewed version range. |

## Files in this lane

`packages/providers/src/grok.ts`, `grok-transcript.ts`; `packages/providers/manifest/grok-macos-1.0.json` (range `>=1.0.116 <1.0.117`); `packages/providers/test/grok.test.mjs`, `grok-transcript.test.mjs`; `services/kairosd/src/launch/grok.ts`; `apps/desktop/src/renderer/grok-models.ts`.

`services/kairosd` does not compile until H1 exports the two provider modules, and `manifest.test.mjs` fails until its shipped-entry list names `grok/macos`. Merge this lane together with H1.

## Evidence

Real `grok 1.0.116 (d45bc0d81417)` in a terminal emulator (node-pty with xterm), scratch `HOME`, a made-up key and a local stub for xAI's API. The stub's replies are scripted, so this shows what the CLI does, not how a model behaves.

| ID | Check | Result |
| --- | --- | --- |
| G1 | Version and updates | `grok --version` prints `grok 1.0.116 (d45bc0d81417)`. Installed as `~/.local/bin/grok`, a link into `~/.grok/bin`. Updates itself unless told not to. |
| G2 | Launch arguments | The adapter's own arguments start one session. A first prompt starting with `-` arrives whole and once after `--`. A plain word could be read as a subcommand, so `--` is always sent. |
| G3 | Home and trust | `GROK_HOME` moves sessions, and `~/.grok` is not created. Without the trust switch a new folder stops at "Do you trust the contents of this directory?"; with it there is no question and no `trusted_folders.toml`. Trust also turns on the worktree's own Grok hooks and MCP servers. |
| G4 | Instruction files | See [Instruction delivery](#instruction-delivery). |
| G5 | Context size | 300 KB in `--rules` and 300 KB in `AGENTS.md` both arrived whole, first and last line checked. |
| G6 | Resume | `--resume <id>` continues the exact session and sends no first prompt again. |
| G7 | Resume refresh | A plain resume keeps the old `--rules` and ignores new ones, also with `--fork-session`. Giving Grok its own saved `system_prompt.txt` without the old rules, plus new `--rules`, leaves only the new text. Two resumes in a row each showed only the current context. |
| G8 | Permission modes | `default` asks for commands and edits, overriding a saved always-approve. `plan` refuses edits. `bypassPermissions` ran a command unasked. `auto` starts a reviewer. The TUI ignores `acceptEdits`, so Kairos sends `default --allow 'Edit(./**)'`: edits inside the worktree run, edits outside ask. |
| G9 | Claude settings leak | Grok also applies `~/.claude/settings.json` permissions. With Claude's `defaultMode` at `bypassPermissions`, a command ran unasked **even with `--permission-mode default`**. No flag or variable stops it; `/import-claude` in Grok does. The binding shows a warning on the agent. |
| G10 | Turn log | `~/.grok/sessions/<encoded folder>/<id>/events.jsonl` records turn start, steps and end. It holds no message text. |
| G11 | Approval | `permission_requested` stays last until answered. Key `4` rejects, and the turn ends as cancelled. |
| G12 | Question | `ask_user_question` starts, Grok approves it by itself, and it stays open until answered. |
| G13 | Other endings | Ctrl+C gives `cancelled`; an API error gives `error`. After SIGTERM or SIGKILL the log has no end; the next resume adds `interrupted` and returns to an empty prompt. SIGTERM at an approval records a denial, never an acceptance. |
| G14 | Prompts | `updates.jsonl` holds each typed prompt once, with its time and ID. A 60-line paste arrived whole. |
| G15 | Screen | Alternate screen with mouse reporting. `--no-alt-screen` still redraws in place, so it adds no scrollback. |
| G16 | Delivery | A bracketed paste, 400 ms, then Enter was sent in every run. |
| G17 | Phone widths | See [Terminal, phone and messages](#terminal-phone-and-messages). |
| G18 | Prompt mode | See [QChat and Watcher](#qchat-and-watcher). |
| G19 | End to end | Built adapter and binding, real CLI, 60 columns: launch, denied approval, idle, two resumes. Status, prompts and readiness were right at each step, and the system prompt held `CTX-ONE`, then only `CTX-TWO`, then only `CTX-THREE`. |

### Automated checks

| Where | Command | Result |
| --- | --- | --- |
| This branch, no shared change | `tsc -b packages/providers` | passes |
| This branch, no shared change | `node --test test/grok.test.mjs test/grok-transcript.test.mjs` in `packages/providers` | 19 of 19 pass |
| Scratch clone with the wiring | `tsc -b` and the full typecheck | pass |
| Scratch clone with the wiring | all `packages/providers` tests | 187 pass, 0 fail, 7 skipped (need a PTY host or Windows) |
| Scratch clone with the wiring | `packages/domain` tests | 335 of 336 passed; the one failure was a provider list in `schedule-rules.test.mjs`, updated since, and that file now passes |
| Scratch clone with the wiring | `apps/cli` tests | 218 pass, 0 fail, 10 skipped |
| Scratch clone with the wiring | kairosd Grok pipeline test, delivery, idle-exit, restart and settings tests | pass; the live restart test was skipped (needs a PTY host) |

Not run: `ci:quick`, any Rust build, and the installed app.

## Instruction delivery

A marker in each file was looked for in the request Grok sent.

| File | Reaches the model |
| --- | --- |
| `~/.grok/AGENTS.md` (Grok's own global file), `~/.grok/CLAUDE.md`, `~/.grok/rules/*.md` | yes |
| **`~/.claude/CLAUDE.md`** and `~/.cursor/AGENTS.md` | **yes, by default** |
| Worktree `AGENTS.md`, `CLAUDE.md`, `.grok/rules/*.md` | yes, when trusted |
| `~/.codex/AGENTS.md`, `~/.agents/AGENTS.md`, `~/AGENTS.md` | no |

- **Global file:** use `~/.grok/AGENTS.md` only if the text differs from `~/.claude/CLAUDE.md`. A user with that Claude file already has it in Grok, so a copy would arrive twice. No file was created.
- `GROK_CLAUDE_AGENTS_ENABLED=0` and `GROK_CURSOR_AGENTS_ENABLED=0` turn off the Claude and Cursor home files.
- Grok does not reread instruction files on a resume. Only the Kairos context is refreshed.
- Not tested: whether the context survives Grok's own compaction.

## Terminal, phone and messages

Checked at 100 to 110 columns and at 40, 46 and 60.

| Check | Result |
| --- | --- |
| Input box | Bordered box with `❯`, complete at 40 columns. The welcome screen's footer is cut there. |
| Reading back | Wheel reports scroll the transcript inside the app: three reports moved about one row at 46 columns. |
| Rows that stay fixed while scrolling | Top line (branch, folder, context use), the pinned prompt, `▲`/`▼` markers, input box, footer. "Show earlier output" must drop them. |
| Times | Prompts and first reply rows end with a time such as `7:13 PM` at the right edge. |
| Approval | Commands and paths are shortened when narrow (`/private/t…/new.txt`), so treat narrow approvals as cut off. |
| Draft | A draft fills the `❯` row and is read as not ready. |
| Paste ending in `@name` | Grok's file list takes the Enter. With the trailing space Kairos already adds, it was sent. |
| Paste ending in `/help`, or starting with `!` | Sent to the model as text. |
| Interrupt | Ctrl+C. Esc does not cancel. Ctrl+C at an empty prompt arms quit, so never send it twice. |
| Quit | `/quit` and Enter exits 0. |
| Not tested | Paste ending in `#word`; resizing during a turn; the phone app itself |

## QChat and Watcher

`grok --output-format streaming-json --permission-mode <mode> [--model M] [--effort E] --single=<prompt>`

- `-p "-dash"` fails; `--single=-dash` works.
- Lines: `available_commands`, `tool_call`, `tool_call_update`, `thought`, `text`, `usage`, `end`, `error`.
- A call that needs approval ends the run with `stopReason: "cancelled"` and **exit code 0**. The reason is on stderr. Read it as a failure.
- An API error gives an `error` line and exit 1. The default is 15 retries over up to 300 seconds, so set `GROK_MAX_RETRIES` low.
- `end.usage.input_tokens` leaves out cached tokens. In session files `inputTokens` includes them.
- Before enabling: check that Kairos commands and writes to task folders work in each mode. This was not tested.

## Sign-in

By file or variable name only; nothing was opened. Grok uses, in order: `auth.json` in `~/.grok` (or `$GROK_HOME`, or `GROK_AUTH_PATH`), then `XAI_API_KEY` or the older `GROK_CODE_XAI_API_KEY`. `config.toml` can hold per-model keys, a key helper command, or company sign-in. The guide documents no keychain use and no status command.

- Sign in: `grok login`; without a browser, `grok login --device-auth`. Sign out: `grok logout`.
- A signed-out launch goes straight to a sign-in screen and may open a browser.
- A key set only in a shell does not reach agents.

## Models

From the list built into the program: Grok 4.6 (low, medium, high, xhigh) and Grok 4.5 (low, medium, high), both starting at high. Signed out, `grok models` names 4.6 as the default. **Documented only**: an account may see a different list.

## Live checks still open

| ID | Check with a signed-in account |
| --- | --- |
| **L1** | **Does `events.jsonl` exist, with the same records, for a signed-in session?** If not, status needs another source. Candidates: `program_status` terminal reports (OSC 7501), or a Kairos hook the user installs. |
| L2 | Are `--session-id`, `--rules`, `--resume` and `--system-prompt-file` honoured? Ask the agent to quote its Kairos task ID after a launch and after a resume. Check that no background process outlives the pane. |
| L3 | Trust switch and all five permission modes, including real auto-review decisions, and whether `acceptEdits` now works by itself |
| L4 | `grok models` list and efforts, and the first-run and sign-in screens |
| L5 | `grok usage`: format of plan limits. On the API-key route it only says to run `/usage`. |
| L6 | Quota and expired sign-in: screen text and exit code |
| L7 | Side-by-side instruction check against an existing provider; exit-when-done several times; phone "Show earlier output" |

## Playbook checklist

| Step | State |
| --- | --- |
| 1. Prepare | done; the account or plan to test with is still to be named |
| 2. Launch adapter | done on the API-key route |
| 3. Instructions and data | context, size, repository files and resume refresh done against the stub; live comparison open (L2, L7) |
| 4. Status, messages, lifecycle | states, delivery and recovery done; answering approvals from Kairos needs H8; exit-when-done open (L7) |
| 5. App and command line | models file done; the rest is H6 and H7 |
| 6. Kairos's own agents and usage | prompt mode checked; code is H9 and H10 |
| 7. Terminal and phone | screen behaviour recorded; phone app open (L7) |
| 8. Verify and deliver | focused tests pass; `ci:quick`, second reviewer, live checks and install open |

## Shared-file wiring handoff

H1 to H5 were applied in a scratch clone, compiled and tested. The full patch, with the kairosd pipeline test, is `evidence/grok-wiring.patch` in the KAI-344 task folder. H6 to H10 are not applied anywhere; only H9's two parsers were run, on six captured outputs.

### H1. Providers package

`packages/providers/src/index.ts`:

```ts
export * from "./grok.js";
export * from "./grok-transcript.js";
```

`wait-reasons.ts`, plus `case "grok": return GROK_WAIT_REASONS;` in `waitReasonsFor`:

```ts
export const GROK_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  turn_ended: "turn_end",
  "turn_ended.cancelled": "turn_end",
  "turn_ended.error": "turn_end",
  "turn_ended.interrupted": "turn_end",
  "resume:idle": "turn_end",
  ask_user_question: "question",
});
```

`launch-warnings.ts` `PROVIDER_NAMES`: `grok: "Grok Build CLI"`.

Tests that list providers: add `"grok/macos"` in `manifest.test.mjs`; `wait-reasons.test.mjs` uses `"grok"` as its *unknown* provider, so pick another name there.

### H2. Permissions

`packages/domain/src/agent-permissions.ts`: add `"grok"` to `PERMISSION_PROVIDERS`, then:

```ts
// PROVIDER_PERMISSION_MODES
grok: ["ask", "acceptEdits", "plan", "auto", "bypass"],
// PERMISSION_LABELS
grok: { ask: "Ask", acceptEdits: "Accept edits", plan: "Plan", auto: "Auto-review", bypass: "Always approve" },
// PERMISSION_HELP
grok: {
  ask: "--permission-mode default: Grok asks before edits and before commands that are not read-only, overriding a saved default. Your saved allow rules, Claude Code's among them, still apply.",
  acceptEdits: "Asks as Ask does, but file edits inside the worktree run automatically (--allow 'Edit(./**)').",
  plan: "--permission-mode plan: Grok plans and does not edit files; commands can still ask.",
  auto: "--permission-mode auto: a reviewer model approves actions it judges safe; Grok asks about the rest.",
  bypass: "--permission-mode bypassPermissions: tools run without asking, except what your own deny rules block.",
},
```

- `services/kairosd/src/core-agents/settings.ts`: `"permissions.grok"` in the `CoreSettings` type, the defaults (`"ask"`), `PERMISSION_PROVIDERS` and `PERMISSION_KEYS`.
- `packages/ksp/schema/ksp/v1/context.schema.json`: an optional `permissions.grok` in both places that have `permissions.antigravity`, with the same values; then regenerate the types.
- `apps/desktop/src/renderer/api/core-agents.ts`: `"permissions.grok"?: PermissionMode;`
- `apps/desktop/src/renderer/settings/agents-permissions.tsx`: `grok: "Grok"`.
- `packages/domain/src/qchat.ts` settings help: a `permissions.grok` line.

### H3. Launch binding and binary

- `launch/runtime.ts`: `import { grokBinding } from "./grok.js";` and `grok: grokBinding({ env })`.
- `launch/resolve-binary.ts`: **no `PROGRAM` entry**, since the provider ID is the program name. Never map it to `agent`. `INSTALL_HINT`:

```ts
grok: (how) => `Install Grok Build${how} and run grok login once in a terminal, then launch again.`,
```

- `packages/domain/src/cli-install.ts` (Linux install; untested): `grok: "curl -fsSL https://x.ai/cli/install.sh | bash"`.

### H4. Pipeline: tell the binding which session resumes

`launch/pipeline.ts`: add `provider_session_id?: string | null` to the input of `ProviderBinding.prepare`, and pass it:

```ts
prepared = await binding.prepare({ ...key, cwd, options: payload.provider_options, ...(payload.resumed === true ? { provider_session_id: payload.provider_session_id ?? null } : {}) });
```

Without it a resumed agent keeps its first launch's context, and its header says so.

### H5. Status, messages and lifecycle

| File (`services/kairosd/src/`) | Change |
| --- | --- |
| `launch/own-rollout-identity.ts` | `row.provider === "grok" ? grokResumedSessionId(stored.argv, row.provider_session_id)` |
| `ksp/observations.ts`, `daemon.ts` | `grok: grokAdapter` in the adapter maps; `"grok"` in the prompt-capture provider check |
| `ksp/status-drivers.ts` | `"grok"` in the resumed-session check |
| `schedule/deliver.ts` | `"grok_prompt"` in `ReadinessSignal` and `readinessFor`; `grokInputBox` in `ReadinessReads`; same rule as `copilot_prompt` and `gemini_prompt` |
| `daemon.ts` | `grokInputBox: () => currentInput(grokInputIsReady)`; `"grok"` in the snapshot check and the draft check |
| `schedule/service.ts` | `"grok"` in `KNOWN_PROVIDERS` |
| `launch/idle-exit.ts` | `QUIT_INPUT`: `grok: "/quit"` |
| `launch/restart.ts` | `INTERRUPT_KEYS`: `grok: "\u0003"`; `QUIT_KEYS`: `grok: { text: "/quit", confirm: false, prompt_only: true }`; `TURN_READERS`: `grok: grokTurnState`; and in `transcriptPathFor`: |

```ts
if (c.provider === "grok") return grokTranscriptPath(c.provider_home ?? join(home, ".grok"), c.cwd, c.provider_session_id ?? grokSessionIdFor(c.session_id, c.runtime_epoch));
```

`packages/domain/src/schedule/rules.ts` and `apps/cli/src/bodies.ts`: add `"grok"` to the provider lists and names, and in both `promptArgs`:

```ts
if (provider === "grok") return ["--", text];
```

`schedule-rules.test.mjs` lists the schedulable providers; add `"grok"` twice.

### H6. Desktop app

`launch-options.ts`:

```ts
import { GROK_MODEL_CHOICES } from "./grok-models.js";
// LaunchProvider and LaunchProfile: | "grok"; also in isLaunchProfile and LAUNCH_PROFILE_ORDER
// LAUNCH_DEFAULTS.grok: ""   LAUNCH_FIELD_LABEL.grok: "Grok binary (absolute path)"   placeholder: "/absolute/path/to/grok"
grok: { label: "Grok", provider: "grok", storageKey: "grok", defaultField: LAUNCH_DEFAULTS.grok, fieldLabel: LAUNCH_FIELD_LABEL.grok }, // profile; copy antigravity's remaining fields
grok: GROK_MODEL_CHOICES,                                                                  // MODEL_CHOICES
grok: { efforts: [], prompt: true, note: "Sign in to Grok once (grok login). Models and limits follow your xAI plan." }, // PROFILE_CAPS
grok: { model: "grok-4.6", effort: "high" },                                               // LAUNCH_START
// modelFlags: "grok" uses --model and --effort, as claude and antigravity do
case "grok": {
  const first = picked.includePrompt ? prompt.trim() : "";
  return { ok: true, provider: "grok", options: { argv: flags, ...perms, ...(first === "" ? {} : { start_args: ["--", first] }) } };
}
```

- Label `"Grok"` in: `queue/agent-labels.ts` (`CLI_NAMES`, `MODEL_CLIS`), `chat/AgentTerminal.tsx` (`CHAT_PROVIDERS` and names), `usage-limits/model.ts` (`PROVIDER_LABELS`; short `"Gk"`), domain `notifications.ts` and `schedule/timeline.ts`.
- `"grok"` in the provider checks of `AgentPane.tsx`, `canvas/AgentColumn.tsx` and `settings/analytics/model.ts`.
- `chat/AgentTerminal.tsx` sends Esc to stop a turn. **Grok needs Ctrl+C.**
- `domain/src/agent-fields.ts`:

```ts
case "grok":
  return { cli: "grok", model: label(flagValue(argv, ["-m", "--model"])), effort: label(flagValue(argv, ["--effort", "--reasoning-effort"])) };
```

- `queue/icons.tsx` (a drawn mark, not xAI's logo; not yet seen on screen):

```tsx
if (p === "grok") return <Svg size={14} label="Grok"><path d="M3 13L13 3M12.5 8a4.5 4.5 0 0 1-6.6 4M3.5 8a4.5 4.5 0 0 1 6.6-4" /></Svg>;
```

- `terminal-chat.ts` and `terminal-reflow.ts`: Grok's tool rows start with `◆`, errors and dialogs with `┃`, and turns end with `Worked for …`.

### H7. Accounts, prompt list, command line and protocol

`provider-scripts.json` status script (presence only):

```sh
command -v grok >/dev/null 2>&1 || exit 127; if [ -s "${GROK_HOME:-$HOME/.grok}/auth.json" ]; then auth=login; elif [ -n "${XAI_API_KEY:-}" ]; then auth=shell; else auth=none; fi; printf 'kairos-grok-auth=%s\n' "$auth"
```

`provider-accounts.ts`: add `"grok"` to `AccountProvider`, label `"Grok"`, CLI `"grok"`, and:

```ts
if (provider === "grok") {
  if (result.exitCode !== 0) return { kind: "failed", reason: `Grok installation check failed (exit ${result.exitCode ?? "none"}).` };
  const found = /^kairos-grok-auth=(login|shell|none)$/m.exec(result.stdout)?.[1];
  if (found === "shell") return { kind: "signed-out", shellOnly: true };
  return found === undefined ? { kind: "unverified" } : { kind: found === "login" ? "signed-in" : "signed-out" };
}
```

- The app's `shellOnly` text names Gemini; give Grok its own: "XAI_API_KEY is set only in your shell, and agents don't receive it. Run grok login."
- `accounts.rs` and `accounts_windows.rs`: a `Grok` variant, ID and program `grok`, label `Grok`, login arguments `login`.
- Cluster nodes (`NODE_LOGIN`): `args: "login --device-auth"`, host `auth.x.ai`. Untested.
- `walkthrough/accounts.ts`, `Walkthrough.tsx`, `bridge.ts`: a Grok row, "xAI's Grok Build CLI, with your xAI account."
- `builtin-prompts.ts`:

```ts
active("grok-instructions", "Grok instructions", "Grok Build agents get the Kairos launch instructions, the scoped facts, and their role's signed contract in --rules, which Grok adds to the end of its own system prompt. On a resume Kairos hands Grok its saved system prompt back without the earlier rules, so only the current ones apply. Kairos does not yet run Grok for QChat or tool-free model calls.",
  "## Agent launches\n\n{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}"),
```

- `apps/cli/src/{cli,node,schedule}.ts` help text and `docs/usage-cli.md`; the provider-name pattern in `packages/context/src/placement/classify.ts`.
- Protocol schemas that list providers: `remote`, `analytics`, `qchat`, `approvals`, `capacity`, `context`, with their fixtures and generated types. Add Grok only where the feature is enabled.
- The playbook's global-file table: `~/.grok/AGENTS.md`; also reads `~/.claude/CLAUDE.md`.

### H8. Answering approvals from Kairos

Leave `"grok"` out of `APPROVAL_PROVIDERS` until its dialog has a tested reader. Layouts seen:

```text
┃  ›  <description>                             ┃  ›  Allow Edit to <path>?
┃  │ <command>                                  ┃  2 (○) Yes, allow edits in <dir>/ and memory for this session
┃  1 (○) Always allow: <prefix>                 ┃  3 (●) Yes
┃  3 (●) Yes, proceed                           ┃  4 (○) No, reject (type to add feedback)
┃  4 (○) No, reject (type to add feedback)
┃  5 (○) Never allow: <prefix>
┃    (○) Yes, and don't ask again for anything (always-approve mode)
```

The numbers skip and the options change, so choose by text. Never pick the unnumbered one. Only key `4` was tested.

### H9. QChat

Leave `"grok"` out of `QCHAT_PROVIDERS` until L1 to L3 pass. Then use the command under [QChat and Watcher](#qchat-and-watcher), with `GROK_MAX_RETRIES=2` and `GROK_DISABLE_AUTOUPDATER=1`. Suggested models: `grok-4.5` at low for the app assistant, `grok-4.6` at high for the Orchestrator. Parsers for `qchat/command.ts`:

```ts
export function grokReply(stdout: string, stderr: string, code: number | null): QChatReply {
  const events = jsonLines(stdout);
  const failed = events.findLast((e) => e["type"] === "error");
  const end = events.findLast((e) => e["type"] === "end");
  if (failed !== undefined || end === undefined || (code !== null && code !== 0)) {
    const detail = (typeof failed?.["message"] === "string" ? failed["message"] : "") || tail(stderr);
    return { ok: false, error: `Grok failed${exitWords(code)}${detail ? `: ${tail(detail)}` : "."}` };
  }
  // A headless run cannot ask, so a call that needs approval ends the turn as cancelled with exit 0.
  if (end["stopReason"] === "cancelled") return { ok: false, error: `Grok stopped: ${tail(stderr) || "a tool needed an approval that a chat turn cannot give."}` };
  // The reply is the text after the last tool call.
  const from = events.findLastIndex((e) => e["type"] === "tool_call" || e["type"] === "tool_call_update");
  const text = events.slice(from + 1).filter((e) => e["type"] === "text" && typeof e["data"] === "string").map((e) => e["data"]).join("").trim();
  return text === "" ? { ok: false, error: "Grok returned an empty reply." } : { ok: true, text: capped(text) };
}

function grokUsage(stdout: string): QChatTurnUsage | null {
  const end = jsonLines(stdout).findLast((e) => e["type"] === "end");
  const usage = record(end?.["usage"]);
  if (end === undefined || usage === null) return null;
  const turns = end["num_turns"];
  return {
    input: tokens(usage["input_tokens"]), output: tokens(usage["output_tokens"]), cached: tokens(usage["cache_read_input_tokens"]),
    model: Object.keys(record(end["modelUsage"]) ?? {})[0] ?? null, complete: true, costUsd: null,
    modelTurns: typeof turns === "number" && Number.isSafeInteger(turns) && turns >= 0 ? turns : null,
  };
}
```

Live lines (`qchatLiveLines`): `tool_call` with `rawInput.command` is `$ <command>`, any other `tool_call` is its `toolName`; `text` and `thought` carry `data` pieces to join; `error` carries `message`.

### H10. Usage and models

- Analytics: read `_x.ai/session/update` records whose `update.sessionUpdate` is `turn_completed` in `updates.jsonl`. `inputTokens` includes `cachedReadTokens`; `modelUsage` splits by model. It is absent if L1 fails.
- Plan limits (`usage-limits.ts`): no source until L5. Show unknown.
- Model catalog (`model-catalog.ts`): `grok models` prints `  * <id> (default)` and `  - <id>`, with no efforts. It exits 0 and prints a built-in list even when signed out ("You are not authenticated."), so ignore the list in that case.

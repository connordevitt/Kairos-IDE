# Google Antigravity CLI Native Integration Plan and Evidence — KAI-218

Written 2026-12-15 (America/New_York). Status: **Antigravity CLI 1.5.30 (`agy`) implemented and qualified against a local API stub. A live check waits for the maintainer's Google sign-in.**

Process: [Kairos Provider Integration Playbook](../provider-integration-playbook.md); sibling: [Gemini CLI](gemini-native-integration-plan.md). The qualification record is `<Kairos support>/tasks/KAI-218/evidence/antigravity-cli-qualification-2026-12-15.md` (rows B1-B20).

**Signed-in model check (2026-12-15):** the maintainer's account lists Gemini 4 Neon, Carbon and Hydrogen, three Orchestrator models (no effort setting), and Claude Opus 5.5 and Sonnet 5.5 (low to high). Gemini 4 Argon and Gemini 3.8 Flash are refused, so the launch sheets no longer offer them. The list is fixed in `antigravity-models.ts`; another account or plan may differ.

## Scope and decisions

- The maintainer (2026-12-15) asked to sign in to Antigravity from the app and to "replace everything". Read as: Antigravity takes Gemini CLI's place in the walkthrough and launch sheets. **This reading is an assumption.** Gemini CLI's adapter stays for running agents, the `kairos` CLI, schedules, and Code Assist, Vertex AI or API-key users.
- Kairos opens Antigravity's first-run setup but never answers it. The setup asks about terms and data use, and its data-use box starts ticked, so a person must choose.

## Design

| Concern | Antigravity CLI 1.5 design |
|---|---|
| Version gate | `agy --version` 1.5.30 to 1.6.0, on macOS: one reviewed manifest entry for 1.5 and one for 1.6.0 (KAI-305), which also passes `--no-server` and turns Shared Server and Agent View on Start off for the run |
| Sign-in | `agy login` in a Terminal window, then the first-run setup. Status is `agy login --status` plus the setup's completion flag; no credential or email is read into Kairos |
| Context | `<runtime_dir>/antigravity/AGENTS.md` through `--add-dir`. `agy` cuts a rule file at 24,000 bytes, so longer context continues in `antigravity-2` and so on |
| Trust | `--settings` `trustedWorkspaces` for this run: the worktree and Kairos's folders. The user's settings file is never written |
| Status | A `statusLine` command in `--settings` runs the shared hook client, which reports the state, the approval flag and the conversation ID. It replaces the user's own status line in Kairos agents. If the client fails its safety checks, the launch continues without status reports and says so |
| Questions and turn ends | The transcript. The status line shows a question as plain tool use, so an unanswered `ask_question` is reported from the transcript |
| Identity | `agy` picks the ID; the first status report binds it. Resume passes `--conversation <id>` |
| First prompt | `start_args ["-i", text]`; a leading "-" is safe |
| Permissions | ask, acceptEdits, plan, auto, bypass. Each sets the mode for the run, so a saved default does not leak in |
| Approvals | Command, edit and new-file prompts. "Always" is only the option that lasts for the conversation, never "Persist to settings.json" or "non-workspace access". A prompt with hidden rows or a cut file path is held from bulk approval |
| Typed messages | Schedules and agent messages wait for a finished turn and the empty prompt on screen, never an open question |
| Restart and idle exit | Esc interrupts; `/quit` exits 0. A turn the transcript leaves open counts as finished when the last status report was `idle`, unless it came in the last 10 seconds before an end Kairos saw (a recorded exit, its own stop marker or a watched host loss): SIGTERM makes `agy` report `idle` mid-turn. Known gap: `agy` exits 0 on a signal, so if the terminal host records that exit before a Mac shutdown ends it, auto-resume takes it for a normal quit. A planned shutdown avoids this, because Kairos suspends its agents first; the rest is a KAI-220 follow-up |
| Analytics | `PLANNER_RESPONSE` steps. Reported input leaves out cached tokens, so Kairos adds them |
| Usage limits | KAI-203's reader: `agy usage --json`, the Gemini models' limits. Not seen on a signed-in account yet |

## Not verified live

The screens after Google sign-in, `auto` mode's judgments, the `reviewing` state, subagents, web and MCP approval prompts, and plan limits. A turn that is cancelled or fails while the model is generating leaves no transcript line; the status line's `idle` covers it.

## Repeatable checks

- `node --test packages/providers/test/antigravity.test.mjs packages/domain/test/antigravity-fields.test.mjs packages/domain/test/approval-dialog.test.mjs packages/analytics/test/antigravity.test.mjs apps/cli/test/antigravity-launch.test.mjs apps/desktop/test/antigravity-surfaces.test.mjs services/kairosd/test/launch-antigravity.test.mjs` (run `pnpm exec tsc -b` first)
- The desktop Rust `accounts` tests through `pnpm run heavy`

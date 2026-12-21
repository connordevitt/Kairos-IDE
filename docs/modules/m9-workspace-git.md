# M9: Workspace and Git service

**Status:** Phase 1 contract, draft 2026-11-12 (KAI-023), revised 2026-11-15 for the D4 cold review (KAI-027), and amended 2026-11-26 (KAI-088) where the cleanup implementation fixed details: sections 2, 4.3, 6.3, 6.4, 7.3, and 13. The KAI-023 task's `evidence/d4-dispositions.md` maps every finding to its fix. No Kairos Git code exists. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Changes this file needs are in the KAI-023 task's `evidence/amendment-proposals.md`. The maintainer approved KAI023-AP1, AP2, AP5, and AP6, HR1 to HR3, and HR-D4-3 on 2026-11-15, and KAI-021 applies the master plan and outline text. AP7 was withdrawn in favor of KAI-022's AM4-02, which she also approved.

**Consumers.** Outline 1.7 builds worktree provisioning (the fragment `session.create` runs), ownership checks, the launch choice, and `workspace.inspect` from sections 3 to 7; `workspace.create`'s KSP exposure waits for a caller (section 7.1). Outline 2.5 hardens the journal kinds in section 6. Outline 3.7 reads `workspace.inspect` for diff review. Outline 5.1 builds `cleanup.preview` and `cleanup.execute` and their UI from section 7.3.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` is not tested before Phase P. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Limits policy.** Every numeric limit here is a provisional budget, re-baselined with evidence at outline 0.6 and 4.3 (master plan §8 decision register, "Limits policy" row). None is a hard product cap (the maintainer, 2026-11-06).

## 1. Purpose

M9 gives each agent its own Git worktree and branch, and it performs every repository mutation Kairos makes safely. It is the "isolated sessions, branches per agent session" of the MVP (B7).

Three rules carry the module:

1. **Immutable assignment.** The worktree path and branch recorded at creation never change. Another checkout means a new agent.
2. **Never guess.** Every Git mutation runs on the operation journal defined in [M5](m5-storage.md) section 6. Recovery resumes, compensates what it can prove it created, or stops for review.
3. **Never touch the primary checkout.** The user's own checkout is represented, never removed, and never rewritten.

**Sandbox boundary.** Worktrees isolate source changes. They do not isolate dependencies, ports, networks, or credentials. OS-level sandboxing of agent sessions is post-MVP and will be stated per platform when it lands. No Kairos document may claim that worktrees confine arbitrary agent commands.

## 2. Owned state

| State | Location | Phase |
|---|---|---|
| `repositories`, `workspaces`, `workspace_assignments` rows | `kairos.db`, tables in [M5](m5-storage.md) section 4.2; M9 owns their semantics | 1 |
| Linked worktrees | `<primary>/.worktrees/<task-slug>/agents/<agent-id>/` | 1 |
| Agent branches | `refs/heads/kairos/<task-slug>-<agent-id>` | 1 |
| Owner markers | `<worktree-admin-dir>/kairos-owner`, JSON, mode `0600` | 1 |
| Ignore entry | `/.worktrees/` in `<common-dir>/info/exclude`, added only when not already ignored | 1 |
| Trash | The Mac Trash (KAI-317). Cleanups before 2026-12-18 used `<primary>/.worktrees/.trash/<task-slug>/<agent-id>-<utc>/`, with `<agent-id>-<utc>.manifest.json` beside it; kairosd empties what is left there | 5, outline 5.1 (built 2026-11-26, KAI-088) |
| Archive refs | `refs/kairos/archive/<task-slug>/<agent-id>/<utc>-<plan-id>` (KAI023-AP1, approved 2026-11-15). The cleanup plan ID makes each name unique even within one second. **Amended 2026-11-26 (KAI-088):** the suffix was the `workspace.cleanup` operation ID, but preview names the ref and `plan_hash` pins it before that operation exists; the plan ID is the `cleanup.execute` operation's resource and is unique per preview | 5, outline 5.1 (built 2026-11-26) |
| Git operation kinds | Registered in [M5](m5-storage.md) section 6.5; recovery in section 6 here | 1 and 5 |
| Remote deletion opt-in | `repositories.remote_branch_delete`, 0 or 1, default 0 (migration `0009-repositories-remote-branch-delete`) | 5.1, pulled forward (KAI-088) |

`<primary>` is the repository's main worktree path, from `repositories.primary_path`. `<worktree-admin-dir>` is what `git rev-parse --path-format=absolute --git-dir` returns inside the worktree. M9 always asks Git for it and never derives it, because Git may suffix the admin directory name.

The marker lives in the admin directory, not the working tree, so it never shows in `git status` and agents never commit it. Tested on Git 2.50.1: the marker survived `git worktree move` (agent log, 21:33).

## 3. Layout and naming

### 3.1 Task slug

The slug is for readability only. Uniqueness comes from the agent ID.

1. Start from the task's `key` (for example `KAI-023`; [M8](m8-task-agent.md) section 3.1). If it is empty, use `task-` plus the first 12 hex digits of the task ID.
2. Lowercase it. Replace every character outside `[a-z0-9-]` with `-`. Collapse runs of `-`. Trim `-` from both ends. Truncate to 32 characters.
3. An empty result falls back to rule 1's `task-` form.

The slug is computed once at creation and stored in the path and branch. A task-key rekey or title change touches neither (immutable assignment).

### 3.2 Paths and branches

| Item | Shape | Example |
|---|---|---|
| Worktree | `<primary>/.worktrees/<task-slug>/agents/<agent-id>/` | `…/Kairos/.worktrees/kai-023/agents/e9d4bf2c-…/` |
| Branch | `kairos/<task-slug>-<agent-id>` | `kairos/kai-023-e9d4bf2c-…` |
| Base | The repository's `integration_ref` (default `refs/heads/main`), or an explicit base in `workspace.create` | `base_oid` recorded at creation |

This is Focus Queue's shape under Kairos's own branch prefix (master plan M9). The agent ID is the lowercase UUID. Every branch name passes `git check-ref-format --branch` before use; the example above passed on Git 2.50.1. Names below `<primary>` are ASCII by construction. The primary path itself is stored exactly as the OS's real path returned it, and compared byte for byte.

Kairos does not fetch before provisioning. The base is whatever the local `integration_ref` points at. Fetching is now an explicit user command (`kairos workspace fetch`, section 7.6); provisioning still never runs it. **Phase 1 accepts a stale base** (provisional answer to the section 12 question, D4K-M9-6): an agent may branch from a `main` that is days behind its remote. The consequence is visible, not hidden: `WorkspaceView.behind` counts commits the integration ref gained since `base_oid`, and the agent rebases or merges as its task requires. Fetching is a network action, so it waits for an explicit decision.

### 3.3 Cardinality

- An agent has exactly one workspace, for its whole life (`workspace_assignments` primary key `agent_id`).
- A linked workspace belongs to exactly one agent (`workspace_assignments` unique `workspace_id`).
- So one task maps to at most one linked worktree per agent `[MP]`. All of an agent's sessions, including resumed runtime generations, run in that one worktree.
- The primary checkout has a `workspaces` row with `kind = 'primary'` and no task. No agent is ever assigned it (HR2: A, the maintainer 2026-11-15). A failed provision fails the launch visibly instead.

**Each agent gets its own worktree; its sessions share it** (D4-M9-5; HR-D4-3: A, the maintainer 2026-11-15). The master plan says “Each agent session gets its own git worktree” (B7), “Every agent session receives its own git worktree” (M9), and “one worktree + one branch per agent session” (P1). The maintainer amended all three to this rule, and KAI-021 applies the text. The worktree belongs to the agent lineage: the agent's sessions and runtime generations share it. The basis is the master plan's own cardinality sentence, “one task maps to at most one linked worktree per agent”, which a worktree per session would break; M8's “Resume … starts a new runtime generation with the same task and agent IDs”, which must find the agent's uncommitted work; and outline 1.7's “one worktree per agent per task”. The D4 cold review (section 8) agrees.

**Conditions the reading depends on.**

1. **At most one live session per agent.** Otherwise two processes share one worktree. M9 requires it; [M8](m8-task-agent.md) and [M4](m4-ksp.md) `session.create` enforce it (D4-M4-8).
2. **A second isolated worktree in one task means a new agent**, never a new session.

**Folder workspaces** (the maintainer, 2026-12-21, KAI-327). The worktree rule above holds for agents launched with a worktree. An agent launched without one, the default in a project with no Git repository, gets a `workspaces` row of kind `folder`:

- **Row.** `repository_id`, `branch`, and `base_oid` are null, `immutable_path` is the folder's realpath, and the state is `ready` from the launch intent, with no `workspace.provision` operation. Migration `0032-folder-workspaces` allows the null repository for this kind only, and keeps paths unique only among `primary` and `linked` rows.
- **Assignment.** The same immutable one-agent row, so resume and relaunch return to the folder. The folder is not exclusive: other agents and the user may work there at once, with no isolation.
- **No Git.** Kairos never cleans up, trashes, purges, fetches, pushes, or diffs it. `cleanup.preview` leaves it out, `file.diff` answers `no_base`, and the remote rows (section 7.6) refuse `E_WORKSPACE_UNAVAILABLE`.
- **Missing folder.** A relaunch is refused with `E_WORKSPACE_UNAVAILABLE` until the folder is back; the row stays `ready`.
- It may be a repository's checkout (`worktree: false`). HR2, that no agent is assigned the `primary` row, still holds: the agent has its own folder row.

**Launch and relaunch** (D4-M9-1, D4-M9-2). `session.create` ([M4](m4-ksp.md) section 6.3) chooses the workspace; the client never sends a path.

| `session.create` names | Workspace |
|---|---|
| No `agent_id` (a new agent), launched without a worktree ([M8](m8-task-agent.md) section 3.5b) | A folder workspace (below) |
| No `agent_id` (a new agent), otherwise | Provision a new linked worktree for it in the repository below, at `base` or the repository's `integration_ref` |
| An existing `agent_id` whose workspace is `ready` (a relaunch) | Reuse it; no provisioning. Refused with `E_SPAWN_CONFLICT` while that agent has a live session (condition 1; [M4](m4-ksp.md) section 6.3) |
| An existing `agent_id` whose workspace is `provisioning` (its launch is still open, or in `review`) | Refused with `E_SPAWN_CONFLICT`. That launch's session is still `created` ([M8](m8-task-agent.md) section 6.2, row 1), which counts as live for condition 1 (NEW-M9-1). The retry after that launch ends gets the `ready` or `failed` row |
| An existing `agent_id` whose workspace is `failed`, `missing`, `trashed`, or `purged` | Refused with `E_WORKSPACE_UNAVAILABLE` and remediation. A `failed` provision ends that agent's workspace for good (section 5); the user creates a new agent |

On a relaunch, `repository_id` and `base` must be absent or equal the existing workspace's values; otherwise `E_INVALID_ARGUMENT`, so a relaunch never moves an agent to another worktree (immutable assignment; [M4](m4-ksp.md) section 6.3).

Relaunch after a failed launch is therefore `session.create` with the same `agent_id`, not `session.resume`. Resume continues a provider conversation, and a launch that failed before its spawn has none ([M1](m1-coordinator.md) section 8, `E_RESUME_NOT_AVAILABLE`). While none of the agent's launches ever ran, that relaunch starts from the newest recorded launch's `provider_options`, first prompt (`start_args`) included, and the caller's options win (KAI-233). Once any launch ran, a relaunch carries only what its caller sends, so a prompt is never repeated.

**Repository choice** for a new agent. `session.create` carries optional `repository_id` and `base` ([M4](m4-ksp.md) section 6.3):

- The project has one repository: it is used, and `repository_id` may be omitted.
- The project has several: `repository_id` is required; without it, `E_INVALID_ARGUMENT`.
- The project has none, such as Focus Queue's `Other` project: `E_INVALID_ARGUMENT`, with remediation to register a repository first (HR3: A, the maintainer 2026-11-15). M9 never assigns the primary checkout, and a scratch-directory workspace would need its own kind, cleanup rule, and journal kind, which no outline item schedules.
- `base` must resolve to a commit in that repository (`refOid`); otherwise `E_INVALID_ARGUMENT`.

## 4. Git invocation

Git mutations go through the Git CLI with structured arguments and NUL-delimited porcelain parsing, preserving user configuration, hooks, credential helpers, filters, LFS, and submodules `[MP]` (ECC ADR-006).

### 4.1 Rules

1. **No shell.** `execFile(gitPath, args, { cwd, env, timeout })`. Arguments are an array. Paths are absolute. Refs are fully qualified wherever the command accepts them. A name beginning with `-` is refused before Git runs.
2. **User configuration stays in force.** Kairos passes no `-c` overrides, so the user's Git config, hooks, credential helpers, filters, and LFS apply. Git children run in the **Git child environment** (section 4.2), plus `GIT_TERMINAL_PROMPT=0`, so a daemon never waits on a prompt. Reads also set `GIT_OPTIONAL_LOCKS=0`, so `git status` never takes the index lock an agent may need. The one other addition is the archive identity in `snapshot` (section 4.3).
3. **Parse porcelain only.** `worktree list --porcelain -z`, `status --porcelain=v2 -z`, and `for-each-ref` with `%00` separators. Human-readable output is never parsed.
4. **Classify by preflight and exit status, never by stderr text.** Git localizes messages. Before each mutation, M9 checks the preconditions it depends on (path absent, branch absent, worktree registered), so a failure's meaning comes from those checks and the exit code.
5. **Redact stderr.** Stderr passes through the log redactor. Only an exit code, an error class, and at most 2 KiB of redacted stderr reach logs or `recovery_payload`. Remote URLs with credentials are redacted.
6. **Never delete a Git lock file.** On `index.lock` or a ref `.lock`, retry with backoff from 100 ms for up to 5 s, then return `E_GIT_LOCKED`.
7. **One mutation per repository at a time.** `kairosd` holds a per-repository mutex, keyed by `common_dir`, across each mutation step. Reads run concurrently.
8. **Off the control loop.** Git runs in the blocking subprocess executor (master plan §5.4).

### 4.2 Version and binary

- `gitPath` is resolved when the services are installed and stored in configuration, because a LaunchAgent's `PATH` is minimal.
- **Git child environment** (D4-M9-4). launchd starts `kairosd` with a minimal environment, but hooks (husky, Node), `git-lfs`, and SSH credential helpers resolve through `PATH` and the agent socket. At install, and again when the user runs the settings action "Refresh Git environment", Kairos captures an allowlist from the user's login shell (`$SHELL -l -c env`, run once with a 10 s timeout): `PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `LC_CTYPE`, `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`, `GNUPGHOME`. It stores them in configuration, never in logs, with two limits (NEW-M9-2):
  - **Fill, never override, except `PATH`.** A captured variable is used only when `kairosd`'s own environment lacks it, so a value launchd provides wins. `PATH` is the exception, because launchd always sets a minimal one: Git children get the captured `PATH`, followed by any `kairosd` entries it lacks.
  - **`SSH_AUTH_SOCK` is never stored.** The launchd agent socket path changes at each login and reboot, so `kairosd` re-reads it from the login shell at each start, under the same 10 s timeout. If that read fails, Git children run without it, and SSH-backed hooks or LFS fail with Git's own error.

  Anything outside the allowlist, such as tokens a shell profile exports, is never captured (master plan §2.2). Whether launchd already gives a LaunchAgent `SSH_AUTH_SOCK` on current macOS is **not verified**; outline 1.7 checks it.
- Minimum Git 2.36 `[Proposed]`, for `worktree list -z` and `rev-parse --path-format`. The exact versions that introduced each flag are **not verified**; outline 1.7 confirms them. The development Mac has Git 2.50.1 (Apple Git-155).
- `kairosd` records `git version` in diagnostics at startup. An older or missing Git leaves Kairos running, refuses workspace operations with `E_GIT_UNSUPPORTED`, and fails launches that need a workspace with remediation (M9-C14).

### 4.3 Typed operations (`packages/git`)

| Operation | Git command | Notes |
|---|---|---|
| `repoInfo(path)` | `rev-parse --path-format=absolute --show-toplevel --git-common-dir --git-dir`, then `rev-parse --verify HEAD` | A bare repository is refused with `E_REPO_UNSUPPORTED` in Phase 1 |
| `worktreeList(repo)` | `worktree list --porcelain -z` | Returns path, HEAD, branch or detached, locked, prunable |
| `refOid(ref)` | `rev-parse --verify --quiet <ref>^{commit}` | Null when absent |
| `isIgnored(repo, rel)` | `check-ignore -q -- <rel>` | |
| `worktreeAdd(repo, path, branch, baseOid)` | `worktree add -b <branch> <path> <baseOid>` | `-b` refuses an existing branch, so it never clobbers one (tested on 2.50.1). `-B` and `--force` are never used. |
| `status(path)` | `status --porcelain=v2 -z --untracked-files=all --branch` | Counts staged, unstaged, untracked, and conflicted entries |
| `aheadBehind(oid, ref)` | `rev-list --left-right --count <oid>...<ref>` | |
| `isMerged(oid, ref)` | `merge-base --is-ancestor <oid> <ref>` | A squash merge reads as unmerged. That errs toward keeping work. |
| `isIntegrated(oid, targets)` | Per target: `merge-base --is-ancestor`; else `cherry <target> <oid>` with every line `-`; else `merge-tree --write-tree --no-messages <target> <oid>` whose tree equals `<target>^{tree}` | Cleanup's merged test (plan.md decision, 2026-11-26; Focus Queue `TaskWorktreeManager.isIntegrated`). Returns `via`: `ancestor`, `cherry`, or `merge-tree`. `merge-tree --write-tree` needs Git 2.38; on an older Git that check fails and the branch reads as unintegrated, which keeps work. It writes only unreachable objects, never a ref |
| `fingerprint(path)` | `status --porcelain=v2 -z --untracked-files=all --branch`, plus SHA-256 of each changed or untracked path's bytes | The dirty-state hash (section 7.3). Branch-name headers are left out, so `detach` does not change it |
| `hasSubmodules(path)` | `ls-files --stage -z` (a `160000` gitlink), or a `modules` directory in the admin directory | `R_SUBMODULES` before `worktreeMove` would refuse |
| `snapshot(path)` | Copy the index to a temp file; with `GIT_INDEX_FILE` set to it: `add -A`, `write-tree`; then `commit-tree <tree> -p HEAD -m <message>` | Captures tracked edits and untracked, non-ignored files without touching the worktree or its index (tested on 2.50.1). `commit-tree` needs an identity, and a machine may have none (D4-M9-14, D4K-M9-1). The archive commit always uses a fixed identity through environment variables, not `-c`: `GIT_AUTHOR_NAME` and `GIT_COMMITTER_NAME` `Kairos archive`, `GIT_AUTHOR_EMAIL` and `GIT_COMMITTER_EMAIL` `kairos-archive@localhost`. An archive is Kairos's record, so it never claims the user's name. |
| `createRef(ref, oid)` | `update-ref <ref> <oid> <zero-oid>` | Create-only compare-and-swap; `updateRef(ref, new, old)` is the general form. A preflight read classifies a moved ref as `E_GIT_FAILED` with `error_class: "ref_moved"` before Git runs |
| `deleteBranch(branch, oid)` | `update-ref -d refs/heads/<branch> <oid>` | Compare-and-swap. **Precondition: no worktree has the branch checked out.** Git does not check this: on 2.50.1 it deleted a branch checked out in another worktree (agent log, 21:33). |
| `worktreeMove(from, to)` | `worktree move <from> <to>` | Works on a dirty worktree (tested). Git refuses locked worktrees and worktrees with submodules. Preflight: `from` registered and unlocked, `to` absent; creates `to`'s parent |
| `detach(path)` | `checkout --detach` | Same commit, so no file changes, even when dirty (tested) |
| `worktreeRemove(path)` | `worktree remove --force <path>`, then `worktree prune` | Purge only (section 6.4) |
| `fetchRemote(repo, remote)` (`remote.ts`) | `fetch --quiet --prune --no-tags <remote>` | Reports created, updated, and pruned `refs/remotes/<remote>/` refs (section 7.6) |
| `pushBranch(repo, branch, remote)` | `push --porcelain --set-upstream <remote> refs/heads/<b>:refs/heads/<b>` | `kairos/...` only; no `+`, no force flag (section 7.6) |
| `remoteHead(repo, remote, branch)` | `ls-remote --heads <remote> refs/heads/<b>` | The remote's current commit, or null |
| `deleteRemoteBranch(repo, ...)` | `push --porcelain --force-with-lease=refs/heads/<b>:<expected> <remote> :refs/heads/<b>` | Opt-in, integrated, and lease-checked first (section 7.6) |
| `Gh.requireAuth`, `prView`, `prCreate` (`gh.ts`) | `gh auth status`; `gh pr list --head=<b> --state=all --json=...`; `gh pr create --base=<base> --head=<b> --title=<t> --body-file=-` | Output parsed only from `--json`; the body rides on stdin |

Timeouts `[Proposed]`: 10 s for reads, 300 s for `worktreeAdd` (large checkouts, LFS smudge, hooks), and 30 s for the rest. On a timeout, `kairosd` sends the Git child `SIGTERM` and runs the kind's recovery handler at once, exactly as after a restart. A slow `worktreeAdd` holds the repository's mutex (rule 7) for up to 300 s, so another launch in that repository waits behind it (D4-M9-13). M9-C17 measures that wait as part of the P1 launch budget.

## 5. Workspace states

| State | Meaning |
|---|---|
| `provisioning` | Row and intent committed; the worktree may not exist yet |
| `ready` | Worktree registered at the recorded path, on the recorded branch, with a matching marker |
| `missing` | The recorded path is gone or no longer a registered worktree. Never recreated over (master plan §5.1). |
| `trashed` | Moved into `.worktrees/.trash` by a cleanup before KAI-317. The trash path is in `workspaces.trash_path`. New cleanups never use it. |
| `purged` | Removed by cleanup (section 6.4). It returns to `ready` when its task goes back to the queue and its work was not integrated |
| `failed` | Provisioning did not complete and was compensated or never started. Terminal: the agent's assignment is immutable, so that agent never launches again; the user creates a new agent (section 3.3). |

| From | To | Trigger |
|---|---|---|
| `provisioning` | `ready`, `failed` | `workspace.provision` ends `applied`, or `failed` or `compensated` |
| `ready` | `missing` | Ownership check O1 or O3 fails at inspect or at startup step 7 |
| `missing` | `ready` | Repair, a later-phase operation (section 13) |
| `ready` | `trashed` | `workspace.cleanup` ends `applied` |
| `trashed` | `purged` | `workspace.purge` ends `applied` |
| `ready` | `purged` | `workspace.cleanup` with step `remove_worktree` ends `applied` (KAI-189: integrated and clean) |

No other transition exists. A primary workspace moves only between `ready` and `missing`.

## 6. Operation kinds

The journal, its phases, and the restart rule are defined once, in [M5](m5-storage.md) section 6. **Incomplete operations resume, compensate, or stop for human review. Recovery never guesses and never starts a duplicate agent.** This section defines only the Git kinds' steps and recovery tables. Each table is total over what recovery can observe; every unlisted combination goes to `review`. **Rows are evaluated top to bottom, and the first matching row wins** (D4-M9-3).

Before recovery inspects any worktree, it waits up to 30 s for that worktree's admin `index.lock` and the relevant ref `.lock` files to disappear. Killing `kairosd` does not kill a Git child already running, which may finish after the crash. Locks that persist past 30 s send the operation to `review`.

### 6.1 Ownership checks

Every mutation of a linked worktree, and every recovery action, first runs these. Any failure refuses the mutation with `E_OWNERSHIP` and changes nothing.

| # | Check |
|---|---|
| O1 | The real path of the worktree equals `immutable_path`, byte for byte (`trash_path` for a trashed workspace) |
| O2 | The `workspaces` row is `kind = 'linked'`, and its state allows the operation |
| O3 | `worktree list --porcelain -z` from the common directory lists that path |
| O4 | The listed entry's branch is the recorded branch, or detached at the recorded tip after the `detach` step |
| O5 | The owner marker exists and its `workspace_id` and `install_id` match. A restore that issues a fresh device identity (master plan M7) fails O5 for every worktree; outline 5.5's restore drill adds a re-binding step to the repair tool (section 13, D4-M9-12). |
| O6 | The path is not `repositories.primary_path`, and Git reports a `--git-dir` different from `--git-common-dir` there |

### 6.2 `workspace.provision`

Runs inside the P1 launch, as a child of `agent.launch` ([M5](m5-storage.md) section 6.5). The intent transaction already holds the `workspaces` row (`provisioning`) and the assignment. `recovery_payload` holds `repository_id`, `common_dir`, `path`, `branch`, `base_oid`, `agent_id`, `task_id`, and two facts checked just before `worktree_add`: `path_preexisted: false` and `branch_preexisted: false`.

| Step | Action | Idempotent because |
|---|---|---|
| `exclude` | If `.worktrees/` is not ignored, append `/.worktrees/` to `<common-dir>/info/exclude` | Checks before appending |
| `worktree_add` | Check path and branch are absent, then `worktreeAdd` | The precheck refuses a second run |
| `marker` | Write the owner marker by temp file and rename | Rewrites identical content |

On success, one transaction sets the workspace `ready` and the operation `applied`, with an event.

**Recovery.** `intended` means no step ran, not even `exclude`, because each step commits `applying` first ([M5](m5-storage.md) section 6.3 rule 2).

| Phase and step | Observed | Action | End |
|---|---|---|---|
| `intended` | Anything | Nothing ran. Leave any path or branch that now exists; it is not ours. | `failed` |
| `applying` `exclude` | Anything | The ignore line is harmless and shared by every worktree; keep it. | `failed` |
| `applying` `worktree_add` | Path and branch both absent | Git never ran | `failed` |
| `applying` `worktree_add` | Path registered on the branch, branch at `base_oid`, no marker | Git finished after the crash. Resume: write the marker. | `applied`; workspace `ready` |
| `applying` `worktree_add` | Path exists but is unregistered | Never delete files. Leave the path. | `review` |
| `applying` `worktree_add` | Branch at `base_oid`, path absent, branch checked out nowhere | Compensate: `deleteBranch(branch, base_oid)` | `compensated` |
| `applying` `worktree_add` | Branch at another commit, or path registered on another branch | Someone else acted | `review` |
| `applying` `marker` | O1, O3, O4 pass; marker missing or ours | Resume: write the marker | `applied` |
| `applying` `marker` | Marker names another workspace or install | | `review` |
| `compensating` | Branch absent | Compensation finished | `compensated` |
| `compensating` | Branch at `base_oid`, checked out nowhere | Resume the delete | `compensated` |

A provisioned workspace stays assigned to its agent even when the spawn fails, so an explicit relaunch through `session.create` with the same `agent_id` reuses it (section 3.3). A workspace whose provisioning ended `failed` or `compensated` is `failed` for good, and the parent `agent.launch` fails the session with remediation ([M5](m5-storage.md) section 6.5). The spawn itself never resumes ([M5](m5-storage.md) section 6.4; [M1](m1-coordinator.md) section 7 rows 13 to 16).

### 6.3 `cleanup.execute` and `workspace.cleanup`

`cleanup.execute` is the parent operation, keyed by the plan ID and carrying the command ID. Each workspace in the plan gets a `workspace.cleanup` child. `recovery_payload` records the preview item: path, branch, `head_oid`, the dirty-state hash, `merged`, the planned steps, the archive ref, the trash path, and the sessions to end.

Order per item, from P9: archive first, then remove or trash, then delete merged branches. Each item has a **disposal** (KAI-189, section 6.4): `remove` when its work is integrated and the worktree has no uncommitted or untracked changes, else `trash`.

| Step | When planned | Action |
|---|---|---|
| `archive` | Worktree dirty, or the branch tip is not an ancestor of an integration target | `snapshot` if dirty, else use `head_oid`; record the oid in `recovery_payload` (a snapshot's oid is committed before the ref); `createRef(archive_ref, oid)` |
| `remove_worktree` | Disposal `remove` (KAI-189) | Re-check ownership, `head_oid`, the dirty hash, the archive ref when planned, and integration; then `worktreeRemove(path)` (`worktree remove --force`, then `worktree prune`). No trash path and no manifest |
| `move_to_trash` | Disposal `trash` | `worktreeMove(path, trash_path)`; write the manifest beside the trash entry |
| `detach` | Disposal `trash`, branch integrated and not claimed | `detach(trash_path)` |
| `delete_branch` | Branch integrated and not claimed | Confirm the branch is still at `head_oid`, no worktree has it checked out, and it is still integrated, then `deleteBranch(branch, head_oid)` |
| `delete_remote_branch` | `delete_branch` planned, the repository opted in (HR1: C), `origin` exists, and `refs/remotes/origin/<branch>` resolves | Not a child step: after the parent commits, `afterLocalRetire` hands each item with `branch_deleted: true` to `deleteIntegrated` (section 7.6), which re-reads the opt-in and leases at the remote-tracking oid. It runs in the background, so the response and startup recovery never wait on the network |
| `end_sessions` | Always | Row-only, in the child's finishing transaction: set `sessions.ended` to `workspace_trashed` ([M8](m8-task-agent.md)) on each session of the workspace with no end recorded, with a `session.ended` event (P9 step 1, "sessions to mark ended"; D4-M9-9). A later relaunch through `session.create` gets `E_WORKSPACE_UNAVAILABLE` (tested). A `session.resume` that passes its own checks meets the same workspace check; one that fails them gets `E_RESUME_NOT_AVAILABLE` first (not tested here). |

An unintegrated branch is archived and kept; only integrated branches are deleted `[MP]`. **Integrated** (plan.md decision, 2026-11-26) is `isIntegrated` against the integration targets: the repository's local `integration_ref` and its remote-tracking copy on `origin` (`refs/remotes/origin/<integration branch>`, as the last fetch left it: an explicit `workspace.fetch`, or since KAI-189 the automatic cleanup's own fetch below; a manual preview never fetches, and a target that does not resolve is skipped). A branch integrated only by patch or tree (a rebase, cherry-pick, or squash merge) is also archived before deletion, so every pre-cleanup commit stays reachable from a ref (M9-C13). A branch another live workspace row names, or that another worktree has checked out, is **claimed**: it is kept (`branch_kept: "claimed"`) and its worktree is still removed or trashed. Ignored files are not archived. A removed worktree loses them at once. For a trashed one, build output (`node_modules`, `dist`, `target` and the like) is deleted first and other ignored files go to the Trash with it. An agent that left its own branch (it switched, or detached `HEAD`; check O4) is cleaned by what it holds, and its own branch is never deleted.

**Fetch first** (KAI-189). The automatic cleanup (section 7.3 rule 7: the task trigger and the sweep) calls the runtime's `refresh(repository)` hook once per repository before judging integration. `daemon.ts` wires it to the remote source's `refreshIntegration`: `fetch --prune origin` under the repository mutex, with the existing network timeout. A repository with no `origin`, or one that cannot be reached, is traced (`cleanup.fetch_skipped`) and judged against its local refs. A manual `cleanup.preview` stays read-only and never fetches.

**Integration targets and remote follow-up** (lane seam, KAI-088). kairosd's cleanup runtime takes three hooks, wired in `daemon.ts` to the remote source (section 7.6): `integrationTargets(repository)` adds `refs/remotes/origin/<integration branch>`; `remoteStep(repository, branch)` decides whether the preview plans `delete_remote_branch`; and `afterLocalRetire(result)` runs after the parent commits with each trashed item (`branch`, `head_oid`, `merged`, `integrated_via`, `branch_deleted`) and queues the opt-in remote deletion.

**Recovery.** Cleanup resumes forward, because the user approved the plan and finishing is the safe direction. Every step re-checks its preconditions first.

| Step | Observed | Action |
|---|---|---|
| Any | Ownership check fails, or `head_oid` or the dirty hash differs from the payload | `review` |
| `archive` | Archive ref at the recorded oid | Step done |
| `archive` | Archive ref absent; worktree unchanged since preview | Redo the step |
| `archive` | Archive ref at another oid | `review` |
| `remove_worktree` | Worktree present and registered | Redo the step (its re-checks run first) |
| `remove_worktree` | Path absent and unregistered | Step done |
| `remove_worktree` | Anything else | `review` |
| `move_to_trash` | Source present, destination absent | Redo the move |
| `move_to_trash` | Source absent; destination registered with our marker | Step done |
| `move_to_trash` | Both present, or neither | `review` |
| `detach` | Detached at `head_oid` | Step done |
| `detach` | On the branch at `head_oid` | Redo the step |
| `delete_branch` | Branch absent | Step done |
| `delete_branch` | Branch at `head_oid`, merged, checked out nowhere | Redo the delete |
| `delete_branch` | Branch moved | Someone committed; `review` |
| `end_sessions` | Sessions not yet marked ended | It has no crash window of its own: it commits only with the child's finishing transaction, so this state means that transaction never committed. Recovery runs it again in that transaction once the earlier steps are confirmed done (NEW-M9-3) |

When every step is done, the child ends `applied` and the workspace becomes `trashed` (disposal `trash`) or `purged` with no trash path (disposal `remove`). The parent ends when every child is terminal or in `review`: it ends `applied` with its receipt, which lists each item as `done`, `skipped`, or `review`. A child in `review` does not move the parent to `review` here, unlike [M5](m5-storage.md) section 6.3 rule 5, because the response must report the other items; the child's own `review` still blocks its workspace.

Recovery waits up to 30 s for the worktree's `index.lock` and `HEAD.lock`, the branch's ref lock, and `packed-refs.lock` before inspecting, then sends the child to `review` (section 6). Tested: a kill before and after each step's external action (`remove_worktree` included), before the child's finishing transaction, and before the parent's, each recovered on a new runtime to the same end state (`services/kairosd/test/cleanup.test.mjs`).

### 6.4 Worktree rule on task completion, and `workspace.purge`

**The rule** (the maintainer, 2026-12-18, KAI-317; replaces KAI-189's 48-hour hold and 5-day trash). A redundant copy costs more than deleting work that Git already holds.

1. A task is **finished** when it is `resolved`, `cancelled` or archived. Each of its linked worktrees is cleaned at once, integrated or not.
2. **No uncommitted or untracked changes:** `remove_worktree`. Integrated work also loses its branch, unless claimed. Unintegrated commits stay on the branch and under an archive ref.
3. **Uncommitted or untracked changes:** they are committed to the archive ref first, build output is deleted, and the folder goes to the Mac Trash through `/usr/bin/trash`. macOS empties the Trash as the user set it to. Where there is no Trash, or it refuses, the folder is removed, because the archive ref holds the work.
4. The workspace goes straight to `purged`. Kairos keeps no trash of its own.
5. **Back in the queue.** When the task is reopened or unarchived, kairosd restores each worktree that this rule removed with unintegrated work: the same path, the branch it was on at its commit, and the archived changes as uncommitted again. Integrated, unchanged work has nothing to restore. A worktree removed by a manual `cleanup.execute` is not restored.
6. **Worktrees without a row.** A worktree under `.worktrees/<task-slug>/` that no workspace row names (an agent's own integration checkout) goes by the same rule when its task is finished and no session of the task runs. Its branch is kept.
7. **Idle sessions.** A finished task's agent that sits in `waiting_input` (a turn ended) in a ready linked worktree is an idle-exit candidate (`launch.idle_candidates`, `source: "task_closed"`, 0 minutes; [M8](m8-task-agent.md), KAI-156's IdleExitWatcher). The watcher types the provider's own quit only after re-reading the session at the same revision and still `waiting_input`, so a session mid-turn (`running`, `waiting_approval`, `blocked`) is never ended; typed input within the last minute and a pending agent message also defer it. An open question no longer blocks the exit once the task is finished.
8. **Wake-ups.** The sweep runs at startup step 10, every 24 hours, and 10 s after any agent exits, so an agent that finished its own task loses its worktree as soon as it leaves.
9. **A deleted repository.** When a workspace's repository common directory no longer exists, preview refuses it `R_MISSING` before running Git, and the automatic cleanup records the workspace `missing` (the section 7.2 observation, `workspace.observe_missing`, `failed: ["repository_missing"]`), so the sweep stops planning it. Before KAI-189, Git spawned with that missing directory as its cwd failed with spawn `ENOENT`. `Git.run` reported the exit code as null, every sweep logged `git worktree list exited null` (112 times by 2026-12-11), and the task was never handled. `Git.run` now records a spawn error as `spawnError`, and the failure reads `could not start (ENOENT)` with `error_class: "spawn"`. No timeout changed.

**Purge.** Empties `.worktrees/.trash`, where cleanups before KAI-317 put worktrees, with no hold. It runs in every sweep and on demand through `workspace.purge` (KSP, `{ command_id }`; responds `{ items: { workspace_id, outcome: "purged" | "held" | "review", code, purge_after }[] }`, where `held` now means only that another operation is open on the workspace). After `remove`, the manifest and an empty `.trash/<task-slug>/` directory are deleted. Before `remove`, ownership checks O1 to O6 run against the trash path.

| Step | Action |
|---|---|
| `verify_archive` | If the cleanup archived this workspace, the archive ref must resolve to the recorded oid |
| `remove` | `worktreeRemove(trash_path)` |

| Observed | Action |
|---|---|
| Archive required and missing or moved | `review` (`R_ARCHIVE_MISSING`); nothing removed |
| Trash path present and registered | Resume `remove` |
| Trash path absent and unregistered | `applied`; workspace `purged` |
| Anything else | `review` |

## 7. Endpoints

Names follow the master plan's M4 Workspaces group. M4 owns the wire framing and the final error names. [M4](m4-ksp.md) section 9.2 lists the codes below with these `retryable` values (D4-M9-8, D4-SEAM-6), including `E_WORKSPACE_UNAVAILABLE`, which this module added. `E_NOT_FOUND`, `E_NOT_READY`, `E_INVALID_ARGUMENT`, `E_IDEMPOTENCY_CONFLICT`, and `E_IN_PROGRESS` are M4's or M1's.

| Code | Retryable | Meaning |
|---|---|---|
| `E_WORKSPACE_CONFLICT` | No | The agent already has a workspace with other parameters |
| `E_WORKSPACE_UNAVAILABLE` | No | The agent's workspace is `failed`, `missing`, `trashed`, or `purged` (section 3.3) |
| `E_PATH_OCCUPIED` | No | Something already exists at the planned worktree path |
| `E_BRANCH_EXISTS` | No | The planned branch already exists |
| `E_OPERATION_OPEN` | Yes, after the open operation ends | Another operation holds the workspace ([M5](m5-storage.md) `S_OPERATION_OPEN`) |
| `E_GIT_LOCKED` | Yes | A Git lock persisted past the 5 s backoff (section 4.1 rule 6) |
| `E_GIT_FAILED` | No | Git exited non-zero after preflight passed; `details` holds the exit code and error class |
| `E_GIT_UNSUPPORTED` | No | Git is missing or older than the minimum (section 4.2) |
| `E_REPO_UNSUPPORTED` | No | A bare repository, or a path that is not a repository |
| `E_OWNERSHIP` | No | An ownership check failed (section 6.1); `details.failed` lists them |
| `E_PLAN_UNKNOWN` | No | No plan with that ID in memory; preview again |
| `E_PLAN_EXPIRED` | No | The plan is older than its lifetime; preview again |
| `E_PLAN_MISMATCH` | No | `plan_hash` differs from the stored plan's; nothing ran |
| `E_REF_PROTECTED` | No | A push or remote delete named a branch outside `kairos/...`, the integration ref, or a protected name (section 7.6) |
| `E_PUSH_REJECTED` | No | The remote refused a push; Kairos never forces one |
| `E_LEASE_MISMATCH` | No | The remote branch moved away from the expected commit; nothing was deleted |
| `E_NOT_INTEGRATED` | No | The branch head is not integrated into the integration ref |
| `E_REMOTE_DELETE_OFF` | No | The repository has not opted in to remote branch deletion |
| `E_GH_MISSING` | No | No `gh` at `KAIROS_GH` or on the Git child environment's `PATH` |
| `E_GH_AUTH` | No | `gh auth status` failed; run `gh auth login` |
| `E_GH_FAILED` | No | `gh` exited non-zero or printed no usable JSON; `details.stderr` is redacted |

```ts
type WorkspaceView = {
  workspace_id: string, repository_id: string, task_id: string | null, agent_id: string | null,
  kind: "primary" | "linked", path: string, trash_path: string | null,
  branch: string | null, base_oid: string | null, head_oid: string | null,
  state: "provisioning" | "ready" | "missing" | "trashed" | "purged" | "failed",
  ownership: { ok: true } | { ok: false, failed: ("O1"|"O2"|"O3"|"O4"|"O5"|"O6")[] },
  dirty: { staged: number, unstaged: number, untracked: number, conflicted: number } | null,
  ahead: number | null, behind: number | null, merged: boolean | null,
  open_operation: { id: string, kind: string, phase: string } | null,
  checked_at: string
}
```

### 7.1 `workspace.create` (fragment at outline 1.7; KSP exposure later)

| Field | Value |
|---|---|
| Request | `{ command_id, task_id, agent_id, repository_id, base?: string }` |
| Response | `{ workspace: WorkspaceView, created: boolean }` |
| Errors | `E_NOT_FOUND`, `E_WORKSPACE_CONFLICT`, `E_PATH_OCCUPIED`, `E_BRANCH_EXISTS`, `E_OPERATION_OPEN`, `E_GIT_LOCKED`, `E_GIT_FAILED`, `E_GIT_UNSUPPORTED`, `E_REPO_UNSUPPORTED`, `E_NOT_READY` |

- Idempotent by `command_id` through the receipt ([M5](m5-storage.md) section 5.2).
- Also idempotent by agent. If the agent already has a workspace with the same repository and base, the response returns it with `created: false`. Different parameters return `E_WORKSPACE_CONFLICT`.
- **The race arbiter is the database** (D4K-M9-5). Two concurrent requests for one agent both pass the read check; the `workspace_assignments` primary key on `agent_id` refuses the second intent transaction with `S_CONSTRAINT` before anything external happens. M9 maps that refusal to the idempotent answer above (`created: false`) or `E_WORKSPACE_CONFLICT`.
- The agent must belong to `task_id`, and the repository must be a member of the task's project.
- **No Phase 1 KSP caller** (D4-M9-7). Agents come into being only through `session.create`, which runs the same provisioning fragment inside its own `agent.launch` operation (section 3.3), so every agent already has a workspace. Outline 1.7 builds and tests that shared fragment (M9-C2). The KSP endpoint is specified here so its contract is fixed, and it is exposed once an agent can exist without a session, for example if M8 adds agent creation (KAI-024 P-1). Until then it would return only `created: false` or `E_WORKSPACE_CONFLICT`.

### 7.2 `workspace.inspect` (Phase 1, outline 1.7)

| Field | Value |
|---|---|
| Request | `{ workspace_id }` |
| Response | `{ workspace: WorkspaceView }` |
| Errors | `E_NOT_FOUND`, `E_GIT_UNSUPPORTED` |

A Query ([M4](m4-ksp.md) section 7.1). It runs Git with `GIT_OPTIONAL_LOCKS=0`, changes no file, ref, or row, and is allowed while `kairosd` is `recovering`. When O1 or O3 fails on a `ready` workspace, the response reports `state: "missing"` as observed, and `kairosd` then records the `ready` to `missing` transition, with an event, as a separate internal `apply` ([M5](m5-storage.md) section 5.2). That `apply` is an observation, not a repair, the same write startup step 7 makes, so it needs no receipt and runs during `recovering` too (D4-M9-6). A failed ownership check is reported in `ownership`, not as an error.

### 7.3 `cleanup.preview` and `cleanup.execute` (outline 5.1)

Specified now so outline 2.5 can test their journal kinds. Built, with their UI, at outline 5.1.

| Endpoint | Request | Response | Errors |
|---|---|---|---|
| `cleanup.preview` | `{ scope: { task_id } \| { repository_id } \| { workspace_ids: string[] } }` | `{ plan_id, plan_hash, expires_at, items: CleanupItem[] }` | `E_NOT_FOUND`, `E_GIT_UNSUPPORTED` |
| `cleanup.execute` | `{ command_id, plan_id, plan_hash }` | `{ items: { workspace_id, outcome: "done" \| "skipped" \| "review", code: string \| null }[] }` | `E_PLAN_UNKNOWN`, `E_PLAN_EXPIRED`, `E_PLAN_MISMATCH`, `E_NOT_READY` |

```ts
type CleanupItem = {
  workspace_id: string, path: string, branch: string | null, head_oid: string | null,
  merged: boolean | null,                 // isIntegrated (section 4.3), not isMerged
  integrated_via: "ancestor" | "cherry" | "merge-tree" | null,   // added 2026-11-26
  branch_kept: null | "unintegrated" | "claimed",                // added 2026-11-26
  dirty: WorkspaceView["dirty"],
  steps: ("archive" | "remove_worktree" | "move_to_trash" | "detach" | "delete_branch"
        | "delete_remote_branch" | "end_sessions")[],   // delete_remote_branch added 2026-11-26; remove_worktree 2026-12-11
  archive_ref: string | null, trash_path: string | null,   // trash_path null when disposal is "remove"
  disposal: "remove" | "trash" | null,                     // added 2026-12-11 (KAI-189, section 6.4)
  held_until: string | null,                               // no longer sent (KAI-317)
  sessions: { session_id: string, state: string }[],   // non-live sessions end_sessions marks
  refused: null | "R_PRIMARY" | "R_LIVE_SESSION" | "R_OWNERSHIP" | "R_OPEN_OPERATION"
         | "R_LOCKED" | "R_SUBMODULES" | "R_MISSING" | "R_HELD"   // R_HELD: no longer sent (KAI-317)
}
```

**`plan_hash`** (D4K-M9-2) is the lowercase hex SHA-256 of the RFC 8785 canonical JSON of the plan's `items` array, sorted by `workspace_id`, with each item's dirty-state hash added. It covers every field of every item, so it pins the exact actions the user approved.

**Rules.**

1. **Preview has no effects.** It changes no ref, file, or row. The plan lives in `kairosd` memory for 10 minutes `[Proposed]`; a restart forgets it, and the user previews again. The one exception is Git's object store: `isIntegrated`'s `merge-tree --write-tree` writes unreachable objects that `git gc` collects; no ref, worktree file, or index changes.
2. **The primary checkout is always refused** (`R_PRIMARY`) `[MP]`.
3. A workspace with a session that is `starting`, `running`, or `terminating` is refused (`R_LIVE_SESSION`), judged from SQLite (`created`, `starting`, or live by M8's `isLive`). So is a worktree that contains the working directory of a live session kairosd tracks outside SQLite (a spike record). Cleanup never ends an agent.
4. A locked worktree, or one with submodules, is refused in Phase 5 (`R_LOCKED`, `R_SUBMODULES`), because `git worktree move` cannot move it. A `missing` workspace waits for repair (`R_MISSING`).
5. **Execute re-validates every item.** Two checks, in order. First, the request's `plan_hash` must equal the stored plan's; otherwise `E_PLAN_MISMATCH` refuses the whole execution and nothing runs. Second, each item is compared with reality: if `head_oid`, the dirty hash, the session state, or ownership differs from the preview, that item alone is skipped with `R_DRIFT` and needs a new preview. Executed actions are always a subset of the preview.
6. No implicit discard. Everything not merged is archived before its worktree moves.
7. **Task trigger** (plan.md decision, 2026-11-26, amending outline 5.1's order; KAI-317). `task.update` to `resolved` or `cancelled`, or with `archived: true` ([M8](m8-task-agent.md) section 5.1), fetches `origin` (section 6.3), runs `cleanup.preview` for that task, and executes the plan at once, with a kairosd-minted `command_id`. Its response carries `cleanup: { plan_id, items, error }` beside the task view; the receipt holds only the task change. A replay runs cleanup again, which is idempotent because cleaned workspaces leave the task's scope. A `task.update` that leaves the task open and not archived restores what its finish removed (section 6.4). A phone may archive a task but not run cleanup ([M12](m12-remote.md)), so kairosd's own sweep clears that task's worktrees. Startup step 10, the daily run, and a sweep 10 s after any agent exits also clean finished tasks that still have `ready` linked workspaces. CLI: `kairos task status <task> <status>`, `kairos cleanup preview|execute --task <task>`, `kairos cleanup purge`.

### 7.4 Limits

Every value is `[Proposed]` under the limits policy, except where marked `[MP]`.

| Limit | Value | Where |
|---|---|---|
| Git timeouts | 10 s reads; 300 s `worktreeAdd`; 30 s other mutations | 4.3 |
| Git lock backoff | From 100 ms, up to 5 s, then `E_GIT_LOCKED` | 4.1 rule 6 |
| Recovery wait for Git locks | 30 s, then `review` | 6 |
| Git mutations per repository | 1 at a time | 4.1 rule 7 |
| Minimum Git | 2.36 | 4.2 |
| Task slug | 32 characters | 3.1 |
| Stderr kept | 2 KiB after redaction | 4.1 rule 5 |
| Cleanup plan lifetime | 10 minutes, in memory | 7.3 rule 1 |
| Worktree hold after a task is finished | None (the maintainer, 2026-12-18, KAI-317; was 48 hours, then 5 days in the trash) | 6.4 |
| `workspace.inspect` | p95 at or under 300 ms on a 1,000-file repository (budget, not cap) | M9-C9 |
| Repository mutex wait | Up to one `worktreeAdd` timeout, 300 s; measured, not capped | 4.3, M9-C17 |
| Login-shell capture for the Git child environment | 10 s | 4.2 |
| Network Git (`fetch`, `push`, `ls-remote`) | 120 s | 7.6 |
| One `gh` call | 60 s | 7.6 |
| CLI attempt for a remote command | 150 s, `--timeout-ms` overrides | 7.6 |
| Refs listed per fetch receipt | 200 per list; counts stay exact | 7.6 |

### 7.5 Repository registration

Every launch needs a `repositories` row, so outline 1.7 needs a way to create one (D4-M9-10, D4-SEAM-8). `project.add_repository` joins the master plan's M4 Workspaces group (KAI-022 AM4-02, approved 2026-11-15; [M4](m4-ksp.md) section 6.1): [M8](m8-task-agent.md) owns the project membership (`project_repositories`), and M9 owns the `repositories` row and these checks, with the body landing at outline 1.3:

1. `repoInfo(path)` succeeds; a bare repository is `E_REPO_UNSUPPORTED`. The stored `primary_path` is Git's `--show-toplevel`, as the OS's real path returned it.
2. `common_dir` is Git's absolute `--git-common-dir`. An existing row with the same (`machine_id`, `common_dir`) is reused, so registering a repository twice adds a membership, not a row.
3. `integration_ref` defaults to `refs/heads/main`; an explicit value must resolve with `refOid`.
4. Git's version passes section 4.2; otherwise `E_GIT_UNSUPPORTED`.
5. Registration writes only rows. It never edits the repository; the ignore entry waits for the first provision.

Until that endpoint lands, outline 1.7's tests seed `repositories` rows through the same validation.

### 7.6 Remote Git and the GitHub CLI (KAI-088, outline 5.1 pulled forward)

**Decision.** plan.md, "Focus Queue-style agent placement and Git lifecycle" (the maintainer, 2026-11-26): explicit `kairos workspace` commands fetch, push the agent branch, open a pull request with `gh`, and delete an integrated remote branch with `--force-with-lease`. Remote branch deletion stays a per-repository opt-in (HR1: C). Provisioning still branches from the local integration ref and never fetches (section 3.2).

**Rules.**

1. **Explicit only.** Every remote call starts from a desktop or CLI request. Nothing runs at launch, on a timer, or at startup. Startup only closes an operation a stopped `kairosd` left open (rule 7).
2. **The agent's own branch only.** A push or remote delete names the agent's recorded `kairos/...` branch. The integration ref and the names `main`, `master`, `trunk`, `develop`, `development`, `staging`, `production`, `release`, `HEAD`, `release/*`, and `hotfix/*` are refused with `E_REF_PROTECTED` before Git runs.
3. **Never forced.** The push refspec is `refs/heads/<b>:refs/heads/<b>` with no `+`, and no force flag is passed. A non-fast-forward is `E_PUSH_REJECTED`. The only lease is the remote delete's `--force-with-lease=refs/heads/<b>:<expected>`.
4. **Remote delete, three gates.** The repository opted in (`repositories.remote_branch_delete = 1`, set by `repository.configure`), else `E_REMOTE_DELETE_OFF`. The expected commit is integrated (`isIntegrated`: ancestor, `git cherry`, or merge-tree, against the integration ref and its remote-tracking copy on the named remote), else `E_NOT_INTEGRATED`. The remote head read by `ls-remote` equals the expected commit, else `E_LEASE_MISMATCH`; Git's lease then refuses a remote that moves between that read and the push. An absent remote branch answers `deleted: false`.
5. **Classify by porcelain.** `push --porcelain` ref lines carry a one-character flag: `*` new, space fast-forward, `=` up to date, `-` deleted, `!` rejected. Rule 4 of section 4.1 holds: classification uses the flag and the exit status, never the summary text.
6. **`gh` keeps its own credentials.** `gh` is `KAIROS_GH` or the first `gh` on the Git child environment's `PATH`. Kairos runs `gh auth status` and discards its output, then reads only `--json` output. It never passes, prints, or stores a token. Stderr is redacted of URL credentials and GitHub token shapes before it reaches `details`. The child environment adds `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1`, `GH_SPINNER_DISABLED=1`, `GH_PAGER=cat`, and `NO_COLOR=1`.
7. **Journaled.** Each mutation that reaches Git or `gh` opens one operation of kind `workspace.fetch`, `workspace.push`, `workspace.pr_create`, or `workspace.remote_delete` ([M5](m5-storage.md) section 6.5), in `applying` before the call, and ends it `applied` or `failed` with the receipt in one transaction. A refusal found by preflight opens none. A receipt for a failure carries `{ error }`, so a retry with the same `command_id` replays the failure. At startup an open remote operation ends `failed` with an outcome-unknown receipt (`E_GIT_FAILED`, `details.interrupted: true`); it is never rerun, because the network outcome cannot be observed without another network call.
8. **One mutation per repository.** Remote mutations hold the same repository mutex as provisioning (section 4.1 rule 7). A push, PR, or remote delete is keyed on the workspace, so it waits behind, or refuses with `E_OPERATION_OPEN` beside, a cleanup of that workspace.

| Type | Class | Request | Response | Refusals before any effect |
|---|---|---|---|---|
| `workspace.fetch` | Mutation | `{ command_id, agent_id, remote? }` | `{ repository_id, remote, counts, created, updated, pruned, receipt }` | `E_NOT_FOUND`, `E_WORKSPACE_UNAVAILABLE`, `E_INVALID_ARGUMENT` (no such remote) |
| `workspace.push` | Mutation | `{ command_id, agent_id, remote? }` | `{ workspace_id, remote, branch, oid, status, upstream, receipt }` | Those, `E_REF_PROTECTED`, `E_OWNERSHIP` |
| `workspace.pr_create` | Mutation | `{ command_id, agent_id, remote?, title?, body? }` | `{ workspace_id, branch, created, pr, receipt }` | Those, `E_GH_MISSING`, `E_GH_AUTH`, `E_INVALID_ARGUMENT` (branch not pushed) |
| `workspace.pr_view` | Query | `{ agent_id, remote? }` | `{ workspace_id, branch, pr: PullRequestView \| null }` | `E_NOT_FOUND`, `E_GH_MISSING`, `E_GH_AUTH` |
| `workspace.remote_delete` | Mutation | `{ command_id, agent_id, remote? }` | `{ workspace_id, remote, branch, deleted, expected_oid, receipt }` | `E_REMOTE_DELETE_OFF`, `E_REF_PROTECTED`, `E_NOT_INTEGRATED` |
| `repository.configure` | Mutation | `{ command_id, repository_id, remote_branch_delete }` | `{ repository_id, remote_branch_delete, receipt }` | `E_NOT_FOUND`, `E_NOT_READY` (migration not applied) |

- `remote` defaults to `origin` and must be a plain remote name.
- `pr_create` uses base = the integration branch and head = the agent branch. The title defaults to `<task key>: <task title>`, and the body names the task, agent, and branch. An open pull request for the head is reused with `created: false`. When the remote URL is a GitHub URL, `--repo=OWNER/REPO` is passed; otherwise `gh` infers the repository from the worktree.
- `remote_delete`'s expected commit is the local agent branch tip, or after cleanup deleted that branch, the last remote-tracking value.
- `workspace.inspect` also accepts `agent_id` in place of `workspace_id`, for `kairos workspace inspect --agent`.

**Cleanup seam.** Cleanup (section 6.3) passes the branches it deleted as integrated (`{ repository_id, workspace_id, task_id, branch, oid }`) to `deleteIntegrated`. Each is skipped when the repository has not opted in, refused when the branch rules or the integration check fail, and otherwise deleted under rule 4 in an operation without a command (`recovery_payload.source: "cleanup"`). Wired 2026-11-26:

- **Preview.** `remoteStep` adds `delete_remote_branch` after `delete_branch` when the repository opted in, `origin` exists, and `refs/remotes/origin/<branch>` resolves. It reads only local refs: no fetch, no `ls-remote`.
- **After the local retire.** `afterLocalRetire` takes each retired item with `branch_deleted: true` that still passes that check, and leases at its remote-tracking oid (the local branch is gone by then). The work is queued and returns at once, so neither the `cleanup.execute` response, the task trigger, nor startup recovery waits on the network. Outcomes go to the `cleanup.remote` trace. A stopping kairosd drops queued items that have not started; one already running finishes or is ended "outcome unknown" by the next start's recovery.
- **Integrated.** The remote delete and the explicit `workspace.remote_delete` both use `isIntegrated` (ancestor, `git cherry`, merge-tree) against the integration ref and its `origin` remote-tracking copy, so a squash merge on GitHub counts once fetched.

**CLI.** `kairos workspace inspect|fetch|push|pr|pr-view|remote-delete --agent <id> [--remote <name>] [--json]`, and `kairos project configure-repository <repository_id> --remote-branch-delete on|off`. Remote mutations are journaled and retried like every CLI Mutation.

## 8. Failure behavior

| Failure | Behavior | Evidence |
|---|---|---|
| Crash during provisioning | Section 6.2 recovery; the launch fails visibly with remediation; no spawn | M9-C5, M9-C6 |
| Relaunch of an agent whose workspace is `failed`, `missing`, `trashed`, or `purged` | `E_WORKSPACE_UNAVAILABLE` with remediation; the user creates a new agent | M9-C18 |
| Repository without a Git identity | Archive commits use the fixed Kairos archive identity (section 4.3) | M9-C13 |
| Crash during cleanup | Section 6.3 recovery resumes forward or stops for review | M9-C13 |
| Worktree path deleted externally | State `missing` at the next inspect or startup step 7; resume refused with remediation; never recreated over (master plan §5.1) | M9-C11 |
| Ownership mismatch | `E_OWNERSHIP`; no mutation | M9-C4 |
| Git lock held by an agent | Backoff up to 5 s, then `E_GIT_LOCKED`; lock never deleted | M9-C7 |
| Git missing or too old | `E_GIT_UNSUPPORTED`; Kairos keeps running | M9-C14 |
| Git command times out | Child gets `SIGTERM`; recovery handler runs at once | M9-C5 |
| Disk full during `worktree add` | Git fails; recovery compensates the branch or stops for review | M9-C5 |

## 9. Platform notes

| Area | macOS | Windows `Phase P` | Linux `Phase P` |
|---|---|---|---|
| Paths | Case-insensitive volumes are possible; names under `<primary>` are lowercase ASCII, so no two collide | Long paths and reserved names under `.worktrees`; tested at outline P.6 | Non-UTF-8 primary paths are refused at registration, because spawn refuses them (master plan §2.3) |
| `info/exclude`, marker mode | `0600` marker | Current-user ACL | `0600` marker |
| Git binary | Resolved at install | Git for Windows; resolved at install | Distribution Git; resolved at install |

## 10. Success criteria

Criteria run in `conformance/workspace/` (suite ID `workspace`) on Mac16,8 against scratch repositories, unless labeled. The journal kill points J1 to J4 are [M5](m5-storage.md) section 9's.

| ID | Criterion | Threshold | Method | Serves |
|---|---|---|---|---|
| M9-C1 | Assignment is immutable `[MP]` | 200 of 200 attempts to change a workspace's path, branch, repository, kind, or task, or an agent's assignment, are refused by both the service and the database trigger; a metadata refresh writes the same path | Fixtures | Outline 1.7; B7 |
| M9-C2 | One worktree per agent `[MP]` | 100 concurrent calls of the shared provisioning fragment for one agent, half sharing a `command_id`, yield exactly 1 worktree, 1 branch, and 1 row; calls with different parameters get `E_WORKSPACE_CONFLICT`. 50 concurrent relaunches of one agent with a `ready` workspace provision 0 new worktrees | Concurrency test | Outline 1.7; B7 |
| M9-C3 | Layout and names are exact | 50 of 50 launches create the section 3.2 path and branch; all 20 slug vectors (empty `key`, Unicode, spaces, 40 characters, leading dashes) give the expected slug; every branch passes `check-ref-format` | Vectors plus launches | Outline 1.7 |
| M9-C4 | Ownership checks refuse | One fixture per check O1 to O6: 6 of 6 return `E_OWNERSHIP`, with tree hash, refs, and admin directory unchanged | Mutation fixtures | Outline 1.7 |
| M9-C5 | Provisioning survives crashes | 50 kills at each of J1 to J4 during `workspace.provision` (200 trials): every operation ends as section 6.2 says; 0 worktrees or `kairos/*` branches left that are neither recorded nor compensated; 0 files deleted by compensation | Fault injection | Outline 1.7 gate; outline 2.5 hardens |
| M9-C6 | Ambiguous launches never duplicate an agent `[MP]` | 100 kills between the launch intent and the spawn result: at most 1 `pty.spawn` per `session_id` and epoch, 0 automatic spawns after restart, and every failed launch shows a `failed` session with remediation | Fault injection with [M1](m1-coordinator.md) section 7 and [M5](m5-storage.md) M5-C13 | Outline 1.7 gate |
| M9-C7 | User Git setup is preserved | Under a launchd-style minimal environment plus the captured Git child environment, a fixture `post-checkout` hook that needs `node` from the captured `PATH` fires on 20 of 20 provisions; an agent holding `index.lock` gets `E_GIT_LOCKED` after 5 s and its lock file is untouched; 0 `-c` overrides and 0 shell invocations (lint: `execFile` only). When `git-lfs` is installed on Mac16,8, an LFS fixture smudges on 10 of 10 provisions; otherwise LFS is **not tested**, and the run says so. 0 captured variables outside the allowlist. After a re-login that changes the agent socket path, a restarted `kairosd` passes the new `SSH_AUTH_SOCK`, and configuration holds no `SSH_AUTH_SOCK` key; a variable other than `PATH` already in `kairosd`'s environment is passed unchanged, not replaced by its captured value. | Fixtures plus lint | Outline 1.7; ECC ADR-006 |
| M9-C8 | Porcelain parsing is exact | 30 of 30 vectors parse correctly: paths with spaces, newlines, tabs, non-ASCII, and leading dashes; detached, locked, and prunable entries | Parser vectors | Outline 1.7 |
| M9-C9 | Inspect is truthful | 20 of 20 fixture states (clean, staged, unstaged, untracked, conflicted, ahead, behind, merged, detached, missing) match `git status` and `rev-list` ground truth. Latency p95 over n = 100 reported for 1,000-file and 100,000-file repositories; budget 300 ms on the smaller | Fixtures, timing | Outline 1.7, 3.7 |
| M9-C10 | The primary checkout is never touched `[MP]` | Across the whole suite, the primary checkout's working-tree hash, index, and `HEAD` are unchanged; ref changes are limited to `refs/heads/kairos/*` and `refs/kairos/archive/*`; the one allowed edit to shared repository metadata is the `/.worktrees/` line in `<common-dir>/info/exclude`, added at most once | Before-and-after snapshot | Outline 1.7; 5.1; B7 |
| M9-C11 | Missing worktrees are honest `[MP]` | 20 of 20 externally deleted worktrees become `missing` at the next inspect or restart; resume is refused with remediation; 0 recreations at the path | Drill | Outline 1.7 baseline; 5.5 final; §5.1 |
| M9-C12 | Preview has no effects | 100 previews: 0 changes to refs, worktrees, files, or rows | Snapshot diff | Outline 5.1 |
| M9-C13 | Cleanup keeps work `[MP]` | 9 of 9 fixture classes (merged clean, unmerged committed, dirty tracked, untracked, ignored-only, live session, primary, ownership mismatch, drift after preview) get the expected action. Every unmerged or dirty item's archive ref reproduces its tracked and untracked non-ignored content byte for byte, including in a fixture with no Git identity configured, where the commit names the Kairos archive identity. Only merged branches are deleted. 50 kills per cleanup step leave every pre-cleanup commit reachable from a ref. | Fixtures, fault injection | Outline 5.1; B7 |
| M9-C14 | Missing or old Git is handled | With a shim reporting Git 2.30 and with no Git at all, `kairosd` reaches `ready`, workspace calls return `E_GIT_UNSUPPORTED`, and launches fail with remediation, 10 of 10 each | Shim fixtures | Outline 1.7 |
| M9-C15 | Execute stays inside the preview | In 50 runs with injected drift, executed actions are a subset of the preview in 100%, and every drifted item is skipped with `R_DRIFT`; in 20 runs with an altered `plan_hash`, 100% return `E_PLAN_MISMATCH` with 0 actions | Fixtures | Outline 5.1 |
| M9-C16 | Finished tasks keep no worktree (KAI-317) | Merged, unmerged and changed worktrees all gone after one cleanup; unmerged commits on their branch and an archive ref; uncommitted changes in the archive ref and the folder in the Trash; archiving cleans; moving the task back restores unintegrated work, uncommitted changes included; worktrees without a row go too; trash from before is purged when its archive verifies, 0 when a required archive is missing (`services/kairosd/test/cleanup-finish.test.mjs`, `cleanup.test.mjs`) | Scratch repositories | Outline 5.1; KAI-317 |
| M9-C17 | Provisioning cost is measured | `worktree add` p50 and p95 over n = 50 for 1,000-file and 100,000-file repositories, and the repository-mutex wait of a second launch queued behind each, recorded on Mac16,8 | Timing | Informs KAI-011 and the P1 launch budget |
| M9-C18 | The launch choice is exact | Vectors, 10 of 10 each: a project with one repository provisions there without `repository_id`; with two, a missing `repository_id` is `E_INVALID_ARGUMENT`; with none, `E_INVALID_ARGUMENT` (HR3); an unresolvable `base` is `E_INVALID_ARGUMENT`; a relaunch of an agent with a `ready` workspace reuses it; a relaunch with a `failed` workspace is `E_WORKSPACE_UNAVAILABLE`; a relaunch while the agent has a live session is `E_SPAWN_CONFLICT`; a relaunch while the agent's first launch is still provisioning, or its provision is in `review`, is `E_SPAWN_CONFLICT`; a relaunch naming another `repository_id` or `base` is `E_INVALID_ARGUMENT`. 0 worktrees created by refused calls | Vectors | Outline 1.7; B7 |
| M9-C19 | Remote commands never force and never touch an integration branch | Against a bare `origin`: a push of an agent branch is `new`, then `up-to-date`; a diverged remote is `E_PUSH_REJECTED` and keeps its commit; `main`, `release/*`, another prefix, and the integration ref are `E_REF_PROTECTED` with 0 `push` runs; every `push` argv has no `+` and no force flag | `packages/git/test/remote.test.mjs` | KAI-088 |
| M9-C20 | Remote delete is opt-in, integrated, and leased | Off is `E_REMOTE_DELETE_OFF`; an unintegrated head is `E_NOT_INTEGRATED`; a remote that moved is `E_LEASE_MISMATCH` both at preflight and when it moves between the read and the push; the remote keeps the newer commit in each case; an absent branch is `deleted: false` | `packages/git/test/remote.test.mjs`, `services/kairosd/test/workspace-remote.test.mjs` | KAI-088; HR1 |
| M9-C21 | `gh` is typed and keeps no secret | Missing `gh` is `E_GH_MISSING`; logged out is `E_GH_AUTH`; create then view through a fake `gh`; a token in `gh`'s stderr never reaches an error; no argv names a token | Fake `gh` on `PATH` | KAI-088 |
| M9-C22 | Remote commands are journaled and replayable | Each applied command leaves one operation carrying its `command_id` and a receipt; a retry replays it; refusals open 0 operations; an operation left `applying` ends `failed` at startup and its retry replays `E_GIT_FAILED` with `interrupted: true` | `services/kairosd/test/workspace-remote.test.mjs`; `scripts/qa/remote-e2e.mjs` | KAI-088 |
| M9-C23 | Cleanup's remote step matches its preview | `delete_remote_branch` is planned only when opted in and pushed; preview changes nothing on `origin`; execute deletes the branch locally and on `origin` in one operation without a command; a squash merge seen only on fetched `origin/main` counts and local `main` never moves; a remote that moved since the last fetch keeps its commit (`E_LEASE_MISMATCH`); an opt-in turned off after the preview deletes nothing | `services/kairosd/test/workspace-remote.test.mjs` (3 cases); `scripts/qa/remote-e2e.mjs` section 11 | KAI-088; HR1 |

### 10.1 Master plan gate map

| §1.1 B7 cell | Refined by |
|---|---|
| Each agent session gets its own worktree and branch under an immutable assignment | Section 3: each agent gets its own worktree, and its sessions share it (section 3.3; HR-D4-3 amends the wording), M9-C1, M9-C3, M9-C18 |
| One task maps to at most one linked worktree per agent | Section 3.3, M9-C2 |
| Cleanup previews before executing | Section 7.3, M9-C12, M9-C15 |
| Archives unmerged work under a ref | Section 6.3, M9-C13 |
| Removes every worktree of a finished task at once; uncommitted changes go to the Mac Trash after an archive ref holds them (amended by the maintainer, 2026-12-18) | Sections 6.3, 6.4, M9-C13, M9-C16 |
| Never touches the primary checkout | Section 6.1 O6, section 7.3 rule 2, M9-C10 |
| OS-level sandboxing is post-MVP | Section 1 sandbox boundary |

Outline 1.7's gate is M9-C6 for ambiguous spawns, plus "a failed launch leaves a visible failed session with remediation", also checked in M9-C6.

## 11. Master plan trace

| Master plan text | Section here |
|---|---|
| M9 Purpose | 1 |
| M9 Owns: worktree lifecycle, branch naming, cleanup | 2, 3, 6, 7 |
| M9 Owns: the Git operation journal | 6. The table and restart rule are [M5](m5-storage.md) section 6; M9 owns the Git kinds. |
| Immutable assignment; same path on refresh; new checkout means new assignment | 3.3, 5, M9-C1 |
| One task, at most one linked worktree per agent (ECC ADR-007) | 3.3, M9-C2 |
| Primary checkout represented, never removed or rewritten | 3.3, 6.1 O6, 7.3 rule 2 |
| Managed layout and branch shape under Kairos's own prefix | 3.2 |
| Git CLI, structured arguments, NUL-delimited porcelain, user config preserved | 4 |
| Journal: intent, act, result, reconcile; idempotent steps; resume, compensate, preserve-for-salvage, or require-human; never guess destructive cleanup | 6. "Preserve-for-salvage" is the provisioning rule that never deletes an unregistered path, and cleanup's trash hold; repair and salvage tools are later-phase (13). |
| Cleanup contract: preview, archive refs, trash (KAI-317: no hold; uncommitted changes to the Mac Trash), merged-only deletes, primary refused | 6.3, 6.4, 7.3. Archive namespace: KAI023-AP1, approved 2026-11-15. |
| Sandbox boundary statement | 1 |
| P1 provision worktree and branch; returns `workspace_id`, path, branch, `head_oid` | 6.2, 7.1 |
| P1 isolation: one worktree and one branch per agent session | 3.3, lineage reading |
| P9 steps 1 to 4, including "sessions to mark ended" | 7.3, 6.3 (`end_sessions`) |
| §5.1 Worktree path deleted externally | 5, 8, M9-C11 |
| §2.1 rule 4 | 6, through [M5](m5-storage.md) section 6 |
| §2.3 path handling | 9 |
| §5.4 Git off the UI thread and control loop | 4.1 rule 8 |
| §6 `packages/git` | 4.3 |
| M4 Workspaces group | 7 |
| P1 launch: M9 chooses the workspace | 3.3 launch and relaunch, repository choice |

## 12. Open questions

| Question | Owner | Gate |
|---|---|---|
| Should provisioning fetch before branching? Provisional answer: no; Phase 1 accepts a stale base and shows `behind` (section 3.2). Revisit with usage evidence. | M9 | Outline 1.7 (provisional answer recorded) |
| What Git version first shipped `worktree list -z`? | Outline 1.7 | M9-C14 |
| Worktrees with submodules cannot be moved to trash. Is a remove-after-archive path needed? | M9 | Outline 5.1 |

**Decided by the maintainer on 2026-11-15** (KAI-021 decision batch; KAI-021 applies the master plan and outline text):

| Question | Decision | Where |
|---|---|---|
| HR1: should cleanup delete merged **remote** branches? | C: local only by default; remote deletion is a per-repository opt-in, because it is an outward-facing action | Section 13, outline 5.1 |
| HR2: may an agent get the primary checkout? | A: never | Section 3.3 |
| HR3: may an agent launch in a project with no repository? | A: no; `E_INVALID_ARGUMENT` until a repository is registered | Section 3.3 |
| HR-D4-3: worktree per session or per agent? | A: each agent gets its own worktree; its sessions share it | Section 3.3 |
| KAI023-AP1: archive ref namespace | `refs/kairos/archive/` | Section 2 |
| KAI-022 AM4-02: which API registers a repository? | `project.add_repository`; M8 owns the membership, M9 the row and its checks | Section 7.5 |

## 13. Later-phase content

- **Journal hardening for every M9 kind, and review resolution.** Outline 2.5.
- **Diff review over `workspace.inspect`.** Outline 3.7, with M17.
- **The cleanup UI.** Outline 5.1. `cleanup.preview`, `cleanup.execute`, `workspace.purge`, the task trigger, and the daily purge were built 2026-11-26 (KAI-088 lane B), pulled forward by the plan.md decision.
- **Opt-in remote branch deletion** (HR1: C). Off by default. Built 2026-11-26 (KAI-088): the setting, the lease-guarded delete, and cleanup's `delete_remote_branch` step, shown in the preview and run through `deleteIntegrated` after the local retire (sections 6.3 and 7.6). Still later: a desktop control for the opt-in.
- **Repair and salvage of `missing` workspaces.** Outline 5.5 drills the §5.1 row; the repair tool lands with it, including re-binding owner markers after a restore issues a fresh device identity (O5).
- **Windows and Linux path and permission rules.** `Phase P: P.6`.
- **OS-level sandboxing.** Post-MVP.

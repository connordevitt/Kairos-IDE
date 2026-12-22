# M17: File browsing and occasional editing (Files API)

**Status:** Draft, KAI-091, pending review. Written 2026-11-26 by the KAI-091 lane 2 agent while outline item 3.5 is pulled forward for the IDE MVP (the maintainer's KAI-091 request). It covers the `kairosd` side only: the four Files group bodies, their roots, tiers, safety rules, and save discipline. The renderer's tree, editor, and conflict UX are M17's other half and are not specified here. Every number is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) M17 and P7 win over this file until amended. [M4](m4-ksp.md) fixes the group's classes and error rules; [M6](m6-context-scoped-data.md) fixes the context-folder layout and path rules this file reuses.

**Built by.** `packages/ksp/schema/ksp/v1/files.schema.json` (bodies), `services/kairosd/src/files-api/` (service), `services/kairosd/test/files-api.test.mjs` and `files-api-daemon.test.mjs` (tests).

## 1. Purpose

Let the desktop app browse and edit files safely: an agent's worktree, a task's or project's context folder, and the project repository read-only. Master plan M17: "inspect the owning workspace's hierarchy and make focused source/config/Markdown edits, nothing more."

## 2. Owned state

None durable. A `file.save` receipt lives in M5's `command_receipts` (M4 section 7.4). Files themselves are disk-authoritative. `kairosd` keeps one in-memory hash cache for `file.stat` (section 6.3).

## 3. Roots

Every request names a `root`; every `path` is relative to it. Roots resolve from storage on each request, so a trashed workspace or a deleted task stops answering at once.

| `root.kind` | Field | Directory | Writable |
|---|---|---|---|
| `workspace` | `agent_id` | The agent's assigned workspace (`workspace_assignments`, then `workspaces.immutable_path`, [M9](m9-workspace-git.md)). The workspace must be `ready` and on this machine, else `E_WORKSPACE_UNAVAILABLE` with `details.state` or `details.reason` | Yes |
| `task` | `task_id` | `<support>/tasks/<KEY>/` (M6 section 8: `plan.md`, `data.md`, `agent-log.md`, `context.json`, `evidence/`) | Yes |
| `project` | `project_id` | `<support>/projects/<project-id>/` (`plan.md`, `prd.md`, `data.md`) | Yes |
| `repository` | `project_id` | The project's primary repository: its first `project_repositories` row on this machine in id order (launch preflight's order), at `repositories.primary_path` | No: `file.save` answers `E_READ_ONLY` |

Rules:

1. An unknown `agent_id`, `task_id`, or `project_id` answers `E_NOT_FOUND` with `details.root_kind`. An agent with no workspace answers `E_NOT_FOUND` with `details.reason: "no_workspace"`; a project with no repository, `"no_repository"`.
2. The root directory itself must exist and be a directory, else `E_NOT_FOUND` with `details.reason: "root_missing"`. `kairosd` never creates a root.
3. For `task` and `project`, neither `<support>/tasks` (or `projects`) nor the owner's folder may be a symlink (M6 section 4.3 step 2), else `E_PATH_SYMLINK`.

## 4. Bodies

Roles: `desktop` and `cli`; no hook grants. Schema: `files.schema.json`.

| Type | Class | Request | Response |
|---|---|---|---|
| `file.list` | Query | `{ root, path, depth? }` (`path` `""` is the root; `depth` 1 to 32, default 1) | `{ path, entries: [{ name, path, kind: "file" \| "dir" \| "symlink", size, mtime_ms }], truncated }` |
| `file.read` | Query | `{ root, path, offset?, length? }` (`length` at most 196,608) | `{ path, tier, encoding, eol, text, bytes, disk_revision, truncated, long_lines, offset, length, mtime_ms }` |
| `file.stat` | Query | `{ root, paths }` (1 to 64 paths) | `{ entries: [{ path, exists, kind, disk_revision, size, mtime_ms }] }`, in request order |
| `file.save` | Mutation (P0) | `{ command_id, root, path, text, expected_disk_revision }` | `{ path, disk_revision, bytes, receipt }` |

- **`file.list`** returns entries in pre-order: within each directory, directories first, then files and symlinks, each by name (case-insensitive, numeric-aware, so `file9` precedes `file10`); a directory's children follow it while `depth` allows. Symlinked directories are listed as `symlink` and never descended. `size` is null for directories. At most 5,000 entries and at most 240,000 bytes of encoded entries `[Proposed]`, whichever comes first; `truncated: true` when more exist. The byte budget exists because a KSP control body is at most 262,144 bytes and a larger response frame closes the connection (KAI-091 review finding 1: 3,000 entries made a 595 KB frame). Typical names reach the byte budget at about 2,500 to 3,000 entries, so the 5,000 cap is an upper bound. A missing path is `E_NOT_FOUND`; a file path is `E_INVALID_ARGUMENT`.
- **`file.read`** returns a byte window (section 6.2). `disk_revision` is `"sha256:<hex>"` of the whole file on disk, on every window. A directory or other non-regular file is `E_INVALID_ARGUMENT`; a missing one is `E_NOT_FOUND`.
- **`file.stat`** reports a missing path as `exists: false` with null fields. A directory exists with `disk_revision` and `size` null. A refused path (traversal, `.git`, symlink escape) does not fail the request: its entry reads as missing and carries `error: { code, message }`, so one bad path never stops a poll of the other open documents. Renderers poll it only for visible open documents, at most every 2 s, until `file.watch` exists.
- **`file.save`** is section 7.

Fields beyond the KAI-091 lane contract (added, never renamed): `file.list.path`, `file.read.offset`, `length`, and `mtime_ms`, `file.stat` `kind` and the optional per-entry `error`, and `file.save.receipt` (M4 section 7.3 requires it on every Mutation success).

## 5. Path safety

1. A path is `/`-separated and relative. Empty and `.` segments are dropped, so `./src//a.ts` is `src/a.ts`; responses carry the normalized form.
2. `E_PATH_TRAVERSAL` (`details.rule`) answers: any `..` segment (even one that stays inside), an absolute path, a backslash, or a NUL.
3. `.git` is never listed, read, or written: a `.git` segment in any case (`.GIT` is the same entry on a case-insensitive volume) answers `E_PATH_TRAVERSAL` with `rule: "git"`, and `file.list` omits `.git` entries. This covers a linked worktree's `.git` file too.
4. A symlink met on the way is followed only when its realpath stays under the root's realpath and outside `.git`. Otherwise, or when its target does not exist, `E_PATH_SYMLINK`. Worktrees legitimately hold symlinks, so this relaxes M6 section 4.3 step 2 (no symlinks at all), which still governs the context folders themselves (section 3 rule 3).
5. A save through an allowed symlink writes the target and keeps the link.
6. **Check, then use.** Names are checked before the open, so a directory swapped for a symlink in between could redirect it. Every read confirms after the open that the path still resolves to itself and that the descriptor's device and inode match. A save re-resolves its target after taking the path lock, and just before `link` or `rename` it confirms that its folder's realpath is still the resolved one. **Residual window:** a swap and a swap back within the microseconds between a confirmation and the next system call is not detected; closing it needs `openat`-style descriptor-relative calls, which Node does not offer. The threat model is a same-user process (master plan section 2.2), which can already write the files directly.
7. An agent whose assigned workspace is the primary checkout (`kind: "primary"`) gets a read-only root, like `repository`.

New codes (M4 section 9.2, owner M17, all `retryable: false`): `E_PATH_TRAVERSAL`, `E_PATH_SYMLINK`, `E_READ_ONLY`.

## 6. Read tiers and windows

### 6.1 Tiers `[MP]` values, unmeasured

| Tier | When | Editing |
|---|---|---|
| `full` | At most 2 MiB, text | Full editor |
| `plain` | Over 2 MiB to 16 MiB, text | Plain editing, no syntax parsing or merge view |
| `viewer` | Over 16 MiB, text | Read-only windowed viewer |
| `binary` | A NUL byte in the first 8,000 bytes (Git's heuristic), any size | None; `text: null` |

- `encoding`: `utf-8-bom` when the file starts with `EF BB BF`, `utf-8` when the bytes decode, else `other` (shown with replacement characters, read-only). `text` never includes the BOM.
- `eol`: `crlf` or `lf` when only that ending occurs, `mixed` when both do, `none` when neither does. A bare CR counts as neither.
- `long_lines`: true when any line holds more than 10,000 code points `[MP]`, not counting a CRLF's CR.
- For `full` and `plain`, `encoding`, `eol`, and `long_lines` describe the whole file. For `viewer`, they describe the returned window only, so a huge log is never decoded whole.

### 6.2 Windows

A KSP control body is at most 262,144 bytes (M4 section 8.1), so one response carries at most 196,608 bytes of the file `[Proposed]`, and less when JSON escaping would exceed 240,000 bytes. This applies to every text tier, not only `viewer`.

- `offset` (default 0) and `length` (default and maximum 196,608) select bytes. The window moves forward to the next character start and its end back to a character boundary; the response's `offset` and `length` give the bytes actually covered.
- A window always covers at least one character, or the whole BOM, while any remain, so paging with a tiny `length` still advances.
- `truncated` is true when `text` is not the whole file.
- To load a file whole, read again from `offset + length` until `offset + length >= bytes`. Every window carries the whole-file `disk_revision`; a change between windows means start over.

### 6.3 Caches

Two in-memory caches of 512 entries each are keyed by device and inode and validated by size, mtime, and ctime:

- **Hashes**, for `file.stat` and viewer-tier reads.
- **Facts** (revision, encoding, line endings, long lines, binary) for `full` and `plain` reads. The first window reads and scans the whole file; later windows of an unchanged file read only their own bytes. A changed size, mtime, or ctime reads the whole file again.

`file.save` never uses either cache. Line-ending and long-line scans run in the regex engine over a latin1 view, so a 16 MiB file does not hold the event loop for a byte-by-byte JavaScript loop.

## 7. Save (P7 steps 1 and 3)

1. Replay first (M4 section 7.3): a `command_id` with a receipt returns that result with `receipt.replayed: true`, even if the disk changed since. The same `command_id` with another body is `E_IDEMPOTENCY_CONFLICT`. The input hash covers `root`, `path`, `text`, and `expected_disk_revision`.
2. A `repository` root, or a workspace that is the primary checkout, answers `E_READ_ONLY` (`details.root_kind`). An existing file over 16 MiB answers `E_READ_ONLY` with `details.reason: "size"`, decided from its size before any byte is read. One that is binary or not UTF-8 answers `"encoding"`.
3. The parent directory must exist, else `E_NOT_FOUND`. `kairosd` never creates folders on save.
4. Under a per-path mutex (keyed case-insensitively on macOS, whose volumes are case-insensitive by default), resolve the target again (section 5 rule 6) and read the current bytes. `expected_disk_revision: null` means the file must not exist. A mismatch answers `E_REVISION_CONFLICT` with `details.disk_revision` (null when the file is missing). Exception: when the disk already holds exactly the bytes this save would write, it succeeds without writing, so a retry after a crash between rename and receipt converges.
5. Encode: an existing BOM is kept (a leading U+FEFF in `text` is not doubled). A `crlf` file's line endings become CRLF and an `lf` file's become LF, whatever the editor sent. `mixed`, `none`, and new files are written as sent.
6. Write a temp file in the same directory (`.<name>.kairos-<pid>-<hex>.tmp`, or `.kairos-<pid>-<hex>.tmp` when the long form would pass the 255-byte name limit, created `0600`), set the file's existing mode (new files: `0644` in workspaces, `0600` in context folders, M6), and fsync it.
7. Re-read the target's revision. If it changed since step 4, an external editor raced the save: remove the temp file and answer `E_REVISION_CONFLICT` with the new revision (M6 section 4.3 step 7, without retrying, because the user must see the other change).
8. Confirm the folder (section 5 rule 6), then replace: `rename` over an existing file; `link` for a new one, so a file created meanwhile is never overwritten (`E_REVISION_CONFLICT`). Then fsync the directory, best effort.
9. Commit the receipt (`files.record_result`). Other I/O failures answer `E_IO` with `details.errno`.

**Frame limit.** `text` must fit one control frame, about 190 KB of UTF-8 after JSON escaping. A larger buffer cannot be saved until a chunked save exists (section 9, morning question).

## 8. Tests

| Rule | Test |
|---|---|
| Roots resolve; unknown IDs; trashed workspace; missing root; symlinked context folder | `files-api.test.mjs` "M17 roots" (3 tests) |
| List order, `.git` omitted, depth, 5,000 cap | "M17 file.list" (2 tests) |
| Traversal, absolute, backslash, `.git`; symlink escape, into `.git`, dangling; inside symlink followed | "M17 safety" (2 tests) |
| Encoding, EOL, BOM, binary, long lines, revisions; tiers and windows | "M17 file.read" (2 tests) |
| Stat order, missing, directories, revision follows disk, 64 paths | "M17 file.stat" |
| Create, conflicts, BOM/CRLF/LF/mode, replay, idempotency conflict, read-only, encoding, race before rename, concurrent saves | "M17 file.save" (5 tests) |
| Registration, storage module, wire schema (`E_SCHEMA` at 65 paths), desktop role; 3,000-entry list keeps the connection | `files-api-daemon.test.mjs` |
| Review of `a8a8835`: list byte budget, symlink swap on save and read, event-loop responsiveness, size check before reading, cached paging, long temp names, 4-byte characters in viewer windows, tiny BOM windows, per-entry stat errors, primary checkout read-only | `files-api-review.test.mjs` |

### 8.1 `file.diff` (KAI-091 lane 9, outline 3.7 pulled forward)

- **Body.** `{ root: { kind: "workspace", agent_id }, path?, old_path? }`. Without `path`: `{ base_oid, head_oid, files: [{ path, old_path, status, additions, deletions, binary }], truncated, counts_truncated? }`, the worktree (committed, staged, unstaged, and untracked but not ignored) against the workspace's recorded `base_oid` (M9). With `path`: `{ path, old_path, base_oid, base_text, work_text, binary, too_large }`; `old_path` names a rename's base side.
- **Git, reads only** (`services/kairosd/src/files-api/diff.ts`, through `@kairos/git`'s runner per M9 section 4.1): `diff --name-status|--numstat -z --find-renames --no-ext-diff --no-textconv <base_oid>`, `ls-files --others --exclude-standard -z`, `ls-tree -l`, `cat-file blob`, `rev-parse`. `GIT_OPTIONAL_LOCKS=0` and `GIT_LITERAL_PATHSPECS=1`; read timeouts answer `E_GIT_FAILED` with `error_class: "timeout"`. The index-reading commands run on a private copy of the index (`GIT_INDEX_FILE`), because `git diff <base>` rewrites a stale index under `index.lock` even with optional locks off, which would fail an agent's own `git add`. `core.fsmonitor` is forced off through `GIT_CONFIG_COUNT`/`KEY`/`VALUE` (M9 forbids `-c`), so a repository's fsmonitor hook never runs. Blob bytes go through `Git.runBytes`, the shared runner's byte form.
- **Bounds.** At most 5,000 files and 240,000 encoded bytes per list (`truncated`), filled with tracked changes first and untracked files after; untracked files are line-counted within 64 MiB and 2 s per request (`counts_truncated`); one file's two texts share the 240,000-byte `file.read` budget (`too_large`). Binary means NUL in the first 8,000 bytes or not UTF-8. A symlink diffs as its target text, as Git stores it. `eol_changed` and `bom_changed` flag changes a text view cannot draw. A file replaced by a directory reads as deleted.
- **Errors.** `E_NOT_FOUND` with `reason: "no_base"` (no recorded base) or `"base_missing"` (the commit is gone); root and path errors as in section 5.
- **Tests.** `services/kairosd/test/files-diff.test.mjs` (18) on a temp repository: every status, renames with `old_path`, binary, large, missing base, path rules, bounds, the read-only audit, timeouts, and the wire.

### 8.2 `file.read_bytes` (KAI-122 lane H, the maintainer 2026-12-04)

- **Body.** `{ root, path, offset?, length? }` (any root kind; `length` 1 to 147,456, default 147,456) answers `{ path, size, offset, length, data_base64, media_type, disk_revision, mtime_ms, eof, too_large }`. One page carries at most 147,456 bytes, which base64 makes 196,608 characters, the `canvas.read` page, inside the 262,144-byte control body. `disk_revision` is the whole-file SHA-256 `file.read` and `file.stat` report (cached by inode, size, mtime and ctime, so paging hashes once); a client restarts when it changes between pages.
- **Bounds.** A file over 25 MiB (`BYTES_FILE_MAX`) answers `too_large: true`, `disk_revision: null` and no data, without hashing it. Offsets past the end answer an empty page with `eof`.
- **Media type** (`content.ts` `mediaTypeOf`): PNG, JPEG, GIF, WebP and PDF only when the extension and the magic bytes agree (`%PDF-` within the first 1,024 bytes), SVG by extension, everything else `application/octet-stream`. Every page reads the first 1,024 bytes to name it, so pages may be fetched in any order.
- **Rules.** Section 5 exactly: `normalizePath`, `resolveInside`, and `openChecked`'s after-open identity check. Not remote (`remote_access: null`).
- **Tests.** `services/kairosd/test/files-read-bytes.test.mjs` (5): media types, paging and reassembly, the revision across pages and against `file.stat`, the 25 MiB edge, root and path refusals, and the wire through a real kairosd (strict schema, a full page under the control-body cap, `E_SCHEMA` for bad windows).

### 8.3 Task outputs: `file.outputs.list`, `file.outputs.read`, `file.outputs.open` (KAI-156 lane D)

Agents write deliverables to the task's `outputs/` folder (`<support>/tasks/<KEY>/outputs/`, for example the ECC PR bot's `REPORT.md`). Three rows serve it with **`outputs/` itself as the root**, so section 5's rules confine them to that folder, not to the whole task folder: `..` and absolute paths answer `E_PATH_TRAVERSAL`; a symlink resolving outside `outputs/` (even to `plan.md` beside it) answers `E_PATH_SYMLINK`; `outputs/` itself must be a plain directory (a symlink there answers `E_PATH_SYMLINK`, a file `E_INVALID_ARGUMENT`). Paths in bodies are relative to `outputs/`. Code: `services/kairosd/src/files-api/outputs.ts` and `service.ts`.

- **`file.outputs.list {task_id}`** (Query; desktop, cli; remote `observe`) answers `{exists, entries: [{path, name, size, mtime_ms}], truncated}`: regular files at any depth up to 32 folders, **newest mtime first**, path breaking ties. Dot names (and their folders), symlinks, and `.git` are skipped. A missing `outputs/`, or a known task whose own folder is not made yet, answers `exists: false` with no entries (the empty state), not an error; an unknown task is `E_NOT_FOUND`. Caps are `file.list`'s (5,000 entries, 240,000 encoded bytes, `truncated`).
- **`file.outputs.read {task_id, path, offset?, length?}`** (Query; desktop, cli; remote `observe`) answers exactly `file.read`'s body (tiers, windows, revision) for a file under `outputs/`. Missing folder: `E_NOT_FOUND` with `details.reason: "outputs_missing"`.
- **`file.outputs.open {command_id, task_id, path, action}`** (Mutation, receipted; desktop, cli; never remote). kairosd runs `/usr/bin/open -R <abs>` for `reveal` (a file, a folder, or the empty path for `outputs/` itself) or `/usr/bin/open <abs>` for `open`, with no shell; the absolute path always starts with `/`, so it is never read as an option. `open` takes only regular files with a document or media extension (`OPENABLE_EXTENSIONS`: Markdown, text, CSV/TSV, JSON, YAML, XML, diffs, PDF, RTF, Office and iWork, images, audio and video); anything else (`.app`, `.command`, scripts, `.webloc`, HTML, unknown) answers `E_INVALID_ARGUMENT` with `details.reason: "not_openable"`, so a click never runs code an agent wrote. A failed `open` is `E_IO` and commits no receipt; a retry with the same `command_id` replays the receipt without opening again. `DaemonOptions.filesOpenPath` replaces the opener in tests.
- **Why new rows, not `file.list` on the task root.** The general file rows stay desktop-only (`remote_access` null), and their confinement is the whole task folder. The phone needs exactly the outputs, read-only, scoped by task (M12 `RemoteProjectScope` resolves `task_id`).
- **Clients.** Desktop: the Evidence tab leads with an Outputs section (`apps/desktop/src/renderer/viewers/OutputsSection.tsx`, model `outputs.ts`), polling `file.outputs.list` every 3 s while visible (the next poll armed after the previous one settles), with Markdown opening rendered in the document panel (task root, `outputs/<path>`), document and media types opening in their default app (falling back to reveal on `not_openable`), and a per-row and folder Reveal in Finder. Phone: the Plans screen's Outputs segment (`mobile/OutputsView.tsx`) lists the same and renders Markdown read-only through `file.outputs.read`; other files say to open them on the Mac.
- **Tests.** `services/kairosd/test/files-outputs.test.mjs` (9): empty and missing states, order and skipped names, depth and caps, read confinement (`..`, symlinks out of `outputs/` into the task folder and beyond, a symlinked `outputs/`), reveal and open with receipts, replay and `not_openable`, opener failure, and the wire through a real kairosd; `remote-gateway.test.mjs` (scope: in-scope list and read, out-of-scope `E_NOT_FOUND`, open `E_ROLE_FORBIDDEN`); `apps/desktop/test/outputs-view.test.mjs` (12).

### 8.4 `file.repo_status` and Review's project view (KAI-241, the maintainer 2026-12-16)

- **Body.** `{ project_id, fetch? }` (Query; desktop, cli; `remote_access: null`) answers the project's primary checkout: `{ path, main_branch, checked_out, main_oid, head_oid, upstream, ahead, behind, fetched_at_ms, fetch_error, incoming, outgoing, recent, files, files_truncated }`. `main_branch` comes from the repository's recorded integration ref, `upstream` is `origin/<main_branch>` or null, `incoming` and `outgoing` list at most 30 commits, `recent` 15, and `files` are the checkout's uncommitted changes as `file.diff` entries.
- **Git** (`services/kairosd/src/files-api/repo-status.ts`). Reads only, except that `fetch: true` runs `git fetch --prune` of origin first, which moves remote-tracking refs and nothing else. It never pulls, merges or touches the checkout. A failed fetch is not an error: `fetch_error` says why and the numbers are from the last fetch.
- **Errors.** `E_NOT_FOUND` with `reason: "no_repository"` for a project with no repository here.
- **Project view.** Review shows it when no task is picked, when the user picks the project in the queue rail's menu, and from the title's search: **Main branch** (`renderer/review/BranchPanel.tsx`: up to date, commits to pull, commits to push, uncommitted files, latest commits), **Worktree** (the `repository` root's tree) and **Docs** (`renderer/files/DocsPanel.tsx`: the project's files above the repository's docs folder and root Markdown). It reads at once, checks origin when the last fetch is over a minute old, and again on Refresh; nothing polls. The built-in All project has no repository, so it keeps its folder's tree.
- **Title search.** In Review and Prototype the title opens `renderer/shell/ScopePicker.tsx`: the project pinned on top, then tasks, open first and completed ones while searching.
- **Tests.** `services/kairosd/test/files-repo-status.test.mjs` (8), `apps/desktop/test/review-project-view.test.mjs`, `review-project-layout.test.mjs`, and `policy_tests.rs` (`kai241_...`). Screens: the demo harness's `review-project*` and `review-search*` scenarios.

### 8.5 `file.resolve` and `file.open` (KAI-338)

- **`file.resolve { path, context? }`** (Query; desktop, cli; `remote_access: null`). Purely read-only: strips `file://` (empty host or `localhost` only, percent-decoded) and expands leading `~/`, refuses NUL, backslashes, non-local hosts, `..`, and `.git` segments, and maps the target to `{ status: "root" | "root_dir" | "outside" | "outside_dir" | "missing", root?, path?, abs_path?, name?, openable?, reason? }`. Relative paths check `context` roots in order (`workspace`, `task`, `project`, `repository`). Absolute paths check `context` roots and then all known local roots (longest realpath wins, context roots breaking ties). Never reads file contents.
- **`file.open { command_id, root, path, action }` or `{ command_id, abs_path, action }`** (Mutation, receipted; desktop, cli; `remote_access: null`). Opens or reveals a file on this Mac via `/usr/bin/open` (no shell), reusing `OPENABLE_EXTENSIONS` from `outputs.ts`. For `action: "open"`, both the requested basename and the resolved real basename must be openable, else `E_INVALID_ARGUMENT` with `details.reason: "not_openable"`. Root-scoped calls use `resolveInside`; outside-root `abs_path` calls refuse non-absolute paths, `.git` segments, and broken symlinks.
- **Clients.** Agent Chat (`chat/ChatView.tsx`, `AgentPane.tsx`, `SupervisePanel.tsx`) and QChat (`qchat/QChatPanel.tsx`) parse `file://`, absolute, `~/`, and relative file links and call `file.resolve` on click: root files open in Review (`keepReview: true`), outside-root files show an inline prompt (Open / Reveal / Copy). Double-clicking a file in Review's Worktree (`files/FileTreePanel.tsx`) calls `file.open` with `action: "open"`, prompting inline with Reveal in Finder on `not_openable`.

## 9. Deferred

- **`file.watch`** (M4 Stream class, bounded queue, re-snapshot on overrun; P7 step 5). Until then, renderers poll `file.stat`.
- **`file.search`** (M4 section 6.6 Query row). `file.diff` shipped in KAI-091 lane 9; see section 8.1.
- **Service-owned drafts** (master plan M17 "Draft recovery", P7 steps 2 and 4).
- **Chunked save** for buffers over one control frame, and a binary-frame read for faster paging (`file.read_bytes` pages base64 in control frames).
- **Windows** path rules (reparse points, case rules, DACLs): `Phase P`, not tested.

## 10. Open questions

1. Should `file.save` gain a chunked upload so `full` and `plain` files over about 190 KB can be saved? (KAI-091 morning question.)
2. Should a closed task's context folder stay writable? This draft allows it, as Focus Queue does.

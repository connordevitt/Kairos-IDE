// The Files group (draft M17): `file.list`, `file.read`, `file.stat`, `file.save`, `file.diff` (KAI-091 lane 9), `file.read_bytes` (KAI-122 lane H), and `file.outputs.*` (KAI-156 lane D).
export { FILES_HANDLER_MODULE, FILES_ROOT_QUERY } from "./store.js";
export { OPENABLE_EXTENSIONS, OUTPUTS_DEPTH, OUTPUTS_DIR, isOpenable, listOutputs, outputsFolder, type OpenPath, type OutputEntry } from "./outputs.js";
export { createFilesService, storageRootResolver, LIST_MAX_BYTES, LIST_MAX_ENTRIES, STAT_MAX_PATHS, type FilesService, type RootResolver, type ResolvedRoot } from "./service.js";
export { FULL_MAX_BYTES, PLAIN_MAX_BYTES, LONG_LINE_CHARS, READ_WINDOW_MAX, BYTES_FILE_MAX, BYTES_PAGE_MAX, mediaTypeOf } from "./content.js";
export { READ_ENV, cliDiffGit, createDiffService, parseNameStatus, parseNumstat, DIFF_BODY_BUDGET, DIFF_MAX_FILES, DIFF_TEXT_BUDGET, UNTRACKED_COUNT_BUDGET, type DiffGit, type DiffService } from "./diff.js";
export { createRepoStatus, parseCommits, REPO_COMMITS_MAX, REPO_RECENT_MAX, type RepoCommit, type RepoStatus } from "./repo-status.js"; // KAI-241

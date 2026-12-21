// kairosd's central context files (outline 1.4 wired into the daemon, M6 section 8). It holds the
// one `ContextFiles` instance: it creates the B2 layout from M5 identity, keeps the path-and-hash
// index in `kairos.db`, and rescans on startup, reconnect, and watcher gaps. The 1.7 launch lane
// reads context through `files`, so the daemon exposes the same instance it rescans.
//
// Context files never block the daemon: every failure here is traced as an attention event and
// the daemon carries on (M6 section 9).
import { CONTEXT_HANDLER_MODULE, ContextFiles, ID_PATTERN, StorageFileIndex, type LayoutInput, type RescanReport, type StorageLike } from "@kairos/context";
import { isAppProject } from "@kairos/domain/project-rules";
import type { IdentityStore } from "../identity/index.js";
import { PLACEMENT_HANDLER_MODULE } from "./store.js";

/** Pass these in `openStorage`'s `handlerModules` next to `IDENTITY_HANDLER_MODULES`. */
export const CONTEXT_HANDLER_MODULES: readonly string[] = [CONTEXT_HANDLER_MODULE, PLACEMENT_HANDLER_MODULE];
export { createContextService, type ContextService } from "./placement.js";
export { createCaptureFeed, PROVISIONAL_CAPTURE_CLASSIFIER, storageScopeResolver, type CaptureFeed } from "./capture-feed.js";

type Trace = (event: string, fields: object) => void;

export interface ContextRuntime {
  /** The daemon-held service. Later lanes read context files through it. */
  readonly files: ContextFiles;
  /** Startup: reconcile the index with the disk, create what is missing, rebuild missing generated files. */
  start(): Promise<void>;
  /** A client or the host link reconnected: pick up new tasks and rescan. Never throws. */
  reconnect(): Promise<void>;
  /**
   * An agent's hook connected, which happens on every tool call: create the files of tasks and projects
   * that are new since the last look, and rescan nothing else (KAI-240). Never throws.
   */
  hookConnected(): Promise<void>;
  /** Start the fs watcher (step 8). Returns a function that stops it. */
  watch(): () => void;
  /**
   * Shutdown: refuse new reconnects and resolve once the queued start and reconnect work has
   * finished, so none of it reads storage or traces after the daemon stops. Never rejects.
   */
  close(): Promise<void>;
}

const PAGE = 500;
/** A rescan that found nothing is logged only when it took longer than this. */
const SLOW_RESCAN_MS = 2_000;

/**
 * Whether a rescan is worth a log line: it found a change or was slow. A failed one has its own line.
 * The others were 64 % of kairosd's log (KAI-240).
 */
export function worthLogging(report: RescanReport): boolean {
  return report.added.length + report.changed.length + report.missing.length + report.restored.length > 0
    || report.durationMs > SLOW_RESCAN_MS;
}

/**
 * Projects and tasks whose files this host must not start (M21 section 7, KAI-193 L7): another Mac
 * made them, so their files come from there, or this Mac does not keep the project. A blank starter
 * file made here would compete with the real one.
 */
export interface FilesElsewhere {
  projects: ReadonlySet<string>;
  tasks: ReadonlySet<string>;
}
const NOTHING_ELSEWHERE: FilesElsewhere = { projects: new Set(), tasks: new Set() };

/**
 * The layout input comes from M5 identity reads and nowhere else. A task's folder is named by its
 * `key` (M8 section 3.1) and a project's by its `project_id`. An ID that is not one safe path
 * component is skipped and traced, so one bad row cannot stop the rest.
 */
export async function loadLayoutInput(identity: IdentityStore, trace: Trace, elsewhere: FilesElsewhere = NOTHING_ELSEWHERE): Promise<LayoutInput> {
  const input: LayoutInput = { projects: [], tasks: [] };
  const safe = (kind: string, id: string): boolean => {
    if (ID_PATTERN.test(id)) return true;
    trace("context.skipped_id", { kind, id: id.slice(0, 80) });
    return false;
  };
  let after: string | null = null;
  for (;;) {
    const page = await identity.projectsAfter(after, PAGE);
    for (const project of page) {
      // KAI-187: All has no project folder files; its only file is the user scope's data.md.
      if (isAppProject(project.project_id) || elsewhere.projects.has(project.project_id)) continue;
      if (safe("project", project.project_id)) input.projects.push({ projectId: project.project_id });
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1]!.project_id;
  }
  after = null;
  for (;;) {
    const page = await identity.tasksAfter(null, after, PAGE);
    for (const task of page) {
      if (elsewhere.tasks.has(task.task_id)) continue;
      if (safe("task key", task.key) && safe("project", task.project_id)) {
        input.tasks.push({ taskId: task.key, projectId: task.project_id, title: task.title });
      }
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1]!.task_id;
  }
  return input;
}

export function createContext(options: { support: string; storage: StorageLike; identity: IdentityStore; trace: Trace; hintOverflow?: number | undefined; filesElsewhere?: () => Promise<FilesElsewhere> }): ContextRuntime {
  const { trace } = options;
  const some = (paths: string[]) => paths.slice(0, 10);
  const summary = (report: RescanReport) => ({
    reason: report.reason,
    // The first ten paths of each kind, so a trace reader can see what a rescan found without the index.
    changed_paths: some(report.changed),
    added_paths: some(report.added),
    missing_paths: some(report.missing),
    flagged_paths: report.flagged.slice(0, 10),
    total: report.total,
    added: report.added.length,
    changed: report.changed.length,
    missing: report.missing.length,
    restored: report.restored.length,
    flagged: report.flagged.length,
    skipped: report.skipped.length,
    ms: Math.round(report.durationMs),
  });
  const files = new ContextFiles({
    support: options.support,
    index: new StorageFileIndex(options.storage),
    ...(options.hintOverflow === undefined ? {} : { hintOverflow: options.hintOverflow }),
    onRescan: (report) => {
      if (worthLogging(report)) trace("context.rescan", summary(report));
    },
    onError: (reason, error) => trace("attention.context_rescan_failed", { reason, message: (error as Error).message }),
  });

  // One piece of context work runs at a time, and a reconnect queued behind running work is shared by every caller.
  let chain: Promise<void> = Promise.resolve();
  let started = false;
  let queuedReconnect: Promise<void> | null = null;
  let queuedHook: Promise<void> | null = null;
  let ensured = ""; // the layout input whose files were last created
  let closed = false;
  const serial = (work: () => Promise<void>): Promise<void> => (chain = chain.then(work, work));

  /** Reads identity and creates the files of tasks and projects the index has not seen. */
  async function ensureAll(onlyNew = false): Promise<void> {
    const input = await loadLayoutInput(options.identity, trace, await options.filesElsewhere?.());
    const key = JSON.stringify(input);
    if (onlyNew && key === ensured) return;
    const result = await files.ensure(input);
    ensured = key;
    if (result.created.length > 0) trace("context.ensure", { created: result.created.length, existing: result.existing.length });
  }

  return {
    files,
    start() {
      return serial(async () => {
        try {
          // Reconcile first, so edits made while the daemon was down are indexed before anything is created.
          await files.startup();
          await ensureAll();
          const regenerated = await files.regenerateMissing();
          if (regenerated.length > 0) trace("context.regenerated", { files: regenerated.length });
        } catch (error) {
          trace("attention.context_startup_failed", { message: (error as Error).message });
        } finally {
          started = true;
        }
      });
    },
    reconnect() {
      // A hello that arrives while the daemon is still starting is covered by the startup rescan.
      if (!started || closed) return Promise.resolve();
      queuedReconnect ??= serial(async () => {
        queuedReconnect = null;
        try {
          await ensureAll();
          await files.reconnect();
          const regenerated = await files.regenerateMissing();
          if (regenerated.length > 0) trace("context.regenerated", { files: regenerated.length });
        } catch (error) {
          trace("attention.context_reconnect_failed", { message: (error as Error).message });
        }
      });
      return queuedReconnect;
    },
    hookConnected() {
      if (!started || closed) return Promise.resolve();
      queuedHook ??= serial(async () => {
        queuedHook = null;
        try {
          await ensureAll(true);
        } catch (error) {
          trace("attention.context_reconnect_failed", { message: (error as Error).message });
        }
      });
      return queuedHook;
    },
    watch() {
      const stop = files.watch();
      trace("context.watching", { support: "user, projects, tasks" });
      return stop;
    },
    close() {
      closed = true;
      // serial() runs work whether the previous step resolved or rejected, so the chain itself never rejects.
      return chain.catch(() => undefined);
    },
  };
}

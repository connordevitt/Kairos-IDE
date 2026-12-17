// KAI-110 lane 5: "Import from Focus Queue", master plan C2 narrowed to development-process staging
// (the maintainer authorized it in KAI-110; decision D1 option A: import the linked tasks). It stages any
// Focus Queue project's enabled development process in Kairos exactly as Focus Queue has it, and
// is repeatable. C2's rules, as this file applies them:
//
// - Explicit. Only `development.import_fq` (the CLI, or the desktop behind a confirm) starts it.
//   Kairos reads Focus Queue nowhere else, and never writes a Focus Queue file.
// - Fenced. The database writes are one storage command (fq-storage.ts), and every file write
//   happens under the development store's lock for the project, with that command inside the same
//   lock: files first, then the command and its receipt. Reconcile waits on the lock and reads the
//   tasks inside it, so it never sees the links without their tasks.
// - Backed up. Before any write: an SQLite online backup through storage (`backups/fq-import/`)
//   and a copy of the project folder beside it. The result names both.
// - Rehearsed on copies. `rehearse: true` runs the whole import against a copy of the database
//   and the project folder in a temporary support root, writes a report under `<support>/fq-import/`,
//   and leaves live state untouched. A live run needs a passing rehearsal of the same Focus Queue
//   input (by hash) within 24 hours, unless `skip_rehearsal` gives a reason.
// - Validated, with quarantine. Every record that cannot be imported is in the result and in
//   `<support>/projects/<id>/fq-import-report.md`.
import { createHash } from "node:crypto";
import { DEFAULT_GIT_PATH } from "../git-path.js";
import { constants } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PROJECT_ID_PATTERN } from "@kairos/context";
import {
  CONCEPT_FILE_NAME,
  CONTRACT_ROLES,
  PHASE_TITLES,
  appendConceptPrompts,
  cloneDevelopmentProcess,
  fileNameForArtifact,
  selectConceptPrompts,
  type ConceptPrompt,
} from "@kairos/domain/development";
import { Git, gitChildEnvironment } from "@kairos/git";
import { inputHash, kspError, KSP_LIMITS, type Role } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, uuidv7, type BackupReason, type BackupResult, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../ksp/handlers.js";
import { FQ_IMPORT_COMMAND, FQ_PROJECTS_BY_REPOSITORY_QUERY, FQ_TASKS_QUERY, type ImportCommandArgs } from "./fq-storage.js";
import { planFqImport, type FqPlan, type KairosTaskRow } from "./fq-plan.js";
import { FqImportError, listFqProjects, readFqInput, safeRelative, type FqInput, type FqQuarantine } from "./fq-source.js";
import { developmentFailure } from "./service.js";
import { DEVELOPMENT_PROJECT_QUERY, DEVELOPMENT_RECEIPT_QUERY, type ProjectRow } from "./storage.js";
import { checkNotLink, createDevelopmentStore, readText, storageKeyAliases, writeOwnerOnly, type DevelopmentStoreInternal } from "./store.js";

export const FQ_IMPORT_REPORT_FILE = "fq-import-report.md";
export const FQ_IMPORT_FOLDER = "fq-import";
export const FQ_REHEARSALS_FILE = "rehearsals.json";
/** A live import needs a passing rehearsal of the same input this recent (C2). */
export const FQ_REHEARSAL_MAX_AGE_MS = 24 * 3_600_000;

export interface FqStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
  backup(reason: BackupReason): Promise<BackupResult>;
}
export interface RehearsalStorage extends FqStorage {
  close(): Promise<void>;
}

export interface FqImportOptions {
  /** Kairos's `<support>`. */
  support: string;
  /** Focus Queue's support folder (read-only). */
  fqSupport: string;
  store: DevelopmentStoreInternal;
  storage: FqStorage;
  machineId: string | null;
  /** Opens storage on a rehearsal's temporary support root (the same handler modules as kairosd's). */
  openRehearsal: (supportDir: string) => Promise<RehearsalStorage>;
  gitPath?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
}

export interface FqImportService {
  /** `development.fq_projects`. */
  projects(body: Record<string, unknown>): Promise<object>;
  /** `development.import_fq`. */
  importFq(body: Record<string, unknown>, role: Role): Promise<object>;
}

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const stamp = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** Maps import, process, store and storage errors to KSP answers. */
function fqFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof FqImportError) return failWith(kspError(error.code, error.message, error.details));
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  if (e.code === "S_REVISION") return failWith(kspError("E_REVISION_CONFLICT", e.message ?? "a task changed during the import", e.details));
  if (e.code?.startsWith("E_") && STORAGE_CODES[e.code as keyof typeof STORAGE_CODES] === undefined) {
    return failWith(kspError(e.code, e.message ?? e.code, e.details));
  }
  return developmentFailure(error);
}

/** The project seeds Kairos writes (packages/context layout.ts), which an import replaces without a backup. */
function isKairosSeed(target: string, projectId: string, bytes: Buffer): boolean {
  const text = bytes.toString("utf8");
  if (text.trim() === "") return true;
  if (target === "plan.md") return text === `# ${projectId}: project plan\n\n## Current focus\n`;
  if (target === "prd.md") return text === `# ${projectId}: product requirements\n\n## Requirements\n`;
  return false;
}

async function readBytes(path: string): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** writeOwnerOnly for bytes: O_EXCL 0600 temp beside the target, fsync, rename. */
async function writeBytesOwnerOnly(file: string, bytes: Buffer): Promise<void> {
  const temp = join(dirname(file), `.${basename(file)}.${uuidv7().slice(-12)}.tmp`);
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(0o600);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Creates `relativeDir` under `root` (0700), refusing a symlink at any level. */
async function ensureDir(root: string, relativeDir: string): Promise<void> {
  let current = root;
  for (const part of relativeDir === "." || relativeDir === "" ? [] : relativeDir.split("/")) {
    current = join(current, part);
    if (!(await checkNotLink(current))) await mkdir(current, { mode: 0o700 });
  }
}

/** Copies a folder without following or copying symlinks. */
async function copyFolder(from: string, to: string): Promise<void> {
  await cp(from, to, {
    recursive: true,
    errorOnExist: false,
    filter: async (source) => !(await lstat(source)).isSymbolicLink(),
  });
}

/** The last rehearsal per Focus Queue project: its input hash and the Kairos project it was asked for (null: resolved). */
type Rehearsals = { schemaVersion: 1; rehearsals: Record<string, { input_hash: string; project_id: string | null; at: string; ok: boolean; report: string; error?: string }> };

async function readRehearsals(support: string): Promise<Rehearsals> {
  const text = await readText(join(support, FQ_IMPORT_FOLDER, FQ_REHEARSALS_FILE));
  if (text === null) return { schemaVersion: 1, rehearsals: {} };
  try {
    const parsed = JSON.parse(text) as Rehearsals;
    return parsed && typeof parsed.rehearsals === "object" && parsed.rehearsals !== null ? parsed : { schemaVersion: 1, rehearsals: {} };
  } catch {
    return { schemaVersion: 1, rehearsals: {} };
  }
}

/** The import's numbers, for the result and the report. */
export interface FqImportCounts {
  tasks_created: number;
  tasks_updated: number;
  tasks_unchanged: number;
  steps: number;
  links: number;
  dependencies: number;
  modules: number;
  contracts: number;
  documents_copied: number;
  documents_unchanged: number;
  concept_prompts: number;
}

type Target = { projectId: string; name: string; create: boolean; repository: ImportCommandArgs["repository"]; notes: string[] };

function reportMarkdown(r: Record<string, unknown>, fq: FqInput, plan: FqPlan, at: number): string {
  const counts = r["imported"] as FqImportCounts;
  const lines = [
    `# Focus Queue import: ${fq.project.name}`,
    "",
    `- **When:** ${new Date(at).toISOString()}`,
    `- **Mode:** ${r["rehearsal"] === true ? "rehearsal (on copies; live state untouched)" : "live"}`,
    `- **Focus Queue project:** ${fq.project.id} (${fq.projectDir})`,
    `- **Kairos project:** ${String(r["project_id"])}${r["project_created"] === true ? " (created by this import)" : ""}`,
    `- **Input hash:** ${fq.hash}`,
    `- **Phase:** ${PHASE_TITLES[plan.process.currentPhase]}`,
  ];
  const backups = r["backups"] as { database: string; project_folder: string | null } | null;
  if (backups !== null) lines.push(`- **Database backup:** ${backups.database}`, `- **Project folder backup:** ${backups.project_folder ?? "none (the folder did not exist)"}`);
  if (typeof r["skip_rehearsal"] === "string") lines.push(`- **Rehearsal skipped:** ${r["skip_rehearsal"]}`);
  lines.push("", "## Imported", "", "| Record | Count |", "|---|---|");
  for (const [key, value] of Object.entries(counts)) lines.push(`| ${key.replace(/_/g, " ")} | ${value} |`);
  lines.push("", "## Contracts", "");
  const contracts = r["contracts"] as { role: string; state: string }[];
  lines.push(...(contracts.length === 0 ? ["None signed in Focus Queue."] : contracts.map((c) => `- ${c.role}: ${c.state}`)));
  const kept = r["kept"] as string[];
  lines.push("", "## Kairos documents kept as backups", "", ...(kept.length === 0 ? ["None."] : kept.map((k) => `- ${k}`)));
  lines.push("", "## Quarantine", "", "Records the import could not take as they are. Nothing else was dropped.", "");
  const quarantine = r["quarantine"] as FqQuarantine[];
  if (quarantine.length === 0) lines.push("None.");
  else {
    lines.push("| Kind | Record | Detail |", "|---|---|---|");
    for (const q of quarantine) lines.push(`| ${q.kind} | ${q.subject} | ${q.detail.replace(/\|/g, "\\|")} |`);
  }
  const only = r["kairos_only"] as FqPlan["kairosOnly"];
  lines.push("", "## Kairos-only records replaced by this import", "");
  const onlyLines = [
    ...only.links.map((k) => `- link ${k}`),
    ...only.dependencies.map((k) => `- dependencies of ${k}`),
    ...only.modules.map((k) => `- module ${k}`),
  ];
  lines.push(...(onlyLines.length === 0 ? ["None."] : onlyLines));
  lines.push("", "## Reconcile after import", "");
  lines.push(...(plan.reconcileChanges.length === 0 ? ["No change: the imported process is already reconciled with the imported tasks."] : plan.reconcileChanges.map((c) => `- ${c}`)));
  const notes = r["notes"] as string[];
  if (notes.length > 0) lines.push("", "## Notes", "", ...notes.map((n) => `- ${n}`));
  return `${lines.join("\n")}\n`;
}

export function createFqImportService(options: FqImportOptions): FqImportService {
  const now = options.now ?? Date.now;
  const trace = options.trace ?? (() => {});
  const git = new Git({ gitPath: options.gitPath ?? DEFAULT_GIT_PATH, env: gitChildEnvironment(options.env ?? process.env, {}, null) });
  // One import at a time: two imports would race on the same Focus Queue tasks.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.catch(() => undefined).then(work);
    chain = next;
    return next;
  };

  type ReceiptRow = { command_type: string; input_hash: string; result_json: string; committed_at: number };
  function answer(row: ReceiptRow, meta: CommandMeta, replayed: boolean): object {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    return {
      ...(JSON.parse(row.result_json) as Record<string, unknown>),
      receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed },
    };
  }

  /** The repository's top level, real path, when the Focus Queue path is a Git work tree here. */
  async function repositoryOf(path: string): Promise<{ row: NonNullable<ImportCommandArgs["repository"]>; top: string } | { error: string } | null> {
    if (path === "") return null;
    try {
      await lstat(path);
    } catch {
      return null;
    }
    try {
      const info = await git.repoInfo(path);
      const top = await realpath(info.toplevel);
      return { top, row: { machine_id: options.machineId ?? "", common_dir: await realpath(info.commonDir), primary_path: top, integration_ref: "refs/heads/main" } };
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  /** Reuse the named project, else the one whose repository is Focus Queue's, else create one. */
  async function resolveTarget(storage: FqStorage, fq: FqInput, projectId: string | undefined): Promise<Target> {
    const notes: string[] = [];
    if (projectId !== undefined) {
      const row = await storage.query<ProjectRow>(DEVELOPMENT_PROJECT_QUERY, { project_id: projectId, machine_id: options.machineId });
      if (row.project === null) throw new FqImportError("E_NOT_FOUND", `project ${projectId} does not exist`, { project_id: projectId });
      return { projectId, name: row.project.name, create: false, repository: null, notes };
    }
    const repo = await repositoryOf(fq.project.repositoryPath);
    if (repo !== null && "top" in repo) {
      const matches = await storage.query<{ id: string; name: string }[]>(FQ_PROJECTS_BY_REPOSITORY_QUERY, { primary_path: repo.top, machine_id: options.machineId });
      if (matches.length > 1) {
        throw new FqImportError("E_INVALID_ARGUMENT", `Several Kairos projects use ${repo.top}: ${matches.map((m) => `${m.name} (${m.id})`).join(", ")}. Name one with --project.`, { project_ids: matches.map((m) => m.id) });
      }
      if (matches.length === 1) return { projectId: matches[0]!.id, name: matches[0]!.name, create: false, repository: null, notes };
    }
    if (repo !== null && "error" in repo) notes.push(`repository not added: ${fq.project.repositoryPath} is not a Git work tree here (${repo.error})`);
    else if (repo === null && fq.project.repositoryPath !== "") notes.push(`repository not added: ${fq.project.repositoryPath} does not exist on this machine`);
    if (options.machineId === null && repo !== null && "row" in repo) notes.push("repository not added: kairosd has no machine id");
    return {
      projectId: uuidv7(now()),
      name: fq.project.name,
      create: true,
      repository: repo !== null && "row" in repo && options.machineId !== null ? repo.row : null,
      notes,
    };
  }

  interface RunContext {
    support: string;
    storage: FqStorage;
    store: DevelopmentStoreInternal;
    fq: FqInput;
    target: Target;
    meta: CommandMeta;
    rehearsal: boolean;
    skipRehearsal: string | null;
  }

  /** The import proper: backups, plan, then files and the database command under the project's lock. */
  async function run(ctx: RunContext): Promise<{ row: ReceiptRow; replayed: boolean; result: Record<string, unknown> }> {
    const { fq, target, storage, store } = ctx;
    const at = now();
    const projectDir = store.projectDir(target.projectId);
    // Backed up, before any write: the database online, the project folder by copy.
    const database = await storage.backup("fq-import");
    let folderBackup: string | null = null;
    if (await checkNotLink(projectDir)) {
      folderBackup = join(ctx.support, "backups", "fq-import", `project-${target.projectId}-${stamp(at)}`);
      await mkdir(dirname(folderBackup), { recursive: true, mode: 0o700 });
      await copyFolder(projectDir, folderBackup);
    }
    const existing = target.create ? null : await store.load(target.projectId); // a malformed file refuses the import
    const tasks = await storage.query<KairosTaskRow[]>(FQ_TASKS_QUERY, { keys: Object.keys(fq.process.links).concat(Object.keys(fq.process.dependencies), ...Object.values(fq.process.dependencies)), project_id: target.projectId });
    const plan = planFqImport({ fq, projectId: target.projectId, tasks, existing });

    const created = !(await checkNotLink(projectDir));
    const documents = { copied: 0, unchanged: 0 };
    const kept: string[] = [];
    let conceptAdded = 0;
    let receipt: { row: ReceiptRow; replayed: boolean; result: Record<string, unknown> } | null = null;
    try {
      await store.mutateQuiet(target.projectId, async (process) => {
        await checkNotLink(join(ctx.support, "projects"));
        await ensureDir(ctx.support, "projects");
        await ensureDir(join(ctx.support, "projects"), target.projectId);
        // Documents: Focus Queue's bytes; a differing Kairos file that is not a seed is kept first.
        for (const doc of fq.documents) {
          await ensureDir(projectDir, dirname(doc.target));
          const file = join(projectDir, doc.target);
          await checkNotLink(file);
          const current = await readBytes(file);
          if (current !== null && current.equals(doc.bytes)) {
            documents.unchanged += 1;
            continue;
          }
          if (current !== null && !isKairosSeed(doc.target, target.projectId, current)) {
            const backup = `${doc.target}.kairos-backup-${stamp(at)}`;
            await rename(file, join(projectDir, backup));
            kept.push(backup);
          }
          await writeBytesOwnerOnly(file, doc.bytes);
          documents.copied += 1;
        }
        // Concept: each imported task's initial prompts, verbatim (Kairos's concept step).
        const conceptKeys = Object.entries(plan.process.links).filter(([, l]) => l.step === "concept").map(([k]) => k);
        const importedKeys = new Set([...plan.creates.map((c) => c.key), ...plan.updates.map((u) => u.key.toUpperCase()), ...plan.unchanged]);
        const prompts: ConceptPrompt[] = fq.prompts
          .filter((p) => importedKeys.has(p.taskKey))
          .map((p) => ({ sha256: sha256(p.text), text: p.text, receivedAt: p.at, taskKey: p.taskKey, source: "focus queue" }));
        const conceptName = fileNameForArtifact(plan.process, CONCEPT_FILE_NAME);
        if (prompts.length > 0 && safeRelative(conceptName) && !conceptName.includes("/")) {
          const file = join(projectDir, conceptName);
          await checkNotLink(file);
          const { markdown, added } = appendConceptPrompts(await readText(file), selectConceptPrompts(prompts, conceptKeys), target.name);
          if (added > 0) await writeOwnerOnly(file, markdown);
          conceptAdded = added;
        }
        // The process: Focus Queue's, every field, dates converted (fq-import.ts), replacing Kairos's.
        for (const key of Object.keys(process)) delete (process as unknown as Record<string, unknown>)[key];
        Object.assign(process, cloneDevelopmentProcess(plan.process));
      }, {
        keepUpdatedAt: true,
        after: async (write) => {
          const contracts = [];
          for (const role of CONTRACT_ROLES) {
            const signoff = plan.process.contracts[role];
            if (signoff === undefined) continue;
            const text = await readText(join(projectDir, role === "engineering" ? "agent-contract.md" : "orchestration.md"));
            contracts.push({ role, state: text === null ? "missing" : sha256(text) === signoff.sha256 ? "live" : "pending" });
          }
          const counts: FqImportCounts = {
            tasks_created: plan.creates.length,
            tasks_updated: plan.updates.length,
            tasks_unchanged: plan.unchanged.length,
            steps: Object.keys(plan.process.steps).length,
            links: Object.keys(plan.process.links).length,
            dependencies: Object.keys(plan.process.dependencies).length,
            modules: plan.process.modules.length,
            contracts: Object.keys(plan.process.contracts).length,
            documents_copied: documents.copied,
            documents_unchanged: documents.unchanged,
            concept_prompts: conceptAdded,
          };
          const reportPath = join(projectDir, FQ_IMPORT_REPORT_FILE);
          const result: Record<string, unknown> = {
            project_id: target.projectId,
            project_name: target.name,
            fq_project_id: fq.project.id,
            rehearsal: ctx.rehearsal,
            input_hash: fq.hash,
            imported: counts,
            contracts,
            backups: ctx.rehearsal ? null : { database: database.path, project_folder: folderBackup },
            kept,
            quarantine: plan.quarantine,
            kairos_only: plan.kairosOnly,
            reconcile_changes: plan.reconcileChanges,
            report_path: reportPath,
            notes: target.notes,
            ...(ctx.skipRehearsal === null ? {} : { skip_rehearsal: ctx.skipRehearsal }),
          };
          const args: ImportCommandArgs = {
            project_id: target.projectId,
            create: target.create ? { name: target.name } : null,
            repository: target.repository,
            task_prefix: target.create && fq.project.taskPrefix !== "" ? fq.project.taskPrefix : null, // the handler checks it and notes a refusal
            creates: plan.creates,
            updates: plan.updates,
            event: write.written ? { project_id: target.projectId, enabled: write.process.enabled, phase: write.process.currentPhase } : null,
            result,
          };
          const outcome = await storage.command(FQ_IMPORT_COMMAND, args, ctx.meta);
          if (!("result" in outcome)) throw new Error("the Focus Queue import must commit an ordinary receipt");
          const row = await storage.query<ReceiptRow | null>(DEVELOPMENT_RECEIPT_QUERY, { command_id: ctx.meta.command_id });
          if (row === null) throw new Error("the Focus Queue import committed without its receipt");
          const committed = JSON.parse(row.result_json) as Record<string, unknown>;
          await writeOwnerOnly(reportPath, reportMarkdown(committed, fq, plan, at));
          receipt = { row, replayed: outcome.replayed, result: committed };
        },
      });
    } catch (error) {
      // A project this import was creating has no database row: remove the folder it started.
      if (target.create && created && receipt === null) await rm(projectDir, { recursive: true, force: true });
      throw error;
    }
    trace("development.fq_imported", { fq_project_id: fq.project.id, project_id: target.projectId, rehearsal: ctx.rehearsal, quarantine: plan.quarantine.length });
    return receipt!;
  }

  async function rehearse(base: Omit<RunContext, "support" | "storage" | "store" | "rehearsal">, requested: string | null): Promise<{ row: ReceiptRow; replayed: boolean; result: Record<string, unknown>; report: string }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "kairos-fq-rehearsal-")));
    await mkdir(join(root, "data"), { recursive: true, mode: 0o700 });
    const folder = join(options.support, FQ_IMPORT_FOLDER);
    await ensureDir(options.support, FQ_IMPORT_FOLDER);
    const at = now();
    const record = async (ok: boolean, report: string, error?: string): Promise<void> => {
      const rehearsals = await readRehearsals(options.support);
      rehearsals.rehearsals[base.fq.project.id] = { input_hash: base.fq.hash, project_id: requested, at: new Date(at).toISOString(), ok, report, ...(error === undefined ? {} : { error }) };
      await writeOwnerOnly(join(folder, FQ_REHEARSALS_FILE), `${JSON.stringify(rehearsals, null, 2)}\n`);
    };
    const reportCopy = join(folder, `rehearsal-${base.fq.project.id}-${stamp(at)}.md`);
    let storage: RehearsalStorage | null = null;
    try {
      // The copies: the database through an online backup, moved out of the live backups folder,
      // and the project folder when it exists.
      const copy = await options.storage.backup("fq-rehearsal");
      await cp(copy.path, join(root, "data", "kairos.db"));
      await chmod(join(root, "data", "kairos.db"), 0o600); // storage's A2 assertion: owner-only
      await rm(copy.path, { force: true });
      const liveDir = options.store.projectDir(base.target.projectId);
      if (await checkNotLink(liveDir)) await copyFolder(liveDir, join(root, "projects", base.target.projectId));
      storage = await options.openRehearsal(root);
      const store = createDevelopmentStore({ support: root, keyAliases: storageKeyAliases(storage) });
      const done = await run({ ...base, support: root, storage, store, rehearsal: true });
      await writeOwnerOnly(reportCopy, await readFile(join(store.projectDir(base.target.projectId), FQ_IMPORT_REPORT_FILE), "utf8"));
      await record(true, reportCopy);
      return { ...done, report: reportCopy };
    } catch (error) {
      await writeOwnerOnly(reportCopy, `# Focus Queue import rehearsal: ${base.fq.project.name}\n\nFailed: ${(error as Error).message}\n`).catch(() => {});
      await record(false, reportCopy, (error as Error).message).catch(() => {});
      throw error;
    } finally {
      await storage?.close().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  }

  return {
    async projects() {
      try {
        return { projects: await listFqProjects(options.fqSupport, trace) };
      } catch (error) {
        return fqFailure(error);
      }
    },

    async importFq(raw, role) {
      const commandId = raw["command_id"];
      if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
      const fqProjectId = raw["fq_project_id"];
      if (typeof fqProjectId !== "string" || fqProjectId === "") return invalid("fq_project_id must be a Focus Queue project id");
      const projectId = raw["project_id"];
      if (projectId !== undefined && (typeof projectId !== "string" || !PROJECT_ID_PATTERN.test(projectId))) return invalid("project_id must be a project id");
      const rehearsal = raw["rehearse"] === undefined ? false : raw["rehearse"];
      if (typeof rehearsal !== "boolean") return invalid("rehearse must be true or false");
      const skip = raw["skip_rehearsal"];
      if (skip !== undefined && (typeof skip !== "string" || skip.trim() === "")) return invalid("skip_rehearsal must be a nonblank reason");
      const body = { fq_project_id: fqProjectId, ...(projectId === undefined ? {} : { project_id: projectId }), ...(rehearsal ? { rehearse: true } : {}), ...(skip === undefined ? {} : { skip_rehearsal: skip }) };
      const meta: CommandMeta = { command_id: commandId, command_type: "development.import_fq", input_hash: inputHash(body), client_role: role };
      return serial(async () => {
        try {
          const prior = await options.storage.query<ReceiptRow | null>(DEVELOPMENT_RECEIPT_QUERY, { command_id: commandId });
          if (prior !== null) return answer(prior, meta, true);
          const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
          const at = now();
          if (minted > at + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
          if (at - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
          const fq = await readFqInput(options.fqSupport, fqProjectId);
          const target = await resolveTarget(options.storage, fq, projectId as string | undefined);
          const base = { fq, target, meta, skipRehearsal: (skip as string | undefined) ?? null };
          if (rehearsal) {
            const done = await rehearse(base, (projectId as string | undefined) ?? null);
            // The receipt is the copy's; the report now lives under <support>/fq-import/.
            return { ...answer(done.row, meta, done.replayed), report_path: done.report };
          }
          if (skip === undefined) {
            const last = (await readRehearsals(options.support)).rehearsals[fq.project.id];
            // The same input, into the same Kairos project as asked, within 24 hours.
            const fresh = last !== undefined && last.ok && last.input_hash === fq.hash && (last.project_id ?? null) === ((projectId as string | undefined) ?? null)
              && at - Date.parse(last.at) <= FQ_REHEARSAL_MAX_AGE_MS && Date.parse(last.at) <= at + 60_000;
            if (!fresh) {
              const again = `kairos development import-fq ${fq.project.id}${projectId === undefined ? "" : ` --project ${String(projectId)}`} --rehearse`;
              return failWith(kspError("E_REFUSED", `Rehearse this import first: ${again}. A live import needs a passing rehearsal of the same Focus Queue input into the same project within 24 hours, or --skip-rehearsal "<reason>".`, {
                code: "rehearsal_required",
                input_hash: fq.hash,
                ...(last === undefined ? {} : { last_rehearsal: { input_hash: last.input_hash, project_id: last.project_id ?? null, at: last.at, ok: last.ok } }),
              }));
            }
          }
          const done = await run({ ...base, support: options.support, storage: options.storage, store: options.store, rehearsal: false });
          return answer(done.row, meta, done.replayed);
        } catch (error) {
          return fqFailure(error);
        }
      });
    },
  };
}

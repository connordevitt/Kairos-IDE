// KAI-110 lane 3: the project wizard's KSP methods (kai-110-spec.md "Lane 3"):
//   project.discover      Query     { path } -> Git root, remotes, suggested remote, documents
//   project.github_check  Query     { directory, repository, create } -> account, check, error
//   project.setup         Mutation  { command_id, draft } -> { project_id, project_dir, repository_id?, receipt }
//   project.choose_path   Query     { kind, prompt } -> { paths }, desktop only (registry roles)
//   project.repositories  Query     { project_id } -> { project_id, repositories, folder }: where new agents can work (KAI-327)
//   project.validate      Query     { draft, scope: folder | all } -> { ok: true }, else Focus Queue's refusal
// project.setup follows the files API's order (files-api/service.ts `mutation`): replay first, then
// the effect (folder, GitHub repository, documents, development.json), then one receipted storage
// command that writes the project row, its task prefix and its repository membership.
import { isAbsolute } from "node:path";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolutePath, isId } from "@kairos/domain";
import { Git, GitError, gitChildEnvironment } from "@kairos/git";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, KspFailure } from "../ksp/handlers.js";
import type { StorageCodeMap } from "../ksp/identity.js";
import { receipted, type ReceiptedStorage } from "../ksp/receipted.js";
import { projectFolder, realRepositories, type ProjectRepositories } from "../launch/project-workspace.js";
import type { DevelopmentStore } from "./development-stand-in.js";
import { DRAFT_DEFAULTS, projectDirectory, ProjectSetupError, ProjectSetupService, type ExistingProject, type ProjectSetupDraft } from "./service.js";

export interface ProjectSetupKsp {
  discover(body: Record<string, unknown>): Promise<object>;
  githubCheck(body: Record<string, unknown>): Promise<object>;
  setup(body: Record<string, unknown>, role: string): Promise<object>;
  choosePath(body: Record<string, unknown>): Promise<object>;
  /** KAI-327: the checkouts and the folder launch/project-workspace.ts would choose from; reads only. */
  repositories(body: Record<string, unknown>): Promise<object>;
  /** Focus Queue's wizard checks: `folder` is validateWorkingFolder (step 1), `all` is validate (before Review). */
  validate(body: Record<string, unknown>): Promise<object>;
}

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const GITHUB_CODES: Readonly<Record<string, string>> = { cli_missing: "E_GH_MISSING", sign_in_required: "E_GH_AUTH", check_failed: "E_GH_FAILED", github_create_failed: "E_GH_FAILED" };

/** A refusal as a KSP error carrying Focus Queue's text, its kind, and the draft to retry with. */
function refusal(error: unknown, draft?: ProjectSetupDraft): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof ProjectSetupError) {
    return failWith(kspError(GITHUB_CODES[error.code] ?? "E_INVALID_ARGUMENT", error.message, { code: error.code, ...(draft === undefined ? {} : { draft }) }));
  }
  if (error instanceof GitError) return failWith(kspError(error.code, error.message, error.details));
  throw error;
}

const str = (body: Record<string, unknown>, field: string, max: number, required = true): string => {
  const value = body[field];
  if (value === undefined && !required) return "";
  return typeof value === "string" && value.length <= max ? value : invalid(`${field} must be a string of at most ${max} characters`, { field });
};

/** The wire draft, with Focus Queue's defaults for absent fields. */
export function draftOf(raw: unknown): ProjectSetupDraft {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid("draft must be an object", { field: "draft" });
  const d = raw as Record<string, unknown>;
  if (!isId(d["project_id"])) return invalid("draft.project_id must be a UUIDv7", { field: "draft.project_id" });
  const text = (field: keyof ProjectSetupDraft, max: number) => (d[field] === undefined ? (DRAFT_DEFAULTS as Record<string, unknown>)[field] as string : str(d, field, max));
  const flag = (field: keyof ProjectSetupDraft) => {
    const value = d[field];
    if (value === undefined) return (DRAFT_DEFAULTS as Record<string, unknown>)[field] as boolean;
    return typeof value === "boolean" ? value : invalid(`draft.${field} must be a boolean`, { field: `draft.${field}` });
  };
  const mode = d["folder_mode"] ?? "existing";
  if (mode !== "new" && mode !== "existing") return invalid("draft.folder_mode must be new or existing", { field: "draft.folder_mode" });
  const documents = d["documents"] ?? [];
  if (!Array.isArray(documents) || documents.length > 200 || !documents.every((p) => typeof p === "string" && p.length <= 4096)) {
    return invalid("draft.documents must be at most 200 paths", { field: "draft.documents" });
  }
  return {
    project_id: d["project_id"] as string,
    name: text("name", 200), task_prefix: text("task_prefix", 16), folder_mode: mode,
    folder_path: text("folder_path", 4096), new_folder_name: text("new_folder_name", 255), repository_path: text("repository_path", 4096),
    remote: text("remote", 2048), create_repository: flag("create_repository"), repository_name: text("repository_name", 2048),
    purpose: text("purpose", 20_000), audience: text("audience", 20_000), success_criteria: text("success_criteria", 20_000),
    documents: documents as string[], create_prd: flag("create_prd"),
    enable_development_process: flag("enable_development_process"), planning_guidelines: flag("planning_guidelines"),
  };
}

/** osascript for `project.choose_path` (macOS); a stub in tests. Null means cancelled. */
export type ChooseRunner = (script: string[], args: string[]) => Promise<string | null>;

export const osascriptChooser: ChooseRunner = (script, args) => new Promise((resolve, reject) => {
  const lines = script.flatMap((line) => ["-e", line]);
  // Ten minutes: the person is choosing; the dialog is theirs to dismiss.
  execFile("/usr/bin/osascript", [...lines, ...args], { timeout: 600_000, encoding: "utf8" }, (error, stdout, stderr) => {
    if (error === null) { resolve(stdout); return; }
    if (/-128|User canceled/i.test(String(stderr))) { resolve(null); return; }
    reject(new Error(String(stderr).trim() || error.message));
  });
});

/**
 * Windows: the standard folder or file dialog, from PowerShell. The prompt arrives in an environment
 * variable, never in the script text. Paths come back one per line; exit 2 means cancelled.
 */
export function windowsChooser(kind: "folder" | "documents", prompt: string): Promise<string | null> {
  const dialog = kind === "folder"
    ? "$d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = $env:KAIROS_CHOOSE_PROMPT; " +
      "if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) } else { exit 2 }"
    : "$d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = $env:KAIROS_CHOOSE_PROMPT; $d.Multiselect = $true; " +
      "$d.Filter = 'Documents (*.md;*.markdown;*.txt;*.pdf)|*.md;*.markdown;*.txt;*.pdf'; " +
      "if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write(($d.FileNames -join \"`n\")) } else { exit 2 }";
  // A topmost owner keeps the dialog in front of the Kairos window, not behind it.
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; " +
    "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; " +
    "StartPosition = 'CenterScreen'; Width = 1; Height = 1 }; $owner.Show(); $owner.Activate(); " + dialog;
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-STA", "-NonInteractive", "-Command", script],
      { timeout: 600_000, encoding: "utf8", windowsHide: true, env: { ...process.env, KAIROS_CHOOSE_PROMPT: prompt } },
      (error, stdout, stderr) => {
        if (error === null) { resolve(stdout); return; }
        if ((error as { code?: unknown }).code === 2) { resolve(null); return; }
        reject(new Error(String(stderr).trim() || error.message));
      });
  });
}

/** Focus Queue's NSOpenPanel choices as AppleScript: one folder, or several documents. */
export const CHOOSE_SCRIPTS = {
  folder: [
    "on run argv",
    "set chosen to choose folder with prompt (item 1 of argv)",
    "return POSIX path of chosen",
    "end run",
  ],
  documents: [
    "on run argv",
    "set chosen to choose file with prompt (item 1 of argv) of type {\"public.plain-text\", \"com.adobe.pdf\", \"net.daringfireball.markdown\", \"md\", \"markdown\"} with multiple selections allowed",
    "set out to \"\"",
    "repeat with f in chosen",
    "set out to out & POSIX path of f & linefeed",
    "end repeat",
    "return out",
    "end run",
  ],
} as const;

export interface ProjectSetupKspOptions {
  support: string;
  storage: ReceiptedStorage;
  codes: StorageCodeMap;
  service: ProjectSetupService;
  development: DevelopmentStore;
  machineId: string;
  gitPath: string;
  env: Record<string, string | undefined>;
  chooser?: ChooseRunner;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export function createProjectSetupKsp(options: ProjectSetupKspOptions): ProjectSetupKsp {
  const { service, storage } = options;
  const git = new Git({ gitPath: options.gitPath, env: gitChildEnvironment(options.env, {}, null) });
  const locks = new Map<string, Promise<void>>();
  const serial = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    locks.set(key, mine);
    await previous;
    try { return await work(); } finally { release(); if (locks.get(key) === mine) locks.delete(key); }
  };

  async function existingProjects(): Promise<ExistingProject[]> {
    const all: ExistingProject[] = [];
    let after: string | null = null;
    for (;;) {
      const page: { project_id: string; name: string; task_prefix?: string | null }[] = await storage.query("project.list", { after, limit: 500 });
      for (const p of page) all.push({ name: p.name, task_prefix: p.task_prefix ?? null });
      if (page.length < 500) return all;
      after = page.at(-1)!.project_id;
    }
  }

  /** The repository row project.add_repository would write: realpaths of Git's own answers. */
  async function repositoryFacts(path: string): Promise<Record<string, unknown>> {
    const info = await git.repoInfo(path);
    // The integration ref is the branch the repository is on, as Focus Queue's agents use it;
    // a detached or unborn HEAD keeps project.add_repository's default.
    const head = await new Promise<string>((resolve) => {
      execFile(options.gitPath, ["symbolic-ref", "--quiet", "HEAD"], { cwd: info.toplevel, env: gitChildEnvironment(options.env, {}, null), timeout: 5_000, encoding: "utf8" }, (error, stdout) => resolve(error === null ? stdout.trim() : ""));
    });
    return { machine_id: options.machineId, common_dir: await realpath(info.commonDir), primary_path: await realpath(info.toplevel), integration_ref: /^refs\/heads\/[^\s]+$/.test(head) ? head : "refs/heads/main", origin_url: await git.originKey(info.toplevel) };
  }

  return {
    async discover(body) {
      const path = str(body, "path", 4096);
      try { return await service.discover(path); } catch (error) { return refusal(error); }
    },

    async repositories(body) {
      const project = await storage.query<ProjectRepositories | null>("project.repositories", { project_id: body["project_id"] });
      if (project === null) return failWith(kspError("E_NOT_FOUND", "no project with that project_id"));
      return {
        project_id: project.project_id,
        repositories: realRepositories(project.repositories).map((r) => ({ repository_id: r.repository_id, path: r.primary_path })),
        folder: projectFolder(options.support, project),
      };
    },

    async githubCheck(body) {
      const directory = str(body, "directory", 4096);
      const repository = str(body, "repository", 2048);
      if (typeof body["create"] !== "boolean") return invalid("create must be a boolean", { field: "create" });
      if (!isAbsolute(directory)) return invalid("directory must be absolute", { field: "directory" });
      return service.githubCheck({ directory, repository, create: body["create"] });
    },

    async setup(body, role) {
      const draft = draftOf(body["draft"]);
      const commandId = typeof body["command_id"] === "string" ? body["command_id"] : "";
      // One setup per project folder at a time, then per command_id (the replay lock).
      return serial(`project:${draft.project_id}`, () => serial(`command:${commandId}`, async () => {
        // The draft as the effect left it (folder made, repository created), for a refusal after it.
        let working: ProjectSetupDraft | null = null;
        const out = await receipted<{ project_id: string; repository_id: string | null }>(storage, {
          type: "project.setup",
          handler: "project.setup",
          raw: body,
          fields: ["draft"],
          role,
          codes: options.codes,
          ...(options.now === undefined ? {} : { now: options.now }),
          effect: async () => {
            const current = { ...draft, documents: [...draft.documents] };
            working = current;
            try {
              const prepared = await service.prepare(current, await existingProjects());
              if (current.enable_development_process) {
                await options.development.mutate(current.project_id, (process) => {
                  process.enabled = true;
                  if (current.planning_guidelines) process.planningGuidelines = true;
                });
              }
              const repository = prepared.repository_path === "" ? null : await repositoryFacts(prepared.repository_path);
              return { project_id: current.project_id, name: current.name.trim(), task_prefix: current.task_prefix.trim().toUpperCase(), repository, folder: repository === null ? await realpath(prepared.workspace_path) : null };
            } catch (error) { return refusal(error, current); }
          },
        }).catch((error: unknown) => {
          // A refusal from the project row (a name taken meanwhile) still hands back the draft to retry with.
          const left = working as ProjectSetupDraft | null;
          if (error instanceof KspFailure && left !== null && error.error.details?.["draft"] === undefined) {
            return failWith({ ...error.error, details: { ...error.error.details, draft: left } });
          }
          throw error;
        });
        return {
          project_id: out.result.project_id,
          project_dir: projectDirectory(options.support, out.result.project_id),
          ...(out.result.repository_id === null ? {} : { repository_id: out.result.repository_id }),
          receipt: out.receipt,
        };
      }));
    },

    async validate(body) {
      const draft = draftOf(body["draft"]);
      const scope = body["scope"];
      if (scope !== "folder" && scope !== "all") return invalid("scope must be folder or all", { field: "scope" });
      try {
        if (scope === "folder") await service.validateWorkingFolder(draft);
        else await service.validate(draft, await existingProjects());
      } catch (error) { return refusal(error); }
      return { ok: true };
    },

    async choosePath(body) {
      const kind = body["kind"];
      if (kind !== "folder" && kind !== "documents") return invalid("kind must be folder or documents", { field: "kind" });
      const prompt = str(body, "prompt", 200);
      if (prompt.startsWith("-")) return invalid("prompt must not start with -", { field: "prompt" });
      const platform = options.platform ?? process.platform;
      if (platform !== "darwin" && platform !== "win32") return invalid("Choosing from a dialog needs macOS. Type the path instead.");
      const out = platform === "win32" && options.chooser === undefined
        ? await windowsChooser(kind, prompt)
        : await (options.chooser ?? osascriptChooser)([...CHOOSE_SCRIPTS[kind]], [prompt]);
      if (out === null) return { paths: [] };
      const paths = out.split("\n").map((p) => p.trim()).filter((p) => (platform === "win32" ? isAbsolutePath(p) : p.startsWith("/")))
        // A folder's POSIX path ends with "/"; Focus Queue's url.path has none.
        .map((p) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p));
      return { paths: kind === "folder" ? paths.slice(0, 1) : paths };
    },
  };
}

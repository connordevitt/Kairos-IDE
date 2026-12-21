// KAI-242 (the maintainer, 2026-12-16): each provider CLI's own model catalog, served as `models.list`
// (capacity.schema.json), so a CLI update brings its new models into the launch menus with no Kairos
// change. The lists typed into the app are only what a menu shows until the first answer. Nothing here
// sends a prompt, so no read uses tokens. Sources, each checked on 2026-12-16:
//   Codex        `codex debug models` (0.177.4): the raw catalog; visibility "list" only. When it fails,
//                $CODEX_HOME/models_cache.json, the file Codex keeps it in.
//   Claude       the Agent SDK handshake (2.1.350): `claude -p` in stream-json mode answers an
//                `initialize` control request with its models, before any prompt. No settings, hooks, or
//                MCP servers load, and no session is saved.
//   Copilot      its SDK server (1.0.121): `copilot --headless --stdio` answers the JSON-RPC call
//                `models.list` with the account's models and their efforts. No session is made.
//   Antigravity  `agy models` (1.5.30), one line per model and effort, only while `agy login --status`
//                says signed in: signed out, agy may open a Google sign-in (KAI-203).
//   Kimi         the [models."…"] tables Kimi Code keeps in $KIMI_CODE_HOME/config.toml (2.10.1).
//   Gemini       none: Gemini CLI prints no list. The app's built-in list stays.
// A CLI is asked again when its resolved binary changes (path, size, or modification time: an update),
// or when its reading is older than the caller's max_age_ms. An old reading of an unchanged binary is
// answered at once and refreshed behind it. A failed read keeps the last good list, marked stale, and is
// tried again after a minute, behind the answer: only a CLI's first read is waited for, at most
// CATALOG_WAIT_MS, so one slow or signed-out CLI never holds back the others. An installed CLI without a
// list yet is named in `unread`.
import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "./ksp/handlers.js";
import { antigravitySignIn } from "./launch/antigravity-sign-in.js";
import { providerPath } from "./launch/copilot.js";
import { resolveBinary } from "./launch/resolve-binary.js";

export type CatalogProvider = "claude" | "codex" | "kimi" | "copilot" | "antigravity";
export interface ProviderModel { model: string; label: string; efforts: string[] }
export interface ProviderModels { provider: CatalogProvider; models: ProviderModel[]; observed_at: string; stale: boolean }

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/;
/** Also what keeps an effort safe inside Codex's `-c model_reasoning_effort="…"`. */
const EFFORT = /^[a-z][a-z_-]{0,31}$/;
const MAX_MODELS = 100;

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const parse = (raw: string): Json | null => { try { return object(JSON.parse(raw)); } catch { return null; } };

/** Drops rows a launch could not use, and repeats; a missing label falls back to the model id. */
function clean(rows: { model: string; label: string; efforts: unknown[] }[]): ProviderModel[] {
  const out = new Map<string, ProviderModel>();
  for (const { model, label, efforts } of rows) {
    if (!MODEL.test(model) || out.has(model) || out.size >= MAX_MODELS) continue;
    const offered = efforts.filter((e): e is string => typeof e === "string" && EFFORT.test(e));
    out.set(model, { model, label: (label === "" ? model : label).slice(0, 80), efforts: [...new Set(offered)].slice(0, 16) });
  }
  return [...out.values()];
}

/** Codex's catalog, from the command or its cache file. "GPT-6.3-Astra" reads "GPT-6.3 Astra", as the menus write it. */
export function parseCodexModels(raw: string): ProviderModel[] {
  return clean(list(parse(raw)?.["models"]).map(object).filter((m): m is Json => m !== null && m["visibility"] === "list").map((m) => ({
    model: text(m["slug"]),
    label: text(m["display_name"]).replace(/^(GPT-\d[\d.]*)-(?=[A-Z])/, "$1 "),
    efforts: list(m["supported_reasoning_levels"]).map((level) => object(level)?.["effort"]),
  })));
}

/**
 * The handshake's models as full names first, then the aliases that follow the latest ("Opus (latest)").
 * Its "default" row only repeats another model, and every launch names its model (KAI-184).
 */
export function parseClaudeModels(models: unknown): ProviderModel[] {
  const named: { model: string; label: string; efforts: unknown[] }[] = [];
  const aliases: typeof named = [];
  for (const row of list(models).map(object)) {
    const value = text(row?.["value"]);
    if (row === null || value === "" || value === "default") continue;
    const efforts = row["supportsEffort"] === true ? list(row["supportedEffortLevels"]) : [];
    const resolved = text(row["resolvedModel"]) || value;
    // The undated name is the one the menus and saved choices use.
    named.push({ model: resolved.replace(/-20\d{6}$/, ""), label: text(row["displayName"]), efforts });
    if (/^[a-z]+$/.test(value) && value !== resolved) aliases.push({ model: value, label: `${value[0]!.toUpperCase()}${value.slice(1)} (latest)`, efforts });
  }
  return clean([...named, ...aliases]);
}

export function parseCopilotModels(models: unknown): ProviderModel[] {
  return clean(list(models).map(object).filter((m): m is Json => m !== null && object(m["policy"])?.["state"] !== "disabled").map((m) => ({
    model: text(m["id"]), label: text(m["name"]), efforts: list(m["supportedReasoningEfforts"]),
  })));
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/** `agy models` lines, "gemini-4-neon-high<TAB>Gemini 4 Neon (High)": one model per id without its effort. */
export function parseAntigravityModels(raw: string): ProviderModel[] {
  const rows = new Map<string, { model: string; label: string; efforts: string[] }>();
  for (const line of raw.split("\n")) {
    const [id = "", label = ""] = line.split("\t").map((part) => part.trim());
    if (id === "" || label === "") continue;
    const suffix = /^(.+)-([a-z]+)$/.exec(id);
    const shown = /^(.+) \(([A-Za-z]+)\)$/.exec(label);
    const effort = suffix !== null && shown !== null && EFFORT_ORDER.includes(suffix[2]!) && shown[2]!.toLowerCase() === suffix[2] ? suffix[2] : null;
    const model = effort === null ? id : suffix![1]!;
    const row = rows.get(model) ?? { model, label: effort === null ? label : shown![1]!, efforts: [] };
    if (effort !== null) row.efforts.push(effort);
    rows.set(model, row);
  }
  return clean([...rows.values()].map((r) => ({ ...r, efforts: r.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b)) })));
}

/** The [models."…"] tables of Kimi Code's config.toml: Kimi writes them itself, one key per line. */
export function parseKimiModels(raw: string): ProviderModel[] {
  const rows: { model: string; label: string; efforts: unknown[] }[] = [];
  for (const section of raw.split(/^(?=[ \t]*\[)/m)) {
    const model = /^[ \t]*\[models\."([^"\n]+)"\][ \t]*(?:#.*)?$/m.exec(section)?.[1];
    if (model === undefined) continue;
    const efforts = /^[ \t]*support_efforts[ \t]*=[ \t]*\[([^\]]*)\]/m.exec(section)?.[1] ?? "";
    rows.push({ model, label: /^[ \t]*display_name[ \t]*=[ \t]*"([^"\n]*)"/m.exec(section)?.[1]?.trim() ?? "", efforts: [...efforts.matchAll(/"([^"]*)"/g)].map((m) => m[1]) });
  }
  return clean(rows);
}

// ------------------------------------------------------------------- asking a CLI

const ASK_TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 16 * 1024 * 1024;
type Env = Record<string, string | undefined>;

/**
 * Runs `path args`, writes `input`, and answers the first value `pick` finds in the output so far, or
 * null when the CLI exits, fails, or runs out of time without one. `pick` sees `ended` true once, with the
 * whole output of a clean exit. The process is always stopped afterwards.
 */
export function ask<T>(path: string, args: string[], env: Env, input: string | null, pick: (output: Buffer, ended: boolean) => T | null, timeoutMs = ASK_TIMEOUT_MS): Promise<T | null> {
  return new Promise((resolve) => {
    // A folder with no project, so no repository's settings or instructions load.
    const child = spawn(path, args, { cwd: tmpdir(), env, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: T | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2_000).unref();
      resolve(value);
    };
    const attempt = (ended: boolean): void => {
      if (done) return;
      let value: T | null = null;
      try { value = pick(Buffer.concat(chunks), ended); } catch { /* not an answer */ }
      if (value !== null) finish(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on("error", () => finish(null));
    child.stdin.on("error", () => { /* the CLI closed its input; its exit decides */ });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) { finish(null); return; }
      chunks.push(chunk);
      if (input !== null) attempt(false);
    });
    child.on("close", (code) => { if (code === 0) attempt(true); finish(null); });
    if (input === null) child.stdin.end();
    else child.stdin.write(input);
  });
}

/** The models in Claude's answer to the handshake, once its line is complete; empty when it refused. */
function claudeAnswer(output: Buffer): ProviderModel[] | null {
  for (const line of output.toString("utf8").split("\n").slice(0, -1)) {
    const message = parse(line);
    if (message?.["type"] !== "control_response") continue;
    return parseClaudeModels(object(object(message["response"])?.["response"])?.["models"]);
  }
  return null;
}

/** The result of JSON-RPC request 1 among Content-Length framed messages; empty when it answered an error. */
function copilotAnswer(output: Buffer): ProviderModel[] | null {
  let at = 0;
  for (;;) {
    const head = output.indexOf("\r\n\r\n", at);
    if (head < 0) return null;
    const length = /content-length:\s*(\d+)/i.exec(output.toString("latin1", at, head))?.[1];
    if (length === undefined) return null;
    const end = head + 4 + Number(length);
    if (output.length < end) return null;
    const message = parse(output.toString("utf8", head + 4, end));
    if (message?.["id"] === 1) return parseCopilotModels(object(message["result"])?.["models"]);
    at = end;
  }
}

const whole = (parser: (raw: string) => ProviderModel[]) => (output: Buffer, ended: boolean): ProviderModel[] | null => (ended ? parser(output.toString("utf8")) : null);

// ------------------------------------------------------------------- sources

export interface CatalogSource {
  provider: CatalogProvider;
  /** What the CLI is now, changed by an update; null when it is not installed. */
  identity(): Promise<string | null>;
  /** The CLI's models; null or empty when it did not answer. */
  read(): Promise<ProviderModel[] | null>;
  /** What to show when `read` failed, possibly older than the CLI: always answered stale, and `read` tried again. */
  fallback?(): Promise<ProviderModel[]>;
}

async function fileIdentity(path: string): Promise<string | null> {
  try {
    const real = await realpath(path);
    const info = await stat(real);
    return `${real}|${info.size}|${info.mtimeMs}`;
  } catch { return null; }
}

export interface SourceOptions { env?: Env; systemDirs?: readonly string[] }

export function catalogSources(options: SourceOptions = {}): CatalogSource[] {
  const raw = options.env ?? process.env as Env;
  const home = raw["HOME"] || homedir();
  // A CLI started by an agent of Claude Code's would otherwise think it is nested in that session.
  const env: Env = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "CLAUDECODE" && !key.startsWith("CLAUDE_CODE_")));
  // Install folders only, never the login-shell fallback: that is a blocking spawn (as usage-limits.ts).
  const binary = (name: string): string | null => resolveBinary(name, raw, () => null, options.systemDirs);
  const cli = (provider: CatalogProvider, name: string, read: (path: string, env: Env) => Promise<ProviderModel[] | null>): CatalogSource => ({
    provider,
    async identity() { const path = binary(name); return path === null ? null : fileIdentity(path); },
    async read() { const path = binary(name); return path === null ? null : read(path, { ...env, PATH: providerPath(path, raw) }); },
  });
  // Copilot updates itself into this folder, one per version, and leaves the installed file as it was.
  const copilotVersions = async (): Promise<string> => {
    const root = join(home, "Library", "Caches", "copilot", "pkg");
    const platforms = await readdir(root).catch(() => [] as string[]);
    const versions = await Promise.all(platforms.map((p) => readdir(join(root, p)).catch(() => [] as string[])));
    return versions.flat().filter((v) => /^\d/.test(v)).sort().join(",");
  };
  const copilotCli = cli("copilot", "copilot", (path, env) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "models.list", params: {} });
    return ask(path, ["--headless", "--stdio", "--no-auto-update"], env, `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, copilotAnswer);
  });
  const copilot: CatalogSource = { ...copilotCli, async identity() { const file = await copilotCli.identity(); return file === null ? null : `${file}|${await copilotVersions()}`; } };
  const kimiConfig = join(raw["KIMI_CODE_HOME"] || join(home, ".kimi-code"), "config.toml");
  return [
    cli("claude", "claude", (path, env) => ask(path,
      ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"],
      env, `${JSON.stringify({ type: "control_request", request_id: "kairos-models", request: { subtype: "initialize" } })}\n`, claudeAnswer)),
    {
      ...cli("codex", "codex", (path, env) => ask(path, ["debug", "models"], env, null, whole(parseCodexModels))),
      fallback: async () => parseCodexModels(await readFile(join(raw["CODEX_HOME"] || join(home, ".codex"), "models_cache.json"), "utf8")),
    },
    { provider: "kimi", identity: () => fileIdentity(kimiConfig), read: async () => parseKimiModels(await readFile(kimiConfig, "utf8")) },
    copilot,
    cli("antigravity", "agy", async (path, env) => {
      const { GEMINI_API_KEY: _key, AGY_ADC_AUTH: _adc, ...rest } = env;
      const agy = { ...rest, ...antigravitySignIn(raw), AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
      const signedIn = await ask(path, ["login", "--status"], agy, null, (_output, ended) => (ended ? true : null));
      return signedIn === true ? ask(path, ["models"], agy, null, whole(parseAntigravityModels)) : null;
    }),
  ];
}

// ------------------------------------------------------------------- the catalog

/** No CLI is asked more often than this, whatever max_age_ms says, unless it was updated. */
export const CATALOG_FLOOR_MS = 60_000;
export const CATALOG_MAX_AGE_MS = 30 * 60_000;
/** The longest one request waits for a CLI's first read. */
export const CATALOG_WAIT_MS = 5_000;

/** `settled`: the identity whose first read has ended, well or not. */
interface Entry { identity: string | null; settled: string | null; attemptedAt: number; good: { models: ProviderModel[]; at: number; identity: string } | null; failed: boolean; pending: Promise<void> | null }

export class ModelCatalog {
  readonly #sources: readonly CatalogSource[];
  readonly #now: () => number;
  readonly #waitMs: number;
  readonly #entries = new Map<CatalogProvider, Entry>();

  constructor(sources: readonly CatalogSource[] = catalogSources(), now: () => number = Date.now, waitMs: number = CATALOG_WAIT_MS) {
    this.#sources = sources;
    this.#now = now;
    this.#waitMs = waitMs;
  }

  /** Every installed CLI: its list, or its name in `unread` when none has been read yet. */
  async list(maxAgeMs = CATALOG_MAX_AGE_MS): Promise<{ providers: ProviderModels[]; unread: CatalogProvider[] }> {
    let timer: NodeJS.Timeout | undefined;
    const cap = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.#waitMs); });
    const installed = await Promise.all(this.#sources.map(async (source) => {
      const identity = await source.identity().catch(() => null);
      if (identity === null) { this.#entries.delete(source.provider); return null; }
      await Promise.race([this.#refresh(source, identity, maxAgeMs), cap]);
      return { provider: source.provider, identity };
    }));
    clearTimeout(timer);
    const out = { providers: [] as ProviderModels[], unread: [] as CatalogProvider[] };
    for (const row of installed) {
      if (row === null) continue;
      const entry = this.#entries.get(row.provider);
      const good = entry?.good ?? null;
      if (good === null) out.unread.push(row.provider);
      else out.providers.push({ provider: row.provider, models: good.models, observed_at: new Date(good.at).toISOString(), stale: entry!.failed || good.identity !== row.identity });
    }
    return out;
  }

  /** Starts a read that is due, and waits for it only when it is this binary's first, or the caller wants it new. */
  async #refresh(source: CatalogSource, identity: string, maxAgeMs: number): Promise<void> {
    let entry = this.#entries.get(source.provider);
    if (entry === undefined) { entry = { identity: null, settled: null, attemptedAt: -Infinity, good: null, failed: false, pending: null }; this.#entries.set(source.provider, entry); }
    // A read already running may be of the CLI before its update: let it end, then compare.
    if (entry.pending !== null && entry.identity !== identity) await entry.pending;
    const due = entry.failed ? CATALOG_FLOOR_MS : Math.max(CATALOG_FLOOR_MS, maxAgeMs);
    if (entry.identity !== identity || this.#now() - entry.attemptedAt >= due) this.#read(source, entry, identity);
    if (entry.pending !== null && (entry.settled !== identity || maxAgeMs === 0)) await entry.pending;
  }

  #read(source: CatalogSource, entry: Entry, identity: string): void {
    if (entry.pending !== null) return;
    entry.identity = identity;
    entry.attemptedAt = this.#now();
    entry.pending = (async () => {
      let models = await source.read().catch(() => null) ?? [];
      entry.failed = models.length === 0;
      if (entry.failed && source.fallback !== undefined) models = await source.fallback().catch(() => []);
      if (models.length > 0) entry.good = { models, at: this.#now(), identity };
    })().finally(() => { entry.pending = null; entry.settled = identity; });
  }
}

/** `models.list`. */
export function registerModelCatalog(handlers: HandlerRegistry, catalog: ModelCatalog = new ModelCatalog()): void {
  handlers.register("models.list", async (request, body) => {
    const maxAge = body["max_age_ms"];
    if (maxAge !== undefined && !(Number.isSafeInteger(maxAge) && (maxAge as number) >= 0 && (maxAge as number) <= 86_400_000)) {
      failWith(kspError("E_INVALID_ARGUMENT", "max_age_ms must be an integer from 0 to 86400000"));
    }
    // A paired device reads the lists; it does not decide how often this Mac runs its CLIs.
    return catalog.list(typeof maxAge === "number" && request.role !== "remote" ? maxAge : undefined);
  });
}

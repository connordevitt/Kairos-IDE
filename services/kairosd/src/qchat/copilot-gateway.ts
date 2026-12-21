// One owned stdio MCP server for Copilot QChat. No shell interpreter or arbitrary executable is
// exposed. The mode's existing Kairos command prefixes remain the authority boundary.
import { fetchPublicResearch } from "./copilot-research.js";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { glob, lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { QCHAT_PROVIDERS, type QChatMode } from "@kairos/domain/qchat";
import { QCHAT_KAIROS_COMMANDS, QCHAT_ORCHESTRATOR_COMMANDS } from "./command.js";

const CAP = 1024 * 1024;
export interface GatewayOptions {
  mode: QChatMode;
  support: string;
  cwd: string;
  kairos: string;
  env: Record<string, string>;
  /** Test seam for deterministic replacement races; never accepted from the MCP configuration. */
  afterWriteOpen?: (path: string) => void | Promise<void>;
}
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, name: string): string => { if (typeof v !== "string" || v.includes("\0") || v.length > CAP) throw new Error(`invalid ${name}`); return v; };
const inside = (root: string, path: string): boolean => { const r = relative(root, path); return r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r); };

/** Argument arrays are matched as tokens, never executable shell text. No binary/argv escapes. */
export function gatewayCommandAllowed(mode: QChatMode, argv: readonly string[]): boolean {
  if (argv.length === 0 || argv.length > 200 || argv.some((v) => typeof v !== "string" || v.includes("\0") || v.length > CAP)) return false;
  if (argv.some((v) => v === "--" || /^--(?:support|socket|binary|codex-home|env|resume-arg|command)(?:=|$)/.test(v))) return false;
  const commands = mode === "orchestrator" ? QCHAT_ORCHESTRATOR_COMMANDS : QCHAT_KAIROS_COMMANDS;
  if (!commands.some((command) => command.split(" ").slice(1).every((part, index) => part === argv[index]))) return false;
  if ((argv[0] === "session" && argv[1] === "create") || (argv[0] === "schedule" && argv[1] === "add")) {
    const index = argv.indexOf("--provider");
    const equals = argv.find((v) => v.startsWith("--provider="))?.slice("--provider=".length);
    const provider = equals ?? (index < 0 ? undefined : argv[index + 1]);
    if (provider !== undefined && !(QCHAT_PROVIDERS as readonly string[]).includes(provider)) return false;
    if (argv[0] === "session" && provider === undefined) return false;
  }
  return true;
}

const schema = (properties: Record<string, object>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
export function gatewayTools(mode: QChatMode) {
  return [
    { name: "kairos_command", description: "Run a permitted Kairos CLI command. Supply argv tokens WITHOUT the initial kairos word; never shell syntax. Assistant and orchestrator command policies differ.", inputSchema: schema({ argv: { type: "array", items: { type: "string" }, minItems: 1 } }, ["argv"]) },
    { name: "read_file", description: "Read a UTF-8 file (up to 1 MiB). Relative paths use the project working directory.", inputSchema: schema({ path: { type: "string" } }, ["path"]) },
    { name: "list_files", description: "List files by a glob pattern relative to a directory. At most 500 results.", inputSchema: schema({ path: { type: "string" }, pattern: { type: "string" } }, ["path", "pattern"]) },
    { name: "search_files", description: "Search literal text in files matching a glob pattern. At most 500 matching lines.", inputSchema: schema({ path: { type: "string" }, pattern: { type: "string" }, query: { type: "string" } }, ["path", "pattern", "query"]) },
    { name: "write_task_file", description: "Create or replace a text file under Kairos support/tasks only. Repository code and other files cannot be written.", inputSchema: schema({ path: { type: "string" }, text: { type: "string" } }, ["path", "text"]) },
    { name: "edit_task_file", description: "Replace one exact, unique text occurrence in a file under Kairos support/tasks only.", inputSchema: schema({ path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" } }, ["path", "old_text", "new_text"]) },
    ...(mode === "orchestrator" ? [{ name: "web_fetch", description: "Read a public HTTPS or HTTP research page. No external messaging or form submission.", inputSchema: schema({ url: { type: "string" } }, ["url"]) }] : []),
  ];
}

async function readDescriptor(file: FileHandle): Promise<string> {
  const info = await file.stat();
  if (!info.isFile() || info.size > CAP) throw new Error("file is not a regular file of at most 1 MiB");
  const buffer = Buffer.alloc(CAP + 1);
  let bytes = 0;
  while (bytes <= CAP) {
    const next = await file.read(buffer, bytes, buffer.length - bytes, bytes);
    if (next.bytesRead === 0) break;
    bytes += next.bytesRead;
  }
  if (bytes > CAP) throw new Error("file grew beyond 1 MiB while reading");
  return buffer.toString("utf8", 0, bytes);
}
async function readText(path: string): Promise<string> {
  // Nonblocking open makes a path replaced by a FIFO safe to reject after fstat.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try { return await readDescriptor(file); } finally { await file.close(); }
}
async function writableTaskPath(options: GatewayOptions, input: string): Promise<{ path: string; root: string }> {
  const root = resolve(options.support, "tasks");
  const path = resolve(options.cwd, input);
  if (!inside(root, path) || root === path) throw new Error("writes are restricted to Kairos task files");
  if ((await lstat(root)).isSymbolicLink()) throw new Error("task root cannot be a symbolic link");
  const canonicalRoot = await realpath(root);
  let parent = dirname(path);
  while (true) {
    try { if (!inside(canonicalRoot, await realpath(parent))) throw new Error("task path escapes through a symbolic link"); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; parent = dirname(parent); }
  }
  await mkdir(dirname(path), { recursive: true });
  if (!inside(canonicalRoot, await realpath(dirname(path)))) throw new Error("task parent changed outside its root");
  return { path, root: canonicalRoot };
}
async function validateWriteDescriptor(file: FileHandle, target: { path: string; root: string }, options: GatewayOptions): Promise<void> {
  const descriptor = await file.stat();
  const current = await lstat(target.path);
  if (!descriptor.isFile() || descriptor.nlink !== 1 || current.isSymbolicLink() || !current.isFile()
    || descriptor.dev !== current.dev || descriptor.ino !== current.ino
    || await realpath(resolve(options.support, "tasks")) !== target.root
    || !inside(target.root, await realpath(target.path))) throw new Error("task write target is not a confined, regular, singly linked file");
}

function runKairos(options: GatewayOptions, argv: string[]): Promise<string> {
  return new Promise((done, reject) => {
    const child = spawn(options.kairos, argv, { cwd: options.cwd, env: { ...options.env, KAIROS_SUPPORT: options.support, KAIROS_QCHAT_CHILD: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d: Buffer) => { if (stdout.length < CAP) stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < CAP) stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => { const output = `${stdout}${stderr}`.slice(0, CAP); if (code === 0) done(output); else reject(new Error(`${output}\nKairos exit ${String(code)}`)); });
  });
}

export async function callGatewayTool(options: GatewayOptions, name: string, args: unknown): Promise<string> {
  if (!object(args) || !gatewayTools(options.mode).some((t) => t.name === name)) throw new Error("unknown tool or invalid arguments");
  if (name === "kairos_command") {
    const argv = args["argv"];
    if (!Array.isArray(argv) || !argv.every((v): v is string => typeof v === "string") || !gatewayCommandAllowed(options.mode, argv)) throw new Error("command refused by QChat policy");
    return runKairos(options, argv);
  }
  if (name === "web_fetch") return fetchPublicResearch(text(args["url"], "url"));
  const path = resolve(options.cwd, text(args["path"], "path"));
  if (name === "read_file") return readText(path);
  if (name === "list_files" || name === "search_files") {
    const rows: string[] = []; const query = name === "search_files" ? text(args["query"], "query") : null;
    for await (const file of glob(text(args["pattern"], "pattern"), { cwd: path })) {
      if (query === null) rows.push(file);
      else { try { const lines = (await readText(resolve(path, file))).split("\n"); for (let i = 0; i < lines.length && rows.length < 500; i++) if (lines[i]!.includes(query)) rows.push(`${file}:${i + 1}: ${lines[i]}`); } catch { /* unreadable/non-text search candidate */ } }
      if (rows.length >= 500) break;
    }
    return rows.join("\n").slice(0, CAP);
  }
  const provided = name === "write_task_file" ? text(args["text"], "text") : null;
  const old = name === "edit_task_file" ? text(args["old_text"], "old_text") : null;
  const replacement = name === "edit_task_file" ? text(args["new_text"], "new_text") : null;
  const target = await writableTaskPath(options, path);
  // Open without truncation or blocking. Validate the descriptor AND current path before any
  // content mutation: symlinks, replacement directories, hardlinks, and FIFOs cannot redirect it.
  const file = await open(target.path, constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600);
  try {
    await options.afterWriteOpen?.(target.path);
    await validateWriteDescriptor(file, target, options);
    let body = provided;
    if (body === null) {
      const existing = await readDescriptor(file);
      if (!old || existing.split(old).length !== 2) throw new Error("old_text must match exactly once");
      body = existing.replace(old, replacement!);
    }
    if (Buffer.byteLength(body, "utf8") > CAP) throw new Error("task file exceeds 1 MiB");
    await validateWriteDescriptor(file, target, options);
    await file.truncate(0);
    await file.writeFile(body);
  } finally { await file.close(); }

  return "Task file saved.";
}

/** MCP stdio transport: one bounded JSON-RPC object per line, no dependency or shell bridge. */
export async function serveGateway(options: GatewayOptions): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (id: unknown, result: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  for await (const line of lines) {
    let request: Record<string, unknown>;
    try { if (line.length > CAP) continue; const parsed: unknown = JSON.parse(line); if (!object(parsed)) continue; request = parsed; } catch { continue; }
    if (request["id"] === undefined) continue;
    const id = request["id"];
    if (request["method"] === "initialize") send(id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "kairos-qchat", version: "1.0.0" } });
    else if (request["method"] === "ping") send(id, {});
    else if (request["method"] === "tools/list") send(id, { tools: gatewayTools(options.mode) });
    else if (request["method"] === "tools/call") {
      const params = object(request["params"]) ? request["params"] : {};
      try { send(id, { content: [{ type: "text", text: await callGatewayTool(options, text(params["name"], "tool name"), params["arguments"]) }] }); }
      catch (error) { send(id, { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "tool refused" }] }); }
    } else process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } })}\n`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const parsed: unknown = JSON.parse(process.argv[2] ?? "null");
  if (!object(parsed) || !["assistant", "orchestrator"].includes(String(parsed["mode"]))) throw new Error("invalid owned gateway configuration");
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await serveGateway({ mode: parsed["mode"] as QChatMode, support: text(parsed["support"], "support"), cwd: text(parsed["cwd"], "cwd"), kairos: text(parsed["kairos"], "kairos executable"), env });
}

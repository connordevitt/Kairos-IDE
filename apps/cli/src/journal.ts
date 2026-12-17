// The CLI's command journal: one 0600 file per command_id, written before the
// first send. It is the client half of M4 section 7: kairosd keeps the
// authoritative receipt, and the journal keeps what the client needs to ask
// again with the same command_id after a lost answer or a CLI crash.
//
// Secrets stay out (master plan section 2.2): a `session.create` env value is
// never written. The journal keeps the variable's name, and a retry reads the
// value from its own environment, then checks that the recomputed input_hash
// equals the stored one before sending. A `data.place` fact is never written
// either, since a fact can hold a secret the daemon rejects (R_SECRET): the
// journal keeps its SHA-256 and byte length, and a retry of an unknown outcome
// takes the same text again (`kairos retry <id> --text <fact>`).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inputHash, type KspErr } from "@kairos/ksp/ksp";
import { UUID_V7 } from "@kairos/storage";

/**
 * renameSync, retried for up to about a second on EPERM, EACCES and EBUSY: on Windows a
 * replace fails while antivirus or the indexer briefly holds the file open.
 */
function renameRetrying(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export type JournalStatus = "pending" | "done" | "failed" | "refused";
export type StoredResponse = { ok: true; body: Record<string, unknown> } | { ok: false; error: KspErr };
export type Attempt = { at: string; result: string };

export type JournalEntry = {
  version: 1;
  command_id: string;
  type: string;
  /** M4 section 7.3 rule 3, over the full body without command_id, env values included. */
  input_hash: string;
  /** The request body without command_id, with env values removed. */
  body: Record<string, unknown>;
  /** Names whose values a retry reads from its own environment. */
  env_from_environment: string[];
  created_at: string;
  updated_at: string;
  status: JournalStatus;
  attempts: Attempt[];
  response: StoredResponse | null;
};

/** M4 section 8.1 `receipt_retention`: past it, kairosd no longer holds the receipt, so neither does the journal. */
export const JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Splits a body into what the journal may store and the env names it must not. */
export function redact(type: string, body: Record<string, unknown>): { stored: Record<string, unknown>; envNames: string[] } {
  if ((type === "data.place" || TEXT_JOURNALED_AS_HASH.has(type)) && typeof body["text"] === "string") {
    const { text, ...rest } = body as Record<string, unknown> & { text: string };
    return { stored: { ...rest, text_sha256: textHash(text), text_bytes: Buffer.byteLength(text, "utf8") }, envNames: [] };
  }
  if (type !== "session.create" || typeof body["env"] !== "object" || body["env"] === null) return { stored: { ...body }, envNames: [] };
  const envNames = Object.keys(body["env"] as Record<string, string>).sort();
  return { stored: { ...body, env: {} }, envNames };
}

/**
 * Rebuilds the exact body for a retry. Throws when a variable is missing, or
 * when any value differs from the original send, because kairosd would then
 * answer E_IDEMPOTENCY_CONFLICT (M4 section 7.3 rule 4.2) and run nothing.
 */
export function restore(entry: JournalEntry, env: NodeJS.ProcessEnv, supplied: { text?: string | undefined } = {}): Record<string, unknown> {
  const body: Record<string, unknown> = { ...entry.body };
  if (factRedacted(entry)) {
    if (supplied.text === undefined) throw new Error("the journal keeps no fact text; pass the same fact again with --text");
    if (textHash(supplied.text) !== body["text_sha256"]) throw new Error("--text differs from the fact this command sent (its SHA-256 does not match the journal)");
    delete body["text_sha256"];
    delete body["text_bytes"];
    body["text"] = supplied.text;
  }
  if (entry.env_from_environment.length > 0) {
    const missing = entry.env_from_environment.filter((name) => env[name] === undefined);
    if (missing.length > 0) throw new Error(`set ${missing.join(", ")} in this shell first: the journal keeps env names, never values`);
    body["env"] = Object.fromEntries(entry.env_from_environment.map((name) => [name, env[name] as string]));
  }
  if (inputHash(body) !== entry.input_hash) {
    throw new Error(`this environment's values for ${entry.env_from_environment.join(", ") || "the body"} differ from the original send, so kairosd would refuse the retry with E_IDEMPOTENCY_CONFLICT; restore them and retry`);
  }
  return body;
}

/** KAI-115: library commits whose inline `text` the journal keeps as its SHA-256, as data.place does. */
export const TEXT_JOURNALED_AS_HASH: ReadonlySet<string> = new Set(["library.commit", "library.document"]);

const textHash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** True for a `data.place` entry whose fact text the journal replaced with its hash. */
export function factRedacted(entry: Pick<JournalEntry, "type" | "body">): boolean {
  return (entry.type === "data.place" || TEXT_JOURNALED_AS_HASH.has(entry.type)) && typeof entry.body["text_sha256"] === "string" && !("text" in entry.body);
}

export class Journal {
  readonly dir: string;
  private pruned = false;
  private readonly now: () => number;

  constructor(dir: string, now: () => number = Date.now) {
    this.dir = dir;
    this.now = now;
  }

  private path(commandId: string): string {
    if (!UUID_V7.test(commandId)) throw new Error(`not a command_id: ${JSON.stringify(commandId)}`);
    return join(this.dir, `${commandId}.json`);
  }

  read(commandId: string): JournalEntry | null {
    try {
      return JSON.parse(readFileSync(this.path(commandId), "utf8")) as JournalEntry;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  /** Atomic replace, 0600 in a 0700 folder. */
  write(entry: JournalEntry): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const target = this.path(entry.command_id);
    const temp = `${target}.tmp-${process.pid}`;
    writeFileSync(temp, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
    renameRetrying(temp, target);
    if (!this.pruned) {
      this.pruned = true;
      this.prune();
    }
  }

  /** Every entry, newest first. Unreadable files are skipped and reported by name. */
  list(): { entries: JournalEntry[]; unreadable: string[] } {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((n) => n.endsWith(".json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], unreadable: [] };
      throw error;
    }
    const entries: JournalEntry[] = [];
    const unreadable: string[] = [];
    for (const name of names) {
      try {
        entries.push(JSON.parse(readFileSync(join(this.dir, name), "utf8")) as JournalEntry);
      } catch {
        unreadable.push(name);
      }
    }
    entries.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    return { entries, unreadable };
  }

  /** Removes finished entries past receipt retention. Pending ones stay: their outcome is still unknown. */
  prune(): number {
    let removed = 0;
    for (const entry of this.list().entries) {
      if (entry.status === "pending") continue;
      if (this.now() - Date.parse(entry.updated_at) <= JOURNAL_RETENTION_MS) continue;
      rmSync(this.path(entry.command_id), { force: true });
      removed += 1;
    }
    return removed;
  }

  /** For tests: the mode bits of an entry's file. */
  modeOf(commandId: string): number {
    return statSync(this.path(commandId)).mode & 0o777;
  }
}

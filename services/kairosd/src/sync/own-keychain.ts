// KAI-191 (M21 section 6.2): the host key of a Mac nobody is logged in to. Such a Mac has no login
// Keychain to unlock, so Kairos makes one of its own. Its password is not on that Mac: the Mac it
// links to keeps it in its own login Keychain and sends it over SSH at each connection. kairosd holds
// it in memory only, and unlocks the Keychain itself, because an unlock belongs to one login session
// and an SSH session's does not reach a background service.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { KEYCHAIN_HOST_KEY_SERVICE, SECURITY_ITEM_NOT_FOUND, type KeyStore } from "./host-key.js";
import { THIS_HOST } from "@kairos/domain/host";

const TIMEOUT_MS = 10_000;
const PASSWORD = /^[A-Za-z0-9_-]{32,128}$/;
const PLAIN = /^[A-Za-z0-9._@+/=-]+$/;

export const LOCKED = `this ${THIS_HOST}'s sync key is locked until the ${THIS_HOST} it links to connects`;

export class OwnKeychain implements KeyStore {
  readonly #path: string;
  readonly #bin: string;
  #unlocked = false;

  constructor(path: string, bin = "/usr/bin/security") {
    // The path goes into a `security -i` line, where a quote or a backslash would end the word.
    if (/["\\\p{Cc}]/u.test(path)) throw new Error("the Keychain's path has a character security cannot take");
    this.#path = path;
    this.#bin = bin;
  }

  get unlocked(): boolean {
    return this.#unlocked;
  }

  /** Makes the Keychain on first use, then unlocks it for this process's session. */
  async unlock(password: string): Promise<void> {
    if (!PASSWORD.test(password)) throw new Error("the Keychain password must be 32 to 128 letters, digits, dashes or underscores");
    const file = `"${this.#path}"`;
    if (!existsSync(this.#path)) {
      await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
      await this.#say(`create-keychain -p ${password} ${file}`, "create");
      // No lock after a delay or at sleep: only kairosd's session ever has it open.
      await this.#say(`set-keychain-settings ${file}`, "set up");
    }
    await this.#say(`unlock-keychain -p ${password} ${file}`, "unlock");
    this.#unlocked = true;
  }

  get(account: string): Promise<string | null> {
    if (!this.#unlocked) return Promise.reject(new Error(LOCKED));
    if (!PLAIN.test(account)) return Promise.reject(new Error("not a Keychain account name"));
    return new Promise((resolve, reject) => {
      execFile(this.#bin, ["find-generic-password", "-a", account, "-s", KEYCHAIN_HOST_KEY_SERVICE, "-w", this.#path], { timeout: TIMEOUT_MS }, (error, stdout) => {
        const secret = stdout.trim();
        if (error === null && secret !== "") return resolve(secret);
        // Only "not found" means "make a key" (host-key.ts R1 M6).
        if ((error as { code?: unknown } | null)?.code === SECURITY_ITEM_NOT_FOUND) return resolve(null);
        reject(new Error("the sync key could not be read from Kairos's own Keychain; it was left as it is"));
      });
    });
  }

  async set(account: string, secret: string): Promise<void> {
    if (!this.#unlocked) throw new Error(LOCKED);
    if (!PLAIN.test(account) || !PLAIN.test(secret)) throw new Error("Keychain names and secrets must be plain base64 or identifier text");
    await this.#say(`add-generic-password -U -a ${account} -s ${KEYCHAIN_HOST_KEY_SERVICE} -w ${secret} "${this.#path}"`, "write to");
  }

  /** One `security -i` line on stdin, so no secret is ever in a process list. Its text is never in an error. */
  #say(line: string, what: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const failed = (why: string) => reject(new Error(`could not ${what} Kairos's own Keychain (${why})`));
      const child = spawn(this.#bin, ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4_096) stderr += chunk.toString(); });
      const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
      child.on("error", () => { clearTimeout(timer); failed("security did not start"); });
      child.on("close", (code) => {
        clearTimeout(timer);
        // `security -i` exits 0 even when a line failed, and says so on stderr only.
        if (code === 0 && stderr.trim() === "") resolve();
        else failed(/incorrect|passphrase/i.test(stderr) ? "wrong password" : `exit ${String(code)}`);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(`${line}\n`);
    });
  }
}

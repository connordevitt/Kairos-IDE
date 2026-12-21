// KAI-298 vault cryptography. Every entry value is AES-256-GCM encrypted under one random 256-bit
// data key (DEK) per project. Where the DEK lives depends on the project's protection mode:
//
// - standard: the macOS Keychain (generic password, service io.github.haelyra.kairos.vault,
//   account <project_id>) when kairosd runs on macOS with its default support folder; otherwise
//   (tests, other platforms, a --support override) a 0600 file under <support>/vault/.keys.
// - passphrase: wrapped inside the vault file with a key derived from the vault password by
//   scrypt (N 32768, r 8, p 1, 32-byte salt) and AES-256-GCM.
// - system_password: the same scrypt wrap, keyed by the user's macOS login password, which is
//   also checked against OpenDirectory (osascript, password on stdin only, never in argv).
//
// Secrets never reach argv: the Keychain write goes through `security -i` on stdin.
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";

export const VAULT_KEYCHAIN_SERVICE = "io.github.haelyra.kairos.vault";
export const SCRYPT_PARAMS = Object.freeze({ N: 32_768, r: 8, p: 1, keylen: 32, saltBytes: 32 });
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const DEK_BYTES = 32;

/** One AES-256-GCM ciphertext, base64 fields. */
export type Sealed = { iv: string; tag: string; ct: string };
export type KdfParams = { name: "scrypt"; salt: string; N: number; r: number; p: number; keylen: number };

/** Overwrites a key buffer in place. Call on every lock, expiry, and shutdown. */
export function zero(buffer: Buffer | null | undefined): void {
  buffer?.fill(0);
}

export function newDek(): Buffer {
  return randomBytes(DEK_BYTES);
}

/** AAD binding a ciphertext to its project, key name, and kind: a moved or relabelled entry fails to open. */
export function entryAad(projectId: string, key: string, kind: string): Buffer {
  return Buffer.from(`${projectId}\0${key}\0${kind}`, "utf8");
}

export function dekAad(projectId: string, protection: string): Buffer {
  return Buffer.from(`${projectId}\0dek\0${protection}`, "utf8");
}

export function seal(key: Buffer, plaintext: Buffer, aad: Buffer): Sealed {
  if (key.length !== DEK_BYTES) throw new Error("vault key must be 32 bytes");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}

/** Throws when the key, AAD, or ciphertext is wrong (GCM authentication). The caller zeroes the result. */
export function unseal(key: Buffer, sealed: Sealed, aad: Buffer): Buffer {
  if (key.length !== DEK_BYTES) throw new Error("vault key must be 32 bytes");
  const iv = Buffer.from(sealed.iv, "base64");
  const tag = Buffer.from(sealed.tag, "base64");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("malformed vault ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(sealed.ct, "base64")), decipher.final()]);
}

export function encryptValue(dek: Buffer, projectId: string, key: string, kind: string, value: string): Sealed {
  const plain = Buffer.from(value, "utf8");
  try {
    return seal(dek, plain, entryAad(projectId, key, kind));
  } finally {
    zero(plain);
  }
}

export function decryptValue(dek: Buffer, projectId: string, key: string, kind: string, sealed: Sealed): string {
  const plain = unseal(dek, sealed, entryAad(projectId, key, kind));
  try {
    return plain.toString("utf8");
  } finally {
    zero(plain);
  }
}

export function newKdf(): KdfParams {
  return { name: "scrypt", salt: randomBytes(SCRYPT_PARAMS.saltBytes).toString("base64"), N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, keylen: SCRYPT_PARAMS.keylen };
}

/** The key-encryption key for a password. The caller zeroes it. */
export function deriveKek(password: string, kdf: KdfParams): Promise<Buffer> {
  if (kdf.name !== "scrypt" || kdf.keylen !== DEK_BYTES) return Promise.reject(new Error("unsupported vault KDF"));
  const salt = Buffer.from(kdf.salt, "base64");
  const secret = Buffer.from(password, "utf8");
  return new Promise<Buffer>((resolve, reject) => {
    scryptCb(secret, salt, kdf.keylen, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT_MAXMEM }, (error, key) => {
      zero(secret);
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function wrapDek(dek: Buffer, password: string, kdf: KdfParams, projectId: string, protection: string): Promise<Sealed> {
  const kek = await deriveKek(password, kdf);
  try {
    return seal(kek, dek, dekAad(projectId, protection));
  } finally {
    zero(kek);
  }
}

/** The DEK, or null when the password does not open it. */
export async function unwrapDek(wrapped: Sealed, password: string, kdf: KdfParams, projectId: string, protection: string): Promise<Buffer | null> {
  const kek = await deriveKek(password, kdf);
  try {
    const dek = unseal(kek, wrapped, dekAad(projectId, protection));
    if (dek.length !== DEK_BYTES) {
      zero(dek);
      return null;
    }
    return dek;
  } catch {
    return null;
  } finally {
    zero(kek);
  }
}

// ---------------------------------------------------------------------------------------------
// Key stores for the standard mode's DEK.

export interface KeyStore {
  readonly kind: "keychain" | "file" | "memory";
  /** The project's DEK, or null when none is stored. The caller owns (and zeroes) the buffer. */
  get(projectId: string): Promise<Buffer | null>;
  put(projectId: string, dek: Buffer): Promise<void>;
  delete(projectId: string): Promise<void>;
}

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const assertProjectId = (projectId: string): void => {
  if (!PROJECT_ID.test(projectId)) throw new Error("vault project_id must be a UUID");
};

/** 0600 key files under <dir> (0700). Used by tests, other platforms, and a --support override. */
export function fileKeyStore(dir: string): KeyStore {
  const pathOf = (projectId: string) => {
    assertProjectId(projectId);
    return join(dir, `${projectId.toLowerCase()}.key`);
  };
  return {
    kind: "file",
    async get(projectId) {
      const path = pathOf(projectId);
      let handle;
      try {
        handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error("vault key path is not a regular file");
        const text = (await handle.readFile("utf8")).trim();
        const dek = Buffer.from(text, "hex");
        if (dek.length !== DEK_BYTES) {
          zero(dek);
          throw new Error("vault key file is malformed");
        }
        return dek;
      } finally {
        await handle.close();
      }
    },
    async put(projectId, dek) {
      const path = pathOf(projectId);
      await ensurePrivateDir(dir);
      const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
      const handle = await open(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
      const hex = Buffer.from(dek.toString("hex"), "utf8");
      try {
        await handle.writeFile(hex);
        await handle.sync();
      } finally {
        zero(hex);
        await handle.close();
      }
      await rename(temp, path);
    },
    async delete(projectId) {
      await rm(pathOf(projectId), { force: true });
    },
  };
}

/** In-memory key store for unit tests. */
export function memoryKeyStore(): KeyStore & { readonly size: number } {
  const keys = new Map<string, Buffer>();
  return {
    kind: "memory",
    get size() {
      return keys.size;
    },
    async get(projectId) {
      const dek = keys.get(projectId);
      return dek === undefined ? null : Buffer.from(dek);
    },
    async put(projectId, dek) {
      zero(keys.get(projectId));
      keys.set(projectId, Buffer.from(dek));
    },
    async delete(projectId) {
      zero(keys.get(projectId));
      keys.delete(projectId);
    },
  };
}

export type ProcessResult = { code: number | null; stdout: string; stderr: string };
/** Runs a program with no shell, writing `input` to its stdin. */
export type ProcessRunner = (file: string, args: readonly string[], input: string, timeoutMs: number) => Promise<ProcessResult>;

export const runProcess: ProcessRunner = (file, args, input, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env["HOME"] ?? "", USER: process.env["USER"] ?? "", LANG: "en_US.UTF-8" } });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      resolve({ code, stdout: stdout.toString("utf8"), stderr: Buffer.concat(err).toString("utf8").slice(0, 2_000) });
      zero(stdout);
      for (const chunk of out) zero(chunk);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

const ACCOUNT = /^[0-9a-f-]{36}$/;

/**
 * The login Keychain through /usr/bin/security. Writes use `security -i` with the command on stdin,
 * so the key never appears in any process's argv; reads use `find-generic-password -w`.
 */
export function keychainKeyStore(run: ProcessRunner = runProcess): KeyStore {
  const account = (projectId: string) => {
    assertProjectId(projectId);
    const id = projectId.toLowerCase();
    if (!ACCOUNT.test(id)) throw new Error("vault project_id must be a UUID");
    return id;
  };
  return {
    kind: "keychain",
    async get(projectId) {
      const result = await run("/usr/bin/security", ["find-generic-password", "-s", VAULT_KEYCHAIN_SERVICE, "-a", account(projectId), "-w"], "", 15_000);
      if (result.code === 44) return null; // errSecItemNotFound
      if (result.code !== 0) throw new Error(`Keychain read failed (security exit ${String(result.code)})`);
      const dek = Buffer.from(result.stdout.trim(), "hex");
      if (dek.length !== DEK_BYTES) {
        zero(dek);
        throw new Error("Keychain vault key is malformed");
      }
      return dek;
    },
    async put(projectId, dek) {
      const id = account(projectId);
      const result = await run("/usr/bin/security", ["-i"], `add-generic-password -U -s ${VAULT_KEYCHAIN_SERVICE} -a ${id} -l ${VAULT_KEYCHAIN_SERVICE} -w ${dek.toString("hex")}\n`, 15_000);
      if (result.code !== 0) throw new Error(`Keychain write failed (security exit ${String(result.code)})`);
      // `security -i` exits 0 even when a command inside it fails: read the item back.
      const back = await this.get(projectId);
      const same = back !== null && back.equals(dek);
      zero(back);
      if (!same) throw new Error("Keychain write did not store the vault key");
    },
    async delete(projectId) {
      const result = await run("/usr/bin/security", ["delete-generic-password", "-s", VAULT_KEYCHAIN_SERVICE, "-a", account(projectId)], "", 15_000);
      if (result.code !== 0 && result.code !== 44) throw new Error(`Keychain delete failed (security exit ${String(result.code)})`);
    },
  };
}

/** The Keychain only for the real install on macOS; a 0600 file everywhere else (and in every test). */
export function defaultKeyStore(options: { support: string; supportOverridden: boolean; platform?: NodeJS.Platform }): KeyStore {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin" && !options.supportOverridden) return keychainKeyStore();
  return fileKeyStore(join(options.support, "vault", ".keys"));
}

// ---------------------------------------------------------------------------------------------
// macOS login password check.

/** True when the password is the user's login password. Never logs or forwards the password. */
export type SystemPasswordVerifier = (username: string, password: string) => Promise<boolean>;

/**
 * JXA over OpenDirectory: the password is read from stdin (never argv); the user name is argv[0].
 * Prints OK, FAIL, NO_USER, or NODE_FAIL.
 */
export const OPEN_DIRECTORY_JXA = [
  'ObjC.import("Foundation");',
  'ObjC.import("OpenDirectory");',
  "function run(argv) {",
  "  var user = argv[0];",
  "  var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;",
  "  var pw = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);",
  "  var err = Ref();",
  '  var node = $.ODNode.nodeWithSessionNameError($.ODSession.defaultSession, "/Search", err);',
  '  if (!node || node.isNil()) return "NODE_FAIL";',
  '  var rec = node.recordWithRecordTypeNameAttributesError("dsRecTypeStandard:Users", user, $(), err);',
  '  if (!rec || rec.isNil()) return "NO_USER";',
  '  return rec.verifyPasswordError(pw, err) ? "OK" : "FAIL";',
  "}",
].join("\n");

const USERNAME = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,254}$/;

export function macSystemPasswordVerifier(run: ProcessRunner = runProcess): SystemPasswordVerifier {
  return async (username, password) => {
    if (!USERNAME.test(username)) return false;
    const result = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", OPEN_DIRECTORY_JXA, username], password, 20_000);
    return result.code === 0 && result.stdout.trim() === "OK";
  };
}

// ---------------------------------------------------------------------------------------------
// Private directories.

/** Creates <dir> with mode 0700 and refuses a symlink or a non-directory in its place. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${dir} is not a private directory`);
  if ((stat.mode & 0o077) !== 0 && process.platform !== "win32") {
    const { chmod } = await import("node:fs/promises");
    await chmod(dir, 0o700);
  }
}

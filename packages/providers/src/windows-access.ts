// M3 on Windows. The hook client runs outside the agent's sandbox, so only this user, the system
// and administrators may be able to change it, Node, or any folder above them. On macOS and Linux
// that is read from the owner and mode bits. Windows has neither: Node reports every file as mode
// 666 there, so the Unix check refused every launch and Kairos's hooks were always off. Windows
// decides by access list, so this reads each path's owner and access list and asks the same
// question of them.
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";

/** One access rule, as Windows stores it. `rights` is the access mask, unsigned. */
export interface AccessRule {
  sid: string;
  allow: boolean;
  rights: number;
  /** The rule applies only to what is created inside, not to this path itself. */
  inheritOnly: boolean;
}

export interface WindowsAccess {
  /** The owner's SID. An owner can always change the access list, so it must be trusted too. */
  owner: string;
  rules: AccessRule[];
}

/** What `readWindowsAccess` returns: the current user's SID, and each path's access, by path. */
export interface AccessFacts {
  user: string;
  access: Record<string, WindowsAccess>;
}

export type AccessReader = (paths: readonly string[]) => AccessFacts;

/** Well-known SIDs that may change the hook client, as root may on macOS and Linux. */
export const SYSTEM_SID = "S-1-5-18";
export const ADMINISTRATORS_SID = "S-1-5-32-544";
export const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
/** OWNER RIGHTS: whoever owns the path, which is checked on its own. */
const OWNER_RIGHTS_SID = "S-1-3-4";

// Access mask bits (winnt.h). On a folder, 0x2 adds a file, 0x4 adds a folder, 0x40 deletes any entry.
const WRITE_DATA = 0x2;
const APPEND_DATA = 0x4;
const DELETE_CHILD = 0x40;
const DELETE = 0x10000;
const WRITE_DAC = 0x40000;
const WRITE_OWNER = 0x80000;
const GENERIC_ALL = 0x10000000;
const GENERIC_WRITE = 0x40000000;

/**
 * Rights that let an account change a file: rewrite it, delete or rename it, or give itself access.
 */
export const FILE_CHANGE_RIGHTS = WRITE_DATA | APPEND_DATA | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE;

/**
 * Rights that let an account change a folder on the way: add a file (which would also let it plant a
 * DLL beside node.exe, which Windows loads from the program's own folder first), delete, rename or
 * replace an entry, or give itself access. Adding a subfolder is left out: it cannot replace anything
 * that exists, and every Windows grants it to all signed-in users on the root of C:.
 */
export const FOLDER_CHANGE_RIGHTS = WRITE_DATA | DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_ALL | GENERIC_WRITE;

/** Whether `sid` may change the hook client: this user, the system, administrators or TrustedInstaller. */
export function trustedSid(sid: string, user: string): boolean {
  return sid === user || sid === SYSTEM_SID || sid === ADMINISTRATORS_SID || sid === TRUSTED_INSTALLER_SID;
}

/**
 * Why `where` fails M3 on Windows, or nothing. The owner must be trusted, and no allow rule for any
 * other account may carry a right that changes it. Deny rules only take access away, so they are
 * ignored: a check that skips them can only be stricter.
 */
export function accessProblems(where: string, access: WindowsAccess | undefined, folder: boolean, user: string): string[] {
  if (access === undefined) return [`the access list of ${where} could not be read`];
  const problems: string[] = [];
  if (!trustedSid(access.owner, user)) problems.push(`${where} belongs to ${access.owner}, not this user, the system or administrators`);
  const change = folder ? FOLDER_CHANGE_RIGHTS : FILE_CHANGE_RIGHTS;
  for (const rule of access.rules) {
    if (!rule.allow || rule.inheritOnly || (rule.rights & change) === 0) continue;
    if (trustedSid(rule.sid, user) || rule.sid === OWNER_RIGHTS_SID) continue;
    problems.push(`${where} can be changed by ${rule.sid} (access 0x${(rule.rights >>> 0).toString(16)})`);
  }
  return problems;
}

/**
 * The PowerShell that reads the current user's SID and every path's owner and access list, as SIDs
 * (names are translated on other-language Windows). The paths come on standard input as one JSON
 * array, so no path is ever part of the command. Windows PowerShell reads standard input in the
 * console's code page, so the JSON is plain ASCII (`\uXXXX` escapes), and the answers come back in
 * the same order without their paths: a name such as `Åsa` or `山田` would not survive either way.
 */
const READ_ACCESS = [
  "$ErrorActionPreference = 'Stop'",
  "$sid = [Security.Principal.SecurityIdentifier]",
  // Assigned, not wrapped in @(): Windows PowerShell's ConvertFrom-Json emits a whole array as one object.
  "$paths = ConvertFrom-Json ([string]::Join('', @($input)))",
  "$out = foreach ($p in $paths) { $a = Get-Acl -LiteralPath $p",
  "  [pscustomobject]@{ owner = $a.GetOwner($sid).Value; rules = @($a.GetAccessRules($true, $true, $sid) | ForEach-Object {",
  "    [pscustomobject]@{ sid = $_.IdentityReference.Value; allow = ($_.AccessControlType -eq 'Allow'); rights = [int]$_.FileSystemRights; inheritOnly = (([int]$_.PropagationFlags -band 2) -ne 0) } }) } }",
  "ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; paths = @($out) })",
].join("\n");

/** JSON with every character past ASCII written as a `\uXXXX` escape. */
const asciiJson = (value: unknown): string => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Reads the facts with Windows PowerShell, which every Windows 10 and 11 has. Throws when it cannot. */
export function readWindowsAccess(paths: readonly string[], env: NodeJS.ProcessEnv = process.env): AccessFacts {
  const powershell = win32.join(env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", READ_ACCESS], {
    input: asciiJson(paths),
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (run.error || run.status !== 0) throw new Error(`could not read access lists: ${(run.error?.message ?? run.stderr ?? "").slice(0, 200)}`);
  const parsed = JSON.parse(run.stdout) as { user: string; paths: { owner: string; rules: { sid: string; allow: boolean; rights: number; inheritOnly: boolean }[] }[] };
  if (parsed.paths.length !== paths.length) throw new Error(`could not read access lists: ${parsed.paths.length} answers for ${paths.length} paths`);
  const access: Record<string, WindowsAccess> = {};
  paths.forEach((path, i) => {
    const p = parsed.paths[i]!;
    access[path] = { owner: p.owner, rules: p.rules.map((r) => ({ sid: r.sid, allow: r.allow, rights: r.rights >>> 0, inheritOnly: r.inheritOnly })) };
  });
  return { user: parsed.user, access };
}

// The Git binary kairosd runs (M9 section 4.2): KAIROS_GIT, else the system Git.
// macOS and Linux keep it at /usr/bin/git. Git for Windows has no fixed place,
// so on Windows it is the git.exe found on PATH.
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

function gitOnPath(): string | undefined {
  return (process.env["PATH"] ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "git.exe")).find((p) => existsSync(p));
}

export const DEFAULT_GIT_PATH: string = process.env["KAIROS_GIT"] ?? (process.platform === "win32" ? gitOnPath() ?? "git.exe" : "/usr/bin/git");

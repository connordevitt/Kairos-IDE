// Filesystem paths as Kairos compares them. Git prints paths with forward slashes on every
// system, so on Windows `C:/x` from Git and `C:\x` from Node name the same folder but differ
// as text. Every path Git reports goes through `nativePath`, and code that asks whether two paths
// are the same folder uses `samePath`, never `===`.
import { win32 } from "node:path";

/** The system's own spelling of an absolute path: backslashes and an upper-case drive on Windows. */
export function nativePath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return path;
  const normal = win32.normalize(path);
  return /^[a-z]:/.test(normal) ? normal[0]!.toUpperCase() + normal.slice(1) : normal;
}

/**
 * Whether two paths name the same folder, without touching the disk. On Windows it ignores slash
 * direction and case, as Windows file systems do. On macOS and Linux it is `===`, exactly as
 * before, so their behaviour does not change.
 */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return a === b;
  return nativePath(a, platform).toLowerCase() === nativePath(b, platform).toLowerCase();
}

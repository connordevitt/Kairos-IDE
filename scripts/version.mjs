// The one version of Kairos, read from the Git tags (KAI-290). A tag vX.Y.Z or vX.Y.Z-rc.N is the only
// place a version is set; every manifest in the repository says 0.0.0, which means "not set here".
//
//   the commit is tagged v0.2.0       0.2.0
//   5 commits after v0.2.0            0.2.1-dev.5
//   5 commits after v0.2.0-rc.1       0.2.0-rc.1.dev.5
//   323 commits, no release tag yet   0.1.0-dev.323
//   a shallow clone, or no Git        0.0.0, with a note that says why
//
// In SemVer order each of these is above the tag before it and below the next one. The order of
// commits is not visible in a shallow clone, so a number made up there could sort above a real release.
//
// Usage: node scripts/version.mjs [--full]     --full adds the commit: 0.2.1-dev.5+0123456789ab
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What the manifests say, and what a build reports when Git cannot tell. */
export const UNSET_VERSION = "0.0.0";
/** The first release. Builds before its tag count towards it, which also puts them above the hand-numbered 0.0.x. */
export const FIRST_VERSION = "0.1.0";

const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;

/** A release tag as numbers, or null for any other tag. A release sorts above its release candidates. */
export function parseTag(tag) {
  const match = TAG.exec(tag);
  if (!match) return null;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  return { tag, order: [major, minor, patch, match[4] === undefined ? Infinity : Number(match[4])] };
}

const compare = (a, b) => a.order.map((part, i) => Math.sign(part - b.order[i]) || 0).find((sign) => sign !== 0) ?? 0;
const highest = (names) => names.map(parseTag).filter(Boolean).sort(compare).at(-1) ?? null;

/** The version `count` commits after `tag` (no tag: since the first commit). */
export function versionAfter(tag, count) {
  if (tag === null) return `${FIRST_VERSION}-dev.${count}`;
  const [major, minor, patch, candidate] = tag.order;
  if (count === 0) return tag.tag.slice(1);
  return candidate === Infinity ? `${major}.${minor}.${patch + 1}-dev.${count}` : `${tag.tag.slice(1)}.dev.${count}`;
}

/** The version with its commit, as SemVer build metadata: it names the exact source. */
export const fullVersion = (version, commit) => `${version}+${commit.slice(0, 12)}`;

/** The version of `commit` in `repo`. `note` says why when it is not known. */
export function repoVersion(repo, commit = "HEAD") {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const tags = (...args) => highest(git("tag", "--list", "v*", ...args).split("\n"));
  try {
    const exact = tags("--points-at", commit);
    if (exact) return { version: versionAfter(exact, 0), note: null };
    if (git("rev-parse", "--is-shallow-repository") === "true") {
      return { version: UNSET_VERSION, note: "this is a shallow clone, so its place after the last release is not known; run: git fetch --unshallow --tags" };
    }
    const last = tags("--merged", commit);
    return { version: versionAfter(last, Number(git("rev-list", "--count", last ? `${last.tag}..${commit}` : commit))), note: null };
  } catch {
    return { version: UNSET_VERSION, note: "Git cannot read this source's history" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const { version, note } = repoVersion(repo);
  if (note) console.error(`version: ${version}, because ${note}`);
  const full = process.argv.includes("--full");
  console.log(full ? fullVersion(version, execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()) : version);
}

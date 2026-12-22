// KAI-338: pure file-link parser for Agent Chat and QChat. Recognizes Markdown
// [label](target) file links, file:// URIs, absolute paths (/Users/...), ~/ paths,
// and relative file paths (src/foo.ts:42, ./plan.md, README.md), while leaving
// non-file URL schemes (http:, https:, mailto:, javascript:, data:) untouched.
// Never emits raw href attributes: callers render <button type="button">.

export type ChatFileLink = {
  /** Normalized target path (file:// prefix and line/column suffix stripped). */
  path: string;
  /** Original matched text or href. */
  raw: string;
  line: number | null;
  endLine: number | null;
  column: number | null;
};

export type ChatTextSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; label: string; link: ChatFileLink };

const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  "md", "markdown", "mdown", "mdx", "txt", "log", "csv", "tsv", "json", "jsonl", "jsonc",
  "yaml", "yml", "toml", "xml", "svg", "html", "htm", "css", "scss", "less",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "rs", "py", "rb", "go", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cc", "cs",
  "sh", "zsh", "bash", "fish", "sql", "graphql", "gql", "prisma", "proto", "tex", "bib",
  "diff", "patch", "lock", "env", "ini", "cfg", "conf",
  "pdf", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key",
  "png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp", "ico",
  "mp4", "mov", "m4v", "mp3", "m4a", "wav",
]);

/** Non-file URI schemes that must never be treated as local file links. */
const OTHER_SCHEME = /^(?!file:\/\/)[a-z][a-z0-9+.-]*:/i;

/** Matches Markdown links, file:// URIs, other URLs (skipped whole), absolute/~/ paths, and relative file paths. */
const TOKEN_RE = /\[([^\]\n]+)\]\(([^)\s\n]+)\)|file:\/\/(?:localhost)?[^\s<>)"'`\]]+|(?:[a-z][a-z0-9+.-]*:\/\/[^\s<>)"'`\]]+)|(?:~\/|\/(?!\/))[A-Za-z0-9._@+\-/%:]+(?:#L\d+(?:-L?\d+)?)?|\.{1,2}\/[A-Za-z0-9._@+\-/%:]+(?:#L\d+(?:-L?\d+)?)?|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+\-%]+)+\.[A-Za-z0-9]+(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?|[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?/gi;

const TRAILING_PUNCT = /[.,;>'"!?)]$/;

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function trimTrailing(raw: string): { core: string; suffix: string } {
  let core = raw;
  let suffix = "";
  while (core.length > 0 && TRAILING_PUNCT.test(core)) {
    const last = core[core.length - 1]!;
    if (last === ")") {
      const opens = (core.match(/\(/g) ?? []).length;
      const closes = (core.match(/\)/g) ?? []).length;
      if (closes <= opens) break;
    }
    suffix = last + suffix;
    core = core.slice(0, -1);
  }
  return { core, suffix };
}

/** Splits optional `#L12`, `#L12-L20`, `:12`, or `:12:5` suffixes from a path. */
function splitLocation(input: string): { path: string; line: number | null; endLine: number | null; column: number | null } {
  const hash = /#L(\d+)(?:-L?(\d+))?$/i.exec(input);
  if (hash !== null) {
    return {
      path: input.slice(0, hash.index),
      line: Number(hash[1]),
      endLine: hash[2] !== undefined ? Number(hash[2]) : null,
      column: null,
    };
  }
  const col = /:(\d+)(?::(\d+))?$/.exec(input);
  if (col !== null) {
    return {
      path: input.slice(0, col.index),
      line: Number(col[1]),
      endLine: null,
      column: col[2] !== undefined ? Number(col[2]) : null,
    };
  }
  return { path: input, line: null, endLine: null, column: null };
}

/**
 * Classifies a candidate href or token as a file link, or returns null when it
 * is a web/non-file URI, plain prose, or not plausibly a file path.
 */
export function parseChatFileLink(raw: string, opts: { explicit?: boolean } = {}): ChatFileLink | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  if (OTHER_SCHEME.test(trimmed)) return null;
  // Protocol-relative URLs (//example.com/...) are web links, not local files.
  if (trimmed.startsWith("//")) return null;

  const loc = splitLocation(trimmed);
  let target = loc.path;
  if (target === "") return null;

  const isFileUri = /^file:\/\//i.test(target);
  if (isFileUri) {
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return null;
    }
    if (url.protocol !== "file:") return null;
    if (url.hostname !== "" && url.hostname.toLowerCase() !== "localhost") return null;
    try {
      target = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    // Keep any #L... fragment if it appeared in the URL.
    if (url.hash !== "" && loc.line === null) {
      const frag = splitLocation(url.hash);
      if (frag.line !== null) {
        return { path: target, raw: trimmed, line: frag.line, endLine: frag.endLine, column: null };
      }
    }
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }

  if (target.includes("\\") || target.includes("\0")) return null;
  const isAbs = target.startsWith("/") || target.startsWith("~/");
  const isRelDot = target.startsWith("./") || target.startsWith("../");
  const hasSlash = target.includes("/");
  const ext = extensionOf(target);
  const knownExt = KNOWN_EXTENSIONS.has(ext);

  if (opts.explicit === true) {
    // Inside Markdown [label](target), accept any plausible relative/absolute path without a non-file scheme.
    if (isAbs || isRelDot || hasSlash || knownExt) {
      return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
    }
    return null;
  }

  if (isAbs) {
    // Avoid matching lone slashes, dates like /2026/12, or short command flags.
    if (target.length < 3 || /^\/\d+\/\d+/.test(target)) return null;
    if (!knownExt && target.split("/").filter(Boolean).length < 2) return null;
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }
  if (isRelDot) {
    if (target.length < 3) return null;
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }
  if (knownExt) {
    // Reject obvious version numbers/decimals like "1.2" or "v1.0".
    if (/^v?\d+\.\d+$/i.test(target)) return null;
    return { path: target, raw: trimmed, line: loc.line, endLine: loc.endLine, column: loc.column };
  }
  return null;
}

/**
 * Splits a text run into plain text and clickable file-link segments.
 * Safe for both prose and inline `code` runs.
 */
export function splitChatLinks(text: string): ChatTextSegment[] {
  if (text === "" || (!text.includes("/") && !text.includes(".") && !text.includes("file:"))) {
    return [{ kind: "text", text }];
  }
  const out: ChatTextSegment[] = [];
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const full = match[0];
    // Consume non-file URLs whole without turning any slice into a file link.
    if (match[1] === undefined && OTHER_SCHEME.test(full)) continue;
    let label: string;
    let core: string;
    let suffix = "";
    let explicit = false;
    if (match[1] !== undefined && match[2] !== undefined) {
      label = match[1];
      core = match[2];
      explicit = true;
    } else {
      const trimmed = trimTrailing(full);
      core = trimmed.core;
      suffix = trimmed.suffix;
      label = core;
    }
    const link = parseChatFileLink(core, { explicit });
    if (link === null) continue;
    if (start > cursor) out.push({ kind: "text", text: text.slice(cursor, start) });
    out.push({ kind: "link", label, link });
    if (suffix !== "") out.push({ kind: "text", text: suffix });
    cursor = start + full.length;
  }
  if (cursor === 0) return [{ kind: "text", text }];
  if (cursor < text.length) out.push({ kind: "text", text: text.slice(cursor) });
  return out;
}

/** Human-readable tooltip for a file link. */
export function chatFileLinkTitle(link: ChatFileLink): string {
  const loc = link.line === null ? "" : link.endLine !== null ? ` (line ${link.line}–${link.endLine})` : link.column !== null ? ` (line ${link.line}, col ${link.column})` : ` (line ${link.line})`;
  return `Open in Review: ${link.path}${loc}`;
}

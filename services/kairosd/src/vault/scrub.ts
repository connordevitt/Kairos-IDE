// KAI-298: scrubbing vault values out of `vault.exec` output before it leaves kairosd. Every
// injected value of four or more characters is replaced in each common encoding a command could
// print it in: literal, URL-encoded, base64 (padded and unpadded), base64url, hex (lower and upper),
// JSON-escaped, and reversed (six or more characters). M7's redactSecrets then runs over what is
// left, so a secret-shaped string the vault does not hold is also redacted.
import { redactSecrets } from "@kairos/library";

export type ScrubEntry = { key: string; value: string };
export type ScrubResult = { text: string; redactions: number };

export const MIN_SCRUB_LENGTH = 4;
export const MIN_REVERSED_LENGTH = 6;

/** Every encoded form of one value that output is scrubbed of, longest first, unique. */
export function secretVariants(value: string): string[] {
  if (value.length < MIN_SCRUB_LENGTH) return [];
  const bytes = Buffer.from(value, "utf8");
  const base64 = bytes.toString("base64");
  const forms = [
    value,
    safeUriEncode(value),
    base64,
    base64.replace(/=+$/, ""),
    bytes.toString("base64url"),
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
    JSON.stringify(value).slice(1, -1),
    ...(value.length >= MIN_REVERSED_LENGTH ? [[...value].reverse().join("")] : []),
  ];
  return [...new Set(forms.filter((form) => form.length >= MIN_SCRUB_LENGTH))].sort((a, b) => b.length - a.length);
}

function safeUriEncode(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return value; // a lone surrogate: the literal form already covers it
  }
}

/** The longest variant over all entries: output kept past a truncation point must be at least this long. */
export function longestVariant(entries: readonly ScrubEntry[]): number {
  let longest = 0;
  for (const entry of entries) for (const form of secretVariants(entry.value)) longest = Math.max(longest, form.length);
  return longest;
}

const REDACTED_MARK = /\[REDACTED:[^\]]*\]/g;
const countMarks = (text: string): number => (text.match(REDACTED_MARK) ?? []).length;

/**
 * Replaces every form of every entry's value with `[REDACTED:VAULT:<KEY>]`. Matches are found on the
 * original text (overlaps included) and merged into spans, so overlapping or adjacent copies leave
 * no fragment behind and a marker is never itself re-matched. redactSecrets then runs over the rest.
 */
export function scrubSecretOutput(text: string, entries: readonly ScrubEntry[]): ScrubResult {
  const spans: { start: number; end: number; key: string }[] = [];
  for (const entry of entries) {
    for (const form of secretVariants(entry.value)) {
      for (let index = text.indexOf(form); index >= 0; index = text.indexOf(form, index + 1)) spans.push({ start: index, end: index + form.length, key: entry.key });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = "";
  let from = 0;
  let redactions = 0;
  for (let i = 0; i < spans.length; ) {
    const first = spans[i]!;
    let end = first.end;
    let j = i + 1;
    while (j < spans.length && spans[j]!.start <= end) {
      end = Math.max(end, spans[j]!.end);
      j += 1;
    }
    out += text.slice(from, first.start) + `[REDACTED:VAULT:${first.key}]`;
    from = end;
    redactions += 1;
    i = j;
  }
  out += text.slice(from);
  const before = countMarks(out);
  out = redactSecrets(out);
  redactions += Math.max(0, countMarks(out) - before);
  return { text: out, redactions };
}

/**
 * Output cut off mid-value ends with the start of a value's form, which no full-form match finds.
 * Drops any trailing prefix of any form (one character or more) from text that was truncated.
 */
export function trimPartialTail(text: string, entries: readonly ScrubEntry[]): { text: string; trimmed: boolean } {
  const forms = entries.flatMap((entry) => secretVariants(entry.value));
  let out = text;
  let trimmed = false;
  for (let changed = true; changed; ) {
    changed = false;
    for (const form of forms) {
      for (let k = Math.min(form.length - 1, out.length); k >= 1; k -= 1) {
        if (out.endsWith(form.slice(0, k))) {
          out = out.slice(0, out.length - k);
          trimmed = changed = true;
          break;
        }
      }
    }
  }
  return { text: out, trimmed };
}

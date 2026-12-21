// Text and JSON output for command results. A person reads the text; scripts
// read `--json`, one object on stdout, and branch on the exit code (EXIT).
import { CONNECTION_CODES, EXIT, OWNER_CODES, type ExitCode, describeError, explainError, ownerVerb } from "./errors.js";
import type { JournalEntry } from "./journal.js";
import type { RunResult } from "./runner.js";

export type Io = { out: (text: string) => void; err: (text: string) => void };

export function exitFor(result: Pick<RunResult, "status" | "response">): ExitCode {
  if (result.status === "done") return EXIT.ok;
  if (result.status === "failed") return EXIT.failed;
  if (result.status === "pending") return EXIT.pending;
  const code = result.response && !result.response.ok ? result.response.error.code : "";
  if (OWNER_CODES.has(code)) return EXIT.failed; // KAI-193 L6: the Mac that runs it is offline.
  return CONNECTION_CODES.has(code) ? EXIT.unavailable : EXIT.refused;
}

/** The receipt block: kairosd's receipt when it sends one, and the client's own record otherwise. */
export function receiptLines(result: RunResult): string[] {
  const lines = [`receipt`, `  command_id  ${result.command_id}`, `  type        ${result.type}`, `  input_hash  ${result.input_hash}`];
  if (result.receipt) {
    lines.push(`  committed   ${result.receipt.committed_at} (kairosd)`, `  replayed    ${result.receipt.replayed ? "yes: kairosd returned the stored outcome; nothing ran again" : "no: this send ran the command"}`);
  } else if (result.response !== null) {
    lines.push(`  committed   kairosd sent no receipt field (it serves the Phase 0 session bodies; M4 section 7.3 receipts arrive with outline 1.7)`);
  }
  lines.push(`  attempts    ${result.attempts}`);
  for (const problem of result.receipt_problems) lines.push(`  PROBLEM     ${problem}`);
  if (!result.journaled) lines.push(`  journal     not written: this command_id is journaled for a different request`);
  return lines;
}

/** Prints a Mutation result. `summary` turns a success body into the lines a person needs first. */
export function printResult(io: Io, result: RunResult, json: boolean, summary: (body: Record<string, unknown>) => string[]): ExitCode {
  const code = exitFor(result);
  if (json) {
    io.out(`${JSON.stringify(result)}\n`);
    return code;
  }
  const response = result.response;
  if (result.status === "done" && response?.ok) {
    io.out([`${result.type} done`, ...summary(response.body).map((l) => `  ${l}`), ...receiptLines(result)].join("\n") + "\n");
    // KAI-156 lane H: options that will not apply (session.create, schedule.add), on stderr and last, so they stand out.
    const warnings = response.body["warnings"];
    if (Array.isArray(warnings) && warnings.length > 0) io.err(warnings.map((w) => `WARNING: ${String(w)}\n`).join(""));
  } else if (result.status === "pending") {
    const last = result.transport ?? (response && !response.ok ? describeError(response.error) : "no answer");
    io.err(
      [
        `${result.type} outcome unknown after ${result.attempts} attempt${result.attempts === 1 ? "" : "s"} (last: ${last}).`,
        `Asking again is safe and never repeats the effect: kairos retry ${result.command_id}`,
        ...receiptLines(result),
      ].join("\n") + "\n",
    );
  } else if (response && !response.ok) {
    const verb = result.status === "failed" ? "failed" : OWNER_CODES.has(response.error.code) ? ownerVerb(response.error) : "refused (nothing ran)";
    io.err([`${result.type} ${verb}: ${explainError(response.error)}`, ...receiptLines(result)].join("\n") + "\n");
  }
  return code;
}

/** One journal row for `kairos receipt list`. */
export function journalRow(entry: JournalEntry): string {
  const outcome = entry.response === null ? "no answer" : entry.response.ok ? "ok" : entry.response.error.code;
  return [entry.command_id, entry.type.padEnd(17), entry.status.padEnd(7), outcome.padEnd(22), entry.created_at].join("  ");
}

export function journalDetail(entry: JournalEntry): string {
  const lines = [
    `command_id  ${entry.command_id}`,
    `type        ${entry.type}`,
    `status      ${entry.status}`,
    `input_hash  ${entry.input_hash}`,
    `created     ${entry.created_at}`,
    `updated     ${entry.updated_at}`,
  ];
  if (entry.env_from_environment.length > 0) lines.push(`env names   ${entry.env_from_environment.join(", ")} (values are never stored; a retry reads them from its shell)`);
  lines.push(`attempts    ${entry.attempts.length}`);
  for (const a of entry.attempts) lines.push(`  ${a.at}  ${a.result}`);
  if (entry.response === null) lines.push(`response    none yet`);
  else if (entry.response.ok) lines.push(`response    ok ${JSON.stringify(entry.response.body)}`);
  else lines.push(`response    ${describeError(entry.response.error)}`);
  if (entry.status === "pending") lines.push(`next        kairos retry ${entry.command_id}`);
  return `${lines.join("\n")}\n`;
}

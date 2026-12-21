// KAI-306 (M12 section 13): what NodeAccounts shows. `node.accounts` is one SSH round trip, read when the
// list opens, on Refresh, and every NODE_POLL_MS for one provider while its sign-in window is open.
// Sign in opens a terminal window on this computer (the shell's `node_sign_in`); it is no KSP request.
import { ACCOUNT_LABEL, NODE_ACCOUNT_PROVIDERS, NODE_LOGIN, type NodeAccount, type NodeAccountProvider, type NodeAccountState } from "@kairos/domain/provider-accounts";
import type { KairosBridge } from "../bridge.js";
import { errorCode, isUnavailable } from "../api/analytics.js";
import type { AccountRow } from "../walkthrough/accounts.js";

export type NodeAccountsState =
  | { phase: "loading" }
  | { phase: "ready"; accounts: NodeAccount[] }
  | { phase: "failed"; note: string };

/** The next check starts this long after the last one ended, only while a sign-in window is open. */
export const NODE_POLL_MS = 10_000;
/** Opening a link here and bringing its code back takes longer than a sign-in on this Mac. */
export const NODE_SIGN_IN_WAIT_MS = 10 * 60_000;
export const NODE_SIGN_IN_EXPIRED = "Sign-in did not finish. Click Sign in to try again.";

const STATES: readonly NodeAccountState[] = ["signed_in", "signed_out", "setup_unfinished", "not_installed", "unknown"];
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** A `node.accounts` body. Rows this version does not know are skipped. */
export function parseNodeAccounts(node: string, body: unknown): NodeAccountsState {
  const b = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
  if (b["reachable"] === false) return { phase: "failed", note: text(b["note"]) ?? `Kairos cannot reach ${node} over SSH right now.` };
  if (!Array.isArray(b["accounts"])) return { phase: "failed", note: `Kairos could not read the sign-ins on ${node}.` };
  return {
    phase: "ready",
    accounts: b["accounts"].flatMap((raw): NodeAccount[] => {
      const a = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
      const provider = NODE_ACCOUNT_PROVIDERS.find((p) => p === a["provider"]);
      const state = STATES.find((s) => s === a["state"]);
      return provider === undefined || state === undefined ? [] : [{ provider, state, reason: text(a["reason"]), version: text(a["version"]) }];
    }),
  };
}

export async function readNodeAccounts(bridge: KairosBridge, node: string, provider?: NodeAccountProvider): Promise<NodeAccountsState> {
  try {
    return parseNodeAccounts(node, await bridge.ksp.call("node.accounts", provider === undefined ? { node } : { node, provider }));
  } catch (error) {
    if (errorCode(error) === "E_NODE_UNREACHABLE") return { phase: "failed", note: `Kairos cannot reach ${node} over SSH right now.` };
    if (isUnavailable(error)) return { phase: "failed", note: `Update Kairos to see the sign-ins on ${node}.` };
    return { phase: "failed", note: error instanceof Error && error.message !== "" ? error.message : `Kairos could not read the sign-ins on ${node}.` };
  }
}

/** Puts one provider's new reading into the list; a failed reading leaves the list as it was. */
export function mergeAccount(state: NodeAccountsState, next: NodeAccountsState): NodeAccountsState {
  if (state.phase !== "ready" || next.phase !== "ready") return state;
  return { phase: "ready", accounts: state.accounts.map((a) => next.accounts.find((n) => n.provider === a.provider) ?? a) };
}

/** A whole new reading, except for providers that were read again while it was under way: those rows are newer. */
export function replaceAccounts(state: NodeAccountsState, next: NodeAccountsState, newer: (provider: NodeAccountProvider) => boolean): NodeAccountsState {
  if (state.phase !== "ready" || next.phase !== "ready") return next;
  return { phase: "ready", accounts: next.accounts.map((a) => (newer(a.provider) ? state.accounts.find((s) => s.provider === a.provider) : undefined) ?? a) };
}

/** True when an open sign-in window has nothing left to do. */
export const signInDone = (account: NodeAccount | undefined): boolean => account?.state === "signed_in" || account?.state === "not_installed";

/** One provider's row. `problem` outlives a reading: a window that did not open, or a sign-in that ran out of time. */
export function nodeAccountRow(node: string, account: NodeAccount, o: { waiting: boolean; canSignIn: boolean; problem?: string | undefined }): AccountRow {
  const { provider, state } = account;
  const how = NODE_LOGIN[provider].how;
  if (state === "signed_in") return { mark: "ok", detail: "Signed in", action: null };
  if (state === "not_installed") return { mark: "absent", detail: `Not installed on ${node}`, action: null };
  const action = o.waiting ? "waiting" as const : o.canSignIn ? "sign-in" as const : null;
  if (o.waiting) return { mark: state === "unknown" ? "unverified" : "none", detail: `Finish signing in in the terminal window. ${how}`, action };
  if (o.problem !== undefined) return { mark: "bad", detail: o.problem, action };
  const elsewhere = o.canSignIn ? "" : ` To sign in, run: kairos node sign-in ${provider} --node ${node}`;
  if (state === "setup_unfinished") return { mark: "none", label: "Setup unfinished", button: "Finish setup", detail: `Signed in, but ${ACCOUNT_LABEL[provider]}'s first-run setup isn't finished, so agents can't start there yet.${elsewhere}`, action };
  if (state === "unknown") return { mark: "unverified", label: "Could not check", detail: `${account.reason ?? "Its status check gave no answer"}.${elsewhere}`, action };
  return { mark: "none", detail: `Not signed in.${elsewhere}`, action };
}

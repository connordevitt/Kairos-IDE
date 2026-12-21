// KAI-306 (M12 section 13): which agent CLIs a cluster node has and whether each is signed in, with Sign
// in and Refresh. Sign in opens a terminal window here that runs the CLI's own login on the node; only
// the user completes it, and Kairos never sees what it shows.
import { useCallback, useEffect, useRef, useState } from "react";
import { ACCOUNT_LABEL, type NodeAccountProvider } from "@kairos/domain/provider-accounts";
import type { KairosBridge } from "../bridge.js";
import { MARK_GLYPH, MARK_LABEL } from "../walkthrough/accounts.js";
import { NODE_POLL_MS, NODE_SIGN_IN_EXPIRED, NODE_SIGN_IN_WAIT_MS, mergeAccount, nodeAccountRow, readNodeAccounts, replaceAccounts, signInDone, type NodeAccountsState } from "./node-accounts.js";

export function NodeAccountsView(props: {
  node: string; state: NodeAccountsState; checking: boolean; canSignIn: boolean;
  waiting: ReadonlySet<NodeAccountProvider>; problems: ReadonlyMap<NodeAccountProvider, string>;
  onSignIn(provider: NodeAccountProvider): void; onRefresh(): void;
}) {
  const { node, state } = props;
  return (
    <section className="settings-sign-in" aria-label={`Agent sign-ins on ${node}`}>
      <div className="tour-accounts">
        {state.phase === "loading" ? <p className="muted" role="status">Checking {node}…</p>
          : state.phase === "failed" ? <p className="muted" role="alert">{state.note}</p>
          : state.accounts.map((account) => {
            const row = nodeAccountRow(node, account, { waiting: props.waiting.has(account.provider), canSignIn: props.canSignIn, problem: props.problems.get(account.provider) });
            const mark = row.label ?? MARK_LABEL[row.mark];
            const label = ACCOUNT_LABEL[account.provider];
            return (
              <div className={`tour-account ${row.mark}`} key={account.provider}>
                <span className="tour-account-mark" role="img" aria-label={mark} title={mark}>{MARK_GLYPH[row.mark]}</span>
                <div className="tour-account-text"><b>{label}{account.version === null ? "" : ` ${account.version}`}</b><span>{row.detail}</span></div>
                {row.action === "sign-in" ? <button type="button" className="tour-button primary" aria-label={`${row.button ?? "Sign in"}: ${label} on ${node}`} onClick={() => props.onSignIn(account.provider)}>{row.button ?? "Sign in"}</button> : null}
                {row.action === "waiting" ? <button type="button" className="tour-button" disabled>Waiting…</button> : null}
              </div>
            );
          })}
        <div className="tour-accounts-foot">
          <button type="button" className="tour-skip" onClick={props.onRefresh} disabled={props.checking}>{props.checking ? "Checking…" : "↻ Refresh"}</button>
          <span>Sign in opens a terminal window here. The sign-in is stored on {node}, where whoever administers that computer could use it.</span>
        </div>
      </div>
    </section>
  );
}

/** Give it a `key` per node, so one node's sign-ins never show under another's name. */
export function NodeAccounts(props: { bridge: KairosBridge; node: string }) {
  const { bridge, node } = props;
  const signInOn = bridge.accounts?.nodeSignIn;
  const [state, setState] = useState<NodeAccountsState>({ phase: "loading" });
  const [checking, setChecking] = useState(true);
  /** Open sign-in windows, with when each was opened. */
  const [waiting, setWaiting] = useState<ReadonlyMap<NodeAccountProvider, number>>(new Map());
  const [problems, setProblems] = useState<ReadonlyMap<NodeAccountProvider, string>>(new Map());
  const [rounds, setRounds] = useState(0);
  const live = useRef(true);
  /** Counts readings as they arrive, and which one each provider's own last reading was. */
  const arrived = useRef(0);
  const readAt = useRef(new Map<NodeAccountProvider, number>());
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const close = useCallback((provider: NodeAccountProvider, problem?: string) => {
    setWaiting((old) => { const next = new Map(old); next.delete(provider); return next; });
    if (problem !== undefined) setProblems((old) => new Map(old).set(provider, problem));
  }, []);
  const read = useCallback(async () => {
    const asked = arrived.current;
    const next = await readNodeAccounts(bridge, node);
    if (!live.current) return;
    const newer = new Set([...readAt.current].filter(([, at]) => at > asked).map(([provider]) => provider));
    setState((old) => replaceAccounts(old, next, (provider) => newer.has(provider)));
    setProblems(new Map());
    setChecking(false);
  }, [bridge, node]);
  useEffect(() => { void read(); }, [read]);
  const refresh = () => { setChecking(true); void read(); };

  // One provider per round, and only while its window is open: nothing is read from an idle page.
  useEffect(() => {
    if (waiting.size === 0) return;
    const timer = setTimeout(() => {
      void Promise.all([...waiting].map(async ([provider, since]) => {
        const next = await readNodeAccounts(bridge, node, provider);
        if (!live.current) return;
        if (next.phase === "ready") readAt.current.set(provider, ++arrived.current);
        setState((old) => mergeAccount(old, next));
        if (next.phase === "ready" && signInDone(next.accounts[0])) close(provider);
        else if (Date.now() - since > NODE_SIGN_IN_WAIT_MS) close(provider, NODE_SIGN_IN_EXPIRED);
      })).then(() => { if (live.current) setRounds((n) => n + 1); });
    }, NODE_POLL_MS);
    return () => clearTimeout(timer);
  }, [bridge, node, waiting, rounds, close]);

  const signIn = (provider: NodeAccountProvider) => {
    if (signInOn === undefined) return;
    setProblems((old) => { const next = new Map(old); next.delete(provider); return next; });
    setWaiting((old) => new Map(old).set(provider, Date.now()));
    signInOn(node, provider).catch((error: unknown) => { if (live.current) close(provider, `Could not open a terminal: ${(error as Error).message}`); });
  };
  return (
    <NodeAccountsView node={node} state={state} checking={checking} canSignIn={signInOn !== undefined}
      waiting={new Set(waiting.keys())} problems={problems} onSignIn={signIn} onRefresh={refresh} />
  );
}

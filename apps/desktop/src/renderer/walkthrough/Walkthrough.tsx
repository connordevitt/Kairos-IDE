// KAI-095: the first-run walkthrough overlay (Focus Queue's
// WalkthroughOverlay.swift, ported). Setup steps show a centered card on a
// dimmed, click-blocking scrim. Spotlight steps dim the window around one
// live control, ring it, and point a callout at it; the dim layer passes
// clicks through, so the user does the step for real and goal steps advance
// on their own. Styling lives in walkthrough.css (CSP style-src 'self').
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { DaemonStatus, FailureReportMode, KairosBridge } from "../bridge.js";
import type { ListState } from "../load.js";
import { LAUNCH_PROFILE_ORDER, LAUNCH_PROFILES, rememberProfile, rememberedProfile, type LaunchProfile } from "../launch-options.js";
import { appCommands } from "../commands/app-commands.js";
import { ACCOUNT_LABEL, ACCOUNT_PROVIDERS, FAILED_RETRIES, GITHUB_ONLY, MARK_GLYPH, MARK_LABEL, POLL_MS, accountRow, accountState, shouldPoll, type AccountProvider, type AccountState } from "./accounts.js";
import { detectPlatform, formatShortcut } from "../commands/keyboard.js";
import { appearancePrefs } from "../theme/appearance-prefs.js";
import {
  STEPS, STEP_SPECS, back, calloutPlacement, isFirst, isGoalMet, isLast, next, snapshotOf,
  PROFILE_EVENT, SHEET_SELECTOR, spotlightSelectors, startProgress, stepOf, visibleHole,
  type Appearance, type KeyValue, type Rect, type WalkthroughProgress,
} from "./steps.js";

/** The first selector with a visible match wins; within one selector, the first visible element (such as the top task card). */
function measure(selectors: readonly string[]): { rect: Rect; selector: string } | null {
  if (typeof document === "undefined") return null;
  for (const selector of selectors) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { rect: { left: r.left, top: r.top, width: r.width, height: r.height }, selector };
    }
  }
  return null;
}

const viewport = () => (typeof window === "undefined" ? { width: 1280, height: 800 } : { width: window.innerWidth, height: window.innerHeight });

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
}

export function Walkthrough(props: { bridge: KairosBridge; state: ListState; storage: KeyValue | null; onFinish: () => void }) {
  const { state, onFinish } = props;
  const [progress, setProgress] = useState<WalkthroughProgress>(() => startProgress(snapshotOf(state)));
  const step = stepOf(progress);
  const spec = STEP_SPECS[step];
  const snapshot = useMemo(() => snapshotOf(state), [state]);

  const advance = useCallback(() => {
    setProgress((p) => {
      const n = next(p, snapshotOf(state));
      if (n === null) { onFinish(); return p; }
      return n;
    });
  }, [state, onFinish]);
  const retreat = useCallback(() => setProgress((p) => back(p, snapshotOf(state))), [state]);

  // A goal step finishes on its own when the user does it. Adjusting state
  // during render (React's documented pattern) avoids an extra effect pass;
  // goal steps are never last, so next() returns a step.
  if (isGoalMet(progress, snapshot)) {
    const moved = next(progress, snapshot);
    if (moved !== null) setProgress(moved);
  }

  // Spotlight geometry: re-measured on resize and on a light timer, since
  // cards, sheets, and Dockview move controls without a window resize.
  // A sheet-following step rings the open sheet instead of its control, so
  // the New Project, New Task, or New Agent form is never dimmed (KAI-102).
  const [measured, setHole] = useState<Rect | null>(null);
  const [onSheet, setOnSheet] = useState(false);
  const [view, setView] = useState(viewport);
  const hole = spec.target === undefined ? null : measured;
  const selectors = spotlightSelectors(spec).join("\n");
  useEffect(() => {
    if (selectors === "") return;
    const list = selectors.split("\n");
    const update = () => {
      const v = viewport();
      setView((old) => (old.width === v.width && old.height === v.height ? old : v));
      const found = measure(list);
      const h = visibleHole(found?.rect ?? null, v);
      setHole((old) => (sameRect(old, h) ? old : h));
      setOnSheet(h !== null && found?.selector === SHEET_SELECTOR);
    };
    update();
    const timer = setInterval(update, 250);
    window.addEventListener("resize", update);
    return () => { clearInterval(timer); window.removeEventListener("resize", update); };
  }, [selectors]);
  // Read with the step's own selectors, so a stale flag from an earlier step never applies.
  const sheetHint = onSheet && selectors !== "" ? spec.sheetHint : undefined;

  // Card steps are modal: Enter goes on, Escape skips. Spotlight steps leave
  // the keyboard to the app, so terminals and sheets keep their keys.
  useEffect(() => {
    if (spec.target !== undefined) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Enter") { e.preventDefault(); advance(); }
      else if (e.key === "Escape") { e.preventDefault(); onFinish(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [spec.target, advance, onFinish]);

  const controls = <Controls progress={progress} onSkip={onFinish} onBack={retreat} onNext={advance} />;

  if (spec.target === undefined) {
    return (
      <div className="tour-scrim" role="dialog" aria-modal="true" aria-labelledby="tour-title">
        <div className="tour-card" key={step}>
          {/* KAI-240: only this part scrolls. Next takes the focus, which would scroll a tall card to its end. */}
          <div className="tour-scroll">
            {step === "welcome" ? <div className="tour-logo" aria-hidden="true">K</div> : <div className="tour-kicker">{spec.kicker}</div>}
            <h2 id="tour-title" className={step === "welcome" ? "tour-title big" : "tour-title"}>{spec.title}</h2>
            <p className="tour-message">{spec.message}</p>
            {step === "welcome" ? <WelcomeContent storage={props.storage} /> : null}
            {step === "coordinator" ? <CoordinatorContent bridge={props.bridge} state={state} /> : null}
            {step === "agents" ? <AgentsContent bridge={props.bridge} /> : null}
            {step === "github" ? <GitHubContent bridge={props.bridge} /> : null}
          </div>
          {controls}
        </div>
      </div>
    );
  }
  return (
    <div className="tour-spotlight" role="dialog" aria-modal="false" aria-labelledby="tour-title">
      <svg className="tour-dim" width={view.width} height={view.height} aria-hidden="true">
        <path fillRule="evenodd" d={`M0 0H${view.width}V${view.height}H0Z${hole === null ? "" : roundedRectPath(hole, 12)}`} />
      </svg>
      {hole !== null ? <div className="tour-ring" style={{ left: hole.left, top: hole.top, width: hole.width, height: hole.height }} /> : null}
      <Callout hole={hole} view={view} stepKey={step} compact={sheetHint !== undefined}>
        <div className="tour-kicker">{spec.kicker}</div>
        <h2 id="tour-title" className="tour-title small">{spec.title}</h2>
        <p className="tour-message">{sheetHint ?? spec.message}</p>
        {step === "launchAgent" && sheetHint === undefined ? <LaunchCompare /> : null}
        {step === "launchAgent" && sheetHint === undefined ? <Lifecycle stages={["Task", "Own worktree", "Terminal", "Review", "Done"]} /> : null}
        {step === "help" ? <PaletteCommands /> : null}
        {step === "project" && sheetHint === undefined && progress.baseline.projects.length > 0 ? <Note>You already have a project. Add another, or press Next.</Note> : null}
        {step === "newTask" && state.selectedProjectId === null && state.projects.length > 0 ? <Note>Pick your project from the project menu at the top first; + turns on once one is selected.</Note> : null}
        {hole === null && spec.fallback !== undefined ? <Note>{spec.fallback}</Note> : null}
        {spec.goal !== undefined ? <div className="tour-goal"><span className="tour-spinner" aria-hidden="true" />{GOAL_TEXT[spec.goal]}</div> : null}
        {controls}
      </Callout>
    </div>
  );
}

const GOAL_TEXT = { projectCreated: "Waiting for a new project…", taskCreated: "Waiting for a new task…", agentLaunched: "Waiting for an agent to start…" } as const;

function roundedRectPath(r: Rect, radius: number): string {
  const k = Math.min(radius, r.width / 2, r.height / 2);
  const x = r.left, y = r.top, w = r.width, h = r.height;
  return `M${x + k} ${y}H${x + w - k}A${k} ${k} 0 0 1 ${x + w} ${y + k}V${y + h - k}A${k} ${k} 0 0 1 ${x + w - k} ${y + h}H${x + k}A${k} ${k} 0 0 1 ${x} ${y + h - k}V${y + k}A${k} ${k} 0 0 1 ${x + k} ${y}Z`;
}

function Callout(props: { hole: Rect | null; view: { width: number; height: number }; stepKey: string; compact?: boolean; children: ReactNode }) {
  const [size, setSize] = useState({ width: 360, height: 220 });
  // offsetWidth/Height ignore the entrance animation's scale transform.
  const ref = useCallback((el: HTMLDivElement | null) => {
    if (el === null || typeof ResizeObserver === "undefined") return;
    const read = () => setSize((old) => (old.width === el.offsetWidth && old.height === el.offsetHeight ? old : { width: el.offsetWidth, height: el.offsetHeight }));
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const compact = props.compact === true ? " compact" : "";
  if (props.hole === null) {
    return <div ref={ref} className={`tour-callout centered${compact}`} key={props.stepKey}>{props.children}</div>;
  }
  const place = calloutPlacement(props.hole, props.view, size);
  const vertical = place.side === "below" || place.side === "above";
  return (
    <div ref={ref} className={`tour-callout ${place.side}${compact}`} key={props.stepKey} style={{ left: place.left, top: place.top }}>
      <span className="tour-arrow" style={vertical ? { left: place.arrowX } : { top: place.arrowY }} aria-hidden="true" />
      {props.children}
    </div>
  );
}

/** KAI-102: the two ways to start an agent, side by side. */
function LaunchCompare() {
  return (
    <dl className="tour-compare">
      <div>
        <dt>+ at the top of the queue</dt>
        <dd>New work. Kairos places the prompt: it joins the open task it names or creates a new task, then starts the first agent.</dd>
      </div>
      <div>
        <dt>New Agent on a task card</dt>
        <dd>One more agent on this task. No placement step: it starts right away in its own terminal, with its own worktree and branch when the project has a Git repository.</dd>
      </div>
    </dl>
  );
}

const NO_ACTIONS = {
  togglePalette() {}, setMode() {}, newTask() {}, toggleRail() {}, closePanel() {}, resetLayout() {}, toggleInspector() {},
};

/** KAI-102: the palette's built-in commands, read from the same registry ⌘K searches, so this list cannot drift. */
export function PaletteCommands() {
  const platform = detectPlatform();
  return (
    <ul className="tour-commands" aria-label="Command palette commands">
      {appCommands(NO_ACTIONS).filter((c) => c.id !== "palette.toggle").map((c) => (
        <li key={c.id}>
          <span>{c.title}</span>
          {c.shortcut !== undefined ? <kbd>{formatShortcut(c.shortcut, platform)}</kbd> : null}
        </li>
      ))}
    </ul>
  );
}

function Controls(props: { progress: WalkthroughProgress; onSkip: () => void; onBack: () => void; onNext: () => void }) {
  const { progress } = props;
  const position = progress.index + 1;
  return (
    <div className="tour-controls">
      <progress className="tour-progress" value={position} max={STEPS.length} aria-label={`Step ${position} of ${STEPS.length}`} />
      <span className="tour-count">{position}/{STEPS.length}</span>
      <button type="button" className="tour-skip" onClick={props.onSkip} title="Skip the tour. Replay it any time from the ? button.">Skip</button>
      <span className="tour-spacer" />
      {!isFirst(progress) ? <button type="button" className="tour-button" onClick={props.onBack}>Back</button> : null}
      <button type="button" className="tour-button primary" onClick={props.onNext} autoFocus={STEP_SPECS[stepOf(progress)].target === undefined}>
        {isFirst(progress) ? "Start tour" : isLast(progress) ? "Finish" : "Next"}
      </button>
    </div>
  );
}

function Note(props: { children: ReactNode }) {
  return <p className="tour-note">{props.children}</p>;
}

function Lifecycle(props: { stages: readonly string[] }) {
  const [active, setActive] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setActive((a) => (a + 1) % props.stages.length), 1100);
    return () => clearInterval(timer);
  }, [props.stages.length]);
  return (
    <ol className="tour-lifecycle" aria-label={props.stages.join(", then ")}>
      {props.stages.map((stage, i) => <li key={stage} className={i === active ? "on" : ""}>{stage}</li>)}
    </ol>
  );
}

const subscribeAppearance = (listener: () => void) => appearancePrefs.subscribe(listener);
const currentTheme = (): Appearance => appearancePrefs.current.theme;

function WelcomeContent(props: { storage: KeyValue | null }) {
  // KAI-127: Settings › Appearance owns the theme; going through its store keeps one writer, so a
  // later accent or opaque change there cannot restore a stale theme.
  void props.storage;
  const appearance = useSyncExternalStore(subscribeAppearance, currentTheme, currentTheme);
  const choose = (value: Appearance) => appearancePrefs.update({ theme: value });
  return (
    <div className="tour-body">
      <ul className="tour-features">
        <li><b>Queue.</b> Every task is a card with its plan, status, and agents.</li>
        <li><b>Workbench.</b> Terminals, plans, files, and evidence open side by side.</li>
        <li><b>Coordinator.</b> Agents keep running when you close the app.</li>
      </ul>
      <div className="tour-segmented" role="radiogroup" aria-label="Appearance">
        {(["system", "light", "dark"] as const).map((value) => (
          <button key={value} type="button" role="radio" aria-checked={appearance === value} className={appearance === value ? "on" : ""} onClick={() => choose(value)}>
            {value === "system" ? "System" : value === "light" ? "Light" : "Dark"}
          </button>
        ))}
      </div>
      <p className="tour-hint">About two minutes. Use Back and Next, or skip and replay it later from the ? button.</p>
    </div>
  );
}

function CoordinatorContent(props: { bridge: KairosBridge; state: ListState }) {
  const [status, setStatus] = useState<DaemonStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    void props.bridge.daemon.status().then((s) => { if (!cancelled) setStatus(s); }).catch((error: unknown) => {
      if (!cancelled) setStatus({ state: "failed", remediation: (error as Error).message });
    });
    return () => { cancelled = true; };
  }, [props.bridge]);
  const ready = status?.state === "ready";
  const live = props.state.subscriptionActive;
  return (
    <div className="tour-body">
      <div className={`tour-check ${status === null ? "pending" : ready ? "ok" : "bad"}`}>
        <span className="tour-check-dot" aria-hidden="true" />
        <div>
          <b>{status === null ? "Checking the coordinator…" : ready ? "Coordinator connected" : "Coordinator unavailable"}</b>
          <span>{status === null ? "" : ready ? `${live ? "Live updates on" : "Snapshot only"}${status.startedBy === "already-running" ? " · it was already running" : ""}` : status.remediation ?? "kairosd is not running."}</span>
        </div>
      </div>
      <p className="tour-hint">Projects, tasks, and terminals live in the coordinator, not in this window. Reopen Kairos and everything is where you left it.</p>
    </div>
  );
}

/** After this long without a signed-in status the row stops waiting. The sign-in window may still be open. */
const SIGN_IN_WAIT_MS = 120_000;
export const SIGN_IN_SLOW = "Sign-in is taking longer than usual. If the terminal is still open, finish there, then click Check again.";

/**
 * KAI-102: the status checks behind the sign-in rows. One check runs at a time; the next starts 4 s
 * after the last one ends, for as long as `keepPolling` says, so a login done anywhere shows up here.
 * A failed sign-in stays shown until the user clicks Sign in again or the provider reads signed in.
 * `providers` and `keepPolling` must be module constants: the check is rebuilt when they change.
 */
function useSignIns(accounts: KairosBridge["accounts"], providers: readonly AccountProvider[], keepPolling: typeof shouldPoll) {
  const [states, setStates] = useState<Partial<Record<AccountProvider, AccountState>>>({});
  const [waiting, setWaiting] = useState<ReadonlyMap<AccountProvider, number>>(new Map());
  const [checking, setChecking] = useState(false);
  const [rounds, setRounds] = useState(0);
  /** Consecutive automatic rounds that still showed a failed row; Check again and Sign in reset it. */
  const [failedRounds, setFailedRounds] = useState(0);
  const inFlight = useRef(false);
  const waitingNow = useRef(waiting);
  useEffect(() => { waitingNow.current = waiting; }, [waiting]);
  /** Failures that outlive a plain signed-out reading: an expired or unopened sign-in window. */
  const sticky = useRef(new Map<AccountProvider, string>());

  const check = useCallback(async () => {
    if (accounts === undefined || inFlight.current) return;
    inFlight.current = true;
    setChecking(true);
    const open = waitingNow.current;
    const list = open.size > 0 ? [...open.keys()] : providers;
    const results = await Promise.all(list.map(async (p): Promise<readonly [AccountProvider, AccountState]> => {
      try { return [p, accountState(p, await accounts.status(p))]; }
      catch (error) { return [p, { kind: "failed", reason: (error as Error).message }]; }
    }));
    const now = Date.now();
    const finished: AccountProvider[] = [];
    const next: Partial<Record<AccountProvider, AccountState>> = {};
    for (const [p, state] of results) {
      if (state.kind === "signed-in" || state.kind === "not-installed" || state.kind === "unverified") {
        sticky.current.delete(p);
        finished.push(p);
      } else {
        const started = open.get(p);
        if (started !== undefined && now - started > SIGN_IN_WAIT_MS) {
          sticky.current.set(p, SIGN_IN_SLOW);
          finished.push(p);
        }
      }
      const reason = sticky.current.get(p);
      next[p] = reason !== undefined && state.kind !== "failed" ? { kind: "failed", reason } : state;
    }
    setStates((old) => ({ ...old, ...next }));
    const failedNow = Object.values(next).some((state) => state.kind === "failed");
    // The first failed round plus FAILED_RETRIES automatic retries; shouldPoll sees retries so far.
    setFailedRounds((n) => (failedNow ? Math.min(n + 1, FAILED_RETRIES + 1) : 0));
    if (finished.length > 0) setWaiting((old) => { const m = new Map(old); for (const p of finished) m.delete(p); return m; });
    inFlight.current = false;
    setChecking(false);
    setRounds((r) => r + 1);
  }, [accounts, providers]);

  // The first check runs at once; each later one starts POLL_MS after the last one ended.
  const poll = accounts !== undefined && (rounds === 0 || keepPolling(states, new Set(waiting.keys()), failedRounds - 1));
  useEffect(() => {
    if (!poll) return;
    const timer = setTimeout(() => { void check(); }, rounds === 0 ? 0 : POLL_MS);
    return () => clearTimeout(timer);
  }, [poll, rounds, check]);

  const signIn = (p: AccountProvider) => {
    if (accounts === undefined) return;
    sticky.current.delete(p);
    setFailedRounds(0);
    setWaiting((old) => new Map(old).set(p, Date.now()));
    accounts.signIn(p).catch((error: unknown) => {
      const reason = `Could not open a terminal: ${(error as Error).message}`;
      sticky.current.set(p, reason);
      setWaiting((old) => { const m = new Map(old); m.delete(p); return m; });
      setStates((s) => ({ ...s, [p]: { kind: "failed", reason } }));
    });
  };
  return { states, waiting, checking, signIn, checkAgain: () => { setFailedRounds(0); void check(); } };
}

/** One account's mark, name, detail and button. */
function AccountLine(props: { provider: AccountProvider; state: AccountState | null; waiting: boolean; onSignIn: () => void }) {
  const row = accountRow(props.provider, props.state, props.waiting);
  return (
    <div className={`tour-account ${row.mark}`}>
      <span className="tour-account-mark" role="img" aria-label={row.label ?? MARK_LABEL[row.mark]} title={row.label ?? MARK_LABEL[row.mark]}>{MARK_GLYPH[row.mark]}</span>
      <div className="tour-account-text"><b>{ACCOUNT_LABEL[props.provider]}</b><span>{row.detail}</span>{row.docs === undefined ? null : <span className="tour-account-docs">Paid or API-key access: {row.docs}</span>}</div>
      {row.action === "sign-in" ? <button type="button" className="tour-button primary" onClick={props.onSignIn}>{row.button ?? "Sign in"}</button> : null}
      {row.action === "waiting" ? <button type="button" className="tour-button" disabled>Waiting…</button> : null}
    </div>
  );
}

/**
 * KAI-102: one row per provider with its sign-in status (✓ signed in, ✗ failed, ○ not signed in)
 * and a Sign in button, like Focus Queue's WalkthroughSignInContent.
 */
export function SignInRows(props: { bridge: KairosBridge }) {
  const accounts = props.bridge.accounts;
  const { states, waiting, checking, signIn, checkAgain } = useSignIns(accounts, ACCOUNT_PROVIDERS, shouldPoll);
  if (accounts === undefined) return <p className="tour-hint">Sign in to each CLI in a terminal: codex login, claude auth login, kimi login, copilot login, agy login (Antigravity).</p>;
  return (
    <div className="tour-accounts" aria-label="Provider sign-in">
      {ACCOUNT_PROVIDERS.map((p) => <AccountLine key={p} provider={p} state={states[p] ?? null} waiting={waiting.has(p)} onSignIn={() => signIn(p)} />)}
      <div className="tour-accounts-foot">
        <button type="button" className="tour-skip" onClick={checkAgain} disabled={checking}>{checking ? "Checking…" : "↻ Check again"}</button>
        <span>Sign in to at least one. Skip any you don't use.</span>
      </div>
    </div>
  );
}

/** GitHub is optional, so being signed out is no reason to keep asking: only an open sign-in window is. */
const pollWhileWaiting: typeof shouldPoll = (_states, waiting) => waiting.size > 0;

/** KAI-240: the optional GitHub step: its sign-in, and whether failures are filed as issues by themselves. */
export function GitHubContent(props: { bridge: KairosBridge }) {
  const accounts = props.bridge.accounts;
  const { states, waiting, checking, signIn, checkAgain } = useSignIns(accounts, GITHUB_ONLY, pollWhileWaiting);
  const [mode, setMode] = useState<FailureReportMode | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void accounts?.failureReports?.().then((m) => { if (!cancelled) setMode(m); }).catch(() => { /* the choice stays hidden */ });
    return () => { cancelled = true; };
  }, [accounts]);
  const choose = (next: FailureReportMode) => {
    const before = mode;
    setMode(next);
    setSaveError(null);
    accounts?.failureReports?.(next).then(setMode).catch((error: unknown) => { setMode(before); setSaveError((error as Error).message); });
  };
  if (accounts === undefined) return <p className="tour-hint">Sign in from a terminal with the GitHub CLI: gh auth login</p>;
  const signedIn = states.github?.kind === "signed-in";
  return (
    <div className="tour-body">
      <div className="tour-accounts" aria-label="GitHub sign-in">
        <AccountLine provider="github" state={states.github ?? null} waiting={waiting.has("github")} onSignIn={() => signIn("github")} />
        <div className="tour-accounts-foot">
          <button type="button" className="tour-skip" onClick={checkAgain} disabled={checking}>{checking ? "Checking…" : "↻ Check again"}</button>
          {signedIn ? null : <span>Sign in opens github.com in your browser.</span>}
        </div>
      </div>
      {signedIn && mode !== null ? (
        <label className="tour-consent">
          <input type="checkbox" checked={mode === "auto"} onChange={(e) => choose(e.target.checked ? "auto" : "ask")} />
          <span><b>Report failures automatically</b>If an install or an agent sign-in fails, file it as a public issue on the Kairos repository from your account. Tokens, emails, names and home folders are removed first. Otherwise Kairos asks each time.</span>
        </label>
      ) : null}
      {saveError === null ? null : <p className="tour-note" role="alert">Could not save that choice: {saveError}</p>}
    </div>
  );
}

export function AgentsContent(props: { bridge: KairosBridge }) {
  const [profile, setProfile] = useState<LaunchProfile>(() => rememberedProfile());
  const choose = (value: LaunchProfile) => {
    setProfile(value);
    rememberProfile(value);
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(PROFILE_EVENT, { detail: value }));
  };
  return (
    <div className="tour-body">
      <SignInRows bridge={props.bridge} />
      <div className="tour-section">
        <h3 id="tour-first-agent" className="tour-section-title">First agent</h3>
        <p className="tour-hint">Pick the agent your first New Task starts with. After that, New Task and New Agent start with the agent, model, and effort you last launched.</p>
      </div>
      <div className="tour-choices" role="radiogroup" aria-labelledby="tour-first-agent">
        {LAUNCH_PROFILE_ORDER.map((p) => (
          <button key={p} type="button" role="radio" aria-checked={profile === p} className={`tour-choice${profile === p ? " on" : ""}`} onClick={() => choose(p)}>
            <b>{LAUNCH_PROFILES[p].label}</b>
            <span>{PROFILE_NOTES[p]}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

const PROFILE_NOTES: Record<LaunchProfile, string> = {
  codex: "OpenAI Codex CLI, with your ChatGPT plan.",
  claude: "Anthropic Claude Code, with your Claude plan.",
  kimi: "Moonshot Kimi Code CLI.",
  copilot: "GitHub Copilot CLI. Sign-in and model access are verified by Copilot when you launch.",
  gemini: "Google Gemini CLI, with a Code Assist license, Vertex AI or a Gemini API key; Google checks access when you launch.",
  antigravity: "Google Antigravity CLI (agy), with your Google account; free, AI Pro and Ultra accounts work.",
  openrouter: "OpenRouter's Ori CLI, with your OpenRouter credits. It never asks before it runs a command.",
  grok: "xAI's Grok Build CLI, with your xAI account. API-key route verified; signed-in daemon route QA (L1–L4) pending.",
  opencode: "OpenCode CLI, with OpenRouter or available free models.",
  shell: "Your login shell in the agent's worktree, for any command or script.",
};

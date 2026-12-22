// Mobile counterpart: mobile/AgentScreen.tsx reuses this view (mobile/parity.ts).
/// <reference types="vite/client" />
// M15 section 5: the terminal view. xterm.js renders; createClientBinding
// (M3 section 9) drives it. Terminal bytes stay on the MessagePort as
// transferred ArrayBuffers and never enter React state (M15-C2). Acks follow
// the write callback (binding.onParsed), never a frame's arrival. Input and
// resize go only while the view holds the writer lease; keystrokes without it
// are dropped locally with a notice, never queued (M15 section 5.3). Closing
// the React view closes the port, which closes the terminal connection and
// ends the lease (M4 section 6.4).
//
// Renderer (M15 section 5.2, outline 3.2): the pinned and patched WebGL addon
// attaches while the view is on screen and is released when it is hidden;
// context loss, a failed activation, and the force-DOM setting keep xterm's
// DOM renderer (terminal-renderer.ts).
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as xtermNS from "@xterm/xterm";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import type { ClientBinding, ClientTerminal } from "@kairos/terminal-state/types";
import type { KairosBridge, TerminalKey, TerminalPort } from "./bridge.js";
import { SCROLLBAR_WIDTH, drawnCell, gridFor, renderService, webglWidth } from "./terminal-grid.js";
import { AttachRetries, BACKOFF_MAX_MS, BACKOFF_MIN_MS, SNAPSHOT_TRIES, type AttachDecision } from "./attach-policy.js";
import { TerminalStream, SNAPSHOT_MAX_BYTES } from "./terminal-stream.js";
import { TerminalRenderer, onForceDomChange, readForceDom, type RendererState, type WebglAddonLike } from "./terminal-renderer.js";
import { planMessage } from "./agent-message.js";
import { TerminalLinkPrompt } from "./terminal-link.js";
import { EarlierOutput, wheelReport } from "./terminal-alt-history.js";
import { ReflowLayer, followLayout, reflowPalette, type ReflowHost, type TerminalLike } from "./terminal-reflow.js";
import { FIRST_PROMPT_ENTER_GAP_MS, checkFirstPrompt, hasFirstPrompt } from "./first-prompt.js";
import { onAppearanceChange, readAppTokens, readAppearance, resolveTheme, terminalOptions, watchAppTheme, type TerminalAppearance } from "./terminal-appearance.js";
import { cellAt, clickCursorKeys } from "./terminal-click-cursor.js";
import { useFileDropZone } from "./file-drop/useFileDrop.js"; // KAI-174
import { terminalDropText } from "./file-drop/text.js";
import { ChatSource, type ChatSnapshot } from "./terminal-chat.js"; // KAI-299

/** M15 section 8: resize debounce and reconnect backoff. */
const RESIZE_DEBOUNCE_MS = 100;
/**
 * KAI-122: gap between queued sendText writes. Claude Code and other TUIs read
 * a burst that ends in "\r" as a paste and keep the Enter as a newline, so a
 * message and its Enter go as two writes this far apart.
 */
export const TEXT_GAP_MS = 120;
/** KAI-299: the Chat view reads the terminal at most this often while output arrives. */
export const CHAT_EMIT_MS = 200;
/** KAI-122: the phone's follow mode keeps the font between these sizes when it fits the Mac's columns. */
const FOLLOW_FONT_MIN = 7;
const FOLLOW_FONT_MAX = 13;

export type TerminalNotice =
  | { kind: "gap"; reason: string }
  | { kind: "lease"; state: "held" | "taken" }
  | { kind: "input-dropped" }
  | { kind: "ended"; message: string }
  | { kind: "error"; message: string };

export type TerminalViewHandle = {
  focus: () => void;
  dimensions: () => { cols: number; rows: number };
  /** Asks for the writer lease (takeover: true only after a person chose to take it). */
  takeControl: (takeover?: boolean) => void;
  /** Stops sending input; the lease itself ends when the view closes (M4 section 6.4). */
  release: () => void;
  /** Types `text` into the terminal, asking for the lease first if the view lacks it. */
  sendText: (text: string) => void;
  /** Sends a person's message to `provider`'s agent (agent-message.ts). Returns why it was not sent, or null. */
  sendMessage: (text: string, provider: string) => string | null;
  /** KAI-158: loads output from before the alternate screen's rows, where onEarlier says it is offered. */
  showEarlier: () => void;
};

/** "Show earlier output": offered, being loaded, or null where it does not apply. */
export type EarlierState = "offered" | "loading" | null;

// @xterm/xterm ships ESM for the browser bundle and CJS for node (tests):
// resolve the constructor across both shapes.
const xtermModule = xtermNS as Record<string, unknown>;
const TerminalCtor = (xtermModule["Terminal"] ?? (xtermModule["default"] as Record<string, unknown>)["Terminal"]) as typeof import("@xterm/xterm").Terminal;

type PortMsg = Record<string, unknown> & { kind: string };

/** Loads the WebGL addon on first use, so a view that never shows never fetches it. */
async function createWebglAddon(): Promise<WebglAddonLike> {
  const mod = await import("@xterm/addon-webgl") as Record<string, unknown>;
  const Ctor = (mod["WebglAddon"] ?? (mod["default"] as Record<string, unknown> | undefined)?.["WebglAddon"]) as new () => WebglAddonLike;
  return new Ctor();
}

function measureCell(container: HTMLElement, fontFamily: string, fontSize: number, lineHeight = 1): { width: number; height: number } {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (ctx !== null) ctx.font = `${fontSize}px ${fontFamily}`;
  const width = Math.max(1, (ctx?.measureText("MMMMMMMMMM").width ?? fontSize * 10 * 0.6) / 10);
  const probe = document.createElement("span");
  probe.textContent = "M";
  probe.style.font = `${fontSize}px ${fontFamily}`;
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  container.appendChild(probe);
  const charHeight = Math.max(1, probe.getBoundingClientRect().height || fontSize * 1.2);
  probe.remove();
  if (lineHeight === 1) return { width, height: charHeight };
  // KAI-128: xterm's row height with a line height: whole device pixels, floored (its char-size service).
  const dpr = globalThis.devicePixelRatio || 1;
  return { width, height: Math.max(1, Math.floor(Math.ceil(charHeight * dpr) * lineHeight) / dpr) };
}

/**
 * KAI-091 (authorized edit to frozen 1.9a code): a view Dockview has taken out
 * of the DOM (an inactive tab) or collapsed to zero size has no real grid, so
 * it must not resize the PTY; terminalDimensions would report 2x1.
 */
export function measurable(container: { isConnected: boolean; clientWidth: number; clientHeight: number }): boolean {
  return container.isConnected && container.clientWidth > 0 && container.clientHeight > 0;
}

/** The grid that fits `container` in the given appearance's font (KAI-128: the Settings › Terminal font by default). */
export function terminalDimensions(container: HTMLElement, appearance: Pick<TerminalAppearance, "fontFamily" | "fontSize" | "lineHeight"> = readAppearance()): { cols: number; rows: number } {
  const cell = measureCell(container, appearance.fontFamily, appearance.fontSize, appearance.lineHeight);
  return gridFor(container, readForceDom() ? cell : { ...cell, width: webglWidth(cell.width, globalThis.devicePixelRatio || 1) });
}

export function TerminalView(props: {
  bridge: KairosBridge;
  viewKey: TerminalKey;
  onExit?: (exit: unknown) => void;
  handleRef?: (handle: TerminalViewHandle | null) => void;
  onNotice?: (notice: TerminalNotice | null) => void;
  /**
   * False: open read-only and ask for the writer lease only through the
   * handle (the phone, KAI-094 lane D round 2; strategy 4.3 item 3). Default
   * true: the desktop asks with takeover: false at every open (M15 section 5.3).
   */
  leaseOnOpen?: boolean;
  /** Keystrokes in the terminal itself are ignored (a phone without Operate access, or before Take control). */
  readOnly?: boolean;
  /** Whether this view holds the writer lease now. */
  onLeaseChange?: (held: boolean) => void;
  /**
   * False while the host knows the view is off screen (a hidden tab). The view
   * also watches its own box, so hosts that pass nothing still release WebGL
   * when Dockview takes the panel out of the DOM.
   */
  visible?: boolean;
  /** The renderer now drawing this view (M15 section 5.2). */
  onRenderer?: (state: RendererState) => void;
  /**
   * KAI-122, the phone: the view scrolls in its own box, scales the font so the
   * Mac's columns fit while it lacks the lease, and stays on the newest line
   * unless the person scrolled up.
   */
  follow?: boolean;
  /** KAI-122: the person scrolled the terminal (touch or wheel); the phone expands the view. */
  onUserScroll?: () => void;
  /**
   * KAI-094 lane D round 4, follow mode only: "Wrap for this phone" at this
   * font size (terminal-reflow.ts); null or absent is "Match the Mac". The
   * view switches live and never resizes the PTY while it is set.
   */
  reflow?: { fontSize: number } | null;
  /**
   * KAI-176, follow mode only: an input (the phone's prompt line) laid over the agent's
   * own input row in the wrap layer, so it scrolls with the terminal. Where the layer finds
   * no input row (the grid, or a screen without a prompt), it sits at the bottom instead,
   * below the text.
   */
  inputSlot?: ReactNode;
  /**
   * KAI-158, follow mode only: offer "Show earlier output" above an agent that draws on the alternate
   * screen and takes mouse wheel reports (Copilot, Codex, Kimi). The terminal has no scrollback there,
   * so the agent itself is scrolled, which needs the writer lease: the host sets this only for a
   * device that may type, and only the person's tap asks for it (terminal-alt-history.ts).
   */
  earlierOutput?: boolean;
  /** KAI-176: the agent's input row holds this text typed on the Mac; null when empty or not found. */
  onInputDraft?: (draft: string | null) => void;
  /** KAI-240: laid over the terminal's top edge, below its own notice; it takes no room, so the terminal keeps its size. */
  over?: ReactNode;
  /**
   * KAI-299: while true, the view reads its buffer for the Chat view (terminal-chat.ts) and hands each
   * read to onChat, at most every CHAT_EMIT_MS while output arrives. The terminal itself is unchanged.
   */
  chat?: boolean;
  onChat?: (snapshot: ChatSnapshot) => void;
  /** KAI-158: whether earlier output can be loaded now, for the Chat view's own button (earlierOutput). */
  onEarlier?: (state: EarlierState) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const followRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const reflowRef = useRef<HTMLDivElement>(null);
  const reflowControl = useRef<((reflow: { fontSize: number } | null) => void) | null>(null);
  const earlierControl = useRef<(() => void) | null>(null);
  const chatControl = useRef<((on: boolean) => void) | null>(null);
  const [gridNote, setGridNote] = useState<string | null>(null);
  const [notice, setNotice] = useState<TerminalNotice | null>(null);
  /** The link last clicked in the terminal, until its prompt closes. */
  const [link, setLink] = useState<{ text: string; click: number } | null>(null);
  const [takeoverOffered, setTakeoverOffered] = useState(false);
  const [retryOffered, setRetryOffered] = useState(false);
  const retryRef = useRef<(() => void) | null>(null);
  const portRef = useRef<TerminalPort | null>(null);
  const termRef = useRef<{ options: { disableStdin?: boolean }; focus(): void } | null>(null);
  const noticeRef = useRef<TerminalNotice | null>(null);
  const rendererRef = useRef<{ renderer: TerminalRenderer; hostVisible: (visible: boolean) => void } | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;
  // KAI-174: a file dropped on the terminal is pasted as its shell-escaped path (set by the effect).
  const dropPaste = useRef<{ open: () => boolean; paste: (text: string) => void } | null>(null);
  useFileDropZone(wrapRef, {
    label: "Paste path into the terminal",
    accepts: () => dropPaste.current?.open() === true && props.readOnly !== true,
    onDrop: (files) => dropPaste.current?.paste(terminalDropText(files)),
  });
  const raiseNotice = (n: TerminalNotice | null) => {
    noticeRef.current = n;
    setNotice(n);
    callbacks.current.onNotice?.(n);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    let disposed = false;
    let port: TerminalPort | null = null;
    let backoff = BACKOFF_MIN_MS;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let leaseGen: number | null = null;
    // Whether this view wants the lease: from the start on the desktop, after Take control or Send on the phone.
    let wantLease = props.leaseOnOpen !== false;
    // Text from sendText (and a queued launch prompt) waiting for the lease or for the gap after the last write.
    let pendingText: { text: string; gap: number }[] = [];
    let pacing: ReturnType<typeof setTimeout> | null = null;
    // A send on the phone is a person's explicit act: one refused lease request is retried as a takeover.
    let sendTakeoverTried = false;
    // Follow mode's layout (terminal-reflow.ts followLayout); set once the terminal exists.
    let relayout = () => {};
    // Take control on the phone: raw keys type at xterm's cursor, so wrap mode shows the grid meanwhile.
    let keyboard = false;
    // KAI-158: a request for earlier output waiting for the lease.
    let leaseWaiter: ((granted: boolean) => void) | null = null;
    const answerWaiter = (granted: boolean) => { const answer = leaseWaiter; leaseWaiter = null; answer?.(granted); };
    /** Counts what a person did with the lease, so a request for earlier output knows whether to give it back. */
    let personActs = 0;
    const setLease = (gen: number | null) => {
      const changed = (gen === null) !== (leaseGen === null);
      leaseGen = gen;
      if (gen !== null) answerWaiter(true); else earlier?.stop();
      if (gen === null) keyboard = false;
      if (changed) {
        callbacks.current.onLeaseChange?.(gen !== null);
        relayout();
      }
    };
    let earlier: EarlierOutput | null = null;
    let snapshotTries = 0;
    const attachRetries = new AttachRetries();
    let modelRetry: ReturnType<typeof setTimeout> | null = null;
    let ended = false;
    raiseNotice(null);
    setTakeoverOffered(false);
    setRetryOffered(false);
    setGridNote(null);
    setLink(null);

    const follow = props.follow === true;
    // KAI-128 / KAI-161: Settings › Terminal (terminal-appearance.ts). In follow mode (phone),
    // fontSize stays under follow scaling, while theme, colors, fontFamily, lineHeight, and cursor
    // follow the synced (or separate phone) TerminalAppearance.
    let appearance: TerminalAppearance = readAppearance();
    const fontFamily = appearance.fontFamily;
    const fontSize = follow ? FOLLOW_FONT_MAX : appearance.fontSize;
    let phoneTheme = follow ? resolveTheme(appearance, readAppTokens()) : null;
    const term = new TerminalCtor({
      ...terminalOptions(appearance, readAppTokens(), follow ? { fontSize: false } : {}),
      fontFamily, fontSize, allowProposedApi: true, disableStdin: props.readOnly === true,
      linkHandler: { activate: (_event: MouseEvent, text: string) => setLink((last) => ({ text, click: (last?.click ?? 0) + 1 })) },
    });
    termRef.current = term;
    const binding: ClientBinding = createClientBinding(term as unknown as ClientTerminal);
    term.open(container);

    // WebGL only while on screen: the host's flag and the view's own box (an
    // IntersectionObserver reports a panel Dockview detached as not intersecting).
    let refit = () => {}; // fitWithLease, once it exists.
    const renderer = new TerminalRenderer({
      terminal: term as unknown as { loadAddon(addon: WebglAddonLike): void },
      createAddon: createWebglAddon,
      forceDom: readForceDom(),
      onChange: (state) => { callbacks.current.onRenderer?.(state); refit(); },
      onError: (error) => console.warn("kairos: WebGL renderer unavailable; using the DOM renderer", error),
    });
    let hostVisible = props.visible !== false;
    // A zero-area box still "intersects" when it touches the viewport, so the
    // observer may not fire again when it regrows: the box size is re-read on
    // every resize as well.
    let intersecting = true;
    const syncRenderer = () => renderer.setVisible(!disposed && hostVisible && intersecting && measurable(container));
    rendererRef.current = { renderer, hostVisible: (visible) => { hostVisible = visible; syncRenderer(); } };
    const forceDomWatch = onForceDomChange((forceDom) => renderer.setForceDom(forceDom));
    const intersection = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry === undefined) return;
      intersecting = entry.isIntersecting;
      syncRenderer();
    });
    intersection?.observe(container);
    syncRenderer();

    const box = follow && scrollRef.current !== null ? scrollRef.current : container;
    const fit = () => {
      const cell = drawnCell(term);
      return cell === null ? terminalDimensions(box, appearance) : gridFor(box, cell, follow ? 0 : SCROLLBAR_WIDTH);
    };

    const send = (msg: PortMsg, transfer?: ArrayBuffer[]) => {
      // DOM ports transfer ArrayBuffers (M13 section 9.3: transferred, not copied).
      if (transfer !== undefined) port?.postTransfer(msg, transfer);
      else port?.post(msg);
    };

    const requestLease = (takeover: boolean) => send({ kind: "lease", takeover });
    const sendBytes = (text: string) => {
      const bytes = new TextEncoder().encode(text);
      send({ kind: "input", bytes: bytes.buffer as ArrayBuffer }, [bytes.buffer as ArrayBuffer]);
    };
    // Writes queued text one item at a time, each followed by its gap, while the lease is held.
    const pump = () => {
      if (pacing !== null || leaseGen === null || disposed) return;
      const next = pendingText.shift();
      if (next === undefined) return;
      sendBytes(next.text);
      pacing = setTimeout(() => { pacing = null; pump(); }, next.gap);
    };
    /** Queues text to type, asking for the lease first if the view lacks it. */
    const queueText = (items: { text: string; gap: number }[]) => {
      if (disposed || ended || items.length === 0) return;
      personActs += 1;
      const waiting = pendingText.length > 0 || leaseWaiter !== null;
      pendingText.push(...items);
      if (leaseGen !== null) { pump(); return; }
      if (wantLease && waiting) return; // A lease request is already out.
      wantLease = true;
      sendTakeoverTried = false;
      requestLease(false);
    };

    // Wrap for this phone (round 4): the setting, and the layout it implies now.
    let reflow = follow ? props.reflow ?? null : null;
    const layout = () => followLayout({ wrap: reflow !== null, leaseHeld: leaseGen !== null, keyboard });
    const reflowHost = follow ? reflowRef.current : null;
    const layer = reflowHost === null ? null : new ReflowLayer({
      host: reflowHost as unknown as ReflowHost,
      terminal: term as unknown as TerminalLike,
      fontSize: reflow?.fontSize ?? FOLLOW_FONT_MAX,
      ...(phoneTheme !== null ? { palette: reflowPalette(phoneTheme) } : {}),
      onUserScroll: () => callbacks.current.onUserScroll?.(),
      findInput: slotRef.current !== null,
      onLayout: () => { placeSlot(); placeEarlier(); },
    });

    // KAI-176: the input slot over the agent's input row, or at the bottom below the text.
    let slotDraft: string | null = null;
    function placeSlot() {
      const slot = slotRef.current, followBox = followRef.current, host = reflowRef.current;
      if (disposed || slot === null || followBox === null || host === null) return;
      const input = layer?.input() ?? null;
      slot.classList.toggle("anchored", input !== null);
      const height = slot.offsetHeight;
      if (input !== null) {
        layer?.setInputHeight(height);
        slot.style.top = `${input.el.getBoundingClientRect().top - followBox.getBoundingClientRect().top}px`;
        followBox.style.paddingBottom = "";
        host.style.bottom = "";
      } else {
        slot.style.top = "";
        followBox.style.paddingBottom = `${height}px`;
        host.style.bottom = `${height}px`;
      }
      const draft = input === null || input.draft === "" ? null : input.draft;
      if (draft !== slotDraft) { slotDraft = draft; callbacks.current.onInputDraft?.(draft); }
    }
    const slotObserver = slotRef.current === null || typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => placeSlot());
    if (slotRef.current !== null) slotObserver?.observe(slotRef.current);

    // Follow mode (KAI-122): fit the Mac's columns to the phone's width while
    // read-only, and keep the box on the newest line unless the person scrolled up.
    let pinned = true;
    let cell13: { width: number; height: number } | null = null;
    const fitFont = () => {
      if (!follow || disposed || !measurable(box)) return;
      let size = FOLLOW_FONT_MAX;
      if (layout().fitMac) {
        cell13 ??= measureCell(box, fontFamily, FOLLOW_FONT_MAX);
        const fitted = (FOLLOW_FONT_MAX * (box.clientWidth - 2)) / (term.cols * cell13.width);
        size = Math.max(FOLLOW_FONT_MIN, Math.min(FOLLOW_FONT_MAX, Math.floor(fitted * 2) / 2));
      }
      if (term.options.fontSize !== size) term.options.fontSize = size;
    };
    const stickToBottom = () => {
      if (follow && pinned) box.scrollTop = box.scrollHeight;
    };
    const onBoxScroll = () => {
      pinned = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
    };
    const onUserGesture = () => callbacks.current.onUserScroll?.();
    if (follow) {
      box.addEventListener("scroll", onBoxScroll, { passive: true });
      box.addEventListener("touchmove", onUserGesture, { passive: true });
      box.addEventListener("wheel", onUserGesture, { passive: true });
    }
    const onRender = follow ? term.onRender(stickToBottom) : null;
    const onTermResize = follow ? term.onResize(() => { fitFont(); stickToBottom(); layer?.schedule(); }) : null;
    // KAI-158: the text layer keeps what scrolls off an alternate screen, so it reads every whole frame:
    // at the end of a synchronized one (?2026l), else once a write is parsed.
    // The Chat view keeps its own history, so while it shows, its count is the one a request follows.
    const captureFrame = () => {
      const shown = layer?.capture() ?? 0;
      earlier?.frame(chatOn ? chatSource.capture() : shown);
    };
    const onParsed = layer === null ? null : term.onWriteParsed(() => {
      if (earlier?.running === true && !term.modes.synchronizedOutputMode) captureFrame();
      layer.schedule();
    });
    /** Whether the agent asked for mouse reports in the SGR form (?1006h), the only one typed here. */
    let sgrMouse = false;
    const privateMode = (on: boolean) => (params: (number | number[])[]) => {
      if (params.includes(1006)) sgrMouse = on;
      if (!on && params.includes(2026)) captureFrame();
      return false; // xterm's own handling goes on.
    };
    const frameHooks = layer === null ? [] : [
      term.parser.registerCsiHandler({ prefix: "?", final: "h" }, privateMode(true)),
      term.parser.registerCsiHandler({ prefix: "?", final: "l" }, privateMode(false)),
    ];
    // KAI-157: Codex and Kimi switch to the alternate screen, which the wrap layer reflows too.
    const onBuffer = follow ? term.buffer.onBufferChange(() => { layer?.bufferChanged(); relayout(); }) : null;

    // KAI-299: the Chat view's reads. Off, it costs one flag check per parsed write.
    let chatOn = props.chat === true;
    let chatTimer: ReturnType<typeof setTimeout> | null = null;
    let chatLast = 0;
    const chatSource = new ChatSource(term as unknown as TerminalLike);
    const emitChat = () => {
      chatTimer = null;
      if (!chatOn || disposed || earlier?.running === true) return; // Scrolled for earlier output: read once it is back.
      chatLast = Date.now();
      callbacks.current.onChat?.(chatSource.snapshot());
    };
    const scheduleChat = () => {
      if (!chatOn || disposed || chatTimer !== null) return;
      chatTimer = setTimeout(emitChat, Math.max(0, CHAT_EMIT_MS - (Date.now() - chatLast)));
    };
    const chatHooks = [
      term.onWriteParsed(scheduleChat),
      term.onResize(scheduleChat),
      term.buffer.onBufferChange(() => { chatSource.bufferChanged(); scheduleChat(); }),
      // A whole frame of the alternate screen ends (?2026l): keep the rows it scrolled off.
      term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
        if (chatOn && layer === null && params.includes(2026)) chatSource.capture(); // With a layer, captureFrame does it.
        return false;
      }),
    ];
    chatControl.current = (on) => {
      chatOn = on;
      if (on) { chatSource.capture(); scheduleChat(); }
      placeEarlier();
    };

    // KAI-158: "Show earlier output", the first thing above the text.
    const seen = () => (chatOn || layer === null ? chatSource.history : layer.history);
    let earlierState: EarlierState = null;
    earlier = layer === null ? null : new EarlierOutput({
      history: {
        get length() { return seen().length; },
        get height() { return seen().height; },
        get complete() { return seen().complete; },
        set complete(complete) { seen().complete = complete; },
      },
      wheel: (up, ticks) => {
        if (leaseGen === null || disposed) return;
        sendBytes(wheelReport(up, Math.ceil(term.cols / 2), Math.ceil(term.rows / 3)).repeat(ticks));
      },
    });
    const earlierButton = layer === null || earlier === null ? null : document.createElement("button");
    function placeEarlier() {
      if (disposed || earlierButton === null || layer === null) return;
      const offered = callbacks.current.earlierOutput === true && !ended && !seen().complete
        && term.buffer.active.type === "alternate" && sgrMouse && term.modes.mouseTrackingMode !== "none";
      const busy = earlier?.running === true || leaseWaiter !== null;
      earlierButton.disabled = busy;
      earlierButton.textContent = busy ? "Loading earlier output…" : "Show earlier output";
      layer.setTop(offered ? earlierButton : null);
      const state = !offered ? null : busy ? "loading" : "offered";
      if (state !== earlierState) { earlierState = state; callbacks.current.onEarlier?.(state); }
    }
    earlierControl.current = placeEarlier;
    const showEarlier = async () => {
      if (disposed || ended || layer === null || earlier === null || earlier.running || leaseWaiter !== null) return;
      const acts = personActs, had = leaseGen !== null;
      if (!had) {
        const granted = new Promise<boolean>((resolve) => { leaseWaiter = resolve; });
        placeEarlier();
        if (!(wantLease && pendingText.length > 0)) { wantLease = true; sendTakeoverTried = false; requestLease(false); }
        if (!await granted || disposed) { placeEarlier(); return; }
      }
      layer.hold(true);
      const loading = earlier.fetch();
      placeEarlier();
      await loading;
      if (disposed) return;
      emitChat();
      placeEarlier();
      layer.hold(false);
      // Taken only to scroll: given back, unless the person typed or took control meanwhile.
      if (!had && personActs === acts) giveBackLease();
    };
    if (earlierButton !== null) {
      earlierButton.type = "button";
      earlierButton.className = "rl-earlier";
      earlierButton.addEventListener("click", () => { void showEarlier(); });
    }
    // Shown synchronously, so Take control can focus the grid in the same tap.
    let note: string | null = null;
    relayout = () => {
      if (!follow || disposed) return;
      const now = layout();
      box.classList.toggle("reflowed", now.view === "wrap");
      layer?.setActive(now.view === "wrap");
      placeSlot();
      if (now.note !== note) { note = now.note; setGridNote(now.note); }
      if (!now.resizePty && resizeTimer !== null) { clearTimeout(resizeTimer); resizeTimer = null; }
      fitFont();
      stickToBottom();
    };
    relayout();

    const requestSnapshot = () => {
      if (snapshotTries >= SNAPSHOT_TRIES) {
        raiseNotice({ kind: "gap", reason: "Terminal history incomplete (snapshot failed verification)" });
        return;
      }
      snapshotTries += 1;
      send({ kind: "snapshot", max_bytes: SNAPSHOT_MAX_BYTES });
    };

    const stream = new TerminalStream({
      key: props.viewKey,
      terminal: term as unknown as ClientTerminal,
      binding,
      acknowledge: (seq) => send({ kind: "ack", through_seq: seq }),
      snapshot: requestSnapshot,
      reattach: () => send({ kind: "attach", after_seq: null }),
      gap: (reason) => raiseNotice({ kind: "gap", reason }),
      ready: (faithful) => {
        snapshotTries = 0;
        if (faithful && noticeRef.current?.kind === "gap") raiseNotice(null);
        fitFont();
        fitWithLease();
        stickToBottom();
        layer?.schedule();
      },
    });

    const fitWithLease = () => {
      if (disposed || leaseGen === null || !stream.ready || !measurable(box)) return;
      // The two renderers draw different widths. Off screen or while WebGL loads the DOM one is only
      // passing through, and fitting to it would redraw the agent twice on every tab switch.
      if (renderer.state.reason === "hidden" || renderer.state.reason === "loading") return;
      // Wrap for this phone never resizes the PTY: the Mac's columns stay authoritative (round 4).
      if (follow && !layout().resizePty) return;
      const dims = fit();
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = null;
      if (dims.cols === term.cols && dims.rows === term.rows) return;
      resizeTimer = setTimeout(() => {
        if (disposed || leaseGen === null || !stream.ready || (follow && !layout().resizePty)) return;
        send({ kind: "resize", cols: dims.cols, rows: dims.rows });
      }, RESIZE_DEBOUNCE_MS);
    };

    // The drawn cell changed: WebGL came or went, a new font, or the window moved to another display.
    refit = fitWithLease;
    const onCell = renderService(term)?.onDimensionsChange?.(fitWithLease);

    const onMessage = (msg: PortMsg) => {
      if (disposed) return;
      switch (msg["kind"]) {
        case "attached":
          attachRetries.attached();
          stream.attached(msg["mode"], msg["snapshot"], msg["first_seq"], msg["dims"]);
          break;
        case "snapshot_meta":
          stream.snapshotMeta(msg["meta"]);
          break;
        case "snapshot_chunk":
          stream.chunk(msg["index"] as number, new Uint8Array(msg["bytes"] as ArrayBuffer));
          break;
        case "output":
          stream.event({ kind: "output", seq: msg["seq"] as number, bytes: new Uint8Array(msg["bytes"] as ArrayBuffer), replay: false });
          break;
        case "resized":
          stream.event({ kind: "resize", seq: msg["seq"] as number, cols: msg["cols"] as number, rows: msg["rows"] as number });
          break;
        case "resync":
          stream.resync();
          break;
        case "exit":
          ended = true;
          stream.end(msg["seq"] as number, () => {
            if (disposed) return;
            raiseNotice({ kind: "ended", message: "Session ended; the last screen is frozen." });
            callbacks.current.onExit?.(msg["exit"]);
          });
          break;
        case "lease": {
          setLease(msg["lease_gen"] as number);
          setTakeoverOffered(false);
          if (noticeRef.current?.kind === "lease" || noticeRef.current?.kind === "input-dropped") raiseNotice(null);
          sendTakeoverTried = false;
          pump();
          fitFont();
          fitWithLease();
          break;
        }
        case "lease_error":
          setLease(null);
          if (msg["code"] === "E_ACCESS_LEVEL") {
            // kairosd refused this device input at all; offering a takeover would only fail again.
            wantLease = false; pendingText = [];
            answerWaiter(false);
            raiseNotice({ kind: "error", message: "This device cannot type into terminals: it needs Operate access." });
            break;
          }
          // Another live client holds it (M15 section 5.3). Only a person's act
          // takes over: a click, or a message they sent from the phone (KAI-122).
          if ((pendingText.length > 0 || leaseWaiter !== null) && !sendTakeoverTried) {
            sendTakeoverTried = true;
            requestLease(true);
            break;
          }
          answerWaiter(false);
          setTakeoverOffered(true);
          raiseNotice({ kind: "lease", state: "held" });
          break;
        case "input_ack": {
          const error = msg["error"] as string | undefined;
          if (error === "E_LEASE_FENCED") {
            setLease(null);
            setTakeoverOffered(true);
            raiseNotice({ kind: "lease", state: "taken" });
          }
          break;
        }
        case "error": {
          const code = msg["code"] as string;
          let decision: AttachDecision;
          if (code === "E_LEASE_FENCED") {
            setLease(null);
            setTakeoverOffered(true);
            raiseNotice({ kind: "lease", state: "taken" });
          } else if (code === "E_SNAPSHOT_UNFAITHFUL" && msg["request"] !== "session.attach") {
            // A terminal.snapshot on an attached connection failed verification:
            // M3 section 9 stage 2, a new snapshot (requestSnapshot bounds the tries).
            stream.begin();
            requestSnapshot();
          } else if (code === "E_MODEL_UNAVAILABLE" && msg["request"] === "terminal.snapshot") {
            // A live session whose model cannot snapshot: the gap banner, not
            // the ended row (M15 section 5.5's row covers ended runtimes).
            raiseNotice({ kind: "gap", reason: "Terminal history unavailable for this session in Phase 1" });
            stream.withoutHistory();
          } else if (msg["request"] === "session.attach" && (decision = attachRetries.refused(code, msg["details"] as Record<string, unknown> | undefined, msg["retryable"] as boolean | undefined)).action !== "other") {
            // M15 sections 5.5 and 9: the retried request is the one that failed,
            // so a refused attach is retried as session.attach on the reconnect
            // backoff (section 8), bounded; then the ended state or, for
            // E_SNAPSHOT_UNFAITHFUL, the banner with its reason and a blank terminal.
            if (decision.action === "retry") {
              modelRetry = setTimeout(() => {
                modelRetry = null;
                if (disposed || ended || port === null) return;
                stream.begin();
                send({ kind: "attach", after_seq: null });
              }, decision.delayMs);
            } else if (decision.action === "banner") {
              stream.begin();
              raiseNotice({ kind: "gap", reason: `Terminal snapshot unfaithful (${decision.reason}); terminal left blank` });
            } else {
              ended = true;
              raiseNotice({ kind: "ended", message: "Terminal ended; output not retained in Phase 1" });
            }
          } else if (code === "E_SESSION_UNKNOWN" || code === "E_STALE_EPOCH" || code === "E_MODEL_UNAVAILABLE") {
            ended = true;
            raiseNotice({ kind: "ended", message: "Terminal ended; output not retained in Phase 1" });
          } else {
            raiseNotice({ kind: "error", message: `${code} on ${String(msg["request"] ?? "?")}` });
          }
          break;
        }
        case "closed": {
          if (disposed) return;
          answerWaiter(false);
          if (modelRetry !== null) clearTimeout(modelRetry); // The next connection attaches by itself.
          modelRetry = null;
          stream.begin();
          const previous = port;
          port = null;
          portRef.current = null;
          previous?.close();
          setLease(null);
          if (reconnectTimer !== null) clearTimeout(reconnectTimer);
          if (msg["input_dropped"] === true) {
            raiseNotice({ kind: "error", message: "Some input may not have reached the agent" });
          }
          if (msg["reason"] === "limit") {
            setRetryOffered(true);
            raiseNotice({ kind: "error", message: "kairosd is at its connection limit; close another client and retry." });
            return;
          }
          // daemon_lost / daemon_epoch: main opens a fresh connection next;
          // reattach from appliedSeq when a snapshot is installed (M15 section 5.4).
          const retry = () => {
            if (disposed || ended) return;
            void connect(stream.resumeSeq).catch((error: unknown) => {
              if ((error as Error).message.includes("E_LIMIT_CONNECTIONS")) {
                setRetryOffered(true);
                raiseNotice({ kind: "error", message: (error as Error).message });
                return;
              }
              backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
              reconnectTimer = setTimeout(retry, backoff);
            });
          };
          reconnectTimer = setTimeout(retry, backoff);
          break;
        }
      }
    };

    const connect = async (afterSeq: number | null) => {
      setLease(null);
      snapshotTries = 0;
      stream.begin();
      const p = await props.bridge.ksp.openTerminal(props.viewKey);
      if (disposed) {
        p.close();
        return;
      }
      port = p;
      portRef.current = p;
      setRetryOffered(false);
      p.onMessage((msg) => { if (port === p) onMessage(msg as PortMsg); });
      p.onClose(() => { if (port === p) onMessage({ kind: "closed", reason: "daemon_lost" }); });
      p.post({ kind: "attach", after_seq: afterSeq });
      backoff = BACKOFF_MIN_MS;
      // The view asks for the lease with takeover: false when it opens (M15
      // section 5.3), and after every reattach that replaced its connection
      // (section 5.4): the old lease ended with the old connection. A phone
      // view asks only once a person took control or sent a message.
      if (wantLease) requestLease(false);
    };

    const onData = term.onData((data) => {
      if (disposed || ended) return;
      if (leaseGen === null) {
        // Dropped locally with a visible notice, never queued (M15 section 5.3).
        raiseNotice({ kind: "input-dropped" });
        return;
      }
      sendBytes(data);
    });

    const resizeObserver = new ResizeObserver(() => {
      syncRenderer();
      fitFont();
      fitWithLease();
      stickToBottom();
      layer?.schedule();
    });
    resizeObserver.observe(container);
    if (box !== container) resizeObserver.observe(box);

    // KAI-128: Settings › Terminal restyles this view at once, and the "Match
    // Kairos" theme follows the app between light and dark. A new font or line
    // height changes the grid that fits, so the PTY is resized to match.
    const wrap = wrapRef.current;
    const paintWrap = () => {
      if (follow || wrap === null) return;
      wrap.style.background = (term.options.theme?.background as string | undefined) ?? "";
    };
    let themeKey = JSON.stringify(term.options.theme);
    const applyAppearance = () => {
      if (disposed || follow) return;
      const options = terminalOptions(appearance, readAppTokens()) as Record<string, unknown>;
      const live = term.options as unknown as Record<string, unknown>;
      for (const [name, value] of Object.entries(options)) {
        // A theme that did not change is left alone: setting one redraws every glyph (KAI-223).
        if (name === "theme") {
          const key = JSON.stringify(value);
          if (key !== themeKey) { themeKey = key; live[name] = value; }
        } else if (live[name] !== value) live[name] = value;
      }
      paintWrap();
      fitWithLease();
    };
    paintWrap();
    let glassAlpha = follow ? undefined : readAppTokens().glass;
    const applyFollowAppearance = () => {
      if (disposed) return;
      const nextTheme = resolveTheme(appearance, readAppTokens());
      const options = terminalOptions(appearance, readAppTokens(), { fontSize: false });
      const live = term.options as unknown as Record<string, unknown>;
      for (const [name, value] of Object.entries(options)) {
        if (name === "theme") {
          const key = JSON.stringify(value);
          if (key !== themeKey) { themeKey = key; live[name] = value; }
        } else if (live[name] !== value) live[name] = value;
      }
      phoneTheme = nextTheme;
      layer?.setPalette(reflowPalette(nextTheme));
      paintWrap();
      fitWithLease();
    };
    const appearanceWatch = onAppearanceChange((next) => {
      appearance = next;
      if (follow) applyFollowAppearance();
      else applyAppearance();
    });
    const themeWatch = follow
      // KAI-176 / KAI-161: the phone's grid and text layer switch colors with Settings › Appearance (or iOS).
      ? watchAppTheme(() => {
        if (appearance.theme === "kairos") applyFollowAppearance();
      })
      // KAI-223: Liquid Glass's opacity applies to every terminal theme, so a change to it restyles them all.
      : watchAppTheme(() => {
        const glass = readAppTokens().glass;
        if (appearance.theme === "kairos" || glass !== glassAlpha) { glassAlpha = glass; applyAppearance(); }
      });

    // KAI-128: a plain click on the cursor's line moves the cursor there with
    // arrow keys (terminal-click-cursor.ts). Not while the app reads the mouse
    // itself, not after a drag (that is a selection), and not without the lease.
    let pressed: { x: number; y: number } | null = null;
    const onMouseDown = (event: MouseEvent) => {
      const plain = event.button === 0 && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
      pressed = plain ? { x: event.clientX, y: event.clientY } : null;
    };
    const onMouseUp = (event: MouseEvent) => {
      const start = pressed;
      pressed = null;
      if (start === null || event.button !== 0 || event.detail > 1) return;
      if (Math.abs(event.clientX - start.x) > 3 || Math.abs(event.clientY - start.y) > 3) return;
      if (disposed || ended || follow || !appearance.clickMovesCursor || callbacks.current.readOnly === true || leaseGen === null) return;
      if (term.modes.mouseTrackingMode !== "none" || term.hasSelection()) return;
      const screen = term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
      if (screen === undefined) return;
      const cell = cellAt({ x: event.clientX, y: event.clientY }, screen, term.cols, term.rows);
      if (cell === null) return;
      const buffer = term.buffer.active;
      const keys = clickCursorKeys({ buffer, cols: term.cols, col: cell.col, row: buffer.viewportY + cell.row, applicationCursor: term.modes.applicationCursorKeysMode });
      if (keys !== null) sendBytes(keys);
    };
    container.addEventListener("mousedown", onMouseDown, true);
    container.addEventListener("mouseup", onMouseUp, true);

    // KAI-128: Cmd+C copies the selection and Cmd+A selects the whole buffer,
    // as in Terminal.app; without a selection Cmd+C falls through to the app.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !event.metaKey || event.ctrlKey || event.altKey) return true;
      const key = event.key.toLowerCase();
      if (key === "c" && !event.shiftKey && term.hasSelection()) {
        const text = term.getSelection();
        void globalThis.navigator?.clipboard?.writeText(text).catch(() => undefined);
        return false;
      }
      if (key === "a" && !event.shiftKey) {
        event.preventDefault();
        term.selectAll();
        return false;
      }
      return true;
    });

    // Live-run probe (test/live/vite.probe.config.mjs builds only): drivers read
    // the xterm buffer and type fixture keystrokes through it. It is compiled
    // out of every other build, so no URL or runtime flag can expose it.
    let probeCleanup: (() => void) | null = null;
    if (import.meta.env.VITE_KAIROS_PROBE === "1") {
      // KAI-107: the Supervise multiplexer mounts up to six views at once, so each
      // also registers under its session; drivers pick one by session ID.
      const probeRoot = globalThis as typeof globalThis & { __kairosTerminalProbe?: unknown; __kairosTerminalProbes?: Map<string, unknown> };
      const probe = {
        /** The live xterm Terminal, for probe-grid.ts captures (M15-C1). */
        terminal: term,
        read: () => ({ key: props.viewKey, ready: stream.ready, faithful: stream.faithful, appliedSeq: stream.appliedSeq,
          leaseHeld: leaseGen !== null, cols: term.cols, rows: term.rows, renderer: renderer.state,
          /** The grid this view's box fits now: equal to cols/rows unless the view lacks the lease or is hidden. */
          fits: measurable(container) ? fit() : null,
          focused: term.element?.contains(document.activeElement) ?? false,
          grid: Array.from({ length: term.rows }, (_, row) => term.buffer.active.getLine(term.buffer.active.viewportY + row)?.translateToString(true) ?? ""),
        }),
        input: (text: string) => term.input(text, true),
        focus: () => term.focus(),
        /** This view's own input element, for keyboard-path typing into one of several views. */
        textarea: () => term.textarea ?? null,
        denied: async () => {
          try { await props.bridge.ksp.call("agent.report", {}); return null; }
          catch (error) { const failure = error as { code?: string; retryable?: boolean }; return { code: failure.code, retryable: failure.retryable }; }
        },
      };
      probeRoot.__kairosTerminalProbe = probe;
      const bySession = probeRoot.__kairosTerminalProbes ??= new Map<string, unknown>();
      const session = props.viewKey.session_id;
      bySession.set(session, probe);
      probeCleanup = () => {
        if (probeRoot.__kairosTerminalProbe === probe) delete probeRoot.__kairosTerminalProbe;
        if (bySession.get(session) === probe) bySession.delete(session);
      };
    }

    // KAI-174: a dropped file's path goes in as a paste, like Cmd+V: xterm brackets it when the
    // program asked for bracketed paste (Claude Code then reads a dropped image as an image).
    // Without the lease the view asks for it and types the same bytes once it is held.
    // An ended or read-only terminal is no drop zone, so a drop over it falls through to the zone around it.
    const dropOpen = () => !disposed && !ended && callbacks.current.readOnly !== true;
    dropPaste.current = {
      open: dropOpen,
      paste: (text) => {
        if (!dropOpen() || text === "") return;
        term.focus();
        if (leaseGen !== null) { term.paste(text); return; }
        queueText([{ text: term.modes.bracketedPasteMode ? `\u001b[200~${text}\u001b[201~` : text, gap: TEXT_GAP_MS }]);
      },
    };

    /** The screen's rows as text. */
    const screenRows = () => {
      const buffer = term.buffer.active;
      return Array.from({ length: term.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "");
    };

    /** There is no lease.release: the view stops typing, and the next writer takes the lease. */
    function giveBackLease() {
      wantLease = false; pendingText = [];
      send({ kind: "release" }); // Always: the bridge may still be asking after the view was told it is lost.
      keyboard = false;
      setLease(null);
      relayout();
    }

    callbacks.current.handleRef?.({
      focus: () => term.focus(),
      dimensions: fit,
      takeControl: (takeover = false) => {
        if (disposed || ended) return;
        personActs += 1;
        wantLease = true;
        keyboard = true;
        relayout();
        if (takeover) setTakeoverOffered(false);
        requestLease(takeover);
      },
      release: giveBackLease,
      sendText: (text) => {
        if (text === "") return;
        queueText([{ text, gap: TEXT_GAP_MS }]);
      },
      sendMessage: (text, provider) => {
        const plan = planMessage({ text, provider, screen: screenRows(), bracketedPaste: term.modes.bracketedPasteMode, gap: TEXT_GAP_MS });
        if (plan.refused === null) queueText(plan.writes);
        return plan.refused;
      },
      showEarlier: () => { void showEarlier(); },
    });

    // A launch prompt Kimi cannot take in argv (first-prompt.ts): while one waits for this exact
    // runtime, every parsed write checks the screen for the input box, then types the prompt as a
    // bracketed paste and Enter as its own write. A timer reports it unsent at the deadline.
    const firstKey = { session_id: props.viewKey.session_id, runtime_epoch: props.viewKey.runtime_epoch };
    let firstWatch: { dispose(): void } | null = null;
    let firstTimer: ReturnType<typeof setTimeout> | null = null;
    const stopFirstPrompt = () => {
      firstWatch?.dispose(); firstWatch = null;
      if (firstTimer !== null) { clearTimeout(firstTimer); firstTimer = null; }
    };
    const checkFirst = () => {
      if (disposed) return;
      const check = checkFirstPrompt(firstKey, screenRows());
      if (check.kind === "waiting") {
        if (firstTimer === null) firstTimer = setTimeout(() => { firstTimer = null; checkFirst(); }, Math.max(0, check.deadline - Date.now()) + 50);
        return;
      }
      stopFirstPrompt();
      if (check.kind === "send") {
        queueText([{ text: check.paste, gap: FIRST_PROMPT_ENTER_GAP_MS }, { text: "\r", gap: TEXT_GAP_MS }]);
      } else if (check.kind === "expired") {
        raiseNotice({ kind: "error", message: "The agent's input box did not appear in time, so the launch prompt was not sent. Paste it into the agent yourself." });
      }
    };
    if (hasFirstPrompt(firstKey)) {
      firstWatch = term.onWriteParsed(checkFirst);
      checkFirst();
    }
    const openingFailed = (error: unknown) => {
      if (disposed) return;
      setRetryOffered(true);
      raiseNotice({ kind: "error", message: (error as Error).message });
    };
    retryRef.current = () => {
      if (disposed) return;
      setRetryOffered(false); raiseNotice(null);
      void connect(stream.resumeSeq).catch(openingFailed);
    };
    void connect(null).catch(openingFailed);
    reflowControl.current = (next) => {
      reflow = follow ? next : null;
      if (next !== null) layer?.setFontSize(next.fontSize);
      relayout();
    };

    return () => {
      reflowControl.current = null;
      chatControl.current = null;
      for (const hook of chatHooks) hook.dispose();
      if (chatTimer !== null) clearTimeout(chatTimer);
      earlierControl.current = null;
      dropPaste.current = null;
      stopFirstPrompt();
      layer?.dispose();
      for (const hook of frameHooks) hook.dispose();
      slotObserver?.disconnect();
      onParsed?.dispose();
      onBuffer?.dispose();
      onCell?.dispose();
      disposed = true;
      answerWaiter(false);
      earlier?.stop();
      if (modelRetry !== null) clearTimeout(modelRetry);
      retryRef.current = null;
      probeCleanup?.();
      callbacks.current.handleRef?.(null);
      resizeObserver.disconnect();
      intersection?.disconnect();
      appearanceWatch?.dispose();
      themeWatch?.dispose();
      container.removeEventListener("mousedown", onMouseDown, true);
      container.removeEventListener("mouseup", onMouseUp, true);
      forceDomWatch.dispose();
      rendererRef.current = null;
      renderer.dispose();
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      if (pacing !== null) clearTimeout(pacing);
      onRender?.dispose();
      onTermResize?.dispose();
      if (follow) {
        box.removeEventListener("scroll", onBoxScroll);
        box.removeEventListener("touchmove", onUserGesture);
        box.removeEventListener("wheel", onUserGesture);
      }
      onData.dispose();
      // Closing the port ends the view: main closes the terminal connection,
      // which releases the lease (M4 section 6.4; M15-C6).
      port?.close();
      portRef.current = null;
      termRef.current = null;
      void stream.dispose().finally(() => term.dispose());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.bridge, props.viewKey.session_id, props.viewKey.runtime_epoch]);

  useEffect(() => {
    if (termRef.current !== null) termRef.current.options.disableStdin = props.readOnly === true;
  }, [props.readOnly]);

  useEffect(() => {
    rendererRef.current?.hostVisible(props.visible !== false);
  }, [props.visible]);

  useEffect(() => { earlierControl.current?.(); }, [props.earlierOutput]);

  useEffect(() => { chatControl.current?.(props.chat === true); }, [props.chat]);

  const reflowSize = props.reflow?.fontSize ?? null;
  useEffect(() => {
    reflowControl.current?.(reflowSize === null ? null : { fontSize: reflowSize });
  }, [reflowSize]);

  return (
    <div ref={wrapRef} className="terminal-wrap" data-themed={props.follow === true ? undefined : ""}>
      {notice !== null ? (
        <div className={`notice${notice.kind === "error" || notice.kind === "ended" ? " bad" : ""}`}>
          {notice.kind === "gap" ? notice.reason : null}
          {notice.kind === "lease" ? (notice.state === "held" ? "Input held by another client" : "Input taken by another client") : null}
          {notice.kind === "input-dropped" ? "Keystrokes dropped: this view does not hold input." : null}
          {notice.kind === "ended" ? notice.message : null}
          {notice.kind === "error" ? notice.message : null}
          {retryOffered ? <button onClick={() => retryRef.current?.()}>Retry</button> : null}
          {takeoverOffered ? (
            <button
              onClick={() => {
                setTakeoverOffered(false);
                portRef.current?.post({ kind: "lease", takeover: true });
              }}
            >
              Take over
            </button>
          ) : null}
        </div>
      ) : null}
      {link !== null ? (
        <div className="terminal-over">
          <TerminalLinkPrompt key={link.click} text={link.text} shell={props.bridge.shell} onClose={() => { setLink(null); termRef.current?.focus(); }} />
        </div>
      ) : null}
      {props.over != null ? <div className="terminal-over">{props.over}</div> : null}
      {props.follow === true ? (
        <div ref={followRef} className="terminal-follow">
          <div ref={scrollRef} className="terminal-scroll">
            <div ref={containerRef} className="terminal-container" />
          </div>
          {/* ReflowLayer owns this element's children; React never renders into it. */}
          <div ref={reflowRef} className="terminal-reflow" role="log" aria-label="Terminal text" />
          {props.inputSlot !== undefined ? <div ref={slotRef} className="terminal-input-slot">{props.inputSlot}</div> : null}
        </div>
      ) : <div ref={containerRef} className="terminal-container" />}
      {gridNote !== null ? <p className="terminal-grid-note">{gridNote}</p> : null}
    </div>
  );
}

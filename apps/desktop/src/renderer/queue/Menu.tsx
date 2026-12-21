// A small popover menu for the rail (the `...` menu, priority and status
// badges, project switcher, sort). It opens only from a user click, closes on
// an outside click or Escape, and is fixed-positioned so the rail's scroll
// container never clips it. KAI-296: ContextMenu is the same panel opened by a
// right-click at the pointer; both close on any press outside them, Escape, a
// right-click elsewhere, or the window losing focus (a click into a native view).
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";

export type MenuItem =
  | { kind?: "item"; label: string; onSelect: () => void; checked?: boolean; disabled?: boolean; danger?: boolean; hint?: string }
  | { kind: "section"; label: string }
  /** KAI-110 lane 4: plain text above the actions (a document's description). */
  | { kind: "note"; label: string }
  | { kind: "separator" };

const MENU_WIDTH = 220;

/** The next enabled item from `from` in direction `delta`, wrapping; -1 when none is enabled. */
export function nextEnabled(enabled: readonly boolean[], from: number, delta: 1 | -1): number {
  const n = enabled.length;
  for (let step = 1; step <= n; step += 1) {
    const i = (((from + delta * step) % n) + n) % n;
    if (enabled[i]) return i;
  }
  return -1;
}

/** Where the menu opens: below the trigger, flipped above or clamped when the window is too short. */
export function menuPosition(trigger: { left: number; right: number; top: number; bottom: number }, panelHeight: number, viewport: { width: number; height: number }, align: "start" | "end", width = MENU_WIDTH): { left: number; top: number } {
  const wanted = align === "end" ? trigger.right - width : trigger.left;
  const left = Math.max(8, Math.min(wanted, viewport.width - width - 8));
  let top = trigger.bottom + 4;
  if (top + panelHeight > viewport.height - 8) {
    const above = trigger.top - 4 - panelHeight;
    top = above >= 8 ? above : Math.max(8, viewport.height - 8 - panelHeight);
  }
  return { left, top };
}

/**
 * KAI-296: closes a popover on a press outside `inside` (and outside `also`, its trigger), Escape, a
 * right-click elsewhere, or the window losing focus. Capture-phase listeners, so a terminal or any
 * other surface that stops the event's propagation still dismisses it.
 */
export function useDismiss(open: boolean, inside: RefObject<HTMLElement | null>, close: (reason: "outside" | "escape") => void, also?: RefObject<HTMLElement | null>): void {
  const latest = useRef(close);
  useLayoutEffect(() => { latest.current = close; });
  useEffect(() => {
    if (!open) return;
    const within = (target: EventTarget | null): boolean => target instanceof Node && (inside.current?.contains(target) === true || also?.current?.contains(target) === true);
    const press = (event: Event) => { if (!within(event.target)) latest.current("outside"); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") latest.current("escape"); };
    const blur = () => latest.current("outside");
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("contextmenu", press, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("contextmenu", press, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", blur);
    };
  }, [open, inside, also]);
}

/** The arrow, Home, End, and Tab keys inside an open menu panel. */
function menuKeys(panel: HTMLDivElement | null, event: ReactKeyboardEvent<HTMLDivElement>, close: () => void): void {
  const items = [...(panel?.querySelectorAll<HTMLButtonElement>(".fq-menu-item") ?? [])];
  if (items.length === 0) return;
  const enabled = items.map((item) => !item.disabled);
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  let next = -1;
  if (event.key === "ArrowDown") next = nextEnabled(enabled, current, 1);
  else if (event.key === "ArrowUp") next = nextEnabled(enabled, current === -1 ? 0 : current, -1);
  else if (event.key === "Home") next = nextEnabled(enabled, -1, 1);
  else if (event.key === "End") next = nextEnabled(enabled, items.length, -1);
  else if (event.key === "Tab") { close(); return; }
  else return;
  event.preventDefault();
  if (next >= 0) items[next]!.focus();
}

/** The panel's rows: items, sections, notes, and separators. Choosing an item closes the menu first. */
function MenuRows({ items, close }: { items: MenuItem[]; close: () => void }): ReactNode {
  return items.map((item, i) =>
    item.kind === "separator" ? <div key={i} className="fq-menu-separator" role="separator" />
    : item.kind === "section" ? <div key={i} className="fq-menu-section">{item.label}</div>
    : item.kind === "note" ? <div key={i} className="fq-menu-note">{item.label}</div>
    : (
      <button key={i} type="button" role="menuitemcheckbox" aria-checked={item.checked === true} className={`fq-menu-item${item.danger ? " danger" : ""}`} disabled={item.disabled}
        onClick={() => { close(); item.onSelect(); }}>
        <span className="fq-menu-check">{item.checked ? "✓" : ""}</span>
        <span className="fq-menu-label">{item.label}</span>
        {item.hint !== undefined ? <span className="fq-menu-hint">{item.hint}</span> : null}
      </button>
    ));
}

/** A pointer position as menuPosition's trigger box: the menu opens with its corner at the point. */
const pointAt = (x: number, y: number) => ({ left: x, right: x, top: y, bottom: y - 4 });

/**
 * KAI-296: a right-click menu at a point (the pointer), with MenuButton's panel, keys, and dismissal.
 * `items` is read on each render, like MenuButton's. onClose runs once for any way it closes, a choice included.
 */
export function ContextMenu(props: { x: number; y: number; items: () => MenuItem[]; onClose: () => void; ariaLabel?: string }) {
  const panel = useRef<HTMLDivElement | null>(null);
  const { x, y } = props;
  const [at, setAt] = useState<{ left: number; top: number }>(() => menuPosition(pointAt(x, y), 0, { width: window.innerWidth, height: window.innerHeight }, "start"));
  useDismiss(true, panel, props.onClose);
  // Placed where it opened (the point, not the items, decides it), then focus on its first item.
  useLayoutEffect(() => {
    if (panel.current === null) return;
    const height = panel.current.getBoundingClientRect().height;
    setAt(menuPosition(pointAt(x, y), height, { width: window.innerWidth, height: window.innerHeight }, "start"));
    panel.current.querySelector<HTMLButtonElement>(".fq-menu-item:not(:disabled)")?.focus();
  }, [x, y]);
  return (
    <div ref={panel} className="fq-menu" role="menu" aria-label={props.ariaLabel} style={{ left: at.left, top: at.top, width: MENU_WIDTH }}
      onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onKeyDown={(event) => menuKeys(panel.current, event, props.onClose)}>
      <MenuRows items={props.items()} close={props.onClose} />
    </div>
  );
}

/**
 * KAI-110 lane 4: with onPrimary, a click runs it and the menu opens only on
 * right-click (Focus Queue's step marker: click advances, the context menu
 * offers "Mark incomplete"). KAI-335: with contextMenu, a right-click opens
 * the same menu as the click.
 */
export function MenuButton(props: { label: ReactNode; ariaLabel: string; className?: string; title?: string; disabled?: boolean; align?: "start" | "end"; items: () => MenuItem[]; onPrimary?: () => void; contextMenu?: boolean; role?: "tab"; selected?: boolean }) {
  const [at, setAt] = useState<null | { left: number; top: number; trigger: DOMRect; measured: boolean }>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  useDismiss(at !== null, panel, (reason) => { setAt(null); if (reason === "escape") button.current?.focus(); }, button);
  const toggle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (at !== null) { setAt(null); return; }
    if (props.onPrimary !== undefined && event.type === "click") { props.onPrimary(); return; }
    if (event.type === "contextmenu") event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    setAt({ ...menuPosition(rect, 0, { width: window.innerWidth, height: window.innerHeight }, props.align ?? "start"), trigger: rect, measured: false });
  };
  // The focused item goes away with the menu, so the button gets the focus back first: a field or
  // dialog that the choice opens can then still take it.
  const closeForChoice = () => {
    button.current?.focus();
    setAt(null);
  };
  // Measure once mounted, then place it so it fits the window, and put focus
  // on the first enabled item (the user opened it; arrows move from there).
  useLayoutEffect(() => {
    if (at === null || at.measured || panel.current === null) return;
    const height = panel.current.getBoundingClientRect().height;
    setAt({ ...menuPosition(at.trigger, height, { width: window.innerWidth, height: window.innerHeight }, props.align ?? "start"), trigger: at.trigger, measured: true });
    panel.current.querySelector<HTMLButtonElement>(".fq-menu-item:not(:disabled)")?.focus();
  }, [at, props.align]);
  return (
    <>
      <button ref={button} type="button" className={`fq-menu-button${props.className ? ` ${props.className}` : ""}`} aria-label={props.ariaLabel} aria-haspopup="menu" aria-expanded={at !== null} title={props.title} disabled={props.disabled} onClick={toggle}
        {...(props.role !== undefined ? { role: props.role, "aria-selected": props.selected === true } : {})}
        {...(props.onPrimary !== undefined || props.contextMenu === true ? { onContextMenu: toggle } : {})}>
        {props.label}
      </button>
      {at !== null ? (
        <div ref={panel} className="fq-menu" role="menu" style={{ left: at.left, top: at.top, width: MENU_WIDTH }} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => menuKeys(panel.current, event, () => setAt(null))}>
          <MenuRows items={props.items()} close={closeForChoice} />
        </div>
      ) : null}
    </>
  );
}

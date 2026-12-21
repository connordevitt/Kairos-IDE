// KAI-152 (the maintainer, 2026-12-16); KAI-301 (2026-12-17): Settings › Harness Configs › Provider order (`models.provider_order`).
// The backup provider chain, best first: when the active provider cannot answer (for example because
// its usage limit is reached), kairosd switches to the next ticked provider (services/kairosd/src/core-agents/fallback.ts
// and services/kairosd/src/qchat/service.ts). Unticked providers are never asked as a fallback; they stay
// listed after the ticked ones.
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { QCHAT_PROVIDER_LABELS, QCHAT_PROVIDERS, type QChatProvider } from "@kairos/domain/qchat";
import type { CoreSettings } from "../api/core-agents.js";
import type { SettingsContext } from "./model.js";
import { SettingsSection } from "./primitives.js";

export const PROVIDER_ORDER_DETAIL = "When a provider cannot answer, for example because its plan is used up, Kairos asks the next one ticked here. Task matching starts at the top core provider. QChat, the Orchestrator watcher, and the other core agents start with the provider chosen in their own section, then follow this list.";

const DEFAULT_ORDER: readonly QChatProvider[] = ["claude", "codex", "copilot"];
/** The model note shown beside each provider in Settings › Provider order. */
const SMALL_MODEL: Readonly<Record<QChatProvider, string>> = {
  claude: "Haiku",
  codex: "GPT-6 Luna",
  copilot: "Claude Haiku 5.5",
  antigravity: "Gemini 4 Neon · QChat",
  kimi: "K3.1 Pro · QChat",
};

export function providerOrder(settings: Partial<CoreSettings> | null | undefined): QChatProvider[] {
  const value = settings?.["models.provider_order"];
  return Array.isArray(value) && value.length > 0 ? value : [...DEFAULT_ORDER];
}

/** The order with `provider` moved to place `to` (clamped to the list). */
export function placedProvider(order: readonly QChatProvider[], provider: QChatProvider, to: number): QChatProvider[] {
  if (!order.includes(provider)) return [...order];
  const next = order.filter((p) => p !== provider);
  next.splice(Math.max(0, Math.min(order.length - 1, to)), 0, provider);
  return next;
}

/** The place a row dragged `dy` px from place `from` lands on, in a list of `count` rows `pitch` px apart. */
export function dropPlace(from: number, dy: number, pitch: number, count: number): number {
  return pitch > 0 ? Math.max(0, Math.min(count - 1, from + Math.round(dy / pitch))) : from;
}

const DRAG_THRESHOLD_PX = 4;
type Drag = { provider: QChatProvider; pointerId: number; startY: number; pitch: number; dy: number; active: boolean };

/**
 * The ticked rows reorder by dragging, or with the arrow keys on a row's grip. Pointer events, as
 * Supervise's tiles use: Tauri's file-drop handler takes HTML5 drags over the webview. Rows only
 * shift by CSS while dragging; the order is saved on the drop. Escape, or losing the pointer, cancels.
 */
export function ProviderOrderSection(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const order = providerOrder(ctx.settings);
  const save = (next: QChatProvider[]) => ctx.change({ "models.provider_order": next });
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragged = useRef(false);
  const list = useRef<HTMLOListElement>(null);
  const active = drag?.active === true;
  const from = drag === null ? -1 : order.indexOf(drag.provider);
  const to = drag === null || !active ? from : dropPlace(from, drag.dy, drag.pitch, order.length);

  useEffect(() => {
    if (!active) return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); setDrag(null); } };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [active]);

  const down = (event: PointerEvent<HTMLOListElement>) => {
    dragged.current = false;
    if (event.button !== 0 || ctx.disabled || order.length < 2) return;
    const target = event.target as Element;
    const provider = order.find((p) => p === target.closest("li")?.getAttribute("data-provider"));
    if (provider === undefined || target.closest("input") !== null) return;
    const rows = event.currentTarget.children;
    const pitch = rows[1]!.getBoundingClientRect().top - rows[0]!.getBoundingClientRect().top;
    setDrag({ provider, pointerId: event.pointerId, startY: event.clientY, pitch, dy: 0, active: false });
  };
  const move = (event: PointerEvent<HTMLOListElement>) => {
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const dy = event.clientY - drag.startY;
    if (!drag.active) {
      if (Math.abs(dy) < DRAG_THRESHOLD_PX) return;
      dragged.current = true;
      try { list.current?.setPointerCapture(event.pointerId); } catch { /* capture is a convenience */ }
    }
    setDrag({ ...drag, dy, active: true });
  };
  const up = (event: PointerEvent<HTMLOListElement>) => {
    if (drag === null || drag.pointerId !== event.pointerId) return;
    setDrag(null);
    // From the event itself: the last move may not have rendered yet.
    const place = drag.active ? dropPlace(from, event.clientY - drag.startY, drag.pitch, order.length) : from;
    if (place !== from) save(placedProvider(order, drag.provider, place));
  };
  const cancel = () => setDrag(null);
  const shift = (at: number): string | undefined => {
    if (drag === null || !active || at < 0) return undefined;
    // The dragged row stays inside the ticked part of the list, where it can land.
    if (at === from) return `translateY(${String(Math.max(-from * drag.pitch, Math.min((order.length - 1 - from) * drag.pitch, drag.dy)))}px)`;
    if (at > from && at <= to) return `translateY(${String(-drag.pitch)}px)`;
    if (at < from && at >= to) return `translateY(${String(drag.pitch)}px)`;
    return undefined;
  };
  const placed = drag !== null && active ? placedProvider(order, drag.provider, to) : order;

  return (
    <SettingsSection title="Provider order" detail={PROVIDER_ORDER_DETAIL}>
      <ol ref={list} className={`settings-provider-order${active ? " dragging" : ""}`} aria-label="Provider order"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onLostPointerCapture={cancel}
        // The click that ends a drag must not also tick or untick the row's box.
        onClickCapture={(event) => { if (dragged.current && event.detail > 0) { dragged.current = false; event.preventDefault(); event.stopPropagation(); } }}>
        {[...order, ...QCHAT_PROVIDERS.filter((p) => !order.includes(p))].map((provider) => {
          const at = order.indexOf(provider);
          const on = at >= 0;
          const label = QCHAT_PROVIDER_LABELS[provider];
          return (
            <li key={provider} data-provider={provider} className={!on ? "off" : active && at === from ? "held" : ""} style={{ transform: shift(at) }}>
              {on ? (
                <button type="button" className="settings-order-grip" disabled={ctx.disabled || order.length < 2}
                  aria-label={`Move ${label}, place ${String(at + 1)} of ${String(order.length)}`} title="Drag to reorder, or press the up and down arrow keys"
                  onKeyDown={(event) => {
                    const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                    if (by === 0) return;
                    event.preventDefault();
                    if (at + by >= 0 && at + by < order.length) save(placedProvider(order, provider, at + by));
                  }}>⠿</button>
              ) : <span className="settings-order-grip" aria-hidden="true" />}
              <label>
                <input type="checkbox" aria-label={`Use ${label}`} checked={on} disabled={ctx.disabled || (on && order.length === 1)}
                  onChange={(e) => save(e.target.checked ? [...order, provider] : order.filter((p) => p !== provider))} />
                <span>{on ? `${String(placed.indexOf(provider) + 1)}. ` : ""}{label}</span>
                <small>{SMALL_MODEL[provider]}</small>
              </label>
            </li>
          );
        })}
      </ol>
    </SettingsSection>
  );
}

// The status marker (AP-D5-6; M15 section 6.2). It records exactly what the
// surface rendered: one status.feedback call carrying the shown StatusView,
// a verdict, an optional corrected state, and an optional note of at most 280
// characters. The record never holds terminal output, prompt text, or
// transcript text. A failed send shows "Mark not saved"; the user may retry.
import { useEffect, useRef, useState } from "react";
import type { StatusView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "./bridge.js";
import { useDismiss } from "./queue/Menu.js";

export type MarkerSurface = "header" | "sidebar";

/**
 * The popover's labels and the states they record (M15 section 6.2). KAI-105: "Waiting for my input"
 * splits into Idle and Asked me a question. Both record `waiting_input`; the chosen wait reason rides
 * in the note as a `[wait_reason=...]` tag, since `status.feedback` has no reason field.
 */
export const MARKER_OPTIONS = [
  { id: "running", label: "Working", correct: "running" },
  { id: "idle", label: "Idle, ready for my next prompt", correct: "waiting_input", reason: "turn_end" },
  { id: "question", label: "Asked me a question", correct: "waiting_input", reason: "question" },
  { id: "waiting_approval", label: "Waiting for approval", correct: "waiting_approval" },
  { id: "blocked", label: "Blocked", correct: "blocked" },
  { id: "completed", label: "Finished", correct: "completed" },
  { id: "failed", label: "Failed", correct: "failed" },
  { id: "sleeping", label: "Not running", correct: "sleeping" },
  { id: "not_sure", label: "Not sure", correct: "not_sure" },
] as const satisfies readonly { id: string; label: string; correct: string; reason?: "turn_end" | "question" }[];

export type MarkerOption = (typeof MARKER_OPTIONS)[number];

export const MARKER_NOTE_MAX = 280;

/** Whether an option is the status the surface rendered: same state, and for waiting_input the same reason. */
export function isShownOption(option: MarkerOption, shown: StatusView): boolean {
  if (option.correct !== shown.state) return false;
  return !("reason" in option) || option.reason === shown.wait_reason;
}

/** The note sent for an option: a reason option's tag first, then the user's own note, within 280 characters. */
export function markerNote(option: MarkerOption, note: string): string | null {
  const text = note.trim() === "" ? "" : note;
  const tag = "reason" in option ? `[wait_reason=${option.reason}]` : "";
  const joined = tag === "" ? text : text === "" ? tag : `${tag} ${text}`;
  return joined === "" ? null : Array.from(joined).slice(0, MARKER_NOTE_MAX).join("");
}

export type Feedback = {
  agent_id: string;
  verdict: "wrong" | "right";
  correct: string | null;
  note: string | null;
  surface: MarkerSurface;
  shown: StatusView;
};

export async function sendFeedback(bridge: KairosBridge, feedback: Feedback): Promise<void> {
  await bridge.ksp.call("status.feedback", {
    agent_id: feedback.agent_id, verdict: feedback.verdict, correct: feedback.correct,
    note: feedback.note === null ? null : feedback.note.slice(0, MARKER_NOTE_MAX),
    surface: feedback.surface, shown: structuredClone(feedback.shown),
  });
}

export function StatusMarkerPopover(props: {
  bridge: KairosBridge;
  agentId: string;
  surface: MarkerSurface;
  /** The StatusView the surface rendered; sent verbatim as `shown`. */
  shown: StatusView;
  onClose: (saved: boolean) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const locked = useRef(false);

  useEffect(() => {
    ref.current?.focus();
  }, []);
  // KAI-296: a click outside closes it unsaved, like the menus (its own keys handle Escape).
  useDismiss(true, ref, (reason) => { if (reason === "outside") props.onClose(false); });

  const save = async () => {
    const option = MARKER_OPTIONS.find((o) => o.id === selected);
    if (option === undefined || locked.current) return;
    locked.current = true;
    setSaving(true);
    try {
      await sendFeedback(props.bridge, {
        agent_id: props.agentId,
        verdict: "wrong",
        correct: option.correct,
        note: markerNote(option, note),
        surface: props.surface,
        shown: props.shown,
      });
      props.onClose(true);
    } catch {
      locked.current = false;
      setSaving(false);
      setError(true); // "Mark not saved"; the user may retry (M15 section 6.2).
    }
  };

  return (
    <div
      className="popover"
      role="dialog"
      aria-label="Status marker"
      tabIndex={-1}
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose(false);
        else if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "TEXTAREA") void save();
      }}
    >
      <ul>
        {MARKER_OPTIONS.map((option) => {
          const shown = isShownOption(option, props.shown);
          return (
            <li key={option.id}>
              <button className={shown ? "shown" : ""} aria-pressed={selected === option.id} onClick={() => setSelected(option.id)}>
              {selected === option.id ? "● " : ""}
              {option.label}
              {shown ? " (shown)" : ""}
              </button>
            </li>
          );
        })}
      </ul>
      <textarea
        rows={2}
        maxLength={MARKER_NOTE_MAX}
        placeholder="Note (optional)"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void save();
          }
          e.stopPropagation();
        }}
      />
      <div className="row">
        <button onClick={() => void save()} disabled={selected === null || saving}>
          Save
        </button>
        <button onClick={() => props.onClose(false)}>Cancel</button>
        {error ? <span className="mark-error">Mark not saved</span> : null}
      </div>
    </div>
  );
}

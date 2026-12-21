// KAI-241 (the maintainer, 2026-12-16): the title in Review and Prototype opens this search: the project's
// main branch on top, always, then its tasks. Picking one points the mode at it. It opens only from
// a click and closes on a pick, Escape, or a click outside.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ListState } from "../load.js";
import type { WorkMode } from "../workbench/intents.js";
import { TaskBadge, type BadgeTask } from "./TaskBadge.js";
import { firstActive, scopeOptions, type ScopeOption } from "./scope-model.js";

type Pickable = Pick<ListState, "projects" | "selectedProjectId" | "tasks" | "closedTasks">;

/** The popover's rows, separate from its state so tests render them statically. */
export function ScopeList(props: { id: string; options: readonly ScopeOption[]; active: number; current: string | null; searching: boolean; onPick: (option: ScopeOption) => void; onActive: (index: number) => void }) {
  return (
    <div className="scope-list" role="listbox" id={props.id} aria-label="Projects and tasks">
      {props.options.map((option, i) => (
        <div key={`${option.kind}:${option.id}`} id={`${props.id}-${i}`} role="option" aria-selected={i === props.active}
          className={`scope-option scope-${option.kind}${i === props.active ? " active" : ""}`}
          // The input keeps focus, so typing and arrows keep working after a press.
          onMouseDown={(event) => event.preventDefault()} onMouseMove={() => { if (i !== props.active) props.onActive(i); }} onClick={() => props.onPick(option)}>
          {option.kind === "project"
            ? <><span className="scope-key">Project</span><span className="scope-title">{option.name}</span><span className="scope-hint">main branch, worktree, docs, vault</span></>
            : <><span className="scope-key">{option.handle}</span><span className="scope-title">{option.title}</span>{option.closed ? <span className="scope-hint">completed</span> : null}</>}
          {option.id === props.current ? <span className="scope-hint">shown</span> : null}
        </div>
      ))}
      {!props.options.some((o) => o.kind === "task") ? <div className="scope-empty">{props.searching ? "No task matches." : "No open tasks."}</div> : null}
    </div>
  );
}

export function ScopePicker(props: {
  task: BadgeTask | null;
  mode: WorkMode;
  list: Pickable;
  /** The task or project shown now. */
  current: string | null;
  onPickTask: (taskId: string) => void;
  onPickProject: (projectId: string) => void;
  onOpenQueue: () => void;
  /** Runs when the search opens: loads completed tasks, so they can be found. */
  onOpen?: () => void;
}) {
  const [at, setAt] = useState<null | { left: number; top: number }>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<number | null>(null);
  const wrap = useRef<HTMLSpanElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const listId = useId();
  const open = at !== null;
  const options = open ? scopeOptions(props.list, query) : [];
  const active = Math.min(picked ?? firstActive(options, query), Math.max(0, options.length - 1));

  const close = () => setAt(null);
  const toggle = () => {
    if (open) { close(); return; }
    const rect = wrap.current?.getBoundingClientRect();
    setQuery("");
    setPicked(null);
    setAt({ left: rect?.left ?? 8, top: (rect?.bottom ?? 40) + 4 });
    props.onOpen?.();
  };
  const pick = (option: ScopeOption) => {
    close();
    if (option.kind === "project") props.onPickProject(option.id);
    else props.onPickTask(option.id);
  };
  useLayoutEffect(() => { if (open) input.current?.focus(); }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (!wrap.current?.contains(event.target as Node | null)) setAt(null); };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  useEffect(() => {
    if (open) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, listId]);

  const keys = (event: KeyboardEvent) => {
    if (event.key === "Escape") { event.stopPropagation(); close(); wrap.current?.querySelector("button")?.focus(); return; }
    if (event.nativeEvent.isComposing || options.length === 0) return;
    if (event.key === "ArrowDown") setPicked((active + 1) % options.length);
    else if (event.key === "ArrowUp") setPicked((active - 1 + options.length) % options.length);
    else if (event.key === "Enter") pick(options[active]!);
    else return;
    event.preventDefault();
  };

  return (
    <span className="scope-picker" ref={wrap}>
      <TaskBadge task={props.task} mode={props.mode} open={open} onOpen={toggle} />
      {at !== null ? (
        <div className="scope-popover" role="dialog" aria-label="Switch task or project" style={at} onKeyDown={keys}>
          <input ref={input} className="scope-search" type="text" role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={options.length > 0 ? `${listId}-${active}` : undefined}
            aria-label="Search tasks" placeholder="Search tasks" autoComplete="off" spellCheck={false} value={query} onChange={(event) => { setQuery(event.target.value); setPicked(null); }} />
          <ScopeList id={listId} options={options} active={active} current={props.current} searching={query.trim() !== ""} onPick={pick} onActive={setPicked} />
          <button type="button" className="scope-queue" onClick={() => { close(); props.onOpenQueue(); }}>Show the task queue</button>
        </div>
      ) : null}
    </span>
  );
}

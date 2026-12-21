// KAI-304: the preview surface's calls, one at a time. The Rust side drops a move, a resize or a
// hide that names a page its show has not registered yet (src-tauri/src/preview_canvas.rs), and show
// carries the whole page, so a small call sent after it can arrive first. The native page then kept
// the bounds it was shown with, and covered the canvas's mode and edit buttons, whenever the layout
// changed while a page opened (entering Prototype closes the queue rail). Here a call waits for the
// one before it, and only the newest of the moves still waiting is sent.
import type { PreviewHost } from "../bridge.js";

type Move = { args: Parameters<PreviewHost["place"]>; done: Promise<void> };

export function orderedPreview(host: PreviewHost): PreviewHost {
  let tail: Promise<unknown> = Promise.resolve();
  /** The last call waiting in line, while it is a move: a newer move for the same page replaces it. */
  let waiting: Move | null = null;
  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.catch(() => { /* Its caller reports it; the next call still runs. */ });
    return result;
  };
  return {
    show: (...args) => { waiting = null; return enqueue(() => host.show(...args)); },
    hide: (...args) => { waiting = null; return enqueue(() => host.hide(...args)); },
    place: (...args) => {
      if (waiting !== null && waiting.args[2] === args[2]) { waiting.args = args; return waiting.done; }
      const move: Move = { args, done: Promise.resolve() };
      move.done = enqueue(() => {
        if (waiting === move) waiting = null;
        return host.place(...move.args);
      });
      waiting = move;
      return move.done;
    },
    // Editor messages answer the page on screen; they never move it.
    send: (...args) => host.send(...args),
  };
}

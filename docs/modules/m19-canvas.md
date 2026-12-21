# M19: Rapid UI prototype editor (canvas)

**Status:** Draft, KAI-116, pending review. Amended 2026-12-03 by KAI-119: server drafts, the loopback browser editor, and in-page editing on the phone (decisions D1 and D2 below). Written 2026-12-02 by the KAI-116 agent (a KAI-114 MVP lane) from master plan M19, contract row F4, pipeline P10 and outline 3.9. Every number is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) M19, P10 and §1 row F4 win over this file until amended. [M13](m13-desktop-shell.md) section 9.4 owns the preview surface's trust rules, which this file builds on and does not loosen. [M4](m4-ksp.md) fixes message classes and receipts.

**Built by.** `packages/ksp/schema/ksp/v1/canvas.schema.json` (bodies), `services/kairosd/src/canvas/` (service), `apps/cli/src/canvas.ts` (`kairos canvas`), `apps/desktop/src-tauri/src/preview.rs` and `preview_canvas.rs` (preview content and editor channel), `apps/desktop/src/renderer/canvas/` (workbench panel), `apps/desktop/src/renderer/mobile/PrototypeScreen.tsx` (phone screen); KAI-119 adds `packages/domain/src/canvas-editor.js` (the in-page editor, shared by every surface), `services/kairosd/src/canvas/{browser,frame}.ts` and `browser-shell/` (loopback browser editor and sandboxed frame page).

**Ported from** Focus Queue's UICanvas (`Sources/FocusQueueCore/UICanvas.swift`, `UICanvasCommand.swift`, `Sources/ECCFocusQueue/UICanvasEditorScript.swift`), itself the counterpart of ECC's `ecc-ui-canvas`. Session shape, feedback items, export files and the in-page editor keep FQ's names, so an agent's canvas loop ports by swapping the command name.

## 1. Purpose

The shortest loop between an agent's UI idea and the user's reaction (F4). An agent writes one self-contained HTML mockup and opens it. The user sees it in a workbench canvas panel, edits it by hand in the page, chats about it, applies edits, and clicks Save and Finish. The agent's `await` receives those actions as structured JSON, so its loop is unchanged from Focus Queue's.

PRD requirement 13 boundary `[MP]`: browser-rendered mockups only. Native application prototypes run through their own toolchains; the canvas never claims to render a native app.

## 2. Owned state

| State | Location | Authority |
|---|---|---|
| Canvas sessions | `<support>/tasks/<KEY>/canvas/<key>.json` `[MP]`, one per artifact | Disk |
| Edit exports | `<artifact dir>/<base>.edited.html` and `<base>.edits.json`, next to the artifact (FQ names) | Disk |
| Drafts (KAI-119) | `<support>/tasks/<KEY>/canvas/<key>.draft.json`: unsent edits, viewport, message, `revision`, `surface` | Disk |
| Link tokens (KAI-119) | `<support>/tasks/<KEY>/canvas/<key>.tokens.json`: SHA-256 hashes only, frame tokens 12 h, browser tokens 7 days | Disk |
| Browser server port | `<support>/canvas/browser.json` | Disk |
| Upload staging | kairosd memory: one finish snapshot per session, at most 6 MiB | Memory; lost on restart |
| Presence | kairosd memory: which `canvas.await` requests are parked, the agent's typing state, the viewer's last watch | Memory |
| Receipts | M5 `command_receipts`, through the generic `files.record_result` handler | Database |

**Key.** The first 12 hex characters of SHA-256 over the artifact's canonical path (symlinks resolved), as FQ. One artifact has one session per task.

**Locking `[MP]` "flock-locked" (KAI-116 decision D1, 2026-12-02: the master plan now says single writer with a per-key lock).** Node has no `flock`. `kairosd` is the only process that writes canvas files: the CLI and the desktop send KSP requests, and M1 section 3's exclusive SQLite lock guarantees one `kairosd`. Inside it, a per-key async mutex serializes each read-modify-write, and writes are temp-file-then-rename. This is the AP-17 ruling M6 adopted for the same reason; the master plan's word "flock-locked" is satisfied by this single-writer lock. An external editor honors no lock; a session file that no longer parses is reported (`E_IO`, `details.reason: "corrupt"`), never silently replaced.

### 2.1 Session file

```ts
type CanvasSession = {
  key: string;              // ^[a-f0-9]{12}$
  file: string;             // canonical absolute artifact path
  task_id: string;          // UUIDv7
  task_key: string;         // KEY, uppercased
  title: string;            // ≤ 120 chars; "" means the file name
  viewport: string;         // "mobile" | "desktop" | "custom" | "<W>x<H>"
  status: "open" | "feedback" | "ended";
  ended_by: "user" | "agent" | null;
  created_at: string; updated_at: string;   // ISO 8601 UTC with ms
  revision: number;         // +1 on every write; the desktop's watch cursor
  chat: ChatEntry[];        // last 200 kept
  pending: FeedbackItem[];  // queued for the agent, oldest first, ≤ 200
  feedback_counter: number; // item ids are "fb-<n>"
  delivered_through: number;// highest acked item number
  agent_name: string | null;
  activity: { state: "thinking" | "typing"; at: string } | null;
  library: { status: "committed" | "pending" | "failed"; artifact_id: string | null; reason: string | null; at: string } | null;
};
type ChatEntry = { role: "user" | "agent"; kind: "chat" | "edits" | "finish"; text: string; at: string };
type FeedbackItem = {
  id: string; kind: "chat" | "edits" | "finish"; text: string; at: string;
  anchor?: { selector: string; tag: string; snippet: string; size?: { width: number; height: number } };
  pendingEdits?: string[];          // ≤ 60 one-line summaries
  editCount?: number; edits?: object[];   // ≤ 500 normalized editor records
  viewport?: { preset: string; width: number; height: number };
  exportPath?: string; editsPath?: string;  // finish and edits: the export files
  library?: CanvasSession["library"];       // finish only
};
```

Item and edit normalization are FQ's: `chat` with empty text is dropped; edits keep only the kinds `text`, `resize`, `move`, `nudge`, `remove`, `style`, `input`, `transform`, `group` with a non-empty `selector`, and lose keys starting with `_`; text is trimmed to 4,000 characters.

## 3. Pipeline P10

```mermaid
sequenceDiagram
  participant A as Agent (kairos canvas)
  participant C as kairosd canvas service
  participant W as Workbench canvas panel
  participant R as Tauri core (preview.rs)
  participant P as preview://localhost child webview
  A->>C: canvas.open (path, viewport, title)
  W->>C: canvas.watch (long poll) / canvas.read (HTML pages)
  W->>R: preview_canvas_show (html, bounds, viewport, channel)
  R->>P: serve page + editor script, strict CSP
  P->>R: POST /__kairos/editor (uc:* messages)
  R-->>W: Channel message (uc:edits, uc:export, ...)
  A->>C: canvas.await (long poll, ≤ 20 s per request)
  W->>C: canvas.upload chunks, then canvas.feedback finish
  C->>C: write .edited.html + .edits.json, queue item, library.commit
  C-->>A: await returns items; CLI sends canvas.ack
```

## 4. KSP rows (group Canvas)

All rows: roles `desktop`, `cli`, `hook` (hook with the `report` token, whose task is the binding's task), `phase` `3.9`. Remote access (KAI-119 D2): `observe` for `list`, `get`, `read`, `watch`, `draft.get`, `frame`; `respond` for `feedback`, `upload`, `end`, `draft.put`; null for the agent's side (`open`, `await`, `ack`, `reply`, `typing`) and `browser`. `remote/scope.ts` resolves a canvas's task (UUID, or key via `task_key`) to its project; a scoped device must name the task, and `canvas.list` is filtered by project.

| Type | Class | Body | Answer |
|---|---|---|---|
| `canvas.open` | Mutation | `task` (UUID or key; hook: defaults to its own), `path` (absolute), `viewport?`, `title?`, `reopen?`, `agent_name?` | `{ status: "open" \| "user-ended", session }` |
| `canvas.list` | Query | `task?`, `pending_only?` | `{ sessions: SessionSummary[] }` |
| `canvas.get` | Query | `task`, `key` | `{ session }` (chat trimmed to the last 50) |
| `canvas.read` | Query | `task`, `key`, `offset?` | `{ data_base64, offset, length, size, sha256, mtime_ms }`; pages of at most 147,456 bytes |
| `canvas.watch` | Query | `task`, `key`, `revision`, `artifact_sha256?`, `wait_ms?` (0 to 20,000) | Returns at once when the revision or the artifact's content differs, else when `wait_ms` passes: `{ changed, session, artifact: { sha256, size, mtime_ms } }`. Marks the viewer present |
| `canvas.await` | Query | `task`, `key`, `wait_ms?` (0 to 20,000), `agent_name?` | `{ status: "feedback" \| "waiting" \| "ended", items, session_ended, ended_by }`. Parks as the listener while waiting. Does not consume |
| `canvas.ack` | Mutation | `task`, `key`, `through` (item number) | Removes delivered items up to `through`, marks the agent thinking |
| `canvas.reply` | Mutation | `task`, `key`, `text` (1 to 4,000) | Appends an agent chat entry, clears activity |
| `canvas.typing` | Telemetry | `task`, `key`, `state` (`thinking` \| `typing` \| `idle`) | `{ presence }`; idempotent by (key, state) |
| `canvas.feedback` | Mutation | `task`, `key`, `items` (chat/edits/finish), `upload?` `{ upload_id, sha256, bytes }`, `end?` | Queues items; with an upload, writes the exports first and stamps their paths on the item; a finish ends the session (`ended_by: "user"`) and commits the library artifact |
| `canvas.upload` | Telemetry | `task`, `key`, `upload_id`, `index`, `count`, `data_base64` (≤ 147,456 bytes decoded) | `{ received }`; idempotent by (upload_id, index). Loss shows up as `E_INVALID_ARGUMENT` with `details.reason: "upload_incomplete"` on the feedback, never silently |
| `canvas.end` | Mutation | `task`, `key`, `by` (`agent` \| `user`) | Ends the session |
| `canvas.draft.get` (KAI-119) | Query | `task`, `key` | `{ draft \| null }` |
| `canvas.draft.put` (KAI-119) | Mutation | `task`, `key`, `edits`, `viewport`, `note`, `artifact_sha256`, `surface` (`desktop` \| `browser` \| `phone`) | `{ draft }`. Last writer wins; `revision` = max(previous + 1, wall-clock ms), never decreasing, even across a clear |
| `canvas.frame` (KAI-119) | Query | `task`, `key` | `{ path: "/canvas/frame/<token>/index.html", expires_at }` |
| `canvas.browser` (KAI-119) | Mutation | `task`, `key`, `open?` | `{ url }`; with `open`, kairosd runs `/usr/bin/open <url>` |

**KAI-119 changes to existing rows.** Sessions and summaries carry `draft_revision` (0 = none); `canvas.watch` takes an optional `draft_revision` and also returns when it differs. A `canvas.feedback` of kind `edits` or `finish` deletes the draft. The draft and frame rows have roles `desktop` and `cli` only; `canvas.browser` has no remote access.

Why long polls are Queries: they read state and change only in-memory presence. Delivery is at least once: `canvas.await` never consumes, and `canvas.ack` (receipted) does. A CLI that dies between the two gets the same items on its next `await`.

**Errors** (existing codes only, distinguished by `details.reason`). `E_NOT_FOUND` (no task, no session), `E_INVALID_ARGUMENT` (bad path, not `.html`/`.htm`, not a regular file, over 6 MiB, bad viewport; `upload_incomplete` for a missing chunk or hash mismatch), `E_REFUSED` (`ended`: feedback to an ended session), `E_IO` (`corrupt`: the session file does not parse; `io`: a read or write failed).

**Presence** (FQ's honest presence): `ended`, else `typing` within 10 s of a `typing` signal, else `thinking` within 300 s, else `listening` while an `await` is parked or within 30 s of its last return, else `queued` with pending items, else `waiting`.

## 5. CLI

```
kairos canvas open <file.html> [--viewport mobile|desktop|custom|WxH] [--title <text>] [--reopen] [--task <KEY>]
kairos canvas await <file.html> [--reply <message>] [--timeout-ms <n>] [--task <KEY>]
kairos canvas typing <file.html> [--state thinking|typing|idle] [--task <KEY>]
kairos canvas end <file.html> [--task <KEY>]
kairos canvas list | pending [--task <KEY>]
kairos canvas browser <file.html> [--task <KEY>] [--no-open]   # KAI-119: prints the loopback URL and opens it
```

Output is one JSON object, with FQ's fields (`status`, `key`, `file`, `task`, `viewport`, `items`, `sessionEnded`, `endedBy`, `presence`, `sessions`, `next_step`). In an agent's tool shell (`KAIROS_REPORT_TOKEN`) the task defaults to the agent's own. `await` loops 20 s Queries until feedback, end, or `--timeout-ms` (default: no limit), then acks what it prints.

## 6. Preview surface (desktop)

The `preview` cargo feature is on by default from this item (master plan M13 decision: "Phase 3 (M19) turns it on"). The M13 section 9.4 rules stand unchanged: the child webview is labeled `preview`, its capability grants nothing, its navigation is pinned to `preview://localhost`, and the workbench's navigation never allows the preview origin.

**Commands.** Four workbench-only commands (`src-tauri/src/preview_canvas.rs`): `preview_canvas_show { key, html, bounds, channel }`, `preview_canvas_bounds { bounds, visible, key }`, `preview_canvas_send { key, message }`, and `preview_canvas_hide { key }`. Each runs the section 9.3 caller check first. `build.rs` declares them only with the `preview` feature, and the runtime-added capability `capabilities-preview/workbench-canvas.json` grants them to the `workbench` webview by label, never by window (a window grant would cover the preview child). `bounds` is the panel stage in CSS pixels plus a zoom of 0.05 to 4. The one surface is shared with dropped HTML files (M13 section 9.7, KAI-174), so a panel passes its `key` with `preview_canvas_bounds` and moves or hides only its own page.

**Serving.** `preview_canvas_show` stores the mockup's HTML in the Tauri core and points the child webview at `preview://localhost/canvas/<key>/<nonce>/index.html`. The scheme handler serves:

| Path | Response |
|---|---|
| `/canvas/<key>/<nonce>/index.html` | The stored HTML with `<script src="/__kairos/editor.js">` inserted first in `<head>`, `Content-Security-Policy` below, `Cache-Control: no-store` |
| `/__kairos/editor.js` | The in-page editor |
| `POST /__kairos/editor` | One editor message (JSON, ≤ 8 MiB): relayed to the workbench channel, answered 204 |
| anything else | 404 |

**Content CSP.** `default-src 'none'; script-src 'unsafe-inline' preview://localhost; style-src 'unsafe-inline' preview://localhost; img-src data: blob: preview://localhost; font-src data: preview://localhost; media-src data: blob:; connect-src preview://localhost; form-action 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'`. A self-contained mockup runs; it cannot reach the network, embed frames, or submit forms.

**Editor channel.** The editor (FQ's script, MIT from ECC) posts `uc:*` messages by `fetch` POST to its own origin, because the preview webview has no IPC. The Tauri core accepts only `uc:` types from the webview labeled `preview` and only while a canvas is shown, and passes them to the workbench through the Tauri `Channel` the workbench gave `preview_canvas_show`. The workbench sends editor commands with `preview_canvas_send`: the core accepts only a fixed list of `uc:` types, serializes the message with `serde_json`, and evaluates `window.__eccUiCanvasHandle(<json>)` in the preview. No command, event, or capability is reachable from preview content.

**What the mockup's own scripts can do.** They share the page with the editor (WKWebView content worlds are not exposed by Tauri), so a mockup could forge `uc:` messages. The worst case is wrong edit or export records for its own canvas, which the agent that wrote the mockup receives; the user reviews before Save and Finish. This is accepted for the MVP and recorded here.

**Viewports.** `mobile` 393×852, `desktop` fills the stage (1440×900 is the fallback), `custom` 1280×800, or exact `WxH` with each side 100 to 20,000 (FQ's presets). A viewport larger than the stage is scaled down with the webview's zoom.

**Docking caveat** (M13 section 9.4). The child webview is a native view over the panel, not DOM: it hides when its panel is hidden, and only one canvas shows at a time.

**Order (KAI-304).** The core drops a move or a hide that names a page `preview_canvas_show` has not registered yet, and show carries the whole page, so a small call sent after it can arrive first. The renderer therefore sends show, bounds and hide one at a time (`renderer/bridge/ordered-preview.ts`, applied in `bridge/create.ts`), and only the newest waiting move. Without it, a layout change while a page opened left the native view at its first bounds, over the mode and edit buttons.

**The panel.** The canvas panel (`renderer/canvas/CanvasPanel.tsx`) fills Prototype mode's `preview` slot. Its left rail is the prototype queue: one clickable row per canvas file (task key, title, file name, presence dot), with a notification count of the canvases whose agent is parked awaiting the user (presence `listening`); the same count badges the Prototype work-mode tab even outside the mode. The panel pages the mockup in with `canvas.read`, long-polls `canvas.watch` with `wait_ms` 8,000 (under the bridge's 10 s request timeout), reloads the page when the agent rewrites the file and replays edits not yet sent, and offers Apply edits, Save and Finish, and End, with an optional note riding on those two sends. The chat is not a canvas UI: the right column (`renderer/canvas/AgentColumn.tsx`) is the terminal of the prototype's task's agent, preselected to the agent that created the session (matched by `agent_name`) with a picker on top to switch agents of the task; picking an element in the mockup types its reference into that terminal. A prototype whose task has no agents left offers to start a new agent there. An ended session's mockup disappears: the stage shows the ended note instead and its row leaves the queue. Above the stage, one bar holds the note, Apply edits, Save and Finish and End, and the next holds **Edit | Interact**, which names both canvas modes, beside Undo, Redo, Remove and Reset; the mockup runs from there to the bottom of the pane. On macOS the window's content lies under the title bar, so `preview_canvas.rs` adds the title bar's height when it places the native page; without it the page covered these buttons; in a narrow panel the prototype queue becomes a row above the stage and the agent column moves below it, so these buttons always stay in view. The agent's worktree tree starts hidden each time Prototype opens, because the queue already lists what to prototype; **Show worktree** / **Hide worktree**, before the leftmost tabs, shows it until the mode is left or reset (KAI-304). Prototype keeps only mockups — opening a non-HTML file switches to Review, where files open; opening an HTML file from Review switches to Prototype. The desktop relay allowlist (`policy.rs` `CONTROL_REQUESTS`, mirrored by `bridge/create.ts` `CALLABLE_TYPES`) gains `canvas.list`, `get`, `read`, `watch`, `feedback`, `upload`, and `end`; `open`, `ack`, `reply`, and `typing` are the agent's side and never leave the workbench. KAI-119 adds `canvas.draft.get`, `canvas.draft.put`, `canvas.browser`, and `canvas.frame` to both lists; the compact queue's read-only policy refuses them. Without a preview surface (a plain browser, tests) the stage falls back to an iframe with an empty `sandbox`.

**Surviving a restart (KAI-119, C1).** The panel remembers the chosen canvas (`localStorage` key `kairos.canvas.chosen`) and autosaves the draft with `canvas.draft.put` (debounced about 400 ms, flushed on unload or when the window is hidden) on every editor edit, viewport change, and message change. Nothing is saved before the draft has been read, so an unread draft is never overwritten, and a failed read turns autosave off. On load it restores the viewport and message from `canvas.draft.get` and sends `uc:restore` with the draft's edits once the editor is ready; edits that no longer apply are flagged stale. A newer draft from another surface is adopted unless this panel has unsent, newer changes. **Open in browser** calls `canvas.browser` with `open: true` and shows the URL with Copy.

## 7. Mobile and the browser editor

**Decisions (the maintainer, 2026-12-03, KAI-119).** D1: the browser surface is a local kairosd page, not the gateway PWA, so it keeps working while Kairos.app is closed. D2: the phone gets in-page editing, superseding KAI-116 D2 (empty-sandbox, view-only phone).

**Frame page.** Both surfaces show the mockup from `/canvas/frame/<token>/index.html`. The page is the mockup with the editor first in `<head>`, sent with `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'` and `Cache-Control: no-store`, so it runs on an opaque origin and cannot reach the network even if opened directly. The loopback server and the remote gateway serve the same handler. Tokens are 32 random bytes, bound to one canvas; only their SHA-256 is stored, compared with `timingSafeEqual`.

**Editor transport.** In the frame, `window.__kairosCanvasTransport = "postMessage"` and a one-line adapter `window.__kairosCanvasToParent` (defined before the editor) post `{ source: "kairos-canvas", msg }` to the parent; the editor accepts `{ source: "kairos-canvas-host", msg }` only from `window.parent`. Hosts accept messages only where `event.source` is the frame's window. The desktop preview webview keeps the fetch transport (section 6). The editor itself contains no `postMessage(` call (the adapter does), so the preview webview's Rust test that forbids it stands unchanged.

**Browser editor.** `canvas.browser` starts a server bound to 127.0.0.1 (port recorded in `<support>/canvas/browser.json`) and returns `http://127.0.0.1:<port>/canvas/b/<token>/`. Every request must carry that `Host` (DNS rebinding); the API (`POST /canvas/b/<token>/api/<op>`: get, read, watch, frame, draft.get, draft.put, feedback, upload, end) takes JSON only, from that `Origin`, and refuses a body naming another canvas. The shell page has no inline script or style (strict CSP), sends no `Referer`, and loads the mockup on a separate frame token, so mockup content never sees the browser token. It has the viewport presets, the edit bar, chat, presence, Apply edits, Save and Finish, and End, and autosaves and restores the draft (`surface: "browser"`). The server runs until kairosd stops; after a kairosd restart it starts again on the next `canvas.browser`.

**Phone.** When paired, the phone screen (`renderer/mobile/PrototypeScreen.tsx`) gets a frame path from `canvas.frame` and loads it from the Mac's gateway origin in `<iframe sandbox="allow-scripts">` (`tauri.ios.conf.json` `frame-src` adds `https://*.ts.net:*` only). It has a phone-sized edit bar (edit/interact, undo, redo, remove, reset), Apply edits, and Save and Finish via `uc:export`, and autosaves the draft (`surface: "phone"`). Demo data and an unpaired phone stay view-only in an empty-sandbox iframe. `apps/remote-web/src/access.ts` lists the canvas rows so the phone does not refuse them locally.

**Phone navigation guard and landscape editor (KAI-150, 2026-12-04).** The iOS shell's navigation guard (`src-tauri/src/security.rs` `mobile_may_navigate`) allowed only the app origin and `about:srcdoc`, so it refused the gateway frame's navigation and the phone showed a blank white frame. It now also allows `canvas_frame_url`: exactly `https://<name>.ts.net[:port]/canvas/frame/<43-character token>/index.html`, with no credentials, query, or fragment. The guard sees only the URL, not the frame, so the main frame could load that page too; the page's `sandbox allow-scripts` CSP keeps it on an opaque origin, and no capability grants a remote URL any command. Like the desktop queue, the phone lists only canvases that have not ended, each labeled with its task key. The editor is laid out for a phone held sideways. In landscape, the mockup stage fills the left and a side panel holds the canvas picker, presence, viewport, edit bar, note with Send, Apply edits and Save and Finish, then the selection tools. On a phone (landscape with height of at most 540 px), the shell's top bar and tab bar step aside, and **Tabs** brings them back. Upright, the screen shows the mockup above the tools and asks to turn the phone. Both orientations render one DOM tree, and only CSS moves it. Rotating never remounts the frame, so unsent editor state survives. The frame keeps the phone viewport at 393 CSS px wide and the stage's full height, unscaled. The desktop viewport is 1280 wide, scaled to the stage width (`frameBox`).

**Phone zoom and scrolling (KAI-150, the maintainer, 2026-12-07).** The sizes above describe **Fit**. Pinching changes only the preview's viewing scale, anchored at the two fingers' midpoint; moving two fingers pans the enlarged frame. The side panel also offers zoom out, the actual scale percentage, zoom in, and Fit. Swiping unselected space scrolls nested HTML containers, then the document, then any remaining distance in the outer stage. Tapping still selects a component and dragging a selected component still moves it; a second finger cancels an unfinished component move before starting navigation, and lifting one finger never resumes that move. In Interacting mode, a swipe scrolls and a tap reaches the page's own controls. The phone opts into this behavior with `uc:set-view-navigation`; its sandboxed frame reports `uc:view-gesture` and `uc:view-pan` through the existing source-checked message channel. Viewing scale and scroll never enter the exported HTML, edit history, or server draft, and zooming never reloads the frame. Desktop mouse editing stays unchanged.

## 8. Library

On Save and Finish, after the exports are written, kairosd commits the `.edited.html` export through KAI-115's `library.commit` (`kind: "prototype"`, `relative_path: "prototypes/<base>.html"`, `path`, `label` = title) and records the outcome (`committed` with the artifact ID, or `failed` with the reason) in the session's `library` field and on the finish item. The call goes through the handler registry at the moment of the finish, so a build without `library.commit` records `pending`. A library failure never fails the finish: the agent still receives the item. `canvas-daemon.test.mjs` and `canvas-e2e.test.mjs` read the committed artifact back with `library.get`.

## 9. Success criteria

| ID | Criterion | Test |
|---|---|---|
| M19-C1 | Open, await, finish round trip over KSP and the CLI: an agent stand-in runs `kairos canvas open` and `kairos canvas await`, a desktop stand-in sends Save and Finish, and the await prints the finish item with its export paths | `apps/cli/test/canvas-e2e.test.mjs` |
| M19-C2 | Session files sit at `tasks/<KEY>/canvas/<key>.json`; concurrent writers lose no item | `services/kairosd/test/canvas-daemon.test.mjs` |
| M19-C3 | At-least-once delivery: an await without an ack returns the same items again | same |
| M19-C4 | Upload integrity: a missing chunk or wrong hash refuses the finish | same |
| M19-C5 | No privileged IPC reaches preview content: preview capability empty, caller check refuses the preview label, content served only on the preview origin with the section 6 CSP, editor channel accepts only `uc:` messages from the preview webview, canvas commands granted to the `workbench` webview only | `preview.rs` and `preview_canvas.rs` unit tests (`cargo test`, feature on by default), `apps/desktop/test/canvas.test.mjs` |
| M19-C6 | Viewport parsing: mobile, desktop, custom, `WxH` within 100 to 20,000; a larger viewport scales to fit | `packages/domain/test/canvas.test.mjs`, `apps/desktop/test/canvas.test.mjs` |
| M19-C7 | The desktop canvas panel and the phone screen ship together | `apps/desktop/test/mobile.test.mjs` parity |
| M19-C8 (KAI-119) | Drafts: put, get, clear on Apply/Finish, `draft_revision` in watch; the panel restores a draft after a restart | `services/kairosd/test/canvas-daemon.test.mjs`, `apps/desktop/test/canvas-draft.test.mjs` |
| M19-C9 (KAI-119) | Browser editor: loopback bind, Host and Origin checks, token bound to one canvas, frame CSP exact | `services/kairosd/test/canvas-browser.test.mjs`, `apps/cli/test/canvas-e2e.test.mjs` |
| M19-C10 (KAI-119) | Phone: remote grants with project scope, postMessage filter (frame window, envelope, `uc:` type), frame URL limited to https and the exact frame path on the gateway origin, iOS `frame-src` exactly `about: https://*.ts.net:*` | `services/kairosd/test/canvas-browser.test.mjs`, `packages/ksp/test/remote-contract.test.mjs`, `apps/desktop/test/canvas-draft.test.mjs` |
| M19-C11 (KAI-150) | Phone: the iOS navigation guard admits the gateway canvas frame URL and nothing broader; ended canvases leave the phone's list; the frame fits the stage upright and sideways; sideways on a phone the shell bars hide only on Prototype in full screen | `security.rs` `mobile_navigation_allows_the_gateway_canvas_frame_only` (`cargo test`), `apps/desktop/test/canvas-draft.test.mjs` KAI-150 tests |
| M19-C12 (KAI-150) | Phone: pinch zoom and two-finger pan change the view only; unselected swipes scroll nested content and the document; selected drags still edit and a second finger rolls them back; Fit restores the fitted view | `scripts/qa/canvas-editor.mjs` and `scripts/qa/canvas-mobile-navigation.mjs` real touch regressions |

## 10. Open questions

1. A content world for the editor would stop mockup scripts from forging editor messages; Tauri does not expose WKWebView content worlds today.
2. Resolved by KAI-119 (section 4): the canvas rows have remote access with project scope.
3. The loopback browser server starts only on `canvas.browser`; a browser tab left open across a kairosd restart needs Open in browser once more.
4. A frame token stays valid for up to 12 h after its phone is revoked. It shows only that one mockup, read-only, and only through the Tailscale-filtered gateway; revocation does not yet sweep frame tokens. Each draft autosave writes one command receipt.

### KAI-144: selection, transforms and inspector (2026-12-04)

Click selects; dragging from an existing selection moves the actual components in place. Dragging from unselected space draws a region and selects only fully enclosed components, keeping outermost roots so descendants are not transformed twice. Shift-click toggles membership; Shift-region adds to the selection. A region can be drawn in either direction. Pointer capture carries gestures through release; cancellation restores their starting styles.

A first click selects a logical group; clicking its child again drills into that child. Breadcrumbs and keyboard navigation target exact elements. Repeated keyboard nudges and color updates coalesce within the existing edit windows to preserve draft capacity.

Size fields and handles scale the visual selection bounds; editable CSS width/height rows provide layout resizing without stretching text. The inspector above the desktop agent (and in the browser and phone editors) provides Group/Ungroup, width/height, relative scale and rotation, text/background colors, font size/weight, spacing, corners, opacity, and editable computed styles. Groups are persistent shared `data-kairos-canvas-group` attributes; they select and transform together without reparenting flex/grid items. Cmd/Ctrl+G groups; Shift ungroups. Transform and group edits store target selectors with before/after values, replay through the standard draft log, export as HTML, and undo as one action. Old resize, reorder and nudge drafts still replay. The fixed host command allowlist adds `uc:group`, `uc:ungroup`, `uc:transform`; the preview has no new privilege.

Real-browser regression: `pnpm exec node scripts/qa/canvas-editor.mjs` (uses installed Chrome and a temporary isolated profile). It checks live drag/release, containment, grouping, transforms under scaled/rotated parents, flex/inline components, atomic undo/redo, cancellation, export and replay.

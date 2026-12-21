// M19 canvas content on the preview surface (KAI-116, docs/modules/m19-canvas.md
// section 6). Built only with the `preview` feature, which this item turns on by
// default. Every M13 section 9.4 rule stands: the child webview is labeled
// `preview`, holds no capability, is pinned to preview://localhost by its own
// navigation handler, and never receives the bridge.
//
// What this file adds:
// - `preview_canvas_show` / `_bounds` / `_send` / `_hide`: workbench-only
//   commands (section 9.3 caller check first; a runtime-added capability grants
//   them to the `workbench` webview and nothing else). The workbench hands the
//   mockup's HTML over; the core never reads agent files itself (kairosd does).
// - Serving: /canvas/<key>/<nonce>/index.html (the HTML with the editor script
//   inserted first in <head>) and /__kairos/editor.js, both under the content
//   CSP below, and only while that canvas is on screen.
// - The editor channel: the page has no IPC, so the editor POSTs uc:* messages
//   to /__kairos/editor; the core relays them to the workbench over the Tauri
//   Channel it was given, and only from the `preview` webview for the page on
//   screen. Commands back to the editor are a fixed uc:* list, serialized with
//   serde_json and evaluated as `window.__eccUiCanvasHandle(<json>)`.
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Mutex;

use serde::Deserialize;
use tauri::http::{Method, Response, StatusCode};
use tauri::ipc::Channel;

use crate::preview::{ORIGIN, is_preview, label_for};

/// The in-page editor (ported from Focus Queue's UICanvasEditorScript, MIT from ECC).
pub const EDITOR_JS: &str = include_str!("../../../../packages/domain/src/canvas-editor.js");

/// Path the editor script is served at.
pub const EDITOR_PATH: &str = "/__kairos/editor.js";

/// Path the editor posts its messages to.
pub const CHANNEL_PATH: &str = "/__kairos/editor";

/// The capability that grants the canvas commands to the workbench webview,
/// added at run time in preview builds only.
pub const WORKBENCH_CANVAS_CAPABILITY: &str = include_str!("../capabilities-preview/workbench-canvas.json");

/// FQ's 6 MB mockup ceiling (CANVAS_LIMITS.artifactBytes in @kairos/domain/canvas).
pub const MAX_HTML_BYTES: usize = 6 * 1024 * 1024;

/// One editor message: an export carries the snapshot and the edit log.
pub const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;

/// The mockup's content policy: a self-contained page runs, styles and images
/// inline, and nothing reaches the network, a frame, or a form target. Only the
/// preview origin itself is reachable, for the editor script and its channel.
pub const CONTENT_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' preview://localhost; style-src 'unsafe-inline' preview://localhost; img-src data: blob: preview://localhost; font-src data: preview://localhost; media-src data: blob:; connect-src preview://localhost; form-action 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'";

/// Messages the editor may send the workbench.
pub const FROM_EDITOR: &[&str] = &["uc:ready", "uc:selection", "uc:edits", "uc:status", "uc:toggle-mode", "uc:scroll", "uc:viewport", "uc:export"];

/// Messages the workbench may send the editor.
pub const TO_EDITOR: &[&str] = &[
    "uc:set-mode",
    "uc:restore",
    "uc:select",
    "uc:deselect",
    "uc:style",
    "uc:size",
    "uc:group",
    "uc:ungroup",
    "uc:transform",
    "uc:remove",
    "uc:edit-text",
    "uc:undo",
    "uc:redo",
    "uc:reset",
    "uc:forget",
    "uc:pause-animations",
    "uc:export",
    "uc:scroll-to",
];

/// The canvas on screen: one at a time in each workbench window (the docking caveat, M13 section 9.4).
pub struct Shown {
    pub key: String,
    pub nonce: String,
    pub html: Vec<u8>,
    pub channel: Option<Channel<serde_json::Value>>,
}

impl Shown {
    pub fn page_path(&self) -> String {
        format!("/canvas/{}/{}/index.html", self.key, self.nonce)
    }
}

#[derive(Default)]
pub struct CanvasState {
    /// By the label of the preview webview that shows it (KAI-330: each window has its own).
    pub shown: Mutex<HashMap<String, Shown>>,
    /// Held by show, bounds and hide while they move a preview webview, so a page closing as another
    /// opens (the canvas and a dropped file's tab, KAI-174) never blanks or hides the newer one.
    pub turn: tauri::async_runtime::Mutex<()>,
}

impl CanvasState {
    fn shown(&self) -> std::sync::MutexGuard<'_, HashMap<String, Shown>> {
        self.shown.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Whether the page `key` names is the one on the surface `preview`.
    pub fn shows(&self, preview: &str, key: &str) -> bool {
        self.shown().get(preview).is_some_and(|s| s.key == key)
    }

    /// The workbench window was destroyed, and its preview webview with it.
    pub fn closed(&self, workbench: &str) {
        self.shown().remove(&label_for(workbench));
    }
}

/// A canvas key is FQ's: 12 lowercase hex characters.
pub fn valid_key(key: &str) -> bool {
    key.len() == 12 && key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Inserts the editor script first in <head> (or at the top when the page has
/// none), so it runs before the mockup's own scripts.
pub fn with_editor(html: &[u8]) -> Vec<u8> {
    let tag = format!("<script src=\"{EDITOR_PATH}\"></script>");
    let text = String::from_utf8_lossy(html);
    let lower = text.to_ascii_lowercase();
    let at = lower
        .find("<head")
        .and_then(|start| lower[start..].find('>').map(|end| start + end + 1))
        .or_else(|| lower.find("<html").and_then(|start| lower[start..].find('>').map(|end| start + end + 1)))
        .unwrap_or_else(|| {
            // After a leading doctype, if any.
            if lower.trim_start().starts_with("<!doctype") { lower.find('>').map_or(0, |end| end + 1) } else { 0 }
        });
    let mut out = String::with_capacity(text.len() + tag.len());
    out.push_str(&text[..at]);
    out.push_str(&tag);
    out.push_str(&text[at..]);
    out.into_bytes()
}

#[expect(clippy::expect_used, reason = "every header name and value is a constant of this file")]
fn response(status: StatusCode, content_type: Option<&str>, body: Vec<u8>) -> Response<Cow<'static, [u8]>> {
    let mut builder = Response::builder()
        .status(status)
        .header("Content-Security-Policy", CONTENT_CSP)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff");
    if let Some(content_type) = content_type {
        builder = builder.header("Content-Type", content_type);
    }
    builder.body(Cow::Owned(body)).expect("canvas response is valid")
}

fn not_found() -> Response<Cow<'static, [u8]>> {
    response(StatusCode::NOT_FOUND, None, b"not found".to_vec())
}

/// What the editor channel does with one POST: relay it or drop it.
#[derive(Debug, PartialEq)]
pub enum Relay {
    Forward(serde_json::Value),
    Drop(&'static str),
}

/// Checks one editor POST: it must come from the preview webview, while a
/// canvas is on screen, for that page, with a known uc: type.
pub fn editor_message(webview_label: &str, shown: Option<&Shown>, body: &[u8]) -> Relay {
    if !is_preview(webview_label) {
        return Relay::Drop("not the preview webview");
    }
    let Some(shown) = shown else { return Relay::Drop("no canvas on screen") };
    if body.len() > MAX_MESSAGE_BYTES {
        return Relay::Drop("message too large");
    }
    let Ok(serde_json::Value::Object(mut message)) = serde_json::from_slice::<serde_json::Value>(body) else {
        return Relay::Drop("not a JSON object");
    };
    let Some(kind) = message.get("type").and_then(|v| v.as_str()).map(str::to_string) else {
        return Relay::Drop("no type");
    };
    if !FROM_EDITOR.contains(&kind.as_str()) {
        return Relay::Drop("unknown type");
    }
    if message.get("page").and_then(|v| v.as_str()) != Some(shown.page_path().as_str()) {
        return Relay::Drop("from a page no longer on screen");
    }
    message.insert("key".into(), serde_json::Value::String(shown.key.clone()));
    Relay::Forward(serde_json::Value::Object(message))
}

/// Serves the canvas paths of the preview scheme; None for every other path
/// (preview.rs then answers as before). Nothing is served unless a canvas is on
/// screen, and only to the preview webview.
pub fn serve(webview_label: &str, state: &CanvasState, method: &Method, path: &str, body: &[u8]) -> Option<Response<Cow<'static, [u8]>>> {
    if path != EDITOR_PATH && path != CHANNEL_PATH && !path.starts_with("/canvas/") {
        return None;
    }
    let shown = state.shown();
    let Some(current) = shown.get(webview_label).filter(|_| is_preview(webview_label)) else {
        return Some(not_found());
    };
    if path == CHANNEL_PATH {
        if method != Method::POST {
            return Some(response(StatusCode::METHOD_NOT_ALLOWED, None, Vec::new()));
        }
        if let Relay::Forward(message) = editor_message(webview_label, Some(current), body)
            && let Some(channel) = &current.channel
        {
            let _ = channel.send(message);
        }
        return Some(response(StatusCode::NO_CONTENT, None, Vec::new()));
    }
    if method != Method::GET {
        return Some(response(StatusCode::METHOD_NOT_ALLOWED, None, Vec::new()));
    }
    if path == EDITOR_PATH {
        return Some(response(StatusCode::OK, Some("text/javascript; charset=utf-8"), EDITOR_JS.as_bytes().to_vec()));
    }
    if path == current.page_path() {
        return Some(response(StatusCode::OK, Some("text/html; charset=utf-8"), with_editor(&current.html)));
    }
    Some(not_found())
}

/// The URL of the page on screen.
pub fn page_url(shown: &Shown) -> String {
    format!("{ORIGIN}{}", shown.page_path())
}

/// The script that hands one message to the editor: the message is re-encoded
/// by serde_json, so it is a JSON literal and nothing else.
pub fn handle_script(message: &serde_json::Value) -> Result<String, &'static str> {
    let kind = message.get("type").and_then(|v| v.as_str()).ok_or("message has no type")?;
    if !TO_EDITOR.contains(&kind) {
        return Err("unknown editor message type");
    }
    let json = serde_json::to_string(message).map_err(|_| "message does not encode")?;
    Ok(format!("window.__eccUiCanvasHandle && window.__eccUiCanvasHandle({json});"))
}

/// The panel's stage in workbench CSS pixels, and the zoom that fits the
/// requested viewport inside it.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub zoom: f64,
}

impl Bounds {
    /// Finite, non-negative, at most 100,000 px, zoom 0.05 to 4.
    pub fn checked(self) -> Option<Self> {
        let ok = |v: f64| v.is_finite() && (0.0..=100_000.0).contains(&v);
        (ok(self.x) && ok(self.y) && ok(self.width) && ok(self.height) && self.zoom.is_finite() && (0.05..=4.0).contains(&self.zoom)).then_some(self)
    }
}

/// How much of the window's content the title bar covers, in points. Tauri's default title bar
/// style lays the content under the title bar (tauri-runtime-wry: `Visible` sets the full size
/// content view). `WebKit` then starts the workbench page below the bar, but a child webview is
/// placed from the top of the content, so it sat that much too high: over the canvas's mode and
/// edit buttons (KAI-304). 0 in full screen, where the bar is gone. `layout_top` is the top edge
/// of the part the bar leaves free, measured like `AppKit` does from the bottom.
pub fn title_bar_height(content_height: f64, layout_top: f64) -> f64 {
    let covered = content_height - layout_top;
    if covered.is_finite() { covered.max(0.0) } else { 0.0 }
}

#[cfg(desktop)]
pub mod commands {
    //! The workbench-only canvas commands. Async: `Window::add_child` waits on
    //! the main thread, so these must not run on it.
    use super::{Bounds, CanvasState, Channel, MAX_HTML_BYTES, Shown, handle_script, label_for, page_url, valid_key};
    use crate::preview::is_preview_url;
    use crate::security::IpcError;
    use tauri::{LogicalPosition, LogicalSize, Manager, State, Webview, WebviewBuilder, WebviewUrl};

    fn check(webview: &Webview) -> Result<(), IpcError> {
        webview.state::<crate::Shell>().check(webview)
    }

    fn failed(what: &str, e: impl std::fmt::Display) -> IpcError {
        IpcError { code: "E_PREVIEW", message: format!("{what}: {e}") }
    }

    /// The page's bounds as window bounds: the workbench page starts below the title bar.
    #[cfg(target_os = "macos")]
    fn in_window(workbench: &Webview, bounds: Bounds) -> Bounds {
        use objc2_app_kit::NSWindow;
        let (tx, rx) = std::sync::mpsc::channel();
        let asked = workbench.with_webview(move |platform| {
            // SAFETY: `ns_window()` is the live NSWindow of this webview, and `with_webview` runs
            // this on the main thread; the reference does not outlive the closure.
            let window = unsafe { platform.ns_window().cast::<NSWindow>().as_ref() };
            let height = window.and_then(|window| {
                let free = window.contentLayoutRect();
                Some(super::title_bar_height(window.contentView()?.frame().size.height, free.origin.y + free.size.height))
            });
            let _ = tx.send(height.unwrap_or(0.0));
        });
        let top = if asked.is_ok() { rx.recv().unwrap_or(0.0) } else { 0.0 };
        Bounds { y: bounds.y + top, ..bounds }
    }

    #[cfg(not(target_os = "macos"))]
    fn in_window(_workbench: &Webview, bounds: Bounds) -> Bounds {
        bounds
    }

    fn place(preview: &Webview, bounds: Bounds) -> Result<(), IpcError> {
        preview.set_position(LogicalPosition::new(bounds.x, bounds.y)).map_err(|e| failed("position", e))?;
        preview.set_size(LogicalSize::new(bounds.width.max(1.0), bounds.height.max(1.0))).map_err(|e| failed("size", e))?;
        preview.set_zoom(bounds.zoom).map_err(|e| failed("zoom", e))
    }

    fn preview_webview(webview: &Webview) -> Option<Webview> {
        webview.app_handle().get_webview(&label_for(webview.label()))
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn preview_canvas_show(
        webview: Webview,
        state: State<'_, CanvasState>,
        key: String,
        html: String,
        bounds: Bounds,
        channel: Channel<serde_json::Value>,
    ) -> Result<(), IpcError> {
        check(&webview)?;
        if !valid_key(&key) {
            return Err(IpcError::sender("canvas key must be 12 lowercase hex characters"));
        }
        if html.len() > MAX_HTML_BYTES {
            return Err(IpcError::sender("the mockup is larger than the 6 MB canvas limit"));
        }
        let bounds = bounds.checked().ok_or_else(|| IpcError::sender("bounds out of range"))?;
        let _turn = state.turn.lock().await;
        let nonce = format!("{:016x}", rand_nonce());
        let url = {
            let page = Shown { key, nonce, html: html.into_bytes(), channel: Some(channel) };
            let url = page_url(&page);
            state.shown().insert(label_for(webview.label()), page);
            url
        };
        let url = tauri::Url::parse(&url).map_err(|e| failed("url", e))?;
        let bounds = in_window(&webview, bounds);
        let preview = match preview_webview(&webview) {
            Some(preview) => {
                preview.navigate(url).map_err(|e| failed("navigate", e))?;
                preview
            }
            None => webview
                .window()
                .add_child(
                    // KAI-083's qualified builder (navigation pinned to the preview origin), plus: a
                    // mockup opens no window and saves no download.
                    WebviewBuilder::new(label_for(webview.label()), WebviewUrl::CustomProtocol(url))
                        .on_navigation(is_preview_url)
                        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
                        .on_download(|_webview, _event| false),
                    LogicalPosition::new(bounds.x, bounds.y),
                    LogicalSize::new(bounds.width.max(1.0), bounds.height.max(1.0)),
                )
                .map_err(|e| failed("add_child", e))?,
        };
        place(&preview, bounds)?;
        preview.show().map_err(|e| failed("show", e))
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn preview_canvas_bounds(
        webview: Webview,
        state: State<'_, CanvasState>,
        bounds: Bounds,
        visible: bool,
        key: Option<String>,
    ) -> Result<(), IpcError> {
        check(&webview)?;
        let bounds = bounds.checked().ok_or_else(|| IpcError::sender("bounds out of range"))?;
        let _turn = state.turn.lock().await;
        // A panel moves or hides only its own page.
        if key.is_some_and(|key| !state.shows(&label_for(webview.label()), &key)) {
            return Ok(());
        }
        let Some(preview) = preview_webview(&webview) else { return Ok(()) };
        if !visible {
            return preview.hide().map_err(|e| failed("hide", e));
        }
        place(&preview, in_window(&webview, bounds))?;
        preview.show().map_err(|e| failed("show", e))
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn preview_canvas_send(webview: Webview, state: State<'_, CanvasState>, key: String, message: serde_json::Value) -> Result<(), IpcError> {
        check(&webview)?;
        let script = handle_script(&message).map_err(IpcError::sender)?;
        if !state.shows(&label_for(webview.label()), &key) {
            return Err(IpcError::sender("that canvas is not on screen"));
        }
        let Some(preview) = preview_webview(&webview) else { return Ok(()) };
        preview.eval(script).map_err(|e| failed("eval", e))
    }

    #[tauri::command(rename_all = "snake_case")]
    pub async fn preview_canvas_hide(webview: Webview, state: State<'_, CanvasState>, key: String) -> Result<(), IpcError> {
        check(&webview)?;
        let _turn = state.turn.lock().await;
        let label = label_for(webview.label());
        if state.shows(&label, &key) {
            state.shown().remove(&label);
            if let Some(preview) = preview_webview(&webview) {
                if let Ok(blank) = tauri::Url::parse("preview://localhost/") {
                    let _ = preview.navigate(blank);
                }
                preview.hide().map_err(|e| failed("hide", e))?;
            }
        }
        Ok(())
    }

    /// A per-show nonce so a reload of an older page cannot pass for the new one.
    fn rand_nonce() -> u64 {
        use std::hash::{BuildHasher, Hasher};
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos()));
        hasher.finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preview::WEBVIEW_LABEL;

    fn shown() -> Shown {
        Shown {
            key: "0123456789ab".into(),
            nonce: "00000000000000aa".into(),
            html: b"<!doctype html><html><head><title>t</title></head><body><h1>Hi</h1></body></html>".to_vec(),
            channel: None,
        }
    }

    fn state(with: Option<Shown>) -> CanvasState {
        CanvasState { shown: Mutex::new(with.map(|page| (WEBVIEW_LABEL.to_string(), page)).into_iter().collect()), ..Default::default() }
    }

    #[test]
    fn nothing_is_served_unless_a_canvas_is_on_screen_and_only_to_the_preview_webview() {
        let empty = state(None);
        for path in [EDITOR_PATH, "/canvas/0123456789ab/00000000000000aa/index.html"] {
            assert_eq!(serve(WEBVIEW_LABEL, &empty, &Method::GET, path, b"").unwrap().status(), StatusCode::NOT_FOUND, "{path}");
        }
        let on = state(Some(shown()));
        let page = shown().page_path();
        assert_eq!(serve(WEBVIEW_LABEL, &on, &Method::GET, &page, b"").unwrap().status(), StatusCode::OK);
        assert_eq!(serve("workbench", &on, &Method::GET, &page, b"").unwrap().status(), StatusCode::NOT_FOUND, "the workbench never loads preview content");
        assert_eq!(serve(WEBVIEW_LABEL, &on, &Method::GET, "/canvas/0123456789ab/old/index.html", b"").unwrap().status(), StatusCode::NOT_FOUND);
        assert!(serve(WEBVIEW_LABEL, &on, &Method::GET, "/probe.html", b"").is_none(), "other paths fall through to preview.rs");
        assert_eq!(serve(WEBVIEW_LABEL, &on, &Method::POST, &page, b"").unwrap().status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    /// KAI-330: a canvas in one window neither serves nor hides the other window's.
    #[test]
    fn each_window_shows_its_own_canvas() {
        let both = state(Some(shown()));
        let other = Shown { key: "ba9876543210".into(), ..shown() };
        let other_page = other.page_path();
        both.shown().insert(label_for("workbench-2"), other);
        assert!(both.shows("preview", "0123456789ab") && both.shows("preview-2", "ba9876543210"));
        assert!(!both.shows("preview", "ba9876543210"));
        assert_eq!(serve("preview-2", &both, &Method::GET, &other_page, b"").unwrap().status(), StatusCode::OK);
        assert_eq!(serve("preview", &both, &Method::GET, &other_page, b"").unwrap().status(), StatusCode::NOT_FOUND);
        both.closed("workbench-2");
        assert_eq!(serve("preview-2", &both, &Method::GET, &other_page, b"").unwrap().status(), StatusCode::NOT_FOUND);
        assert!(both.shows("preview", "0123456789ab"), "the first window keeps its canvas");
    }

    #[test]
    fn canvas_responses_carry_the_content_csp() {
        let on = state(Some(shown()));
        for path in [shown().page_path(), EDITOR_PATH.to_string()] {
            let r = serve(WEBVIEW_LABEL, &on, &Method::GET, &path, b"").unwrap();
            assert_eq!(r.headers()["Content-Security-Policy"], CONTENT_CSP);
            assert_eq!(r.headers()["Cache-Control"], "no-store");
        }
        // No network, no frames, no forms, no plugins, no base rewrite.
        for directive in [
            "default-src 'none'",
            "connect-src preview://localhost;",
            "form-action 'none'",
            "frame-src 'none'",
            "child-src 'none'",
            "object-src 'none'",
            "base-uri 'none'",
            "worker-src 'none'",
        ] {
            assert!(CONTENT_CSP.contains(directive), "{directive}");
        }
        assert!(!CONTENT_CSP.contains("http"), "no web origin is reachable");
        assert!(!CONTENT_CSP.contains("tauri:") && !CONTENT_CSP.contains("ipc:"), "neither the app origin nor the IPC scheme is reachable");
    }

    #[test]
    fn the_editor_script_goes_first_in_head() {
        let out = String::from_utf8(with_editor(&shown().html)).unwrap();
        assert!(out.starts_with("<!doctype html><html><head><script src=\"/__kairos/editor.js\"></script><title>"), "{out}");
        assert_eq!(String::from_utf8(with_editor(b"<h1>bare</h1>")).unwrap(), "<script src=\"/__kairos/editor.js\"></script><h1>bare</h1>");
        assert_eq!(
            String::from_utf8(with_editor(b"<!DOCTYPE html><h1>x</h1>")).unwrap(),
            "<!DOCTYPE html><script src=\"/__kairos/editor.js\"></script><h1>x</h1>"
        );
        assert!(String::from_utf8(with_editor(b"<HTML lang=en><HEAD data-x=1><p>")).unwrap().contains("<HEAD data-x=1><script src"));
    }

    #[test]
    fn the_editor_channel_relays_only_known_messages_from_the_page_on_screen() {
        let s = shown();
        let page = s.page_path();
        let msg = |t: &str, p: &str| format!("{{\"type\":\"{t}\",\"page\":\"{p}\",\"edits\":[]}}").into_bytes();
        match editor_message(WEBVIEW_LABEL, Some(&s), &msg("uc:edits", &page)) {
            Relay::Forward(v) => assert_eq!(v["key"], "0123456789ab"),
            Relay::Drop(why) => panic!("dropped: {why}"),
        }
        assert_eq!(editor_message("workbench", Some(&s), &msg("uc:edits", &page)), Relay::Drop("not the preview webview"));
        assert_eq!(editor_message(WEBVIEW_LABEL, None, &msg("uc:edits", &page)), Relay::Drop("no canvas on screen"));
        assert_eq!(editor_message(WEBVIEW_LABEL, Some(&s), &msg("uc:set-mode", &page)), Relay::Drop("unknown type"), "a host command is not an editor message");
        assert_eq!(editor_message(WEBVIEW_LABEL, Some(&s), &msg("ksp_open", &page)), Relay::Drop("unknown type"));
        assert_eq!(
            editor_message(WEBVIEW_LABEL, Some(&s), &msg("uc:edits", "/canvas/0123456789ab/old/index.html")),
            Relay::Drop("from a page no longer on screen")
        );
        assert_eq!(editor_message(WEBVIEW_LABEL, Some(&s), b"[1]"), Relay::Drop("not a JSON object"));
        assert_eq!(editor_message(WEBVIEW_LABEL, Some(&s), &vec![b' '; MAX_MESSAGE_BYTES + 1]), Relay::Drop("message too large"));
        let on = state(Some(shown()));
        assert_eq!(serve(WEBVIEW_LABEL, &on, &Method::GET, CHANNEL_PATH, b"").unwrap().status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(serve(WEBVIEW_LABEL, &on, &Method::POST, CHANNEL_PATH, &msg("uc:edits", &page)).unwrap().status(), StatusCode::NO_CONTENT);
    }

    #[test]
    fn commands_to_the_editor_are_a_fixed_list_and_a_json_literal() {
        let script = handle_script(&serde_json::json!({ "type": "uc:style", "property": "color", "value": "red\");alert(1);//" })).unwrap();
        assert!(script.starts_with("window.__eccUiCanvasHandle && window.__eccUiCanvasHandle({"));
        assert!(script.contains(r#""value":"red\");alert(1);//""#), "a quote stays inside the JSON string: {script}");
        assert!(handle_script(&serde_json::json!({ "type": "uc:edits" })).is_err(), "editor-to-host types are not commands");
        assert!(handle_script(&serde_json::json!({ "type": "ksp_open" })).is_err());
        assert!(handle_script(&serde_json::json!({ "kind": "uc:undo" })).is_err());
        for t in TO_EDITOR {
            assert!(EDITOR_JS.contains(&format!("case '{t}'")), "the editor handles {t}");
        }
        for t in FROM_EDITOR {
            assert!(EDITOR_JS.contains(&format!("type: '{t}'")), "the editor sends {t}");
        }
    }

    #[test]
    fn the_editor_posts_to_its_own_origin_and_touches_no_ipc() {
        assert!(EDITOR_JS.contains("fetch('/__kairos/editor'"));
        for forbidden in ["__TAURI", "ipc://", "invoke(", "webkit.messageHandlers", "postMessage("] {
            assert!(!EDITOR_JS.contains(forbidden), "the editor must not use {forbidden}");
        }
    }

    #[test]
    fn the_title_bar_pushes_the_page_down_and_full_screen_does_not() {
        // A window 800 points tall whose page measured 768 (KAI-304's native run).
        assert!((title_bar_height(800.0, 768.0) - 32.0).abs() < f64::EPSILON);
        assert!(title_bar_height(800.0, 800.0).abs() < f64::EPSILON, "full screen: no title bar");
        assert!(title_bar_height(800.0, 832.0).abs() < f64::EPSILON, "never above the window");
        assert!(title_bar_height(f64::NAN, 768.0).abs() < f64::EPSILON);
    }

    #[test]
    fn keys_bounds_and_the_canvas_capability() {
        assert!(valid_key("0123456789ab"));
        for bad in ["0123456789AB", "0123456789a", "../../../etc", "0123456789abc", "g123456789ab"] {
            assert!(!valid_key(bad), "{bad}");
        }
        let b = Bounds { x: 0.0, y: 10.0, width: 400.0, height: 300.0, zoom: 1.0 };
        assert!(b.checked().is_some());
        assert!(Bounds { zoom: 0.0, ..b }.checked().is_none());
        assert!(Bounds { width: f64::NAN, ..b }.checked().is_none());
        assert!(Bounds { x: -1.0, ..b }.checked().is_none());
        let capability: serde_json::Value = serde_json::from_str(WORKBENCH_CANVAS_CAPABILITY).unwrap();
        assert_eq!(capability["webviews"], serde_json::json!(["workbench", "workbench-*"]), "only the workbench windows may drive the canvas");
        assert!(capability.get("windows").is_none(), "a window grant would cover the preview child webview");
        assert!(capability.get("remote").is_none());
        assert_eq!(
            capability["permissions"],
            serde_json::json!(["allow-preview-canvas-show", "allow-preview-canvas-bounds", "allow-preview-canvas-send", "allow-preview-canvas-hide"])
        );
    }
}

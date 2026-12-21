// KAI-174: files dragged onto the workbench from Finder or any app that drags file URLs (M13).
//
// Tauri's native drop handler (wry's NSDraggingDestination on WKWebView) takes every OS drag
// before the page sees it and reports the dropped files' real paths. The page has no event
// permission (M13 section 9.1), so the Rust core forwards the workbench window's `DragDrop`
// events to a channel the renderer binds with `file_drops`: enter, over, drop (with each file's
// path, name, kind and size) and leave, positioned in CSS pixels of the workbench page. The
// renderer routes a drop to the zone under the pointer: a prompt or terminal gets the path, Review
// and Prototype open the file.
//
// Which event: with `tauri/unstable` (the default `preview` feature) the runtime builds every
// webview as a child of its window and reports its drags as `WebviewEvent::DragDrop`; without it,
// as `WindowEvent::DragDrop`. lib.rs hooks both, and a drag makes only one of them. The canvas
// preview is a webview of its own over the workbench page, so a drag over it reports there.
//
// Grants: the paths of a drop are the user's grant, as a dropped File is in a browser. Only a
// granted path may be read back, with `dropped_file_stat` and `dropped_file_read` (raw bytes, at
// most READ_MAX per call), or saved in place with `dropped_file_write`; every other path is
// refused. Grants live in memory for this app run, newest GRANTS_MAX kept. kairosd's file roots
// are unchanged: it never reads or writes dropped paths.
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use tauri::ipc::{Channel, Response};
use tauri::{DragDropEvent, Manager, PhysicalPosition, Runtime, Webview, Window};

use crate::security::{IpcError, is_workbench};

const E_INVALID: &str = "E_INVALID_ARGUMENT";
/// The path was not dropped in this app run (or its grant aged out): drop it again.
pub const E_NOT_DROPPED: &str = "E_NOT_DROPPED";
const E_NOT_FOUND: &str = "E_NOT_FOUND";
const E_IO: &str = "E_IO";
/// The file changed (or went away, or appeared) since the caller read it.
const E_REVISION_CONFLICT: &str = "E_REVISION_CONFLICT";
const E_READ_ONLY: &str = "E_READ_ONLY";

/// Dropped paths kept readable, newest first out.
pub const GRANTS_MAX: usize = 512;
/// Files one drop reports; the rest of a larger drop is left out.
pub const DROP_FILES_MAX: usize = 64;
/// The most bytes one `dropped_file_read` returns.
pub const READ_MAX: u64 = 4 * 1024 * 1024;
/// The largest text `dropped_file_write` saves.
pub const WRITE_MAX: usize = 16 * 1024 * 1024;

/// One dropped file. `kind` is "file", "dir" or "other" (missing, or a socket and the like).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DroppedFile {
    pub path: String,
    pub name: String,
    pub kind: &'static str,
    pub size: Option<u64>,
}

/// What the renderer's channel receives. Positions are CSS pixels from the webview's top left.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DropMessage {
    Enter { x: f64, y: f64, count: usize },
    Over { x: f64, y: f64 },
    Drop { x: f64, y: f64, files: Vec<DroppedFile> },
    Leave,
}

#[derive(Default)]
struct State {
    /// Each workbench window's channel, by label (KAI-330).
    channels: HashMap<String, Channel<DropMessage>>,
    /// The windows a drag that carries files is over (an in-page drag carries none and is ignored).
    files_in_drag: HashSet<String>,
    grants: VecDeque<PathBuf>,
}

/// The binding and the grants; managed by the app (`lib.rs` setup).
#[derive(Default)]
pub struct Drops(Mutex<State>);

impl Drops {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Records the paths of a drop as readable, newest last; a repeated path moves to the end.
    pub fn grant<'a>(&self, paths: impl IntoIterator<Item = &'a Path>) {
        let mut state = self.state();
        for path in paths {
            state.grants.retain(|p| p != path);
            state.grants.push_back(path.to_path_buf());
            while state.grants.len() > GRANTS_MAX {
                state.grants.pop_front();
            }
        }
    }

    /// The granted path equal to `path`, or E_NOT_DROPPED. The comparison is exact: no
    /// normalization, so `a/../b` or a trailing slash never reaches a different file.
    pub fn granted(&self, path: &str) -> Result<PathBuf, IpcError> {
        if path.is_empty() || !Path::new(path).is_absolute() {
            return Err(IpcError { code: E_INVALID, message: "path must be an absolute dropped path".into() });
        }
        self.state()
            .grants
            .iter()
            .find(|p| p.as_os_str() == path)
            .cloned()
            .ok_or_else(|| IpcError { code: E_NOT_DROPPED, message: format!("{path} was not dropped onto Kairos in this session; drop it again") })
    }

    /// The window was destroyed. Paths dropped on it stay granted: grants are the app run's.
    pub fn closed(&self, window: &str) {
        let mut state = self.state();
        state.channels.remove(window);
        state.files_in_drag.remove(window);
    }

    /// Turns one native event over `window` into the channel message, updating the drag state and
    /// grants. None: nothing to send (a drag without files).
    pub fn message(&self, window: &str, event: &DragDropEvent, to_css: impl Fn(PhysicalPosition<f64>) -> (f64, f64)) -> Option<DropMessage> {
        match event {
            DragDropEvent::Enter { paths, position } => {
                let files = !paths.is_empty();
                if files {
                    self.state().files_in_drag.insert(window.to_string());
                } else {
                    self.state().files_in_drag.remove(window);
                }
                let (x, y) = to_css(*position);
                files.then_some(DropMessage::Enter { x, y, count: paths.len() })
            }
            DragDropEvent::Over { position } => {
                if !self.state().files_in_drag.contains(window) {
                    return None;
                }
                let (x, y) = to_css(*position);
                Some(DropMessage::Over { x, y })
            }
            DragDropEvent::Drop { paths, position } => {
                self.state().files_in_drag.remove(window);
                let kept: Vec<&Path> = paths.iter().map(PathBuf::as_path).filter(|p| p.is_absolute() && p.to_str().is_some()).take(DROP_FILES_MAX).collect();
                if kept.is_empty() {
                    return Some(DropMessage::Leave);
                }
                self.grant(kept.iter().copied());
                let (x, y) = to_css(*position);
                Some(DropMessage::Drop { x, y, files: kept.into_iter().map(describe).collect() })
            }
            DragDropEvent::Leave => {
                let was = self.state().files_in_drag.remove(window);
                was.then_some(DropMessage::Leave)
            }
            _ => None,
        }
    }

    fn send(&self, window: &str, message: DropMessage) {
        let channel = self.state().channels.get(window).cloned();
        if let Some(channel) = channel {
            let _ = channel.send(message);
        }
    }
}

fn describe(path: &Path) -> DroppedFile {
    let meta = std::fs::metadata(path).ok();
    let kind = match &meta {
        Some(m) if m.is_file() => "file",
        Some(m) if m.is_dir() => "dir",
        _ => "other",
    };
    DroppedFile {
        path: path.to_str().unwrap_or_default().to_string(),
        name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        kind,
        size: meta.filter(std::fs::Metadata::is_file).map(|m| m.len()),
    }
}

/// CSS pixels from wry's drop position. On macOS wry reports AppKit points from the webview's
/// top left (wry 0.57.3 `drag_drop.rs`) although Tauri types them physical; elsewhere they are
/// device pixels.
fn css_position<R: Runtime>(window: &Window<R>, position: PhysicalPosition<f64>) -> (f64, f64) {
    if cfg!(target_os = "macos") {
        return (position.x, position.y);
    }
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    (position.x / scale, position.y / scale)
}

/// How far a webview's reported drag positions sit from the workbench page's, in CSS pixels.
/// wry on macOS measures a drag from the window's left edge and from the webview's own top
/// (`frame.height - draggingLocation.y`), so only a child's y is off, by the height it lacks.
/// Elsewhere positions are relative to the child.
fn page_offset<R: Runtime>(webview: &Webview<R>) -> (f64, f64) {
    if is_workbench(webview.label()) {
        return (0.0, 0.0);
    }
    let window = webview.window();
    let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
    if cfg!(target_os = "macos") {
        let height = |size: tauri::Result<tauri::PhysicalSize<u32>>| size.map(|s| f64::from(s.height) / scale);
        return match (height(window.inner_size()), height(webview.size())) {
            (Ok(page), Ok(child)) => (0.0, page - child),
            _ => (0.0, 0.0),
        };
    }
    webview.position().map_or((0.0, 0.0), |p| (f64::from(p.x) / scale, f64::from(p.y) / scale))
}

fn forward_at<R: Runtime>(window: &Window<R>, event: &DragDropEvent, offset: (f64, f64)) {
    if !is_workbench(window.label()) {
        return;
    }
    let drops = window.state::<Drops>();
    let message = drops.message(window.label(), event, |p| {
        let (x, y) = css_position(window, p);
        (x + offset.0, y + offset.1)
    });
    if let Some(message) = message {
        drops.send(window.label(), message);
    }
}

/// The app's window-event hook (builds without `tauri/unstable`). Only the workbench window
/// forwards; the compact queue has no drop zones.
pub fn forward<R: Runtime>(window: &Window<R>, event: &DragDropEvent) {
    forward_at(window, event, (0.0, 0.0));
}

/// The app's webview-event hook (builds with `tauri/unstable`, the default): the workbench page,
/// and the canvas preview over it.
pub fn forward_webview<R: Runtime>(webview: &Webview<R>, event: &DragDropEvent) {
    forward_at(&webview.window(), event, page_offset(webview));
}

#[tauri::command]
pub fn file_drops(webview: Webview, drops: tauri::State<'_, Drops>, channel: Channel<DropMessage>) -> Result<(), IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    drops.state().channels.insert(webview.label().to_string(), channel);
    Ok(())
}

/// A dropped path now: `exists` false when it is gone. `mtime_ms` is milliseconds since 1970.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DroppedStat {
    pub path: String,
    pub exists: bool,
    pub kind: Option<&'static str>,
    pub size: Option<u64>,
    pub mtime_ms: Option<f64>,
}

pub fn stat(path: &Path) -> DroppedStat {
    let text = path.to_str().unwrap_or_default().to_string();
    match std::fs::metadata(path) {
        Ok(meta) => DroppedStat {
            path: text,
            exists: true,
            kind: Some(if meta.is_file() {
                "file"
            } else if meta.is_dir() {
                "dir"
            } else {
                "other"
            }),
            size: meta.is_file().then_some(meta.len()),
            mtime_ms: meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0),
        },
        Err(_) => DroppedStat { path: text, exists: false, kind: None, size: None, mtime_ms: None },
    }
}

/// Up to `length` bytes (at most READ_MAX) of a regular file from `offset`; fewer at its end.
pub fn read(path: &Path, offset: u64, length: u64) -> Result<Vec<u8>, IpcError> {
    let io = |e: std::io::Error| IpcError {
        code: if e.kind() == std::io::ErrorKind::NotFound { E_NOT_FOUND } else { E_IO },
        message: format!("could not read {}: {e}", path.display()),
    };
    let mut file = std::fs::File::open(path).map_err(io)?;
    if !file.metadata().map_err(io)?.is_file() {
        return Err(IpcError { code: E_INVALID, message: format!("{} is not a file", path.display()) });
    }
    file.seek(SeekFrom::Start(offset)).map_err(io)?;
    let mut out = Vec::new();
    file.take(length.min(READ_MAX)).read_to_end(&mut out).map_err(io)?;
    Ok(out)
}

#[tauri::command]
pub async fn dropped_file_stat(webview: Webview, drops: tauri::State<'_, Drops>, path: String) -> Result<DroppedStat, IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    Ok(stat(&drops.granted(&path)?))
}

/// The bytes come back raw (an ArrayBuffer in the webview), not as JSON.
#[tauri::command]
pub async fn dropped_file_read(webview: Webview, drops: tauri::State<'_, Drops>, path: String, offset: u64, length: u64) -> Result<Response, IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    Ok(Response::new(read(&drops.granted(&path)?, offset, length)?))
}

/// The size and modification time the caller last saw; a save goes ahead only while they hold.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
pub struct Expected {
    pub size: u64,
    pub mtime_ms: f64,
}

impl Expected {
    /// `mtime_ms` crossed JSON as a double, so it is compared to a hundredth of a millisecond.
    fn holds(&self, now: &DroppedStat) -> bool {
        now.size == Some(self.size) && now.mtime_ms.is_some_and(|m| (m - self.mtime_ms).abs() < 0.01)
    }
}

/// Replaces a file's text. `expected` is what the caller read (None: the file must not exist, for
/// saving one that was deleted under the editor); anything else on disk is E_REVISION_CONFLICT and
/// nothing is written.
///
/// The new text goes into a copy beside the file, which then takes its place, so a crash or a full
/// disk never leaves half a file; copying first keeps permissions, Finder tags and other extended
/// attributes. Where the folder refuses a new file (its permissions, or a macOS privacy denial)
/// the dropped file itself is written.
pub fn write(path: &Path, text: &[u8], expected: Option<Expected>) -> Result<DroppedStat, IpcError> {
    let changed = || IpcError { code: E_REVISION_CONFLICT, message: format!("{} changed on disk since it was read", path.display()) };
    let failed = |e: std::io::Error| IpcError {
        code: match e.kind() {
            std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem => E_READ_ONLY,
            std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::NotFound => E_REVISION_CONFLICT,
            _ => E_IO,
        },
        message: format!("could not save {}: {e}", path.display()),
    };
    if text.len() > WRITE_MAX {
        return Err(IpcError { code: E_INVALID, message: format!("the text is larger than {WRITE_MAX} bytes") });
    }
    let Some(expected) = expected else {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path).map_err(failed)?;
        file.write_all(text).and_then(|()| file.sync_all()).map_err(failed)?;
        return Ok(stat(path));
    };
    let now = stat(path);
    if now.exists && now.kind != Some("file") {
        return Err(IpcError { code: E_INVALID, message: format!("{} is not a file", path.display()) });
    }
    if !expected.holds(&now) {
        return Err(changed());
    }
    // A symlink keeps pointing at the file it names.
    let target = std::fs::canonicalize(path).map_err(failed)?;
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let nonce = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let copy = target.with_file_name(format!(".{name}.kairos-{}-{nonce}", std::process::id()));
    let staged = (|| {
        std::fs::copy(&target, &copy)?;
        let mut file = std::fs::OpenOptions::new().write(true).truncate(true).open(&copy)?;
        file.write_all(text)?;
        file.sync_all()
    })();
    if let Err(error) = staged {
        let _ = std::fs::remove_file(&copy);
        if error.kind() != std::io::ErrorKind::PermissionDenied {
            return Err(failed(error));
        }
        write_over(&target, text).map_err(failed)?;
        return Ok(stat(path));
    }
    if !expected.holds(&stat(path)) {
        let _ = std::fs::remove_file(&copy);
        return Err(changed());
    }
    if let Err(error) = std::fs::rename(&copy, &target) {
        let _ = std::fs::remove_file(&copy);
        return Err(failed(error));
    }
    Ok(stat(path))
}

/// Writes over the file itself, putting the old bytes back if that fails part way.
fn write_over(target: &Path, text: &[u8]) -> std::io::Result<()> {
    let old = std::fs::read(target)?;
    let mut file = std::fs::OpenOptions::new().write(true).open(target)?;
    let mut put = |bytes: &[u8]| {
        file.seek(SeekFrom::Start(0))?;
        file.write_all(bytes)?;
        file.set_len(bytes.len() as u64)?;
        file.sync_all()
    };
    put(text).inspect_err(|_| {
        let _ = put(&old);
    })
}

/// Saves a dropped text file in place (the editor of a file opened in Review or Prototype).
#[tauri::command]
pub async fn dropped_file_write(
    webview: Webview,
    drops: tauri::State<'_, Drops>,
    path: String,
    text: String,
    expected: Option<Expected>,
) -> Result<DroppedStat, IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    write(&drops.granted(&path)?, text.as_bytes(), expected)
}

/// Probe builds only (cargo feature `probe`): scripted drags for the live sanity run (the KAI-091
/// QA harness's `drop-*` flows). Nothing can post a real Finder drag without Accessibility access,
/// so `KAIROS_PROBE_DROPS` names a JSON-lines file and each new line
/// `{"kind":"enter"|"over"|"drop"|"leave","paths":[...],"x":..,"y":..}` (CSS pixels) becomes one
/// step of a drag. On macOS the step goes to the webview itself (`native`), so everything from
/// wry's capture on runs for real; only the mouse and Finder are missing.
#[cfg(feature = "probe")]
pub mod probe {
    use std::path::PathBuf;
    use std::time::Duration;

    use tauri::{DragDropEvent, PhysicalPosition, Runtime, Window};

    pub const PROBE_DROPS_ENV: &str = "KAIROS_PROBE_DROPS";

    /// One feed line as a drag step, or None when it is malformed.
    pub fn parse(line: &str) -> Option<DragDropEvent> {
        let value: serde_json::Value = serde_json::from_str(line).ok()?;
        let position = PhysicalPosition::new(value["x"].as_f64().unwrap_or(0.0), value["y"].as_f64().unwrap_or(0.0));
        let paths = || -> Vec<PathBuf> {
            value["paths"].as_array().map(|list| list.iter().filter_map(|p| p.as_str().map(PathBuf::from)).collect()).unwrap_or_default()
        };
        match value["kind"].as_str()? {
            "enter" => Some(DragDropEvent::Enter { paths: paths(), position }),
            "over" => Some(DragDropEvent::Over { position }),
            "drop" => Some(DragDropEvent::Drop { paths: paths(), position }),
            "leave" => Some(DragDropEvent::Leave),
            _ => None,
        }
    }

    /// Follows the feed file from its current end and plays each complete new line on `window`,
    /// on the main thread. It takes the window, not a later `get_webview_window` lookup: that
    /// finds nothing once the probe build's preview child webview joins the workbench window.
    /// What the webview answered goes to `<feed>.native`, one JSON line per step.
    pub fn start<R: Runtime>(window: Window<R>) {
        let Some(feed) = std::env::var_os(PROBE_DROPS_ENV).filter(|v| !v.is_empty()).map(PathBuf::from) else {
            return;
        };
        let _ = std::thread::Builder::new().name("probe-drops".into()).spawn(move || {
            let mut done = std::fs::metadata(&feed).map(|m| m.len() as usize).unwrap_or(0);
            loop {
                std::thread::sleep(Duration::from_millis(50));
                let Ok(text) = std::fs::read_to_string(&feed) else { continue };
                let Some(fresh) = text.get(done..) else {
                    done = 0;
                    continue;
                };
                let Some(end) = fresh.rfind('\n') else { continue };
                for event in fresh[..end].lines().filter_map(parse) {
                    let target = window.clone();
                    let log = feed.with_extension("native.jsonl");
                    let _ = window.run_on_main_thread(move || play(&target, &event, &log));
                }
                done += end + 1;
            }
        });
    }

    #[cfg(target_os = "macos")]
    fn play<R: Runtime>(window: &Window<R>, event: &DragDropEvent, log: &std::path::Path) {
        use std::io::Write;
        let answer = super::native::play(window, event).unwrap_or_else(|error| serde_json::json!({ "error": error }));
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(log) {
            let _ = writeln!(file, "{answer}");
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn play<R: Runtime>(window: &Window<R>, event: &DragDropEvent, _log: &std::path::Path) {
        super::forward(window, event);
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn feed_lines_become_drag_steps() {
            let drop = parse(r#"{"kind":"drop","paths":["/a b.png"],"x":3,"y":4.5}"#);
            let Some(DragDropEvent::Drop { paths, position }) = drop else { panic!("a drop") };
            assert_eq!(paths, vec![PathBuf::from("/a b.png")]);
            assert_eq!((position.x, position.y), (3.0, 4.5));
            assert!(matches!(parse(r#"{"kind":"over","x":1,"y":2}"#), Some(DragDropEvent::Over { .. })));
            assert!(matches!(parse(r#"{"kind":"leave"}"#), Some(DragDropEvent::Leave)));
            assert!(parse(r#"{"kind":"paste"}"#).is_none() && parse("not json").is_none());
        }
    }
}

#[cfg(all(feature = "probe", target_os = "macos"))]
#[path = "drops_native_probe.rs"]
mod native;

#[cfg(test)]
mod tests {
    use super::*;

    fn same(p: PhysicalPosition<f64>) -> (f64, f64) {
        (p.x, p.y)
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kairos-drops-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_drag_without_files_sends_nothing() {
        let drops = Drops::default();
        let at = PhysicalPosition::new(10.0, 20.0);
        assert_eq!(drops.message("workbench", &DragDropEvent::Enter { paths: vec![], position: at }, same), None);
        assert_eq!(drops.message("workbench", &DragDropEvent::Over { position: at }, same), None);
        assert_eq!(drops.message("workbench", &DragDropEvent::Leave, same), None);
        assert_eq!(drops.message("workbench", &DragDropEvent::Drop { paths: vec![], position: at }, same), Some(DropMessage::Leave));
    }

    #[test]
    fn a_file_drag_reports_enter_over_drop_and_grants_only_its_paths() {
        let dir = scratch("drag");
        let image = dir.join("Screen Shot.png");
        std::fs::write(&image, b"\x89PNG\r\n\x1a\nabc").unwrap();
        let drops = Drops::default();
        let at = PhysicalPosition::new(40.0, 50.0);
        assert_eq!(
            drops.message("workbench", &DragDropEvent::Enter { paths: vec![image.clone(), dir.clone()], position: at }, same),
            Some(DropMessage::Enter { x: 40.0, y: 50.0, count: 2 })
        );
        assert_eq!(
            drops.message("workbench", &DragDropEvent::Over { position: PhysicalPosition::new(41.0, 52.0) }, same),
            Some(DropMessage::Over { x: 41.0, y: 52.0 })
        );
        // Hovering grants nothing: only a drop does.
        assert_eq!(drops.granted(image.to_str().unwrap()).unwrap_err().code, E_NOT_DROPPED);
        let dropped =
            drops.message("workbench", &DragDropEvent::Drop { paths: vec![image.clone(), dir.clone(), PathBuf::from("relative.txt")], position: at }, same);
        let Some(DropMessage::Drop { files, .. }) = dropped else { panic!("expected a drop") };
        assert_eq!(files.len(), 2, "a relative path is left out");
        assert_eq!(files[0], DroppedFile { path: image.to_str().unwrap().into(), name: "Screen Shot.png".into(), kind: "file", size: Some(11) });
        assert_eq!(files[1].kind, "dir");
        assert_eq!(files[1].size, None);
        assert_eq!(drops.granted(image.to_str().unwrap()).unwrap(), image);
        // After the drop, the drag is over: a stray Over or Leave sends nothing.
        assert_eq!(drops.message("workbench", &DragDropEvent::Over { position: at }, same), None);
        assert_eq!(drops.message("workbench", &DragDropEvent::Leave, same), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// KAI-330: a drag crossing from one window to the other may enter the second before it leaves
    /// the first.
    #[test]
    fn each_window_tracks_its_own_drag() {
        let drops = Drops::default();
        let at = PhysicalPosition::new(1.0, 2.0);
        let enter = DragDropEvent::Enter { paths: vec![PathBuf::from("/tmp/a")], position: at };
        assert!(drops.message("workbench", &enter, same).is_some());
        assert_eq!(drops.message("workbench-2", &DragDropEvent::Over { position: at }, same), None);
        assert!(drops.message("workbench-2", &enter, same).is_some());
        assert_eq!(drops.message("workbench", &DragDropEvent::Leave, same), Some(DropMessage::Leave));
        assert_eq!(drops.message("workbench-2", &DragDropEvent::Over { position: at }, same), Some(DropMessage::Over { x: 1.0, y: 2.0 }));
        drops.closed("workbench-2");
        assert_eq!(drops.message("workbench-2", &DragDropEvent::Over { position: at }, same), None);
    }

    #[test]
    fn only_exact_dropped_paths_are_readable() {
        let dir = scratch("grant");
        let file = dir.join("notes.md");
        std::fs::write(&file, "# hi\n").unwrap();
        let other = dir.join("secret.txt");
        std::fs::write(&other, "no").unwrap();
        let drops = Drops::default();
        drops.grant([file.as_path()]);
        let text = file.to_str().unwrap();
        assert_eq!(read(&drops.granted(text).unwrap(), 0, 100).unwrap(), b"# hi\n");
        for refused in [other.to_str().unwrap().to_string(), format!("{}/../notes.md", dir.join("x").display()), format!("{text}/"), "/etc/hosts".into()] {
            assert_eq!(drops.granted(&refused).unwrap_err().code, E_NOT_DROPPED, "{refused}");
        }
        assert_eq!(drops.granted("notes.md").unwrap_err().code, E_INVALID);
        assert_eq!(drops.granted("").unwrap_err().code, E_INVALID);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn grants_keep_the_newest_and_move_a_repeat_to_the_end() {
        let drops = Drops::default();
        let paths: Vec<PathBuf> = (0..GRANTS_MAX + 2).map(|i| PathBuf::from(format!("/tmp/f{i}"))).collect();
        drops.grant(paths.iter().map(PathBuf::as_path));
        assert!(drops.granted("/tmp/f0").is_err() && drops.granted("/tmp/f1").is_err());
        assert!(drops.granted("/tmp/f2").is_ok());
        drops.grant([Path::new("/tmp/f2")]);
        drops.grant([Path::new("/tmp/new")]);
        assert!(drops.granted("/tmp/f2").is_ok(), "a repeated drop renews its grant");
        assert!(drops.granted("/tmp/f3").is_err());
    }

    #[test]
    fn reads_are_windowed_capped_and_files_only() {
        let dir = scratch("read");
        let file = dir.join("data.bin");
        std::fs::write(&file, (0..=255u8).collect::<Vec<_>>()).unwrap();
        assert_eq!(read(&file, 250, 100).unwrap(), vec![250, 251, 252, 253, 254, 255]);
        assert_eq!(read(&file, 300, 10).unwrap(), Vec::<u8>::new());
        assert_eq!(read(&file, 0, u64::MAX).unwrap().len(), 256);
        assert_eq!(read(&dir, 0, 1).unwrap_err().code, E_INVALID);
        assert_eq!(read(&dir.join("gone"), 0, 1).unwrap_err().code, E_NOT_FOUND);
        let facts = stat(&file);
        assert!(facts.exists && facts.kind == Some("file") && facts.size == Some(256) && facts.mtime_ms.is_some());
        assert!(!stat(&dir.join("gone")).exists);
        assert_eq!(stat(&dir).kind, Some("dir"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn seen(path: &Path) -> Expected {
        let now = stat(path);
        Expected { size: now.size.unwrap(), mtime_ms: now.mtime_ms.unwrap() }
    }

    /// Which of the two events a drag arrives as depends on a Cargo feature of tauri (see the top of
    /// this file), so losing either hook loses every real drop in some build while the rest of the
    /// tests pass. The live `drop-*` flows check the one in use.
    #[test]
    fn both_drag_events_are_hooked() {
        let lib = include_str!("lib.rs");
        assert!(lib.contains("WindowEvent::DragDrop(drop) => drops::forward(window, drop)"));
        assert!(lib.contains(".on_webview_event(") && lib.contains("drops::forward_webview(webview, drop)"));
    }

    #[cfg(unix)] // file modes and symlinks
    #[test]
    fn a_save_replaces_the_text_and_keeps_the_file_itself() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("write");
        let file = dir.join("page.html");
        std::fs::write(&file, "<h1>old</h1>").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o640)).unwrap();
        let link = dir.join("link.html");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        let after = write(&link, b"<h1>new</h1>!", Some(seen(&link))).unwrap();
        assert_eq!(after.size, Some(13));
        assert_eq!(std::fs::read(&file).unwrap(), b"<h1>new</h1>!");
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink(), "a symlink stays one");
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o640);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no copy is left beside it");
        // The answer is what the next save must expect.
        let next = Expected { size: after.size.unwrap(), mtime_ms: after.mtime_ms.unwrap() };
        assert!(write(&link, b"again", Some(next)).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_save_never_overwrites_a_version_the_caller_did_not_read() {
        let dir = scratch("conflict");
        let file = dir.join("notes.md");
        std::fs::write(&file, "one").unwrap();
        let read = seen(&file);
        std::fs::write(&file, "someone else's longer text").unwrap();
        assert_eq!(write(&file, b"mine", Some(read)).unwrap_err().code, E_REVISION_CONFLICT);
        assert_eq!(write(&file, b"mine", None).unwrap_err().code, E_REVISION_CONFLICT, "None expects no file");
        assert_eq!(std::fs::read(&file).unwrap(), b"someone else's longer text");
        let read = seen(&file);
        std::fs::remove_file(&file).unwrap();
        assert_eq!(write(&file, b"mine", Some(read)).unwrap_err().code, E_REVISION_CONFLICT, "deleted meanwhile");
        assert!(write(&file, b"mine", None).unwrap().exists, "a deleted file can be saved again at its path");
        assert_eq!(write(&dir, b"x", Some(Expected { size: 0, mtime_ms: 0.0 })).unwrap_err().code, E_INVALID);
        assert_eq!(write(&file, &vec![0; WRITE_MAX + 1], Some(seen(&file))).unwrap_err().code, E_INVALID);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)] // file modes and symlinks
    #[test]
    fn a_locked_folder_still_saves_and_a_locked_file_is_read_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("locked");
        let mode = |path: &Path, mode| std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        let file = dir.join("a.txt");
        std::fs::write(&file, "a longer first text").unwrap();
        mode(&dir, 0o555);
        assert_eq!(write(&file, b"short", Some(seen(&file))).unwrap().size, Some(5), "written over in place");
        assert_eq!(std::fs::read(&file).unwrap(), b"short");
        mode(&dir, 0o755);
        mode(&file, 0o444);
        assert_eq!(write(&file, b"no", Some(seen(&file))).unwrap_err().code, E_READ_ONLY);
        assert_eq!(std::fs::read(&file).unwrap(), b"short");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

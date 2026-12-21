//! The open workbench windows (KAI-174, KAI-330): which one was used last, and bringing it
//! forward for the compact queue's `focus_workbench`, a banner click, and a second launch.

use std::collections::HashSet;
use std::sync::Mutex;

use tauri::{AppHandle, Manager, Runtime};

use crate::security;

/// Managed by the app (`lib.rs` setup). A window enters at build and leaves when it is destroyed.
#[derive(Default)]
pub struct Workbenches(Mutex<State>);

#[derive(Default)]
struct State {
    /// Open workbench windows, the one used last at the end.
    recent: Vec<String>,
    /// Windows that reached first paint.
    painted: HashSet<String>,
}

impl Workbenches {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// A workbench window was built or took the focus. Any other window is ignored.
    pub fn used(&self, label: &str) {
        if !security::is_workbench(label) {
            return;
        }
        let mut state = self.state();
        state.recent.retain(|open| open != label);
        state.recent.push(label.to_string());
    }

    /// Whether this is the window's first paint: a later `window_ready` (a reload) shows nothing.
    pub fn first_paint(&self, label: &str) -> bool {
        self.state().painted.insert(label.to_string())
    }

    /// The window was destroyed.
    pub fn closed(&self, label: &str) {
        let mut state = self.state();
        state.recent.retain(|open| open != label);
        state.painted.remove(label);
    }

    /// The painted window used last. One still loading stays hidden until its own first paint.
    pub fn front(&self) -> Option<String> {
        let state = self.state();
        state.recent.iter().rev().find(|label| state.painted.contains(*label)).cloned()
    }

    /// The label for a new window: the lowest number no open window holds, so a workbench
    /// opened after the first one closed is `workbench` again, with its saved layout.
    #[cfg(any(target_os = "macos", test))]
    pub fn free_label(&self) -> String {
        let state = self.state();
        let mut n = 1;
        while state.recent.contains(&security::workbench_label(n)) {
            n += 1;
        }
        security::workbench_label(n)
    }
}

/// `get_webview_window` finds nothing while a canvas preview child webview shares the window
/// (Tauri 2.12.7), so look the window itself up. `get_window` needs tauri/unstable, which
/// `preview` turns on; without `preview` a workbench never has a child webview.
#[cfg(feature = "preview")]
pub fn window<R: Runtime>(app: &AppHandle<R>, label: &str) -> Option<tauri::Window<R>> {
    app.get_window(label)
}
#[cfg(not(feature = "preview"))]
pub fn window<R: Runtime>(app: &AppHandle<R>, label: &str) -> Option<tauri::WebviewWindow<R>> {
    app.get_webview_window(label)
}

/// Unminimizes, shows, and focuses the workbench window used last, and answers its label; None
/// when no workbench is on screen.
pub fn bring_workbench_forward<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let label = app.state::<Workbenches>().front()?;
    let window = window(app, &label)?;
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    Some(label)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_window_takes_the_lowest_free_label() {
        let open = Workbenches::default();
        for expected in ["workbench", "workbench-2", "workbench-3"] {
            let label = open.free_label();
            assert_eq!(label, expected);
            open.used(&label);
        }
        open.closed("workbench");
        assert_eq!(open.free_label(), "workbench", "a closed first window reopens as itself");
        open.used("workbench");
        open.closed("workbench-2");
        assert_eq!(open.free_label(), "workbench-2");
    }

    #[test]
    fn the_window_used_last_is_in_front_and_falls_back_when_it_closes() {
        let open = Workbenches::default();
        assert_eq!(open.front(), None);
        open.used("workbench");
        assert_eq!(open.front(), None, "not painted yet");
        assert!(open.first_paint("workbench"));
        assert!(!open.first_paint("workbench"), "a reload is no first paint");
        open.used("workbench-2");
        assert_eq!(open.front().as_deref(), Some("workbench"), "a loading window is not brought forward");
        assert!(open.first_paint("workbench-2"));
        assert_eq!(open.front().as_deref(), Some("workbench-2"));
        open.used("workbench");
        open.used("queue");
        assert_eq!(open.front().as_deref(), Some("workbench"), "the compact queue is no workbench");
        open.closed("workbench");
        assert_eq!(open.front().as_deref(), Some("workbench-2"));
        assert!(open.first_paint("workbench"), "a reopened window paints first again");
    }

    #[cfg(feature = "preview")]
    #[test]
    fn the_workbench_comes_forward_while_a_preview_is_open() {
        use tauri::{LogicalPosition, LogicalSize, WebviewBuilder, WebviewUrl, WebviewWindowBuilder};
        const WORKBENCH: &str = security::WORKBENCH;
        let app = tauri::test::mock_app();
        app.manage(Workbenches::default());
        assert_eq!(bring_workbench_forward(app.handle()), None, "no workbench window yet");
        let workbench = WebviewWindowBuilder::new(&app, WORKBENCH, WebviewUrl::default()).build().unwrap();
        app.state::<Workbenches>().used(WORKBENCH);
        app.state::<Workbenches>().first_paint(WORKBENCH);
        assert_eq!(bring_workbench_forward(app.handle()).as_deref(), Some(WORKBENCH));
        let child = WebviewBuilder::new("preview", WebviewUrl::default());
        workbench.as_ref().window().add_child(child, LogicalPosition::new(0.0, 0.0), LogicalSize::new(10.0, 10.0)).unwrap();
        assert!(app.get_webview_window(WORKBENCH).is_none(), "Tauri now finds it: get_window is no longer needed");
        assert_eq!(bring_workbench_forward(app.handle()).as_deref(), Some(WORKBENCH));
    }
}

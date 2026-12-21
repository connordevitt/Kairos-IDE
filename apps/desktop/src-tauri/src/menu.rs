//! The macOS menu bar: Tauri's default menu plus File › New Window (KAI-330), which opens
//! another workbench window in this process, so every window shares the one relay and kairosd.

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Runtime};

const NEW_WINDOW: &str = "new-window";
/// Free in the renderer: `commands/keyboard.ts` reserves ⇧⌘N (New Task), not ⌘N.
const NEW_WINDOW_KEYS: &str = "Cmd+N";

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    let new_window = MenuItem::with_id(app, NEW_WINDOW, "New Window", true, Some(NEW_WINDOW_KEYS))?;
    for item in menu.items()? {
        if let Some(file) = item.as_submenu()
            && file.text()? == "File"
        {
            file.insert_items(&[&new_window, &PredefinedMenuItem::separator(app)?], 0)?;
        }
    }
    Ok(menu)
}

pub fn on_event(app: &AppHandle, event: MenuEvent) {
    if event.id() == NEW_WINDOW
        && let Err(error) = crate::open_new_workbench(app)
    {
        eprintln!("kairos: could not open a new window: {error}");
    }
}

/// Probe builds only: once the first window's launch probe is done, presses the real File › New
/// Window item (NSMenu, as a click does) and reports what came of it for the launch smoke.
#[cfg(feature = "probe")]
pub mod probe {
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::NSString;
    use serde_json::{Value, json};
    use tauri::{AppHandle, Manager};

    use crate::front::Workbenches;
    use crate::lifecycle::probe::{PROBE_OUT_ENV, append_line};

    const WAIT: Duration = Duration::from_secs(45);

    fn wait_for(mut ready: impl FnMut() -> bool) -> bool {
        let end = Instant::now() + WAIT;
        while Instant::now() < end {
            if ready() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    }

    pub fn start(app: &AppHandle) {
        let Some(out) = std::env::var_os(PROBE_OUT_ENV).filter(|v| !v.is_empty()).map(PathBuf::from) else { return };
        let app = app.clone();
        let _ = std::thread::Builder::new().name("probe-menu".into()).spawn(move || {
            wait_for(|| std::fs::read_to_string(&out).is_ok_and(|text| text.contains(r#""step":"done""#)));
            let (tx, rx) = std::sync::mpsc::channel();
            let _ = app.run_on_main_thread(move || {
                let _ = tx.send(press());
            });
            let item = rx.recv_timeout(WAIT).unwrap_or_else(|e| json!({ "error": e.to_string() }));
            // `front` names a window only once it painted, so this is the second window on screen.
            let front = || app.state::<Workbenches>().front();
            let shown = wait_for(|| front().as_deref() == Some("workbench-2"));
            let _ = append_line(&out, &json!({ "step": "new_window_menu", "item": item, "shown": shown, "front": front() }).to_string());
            // Closing it leaves the first window open and in front.
            wait_for(|| std::fs::read_to_string(&out).is_ok_and(|text| text.contains(r#""step":"second_window""#)));
            if let Some(second) = crate::front::window(&app, "workbench-2") {
                let _ = second.close();
            }
            wait_for(|| front().as_deref() == Some("workbench"));
            let open: Vec<_> = ["workbench", "workbench-2"].into_iter().filter(|label| crate::front::window(&app, label).is_some()).collect();
            let _ = append_line(&out, &json!({ "step": "second_window_closed", "open": open, "front": front() }).to_string());
        });
    }

    fn press() -> Value {
        // SAFETY: called on the main thread; every selector is NSApplication's, NSMenu's or
        // NSMenuItem's own, nil answers are taken as None, and indexes come from the menu itself.
        unsafe {
            let app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
            let bar: Option<Retained<AnyObject>> = msg_send![&*app, mainMenu];
            let Some(bar) = bar else { return json!({ "error": "no menu bar" }) };
            let count: isize = msg_send![&*bar, numberOfItems];
            for i in 0..count {
                let top: Retained<AnyObject> = msg_send![&*bar, itemAtIndex: i];
                let menu: Option<Retained<AnyObject>> = msg_send![&*top, submenu];
                let Some(menu) = menu else { continue };
                let title: Retained<NSString> = msg_send![&*menu, title];
                let at: isize = msg_send![&*menu, indexOfItemWithTitle: &*NSString::from_str("New Window")];
                if at < 0 {
                    continue;
                }
                let item: Retained<AnyObject> = msg_send![&*menu, itemAtIndex: at];
                let key: Retained<NSString> = msg_send![&*item, keyEquivalent];
                let _: () = msg_send![&*menu, performActionForItemAtIndex: at];
                return json!({ "menu": title.to_string(), "index": at, "key": key.to_string() });
            }
            json!({ "error": "no New Window item" })
        }
    }
}

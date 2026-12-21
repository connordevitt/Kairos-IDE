// KAI-082 WKWebView harness (KAI-073 WP10). It opens one Tauri 2 webview on
// the bundled test page, which runs a real @xterm/xterm job and reports one
// JSON line per result through `harness_line`. This binary prints each line
// on stdout and exits with the page's code. It loads only the local bundle in
// `dist-web/`; it is test tooling and never part of the product.
//
// Environment (set by run.mjs):
//   KAI_WK_PAGE      page in dist-web to open (default index.html)
//   KAI_WK_PARAMS    JSON object handed to the page as window.__KAI_HARNESS
//   KAI_WK_VISIBLE   "1" shows the window (default hidden)
//   KAI_WK_REGULAR   "1" makes a regular app with a menu bar and focus (drills)
//   KAI_WK_FOCUSED   "1" creates the window focused (drills). By default it is
//                    created unfocused, so the page has no focus and xterm's
//                    focus-in report (DECSET 1004) is not emitted on a
//                    synthetic click, as in the Electron harness's hidden window
//   KAI_WK_THROTTLE  "default" keeps WebKit's background policy for a hidden
//                    window; anything else disables throttling, as the Electron
//                    harness did with backgroundThrottling: false
//   KAI_WK_WATCHDOG_S  seconds before the harness gives up and exits 3

use std::io::Write;
use std::time::Duration;

use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "harness";
const WATCHDOG_EXIT: i32 = 3;

#[tauri::command]
fn harness_line(text: String) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{text}");
    let _ = out.flush();
}

#[tauri::command]
fn harness_done(app: AppHandle, code: i32) {
    let _ = std::io::stdout().flush();
    app.exit(code);
}

fn env_flag(name: &str) -> bool {
    std::env::var(name).is_ok_and(|v| v == "1")
}

/// The init script defines the page's parameters before any page script runs.
/// With `freeze_prototype: true` it then runs the same one-line script Tauri
/// injects for `app.security.freezePrototype` (tauri 2.12.7
/// scripts/freeze_prototype.js), so one binary can run with the product's
/// setting or without it.
fn init_script(params: &str) -> Result<String, String> {
    let value: serde_json::Value = serde_json::from_str(params).map_err(|e| format!("KAI_WK_PARAMS is not JSON: {e}"))?;
    if !value.is_object() {
        return Err("KAI_WK_PARAMS must be a JSON object".into());
    }
    let freeze = if value["freeze_prototype"] == serde_json::Value::Bool(true) { "Object.freeze(Object.prototype);" } else { "" };
    Ok(format!("Object.defineProperty(window, '__KAI_HARNESS', {{ value: Object.freeze({value}) }});{freeze}"))
}

fn main() {
    let page = std::env::var("KAI_WK_PAGE").unwrap_or_else(|_| "index.html".into());
    let params = std::env::var("KAI_WK_PARAMS").unwrap_or_else(|_| "{}".into());
    let visible = env_flag("KAI_WK_VISIBLE");
    let regular = env_flag("KAI_WK_REGULAR");
    let focused = env_flag("KAI_WK_FOCUSED");
    let keep_throttling = std::env::var("KAI_WK_THROTTLE").is_ok_and(|v| v == "default");
    let watchdog: u64 = std::env::var("KAI_WK_WATCHDOG_S").ok().and_then(|v| v.parse().ok()).unwrap_or(3000);
    let script = init_script(&params).unwrap_or_else(|e| {
        eprintln!("kairos-wk-harness: {e}");
        std::process::exit(2);
    });

    tauri::Builder::default()
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            if !regular {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(watchdog));
                harness_line(format!("{{\"final\":true,\"ok\":false,\"error\":\"harness watchdog: no result after {watchdog} s\"}}"));
                handle.exit(WATCHDOG_EXIT);
            });
            harness_line(format!("{{\"harness\":\"start\",\"pid\":{},\"page\":{:?}}}", std::process::id(), page));
            let mut builder = WebviewWindowBuilder::new(app.handle(), LABEL, WebviewUrl::App(page.clone().into()));
            if !keep_throttling {
                builder = builder.background_throttling(BackgroundThrottlingPolicy::Disabled);
            }
            builder
                .title("KAI-082 WKWebView harness")
                .inner_size(1800.0, 1400.0)
                .visible(visible)
                .focused(focused)
                .initialization_script(&script)
                .on_new_window(|_url, _features| NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![harness_line, harness_done])
        .run(tauri::generate_context!())
        .expect("kairos-wk-harness: Tauri app failed");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_script_accepts_only_objects() {
        assert!(init_script("{\"job\":\"sync\"}").unwrap().contains("\"job\":\"sync\""));
        assert!(!init_script("{}").unwrap().contains("Object.freeze(Object.prototype)"));
        assert!(init_script("{\"freeze_prototype\":true}").unwrap().ends_with("Object.freeze(Object.prototype);"));
        assert!(init_script("[1]").is_err());
        assert!(init_script("not json").is_err());
    }
}

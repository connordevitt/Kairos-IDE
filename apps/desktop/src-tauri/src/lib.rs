// Kairos desktop shell on Tauri 2 (M13). It opens the workbench window hidden,
// shows it when the renderer calls `window_ready`, and keeps one instance per
// user. The window is built here, not from config, so navigation away from the
// app origin is refused (M13 section 9.1, "Navigation").
//
// On Tauri's mobile targets (cfg(mobile)) only `security` and `mobile` compile:
// the phone shell has no daemon, KSP relay, or commands (src/mobile.rs).
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

#[cfg(desktop)]
mod accounts; // KAI-102: walkthrough provider sign-in (M13 section 9.3).
#[cfg(windows)]
mod accounts_windows; // KAI-240: the same sign-in through cmd.exe.
#[cfg(desktop)]
mod commands;
#[cfg(desktop)]
mod drops; // KAI-174: files dragged onto the workbench (forwarded drops, dropped-file reads and saves).
#[cfg(desktop)]
mod external; // KAI-094: open_external for the Remote access panel's fix buttons.
#[cfg(desktop)]
mod front; // KAI-174, KAI-330: the open workbench windows, and bringing the last used one forward.
#[cfg(desktop)]
pub mod ksp;
#[cfg(desktop)]
pub mod lifecycle;
#[cfg(target_os = "macos")]
mod menu; // KAI-330: the menu bar, with File › New Window.
#[cfg(mobile)]
mod mobile;
#[cfg(desktop)]
mod notify; // KAI-118: M20 native OS notifications (M13 section 9.6).
#[cfg(feature = "probe")]
mod package_probe;
#[cfg(feature = "preview")]
pub mod preview; // KAI-083: the M13 section 9.4 preview surface (candidate A); on by default since KAI-116.
#[cfg(feature = "preview")]
pub mod preview_canvas; // KAI-116: M19 canvas content, editor channel, and workbench-only canvas commands.
#[cfg(desktop)]
mod restart_hold; // KAI-159 lane 4: hold a macOS restart while kairosd closes every agent safely.
#[cfg(any(target_os = "linux", all(test, unix, desktop)))]
mod sandbox; // KAI-290: whether WebKitGTK's sandbox is on, and its diagnostics line.
pub mod security;
#[cfg(desktop)]
mod update_drill;

#[cfg(desktop)]
use std::sync::{Arc, OnceLock};
#[cfg(desktop)]
use std::time::{Duration, Instant};

#[cfg(desktop)]
use serde::Serialize;
#[cfg(desktop)]
use tauri::webview::{NewWindowResponse, PageLoadEvent};
#[cfg(desktop)]
use tauri::{Manager, Webview, WebviewEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

#[cfg(desktop)]
use security::{IpcError, QUEUE, Surface, WORKBENCH};

/// The phone entry point (Xcode and Android Studio call it through the
/// generated `start_app`); see src/mobile.rs.
#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    mobile::run();
}

/// The capability file the bundle ships, read back by `security_report`.
#[cfg(desktop)]
const WORKBENCH_CAPABILITY: &str = include_str!("../capabilities/workbench.json");

#[cfg(desktop)]
struct Shell {
    launched: Instant,
    app_origins: Vec<String>,
    /// tauri.conf.json's workbench window; every workbench is built from it.
    workbench: tauri::utils::config::WindowConfig,
    first_paint: OnceLock<Duration>,
}

#[cfg(desktop)]
impl Shell {
    fn check(&self, webview: &Webview) -> Result<(), IpcError> {
        let url = webview.url().map_err(|e| IpcError::sender(format!("caller URL unavailable: {e}")))?;
        security::check_caller(webview.label(), webview.window().label(), &security::origin_of(&url), &self.app_origins)
    }

    /// Relay rule 3 for the KSP relay commands: the workbench or the compact queue (outline 3.4).
    fn check_relay(&self, webview: &Webview) -> Result<Surface, IpcError> {
        let url = webview.url().map_err(|e| IpcError::sender(format!("caller URL unavailable: {e}")))?;
        security::check_relay_caller(webview.label(), webview.window().label(), &security::origin_of(&url), &self.app_origins)
    }
}

#[cfg(desktop)]
/// Outline 3.4 (M16 compact mode, M13 window management): opens the compact
/// queue window, or brings it forward when it is already open. A separate app
/// window, not a Dockview popout (master plan popout scope decision A). Its
/// webview loads the same bundle, which renders the compact queue for the
/// `queue` label, and may use the relay read-only. Workbench only.
#[tauri::command]
async fn open_compact_queue(webview: Webview, shell: tauri::State<'_, Shell>) -> Result<(), IpcError> {
    shell.check(&webview)?;
    let app = webview.app_handle();
    if let Some(window) = app.get_webview_window(QUEUE) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let builder = WebviewWindowBuilder::new(app, QUEUE, WebviewUrl::App("index.html".into()))
        .title("Kairos Queue")
        .inner_size(340.0, 560.0)
        .min_inner_size(260.0, 220.0)
        .always_on_top(true);
    guarded(builder, shell.app_origins.clone()).build().map_err(|e| IpcError::sender(format!("could not open the compact queue: {e}")))?;
    Ok(())
}

#[cfg(desktop)]
/// The compact queue's one action beyond reading: bring the workbench window
/// forward (a task or agent click). Compact queue only.
#[tauri::command]
fn focus_workbench(webview: Webview, shell: tauri::State<'_, Shell>) -> Result<(), IpcError> {
    if shell.check_relay(&webview)? != Surface::Queue {
        return Err(IpcError::sender("focus_workbench serves the compact queue window"));
    }
    if front::bring_workbench_forward(webview.app_handle()).is_none() {
        return Err(IpcError::sender("the workbench window is not open"));
    }
    Ok(())
}

#[cfg(desktop)]
/// Builds the workbench window `label`, hidden until its `window_ready`.
fn open_workbench(app: &tauri::AppHandle, label: &str, title: &str, at: Option<tauri::LogicalPosition<f64>>) -> tauri::Result<tauri::WebviewWindow> {
    let shell = app.state::<Shell>();
    let config = tauri::utils::config::WindowConfig { label: label.to_string(), title: title.to_string(), ..shell.workbench.clone() };
    let mut builder = guarded(WebviewWindowBuilder::from_config(app, &config)?, shell.app_origins.clone());
    if let Some(at) = at {
        builder = builder.position(at.x, at.y);
    }
    let window = builder.build()?;
    app.state::<front::Workbenches>().used(label);
    Ok(window)
}

#[cfg(target_os = "macos")]
/// KAI-330, File › New Window: another full workbench on the same relay and kairosd, a step down
/// and right of the one used last. The menu calls it on the main thread.
fn open_new_workbench(app: &tauri::AppHandle) -> tauri::Result<()> {
    const STEP: f64 = 28.0;
    let open = app.state::<front::Workbenches>();
    let label = open.free_label();
    let at = open.front().and_then(|front| front::window(app, &front)).and_then(|window| {
        let at = window.outer_position().ok()?.to_logical::<f64>(window.scale_factor().ok()?);
        Some(tauri::LogicalPosition::new(at.x + STEP, at.y + STEP))
    });
    // The Window menu lists windows by title, so a second one carries its number.
    let title = label.strip_prefix("workbench-").map_or_else(|| "Kairos".to_string(), |n| format!("Kairos {n}"));
    open_workbench(app, &label, &title, at).map(|_| ())
}

#[cfg(desktop)]
/// KAI-223: Settings › Appearance › Background › Liquid Glass. `on` makes the
/// caller's window see-through, so the apps behind show through the renderer's
/// translucent fills at the opacity Settings sets; `off` makes it solid again.
/// No native material goes behind the webview: over a whole window
/// `NSGlassEffectView` draws nearly solid, and any blur re-renders with what is
/// behind. Windows and Linux need only the same clear window. The
/// workbench and the compact queue each set their own window. macOS only:
/// elsewhere it fails and the renderer keeps its window layer opaque.
#[tauri::command]
fn window_glass(webview: Webview, shell: tauri::State<'_, Shell>, on: bool) -> Result<(), IpcError> {
    shell.check_relay(&webview)?;
    #[cfg(target_os = "macos")]
    return set_see_through(&webview, on).map_err(|e| IpcError::sender(format!("window glass failed: {e}")));
    #[cfg(not(target_os = "macos"))]
    Err(IpcError::sender(format!("window glass ({on}) needs macOS")))
}

#[cfg(target_os = "macos")]
/// KAI-223: every layer that can hide the apps behind, in one step on the main
/// thread. The NSWindow: not opaque, with a clear background; its title bar stays
/// the system's, because a transparent one moves the page up under it. The
/// WKWebView: `drawsBackground` NO and a clear `underPageBackgroundColor`, which
/// macOS 26 also paints under the title bar. Off restores AppKit's and WebKit's
/// defaults, with `underPageBackgroundColor` nil so the title bar follows the
/// page. wry's `set_background_color(None)` is no reset: it paints that color
/// white, a white title bar in dark mode.
fn set_see_through(webview: &Webview, on: bool) -> tauri::Result<()> {
    webview.with_webview(move |platform| {
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use objc2_app_kit::{NSColor, NSWindow};
        use objc2_foundation::NSString;
        // SAFETY: `inner()` and `ns_window()` are the live WKWebView and its
        // NSWindow, and `with_webview` runs this on the main thread; the
        // selectors exist on WKWebView (macOS 12+).
        unsafe {
            let Some(wk) = platform.inner().cast::<AnyObject>().as_ref() else { return };
            let Some(window) = platform.ns_window().cast::<NSWindow>().as_ref() else { return };
            let clear = NSColor::clearColor();
            let draws: Retained<AnyObject> = msg_send![class!(NSNumber), numberWithBool: !on];
            let key = NSString::from_str("drawsBackground");
            let _: () = msg_send![wk, setValue: &*draws, forKey: &*key];
            let _: () = msg_send![wk, setUnderPageBackgroundColor: on.then_some(&*clear)];
            window.setOpaque(!on);
            let background = if on { clear } else { NSColor::windowBackgroundColor() };
            window.setBackgroundColor(Some(&background));
            window.invalidateShadow();
        }
    })
}

#[cfg(desktop)]
/// Shows the calling workbench window at its first paint; the app's first one is the
/// cold-start mark (M13-C12). Later calls from the same window are no-ops.
#[tauri::command]
fn window_ready(webview: Webview, shell: tauri::State<'_, Shell>) -> Result<(), IpcError> {
    shell.check(&webview)?;
    let _ = shell.first_paint.set(shell.launched.elapsed());
    if webview.state::<front::Workbenches>().first_paint(webview.label()) {
        let window = webview.window();
        window.show().map_err(|e| IpcError::sender(format!("show failed: {e}")))?;
        let _ = window.set_focus();
    }
    Ok(())
}

#[cfg(desktop)]
/// The Rust-side fields of `SecurityReport` (M13 section 9.3, M13-C10). The
/// webview adds `cspBlocksEval` and `nodeGlobalsAbsent` itself.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RustSecurityReport {
    webview: String,
    window: String,
    origin: String,
    permissions: Vec<String>,
    webview_plugins: Vec<String>,
    csp: Option<String>,
    devtools: bool,
    sandbox_disabled: bool,
    first_paint_ms: Option<u128>,
}

#[cfg(desktop)]
#[tauri::command]
fn security_report(webview: Webview, shell: tauri::State<'_, Shell>) -> Result<RustSecurityReport, IpcError> {
    shell.check(&webview)?;
    let url = webview.url().map_err(|e| IpcError::sender(format!("caller URL unavailable: {e}")))?;
    let security = &webview.config().app.security;
    let csp = if tauri::is_dev() { security.dev_csp.as_ref() } else { security.csp.as_ref() };
    Ok(RustSecurityReport {
        webview: webview.label().to_string(),
        window: webview.window().label().to_string(),
        origin: security::origin_of(&url),
        permissions: capability_permissions(),
        // No plugin grants the webview a permission; updater and notification
        // run from Rust only (M13 section 9.1, "Plugins").
        webview_plugins: Vec::new(),
        csp: csp.map(ToString::to_string),
        devtools: cfg!(debug_assertions),
        sandbox_disabled: sandbox_disabled(std::env::args()) || web_sandbox_off(),
        first_paint_ms: shell.first_paint.get().map(Duration::as_millis),
    })
}

#[cfg(desktop)]
fn capability_permissions() -> Vec<String> {
    #[expect(clippy::expect_used, reason = "a file compiled into the app; a test parses it")]
    let capability: serde_json::Value = serde_json::from_str(WORKBENCH_CAPABILITY).expect("capabilities/workbench.json is valid JSON");
    capability["permissions"].as_array().map(|list| list.iter().filter_map(|p| p.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

#[cfg(desktop)]
/// M13 section 9.2: Kairos never runs with a sandbox-disabling switch.
fn sandbox_disabled(args: impl IntoIterator<Item = String>) -> bool {
    args.into_iter().any(|arg| arg == "--no-sandbox" || arg == "--disable-gpu-sandbox")
}

/// Linux only: WebKitGTK runs pages without its sandbox unless the app asks, so no switch tells.
/// The calling page is itself a running process to look at.
#[cfg(desktop)]
fn web_sandbox_off() -> bool {
    #[cfg(target_os = "linux")]
    return sandbox::off(&lifecycle::support::endpoint().layout.logs);
    #[cfg(not(target_os = "linux"))]
    false
}

/// Linux only: under Wayland with NVIDIA's driver, WebKitGTK's DMABUF renderer stops the app at its
/// first frame ("Error 71 (Protocol error) dispatching to Wayland display"). Turns that renderer off
/// there, before GTK starts, unless the user set the variable themselves.
#[cfg(all(desktop, target_os = "linux"))]
fn avoid_dmabuf_renderer() {
    const VAR: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
    let x11 = std::env::var("GDK_BACKEND").is_ok_and(|backend| backend.starts_with("x11"));
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some() && !x11;
    let nvidia = std::path::Path::new("/proc/driver/nvidia/version").exists();
    if dmabuf_renderer_off(std::env::var_os(VAR).is_some(), wayland, nvidia) {
        // SAFETY: the first thing `run` does, on the main thread, before Tauri, GTK or any other thread starts.
        unsafe { std::env::set_var(VAR, "1") };
    }
}

#[cfg(all(desktop, any(target_os = "linux", test)))]
fn dmabuf_renderer_off(already_set: bool, wayland: bool, nvidia: bool) -> bool {
    !already_set && wayland && nvidia
}

#[cfg(desktop)]
#[expect(clippy::expect_used, reason = "the app cannot start without Tauri; the message goes to the crash report")]
pub fn run() {
    #[cfg(target_os = "linux")]
    avoid_dmabuf_renderer();
    let launched = Instant::now();
    let builder = tauri::Builder::default()
        // Registered first, so a second launch exits before it opens anything.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            front::bring_workbench_forward(app);
        }))
        // KAI-118: shown from Rust only; no capability grants the webview a notification permission.
        .plugin(tauri_plugin_notification::init());
    // KAI-083: serves the preview origin (M13 section 9.4); gated off by default.
    #[cfg(feature = "preview")]
    let builder = builder.register_uri_scheme_protocol(preview::SCHEME, preview::protocol);
    #[cfg(feature = "update-drill")]
    let builder = builder.plugin(update_drill::plugin());
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::build).on_menu_event(menu::on_event);
    // Relay rule 6: a reload, navigation, window destruction, or web
    // content process end closes every KSP connection that webview opened.
    let builder = builder.on_page_load(|webview, payload| {
        if payload.event() == PageLoadEvent::Started {
            webview.state::<Arc<ksp::Relay>>().close_webview(webview.label());
        }
    });
    // Tauri offers the web content process hook on Apple platforms only. Elsewhere a
    // crashed webview's connections close when its window is destroyed.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(|webview| {
        webview.state::<Arc<ksp::Relay>>().close_webview(webview.label());
    });
    builder
        .on_window_event(|window, event| match event {
            WindowEvent::Destroyed => {
                let label = window.label();
                window.state::<Arc<ksp::Relay>>().close_window(label);
                window.state::<front::Workbenches>().closed(label);
                window.state::<drops::Drops>().closed(label);
                window.state::<notify::Clicks>().closed(label);
                #[cfg(feature = "preview")]
                window.state::<preview_canvas::CanvasState>().closed(label);
            }
            WindowEvent::Focused(true) => window.state::<front::Workbenches>().used(window.label()),
            // KAI-174: Tauri's native drop handler reports dropped files' paths; the renderer routes them.
            // Builds without tauri/unstable report them here, builds with it in the hook below.
            WindowEvent::DragDrop(drop) => drops::forward(window, drop),
            _ => {}
        })
        .on_webview_event(|webview, event| {
            if let WebviewEvent::DragDrop(drop) = event {
                drops::forward_webview(webview, drop);
            }
        })
        .setup(move |app| {
            #[cfg(feature = "probe")]
            lifecycle::probe::install(app.handle())?;
            // KAI-083: the preview capability grants nothing; runtime-added so
            // a default build's compiled ACL has no preview capability at all.
            #[cfg(feature = "preview")]
            app.add_capability(preview::PREVIEW_CAPABILITY)?;
            // KAI-116: the canvas commands, granted to the workbench webview only.
            #[cfg(feature = "preview")]
            app.add_capability(preview_canvas::WORKBENCH_CANVAS_CAPABILITY)?;
            #[cfg(feature = "preview")]
            app.manage(preview_canvas::CanvasState::default());
            let config = app.config();
            let app_origins = security::app_origins(tauri::is_dev(), dev_url(config));
            let window_config = config.app.windows.iter().find(|w| w.label == WORKBENCH).cloned().ok_or("tauri.conf.json has no workbench window")?;
            app.manage(Shell { launched, app_origins, workbench: window_config, first_paint: OnceLock::new() });
            app.manage(front::Workbenches::default());
            // KAI-118: the click handler exists before any banner, so every banner reports its click.
            notify::install(app.handle())?;
            app.manage(drops::Drops::default());
            // KAI-159 lane 4 (D4): tao's delegate exists by now. A failure leaves an ordinary
            // quit (kairos-pty's SIGTERM path still interrupts agents), so the app still opens.
            if let Err(error) = restart_hold::install() {
                restart_hold::log_line(&lifecycle::support::endpoint().layout.logs, serde_json::json!({ "event": "install_failed", "error": error }));
            }
            #[cfg(all(feature = "probe", target_os = "macos"))]
            restart_hold::start_probe();
            #[cfg(all(feature = "probe", target_os = "macos"))]
            if std::env::var_os(lifecycle::probe::PROBE_LAUNCH_ENV).is_some_and(|value| value == "1") {
                menu::probe::start(app.handle());
            }
            app.manage(Arc::new(ksp::Relay::new(Box::new(lifecycle::support::endpoint))));
            #[cfg(feature = "update-drill")]
            if update_drill::start(app.handle()) {
                return Ok(());
            }
            let workbench = open_workbench(app.handle(), WORKBENCH, "Kairos", None)?;
            #[cfg(feature = "probe")]
            drops::probe::start(workbench.as_ref().window()); // KAI-174: scripted drops for the live sanity run.
            let _ = workbench;
            #[cfg(all(feature = "preview", feature = "probe"))]
            preview::install_probe_webview(app.handle())?; // KAI-083: the M13-C16 preview child webview (candidate A), gated probe builds only.
            #[cfg(feature = "probe")]
            package_probe::start(app.handle(), launched);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            window_ready,
            security_report,
            lifecycle::daemon_status,
            lifecycle::daemon_ensure_started,
            commands::ksp_open,
            commands::ksp_send,
            commands::ksp_credit,
            commands::ksp_close,
            external::open_external,
            accounts::provider_status,
            accounts::provider_sign_in,
            accounts::node_sign_in,
            accounts::failure_reports,
            notify::notification_show,
            notify::notification_clicks,
            open_compact_queue,
            focus_workbench,
            window_glass,
            drops::file_drops,
            drops::dropped_file_stat,
            drops::dropped_file_read,
            drops::dropped_file_write,
            #[cfg(feature = "probe")]
            lifecycle::probe::probe_report,
            #[cfg(feature = "preview")]
            preview_canvas::commands::preview_canvas_show,
            #[cfg(feature = "preview")]
            preview_canvas::commands::preview_canvas_bounds,
            #[cfg(feature = "preview")]
            preview_canvas::commands::preview_canvas_send,
            #[cfg(feature = "preview")]
            preview_canvas::commands::preview_canvas_hide,
        ])
        .run(tauri::generate_context!())
        .expect("kairos: Tauri app failed");
}

#[cfg(desktop)]
/// Every app window's navigation guard (M13 section 9.1, "Navigation"): only
/// the app origin loads, in every frame, and no page opens a new window. The
/// workbench windows and the compact queue window all go through here.
fn guarded<R: tauri::Runtime, M: Manager<R>>(builder: WebviewWindowBuilder<'_, R, M>, app_origins: Vec<String>) -> WebviewWindowBuilder<'_, R, M> {
    builder.on_navigation(move |url| security::workbench_may_navigate(url, &app_origins)).on_new_window(|_url, _features| NewWindowResponse::Deny)
}

#[cfg(desktop)]
fn dev_url(config: &tauri::Config) -> Option<&tauri::Url> {
    config.build.dev_url.as_ref()
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn capability_grants_only_the_kairos_commands() {
        assert_eq!(
            capability_permissions(),
            vec![
                "allow-window-ready",
                "allow-security-report",
                "allow-daemon-status",
                "allow-daemon-ensure-started",
                "allow-ksp-open",
                "allow-ksp-send",
                "allow-ksp-credit",
                "allow-ksp-close",
                "allow-open-external",
                "allow-provider-status",
                "allow-provider-sign-in",
                "allow-node-sign-in",
                "allow-failure-reports",
                "allow-notification-show",
                "allow-notification-clicks",
                "allow-open-compact-queue",
                "allow-file-drops",
                "allow-dropped-file-stat",
                "allow-dropped-file-read",
                "allow-dropped-file-write",
                "allow-window-glass",
            ]
        );
        let capability: serde_json::Value = serde_json::from_str(WORKBENCH_CAPABILITY).unwrap();
        assert_eq!(capability["webviews"], serde_json::json!(["workbench", "workbench-*"]), "the workbench windows (KAI-330)");
        assert!(capability.get("windows").is_none(), "a window grant would cover child webviews");
        assert!(capability.get("remote").is_none(), "no remote origin may call commands");
    }

    /// Outline 3.4: the compact queue webview may use the KSP relay (which
    /// gives it the read-only allowlist), bring the workbench forward, and set
    /// its own window's Liquid Glass (KAI-223).
    #[test]
    fn queue_capability_grants_only_the_relay_and_focus() {
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/queue.json")).unwrap();
        assert_eq!(
            capability["permissions"],
            serde_json::json!(["allow-ksp-open", "allow-ksp-send", "allow-ksp-credit", "allow-ksp-close", "allow-focus-workbench", "allow-window-glass"])
        );
        assert_eq!(capability["webviews"], serde_json::json!(["queue"]));
        assert!(capability.get("windows").is_none(), "a window grant would cover child webviews");
        assert!(capability.get("remote").is_none(), "no remote origin may call commands");
    }

    /// The phone webview's capability (src/mobile.rs, KAI-094 lane D) grants
    /// reading the launch link and listening for the next one, nothing else,
    /// and the desktop build compiles no deep-link capability or plugin.
    #[test]
    fn mobile_capability_grants_only_the_pairing_link() {
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities-mobile/mobile.json")).unwrap();
        assert_eq!(capability["permissions"], serde_json::json!(["deep-link:allow-get-current", "core:event:allow-listen", "core:event:allow-unlisten"]));
        assert_eq!(capability["webviews"], serde_json::json!(["mobile"]));
        assert!(capability.get("windows").is_none(), "a window grant would cover child webviews");
        assert!(capability.get("remote").is_none(), "no remote origin may call commands");
        const CAPABILITIES: &str = include_str!(concat!(env!("OUT_DIR"), "/capabilities.json"));
        const ACL: &str = include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json"));
        assert!(!CAPABILITIES.contains("deep-link"), "the desktop compiles no mobile capability");
        assert!(!ACL.contains("deep-link"), "the desktop build has no deep-link plugin");
    }

    #[test]
    fn dmabuf_renderer_is_off_only_under_wayland_with_nvidia_and_never_over_the_users_choice() {
        assert!(dmabuf_renderer_off(false, true, true));
        assert!(!dmabuf_renderer_off(true, true, true), "the user's own setting stands");
        assert!(!dmabuf_renderer_off(false, false, true), "X11 keeps the renderer");
        assert!(!dmabuf_renderer_off(false, true, false), "other drivers keep the renderer");
    }

    #[test]
    fn sandbox_switches_are_reported() {
        assert!(!sandbox_disabled(["Kairos".to_string()]));
        assert!(sandbox_disabled(["Kairos".to_string(), "--no-sandbox".to_string()]));
    }

    /// The preview surface (M13 section 9.4) is gated behind the off-by-default
    /// `preview` feature (the maintainer, 2026-11-24): a default build's compiled ACL
    /// and capability set name no preview capability, scheme, or command, and
    /// the crate compiles against stable tauri APIs only.
    #[cfg(not(feature = "preview"))]
    #[test]
    fn a_default_build_has_no_preview_capability() {
        const ACL: &str = include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json"));
        const CAPABILITIES: &str = include_str!(concat!(env!("OUT_DIR"), "/capabilities.json"));
        assert!(ACL.contains("allow-ksp-open"), "the ACL file is the resolved app manifest");
        assert!(!CAPABILITIES.contains("preview"), "a preview capability is compiled in");
        assert!(!ACL.contains("\"preview\""), "the ACL names the preview surface");
    }
}

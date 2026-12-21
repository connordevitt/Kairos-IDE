// Caller and navigation checks for the workbench webview (M13 sections 9.1 and
// 9.3). Capabilities gate each command first; these checks run second, in
// Rust, so a command refuses any caller that is not the workbench webview in
// the workbench window on the app origin (section 9.3 relay rule 3).
use serde::Serialize;
use tauri::Url;

/// Label of the workbench window and of its webview. A child webview in the
/// same window has its own label, so the webview label is checked separately.
pub const WORKBENCH: &str = "workbench";

/// The label of the nth workbench window (KAI-330, File › New Window): `workbench`, then
/// `workbench-2`, `workbench-3`. The capabilities name them as `workbench` and `workbench-*`.
#[cfg(any(target_os = "macos", test))]
pub fn workbench_label(n: u32) -> String {
    if n <= 1 { WORKBENCH.to_string() } else { format!("{WORKBENCH}-{n}") }
}

/// Whether `label` is one `workbench_label` makes, exactly: a leading zero or sign is refused.
pub fn is_workbench(label: &str) -> bool {
    label == WORKBENCH
        || label
            .strip_prefix(WORKBENCH)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|digits| digits.parse::<u32>().is_ok_and(|n| n >= 2 && n.to_string() == digits))
}

/// Label of the compact queue window and of its one webview (outline 3.4,
/// M16 compact mode, M13 section 9.1 "Other webviews"). It may use the KSP
/// relay, read-only (ksp::policy::QUEUE_CONTROL_REQUESTS), and bring the
/// workbench forward; every other command refuses it.
pub const QUEUE: &str = "queue";

/// Which trusted surface called a relay command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Surface {
    Workbench,
    Queue,
}

/// Error code for a caller that is not the workbench webview on the app origin.
pub const E_IPC_SENDER: &str = "E_IPC_SENDER";

/// The error every Kairos command returns. It crosses to the webview as
/// `{ code, message }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IpcError {
    pub code: &'static str,
    pub message: String,
}

impl IpcError {
    pub fn sender(message: impl Into<String>) -> Self {
        Self { code: E_IPC_SENDER, message: message.into() }
    }
}

/// `scheme://host[:port]` of a URL. `Url::origin` serializes custom schemes
/// such as `tauri://localhost` as the opaque origin "null", so it cannot tell
/// the app origin from any other custom-scheme page.
pub fn origin_of(url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    match url.port() {
        Some(port) => format!("{}://{}:{}", url.scheme(), host, port),
        None => format!("{}://{}", url.scheme(), host),
    }
}

/// The origins the bundled front end runs on. In dev it is the Vite server
/// (`build.devUrl`); in a bundle it is Tauri's asset origin for the platform.
pub fn app_origins(dev: bool, dev_url: Option<&Url>) -> Vec<String> {
    if dev {
        return dev_url.map(origin_of).into_iter().collect();
    }
    if cfg!(windows) { vec!["http://tauri.localhost".into(), "https://tauri.localhost".into()] } else { vec!["tauri://localhost".into()] }
}

pub fn is_app_origin(origin: &str, app_origins: &[String]) -> bool {
    app_origins.iter().any(|allowed| allowed == origin)
}

/// The workbench webview's navigation guard (M13 section 9.1, "Navigation"):
/// only the app origin may load. wry asks this for every navigation in every
/// frame, with the URL only (wry 0.57.3 `wkwebview/navigation.rs:64`).
/// Rule 3's origin read cannot replace it (see `check_caller`).
pub fn workbench_may_navigate(url: &Url, app_origins: &[String]) -> bool {
    is_app_origin(&origin_of(url), app_origins)
}

/// The mobile shell's navigation guard (src/mobile.rs): the app origin;
/// `about:srcdoc` frames, which the prototype screen uses for its view-only
/// empty-sandbox mockup iframe (opaque origin, no scripts; master plan M19
/// "Mobile preview boundary"); and the paired gateway's canvas frame page
/// (`canvas_frame_url`, KAI-119 D2, KAI-150). Every other URL is refused, as
/// on the desktop.
pub fn mobile_may_navigate(url: &Url, app_origins: &[String]) -> bool {
    url.as_str() == "about:srcdoc" || canvas_frame_url(url) || workbench_may_navigate(url, app_origins)
}

/// The phone's editable canvas frame (M19 section 7, KAI-150): exactly
/// `https://<name>.ts.net[:port]/canvas/frame/<43-character token>/index.html`,
/// with no credentials, query, or fragment. The tauri.ios.conf.json CSP
/// already limits frames to `https://*.ts.net:*`; without this the guard
/// refused the frame's navigation and the iframe stayed blank. kairosd sends
/// the page with `Content-Security-Policy: sandbox allow-scripts`, so even
/// loaded as the main frame it runs in an opaque origin, and no capability
/// grants a remote URL any command.
pub fn canvas_frame_url(url: &Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return false;
    }
    let Some(host) = url.domain() else { return false };
    let host = host.to_ascii_lowercase();
    let Some(name) = host.strip_suffix(".ts.net") else { return false };
    if name.is_empty() || name.starts_with('.') || name.ends_with('.') {
        return false;
    }
    let token_ok = |t: &str| t.len() == 43 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    matches!(url.path().strip_prefix('/').map(|p| p.split('/').collect::<Vec<_>>()).as_deref(),
        Some(["canvas", "frame", token, "index.html"]) if token_ok(token))
}

/// Relay rule 3: the calling webview is a workbench, its window is that same
/// workbench, and its origin is the app origin. Otherwise `E_IPC_SENDER`.
///
/// Callers pass `webview.url()`, the webview's current URL, which can lag a
/// main-frame navigation (KAI-083 C16 run 3). Tauri 2.12.7 keeps the URL of
/// the frame that sent the call for its ACL only and gives commands no way to
/// read it, so the per-call origin gate is the ACL (no remote capability)
/// plus `workbench_may_navigate`. M13 section 9.3 rule 3 records the limit.
pub fn check_caller(webview_label: &str, window_label: &str, origin: &str, app_origins: &[String]) -> Result<(), IpcError> {
    if !is_workbench(webview_label) {
        return Err(IpcError::sender(format!("webview {webview_label:?} is not the workbench webview")));
    }
    if window_label != webview_label {
        return Err(IpcError::sender(format!("window {window_label:?} is not the window of workbench {webview_label:?}")));
    }
    if !is_app_origin(origin, app_origins) {
        return Err(IpcError::sender(format!("origin {origin:?} is not the app origin")));
    }
    Ok(())
}

/// Relay rule 3 for the KSP relay commands: the workbench (as `check_caller`)
/// or the compact queue webview `queue` in the `queue` window, on the app
/// origin. The relay then gives a queue connection the read-only allowlist.
pub fn check_relay_caller(webview_label: &str, window_label: &str, origin: &str, app_origins: &[String]) -> Result<Surface, IpcError> {
    if webview_label == QUEUE || window_label == QUEUE {
        if webview_label != QUEUE || window_label != QUEUE {
            return Err(IpcError::sender(format!("webview {webview_label:?} in window {window_label:?} is not the compact queue webview")));
        }
        if !is_app_origin(origin, app_origins) {
            return Err(IpcError::sender(format!("origin {origin:?} is not the app origin")));
        }
        return Ok(Surface::Queue);
    }
    check_caller(webview_label, window_label, origin, app_origins).map(|()| Surface::Workbench)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_relay_accepts_the_workbench_and_the_compact_queue_only() {
        let origin = bundled_origin();
        assert_eq!(check_relay_caller("workbench", "workbench", &origin, &bundled()), Ok(Surface::Workbench));
        assert_eq!(check_relay_caller("queue", "queue", &origin, &bundled()), Ok(Surface::Queue));
        for (webview, window) in [("queue", "workbench"), ("workbench", "queue"), ("preview", "queue"), ("queue", "preview"), ("preview", "workbench")] {
            let err = check_relay_caller(webview, window, &origin, &bundled()).unwrap_err();
            assert_eq!(err.code, E_IPC_SENDER, "{webview} in {window}");
        }
        assert!(check_relay_caller("queue", "queue", "https://example.com", &bundled()).is_err());
    }

    #[test]
    fn every_other_command_still_refuses_the_compact_queue() {
        let err = check_caller("queue", "queue", &bundled_origin(), &bundled()).unwrap_err();
        assert_eq!(err.code, E_IPC_SENDER);
    }

    fn bundled() -> Vec<String> {
        app_origins(false, None)
    }

    fn bundled_origin() -> String {
        bundled()[0].clone()
    }

    #[test]
    fn accepts_the_workbench_on_the_app_origin() {
        assert_eq!(check_caller("workbench", "workbench", &bundled_origin(), &bundled()), Ok(()));
    }

    #[test]
    fn refuses_another_webview_in_the_workbench_window() {
        // A child webview (the preview surface, section 9.4) calls from the
        // workbench window, so only the webview label tells it apart.
        let err = check_caller("preview", "workbench", &bundled_origin(), &bundled()).unwrap_err();
        assert_eq!(err.code, E_IPC_SENDER);
    }

    #[test]
    fn refuses_the_workbench_label_in_another_window() {
        let err = check_caller("workbench", "queue", &bundled_origin(), &bundled()).unwrap_err();
        assert_eq!(err.code, E_IPC_SENDER);
    }

    /// KAI-330: every workbench window may call, each only from its own window, and a label that
    /// only looks like one (it would match the capability's `workbench-*`) is refused here.
    #[test]
    fn accepts_numbered_workbench_windows_and_no_look_alike() {
        assert_eq!((1..=3).map(workbench_label).collect::<Vec<_>>(), ["workbench", "workbench-2", "workbench-3"]);
        for n in 1..=12 {
            let label = workbench_label(n);
            assert_eq!(check_caller(&label, &label, &bundled_origin(), &bundled()), Ok(()));
            assert_eq!(check_relay_caller(&label, &label, &bundled_origin(), &bundled()), Ok(Surface::Workbench));
            assert!(check_caller(&label, &label, "https://example.com", &bundled()).is_err());
        }
        for (webview, window) in [("workbench-2", "workbench"), ("workbench", "workbench-2"), ("workbench-3", "workbench-2"), ("preview-2", "workbench-2")] {
            assert_eq!(check_caller(webview, window, &bundled_origin(), &bundled()).unwrap_err().code, E_IPC_SENDER, "{webview} in {window}");
        }
        for label in
            ["workbench-", "workbench-0", "workbench-1", "workbench-02", "workbench-+2", "workbench-x", "workbench-2-3", "workbench2", "Workbench-2", ""]
        {
            assert!(!is_workbench(label), "{label}");
            assert!(check_caller(label, label, &bundled_origin(), &bundled()).is_err(), "{label}");
        }
    }

    #[test]
    fn refuses_a_remote_origin() {
        for origin in ["https://example.com", "http://localhost:5173", "null", ""] {
            let err = check_caller("workbench", "workbench", origin, &bundled()).unwrap_err();
            assert_eq!(err.code, E_IPC_SENDER, "{origin}");
        }
    }

    #[test]
    fn dev_accepts_only_the_dev_server_origin() {
        let dev_url = Url::parse("http://localhost:5173/").unwrap();
        let dev = app_origins(true, Some(&dev_url));
        assert_eq!(dev, vec!["http://localhost:5173".to_string()]);
        assert_eq!(check_caller("workbench", "workbench", "http://localhost:5173", &dev), Ok(()));
        assert!(check_caller("workbench", "workbench", "http://localhost:5174", &dev).is_err());
        assert!(check_caller("workbench", "workbench", &bundled_origin(), &dev).is_err());
        assert!(app_origins(true, None).is_empty());
    }

    /// The shipped tauri.conf.json, so the CSP tests read what the bundle uses.
    const TAURI_CONF: &str = include_str!("../tauri.conf.json");

    fn directives(csp: &str) -> Vec<(String, Vec<String>)> {
        csp.split(';')
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(|d| {
                let mut parts = d.split_whitespace().map(str::to_string);
                (parts.next().unwrap(), parts.collect())
            })
            .collect()
    }

    fn security_config() -> serde_json::Value {
        let conf: serde_json::Value = serde_json::from_str(TAURI_CONF).unwrap();
        conf["app"]["security"].clone()
    }

    #[test]
    fn csp_allows_no_inline_or_eval_script() {
        // M13 section 9.1: 'unsafe-eval' never; script-src stays 'self'. Only
        // style-src gains 'unsafe-inline', because xterm's DOM renderer writes
        // <style> elements and style attributes (KAI-075, 2026-11-23).
        let security = security_config();
        for key in ["csp", "devCsp"] {
            let csp = security[key].as_str().unwrap();
            assert!(!csp.contains("'unsafe-eval'"), "{key} allows eval: {csp}");
            assert!(!csp.contains("'wasm-unsafe-eval'"), "{key} allows wasm eval: {csp}");
            let list = directives(csp);
            let script = list.iter().find(|(name, _)| name == "script-src").expect("script-src set");
            assert_eq!(script.1, vec!["'self'"], "{key} script-src");
            for (name, sources) in &list {
                if name != "style-src" {
                    assert!(!sources.iter().any(|s| s == "'unsafe-inline'"), "{key} {name} allows inline");
                }
            }
        }
    }

    #[test]
    fn csp_matches_the_m13_baseline_except_inline_styles() {
        let expected = [
            ("default-src", vec!["'none'"]),
            ("script-src", vec!["'self'"]),
            ("connect-src", vec!["ipc:", "http://ipc.localhost"]),
            ("img-src", vec!["'self'", "data:"]),
            ("font-src", vec!["'self'"]),
            ("style-src", vec!["'self'", "'unsafe-inline'"]),
            ("base-uri", vec!["'none'"]),
            ("form-action", vec!["'none'"]),
            ("frame-ancestors", vec!["'none'"]),
        ];
        let security = security_config();
        for key in ["csp", "devCsp"] {
            let mut want: Vec<(String, Vec<String>)> = expected.iter().map(|(n, s)| ((*n).to_string(), s.iter().map(ToString::to_string).collect())).collect();
            if key == "devCsp" {
                // Dev adds only the Vite HMR socket.
                want[2].1.push("ws://localhost:5173".into());
            }
            assert_eq!(directives(security[key].as_str().unwrap()), want, "{key}");
        }
        // Tauri would add a style nonce, and a nonce makes WebKit ignore
        // 'unsafe-inline'. Only style-src opts out; scripts keep their hashes.
        assert_eq!(security["dangerousDisableAssetCspModification"], serde_json::json!(["style-src"]));
        // freezePrototype is on. Unpatched @xterm/xterm 6.0.0 threw at load
        // with Object.prototype frozen (its keycode namespace assigns
        // o.toString, the JS override mistake), so it was off by exception
        // (KAI-075 decision D1). KAI-082's pnpm patches (patches/@xterm__*.patch,
        // 1991d7f, merged d0366e8) use defineProperty instead, and all six
        // terminal jobs pass on WKWebView with the freeze on
        // (conformance/terminal/tauri/results/freeze-on/).
        assert_eq!(security["freezePrototype"], serde_json::json!(true));
        assert_eq!(security["assetProtocol"]["enable"], serde_json::json!(false));
    }

    #[test]
    fn workbench_webview_is_never_background_throttled() {
        // WebKit's default policy fully suspends a hidden or occluded webview
        // and may unload it after about 5 minutes. A suspended workbench stops
        // answering terminal queries, so sessions in it hang. KAI-056's M16
        // launch run, attempt 1: the hidden webview loaded, then never
        // answered (WebContent 0.0% CPU); with "disabled" the same run passed
        // (KAI-056 evidence tauri-2026-11-23/m16-launch-live-run.md). KAI-082
        // saw replies and mouse-vim jobs hang only on streams with terminal
        // queries in a hidden window. Cost: idle CPU while hidden, a perf
        // target rather than a gate, re-measured at outline 4.4.
        let conf: serde_json::Value = serde_json::from_str(TAURI_CONF).unwrap();
        let windows = conf["app"]["windows"].as_array().expect("app.windows");
        let workbench = windows.iter().find(|w| w["label"] == WORKBENCH).expect("workbench window");
        assert_eq!(workbench["backgroundThrottling"], serde_json::json!("disabled"));
        // Parsed the way Tauri parses it, so a misspelled policy fails here.
        use tauri::utils::config::{BackgroundThrottlingPolicy, WindowConfig};
        let parsed: WindowConfig = serde_json::from_value(workbench.clone()).unwrap();
        assert_eq!(parsed.background_throttling, Some(BackgroundThrottlingPolicy::Disabled));
    }

    #[test]
    fn workbench_navigation_stays_on_the_app_origin() {
        // Rule 3 reads webview.url(), which still showed the app origin while
        // a preview-origin document ran as the main frame and called a command
        // (KAI-083 C16 run 3). This guard keeps such a document from loading.
        let app = bundled();
        let page = |path: &str| Url::parse(&format!("{}{path}", bundled_origin())).unwrap();
        for path in ["", "/", "/index.html", "/a/b?x=1#y"] {
            assert!(workbench_may_navigate(&page(path), &app), "{path:?}");
        }
        for refused in [
            "preview://localhost/probe.html",
            "tauri://localhost.evil.example/",
            "tauri://other/",
            "tauri://localhost:8080/",
            "ipc://localhost/window_ready",
            "asset://localhost/etc/hosts",
            "https://example.com/",
            "http://localhost:5173/",
            "file:///Applications/Kairos.app/index.html",
            "about:blank",
            "about:srcdoc",
            "data:text/html,<script>1</script>",
            "blob:tauri://localhost/0b5c",
            "javascript:alert(1)",
        ] {
            assert!(!workbench_may_navigate(&Url::parse(refused).unwrap(), &app), "{refused}");
        }
        let dev_url = Url::parse("http://localhost:5173/").unwrap();
        let dev = app_origins(true, Some(&dev_url));
        assert!(workbench_may_navigate(&Url::parse("http://localhost:5173/src/main.tsx").unwrap(), &dev));
        for refused in ["http://localhost:5174/", "http://127.0.0.1:5173/", "ws://localhost:5173/", "tauri://localhost/"] {
            assert!(!workbench_may_navigate(&Url::parse(refused).unwrap(), &dev), "dev {refused}");
        }
        // The workbench window installs exactly this guard and no other.
        let lib = include_str!("lib.rs");
        assert_eq!(lib.matches(".on_navigation(").count(), 1, "one navigation guard in lib.rs");
        assert!(
            lib.contains(".on_navigation(move |url| security::workbench_may_navigate(url, &app_origins))"),
            "lib.rs must guard workbench navigation with security::workbench_may_navigate"
        );
        // KAI-119: both app windows go through that one guard.
        assert!(lib.contains("guarded(WebviewWindowBuilder::from_config(app, &config)?, shell.app_origins.clone())"), "every workbench window is guarded");
        assert!(
            lib.contains("WebviewWindowBuilder::new(app, QUEUE,") && lib.contains("guarded(builder, shell.app_origins.clone())"),
            "the compact queue window is guarded"
        );
        assert_eq!(lib.matches("WebviewWindowBuilder::").count(), 2, "every app window is built where the guard is checked");
    }

    #[test]
    fn origin_of_keeps_custom_schemes_and_ports() {
        let tauri = Url::parse("tauri://localhost/index.html").unwrap();
        assert_eq!(origin_of(&tauri), "tauri://localhost");
        let vite = Url::parse("http://localhost:5173/src/main.tsx?x=1").unwrap();
        assert_eq!(origin_of(&vite), "http://localhost:5173");
        let lookalike = Url::parse("tauri://localhost.evil.example/").unwrap();
        assert!(!is_app_origin(&origin_of(&lookalike), &bundled()));
    }

    #[test]
    fn mobile_navigation_allows_only_the_app_origin_and_srcdoc_frames() {
        let origins = app_origins(false, None);
        for allowed in ["tauri://localhost/index.html", "about:srcdoc"] {
            assert!(mobile_may_navigate(&Url::parse(allowed).unwrap(), &origins), "{allowed} must load");
        }
        for refused in ["about:blank", "about:srcdoc?x", "https://example.com/", "tauri://localhost.evil.example/", "data:text/html,x"] {
            assert!(!mobile_may_navigate(&Url::parse(refused).unwrap(), &origins), "{refused} must be refused");
        }
        // The desktop guard is unchanged: it still refuses srcdoc frames.
        assert!(!workbench_may_navigate(&Url::parse("about:srcdoc").unwrap(), &origins));
    }

    #[test]
    fn mobile_navigation_allows_the_gateway_canvas_frame_only() {
        let origins = app_origins(false, None);
        let token = "EXAMPLEexampleEXAMPLEexampleEXAMPLEexample0";
        for allowed in [
            format!("https://mac.tail1234.ts.net:8443/canvas/frame/{token}/index.html"),
            format!("https://mac.tail1234.ts.net/canvas/frame/{token}/index.html"),
            format!("https://MAC.Tail1234.TS.NET:8443/canvas/frame/{token}/index.html"),
        ] {
            assert!(mobile_may_navigate(&Url::parse(&allowed).unwrap(), &origins), "{allowed} must load");
        }
        for refused in [
            format!("http://mac.tail1234.ts.net:8443/canvas/frame/{token}/index.html"),
            format!("https://mac.tail1234.ts.net:8443/canvas/frame/{token}/index.html?x=1"),
            format!("https://mac.tail1234.ts.net:8443/canvas/frame/{token}/index.html#x"),
            format!("https://user@mac.tail1234.ts.net:8443/canvas/frame/{token}/index.html"),
            format!("https://mac.tail1234.ts.net:8443/canvas/frame/{token}/other.html"),
            format!("https://mac.tail1234.ts.net:8443/canvas/frame/{token}/index.html/x"),
            format!("https://mac.tail1234.ts.net:8443/canvas/b/{token}/"),
            format!("https://mac.tail1234.ts.net:8443/canvas/frame/{}/index.html", &token[1..]),
            format!("https://mac.tail1234.ts.net:8443/canvas/frame/{}!/index.html", &token[1..]),
            "https://mac.tail1234.ts.net:8443/".to_string(),
            format!("https://ts.net/canvas/frame/{token}/index.html"),
            format!("https://mac.ts.net.evil.example/canvas/frame/{token}/index.html"),
            format!("https://evil-ts.net/canvas/frame/{token}/index.html"),
            format!("https://100.64.0.1/canvas/frame/{token}/index.html"),
        ] {
            assert!(!mobile_may_navigate(&Url::parse(&refused).unwrap(), &origins), "{refused} must be refused");
        }
        // The desktop workbench never loads a gateway frame.
        let frame = Url::parse(&format!("https://mac.tail1234.ts.net:8443/canvas/frame/{token}/index.html")).unwrap();
        assert!(!workbench_may_navigate(&frame, &origins));
    }
}

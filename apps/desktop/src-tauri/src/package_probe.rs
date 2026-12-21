// Packaged-launch probe for the packaging drills (KAI-081): M13-C5, C8, C10,
// and the M13-C12 first-paint mark. Built only with the off-by-default `probe`
// cargo feature, like `lifecycle::probe` (KAI-079), and active only when
// KAIROS_PROBE_REPORT names a file.
//
// One launch: stage the bundled payload (U2) and ensure kairosd through the
// lifecycle functions unchanged; wait for the renderer's `window_ready`; run
// the security observations inside the workbench webview, which return through
// `probe_report` (KAIROS_PROBE_OUT); call one command from a second webview;
// try one navigation off the app origin; write one JSON report; exit. kairosd is
// never the app's child, so the exit stops no daemon.
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, Wry};

use crate::lifecycle::{daemon, probe::PROBE_OUT_ENV, staging, support};
use crate::security::{self, WORKBENCH};

pub const REPORT_ENV: &str = "KAIROS_PROBE_REPORT";
/// Set to 1 for timing runs: no staging, no units, so the account stays unchanged.
pub const NO_DAEMON_ENV: &str = "KAIROS_PROBE_NO_DAEMON";
const OTHER: &str = "probe-other";
const WAIT: Duration = Duration::from_secs(30);

/// The observations the workbench webview makes about itself. It reports
/// through `probe_report`, which only the workbench may call.
const WORKBENCH_SCRIPT: &str = r#"(async () => {
  const internals = window.__TAURI_INTERNALS__;
  const denied = async (cmd, args) => { try { await internals.invoke(cmd, args ?? {}); return { denied: false }; } catch (e) { return { denied: true, error: String(e) }; } };
  let cspBlocksEval = false;
  try { (0, eval)("1"); } catch (e) { cspBlocksEval = e instanceof EvalError || /unsafe-eval|Content Security Policy|EvalError/.test(String(e)); }
  let report;
  try {
    report = {
      kind: "workbench",
      origin: location.origin,
      cspBlocksEval,
      nodeGlobalsAbsent: typeof process === "undefined" && typeof require === "undefined" && typeof module === "undefined" && typeof Buffer === "undefined",
      tauriGlobalAbsent: typeof window.__TAURI__ === "undefined",
      prototypeFrozen: Object.isFrozen(Object.prototype),
      ungrantedPlugin: { updaterCheck: await denied("plugin:updater|check"), fsRead: await denied("plugin:fs|read_text_file", { path: "/etc/hosts" }), shellOpen: await denied("plugin:shell|open", { path: "https://example.com" }) },
      rust: await internals.invoke("security_report"),
    };
  } catch (e) {
    report = { kind: "workbench", error: String(e) };
  }
  await internals.invoke("probe_report", { report: JSON.stringify(report) });
})();"#;

/// A second webview on the app origin calls one Kairos command. It cannot call
/// `probe_report`, so it hands the outcome back in its URL fragment.
const OTHER_SCRIPT: &str = r#"(async () => {
  let outcome;
  try { await window.__TAURI_INTERNALS__.invoke("daemon_status"); outcome = "allowed"; } catch (e) { outcome = "denied:" + String(e); }
  location.hash = encodeURIComponent(outcome);
})();"#;

fn unix_ms(at: SystemTime) -> u128 {
    at.duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or_default()
}

fn wait_for<T>(limit: Duration, mut poll: impl FnMut() -> Option<T>) -> Option<T> {
    let until = Instant::now() + limit;
    loop {
        if let Some(value) = poll() {
            return Some(value);
        }
        if Instant::now() >= until {
            return None;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Starts the probe when KAIROS_PROBE_REPORT is set. `launched` is the
/// instant `run()` began, the same origin `window_ready` measures from.
pub fn start(app: &AppHandle<Wry>, launched: Instant) {
    let Some(report_path) = std::env::var_os(REPORT_ENV).filter(|v| !v.is_empty()).map(PathBuf::from) else {
        return;
    };
    let launched_at = SystemTime::now() - launched.elapsed();
    let app = app.clone();
    std::thread::spawn(move || {
        let report = run(&app, launched, launched_at);
        let text = serde_json::to_string_pretty(&report).unwrap_or_default();
        if let Err(error) = std::fs::write(&report_path, format!("{text}\n")) {
            eprintln!("kairos: probe could not write {}: {error}", report_path.display());
        }
        app.exit(0);
    });
}

fn run(app: &AppHandle<Wry>, launched: Instant, launched_at: SystemTime) -> Value {
    // M13 section 8 and U2, as daemon_ensure_started does them, plus explicit
    // staging at start so the drill sees U2 even while kairosd already answers.
    let payload = app.path().resource_dir().ok().map(|dir| dir.join("daemon")).filter(|dir| dir.join("manifest.json").is_file());
    let endpoint = support::endpoint();
    let no_daemon = std::env::var(NO_DAEMON_ENV).is_ok_and(|v| v == "1");
    let staged = payload.as_deref().filter(|dir| !no_daemon && staging::is_real_runtime_payload(dir)).map(|dir| {
        staging::stage_runtime(&staging::StageOptions {
            payload_dir: dir,
            support: &endpoint.layout.support,
            os: std::env::consts::OS,
            hooks: &staging::NoHooks,
        })
    });
    let daemon = (!no_daemon).then(|| {
        daemon::ensure_started(
            &endpoint,
            || daemon::starter_for(&endpoint, payload.as_deref(), support::coordinator_plist(), &staging::NoHooks),
            daemon::Timings::default(),
        )
    });

    let shell = app.state::<crate::Shell>();
    let first_paint = wait_for(WAIT, || shell.first_paint.get().copied());
    let webview = workbench_observations(app);
    let other_webview = other_webview_call(app);
    let navigation = navigation_refused(app);

    json!({
        "app": {
            "packaged": !tauri::is_dev(),
            "debugAssertions": cfg!(debug_assertions),
            "version": app.package_info().version.to_string(),
            "executable": std::env::current_exe().ok(),
            "resourceDir": app.path().resource_dir().ok(),
        },
        "timing": {
            // Names kept from the 0.3 probe so cold-start.mjs evaluate is
            // unchanged; "ready to show" is now the renderer's window_ready call.
            "launchedAt": unix_ms(launched_at),
            "readyToShowAt": first_paint.map(|d| unix_ms(launched_at + d)),
            "launchToReadyToShowMs": first_paint.map(|d| d.as_millis()),
        },
        "staging": staged,
        "stagingNote": "the probe stages at start (U2); the product stages inside daemon_ensure_started only when kairosd does not answer",
        "daemon": daemon,
        "support": endpoint.layout.support,
        "security": {
            "webview": webview,
            "otherWebview": other_webview,
            "navigation": navigation,
        },
        "elapsedMs": launched.elapsed().as_millis(),
    })
}

fn probe_lines(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path).unwrap_or_default().lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

fn workbench_observations(app: &AppHandle<Wry>) -> Value {
    let Some(out) = std::env::var_os(PROBE_OUT_ENV).filter(|v| !v.is_empty()).map(PathBuf::from) else {
        return json!({ "error": format!("{PROBE_OUT_ENV} is not set, so the webview cannot report") });
    };
    let Some(window) = app.get_webview_window(WORKBENCH) else {
        return json!({ "error": "no workbench window" });
    };
    if let Err(error) = window.eval(WORKBENCH_SCRIPT) {
        return json!({ "error": format!("eval failed: {error}") });
    }
    wait_for(WAIT, || probe_lines(&out).into_iter().find(|line| line["kind"] == "workbench"))
        .unwrap_or_else(|| json!({ "error": format!("no workbench report in {} within {} s", out.display(), WAIT.as_secs()) }))
}

fn other_webview_call(app: &AppHandle<Wry>) -> Value {
    // Hidden webviews are suspended by WebKit's default background throttling
    // (KAI-056, 2026-11-23), so this probe-only window turns it off.
    let window = match WebviewWindowBuilder::new(app, OTHER, WebviewUrl::App("index.html".into()))
        .visible(false)
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .build()
    {
        Ok(window) => window,
        Err(error) => return json!({ "error": format!("could not open {OTHER}: {error}") }),
    };
    // Let the page load before the script runs.
    let loaded = wait_for(WAIT, || window.url().ok().filter(|url| url.scheme() != "about"));
    std::thread::sleep(Duration::from_millis(500));
    if let Err(error) = window.eval(OTHER_SCRIPT) {
        return json!({ "error": format!("eval failed: {error}") });
    }
    let outcome = wait_for(WAIT, || window.url().ok().and_then(|url| url.fragment().map(str::to_string)).filter(|f| !f.is_empty()));
    let origin = loaded.as_ref().map(security::origin_of);
    let _ = window.destroy();
    let decoded = outcome.map(|f| percent_decode(&f));
    json!({
        "label": OTHER,
        "origin": origin,
        "outcome": decoded,
        "denied": decoded.as_deref().is_some_and(|o| o.starts_with("denied:")),
    })
}

/// Asks the workbench to leave the app origin, then reads where it is. The
/// target is a closed loopback port, so even a failed refusal sends nothing out.
fn navigation_refused(app: &AppHandle<Wry>) -> Value {
    let Some(window) = app.get_webview_window(WORKBENCH) else {
        return json!({ "error": "no workbench window" });
    };
    let before = window.url().ok().map(|url| security::origin_of(&url));
    let _ = window.eval(r#"location.href = "http://127.0.0.1:9/kairos-probe-navigation";"#);
    std::thread::sleep(Duration::from_millis(1500));
    let after = window.url().ok().map(|url| security::origin_of(&url));
    json!({ "before": before, "after": after, "refused": before.is_some() && before == after })
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(byte) = text.get(i + 1..i + 3).and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fragments_decode_and_malformed_escapes_pass_through() {
        assert_eq!(percent_decode("denied%3A%20not%20allowed"), "denied: not allowed");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
    }

    #[test]
    fn the_scripts_report_only_through_probe_report_and_the_fragment() {
        assert!(WORKBENCH_SCRIPT.contains("\"probe_report\""));
        assert!(OTHER_SCRIPT.contains("location.hash"));
        assert!(!OTHER_SCRIPT.contains("probe_report"), "the other webview has no grant for it");
    }
}

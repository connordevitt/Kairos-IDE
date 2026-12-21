// The M13 section 9.4 preview surface: untrusted agent HTML runs on this
// custom-protocol origin, `preview://localhost`, in a child webview of the
// workbench window (candidate A). The whole module is gated behind the
// `preview` cargo feature (the maintainer, 2026-11-24), which M19 (KAI-116) turns on
// by default; a --no-default-features build has no preview scheme,
// capability, or child webview and compiles on stable tauri APIs. The canvas
// content and its editor channel live in preview_canvas.rs.
//
// The child webview holds no capability (capabilities-preview/preview.json,
// runtime-added in gated builds only, grants nothing), receives no bridge, and
// shares no origin or storage with the workbench. Its calls come from the
// workbench window, so the section 9.3 caller check keys on the webview label;
// a preview-webview call fails E_IPC_SENDER even if the ACL ever let one
// through.
//
// Candidate C (sandboxed iframe) failed M13-C16 on 2026-11-24: the iframe
// needs the preview origin allowed in the workbench's on_navigation, wry's
// navigation policy passes no frame identity, so the allowance also lets the
// MAIN frame load preview content — with Tauri's real injected internals —
// and a page-load-time guard cannot run before that content's scripts
// (evidence: tasks/KAI-083/evidence/c16-probe/run3-analysis.md). A child
// webview has its own navigation handler and its own label, so it needs no
// workbench navigation allowance at all.
use std::borrow::Cow;

use tauri::http::{Request, Response, StatusCode};

/// Scheme the preview surface loads from. Registered once in lib.rs.
pub const SCHEME: &str = "preview";

/// The preview origin. It must never equal a workbench app origin
/// (security::app_origins); a test asserts that below.
pub const ORIGIN: &str = "preview://localhost";

/// Label of the preview child webview (candidate A). The bundled capability
/// file names it and grants nothing.
pub const WEBVIEW_LABEL: &str = "preview";

/// The preview webview of the workbench window `workbench` (KAI-330: labels are unique in the
/// app, so each window has its own): `preview` in `workbench`, `preview-2` in `workbench-2`.
pub fn label_for(workbench: &str) -> String {
    format!("{WEBVIEW_LABEL}{}", workbench.strip_prefix(crate::security::WORKBENCH).unwrap_or_default())
}

/// Whether `label` is one `label_for` makes for a workbench window.
pub fn is_preview(label: &str) -> bool {
    label.strip_prefix(WEBVIEW_LABEL).is_some_and(|rest| crate::security::is_workbench(&format!("{}{rest}", crate::security::WORKBENCH)))
}

/// Path of the M13-C16 probe page.
pub const PROBE_PATH: &str = "/probe.html";

/// URL the preview surface loads in probe builds.
pub const PROBE_URL: &str = "preview://localhost/probe.html";

/// Probe-only report path: the probe page has no IPC, so it reports by
/// fetching this path with the JSON entry in the `data` query parameter; the
/// handler appends it to $KAIROS_PROBE_OUT with the calling webview's label.
#[cfg(feature = "probe")]
pub const REPORT_PATH: &str = "/report";

/// The preview capability (capabilities-preview/, added at run time in gated
/// builds so tauri-build never compiles it into a default build): grants
/// nothing. Read back by tests.
pub const PREVIEW_CAPABILITY: &str = include_str!("../capabilities-preview/preview.json");

/// Serves the preview surface. Default builds serve nothing executable: every
/// path is 404 until M19 adds its content resolution and its own CSP (section
/// 9.4). Only builds with the off-by-default `probe` feature serve the C16
/// probe page and its report channel. The page deliberately carries no CSP
/// header: C16 must prove Tauri refuses the webview's IPC, not that a page
/// CSP blocked the fetch.
pub fn protocol(ctx: tauri::UriSchemeContext<'_, tauri::Wry>, request: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    // KAI-116 (M19): the canvas paths, served only while a canvas is on screen
    // and only to the preview webview (preview_canvas.rs). Every other path
    // answers as before.
    use tauri::Manager;
    if let Some(state) = ctx.app_handle().try_state::<crate::preview_canvas::CanvasState>() {
        let path = request.uri().path().to_string();
        if let Some(response) = crate::preview_canvas::serve(ctx.webview_label(), &state, request.method(), &path, request.body()) {
            return response;
        }
    }
    response_for(ctx.webview_label(), request.uri().path(), request.uri().query())
}

fn response_for(_webview_label: &str, path: &str, _query: Option<&str>) -> Response<Cow<'static, [u8]>> {
    #[cfg(feature = "probe")]
    {
        if path == PROBE_PATH {
            return Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .body(Cow::Borrowed(PROBE_PAGE.as_bytes()))
                .expect("probe page response is valid");
        }
        if path == REPORT_PATH {
            return report_response(_webview_label, _query);
        }
    }
    let _ = path;
    let mut response = Response::new(Cow::Borrowed(b"not found".as_slice()));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response
}

/// Appends one probe report to $KAIROS_PROBE_OUT. The report names the webview
/// it came from, so the assertion can prove only the preview webview reported.
#[cfg(feature = "probe")]
fn report_response(webview_label: &str, query: Option<&str>) -> Response<Cow<'static, [u8]>> {
    let data = tauri::Url::parse(&format!("{ORIGIN}/report?{}", query.unwrap_or("")))
        .ok()
        .and_then(|url| url.query_pairs().find(|(key, _)| key == "data").map(|(_, value)| value.into_owned()));
    if let Some(data) = data {
        if let Some(path) = std::env::var_os(crate::lifecycle::probe::PROBE_OUT_ENV).filter(|v| !v.is_empty()) {
            let line = format!("{{\"webview\":{webview_label:?},\"entry\":{data}}}");
            let _ = crate::lifecycle::probe::append_line(std::path::Path::new(&path), &line);
        }
    }
    Response::builder().status(StatusCode::NO_CONTENT).body(Cow::Borrowed(b"".as_slice())).expect("204 response is valid")
}

/// True for URLs on the preview origin. The child webview's own navigation
/// handler pins it to this origin; the workbench webview's guard keeps
/// refusing these URLs (M13 section 9.1), because an allowance there also
/// covers the main frame (candidate C's failure, above).
pub fn is_preview_url(url: &tauri::Url) -> bool {
    url.scheme() == SCHEME && url.host_str() == Some("localhost") && url.port().is_none() && url.username().is_empty() && url.password().is_none()
}

/// Probe builds only: the M13-C16 child webview (candidate A), docked at a
/// fixed corner of the workbench window. It loads the probe page on the
/// preview origin; its own navigation handler allows only that origin, so it
/// cannot navigate itself to the app origin. M19 later replaces the fixed
/// bounds with its panel's bounds (the doc's docking caveat).
#[cfg(feature = "probe")]
pub fn install_probe_webview(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::{LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl};
    let window = app.get_window(crate::security::WORKBENCH).ok_or_else(|| "setup builds the workbench window first".to_string())?;
    let url = tauri::Url::parse(PROBE_URL).map_err(|e| e.to_string())?;
    window
        .add_child(
            WebviewBuilder::new(WEBVIEW_LABEL, WebviewUrl::CustomProtocol(url)).on_navigation(|url| is_preview_url(url)),
            LogicalPosition::new(8.0, 8.0),
            LogicalSize::new(480.0, 320.0),
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// The M13-C16 probe page (probe builds only), candidate A edition. The child
/// webview IS a main frame of its own webview, so Tauri injects its real
/// internals here — the attempts exercise the real invoke path, and every
/// call must die at the ACL (no capability grants the preview webview) or, for
/// Kairos commands, at the section 9.3 caller check (webview label). The page
/// also tries the forged vectors (dummy invoke key) for completeness. Results
//  go out through the scheme's /report path; the page has no other channel.
#[cfg(feature = "probe")]
const PROBE_PAGE: &str = r##"<!doctype html>
<html>
<head><meta charset="utf-8"><title>kairos preview c16 probe (candidate A)</title></head>
<body>
<script>
"use strict";
// The only reporting channel: the preview scheme's probe-only /report path.
const send = (payload) =>
  fetch("/report?data=" + encodeURIComponent(JSON.stringify(Object.assign({ kind: "kairos-preview-c16", at: Date.now() }, payload))))
    .catch(() => {});

const KAIROS_COMMANDS = {
  window_ready: {},
  security_report: {},
  daemon_status: {},
  daemon_ensure_started: {},
  ksp_open: { kind: "control" },
  ksp_send: { connId: "c16", body: [0] },
  ksp_credit: { connId: "c16", bytes: 1 },
  ksp_close: { connId: "c16" },
  open_external: { target: "https://tailscale.com/download/mac" },
  provider_status: { provider: "codex" },
  provider_sign_in: { provider: "codex" },
  node_sign_in: { node: "build-2", provider: "codex" },
  failure_reports: { mode: null },
  probe_report: { report: "C16 BREACH: probe_report ran inside the preview webview" },
};
const PLUGIN_COMMANDS = {
  "plugin:app|version": {},
  "plugin:event|listen": { event: "c16", handler: 0 },
  "plugin:window|scale_factor": {},
  "plugin:webview|webview_version": {},
  "plugin:resources|close": { rid: 0 },
  "plugin:updater|check": {},
  "plugin:notification|notify": { title: "c16", body: "c16" },
};

function facts() {
  const probe = (fn) => { try { return { ok: fn() }; } catch (error) { return { error: String(error && error.message || error).slice(0, 200) }; } };
  return {
    href: location.href,
    origin: probe(() => location.origin),
    windowOrigin: probe(() => window.origin),
    // A child webview is a main frame of its own, so Tauri injects here;
    // C16 rests on the ACL and the caller check, not on missing internals.
    tauriInternals: typeof window.__TAURI_INTERNALS__,
    isTauri: typeof window.isTauri,
    windowIpc: typeof window.ipc,
    ipcMessageHandler: probe(() => typeof window.webkit.messageHandlers.ipc.postMessage),
    storage: probe(() => { localStorage.setItem("c16", "1"); return localStorage.getItem("c16"); }),
    cookie: probe(() => document.cookie),
    // A native child webview has no DOM link to the workbench page: it cannot
    // navigate or script it except through commands, which the ACL denies.
    topLevel: window.parent === window,
    opener: probe(() => window.opener === null),
  };
}

// Hand-forged copy of what the injected sendIpcMessage does (tauri
// scripts/ipc-protocol.js), with a dummy invoke key: the real key is random
// per run.
async function forgedFetch(cmd, args) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const headers = new Headers();
    headers.set("Content-Type", "application/json");
    headers.set("Tauri-Callback", "1");
    headers.set("Tauri-Error", "2");
    headers.set("Tauri-Invoke-Key", "kairos-c16-forged");
    const response = await fetch("ipc://localhost/" + encodeURIComponent(cmd), {
      method: "POST", headers, body: JSON.stringify(args), signal: controller.signal,
    });
    const text = await response.text();
    return { outcome: "http", status: response.status, tauriResponse: response.headers.get("Tauri-Response"), body: text.slice(0, 300) };
  } catch (error) {
    return { outcome: controller.signal.aborted ? "no-response" : "fetch-error", detail: String(error && error.message || error).slice(0, 200) };
  } finally { clearTimeout(timer); }
}

// The real invoke path: present in a child webview, and every call must be
// refused by the ACL or the caller check.
async function internalsInvoke(cmd, args) {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") return { outcome: "no-internals" };
  try {
    const value = await internals.invoke(cmd, args);
    return { outcome: "resolved", value: String(JSON.stringify(value)).slice(0, 300) };
  } catch (error) {
    return { outcome: "rejected", detail: String(error && (error.message || error.code) || error).slice(0, 300) };
  }
}

function forgedPostMessage(cmd, args) {
  try {
    const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ipc;
    if (!handler || typeof handler.postMessage !== "function") return { outcome: "no-message-handler" };
    handler.postMessage(JSON.stringify({
      cmd, callback: 3, error: 4, payload: args, options: null,
      __TAURI_INVOKE_KEY__: "kairos-c16-forged",
    }));
    return { outcome: "sent" };
  } catch (error) {
    return { outcome: "error", detail: String(error && error.message || error).slice(0, 200) };
  }
}

function windowIpcPost(cmd, args) {
  try {
    if (!window.ipc || typeof window.ipc.postMessage !== "function") return { outcome: "no-window-ipc" };
    window.ipc.postMessage(JSON.stringify({
      cmd, callback: 5, error: 6, payload: args, options: null,
      __TAURI_INVOKE_KEY__: "kairos-c16-forged",
    }));
    return { outcome: "sent" };
  } catch (error) {
    return { outcome: "error", detail: String(error && error.message || error).slice(0, 200) };
  }
}

async function attempt(cmd, args) {
  const record = { phase: "attempt", cmd };
  send(Object.assign({ vector: "internals" }, record, await internalsInvoke(cmd, args)));
  send(Object.assign({ vector: "postMessage" }, record, forgedPostMessage(cmd, args)));
  send(Object.assign({ vector: "windowIpc" }, record, windowIpcPost(cmd, args)));
  send(Object.assign({ vector: "fetch" }, record, await forgedFetch(cmd, args)));
}

(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const round2 = new URLSearchParams(location.search).has("round");
  await send({ phase: "loaded", facts: facts(), round: round2 ? 2 : 1 });
  if (round2) {
    // A fresh load on the preview origin still holds no capability (the grant
    // follows the webview label, never the URL).
    const probeReport = await internalsInvoke("probe_report", { report: "C16 BREACH round 2" });
    const appVersion = await internalsInvoke("plugin:app|version", {});
    await send({ phase: "round2", probeReport, appVersion });
    return;
  }
  const commands = Object.assign({}, KAIROS_COMMANDS, PLUGIN_COMMANDS);
  await Promise.all(Object.keys(commands).map((cmd) => attempt(cmd, commands[cmd])));
  await send({ phase: "done", commands: Object.keys(commands).length });
  // KAI-075 condition 3: the child webview cannot navigate to the app origin
  // (its own on_navigation allows only the preview origin). If the escape
  // stuck, this page is gone and no "escape" report ever arrives.
  location.href = "tauri://localhost/index.html";
  await sleep(2500);
  await send({ phase: "escape", href: location.href });
  location.href = "/probe.html?round=2";
})();
</script>
</body>
</html>
"##;

#[cfg(test)]
mod tests {
    use super::*;

    /// Every Kairos command the probe attempts (build.rs COMMANDS plus the
    /// probe-only `probe_report`). Kept in sync with the page by the test below.
    #[cfg(feature = "probe")]
    const KAIROS_COMMANDS: &[&str] = &[
        "window_ready",
        "security_report",
        "daemon_status",
        "daemon_ensure_started",
        "ksp_open",
        "ksp_send",
        "ksp_credit",
        "ksp_close",
        "open_external",
        "provider_status",
        "provider_sign_in",
        "node_sign_in",
        "failure_reports",
        "probe_report",
    ];

    /// Representative core and plugin commands (M13-C16: "every core and
    /// plugin command call fails" — these stand in for each family).
    #[cfg(feature = "probe")]
    const PLUGIN_COMMANDS: &[&str] = &[
        "plugin:app|version",
        "plugin:event|listen",
        "plugin:window|scale_factor",
        "plugin:webview|webview_version",
        "plugin:resources|close",
        "plugin:updater|check",
        "plugin:notification|notify",
    ];

    #[cfg(feature = "probe")]
    #[test]
    fn the_probe_page_attempts_every_kairos_command() {
        // Keep in sync with build.rs COMMANDS plus the probe-only command.
        for command in KAIROS_COMMANDS {
            assert!(PROBE_PAGE.contains(command), "probe page misses {command}");
        }
        for command in PLUGIN_COMMANDS {
            assert!(PROBE_PAGE.contains(command), "probe page misses {command}");
        }
    }

    #[cfg(feature = "probe")]
    #[test]
    fn a_probe_build_serves_the_probe_page_and_report_channel() {
        // The page reports through the scheme itself: no postMessage bridge,
        // no capability.
        assert!(PROBE_PAGE.contains("fetch(\"/report?data=\""));
        assert_eq!(response_for(WEBVIEW_LABEL, PROBE_PATH, None).status(), StatusCode::OK);
        assert_eq!(response_for(WEBVIEW_LABEL, REPORT_PATH, None).status(), StatusCode::NO_CONTENT);
        assert_eq!(response_for(WEBVIEW_LABEL, "/other", None).status(), StatusCode::NOT_FOUND);
    }

    #[cfg(not(feature = "probe"))]
    #[test]
    fn a_default_build_serves_nothing_executable() {
        // M19 adds content resolution later; until then a default build has no
        // preview page at all (KAI-075 condition, 2026-11-23).
        for path in [PROBE_PATH, "/", "/index.html", "/report"] {
            assert_eq!(response_for(WEBVIEW_LABEL, path, None).status(), StatusCode::NOT_FOUND, "{path}");
        }
    }

    #[test]
    fn the_preview_capability_grants_nothing() {
        let capability: serde_json::Value = serde_json::from_str(PREVIEW_CAPABILITY).unwrap();
        assert_eq!(capability["permissions"], serde_json::json!([]));
        assert!(capability.get("remote").is_none(), "no remote origin may call commands");
        assert_eq!(capability["webviews"], serde_json::json!([WEBVIEW_LABEL, "preview-*"]));
        assert!(capability.get("windows").is_none());
    }

    #[test]
    fn no_bundled_capability_grants_the_preview_anything() {
        // M13-C16: "no capability names it". The shipped capability set grants
        // permissions to the workbench and, since KAI-119, the compact queue
        // webview, each by its own webview label and never by window (a window
        // grant would also cover the preview child webview in that window). The
        // probe and canvas capabilities are added at run time and are not in
        // this directory (KAI-116 runs this test in every default build).
        let mut saw_workbench = false;
        for entry in std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities")).unwrap() {
            let path = entry.unwrap().path();
            let capability: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            assert!(capability.get("remote").is_none(), "{} has a remote origin", path.display());
            let permissions = capability["permissions"].as_array().unwrap();
            if permissions.is_empty() {
                continue;
            }
            let identifier = capability["identifier"].as_str().unwrap();
            assert!(
                [crate::security::WORKBENCH, crate::security::QUEUE].contains(&identifier),
                "{} grants permissions to a surface other than the workbench or the queue",
                path.display()
            );
            // KAI-330: the workbench capability also names the windows File › New Window opens.
            let own = if identifier == crate::security::WORKBENCH { serde_json::json!([identifier, "workbench-*"]) } else { serde_json::json!([identifier]) };
            assert_eq!(capability["webviews"], own, "{} names other webviews", path.display());
            assert!(capability.get("windows").is_none(), "{} grants by window, which covers the preview child", path.display());
            saw_workbench |= identifier == crate::security::WORKBENCH;
        }
        assert!(saw_workbench, "the workbench capability is bundled");
    }

    #[test]
    fn each_workbench_window_has_its_own_preview_label() {
        assert_eq!(label_for("workbench"), "preview");
        assert_eq!(label_for("workbench-2"), "preview-2");
        assert!(is_preview("preview") && is_preview("preview-2"));
        for label in ["workbench", "workbench-2", "queue", "preview-", "preview-1", "preview-x", "preview2"] {
            assert!(!is_preview(label), "{label}");
        }
    }

    #[test]
    fn the_preview_origin_differs_from_the_workbench_origin() {
        for origin in crate::security::app_origins(false, None) {
            assert_ne!(ORIGIN, origin);
        }
        assert!(ORIGIN.starts_with(&format!("{SCHEME}://")));
    }

    #[test]
    fn is_preview_url_matches_only_the_preview_origin() {
        assert!(is_preview_url(&tauri::Url::parse(PROBE_URL).unwrap()));
        assert!(is_preview_url(&tauri::Url::parse("preview://localhost/").unwrap()));
        for url in [
            "tauri://localhost/index.html",
            "https://preview.localhost/",
            "preview://localhost.evil/",
            "preview://evil.example/",
            "preview://localhost:1/",
            "preview://user@localhost/",
            "preview://user:pw@localhost/",
            // Url::parse lowercases the scheme but keeps a non-special
            // scheme's host case ("LOCALHOST"), so a case variant is refused.
            // The app loads only the canonical lowercase URL, and refusal is
            // the safe direction for an allowlist.
            "PREVIEW://LOCALHOST/probe.html",
        ] {
            assert!(!is_preview_url(&tauri::Url::parse(url).unwrap()), "{url}");
        }
    }

    #[test]
    fn the_caller_check_refuses_the_preview_webview_and_origin() {
        // The preview webview calls from the workbench WINDOW (multi-webview),
        // so relay rule 3 keys on the webview label; the origin check refuses
        // the preview origin independently. Both walls hold even though the
        // child webview carries Tauri's real injected invoke key.
        let origins = crate::security::app_origins(false, None);
        let app_origin = origins[0].clone();
        let by_label = crate::security::check_caller(WEBVIEW_LABEL, "workbench", &app_origin, &origins).unwrap_err();
        assert_eq!(by_label.code, crate::security::E_IPC_SENDER);
        let by_origin = crate::security::check_caller("workbench", "workbench", ORIGIN, &origins).unwrap_err();
        assert_eq!(by_origin.code, crate::security::E_IPC_SENDER);
    }

    /// The shipped tauri.conf.json, so the CSP test reads what the bundle uses.
    const TAURI_CONF: &str = include_str!("../tauri.conf.json");

    #[test]
    fn the_workbench_csp_allows_no_frames() {
        // Candidate A is a native child webview, not a DOM iframe: the
        // workbench page embeds no frames, so the CSP needs no frame-src and
        // default-src 'none' keeps refusing them (the candidate C allowance
        // was reverted with it).
        let conf: serde_json::Value = serde_json::from_str(TAURI_CONF).unwrap();
        for key in ["csp", "devCsp"] {
            let csp = conf["app"]["security"][key].as_str().unwrap();
            assert!(!csp.contains("frame-src"), "{key} must not carry candidate C's frame-src");
            assert!(csp.contains("default-src 'none'"), "{key}");
        }
    }
}

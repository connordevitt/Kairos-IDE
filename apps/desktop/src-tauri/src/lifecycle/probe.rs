// Test-only probe return path (WP14 launch smoke, KAI-056's CSP and terminal
// probe). It exists only in builds with the off-by-default cargo feature
// `probe`: a default build has no `probe_report` command, no app-manifest
// entry for it, and no permission or capability that grants it.
use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, Runtime, Webview};

use crate::security::IpcError;

/// File the probe appends to. Unset means `probe_report` does nothing.
pub const PROBE_OUT_ENV: &str = "KAIROS_PROBE_OUT";

/// The capability that grants `probe_report`, added at run time in probe builds only.
pub const PROBE_CAPABILITY: &str = include_str!("../../capabilities-probe/probe.json");

/// `1` injects the launch-smoke probe (`launch-probe.js`) into the workbench webview.
pub const PROBE_LAUNCH_ENV: &str = "KAIROS_PROBE_LAUNCH";

/// A LaunchAgent plist to use instead of the user's kairosd unit, so the launch
/// smoke starts a throwaway kairosd and never touches the real one.
pub const PROBE_LAUNCH_AGENT_ENV: &str = "KAIROS_PROBE_LAUNCH_AGENT";

/// The launch-smoke probe. It runs at document start, before the renderer's
/// scripts, as a plugin init script, so it needs no renderer code and no
/// dev server.
pub const LAUNCH_PROBE: &str = include_str!("launch-probe.js");

/// Probe-build startup: grant `probe_report`, and inject the launch probe when
/// asked. Runs in `setup` before the workbench window exists.
pub fn install<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    app.add_capability(PROBE_CAPABILITY)?;
    if std::env::var_os(PROBE_LAUNCH_ENV).is_some_and(|value| value == "1") {
        app.plugin(tauri::plugin::Builder::<R>::new("kairos-launch-probe").js_init_script(LAUNCH_PROBE).build())?;
    }
    Ok(())
}

/// The `KAIROS_PROBE_LAUNCH_AGENT` override, if set.
pub fn launch_agent_override() -> Option<PathBuf> {
    std::env::var_os(PROBE_LAUNCH_AGENT_ENV).filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// Appends one line to `$KAIROS_PROBE_OUT`. Line breaks in `report` become
/// spaces, so one call is always one line.
#[tauri::command]
pub fn probe_report(webview: Webview, report: String) -> Result<(), IpcError> {
    super::check_caller(&webview)?;
    match std::env::var_os(PROBE_OUT_ENV) {
        Some(path) if !path.is_empty() => {
            append_line(Path::new(&path), &report).map_err(|e| IpcError { code: "E_PROBE_WRITE", message: format!("cannot append to {PROBE_OUT_ENV}: {e}") })
        }
        _ => Ok(()),
    }
}

pub fn append_line(path: &Path, report: &str) -> std::io::Result<()> {
    let line = report.replace(['\r', '\n'], " ");
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(format!("{line}\n").as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_report_is_one_appended_line() {
        let path = std::env::temp_dir().join(format!("kairos-probe-{}.jsonl", std::process::id()));
        let _ = std::fs::remove_file(&path);
        append_line(&path, "{\"a\":1}").unwrap();
        append_line(&path, "{\"b\":\n2}").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"a\":1}\n{\"b\": 2}\n");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn the_launch_probe_reports_every_smoke_step_through_probe_report() {
        for step in ["second_window", "page", "security_report", "ungranted_plugin", "daemon_status", "daemon_ensure_started", "security_report_final", "done"]
        {
            assert!(LAUNCH_PROBE.contains(&format!("report(\"{step}\"")), "launch-probe.js lacks step {step}");
        }
        assert!(LAUNCH_PROBE.contains("invoke(\"probe_report\""));
    }

    #[test]
    fn the_probe_capability_grants_only_probe_report_to_the_workbench() {
        let capability: serde_json::Value = serde_json::from_str(PROBE_CAPABILITY).unwrap();
        assert_eq!(capability["permissions"], serde_json::json!(["allow-probe-report"]));
        assert_eq!(capability["webviews"], serde_json::json!(["workbench", "workbench-*"]));
        assert!(capability.get("remote").is_none());
    }
}

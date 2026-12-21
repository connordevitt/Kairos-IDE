// The Rust core's daemon lifecycle (M13 sections 5 to 8): where the per-user
// files live, and how the app finds or starts kairosd without owning it.
pub mod daemon;
#[cfg(feature = "probe")]
pub mod probe;
pub mod staging;
pub mod support;

use tauri::{Manager, Webview};

use crate::security::{self, IpcError};
use daemon::DaemonStatus;

/// Relay rule 3 (M13 section 9.3): only the workbench webview on the app origin.
pub(crate) fn check_caller(webview: &Webview) -> Result<(), IpcError> {
    let url = webview.url().map_err(|e| IpcError::sender(format!("caller URL unavailable: {e}")))?;
    let origins = security::app_origins(tauri::is_dev(), webview.config().build.dev_url.as_ref());
    security::check_caller(webview.label(), webview.window().label(), &security::origin_of(&url), &origins)
}

/// The kairosd LaunchAgent to start. Probe builds may point it at a throwaway
/// unit (`KAIROS_PROBE_LAUNCH_AGENT`) for the launch smoke.
fn coordinator_plist() -> std::path::PathBuf {
    #[cfg(feature = "probe")]
    if let Some(plist) = probe::launch_agent_override() {
        return plist;
    }
    support::coordinator_plist()
}

/// Blocking socket and process work runs off the async runtime's workers.
async fn blocking(work: impl FnOnce() -> DaemonStatus + Send + 'static) -> DaemonStatus {
    tauri::async_runtime::spawn_blocking(work).await.unwrap_or_else(|error| DaemonStatus {
        state: daemon::DaemonState::Failed,
        remediation: Some(format!("daemon lifecycle task failed: {error}")),
        hello: None,
        started_by: None,
        elapsed_ms: 0,
    })
}

/// M13 section 8 steps 1 and 2: probe kairosd with KSP `hello`. Starts nothing.
/// On Windows kairosd is a logon task that may not be up yet when the window opens (logon, an
/// update), so the window's first check starts it and waits, as Retry does. A Linux package has
/// installed no unit yet at its first launch, so there too (KAI-290).
#[tauri::command]
pub async fn daemon_status(webview: Webview) -> Result<DaemonStatus, IpcError> {
    #[cfg(any(windows, target_os = "linux"))]
    return daemon_ensure_started(webview).await;
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        check_caller(&webview)?;
        Ok(blocking(|| daemon::status(&support::endpoint())).await)
    }
}

/// M13 section 8 steps 1 to 5: probe, start the unit through the OS service
/// manager if nothing answers, then poll. kairosd is never the app's child.
#[tauri::command]
pub async fn daemon_ensure_started(webview: Webview) -> Result<DaemonStatus, IpcError> {
    check_caller(&webview)?;
    // A bundle carries its payload in `Resources/daemon` (tauri.conf.json
    // `bundle.resources`); a dev run has none and uses the CLI-installed unit.
    let payload = webview.path().resource_dir().ok().map(|dir| dir.join("daemon")).filter(|dir| dir.join("manifest.json").is_file());
    Ok(blocking(move || {
        // Every window asks. One start at a time: staging deletes the partial copies it finds, so a
        // second one would delete the first one's. The second then finds kairosd running.
        static STARTING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one = STARTING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let endpoint = support::endpoint();
        let find = || daemon::starter_for(&endpoint, payload.as_deref(), coordinator_plist(), &staging::NoHooks);
        daemon::ensure_started(&endpoint, find, daemon::Timings::default())
    })
    .await)
}

#[cfg(test)]
mod tests {
    /// What tauri-build resolved for this build: every permission it knows,
    /// and every capability it compiled in.
    const ACL: &str = include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json"));
    const CAPABILITIES: &str = include_str!(concat!(env!("OUT_DIR"), "/capabilities.json"));

    /// Both builds define every permission the workbench capability grants,
    /// so a probe build cannot silently drop a command from the app manifest.
    #[test]
    fn every_workbench_permission_is_in_the_app_manifest() {
        let permissions = crate::capability_permissions();
        assert!(permissions.len() >= 4, "{permissions:?}");
        for permission in permissions {
            assert!(ACL.contains(&format!("\"{permission}\"")), "{permission} is not in the app manifest");
        }
    }

    #[cfg(not(feature = "probe"))]
    #[test]
    fn a_default_build_has_no_probe_command_permission_or_capability() {
        assert!(ACL.contains("allow-daemon-status"), "the ACL file is the resolved app manifest");
        assert!(!ACL.contains("probe_report"), "probe_report is in the app manifest");
        assert!(!ACL.contains("allow-probe-report"), "allow-probe-report is defined");
        assert!(!CAPABILITIES.contains("probe"), "a probe capability is compiled in");
    }

    #[cfg(feature = "probe")]
    #[test]
    fn a_probe_build_defines_the_probe_permission() {
        assert!(ACL.contains("allow-probe-report"));
        // The probe capability is added at startup, never compiled in from capabilities/.
        assert!(!CAPABILITIES.contains("allow-probe-report"));
    }
}

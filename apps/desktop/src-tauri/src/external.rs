// `open_external` (KAI-094 strategy section 6.5): the Remote access panel's
// fix buttons open a Tailscale page or the Tailscale app. The webview has no
// shell or opener plugin (M13 section 9.1), so this command is the only way
// out, and it opens only the allowlist below through `/usr/bin/open`. No new
// crate: the URL is checked with the `url` parser Tauri already re-exports.
use tauri::{Url, Webview};

use crate::Shell;
use crate::security::IpcError;

/// Error code for a target outside the allowlist.
pub const E_IPC_DENIED: &str = "E_IPC_DENIED";
/// Error code for an allowlisted target that `open` failed to open.
pub const E_OPEN_FAILED: &str = "E_OPEN_FAILED";

const OPEN: &str = "/usr/bin/open";

/// The exact download page (check `tailscale_installed`).
const DOWNLOAD_URL: &str = "https://tailscale.com/download/mac";
/// Admin console pages live under this host and path prefix (checks `magicdns`, `https_certs`, `not_tagged`).
const ADMIN_HOST: &str = "login.tailscale.com";
const ADMIN_PREFIX: &str = "/admin/";
/// The Mac app's bundle IDs: Standalone (`macsys`) and App Store (`macos`).
const BUNDLES: &[&str] = &["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"];

/// KAI-191: the only screen address: `node.screen.open`'s tunnel on this Mac's loopback.
const SCREEN_PREFIX: &str = "vnc://127.0.0.1:";

/// What `/usr/bin/open` is asked to open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Url(String),
    Bundle(&'static str),
}

impl Target {
    /// The `open` arguments. A URL target always starts with `https://` or
    /// `vnc://`, so it can never be read as an option.
    pub fn args(&self) -> Vec<&str> {
        match self {
            Self::Url(url) => vec![url.as_str()],
            Self::Bundle(id) => vec!["-b", id],
        }
    }
}

fn denied(message: impl Into<String>) -> IpcError {
    IpcError { code: E_IPC_DENIED, message: message.into() }
}

/// True for exactly `vnc://127.0.0.1:<1024 to 65535>`: no user, path, query, or
/// other host. Digits only, with no sign or leading zero, so nothing else fits.
fn is_screen(target: &str) -> bool {
    target
        .strip_prefix(SCREEN_PREFIX)
        .is_some_and(|port| port.bytes().all(|b| b.is_ascii_digit()) && !port.starts_with('0') && port.parse::<u16>().is_ok_and(|p| p >= 1024))
}

/// Accepts only the strategy section 6.5 allowlist and a KAI-191 screen. The URL must parse and
/// re-serialize to exactly the input, so no encoding trick, userinfo, port,
/// query, or fragment can slip a different page past the prefix check.
pub fn parse_target(target: &str) -> Result<Target, IpcError> {
    if let Some(id) = BUNDLES.iter().find(|id| **id == target) {
        return Ok(Target::Bundle(id));
    }
    if target == DOWNLOAD_URL {
        return Ok(Target::Url(DOWNLOAD_URL.to_string()));
    }
    if is_screen(target) {
        return Ok(Target::Url(target.to_string()));
    }
    let url = Url::parse(target).map_err(|_| denied(format!("{target:?} is not an allowed target")))?;
    let page = url.path().strip_prefix(ADMIN_PREFIX);
    let allowed = url.as_str() == target
        && url.scheme() == "https"
        && url.host_str() == Some(ADMIN_HOST)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && page.is_some_and(|p| {
            !p.is_empty() && p.split('/').all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        });
    if allowed { Ok(Target::Url(target.to_string())) } else { Err(denied(format!("{target:?} is not an allowed target"))) }
}

/// Runs `/usr/bin/open` and waits for it; `open` returns once Launch
/// Services has the request, so this does not wait on the opened app.
pub fn open(target: &Target) -> Result<(), IpcError> {
    let output = std::process::Command::new(OPEN)
        .args(target.args())
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| IpcError { code: E_OPEN_FAILED, message: format!("{OPEN} did not start: {e}") })?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(IpcError { code: E_OPEN_FAILED, message: format!("{OPEN} exited {}: {}", output.status, stderr.trim()) })
    }
}

#[tauri::command]
pub async fn open_external(webview: Webview, shell: tauri::State<'_, Shell>, target: String) -> Result<(), IpcError> {
    shell.check(&webview)?;
    let target = parse_target(&target)?;
    tauri::async_runtime::spawn_blocking(move || open(&target))
        .await
        .map_err(|e| IpcError { code: E_OPEN_FAILED, message: format!("open task failed: {e}") })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_exactly_the_section_6_5_targets() {
        assert_eq!(parse_target("https://tailscale.com/download/mac").unwrap(), Target::Url("https://tailscale.com/download/mac".into()));
        for page in ["https://login.tailscale.com/admin/dns", "https://login.tailscale.com/admin/machines", "https://login.tailscale.com/admin/settings/keys"] {
            assert_eq!(parse_target(page).unwrap(), Target::Url(page.into()), "{page}");
        }
        assert_eq!(parse_target("io.tailscale.ipn.macsys").unwrap(), Target::Bundle("io.tailscale.ipn.macsys"));
        assert_eq!(parse_target("io.tailscale.ipn.macos").unwrap(), Target::Bundle("io.tailscale.ipn.macos"));
    }

    #[test]
    fn accepts_a_screen_tunnel_on_this_macs_loopback() {
        for target in ["vnc://127.0.0.1:1024", "vnc://127.0.0.1:5901", "vnc://127.0.0.1:52291", "vnc://127.0.0.1:65535"] {
            let parsed = parse_target(target).unwrap();
            assert_eq!(parsed, Target::Url(target.into()), "{target}");
            assert_eq!(parsed.args(), vec![target]);
        }
    }

    #[test]
    fn refuses_everything_else() {
        let refused = [
            "",
            "https://tailscale.com/download/mac/",
            "https://tailscale.com/download/mac?x=1",
            "https://tailscale.com/download",
            "http://login.tailscale.com/admin/dns",
            "https://login.tailscale.com/admin",
            "https://login.tailscale.com/admin/",
            "https://login.tailscale.com/admin//dns",
            "https://login.tailscale.com/admin/dns/",
            "https://login.tailscale.com/admin/../logout",
            "https://login.tailscale.com/admin/%2e%2e/logout",
            "https://login.tailscale.com/admin/dns?next=https://evil.example",
            "https://login.tailscale.com/admin/dns#x",
            "https://login.tailscale.com:443/admin/dns",
            "https://login.tailscale.com:8443/admin/dns",
            "https://user@login.tailscale.com/admin/dns",
            "https://login.tailscale.com.evil.example/admin/dns",
            "https://evil.example/https://login.tailscale.com/admin/dns",
            "https://LOGIN.tailscale.com/admin/dns",
            "https://login.tailscale.com/ADMIN/dns",
            " https://login.tailscale.com/admin/dns",
            "file:///Applications/Tailscale.app",
            "/Applications/Tailscale.app",
            "-a Terminal",
            "io.tailscale.ipn.macsys ",
            "io.tailscale.ipn",
            "com.apple.Terminal",
            "javascript:alert(1)",
            "vnc://127.0.0.1",
            "vnc://127.0.0.1:",
            "vnc://127.0.0.1:0",
            "vnc://127.0.0.1:1023",
            "vnc://127.0.0.1:65536",
            "vnc://127.0.0.1:118085",
            "vnc://127.0.0.1:05901",
            "vnc://127.0.0.1:+5901",
            "vnc://127.0.0.1:5901/",
            "vnc://127.0.0.1:5901/path",
            "vnc://127.0.0.1:5901?quality=low",
            "vnc://127.0.0.1:5901#x",
            "vnc://127.0.0.1:5901 ",
            " vnc://127.0.0.1:5901",
            "vnc://127.0.0.1:5901\n",
            "vnc://user@127.0.0.1:5901",
            "vnc://user:secret@127.0.0.1:5901",
            "vnc://127.0.0.1:5901@evil.example",
            "vnc://127.0.0.1:5901@evil.example:5901",
            "vnc://localhost:5901",
            "vnc://192.0.2.2:5901",
            "vnc://[::1]:5901",
            "vnc://127.1:5901",
            "vnc://0.0.0.0:5901",
            "VNC://127.0.0.1:5901",
            "ssh://127.0.0.1:5901",
            "https://127.0.0.1:5901",
        ];
        for target in refused {
            let err = parse_target(target).unwrap_err();
            assert_eq!(err.code, E_IPC_DENIED, "{target:?}");
        }
    }

    #[test]
    fn open_arguments_never_start_with_a_dash_except_the_bundle_flag() {
        assert_eq!(parse_target("https://login.tailscale.com/admin/dns").unwrap().args(), vec!["https://login.tailscale.com/admin/dns"]);
        assert_eq!(parse_target("io.tailscale.ipn.macos").unwrap().args(), vec!["-b", "io.tailscale.ipn.macos"]);
    }
}

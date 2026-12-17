// KAI-102 provider sign-in for the walkthrough (decision D1 option A; M13 section 9.3).
// Ported from Focus Queue's ProviderAccounts.swift. Two app commands, both on fixed scripts:
//
// - `provider_status { provider }` runs the CLI's own status command through the user's
//   login shell (`<shell> -lic`, so the profile sets PATH) and returns the raw exit code and
//   output. The renderer decides what the output means (walkthrough/accounts.ts).
// - `provider_sign_in { provider }` opens Terminal running the CLI's own login.
//
// The webview names only a provider from a closed set; no text it sends reaches a shell.
// `command X` bypasses aliases and shell functions (a `kimi --yolo` alias never runs).
// Windows: run_script and command_file are stubs (below), so their helpers go unused there.
#![cfg_attr(windows, allow(dead_code, unused_imports))]
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::Webview;

use crate::security::IpcError;

/// Focus Queue's status-check timeout: a slow shell profile reads as a failed check, never a hang.
const STATUS_TIMEOUT: Duration = Duration::from_secs(20);
/// Output kept per stream; the status commands print a few lines.
const OUTPUT_CAP: usize = 16 * 1024;
const E_INVALID_PROVIDER: &str = "E_INVALID_ARGUMENT";
const E_SIGN_IN: &str = "E_SIGN_IN_FAILED";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Claude,
    Codex,
    Kimi,
    Copilot,
    Gemini,
    Antigravity,
}

impl Provider {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "kimi" => Some(Self::Kimi),
            "copilot" => Some(Self::Copilot),
            "gemini" => Some(Self::Gemini),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }
    fn executable(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Kimi => "kimi",
            Self::Copilot => "copilot",
            Self::Gemini => "gemini",
            Self::Antigravity => "agy",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Kimi => "Kimi Code",
            Self::Copilot => "GitHub Copilot",
            Self::Gemini => "Gemini CLI",
            Self::Antigravity => "Antigravity",
        }
    }
    fn status_args(self) -> &'static str {
        match self {
            Self::Claude => "auth status",
            Self::Codex => "login status",
            Self::Kimi => "provider list",
            Self::Copilot | Self::Gemini => "--version",
            Self::Antigravity => "login --status",
        }
    }
    fn login_args(self) -> &'static str {
        match self {
            Self::Claude => "auth login",
            Self::Codex | Self::Kimi | Self::Copilot | Self::Antigravity => "login",
            // Gemini CLI 0.73.0 has no login command: its first interactive run asks how to sign in.
            Self::Gemini => "",
        }
    }
}

/// KAI-148: Copilot 1.0.121 has no login-status command. Its credential sources, in its own order
/// (`copilot login --help`, `/logout` help): a COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN
/// variable (a classic `ghp_` token is ignored by Copilot, so here too), a `copilot login` account
/// (listed under `loggedInUsers` in `$COPILOT_HOME/config.json` whether its token went to the
/// keychain or to that file; the keychain item's service is `copilot-cli`), then the GitHub CLI's
/// login. Each is checked for presence only: every command's output goes to /dev/null, grep only
/// answers yes or no, and the script prints one fixed marker, never a token or an account. Finding
/// a credential is not finding a Copilot plan; GitHub checks that when an agent starts.
pub const COPILOT_STATUS: &str = "command -v copilot >/dev/null 2>&1 || exit 127; \
command copilot --no-auto-update --version >/dev/null 2>&1 || exit 1; \
auth=none; for v in \"${COPILOT_GITHUB_TOKEN:-}\" \"${GH_TOKEN:-}\" \"${GITHUB_TOKEN:-}\"; do case \"$v\" in ''|ghp_*) ;; *) auth=token ;; esac; done; \
if [ \"$auth\" = none ]; then c=\"${COPILOT_HOME:-$HOME/.copilot}/config.json\"; \
if { [ -f \"$c\" ] && /usr/bin/tr -d ' \\t\\r\\n' < \"$c\" 2>/dev/null | /usr/bin/grep -q '\"loggedInUsers\":\\[{'; } || command security find-generic-password -s copilot-cli >/dev/null 2>&1; then auth=login; \
elif command -v gh >/dev/null 2>&1 && command gh auth token >/dev/null 2>&1; then auth=gh; fi; fi; \
printf 'kairos-copilot-auth=%s\\n' \"$auth\"";

/// KAI-218: Gemini CLI 0.73.0 has no login-status command either. Its credential sources, read from
/// its bundle (getAuthTypeFromEnv, findEnvFile, Storage.getOAuthCredsPath, OAuthCredentialStorage):
/// Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`) or an API key (`GEMINI_API_KEY`, or `GOOGLE_API_KEY`
/// for Vertex express) from its environment or its own `${GEMINI_CLI_HOME:-$HOME}/.gemini/.env`
/// ("envfile"), a key saved from its dialog (keychain service `gemini-cli-api-key`), a Google login
/// (`.gemini/oauth_creds.json`, or keychain service `gemini-cli-oauth`), then its encrypted file store
/// `gemini-credentials.json`, used when no keychain is available, which may hold either kind
/// ("stored"). Kairos starts agents in a fresh environment, so variables set only in the login shell
/// never reach one: they are reported as "shell", after every source an agent does see. Each is
/// checked for presence only: no file is read, every command's output goes to /dev/null, and the
/// script prints one fixed marker, never a key, a token or an account. Credentials found are not an
/// entitlement: Gemini CLI stopped serving personal Google accounts (free, AI Pro, Ultra) on
/// 2026-06-18, yet a refused Google sign-in still leaves `oauth_creds.json`, and Google checks access
/// when an agent starts.
pub const GEMINI_STATUS: &str = "command -v gemini >/dev/null 2>&1 || exit 127; \
command gemini --version >/dev/null 2>&1 || exit 1; \
g=\"${GEMINI_CLI_HOME:-$HOME}/.gemini\"; auth=none; \
if command security find-generic-password -s gemini-cli-api-key >/dev/null 2>&1; then auth=key; \
elif [ -f \"$g/.env\" ]; then auth=envfile; \
elif [ -f \"$g/oauth_creds.json\" ] || command security find-generic-password -s gemini-cli-oauth >/dev/null 2>&1; then auth=login; \
elif [ -f \"$g/gemini-credentials.json\" ]; then auth=stored; \
elif [ \"${GOOGLE_GENAI_USE_VERTEXAI:-}\" = true ] || [ -n \"${GEMINI_API_KEY:-}\" ] || [ -n \"${GOOGLE_API_KEY:-}\" ]; then auth=shell; fi; \
printf 'kairos-gemini-auth=%s\\n' \"$auth\"";

/// KAI-218: `agy login --status` (Antigravity CLI 1.5.30) exits 0 when signed in and 1 with "not signed
/// in" otherwise, without opening a browser. It also counts a GEMINI_API_KEY (with `modelProvider`) or
/// AGY_ADC_AUTH from its environment, but Kairos starts agents in a fresh environment that has neither,
/// so the check runs without them and answers for what an agent will see. A signed-in answer may name
/// the account, so the script prints one fixed marker instead; only another error's own text passes.
/// "setup": signed in, but the first-run setup (color scheme, then terms and data use) is unfinished;
/// every interactive start stops there until the user answers it, a Kairos agent's included. agy
/// records it in `cache/onboarding.json`, true for the kind of account that finished it.
pub const ANTIGRAVITY_STATUS: &str = "command -v agy >/dev/null 2>&1 || exit 127; \
out=$(command env -u GEMINI_API_KEY -u AGY_ADC_AUTH agy login --status 2>&1 </dev/null); rc=$?; \
if [ \"$rc\" -eq 0 ]; then if /usr/bin/grep -qi 'onboardingcomplete\": *true' \"$HOME/.gemini/antigravity-cli/cache/onboarding.json\" 2>/dev/null; then auth=login; else auth=setup; fi; else case \"$out\" in *'not signed in'*) auth=none ;; *) printf '%s\\n' \"$out\" >&2; exit 1 ;; esac; fi; \
printf 'kairos-antigravity-auth=%s\\n' \"$auth\"";

/// KAI-218: signs in unless already signed in, then opens agy for its first-run setup when that is
/// unfinished. Kairos never answers that setup: it holds Google's terms and a data-use choice that
/// starts ticked, so the window says so. It runs in an empty folder trusted for that run only, so no
/// folder of the user's is added to their trusted workspaces. Like the status check, it runs without
/// the variables an agent would not have.
const ANTIGRAVITY_LOGIN: &str = "\
agy_run() { command env -u GEMINI_API_KEY -u AGY_ADC_AUTH agy \"$@\"; }; \
agy_ready() { /usr/bin/grep -qi 'onboardingcomplete\": *true' \"$HOME/.gemini/antigravity-cli/cache/onboarding.json\" 2>/dev/null; }; \
rc=0; if ! agy_run login --status >/dev/null 2>&1; then \
printf '%s\\n' 'Your browser opens next. Choose your Google account; personal accounts (free, Google AI Pro or Ultra) work with Antigravity.'; \
agy_run login; rc=$?; fi; \
if [ \"$rc\" -eq 0 ] && ! agy_ready; then \
printf '\\n%s\\n' 'Signed in. Antigravity opens once more for its first-run setup: a color scheme, then its terms and data use. The box that lets Google use your interactions starts ticked; untick it if you do not want that. Choose Done, then type /quit. Press Return to continue.'; read _; \
d=$(/usr/bin/mktemp -d) && d=$(cd \"$d\" && pwd -P) && (cd \"$d\" && agy_run --settings \"{\\\"trustedWorkspaces\\\":[\\\"$d\\\"]}\"); rmdir \"$d\" 2>/dev/null; \
agy_ready || { printf '\\n%s\\n' 'The first-run setup is not finished, so agents cannot start yet. Click Finish setup in Kairos to try again. Press Return to close.'; read _; exit 1; }; fi; \
if [ \"$rc\" -eq 0 ]; then printf '\\n%s\\n' 'Signed in to Antigravity. Kairos updates by itself; you can close this window.'; \
else printf '\\n%s\\n' \"Sign-in to Antigravity did not finish (exit $rc). Press Return to close.\"; read _; fi; exit $rc";

/// Exit 127 when the CLI is not on the login PATH, so the renderer shows "not installed".
pub fn status_script(provider: Provider) -> String {
    let exe = provider.executable();
    if provider == Provider::Copilot {
        return COPILOT_STATUS.to_string();
    }
    if provider == Provider::Gemini {
        return GEMINI_STATUS.to_string();
    }
    if provider == Provider::Antigravity {
        return ANTIGRAVITY_STATUS.to_string();
    }
    format!("command -v {exe} >/dev/null 2>&1 || exit 127; command {exe} {}", provider.status_args())
}

/// The login a Terminal window runs. It reports the outcome in the window and waits for
/// Return on failure, so the user can read the error. The exit code lives in `rc`, never
/// `status`: zsh, the macOS default shell, makes `$status` read-only.
pub fn login_script(provider: Provider) -> String {
    let (exe, label) = (provider.executable(), provider.label());
    let missing = format!(
        "if ! command -v {exe} >/dev/null 2>&1; then printf '%s\\n' 'The {exe} CLI is not installed. Install {label}, then click Sign in again.'; \
         printf 'Press Return to close.'; read _; exit 127; fi; "
    );
    if provider == Provider::Antigravity {
        return missing + ANTIGRAVITY_LOGIN;
    }
    // KAI-218: Gemini CLI signs in from its own first-run dialog, so the window says what to pick and
    // that quitting Gemini ends the sign-in; quitting is no proof of a sign-in, so it never claims one.
    let (intro, success) = if provider == Provider::Gemini {
        (
            "printf '%s\\n' 'Gemini CLI opens next. Personal Google accounts (free, Google AI Pro or Ultra) can no longer sign in to Gemini CLI; Google moved them to Antigravity, which has its own Sign in button in Kairos. Choose a paid Gemini API key, Vertex AI, or Sign in with Google for a Code Assist Standard or Enterprise licence, then type /quit.'; ",
            "Gemini CLI closed. Kairos checks its credentials by itself; you can close this window.".to_string(),
        )
    } else {
        ("", format!("Signed in to {label}. Kairos updates by itself; you can close this window."))
    };
    format!(
        "{missing}{intro}command {exe} {login}; rc=$?; \
         if [ \"$rc\" -eq 0 ]; then printf '\\n%s\\n' '{success}'; \
         else printf '\\n%s\\n' \"Sign-in to {label} did not finish (exit $rc). Press Return to close.\"; read _; fi; exit $rc",
        login = provider.login_args(),
    )
}

/// Focus Queue's InteractiveAgentShell: the account's login shell, then $SHELL, then zsh.
/// Only an absolute zsh or bash is used, since the scripts are POSIX sh run with -lic.
pub fn login_shell(account_shell: Option<String>, env_shell: Option<String>) -> PathBuf {
    for candidate in [account_shell, env_shell].into_iter().flatten() {
        let path = Path::new(&candidate);
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if path.is_absolute() && (name == "zsh" || name == "bash") && path.is_file() {
            return path.to_path_buf();
        }
    }
    PathBuf::from("/bin/zsh")
}

#[cfg(windows)]
fn account_shell() -> Option<String> {
    None
}

#[cfg(unix)]
fn account_shell() -> Option<String> {
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    let mut buf = vec![0 as libc::c_char; 16 * 1024];
    // SAFETY: getpwuid_r (reentrant) fills `entry` with pointers into `buf`, which outlives
    // every read below; `found` is null when there is no entry.
    unsafe {
        let rc = libc::getpwuid_r(libc::getuid(), &mut entry, buf.as_mut_ptr(), buf.len(), &mut found);
        if rc != 0 || found.is_null() || entry.pw_shell.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr(entry.pw_shell).to_str().ok().map(str::to_string)
    }
}

fn shell() -> PathBuf {
    login_shell(account_shell(), std::env::var("SHELL").ok())
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StatusResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// Reads a pipe on its own thread. The result arrives on a channel, so a caller can stop
/// waiting when a stray process (a profile daemon, a CLI's native child) keeps the pipe open.
fn drain(mut pipe: impl Read + Send + 'static) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut buf = [0u8; 4096];
        while let Ok(n) = pipe.read(&mut buf) {
            if n == 0 {
                break;
            }
            let room = OUTPUT_CAP.saturating_sub(kept.len());
            kept.extend_from_slice(&buf[..n.min(room)]);
        }
        let _ = tx.send(String::from_utf8_lossy(&kept).into_owned());
    });
    rx
}

/// How long to wait for a pipe's last bytes after the shell ended.
const PIPE_GRACE: Duration = Duration::from_secs(2);

/// Runs `<shell> -lic <script>` with a deadline. Stdin is closed, so a CLI that prompts ends.
/// The shell leads its own process group, so a timeout kills the CLI and anything it started.
// ponytail: the walkthrough's sign-in checks are zsh scripts and its sign-in opens macOS
// Terminal; on Windows both report unsupported until they get PowerShell versions.
#[cfg(windows)]
pub fn run_script(_shell: &Path, _script: &str, _timeout: Duration) -> std::io::Result<StatusResult> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "provider sign-in checks are not on Windows yet"))
}

#[cfg(windows)]
fn command_file(_shell: &Path, _provider: Provider) -> std::io::Result<PathBuf> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "provider sign-in is not on Windows yet"))
}

#[cfg(unix)]
pub fn run_script(shell: &Path, script: &str, timeout: Duration) -> std::io::Result<StatusResult> {
    use std::os::unix::process::CommandExt;
    let mut child = Command::new(shell)
        .args(["-lic", script])
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let out = drain(child.stdout.take().expect("piped stdout"));
    let err = drain(child.stderr.take().expect("piped stderr"));
    let start = Instant::now();
    let (exit_code, timed_out) = loop {
        if let Some(status) = child.try_wait()? {
            break (status.code(), false);
        }
        if start.elapsed() >= timeout {
            // SAFETY: killpg on the group this child leads (process_group(0) made pgid = pid).
            unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
            let _ = child.kill();
            let _ = child.wait();
            break (None, true);
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    // A stray process can hold a pipe open after the shell ends; wait only a short grace.
    let collect = |rx: std::sync::mpsc::Receiver<String>| rx.recv_timeout(PIPE_GRACE).unwrap_or_default();
    Ok(StatusResult { exit_code, stdout: collect(out), stderr: collect(err), timed_out })
}

/// Writes the Terminal command file in a fresh 0700 directory: `open -a Terminal <file>` runs it.
#[cfg(unix)]
fn command_file(shell: &Path, provider: Provider) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("kairos-sign-in-{}-{nanos}", std::process::id()));
    std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let path = dir.join(format!("{}-sign-in.command", provider.executable()));
    // The file removes itself and its directory before the login starts, so no click leaves a trace.
    let body = format!(
        "#!/bin/sh\nrm -f \"$0\"; rmdir \"$(dirname \"$0\")\" 2>/dev/null\nexec {} -lic {}\n",
        sh_quote(&shell.to_string_lossy()),
        sh_quote(&login_script(provider)),
    );
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o700).open(&path)?;
    std::io::Write::write_all(&mut file, body.as_bytes())?;
    Ok(path)
}

/// Single-quotes a word for sh.
pub fn sh_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

fn parse(provider: &str) -> Result<Provider, IpcError> {
    Provider::parse(provider).ok_or_else(|| IpcError { code: E_INVALID_PROVIDER, message: format!("unknown provider {provider:?}") })
}

/// The CLI's status command, run through the login shell (KAI-102).
#[tauri::command]
pub async fn provider_status(webview: Webview, provider: String) -> Result<StatusResult, IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    let provider = parse(&provider)?;
    tauri::async_runtime::spawn_blocking(move || run_script(&shell(), &status_script(provider), STATUS_TIMEOUT))
        .await
        .map_err(|e| IpcError { code: E_SIGN_IN, message: format!("status task failed: {e}") })?
        .map_err(|e| IpcError { code: E_SIGN_IN, message: format!("could not run the login shell: {e}") })
}

/// Opens Terminal running the CLI's own login (KAI-102). Resolves once `open` handed it over.
#[tauri::command]
pub async fn provider_sign_in(webview: Webview, provider: String) -> Result<(), IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    let provider = parse(&provider)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let file = command_file(&shell(), provider).map_err(|e| format!("could not write the sign-in script: {e}"))?;
        let opened = run_with_deadline(Command::new("/usr/bin/open").args(["-a", "Terminal"]).arg(&file), Duration::from_secs(15))?;
        if opened { Ok(()) } else { Err("Terminal did not open.".to_string()) }
    })
    .await
    .map_err(|e| IpcError { code: E_SIGN_IN, message: format!("sign-in task failed: {e}") })?
    .map_err(|message| IpcError { code: E_SIGN_IN, message })
}

fn run_with_deadline(command: &mut Command, timeout: Duration) -> Result<bool, String> {
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|e| format!("could not run open: {e}"))?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok(status.success());
        }
        if start.elapsed() >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err("open timed out".to_string());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn providers_are_a_closed_set() {
        assert_eq!(Provider::parse("claude"), Some(Provider::Claude));
        assert_eq!(Provider::parse("codex"), Some(Provider::Codex));
        assert_eq!(Provider::parse("kimi"), Some(Provider::Kimi));
        assert_eq!(Provider::parse("copilot"), Some(Provider::Copilot));
        assert_eq!(Provider::parse("gemini"), Some(Provider::Gemini));
        assert_eq!(Provider::parse("antigravity"), Some(Provider::Antigravity));
        for bad in ["", "agy", "shell", "Gemini", "gemini; rm -rf ~", "claude; rm -rf ~", "Claude", "generic"] {
            assert_eq!(Provider::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn scripts_match_focus_queue() {
        assert_eq!(status_script(Provider::Claude), "command -v claude >/dev/null 2>&1 || exit 127; command claude auth status");
        assert_eq!(status_script(Provider::Codex), "command -v codex >/dev/null 2>&1 || exit 127; command codex login status");
        assert_eq!(status_script(Provider::Kimi), "command -v kimi >/dev/null 2>&1 || exit 127; command kimi provider list");
        assert!(login_script(Provider::Claude).contains("command claude auth login;"));
        assert!(login_script(Provider::Codex).contains("command codex login;"));
        assert!(login_script(Provider::Kimi).contains("command kimi login;"));
        assert!(login_script(Provider::Copilot).contains("command copilot login;"));
        let copilot = status_script(Provider::Copilot);
        assert!(copilot.contains("command copilot --no-auto-update --version >/dev/null 2>&1"));
        assert!(copilot.contains("kairos-copilot-auth=%s"));
        assert!(!copilot.contains("login status"));
        // Presence checks only: the keychain item's secret (-g, -w) and gh's account list are never read.
        assert!(copilot.contains("command security find-generic-password -s copilot-cli >/dev/null 2>&1"));
        assert!(copilot.contains("/usr/bin/grep -q"));
        assert!(copilot.contains("command gh auth token >/dev/null 2>&1"));
        assert!(!copilot.contains(" -w") && !copilot.contains(" -g") && !copilot.contains("gh auth status"));
        // KAI-218: Gemini's own first-run dialog signs in; its status names a credential source only.
        let gemini = status_script(Provider::Gemini);
        assert!(gemini.starts_with("command -v gemini >/dev/null 2>&1 || exit 127; command gemini --version >/dev/null 2>&1 || exit 1;"));
        assert!(gemini.contains("kairos-gemini-auth=%s"));
        assert!(gemini.contains("command security find-generic-password -s gemini-cli-oauth >/dev/null 2>&1"));
        assert!(gemini.contains("command security find-generic-password -s gemini-cli-api-key >/dev/null 2>&1"));
        // No credential file is ever opened: only `[ -f ]` tests its presence.
        assert!(!gemini.contains(" -w") && !gemini.contains(" -g") && !gemini.contains("cat ") && !gemini.contains("grep") && !gemini.contains("< "));
        let login = login_script(Provider::Gemini);
        assert!(login.contains("command gemini ; rc=$?"), "{login}");
        assert!(login.contains("type /quit") && !login.contains("Signed in to Gemini"), "{login}");
    }

    #[test]
    fn only_an_absolute_zsh_or_bash_is_used() {
        assert_eq!(login_shell(Some("/bin/bash".into()), None), PathBuf::from("/bin/bash"));
        assert_eq!(login_shell(Some("/usr/bin/fish".into()), Some("/bin/zsh".into())), PathBuf::from("/bin/zsh"));
        assert_eq!(login_shell(Some("zsh".into()), None), PathBuf::from("/bin/zsh"));
        assert_eq!(login_shell(None, None), PathBuf::from("/bin/zsh"));
    }

    #[test]
    fn quoting_survives_single_quotes() {
        assert_eq!(sh_quote("it's"), "'it'\\''s'");
        let out = Command::new("/bin/sh").args(["-c", &format!("printf %s {}", sh_quote(&login_script(Provider::Codex)))]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), login_script(Provider::Codex));
    }

    #[test]
    fn a_missing_cli_exits_127_and_output_is_captured() {
        // An interactive shell may print job-control notes on stderr, so only stdout is exact.
        let r = run_script(Path::new("/bin/zsh"), "command -v kairos-no-such-cli >/dev/null 2>&1 || exit 127", Duration::from_secs(10)).unwrap();
        assert_eq!((r.exit_code, r.stdout.as_str(), r.timed_out), (Some(127), "", false));
        let r = run_script(Path::new("/bin/zsh"), "echo out; echo err >&2; exit 3", Duration::from_secs(10)).unwrap();
        assert_eq!((r.exit_code, r.stdout.as_str()), (Some(3), "out\n"));
        assert!(r.stderr.contains("err\n"), "{:?}", r.stderr);
    }

    #[test]
    fn a_slow_check_times_out_instead_of_hanging() {
        let start = Instant::now();
        let r = run_script(Path::new("/bin/sh"), "sleep 30", Duration::from_millis(300)).unwrap();
        assert!(r.timed_out);
        assert_eq!(r.exit_code, None);
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_timeout_kills_grandchildren_that_hold_the_pipes() {
        // A CLI that starts a helper (codex's Node wrapper and its native binary): the helper is a
        // plain child in the shell's group and keeps stdout open. The group kill must end it.
        // Spawned through a non-interactive sh, since an interactive shell moves `&` jobs to
        // their own group, which no CLI does.
        let marker = std::env::temp_dir().join(format!("kairos-kai102-pg-{}", std::process::id()));
        let inner = format!("(sleep 30; touch {}) & sleep 30", sh_quote(&marker.to_string_lossy()));
        let script = format!("/bin/sh -c {}", sh_quote(&inner));
        let start = Instant::now();
        let r = run_script(Path::new("/bin/bash"), &script, Duration::from_millis(300)).unwrap();
        assert!(r.timed_out);
        assert!(start.elapsed() < Duration::from_secs(5), "never waits on a held pipe");
        std::thread::sleep(Duration::from_millis(200));
        let survivors = Command::new("/usr/bin/pgrep").args(["-f", &marker.to_string_lossy()]).output().unwrap();
        assert!(survivors.stdout.is_empty(), "the grandchild was killed with its group");
    }

    /// Runs `login_script` under zsh (the macOS default) with a stub CLI on PATH.
    fn run_login(provider: Provider, stub_exit: i32) -> (Option<i32>, String) {
        use std::os::unix::fs::PermissionsExt;
        // One folder per provider and exit code: tests run in parallel and each removes its own.
        let dir = std::env::temp_dir().join(format!("kairos-kai102-stub-{}-{}-{stub_exit}", std::process::id(), provider.executable()));
        std::fs::create_dir_all(&dir).unwrap();
        let stub = dir.join(provider.executable());
        std::fs::write(&stub, format!("#!/bin/sh\necho stub-login \"$@\"\nexit {stub_exit}\n")).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        let out = Command::new("/bin/zsh")
            .args(["-fic", &login_script(provider)])
            .env("PATH", format!("{}:/usr/bin:/bin", dir.display()))
            .stdin(Stdio::null())
            .output()
            .unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        (out.status.code(), format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)))
    }

    #[test]
    fn the_login_script_reports_success_and_failure_under_zsh() {
        let (code, text) = run_login(Provider::Claude, 0);
        assert_eq!(code, Some(0), "{text}");
        assert!(text.contains("stub-login auth login"), "{text}");
        assert!(text.contains("Signed in to Claude Code."), "{text}");
        assert!(!text.contains("read-only"), "{text}");
        let (code, text) = run_login(Provider::Codex, 3);
        assert_eq!(code, Some(3), "{text}");
        assert!(text.contains("Sign-in to Codex did not finish (exit 3)."), "{text}");
    }

    #[test]
    fn copilot_login_reports_its_own_outcome() {
        // KAI-148: the status check now finds the credential, so the window can say signed in.
        for code in [0, 3] {
            let (actual, text) = run_login(Provider::Copilot, code);
            assert_eq!(actual, Some(code));
            assert!(text.contains("stub-login login"));
            if code == 0 {
                assert!(text.contains("Signed in to GitHub Copilot. Kairos updates by itself"), "{text}");
            } else {
                assert!(text.contains("Sign-in to GitHub Copilot did not finish (exit 3)"), "{text}");
            }
        }
    }

    #[test]
    fn gemini_login_never_claims_a_sign_in() {
        for code in [0, 3] {
            let (actual, text) = run_login(Provider::Gemini, code);
            assert_eq!(actual, Some(code));
            assert!(text.contains("Gemini CLI opens next."), "{text}");
            assert!(text.contains("Personal Google accounts (free, Google AI Pro or Ultra) can no longer sign in"), "{text}");
            assert!(text.contains("stub-login"), "{text}");
            if code == 0 {
                assert!(text.contains("Gemini CLI closed. Kairos checks its credentials by itself"), "{text}");
            } else {
                assert!(text.contains("Sign-in to Gemini CLI did not finish (exit 3)"), "{text}");
            }
        }
    }

    /// A synthetic agy with its own HOME: `agy login` signs in unless `login_exit` is nonzero, and a
    /// plain run finishes the first-run setup when `finishes_setup`.
    struct FakeAgy(PathBuf);
    impl FakeAgy {
        fn new(name: &str, login_exit: i32, finishes_setup: bool) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let dir = std::env::temp_dir().join(format!("kairos-agy-{name}-{}", std::process::id()));
            std::fs::create_dir_all(dir.join(".gemini/antigravity-cli/cache")).unwrap();
            let setup = if finishes_setup { "printf '{\\n  \"consumerOnboardingComplete\": true\\n}' > \"$HOME/.gemini/antigravity-cli/cache/onboarding.json\"" } else { ":" };
            let body = format!(
                "#!/bin/sh\n[ -n \"$GEMINI_API_KEY$AGY_ADC_AUTH\" ] && {{ echo leaked; exit 0; }}\necho \"$*\" >> \"$HOME/calls\"\n\
                 if [ \"$*\" = 'login --status' ]; then [ -f \"$HOME/in\" ] && {{ echo 'Signed in as synthetic-private@example.com.'; exit 0; }}; echo \"Error: not signed in; run 'antigravity login' to sign in\" >&2; exit 1; fi\n\
                 if [ \"$1\" = login ]; then [ {login_exit} -eq 0 ] && touch \"$HOME/in\"; exit {login_exit}; fi\n\
                 pwd -P >> \"$HOME/calls\"; {setup}\n"
            );
            std::fs::write(dir.join("agy"), body).unwrap();
            std::fs::set_permissions(dir.join("agy"), std::fs::Permissions::from_mode(0o700)).unwrap();
            Self(dir)
        }
        fn run(&self, script: &str) -> (Option<i32>, String, String) {
            let out = Command::new("/bin/zsh")
                .args(["-fc", script])
                .env("PATH", format!("{}:/usr/bin:/bin", self.0.display()))
                .env("HOME", &self.0)
                .env("GEMINI_API_KEY", "synthetic-private-key")
                .env("AGY_ADC_AUTH", "true")
                .stdin(Stdio::null())
                .output()
                .unwrap();
            (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())
        }
        fn status(&self) -> (Option<i32>, String, String) {
            self.run(&status_script(Provider::Antigravity))
        }
        fn calls(&self) -> Vec<String> {
            let text = std::fs::read_to_string(self.0.join("calls")).unwrap_or_default();
            let _ = std::fs::remove_file(self.0.join("calls"));
            text.lines().map(str::to_string).collect()
        }
    }
    impl Drop for FakeAgy {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn antigravity_signs_in_then_finishes_its_setup() {
        let marker = |auth: &str| (Some(0), format!("kairos-antigravity-auth={auth}\n"), String::new());
        let agy = FakeAgy::new("ok", 0, true);
        // Shell-only API-key and ADC variables are dropped, and no account name is printed.
        assert_eq!(agy.status(), marker("none"));
        agy.calls();
        let (code, text, _) = agy.run(&login_script(Provider::Antigravity));
        assert_eq!(code, Some(0), "{text}");
        assert!(text.contains("Your browser opens next.") && text.contains("starts ticked"), "{text}");
        assert!(text.contains("Signed in to Antigravity.") && !text.contains("leaked"), "{text}");
        let calls = agy.calls();
        assert_eq!(calls[..2], ["login --status".to_string(), "login".to_string()]);
        // Setup ran in an empty folder, trusted for that run only and removed after.
        assert_eq!(calls[2], format!("--settings {{\"trustedWorkspaces\":[\"{}\"]}}", calls[3]));
        assert!(!Path::new(&calls[3]).exists());
        assert_eq!(agy.status(), marker("login"));
        agy.calls();
        // Signed in and set up: a second click neither signs in again nor reopens agy.
        assert_eq!(agy.run(&login_script(Provider::Antigravity)).0, Some(0));
        assert_eq!(agy.calls(), ["login --status"]);
    }

    #[test]
    fn antigravity_reports_a_failed_login_and_an_unfinished_setup() {
        let failed = FakeAgy::new("failed", 3, true);
        let (code, text, _) = failed.run(&login_script(Provider::Antigravity));
        assert_eq!(code, Some(3), "{text}");
        assert!(text.contains("Sign-in to Antigravity did not finish (exit 3)") && !text.contains("Signed in"), "{text}");
        let unfinished = FakeAgy::new("setup", 0, false);
        let (code, text, _) = unfinished.run(&login_script(Provider::Antigravity));
        assert_eq!(code, Some(1), "{text}");
        assert!(text.contains("first-run setup is not finished") && !text.contains("Signed in to Antigravity."), "{text}");
        assert_eq!(unfinished.status(), (Some(0), "kairos-antigravity-auth=setup\n".to_string(), String::new()));
        // Another error keeps its own text and fails the check.
        std::fs::write(unfinished.0.join("agy"), "#!/bin/sh\necho 'Error: synthetic failure' >&2; exit 1\n").unwrap();
        assert_eq!(unfinished.status(), (Some(1), String::new(), "Error: synthetic failure\n".to_string()));
    }

    /// Runs the Gemini status script with only `dir` on PATH, `dir/home` as HOME (never the developer's
    /// own), and no Gemini or Google variables except `vars`.
    fn gemini_status_in(dir: &Path, vars: &[(&str, &str)]) -> std::process::Output {
        let mut command = Command::new("/bin/zsh");
        command.args(["-fc", &status_script(Provider::Gemini)]).env("PATH", dir.as_os_str()).env("HOME", dir.join("home"));
        for name in ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GEMINI_CLI_HOME"] {
            command.env_remove(name);
        }
        for (name, value) in vars {
            command.env(name, value);
        }
        command.output().unwrap()
    }

    #[test]
    fn gemini_status_names_the_credential_source_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("kairos-gemini-status-{}", std::process::id()));
        let gemini_dir = dir.join("home").join(".gemini");
        std::fs::create_dir_all(&gemini_dir).unwrap();
        let marker = |out: &std::process::Output| String::from_utf8_lossy(&out.stdout).into_owned();
        // Installed, no credential anywhere (the keychain lookup fails): signed out.
        stub(&dir, "gemini", 0);
        stub(&dir, "security", 44);
        let out = gemini_status_in(&dir, &[]);
        assert_eq!((out.status.code(), marker(&out)), (Some(0), "kairos-gemini-auth=none\n".to_string()));
        assert!(out.stderr.is_empty());
        // Gemini's encrypted file store, then a Google login file, each found without being read.
        std::fs::write(gemini_dir.join("gemini-credentials.json"), "synthetic-private-store").unwrap();
        assert_eq!(marker(&gemini_status_in(&dir, &[])), "kairos-gemini-auth=stored\n");
        std::fs::write(gemini_dir.join("oauth_creds.json"), "{\"access_token\":\"synthetic-private-token\"}").unwrap();
        let out = gemini_status_in(&dir, &[]);
        assert_eq!(marker(&out), "kairos-gemini-auth=login\n");
        assert!(out.stderr.is_empty());
        // Gemini's own .env file comes before the login, found without being read.
        std::fs::write(gemini_dir.join(".env"), "GEMINI_API_KEY=synthetic-private-key\n").unwrap();
        let out = gemini_status_in(&dir, &[]);
        assert_eq!(marker(&out), "kairos-gemini-auth=envfile\n");
        assert!(out.stderr.is_empty());
        std::fs::remove_file(gemini_dir.join(".env")).unwrap();
        // Shell variables never reach an agent's fresh environment: a source an agent sees wins over them,
        assert_eq!(marker(&gemini_status_in(&dir, &[("GEMINI_API_KEY", "synthetic-private-key"), ("GOOGLE_GENAI_USE_VERTEXAI", "true")])), "kairos-gemini-auth=login\n");
        // and alone they are named as shell-only. An empty key and Vertex set to anything but true are nothing.
        std::fs::remove_file(gemini_dir.join("oauth_creds.json")).unwrap();
        std::fs::remove_file(gemini_dir.join("gemini-credentials.json")).unwrap();
        for vars in [[("GEMINI_API_KEY", "synthetic-private-key")], [("GOOGLE_API_KEY", "synthetic-private-key")], [("GOOGLE_GENAI_USE_VERTEXAI", "true")]] {
            let out = gemini_status_in(&dir, &vars);
            assert_eq!(marker(&out), "kairos-gemini-auth=shell\n", "{vars:?}");
            assert!(out.stderr.is_empty());
        }
        assert_eq!(marker(&gemini_status_in(&dir, &[("GEMINI_API_KEY", ""), ("GOOGLE_GENAI_USE_VERTEXAI", "false")])), "kairos-gemini-auth=none\n");
        // A keychain item (a saved API key) counts, still without its output.
        stub(&dir, "security", 0);
        let out = gemini_status_in(&dir, &[("GEMINI_API_KEY", "synthetic-private-key")]);
        assert_eq!(marker(&out), "kairos-gemini-auth=key\n");
        assert!(out.stderr.is_empty());
        // GEMINI_CLI_HOME moves Gemini's home, so its login file is looked for there.
        stub(&dir, "security", 44);
        let other = dir.join("other");
        std::fs::create_dir_all(other.join(".gemini")).unwrap();
        std::fs::write(other.join(".gemini").join("oauth_creds.json"), "{}").unwrap();
        assert_eq!(marker(&gemini_status_in(&dir, &[("GEMINI_CLI_HOME", other.to_str().unwrap())])), "kairos-gemini-auth=login\n");
        // A broken CLI fails the check; a missing one reads as not installed.
        stub(&dir, "gemini", 3);
        let out = gemini_status_in(&dir, &[("GEMINI_API_KEY", "synthetic-private-key")]);
        assert_eq!(out.status.code(), Some(1));
        assert!(out.stdout.is_empty() && out.stderr.is_empty());
        std::fs::remove_file(dir.join("gemini")).unwrap();
        let out = gemini_status_in(&dir, &[]);
        assert_eq!(out.status.code(), Some(127));
        assert!(out.stdout.is_empty() && out.stderr.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[ignore = "installed macOS Gemini probe; run only through pnpm run heavy"]
    fn gemini_installed_status_names_one_credential_source() {
        let result = run_script(&shell(), &status_script(Provider::Gemini), STATUS_TIMEOUT).unwrap();
        assert!(!result.timed_out);
        assert_eq!(result.exit_code, Some(0));
        let last = result.stdout.lines().last().unwrap_or("");
        assert!(["key", "envfile", "login", "stored", "shell", "none"].iter().any(|s| last == format!("kairos-gemini-auth={s}")), "{last}");
    }

    /// Runs the Copilot status script with only `dir` on PATH, `dir/home` as COPILOT_HOME (never the
    /// developer's own), and no token variables.
    fn copilot_status_in(dir: &Path, token: Option<(&str, &str)>) -> std::process::Output {
        let mut command = Command::new("/bin/zsh");
        command.args(["-fc", &status_script(Provider::Copilot)]).env("PATH", dir.as_os_str()).env("COPILOT_HOME", dir.join("home"));
        for name in ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] {
            command.env_remove(name);
        }
        if let Some((name, value)) = token {
            command.env(name, value);
        }
        command.output().unwrap()
    }

    fn stub(dir: &Path, name: &str, exit: i32) {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\necho synthetic-private-{name}-output\necho synthetic-private-{name}-error >&2\nexit {exit}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn copilot_status_names_the_credential_source_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("kairos-copilot-status-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = |out: &std::process::Output| String::from_utf8_lossy(&out.stdout).into_owned();
        // Installed, no credential anywhere: signed out.
        stub(&dir, "copilot", 0);
        let out = copilot_status_in(&dir, None);
        assert_eq!((out.status.code(), marker(&out)), (Some(0), "kairos-copilot-auth=none\n".to_string()));
        assert!(out.stderr.is_empty());
        // The GitHub CLI's login, then a copilot login keychain item, then a token: Copilot's own order.
        stub(&dir, "gh", 0);
        assert_eq!(marker(&copilot_status_in(&dir, None)), "kairos-copilot-auth=gh\n");
        stub(&dir, "security", 0);
        assert_eq!(marker(&copilot_status_in(&dir, None)), "kairos-copilot-auth=login\n");
        for name in ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] {
            let out = copilot_status_in(&dir, Some((name, "synthetic-private-token")));
            assert_eq!(marker(&out), "kairos-copilot-auth=token\n", "{name}");
            assert!(out.stderr.is_empty());
        }
        // A logged-out gh and a missing keychain item read as signed out, still without their output.
        stub(&dir, "gh", 1);
        stub(&dir, "security", 44);
        let out = copilot_status_in(&dir, Some(("GH_TOKEN", "")));
        assert_eq!(marker(&out), "kairos-copilot-auth=none\n");
        assert!(out.stderr.is_empty());
        // Copilot ignores a classic personal access token, so it is no sign-in here either.
        let out = copilot_status_in(&dir, Some(("GITHUB_TOKEN", "ghp_synthetic")));
        assert_eq!(marker(&out), "kairos-copilot-auth=none\n");
        // A copilot login account in config.json, whichever store holds its token; an empty list is none.
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("config.json"), "// This file is managed automatically.\n{\n  \"loggedInUsers\": [\n    { \"host\": \"https://github.com\", \"login\": \"synthetic-private-login\" }\n  ]\n}\n").unwrap();
        let out = copilot_status_in(&dir, None);
        assert_eq!(marker(&out), "kairos-copilot-auth=login\n");
        assert!(out.stderr.is_empty());
        std::fs::write(home.join("config.json"), "{\"loggedInUsers\": [], \"trustedFolders\": []}").unwrap();
        assert_eq!(marker(&copilot_status_in(&dir, None)), "kairos-copilot-auth=none\n");
        // A broken CLI fails the check; a missing one reads as not installed.
        stub(&dir, "copilot", 3);
        let out = copilot_status_in(&dir, Some(("GH_TOKEN", "synthetic-private-token")));
        assert_eq!(out.status.code(), Some(1));
        assert!(out.stdout.is_empty() && out.stderr.is_empty());
        std::fs::remove_file(dir.join("copilot")).unwrap();
        let out = copilot_status_in(&dir, None);
        assert_eq!(out.status.code(), Some(127));
        assert!(out.stdout.is_empty() && out.stderr.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[ignore = "installed macOS Copilot probe; run only through pnpm run heavy"]
    fn copilot_installed_status_names_one_credential_source() {
        let result = run_script(&shell(), &status_script(Provider::Copilot), STATUS_TIMEOUT).unwrap();
        assert!(!result.timed_out);
        assert_eq!(result.exit_code, Some(0));
        let last = result.stdout.lines().last().unwrap_or("");
        assert!(["token", "login", "gh", "none"].iter().any(|s| last == format!("kairos-copilot-auth={s}")), "{last}");
    }

    #[test]
    fn the_command_file_is_private_and_runs_the_login_script() {
        use std::os::unix::fs::PermissionsExt;
        let file = command_file(Path::new("/bin/zsh"), Provider::Kimi).unwrap();
        let dir_mode = std::fs::metadata(file.parent().unwrap()).unwrap().permissions().mode() & 0o777;
        let file_mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!((dir_mode, file_mode), (0o700, 0o700));
        let body = std::fs::read_to_string(&file).unwrap();
        assert!(body.starts_with("#!/bin/sh\nrm -f \"$0\"; rmdir \"$(dirname \"$0\")\" 2>/dev/null\nexec '/bin/zsh' -lic '"), "{body}");
        assert!(body.contains("command kimi login;"));
        // Running the file's first line removes the file and its directory.
        let first = body.lines().nth(1).unwrap();
        Command::new("/bin/sh").args(["-c", first, file.to_str().unwrap()]).status().unwrap();
        assert!(!file.exists() && !file.parent().unwrap().exists());
    }
}

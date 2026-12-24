// KAI-240: the walkthrough's sign-in on Windows. Same contract as accounts.rs: the webview names a
// provider from a closed set, the CLI runs its own fixed commands, and the renderer reads the result.
// Windows has no login shell; package managers install these CLIs as .cmd shims, which only cmd.exe
// starts, so every command line here is a fixed string run by cmd.exe.
use std::io::{Read, Write};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::accounts::{Provider, Reporter, StatusResult};

/// Runs a console program without flashing a console window (CREATE_NO_WINDOW).
const NO_WINDOW: u32 = 0x0800_0000;
const OUTPUT_CAP: u64 = 16 * 1024;

/// `line` is always one of this file's or accounts.rs's fixed command lines, never webview text.
fn run(line: &str, timeout: Duration) -> std::io::Result<StatusResult> {
    // /s with one outer pair of quotes: cmd strips that pair and runs the rest as written.
    let mut child = Command::new("cmd.exe")
        .raw_arg(format!("/d /s /c \"{line}\""))
        .creation_flags(NO_WINDOW)
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let drain = |pipe: Box<dyn Read + Send>| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut kept = Vec::new();
            let mut pipe = pipe;
            let _ = pipe.by_ref().take(OUTPUT_CAP).read_to_end(&mut kept);
            let _ = tx.send(String::from_utf8_lossy(&kept).into_owned());
            // Keep reading past the cap, so a talkative CLI never blocks on a full pipe.
            let _ = std::io::copy(&mut pipe, &mut std::io::sink());
        });
        rx
    };
    let out = drain(Box::new(child.stdout.take().expect("piped stdout")));
    let err = drain(Box::new(child.stderr.take().expect("piped stderr")));
    let start = Instant::now();
    let (exit_code, timed_out) = loop {
        if let Some(status) = child.try_wait()? {
            break (status.code(), false);
        }
        if start.elapsed() >= timeout {
            // The CLI is cmd.exe's child, so the whole tree goes.
            let _ = Command::new("taskkill.exe")
                .args(["/T", "/F", "/PID", &child.id().to_string()])
                .creation_flags(NO_WINDOW)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let _ = child.kill();
            let _ = child.wait();
            break (None, true);
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let collect = |rx: std::sync::mpsc::Receiver<String>| rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    Ok(StatusResult { exit_code, stdout: collect(out), stderr: collect(err), timed_out })
}

fn marker(provider: &str, auth: &str) -> StatusResult {
    StatusResult { exit_code: Some(0), stdout: format!("kairos-{provider}-auth={auth}\n"), stderr: String::new(), timed_out: false }
}

/// Exit 127 when the CLI is missing, as the login-shell scripts answer. Copilot and Gemini have no
/// status command and their credential stores are not read here, so both show as unverified.
pub fn status(provider: Provider, timeout: Duration) -> std::io::Result<StatusResult> {
    let exe = provider.executable();
    let found = run(&format!("where {exe}"), timeout)?;
    if found.timed_out {
        return Ok(found);
    }
    if found.exit_code != Some(0) {
        return Ok(StatusResult { exit_code: Some(127), stdout: String::new(), stderr: String::new(), timed_out: false });
    }
    let result = run(&format!("{exe} {}", provider.status_args()), timeout)?;
    Ok(match provider {
        _ if result.timed_out => result,
        Provider::Github => marker("github", github_auth(result.exit_code, &result.stderr)),
        Provider::Antigravity if result.exit_code == Some(0) => marker("antigravity", if antigravity_ready() { "login" } else { "setup" }),
        Provider::Antigravity if format!("{}{}", result.stdout, result.stderr).contains("not signed in") => marker("antigravity", "none"),
        // A version says nothing about the account; its text is not needed.
        Provider::Copilot | Provider::Gemini | Provider::OpenRouter | Provider::Grok | Provider::OpenCode | Provider::Cursor => {
            StatusResult { stdout: String::new(), stderr: String::new(), ..result }
        }
        _ => result,
    })
}

/// As GITHUB_STATUS: gh exits 4 when nobody is signed in, a refused sign-in answers HTTP 401, and
/// anything else means GitHub was not reached.
fn github_auth(exit_code: Option<i32>, stderr: &str) -> &'static str {
    match exit_code {
        Some(0) => "login",
        Some(4) => "none",
        _ if stderr.contains("HTTP 401") => "expired",
        _ => "offline",
    }
}

/// agy's first-run setup, as ANTIGRAVITY_STATUS reads it.
fn antigravity_ready() -> bool {
    let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) else { return false };
    let file = home.join(".gemini").join("antigravity-cli").join("cache").join("onboarding.json");
    std::fs::read_to_string(file).is_ok_and(|text| text.to_lowercase().replace(char::is_whitespace, "").contains("onboardingcomplete\":true"))
}

/// The sign-in window's script. It ends with `pause`, so the outcome stays readable, then removes itself.
pub fn sign_in_script(provider: Provider, reporter: Option<&Reporter>) -> String {
    let (exe, label, login) = (provider.executable(), provider.label(), provider.login_args());
    // In a batch file a literal % is written %%.
    let path = |p: &std::path::Path| p.to_string_lossy().replace('%', "%%");
    let report = match reporter {
        Some(r) if provider != Provider::Github => {
            format!("\"{}\" \"{}\" --stage sign-in-{} --exit-code %rc%\r\n", path(&r.node), path(&r.script), provider.id())
        }
        _ => String::new(),
    };
    let setup = if provider == Provider::Antigravity { "call agy\r\n" } else { "" };
    format!(
        "@echo off\r\nchcp 65001 >nul\r\ntitle Sign in to {label}\r\nset GH_TOKEN=\r\nset GITHUB_TOKEN=\r\n\
         where {exe} >nul 2>nul\r\nif errorlevel 1 goto missing\r\n\
         call {exe} {login}\r\nset rc=%errorlevel%\r\nif not %rc%==0 goto failed\r\n{setup}\
         echo.\r\necho {label} closed. Kairos checks the sign-in by itself; you can close this window.\r\ngoto done\r\n\
         :missing\r\necho The {exe} CLI is not installed. Install {label}, then click Sign in again.\r\ngoto done\r\n\
         :failed\r\necho.\r\necho Sign-in to {label} did not finish (exit %rc%).\r\n{report}\
         :done\r\npause\r\n(goto) 2>nul & del \"%~f0\"\r\n"
    )
}

/// Opens a console window running the CLI's own login.
pub fn open_sign_in(provider: Provider, reporter: Option<&Reporter>) -> Result<(), String> {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    // The user's own %TEMP%, which Windows keeps private to the account.
    let file = std::env::temp_dir().join(format!("kairos-sign-in-{}-{nanos}.cmd", std::process::id()));
    let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(&file).map_err(|e| format!("could not write the sign-in script: {e}"))?;
    out.write_all(sign_in_script(provider, reporter).as_bytes()).map_err(|e| format!("could not write the sign-in script: {e}"))?;
    drop(out);
    let status = Command::new("cmd.exe")
        .raw_arg(format!("/d /s /c \"start \"Kairos sign-in\" cmd.exe /d /c \"{}\"\"", file.display()))
        .creation_flags(NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("could not open a console window: {e}"))?;
    if status.success() { Ok(()) } else { Err("A console window did not open.".to_string()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_answers_map_to_markers() {
        assert_eq!(github_auth(Some(0), ""), "login");
        assert_eq!(github_auth(Some(4), "To get started with GitHub CLI, please run:  gh auth login"), "none");
        assert_eq!(github_auth(Some(1), "gh: Bad credentials (HTTP 401)"), "expired");
        assert_eq!(github_auth(Some(1), "error connecting to api.github.com"), "offline");
    }

    #[test]
    fn a_failed_sign_in_runs_the_reporter_and_github_never_does() {
        let reporter = Reporter { node: "C:\\100%\\node.exe".into(), script: "C:\\k\\report-failure.mjs".into() };
        let script = sign_in_script(Provider::Codex, Some(&reporter));
        assert!(script.contains("call codex login\r\n"), "{script}");
        assert!(script.contains("\"C:\\100%%\\node.exe\" \"C:\\k\\report-failure.mjs\" --stage sign-in-codex --exit-code %rc%\r\n"), "{script}");
        assert!(!sign_in_script(Provider::Github, Some(&reporter)).contains("--stage"));
        assert!(!sign_in_script(Provider::Claude, None).contains("--stage"));
    }

    #[test]
    fn a_missing_cli_reads_as_127_and_a_slow_one_times_out() {
        let result = run("where kairos-no-such-cli", Duration::from_secs(10)).unwrap();
        assert_ne!(result.exit_code, Some(0));
        let result = run("ping -n 30 127.0.0.1", Duration::from_millis(300)).unwrap();
        assert!(result.timed_out && result.exit_code.is_none());
    }
}

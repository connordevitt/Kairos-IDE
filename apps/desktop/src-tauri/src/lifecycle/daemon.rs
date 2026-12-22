// M13 section 8: the Rust core discovers or starts kairosd, and the daemon's
// lifetime stays independent. kairosd runs under launchd from a staged
// runtime, never as a child of the app, so quitting the app stops nothing
// (U8). Ported from `apps/desktop/src/main/daemon.ts`, with one fix: that file
// probed with the stub daemons' `{"op":"hello"}` line protocol, which the real
// kairosd never answers. This probe speaks KSP `hello` (M4 section 5).
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};

use super::support::{self, Endpoint};

/// KSP frame header: u32 body length (big-endian), frame type, flags, two
/// reserved bytes (M2 section 4, `packages/ksp/src/pty/codec.ts`).
const FRAME_HEADER: usize = 8;
const FRAME_CONTROL: u8 = 0x01;
const FRAME_BINARY: u8 = 0x02;
/// `LIMITS.max_control_body` and `max_binary_body` (`packages/ksp/src/pty/limits.ts`).
const MAX_CONTROL_BODY: usize = 262_144;
const MAX_BINARY_BODY: usize = 262_180;

/// The section 8 timings, unchanged from `daemon.ts`.
pub const FIRST_HELLO_TIMEOUT: Duration = Duration::from_millis(1000);
pub const POLL_HELLO_TIMEOUT: Duration = Duration::from_millis(500);
pub const POLL_INTERVAL: Duration = Duration::from_millis(100);
/// Windows starts kairosd through schtasks and PowerShell process lists, which take seconds before
/// kairosd itself starts.
#[cfg(not(windows))]
pub const START_DEADLINE: Duration = Duration::from_millis(5000);
#[cfg(windows)]
pub const START_DEADLINE: Duration = Duration::from_millis(30_000);
/// `kairos-services ensure` and each `launchctl` call get 10 s, as in `daemon.ts`.
const START_COMMAND_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DaemonState {
    Absent,
    Starting,
    Recovering,
    Ready,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StartedBy {
    AlreadyRunning,
    /// `<rt>/bin/kairos-services ensure` (section 8 step 3).
    KairosServices,
    /// launchd directly, through the CLI-installed unit (dev runtime).
    Launchd,
}

/// M13 section 9.3 `DaemonStatus`, plus the diagnostics `daemon.ts` returned.
/// It never carries the token.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub state: DaemonState,
    pub remediation: Option<String>,
    /// The kairosd `hello` response body. It holds no secret.
    pub hello: Option<Value>,
    pub started_by: Option<StartedBy>,
    pub elapsed_ms: u64,
}

/// What one `hello` attempt learned.
#[derive(Debug)]
pub enum Probe {
    /// kairosd accepted `hello`; the body is the response body.
    Accepted(Value),
    /// kairosd answered but refused (`E_AUTH`, `E_PROTOCOL_MAJOR`, ...).
    /// Starting a unit cannot fix this, so it is not "absent".
    Refused { code: String, message: String },
    /// Nothing answered: no socket, connection refused, timeout, or no token.
    Unreachable(String),
}

/// Section 8 steps 1 and 2: connect, send `hello` as role `desktop`, read the answer.
pub fn hello(endpoint: &Endpoint, timeout: Duration) -> Probe {
    let token = match support::read_token(endpoint) {
        Ok(token) => token,
        Err(error) => return Probe::Unreachable(format!("cannot read {}: {error}", endpoint.token_path.display())),
    };
    match hello_exchange(&endpoint.socket, &token, timeout) {
        Ok(response) => classify(response),
        Err(error) => Probe::Unreachable(format!("{}: {error}", endpoint.socket.display())),
    }
}

fn classify(response: Value) -> Probe {
    if response["ok"] == Value::Bool(true) {
        return Probe::Accepted(response.get("body").cloned().unwrap_or(Value::Null));
    }
    let error = &response["error"];
    Probe::Refused { code: error["code"].as_str().unwrap_or("E_UNKNOWN").to_string(), message: error["message"].as_str().unwrap_or("").to_string() }
}

/// The `hello` request body (M4 section 5.2, M13 section 9.3 relay rule 1).
pub fn hello_request(token: &str) -> Value {
    json!({
        "v": 1,
        "kind": "req",
        "id": "1",
        "type": "hello",
        "body": {
            "protocol": { "major": 1, "minor": 0 },
            "token": token,
            "role": "desktop",
            "capabilities": [],
            "client": { "name": "kairos-desktop", "version": env!("CARGO_PKG_VERSION") },
        },
    })
}

#[expect(clippy::expect_used, reason = "a serde_json::Value always serializes to a Vec")]
pub fn encode_control(message: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(message).expect("a JSON value serializes");
    let mut frame = Vec::with_capacity(FRAME_HEADER + body.len());
    frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
    frame.extend_from_slice(&[FRAME_CONTROL, 0, 0, 0]);
    frame.extend_from_slice(&body);
    frame
}

/// Reads frames until the response to request id "1". Binary frames and events are skipped.
pub fn read_response(stream: &mut impl Read) -> io::Result<Value> {
    loop {
        let mut header = [0u8; FRAME_HEADER];
        stream.read_exact(&mut header)?;
        let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let limit = match header[4] {
            FRAME_CONTROL => MAX_CONTROL_BODY,
            FRAME_BINARY => MAX_BINARY_BODY,
            other => return Err(invalid(format!("frame_type 0x{other:02x} is unknown"))),
        };
        if header[5] != 0 || header[6] != 0 || header[7] != 0 {
            return Err(invalid("frame flags or reserved bytes are nonzero".into()));
        }
        if length > limit {
            return Err(invalid(format!("body_length {length} exceeds {limit}")));
        }
        let mut body = vec![0u8; length];
        stream.read_exact(&mut body)?;
        if header[4] != FRAME_CONTROL {
            continue;
        }
        let message: Value = serde_json::from_slice(&body).map_err(|e| invalid(format!("control body is not JSON: {e}")))?;
        if message["kind"] == "res" && message["id"] == "1" {
            return Ok(message);
        }
    }
}

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(unix)]
fn hello_exchange(socket: &Path, token: &str, timeout: Duration) -> io::Result<Value> {
    use std::os::unix::net::UnixStream;
    let started = Instant::now();
    let mut stream = UnixStream::connect(socket)?;
    let remaining = || timeout.checked_sub(started.elapsed()).filter(|left| !left.is_zero()).ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "timeout"));
    stream.set_write_timeout(Some(remaining()?))?;
    stream.write_all(&encode_control(&hello_request(token)))?;
    // One deadline covers the whole answer: each read gets what is left of it.
    let mut reader = DeadlineReader { stream: &mut stream, remaining: &remaining };
    let response = read_response(&mut reader);
    let _ = stream.shutdown(std::net::Shutdown::Both);
    response
}

#[cfg(unix)]
struct DeadlineReader<'a, F: Fn() -> io::Result<Duration>> {
    stream: &'a mut std::os::unix::net::UnixStream,
    remaining: &'a F,
}

#[cfg(unix)]
impl<F: Fn() -> io::Result<Duration>> Read for DeadlineReader<'_, F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = (self.remaining)()?;
        // macOS refuses setsockopt with EINVAL once the peer has closed, even
        // with the answer still buffered. The earlier, longer timeout then
        // stays in force, and the deadline check above still ends the wait.
        let _ = self.stream.set_read_timeout(Some(left));
        self.stream.read(buf).map_err(|error| match error.kind() {
            io::ErrorKind::WouldBlock => io::Error::new(io::ErrorKind::TimedOut, "timeout"),
            _ => error,
        })
    }
}

#[cfg(windows)]
#[path = "daemon_windows.rs"]
mod windows;
#[cfg(windows)]
use windows::hello_exchange;

/// The status for a probe that kairosd answered, or the reason nothing answered.
fn answered(probe: Probe, started_by: Option<StartedBy>, started: Instant) -> Result<DaemonStatus, String> {
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match probe {
        Probe::Accepted(body) => {
            let state = if body["daemon_state"] == "recovering" { DaemonState::Recovering } else { DaemonState::Ready };
            Ok(DaemonStatus { state, remediation: None, hello: Some(body), started_by, elapsed_ms })
        }
        Probe::Refused { code, message } => {
            Ok(DaemonStatus { state: DaemonState::Failed, remediation: Some(refusal_remediation(&code, &message)), hello: None, started_by, elapsed_ms })
        }
        Probe::Unreachable(reason) => Err(reason),
    }
}

fn refusal_remediation(code: &str, message: &str) -> String {
    match code {
        // U7: a major mismatch refuses mutation with upgrade guidance; it never kills a daemon.
        "E_PROTOCOL_MAJOR" => format!("kairosd speaks another KSP major ({message}). Update Kairos or the installed runtime; kairosd keeps running."),
        "E_AUTH" => format!("kairosd refused the token in ksp.token ({code}). Restart the kairosd unit so it rewrites the token."),
        _ => format!("kairosd refused hello: {code}: {message}"),
    }
}

/// `daemon_status`: section 8 steps 1 and 2 only. It never starts anything.
pub fn status(endpoint: &Endpoint) -> DaemonStatus {
    let started = Instant::now();
    answered(hello(endpoint, FIRST_HELLO_TIMEOUT), Some(StartedBy::AlreadyRunning), started).unwrap_or_else(|reason| DaemonStatus {
        state: DaemonState::Absent,
        remediation: Some(format!("kairosd is not answering ({reason}). Call daemon_ensure_started.")),
        hello: None,
        started_by: None,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Starts the kairosd unit. The OS service manager starts kairosd, never the
/// app; a starter only asks it to and returns.
pub trait Starter {
    fn started_by(&self) -> StartedBy;
    fn start(&self) -> Result<(), String>;
}

/// The section 8 timings; tests shorten them, production uses `Default`.
#[derive(Debug, Clone, Copy)]
pub struct Timings {
    pub first_hello: Duration,
    pub poll_hello: Duration,
    pub poll_interval: Duration,
    pub deadline: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self { first_hello: FIRST_HELLO_TIMEOUT, poll_hello: POLL_HELLO_TIMEOUT, poll_interval: POLL_INTERVAL, deadline: START_DEADLINE }
    }
}

/// `daemon_ensure_started`: section 8 steps 1 to 5. `find_starter` runs only
/// when nothing answered, so a running kairosd never causes staging.
pub fn ensure_started(endpoint: &Endpoint, find_starter: impl FnOnce() -> Result<Box<dyn Starter>, String>, timings: Timings) -> DaemonStatus {
    let started = Instant::now();
    let failed = |remediation: String, started_by: Option<StartedBy>| DaemonStatus {
        state: DaemonState::Failed,
        remediation: Some(remediation),
        hello: None,
        started_by,
        elapsed_ms: started.elapsed().as_millis() as u64,
    };
    if let Ok(status) = answered(hello(endpoint, timings.first_hello), Some(StartedBy::AlreadyRunning), started) {
        return status;
    }
    let starter = match find_starter() {
        Ok(starter) => starter,
        Err(remediation) => return failed(remediation, None),
    };
    let by = starter.started_by();
    if let Err(error) = starter.start() {
        return failed(error, Some(by));
    }
    let mut last = String::new();
    #[cfg_attr(not(any(windows, target_os = "linux")), allow(unused_mut))]
    let mut recovering = None;
    while started.elapsed() < timings.deadline {
        std::thread::sleep(timings.poll_interval);
        match answered(hello(endpoint, timings.poll_hello), Some(by), started) {
            // A kairosd started just now answers "recovering" until its startup ends; the window
            // shows that state without asking again, so wait here for "ready" until the deadline.
            #[cfg(any(windows, target_os = "linux"))]
            Ok(status) if status.state == DaemonState::Recovering => recovering = Some(status),
            Ok(status) => return status,
            Err(reason) => last = reason,
        }
    }
    if let Some(status) = recovering {
        return status;
    }
    failed(
        format!(
            "kairosd did not answer on {} within {} ms ({last}); see {}",
            endpoint.socket.display(),
            timings.deadline.as_millis(),
            endpoint.layout.logs.display()
        ),
        Some(by),
    )
}

/// `ensure_started`, one at a time in this app, because every window asks. Staging deletes the
/// partial copies it finds, so a second start would delete the first one's. The second caller
/// waits, then finds kairosd running.
pub fn ensure_started_once(endpoint: &Endpoint, find_starter: impl FnOnce() -> Result<Box<dyn Starter>, String>, timings: Timings) -> DaemonStatus {
    static STARTING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = STARTING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    ensure_started(endpoint, find_starter, timings)
}

/// Picks how to start kairosd for this endpoint (section 8 step 3).
///
/// 1. A staged app runtime `<rt>` with `bin/kairos-services.js`: run its
///    `ensure` under the staged Node, as M13 section 8 says.
/// 2. Otherwise, on macOS, the CLI-installed LaunchAgent, through launchd
///    directly, which is what `kairos-services ensure` does there.
/// 3. Otherwise, elsewhere, `ensure` from the runtime that
///    `scripts/install-cli.mjs --from-checkout` installed (KAI-240).
pub fn find_starter(endpoint: &Endpoint, staged_rt: Option<&Path>, plist: PathBuf) -> Result<Box<dyn Starter>, String> {
    if let Some(rt) = staged_rt {
        let script = rt.join("bin").join("kairos-services.js");
        if script.is_file() {
            return Ok(Box::new(KairosServices { node: rt.join("node").join("bin").join("node"), script }));
        }
    }
    if cfg!(target_os = "macos") {
        return LaunchAgent::for_endpoint(endpoint, plist).map(|unit| -> Box<dyn Starter> { Box::new(unit) });
    }
    #[cfg(windows)]
    return windows::installed_services(endpoint).map(|services| -> Box<dyn Starter> { Box::new(services) });
    #[cfg(not(windows))]
    installed_services(endpoint, &support::coordinator_definitions(&endpoint.layout.support)).map(|services| -> Box<dyn Starter> { Box::new(services) })
}

/// `kairos-services` of the runtime a service definition names. Accepts only a
/// runtime inside this endpoint's support folder, so a test or drill with
/// `KAIROS_SUPPORT` never starts the user's kairosd.
pub fn installed_services(endpoint: &Endpoint, definitions: &[PathBuf]) -> Result<KairosServices, String> {
    let runtime = definitions
        .iter()
        .filter_map(|file| std::fs::read_to_string(file).ok())
        .find_map(|text| runtime_named_by(&text).filter(|rt| rt.starts_with(&endpoint.layout.runtime)));
    let services = runtime.map(|rt| KairosServices { node: rt.join("node").join("bin").join("node"), script: rt.join("bin").join("kairos-services.js") });
    services.filter(|found| found.script.is_file()).ok_or_else(|| {
        format!(
            "kairosd is not installed for this user under {}. From a clone of Kairos, run: node scripts/install-cli.mjs --from-checkout",
            endpoint.layout.support.display()
        )
    })
}

/// The runtime folder whose `kairosd/main.js` a systemd unit or JSON definition runs.
fn runtime_named_by(definition: &str) -> Option<PathBuf> {
    let main = definition.split('"').find(|part| part.ends_with("/kairosd/main.js"))?;
    // scripts/service-manager/systemd.mjs doubles systemd's two special characters.
    let main = main.replace("%%", "%").replace("$$", "$");
    Path::new(&main).parent()?.parent().map(Path::to_path_buf)
}

/// Section 8 step 3 for this app: stage the bundled payload when it is a real
/// runtime (U2, U3), then pick the starter. A stub payload (no
/// `source_commit`) is never staged or run: its `kairos-services` uses the
/// real launchd label and would replace the user's kairosd unit with a stub
/// (KAI-079 decision A). The payload move to the real runtime is KAI-081's.
pub fn starter_for(
    endpoint: &Endpoint,
    payload_dir: Option<&Path>,
    plist: PathBuf,
    hooks: &dyn super::staging::StageHooks,
) -> Result<Box<dyn Starter>, String> {
    use super::staging::{self, StageOptions, StageResult};
    let mut staged_rt = None;
    if let Some(payload) = payload_dir.filter(|dir| staging::is_real_runtime_payload(dir)) {
        let options = StageOptions { payload_dir: payload, support: &endpoint.layout.support, os: std::env::consts::OS, hooks };
        match staging::stage_runtime(&options) {
            StageResult::Present { rt, .. } | StageResult::Staged { rt, .. } => staged_rt = Some(rt),
            StageResult::Failed { step, error, .. } => {
                return Err(format!("staging the bundled runtime failed at {step:?}: {error}; the running version is untouched"));
            }
        }
    }
    find_starter(endpoint, staged_rt.as_deref(), plist)
}

pub struct KairosServices {
    pub node: PathBuf,
    pub script: PathBuf,
}

impl Starter for KairosServices {
    fn started_by(&self) -> StartedBy {
        StartedBy::KairosServices
    }
    fn start(&self) -> Result<(), String> {
        let mut command = Command::new(&self.node);
        command.arg(&self.script).arg("ensure");
        run_bounded(command).map_err(|out| format!("kairos-services ensure failed: {out}"))
    }
}

/// The kairosd LaunchAgent the CLI installed (M13 section 6.1).
#[derive(Debug)]
pub struct LaunchAgent {
    pub label: String,
    pub plist: PathBuf,
    /// The runtime the unit runs, read from its `ProgramArguments`.
    pub runtime: Option<PathBuf>,
}

impl LaunchAgent {
    /// Accepts the unit only when it serves this endpoint's support folder, so
    /// a test or drill with `KAIROS_SUPPORT` never starts the user's kairosd.
    pub fn for_endpoint(endpoint: &Endpoint, plist: PathBuf) -> Result<Self, String> {
        let text = std::fs::read_to_string(&plist).map_err(|_| {
            format!(
                "kairosd is not installed for this user: {} is missing. Install the CLI runtime from clean canonical main: pnpm run heavy --no-wait -- node scripts/install-cli.mjs --commit <main-sha>",
                plist.display()
            )
        })?;
        let args = program_arguments(&text);
        let serves = args.windows(2).find(|pair| pair[0] == "--support").map(|pair| PathBuf::from(&pair[1]));
        if serves.as_deref() != Some(endpoint.layout.support.as_path()) {
            return Err(format!(
                "the installed kairosd unit serves {}, not {}; it was not started",
                serves.map_or_else(|| "no --support folder".into(), |p| p.display().to_string()),
                endpoint.layout.support.display()
            ));
        }
        let runtime = args.iter().find(|arg| arg.ends_with("/kairosd/main.js")).and_then(|main| Path::new(main).parent()?.parent().map(Path::to_path_buf));
        let label = plist_label(&text).unwrap_or_else(|| support::COORDINATOR_LABEL.to_string());
        Ok(Self { label, plist, runtime })
    }

    fn target(&self) -> Result<String, String> {
        Ok(format!("gui/{}/{}", current_uid()?, self.label))
    }
}

impl Starter for LaunchAgent {
    fn started_by(&self) -> StartedBy {
        StartedBy::Launchd
    }
    fn start(&self) -> Result<(), String> {
        let target = self.target()?;
        let mut print = Command::new("/bin/launchctl");
        print.args(["print", &target]);
        let mut start = Command::new("/bin/launchctl");
        if run_bounded(print).is_ok() {
            // Loaded but not answering: start it now. Never `-k`; a running kairosd is never killed.
            start.args(["kickstart", &target]);
        } else {
            let domain = target.rsplit_once('/').map(|(domain, _)| domain.to_string()).unwrap_or_default();
            start.arg("bootstrap").arg(domain).arg(&self.plist);
        }
        run_bounded(start).map_err(|out| format!("launchctl could not start {}: {out}", self.label))
    }
}

/// The strings of a plist's `ProgramArguments` array, unescaped.
pub fn program_arguments(plist: &str) -> Vec<String> {
    let Some(start) = plist.find("<key>ProgramArguments</key>") else { return Vec::new() };
    let rest = &plist[start..];
    let Some(open) = rest.find("<array>") else { return Vec::new() };
    let Some(close) = rest.find("</array>") else { return Vec::new() };
    let mut out = Vec::new();
    let mut array = &rest[open + "<array>".len()..close];
    while let Some(begin) = array.find("<string>") {
        let after = &array[begin + "<string>".len()..];
        let Some(end) = after.find("</string>") else { break };
        out.push(after[..end].replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&"));
        array = &after[end + "</string>".len()..];
    }
    out
}

/// The plist's `Label` string.
fn plist_label(plist: &str) -> Option<String> {
    let rest = &plist[plist.find("<key>Label</key>")? + "<key>Label</key>".len()..];
    let begin = rest.find("<string>")? + "<string>".len();
    let end = rest.find("</string>")?;
    rest.get(begin..end).map(str::to_string)
}

fn current_uid() -> Result<u32, String> {
    let output = Command::new("/usr/bin/id").arg("-u").output().map_err(|e| format!("id -u: {e}"))?;
    String::from_utf8_lossy(&output.stdout).trim().parse().map_err(|e| format!("id -u: {e}"))
}

/// Runs a short-lived child with the 10 s bound. Ok on exit 0; otherwise its output.
fn run_bounded(mut command: Command) -> Result<(), String> {
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, windows::CREATE_NO_WINDOW);
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| format!("{command:?}: {e}"))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().map_err(|e| e.to_string())?;
                if status.success() {
                    return Ok(());
                }
                let text = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
                return Err(format!("{status}: {}", text.trim()));
            }
            Ok(None) if started.elapsed() >= START_COMMAND_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("timed out after {} ms", START_COMMAND_TIMEOUT.as_millis()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => return Err(error.to_string()),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::lifecycle::support::Layout;
    use std::os::unix::net::UnixListener;
    use std::sync::{Arc, Mutex};

    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A short support folder: macOS caps socket paths near 104 bytes.
    fn temp_support(name: &str) -> (Dir, Endpoint) {
        let dir = PathBuf::from(format!("/tmp/kd-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("run")).unwrap();
        std::fs::write(dir.join("run/ksp.token"), TOKEN).unwrap();
        let layout = Layout::for_support(&dir);
        let endpoint = Endpoint { socket: layout.run.join("ksp.sock"), token_path: layout.ksp_token.clone(), layout, support_overridden: true };
        (Dir(dir), endpoint)
    }

    fn read_request(stream: &mut impl Read) -> Value {
        let mut header = [0u8; 8];
        stream.read_exact(&mut header).unwrap();
        assert_eq!(&header[4..], &[FRAME_CONTROL, 0, 0, 0]);
        let mut body = vec![0u8; u32::from_be_bytes(header[..4].try_into().unwrap()) as usize];
        stream.read_exact(&mut body).unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    /// A fake kairosd that answers each connection with `answer(request)`.
    fn serve(socket: &Path, answer: impl Fn(&Value) -> Option<Value> + Send + 'static) -> Arc<Mutex<Vec<Value>>> {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let listener = UnixListener::bind(socket).unwrap();
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let request = read_request(&mut stream);
                log.lock().unwrap().push(request.clone());
                if let Some(response) = answer(&request) {
                    // An unrelated event first: the reader must skip it.
                    let _ = stream.write_all(&encode_control(&json!({"v":1,"kind":"evt","type":"x","body":{}})));
                    let _ = stream.write_all(&encode_control(&response));
                } else {
                    std::thread::sleep(Duration::from_millis(1500));
                }
            }
        });
        seen
    }

    fn ok(state: &str) -> impl Fn(&Value) -> Option<Value> {
        let state = state.to_string();
        move |request| Some(json!({"v":1,"kind":"res","id":request["id"],"type":"hello","ok":true,"body":{"daemon_state":state,"daemon_epoch":3}}))
    }

    #[test]
    fn hello_is_a_ksp_frame_with_role_desktop_and_the_token() {
        let frame = encode_control(&hello_request(TOKEN));
        let length = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
        assert_eq!(length, frame.len() - FRAME_HEADER);
        assert_eq!(&frame[4..8], &[0x01, 0, 0, 0]);
        let message: Value = serde_json::from_slice(&frame[8..]).unwrap();
        assert_eq!(message["kind"], "req");
        assert_eq!(message["type"], "hello");
        assert_eq!(message["body"]["role"], "desktop");
        assert_eq!(message["body"]["protocol"], json!({"major":1,"minor":0}));
        assert_eq!(message["body"]["token"], TOKEN);
    }

    #[test]
    fn status_reports_ready_from_a_ksp_hello() {
        let (_dir, endpoint) = temp_support("ready");
        let seen = serve(&endpoint.socket, ok("ready"));
        let status = status(&endpoint);
        assert_eq!(status.state, DaemonState::Ready, "{status:?}");
        assert_eq!(status.started_by, Some(StartedBy::AlreadyRunning));
        assert_eq!(status.hello.unwrap()["daemon_epoch"], 3);
        assert_eq!(seen.lock().unwrap()[0]["body"]["token"], TOKEN);
    }

    #[test]
    fn recovering_daemon_state_is_reported() {
        let (_dir, endpoint) = temp_support("recov");
        serve(&endpoint.socket, ok("recovering"));
        assert_eq!(status(&endpoint).state, DaemonState::Recovering);
    }

    #[test]
    fn a_refused_hello_fails_without_the_token_in_the_status() {
        let (_dir, endpoint) = temp_support("auth");
        serve(&endpoint.socket, |request| {
            Some(json!({"v":1,"kind":"res","id":request["id"],"type":"hello","ok":false,"error":{"code":"E_AUTH","message":"authentication failed"}}))
        });
        let status = status(&endpoint);
        assert_eq!(status.state, DaemonState::Failed);
        assert!(status.remediation.as_deref().unwrap().contains("E_AUTH"));
        assert!(!serde_json::to_string(&status).unwrap().contains(TOKEN));
    }

    #[test]
    fn no_socket_is_absent_and_status_never_starts_anything() {
        let (_dir, endpoint) = temp_support("absent");
        let status = status(&endpoint);
        assert_eq!(status.state, DaemonState::Absent);
        assert_eq!(status.started_by, None);
    }

    #[test]
    fn a_silent_daemon_times_out_as_unreachable() {
        let (_dir, endpoint) = temp_support("silent");
        serve(&endpoint.socket, |_| None);
        let started = Instant::now();
        assert!(matches!(hello(&endpoint, Duration::from_millis(200)), Probe::Unreachable(_)));
        assert!(started.elapsed() < Duration::from_millis(1000));
    }

    #[test]
    fn the_status_serializes_as_the_m13_shape() {
        let status = DaemonStatus { state: DaemonState::Ready, remediation: None, hello: None, started_by: Some(StartedBy::AlreadyRunning), elapsed_ms: 4 };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            json!({"state":"ready","remediation":null,"hello":null,"startedBy":"already-running","elapsedMs":4})
        );
    }

    struct FakeStarter {
        socket: PathBuf,
        fail: bool,
        calls: Arc<Mutex<u32>>,
    }

    impl Starter for FakeStarter {
        fn started_by(&self) -> StartedBy {
            StartedBy::Launchd
        }
        fn start(&self) -> Result<(), String> {
            *self.calls.lock().unwrap() += 1;
            if self.fail {
                return Err("launchctl could not start x".into());
            }
            let socket = self.socket.clone();
            // The daemon binds a little later, as launchd's would.
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(150));
                serve(&socket, ok("ready"));
            });
            Ok(())
        }
    }

    fn fast() -> Timings {
        Timings {
            first_hello: Duration::from_millis(200),
            poll_hello: Duration::from_millis(200),
            poll_interval: Duration::from_millis(20),
            deadline: Duration::from_millis(1500),
        }
    }

    #[test]
    fn a_stub_payload_is_never_staged_or_ensured() {
        let (dir, endpoint) = temp_support("stub");
        let payload = dir.0.join("payload");
        std::fs::create_dir_all(payload.join("bin")).unwrap();
        std::fs::write(payload.join("bin/kairos-services.js"), "stub").unwrap();
        let entry = json!({"path":"bin/kairos-services.js","sha256":"0".repeat(64),"bytes":4,"mode":"100644"});
        std::fs::write(payload.join("manifest.json"), json!({"version":"0.1.0","files":[entry]}).to_string()).unwrap();
        let no_plist = dir.0.join("no-such.plist");
        let starter = starter_for(&endpoint, Some(&payload), no_plist.clone(), &super::super::staging::NoHooks);
        // Not staged: no runtime folder; not ensured: no kairos-services starter.
        assert!(!endpoint.layout.runtime.exists());
        let remediation = starter.err().expect("a stub payload falls back to the CLI unit, which is missing here");
        assert!(remediation.contains("install-cli.mjs"), "{remediation}");
        // Through ensure_started too: nothing answers, nothing is staged or run.
        let status = ensure_started(&endpoint, || starter_for(&endpoint, Some(&payload), no_plist, &super::super::staging::NoHooks), fast());
        assert_eq!((status.state, status.started_by), (DaemonState::Failed, None));
        assert!(!endpoint.layout.runtime.exists());
    }

    #[test]
    fn a_real_payload_is_staged_and_its_kairos_services_starts_kairosd() {
        let (dir, endpoint) = temp_support("real");
        let payload = dir.0.join("payload");
        std::fs::create_dir_all(payload.join("bin")).unwrap();
        std::fs::write(payload.join("bin/kairos-services.js"), "real").unwrap();
        let digest = super::super::staging::sha256_file(&payload.join("bin/kairos-services.js")).unwrap();
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            format!("{:o}", std::fs::metadata(payload.join("bin/kairos-services.js")).unwrap().permissions().mode())
        };
        let entry = json!({"path":"bin/kairos-services.js","sha256":digest,"bytes":4,"mode":mode});
        let manifest = json!({"version":"cli-abc","source_commit":"a".repeat(40),"files":[entry]});
        std::fs::write(payload.join("manifest.json"), manifest.to_string()).unwrap();
        let starter = starter_for(&endpoint, Some(&payload), dir.0.join("no-such.plist"), &super::super::staging::NoHooks).unwrap();
        assert_eq!(starter.started_by(), StartedBy::KairosServices);
        assert!(endpoint.layout.runtime.join("cli-abc/bin/kairos-services.js").is_file());
    }

    #[test]
    fn an_installed_runtime_is_found_from_its_service_definition_only_under_this_support() {
        let (dir, endpoint) = temp_support("unit");
        let rt = endpoint.layout.runtime.join("cli-abc");
        std::fs::create_dir_all(rt.join("bin")).unwrap();
        std::fs::write(rt.join("bin/kairos-services.js"), "services").unwrap();
        let unit = dir.0.join("kairosd.service");
        let missing = dir.0.join("missing.service");
        std::fs::write(&unit, format!("[Service]\nExecStart=\"{0}/node/bin/node\" \"{0}/kairosd/main.js\" \"--support\" \"x\"\n", rt.display())).unwrap();
        let found = installed_services(&endpoint, &[missing.clone(), unit.clone()]).unwrap();
        assert_eq!((found.node, found.script), (rt.join("node/bin/node"), rt.join("bin/kairos-services.js")));
        std::fs::write(&unit, "ExecStart=\"/other/node/bin/node\" \"/other/kairosd/main.js\"\n").unwrap();
        assert!(installed_services(&endpoint, &[missing, unit]).err().unwrap().contains("--from-checkout"));
    }

    #[test]
    fn ensure_uses_a_running_daemon_without_starting_one() {
        let (_dir, endpoint) = temp_support("running");
        serve(&endpoint.socket, ok("ready"));
        let calls = Arc::new(Mutex::new(0));
        let starter = FakeStarter { socket: endpoint.socket.clone(), fail: false, calls: calls.clone() };
        let status = ensure_started(&endpoint, || Ok(Box::new(starter)), fast());
        assert_eq!((status.state, status.started_by), (DaemonState::Ready, Some(StartedBy::AlreadyRunning)));
        assert_eq!(*calls.lock().unwrap(), 0);
    }

    #[test]
    fn ensure_starts_the_unit_then_polls_until_hello() {
        let (_dir, endpoint) = temp_support("start");
        let calls = Arc::new(Mutex::new(0));
        let starter = FakeStarter { socket: endpoint.socket.clone(), fail: false, calls: calls.clone() };
        let status = ensure_started(&endpoint, || Ok(Box::new(starter)), fast());
        assert_eq!((status.state, status.started_by), (DaemonState::Ready, Some(StartedBy::Launchd)));
        assert_eq!(*calls.lock().unwrap(), 1);
    }

    #[test]
    fn two_windows_asking_at_once_start_kairosd_once() {
        let (_dir, endpoint) = temp_support("twice");
        let calls = Arc::new(Mutex::new(0));
        let together = std::sync::Barrier::new(2);
        let ask = || {
            let starter = FakeStarter { socket: endpoint.socket.clone(), fail: false, calls: calls.clone() };
            together.wait();
            ensure_started_once(&endpoint, || Ok(Box::new(starter)), fast())
        };
        let (one, two) = std::thread::scope(|scope| {
            let other = scope.spawn(ask);
            (ask(), other.join().unwrap())
        });
        assert_eq!((one.state, two.state), (DaemonState::Ready, DaemonState::Ready));
        assert_eq!(*calls.lock().unwrap(), 1, "the second caller found kairosd running");
        let by = [one.started_by, two.started_by];
        assert!(by.contains(&Some(StartedBy::Launchd)) && by.contains(&Some(StartedBy::AlreadyRunning)), "{by:?}");
    }

    #[test]
    fn ensure_reports_a_start_failure_and_a_missing_unit() {
        let (_dir, endpoint) = temp_support("fail");
        let starter = FakeStarter { socket: endpoint.socket.clone(), fail: true, calls: Arc::new(Mutex::new(0)) };
        let status = ensure_started(&endpoint, || Ok(Box::new(starter)), fast());
        assert_eq!(status.state, DaemonState::Failed);
        assert!(status.remediation.unwrap().contains("launchctl"));
        let missing = ensure_started(&endpoint, || Err("kairosd is not installed".into()), fast());
        assert_eq!((missing.state, missing.started_by), (DaemonState::Failed, None));
    }

    #[test]
    fn ensure_fails_at_the_deadline_with_the_logs_folder() {
        let (_dir, endpoint) = temp_support("late");
        struct Nothing;
        impl Starter for Nothing {
            fn started_by(&self) -> StartedBy {
                StartedBy::Launchd
            }
            fn start(&self) -> Result<(), String> {
                Ok(())
            }
        }
        let timings = Timings { deadline: Duration::from_millis(300), ..fast() };
        let status = ensure_started(&endpoint, || Ok(Box::new(Nothing)), timings);
        assert_eq!(status.state, DaemonState::Failed);
        assert!(status.remediation.unwrap().contains("logs"));
    }

    #[test]
    fn the_launch_agent_must_serve_this_support_folder() {
        let (dir, endpoint) = temp_support("plist");
        let plist = dir.0.join("unit.plist");
        let unit = |support: &str| {
            format!(
                "<plist><dict><key>Label</key><string>{}</string><key>ProgramArguments</key><array><string>/rt/node/bin/node</string><string>/S/runtime/cli-abc/kairosd/main.js</string><string>--support</string><string>{support}</string></array><key>RunAtLoad</key><true/></dict></plist>",
                support::COORDINATOR_LABEL
            )
        };
        std::fs::write(&plist, unit(&endpoint.layout.support.display().to_string())).unwrap();
        let agent = LaunchAgent::for_endpoint(&endpoint, plist.clone()).unwrap();
        assert_eq!(agent.label, support::COORDINATOR_LABEL);
        assert_eq!(agent.runtime, Some(PathBuf::from("/S/runtime/cli-abc")));
        std::fs::write(&plist, unit("/Users/someone/Library/Application Support/Kairos")).unwrap();
        assert!(LaunchAgent::for_endpoint(&endpoint, plist.clone()).unwrap_err().contains("not started"));
        std::fs::remove_file(&plist).unwrap();
        assert!(LaunchAgent::for_endpoint(&endpoint, plist).unwrap_err().contains("install-cli.mjs"));
    }

    // Real-daemon checks. They need a running real kairosd (or its LaunchAgent)
    // for KAIROS_SUPPORT, so they are ignored by default; run them with
    // `cargo test real_ -- --ignored --nocapture`.
    #[test]
    #[ignore = "needs a real kairosd answering for KAIROS_SUPPORT"]
    fn real_kairosd_answers_ksp_hello() {
        let endpoint = support::endpoint();
        let status = status(&endpoint);
        println!("{}", serde_json::to_string(&status).unwrap());
        assert!(matches!(status.state, DaemonState::Ready | DaemonState::Recovering), "{status:?}");
    }

    #[test]
    #[ignore = "needs KAIROS_SUPPORT and KAIROS_TEST_PLIST naming a real kairosd LaunchAgent"]
    fn real_ensure_started_through_launchd() {
        let endpoint = support::endpoint();
        let plist = PathBuf::from(std::env::var_os("KAIROS_TEST_PLIST").expect("KAIROS_TEST_PLIST"));
        let starter = || LaunchAgent::for_endpoint(&endpoint, plist).map(|unit| -> Box<dyn Starter> { Box::new(unit) });
        let status = ensure_started(&endpoint, starter, Timings::default());
        println!("{}", serde_json::to_string(&status).unwrap());
        assert!(matches!(status.state, DaemonState::Ready | DaemonState::Recovering), "{status:?}");
    }

    #[test]
    fn program_arguments_unescapes_xml() {
        let args = program_arguments("<key>ProgramArguments</key><array><string>a &amp; b</string><string>&lt;x&gt;</string></array>");
        assert_eq!(args, vec!["a & b", "<x>"]);
    }
}

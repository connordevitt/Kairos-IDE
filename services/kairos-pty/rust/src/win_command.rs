// What the Windows host decides before it starts a terminal, as pure logic: which
// file a command name means, how an npm `.cmd` launcher is run without cmd.exe,
// and how ConPTY's opening question is answered. No Windows calls, so its tests
// run on every OS.
#![cfg_attr(not(windows), allow(dead_code))]

/// PATHEXT as Windows ships it, for an environment without one. `.PS1` and script
/// hosts are left out: CreateProcess cannot start them.
pub const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

/// True when the name carries a folder or a drive, so PATH is not searched.
pub fn has_folder(name: &str) -> bool {
    name.contains(['\\', '/']) || name.as_bytes().get(1) == Some(&b':')
}

/// A variable from an environment whose names ignore case, as on Windows.
pub fn env_get<'a>(env: &'a [(String, String)], name: &str) -> Option<&'a str> {
    env.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

/// The file names to try for `name`, in order: as written when it already ends in a
/// startable extension, then with each extension added. A bare `claude` is never
/// tried as written, because npm puts a shell script of that name beside `claude.cmd`.
pub fn file_names(name: &str, pathext: Option<&str>) -> Vec<String> {
    let startable = |ext: &str| DEFAULT_PATHEXT.split(';').any(|e| e.eq_ignore_ascii_case(ext));
    let listed: Vec<&str> = pathext.filter(|p| !p.is_empty()).unwrap_or(DEFAULT_PATHEXT).split(';').map(str::trim).filter(|e| startable(e)).collect();
    let mut names = Vec::new();
    let file = name.rsplit(['\\', '/']).next().unwrap_or(name);
    if file.rfind('.').is_some_and(|dot| startable(&file[dot..])) {
        names.push(name.to_string());
    }
    names.extend(listed.iter().map(|ext| format!("{name}{}", ext.to_ascii_lowercase())));
    names
}

/// The folders of a Windows PATH, without the quotes some installers add.
pub fn path_folders(path: &str) -> Vec<String> {
    path.split(';').map(|d| d.trim().trim_matches('"')).filter(|d| !d.is_empty()).map(str::to_string).collect()
}

#[expect(clippy::case_sensitive_file_extension_comparisons, reason = "compared in lower case")]
pub fn is_batch(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// The program an npm launcher (`cmd-shim`) starts, relative to the launcher's own folder.
#[derive(Debug, PartialEq, Eq)]
pub enum Shim {
    /// `node <script>`
    Node(String),
    /// A native program.
    Program(String),
}

/// Reads an npm `.cmd` launcher. Its last line runs `"%_prog%" "%dp0%\<script>" %*`
/// or `"%dp0%\<program>" %*`. None for any other batch file.
pub fn npm_shim(text: &str) -> Option<Shim> {
    let line = text.lines().rev().find(|l| l.contains("%*"))?;
    let quoted: Vec<&str> = line.split('"').skip(1).step_by(2).collect();
    let target = quoted.iter().rev().find_map(|q| q.strip_prefix(r"%dp0%\").or_else(|| q.strip_prefix(r"%~dp0\")))?;
    if target.contains('%') {
        return None;
    }
    if line.contains("%_prog%") || quoted.iter().any(|q| q.to_ascii_lowercase().ends_with("node.exe")) {
        let node = text.to_ascii_lowercase().contains("node");
        return node.then(|| Shim::Node(target.to_string()));
    }
    Some(Shim::Program(target.to_string()))
}

/// True when cmd.exe passes the argument on unchanged. cmd.exe re-reads a batch
/// file's arguments, so quotes, `%`, and operators could run something else.
pub fn safe_for_batch(arg: &str) -> bool {
    !arg.contains(['"', '%', '!', '^', '&', '|', '<', '>', '(', ')', '\r', '\n', '\0'])
}

/// Variables Windows programs need to start at all (Winsock, the C runtime, cmd.exe).
/// libuv adds the same kind of list to every child it starts.
pub const REQUIRED_ENV: [&str; 4] = ["SystemRoot", "SystemDrive", "windir", "ComSpec"];

/// The environment as given, plus any of REQUIRED_ENV it lacks, taken from `host`.
pub fn with_required_env(env: &[(String, String)], host: impl Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let mut out = env.to_vec();
    for name in REQUIRED_ENV {
        if env_get(env, name).is_none() {
            out.extend(host(name).map(|value| (name.to_string(), value)));
        }
    }
    out
}

const CURSOR_QUERY: &[u8] = b"\x1b[6n";
/// The question comes before the command's first byte, so the search ends here.
const QUERY_WINDOW: usize = 256;

/// ConPTY's opening question. portable-pty creates the console with
/// PSEUDOCONSOLE_INHERIT_CURSOR, so it first asks the terminal where the cursor is
/// (`ESC [ 6 n`) and holds the command until it hears. No terminal may be attached
/// yet, so the host answers, and takes the question out of the stream so that the
/// terminal model does not answer a second time.
#[derive(Default)]
pub struct CursorQuery {
    seen: usize,
    done: bool,
    held: Vec<u8>,
}

impl CursorQuery {
    /// The bytes to pass on, and whether the question was in them.
    pub fn feed(&mut self, data: &[u8]) -> (Vec<u8>, bool) {
        if self.done {
            return (data.to_vec(), false);
        }
        let mut all = std::mem::take(&mut self.held);
        self.seen += data.len();
        all.extend_from_slice(data);
        if let Some(at) = all.windows(CURSOR_QUERY.len()).position(|w| w == CURSOR_QUERY) {
            self.done = true;
            all.drain(at..at + CURSOR_QUERY.len());
            return (all, true);
        }
        if self.seen >= QUERY_WINDOW {
            self.done = true;
            return (all, false);
        }
        let keep = (1..CURSOR_QUERY.len()).rev().find(|&n| all.ends_with(&CURSOR_QUERY[..n])).unwrap_or(0);
        self.held = all.split_off(all.len() - keep);
        (all, false)
    }

    /// What was held back when the stream ended.
    pub fn finish(&mut self) -> Vec<u8> {
        self.done = true;
        std::mem::take(&mut self.held)
    }
}

/// The answer: the top left, or the last row when recorded history is already on
/// screen, so the console scrolls it up and does not draw over it.
pub fn cursor_answer(rows: u16, history: bool) -> Vec<u8> {
    format!("\x1b[{};1R", if history { rows.max(1) } else { 1 }).into_bytes()
}

/// STATUS_CONTROL_C_EXIT: Ctrl-C, Ctrl-Break, or a closed console ended the program.
const CONTROL_C_EXIT: u32 = 0xC000_013A;
/// The exit code this host gives every process it ends by force.
pub const KILLED_EXIT: u32 = 0xE04B_0009;

/// Windows has exit codes only. These two mean what a signal means on Unix, so they
/// are reported as one: (exit code, signal number).
pub fn decode_exit(code: u32) -> (Option<i32>, Option<i32>) {
    match code {
        CONTROL_C_EXIT => (None, Some(2)),
        KILLED_EXIT => (None, Some(9)),
        other => (Some(other as i32), None),
    }
}

#[cfg(test)]
#[path = "tests/win_command.test.rs"]
mod tests;

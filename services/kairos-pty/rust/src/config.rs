// M2 section 3: the command line both candidates accept, and its exit codes.
use crate::limits::{MAX_ROWS, MAX_SESSIONS};

pub const EXIT_ENDPOINT_SERVED: i32 = 10;
pub const EXIT_TOKEN_UNREADABLE: i32 = 11;
pub const EXIT_INVALID_CONFIG: i32 = 12;
pub const EXIT_INTERNAL: i32 = 70;

const FLAGS: [&str; 9] =
    ["--endpoint", "--token-file", "--model", "--model-entry", "--node-path", "--log-file", "--record-dir", "--max-sessions", "--max-rows"];
const MAX_SOCKET_PATH: usize = 100;

pub struct Config {
    pub endpoint: String,
    pub token_file: String,
    pub model_process: bool,
    pub model_entry: Option<String>,
    pub node_path: Option<String>,
    pub log_file: Option<String>,
    /// Where session recordings go (KAI-159): a directory, or "none". Without the flag,
    /// a token file in <support>/run/ records under <support>/recordings/.
    pub record_dir: Option<String>,
    /// The live-session cap (KAI-178): MAX_SESSIONS, or a lower `--max-sessions`.
    pub max_sessions: usize,
    /// Live rows plus exit records (KAI-178): MAX_ROWS, or a lower `--max-rows`.
    pub max_rows: usize,
}

impl Config {
    pub fn recordings(&self) -> Option<std::path::PathBuf> {
        if let Some(dir) = &self.record_dir {
            return (dir != "none").then(|| std::path::PathBuf::from(dir));
        }
        let run = std::path::Path::new(&self.token_file).parent()?;
        if run.file_name()? != "run" {
            return None;
        }
        Some(run.parent()?.join("recordings"))
    }
}

/// A limit a flag may lower, never raise. Digits only: `parse` alone also takes "+70", which the Node host refuses.
fn lowered(flag: &str, value: Option<String>, ceiling: usize) -> Result<usize, String> {
    let Some(text) = value else { return Ok(ceiling) };
    match text.parse::<usize>() {
        Ok(n) if text.bytes().all(|b| b.is_ascii_digit()) && (1..=ceiling).contains(&n) => Ok(n),
        _ => Err(format!("{flag} must be a whole number from 1 to {ceiling}, got {text}")),
    }
}

pub fn parse(args: &[String]) -> Result<Config, String> {
    let mut values: Vec<(&str, &str)> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        if !FLAGS.contains(&flag) {
            return Err(format!("unknown flag {flag}"));
        }
        let Some(value) = args.get(i + 1) else { return Err(format!("{flag} needs a value")) };
        if values.iter().any(|(f, _)| *f == flag) {
            return Err(format!("{flag} given twice"));
        }
        values.push((flag, value.as_str()));
        i += 2;
    }
    let get = |name: &str| values.iter().find(|(f, _)| *f == name).map(|(_, v)| v.to_string());
    let (Some(endpoint), Some(token_file)) = (get("--endpoint"), get("--token-file")) else {
        return Err("--endpoint and --token-file are required".into());
    };
    let model = get("--model").unwrap_or_else(|| "process".into());
    if model != "process" && model != "none" {
        return Err(format!("--model must be process or none, got {model}"));
    }
    if cfg!(windows) {
        if !endpoint.starts_with(r"\\.\pipe\") || endpoint[9..].is_empty() || endpoint[9..].contains('\\') {
            return Err(r"--endpoint must be a \\.\pipe\<name> path on Windows".into());
        }
    } else {
        if !endpoint.starts_with('/') {
            return Err("--endpoint must be an absolute socket path".into());
        }
        if endpoint.len() > MAX_SOCKET_PATH {
            return Err(format!("--endpoint is {} bytes; the limit is {MAX_SOCKET_PATH}", endpoint.len()));
        }
    }
    let (model_entry, node_path) = (get("--model-entry"), get("--node-path"));
    let model_process = model == "process";
    if model_process && (model_entry.is_none() || node_path.is_none()) {
        return Err("--model process needs --model-entry and --node-path".into());
    }
    let max_sessions = lowered("--max-sessions", get("--max-sessions"), MAX_SESSIONS)?;
    let max_rows = lowered("--max-rows", get("--max-rows"), MAX_ROWS)?;
    Ok(Config {
        endpoint,
        token_file,
        model_process,
        model_entry,
        node_path,
        log_file: get("--log-file"),
        record_dir: get("--record-dir"),
        max_sessions,
        max_rows,
    })
}

#[cfg(test)]
#[path = "tests/config.test.rs"]
mod tests;

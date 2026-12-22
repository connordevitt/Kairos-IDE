// M13 section 9.2 on Linux (KAI-290): is WebKitGTK's sandbox on? Read from the running processes.
// WebKitGTK sandboxes a page by starting it through bwrap, which puts it in another user namespace.
// scripts/linux-launch-check.mjs measures the same from outside the app and compares the two.
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// Whether every web page process started from `app` runs in another user namespace than `app`.
/// A page that cannot be read counts as not sandboxed, and so does finding no page.
fn pages_sandboxed(proc: &Path, app: u32) -> bool {
    let namespace = |pid: u32| fs::read_link(proc.join(pid.to_string()).join("ns/user")).ok();
    let Some(ours) = namespace(app) else { return false };
    let parents: HashMap<u32, u32> = fs::read_dir(proc)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse().ok()?;
            Some((pid, parent(&entry.path())?))
        })
        .collect();
    let started_by_app = |pid: u32| {
        // Bounded: a process list read while it changes could hold a loop.
        std::iter::successors(Some(pid), |at| parents.get(at).copied()).take(parents.len() + 1).any(|at| at == app)
    };
    let pages: Vec<u32> = parents.keys().copied().filter(|pid| is_page(&proc.join(pid.to_string())) && started_by_app(*pid)).collect();
    !pages.is_empty() && pages.iter().all(|pid| namespace(*pid).is_some_and(|other| other != ours))
}

/// The parent in `/proc/<pid>/stat`: the second field after the name, which may hold spaces and `)`.
fn parent(process: &Path) -> Option<u32> {
    let stat = fs::read(process.join("stat")).ok()?;
    let stat = String::from_utf8_lossy(&stat);
    stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()
}

fn is_page(process: &Path) -> bool {
    let command = fs::read(process.join("cmdline")).unwrap_or_default();
    let program = command.split(|byte| *byte == 0).next().unwrap_or_default();
    Path::new(String::from_utf8_lossy(program).as_ref()).file_name().is_some_and(|name| name == "WebKitWebProcess")
}

/// Appends the state to `<support>/logs/desktop.log`. Best effort: a page never waits on the log.
fn record(logs: &Path, off: bool) -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    // The app may get here before kairosd, which refuses a logs folder with any other mode.
    fs::DirBuilder::new().recursive(true).mode(0o700).create(logs).ok()?;
    let path = logs.join("desktop.log");
    let mut file = fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&path).ok()?;
    writeln!(file, "{}", serde_json::json!({ "event": "web_sandbox", "state": if off { "off" } else { "on" }, "at_ms": at })).ok()?;
    Some(path)
}

/// Whether the sandbox is off now. The first answer of each app start goes to the log.
#[cfg(target_os = "linux")]
pub fn off(logs: &Path) -> bool {
    static RECORDED: std::sync::Once = std::sync::Once::new();
    let off = !pages_sandboxed(Path::new("/proc"), std::process::id());
    RECORDED.call_once(|| {
        let _ = record(logs, off);
    });
    off
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    const PAGE: &str = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess";

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temp(name: &str) -> Dir {
        let dir = std::env::temp_dir().join(format!("kairos-sandbox-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }

    /// A made-up /proc: (pid, parent, program, user namespace).
    fn sandboxed(name: &str, processes: &[(u32, u32, &str, Option<u32>)]) -> bool {
        let proc = temp(name);
        for (pid, parent, program, namespace) in processes {
            let at = proc.0.join(pid.to_string());
            fs::create_dir_all(at.join("ns")).unwrap();
            fs::write(at.join("stat"), format!("{pid} (a) b) S {parent} 1 1")).unwrap();
            fs::write(at.join("cmdline"), format!("{program}\0 7\0")).unwrap();
            if let Some(namespace) = namespace {
                symlink(format!("user:[{namespace}]"), at.join("ns/user")).unwrap();
            }
        }
        pages_sandboxed(&proc.0, 10)
    }

    #[test]
    fn the_sandbox_is_on_only_when_every_page_of_this_app_is_in_another_namespace() {
        let app = (10, 1, "/usr/bin/Kairos", Some(1));
        let boxed = (12, 11, PAGE, Some(2));
        let bwrap = (11, 10, "/usr/bin/bwrap", Some(1));
        assert!(!sandboxed("plain", &[app, (11, 10, PAGE, Some(1))]));
        assert!(sandboxed("bwrap", &[app, bwrap, boxed]));
        assert!(!sandboxed("one-of-two", &[app, bwrap, boxed, (13, 10, PAGE, Some(1))]));
        assert!(sandboxed("another-app", &[app, bwrap, boxed, (20, 1, PAGE, Some(1))]));
        assert!(!sandboxed("unreadable", &[app, (11, 10, PAGE, None)]));
        assert!(!sandboxed("no-page", &[app]));
    }

    #[test]
    fn the_record_is_one_line_in_a_logs_folder_kairosd_accepts() {
        let support = temp("record");
        let logs = support.0.join("logs");
        let path = record(&logs, true).unwrap();
        record(&logs, false).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let states: Vec<String> = text.lines().map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()["state"].to_string()).collect();
        assert_eq!(states, ["\"off\"", "\"on\""]);
        assert_eq!(fs::metadata(&logs).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
}

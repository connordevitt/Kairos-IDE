// Bounded JSON-lines log (M2 section 3): rotation at 10 MiB, 3 files. Callers
// pass identifiers, sizes, and codes only, never argv, env, or terminal bytes.
use crate::util::iso_now;
use serde_json::{Map, Value};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::sync::Mutex;

const ROTATE_BYTES: u64 = 10 * 1024 * 1024;
const FILES: u32 = 3;

pub struct Log {
    path: Option<String>,
    inner: Mutex<(Option<File>, u64)>,
}

fn open(path: &str) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

impl Log {
    pub fn new(path: Option<String>) -> std::io::Result<Log> {
        let (file, size) = match &path {
            Some(p) => {
                let f = open(p)?;
                let size = f.metadata()?.len();
                (Some(f), size)
            }
            None => (None, 0),
        };
        Ok(Log { path, inner: Mutex::new((file, size)) })
    }

    pub fn write(&self, event: &str, fields: Value) {
        let mut record = Map::new();
        record.insert("t".into(), Value::String(iso_now()));
        record.insert("event".into(), Value::String(event.into()));
        if let Value::Object(extra) = fields {
            record.extend(extra);
        }
        let mut line = Value::Object(record).to_string();
        line.push('\n');
        let Ok(mut guard) = self.inner.lock() else { return };
        let (file, size) = &mut *guard;
        if file.is_none() {
            let _ = std::io::stderr().write_all(line.as_bytes());
        } else {
            if *size + line.len() as u64 > ROTATE_BYTES
                && let Some(rotated) = self.rotate()
            {
                *file = Some(rotated);
                *size = 0;
            }
            if let Some(f) = file
                && f.write_all(line.as_bytes()).is_ok()
            {
                *size += line.len() as u64;
            }
        }
    }

    fn rotate(&self) -> Option<File> {
        let path = self.path.as_ref()?;
        let _ = std::fs::remove_file(format!("{path}.{}", FILES - 1));
        for index in (1..FILES - 1).rev() {
            let from = format!("{path}.{index}");
            if std::path::Path::new(&from).exists() {
                let _ = std::fs::rename(&from, format!("{path}.{}", index + 1));
            }
        }
        let _ = std::fs::rename(path, format!("{path}.1"));
        open(path).ok()
    }
}

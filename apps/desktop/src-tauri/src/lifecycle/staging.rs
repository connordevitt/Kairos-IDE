// Stages the daemon payload into <support>/runtime/<version>/ (M13 section 7,
// rules U2 and U3). Staging is all or nothing: every failure removes its own
// .staging-<id> folder and leaves every existing version untouched, so the
// daemons keep running on the old one (KAI-008 R5, M13-C7). Ported from
// `apps/desktop/src/main/runtime-staging.ts`; the fault tests below are the
// 11 tests of `conformance/test/packaging/staging.test.mjs`.
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ManifestFile {
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
    /// `st_mode` in octal, file type included, as `stat.mode.toString(8)` writes it ("100755").
    pub mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Manifest {
    pub version: String,
    pub files: Vec<ManifestFile>,
    /// Written by `scripts/cli-runtime.mjs` for a real runtime; the stub payload has none.
    #[serde(default)]
    pub source_commit: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StageStep {
    Manifest,
    Disk,
    Copy,
    Verify,
    Signature,
    Commit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum StageResult {
    Present { version: String, rt: PathBuf },
    Staged { version: String, rt: PathBuf, removed_stale: Vec<String> },
    Failed { version: Option<String>, step: StageStep, error: String },
}

/// Test seams for fault injection (M13-C7). Production uses `NoHooks`.
pub trait StageHooks {
    fn free_bytes(&self, dir: &Path) -> io::Result<u64> {
        free_bytes(dir)
    }
    /// Copies one file. `fs::copy` keeps the source mode, so a payload that
    /// lost spawn-helper's exec bit fails the mode check instead of being fixed.
    fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::copy(from, to).map(|_| ())
    }
    fn after_copy(&self, _staged: &Path, _file: &ManifestFile) -> io::Result<()> {
        Ok(())
    }
    fn verify_signature(&self, file: &Path) -> Result<(), String> {
        verify_signature(file)
    }
}

pub struct NoHooks;
impl StageHooks for NoHooks {}

pub struct StageOptions<'a> {
    pub payload_dir: &'a Path,
    pub support: &'a Path,
    /// `std::env::consts::OS` in production; tests pick the platform.
    pub os: &'a str,
    pub hooks: &'a dyn StageHooks,
}

struct StageError(StageStep, String);

/// True when `<payload>/manifest.json` names a real runtime: `source_commit`
/// is present, as `scripts/cli-runtime.mjs` writes. The stub payload has none.
pub fn is_real_runtime_payload(payload_dir: &Path) -> bool {
    fs::read_to_string(payload_dir.join("manifest.json"))
        .ok()
        .and_then(|text| parse_manifest(&text).ok())
        .is_some_and(|manifest| manifest.source_commit.is_some_and(|commit| !commit.is_empty()))
}

pub fn parse_manifest(text: &str) -> Result<Manifest, String> {
    let manifest: Manifest = serde_json::from_str(text).map_err(|e| format!("manifest.json is not a manifest: {e}"))?;
    let safe_version = !manifest.version.is_empty() && manifest.version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-'));
    if !safe_version || manifest.files.is_empty() {
        return Err("manifest.json lacks a safe version or a file list".into());
    }
    for file in &manifest.files {
        let hex = file.sha256.len() == 64 && file.sha256.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'));
        let octal = !file.mode.is_empty() && file.mode.chars().all(|c| matches!(c, '0'..='7'));
        if file.path.starts_with('/') || file.path.split('/').any(|part| part == "..") || !hex || !octal {
            return Err(format!("manifest.json has an unsafe entry: {}", serde_json::to_string(file).unwrap_or_default()));
        }
    }
    Ok(manifest)
}

pub fn stage_runtime(options: &StageOptions<'_>) -> StageResult {
    let runtime_dir = options.support.join("runtime");
    let manifest =
        match fs::read_to_string(options.payload_dir.join("manifest.json")).map_err(|e| format!("manifest.json: {e}")).and_then(|text| parse_manifest(&text)) {
            Ok(manifest) => manifest,
            Err(error) => return StageResult::Failed { version: None, step: StageStep::Manifest, error },
        };
    let version = manifest.version.clone();
    let rt = runtime_dir.join(&version);
    if rt.join("manifest.json").exists() {
        return StageResult::Present { version, rt };
    }
    if let Err(error) = fs::create_dir_all(&runtime_dir) {
        return StageResult::Failed { version: Some(version), step: StageStep::Copy, error: format!("{}: {error}", runtime_dir.display()) };
    }
    let staging = runtime_dir.join(format!(".staging-{}", staging_id()));
    match stage_into(options, &manifest, &runtime_dir, &staging, &rt) {
        Ok(result) => result,
        Err(StageError(step, error)) => {
            let _ = fs::remove_dir_all(&staging);
            StageResult::Failed { version: Some(version), step, error }
        }
    }
}

fn stage_into(options: &StageOptions<'_>, manifest: &Manifest, runtime_dir: &Path, staging: &Path, rt: &Path) -> Result<StageResult, StageError> {
    let hooks = options.hooks;
    // 1. Free space for twice the payload.
    let needed = 2 * manifest.files.iter().map(|f| f.bytes).sum::<u64>();
    let free = hooks.free_bytes(runtime_dir).map_err(|e| StageError(StageStep::Disk, format!("free space of {}: {e}", runtime_dir.display())))?;
    if free < needed {
        return Err(StageError(
            StageStep::Disk,
            format!("needs {needed} bytes free in {}, has {free}; short by {} bytes", runtime_dir.display(), needed - free),
        ));
    }
    // 2. Copy every manifest file, and nothing else.
    for file in &manifest.files {
        let to = staging.join(&file.path);
        let copied = to
            .parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| hooks.copy(&options.payload_dir.join(&file.path), &to))
            .and_then(|()| hooks.after_copy(&to, file));
        copied.map_err(|e| StageError(StageStep::Copy, format!("{}: {e}", file.path)))?;
    }
    // 3. Verify size, mode, and hash; a non-executable spawn-helper fails here.
    for file in &manifest.files {
        let staged = staging.join(&file.path);
        let verify = |message: String| StageError(StageStep::Verify, format!("{}: {message}", file.path));
        let info = fs::metadata(&staged).map_err(|_| verify("missing after copy".into()))?;
        if info.len() != file.bytes {
            return Err(verify(format!("{} bytes, manifest says {}", info.len(), file.bytes)));
        }
        let mode = file_mode(&info);
        if mode != file.mode {
            return Err(verify(format!("mode {mode}, manifest says {}", file.mode)));
        }
        let digest = sha256_file(&staged).map_err(|e| verify(e.to_string()))?;
        if digest != file.sha256 {
            return Err(verify(format!("sha256 {digest}, manifest says {}", file.sha256)));
        }
    }
    // 4. macOS: signatures must still verify on the staged copy.
    if options.os == "macos" {
        for file in &manifest.files {
            let staged = staging.join(&file.path);
            if is_mach_o(&staged).map_err(|e| StageError(StageStep::Signature, format!("{}: {e}", file.path)))? {
                hooks.verify_signature(&staged).map_err(|e| StageError(StageStep::Signature, e))?;
            }
        }
    }
    fs::copy(options.payload_dir.join("manifest.json"), staging.join("manifest.json"))
        .map_err(|e| StageError(StageStep::Copy, format!("manifest.json: {e}")))?;
    // 5. Flush, then one atomic rename is the commit point.
    let committed = manifest
        .files
        .iter()
        .map(|f| f.path.as_str())
        .chain(["manifest.json"])
        .try_for_each(|path| fs::File::open(staging.join(path))?.sync_data())
        .and_then(|()| fs::rename(staging, rt));
    if let Err(error) = committed {
        if rt.join("manifest.json").exists() {
            // Another starter won the race; its copy is complete and immutable.
            let _ = fs::remove_dir_all(staging);
            return Ok(StageResult::Present { version: manifest.version.clone(), rt: rt.to_path_buf() });
        }
        return Err(StageError(StageStep::Commit, error.to_string()));
    }
    // 6. Remove leftovers from earlier crashes.
    Ok(StageResult::Staged { version: manifest.version.clone(), rt: rt.to_path_buf(), removed_stale: remove_stale(runtime_dir) })
}

fn remove_stale(runtime_dir: &Path) -> Vec<String> {
    let mut removed = Vec::new();
    for entry in fs::read_dir(runtime_dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".staging-") && fs::remove_dir_all(entry.path()).is_ok() {
            removed.push(name);
        }
    }
    removed.sort();
    removed
}

#[cfg(unix)]
fn file_mode(info: &fs::Metadata) -> String {
    use std::os::unix::fs::PermissionsExt;
    format!("{:o}", info.permissions().mode())
}

#[cfg(not(unix))]
fn file_mode(_info: &fs::Metadata) -> String {
    // Windows staging arrives in Phase P: P.5.
    String::new()
}

/// A unique folder name; uniqueness is all staging needs from it.
fn staging_id() -> String {
    use std::hash::{BuildHasher, RandomState};
    let seed = (std::process::id(), std::time::SystemTime::now(), std::thread::current().id());
    let high = RandomState::new().hash_one(seed);
    let low = RandomState::new().hash_one((high, &seed));
    let hex = format!("{high:016x}{low:016x}");
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

fn is_mach_o(file: &Path) -> io::Result<bool> {
    let mut magic = [0u8; 4];
    let mut handle = fs::File::open(file)?;
    let mut read = 0;
    while read < 4 {
        match handle.read(&mut magic[read..])? {
            0 => return Ok(false),
            n => read += n,
        }
    }
    #[expect(clippy::unreadable_literal, reason = "the Mach-O magic numbers as documented")]
    let magics = [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcefaedfe];
    Ok(magics.contains(&u32::from_be_bytes(magic)))
}

fn verify_signature(file: &Path) -> Result<(), String> {
    let output = std::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict"])
        .arg(file)
        .output()
        .map_err(|e| format!("codesign --verify --strict {}: {e}", file.display()))?;
    if output.status.success() {
        return Ok(());
    }
    Err(format!("codesign --verify --strict {}: {}", file.display(), String::from_utf8_lossy(&output.stderr).trim()))
}

/// Free bytes for an unprivileged user on the volume holding `dir`:
/// `statvfs`'s `f_bavail` fragments of `f_frsize` bytes, the figure `df`
/// prints as Available.
#[cfg(unix)]
pub fn free_bytes(dir: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` is NUL-terminated and outlives the call; `stats` has room for one `statvfs`.
    if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: statvfs returned 0, so it filled `stats`.
    let stats = unsafe { stats.assume_init() };
    // The field widths differ by platform: macOS counts blocks in 32 bits, and
    // `c_ulong` is 32 bits on 32-bit targets, so neither cast is a no-op everywhere.
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    let free = u64::from(stats.f_bavail).saturating_mul(stats.f_frsize as u64);
    Ok(free)
}

#[cfg(not(unix))]
pub fn free_bytes(_dir: &Path) -> io::Result<u64> {
    // Windows staging arrives in Phase P: P.5.
    Err(io::Error::new(io::ErrorKind::Unsupported, "free space on Windows arrives in Phase P: P.5"))
}

/// Lowercase hex SHA-256 of a file.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut hasher = sha256::Sha256::new();
    let mut file = fs::File::open(path)?;
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        match file.read(&mut buffer)? {
            0 => break,
            n => hasher.update(&buffer[..n]),
        }
    }
    Ok(hasher.finish().iter().map(|byte| format!("{byte:02x}")).collect())
}

/// SHA-256 from `sha2`, behind the small interface `sha256_file` and the
/// NIST-vector tests use.
mod sha256 {
    use sha2::Digest;

    #[derive(Default)]
    pub struct Sha256(sha2::Sha256);

    impl Sha256 {
        pub fn new() -> Self {
            Self::default()
        }

        pub fn update(&mut self, data: &[u8]) {
            self.0.update(data);
        }

        pub fn finish(self) -> [u8; 32] {
            self.0.finalize().into()
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex;

    struct Case {
        root: PathBuf,
        payload: PathBuf,
        support: PathBuf,
    }

    impl Drop for Case {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn hex(bytes: &[u8]) -> String {
        let mut hasher = sha256::Sha256::new();
        hasher.update(bytes);
        hasher.finish().iter().map(|b| format!("{b:02x}")).collect()
    }

    impl Case {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("kai079-staging-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            let case = Self { payload: root.join("payload"), support: root.join("support"), root };
            fs::create_dir_all(&case.payload).unwrap();
            case.file("node/bin/node", b"#!/bin/sh\necho node\n", 0o755);
            case.file("kairosd/main.js", b"export {};\n", 0o644);
            case.file("native/node-pty/prebuilds/darwin-arm64/spawn-helper", b"helper", 0o755);
            case.file("native/better-sqlite3/prebuilds/darwin-arm64.node", &[7u8; 4096], 0o644);
            case.write_manifest("0.1.0");
            case
        }

        fn file(&self, path: &str, body: &[u8], mode: u32) {
            let full = self.payload.join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(&full, body).unwrap();
            fs::set_permissions(&full, fs::Permissions::from_mode(mode)).unwrap();
        }

        /// `buildManifest` from `assemble-daemon-payload.mjs`: every payload file, sorted.
        fn write_manifest(&self, version: &str) {
            fn walk(dir: &Path, base: &Path, out: &mut Vec<String>) {
                for entry in fs::read_dir(dir).unwrap().flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        walk(&path, base, out);
                    } else if path.file_name().unwrap() != "manifest.json" {
                        out.push(path.strip_prefix(base).unwrap().to_string_lossy().into_owned());
                    }
                }
            }
            let mut paths = Vec::new();
            walk(&self.payload, &self.payload, &mut paths);
            paths.sort();
            let files: Vec<ManifestFile> = paths
                .into_iter()
                .map(|path| {
                    let full = self.payload.join(&path);
                    let info = fs::metadata(&full).unwrap();
                    ManifestFile { sha256: hex(&fs::read(&full).unwrap()), bytes: info.len(), mode: file_mode(&info), path }
                })
                .collect();
            let manifest = serde_json::json!({ "version": version, "files": files });
            fs::write(self.payload.join("manifest.json"), manifest.to_string()).unwrap();
        }

        /// A previously staged version that the daemons are "running" from.
        fn seed_old_version(&self) -> PathBuf {
            let old = self.support.join("runtime/0.0.9");
            fs::create_dir_all(&old).unwrap();
            fs::write(old.join("manifest.json"), r#"{"version":"0.0.9"}"#).unwrap();
            fs::write(old.join("marker"), "old").unwrap();
            old
        }

        fn assert_old_intact_and_no_staging(&self, old: &Path) {
            assert_eq!(fs::read_to_string(old.join("marker")).unwrap(), "old");
            let leftovers: Vec<String> = fs::read_dir(self.support.join("runtime"))
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|name| name.starts_with(".staging-"))
                .collect();
            assert!(leftovers.is_empty(), "{leftovers:?}");
            assert!(!self.support.join("runtime/0.1.0").exists());
        }

        // Every case runs as if on Linux unless it tests the macOS signature step.
        fn stage(&self, hooks: &dyn StageHooks) -> StageResult {
            self.stage_on("linux", hooks)
        }

        fn stage_on(&self, os: &str, hooks: &dyn StageHooks) -> StageResult {
            stage_runtime(&StageOptions { payload_dir: &self.payload, support: &self.support, os, hooks })
        }
    }

    fn failed(result: StageResult) -> (StageStep, String) {
        match result {
            StageResult::Failed { step, error, .. } => (step, error),
            other => panic!("expected a failure, got {other:?}"),
        }
    }

    /// Copies with `fs::copy` except where `fail` returns an error for that call.
    struct FailingCopy<F: Fn(usize, &Path) -> Option<io::Error>> {
        calls: Mutex<usize>,
        fail: F,
    }

    impl<F: Fn(usize, &Path) -> Option<io::Error>> StageHooks for FailingCopy<F> {
        fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
            let mut calls = self.calls.lock().unwrap();
            *calls += 1;
            match (self.fail)(*calls, from) {
                Some(error) => Err(error),
                None => fs::copy(from, to).map(|_| ()),
            }
        }
    }

    fn failing_copy<F: Fn(usize, &Path) -> Option<io::Error>>(fail: F) -> FailingCopy<F> {
        FailingCopy { calls: Mutex::new(0), fail }
    }

    /// The `Available` column (1024-byte blocks) of `df -P -k`, in bytes: the
    /// oracle `free_bytes` is checked against.
    fn parse_df_available(text: &str) -> Option<u64> {
        let row = text.lines().nth(1)?;
        // The filesystem name may contain spaces; the last five columns never do.
        let columns: Vec<&str> = row.split_whitespace().collect();
        let available = columns.get(columns.len().checked_sub(3)?)?;
        available.parse::<u64>().ok().map(|kib| kib * 1024)
    }

    /// `free_bytes` (statvfs) agrees with the system's `df -P -k`, read just
    /// before and after it. The 1 GiB slack absorbs other processes writing to
    /// the volume in between; a wrong block size (APFS `f_bsize` is 1 MiB,
    /// `f_frsize` 4 KiB) would be off by orders of magnitude.
    #[test]
    fn free_bytes_agrees_with_df_available() {
        let dir = std::env::temp_dir();
        let df = || {
            let output = std::process::Command::new("/bin/df").args(["-P", "-k"]).arg(&dir).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            parse_df_available(&String::from_utf8_lossy(&output.stdout)).unwrap()
        };
        let before = df();
        let free = free_bytes(&dir).unwrap();
        let after = df();
        let slack = 1u64 << 30;
        assert!(free + slack >= before.min(after) && free <= before.max(after) + slack, "statvfs {free}, df {before} then {after}");
        assert_eq!(free_bytes(&dir.join("kai080-no-such-dir")).unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn sha256_matches_the_nist_vectors() {
        assert_eq!(hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
        let mut hasher = sha256::Sha256::new();
        for _ in 0..1000 {
            hasher.update(&[b'a'; 1000]);
        }
        let million: String = hasher.finish().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(million, "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    }

    #[test]
    fn df_available_column_is_parsed_in_bytes() {
        let text = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 971350180 10845924 512302168 3% /\n";
        assert_eq!(parse_df_available(text), Some(512_302_168 * 1024));
        let spaced = "Filesystem 1024-blocks Used Available Capacity Mounted on\nmap auto home 0 0 0 100% /System/Volumes/Data/home\n";
        assert_eq!(parse_df_available(spaced), Some(0));
        assert!(free_bytes(&std::env::temp_dir()).unwrap() > 0);
    }

    // 1
    #[test]
    fn a_clean_stage_lands_every_manifest_file_with_its_hash_and_mode_then_reports_present() {
        let case = Case::new("clean");
        let rt = case.support.join("runtime/0.1.0");
        assert_eq!(case.stage(&NoHooks), StageResult::Staged { version: "0.1.0".into(), rt: rt.clone(), removed_stale: vec![] });
        assert_eq!(file_mode(&fs::metadata(rt.join("native/node-pty/prebuilds/darwin-arm64/spawn-helper")).unwrap()), "100755");
        assert_eq!(fs::read_to_string(rt.join("kairosd/main.js")).unwrap(), "export {};\n");
        assert!(rt.join("manifest.json").exists());
        let entries: Vec<String> =
            fs::read_dir(case.support.join("runtime")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(entries, vec!["0.1.0"]);
        assert_eq!(case.stage(&NoHooks), StageResult::Present { version: "0.1.0".into(), rt });
    }

    // 2
    #[test]
    fn a_stale_staging_folder_from_an_earlier_crash_is_removed_after_a_good_stage() {
        let case = Case::new("stale");
        fs::create_dir_all(case.support.join("runtime/.staging-crashed")).unwrap();
        match case.stage(&NoHooks) {
            StageResult::Staged { removed_stale, .. } => assert_eq!(removed_stale, vec![".staging-crashed"]),
            other => panic!("{other:?}"),
        }
    }

    // 3
    #[test]
    fn partial_copy_a_truncated_file_fails_verify_and_leaves_the_old_version() {
        struct Truncate;
        impl StageHooks for Truncate {
            fn after_copy(&self, staged: &Path, file: &ManifestFile) -> io::Result<()> {
                if Path::new(&file.path).extension().is_some_and(|ext| ext == "node") {
                    fs::OpenOptions::new().write(true).open(staged)?.set_len(100)?;
                }
                Ok(())
            }
        }
        let case = Case::new("truncated");
        let old = case.seed_old_version();
        let (step, error) = failed(case.stage(&Truncate));
        assert_eq!(step, StageStep::Verify);
        assert!(error.contains("darwin-arm64.node: 100 bytes, manifest says 4096"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 4
    #[test]
    fn partial_copy_a_copy_that_dies_midway_fails_at_copy_and_leaves_the_old_version() {
        let case = Case::new("midway");
        let old = case.seed_old_version();
        let hooks = failing_copy(|call, _| (call == 3).then(|| io::Error::other("EIO: i/o error, copyfile")));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Copy);
        assert!(error.contains("EIO"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 5
    #[test]
    fn full_disk_staging_refuses_before_copying_and_reports_the_exact_shortfall() {
        struct Short(u64, Mutex<u32>);
        impl StageHooks for Short {
            fn free_bytes(&self, _dir: &Path) -> io::Result<u64> {
                Ok(self.0)
            }
            fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
                *self.1.lock().unwrap() += 1;
                fs::copy(from, to).map(|_| ())
            }
        }
        let case = Case::new("disk");
        let old = case.seed_old_version();
        let manifest = parse_manifest(&fs::read_to_string(case.payload.join("manifest.json")).unwrap()).unwrap();
        let needed = 2 * manifest.files.iter().map(|f| f.bytes).sum::<u64>();
        let hooks = Short(needed - 1, Mutex::new(0));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Disk);
        assert!(error.starts_with(&format!("needs {needed} bytes free ")), "{error}");
        assert!(error.ends_with(&format!("has {}; short by 1 bytes", needed - 1)), "{error}");
        assert_eq!(*hooks.1.lock().unwrap(), 0, "nothing is copied");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 6
    #[test]
    fn full_disk_enospc_during_the_copy_also_fails_cleanly() {
        let case = Case::new("enospc");
        let old = case.seed_old_version();
        let hooks = failing_copy(|_, _| Some(io::Error::other("ENOSPC: no space left on device, copyfile")));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Copy);
        assert!(error.contains("ENOSPC"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 7
    #[test]
    fn locked_file_an_unreadable_payload_file_fails_at_copy_with_the_os_error() {
        let case = Case::new("eacces");
        let old = case.seed_old_version();
        let locked = case.payload.join("kairosd/main.js");
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        if fs::File::open(&locked).is_ok() {
            // Root ignores file modes, as the Node test skips under uid 0.
            fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
            return;
        }
        let result = case.stage(&NoHooks);
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o644)).unwrap();
        let (step, error) = failed(result);
        assert_eq!(step, StageStep::Copy);
        // EACCES is errno 13 on every Unix.
        assert!(error.starts_with("kairosd/main.js: ") && error.contains("(os error 13)"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 8
    #[test]
    fn locked_file_a_sharing_violation_ebusy_as_on_windows_fails_at_copy() {
        let case = Case::new("ebusy");
        let old = case.seed_old_version();
        let hooks = failing_copy(|_, from| from.ends_with("spawn-helper").then(|| io::Error::other("EBUSY: resource busy or locked, copyfile")));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Copy);
        assert!(error.contains("spawn-helper: EBUSY"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 9
    #[test]
    fn a_spawn_helper_that_lost_its_exec_bit_fails_the_mode_check() {
        let case = Case::new("mode");
        let old = case.seed_old_version();
        let helper = case.payload.join("native/node-pty/prebuilds/darwin-arm64/spawn-helper");
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o644)).unwrap();
        let (step, error) = failed(case.stage(&NoHooks));
        assert_eq!(step, StageStep::Verify);
        assert!(error.contains("spawn-helper: mode 100644, manifest says 100755"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 10
    #[test]
    fn macos_a_staged_mach_o_whose_signature_fails_verification_stops_staging() {
        struct Unsigned(Mutex<Vec<PathBuf>>);
        impl StageHooks for Unsigned {
            fn verify_signature(&self, file: &Path) -> Result<(), String> {
                self.0.lock().unwrap().push(file.to_path_buf());
                Err(format!("{}: code object is not signed at all", file.display()))
            }
        }
        let case = Case::new("signature");
        let old = case.seed_old_version();
        // Mach-O 64-bit magic, so the signature step treats the file as code.
        let mut macho = vec![0xcf, 0xfa, 0xed, 0xfe];
        macho.extend_from_slice(&[0u8; 64]);
        case.file("node/bin/node", &macho, 0o755);
        case.write_manifest("0.1.0");
        let hooks = Unsigned(Mutex::new(Vec::new()));
        let (step, _) = failed(case.stage_on("macos", &hooks));
        assert_eq!(step, StageStep::Signature);
        let checked = hooks.0.lock().unwrap();
        assert_eq!(checked.len(), 1);
        let shown = checked[0].to_string_lossy();
        let folder = checked[0].ancestors().nth(3).unwrap().file_name().unwrap().to_string_lossy().into_owned();
        assert!(shown.ends_with("/node/bin/node"), "{shown}");
        assert!(folder.strip_prefix(".staging-").is_some_and(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')), "{shown}");
        case.assert_old_intact_and_no_staging(&old);
    }

    /// Cross-checks a payload whose manifest the JS `buildManifest`
    /// (`apps/desktop/scripts/assemble-daemon-payload.mjs`) wrote, with real
    /// `df` and real `codesign` on a signed Mach-O. Run with
    /// KAIROS_TEST_PAYLOAD and KAIROS_TEST_SUPPORT set.
    #[test]
    #[ignore = "needs KAIROS_TEST_PAYLOAD (a buildManifest payload) and KAIROS_TEST_SUPPORT"]
    fn real_build_manifest_payload_stages_on_this_os() {
        let payload = PathBuf::from(std::env::var_os("KAIROS_TEST_PAYLOAD").expect("KAIROS_TEST_PAYLOAD"));
        let support = PathBuf::from(std::env::var_os("KAIROS_TEST_SUPPORT").expect("KAIROS_TEST_SUPPORT"));
        let options = StageOptions { payload_dir: &payload, support: &support, os: std::env::consts::OS, hooks: &NoHooks };
        let result = stage_runtime(&options);
        println!("{}", serde_json::to_string(&result).unwrap());
        assert!(matches!(result, StageResult::Staged { .. }), "{result:?}");
        assert!(matches!(stage_runtime(&options), StageResult::Present { .. }));
    }

    // 11
    #[test]
    fn a_manifest_with_an_escaping_path_is_refused_before_anything_is_copied() {
        let case = Case::new("escape");
        let manifest = serde_json::json!({"version":"0.1.0","files":[{"path":"../evil","sha256":"0".repeat(64),"bytes":1,"mode":"100644"}]});
        fs::write(case.payload.join("manifest.json"), manifest.to_string()).unwrap();
        let (step, _) = failed(case.stage(&NoHooks));
        assert_eq!(step, StageStep::Manifest);
        assert!(!case.support.join("runtime").exists());
    }
}

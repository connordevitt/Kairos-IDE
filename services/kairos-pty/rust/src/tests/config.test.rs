use super::*;

const ENDPOINT: &str = if cfg!(windows) { r"\\.\pipe\a" } else { "/tmp/a.sock" };

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(ToString::to_string).collect()
}

#[test]
fn parses_and_refuses() {
    assert!(parse(&args(&["--endpoint", ENDPOINT, "--token-file", "/t", "--model", "none"])).is_ok());
    assert!(parse(&args(&["--endpoint", ENDPOINT, "--token-file", "/t", "--bogus", "1"])).is_err());
    assert!(parse(&args(&["--endpoint", ENDPOINT, "--token-file", "/t", "--model", "process"])).is_err());
    let long = format!("/{}", "x".repeat(120));
    assert!(parse(&args(&["--endpoint", &long, "--token-file", "/t", "--model", "none"])).is_err());
}

#[test]
fn recordings_follow_the_support_layout_or_the_flag() {
    let base = ["--endpoint", ENDPOINT, "--model", "none"];
    let with = |extra: &[&str]| parse(&args(&[&base[..], extra].concat())).unwrap().recordings();
    assert_eq!(with(&["--token-file", "/S/run/pty.token"]), Some("/S/recordings".into()));
    assert_eq!(with(&["--token-file", "/tmp/t/pty.token"]), None, "a token outside run/ records nothing");
    assert_eq!(with(&["--token-file", "/tmp/t", "--record-dir", "/R"]), Some("/R".into()));
    assert_eq!(with(&["--token-file", "/S/run/pty.token", "--record-dir", "none"]), None);
}

#[test]
fn max_sessions_can_only_lower_the_ceiling() {
    let base = ["--endpoint", ENDPOINT, "--token-file", "/t", "--model", "none"];
    let with = |extra: &[&str]| parse(&args(&[&base[..], extra].concat())).map(|c| c.max_sessions);
    assert_eq!(with(&[]), Ok(MAX_SESSIONS));
    assert_eq!(with(&["--max-sessions", "70"]), Ok(70));
    assert_eq!(with(&["--max-sessions", "400"]), Ok(400));
    for bad in ["0", "401", "-1", "+70", "1.5", "many", ""] {
        assert!(with(&["--max-sessions", bad]).is_err(), "{bad}");
    }
}

#[test]
fn max_rows_can_only_lower_the_row_budget() {
    let base = ["--endpoint", ENDPOINT, "--token-file", "/t", "--model", "none"];
    let with = |extra: &[&str]| parse(&args(&[&base[..], extra].concat())).map(|c| c.max_rows);
    assert_eq!(with(&[]), Ok(MAX_ROWS));
    assert_eq!(with(&["--max-rows", "4"]), Ok(4));
    for bad in ["0", "513", "+4", "many"] {
        assert!(with(&["--max-rows", bad]).is_err(), "{bad}");
    }
}

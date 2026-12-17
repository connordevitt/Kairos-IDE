use super::*;

#[test]
fn parses_each_keeper_line() {
    assert_eq!(parse_line("pid 4242\n"), Some(("pid", 4242)));
    assert_eq!(parse_line("fail 2\n"), Some(("fail", 2)));
    assert_eq!(parse_line("exit 256\n"), Some(("exit", 256)));
}

#[test]
fn rejects_malformed_lines() {
    assert_eq!(parse_line(""), None);
    assert_eq!(parse_line("pid"), None);
    assert_eq!(parse_line("pid x"), None);
    assert_eq!(parse_line("hello 1"), None);
}

#[test]
#[cfg(unix)]
fn command_round_trips_through_the_socket() {
    let (a, b) = std::os::unix::net::UnixStream::pair().expect("pair");
    let parts: Vec<&[u8]> = vec![b"/bin/echo", b"echo", b"", "h\u{e9}llo".as_bytes()];
    std::io::Write::write_all(&mut &a, &encode_command(&parts)).expect("write");
    let got = read_command(&b).expect("read");
    assert_eq!(got, parts.iter().map(|p| p.to_vec()).collect::<Vec<_>>());
}

#[test]
#[cfg(unix)]
fn oversized_counts_are_refused() {
    let (a, b) = std::os::unix::net::UnixStream::pair().expect("pair");
    std::io::Write::write_all(&mut &a, &u32::MAX.to_le_bytes()).expect("write");
    assert_eq!(read_command(&b), None);
}

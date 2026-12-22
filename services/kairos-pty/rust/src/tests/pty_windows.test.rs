// These run only on Windows (or Wine); elsewhere they are compile-checked.
use super::*;
use std::sync::mpsc::{Receiver, channel};

struct Run {
    pty: PtyProc,
    rx: Receiver<Msg>,
    tx: Tx,
    output: Vec<u8>,
}

fn start(args: &[&str]) -> Run {
    let cwd = std::env::temp_dir().to_string_lossy().into_owned();
    let env: Vec<(String, String)> = std::env::vars().collect();
    let argv: Vec<String> = args.iter().map(ToString::to_string).collect();
    let exe = resolve_executable(&argv[0], &cwd, win_command::env_get(&env, "PATH"), None).expect("resolve");
    let (tx, rx) = channel();
    let spec = SpawnSpec { sid: Sid(1), exe: &exe, argv: &argv, cwd: &cwd, env: &env, dims: Dims { cols: 80, rows: 24 }, history: false };
    let pty = PtyProc::spawn(spec, &tx).expect("spawn");
    Run { pty, rx, tx, output: Vec::new() }
}

impl Run {
    /// Collects output until the exit is ready: (code, signal, survivors, output_complete).
    fn finish(&mut self) -> (Option<i32>, Option<i32>, Vec<i32>, Option<bool>) {
        let (mut code, mut signal) = (None, None);
        loop {
            match self.rx.recv_timeout(Duration::from_secs(20)).expect("an exit within 20 s") {
                Msg::PtyData(_, chunk) => self.output.extend_from_slice(&chunk.data),
                Msg::ChildExited { code: c, signal: s, .. } => (code, signal) = (c, s),
                Msg::ExitReady { survivors, output_complete, .. } => {
                    while let Ok(Msg::PtyData(_, chunk)) = self.rx.try_recv() {
                        self.output.extend_from_slice(&chunk.data);
                    }
                    self.pty.close();
                    return (code, signal, survivors, output_complete);
                }
                _ => {}
            }
        }
    }
}

#[test]
fn a_command_prints_and_its_exit_code_comes_back() {
    let mut run = start(&["cmd.exe", "/d", "/c", "echo kairos-marker& exit 7"]);
    let (code, signal, survivors, complete) = run.finish();
    assert_eq!((code, signal), (Some(7), None));
    assert!(String::from_utf8_lossy(&run.output).contains("kairos-marker"), "{:?}", String::from_utf8_lossy(&run.output));
    assert!(survivors.is_empty());
    assert_eq!(complete, Some(true));
}

#[test]
fn input_reaches_the_command_and_resize_does_not_fail() {
    let mut run = start(&["cmd.exe", "/d", "/q"]);
    run.pty.resize(Dims { cols: 100, rows: 30 });
    assert!(run.pty.input.push(b"exit 5\r".to_vec()));
    assert_eq!(run.finish().0, Some(5));
}

#[test]
fn terminate_ends_the_whole_tree() {
    let mut run = start(&["cmd.exe", "/d", "/c", "cmd.exe /d /c ping -n 60 127.0.0.1"]);
    std::thread::sleep(Duration::from_millis(1_000));
    let before = run.pty.session.members().expect("members");
    assert!(before.len() >= 2, "the tree is in the job: {before:?}");
    let tx = run.tx.clone();
    run.pty.watch_terminate(Sid(1), Duration::from_millis(300), &tx);
    let (_, _, survivors, _) = run.finish();
    assert!(survivors.is_empty(), "{survivors:?}");
}

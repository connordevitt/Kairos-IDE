use super::*;

#[test]
fn exit_records_shrink_so_the_table_never_passes_its_row_budget() {
    assert_eq!(retained_exits(0, MAX_ROWS), 256);
    assert_eq!(retained_exits(256, MAX_ROWS), 256, "unchanged up to 256 live sessions");
    assert_eq!(retained_exits(257, MAX_ROWS), 255);
    assert_eq!(retained_exits(MAX_SESSIONS, MAX_ROWS), 112);
    for live in 0..=MAX_SESSIONS {
        assert!(live + retained_exits(live, MAX_ROWS) <= MAX_ROWS);
    }
    assert_eq!(retained_exits(MAX_ROWS + 1, MAX_ROWS), 0);
}

/// The fields of `SessionSummary` in the pty/v1 schema, sorted.
fn summary_fields() -> Vec<String> {
    let schema: Value = serde_json::from_str(include_str!("../../../../../packages/ksp/schema/pty/v1/common.schema.json")).unwrap();
    let defs = &schema["$defs"];
    let mut fields = Vec::new();
    for part in defs["SessionSummary"]["allOf"].as_array().unwrap() {
        let part = part["$ref"].as_str().map_or(part, |r| &defs[r.rsplit('/').next().unwrap()]);
        fields.extend(part["properties"].as_object().unwrap().keys().cloned());
    }
    fields.sort();
    fields
}

/// KAI-178: the widest rows `Host::summary` can write, at every live count the host allows.
#[test]
fn a_full_session_list_fits_one_control_frame() {
    let full_row = |state: &str, exit: Value| {
        json!({
            "session_id": "0".repeat(36), "runtime_epoch": 999_999, "cols": COLS_MAX, "rows": ROWS_MAX,
            "state": state, "pid": 9_999_999, "started_at": "2026-12-18T19:45:16.800Z", "lease_gen": 999_999,
            "last_input_seq": 99_999_999_999_u64, "head_seq": 99_999_999_999_u64, "oldest_seq": 99_999_999_999_u64,
            "model_applied_seq": 99_999_999_999_u64, "fidelity": "declared", "reads_paused": false, "exit": exit,
        })
    };
    // A field added to the rows must be added here too, or the size below means nothing. Conformance SP-07d
    // holds a real host's rows to the same schema.
    let mut fields: Vec<String> = full_row("running", Value::Null).as_object().unwrap().keys().cloned().collect();
    fields.sort();
    assert_eq!(fields, summary_fields());
    let row = |state: &str, exit: Value| full_row(state, exit).to_string().len() + 1;
    let live = row("terminating", Value::Null);
    let ended = row(
        "exited",
        json!({
            "reason": "host_drain", "exit_code": null, "signal": "SIGVTALRM", "output_complete": false,
            "tree_clean": false, "survivors": [9_999_999, 9_999_999, 9_999_999], "final_seq": 99_999_999_999_u64,
        }),
    );
    const ENVELOPE: usize = 512;
    for n in 0..=MAX_SESSIONS {
        let bytes = ENVELOPE + n * live + retained_exits(n, MAX_ROWS) * ended;
        assert!(bytes <= MAX_CONTROL_BODY, "{n} live sessions list in {bytes} bytes");
    }
    assert!(ENVELOPE + MAX_SESSIONS * live + MAX_RETAINED_EXITS * ended > MAX_CONTROL_BODY, "without the row budget the list would not fit");
}

#[test]
fn the_welcome_states_the_cap_in_force() {
    assert_eq!(limits(MAX_SESSIONS)["max_sessions"], 400);
    assert_eq!(limits(70)["max_sessions"], 70);
}

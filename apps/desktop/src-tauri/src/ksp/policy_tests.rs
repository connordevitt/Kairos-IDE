// Relay rules 2 and 8 and the outline 1.9a allowlists, frame by frame.
use super::*;
use crate::ksp::frame::{BIN_INPUT, BIN_OUTPUT, encode_binary, encode_control};
use serde_json::json;

const S1: &str = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195";
const S2: &str = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196";

fn req(ty: &str, body: Value) -> Vec<u8> {
    encode_control(&json!({ "v": 1, "kind": "req", "id": "r1", "type": ty, "body": body }))
}

fn evt(ty: &str, body: Value) -> Vec<u8> {
    encode_control(&json!({ "v": 1, "kind": "evt", "type": ty, "body": body }))
}

fn key(session: &str, epoch: u64) -> Value {
    json!({ "session_id": session, "runtime_epoch": epoch })
}

fn with(mut base: Value, extra: Value) -> Value {
    for (k, v) in extra.as_object().unwrap() {
        base[k] = v.clone();
    }
    base
}

fn attach(session: &str, epoch: u64, view: &str) -> Vec<u8> {
    req("session.attach", with(key(session, epoch), json!({ "after_seq": null, "view_id": view })))
}

fn input(session: &str, epoch: u32) -> Vec<u8> {
    encode_binary(BIN_INPUT, 0, session, epoch, 1, 3, b"ls\r")
}

fn control() -> Policy {
    Policy::new(ConnKind::Control)
}

fn bound_terminal() -> Policy {
    let mut p = Policy::new(ConnKind::Terminal);
    p.check_batch(&attach(S1, 2, "v1")).unwrap();
    p
}

/// Every request, event, and binary type in the M4 registry.
fn registry() -> Vec<(String, String)> {
    let text = include_str!("../../../../../packages/ksp/schema/ksp/v1/messages.json");
    let registry: Value = serde_json::from_str(text).unwrap();
    let rows = registry.get("messages").or_else(|| registry.get("rows")).and_then(Value::as_array).unwrap();
    rows.iter().map(|r| (r["type"].as_str().unwrap().to_string(), r["kind"].as_str().unwrap().to_string())).collect()
}

fn allowed_body(ty: &str) -> Value {
    match ty {
        "attention.set" => json!({ "op": "acknowledge" }),
        "attention.list" => json!({ "scope": "host", "open": true, "cursor": null, "limit": 50 }),
        _ => json!({}),
    }
}

#[test]
fn control_allowlist_passes_exactly_the_1_9a_types() {
    for (ty, kind) in registry() {
        let frame = if kind == "evt" { evt(&ty, json!({})) } else { req(&ty, allowed_body(&ty)) };
        let result = control().check_batch(&frame);
        let expected = kind == "req" && CONTROL_REQUESTS.contains(&ty.as_str());
        assert_eq!(result.is_ok(), expected, "{ty} ({kind}) on control: {result:?}");
    }
    // attention.set is not yet a registry row; the relay still passes its acknowledge variant.
    assert!(control().check_batch(&req("attention.set", json!({ "op": "acknowledge" }))).is_ok());
}

/// KAI-094 strategy section 6.5: the seven panel rows pass with their bodies
/// untouched; `remote.whoami` (remote role only) is refused.
#[test]
fn remote_panel_rows_pass_and_remote_only_rows_do_not() {
    let rows = [
        ("remote.status", json!({})),
        ("remote.configure", json!({ "command_id": "c1", "enabled": false })),
        ("device.pair_begin", json!({ "command_id": "c2", "access": "respond", "project_scope": "all" })),
        ("device.pair_cancel", json!({ "command_id": "c3", "offer_id": S1 })),
        ("device.list", json!({ "include_revoked": false })),
        ("device.update", json!({ "command_id": "c4", "device_id": S1, "access": "observe" })),
        ("device.revoke", json!({ "command_id": "c5", "device_id": S1, "reason": "lost" })),
    ];
    for (ty, body) in rows {
        assert!(CONTROL_REQUESTS.contains(&ty), "{ty}");
        assert!(control().check_batch(&req(ty, body)).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
    }
    let registered: Vec<String> = registry().into_iter().map(|(ty, _)| ty).collect();
    for ty in ["remote.status", "remote.configure", "device.pair_begin", "device.pair_cancel", "device.list", "device.update", "device.revoke", "remote.whoami"]
    {
        assert!(registered.iter().any(|r| r == ty), "{ty} is in the M4 registry");
    }
    assert!(control().check_batch(&req("remote.whoami", json!({}))).is_err());
    assert!(control().check_batch(&evt("remote.state", json!({}))).is_err(), "remote.state is a push, never sent by the webview");
}

#[test]
fn kai091_control_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI091_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI091_CONTROL_REQUESTS.len(), 12);
    // Neighbours that stay off: deletion, hook-only reports, and other writes.
    for ty in ["task.delete", "agent.report", "data.place", "data.ensure", "file.delete", "file.search", "workspace.create", "cleanup.execute"] {
        assert!(control().check_batch(&req(ty, json!({}))).is_err(), "{ty} stays off the control allowlist");
    }
}

#[test]
fn kai103_core_agent_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI103_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI103_CONTROL_REQUESTS, &["settings.get", "settings.update", "prompt.record"]);
}

#[test]
fn kai306_device_settings_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI306_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    // The phone's side never leaves the desktop.
    assert!(control().check_batch(&req("settings.device.report", json!({}))).is_err());
}

// KAI-127: Settings › Reports and Token analytics. usage.record stays off: the desktop never records usage.
#[test]
fn kai127_reports_and_analytics_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI127_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI127_CONTROL_REQUESTS.len(), 10);
    assert!(control().check_batch(&req("usage.record", json!({}))).is_err(), "usage.record stays off the control allowlist");
}

// KAI-128: the Schedule panel. Every schedule request is a control request, never terminal or an event.
#[test]
fn kai128_schedule_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI128_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI128_CONTROL_REQUESTS, &["schedule.list", "schedule.add", "schedule.cancel", "schedule.retime"]);
}

// KAI-129: the capacity panel's one read is a control request, never terminal or an event.
#[test]
fn kai129_capacity_entry_passes_on_control_and_stays_off_terminal() {
    assert!(CONTROL_REQUESTS.contains(&"capacity.get"));
    assert!(control().check_batch(&req("capacity.get", json!({}))).is_ok());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&req("capacity.get", json!({}))).is_err());
    assert!(control().check_batch(&evt("capacity.get", json!({}))).is_err());
}

// KAI-327: the launch sheets' worktree field's read is a control request, never terminal or an event.
#[test]
fn kai327_project_repositories_entry_passes_on_control_and_stays_off_terminal() {
    assert!(CONTROL_REQUESTS.contains(&"project.repositories"));
    assert!(control().check_batch(&req("project.repositories", json!({}))).is_ok());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&req("project.repositories", json!({}))).is_err());
    assert!(control().check_batch(&evt("project.repositories", json!({}))).is_err());
}

// KAI-173: the status bar's usage-limit read is a control request, never terminal or an event.
#[test]
fn kai173_usage_limits_entry_passes_on_control_and_stays_off_terminal() {
    assert!(CONTROL_REQUESTS.contains(&"usage.limits"));
    assert!(control().check_batch(&req("usage.limits", json!({}))).is_ok());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&req("usage.limits", json!({}))).is_err());
    assert!(control().check_batch(&evt("usage.limits", json!({}))).is_err());
}

// KAI-295: the task cleaner's requests are control requests, never terminal or events.
#[test]
fn kai295_cleaner_entries_pass_on_control_and_stay_off_terminal() {
    for name in ["cleaner.run", "cleaner.report", "cleaner.decide"] {
        assert!(CONTROL_REQUESTS.contains(&name));
        assert!(control().check_batch(&req(name, json!({}))).is_ok());
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(name, json!({}))).is_err());
        assert!(control().check_batch(&evt(name, json!({}))).is_err());
    }
}

// KAI-242: the launch menus' model list is a control request, never terminal or an event.
#[test]
fn kai242_models_list_passes_on_control_and_stays_off_terminal() {
    assert!(CONTROL_REQUESTS.contains(&"models.list"));
    assert!(control().check_batch(&req("models.list", json!({}))).is_ok());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&req("models.list", json!({}))).is_err());
    assert!(control().check_batch(&evt("models.list", json!({}))).is_err());
}

// KAI-195: the Drain now notice's read and its drain are control requests, never terminal or events.
#[test]
fn kai195_install_entries_pass_on_control_and_stay_off_terminal() {
    for kind in ["install.status", "install.drain"] {
        assert!(CONTROL_REQUESTS.contains(&kind));
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(kind, json!({}))).is_err());
        assert!(control().check_batch(&evt(kind, json!({}))).is_err());
    }
    assert!(control().check_batch(&req("install.status", json!({}))).is_ok());
}

// KAI-190: New Task's device read is a control request, never terminal or an event.
#[test]
fn kai190_launch_devices_entry_passes_on_control_and_stays_off_terminal() {
    assert!(CONTROL_REQUESTS.contains(&"launch.devices"));
    assert!(control().check_batch(&req("launch.devices", json!({}))).is_ok());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&req("launch.devices", json!({}))).is_err());
    assert!(control().check_batch(&evt("launch.devices", json!({}))).is_err());
}

// KAI-191: a cluster node's status and its screen tunnel are control requests, never terminal or events.
#[test]
fn kai191_node_entries_pass_on_control_and_stay_off_terminal() {
    for kind in ["node.status", "node.screen.open", "node.link", "node.accounts"] {
        assert!(CONTROL_REQUESTS.contains(&kind));
        assert!(control().check_batch(&req(kind, json!({}))).is_ok());
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(kind, json!({}))).is_err());
        assert!(control().check_batch(&evt(kind, json!({}))).is_err());
    }
}

// KAI-193 L4: the Devices and sync rows are control requests, never terminal or events.
#[test]
fn kai193_devices_sync_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI193_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} passes on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} stays off terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} is not an event");
    }
}

// KAI-193 L5: New Task's launch on another Mac goes through this Mac's kairosd.
#[test]
fn kai193_owner_request_entry_passes_on_control_and_stays_off_terminal() {
    assert!(CONTROL_REQUESTS.contains(&"owner.request"));
    assert!(control().check_batch(&req("owner.request", json!({}))).is_ok());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&req("owner.request", json!({}))).is_err());
}

// KAI-130: QChat's reads and commands are control requests, never terminal or events.
#[test]
fn kai130_qchat_entries_pass_on_control_and_stay_off_terminal() {
    for t in KAI130_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(t), "{t}");
        assert!(control().check_batch(&req(t, json!({}))).is_ok(), "{t}");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(t, json!({}))).is_err(), "{t}");
        assert!(control().check_batch(&evt(t, json!({}))).is_err(), "{t}");
    }
    assert_eq!(KAI130_CONTROL_REQUESTS, &["qchat.get", "qchat.send", "qchat.stop", "qchat.clear", "qchat.tab.create", "qchat.tab.close", "qchat.tab.select"]);
}

// KAI-156 lane D: the outputs rows are control requests, never terminal or events, and never on the compact queue.
#[test]
fn kai156_outputs_entries_pass_on_control_and_stay_off_terminal() {
    assert_eq!(KAI156_CONTROL_REQUESTS, &["file.outputs.list", "file.outputs.read", "file.outputs.open"]);
    for ty in KAI156_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(!QUEUE_CONTROL_REQUESTS.contains(ty), "{ty} stays off the compact queue");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
}

// KAI-338: file.resolve and file.open are control requests, never terminal or events, and never on the compact queue.
#[test]
fn kai338_file_link_entries_pass_on_control_and_stay_off_terminal() {
    assert_eq!(KAI338_CONTROL_REQUESTS, &["file.resolve", "file.open"]);
    for ty in KAI338_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(!QUEUE_CONTROL_REQUESTS.contains(ty), "{ty} stays off the compact queue");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
}

// KAI-122 lane H: the viewers' byte read is a control request, never terminal or an event.
#[test]
fn kai122_read_bytes_entry_passes_on_control_and_stays_off_terminal() {
    assert_eq!(KAI122_CONTROL_REQUESTS, &["file.read_bytes"]);
    for ty in KAI122_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
}

// KAI-241: Review's project view reads the main branch on control, never on a terminal or the compact queue.
#[test]
fn kai241_repo_status_passes_on_control_and_stays_off_terminal() {
    assert_eq!(KAI241_CONTROL_REQUESTS, &["file.repo_status"]);
    for ty in KAI241_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(!QUEUE_CONTROL_REQUESTS.contains(ty), "{ty} stays off the compact queue");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
}

// KAI-122 lane I: the LaTeX view's compile is a control request, never terminal or an event.
#[test]
fn kai122_compile_latex_passes_on_control_and_stays_off_terminal() {
    assert!(CONTROL_REQUESTS.contains(&"file.compile_latex"));
    assert!(control().check_batch(&req("file.compile_latex", json!({}))).is_ok());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&req("file.compile_latex", json!({}))).is_err());
    assert!(control().check_batch(&evt("file.compile_latex", json!({}))).is_err());
}

// KAI-118: notification.claim and notification.report.
#[test]
fn kai118_notification_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI118_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI118_CONTROL_REQUESTS, &["notification.claim", "notification.report"]);
}

// KAI-110 lane 1: development.get and development.mutate.
#[test]
fn kai110_lane1_development_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI110_LANE1_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI110_LANE1_CONTROL_REQUESTS, &["development.get", "development.mutate"]);
    // development.updated is an event a subscription carries, never a request the webview sends.
    assert!(control().check_batch(&req("development.updated", json!({}))).is_err());
}

// KAI-110 lane 5: development.fq_projects and development.import_fq.
#[test]
fn kai110_lane5_fq_import_entries_pass_on_control_and_stay_off_terminal() {
    for ty in KAI110_LANE5_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI110_LANE5_CONTROL_REQUESTS, &["development.fq_projects", "development.import_fq"]);
}

#[test]
fn kai091_lane10_agent_update_passes_on_control_and_stays_off_terminal() {
    for ty in KAI091_LANE10_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI091_LANE10_CONTROL_REQUESTS, &["agent.update"]);
    // agent.updated is an event a subscription carries, never a request the webview sends.
    assert!(control().check_batch(&req("agent.updated", json!({}))).is_err());
}

#[test]
fn kai104_agent_activity_passes_on_control_and_stays_off_terminal() {
    for ty in KAI104_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI104_CONTROL_REQUESTS, &["agent.activity"]);
}

// KAI-110 lane 3: the project wizard's requests pass on control and stay off terminal.
#[test]
fn kai110_lane3_project_wizard_passes_on_control_and_stays_off_terminal() {
    for ty in KAI110_LANE3_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI110_LANE3_CONTROL_REQUESTS, &["project.discover", "project.github_check", "project.setup", "project.choose_path", "project.validate"]);
}

// KAI-110 lane 2: the development tool rows pass on control only, and every one is a registry row.
#[test]
fn kai110_lane2_development_entries_pass_on_control_and_stay_off_terminal() {
    let registered: Vec<String> = registry().into_iter().map(|(ty, _)| ty).collect();
    for ty in KAI110_LANE2_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(registered.iter().any(|r| r == ty), "{ty} is in the M4 registry");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    assert_eq!(KAI110_LANE2_CONTROL_REQUESTS.len(), 9);
}

#[test]
fn hello_and_hook_operations_are_refused() {
    let hello = req("hello", json!({ "token": "x", "role": "desktop" }));
    assert!(control().check_batch(&hello).is_err());
    assert!(Policy::new(ConnKind::Terminal).check_batch(&hello).is_err());
    assert!(control().check_batch(&req("agent.report", json!({ "kind": "stage" }))).is_err());
    for op in ["raise", "clear", ""] {
        assert!(control().check_batch(&req("attention.set", json!({ "op": op }))).is_err(), "{op}");
    }
    assert!(control().check_batch(&req("attention.set", json!({}))).is_err());
}

#[test]
fn attention_list_body_rule() {
    assert!(control().check_batch(&req("attention.list", json!({ "scope": "host", "open": true }))).is_ok());
    for body in [json!({ "scope": "task", "open": true }), json!({ "scope": "host", "open": false }), json!({ "scope": "host" }), json!({})] {
        assert!(control().check_batch(&req("attention.list", body.clone())).is_err(), "{body}");
    }
}

#[test]
fn only_requests_leave_a_control_connection() {
    let res = encode_control(&json!({ "v": 1, "kind": "res", "id": "r1", "type": "project.list", "ok": true, "body": {} }));
    assert!(control().check_batch(&res).is_err());
    assert!(control().check_batch(&evt("terminal.ack", with(key(S1, 2), json!({ "view_id": "v1", "through_seq": 1 })))).is_err());
    assert!(control().check_batch(&evt("project.list", json!({}))).is_err());
    assert!(control().check_batch(&input(S1, 2)).is_err(), "binary input on control");
}

#[test]
fn terminal_allowlist_passes_exactly_the_1_9a_types() {
    for (ty, kind) in registry() {
        let mut p = bound_terminal();
        let body = with(
            key(S1, 2),
            json!({ "view_id": "v1", "after_seq": null, "max_bytes": 1, "takeover": false, "cols": 80, "rows": 24, "lease_gen": 1, "through_seq": 1 }),
        );
        let frame = match kind.as_str() {
            "evt" => evt(&ty, body),
            "binary" => input(S1, 2),
            _ => req(&ty, body),
        };
        let result = p.check_batch(&frame);
        let expected = match kind.as_str() {
            "evt" => ty == TERMINAL_EVENT,
            "binary" => true,
            _ => TERMINAL_REQUESTS.contains(&ty.as_str()),
        };
        assert_eq!(result.is_ok(), expected, "{ty} ({kind}) on terminal: {result:?}");
    }
}

#[test]
fn terminal_ack_is_the_only_event_a_terminal_connection_sends() {
    let mut p = bound_terminal();
    assert!(p.check_batch(&evt("terminal.ack", with(key(S1, 2), json!({ "view_id": "v1", "through_seq": 9 })))).is_ok());
    for ty in ["terminal.input_ack", "connection.error", "session.state", "x.custom"] {
        assert!(p.check_batch(&evt(ty, with(key(S1, 2), json!({ "view_id": "v1" })))).is_err(), "{ty}");
    }
}

#[test]
fn binary_rules() {
    let mut p = bound_terminal();
    assert!(p.check_batch(&input(S1, 2)).is_ok());
    assert!(p.check_batch(&encode_binary(BIN_OUTPUT, 0, S1, 2, 1, 0, b"x")).is_err(), "output from the webview");
    assert!(p.check_batch(&encode_binary(0x04, 0, S1, 2, 1, 0, b"x")).is_err(), "model_feed");
    assert!(p.check_batch(&encode_binary(BIN_INPUT, 1, S1, 2, 1, 3, b"x")).is_err(), "flags");
    assert!(p.check_batch(&encode_binary(BIN_INPUT, 0, S1, 2, 1, 3, &vec![0; 65_537])).is_err(), "over max_input_payload");
    assert!(p.check_batch(&encode_binary(BIN_INPUT, 0, S1, 2, 1, 3, &vec![0; 65_536])).is_ok());
    let mut reserved = input(S1, 2);
    reserved[8 + 2] = 1;
    assert!(p.check_batch(&reserved).is_err(), "binary reserved");
}

#[test]
fn rule_8_first_attach_binds_session_epoch_and_view() {
    let mut p = Policy::new(ConnKind::Terminal);
    assert!(p.check_batch(&input(S1, 2)).is_err(), "input before attach");
    assert!(p.check_batch(&req("lease.acquire", with(key(S1, 2), json!({ "view_id": "v1", "takeover": false })))).is_err(), "lease before attach");
    assert!(p.check_batch(&req("terminal.snapshot", with(key(S1, 2), json!({ "max_bytes": 1 })))).is_err(), "snapshot before attach");
    p.check_batch(&attach(S1, 2, "v1")).unwrap();
    assert_eq!(p.binding(), Some(&Binding { session_id: S1.into(), runtime_epoch: 2, view_id: "v1".into() }));

    // Same key and view: re-attach, lease, resize, snapshot, ack, and input pass.
    assert!(p.check_batch(&attach(S1, 2, "v1")).is_ok());
    assert!(p.check_batch(&req("lease.acquire", with(key(S1, 2), json!({ "view_id": "v1", "takeover": true })))).is_ok());
    assert!(p.check_batch(&req("terminal.resize", with(key(S1, 2), json!({ "cols": 80, "rows": 24, "lease_gen": 3 })))).is_ok());
    assert!(p.check_batch(&req("terminal.snapshot", with(key(S1, 2), json!({ "max_bytes": 4096 })))).is_ok());
    assert!(p.check_batch(&input(S1, 2)).is_ok());

    // Another session, epoch, or view is refused, on every frame type.
    assert!(p.check_batch(&attach(S2, 2, "v1")).is_err());
    assert!(p.check_batch(&attach(S1, 3, "v1")).is_err());
    assert!(p.check_batch(&attach(S1, 2, "v2")).is_err());
    assert!(p.check_batch(&req("lease.acquire", with(key(S1, 2), json!({ "view_id": "v2", "takeover": true })))).is_err());
    assert!(p.check_batch(&req("lease.acquire", with(key(S2, 2), json!({ "view_id": "v1", "takeover": true })))).is_err());
    assert!(p.check_batch(&req("terminal.resize", with(key(S1, 3), json!({ "cols": 80, "rows": 24, "lease_gen": 3 })))).is_err());
    assert!(p.check_batch(&req("terminal.resize", with(key(S1, 2), json!({ "cols": 80, "rows": 24, "lease_gen": 3, "view_id": "v2" })))).is_err());
    assert!(p.check_batch(&req("terminal.snapshot", with(key(S2, 2), json!({ "max_bytes": 1 })))).is_err());
    assert!(p.check_batch(&evt("terminal.ack", with(key(S1, 2), json!({ "view_id": "v2", "through_seq": 1 })))).is_err());
    assert!(p.check_batch(&input(S2, 2)).is_err());
    assert!(p.check_batch(&input(S1, 3)).is_err());
    assert_eq!(p.binding().unwrap().session_id, S1, "a refused frame never rebinds");
}

#[test]
fn rule_8_refuses_malformed_keys() {
    let mut p = Policy::new(ConnKind::Terminal);
    for body in [
        json!({ "session_id": S1.to_uppercase(), "runtime_epoch": 2, "after_seq": null, "view_id": "v" }),
        json!({ "session_id": S1, "runtime_epoch": 2.0, "after_seq": null, "view_id": "v" }),
        json!({ "session_id": S1, "runtime_epoch": -1, "after_seq": null, "view_id": "v" }),
        json!({ "session_id": S1, "runtime_epoch": "2", "after_seq": null, "view_id": "v" }),
        json!({ "session_id": S1, "runtime_epoch": 2, "after_seq": null }),
        json!({ "session_id": S1, "runtime_epoch": 2, "after_seq": null, "view_id": 5 }),
    ] {
        assert!(p.check_batch(&req("session.attach", body.clone())).is_err(), "{body}");
    }
    assert!(p.binding().is_none());
}

#[test]
fn a_batch_is_all_or_nothing() {
    let mut p = Policy::new(ConnKind::Terminal);
    // A batch that would bind, then breaks a rule, leaves the connection unbound.
    let batch = [attach(S1, 2, "v1"), input(S2, 2)].concat();
    assert!(p.check_batch(&batch).is_err());
    assert!(p.binding().is_none());
    let ok = [attach(S1, 2, "v1"), input(S1, 2), evt("terminal.ack", with(key(S1, 2), json!({ "view_id": "v1", "through_seq": 1 })))].concat();
    assert!(p.check_batch(&ok).is_ok());
    let mut c = control();
    assert!(c.check_batch(&[req("project.list", json!({})), req("agent.report", json!({}))].concat()).is_err());
}

#[test]
fn malformed_frames_are_refused() {
    let mut c = control();
    let good = req("project.list", json!({}));
    assert!(c.check_batch(&[]).is_err(), "empty");
    assert!(c.check_batch(&good[..good.len() - 1]).is_err(), "cut short");
    let mut flags = good.clone();
    flags[5] = 1;
    assert!(c.check_batch(&flags).is_err(), "header flags");
    let mut bad = vec![0, 0, 0, 3, 1, 0, 0, 0];
    bad.extend_from_slice(b"{x}");
    assert!(c.check_batch(&bad).is_err(), "not JSON");
    let mut surrogate = vec![];
    let body = br#"{"v":1,"kind":"req","id":"1","type":"project.list\ud800","body":{}}"#;
    surrogate.extend_from_slice(&(body.len() as u32).to_be_bytes());
    surrogate.extend_from_slice(&[1, 0, 0, 0]);
    surrogate.extend_from_slice(body);
    assert!(c.check_batch(&surrogate).is_err(), "lone surrogate");
}

/// The shared envelope fixtures (`packages/ksp/schema/ksp/v1/fixtures/envelope`).
/// Every invalid one is refused. Every valid request passes the envelope check
/// (the relay then refuses `hello` and `anything` by the allowlist).
#[test]
fn shared_envelope_fixtures() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/ksp/schema/ksp/v1/fixtures/envelope");
    let mut counted = (0, 0);
    for (group, valid) in [("valid", true), ("invalid", false)] {
        for entry in std::fs::read_dir(dir.join(group)).unwrap() {
            let path = entry.unwrap().path();
            let fixture: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let message = fixture["message"].as_object().unwrap().clone();
            let result = envelope_of(&message);
            if valid {
                counted.0 += 1;
                let is_client_kind = matches!(message["kind"].as_str(), Some("req" | "evt"));
                assert_eq!(result.is_ok(), is_client_kind, "{}", path.display());
            } else {
                counted.1 += 1;
                let refused_by_relay = result.is_err() || message["kind"] == "res";
                assert!(refused_by_relay, "{}", path.display());
                // Responses never pass check_batch at all.
                assert!(control().check_batch(&encode_control(&Value::Object(message))).is_err(), "{}", path.display());
            }
        }
    }
    assert!(counted.0 >= 5 && counted.1 >= 11, "{counted:?}");
}

// ---- review finding 5: the binding holds once kairosd accepts the attach ----

fn attach_as(id: &str, session: &str, epoch: u64, view: &str) -> Vec<u8> {
    let body = with(key(session, epoch), json!({ "after_seq": null, "view_id": view }));
    encode_control(&json!({ "v": 1, "kind": "req", "id": id, "type": "session.attach", "body": body }))
}

fn answer(id: &str, ty: &str, ok: bool) -> Map<String, Value> {
    let message = if ok {
        json!({ "v": 1, "kind": "res", "id": id, "type": ty, "ok": true, "body": {} })
    } else {
        json!({ "v": 1, "kind": "res", "id": id, "type": ty, "ok": false, "error": { "code": "E_STALE_EPOCH", "message": "m", "retryable": false } })
    };
    message.as_object().unwrap().clone()
}

#[test]
fn rule_8_binding_is_provisional_until_kairosd_answers_the_attach() {
    let mut p = Policy::new(ConnKind::Terminal);
    p.check_batch(&attach_as("a1", S1, 2, "v1")).unwrap();
    assert!(!p.attached() && p.awaiting_attach());
    // Frames pipelined behind the attach are checked against it.
    assert!(p.check_batch(&input(S1, 2)).is_ok());
    assert!(p.check_batch(&req("lease.acquire", with(key(S1, 2), json!({ "view_id": "v1", "takeover": false })))).is_ok());
    assert!(p.check_batch(&input(S1, 3)).is_err());

    // Other answers, events, and unknown ids change nothing.
    p.note_inbound(&answer("a9", "session.attach", false));
    p.note_inbound(&answer("a1", "lease.acquire", false));
    p.note_inbound(json!({ "v": 1, "kind": "evt", "id": "a1", "type": "session.attach", "body": {} }).as_object().unwrap());
    assert!(p.binding().is_some() && p.awaiting_attach() && !p.attached());

    // kairosd refuses it: unbound, so a corrected attach binds.
    p.note_inbound(&answer("a1", "session.attach", false));
    assert!(p.binding().is_none() && !p.awaiting_attach());
    assert!(p.check_batch(&input(S1, 2)).is_err(), "nothing passes before the next attach");
    p.check_batch(&attach_as("a2", S1, 3, "v1")).unwrap();
    p.note_inbound(&answer("a2", "session.attach", true));
    assert!(p.attached() && !p.awaiting_attach());
    assert_eq!(p.binding().unwrap().runtime_epoch, 3);

    // Confirmed, a refused re-attach keeps the binding.
    p.check_batch(&attach_as("a3", S1, 3, "v1")).unwrap();
    assert!(!p.awaiting_attach(), "re-attaches of a confirmed binding are not tracked");
    p.note_inbound(&answer("a3", "session.attach", false));
    assert!(p.attached());
    assert!(p.check_batch(&attach_as("a4", S1, 2, "v1")).is_err());
}

#[test]
fn rule_8_one_refused_attach_of_two_keeps_the_binding_pending() {
    let mut p = Policy::new(ConnKind::Terminal);
    p.check_batch(&[attach_as("a1", S1, 2, "v1"), attach_as("a2", S1, 2, "v1")].concat()).unwrap();
    p.note_inbound(&answer("a1", "session.attach", false));
    assert!(p.binding().is_some() && p.awaiting_attach(), "a2 is still unanswered");
    p.note_inbound(&answer("a2", "session.attach", true));
    assert!(p.attached() && !p.awaiting_attach());
}

#[test]
fn rule_8_unanswered_attaches_are_bounded() {
    let mut p = Policy::new(ConnKind::Terminal);
    for n in 0..MAX_PENDING_ATTACHES {
        p.check_batch(&attach_as(&format!("a{n}"), S1, 2, "v1")).unwrap();
    }
    assert!(p.check_batch(&attach_as("over", S1, 2, "v1")).is_err());
    p.note_inbound(&answer("a0", "session.attach", true));
    assert!(p.check_batch(&attach_as("after", S1, 2, "v1")).is_ok(), "confirmed, re-attach is not counted");
}

#[test]
fn rule_8_a_refused_batch_records_no_pending_attach() {
    let mut p = Policy::new(ConnKind::Terminal);
    assert!(p.check_batch(&[attach_as("a1", S1, 2, "v1"), input(S2, 2)].concat()).is_err());
    assert!(p.binding().is_none() && !p.awaiting_attach());
}

#[test]
fn rule_8_refuses_an_epoch_wider_than_u32() {
    let mut p = Policy::new(ConnKind::Terminal);
    assert!(p.check_batch(&attach(S1, u64::from(u32::MAX) + 1, "v1")).is_err(), "2^32 is past M4 Epoch");
    assert!(p.binding().is_none());
    p.check_batch(&attach(S1, u64::from(u32::MAX), "v1")).unwrap();
    assert_eq!(p.binding().unwrap().runtime_epoch, u32::MAX);
    assert!(p.check_batch(&input(S1, u32::MAX)).is_ok());
    let wide = with(key(S1, u64::MAX), json!({ "cols": 80, "rows": 24, "lease_gen": 3 }));
    assert!(p.check_batch(&req("terminal.resize", wide)).is_err());
}

// ---- KAI-119 (outline 3.4): the compact queue's read-only allowlist ----

#[test]
fn the_read_only_control_policy_passes_only_the_queue_reads() {
    for ty in QUEUE_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is on the control allowlist too");
        assert!(Policy::read_only_control().check_batch(&req(ty, allowed_body(ty))).is_ok(), "{ty}");
    }
    for ty in CONTROL_REQUESTS.iter().filter(|ty| !QUEUE_CONTROL_REQUESTS.contains(ty)) {
        let err = Policy::read_only_control().check_batch(&req(ty, allowed_body(ty))).unwrap_err();
        assert!(err.0.contains("read-only"), "{ty}: {}", err.0);
    }
    // One refused frame refuses the whole batch.
    let batch = [req("task.list", json!({})), req("task.update", json!({}))].concat();
    assert!(Policy::read_only_control().check_batch(&batch).is_err());
    assert!(Policy::read_only_control().check_batch(&input(S1, 2)).is_err(), "no binary on a control connection");
}

// KAI-116 (M19): the canvas panel's requests pass on control and stay off terminal; the agent's
// side (open, ack, reply, typing) never leaves the workbench.
#[test]
fn kai116_canvas_panel_passes_on_control_and_the_agent_side_stays_off() {
    for ty in KAI116_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
    for ty in ["canvas.open", "canvas.ack", "canvas.reply", "canvas.typing"] {
        assert!(control().check_batch(&req(ty, json!({}))).is_err(), "{ty} is the agent's side");
    }
}

// KAI-119 (M19): the draft, browser, and frame rows pass on control and stay off terminal.
#[test]
fn kai119_canvas_draft_browser_and_frame_pass_on_control_only() {
    assert_eq!(KAI119_CONTROL_REQUESTS, &["canvas.draft.get", "canvas.draft.put", "canvas.browser", "canvas.frame"]);
    for ty in KAI119_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(Policy::read_only_control().check_batch(&req(ty, json!({}))).is_err(), "{ty} stays off the compact queue");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
}

// KAI-298: per-project encrypted Vault requests pass on the workbench control connection and stay
// off terminal connections and the compact queue's read-only allowlist.
#[test]
fn kai298_vault_requests_pass_on_control_only() {
    assert_eq!(KAI298_CONTROL_REQUESTS.len(), 13);
    for ty in KAI298_CONTROL_REQUESTS {
        assert!(CONTROL_REQUESTS.contains(ty), "{ty} is in CONTROL_REQUESTS");
        assert!(control().check_batch(&req(ty, json!({}))).is_ok(), "{ty} on control");
        assert!(Policy::new(ConnKind::Terminal).check_batch(&req(ty, json!({}))).is_err(), "{ty} on terminal");
        assert!(Policy::read_only_control().check_batch(&req(ty, json!({}))).is_err(), "{ty} stays off the compact queue");
        assert!(control().check_batch(&evt(ty, json!({}))).is_err(), "{ty} as an event");
    }
}

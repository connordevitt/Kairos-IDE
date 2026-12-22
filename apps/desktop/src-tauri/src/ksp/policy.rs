// The relay's outgoing-frame gate (M13 section 9.3 relay rules 2 and 8, and
// the outline 1.9a allowlist). Every frame the webview hands to `ksp_send` is
// checked here before any byte reaches the socket. This file is pure: no
// sockets, no Tauri, so every rule has a direct unit test.
use serde_json::{Map, Value};

use super::frame::{self, FRAME_BINARY, FRAME_CONTROL};

/// The two connection kinds `ksp_open` accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnKind {
    Control,
    Terminal,
}

impl ConnKind {
    pub fn parse(kind: &str) -> Option<Self> {
        match kind {
            "control" => Some(Self::Control),
            "terminal" => Some(Self::Terminal),
            _ => None,
        }
    }

    /// The capability the relay asks for in `hello` (M13 section 9.3 command table).
    pub fn capability(self) -> &'static str {
        match self {
            Self::Control => "event.push",
            Self::Terminal => "terminal.stream",
        }
    }
}

/// Outline 1.9a item 1: the request types a control connection may send,
/// plus the KAI-091 IDE MVP entries (task and project setup, context reads,
/// session and workspace views, and the M17 file API). kairosd still checks
/// each one's role, schema, and scope; this list only gates what may leave.
pub const CONTROL_REQUESTS: &[&str] = &[
    "project.list",
    "task.list",
    "task.get",
    "agent.get",
    "attention.list",
    "session.create",
    "session.terminate",
    "session.resume",
    // KAI-220: an agent's Pause button (Play is session.resume).
    "session.pause",
    "attention.set",
    "attention.notice_view",
    "status.feedback",
    "event.subscribe",
    // KAI-094 strategy section 6.5: the Remote access panel. `remote.whoami`
    // and the remote-role rows stay off the desktop.
    "remote.status",
    "remote.configure",
    "device.pair_begin",
    "device.pair_cancel",
    "device.list",
    "device.update",
    "device.revoke",
    // KAI-091 lane contract, added by lane 1.
    "task.create",
    "task.update",
    "project.create",
    "project.add_repository",
    "context.read",
    "session.list",
    "workspace.inspect",
    "file.list",
    "file.read",
    "file.stat",
    "file.save",
    // KAI-091 lane 9: read-only review diff.
    "file.diff",
    // KAI-091 Wave 2 lane 10: agent labels.
    "agent.update",
    // KAI-104: an agent's live activity line.
    "agent.activity",
    // KAI-103: core agent settings and the sheets' launch prompt.
    "settings.get",
    "settings.update",
    // KAI-295: Settings › Task cleaner (start a run, read its report, archive or keep a task).
    "cleaner.run",
    "cleaner.report",
    "cleaner.decide",
    "prompt.record",
    // KAI-306: a paired phone's own settings (Settings, the device menu). settings.device.report is the
    // phone's side and stays off the desktop. An older kairosd answers that it does not know them.
    "settings.device.get",
    "settings.device.update",
    // KAI-110 lane 3: the project wizard (project.choose_path is desktop only in the registry).
    "project.discover",
    "project.github_check",
    "project.setup",
    "project.choose_path",
    "project.validate",
    // KAI-110 lane 1: the development process (Process view, development.json).
    "development.get",
    "development.mutate",
    // KAI-110 lane 5: Import from Focus Queue (the Process view's import entry, behind a confirm).
    "development.fq_projects",
    "development.import_fq",
    // KAI-110 lane 2: development steward, agent contracts, guidelines, and the project map.
    "development.guideline",
    "development.sync",
    "development.steward_state",
    "development.contracts",
    "development.contract_sign",
    "development.contract_revoke",
    "development.contract_discard_draft",
    "development.contract_generate",
    "development.map",
    // KAI-118: M20 device delivery receipts (the OS channel claims a record before its banner).
    "notification.claim",
    "notification.report",
    // KAI-116 (M19): the canvas panel. canvas.open, ack, reply, and typing are the agent's side.
    "canvas.list",
    "canvas.get",
    "canvas.read",
    "canvas.watch",
    "canvas.feedback",
    "canvas.upload",
    "canvas.end",
    // KAI-119 (M19): the canvas draft that survives a UI restart, the browser surface, and the phone's frame path.
    "canvas.draft.get",
    "canvas.draft.put",
    "canvas.browser",
    "canvas.frame",
    // KAI-127: Settings › Reports (M11 runs, schedules, and history) and Token analytics (M10).
    // usage.sessions needs KAI-127's kairosd; an older kairosd answers that it does not know it.
    "report.generate",
    "report.cancel",
    "report.mark_read",
    "report.schedule_set",
    "report.schedule_delete",
    "report.list",
    "report.get",
    "report.schedules",
    "usage.query",
    "usage.sessions",
    // KAI-128: the Schedule panel (scheduled agent launches, prompts to existing agents, run history).
    // An older kairosd answers that it does not know them; the panel then shows a plain note.
    "schedule.list",
    "schedule.add",
    "schedule.cancel",
    "schedule.retime",
    // KAI-129: the capacity panel (this Mac's CPU and memory load). Read-only; an older kairosd
    // answers that it does not know it, and the panel says the reading is unavailable.
    "capacity.get",
    // KAI-327: the worktree field of New Task and New Agent (a project's checkouts and its folder).
    // Read-only; an older kairosd answers that it does not know it, and the sheets hide the field.
    "project.repositories",
    // KAI-173: the status bar's provider usage-limit meters. Read-only; an older kairosd answers
    // that it does not know it, and the status bar shows no meters.
    "usage.limits",
    // KAI-242: each provider CLI's own model list, for the launch menus. Read-only; an older kairosd
    // answers that it does not know it, and the menus keep their built-in lists.
    "models.list",
    // KAI-190: New Task's Device box (this Mac and the tailnet's desktops). Read-only; an older
    // kairosd answers that it does not know it, and the box lists this Mac alone.
    "launch.devices",
    // KAI-191: the chosen cluster node. node.status reads it over SSH; node.screen.open holds a tunnel
    // on this Mac's loopback for Open screen. An older kairosd answers that it does not know them.
    "node.status",
    "node.screen.open",
    "node.link",
    // KAI-306: each agent CLI's sign-in state on a cluster node. Signing in is no KSP request: it opens
    // a terminal window on this computer (accounts.rs `node_sign_in`).
    "node.accounts",
    // KAI-195: the Drain now notice at the top of Focus. install.status reads what this Mac owes a
    // drain; install.drain starts one (the button press is the maintainer's approval). An older kairosd
    // answers that it does not know them, and the notice stays hidden.
    "install.status",
    "install.drain",
    // KAI-193 L5 (M21 section 8): New Task's launch on another Mac, sent through this Mac's kairosd
    // to the owner. An older kairosd answers that it does not know it, and the launch says so.
    "owner.request",
    // KAI-122 lane H: one base64 page of a file's bytes for the image and PDF viewers. Read-only;
    // an older kairosd answers that it does not know it, and the viewer says it needs the update.
    "file.read_bytes",
    // KAI-241: Review's project view, the main branch against origin.
    "file.repo_status",
    // KAI-122 lane I: Review's LaTeX view (compile a .tex under a Files root to PDF with Tectonic).
    // Read-only for the root; an older kairosd answers that it does not know it, and the view says
    // the updated Kairos service is needed.
    "file.compile_latex",
    // KAI-130: QChat (the orchestrator chat). kairosd runs each turn; the desktop reads and steers the
    // transcript. An older kairosd answers that it does not know them, and the panel says so.
    "qchat.get",
    "qchat.send",
    "qchat.stop",
    "qchat.clear",
    "qchat.tab.create",
    "qchat.tab.close",
    "qchat.tab.select",
    // KAI-156 lane D: the task view's Outputs list (the task's outputs/ folder, confined by kairosd),
    // its reads, and Reveal in Finder / open in the default app. An older kairosd answers that it does
    // not know them, and the list says the updated Kairos service is needed.
    "file.outputs.list",
    "file.outputs.read",
    "file.outputs.open",
    // KAI-338: chat file links resolve to a Kairos FileRoot (Query) and double-click / outside-root
    // links open or reveal files on this Mac through /usr/bin/open (receipted Mutation).
    "file.resolve",
    "file.open",
    // KAI-193 L4 (M21 section 10): Settings › Devices and the title-bar sync pill. The rows ship
    // dark; an older kairosd answers that it does not know them, and the screen says "not
    // available yet". sync.* is L1's, peer.* is L2's, and sync.files.conflicts is L3's.
    "sync.status",
    "sync.catalog",
    "sync.project.add",
    "sync.project.remove",
    "sync.files.conflicts",
    "peer.list",
    "peer.github",
    "peer.configure",
    "peer.join_request",
    "peer.join_approve",
    "peer.join_deny",
    "peer.revoke",
    // KAI-298: per-project encrypted Vault for secrets and environment variables.
    "vault.status",
    "vault.list",
    "vault.set",
    "vault.delete",
    "vault.reveal",
    "vault.import_env",
    "vault.configure",
    "vault.unlock",
    "vault.lock",
    "vault.exec",
    "vault.request",
    "vault.dismiss_request",
    "vault.audit",
    // KAI-340: project archive, restore, preview, list, and permanent deletion.
    "project.lifecycle.preview",
    "project.archive.list",
    "project.archive",
    "project.restore",
    "project.delete",
];

/// KAI-298's entries above (per-project encrypted Vault).
pub const KAI298_CONTROL_REQUESTS: &[&str] = &[
    "vault.status",
    "vault.list",
    "vault.set",
    "vault.delete",
    "vault.reveal",
    "vault.import_env",
    "vault.configure",
    "vault.unlock",
    "vault.lock",
    "vault.exec",
    "vault.request",
    "vault.dismiss_request",
    "vault.audit",
];

/// KAI-193 L4's entries above (the Devices and sync screen).
pub const KAI193_CONTROL_REQUESTS: &[&str] = &[
    "sync.status",
    "sync.catalog",
    "sync.project.add",
    "sync.project.remove",
    "sync.files.conflicts",
    "peer.list",
    "peer.github",
    "peer.configure",
    "peer.join_request",
    "peer.join_approve",
    "peer.join_deny",
    "peer.revoke",
];

/// KAI-156 lane D's entries above (the task outputs view).
pub const KAI156_CONTROL_REQUESTS: &[&str] = &["file.outputs.list", "file.outputs.read", "file.outputs.open"];

/// KAI-338's entries above (chat file links and Review Worktree double-click native open).
pub const KAI338_CONTROL_REQUESTS: &[&str] = &["file.resolve", "file.open"];

/// KAI-122 lane H's entry above (the binary file viewers' byte read).
pub const KAI122_CONTROL_REQUESTS: &[&str] = &["file.read_bytes"];

/// KAI-241's entry above (Review's project view).
pub const KAI241_CONTROL_REQUESTS: &[&str] = &["file.repo_status"];

/// KAI-130's entries above (QChat).
pub const KAI130_CONTROL_REQUESTS: &[&str] =
    &["qchat.get", "qchat.send", "qchat.stop", "qchat.clear", "qchat.tab.create", "qchat.tab.close", "qchat.tab.select"];

/// KAI-128's entries above (the Schedule panel).
pub const KAI128_CONTROL_REQUESTS: &[&str] = &["schedule.list", "schedule.add", "schedule.cancel", "schedule.retime"];

/// KAI-127's entries above (Settings › Reports and Token analytics).
pub const KAI127_CONTROL_REQUESTS: &[&str] = &[
    "report.generate",
    "report.cancel",
    "report.mark_read",
    "report.schedule_set",
    "report.schedule_delete",
    "report.list",
    "report.get",
    "report.schedules",
    "usage.query",
    "usage.sessions",
];

/// KAI-118's entries above (M20 device delivery claims and receipts).
pub const KAI118_CONTROL_REQUESTS: &[&str] = &["notification.claim", "notification.report"];

/// KAI-116's entries above (the M19 canvas panel).
pub const KAI116_CONTROL_REQUESTS: &[&str] = &["canvas.list", "canvas.get", "canvas.read", "canvas.watch", "canvas.feedback", "canvas.upload", "canvas.end"];

/// KAI-119's entries above (the M19 canvas draft, Open in browser, and the frame path).
pub const KAI119_CONTROL_REQUESTS: &[&str] = &["canvas.draft.get", "canvas.draft.put", "canvas.browser", "canvas.frame"];

/// KAI-110 lane 5's entries above (the Focus Queue project list and the import).
pub const KAI110_LANE5_CONTROL_REQUESTS: &[&str] = &["development.fq_projects", "development.import_fq"];

/// KAI-110 lane 1's entries above (the development process read and its mutations).
pub const KAI110_LANE1_CONTROL_REQUESTS: &[&str] = &["development.get", "development.mutate"];

/// KAI-103's entries above (Settings sheet and the New Task / New Agent launch prompt).
pub const KAI103_CONTROL_REQUESTS: &[&str] = &["settings.get", "settings.update", "prompt.record"];

/// KAI-306's entries above (a paired phone's own settings).
pub const KAI306_CONTROL_REQUESTS: &[&str] = &["settings.device.get", "settings.device.update"];

/// KAI-110 lane 2's entries above (the steward, agent contracts, guidelines, and the project map).
pub const KAI110_LANE2_CONTROL_REQUESTS: &[&str] = &[
    "development.guideline",
    "development.sync",
    "development.steward_state",
    "development.contracts",
    "development.contract_sign",
    "development.contract_revoke",
    "development.contract_discard_draft",
    "development.contract_generate",
    "development.map",
];

/// KAI-091 Wave 2 lane 10's entry above (agent title and description).
pub const KAI091_LANE10_CONTROL_REQUESTS: &[&str] = &["agent.update"];

/// KAI-104's entry above (an agent's live activity line).
pub const KAI104_CONTROL_REQUESTS: &[&str] = &["agent.activity"];

/// KAI-110 lane 3's entries above (the project wizard).
pub const KAI110_LANE3_CONTROL_REQUESTS: &[&str] = &["project.discover", "project.github_check", "project.setup", "project.choose_path", "project.validate"];

/// The KAI-091 entries above, so a test can name exactly what the MVP added.
pub const KAI091_CONTROL_REQUESTS: &[&str] = &[
    "task.create",
    "task.update",
    "project.create",
    "project.add_repository",
    "context.read",
    "session.list",
    "workspace.inspect",
    "file.list",
    "file.read",
    "file.stat",
    "file.save",
    // KAI-091 lane 9: read-only review diff.
    "file.diff",
];

/// Outline 3.4 (M16 compact mode): the only requests the compact queue
/// window's control connections may send. It reads the queue and subscribes
/// to its events (snapshot-then-subscribe, no polling); it never mutates,
/// launches, or opens a terminal.
pub const QUEUE_CONTROL_REQUESTS: &[&str] = &["project.list", "task.list", "task.get", "agent.get", "attention.list", "event.subscribe"];

/// Outline 1.9a item 1: the request types a terminal connection may send.
/// Binary `input` and the `terminal.ack` event are the only other frames.
pub const TERMINAL_REQUESTS: &[&str] = &["session.attach", "terminal.snapshot", "lease.acquire", "terminal.resize"];

/// The one client event a terminal connection may send. M4 registers
/// `terminal.ack` as `evt`, so rule 2's "a kind other than req" is relaxed for
/// exactly this type on terminal connections (KAI-056 note, 2026-11-23).
pub const TERMINAL_EVENT: &str = "terminal.ack";

/// Rule 8: what a terminal connection is bound to after its first `session.attach`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub session_id: String,
    /// M4 `Epoch`: 0 to 2^32-1, the width binary frames carry.
    pub runtime_epoch: u32,
    pub view_id: String,
}

/// Unanswered `session.attach` requests one unconfirmed binding may have.
pub const MAX_PENDING_ATTACHES: usize = 16;

/// Rule 8 state. The first `session.attach` binds provisionally, so the
/// frames the client pipelines behind it are checked against it. kairosd's
/// answer settles it: ok confirms the binding; when every pending attach was
/// refused, the binding is dropped and the client may attach again.
#[derive(Debug, Clone, Default)]
struct Bind {
    binding: Option<Binding>,
    confirmed: bool,
    /// Ids of the attach requests sent while the binding is unconfirmed.
    pending: Vec<String>,
}

/// A refused frame batch. It becomes `E_IPC_DENIED`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denied(pub String);

fn deny<T>(message: impl Into<String>) -> Result<T, Denied> {
    Err(Denied(message.into()))
}

/// The per-connection gate.
#[derive(Debug)]
pub struct Policy {
    kind: ConnKind,
    bind: Bind,
    /// The compact queue window's connection: QUEUE_CONTROL_REQUESTS only.
    read_only: bool,
}

impl Policy {
    pub fn new(kind: ConnKind) -> Self {
        Self { kind, bind: Bind::default(), read_only: false }
    }

    /// A control connection for the compact queue window (outline 3.4).
    pub fn read_only_control() -> Self {
        Self { kind: ConnKind::Control, bind: Bind::default(), read_only: true }
    }

    /// The binding, confirmed or still provisional.
    pub fn binding(&self) -> Option<&Binding> {
        self.bind.binding.as_ref()
    }

    /// True once kairosd accepted a `session.attach` of the binding.
    pub fn attached(&self) -> bool {
        self.bind.confirmed
    }

    /// True while a `session.attach` waits for kairosd's answer, so the
    /// reader must show this policy the inbound control frames.
    pub fn awaiting_attach(&self) -> bool {
        !self.bind.pending.is_empty()
    }

    /// An inbound control message from kairosd. Only the answer to a pending
    /// `session.attach` changes anything.
    pub fn note_inbound(&mut self, message: &Map<String, Value>) {
        let field = |name: &str| message.get(name).and_then(Value::as_str);
        if field("kind") != Some("res") || field("type") != Some("session.attach") {
            return;
        }
        let Some(at) = field("id").and_then(|id| self.bind.pending.iter().position(|p| p == id)) else {
            return;
        };
        self.bind.pending.remove(at);
        if message.get("ok") == Some(&Value::Bool(true)) {
            self.bind.confirmed = true;
            self.bind.pending.clear();
        } else if self.bind.pending.is_empty() && !self.bind.confirmed {
            self.bind.binding = None;
        }
    }

    /// Checks every frame in one `ksp_send` call. All pass or none is sent:
    /// a binding the batch would record is kept only when every frame passes.
    pub fn check_batch(&mut self, bytes: &[u8]) -> Result<(), Denied> {
        if bytes.is_empty() {
            return deny("no frame");
        }
        let frames = frame::split_whole(bytes).map_err(|e| Denied(format!("bad framing: {}", e.0)))?;
        let mut bind = self.bind.clone();
        for raw in &frames {
            match raw.frame_type {
                FRAME_CONTROL => self.check_control(&raw.body, &mut bind)?,
                FRAME_BINARY => self.check_binary(&raw.body, bind.binding.as_ref())?,
                other => return deny(format!("frame_type 0x{other:x}")),
            }
        }
        self.bind = bind;
        Ok(())
    }

    fn check_control(&self, body: &[u8], bind: &mut Bind) -> Result<(), Denied> {
        let map = frame::parse_control_body(body).ok_or_else(|| Denied("body is not one strict UTF-8 JSON object".into()))?;
        let envelope = envelope_of(&map)?;
        match (self.kind, envelope.kind) {
            (_, "req") => {}
            (ConnKind::Terminal, "evt") if envelope.ty == TERMINAL_EVENT => {}
            (_, kind) => return deny(format!("kind {kind:?} may not be sent by the webview")),
        }
        match self.kind {
            ConnKind::Control => {
                if !CONTROL_REQUESTS.contains(&envelope.ty) {
                    return deny(format!("{:?} is not on the control allowlist", envelope.ty));
                }
                if self.read_only && !QUEUE_CONTROL_REQUESTS.contains(&envelope.ty) {
                    return deny(format!("{:?} is not on the compact queue's read-only allowlist", envelope.ty));
                }
                control_body_rules(envelope.ty, envelope.body)
            }
            ConnKind::Terminal => {
                if envelope.kind == "req" && !TERMINAL_REQUESTS.contains(&envelope.ty) {
                    return deny(format!("{:?} is not on the terminal allowlist", envelope.ty));
                }
                bind_terminal(&envelope, bind)
            }
        }
    }

    fn check_binary(&self, body: &[u8], binding: Option<&Binding>) -> Result<(), Denied> {
        if self.kind != ConnKind::Terminal {
            return deny("binary frames travel only on terminal connections");
        }
        let parsed = frame::parse_binary(body).map_err(|e| Denied(e.0))?;
        frame::check_client_binary(&parsed).map_err(|e| Denied(e.0))?;
        let Some(bound) = binding else {
            return deny("input before session.attach");
        };
        if parsed.session_id != bound.session_id || parsed.runtime_epoch != bound.runtime_epoch {
            return deny("input names another session or epoch than this connection's");
        }
        Ok(())
    }
}

struct Envelope<'a> {
    kind: &'a str,
    /// Present on requests, which carry an id; events do not.
    id: Option<&'a str>,
    ty: &'a str,
    body: &'a Map<String, Value>,
}

/// M4 section 4.2's envelope for a frame a client sends: `v` 1, `kind`, a
/// string `type`, an object `body`, and for a request an `id` of 1 to 64
/// characters. Responses never come from the webview.
fn envelope_of(map: &Map<String, Value>) -> Result<Envelope<'_>, Denied> {
    if !map.get("v").is_some_and(|v| v.is_u64() && v.as_u64() == Some(1)) {
        return deny("envelope v is not 1");
    }
    let Some(kind) = map.get("kind").and_then(Value::as_str) else {
        return deny("envelope kind is missing");
    };
    let Some(ty) = map.get("type").and_then(Value::as_str) else {
        return deny("envelope type is not a string");
    };
    let Some(body) = map.get("body").and_then(Value::as_object) else {
        return deny("envelope body is not an object");
    };
    let id = if kind == "req" {
        match map.get("id").and_then(Value::as_str) {
            Some(id) if (1..=64).contains(&id.chars().count()) => Some(id),
            _ => return deny("request id is not a string of 1 to 64 characters"),
        }
    } else if kind == "evt" {
        None
    } else {
        return deny(format!("kind {kind:?} may not be sent by the webview"));
    };
    Ok(Envelope { kind, id, ty, body })
}

/// Outline 1.9a item 1's body rules for the control connection.
fn control_body_rules(ty: &str, body: &Map<String, Value>) -> Result<(), Denied> {
    match ty {
        "attention.set" if body.get("op") != Some(&Value::from("acknowledge")) => deny("attention.set is allowed only with op \"acknowledge\""),
        "attention.list" if body.get("scope") != Some(&Value::from("host")) || body.get("open") != Some(&Value::Bool(true)) => {
            deny("attention.list is allowed only with scope \"host\" and open true")
        }
        _ => Ok(()),
    }
}

/// Rule 8. The first `session.attach` binds the connection to its key and
/// view, provisionally until kairosd answers (`Policy::note_inbound`). Every
/// later terminal frame must name the same session, epoch, and (where it names
/// one) view. Nothing but `session.attach` may come first.
fn bind_terminal(envelope: &Envelope<'_>, bind: &mut Bind) -> Result<(), Denied> {
    let (ty, body) = (envelope.ty, envelope.body);
    let Some(session_id) = body.get("session_id").and_then(Value::as_str).filter(|s| frame::is_uuid(s)) else {
        return deny("body names no canonical session_id");
    };
    // M4 `Epoch` is 0 to 2^32-1; a wider one could never match a binary frame.
    let Some(runtime_epoch) = body.get("runtime_epoch").filter(|v| v.is_u64()).and_then(Value::as_u64).and_then(|e| u32::try_from(e).ok()) else {
        return deny("body names no runtime_epoch from 0 to 4294967295");
    };
    let view_id = match body.get("view_id") {
        None => None,
        Some(Value::String(view)) => Some(view.as_str()),
        Some(_) => return deny("view_id is not a string"),
    };
    let view_required = matches!(ty, "session.attach" | "lease.acquire" | TERMINAL_EVENT);
    if view_required && view_id.is_none() {
        return deny(format!("{ty} must name its view_id"));
    }
    let attach_id = || envelope.id.unwrap_or_default().to_string();
    match &bind.binding {
        None if ty == "session.attach" => {
            *bind = Bind {
                binding: Some(Binding { session_id: session_id.to_string(), runtime_epoch, view_id: view_id.unwrap_or_default().to_string() }),
                confirmed: false,
                pending: vec![attach_id()],
            };
            Ok(())
        }
        None => deny(format!("{ty} before session.attach")),
        Some(bound) => {
            if session_id != bound.session_id || runtime_epoch != bound.runtime_epoch {
                return deny("frame names another session or epoch than this connection's");
            }
            if view_id.is_some_and(|view| view != bound.view_id) {
                return deny("frame names another view than this connection's");
            }
            if ty == "session.attach" && !bind.confirmed {
                if bind.pending.len() >= MAX_PENDING_ATTACHES {
                    return deny(format!("{MAX_PENDING_ATTACHES} session.attach requests are already unanswered"));
                }
                bind.pending.push(attach_id());
            }
            Ok(())
        }
    }
}

#[cfg(test)]
#[path = "policy_tests.rs"]
mod tests;

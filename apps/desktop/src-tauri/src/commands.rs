// The KSP relay's Tauri commands (M13 section 9.3 command table). Each one runs
// the caller check first (relay rule 3), then hands off to `ksp::Relay`.
//
// Webview contract (logged for KAI-056 and KAI-078):
//   invoke("ksp_open", { kind: "control" | "terminal", channel }) -> { conn_id, hello }
//   invoke("ksp_send", frames: Uint8Array, { headers: { "kairos-conn-id": String(conn_id) } }) -> null
//   invoke("ksp_credit", { conn_id, bytes }) -> null
//   invoke("ksp_close", { conn_id }) -> null
// Channel messages: an ArrayBuffer of whole inbound frames, or, last,
// {"kind":"closed","reason":"daemon_lost"|"limit"|"error"|"buffer_full"}.
use std::sync::Arc;

use tauri::http::HeaderMap;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{State, Webview};

use crate::Shell;
use crate::ksp::policy::ConnKind;
use crate::ksp::{Opened, Owner, Relay, RelayError, Sink, closed_message};

/// The header that names the connection on `ksp_send`, whose body is the raw frames.
pub const CONN_HEADER: &str = "kairos-conn-id";

/// A connection's channel. Bytes cross as `InvokeResponseBody::Raw`, which
/// Tauri delivers to the webview as an `ArrayBuffer` (relay rule 4).
pub struct ChannelSink(pub Channel<InvokeResponseBody>);

impl Sink for ChannelSink {
    fn bytes(&self, bytes: Vec<u8>) -> bool {
        self.0.send(InvokeResponseBody::Raw(bytes)).is_ok()
    }

    fn closed(&self, reason: &str) {
        let _ = self.0.send(InvokeResponseBody::Json(closed_message(reason)));
    }
}

fn caller(webview: &Webview, shell: &Shell) -> Result<Owner, RelayError> {
    shell.check_relay(webview).map_err(|e| RelayError::new(e.code, e.message))?;
    Ok(Owner { webview: webview.label().to_string(), window: webview.window().label().to_string() })
}

/// `ksp_open`'s `kind` argument.
pub fn conn_kind(kind: &str) -> Result<ConnKind, RelayError> {
    ConnKind::parse(kind).ok_or_else(|| RelayError::denied(format!("unknown connection kind {kind:?}")))
}

/// `ksp_send`'s connection id (the `kairos-conn-id` header) and frames (the raw body).
pub fn send_args<'a>(headers: &HeaderMap, body: &'a InvokeBody) -> Result<(u32, &'a [u8]), RelayError> {
    let conn_id = headers
        .get(CONN_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u32>().ok())
        .ok_or_else(|| RelayError::denied(format!("ksp_send needs the {CONN_HEADER} header")))?;
    let InvokeBody::Raw(bytes) = body else {
        return Err(RelayError::denied("ksp_send takes raw frame bytes, not JSON"));
    };
    Ok((conn_id, bytes.as_slice()))
}

#[tauri::command(rename_all = "snake_case")]
pub async fn ksp_open(
    webview: Webview,
    shell: State<'_, Shell>,
    relay: State<'_, Arc<Relay>>,
    kind: String,
    channel: Channel<InvokeResponseBody>,
) -> Result<Opened, RelayError> {
    let owner = caller(&webview, &shell)?;
    let kind = conn_kind(&kind)?;
    let relay = Arc::clone(&relay);
    let sink: Arc<dyn Sink> = Arc::new(ChannelSink(channel));
    tauri::async_runtime::spawn_blocking(move || relay.open(owner, kind, sink)).await.map_err(|e| RelayError::unavailable(format!("open task failed: {e}")))?
}

/// Synchronous on purpose: Tauri runs sync commands on the main thread in
/// arrival order, so frames keep the order the client sent them. The relay
/// only checks and enqueues here; a writer thread does the socket write.
#[tauri::command]
pub fn ksp_send(webview: Webview, shell: State<'_, Shell>, relay: State<'_, Arc<Relay>>, request: Request<'_>) -> Result<(), RelayError> {
    let owner = caller(&webview, &shell)?;
    let (conn_id, bytes) = send_args(request.headers(), request.body())?;
    relay.send(&owner, conn_id, bytes.to_vec())
}

#[tauri::command(rename_all = "snake_case")]
pub fn ksp_credit(webview: Webview, shell: State<'_, Shell>, relay: State<'_, Arc<Relay>>, conn_id: u32, bytes: u64) -> Result<(), RelayError> {
    let owner = caller(&webview, &shell)?;
    relay.credit(&owner, conn_id, bytes)
}

#[tauri::command(rename_all = "snake_case")]
pub fn ksp_close(webview: Webview, shell: State<'_, Shell>, relay: State<'_, Arc<Relay>>, conn_id: u32) -> Result<(), RelayError> {
    let owner = caller(&webview, &shell)?;
    relay.close(&owner, conn_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ksp::E_IPC_DENIED;
    use std::sync::Mutex;
    use tauri::http::HeaderValue;

    fn headers(value: Option<HeaderValue>) -> HeaderMap {
        let mut map = HeaderMap::new();
        if let Some(value) = value {
            map.insert(CONN_HEADER, value);
        }
        map
    }

    /// Review finding 6: `ksp_send`'s own refusals, before the relay runs.
    #[test]
    fn ksp_send_refuses_a_json_body_and_a_missing_or_malformed_conn_id() {
        let raw = InvokeBody::Raw(vec![0, 0, 0, 2, 1, 0, 0, 0, b'{', b'}']);
        let (id, bytes) = send_args(&headers(Some(HeaderValue::from_static("7"))), &raw).unwrap();
        assert_eq!((id, bytes), (7, &[0, 0, 0, 2, 1, 0, 0, 0, b'{', b'}'][..]));

        let json = InvokeBody::Json(serde_json::json!({ "frames": [0, 0, 0, 2] }));
        let err = send_args(&headers(Some(HeaderValue::from_static("7"))), &json).unwrap_err();
        assert_eq!(err.code(), E_IPC_DENIED);
        assert!(err.0["message"].as_str().unwrap().contains("raw frame bytes"), "{err:?}");

        let bad = [
            None,
            Some(HeaderValue::from_static("")),
            Some(HeaderValue::from_static("abc")),
            Some(HeaderValue::from_static("-1")),
            Some(HeaderValue::from_static("7.0")),
            Some(HeaderValue::from_static(" 7")),
            Some(HeaderValue::from_static("4294967296")),
            Some(HeaderValue::from_bytes(b"7\xff").unwrap()),
        ];
        for value in bad {
            let shown = format!("{value:?}");
            let err = send_args(&headers(value), &raw).unwrap_err();
            assert_eq!(err.code(), E_IPC_DENIED, "{shown}");
            assert!(err.0["message"].as_str().unwrap().contains(CONN_HEADER), "{shown}: {err:?}");
        }
    }

    #[test]
    fn ksp_open_refuses_an_unknown_kind() {
        assert_eq!(conn_kind("control").unwrap(), ConnKind::Control);
        assert_eq!(conn_kind("terminal").unwrap(), ConnKind::Terminal);
        for kind in ["", "Control", "TERMINAL", "event", "control ", "hook"] {
            assert_eq!(conn_kind(kind).unwrap_err().code(), E_IPC_DENIED, "{kind:?}");
        }
    }

    /// Relay rule 4 at the Rust boundary: bytes leave as `Raw`, which Tauri's
    /// channel turns into an `ArrayBuffer`; the closed message is JSON.
    #[test]
    fn channel_sink_sends_raw_bytes_and_a_json_closed_message() {
        let seen: Arc<Mutex<Vec<InvokeResponseBody>>> = Arc::default();
        let record = seen.clone();
        let channel = Channel::new(move |body| {
            record.lock().unwrap().push(body);
            Ok(())
        });
        let sink = ChannelSink(channel);
        assert!(sink.bytes(vec![0, 0, 0, 2, 1, 0, 0, 0, b'{', b'}']));
        sink.closed("daemon_lost");
        let seen = seen.lock().unwrap();
        assert!(matches!(&seen[0], InvokeResponseBody::Raw(b) if b == &[0, 0, 0, 2, 1, 0, 0, 0, b'{', b'}']));
        match &seen[1] {
            InvokeResponseBody::Json(json) => {
                assert_eq!(serde_json::from_str::<serde_json::Value>(json).unwrap(), serde_json::json!({"kind": "closed", "reason": "daemon_lost"}));
            }
            InvokeResponseBody::Raw(_) => panic!("closed must be JSON"),
        }
    }
}

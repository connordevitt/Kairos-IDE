// KAI-118: M20's native OS channel (M13 section 9.6). The Rust core shows each notification
// through `tauri-plugin-notification` =2.8.1; no webview holds the plugin's permissions (M13
// section 9.1, "Plugins"). The renderer decides what to show (it claimed the attention record
// with kairosd's `notification.claim` first, so each record shows at most once) and calls two
// app commands:
//
// - `notification_show { title, body, attention_id, agent_id, task_id }` shows one banner. The
//   IDs ride in the notification's `extra`, so a click knows where to go.
// - `notification_clicks { channel }` binds the channel clicks arrive on. A reload binds again;
//   the last binding of each window wins.
//
// Showing never touches focus (master plan M20). A click is the user's own act: it shows and
// focuses the workbench window used last, then sends the IDs to its renderer, which opens the agent.
// Plugin 2.8.1 reports a click on macOS (`tap`) only to notifications shown after a handler
// exists, so `install` registers it before the window opens.
use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, Webview};
use tauri_plugin_notification::NotificationExt;

use crate::security::IpcError;

const E_INVALID: &str = "E_INVALID_ARGUMENT";
const E_NOTIFY: &str = "E_NOTIFY_FAILED";
/// Limits on what the webview may put in a banner (characters).
pub const TITLE_MAX: usize = 200;
pub const BODY_MAX: usize = 600;
const ID_MAX: usize = 64;

/// One banner. Field names are snake_case on the wire, like the other app commands.
#[derive(Debug, Clone, Deserialize)]
pub struct ShowArgs {
    pub title: String,
    pub body: String,
    pub attention_id: String,
    pub agent_id: Option<String>,
    pub task_id: Option<String>,
}

/// What the renderer receives when the user clicks a banner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Click {
    pub attention_id: String,
    pub agent_id: Option<String>,
    pub task_id: Option<String>,
}

/// The channels clicks go to: each workbench window's latest binding, by label (KAI-330).
#[derive(Default)]
pub struct Clicks(Mutex<HashMap<String, Channel<Click>>>);

impl Clicks {
    fn bound(&self) -> std::sync::MutexGuard<'_, HashMap<String, Channel<Click>>> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The window was destroyed.
    pub fn closed(&self, label: &str) {
        self.bound().remove(label);
    }
}

fn invalid(message: impl Into<String>) -> IpcError {
    IpcError { code: E_INVALID, message: message.into() }
}

fn id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= ID_MAX && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Refuses an empty or oversized banner and IDs that are not plain UUID-shaped text.
pub fn check(args: &ShowArgs) -> Result<(), IpcError> {
    if args.title.trim().is_empty() || args.title.chars().count() > TITLE_MAX {
        return Err(invalid(format!("title must be 1 to {TITLE_MAX} characters")));
    }
    if args.body.chars().count() > BODY_MAX {
        return Err(invalid(format!("body must be at most {BODY_MAX} characters")));
    }
    if !id_ok(&args.attention_id) {
        return Err(invalid("attention_id is not an ID"));
    }
    for id in [&args.agent_id, &args.task_id].into_iter().flatten() {
        if !id_ok(id) {
            return Err(invalid("agent_id and task_id must be IDs or null"));
        }
    }
    Ok(())
}

/// The click a banner's `extra` describes, or None when it carries no attention ID.
pub fn click_from(extra: &HashMap<String, serde_json::Value>) -> Option<Click> {
    let text = |key: &str| extra.get(key).and_then(|v| v.as_str()).filter(|s| id_ok(s)).map(str::to_string);
    Some(Click { attention_id: text("attention_id")?, agent_id: text("agent_id"), task_id: text("task_id") })
}

#[tauri::command]
pub fn notification_show(webview: Webview, app: AppHandle, args: ShowArgs) -> Result<(), IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    check(&args)?;
    app.notification()
        .builder()
        .title(args.title)
        .body(args.body)
        .extra("attention_id", args.attention_id)
        .extra("agent_id", args.agent_id)
        .extra("task_id", args.task_id)
        .show()
        .map_err(|e| IpcError { code: E_NOTIFY, message: format!("the notification was not shown: {e}") })
}

#[tauri::command]
pub fn notification_clicks(webview: Webview, clicks: tauri::State<'_, Clicks>, channel: Channel<Click>) -> Result<(), IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    clicks.bound().insert(webview.label().to_string(), channel);
    Ok(())
}

/// Registers the click handler. Call once in `setup`, after the plugin and before any banner.
pub fn install<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    app.manage(Clicks::default());
    let handle = app.clone();
    let registered = app.notification().on_action(move |performed| {
        if performed.action_id() != "tap" {
            return;
        }
        let Some(click) = performed.notification().and_then(|n| click_from(n.extra())) else {
            return;
        };
        let Some(label) = crate::front::bring_workbench_forward(&handle) else {
            return;
        };
        let channel = handle.state::<Clicks>().bound().get(&label).cloned();
        if let Some(channel) = channel {
            let _ = channel.send(click);
        }
    });
    registered.map_err(|e| tauri::Error::Io(std::io::Error::other(e.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args() -> ShowArgs {
        ShowArgs {
            title: "Fix login · Claude".into(),
            body: "needs approval · hook".into(),
            attention_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194".into(),
            agent_id: Some("0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195".into()),
            task_id: None,
        }
    }

    #[test]
    fn a_banner_within_the_limits_passes() {
        assert!(check(&args()).is_ok());
    }

    #[test]
    fn empty_or_oversized_text_and_odd_ids_are_refused() {
        assert_eq!(check(&ShowArgs { title: " ".into(), ..args() }).unwrap_err().code, E_INVALID);
        assert_eq!(check(&ShowArgs { body: "x".repeat(BODY_MAX + 1), ..args() }).unwrap_err().code, E_INVALID);
        assert_eq!(check(&ShowArgs { attention_id: "../../etc".into(), ..args() }).unwrap_err().code, E_INVALID);
        assert_eq!(check(&ShowArgs { task_id: Some("a b".into()), ..args() }).unwrap_err().code, E_INVALID);
        // Characters, not bytes: 200 multi-byte characters still fit.
        assert!(check(&ShowArgs { title: "é".repeat(TITLE_MAX), ..args() }).is_ok());
    }

    #[test]
    fn a_click_carries_the_ids_the_banner_was_shown_with() {
        let mut extra = HashMap::new();
        extra.insert("attention_id".to_string(), serde_json::json!("0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194"));
        extra.insert("agent_id".to_string(), serde_json::json!("0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195"));
        extra.insert("task_id".to_string(), serde_json::Value::Null);
        assert_eq!(
            click_from(&extra),
            Some(Click {
                attention_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194".into(),
                agent_id: Some("0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195".into()),
                task_id: None,
            })
        );
        extra.remove("attention_id");
        assert_eq!(click_from(&extra), None, "a banner Kairos did not make is ignored");
    }
}

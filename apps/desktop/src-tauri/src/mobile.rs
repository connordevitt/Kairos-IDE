// The mobile companion shell on Tauri's iOS and Android targets (master plan
// M13 "Post-MVP mobile", started early by the maintainer, 2026-11-27, KAI-097). It
// opens one window on the phone bundle (vite.mobile.config.ts, tauri.ios.conf.json)
// and nothing else: no kairosd lifecycle, no KSP relay, and no app commands.
// The webview reaches the Mac itself, over the M12 gateway (KAI-094 lane D,
// renderer/mobile/native-session.ts); the shell only hands it the
// `kairos://pair` link that opened the app (tauri-plugin-deep-link, scheme in
// tauri.ios.conf.json), which is all its capability grants
// (capabilities-mobile/mobile.json, which build.rs compiles for phone targets only).
use tauri::WebviewWindowBuilder;

use crate::security;

/// The phone window's label in tauri.ios.conf.json.
pub const MOBILE: &str = "mobile";

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            let config = app.config();
            let app_origins = security::app_origins(tauri::is_dev(), config.build.dev_url.as_ref());
            let window_config = config.app.windows.iter().find(|w| w.label == MOBILE).cloned().ok_or("tauri.ios.conf.json has no mobile window")?;
            WebviewWindowBuilder::from_config(app.handle(), &window_config)?
                .on_navigation(move |url| security::mobile_may_navigate(url, &app_origins))
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("kairos: Tauri mobile app failed");
}

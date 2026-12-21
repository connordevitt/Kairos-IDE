// Declares the harness commands in the app manifest, so the capability file
// gates them the same way the desktop crate gates its own (M13 section 9.1).
const COMMANDS: &[&str] = &["harness_line", "harness_done"];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))).expect("tauri-build failed");
}

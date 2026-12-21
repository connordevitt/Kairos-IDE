// The AppKit side of the restart hold (KAI-159 lane 4, D4, D6). Tauri 2.12.7
// and tao 0.37.3 expose neither hook, so this file uses objc2 directly:
//
// - An observer object (`KairosRestartHold`) records
//   NSWorkspaceWillPowerOffNotification, which macOS posts before it asks apps
//   to quit for a restart, logout, or shutdown.
// - `applicationShouldTerminate:` is added to the class of tao's application
//   delegate, which does not implement it. It answers NSTerminateNow for an
//   ordinary quit, and NSTerminateLater for a power-off quit while a worker
//   thread asks kairosd to suspend every agent. The worker, or a watchdog at the
//   hold cap, then replies YES on the main thread.
//
// While AppKit waits on NSTerminateLater its run loop is in
// NSModalPanelRunLoopMode, so the worker reaches the main thread through
// performSelectorOnMainThread:, whose default modes (the common modes) include
// it, not through Tauri's event loop proxy.
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, NSObject, NSObjectProtocol, Sel};
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSApplication, NSApplicationTerminateReply, NSBackingStoreType, NSPanel, NSProgressIndicator, NSProgressIndicatorStyle, NSTextField, NSWindowStyleMask,
    NSWorkspace, NSWorkspaceWillPowerOffNotification,
};
use objc2_foundation::{NSAppleEventDescriptor, NSAppleEventManager, NSNotification, NSPoint, NSRect, NSSize, NSString};

use super::{Decision, HOLD_CAP, KEY_AE_QUIT_REASON, Reason, WATCHDOG_SLACK, decide, hold_message, log_line};
use crate::lifecycle::support;

struct State {
    power_off_at: Option<Instant>,
    holding: bool,
    reason: Reason,
    agents: Option<usize>,
}

static STATE: Mutex<State> = Mutex::new(State { power_off_at: None, holding: false, reason: Reason::Restart, agents: None });
/// Set once the hold has replied, so the worker and the watchdog reply once.
static REPLIED: AtomicBool = AtomicBool::new(false);
/// The leaked observer, as an address: it lives for the whole process.
static OBSERVER: OnceLock<usize> = OnceLock::new();

thread_local! {
    /// The hold window and its label (main thread only).
    static PANEL: RefCell<Option<(Retained<NSPanel>, Retained<NSTextField>)>> = const { RefCell::new(None) };
}

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "KairosRestartHold"]
    struct Observer;

    unsafe impl NSObjectProtocol for Observer {}

    impl Observer {
        #[unsafe(method(powerOff:))]
        fn power_off(&self, _note: Option<&NSNotification>) {
            state().power_off_at = Some(Instant::now());
            log_line(&logs(), serde_json::json!({ "event": "power_off_notification" }));
        }

        #[unsafe(method(showHold:))]
        fn show_hold(&self, _arg: Option<&AnyObject>) {
            // A count that arrives after the reply (the watchdog won) must not reopen the window.
            if REPLIED.load(Ordering::SeqCst) {
                return;
            }
            let text = {
                let state = state();
                hold_message(state.agents, state.reason)
            };
            show_panel(self.mtm(), &text);
            log_line(&logs(), serde_json::json!({ "event": "window", "text": text }));
        }

        #[unsafe(method(finishHold:))]
        fn finish_hold(&self, _arg: Option<&AnyObject>) {
            if REPLIED.swap(true, Ordering::SeqCst) {
                return;
            }
            PANEL.with(|cell| {
                if let Some((panel, _)) = cell.borrow_mut().take() {
                    panel.close();
                }
            });
            NSApplication::sharedApplication(self.mtm()).replyToApplicationShouldTerminate(true);
        }

        /// Probe builds only: what macOS does at a restart, inside this process.
        #[unsafe(method(probePowerOff:))]
        fn probe_power_off(&self, _arg: Option<&AnyObject>) {
            #[cfg(feature = "probe")]
            {
                let center = NSWorkspace::sharedWorkspace().notificationCenter();
                unsafe { center.postNotificationName_object(NSWorkspaceWillPowerOffNotification, None) };
                NSApplication::sharedApplication(self.mtm()).terminate(None);
            }
        }

        /// Probe builds only: an ordinary quit, as Cmd-Q sends it.
        #[unsafe(method(probeQuit:))]
        fn probe_quit(&self, _arg: Option<&AnyObject>) {
            #[cfg(feature = "probe")]
            NSApplication::sharedApplication(self.mtm()).terminate(None);
        }
    }
);

impl Observer {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(());
        // SAFETY: NSObject's init, on a fresh allocation whose ivars are set.
        unsafe { msg_send![super(this), init] }
    }
}

fn logs() -> std::path::PathBuf {
    support::endpoint().layout.logs
}

/// Runs `selector` on the observer on the main thread, from any thread, in the
/// common run loop modes (so also during NSTerminateLater's modal wait).
fn perform(selector: Sel) {
    if let Some(&address) = OBSERVER.get() {
        let observer = address as *const AnyObject;
        // SAFETY: install leaked the observer (Retained::into_raw), so the address stays valid.
        // performSelectorOnMainThread: may be called from any thread.
        unsafe {
            let _: () = msg_send![&*observer, performSelectorOnMainThread: selector, withObject: None::<&AnyObject>, waitUntilDone: false];
        }
    }
}

fn show_panel(mtm: MainThreadMarker, text: &str) {
    PANEL.with(|cell| {
        let mut cell = cell.borrow_mut();
        if let Some((_, label)) = cell.as_ref() {
            label.setStringValue(&NSString::from_str(text));
            return;
        }
        let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(420.0, 84.0));
        let panel =
            NSPanel::initWithContentRect_styleMask_backing_defer(NSPanel::alloc(mtm), rect, NSWindowStyleMask::Titled, NSBackingStoreType::Buffered, false);
        // SAFETY: the panel is kept in PANEL, so AppKit must not release it on close.
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setTitle(&NSString::from_str("Kairos"));
        let spinner = NSProgressIndicator::new(mtm);
        spinner.setStyle(NSProgressIndicatorStyle::Spinning);
        spinner.setFrame(NSRect::new(NSPoint::new(20.0, 26.0), NSSize::new(32.0, 32.0)));
        // SAFETY: any sender is allowed, nil included; this is the main thread (mtm).
        unsafe { spinner.startAnimation(None) };
        let label = NSTextField::labelWithString(&NSString::from_str(text), mtm);
        label.setFrame(NSRect::new(NSPoint::new(64.0, 31.0), NSSize::new(340.0, 22.0)));
        if let Some(content) = panel.contentView() {
            content.addSubview(&spinner);
            content.addSubview(&label);
        }
        panel.center();
        panel.orderFrontRegardless();
        *cell = Some((panel, label));
    });
}

/// The quit Apple event's reason, when the quit came from loginwindow.
fn current_quit_reason() -> Option<Reason> {
    let event = NSAppleEventManager::sharedAppleEventManager().currentAppleEvent()?;
    // attributeDescriptorForKeyword: is gated on objc2-core-services, which is
    // not an approved crate; AEKeyword is a FourCharCode (u32).
    // SAFETY: the selector takes one AEKeyword (u32) and returns a descriptor or nil.
    let reason: Option<Retained<NSAppleEventDescriptor>> = unsafe { msg_send![&*event, attributeDescriptorForKeyword: KEY_AE_QUIT_REASON] };
    let reason = reason?;
    super::reason_from_quit_code(reason.enumCodeValue())
}

/// `applicationShouldTerminate:` (returns NSApplicationTerminateReply).
unsafe extern "C-unwind" fn should_terminate(_this: *mut AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
    let quit_reason = current_quit_reason();
    let decision = {
        let mut state = state();
        let decision = decide(state.power_off_at, Instant::now(), quit_reason, state.holding);
        if let Decision::Hold(reason) = decision {
            state.holding = true;
            state.reason = reason;
            state.agents = None;
        }
        decision
    };
    match decision {
        Decision::QuitNow => {
            log_line(&logs(), serde_json::json!({ "event": "quit", "held": false }));
            NSApplicationTerminateReply::TerminateNow.0
        }
        Decision::AlreadyHolding => NSApplicationTerminateReply::TerminateLater.0,
        Decision::Hold(reason) => {
            start_hold(reason);
            perform(sel!(showHold:));
            NSApplicationTerminateReply::TerminateLater.0
        }
    }
}

fn start_hold(reason: Reason) {
    let started = Instant::now();
    log_line(&logs(), serde_json::json!({ "event": "hold_start", "reason": reason.as_str(), "cap_ms": HOLD_CAP.as_millis() }));
    let watchdog = std::thread::Builder::new().name("restart-hold-watchdog".into()).spawn(move || {
        std::thread::sleep(HOLD_CAP + WATCHDOG_SLACK);
        if !REPLIED.load(Ordering::SeqCst) {
            log_line(&logs(), serde_json::json!({ "event": "watchdog_reply", "elapsed_ms": started.elapsed().as_millis() }));
            perform(sel!(finishHold:));
        }
    });
    let worker = std::thread::Builder::new().name("restart-hold".into()).spawn(move || {
        let endpoint = support::endpoint();
        let outcome = super::run(
            || super::connect(&endpoint),
            reason,
            started,
            |agents| {
                state().agents = agents;
                perform(sel!(showHold:));
            },
        );
        log_line(&endpoint.layout.logs, outcome.to_json());
        perform(sel!(finishHold:));
    });
    if worker.is_err() || watchdog.is_err() {
        // No thread to reply later: let the quit go on now.
        log_line(&logs(), serde_json::json!({ "event": "hold_thread_failed" }));
        perform(sel!(finishHold:));
    }
}

/// Registers the observer and adds `applicationShouldTerminate:` to the
/// delegate's class. Call on the main thread after tao set its delegate (the
/// Tauri `setup` hook).
pub fn install() -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("the restart hold installs on the main thread")?;
    let app = NSApplication::sharedApplication(mtm);
    let delegate = app.delegate().ok_or("NSApp has no delegate yet")?;
    let selector = sel!(applicationShouldTerminate:);
    let class: &AnyClass = AsRef::<AnyObject>::as_ref(&*delegate).class();
    if class.instance_method(selector).is_some() {
        return Err(format!("{} already answers applicationShouldTerminate:", class.name().to_string_lossy()));
    }
    // SAFETY: Imp is the untyped form of the same C ABI function pointer; the runtime calls it
    // with the types registered below.
    let imp: Imp = unsafe { std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize, Imp>(should_terminate) };
    // NSUInteger (self, SEL, NSApplication *): "Q@:@" on 64-bit macOS.
    // SAFETY: the class is live, the encoding is NUL-terminated, and `imp` matches it.
    let added = unsafe { objc2::ffi::class_addMethod(std::ptr::from_ref::<AnyClass>(class).cast_mut(), selector, imp, c"Q@:@".as_ptr()) };
    if !added.as_bool() {
        return Err("class_addMethod refused applicationShouldTerminate:".into());
    }
    // AppKit caches which optional methods a delegate implements when it is
    // set; setting the same delegate again makes it see the new one.
    app.setDelegate(Some(&delegate));
    let observer = Observer::new(mtm);
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    // SAFETY: the observer answers powerOff: with one notification argument, and is leaked below.
    unsafe { center.addObserver_selector_name_object(&observer, sel!(powerOff:), Some(NSWorkspaceWillPowerOffNotification), None) };
    let _ = OBSERVER.set(Retained::into_raw(observer) as usize);
    Ok(())
}

/// The drill hook in probe builds: `KAIROS_PROBE_POWER_OFF=notify` posts a
/// power-off notification then quits; `quit` quits as Cmd-Q does. Either fires
/// `KAIROS_PROBE_POWER_OFF_AFTER_MS` (default 3000) after setup.
#[cfg(feature = "probe")]
pub fn start_probe() {
    let selector = match std::env::var("KAIROS_PROBE_POWER_OFF").as_deref() {
        Ok("notify") => sel!(probePowerOff:),
        Ok("quit") => sel!(probeQuit:),
        _ => return,
    };
    let after = std::env::var("KAIROS_PROBE_POWER_OFF_AFTER_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(3_000);
    let _ = std::thread::Builder::new().name("restart-hold-probe".into()).spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(after));
        perform(selector);
    });
}

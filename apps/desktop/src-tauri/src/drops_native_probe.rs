// KAI-174, probe builds on macOS only: plays a scripted drag on the workbench window the way AppKit
// plays a Finder drag, so the live run covers wry's own capture and how Tauri routes it. (The first
// live run handed events straight to `drops::forward` and passed while every real drop was lost:
// with `tauri/unstable` the runtime reports them as webview events, which nothing listened to.)
//
// Each step finds the view under the pointer, climbs to the one registered for the pasteboard's
// types, and sends it `draggingEntered:`, `draggingUpdated:`, `draggingExited:`, or
// `prepareForDragOperation:` and `performDragOperation:`, with a real NSPasteboard holding file URLs.
// As in AppKit, a view that answers "no operation" gets no drop.
use std::cell::{Cell, RefCell};
use std::path::PathBuf;

use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject};
use objc2::{DefinedClass, MainThreadMarker, MainThreadOnly, class, define_class, msg_send};
use objc2_foundation::{NSArray, NSPoint, NSRect, NSString};
use tauri::{DragDropEvent, PhysicalPosition, Runtime, Window};

struct DragIvars {
    pasteboard: Retained<AnyObject>,
    window: Retained<AnyObject>,
    location: Cell<NSPoint>,
}

define_class!(
    /// The NSDraggingInfo a destination view is asked about.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "KairosProbeDrag"]
    #[ivars = DragIvars]
    struct ProbeDrag;

    impl ProbeDrag {
        #[unsafe(method_id(draggingPasteboard))]
        fn pasteboard(&self) -> Retained<AnyObject> {
            self.ivars().pasteboard.clone()
        }
        #[unsafe(method_id(draggingDestinationWindow))]
        fn window(&self) -> Retained<AnyObject> {
            self.ivars().window.clone()
        }
        #[unsafe(method_id(draggingSource))]
        fn source(&self) -> Option<Retained<AnyObject>> {
            None
        }
        #[unsafe(method(draggingLocation))]
        fn location(&self) -> NSPoint {
            self.ivars().location.get()
        }
        #[unsafe(method(draggedImageLocation))]
        fn image_location(&self) -> NSPoint {
            self.ivars().location.get()
        }
        /// Copy, link, and generic, as Finder offers.
        #[unsafe(method(draggingSourceOperationMask))]
        fn source_operations(&self) -> usize {
            1 | 2 | 4
        }
        #[unsafe(method(draggingSequenceNumber))]
        fn sequence(&self) -> isize {
            1
        }
        #[unsafe(method(numberOfValidItemsForDrop))]
        fn valid_items(&self) -> isize {
            1
        }
        #[unsafe(method(setNumberOfValidItemsForDrop:))]
        fn set_valid_items(&self, _count: isize) {}
        #[unsafe(method(animatesToDestination))]
        fn animates(&self) -> bool {
            false
        }
        #[unsafe(method(setAnimatesToDestination:))]
        fn set_animates(&self, _on: bool) {}
        #[unsafe(method(draggingFormation))]
        fn formation(&self) -> isize {
            0
        }
        #[unsafe(method(setDraggingFormation:))]
        fn set_formation(&self, _formation: isize) {}
    }
);

/// The drag in progress: its info object, the view it is over, and that view's last answer.
struct Drag {
    info: Retained<ProbeDrag>,
    over: Option<(Retained<AnyObject>, usize)>,
}

thread_local! {
    static DRAG: RefCell<Option<Drag>> = const { RefCell::new(None) };
}

fn pasteboard(paths: &[PathBuf]) -> Retained<AnyObject> {
    let urls: Vec<Retained<AnyObject>> =
        paths.iter().map(|path| unsafe { msg_send![class!(NSURL), fileURLWithPath: &*NSString::from_str(&path.to_string_lossy())] }).collect();
    let urls = NSArray::from_retained_slice(&urls);
    unsafe {
        let board: Retained<AnyObject> = msg_send![class!(NSPasteboard), pasteboardWithUniqueName];
        let _: isize = msg_send![&*board, clearContents];
        let _: bool = msg_send![&*board, writeObjects: &*urls];
        board
    }
}

/// The frontmost view at `at` (window coordinates) registered for a type the pasteboard holds.
fn destination(window: &AnyObject, board: &AnyObject, at: NSPoint) -> Option<Retained<AnyObject>> {
    unsafe {
        let content: Option<Retained<AnyObject>> = msg_send![window, contentView];
        let mut view: Option<Retained<AnyObject>> = msg_send![&*content?, hitTest: at];
        while let Some(candidate) = view {
            let types: Retained<AnyObject> = msg_send![&*candidate, registeredDraggedTypes];
            let matching: Option<Retained<AnyObject>> = msg_send![board, availableTypeFromArray: &*types];
            if matching.is_some() {
                return Some(candidate);
            }
            view = msg_send![&*candidate, superview];
        }
        None
    }
}

fn class_name(view: &AnyObject) -> String {
    view.class().name().to_string_lossy().into_owned()
}

fn leave(drag: &mut Drag) {
    if let Some((view, _)) = drag.over.take() {
        let _: () = unsafe { msg_send![&*view, draggingExited: &*drag.info] };
    }
}

/// Moves the drag to `at`, with AppKit's exit, enter, and update calls; answers the view's operation.
fn hover(drag: &mut Drag, at: NSPoint) -> serde_json::Value {
    drag.info.ivars().location.set(at);
    let next = destination(&drag.info.ivars().window, &drag.info.ivars().pasteboard, at);
    let same = matches!((&drag.over, &next), (Some((a, _)), Some(b)) if Retained::as_ptr(a) == Retained::as_ptr(b));
    if !same {
        leave(drag);
    }
    let Some(view) = next else {
        return serde_json::json!({ "view": null });
    };
    let operation: usize = unsafe { if same { msg_send![&*view, draggingUpdated: &*drag.info] } else { msg_send![&*view, draggingEntered: &*drag.info] } };
    let answer = serde_json::json!({ "view": class_name(&view), "operation": operation });
    drag.over = Some((view, operation));
    answer
}

/// Plays one step. Enter starts a drag with its paths; a drop or a leave ends it.
pub fn play<R: Runtime>(window: &Window<R>, event: &DragDropEvent) -> Result<serde_json::Value, String> {
    let mtm = MainThreadMarker::new().ok_or("not on the main thread")?;
    let ns_window = window.ns_window().map_err(|e| e.to_string())?.cast::<AnyObject>();
    let ns_window = unsafe { Retained::retain(ns_window) }.ok_or("the window has no NSWindow")?;
    let height = unsafe {
        let content: Option<Retained<AnyObject>> = msg_send![&*ns_window, contentView];
        let frame: NSRect = msg_send![&*content.ok_or("no content view")?, frame];
        frame.size.height
    };
    // Window coordinates grow upward from the bottom left; the feed's grow downward from the top left.
    let point = |p: &PhysicalPosition<f64>| NSPoint::new(p.x, height - p.y);
    DRAG.with(|cell| {
        let mut current = cell.borrow_mut();
        match event {
            DragDropEvent::Enter { paths, position } => {
                if let Some(old) = current.as_mut() {
                    leave(old);
                }
                let ivars = DragIvars { pasteboard: pasteboard(paths), window: ns_window, location: Cell::new(point(position)) };
                let info = ProbeDrag::alloc(mtm).set_ivars(ivars);
                let info: Retained<ProbeDrag> = unsafe { msg_send![super(info), init] };
                let mut drag = Drag { info, over: None };
                let answer = hover(&mut drag, point(position));
                *current = Some(drag);
                Ok(serde_json::json!({ "step": "enter", "answer": answer }))
            }
            DragDropEvent::Over { position } => {
                let drag = current.as_mut().ok_or("no drag in progress")?;
                Ok(serde_json::json!({ "step": "over", "answer": hover(drag, point(position)) }))
            }
            DragDropEvent::Drop { position, .. } => {
                let mut drag = current.take().ok_or("no drag in progress")?;
                let answer = hover(&mut drag, point(position));
                let (mut prepared, mut performed) = (false, false);
                match drag.over.take() {
                    Some((view, operation)) if operation != 0 => unsafe {
                        prepared = msg_send![&*view, prepareForDragOperation: &*drag.info];
                        if prepared {
                            performed = msg_send![&*view, performDragOperation: &*drag.info];
                        }
                    },
                    over => {
                        drag.over = over;
                        leave(&mut drag);
                    }
                }
                let _: () = unsafe { msg_send![&*drag.info.ivars().pasteboard, releaseGlobally] };
                Ok(serde_json::json!({ "step": "drop", "answer": answer, "prepared": prepared, "performed": performed }))
            }
            DragDropEvent::Leave => {
                let mut drag = current.take().ok_or("no drag in progress")?;
                leave(&mut drag);
                Ok(serde_json::json!({ "step": "leave" }))
            }
            _ => Err("unknown step".into()),
        }
    })
}

//! Windows: a dark title bar, as on macOS. Windows draws the title bar itself, so CSS cannot reach
//! it, and with Settings › Personalization › Colors › "Show accent color on title bars and window
//! borders" on it paints the accent (Windows blue by default) over every standard title bar. Each
//! Kairos window instead sets its caption, text and border colors through DWM, which outranks the
//! accent. The colors are fixed on purpose, whatever the Kairos theme or Windows setting: Neutral's
//! dark background (theme/background-theme.ts, #171717) and a light gray title.
//!
//! Windows 11 (build 22000) added the color attributes; Windows 10 refuses them and keeps only the
//! dark mode one, so its bar is dark unless the accent setting is on. Every call is best effort: a
//! refused attribute leaves Windows' own title bar, never a failed window.

use windows_sys::Win32::Graphics::Dwm::{
    DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWINDOWATTRIBUTE, DwmSetWindowAttribute,
};

/// A COLORREF is 0x00BBGGRR.
const fn colorref(rgb: u32) -> u32 {
    ((rgb & 0xff) << 16) | (rgb & 0xff00) | ((rgb >> 16) & 0xff)
}

const CAPTION: u32 = colorref(0x17_17_17);
const TEXT: u32 = colorref(0xf2_f2_f2);

/// Paints `window`'s title bar Kairos's dark gray.
pub fn apply<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let Ok(hwnd) = window.hwnd() else { return };
    let set = |attribute: DWMWINDOWATTRIBUTE, value: u32| {
        // SAFETY: `hwnd` is this live window's handle, and `value` is a u32 on the stack that
        // outlives the call, passed with its exact size, as each of these attributes expects.
        let _ = unsafe { DwmSetWindowAttribute(hwnd.0, attribute as u32, (&raw const value).cast(), size_of::<u32>() as u32) };
    };
    set(DWMWA_USE_IMMERSIVE_DARK_MODE, 1);
    set(DWMWA_CAPTION_COLOR, CAPTION);
    set(DWMWA_TEXT_COLOR, TEXT);
    set(DWMWA_BORDER_COLOR, CAPTION);
}

#[cfg(test)]
mod tests {
    use super::colorref;

    #[test]
    fn colorref_swaps_red_and_blue() {
        assert_eq!(colorref(0x11_22_33), 0x0033_2211);
        assert_eq!(colorref(0x17_17_17), 0x0017_1717);
    }
}

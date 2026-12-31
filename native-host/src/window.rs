use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    io::Write,
    ptr::null_mut,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use windows_sys::Win32::{
    Foundation::*,
    UI::{
        Input::KeyboardAndMouse::{EnableWindow, GetKeyState, IsWindowEnabled, VK_CONTROL},
        Shell::*,
        WindowsAndMessaging::*,
    },
};

const KEYS_SUBCLASS_ID: usize = 1;
pub const DIVIDER_PX: i32 = 3;

const VK_C: usize = 0x43;
const VK_B: usize = 0x42;
const VK_0: usize = 0x30;
const VK_NUMPAD0: usize = 0x60;
const VK_ADD: usize = 0x6B;
const VK_SUBTRACT: usize = 0x6D;
const VK_OEM_PLUS: usize = 0xBB;
const VK_OEM_MINUS: usize = 0xBD;
const VK_F4: usize = 0x73;

/// Shared atomic flags telling the Win32 keyboard subclass which shortcuts
/// belong to the GPUI sidebar right now (instead of being forwarded to mpv).
#[derive(Clone, Default)]
pub struct KeyPolicy {
    pub has_selection: Arc<AtomicBool>,
    pub sidebar_zoom_active: Arc<AtomicBool>,
}

struct SubclassState {
    video_hwnd: HWND,
    policy: KeyPolicy,
}

/// Match `Video::resize` rounding before adding the physical pixel gap.
pub fn chat_bounds(
    screen_w: f32,
    screen_h: f32,
    video_w: f32,
    video_h: f32,
    portrait: bool,
    scale: f32,
) -> (i32, i32, i32, i32) {
    let px = |v: f32| (v * scale).round() as i32;
    let (x, y) = if portrait {
        (0, px(video_h) + DIVIDER_PX)
    } else {
        (px(video_w) + DIVIDER_PX, 0)
    };
    (x, y, (px(screen_w) - x).max(0), (px(screen_h) - y).max(0))
}

// Forward keyboard messages when the parent has focus (e.g. after scrolling chat).
// When mpv or Chatterino itself has focus its own window receives keys directly.
unsafe extern "system" fn keys(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    _: usize,
    state_ptr: usize,
) -> LRESULT {
    if matches!(msg, WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP) {
        let state = &*(state_ptr as *const SubclassState);
        let ctrl_down = (GetKeyState(VK_CONTROL as i32) as u16 & 0x8000) != 0;

        // Always let Alt+F4 close the window normally.
        if matches!(msg, WM_SYSKEYDOWN | WM_SYSKEYUP) && w == VK_F4 {
            return DefSubclassProc(hwnd, msg, w, l);
        }
        // Keep Ctrl+C on GPUI when sidebar text is selected.
        if ctrl_down && w == VK_C && state.policy.has_selection.load(Ordering::Relaxed) {
            return DefSubclassProc(hwnd, msg, w, l);
        }
        // Keep sidebar zoom shortcuts on GPUI when comments/replay sidebar is visible.
        if ctrl_down
            && state.policy.sidebar_zoom_active.load(Ordering::Relaxed)
            && matches!(
                w,
                VK_OEM_PLUS | VK_OEM_MINUS | VK_ADD | VK_SUBTRACT | VK_0 | VK_NUMPAD0
            )
        {
            return DefSubclassProc(hwnd, msg, w, l);
        }
        // Ctrl+B is forwarded to mpv's host.lua once (never double-toggled).
        let _ = VK_B;
        let child = GetWindow(state.video_hwnd, GW_CHILD);
        if !child.is_null() {
            PostMessageW(child, msg, w, l);
            return 0;
        }
    }
    DefSubclassProc(hwnd, msg, w, l)
}

pub struct Video {
    pub parent: HWND,
    hwnd: HWND,
    size: (i32, i32),
    shown: bool,
    subclass_state: Box<SubclassState>,
}

impl Video {
    pub fn new(window: &gpui::Window, policy: KeyPolicy) -> Self {
        let RawWindowHandle::Win32(h) = HasWindowHandle::window_handle(window).unwrap().as_raw()
        else {
            unreachable!()
        };
        let parent = h.hwnd.get() as HWND;
        unsafe {
            let style = GetWindowLongW(parent, GWL_STYLE);
            SetWindowLongW(parent, GWL_STYLE, style | WS_CLIPCHILDREN as i32);
            let hwnd = CreateWindowExW(
                0,
                windows_sys::w!("STATIC"),
                std::ptr::null(),
                WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | 4, /* SS_BLACKRECT */
                0,
                0,
                1,
                1,
                parent,
                null_mut(),
                null_mut(),
                null_mut(),
            );
            assert!(!hwnd.is_null());
            let subclass_state = Box::new(SubclassState {
                video_hwnd: hwnd,
                policy,
            });
            assert_ne!(
                SetWindowSubclass(
                    parent,
                    Some(keys),
                    KEYS_SUBCLASS_ID,
                    &*subclass_state as *const SubclassState as usize,
                ),
                0
            );
            if crate::background_benchmark() {
                // GPUI created this window hidden. Show it below all other windows
                // in one operation, without applying a saved maximized placement.
                let style = GetWindowLongW(parent, GWL_EXSTYLE) | WS_EX_NOACTIVATE as i32;
                SetWindowLongW(parent, GWL_EXSTYLE, style);
                assert_ne!(
                    GetWindowLongW(parent, GWL_EXSTYLE) & WS_EX_NOACTIVATE as i32,
                    0
                );
                assert_ne!(
                    SetWindowPos(
                        parent,
                        HWND_BOTTOM,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    ),
                    0
                );
            } else {
                // Normal launches stay on top until bring-to-front.lua clears ontop.
                SetWindowPos(
                    parent,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
            println!("{}", hwnd as usize as u32);
            let _ = std::io::stdout().flush();
            Self {
                parent,
                hwnd,
                size: (1, 1),
                shown: false,
                subclass_state,
            }
        }
    }

    pub fn set_always_on_top(&self, ontop: bool) {
        if crate::background_benchmark() {
            return;
        }
        unsafe {
            SetWindowPos(
                self.parent,
                if ontop { HWND_TOPMOST } else { HWND_NOTOPMOST },
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }

    pub fn show(&mut self, visible: bool) {
        if self.shown != visible {
            unsafe {
                ShowWindow(self.hwnd, if visible { SW_SHOWNA } else { SW_HIDE });
            }
            self.shown = visible;
        }
    }

    pub fn resize(&mut self, w: f32, h: f32, scale: f32) {
        // mpv disables its child HWND in --wid mode. Let its own window
        // procedure handle hit testing, the OSC, mouse buttons and the wheel.
        unsafe {
            let child = GetWindow(self.hwnd, GW_CHILD);
            if !child.is_null() && IsWindowEnabled(child) == 0 {
                EnableWindow(child, 1);
            }
        }
        let next = ((w * scale).round() as i32, (h * scale).round() as i32);
        if self.size != next && next.0 > 0 && next.1 > 0 {
            self.size = next;
            unsafe {
                SetWindowPos(
                    self.hwnd,
                    null_mut(),
                    0,
                    0,
                    next.0,
                    next.1,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
        }
    }
}

impl Drop for Video {
    fn drop(&mut self) {
        unsafe {
            let _ = &self.subclass_state;
            RemoveWindowSubclass(self.parent, Some(keys), KEYS_SUBCLASS_ID);
            if !self.hwnd.is_null() {
                DestroyWindow(self.hwnd);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_split_keeps_three_physical_pixels_at_fractional_scale() {
        assert_eq!(
            chat_bounds(1400., 800., 1000.25, 800., false, 1.25),
            (1253, 0, 497, 1000)
        );
        assert_eq!(
            chat_bounds(800., 1400., 800., 500.5, true, 1.5),
            (0, 754, 1200, 1346)
        );
    }
}

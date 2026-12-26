//! Native per-monitor DPI-aware side-by-side window tiler + zero-polling exit watcher.
//! Replaces per-launch PowerShell + WinForms + Add-Type C# compilation (~2.0 s, ~75 MiB)
//! with a stdlib-only Win32 binary (~15 ms, ~2 MiB, WaitForSingleObject with 0% idle CPU).
#![windows_subsystem = "windows"]

use std::env;
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::thread::sleep;
use std::time::{Duration, Instant};

type Handle = *mut c_void;
type Hwnd = *mut c_void;
type Hmonitor = *mut c_void;
type Bool = i32;

const SW_RESTORE: i32 = 9;
const SWP_NOACTIVATE: u32 = 0x0010;
const SWP_SHOWWINDOW: u32 = 0x0040;
const WM_CLOSE: u32 = 0x0010;
const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
const MONITOR_DEFAULTTOPRIMARY: u32 = 1;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const INFINITE: u32 = 0xFFFF_FFFF;
const HWND_TOPMOST: Hwnd = (-1isize) as Hwnd;
const HWND_NOTOPMOST: Hwnd = (-2isize) as Hwnd;
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2: Handle = (-4isize) as Handle;
const FILETIME_UNIX_EPOCH_100NS: u64 = 116_444_736_000_000_000;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct MonitorInfo {
    cb_size: u32,
    rc_monitor: Rect,
    rc_work: Rect,
    dw_flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low: u32,
    high: u32,
}

#[link(name = "user32")]
unsafe extern "system" {
    fn SetProcessDpiAwarenessContext(value: Handle) -> Bool;
    fn GetForegroundWindow() -> Hwnd;
    fn MonitorFromWindow(hwnd: Hwnd, dw_flags: u32) -> Hmonitor;
    fn GetMonitorInfoW(hmonitor: Hmonitor, lpmi: *mut MonitorInfo) -> Bool;
    fn EnumWindows(
        lp_enum_func: unsafe extern "system" fn(Hwnd, isize) -> Bool,
        lparam: isize,
    ) -> Bool;
    fn IsWindow(hwnd: Hwnd) -> Bool;
    fn IsWindowVisible(hwnd: Hwnd) -> Bool;
    fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
    fn GetWindowTextLengthW(hwnd: Hwnd) -> i32;
    fn GetWindowTextW(hwnd: Hwnd, lp_string: *mut u16, n_max_count: i32) -> i32;
    fn ShowWindow(hwnd: Hwnd, n_cmd_show: i32) -> Bool;
    fn GetWindowRect(hwnd: Hwnd, lp_rect: *mut Rect) -> Bool;
    fn SetWindowPos(
        hwnd: Hwnd,
        hwnd_insert_after: Hwnd,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        u_flags: u32,
    ) -> Bool;
    fn PostMessageW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> Bool;
}

#[link(name = "dwmapi")]
unsafe extern "system" {
    fn DwmGetWindowAttribute(
        hwnd: Hwnd,
        dw_attribute: u32,
        pv_attribute: *mut c_void,
        cb_attribute: u32,
    ) -> i32;
    fn DwmSetWindowAttribute(
        hwnd: Hwnd,
        dw_attribute: u32,
        pv_attribute: *const c_void,
        cb_attribute: u32,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn OpenProcess(dw_desired_access: u32, b_inherit_handle: Bool, dw_process_id: u32) -> Handle;
    fn CloseHandle(h_object: Handle) -> Bool;
    fn QueryFullProcessImageNameW(
        h_process: Handle,
        dw_flags: u32,
        lp_exe_name: *mut u16,
        lpdw_size: *mut u32,
    ) -> Bool;
    fn GetProcessTimes(
        h_process: Handle,
        lp_creation_time: *mut FileTime,
        lp_exit_time: *mut FileTime,
        lp_kernel_time: *mut FileTime,
        lp_user_time: *mut FileTime,
    ) -> Bool;
    fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;
}

struct Config {
    mpv_pid: u32,
    chat_pid: u32,
    chat_proc: String,
    chat_title: String,
    chat_width_pct: u32,
    min_mpv_start_ms: u64,
    min_chat_start_ms: u64,
    probe: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            mpv_pid: 0,
            chat_pid: 0,
            chat_proc: "chatterino".to_string(),
            chat_title: String::new(),
            chat_width_pct: 22,
            min_mpv_start_ms: 0,
            min_chat_start_ms: 0,
            probe: false,
        }
    }
}

fn parse_args() -> Config {
    let mut cfg = Config::default();
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--mpv-pid" => {
                if let Some(v) = args.next() {
                    cfg.mpv_pid = v.parse().unwrap_or(0);
                }
            }
            "--chat-pid" => {
                if let Some(v) = args.next() {
                    cfg.chat_pid = v.parse().unwrap_or(0);
                }
            }
            "--chat-proc" => {
                if let Some(v) = args.next() {
                    cfg.chat_proc = v;
                }
            }
            "--chat-title" => {
                if let Some(v) = args.next() {
                    cfg.chat_title = v;
                }
            }
            "--chat-width-pct" => {
                if let Some(v) = args.next() {
                    cfg.chat_width_pct = v.parse().unwrap_or(22).clamp(10, 50);
                }
            }
            "--min-mpv-start-ms" => {
                if let Some(v) = args.next() {
                    cfg.min_mpv_start_ms = v.parse().unwrap_or(0);
                }
            }
            "--min-chat-start-ms" => {
                if let Some(v) = args.next() {
                    cfg.min_chat_start_ms = v.parse().unwrap_or(0);
                }
            }
            "--probe" => cfg.probe = true,
            _ => {}
        }
    }
    cfg
}

fn filetime_to_unix_ms(ft: FileTime) -> u64 {
    let raw = ((ft.high as u64) << 32) | (ft.low as u64);
    raw.saturating_sub(FILETIME_UNIX_EPOCH_100NS) / 10_000
}

fn query_process_info(pid: u32) -> Option<(String, u64)> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buf = [0u16; 520];
        let mut size = buf.len() as u32;
        let name_ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) != 0;
        let mut creation = FileTime::default();
        let mut exit = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        let time_ok =
            GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) != 0;
        CloseHandle(handle);

        if !name_ok || size == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..size as usize]);
        let base = full
            .rsplit(['\\', '/'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let stem = base.strip_suffix(".exe").unwrap_or(&base).to_string();
        let start_ms = if time_ok {
            filetime_to_unix_ms(creation)
        } else {
            0
        };
        Some((stem, start_ms))
    }
}

fn get_window_title(hwnd: Hwnd) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize])
    }
}

#[derive(Clone, Copy)]
struct WindowMatch {
    hwnd: Hwnd,
    pid: u32,
    start_ms: u64,
}

struct SearchState {
    target_pid: u32,
    proc_name: String,
    title_hint: String,
    min_start_ms: u64,
    exact: Option<WindowMatch>,
    best: Option<WindowMatch>,
}

unsafe extern "system" fn enum_windows_cb(hwnd: Hwnd, lparam: isize) -> Bool {
    unsafe {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let state = &mut *(lparam as *mut SearchState);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return 1;
        }

        if state.target_pid > 0 && pid == state.target_pid {
            if !state.title_hint.is_empty() {
                let title = get_window_title(hwnd).to_ascii_lowercase();
                if !title.contains(&state.title_hint) {
                    return 1;
                }
            }
            let start_ms = query_process_info(pid).map(|(_, t)| t).unwrap_or(0);
            state.exact = Some(WindowMatch {
                hwnd,
                pid,
                start_ms,
            });
            return 0;
        }

        let Some((stem, start_ms)) = query_process_info(pid) else {
            return 1;
        };
        if stem != state.proc_name {
            return 1;
        }
        if state.min_start_ms > 0 && start_ms < state.min_start_ms {
            return 1;
        }
        if !state.title_hint.is_empty() {
            let title = get_window_title(hwnd).to_ascii_lowercase();
            if !title.contains(&state.title_hint) {
                return 1;
            }
        }
        if state.best.is_none_or(|prev| start_ms >= prev.start_ms) {
            state.best = Some(WindowMatch {
                hwnd,
                pid,
                start_ms,
            });
        }
        1
    }
}

fn find_window(
    target_pid: u32,
    proc_name: &str,
    title_hint: &str,
    min_start_ms: u64,
) -> Option<WindowMatch> {
    let norm_proc = proc_name
        .to_ascii_lowercase()
        .strip_suffix(".exe")
        .unwrap_or(&proc_name.to_ascii_lowercase())
        .to_string();
    let mut state = SearchState {
        target_pid,
        proc_name: norm_proc,
        title_hint: title_hint.to_ascii_lowercase(),
        min_start_ms,
        exact: None,
        best: None,
    };
    unsafe {
        EnumWindows(enum_windows_cb, (&mut state as *mut SearchState) as isize);
    }
    state.exact.or(state.best)
}

fn active_work_area() -> Rect {
    unsafe {
        let fg = GetForegroundWindow();
        let hmon = MonitorFromWindow(fg, MONITOR_DEFAULTTOPRIMARY);
        let mut info: MonitorInfo = zeroed();
        info.cb_size = size_of::<MonitorInfo>() as u32;
        if !hmon.is_null() && GetMonitorInfoW(hmon, &mut info) != 0 {
            return info.rc_work;
        }
        Rect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        }
    }
}

fn place_window_flush(hwnd: Hwnd, x: i32, y: i32, w: i32, h: i32, dark_title_bar: bool) {
    unsafe {
        ShowWindow(hwnd, SW_RESTORE);
        if dark_title_bar {
            let dark: i32 = 1;
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                (&dark as *const i32) as *const c_void,
                size_of::<i32>() as u32,
            );
        }

        let mut win_rect = Rect::default();
        let mut frame_rect = Rect::default();
        let (mut left_pad, mut top_pad, mut right_pad, mut bottom_pad) = (0, 0, 0, 0);
        if GetWindowRect(hwnd, &mut win_rect) != 0
            && DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut frame_rect as *mut Rect) as *mut c_void,
                size_of::<Rect>() as u32,
            ) == 0
        {
            left_pad = frame_rect.left - win_rect.left;
            top_pad = frame_rect.top - win_rect.top;
            right_pad = win_rect.right - frame_rect.right;
            bottom_pad = win_rect.bottom - frame_rect.bottom;
        }

        let adj_x = x - left_pad;
        let adj_y = y - top_pad;
        let adj_w = w + left_pad + right_pad;
        let adj_h = h + top_pad + bottom_pad;

        SetWindowPos(hwnd, HWND_TOPMOST, adj_x, adj_y, adj_w, adj_h, SWP_SHOWWINDOW);
        SetWindowPos(
            hwnd,
            HWND_NOTOPMOST,
            adj_x,
            adj_y,
            adj_w,
            adj_h,
            SWP_SHOWWINDOW | SWP_NOACTIVATE,
        );
    }
}

fn wait_for_mpv_exit_and_close_chat(mpv: WindowMatch, chat_hwnd: Hwnd) {
    unsafe {
        let h_mpv = OpenProcess(SYNCHRONIZE, 0, mpv.pid);
        if !h_mpv.is_null() {
            WaitForSingleObject(h_mpv, INFINITE);
            CloseHandle(h_mpv);
            if IsWindow(chat_hwnd) != 0 {
                PostMessageW(chat_hwnd, WM_CLOSE, 0, 0);
            }
            return;
        }
        // Fallback if SYNCHRONIZE handle could not be opened
        while IsWindow(chat_hwnd) != 0 {
            if IsWindow(mpv.hwnd) == 0 {
                PostMessageW(chat_hwnd, WM_CLOSE, 0, 0);
                break;
            }
            sleep(Duration::from_millis(400));
        }
    }
}

fn main() {
    let cfg = parse_args();
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    let wa = active_work_area();
    if cfg.probe {
        return;
    }

    let wa_w = wa.right - wa.left;
    let wa_h = wa.bottom - wa.top;
    let chat_w = ((wa_w as f64 * cfg.chat_width_pct as f64) / 100.0)
        .round()
        .clamp(340.0, 460.0) as i32;
    let mpv_w = wa_w - chat_w;
    let is_msedge = cfg.chat_proc.eq_ignore_ascii_case("msedge");
    let is_chatterino = cfg.chat_proc.eq_ignore_ascii_case("chatterino");

    let wait_secs = if cfg.mpv_pid == 0 && cfg.min_mpv_start_ms > 0 {
        15
    } else {
        10
    };
    let deadline = Instant::now() + Duration::from_secs(wait_secs);

    let mut mpv_match: Option<WindowMatch> = None;
    let mut chat_match: Option<WindowMatch> = None;
    let mut chat_was_pre_existing = false;

    while (mpv_match.is_none() || chat_match.is_none()) && Instant::now() < deadline {
        if mpv_match.is_none() {
            if let Some(m) = find_window(cfg.mpv_pid, "mpv", "", cfg.min_mpv_start_ms) {
                place_window_flush(m.hwnd, wa.left, wa.top, mpv_w, wa_h, false);
                mpv_match = Some(m);
            }
        }
        if chat_match.is_none() {
            if let Some(c) = find_window(cfg.chat_pid, &cfg.chat_proc, &cfg.chat_title, 0) {
                if is_chatterino && cfg.min_chat_start_ms > 0 && c.start_ms > 0 && c.start_ms < cfg.min_chat_start_ms {
                    chat_was_pre_existing = true;
                }
                place_window_flush(c.hwnd, wa.left + mpv_w, wa.top, chat_w, wa_h, is_msedge);
                chat_match = Some(c);
            }
        }
        if mpv_match.is_none() || chat_match.is_none() {
            sleep(Duration::from_millis(100));
        }
    }

    if let (Some(mpv), Some(chat)) = (mpv_match, chat_match) {
        if !chat_was_pre_existing {
            wait_for_mpv_exit_and_close_chat(mpv, chat.hwnd);
        }
    }
}

use std::{
    cell::Cell,
    io,
    process::{Child, Command, Stdio},
    ptr::null_mut,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    System::DataExchange::COPYDATASTRUCT,
    UI::{Shell::*, WindowsAndMessaging::*},
};

struct Attach {
    pid: u32,
    hwnd: Cell<HWND>,
}
unsafe extern "system" fn receive(
    parent: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    _: usize,
    ptr: usize,
) -> LRESULT {
    if msg != WM_COPYDATA || l == 0 {
        return DefSubclassProc(parent, msg, w, l);
    }
    let attach = &*(ptr as *const Attach);
    let Some(handle) = parse_created_window(l) else {
        return 0;
    };
    if handle != w || !is_owned_embed(parent, handle as HWND, attach.pid) {
        return 0;
    }
    // Defer set-channel until Chatterino returns from its synchronous SendMessage.
    attach.hwnd.set(handle as HWND);
    1
}
use serde_json::Value;
const MAX_COPYDATA: u32 = 2048;
unsafe fn is_owned_embed(host: HWND, embed: HWND, expected_pid: u32) -> bool {
    if expected_pid == 0 || embed.is_null() || IsWindow(embed) == 0 {
        return false;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(embed, &mut pid);
    pid == expected_pid && GetAncestor(embed, GA_PARENT) == host
}

unsafe fn parse_created_window(l: LPARAM) -> Option<usize> {
    if l == 0 {
        return None;
    }
    let cds = &*(l as *const COPYDATASTRUCT);
    if cds.lpData.is_null() || cds.cbData == 0 || cds.cbData > MAX_COPYDATA {
        return None;
    }
    let raw = std::slice::from_raw_parts(cds.lpData as *const u8, cds.cbData as usize);
    let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
    let v: Value = serde_json::from_slice(&raw[..end]).ok()?;
    if v.get("type").and_then(Value::as_str) != Some("created-window") {
        return None;
    }
    let id = v.get("window-id").and_then(|w| {
        w.as_str()
            .and_then(|s| s.parse::<u64>().ok())
            .or_else(|| w.as_u64())
    })?;
    usize::try_from(id).ok().filter(|&h| h != 0)
}

pub struct Chat {
    parent: HWND,
    child: Child,
    _job: std::os::windows::io::OwnedHandle,
    attach: Box<Attach>,
    channel: String,
    start: Instant,
    ready: bool,
    bounds: Option<(i32, i32, i32, i32)>,
}
impl Chat {
    pub fn new(parent: HWND, exe: String, channel: String) -> io::Result<Self> {
        unsafe {
            let h = CreateWindowExW(
                0,
                windows_sys::w!("STATIC"),
                std::ptr::null(),
                WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
                0,
                0,
                1,
                1,
                parent,
                null_mut(),
                null_mut(),
                null_mut(),
            );
            if h.is_null() {
                return Err(io::Error::last_os_error());
            }
            let res = (|| {
                let mut child = Command::new(exe)
                    .args([
                        "--x-attach-split-to-window",
                        &(h as usize as u32).to_string(),
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()?;
                let job = crate::chat_job::bind(&child).inspect_err(|_| {
                    let _ = child.kill();
                })?;
                let attach = Box::new(Attach {
                    pid: child.id(),
                    hwnd: Cell::new(null_mut()),
                });
                if SetWindowSubclass(h, Some(receive), 1, &*attach as *const Attach as usize) == 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(Self {
                    parent: h,
                    child,
                    _job: job,
                    attach,
                    channel,
                    start: Instant::now(),
                    ready: false,
                    bounds: None,
                })
            })();
            if res.is_err() {
                DestroyWindow(h);
            }
            res
        }
    }
    pub fn ready(&self) -> bool {
        self.ready
    }
    pub fn failed(&mut self) -> bool {
        if !matches!(self.child.try_wait(), Ok(None)) {
            return true;
        }
        let h = self.attach.hwnd.get();
        unsafe {
            if self.ready {
                return !is_owned_embed(self.parent, h, self.attach.pid);
            }
            if h.is_null() {
                return self.start.elapsed() > Duration::from_secs(18);
            }
            if !is_owned_embed(self.parent, h, self.attach.pid) {
                return true;
            }
            // SetParent leaves the Qt popup style intact.
            let style = GetWindowLongW(h, GWL_STYLE) as u32;
            SetWindowLongW(h, GWL_STYLE, ((style & !WS_POPUP) | WS_CHILD) as i32);
            let payload = serde_json::json!({
                "type":"set-channel", "provider":"twitch", "channel-name":self.channel
            })
            .to_string();
            let data = COPYDATASTRUCT {
                dwData: 0,
                cbData: payload.len() as u32,
                lpData: payload.as_ptr() as _,
            };
            if SendMessageTimeoutW(
                h,
                WM_COPYDATA,
                self.parent as usize,
                &data as *const _ as isize,
                SMTO_ABORTIFHUNG,
                1500,
                null_mut(),
            ) == 0
            {
                return true;
            }
            self.ready = true;
            false
        }
    }
    pub fn layout(&mut self, b: Option<(i32, i32, i32, i32)>) {
        if !self.ready || b == self.bounds {
            return;
        }
        self.bounds = b;
        unsafe {
            if let Some((x, y, w, h)) = b {
                SetWindowPos(
                    self.parent,
                    null_mut(),
                    x,
                    y,
                    w,
                    h,
                    SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW,
                );
                SetWindowPos(
                    self.attach.hwnd.get(),
                    null_mut(),
                    0,
                    0,
                    w,
                    h,
                    SWP_NOACTIVATE
                        | SWP_NOZORDER
                        | SWP_SHOWWINDOW
                        | SWP_ASYNCWINDOWPOS
                        // Qt otherwise clamps this split to its desktop minimum width.
                        | SWP_NOSENDCHANGING
                        | SWP_FRAMECHANGED,
                );
            } else {
                ShowWindow(self.parent, SW_HIDE);
            }
        }
    }
}
impl Drop for Chat {
    fn drop(&mut self) {
        unsafe {
            if RemoveWindowSubclass(self.parent, Some(receive), 1) != 0 {
                DestroyWindow(self.parent);
            }
        }
    }
}

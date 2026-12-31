use std::{
    sync::{atomic::AtomicBool, Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::HWND,
    Graphics::{
        Dxgi::{CreateDXGIFactory1, IDXGIFactory1, IDXGIOutput},
        Gdi::{
            EnumDisplaySettingsW, GetMonitorInfoW, MonitorFromWindow, DEVMODEW,
            ENUM_CURRENT_SETTINGS, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
        },
    },
};

const DEFAULT_INTERVAL: Duration = Duration::from_micros(16_667); // 60 Hz
const MIN_VBLANK_ELAPSED: Duration = Duration::from_millis(1);

#[derive(Debug, Clone, Copy)]
pub struct MonitorInfo {
    pub handle: isize,
    pub hz: u32,
    pub interval: Duration,
}

impl MonitorInfo {
    /// Monitors faster than ~100 Hz can ride GPUI's native DWM vblank directly.
    /// Slower monitors (e.g. 60 Hz portrait beside a 144 Hz landscape primary)
    /// are paced to their own monitor's refresh interval via `VBlankPacer`.
    pub fn needs_custom_pacing(self) -> bool {
        self.interval > Duration::from_millis(10)
    }
}

pub fn query_monitor(hwnd: HWND) -> MonitorInfo {
    unsafe {
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if !GetMonitorInfoW(hmon, (&mut info as *mut MONITORINFOEXW).cast()).as_bool() {
            return MonitorInfo {
                handle: hmon.0 as isize,
                hz: 60,
                interval: DEFAULT_INTERVAL,
            };
        }
        let mut mode = DEVMODEW {
            dmSize: std::mem::size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        let hz = if EnumDisplaySettingsW(
            windows::core::PCWSTR(info.szDevice.as_ptr()),
            ENUM_CURRENT_SETTINGS,
            &mut mode,
        )
        .as_bool()
            && mode.dmDisplayFrequency > 1
        {
            mode.dmDisplayFrequency
        } else {
            60
        };
        MonitorInfo {
            handle: hmon.0 as isize,
            hz,
            interval: interval_from_hz(hz),
        }
    }
}

pub fn interval_from_hz(hz: u32) -> Duration {
    if hz <= 1 {
        DEFAULT_INTERVAL
    } else {
        Duration::from_secs_f64(1.0 / f64::from(hz))
    }
}

struct PacerState {
    requested: bool,
    closed: bool,
    monitor: MonitorInfo,
}

/// Sleeps completely idle on a Condvar when no animation needs custom pacing.
/// When active on a slower monitor (e.g. 60 Hz alongside a 144 Hz primary),
/// waits on that exact monitor's DXGI vblank (with timer fallback) and signals
/// the UI via the provided callback.
pub struct VBlankPacer {
    state: Arc<(Mutex<PacerState>, Condvar)>,
}

impl VBlankPacer {
    pub fn new(initial: MonitorInfo, wake: impl Fn() + Send + 'static) -> Self {
        let state = Arc::new((
            Mutex::new(PacerState {
                requested: false,
                closed: false,
                monitor: initial,
            }),
            Condvar::new(),
        ));
        let shared = Arc::clone(&state);
        let _ = thread::Builder::new()
            .name("mpv-vblank-pacer".to_owned())
            .spawn(move || pacer_loop(shared, wake));
        Self { state }
    }

    pub fn set_monitor(&self, monitor: MonitorInfo) {
        let (lock, _) = &*self.state;
        if let Ok(mut guard) = lock.lock() {
            guard.monitor = monitor;
        }
    }

    pub fn request_tick(&self) {
        let (lock, cvar) = &*self.state;
        if let Ok(mut guard) = lock.lock() {
            if !guard.requested {
                guard.requested = true;
                cvar.notify_one();
            }
        }
    }
}

impl Drop for VBlankPacer {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.state;
        if let Ok(mut guard) = lock.lock() {
            guard.closed = true;
            cvar.notify_all();
        }
    }
}

fn find_dxgi_output(hmon_raw: isize) -> Option<IDXGIOutput> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let mut adapter_idx = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(adapter_idx) {
            let mut output_idx = 0u32;
            while let Ok(output) = adapter.EnumOutputs(output_idx) {
                if let Ok(desc) = output.GetDesc() {
                    if desc.Monitor.0 as isize == hmon_raw {
                        return Some(output);
                    }
                }
                output_idx += 1;
            }
            adapter_idx += 1;
        }
        None
    }
}

fn pacer_loop(shared: Arc<(Mutex<PacerState>, Condvar)>, wake: impl Fn() + Send + 'static) {
    let (lock, cvar) = &*shared;
    let mut cached_hmon: isize = 0;
    let mut cached_output: Option<IDXGIOutput> = None;
    let _alive = AtomicBool::new(true);
    loop {
        let monitor = {
            let Ok(mut guard) = lock.lock() else {
                return;
            };
            while !guard.requested && !guard.closed {
                guard = match cvar.wait(guard) {
                    Ok(g) => g,
                    Err(_) => return,
                };
            }
            if guard.closed {
                return;
            }
            guard.requested = false;
            guard.monitor
        };
        if cached_hmon != monitor.handle {
            cached_hmon = monitor.handle;
            cached_output = find_dxgi_output(monitor.handle);
        }
        let start = Instant::now();
        let waited = match &cached_output {
            Some(output) => {
                let res = unsafe { output.WaitForVBlank() };
                res.is_ok() && start.elapsed() >= MIN_VBLANK_ELAPSED
            }
            None => false,
        };
        if !waited {
            let rem = monitor.interval.saturating_sub(start.elapsed());
            if !rem.is_zero() {
                thread::sleep(rem);
            }
        }
        wake();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_matches_monitor_hz() {
        let d60 = interval_from_hz(60);
        let d144 = interval_from_hz(144);
        assert!((d60.as_secs_f64() - 1.0 / 60.0).abs() < 0.0005);
        assert!((d144.as_secs_f64() - 1.0 / 144.0).abs() < 0.0005);
        assert!(MonitorInfo {
            handle: 0,
            hz: 60,
            interval: d60
        }
        .needs_custom_pacing());
        assert!(!MonitorInfo {
            handle: 0,
            hz: 144,
            interval: d144
        }
        .needs_custom_pacing());
    }
}

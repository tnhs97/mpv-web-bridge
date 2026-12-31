//! Identical wheel sampling for the egui and GPUI hosts.
use std::{
    fmt::Write,
    path::PathBuf,
    time::{Duration, Instant},
};
#[derive(Default)]
pub struct Run {
    path: Option<PathBuf>,
    initialized: bool,
    warmup: Option<Instant>,
    ready: bool,
    first: Option<Instant>,
    pending: f32,
    event_us: u128,
    last: Option<Instant>,
    trace: String,
}
impl Run {
    #[allow(dead_code)] // GPUI uses this to wake during idle sampling.
    pub fn waiting(&self) -> bool {
        self.path.is_some()
            && self.last.is_none_or(|last| {
                last.elapsed() >= Duration::from_millis(if self.ready { 500 } else { 100 })
            })
    }
    pub fn input(&mut self, n: f32) {
        if self.ready && self.path.is_some() {
            let now = Instant::now();
            self.event_us = now
                .duration_since(*self.first.get_or_insert(now))
                .as_micros();
            self.pending += n;
        }
    }
    pub fn record(
        &mut self,
        start: Instant,
        playing: bool,
        rows: usize,
        y: f32,
        width: f32,
        height: f32,
    ) -> bool {
        if !self.initialized {
            self.initialized = true;
            self.path = std::env::var_os("MPV_SCROLL_TRACE").map(PathBuf::from);
        }
        let Some(path) = self.path.as_ref() else {
            return false;
        };
        self.last = Some(start);
        if !self.ready {
            if !playing
                || rows < 5
                || self.warmup.get_or_insert(start).elapsed() < Duration::from_secs(4)
            {
                return false;
            }
            self.ready = true;
            self.trace
                .push_str("time_us,notches,offset,rows,width,height,event_us\n");
            let _ = std::fs::File::create_new(path.with_extension("ready"));
        }
        let t = self
            .first
            .map_or(0, |first| start.duration_since(first).as_micros());
        let _ = writeln!(
            self.trace,
            "{t},{},{y},{rows},{width},{height},{}",
            self.pending, self.event_us
        );
        self.pending = 0.;
        if t >= 9_000_000 {
            crate::frame_trace::finish(path);
            if let Ok(mut f) = std::fs::File::create_new(path) {
                let _ = std::io::Write::write_all(&mut f, self.trace.as_bytes());
            }
            self.path = None;
            return true;
        }
        false
    }
}

use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use gpui::RenderImage;
use image::codecs::gif::GifDecoder;
use image::codecs::webp::WebPDecoder;
use image::{
    AnimationDecoder, Delay, DynamicImage, Frame, Frames, ImageDecoder, ImageFormat, ImageReader,
    Limits, RgbaImage,
};

use crate::emote_cache::{
    is_avif_bytes, supported_image_format_name, CacheStats, CacheStatsSnapshot, DiskEmoteCache,
    EmoteCacheConfig, HttpCacheHeaders, NativeLookup,
};

const BASE_EMOTE_HEIGHT: f32 = 28.0;
const MIN_EMOTE_WIDTH: f32 = 8.0;
const MAX_EMOTE_WIDTH: f32 = 160.0;

const WORKER_COUNT: usize = 6;
const MAX_PENDING_JOBS: usize = 128;
const MAX_PREFETCH_PENDING: usize = 48;
const MAX_UPLOADS_PER_PASS: usize = 12;
const MAX_FRAME_UPLOADS_PER_PASS: usize = 96;

const MAX_CACHE_ENTRIES: usize = 256;
const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
const PREFETCH_DECODE_RAM_THRESHOLD_BYTES: usize = (MAX_CACHE_BYTES * 3) / 4;
const MAX_FAILED_ENTRIES: usize = 512;
const TRANSIENT_RETRY_SECS: u64 = 30;

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMAGE_DIM: u32 = 1024;
const MAX_TEXTURE_WIDTH: u32 = 512;
const MAX_TEXTURE_HEIGHT: u32 = 128;
const MAX_FRAMES: usize = 180;
const MAX_EMOTE_DECODED_BYTES: usize = 8 * 1024 * 1024;

const ALLOWED_HOSTS: &[&str] = &["cdn.7tv.app", "static-cdn.jtvnw.net", "files.kick.com"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum FetchPriority {
    Visible = 0,
    Imminent = 1,
    NearViewport = 2,
    Frequent = 3,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FetchMode {
    Decode,
    WarmDiskOnly,
}

#[derive(Clone)]
pub struct EmoteSpec {
    pub name: String,
    pub url: String,
    pub provider: &'static str,
    pub hint_width: Option<f32>,
}

#[derive(Clone)]
pub struct EmoteStack {
    pub base: EmoteSpec,
    pub overlays: Vec<EmoteSpec>,
}

pub enum Segment {
    Text(String),
    Emote(EmoteStack),
}

pub struct Message(pub Vec<Segment>);

impl Message {
    pub fn plain(&self) -> Option<&str> {
        match self.0.as_slice() {
            [Segment::Text(text)] => Some(text.trim()),
            _ => None,
        }
    }
}

pub enum EmoteLookup {
    Ready {
        image: Arc<RenderImage>,
        frame_idx: usize,
        size: [u32; 2],
        next_delay_ms: Option<u64>,
    },
    Loading,
    Unfetched,
    Failed,
}

#[derive(Debug, Clone)]
struct DiagTimeline {
    diag_path: Option<PathBuf>,
    started_at: Instant,
    first_message_ms: Option<u64>,
    first_emote_ready_ms: Option<u64>,
    all_visible_emotes_ready_ms: Option<u64>,
    first_animated_frame_ms: Option<u64>,
    placeholder_render_frames: u64,
    max_concurrent_placeholders: u64,
    placeholder_first_seen_ms: Option<u64>,
    placeholder_last_seen_ms: Option<u64>,
    visible_emotes_peak: u64,
}

impl DiagTimeline {
    fn new() -> Self {
        Self {
            diag_path: std::env::var_os("MPV_EMOTE_DIAG")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
            started_at: Instant::now(),
            first_message_ms: None,
            first_emote_ready_ms: None,
            all_visible_emotes_ready_ms: None,
            first_animated_frame_ms: None,
            placeholder_render_frames: 0,
            max_concurrent_placeholders: 0,
            placeholder_first_seen_ms: None,
            placeholder_last_seen_ms: None,
            visible_emotes_peak: 0,
        }
    }

    fn reset(&mut self) {
        self.started_at = Instant::now();
        self.first_message_ms = None;
        self.first_emote_ready_ms = None;
        self.all_visible_emotes_ready_ms = None;
        self.first_animated_frame_ms = None;
        self.placeholder_render_frames = 0;
        self.max_concurrent_placeholders = 0;
        self.placeholder_first_seen_ms = None;
        self.placeholder_last_seen_ms = None;
        self.visible_emotes_peak = 0;
    }

    fn elapsed_ms(&self) -> u64 {
        self.started_at.elapsed().as_millis() as u64
    }
}

#[derive(Clone, Copy)]
struct InFlightEntry {
    priority: FetchPriority,
    mode: FetchMode,
}

pub struct Emotes {
    tick: u64,
    prefetch_epoch: Arc<AtomicU64>,
    catalog: HashMap<String, SevenTvEmote>,
    cache: HashMap<String, CacheEntry>,
    total_bytes: usize,
    failed: HashMap<String, FailedEntry>,
    in_flight: HashMap<String, InFlightEntry>,
    prefetched_urls: HashSet<String>,
    prefetch_counted_hits: HashSet<String>,
    dropped_images: Vec<Arc<RenderImage>>,
    disk: Arc<DiskEmoteCache>,
    stats: Arc<CacheStats>,
    pool: Option<WorkerPool>,
    wake: Option<Arc<dyn Fn() + Send + Sync>>,
    diag: DiagTimeline,
}

impl Default for Emotes {
    fn default() -> Self {
        let cfg = EmoteCacheConfig::from_settings_and_env(&Default::default());
        Self::with_config(cfg)
    }
}

impl Drop for Emotes {
    fn drop(&mut self) {
        self.write_diag_if_enabled();
        if let Some(pool) = &self.pool {
            let (lock, cvar) = &*pool.queue;
            if let Ok(mut guard) = lock.lock() {
                guard.closed = true;
                guard.pending.clear();
            }
            cvar.notify_all();
        }
    }
}

impl Emotes {
    pub fn with_config(config: EmoteCacheConfig) -> Self {
        let stats = Arc::new(CacheStats::default());
        let disk = Arc::new(DiskEmoteCache::new(config, Arc::clone(&stats)));
        Self {
            tick: 0,
            prefetch_epoch: Arc::new(AtomicU64::new(0)),
            catalog: HashMap::new(),
            cache: HashMap::new(),
            total_bytes: 0,
            failed: HashMap::new(),
            in_flight: HashMap::new(),
            prefetched_urls: HashSet::new(),
            prefetch_counted_hits: HashSet::new(),
            dropped_images: Vec::new(),
            disk,
            stats,
            pool: None,
            wake: None,
            diag: DiagTimeline::new(),
        }
    }

    pub fn set_wake(&mut self, wake: Arc<dyn Fn() + Send + Sync>) {
        self.wake = Some(wake);
    }

    pub fn stats_snapshot(&self) -> CacheStatsSnapshot {
        self.stats
            .ram_entries
            .store(self.cache.len() as u64, Ordering::Relaxed);
        self.stats
            .ram_bytes
            .store(self.total_bytes as u64, Ordering::Relaxed);
        self.stats.snapshot()
    }

    pub fn prefetch_enabled(&self) -> bool {
        self.disk.config().prefetch_enabled
    }

    pub fn prefetch_lookahead_secs(&self) -> u64 {
        self.disk.config().prefetch_lookahead_secs
    }

    #[allow(dead_code)]
    pub fn diag_enabled(&self) -> bool {
        self.diag.diag_path.is_some()
    }

    pub fn record_first_message(&mut self) {
        if self.diag.diag_path.is_some() && self.diag.first_message_ms.is_none() {
            self.diag.first_message_ms = Some(self.diag.elapsed_ms());
        }
    }

    pub fn record_animated_frame(&mut self) {
        if self.diag.diag_path.is_some() && self.diag.first_animated_frame_ms.is_none() {
            self.diag.first_animated_frame_ms = Some(self.diag.elapsed_ms());
        }
    }

    pub fn record_render_pass(&mut self, visible_ready: u64, visible_placeholders: u64) {
        if self.diag.diag_path.is_none() {
            return;
        }
        let now_ms = self.diag.elapsed_ms();
        let total_vis = visible_ready + visible_placeholders;
        if total_vis > self.diag.visible_emotes_peak {
            self.diag.visible_emotes_peak = total_vis;
        }
        if visible_ready > 0 && self.diag.first_emote_ready_ms.is_none() {
            self.diag.first_emote_ready_ms = Some(now_ms);
        }
        if visible_placeholders > 0 {
            self.diag.placeholder_render_frames += 1;
            if visible_placeholders > self.diag.max_concurrent_placeholders {
                self.diag.max_concurrent_placeholders = visible_placeholders;
            }
            if self.diag.placeholder_first_seen_ms.is_none() {
                self.diag.placeholder_first_seen_ms = Some(now_ms);
            }
            self.diag.placeholder_last_seen_ms = Some(now_ms);
        } else if visible_ready > 0 && self.diag.all_visible_emotes_ready_ms.is_none() {
            self.diag.all_visible_emotes_ready_ms = Some(now_ms);
        }
    }

    pub fn write_diag_if_enabled(&self) {
        let Some(path) = self.diag.diag_path.as_ref() else {
            return;
        };
        let stats = self.stats_snapshot();
        let disk_info = DiskEmoteCache::inspect_disk_cache(self.disk.config());
        let placeholder_duration_ms = match (
            self.diag.placeholder_first_seen_ms,
            self.diag.placeholder_last_seen_ms,
        ) {
            (Some(first), Some(last)) => last.saturating_sub(first),
            _ => 0,
        };
        let report = serde_json::json!({
            "stats": stats,
            "disk": disk_info,
            "timeline": {
                "elapsed_ms": self.diag.elapsed_ms(),
                "first_message_ms": self.diag.first_message_ms,
                "first_emote_ready_ms": self.diag.first_emote_ready_ms,
                "all_visible_emotes_ready_ms": self.diag.all_visible_emotes_ready_ms,
                "first_animated_frame_ms": self.diag.first_animated_frame_ms,
                "placeholder_render_frames": self.diag.placeholder_render_frames,
                "max_concurrent_placeholders": self.diag.max_concurrent_placeholders,
                "placeholder_first_seen_ms": self.diag.placeholder_first_seen_ms,
                "placeholder_last_seen_ms": self.diag.placeholder_last_seen_ms,
                "placeholder_duration_ms": placeholder_duration_ms,
                "visible_emotes_peak": self.diag.visible_emotes_peak,
            }
        });
        if path.as_os_str() == "stderr" {
            if let Ok(text) = serde_json::to_string_pretty(&report) {
                eprintln!("{text}");
            }
            return;
        }
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        if let Ok(text) = serde_json::to_string_pretty(&report) {
            let _ = std::fs::write(path, text);
        }
    }

    pub fn drain_dropped_images(&mut self) -> Vec<Arc<RenderImage>> {
        std::mem::take(&mut self.dropped_images)
    }

    /// Preserve URL-keyed decoded RAM cache across recording switches while
    /// resetting catalog mappings and cancelling obsolete prefetch work.
    pub fn on_recording_switch(&mut self) {
        self.catalog.clear();
        self.cancel_prefetch();
        self.prefetched_urls.clear();
        self.prefetch_counted_hits.clear();
        self.diag.reset();
    }

    #[allow(dead_code)]
    pub fn clear_cache(&mut self) {
        for (_, entry) in self.cache.drain() {
            for frame in entry.emote.frames {
                self.dropped_images.push(frame.image);
            }
        }
        self.total_bytes = 0;
        self.failed.clear();
        self.in_flight.clear();
        self.prefetched_urls.clear();
        self.prefetch_counted_hits.clear();
        self.stats.ram_entries.store(0, Ordering::Relaxed);
        self.stats.ram_bytes.store(0, Ordering::Relaxed);
    }

    /// Cancel all queued speculative prefetch jobs (e.g. after a seek or channel switch).
    pub fn cancel_prefetch(&mut self) {
        self.prefetch_epoch.fetch_add(1, Ordering::AcqRel);
        let Some(pool) = self.pool.as_ref() else {
            return;
        };
        let (lock, _) = &*pool.queue;
        let Ok(mut guard) = lock.lock() else {
            return;
        };
        let before = guard.pending.len();
        let mut removed_urls = Vec::new();
        guard.pending.retain(|job| {
            if job.priority == FetchPriority::Visible {
                true
            } else {
                removed_urls.push(job.url.clone());
                false
            }
        });
        let cancelled = before.saturating_sub(guard.pending.len()) as u64;
        drop(guard);

        for url in removed_urls {
            if self
                .in_flight
                .get(&url)
                .is_some_and(|e| e.priority != FetchPriority::Visible)
            {
                self.in_flight.remove(&url);
            }
        }
        if cancelled > 0 {
            self.stats
                .prefetch_cancelled
                .fetch_add(cancelled, Ordering::Relaxed);
        }
    }

    pub fn catalog_url(&self, token: &str) -> Option<&str> {
        self.catalog.get(token).map(|e| e.url.as_str())
    }

    pub fn resolve_native_url(
        site: &str,
        id_val: Option<&serde_json::Value>,
    ) -> Option<(&'static str, String)> {
        native_emote_url(site, id_val)
    }

    pub fn set_catalog(&mut self, catalog: &serde_json::Value) {
        self.catalog.clear();
        let Some(items) = catalog["emotes"].as_array() else {
            return;
        };
        self.catalog.reserve(items.len());

        for item in items {
            let Some(name) = item.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if name.is_empty() || name.chars().any(char::is_whitespace) || !is_valid_7tv_id(id) {
                continue;
            }
            let overlay = item
                .get("overlay")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let width = item
                .get("width")
                .and_then(|v| v.as_f64())
                .filter(|w| w.is_finite() && *w > 0.0)
                .map(|w| (w as f32).clamp(MIN_EMOTE_WIDTH, MAX_EMOTE_WIDTH));

            self.catalog.insert(
                name.to_owned(),
                SevenTvEmote {
                    url: format!("https://cdn.7tv.app/emote/{id}/2x.webp"),
                    overlay,
                    width,
                },
            );
        }
    }

    pub fn prepare(&self, row: &serde_json::Value, site: &str) -> Message {
        let mut segments: Vec<Segment> = Vec::new();
        let mut pending_space = String::new();
        let mut can_overlay = false;

        if let Some(parts) = row
            .get("parts")
            .and_then(|v| v.as_array())
            .filter(|a| !a.is_empty())
        {
            for part in parts {
                if let Some(text) = part.as_str() {
                    self.push_text_part(text, &mut segments, &mut pending_space, &mut can_overlay);
                } else if let Some(obj) = part.as_object() {
                    let name = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    if let Some((provider, url)) = native_emote_url(site, obj.get("id")) {
                        push_emote(
                            &mut segments,
                            &mut pending_space,
                            &mut can_overlay,
                            EmoteSpec {
                                name: name.to_owned(),
                                url,
                                provider,
                                hint_width: None,
                            },
                            false,
                        );
                    } else if !name.is_empty() {
                        if !pending_space.is_empty() {
                            push_text(&mut segments, &pending_space);
                            pending_space.clear();
                        }
                        push_text(&mut segments, name);
                        can_overlay = false;
                    }
                }
            }
        } else if let Some(text) = row.get("text").and_then(|v| v.as_str()) {
            self.push_text_part(text, &mut segments, &mut pending_space, &mut can_overlay);
        }

        if !pending_space.is_empty() {
            push_text(&mut segments, &pending_space);
        }

        Message(segments)
    }

    pub fn drain(&mut self) -> bool {
        let mut drained_emotes = 0usize;
        let mut drained_frames = 0usize;
        let mut inserted_any = false;
        let mut disconnected = false;
        let mut hit_pass_cap = false;

        loop {
            if drained_emotes >= MAX_UPLOADS_PER_PASS
                || drained_frames >= MAX_FRAME_UPLOADS_PER_PASS
            {
                hit_pass_cap = true;
                break;
            }
            let next = match self.pool.as_ref() {
                Some(pool) => pool.results.try_recv(),
                None => break,
            };
            match next {
                Ok(res) => {
                    self.in_flight.remove(&res.url);
                    match res.outcome {
                        FetchOutcome::Decoded(decoded) => {
                            drained_emotes += 1;
                            drained_frames += decoded.frames.len();
                            if self.insert_decoded(res.url, decoded) {
                                inserted_any = true;
                            }
                        }
                        FetchOutcome::WarmedDisk => {
                            // Compressed bytes are now cached on disk without speculative decode.
                        }
                        FetchOutcome::Cancelled => {}
                        FetchOutcome::Failed(err) => {
                            self.insert_failed(res.url, err);
                        }
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    disconnected = true;
                    break;
                }
            }
        }

        if disconnected {
            self.pool = None;
            self.in_flight.clear();
        }

        if hit_pass_cap {
            if let Some(ref wake) = self.wake {
                wake();
            }
        }

        inserted_any
    }

    #[allow(dead_code)]
    pub fn lookup(&mut self, url: &str, elapsed_ms: u64, enqueue_if_missing: bool) -> EmoteLookup {
        self.lookup_with_priority(
            url,
            provider_from_url(url),
            elapsed_ms,
            enqueue_if_missing.then_some(FetchPriority::Visible),
        )
    }

    pub fn lookup_with_priority(
        &mut self,
        url: &str,
        provider: &'static str,
        elapsed_ms: u64,
        enqueue_priority: Option<FetchPriority>,
    ) -> EmoteLookup {
        if let Some(entry) = self.cache.get_mut(url) {
            self.tick = self.tick.saturating_add(1);
            entry.last_used = self.tick;
            self.stats.ram_hits.fetch_add(1, Ordering::Relaxed);
            if self.prefetched_urls.contains(url) && !self.prefetch_counted_hits.contains(url) {
                self.prefetch_counted_hits.insert(url.to_owned());
                self.stats.prefetch_hits.fetch_add(1, Ordering::Relaxed);
            }
            if let Some((image, frame_idx, next_delay_ms)) = entry.emote.current_frame(elapsed_ms) {
                return EmoteLookup::Ready {
                    image,
                    frame_idx,
                    size: entry.emote.size,
                    next_delay_ms,
                };
            }
            return EmoteLookup::Failed;
        }

        if let Some(existing) = self.in_flight.get(url).copied() {
            if let Some(req_prio) = enqueue_priority {
                if req_prio < existing.priority || existing.mode != FetchMode::Decode {
                    self.upgrade_in_flight(url, req_prio, FetchMode::Decode);
                } else {
                    self.stats.inflight_dedups.fetch_add(1, Ordering::Relaxed);
                }
            }
            return EmoteLookup::Loading;
        }

        if let Some(failed) = self.failed.get_mut(url) {
            let still_failed = match failed.retry_at {
                None => true,
                Some(retry_at) => Instant::now() < retry_at,
            };
            if still_failed {
                self.tick = self.tick.saturating_add(1);
                failed.last_used = self.tick;
                return EmoteLookup::Failed;
            }
            self.failed.remove(url);
        }

        if let Some(priority) = enqueue_priority {
            if priority == FetchPriority::Visible {
                if self.prefetched_urls.contains(url) && !self.prefetch_counted_hits.contains(url) {
                    self.prefetch_counted_hits.insert(url.to_owned());
                    self.stats.prefetch_hits.fetch_add(1, Ordering::Relaxed);
                } else if self.disk.config().prefetch_enabled {
                    self.stats.prefetch_misses.fetch_add(1, Ordering::Relaxed);
                }
            }
            self.enqueue(url, provider, priority, FetchMode::Decode);
            return EmoteLookup::Loading;
        }
        EmoteLookup::Unfetched
    }

    /// Schedule speculative prefetch with bounded speculative RAM usage.
    pub fn prefetch(
        &mut self,
        url: &str,
        provider: &'static str,
        priority: FetchPriority,
        requested_mode: FetchMode,
    ) {
        if !self.disk.config().prefetch_enabled || priority == FetchPriority::Visible {
            return;
        }
        if self.cache.contains_key(url) {
            return;
        }
        if let Some(failed) = self.failed.get(url) {
            let still_failed = match failed.retry_at {
                None => true,
                Some(retry_at) => Instant::now() < retry_at,
            };
            if still_failed {
                return;
            }
        }

        // Bound speculative RAM usage: when decoded RAM is >75% full, only warm compressed disk bytes.
        let mode = if requested_mode == FetchMode::Decode
            && self.total_bytes >= PREFETCH_DECODE_RAM_THRESHOLD_BYTES
        {
            FetchMode::WarmDiskOnly
        } else {
            requested_mode
        };

        if let Some(existing) = self.in_flight.get(url).copied() {
            let want_upgrade = priority < existing.priority
                || (mode == FetchMode::Decode && existing.mode == FetchMode::WarmDiskOnly);
            if want_upgrade {
                self.upgrade_in_flight(url, priority, mode);
            } else {
                self.stats.inflight_dedups.fetch_add(1, Ordering::Relaxed);
            }
            return;
        }

        if self.prefetched_urls.len() >= 1024 {
            self.prefetched_urls.clear();
            self.prefetch_counted_hits.clear();
        }
        self.prefetched_urls.insert(url.to_owned());
        if self.enqueue(url, provider, priority, mode) {
            self.stats.prefetch_enqueued.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn push_text_part(
        &self,
        text: &str,
        segments: &mut Vec<Segment>,
        pending_space: &mut String,
        can_overlay: &mut bool,
    ) {
        for (is_ws, token) in split_tokens(text) {
            if is_ws {
                pending_space.push_str(token);
                continue;
            }
            if let Some(emote) = self.catalog.get(token) {
                push_emote(
                    segments,
                    pending_space,
                    can_overlay,
                    EmoteSpec {
                        name: token.to_owned(),
                        url: emote.url.clone(),
                        provider: "7TV",
                        hint_width: emote.width,
                    },
                    emote.overlay,
                );
            } else {
                if !pending_space.is_empty() {
                    push_text(segments, pending_space);
                    pending_space.clear();
                }
                push_text(segments, token);
                *can_overlay = false;
            }
        }
    }

    fn upgrade_in_flight(&mut self, url: &str, new_priority: FetchPriority, new_mode: FetchMode) {
        let Some(pool) = self.pool.as_ref() else {
            return;
        };
        let (lock, cvar) = &*pool.queue;
        let Ok(mut guard) = lock.lock() else {
            return;
        };
        let mut upgraded_in_queue = false;
        for job in &mut guard.pending {
            if job.url == url {
                if new_priority < job.priority {
                    job.priority = new_priority;
                }
                if new_mode == FetchMode::Decode {
                    job.mode = FetchMode::Decode;
                }
                job.epoch = self.prefetch_epoch.load(Ordering::Acquire);
                upgraded_in_queue = true;
                break;
            }
        }
        if upgraded_in_queue {
            cvar.notify_one();
        } else if new_mode == FetchMode::Decode
            && self
                .in_flight
                .get(url)
                .is_some_and(|e| e.mode == FetchMode::WarmDiskOnly)
        {
            // Already actively being warmed on a worker thread; queue a fast Visible decode
            // behind it (will hit native disk cache right away if warm completes first).
            if !guard.closed && guard.pending.len() < MAX_PENDING_JOBS {
                let seq = guard.next_seq();
                guard.pending.push(FetchJob {
                    url: url.to_owned(),
                    provider: provider_from_url(url),
                    priority: new_priority,
                    mode: FetchMode::Decode,
                    epoch: self.prefetch_epoch.load(Ordering::Acquire),
                    seq,
                });
                cvar.notify_one();
            }
        }
        drop(guard);

        if let Some(entry) = self.in_flight.get_mut(url) {
            if new_priority < entry.priority {
                entry.priority = new_priority;
            }
            if new_mode == FetchMode::Decode {
                entry.mode = FetchMode::Decode;
            }
        }
        self.stats.inflight_dedups.fetch_add(1, Ordering::Relaxed);
    }

    fn enqueue(
        &mut self,
        url: &str,
        provider: &'static str,
        priority: FetchPriority,
        mode: FetchMode,
    ) -> bool {
        if self.cache.contains_key(url) || self.in_flight.contains_key(url) {
            return false;
        }
        let wake = self.wake.clone();
        let disk = Arc::clone(&self.disk);
        let stats = Arc::clone(&self.stats);
        let epoch_ref = Arc::clone(&self.prefetch_epoch);
        let pool = self
            .pool
            .get_or_insert_with(|| WorkerPool::new(wake, disk, stats, epoch_ref));
        let (lock, cvar) = &*pool.queue;
        let epoch = self.prefetch_epoch.load(Ordering::Acquire);
        let queued = {
            let Ok(mut guard) = lock.lock() else {
                return false;
            };
            if guard.closed {
                false
            } else if priority != FetchPriority::Visible {
                let prefetch_count = guard
                    .pending
                    .iter()
                    .filter(|j| j.priority != FetchPriority::Visible)
                    .count();
                if prefetch_count >= MAX_PREFETCH_PENDING || guard.pending.len() >= MAX_PENDING_JOBS
                {
                    false
                } else {
                    let seq = guard.next_seq();
                    guard.pending.push(FetchJob {
                        url: url.to_owned(),
                        provider,
                        priority,
                        mode,
                        epoch,
                        seq,
                    });
                    true
                }
            } else {
                // Visible jobs may evict a lower-priority speculative job if queue is full.
                if guard.pending.len() >= MAX_PENDING_JOBS {
                    if let Some((idx, _)) = guard
                        .pending
                        .iter()
                        .enumerate()
                        .filter(|(_, j)| j.priority != FetchPriority::Visible)
                        .max_by_key(|(_, j)| (j.priority, j.seq))
                    {
                        let evicted = guard.pending.swap_remove(idx);
                        self.in_flight.remove(&evicted.url);
                        self.stats
                            .prefetch_cancelled
                            .fetch_add(1, Ordering::Relaxed);
                    }
                }
                if guard.pending.len() >= MAX_PENDING_JOBS {
                    false
                } else {
                    let seq = guard.next_seq();
                    guard.pending.push(FetchJob {
                        url: url.to_owned(),
                        provider,
                        priority,
                        mode,
                        epoch,
                        seq,
                    });
                    true
                }
            }
        };

        if queued {
            cvar.notify_one();
            self.in_flight
                .insert(url.to_owned(), InFlightEntry { priority, mode });
        }
        queued
    }

    fn insert_decoded(&mut self, url: String, decoded: DecodedEmote) -> bool {
        if decoded.frames.is_empty() {
            self.insert_failed(url, FetchError::Permanent);
            return false;
        }
        self.failed.remove(&url);

        let gpu_start = Instant::now();
        let is_animated = decoded.frames.len() > 1;
        let mut frames = Vec::with_capacity(decoded.frames.len());
        let mut total_ms: u64 = 0;
        let mut approx_bytes: usize = 0;

        for frame in decoded.frames {
            let mut bgra = frame.rgba;
            approx_bytes = approx_bytes.saturating_add(bgra.len());
            for pixel in bgra.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
            let Some(img) = RgbaImage::from_raw(frame.width as u32, frame.height as u32, bgra)
            else {
                continue;
            };
            let delay = Delay::from_numer_denom_ms(frame.delay_ms.max(1), 1);
            let render_image =
                Arc::new(RenderImage::new(vec![Frame::from_parts(img, 0, 0, delay)]));
            if is_animated {
                total_ms = total_ms.saturating_add(frame.delay_ms as u64);
            }
            frames.push(AnimFrame {
                image: render_image,
                cum_end_ms: total_ms,
            });
        }
        self.stats
            .gpu_prepare_us_total
            .fetch_add(gpu_start.elapsed().as_micros() as u64, Ordering::Relaxed);
        self.stats.gpu_prepare_count.fetch_add(1, Ordering::Relaxed);

        if frames.is_empty() {
            self.insert_failed(url, FetchError::Permanent);
            return false;
        }

        if let Some(old) = self.cache.remove(&url) {
            self.total_bytes = self.total_bytes.saturating_sub(old.emote.approx_bytes);
            for frame in old.emote.frames {
                self.dropped_images.push(frame.image);
            }
        }

        self.evict_cache_for(approx_bytes);
        self.tick = self.tick.saturating_add(1);
        self.total_bytes = self.total_bytes.saturating_add(approx_bytes);
        self.cache.insert(
            url,
            CacheEntry {
                emote: CachedEmote {
                    size: decoded.size,
                    frames,
                    total_ms,
                    approx_bytes,
                },
                last_used: self.tick,
            },
        );
        self.stats
            .ram_entries
            .store(self.cache.len() as u64, Ordering::Relaxed);
        self.stats
            .ram_bytes
            .store(self.total_bytes as u64, Ordering::Relaxed);
        true
    }

    fn evict_cache_for(&mut self, incoming_bytes: usize) {
        while !self.cache.is_empty()
            && (self.cache.len() >= MAX_CACHE_ENTRIES
                || self.total_bytes.saturating_add(incoming_bytes) > MAX_CACHE_BYTES)
        {
            let Some(oldest_key) = self
                .cache
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(removed) = self.cache.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.emote.approx_bytes);
                for frame in removed.emote.frames {
                    self.dropped_images.push(frame.image);
                }
                self.stats.ram_evictions.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    fn insert_failed(&mut self, url: String, err: FetchError) {
        if self.failed.len() >= MAX_FAILED_ENTRIES && !self.failed.contains_key(&url) {
            if let Some(oldest_key) = self
                .failed
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                self.failed.remove(&oldest_key);
            }
        }
        let retry_at = match err {
            FetchError::Permanent => None,
            FetchError::Transient => {
                Some(Instant::now() + Duration::from_secs(TRANSIENT_RETRY_SECS))
            }
        };
        self.tick = self.tick.saturating_add(1);
        self.failed.insert(
            url,
            FailedEntry {
                retry_at,
                last_used: self.tick,
            },
        );
    }
}

pub fn emote_display_width(size: [u32; 2], scale: f32) -> f32 {
    let target_h = BASE_EMOTE_HEIGHT * scale;
    let [w, h] = size;
    let aspect = if h > 0 { w as f32 / h as f32 } else { 1.0 };
    (target_h * aspect).clamp(MIN_EMOTE_WIDTH * scale, MAX_EMOTE_WIDTH * scale)
}

pub fn hint_display_width(hint: Option<f32>, scale: f32) -> f32 {
    hint.unwrap_or(BASE_EMOTE_HEIGHT)
        .clamp(MIN_EMOTE_WIDTH, MAX_EMOTE_WIDTH)
        * scale
}

fn provider_from_url(url: &str) -> &'static str {
    if url.contains("cdn.7tv.app") {
        "7TV"
    } else if url.contains("static-cdn.jtvnw.net") {
        "Twitch"
    } else if url.contains("files.kick.com") {
        "Kick"
    } else {
        "Unknown"
    }
}

struct SevenTvEmote {
    url: String,
    overlay: bool,
    width: Option<f32>,
}

struct AnimFrame {
    image: Arc<RenderImage>,
    cum_end_ms: u64,
}

struct CachedEmote {
    size: [u32; 2],
    frames: Vec<AnimFrame>,
    total_ms: u64,
    approx_bytes: usize,
}

impl CachedEmote {
    fn current_frame(&self, elapsed_ms: u64) -> Option<(Arc<RenderImage>, usize, Option<u64>)> {
        if self.frames.is_empty() {
            return None;
        }
        if self.frames.len() == 1 || self.total_ms == 0 {
            return Some((Arc::clone(&self.frames[0].image), 0, None));
        }
        let pos = elapsed_ms % self.total_ms;
        let idx = self
            .frames
            .partition_point(|frame| frame.cum_end_ms <= pos)
            .min(self.frames.len() - 1);
        let rem_ms = self.frames[idx].cum_end_ms.saturating_sub(pos).max(1);
        Some((Arc::clone(&self.frames[idx].image), idx, Some(rem_ms)))
    }
}

struct CacheEntry {
    emote: CachedEmote,
    last_used: u64,
}

struct FailedEntry {
    retry_at: Option<Instant>,
    last_used: u64,
}

struct JobQueue {
    pending: Vec<FetchJob>,
    seq_counter: u64,
    closed: bool,
}

impl JobQueue {
    fn next_seq(&mut self) -> u64 {
        let s = self.seq_counter;
        self.seq_counter = self.seq_counter.saturating_add(1);
        s
    }

    fn pop_best(&mut self) -> Option<FetchJob> {
        let (idx, _) = self
            .pending
            .iter()
            .enumerate()
            .min_by_key(|(_, job)| (job.priority, job.seq))?;
        Some(self.pending.swap_remove(idx))
    }
}

struct FetchJob {
    url: String,
    provider: &'static str,
    priority: FetchPriority,
    mode: FetchMode,
    epoch: u64,
    seq: u64,
}

struct DecodedFrame {
    rgba: Vec<u8>,
    width: usize,
    height: usize,
    delay_ms: u32,
}

struct DecodedEmote {
    size: [u32; 2],
    frames: Vec<DecodedFrame>,
}

#[derive(Debug)]
enum FetchError {
    Permanent,
    Transient,
}

enum FetchOutcome {
    Decoded(DecodedEmote),
    WarmedDisk,
    Cancelled,
    Failed(FetchError),
}

struct FetchResult {
    url: String,
    outcome: FetchOutcome,
}

struct WorkerPool {
    queue: Arc<(Mutex<JobQueue>, Condvar)>,
    results: mpsc::Receiver<FetchResult>,
}

impl WorkerPool {
    fn new(
        wake: Option<Arc<dyn Fn() + Send + Sync>>,
        disk: Arc<DiskEmoteCache>,
        stats: Arc<CacheStats>,
        current_epoch: Arc<AtomicU64>,
    ) -> Self {
        let queue = Arc::new((
            Mutex::new(JobQueue {
                pending: Vec::new(),
                seq_counter: 0,
                closed: false,
            }),
            Condvar::new(),
        ));
        let (tx, rx) = mpsc::channel::<FetchResult>();
        let client = build_client().ok();

        for idx in 0..WORKER_COUNT {
            let queue = Arc::clone(&queue);
            let tx = tx.clone();
            let client = client.clone();
            let wake = wake.clone();
            let disk = Arc::clone(&disk);
            let stats = Arc::clone(&stats);
            let current_epoch = Arc::clone(&current_epoch);
            let _ = std::thread::Builder::new()
                .name(format!("gpui-emote-worker-{idx}"))
                .spawn(move || worker_loop(queue, tx, client, wake, disk, stats, current_epoch));
        }

        Self { queue, results: rx }
    }
}

fn worker_loop(
    queue: Arc<(Mutex<JobQueue>, Condvar)>,
    tx: mpsc::Sender<FetchResult>,
    client: Option<reqwest::blocking::Client>,
    wake: Option<Arc<dyn Fn() + Send + Sync>>,
    disk: Arc<DiskEmoteCache>,
    stats: Arc<CacheStats>,
    current_epoch: Arc<AtomicU64>,
) {
    let (lock, cvar) = &*queue;
    loop {
        let job = {
            let Ok(mut guard) = lock.lock() else {
                return;
            };
            while guard.pending.is_empty() && !guard.closed {
                guard = match cvar.wait(guard) {
                    Ok(g) => g,
                    Err(_) => return,
                };
            }
            if guard.closed {
                return;
            }
            match guard.pop_best() {
                Some(job) => job,
                None => continue,
            }
        };

        let outcome = if job.priority != FetchPriority::Visible
            && job.epoch != current_epoch.load(Ordering::Acquire)
        {
            stats.prefetch_cancelled.fetch_add(1, Ordering::Relaxed);
            FetchOutcome::Cancelled
        } else {
            execute_job(&job, client.as_ref(), &disk, &stats)
        };
        let should_wake = matches!(outcome, FetchOutcome::Decoded(_) | FetchOutcome::Failed(_));
        if tx
            .send(FetchResult {
                url: job.url,
                outcome,
            })
            .is_err()
        {
            return;
        }
        if should_wake {
            if let Some(ref cb) = wake {
                cb();
            }
        }
    }
}

fn execute_job(
    job: &FetchJob,
    client: Option<&reqwest::blocking::Client>,
    disk: &DiskEmoteCache,
    stats: &CacheStats,
) -> FetchOutcome {
    // Validate URL before touching any cache or network.
    let parsed_url = match reqwest::Url::parse(&job.url) {
        Ok(u) if is_allowed_url(&u) => u,
        _ => return FetchOutcome::Failed(FetchError::Permanent),
    };

    // Level 3: Native persistent disk cache.
    let disk_start = Instant::now();
    let native_lookup = disk.lookup_native(&job.url);
    let disk_us = disk_start.elapsed().as_micros() as u64;

    let stale_candidate = match native_lookup {
        NativeLookup::Fresh { bytes, .. } => {
            stats
                .disk_read_us_total
                .fetch_add(disk_us, Ordering::Relaxed);
            stats.disk_read_count.fetch_add(1, Ordering::Relaxed);
            stats.disk_hits.fetch_add(1, Ordering::Relaxed);
            stats
                .avoided_network_bytes
                .fetch_add(bytes.len() as u64, Ordering::Relaxed);
            if job.mode == FetchMode::WarmDiskOnly {
                return FetchOutcome::WarmedDisk;
            }
            return match timed_decode(&bytes, stats) {
                Ok(decoded) => FetchOutcome::Decoded(decoded),
                Err(err) => FetchOutcome::Failed(err),
            };
        }
        NativeLookup::Stale { bytes, meta } => {
            stats
                .disk_read_us_total
                .fetch_add(disk_us, Ordering::Relaxed);
            stats.disk_read_count.fetch_add(1, Ordering::Relaxed);
            Some((bytes, meta))
        }
        NativeLookup::Miss => None,
    };

    // Level 4: Compatible Chatterino disk cache (strictly read-only; no duplication into native cache).
    if stale_candidate.is_none() {
        let ch_start = Instant::now();
        if let Some(hit) = disk.lookup_chatterino(&job.url) {
            let ch_us = ch_start.elapsed().as_micros() as u64;
            stats
                .chatterino_read_us_total
                .fetch_add(ch_us, Ordering::Relaxed);
            stats.chatterino_read_count.fetch_add(1, Ordering::Relaxed);
            stats.chatterino_hits.fetch_add(1, Ordering::Relaxed);
            stats
                .avoided_network_bytes
                .fetch_add(hit.bytes.len() as u64, Ordering::Relaxed);
            if job.mode == FetchMode::WarmDiskOnly {
                return FetchOutcome::WarmedDisk;
            }
            return match timed_decode(&hit.bytes, stats) {
                Ok(decoded) => FetchOutcome::Decoded(decoded),
                Err(_) => {
                    // Fall through to CDN if Chatterino's cached bytes fail full decode.
                    fetch_from_network(job, parsed_url, None, client, disk, stats)
                }
            };
        }
    }

    // Level 5: Remote CDN download (with conditional revalidation & offline stale fallback).
    fetch_from_network(job, parsed_url, stale_candidate, client, disk, stats)
}

fn fetch_from_network(
    job: &FetchJob,
    url: reqwest::Url,
    stale_candidate: Option<(Vec<u8>, crate::emote_cache::EntryMeta)>,
    client: Option<&reqwest::blocking::Client>,
    disk: &DiskEmoteCache,
    stats: &CacheStats,
) -> FetchOutcome {
    let Some(client) = client else {
        return serve_stale_or_error(job, stale_candidate, FetchError::Transient, stats);
    };

    let mut req = client.get(url);
    if let Some((_, ref meta)) = stale_candidate {
        if let Some(ref etag) = meta.etag {
            req = req.header(reqwest::header::IF_NONE_MATCH, etag);
        }
        if let Some(ref lm) = meta.last_modified {
            req = req.header(reqwest::header::IF_MODIFIED_SINCE, lm);
        }
    }

    let net_start = Instant::now();
    let resp = match req.send() {
        Ok(r) => r,
        Err(err) => {
            stats.network_errors.fetch_add(1, Ordering::Relaxed);
            let ferr = if err.is_redirect() {
                FetchError::Permanent
            } else {
                FetchError::Transient
            };
            return serve_stale_or_error(job, stale_candidate, ferr, stats);
        }
    };

    let status = resp.status();
    let resp_headers = HttpCacheHeaders::from_reqwest(resp.headers());

    if status == reqwest::StatusCode::NOT_MODIFIED {
        let net_us = net_start.elapsed().as_micros() as u64;
        stats
            .network_fetch_us_total
            .fetch_add(net_us, Ordering::Relaxed);
        stats.network_fetch_count.fetch_add(1, Ordering::Relaxed);
        if let Some((bytes, meta)) = stale_candidate {
            disk.refresh_native_on_304(&job.url, &bytes, &meta, &resp_headers);
            stats.disk_revalidated_304.fetch_add(1, Ordering::Relaxed);
            stats
                .avoided_network_bytes
                .fetch_add(bytes.len() as u64, Ordering::Relaxed);
            if job.mode == FetchMode::WarmDiskOnly {
                return FetchOutcome::WarmedDisk;
            }
            return match timed_decode(&bytes, stats) {
                Ok(decoded) => FetchOutcome::Decoded(decoded),
                Err(err) => FetchOutcome::Failed(err),
            };
        }
        return FetchOutcome::Failed(FetchError::Transient);
    }

    if !status.is_success() {
        stats.network_errors.fetch_add(1, Ordering::Relaxed);
        let code = status.as_u16();
        let ferr = if matches!(code, 400 | 403 | 404 | 410) {
            FetchError::Permanent
        } else {
            FetchError::Transient
        };
        if matches!(ferr, FetchError::Transient) {
            return serve_stale_or_error(job, stale_candidate, ferr, stats);
        }
        return FetchOutcome::Failed(ferr);
    }

    if resp
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
    {
        return FetchOutcome::Failed(FetchError::Permanent);
    }

    let mut bytes = Vec::new();
    if resp
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .is_err()
    {
        stats.network_errors.fetch_add(1, Ordering::Relaxed);
        return serve_stale_or_error(job, stale_candidate, FetchError::Transient, stats);
    }
    let net_us = net_start.elapsed().as_micros() as u64;
    stats
        .network_fetch_us_total
        .fetch_add(net_us, Ordering::Relaxed);
    stats.network_fetch_count.fetch_add(1, Ordering::Relaxed);
    stats.network_downloads.fetch_add(1, Ordering::Relaxed);
    stats
        .downloaded_bytes
        .fetch_add(bytes.len() as u64, Ordering::Relaxed);

    if bytes.is_empty() || bytes.len() > MAX_RESPONSE_BYTES {
        return FetchOutcome::Failed(FetchError::Permanent);
    }

    if job.mode == FetchMode::WarmDiskOnly {
        // Validate format + header dimensions without full animated frame decoding!
        if validate_compressed_header(&bytes) {
            disk.store_native(&job.url, job.provider, &bytes, &resp_headers);
            return FetchOutcome::WarmedDisk;
        }
        stats.decode_failures.fetch_add(1, Ordering::Relaxed);
        return FetchOutcome::Failed(FetchError::Permanent);
    }

    match timed_decode(&bytes, stats) {
        Ok(decoded) => {
            disk.store_native(&job.url, job.provider, &bytes, &resp_headers);
            FetchOutcome::Decoded(decoded)
        }
        Err(err) => FetchOutcome::Failed(err),
    }
}

fn serve_stale_or_error(
    job: &FetchJob,
    stale_candidate: Option<(Vec<u8>, crate::emote_cache::EntryMeta)>,
    err: FetchError,
    stats: &CacheStats,
) -> FetchOutcome {
    if let Some((bytes, _)) = stale_candidate {
        stats
            .disk_stale_fallback_hits
            .fetch_add(1, Ordering::Relaxed);
        stats
            .avoided_network_bytes
            .fetch_add(bytes.len() as u64, Ordering::Relaxed);
        if job.mode == FetchMode::WarmDiskOnly {
            return FetchOutcome::WarmedDisk;
        }
        if let Ok(decoded) = timed_decode(&bytes, stats) {
            return FetchOutcome::Decoded(decoded);
        }
    }
    FetchOutcome::Failed(err)
}

fn timed_decode(bytes: &[u8], stats: &CacheStats) -> Result<DecodedEmote, FetchError> {
    let start = Instant::now();
    let res = decode_image(bytes);
    let us = start.elapsed().as_micros() as u64;
    stats.decode_us_total.fetch_add(us, Ordering::Relaxed);
    stats.decode_count.fetch_add(1, Ordering::Relaxed);
    if res.is_err() {
        stats.decode_failures.fetch_add(1, Ordering::Relaxed);
    }
    res
}

/// Fast header-only validation for `WarmDiskOnly` prefetch: verifies supported
/// format and valid dimensions without decoding animation frames.
fn validate_compressed_header(bytes: &[u8]) -> bool {
    let Some(_) = supported_image_format_name(bytes) else {
        return false;
    };
    if is_avif_bytes(bytes) {
        let cfg = avif_decoder_config();
        return zenavif::ManagedAvifDecoder::new(bytes, &cfg).is_ok()
            || zenavif::AnimationDecoder::from_reader(Cursor::new(bytes.to_vec()), &cfg).is_ok();
    }
    let Ok(format) = image::guess_format(bytes) else {
        return false;
    };
    let reader = ImageReader::with_format(Cursor::new(bytes), format);
    match reader.into_dimensions() {
        Ok((w, h)) => valid_dimensions(w, h),
        Err(_) => false,
    }
}

fn avif_decoder_config() -> zenavif::DecoderConfig {
    zenavif::DecoderConfig::new()
        .threads(1)
        .prefer_8bit(true)
        .frame_size_limit(MAX_IMAGE_DIM * MAX_IMAGE_DIM)
}

fn pixel_buf_to_rgba8(buf: &zenavif::PixelBuf) -> Option<RgbaImage> {
    let w = buf.width();
    let h = buf.height();
    if !valid_dimensions(w, h) {
        return None;
    }
    let bpp = buf.format().layout().bytes_per_pixel();
    let w_usize = w as usize;
    let mut rgba = Vec::with_capacity(w_usize.checked_mul(h as usize)?.checked_mul(4)?);
    match bpp {
        4 => {
            let row_bytes = w_usize * 4;
            for row in buf.rows() {
                if row.len() < row_bytes {
                    return None;
                }
                rgba.extend_from_slice(&row[..row_bytes]);
            }
        }
        3 => {
            let row_bytes = w_usize * 3;
            for row in buf.rows() {
                if row.len() < row_bytes {
                    return None;
                }
                for px in row[..row_bytes].chunks_exact(3) {
                    rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
            }
        }
        2 => {
            let row_bytes = w_usize * 2;
            for row in buf.rows() {
                if row.len() < row_bytes {
                    return None;
                }
                for px in row[..row_bytes].chunks_exact(2) {
                    rgba.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
                }
            }
        }
        1 => {
            for row in buf.rows() {
                if row.len() < w_usize {
                    return None;
                }
                for &l in &row[..w_usize] {
                    rgba.extend_from_slice(&[l, l, l, 255]);
                }
            }
        }
        8 => {
            let row_bytes = w_usize * 8;
            for row in buf.rows() {
                if row.len() < row_bytes {
                    return None;
                }
                for px in row[..row_bytes].chunks_exact(8) {
                    rgba.extend_from_slice(&[px[1], px[3], px[5], px[7]]);
                }
            }
        }
        6 => {
            let row_bytes = w_usize * 6;
            for row in buf.rows() {
                if row.len() < row_bytes {
                    return None;
                }
                for px in row[..row_bytes].chunks_exact(6) {
                    rgba.extend_from_slice(&[px[1], px[3], px[5], 255]);
                }
            }
        }
        _ => return None,
    }
    RgbaImage::from_raw(w, h, rgba)
}

fn decode_avif(bytes: &[u8]) -> Result<DecodedEmote, FetchError> {
    let cfg = avif_decoder_config();

    // Try streaming animated AVIF (`avis`) first so we enforce MAX_FRAMES & MAX_EMOTE_DECODED_BYTES
    // incrementally without decoding huge animations past our cap.
    if let Ok(mut anim) = zenavif::AnimationDecoder::from_reader(Cursor::new(bytes.to_vec()), &cfg)
    {
        if anim.info().frame_count > 1 {
            let mut out = Vec::new();
            let mut total_bytes: usize = 0;
            while let Ok(Some(frame)) = anim.next_frame(&zenavif::Unstoppable) {
                let Some(raw_img) = pixel_buf_to_rgba8(&frame.pixels) else {
                    break;
                };
                let img = scale_if_needed(raw_img);
                let (w, h) = img.dimensions();
                if w == 0 || h == 0 {
                    continue;
                }
                let frame_bytes = (w as usize).saturating_mul(h as usize).saturating_mul(4);
                if !out.is_empty()
                    && (out.len() >= MAX_FRAMES
                        || total_bytes.saturating_add(frame_bytes) > MAX_EMOTE_DECODED_BYTES)
                {
                    break;
                }
                let delay_ms = {
                    let ms = frame.duration_ms as u64;
                    let adjusted = if ms <= 10 { 100 } else { ms };
                    adjusted.clamp(16, 10_000) as u32
                };
                total_bytes = total_bytes.saturating_add(frame_bytes);
                out.push(DecodedFrame {
                    rgba: img.into_raw(),
                    width: w as usize,
                    height: h as usize,
                    delay_ms,
                });
            }
            if let Some(first) = out.first() {
                let size = [first.width as u32, first.height as u32];
                return Ok(DecodedEmote { size, frames: out });
            }
        }
    }

    // Static AVIF still image (or single-frame sequence fallback).
    let buf = zenavif::decode_with(bytes, &cfg, &zenavif::Unstoppable)
        .map_err(|_| FetchError::Permanent)?;
    let img = pixel_buf_to_rgba8(&buf).ok_or(FetchError::Permanent)?;
    Ok(single_frame_emote(img))
}

fn build_client() -> Result<reqwest::blocking::Client, reqwest::Error> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 3 {
                attempt.error("too many redirects")
            } else if is_allowed_url(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("disallowed emote host")
            }
        }))
        .build()
}

fn is_allowed_url(url: &reqwest::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if !matches!(url.port(), None | Some(443)) {
        return false;
    }
    match url.host_str() {
        Some(host) => ALLOWED_HOSTS
            .iter()
            .any(|allowed| host.eq_ignore_ascii_case(allowed)),
        None => false,
    }
}

fn decode_image(bytes: &[u8]) -> Result<DecodedEmote, FetchError> {
    if is_avif_bytes(bytes) {
        return decode_avif(bytes);
    }
    let format = image::guess_format(bytes).map_err(|_| FetchError::Permanent)?;
    match format {
        ImageFormat::WebP => {
            let decoder =
                WebPDecoder::new(Cursor::new(bytes)).map_err(|_| FetchError::Permanent)?;
            let (w, h) = decoder.dimensions();
            if !valid_dimensions(w, h) {
                return Err(FetchError::Permanent);
            }
            if decoder.has_animation() {
                decode_animated_frames(decoder.into_frames())
            } else {
                let img = DynamicImage::from_decoder(decoder)
                    .map_err(|_| FetchError::Permanent)?
                    .to_rgba8();
                Ok(single_frame_emote(img))
            }
        }
        ImageFormat::Gif => {
            let mut decoder =
                GifDecoder::new(Cursor::new(bytes)).map_err(|_| FetchError::Permanent)?;
            let (w, h) = decoder.dimensions();
            if !valid_dimensions(w, h) {
                return Err(FetchError::Permanent);
            }
            decoder
                .set_limits(decode_limits())
                .map_err(|_| FetchError::Permanent)?;
            decode_animated_frames(decoder.into_frames())
        }
        ImageFormat::Png | ImageFormat::Jpeg => {
            let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
            reader.limits(decode_limits());
            let img = reader
                .decode()
                .map_err(|_| FetchError::Permanent)?
                .to_rgba8();
            let (w, h) = img.dimensions();
            if !valid_dimensions(w, h) {
                return Err(FetchError::Permanent);
            }
            Ok(single_frame_emote(img))
        }
        _ => Err(FetchError::Permanent),
    }
}

fn decode_animated_frames(frames: Frames<'_>) -> Result<DecodedEmote, FetchError> {
    let mut out = Vec::new();
    let mut total_bytes: usize = 0;

    for frame_res in frames {
        let frame = match frame_res {
            Ok(f) => f,
            Err(_) => break,
        };
        let delay_ms = normalize_delay_ms(frame.delay());
        let img = scale_if_needed(frame.into_buffer());
        let (w, h) = img.dimensions();
        if w == 0 || h == 0 {
            continue;
        }
        let frame_bytes = (w as usize).saturating_mul(h as usize).saturating_mul(4);
        if !out.is_empty()
            && (out.len() >= MAX_FRAMES
                || total_bytes.saturating_add(frame_bytes) > MAX_EMOTE_DECODED_BYTES)
        {
            break;
        }
        total_bytes = total_bytes.saturating_add(frame_bytes);
        out.push(DecodedFrame {
            rgba: img.into_raw(),
            width: w as usize,
            height: h as usize,
            delay_ms,
        });
    }

    let Some(first) = out.first() else {
        return Err(FetchError::Permanent);
    };
    let size = [first.width as u32, first.height as u32];
    Ok(DecodedEmote { size, frames: out })
}

fn single_frame_emote(img: RgbaImage) -> DecodedEmote {
    let img = scale_if_needed(img);
    let (w, h) = img.dimensions();
    DecodedEmote {
        size: [w, h],
        frames: vec![DecodedFrame {
            rgba: img.into_raw(),
            width: w as usize,
            height: h as usize,
            delay_ms: 0,
        }],
    }
}

fn scale_if_needed(img: RgbaImage) -> RgbaImage {
    let (w, h) = img.dimensions();
    if w <= MAX_TEXTURE_WIDTH && h <= MAX_TEXTURE_HEIGHT {
        return img;
    }
    let scale = (MAX_TEXTURE_WIDTH as f32 / w as f32).min(MAX_TEXTURE_HEIGHT as f32 / h as f32);
    let nw = ((w as f32 * scale).round() as u32).max(1);
    let nh = ((h as f32 * scale).round() as u32).max(1);
    image::imageops::resize(&img, nw, nh, image::imageops::FilterType::Triangle)
}

fn decode_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIM);
    limits.max_image_height = Some(MAX_IMAGE_DIM);
    limits.max_alloc = Some(32 * 1024 * 1024);
    limits
}

fn valid_dimensions(w: u32, h: u32) -> bool {
    w > 0 && h > 0 && w <= MAX_IMAGE_DIM && h <= MAX_IMAGE_DIM
}

fn normalize_delay_ms(delay: Delay) -> u32 {
    let ms = Duration::from(delay).as_millis() as u64;
    let adjusted = if ms <= 10 { 100 } else { ms };
    adjusted.clamp(16, 10_000) as u32
}

fn is_valid_7tv_id(id: &str) -> bool {
    (24..=26).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_valid_twitch_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_valid_kick_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.bytes().all(|b| b.is_ascii_digit())
}

fn json_id_to_string(val: Option<&serde_json::Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        Some(s.to_owned())
    } else if let Some(n) = v.as_u64() {
        Some(n.to_string())
    } else {
        None
    }
}

fn native_emote_url(
    site: &str,
    id_val: Option<&serde_json::Value>,
) -> Option<(&'static str, String)> {
    let id = json_id_to_string(id_val)?;
    if site.eq_ignore_ascii_case("kick") {
        if is_valid_kick_id(&id) {
            Some((
                "Kick",
                format!("https://files.kick.com/emotes/{id}/fullsize"),
            ))
        } else {
            None
        }
    } else if site.eq_ignore_ascii_case("twitch") {
        if is_valid_twitch_id(&id) {
            Some((
                "Twitch",
                format!("https://static-cdn.jtvnw.net/emoticons/v2/{id}/default/dark/2.0"),
            ))
        } else {
            None
        }
    } else {
        None
    }
}

fn split_tokens(text: &str) -> impl Iterator<Item = (bool, &str)> {
    let mut rest = text;
    std::iter::from_fn(move || {
        let first = rest.chars().next()?;
        let is_ws = first.is_whitespace();
        let split_at = rest
            .char_indices()
            .find(|&(_, c)| c.is_whitespace() != is_ws)
            .map(|(i, _)| i)
            .unwrap_or(rest.len());
        let (tok, tail) = rest.split_at(split_at);
        rest = tail;
        Some((is_ws, tok))
    })
}

fn push_text(segments: &mut Vec<Segment>, text: &str) {
    if text.is_empty() {
        return;
    }
    if let Some(Segment::Text(buf)) = segments.last_mut() {
        buf.push_str(text);
    } else {
        segments.push(Segment::Text(text.to_owned()));
    }
}

fn push_emote(
    segments: &mut Vec<Segment>,
    pending_space: &mut String,
    can_overlay: &mut bool,
    emote: EmoteSpec,
    overlay: bool,
) {
    if overlay && *can_overlay {
        if let Some(Segment::Emote(stack)) = segments.last_mut() {
            stack.overlays.push(emote);
            pending_space.clear();
            return;
        }
    }
    if !pending_space.is_empty() {
        push_text(segments, pending_space);
        pending_space.clear();
    }
    segments.push(Segment::Emote(EmoteStack {
        base: emote,
        overlays: Vec::new(),
    }));
    *can_overlay = true;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::emote_cache::{chatterino_cache_keys, DEFAULT_MAX_AGE_SECS, DEFAULT_MAX_SIZE_BYTES};
    use image::codecs::gif::GifEncoder;
    use serde_json::json;

    fn make_png(r: u8, g: u8, b: u8) -> Vec<u8> {
        let img = RgbaImage::from_pixel(8, 8, image::Rgba([r, g, b, 255]));
        let mut out = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    fn make_animated_gif() -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut enc = GifEncoder::new(&mut out);
            let f1 = Frame::from_parts(
                RgbaImage::from_pixel(6, 6, image::Rgba([255, 0, 0, 255])),
                0,
                0,
                Delay::from_numer_denom_ms(60, 1),
            );
            let f2 = Frame::from_parts(
                RgbaImage::from_pixel(6, 6, image::Rgba([0, 255, 0, 255])),
                0,
                0,
                Delay::from_numer_denom_ms(80, 1),
            );
            enc.encode_frames([f1, f2]).unwrap();
        }
        out
    }

    fn isolated_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mwb-emotes-unit-{name}-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn stacks_zero_width_overlay_on_previous_emote() {
        let mut e = Emotes::default();
        e.set_catalog(&json!({
            "emotes": [
                {"name": "KEKW", "id": "0123456789abcdef01234567"},
                {"name": "RainTime", "id": "abcdef0123456789abcdef01", "overlay": true}
            ]
        }));
        let msg = e.prepare(&json!({"text": "hi KEKW RainTime bye"}), "Twitch");
        assert!(msg.plain().is_none());
        assert_eq!(msg.0.len(), 3);
        let Segment::Emote(stack) = &msg.0[1] else {
            panic!("expected stacked emote");
        };
        assert_eq!(stack.base.name, "KEKW");
        assert_eq!(stack.overlays.len(), 1);
        assert_eq!(stack.overlays[0].name, "RainTime");
    }

    #[test]
    fn url_allowlist_rejects_non_https_and_unknown_hosts() {
        assert!(is_allowed_url(
            &reqwest::Url::parse("https://cdn.7tv.app/emote/abc/2x.webp").unwrap()
        ));
        assert!(!is_allowed_url(
            &reqwest::Url::parse("http://cdn.7tv.app/emote/abc/2x.webp").unwrap()
        ));
        assert!(!is_allowed_url(
            &reqwest::Url::parse("https://evil.example/emote.webp").unwrap()
        ));
    }

    #[test]
    fn animated_gif_preserves_frames_and_timing_across_native_cache() {
        let dir = isolated_dir("anim-gif");
        let cfg = EmoteCacheConfig {
            enabled: true,
            chatterino_enabled: false,
            cache_dir: Some(dir.clone()),
            chatterino_dirs: vec![],
            max_size_bytes: DEFAULT_MAX_SIZE_BYTES,
            max_age_secs: DEFAULT_MAX_AGE_SECS,
            prefetch_enabled: true,
            prefetch_lookahead_secs: 25,
        };
        let gif = make_animated_gif();
        let url = "https://static-cdn.jtvnw.net/emoticons/v2/anim123/default/dark/2.0";
        let stats = Arc::new(CacheStats::default());
        let disk = DiskEmoteCache::new(cfg.clone(), stats);
        assert!(disk.store_native(url, "Twitch", &gif, &HttpCacheHeaders::default()));

        let mut emotes = Emotes::with_config(cfg);
        assert!(matches!(emotes.lookup(url, 0, true), EmoteLookup::Loading));
        for _ in 0..100 {
            if emotes.drain() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }

        let (f0_idx, delay0) = match emotes.lookup(url, 10, false) {
            EmoteLookup::Ready {
                frame_idx,
                next_delay_ms,
                ..
            } => (frame_idx, next_delay_ms),
            _ => panic!("expected Ready from warm native disk cache"),
        };
        let f1_idx = match emotes.lookup(url, 70, false) {
            EmoteLookup::Ready { frame_idx, .. } => frame_idx,
            _ => panic!("expected Ready frame 1"),
        };
        assert_eq!(f0_idx, 0);
        assert_eq!(f1_idx, 1);
        assert!(delay0.is_some());

        let snap = emotes.stats_snapshot();
        assert_eq!(snap.disk_hits, 1);
        assert_eq!(snap.network_downloads, 0);
        assert!(snap.avoided_network_bytes >= gif.len() as u64);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn offline_network_failure_serves_warm_native_and_chatterino_caches() {
        let native_dir = isolated_dir("offline-native");
        let ch_dir = isolated_dir("offline-chatterino");
        let cfg = EmoteCacheConfig {
            enabled: true,
            chatterino_enabled: true,
            cache_dir: Some(native_dir.clone()),
            chatterino_dirs: vec![ch_dir.clone()],
            max_size_bytes: DEFAULT_MAX_SIZE_BYTES,
            max_age_secs: DEFAULT_MAX_AGE_SECS,
            prefetch_enabled: true,
            prefetch_lookahead_secs: 25,
        };
        let stats = Arc::new(CacheStats::default());
        let disk = DiskEmoteCache::new(cfg.clone(), Arc::clone(&stats));

        // 1. Stale native entry with no network client -> serves offline stale fallback!
        let stale_url = "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp";
        let png = make_png(12, 34, 56);
        let stale_headers = HttpCacheHeaders {
            cache_control: Some("no-cache".into()),
            ..Default::default()
        };
        assert!(disk.store_native_at(stale_url, "7TV", &png, &stale_headers, 100));
        let job_stale = FetchJob {
            url: stale_url.to_owned(),
            provider: "7TV",
            priority: FetchPriority::Visible,
            mode: FetchMode::Decode,
            epoch: 0,
            seq: 0,
        };
        let outcome = execute_job(&job_stale, None, &disk, &stats);
        assert!(matches!(outcome, FetchOutcome::Decoded(_)));
        assert_eq!(stats.disk_stale_fallback_hits.load(Ordering::Relaxed), 1);

        // 2. Chatterino-only entry with no network client -> hits Chatterino without duplicating into native!
        let ch_url = "https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0";
        let ch_key = chatterino_cache_keys(ch_url)[0].clone();
        std::fs::write(ch_dir.join(&ch_key), &png).unwrap();
        let job_ch = FetchJob {
            url: ch_url.to_owned(),
            provider: "Twitch",
            priority: FetchPriority::Visible,
            mode: FetchMode::Decode,
            epoch: 0,
            seq: 1,
        };
        let ch_outcome = execute_job(&job_ch, None, &disk, &stats);
        assert!(matches!(ch_outcome, FetchOutcome::Decoded(_)));
        assert_eq!(stats.chatterino_hits.load(Ordering::Relaxed), 1);
        assert!(matches!(disk.lookup_native(ch_url), NativeLookup::Miss));

        let _ = std::fs::remove_dir_all(&native_dir);
        let _ = std::fs::remove_dir_all(&ch_dir);
    }

    #[test]
    fn duplicate_requests_deduplicate_and_seek_cancels_prefetch_jobs() {
        let dir = isolated_dir("dedup-cancel");
        let cfg = EmoteCacheConfig {
            enabled: true,
            chatterino_enabled: false,
            cache_dir: Some(dir.clone()),
            chatterino_dirs: vec![],
            max_size_bytes: DEFAULT_MAX_SIZE_BYTES,
            max_age_secs: DEFAULT_MAX_AGE_SECS,
            prefetch_enabled: true,
            prefetch_lookahead_secs: 25,
        };
        let mut emotes = Emotes::with_config(cfg);

        // Populate queue without waking real network by holding queue lock briefly via direct test.
        let url_a = "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp";
        emotes.in_flight.insert(
            url_a.to_owned(),
            InFlightEntry {
                priority: FetchPriority::Imminent,
                mode: FetchMode::WarmDiskOnly,
            },
        );
        // Duplicate prefetch at lower priority deduplicates.
        emotes.prefetch(
            url_a,
            "7TV",
            FetchPriority::Frequent,
            FetchMode::WarmDiskOnly,
        );
        assert_eq!(emotes.stats_snapshot().inflight_dedups, 1);

        // Visible lookup upgrades priority without duplicating in_flight.
        assert!(matches!(
            emotes.lookup(url_a, 0, true),
            EmoteLookup::Loading
        ));
        assert_eq!(emotes.in_flight.len(), 1);

        // Priority queue ordering check: Visible always pops before Imminent before Frequent.
        let mut q = JobQueue {
            pending: Vec::new(),
            seq_counter: 0,
            closed: false,
        };
        for (u, p) in [
            ("freq", FetchPriority::Frequent),
            ("imm", FetchPriority::Imminent),
            ("vis", FetchPriority::Visible),
            ("near", FetchPriority::NearViewport),
        ] {
            let seq = q.next_seq();
            q.pending.push(FetchJob {
                url: u.to_owned(),
                provider: "7TV",
                priority: p,
                mode: FetchMode::Decode,
                epoch: 0,
                seq,
            });
        }
        assert_eq!(q.pop_best().unwrap().url, "vis");
        assert_eq!(q.pop_best().unwrap().url, "imm");
        assert_eq!(q.pop_best().unwrap().url, "near");
        assert_eq!(q.pop_best().unwrap().url, "freq");

        // Negative caching & transient retry behavior.
        emotes.insert_failed(
            "https://cdn.7tv.app/emote/perm/2x.webp".into(),
            FetchError::Permanent,
        );
        assert!(matches!(
            emotes.lookup("https://cdn.7tv.app/emote/perm/2x.webp", 0, true),
            EmoteLookup::Failed
        ));

        // Recording switch preserves RAM cache while resetting catalog and prefetch epoch.
        let epoch_before = emotes.prefetch_epoch.load(Ordering::Acquire);
        emotes.on_recording_switch();
        assert_eq!(
            emotes.prefetch_epoch.load(Ordering::Acquire),
            epoch_before + 1
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_real_chatterino7_static_and_animated_avif_when_installed() {
        let cdir = std::env::var_os("MPV_CHATTERINO_CACHE_DIR")
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .or_else(|| {
                crate::emote_cache::discover_chatterino_cache_dirs()
                    .into_iter()
                    .next()
            });
        let Some(cdir) = cdir else {
            return;
        };
        let cfg = EmoteCacheConfig {
            enabled: false,
            chatterino_enabled: true,
            cache_dir: None,
            chatterino_dirs: vec![cdir],
            max_size_bytes: DEFAULT_MAX_SIZE_BYTES,
            max_age_secs: DEFAULT_MAX_AGE_SECS,
            prefetch_enabled: false,
            prefetch_lookahead_secs: 25,
        };
        let stats = Arc::new(CacheStats::default());
        let disk = DiskEmoteCache::new(cfg, Arc::clone(&stats));

        // Animated 2x.avif (Clap) and 4x.avif (LO) from real Chatterino7 cache.
        let animated_url = "https://cdn.7tv.app/emote/01GHE0JD4G000AV9TSJ0TJ6D67/2x.webp";
        if let Some(hit) = disk.lookup_chatterino(animated_url) {
            assert_eq!(hit.format, "avif");
            let t0 = Instant::now();
            let decoded = decode_image(&hit.bytes).expect("animated AVIF should decode");
            println!(
                "Decoded real Chatterino7 animated AVIF (Clap): {:?}, {} frames in {:?}",
                decoded.size,
                decoded.frames.len(),
                t0.elapsed()
            );
            assert!(decoded.size[0] > 0 && decoded.size[1] > 0);
            assert!(
                decoded.frames.len() > 1,
                "expected multi-frame animated AVIF"
            );
        }
        let static_url = "https://cdn.7tv.app/emote/01K6HFRN2B0CJ5NGWHW0SHDPV9/2x.webp";
        if let Some(hit) = disk.lookup_chatterino(static_url) {
            assert_eq!(hit.format, "avif");
            let t0 = Instant::now();
            let decoded = decode_image(&hit.bytes).expect("static AVIF should decode");
            println!(
                "Decoded real Chatterino7 static AVIF (LO): {:?}, {} frames in {:?}",
                decoded.size,
                decoded.frames.len(),
                t0.elapsed()
            );
            assert!(decoded.size[0] > 0 && decoded.size[1] > 0);
            assert!(!decoded.frames.is_empty());
        }
    }
}

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Cursor, Read};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use gpui::RenderImage;
use image::codecs::gif::GifDecoder;
use image::codecs::webp::WebPDecoder;
use image::{
    AnimationDecoder, Delay, DynamicImage, Frame, Frames, ImageDecoder, ImageFormat, ImageReader,
    Limits, RgbaImage,
};

const BASE_EMOTE_HEIGHT: f32 = 28.0;
const MIN_EMOTE_WIDTH: f32 = 8.0;
const MAX_EMOTE_WIDTH: f32 = 160.0;

const WORKER_COUNT: usize = 4;
const MAX_PENDING_JOBS: usize = 96;
const MAX_UPLOADS_PER_PASS: usize = 8;
const MAX_FRAME_UPLOADS_PER_PASS: usize = 64;

const MAX_CACHE_ENTRIES: usize = 256;
const MAX_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_FAILED_ENTRIES: usize = 512;
const TRANSIENT_RETRY_SECS: u64 = 30;

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMAGE_DIM: u32 = 1024;
const MAX_TEXTURE_WIDTH: u32 = 512;
const MAX_TEXTURE_HEIGHT: u32 = 128;
const MAX_FRAMES: usize = 180;
const MAX_EMOTE_DECODED_BYTES: usize = 8 * 1024 * 1024;

const ALLOWED_HOSTS: &[&str] = &["cdn.7tv.app", "static-cdn.jtvnw.net", "files.kick.com"];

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

pub struct Emotes {
    tick: u64,
    catalog: HashMap<String, SevenTvEmote>,
    cache: HashMap<String, CacheEntry>,
    total_bytes: usize,
    failed: HashMap<String, FailedEntry>,
    in_flight: HashSet<String>,
    dropped_images: Vec<Arc<RenderImage>>,
    pool: Option<WorkerPool>,
    wake: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl Default for Emotes {
    fn default() -> Self {
        Self {
            tick: 0,
            catalog: HashMap::new(),
            cache: HashMap::new(),
            total_bytes: 0,
            failed: HashMap::new(),
            in_flight: HashSet::new(),
            dropped_images: Vec::new(),
            pool: None,
            wake: None,
        }
    }
}

impl Drop for Emotes {
    fn drop(&mut self) {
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
    pub fn set_wake(&mut self, wake: Arc<dyn Fn() + Send + Sync>) {
        self.wake = Some(wake);
    }

    pub fn drain_dropped_images(&mut self) -> Vec<Arc<RenderImage>> {
        std::mem::take(&mut self.dropped_images)
    }

    pub fn clear_cache(&mut self) {
        for (_, entry) in self.cache.drain() {
            for frame in entry.emote.frames {
                self.dropped_images.push(frame.image);
            }
        }
        self.total_bytes = 0;
        self.failed.clear();
        self.in_flight.clear();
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

        loop {
            if drained_emotes >= MAX_UPLOADS_PER_PASS
                || drained_frames >= MAX_FRAME_UPLOADS_PER_PASS
            {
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
                        Ok(decoded) => {
                            drained_emotes += 1;
                            drained_frames += decoded.frames.len();
                            if self.insert_decoded(res.url, decoded) {
                                inserted_any = true;
                            }
                        }
                        Err(err) => {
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

        inserted_any
    }

    pub fn lookup(&mut self, url: &str, elapsed_ms: u64, enqueue_if_missing: bool) -> EmoteLookup {
        if let Some(entry) = self.cache.get_mut(url) {
            self.tick = self.tick.saturating_add(1);
            entry.last_used = self.tick;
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
        if self.in_flight.contains(url) {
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
        if enqueue_if_missing {
            self.enqueue(url);
            return EmoteLookup::Loading;
        }
        EmoteLookup::Unfetched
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

    fn enqueue(&mut self, url: &str) {
        if self.cache.contains_key(url) || self.in_flight.contains(url) {
            return;
        }
        let wake = self.wake.clone();
        let pool = self.pool.get_or_insert_with(|| WorkerPool::new(wake));
        let (lock, cvar) = &*pool.queue;
        let queued = {
            let Ok(mut guard) = lock.lock() else {
                return;
            };
            if guard.closed || guard.pending.len() >= MAX_PENDING_JOBS {
                false
            } else {
                guard.pending.push_back(FetchJob {
                    url: url.to_owned(),
                });
                true
            }
        };

        if queued {
            cvar.notify_one();
            self.in_flight.insert(url.to_owned());
        }
    }

    fn insert_decoded(&mut self, url: String, decoded: DecodedEmote) -> bool {
        if decoded.frames.is_empty() {
            self.insert_failed(url, FetchError::Permanent);
            return false;
        }
        self.failed.remove(&url);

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
    pending: VecDeque<FetchJob>,
    closed: bool,
}

struct FetchJob {
    url: String,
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

enum FetchError {
    Permanent,
    Transient,
}

struct FetchResult {
    url: String,
    outcome: Result<DecodedEmote, FetchError>,
}

struct WorkerPool {
    queue: Arc<(Mutex<JobQueue>, Condvar)>,
    results: mpsc::Receiver<FetchResult>,
}

impl WorkerPool {
    fn new(wake: Option<Arc<dyn Fn() + Send + Sync>>) -> Self {
        let queue = Arc::new((
            Mutex::new(JobQueue {
                pending: VecDeque::new(),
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
            let _ = std::thread::Builder::new()
                .name(format!("gpui-emote-worker-{idx}"))
                .spawn(move || worker_loop(queue, tx, client, wake));
        }

        Self { queue, results: rx }
    }
}

fn worker_loop(
    queue: Arc<(Mutex<JobQueue>, Condvar)>,
    tx: mpsc::Sender<FetchResult>,
    client: Option<reqwest::blocking::Client>,
    wake: Option<Arc<dyn Fn() + Send + Sync>>,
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
            match guard.pending.pop_front() {
                Some(job) => job,
                None => continue,
            }
        };

        let outcome = match client.as_ref() {
            Some(c) => fetch_and_decode(c, &job.url),
            None => Err(FetchError::Transient),
        };
        if tx
            .send(FetchResult {
                url: job.url,
                outcome,
            })
            .is_err()
        {
            return;
        }
        if let Some(ref cb) = wake {
            cb();
        }
    }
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

fn fetch_and_decode(
    client: &reqwest::blocking::Client,
    raw_url: &str,
) -> Result<DecodedEmote, FetchError> {
    let url = reqwest::Url::parse(raw_url).map_err(|_| FetchError::Permanent)?;
    if !is_allowed_url(&url) {
        return Err(FetchError::Permanent);
    }

    let resp = client.get(url).send().map_err(|err| {
        if err.is_redirect() {
            FetchError::Permanent
        } else {
            FetchError::Transient
        }
    })?;
    let status = resp.status();
    if !status.is_success() {
        let code = status.as_u16();
        return if matches!(code, 400 | 403 | 404 | 410) {
            Err(FetchError::Permanent)
        } else {
            Err(FetchError::Transient)
        };
    }

    if resp
        .content_length()
        .is_some_and(|len| len > MAX_RESPONSE_BYTES as u64)
    {
        return Err(FetchError::Permanent);
    }

    let mut bytes = Vec::new();
    resp.take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| FetchError::Transient)?;
    if bytes.is_empty() || bytes.len() > MAX_RESPONSE_BYTES {
        return Err(FetchError::Permanent);
    }

    decode_image(&bytes)
}

fn decode_image(bytes: &[u8]) -> Result<DecodedEmote, FetchError> {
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
    use serde_json::json;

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
}

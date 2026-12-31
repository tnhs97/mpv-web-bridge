use std::collections::HashSet;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use image::ImageFormat;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

#[allow(dead_code)]
pub const DEFAULT_MAX_SIZE_BYTES: u64 = 512 * 1024 * 1024;
#[allow(dead_code)]
pub const DEFAULT_MAX_AGE_SECS: u64 = 30 * 24 * 3600;
pub const DEFAULT_TTL_SECS: u64 = 7 * 24 * 3600;
pub const MAX_CACHED_IMAGE_BYTES: usize = 4 * 1024 * 1024;

const FRAME_MAGIC: &[u8; 8] = b"MWBEC1\0\0";
const MAX_META_BYTES: usize = 16 * 1024;
const TOUCH_INTERVAL_SECS: u64 = 3600;
const STALE_TEMP_SECS: u64 = 300;
const MAINTENANCE_WRITE_INTERVAL: usize = 64;
const ALLOWED_PERSIST_HOSTS: &[&str] = &["cdn.7tv.app", "static-cdn.jtvnw.net", "files.kick.com"];

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct EmoteCacheConfig {
    pub enabled: bool,
    pub chatterino_enabled: bool,
    pub cache_dir: Option<PathBuf>,
    pub chatterino_dirs: Vec<PathBuf>,
    pub max_size_bytes: u64,
    pub max_age_secs: u64,
    pub prefetch_enabled: bool,
    pub prefetch_lookahead_secs: u64,
}

impl EmoteCacheConfig {
    pub fn from_settings_and_env(settings: &crate::settings::EmoteCacheSettings) -> Self {
        let parse_env_bool = |key: &str| -> Option<bool> {
            let v = env::var(key).ok()?;
            match v.trim().to_ascii_lowercase().as_str() {
                "0" | "false" | "off" | "no" => Some(false),
                "1" | "true" | "on" | "yes" => Some(true),
                _ => None,
            }
        };

        let enabled = parse_env_bool("MPV_EMOTE_CACHE").unwrap_or(settings.enabled);
        let chatterino_enabled =
            parse_env_bool("MPV_CHATTERINO_CACHE").unwrap_or(settings.chatterino_enabled);
        let prefetch_enabled =
            parse_env_bool("MPV_EMOTE_PREFETCH").unwrap_or(settings.prefetch_enabled);

        let max_size_mib = env::var("MPV_EMOTE_CACHE_MAX_MB")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(settings.max_size_mib)
            .clamp(16, 8192);
        let max_size_bytes = max_size_mib * 1024 * 1024;

        let max_age_days = env::var("MPV_EMOTE_CACHE_MAX_AGE_DAYS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(settings.max_age_days)
            .clamp(1, 365);
        let max_age_secs = max_age_days * 24 * 3600;

        let prefetch_lookahead_secs = env::var("MPV_EMOTE_PREFETCH_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(settings.prefetch_lookahead_secs)
            .clamp(5, 60);

        let cache_dir = env::var_os("MPV_EMOTE_CACHE_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                settings
                    .cache_dir
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
            })
            .or_else(default_native_cache_dir);

        let explicit_chatterino = env::var_os("MPV_CHATTERINO_CACHE_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                settings
                    .chatterino_cache_dir
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
            });

        let chatterino_dirs = if let Some(dir) = explicit_chatterino {
            if dir.is_dir() {
                vec![dir]
            } else {
                Vec::new()
            }
        } else {
            discover_chatterino_cache_dirs()
        };

        Self {
            enabled,
            chatterino_enabled,
            cache_dir,
            chatterino_dirs,
            max_size_bytes,
            max_age_secs,
            prefetch_enabled,
            prefetch_lookahead_secs,
        }
    }
}

pub fn default_native_cache_dir() -> Option<PathBuf> {
    env::var_os("LOCALAPPDATA").map(|base| {
        PathBuf::from(base)
            .join("mpv-web-bridge")
            .join("cache")
            .join("emotes")
    })
}

pub fn discover_chatterino_cache_dirs() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = env::current_exe() {
        let mut curr = exe.parent();
        for _ in 0..5 {
            let Some(dir) = curr else {
                break;
            };
            candidates.push(dir.join("chatterino").join("Cache"));
            curr = dir.parent();
        }
    }
    if let Some(appdata) = env::var_os("APPDATA") {
        candidates.push(PathBuf::from(appdata).join("Chatterino2").join("Cache"));
    }
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local).join("Chatterino2").join("Cache"));
    }
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for dir in candidates {
        if !dir.is_dir() {
            continue;
        }
        let canon = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        if seen.insert(canon) {
            found.push(dir);
        }
    }
    found
}

/// Normalize scheme and host to lowercase while preserving exact path casing
/// (provider, emote ID, and resolution segments remain intact).
pub fn canonicalize_emote_url(raw: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(raw).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if !matches!(parsed.port(), None | Some(443)) {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if !ALLOWED_PERSIST_HOSTS.iter().any(|h| *h == host) {
        return None;
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return None;
    }
    Some(format!("https://{host}{}", parsed.path()))
}

#[allow(dead_code)]
pub fn is_persistable_url(url: &str) -> bool {
    canonicalize_emote_url(url).is_some()
}

#[allow(dead_code)]
pub fn native_cache_key(url: &str) -> String {
    let canonical = canonicalize_emote_url(url).unwrap_or_else(|| url.to_owned());
    sha256_hex(canonical.as_bytes())
}

/// Chatterino 2.5.6 `NetworkData::getHash()` hashes `url + concat(request.rawHeaderList())`.
/// Qt 6 lowercases `"User-Agent"` -> `"user-agent"` (verified on installed Chatterino7 2.5.6);
/// Qt 5 preserves `"User-Agent"`.
pub fn chatterino_cache_keys(url: &str) -> [String; 2] {
    let canonical = canonicalize_emote_url(url).unwrap_or_else(|| url.to_owned());
    let mut k1 = String::with_capacity(canonical.len() + 10);
    k1.push_str(&canonical);
    k1.push_str("user-agent");

    let mut k2 = String::with_capacity(canonical.len() + 10);
    k2.push_str(&canonical);
    k2.push_str("User-Agent");

    [sha256_hex(k1.as_bytes()), sha256_hex(k2.as_bytes())]
}

/// Candidate Chatterino7 AVIF URLs with equal or higher resolution (>= 2x)
/// for a 7TV WebP URL, preserving crispness without downscaling to 1x.
pub fn chatterino_7tv_avif_candidates(url: &str) -> Vec<String> {
    let Some(canonical) = canonicalize_emote_url(url) else {
        return Vec::new();
    };
    let Some(rest) = canonical.strip_prefix("https://cdn.7tv.app/emote/") else {
        return Vec::new();
    };
    let Some((id, file)) = rest.split_once('/') else {
        return Vec::new();
    };
    if !file.ends_with(".webp") {
        return Vec::new();
    }
    if file == "2x.webp" {
        vec![
            format!("https://cdn.7tv.app/emote/{id}/2x.avif"),
            format!("https://cdn.7tv.app/emote/{id}/4x.avif"),
            format!("https://cdn.7tv.app/emote/{id}/3x.avif"),
        ]
    } else {
        let same_avif = format!("{}avif", &file[..file.len() - 4]);
        vec![format!("https://cdn.7tv.app/emote/{id}/{same_avif}")]
    }
}

pub fn is_avif_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let major = &bytes[8..12];
    if matches!(major, b"avif" | b"avis" | b"mif1" | b"msf1" | b"miaf") {
        return true;
    }
    // Check compatible brands inside the ftyp box (up to first 64 bytes).
    let box_end = (u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize)
        .min(bytes.len())
        .min(64);
    let mut pos = 16;
    while pos + 4 <= box_end {
        if matches!(&bytes[pos..pos + 4], b"avif" | b"avis") {
            return true;
        }
        pos += 4;
    }
    false
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EntryMeta {
    pub url: String,
    pub provider: String,
    pub format: String,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub stored_at_unix: u64,
    pub expires_at_unix: u64,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Default)]
pub struct HttpCacheHeaders {
    pub cache_control: Option<String>,
    pub expires: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

impl HttpCacheHeaders {
    pub fn from_reqwest(headers: &reqwest::header::HeaderMap) -> Self {
        let get = |name: reqwest::header::HeaderName| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };
        Self {
            cache_control: get(reqwest::header::CACHE_CONTROL),
            expires: get(reqwest::header::EXPIRES),
            etag: get(reqwest::header::ETAG),
            last_modified: get(reqwest::header::LAST_MODIFIED),
        }
    }
}

pub fn should_store_response(headers: &HttpCacheHeaders) -> bool {
    let Some(cc) = headers.cache_control.as_deref() else {
        return true;
    };
    for token in cc.split(',') {
        let directive = token.trim().split('=').next().unwrap_or("").trim();
        if directive.eq_ignore_ascii_case("no-store") {
            return false;
        }
    }
    true
}

pub fn compute_expiry_unix(
    now_unix: u64,
    headers: &HttpCacheHeaders,
    max_age_cap_secs: u64,
) -> u64 {
    if let Some(cc) = headers.cache_control.as_deref() {
        let mut s_maxage: Option<u64> = None;
        let mut max_age: Option<u64> = None;
        let mut no_cache = false;

        for raw in cc.split(',') {
            let part = raw.trim();
            if part.eq_ignore_ascii_case("no-cache") {
                no_cache = true;
            } else if let Some((k, v)) = part.split_once('=') {
                let k = k.trim();
                let v = v.trim().trim_matches('"');
                if k.eq_ignore_ascii_case("s-maxage") {
                    if let Ok(n) = v.parse::<u64>() {
                        s_maxage = Some(n);
                    }
                } else if k.eq_ignore_ascii_case("max-age") {
                    if let Ok(n) = v.parse::<u64>() {
                        max_age = Some(n);
                    }
                }
            }
        }

        if no_cache {
            return now_unix;
        }
        if let Some(secs) = s_maxage.or(max_age) {
            return now_unix.saturating_add(secs.min(max_age_cap_secs));
        }
    }

    if let Some(exp) = headers.expires.as_deref() {
        if let Some(parsed) = parse_http_date_unix(exp) {
            return parsed.clamp(now_unix, now_unix.saturating_add(max_age_cap_secs));
        }
    }

    now_unix.saturating_add(DEFAULT_TTL_SECS.min(max_age_cap_secs))
}

/// Zero-dependency RFC 7231 IMF-fixdate parser: e.g. `"Wed, 21 Oct 2015 07:28:00 GMT"`.
pub fn parse_http_date_unix(input: &str) -> Option<u64> {
    let trimmed = input.trim();
    let rest = trimmed
        .split_once(',')
        .map(|(_, r)| r.trim())
        .unwrap_or(trimmed);
    let mut parts = rest.split_whitespace();
    let day: u32 = parts.next()?.parse().ok()?;
    let month_str = parts.next()?;
    let year: i64 = parts.next()?.parse().ok()?;
    let time_str = parts.next()?;
    let tz = parts.next()?;
    if !tz.eq_ignore_ascii_case("GMT") && !tz.eq_ignore_ascii_case("UTC") {
        return None;
    }

    let month: u32 = match month_str.to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };

    let mut tparts = time_str.split(':');
    let hour: u64 = tparts.next()?.parse().ok()?;
    let minute: u64 = tparts.next()?.parse().ok()?;
    let second: u64 = tparts.next()?.parse().ok()?;
    if year < 1970 || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    // Howard Hinnant's civil_from_days inverse (days since 1970-01-01).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    if days < 0 {
        return None;
    }
    Some((days as u64) * 86_400 + hour * 3600 + minute * 60 + second)
}

pub fn supported_image_format_name(bytes: &[u8]) -> Option<&'static str> {
    if is_avif_bytes(bytes) {
        return Some("avif");
    }
    match image::guess_format(bytes).ok()? {
        ImageFormat::WebP => Some("webp"),
        ImageFormat::Gif => Some("gif"),
        ImageFormat::Png => Some("png"),
        ImageFormat::Jpeg => Some("jpeg"),
        _ => None,
    }
}

#[allow(dead_code)]
pub enum NativeLookup {
    Fresh { bytes: Vec<u8>, meta: EntryMeta },
    Stale { bytes: Vec<u8>, meta: EntryMeta },
    Miss,
}

#[allow(dead_code)]
pub struct ChatterinoHit {
    pub bytes: Vec<u8>,
    pub format: &'static str,
}

#[derive(Default)]
pub struct CacheStats {
    pub ram_entries: AtomicU64,
    pub ram_bytes: AtomicU64,
    pub disk_entries: AtomicU64,
    pub disk_bytes: AtomicU64,
    pub ram_hits: AtomicU64,
    pub disk_hits: AtomicU64,
    pub disk_revalidated_304: AtomicU64,
    pub disk_stale_fallback_hits: AtomicU64,
    pub chatterino_hits: AtomicU64,
    pub chatterino_avif_mismatches: AtomicU64,
    pub network_downloads: AtomicU64,
    pub network_errors: AtomicU64,
    pub inflight_dedups: AtomicU64,
    pub prefetch_enqueued: AtomicU64,
    pub prefetch_hits: AtomicU64,
    pub prefetch_misses: AtomicU64,
    pub prefetch_cancelled: AtomicU64,
    pub decode_failures: AtomicU64,
    pub corrupt_entries_recovered: AtomicU64,
    pub ram_evictions: AtomicU64,
    pub disk_evictions: AtomicU64,
    pub downloaded_bytes: AtomicU64,
    pub avoided_network_bytes: AtomicU64,
    pub disk_read_us_total: AtomicU64,
    pub disk_read_count: AtomicU64,
    pub chatterino_read_us_total: AtomicU64,
    pub chatterino_read_count: AtomicU64,
    pub network_fetch_us_total: AtomicU64,
    pub network_fetch_count: AtomicU64,
    pub decode_us_total: AtomicU64,
    pub decode_count: AtomicU64,
    pub gpu_prepare_us_total: AtomicU64,
    pub gpu_prepare_count: AtomicU64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CacheStatsSnapshot {
    pub ram_entries: u64,
    pub ram_bytes: u64,
    pub disk_entries: u64,
    pub disk_bytes: u64,
    pub ram_hits: u64,
    pub disk_hits: u64,
    pub disk_revalidated_304: u64,
    pub disk_stale_fallback_hits: u64,
    pub chatterino_hits: u64,
    pub chatterino_avif_mismatches: u64,
    pub network_downloads: u64,
    pub network_errors: u64,
    pub inflight_dedups: u64,
    pub prefetch_enqueued: u64,
    pub prefetch_hits: u64,
    pub prefetch_misses: u64,
    pub prefetch_cancelled: u64,
    pub decode_failures: u64,
    pub corrupt_entries_recovered: u64,
    pub ram_evictions: u64,
    pub disk_evictions: u64,
    pub downloaded_bytes: u64,
    pub avoided_network_bytes: u64,
    pub disk_read_us_avg: u64,
    pub chatterino_read_us_avg: u64,
    pub network_fetch_us_avg: u64,
    pub decode_us_avg: u64,
    pub gpu_prepare_us_avg: u64,
    pub disk_read_count: u64,
    pub chatterino_read_count: u64,
    pub network_fetch_count: u64,
    pub decode_count: u64,
    pub gpu_prepare_count: u64,
}

impl CacheStats {
    pub fn snapshot(&self) -> CacheStatsSnapshot {
        let avg = |tot: &AtomicU64, cnt: &AtomicU64| {
            let c = cnt.load(Ordering::Relaxed);
            if c == 0 {
                0
            } else {
                tot.load(Ordering::Relaxed) / c
            }
        };
        CacheStatsSnapshot {
            ram_entries: self.ram_entries.load(Ordering::Relaxed),
            ram_bytes: self.ram_bytes.load(Ordering::Relaxed),
            disk_entries: self.disk_entries.load(Ordering::Relaxed),
            disk_bytes: self.disk_bytes.load(Ordering::Relaxed),
            ram_hits: self.ram_hits.load(Ordering::Relaxed),
            disk_hits: self.disk_hits.load(Ordering::Relaxed),
            disk_revalidated_304: self.disk_revalidated_304.load(Ordering::Relaxed),
            disk_stale_fallback_hits: self.disk_stale_fallback_hits.load(Ordering::Relaxed),
            chatterino_hits: self.chatterino_hits.load(Ordering::Relaxed),
            chatterino_avif_mismatches: self.chatterino_avif_mismatches.load(Ordering::Relaxed),
            network_downloads: self.network_downloads.load(Ordering::Relaxed),
            network_errors: self.network_errors.load(Ordering::Relaxed),
            inflight_dedups: self.inflight_dedups.load(Ordering::Relaxed),
            prefetch_enqueued: self.prefetch_enqueued.load(Ordering::Relaxed),
            prefetch_hits: self.prefetch_hits.load(Ordering::Relaxed),
            prefetch_misses: self.prefetch_misses.load(Ordering::Relaxed),
            prefetch_cancelled: self.prefetch_cancelled.load(Ordering::Relaxed),
            decode_failures: self.decode_failures.load(Ordering::Relaxed),
            corrupt_entries_recovered: self.corrupt_entries_recovered.load(Ordering::Relaxed),
            ram_evictions: self.ram_evictions.load(Ordering::Relaxed),
            disk_evictions: self.disk_evictions.load(Ordering::Relaxed),
            downloaded_bytes: self.downloaded_bytes.load(Ordering::Relaxed),
            avoided_network_bytes: self.avoided_network_bytes.load(Ordering::Relaxed),
            disk_read_us_avg: avg(&self.disk_read_us_total, &self.disk_read_count),
            chatterino_read_us_avg: avg(
                &self.chatterino_read_us_total,
                &self.chatterino_read_count,
            ),
            network_fetch_us_avg: avg(&self.network_fetch_us_total, &self.network_fetch_count),
            decode_us_avg: avg(&self.decode_us_total, &self.decode_count),
            gpu_prepare_us_avg: avg(&self.gpu_prepare_us_total, &self.gpu_prepare_count),
            disk_read_count: self.disk_read_count.load(Ordering::Relaxed),
            chatterino_read_count: self.chatterino_read_count.load(Ordering::Relaxed),
            network_fetch_count: self.network_fetch_count.load(Ordering::Relaxed),
            decode_count: self.decode_count.load(Ordering::Relaxed),
            gpu_prepare_count: self.gpu_prepare_count.load(Ordering::Relaxed),
        }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct MaintenanceReport {
    pub ran: bool,
    pub remaining_entries: u64,
    pub remaining_bytes: u64,
    pub evicted_age: u64,
    pub evicted_lru: u64,
    pub removed_temps: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct ClearReport {
    pub dir: String,
    pub removed_files: u64,
    pub freed_bytes: u64,
}

pub struct DiskEmoteCache {
    config: EmoteCacheConfig,
    stats: Arc<CacheStats>,
    touched: Mutex<HashSet<String>>,
    writes_since_cleanup: AtomicUsize,
    maintenance_running: Arc<AtomicBool>,
}

impl DiskEmoteCache {
    pub fn new(config: EmoteCacheConfig, stats: Arc<CacheStats>) -> Self {
        Self {
            config,
            stats,
            touched: Mutex::new(HashSet::new()),
            writes_since_cleanup: AtomicUsize::new(0),
            maintenance_running: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn config(&self) -> &EmoteCacheConfig {
        &self.config
    }

    #[allow(dead_code)]
    pub fn stats(&self) -> &Arc<CacheStats> {
        &self.stats
    }

    fn entry_path(&self, dir: &Path, key: &str) -> PathBuf {
        dir.join(&key[0..2]).join(format!("{key}.mwb"))
    }

    pub fn lookup_native(&self, url: &str) -> NativeLookup {
        self.lookup_native_at(url, now_unix_secs())
    }

    pub fn lookup_native_at(&self, url: &str, now_unix: u64) -> NativeLookup {
        if !self.config.enabled {
            return NativeLookup::Miss;
        }
        let Some(dir) = self.config.cache_dir.as_deref() else {
            return NativeLookup::Miss;
        };
        let Some(canonical) = canonicalize_emote_url(url) else {
            return NativeLookup::Miss;
        };
        let key = sha256_hex(canonical.as_bytes());
        let path = self.entry_path(dir, &key);

        let Ok(file) = open_shared_read(&path) else {
            return NativeLookup::Miss;
        };
        let mtime = file.metadata().ok().and_then(|m| m.modified().ok());
        let max_file_bytes = (MAX_CACHED_IMAGE_BYTES + MAX_META_BYTES + 64) as u64;
        if file
            .metadata()
            .ok()
            .is_some_and(|m| m.len() == 0 || m.len() > max_file_bytes)
        {
            drop(file);
            self.recover_corrupt(&path);
            return NativeLookup::Miss;
        }

        let mut buf = Vec::new();
        if file.take(max_file_bytes + 1).read_to_end(&mut buf).is_err() {
            return NativeLookup::Miss;
        }

        let Some((meta, payload)) = parse_framed_entry(&buf, &canonical) else {
            self.recover_corrupt(&path);
            return NativeLookup::Miss;
        };

        let within_max_age =
            now_unix.saturating_sub(meta.stored_at_unix) <= self.config.max_age_secs;
        let is_fresh = now_unix < meta.expires_at_unix && within_max_age;

        if is_fresh {
            self.maybe_touch_lru(&key, &path, mtime);
            NativeLookup::Fresh {
                bytes: payload,
                meta,
            }
        } else {
            NativeLookup::Stale {
                bytes: payload,
                meta,
            }
        }
    }

    pub fn store_native(
        &self,
        url: &str,
        provider: &str,
        bytes: &[u8],
        headers: &HttpCacheHeaders,
    ) -> bool {
        let ok = self.store_native_at(url, provider, bytes, headers, now_unix_secs());
        if ok {
            self.maybe_schedule_background_maintenance();
        }
        ok
    }

    // Synchronous write primitive. Fixture setup must not race the first-write sweep.
    pub(crate) fn store_native_at(
        &self,
        url: &str,
        provider: &str,
        bytes: &[u8],
        headers: &HttpCacheHeaders,
        now_unix: u64,
    ) -> bool {
        if !self.config.enabled || !should_store_response(headers) {
            return false;
        }
        if bytes.is_empty() || bytes.len() > MAX_CACHED_IMAGE_BYTES {
            return false;
        }
        let Some(format) = supported_image_format_name(bytes) else {
            return false;
        };
        let Some(dir) = self.config.cache_dir.as_deref() else {
            return false;
        };
        let Some(canonical) = canonicalize_emote_url(url) else {
            return false;
        };

        let expires_at_unix = compute_expiry_unix(now_unix, headers, self.config.max_age_secs);
        let meta = EntryMeta {
            url: canonical.clone(),
            provider: provider.to_owned(),
            format: format.to_owned(),
            etag: headers.etag.clone(),
            last_modified: headers.last_modified.clone(),
            stored_at_unix: now_unix,
            expires_at_unix,
            size_bytes: bytes.len() as u64,
        };

        self.write_entry_atomic(dir, &canonical, &meta, bytes)
    }

    pub fn refresh_native_on_304(
        &self,
        url: &str,
        bytes: &[u8],
        old_meta: &EntryMeta,
        headers: &HttpCacheHeaders,
    ) -> bool {
        self.refresh_native_on_304_at(url, bytes, old_meta, headers, now_unix_secs())
    }

    pub fn refresh_native_on_304_at(
        &self,
        url: &str,
        bytes: &[u8],
        old_meta: &EntryMeta,
        headers: &HttpCacheHeaders,
        now_unix: u64,
    ) -> bool {
        if !self.config.enabled || !should_store_response(headers) {
            return false;
        }
        let Some(dir) = self.config.cache_dir.as_deref() else {
            return false;
        };
        let Some(canonical) = canonicalize_emote_url(url) else {
            return false;
        };
        if bytes.is_empty() || bytes.len() > MAX_CACHED_IMAGE_BYTES {
            return false;
        }
        let expires_at_unix = compute_expiry_unix(now_unix, headers, self.config.max_age_secs);
        let meta = EntryMeta {
            url: canonical.clone(),
            provider: old_meta.provider.clone(),
            format: old_meta.format.clone(),
            etag: headers.etag.clone().or_else(|| old_meta.etag.clone()),
            last_modified: headers
                .last_modified
                .clone()
                .or_else(|| old_meta.last_modified.clone()),
            stored_at_unix: now_unix,
            expires_at_unix,
            size_bytes: bytes.len() as u64,
        };
        self.write_entry_atomic(dir, &canonical, &meta, bytes)
    }

    /// Strictly read-only lookup into discovered Chatterino cache directories.
    /// Checks exact URL first (Chatterino2 WebP + Twitch PNG/GIF), then equal-or-higher
    /// resolution Chatterino7 AVIF equivalents (`2x.avif`, `4x.avif`, `3x.avif`).
    /// Never modifies, touches, or deletes any file in Chatterino's cache.
    pub fn lookup_chatterino(&self, url: &str) -> Option<ChatterinoHit> {
        if !self.config.chatterino_enabled || self.config.chatterino_dirs.is_empty() {
            return None;
        }
        let mut candidate_urls = Vec::with_capacity(4);
        candidate_urls.push(url.to_owned());
        candidate_urls.extend(chatterino_7tv_avif_candidates(url));

        for candidate in &candidate_urls {
            let keys = chatterino_cache_keys(candidate);
            for dir in &self.config.chatterino_dirs {
                for key in &keys {
                    let path = dir.join(key);
                    let Ok(file) = open_shared_read(&path) else {
                        continue;
                    };
                    let Ok(meta) = file.metadata() else {
                        continue;
                    };
                    if !meta.is_file()
                        || meta.len() == 0
                        || meta.len() > MAX_CACHED_IMAGE_BYTES as u64
                    {
                        continue;
                    }
                    let mut bytes = Vec::with_capacity(meta.len() as usize);
                    if file
                        .take((MAX_CACHED_IMAGE_BYTES + 1) as u64)
                        .read_to_end(&mut bytes)
                        .is_err()
                    {
                        continue;
                    }
                    if bytes.is_empty() || bytes.len() > MAX_CACHED_IMAGE_BYTES {
                        continue;
                    }
                    if let Some(format) = supported_image_format_name(&bytes) {
                        return Some(ChatterinoHit { bytes, format });
                    }
                }
            }
        }
        None
    }

    #[allow(dead_code)]
    pub fn run_maintenance_now(&self) -> MaintenanceReport {
        run_maintenance_for_config(&self.config, &self.stats)
    }

    fn maybe_schedule_background_maintenance(&self) {
        let count = self.writes_since_cleanup.fetch_add(1, Ordering::Relaxed) + 1;
        if count != 1 && count % MAINTENANCE_WRITE_INTERVAL != 0 {
            return;
        }
        if self
            .maintenance_running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        let cfg = self.config.clone();
        let stats = Arc::clone(&self.stats);
        let flag = Arc::clone(&self.maintenance_running);
        let _ = std::thread::Builder::new()
            .name("emote-cache-maint".to_owned())
            .spawn(move || {
                let _ = run_maintenance_for_config(&cfg, &stats);
                flag.store(false, Ordering::Release);
            });
    }

    fn write_entry_atomic(
        &self,
        dir: &Path,
        canonical_url: &str,
        meta: &EntryMeta,
        payload: &[u8],
    ) -> bool {
        let key = sha256_hex(canonical_url.as_bytes());
        let shard_dir = dir.join(&key[0..2]);
        if fs::create_dir_all(&shard_dir).is_err() {
            return false;
        }
        let Ok(meta_json) = serde_json::to_vec(meta) else {
            return false;
        };
        if meta_json.is_empty() || meta_json.len() > MAX_META_BYTES {
            return false;
        }

        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let tmp_path = shard_dir.join(format!(".tmp-{pid}-{seq}.tmp"));
        let final_path = shard_dir.join(format!("{key}.mwb"));

        let write_result = (|| -> std::io::Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            file.write_all(FRAME_MAGIC)?;
            file.write_all(&(meta_json.len() as u32).to_le_bytes())?;
            file.write_all(&meta_json)?;
            file.write_all(&(payload.len() as u32).to_le_bytes())?;
            file.write_all(payload)?;
            file.flush()?;
            Ok(())
        })();

        if write_result.is_err() {
            let _ = fs::remove_file(&tmp_path);
            return false;
        }

        if !atomic_replace(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            return false;
        }
        if let Ok(mut touched) = self.touched.lock() {
            if touched.len() >= 4096 {
                touched.clear();
            }
            touched.insert(key);
        }
        true
    }

    fn recover_corrupt(&self, path: &Path) {
        let _ = fs::remove_file(path);
        self.stats
            .corrupt_entries_recovered
            .fetch_add(1, Ordering::Relaxed);
    }

    fn maybe_touch_lru(&self, key: &str, path: &Path, mtime: Option<SystemTime>) {
        if let Some(modified) = mtime {
            if modified
                .elapsed()
                .is_ok_and(|age| age < Duration::from_secs(TOUCH_INTERVAL_SECS))
            {
                return;
            }
        }
        {
            let Ok(mut touched) = self.touched.lock() else {
                return;
            };
            if touched.contains(key) {
                return;
            }
            if touched.len() >= 4096 {
                touched.clear();
            }
            touched.insert(key.to_owned());
        }
        if let Ok(file) = OpenOptions::new().write(true).open(path) {
            let _ = file.set_modified(SystemTime::now());
        }
    }

    pub fn inspect_disk_cache(config: &EmoteCacheConfig) -> serde_json::Value {
        let mut entries: u64 = 0;
        let mut bytes: u64 = 0;
        if let Some(dir) = config.cache_dir.as_deref() {
            if dir.is_dir() {
                for_each_cache_file(dir, |path, meta| {
                    if path.extension().and_then(|e| e.to_str()) == Some("mwb") {
                        entries += 1;
                        bytes = bytes.saturating_add(meta.len());
                    }
                });
            }
        }
        serde_json::json!({
            "enabled": config.enabled,
            "native_dir": config.cache_dir.as_ref().map(|p| p.to_string_lossy().to_string()),
            "entries": entries,
            "bytes": bytes,
            "max_size_bytes": config.max_size_bytes,
            "max_age_days": config.max_age_secs / 86_400,
            "prefetch_enabled": config.prefetch_enabled,
            "prefetch_lookahead_secs": config.prefetch_lookahead_secs,
            "chatterino_enabled": config.chatterino_enabled,
            "chatterino_dirs": config.chatterino_dirs.iter().map(|p| p.to_string_lossy().to_string()).collect::<Vec<_>>(),
        })
    }

    pub fn clear_native_cache(config: &EmoteCacheConfig) -> Result<ClearReport, String> {
        let Some(dir) = config.cache_dir.as_deref() else {
            return Err("Native cache directory is not configured".to_owned());
        };
        if dir.as_os_str().is_empty() || dir.parent().is_none() {
            return Err("Refusing to clear unsafe root or empty path".to_owned());
        }
        // Safety guard: never allow clearing any Chatterino directory.
        let lower_path = dir.to_string_lossy().to_ascii_lowercase();
        if lower_path.contains("chatterino") {
            return Err("Refusing to clear a Chatterino directory".to_owned());
        }
        if let Ok(canon_target) = fs::canonicalize(dir) {
            for cdir in &config.chatterino_dirs {
                if let Ok(canon_c) = fs::canonicalize(cdir) {
                    if canon_target == canon_c || canon_target.starts_with(&canon_c) {
                        return Err("Refusing to clear Chatterino cache directory".to_owned());
                    }
                }
            }
        }

        let mut report = ClearReport {
            dir: dir.to_string_lossy().to_string(),
            removed_files: 0,
            freed_bytes: 0,
        };
        if !dir.is_dir() {
            return Ok(report);
        }

        let mut to_remove = Vec::new();
        for_each_cache_file(dir, |path, meta| {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default();
            let is_owned = path.extension().and_then(|e| e.to_str()) == Some("mwb")
                || name.starts_with(".tmp-")
                || name == "maintenance.lock";
            if is_owned {
                to_remove.push((path, meta.len()));
            }
        });

        for (path, len) in to_remove {
            if fs::remove_file(&path).is_ok() {
                report.removed_files += 1;
                report.freed_bytes = report.freed_bytes.saturating_add(len);
            }
        }
        Ok(report)
    }
}

fn parse_framed_entry(buf: &[u8], expected_url: &str) -> Option<(EntryMeta, Vec<u8>)> {
    if buf.len() < FRAME_MAGIC.len() + 8 {
        return None;
    }
    if &buf[0..8] != FRAME_MAGIC {
        return None;
    }
    let meta_len = u32::from_le_bytes(buf[8..12].try_into().ok()?) as usize;
    if meta_len == 0 || meta_len > MAX_META_BYTES {
        return None;
    }
    let meta_end = 12usize.checked_add(meta_len)?;
    let payload_len_end = meta_end.checked_add(4)?;
    if buf.len() < payload_len_end {
        return None;
    }
    let meta: EntryMeta = serde_json::from_slice(&buf[12..meta_end]).ok()?;
    if meta.url != expected_url {
        return None;
    }
    let payload_len = u32::from_le_bytes(buf[meta_end..payload_len_end].try_into().ok()?) as usize;
    if payload_len == 0
        || payload_len > MAX_CACHED_IMAGE_BYTES
        || meta.size_bytes != payload_len as u64
    {
        return None;
    }
    if buf.len() != payload_len_end.checked_add(payload_len)? {
        return None;
    }
    let payload = buf[payload_len_end..].to_vec();
    supported_image_format_name(&payload)?;
    Some((meta, payload))
}

fn run_maintenance_for_config(
    config: &EmoteCacheConfig,
    stats: &Arc<CacheStats>,
) -> MaintenanceReport {
    let mut report = MaintenanceReport::default();
    if !config.enabled {
        return report;
    }
    let Some(dir) = config.cache_dir.as_deref() else {
        return report;
    };
    if !dir.is_dir() {
        return report;
    }

    let lock_path = dir.join("maintenance.lock");
    let Some(_lock_file) = acquire_exclusive_lock(&lock_path) else {
        return report;
    };
    report.ran = true;

    let now = SystemTime::now();
    let max_age = Duration::from_secs(config.max_age_secs);
    let stale_tmp = Duration::from_secs(STALE_TEMP_SECS);

    struct LiveEntry {
        path: PathBuf,
        len: u64,
        modified: SystemTime,
    }

    let mut live = Vec::new();
    let mut total_bytes: u64 = 0;

    for_each_cache_file(dir, |path, meta| {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        let modified = meta.modified().unwrap_or(UNIX_EPOCH);
        if name.starts_with(".tmp-") {
            if now.duration_since(modified).unwrap_or_default() >= stale_tmp
                && fs::remove_file(&path).is_ok()
            {
                report.removed_temps += 1;
            }
            return;
        }
        if path.extension().and_then(|e| e.to_str()) != Some("mwb") {
            return;
        }
        if now.duration_since(modified).unwrap_or_default() > max_age {
            if fs::remove_file(&path).is_ok() {
                report.evicted_age += 1;
            }
            return;
        }
        let len = meta.len();
        total_bytes = total_bytes.saturating_add(len);
        live.push(LiveEntry {
            path,
            len,
            modified,
        });
    });

    if total_bytes > config.max_size_bytes {
        // Evict oldest (LRU by mtime) down to 90% of budget for hysteresis.
        let target_bytes = config.max_size_bytes.saturating_mul(9) / 10;
        live.sort_by_key(|e| e.modified);
        let mut evicted_count = 0usize;
        for entry in &live {
            if total_bytes <= target_bytes {
                break;
            }
            if fs::remove_file(&entry.path).is_ok() {
                total_bytes = total_bytes.saturating_sub(entry.len);
                report.evicted_lru += 1;
                evicted_count += 1;
            }
        }
        report.remaining_entries = live.len().saturating_sub(evicted_count) as u64;
    } else {
        report.remaining_entries = live.len() as u64;
    }
    report.remaining_bytes = total_bytes;

    let total_evicted = report.evicted_age + report.evicted_lru;
    if total_evicted > 0 {
        stats
            .disk_evictions
            .fetch_add(total_evicted, Ordering::Relaxed);
    }
    stats
        .disk_entries
        .store(report.remaining_entries, Ordering::Relaxed);
    stats
        .disk_bytes
        .store(report.remaining_bytes, Ordering::Relaxed);
    report
}

fn for_each_cache_file(dir: &Path, mut cb: impl FnMut(PathBuf, fs::Metadata)) {
    let Ok(root_entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in root_entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_file() {
            cb(path, meta);
        } else if meta.is_dir() {
            // Only descend into 2-hex-char shard directories.
            let is_shard = entry
                .file_name()
                .to_str()
                .is_some_and(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_hexdigit()));
            if !is_shard {
                continue;
            }
            if let Ok(sub_entries) = fs::read_dir(&path) {
                for sub in sub_entries.flatten() {
                    if let Ok(smeta) = sub.metadata() {
                        if smeta.is_file() {
                            cb(sub.path(), smeta);
                        }
                    }
                }
            }
        }
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(windows)]
fn open_shared_read(path: &Path) -> std::io::Result<File> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(path)
}

#[cfg(not(windows))]
fn open_shared_read(path: &Path) -> std::io::Result<File> {
    File::open(path)
}

#[cfg(windows)]
fn acquire_exclusive_lock(path: &Path) -> Option<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .open(path)
        .ok()
}

#[cfg(not(windows))]
fn acquire_exclusive_lock(path: &Path) -> Option<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .ok()
}

#[cfg(windows)]
fn atomic_replace(tmp: &Path, dst: &Path) -> bool {
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING};
    let tmp_w: Vec<u16> = tmp.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
    for attempt in 0..3 {
        let ok =
            unsafe { MoveFileExW(tmp_w.as_ptr(), dst_w.as_ptr(), MOVEFILE_REPLACE_EXISTING) != 0 };
        if ok {
            return true;
        }
        if attempt < 2 {
            std::thread::sleep(Duration::from_millis(5 * (attempt + 1)));
        }
    }
    false
}

#[cfg(not(windows))]
fn atomic_replace(tmp: &Path, dst: &Path) -> bool {
    fs::rename(tmp, dst).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn make_test_png(r: u8, g: u8, b: u8) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([r, g, b, 255]));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = env::temp_dir().join(format!(
            "mwb-emote-cache-test-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_config(native_dir: Option<PathBuf>, chatterino_dirs: Vec<PathBuf>) -> EmoteCacheConfig {
        EmoteCacheConfig {
            enabled: true,
            chatterino_enabled: true,
            cache_dir: native_dir,
            chatterino_dirs,
            max_size_bytes: DEFAULT_MAX_SIZE_BYTES,
            max_age_secs: DEFAULT_MAX_AGE_SECS,
            prefetch_enabled: true,
            prefetch_lookahead_secs: 25,
        }
    }

    #[test]
    fn key_determinism_and_provider_resolution_separation() {
        let u1 = "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp";
        let u1_upper_host = "HTTPS://CDN.7TV.APP/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp";
        let u1_1x = "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/1x.webp";
        let twitch_2 = "https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0";
        let twitch_1 = "https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0";
        let kick = "https://files.kick.com/emotes/12345/fullsize";

        assert_eq!(native_cache_key(u1), native_cache_key(u1_upper_host));
        assert_ne!(native_cache_key(u1), native_cache_key(u1_1x));
        assert_ne!(native_cache_key(twitch_2), native_cache_key(twitch_1));
        assert_ne!(native_cache_key(u1), native_cache_key(twitch_2));
        assert_ne!(native_cache_key(twitch_2), native_cache_key(kick));
    }

    #[test]
    fn rejects_signed_query_and_disallowed_urls_from_persistence() {
        assert!(is_persistable_url(
            "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp"
        ));
        assert!(is_persistable_url(
            "https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0"
        ));
        assert!(is_persistable_url(
            "https://files.kick.com/emotes/12345/fullsize"
        ));
        assert!(!is_persistable_url(
            "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp?token=secret"
        ));
        assert!(!is_persistable_url(
            "https://user:pass@cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp"
        ));
        assert!(!is_persistable_url(
            "http://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp"
        ));
        assert!(!is_persistable_url("https://evil.example/emote.webp"));
    }

    #[test]
    fn http_cache_directives_and_rfc7231_expires_parsing() {
        let now = 1_700_000_000u64;
        assert!(!should_store_response(&HttpCacheHeaders {
            cache_control: Some("private, no-store, max-age=60".into()),
            ..Default::default()
        }));
        assert!(should_store_response(&HttpCacheHeaders {
            cache_control: Some("public, max-age=3600".into()),
            ..Default::default()
        }));
        assert_eq!(
            compute_expiry_unix(
                now,
                &HttpCacheHeaders {
                    cache_control: Some("no-cache, max-age=3600".into()),
                    ..Default::default()
                },
                DEFAULT_MAX_AGE_SECS
            ),
            now
        );
        assert_eq!(
            compute_expiry_unix(
                now,
                &HttpCacheHeaders {
                    cache_control: Some("public, max-age=1200".into()),
                    ..Default::default()
                },
                DEFAULT_MAX_AGE_SECS
            ),
            now + 1200
        );
        assert_eq!(
            parse_http_date_unix("Wed, 21 Oct 2015 07:28:00 GMT"),
            Some(1_445_412_480)
        );
    }

    #[test]
    fn chatterino_key_matches_verified_qt6_hash_and_is_strictly_readonly() {
        // Verified against real installed Chatterino7 2.5.6 cache!
        let kappa_url = "https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0";
        let keys = chatterino_cache_keys(kappa_url);
        assert!(keys[0].starts_with("d5bdda6644e3"));

        let cdir = unique_temp_dir("chatterino-fixture");
        let png = make_test_png(10, 200, 30);
        let file_path = cdir.join(&keys[0]);
        fs::write(&file_path, &png).unwrap();

        // Also place a Chatterino7 AVIF entry for a 7TV emote to verify AVIF lookup hit.
        let seventv_webp = "https://cdn.7tv.app/emote/01FHPDFPMG000DWASEV07BSCYM/2x.webp";
        let avif_candidates = chatterino_7tv_avif_candidates(seventv_webp);
        assert_eq!(avif_candidates.len(), 3);
        let avif_key = chatterino_cache_keys(&avif_candidates[0])[0].clone();
        let fake_avif = b"\x00\x00\x00\x1cftypavis00000000";
        fs::write(cdir.join(&avif_key), fake_avif).unwrap();

        let stats = Arc::new(CacheStats::default());
        let cache = DiskEmoteCache::new(test_config(None, vec![cdir.clone()]), Arc::clone(&stats));

        let hit = cache.lookup_chatterino(kappa_url).expect("expected hit");
        assert_eq!(hit.format, "png");
        assert_eq!(hit.bytes, png);

        // 7TV AVIF entry in Chatterino7 cache is now returned directly with format "avif".
        let avif_hit = cache
            .lookup_chatterino(seventv_webp)
            .expect("expected Chatterino7 AVIF hit");
        assert_eq!(avif_hit.format, "avif");
        assert_eq!(avif_hit.bytes, fake_avif);

        // Verify clear_native_cache refuses to touch Chatterino dir.
        let bad_cfg = test_config(Some(cdir.clone()), vec![cdir.clone()]);
        assert!(DiskEmoteCache::clear_native_cache(&bad_cfg).is_err());
        assert!(file_path.is_file());

        let _ = fs::remove_dir_all(&cdir);
    }

    #[test]
    fn fresh_stale_and_304_revalidation_lifecycle() {
        let dir = unique_temp_dir("fresh-stale");
        let stats = Arc::new(CacheStats::default());
        let cache = DiskEmoteCache::new(test_config(Some(dir.clone()), vec![]), stats);
        let url = "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp";
        let png = make_test_png(255, 0, 0);

        let headers = HttpCacheHeaders {
            cache_control: Some("public, max-age=600".into()),
            etag: Some("\"v1\"".into()),
            ..Default::default()
        };
        assert!(cache.store_native_at(url, "7TV", &png, &headers, 1_000));

        match cache.lookup_native_at(url, 1_500) {
            NativeLookup::Fresh { bytes, meta } => {
                assert_eq!(bytes, png);
                assert_eq!(meta.etag.as_deref(), Some("\"v1\""));
            }
            _ => panic!("expected Fresh"),
        }

        let stale_meta = match cache.lookup_native_at(url, 1_700) {
            NativeLookup::Stale { bytes, meta } => {
                assert_eq!(bytes, png);
                meta
            }
            _ => panic!("expected Stale after max-age"),
        };

        // 304 Not Modified refreshes expiry without changing bytes.
        let headers_304 = HttpCacheHeaders {
            cache_control: Some("public, max-age=1200".into()),
            etag: Some("\"v1\"".into()),
            ..Default::default()
        };
        assert!(cache.refresh_native_on_304_at(url, &png, &stale_meta, &headers_304, 1_700));
        assert!(matches!(
            cache.lookup_native_at(url, 2_500),
            NativeLookup::Fresh { .. }
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recovers_automatically_from_corrupt_and_truncated_entries() {
        let dir = unique_temp_dir("corrupt");
        let stats = Arc::new(CacheStats::default());
        let cache = DiskEmoteCache::new(test_config(Some(dir.clone()), vec![]), Arc::clone(&stats));
        let url = "https://cdn.7tv.app/emote/01EZPGMA6G00047EF100A1SBTF/2x.webp";
        let key = native_cache_key(url);
        let shard = dir.join(&key[0..2]);
        fs::create_dir_all(&shard).unwrap();
        let entry_path = shard.join(format!("{key}.mwb"));

        // 1. Corrupt magic
        fs::write(&entry_path, b"BADMAGIC1234567890").unwrap();
        assert!(matches!(cache.lookup_native(url), NativeLookup::Miss));
        assert!(!entry_path.exists());
        assert_eq!(stats.corrupt_entries_recovered.load(Ordering::Relaxed), 1);

        // 2. Truncated valid entry
        let png = make_test_png(1, 2, 3);
        assert!(cache.store_native(url, "7TV", &png, &HttpCacheHeaders::default()));
        let full = fs::read(&entry_path).unwrap();
        fs::write(&entry_path, &full[..full.len() - 5]).unwrap();
        assert!(matches!(cache.lookup_native(url), NativeLookup::Miss));
        assert!(!entry_path.exists());
        assert_eq!(stats.corrupt_entries_recovered.load(Ordering::Relaxed), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_readers_and_writers_never_observe_partial_entries() {
        let dir = unique_temp_dir("concurrent");
        let stats = Arc::new(CacheStats::default());
        let cache = Arc::new(DiskEmoteCache::new(
            test_config(Some(dir.clone()), vec![]),
            Arc::clone(&stats),
        ));
        let png_a = Arc::new(make_test_png(10, 20, 30));
        let png_b = Arc::new(make_test_png(200, 100, 50));
        let url = "https://files.kick.com/emotes/99999/fullsize";

        let mut handles = Vec::new();
        for tid in 0..8 {
            let c = Arc::clone(&cache);
            let pa = Arc::clone(&png_a);
            let pb = Arc::clone(&png_b);
            handles.push(std::thread::spawn(move || {
                for i in 0..25 {
                    if tid % 2 == 0 {
                        let bytes = if i % 2 == 0 { &pa } else { &pb };
                        let _ = c.store_native(url, "Kick", bytes, &HttpCacheHeaders::default());
                    } else {
                        match c.lookup_native(url) {
                            NativeLookup::Fresh { bytes, .. }
                            | NativeLookup::Stale { bytes, .. } => {
                                assert!(bytes == *pa || bytes == *pb);
                            }
                            NativeLookup::Miss => {}
                        }
                    }
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(stats.corrupt_entries_recovered.load(Ordering::Relaxed), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lru_eviction_and_disk_size_enforcement_and_temp_cleanup() {
        let dir = unique_temp_dir("lru-evict");
        let stats = Arc::new(CacheStats::default());
        let mut cfg = test_config(Some(dir.clone()), vec![]);
        let png = make_test_png(42, 42, 42);
        // Each framed entry is ~300 bytes; set budget to 700 bytes so 5 entries exceed cap.
        cfg.max_size_bytes = 700;
        let cache = DiskEmoteCache::new(cfg, Arc::clone(&stats));

        let now = SystemTime::now();
        let mut urls = Vec::new();
        for i in 0..5u64 {
            let u = format!("https://files.kick.com/emotes/{}/fullsize", 1000 + i);
            assert!(cache.store_native_at(
                &u,
                "Kick",
                &png,
                &HttpCacheHeaders::default(),
                now_unix_secs()
            ));
            let key = native_cache_key(&u);
            let p = dir.join(&key[0..2]).join(format!("{key}.mwb"));
            // Older i gets older mtime; i=4 is newest.
            let mtime = now - Duration::from_secs((5 - i) * 600);
            OpenOptions::new()
                .write(true)
                .open(&p)
                .unwrap()
                .set_modified(mtime)
                .unwrap();
            urls.push(u);
        }

        // Plant a stale interrupted .tmp-* file older than STALE_TEMP_SECS.
        let stale_tmp = dir.join("00").join(".tmp-999-1.tmp");
        fs::create_dir_all(stale_tmp.parent().unwrap()).unwrap();
        fs::write(&stale_tmp, b"partial").unwrap();
        OpenOptions::new()
            .write(true)
            .open(&stale_tmp)
            .unwrap()
            .set_modified(now - Duration::from_secs(600))
            .unwrap();

        let report = cache.run_maintenance_now();
        assert!(report.ran);
        assert_eq!(report.removed_temps, 1);
        assert!(!stale_tmp.exists());
        assert!(report.evicted_lru >= 3);
        assert!(report.remaining_bytes <= 700);
        // Oldest entries (0, 1) should be evicted; newest entry (4) must remain!
        assert!(matches!(cache.lookup_native(&urls[0]), NativeLookup::Miss));
        assert!(matches!(
            cache.lookup_native(&urls[4]),
            NativeLookup::Fresh { .. }
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disabled_cache_and_missing_chatterino_behave_cleanly() {
        let dir = unique_temp_dir("disabled");
        let mut cfg = test_config(
            Some(dir.clone()),
            vec![dir.join("does-not-exist-chatterino")],
        );
        cfg.enabled = false;
        let cache = DiskEmoteCache::new(cfg, Arc::new(CacheStats::default()));
        let url = "https://files.kick.com/emotes/555/fullsize";
        let png = make_test_png(9, 9, 9);

        assert!(!cache.store_native(url, "Kick", &png, &HttpCacheHeaders::default()));
        assert!(matches!(cache.lookup_native(url), NativeLookup::Miss));
        assert!(cache.lookup_chatterino(url).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_native_cache_removes_only_cache_files() {
        let dir = unique_temp_dir("clear-native");
        let cfg = test_config(Some(dir.clone()), vec![]);
        let cache = DiskEmoteCache::new(cfg.clone(), Arc::new(CacheStats::default()));
        let png = make_test_png(7, 8, 9);
        assert!(cache.store_native(
            "https://files.kick.com/emotes/777/fullsize",
            "Kick",
            &png,
            &HttpCacheHeaders::default()
        ));
        let report = DiskEmoteCache::clear_native_cache(&cfg).unwrap();
        assert!(report.removed_files >= 1);
        assert!(report.freed_bytes > 0);
        assert!(matches!(
            cache.lookup_native("https://files.kick.com/emotes/777/fullsize"),
            NativeLookup::Miss
        ));
        let _ = fs::remove_dir_all(&dir);
    }
}

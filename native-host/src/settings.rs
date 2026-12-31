use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const DEFAULT_ZOOM: u16 = 100;
pub const MIN_ZOOM: u16 = 70;
pub const MAX_ZOOM: u16 = 200;
pub const ZOOM_STEP: u16 = 10;

pub const DEFAULT_SIDEBAR_WIDTH: f32 = 390.0;
pub const DEFAULT_WINDOW_WIDTH: f32 = 1360.0;
pub const DEFAULT_WINDOW_HEIGHT: f32 = 800.0;

pub fn clamp_zoom(zoom: u16) -> u16 {
    if zoom == 0 {
        DEFAULT_ZOOM
    } else {
        zoom.clamp(MIN_ZOOM, MAX_ZOOM)
    }
}

pub fn step_zoom(current: u16, steps: i32) -> u16 {
    let base = clamp_zoom(current) as i32;
    (base + steps.saturating_mul(ZOOM_STEP as i32)).clamp(MIN_ZOOM as i32, MAX_ZOOM as i32) as u16
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct SavedBounds {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct EmoteCacheSettings {
    pub enabled: bool,
    pub chatterino_enabled: bool,
    pub max_size_mib: u64,
    pub max_age_days: u64,
    pub prefetch_enabled: bool,
    pub prefetch_lookahead_secs: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chatterino_cache_dir: Option<String>,
}

impl Default for EmoteCacheSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            chatterino_enabled: true,
            max_size_mib: 512,
            max_age_days: 30,
            prefetch_enabled: true,
            prefetch_lookahead_secs: 25,
            cache_dir: None,
            chatterino_cache_dir: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub width: f32,
    pub portrait_ratio: f32,
    pub sidebar: bool,
    pub times: bool,
    pub comments_zoom: u16,
    pub replay_zoom: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_bounds: Option<SavedBounds>,
    #[serde(default)]
    pub emote_cache: EmoteCacheSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            width: DEFAULT_SIDEBAR_WIDTH,
            portrait_ratio: 0.0,
            sidebar: true,
            times: false,
            comments_zoom: DEFAULT_ZOOM,
            replay_zoom: DEFAULT_ZOOM,
            window_bounds: None,
            emote_cache: EmoteCacheSettings::default(),
        }
    }
}

impl Settings {
    pub fn settings_path() -> Option<PathBuf> {
        if let Some(trace_path) = std::env::var_os("MPV_SCROLL_TRACE") {
            return Some(PathBuf::from(trace_path).with_extension("ron"));
        }
        let base = std::env::var_os("APPDATA")?;
        Some(
            PathBuf::from(base)
                .join("mpv-web-bridge")
                .join("host-settings.json"),
        )
    }

    pub fn load() -> Self {
        let Some(path) = Self::settings_path() else {
            return Self::default();
        };
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return Self::default();
        };
        Self::parse_json(&raw)
    }

    /// Supports both native JSON and legacy `scroll-benchmark.py` `.ron` JSON
    /// where values may be stringified (`{"width":"388","sidebar":"true","times":"false"}`).
    pub fn parse_json(raw: &str) -> Self {
        let mut s = Self::default();
        let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
            return s;
        };
        if let Some(w) = parse_f32(&val, "width") {
            if w.is_finite() && w >= 150.0 {
                s.width = w.clamp(232.0, 800.0);
            }
        }
        if let Some(r) = parse_f32(&val, "portrait_ratio") {
            if r.is_finite() && r > 0.0 {
                s.portrait_ratio = r.clamp(0.1, 0.8);
            }
        }
        if let Some(v) = parse_bool(&val, "sidebar") {
            s.sidebar = v;
        }
        if let Some(v) = parse_bool(&val, "times") {
            s.times = v;
        }
        if let Some(z) = parse_u16(&val, "comments_zoom") {
            s.comments_zoom = clamp_zoom(z);
        }
        if let Some(z) = parse_u16(&val, "replay_zoom") {
            s.replay_zoom = clamp_zoom(z);
        }
        if let Some(bounds) = val.get("window_bounds") {
            if let Ok(b) = serde_json::from_value::<SavedBounds>(bounds.clone()) {
                if b.width.is_finite()
                    && b.height.is_finite()
                    && b.x.is_finite()
                    && b.y.is_finite()
                    && b.width >= 540.0
                    && b.height >= 320.0
                {
                    s.window_bounds = Some(b);
                }
            }
        }
        if let Some(ec) = val.get("emote_cache") {
            if let Ok(mut parsed) = serde_json::from_value::<EmoteCacheSettings>(ec.clone()) {
                parsed.max_size_mib = parsed.max_size_mib.clamp(16, 8192);
                parsed.max_age_days = parsed.max_age_days.clamp(1, 365);
                parsed.prefetch_lookahead_secs = parsed.prefetch_lookahead_secs.clamp(5, 60);
                s.emote_cache = parsed;
            }
        }
        s
    }

    pub fn save(&self) {
        if crate::background_benchmark() || std::env::var_os("MPV_SCROLL_TRACE").is_some() {
            return;
        }
        let Some(path) = Self::settings_path() else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(&path, json);
        }
    }
}

fn parse_f32(val: &serde_json::Value, key: &str) -> Option<f32> {
    let v = val.get(key)?;
    v.as_f64()
        .map(|n| n as f32)
        .or_else(|| v.as_str().and_then(|s| s.parse::<f32>().ok()))
}

fn parse_u16(val: &serde_json::Value, key: &str) -> Option<u16> {
    let v = val.get(key)?;
    v.as_u64()
        .map(|n| n as u16)
        .or_else(|| v.as_str().and_then(|s| s.parse::<u16>().ok()))
}

fn parse_bool(val: &serde_json::Value, key: &str) -> Option<bool> {
    let v = val.get(key)?;
    v.as_bool().or_else(|| match v.as_str()? {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_legacy_ron_json_strings() {
        let s = Settings::parse_json(r#"{"width":"388","sidebar":"true","times":"false"}"#);
        assert_eq!(s.width, 388.0);
        assert!(s.sidebar);
        assert!(!s.times);
        assert_eq!(s.comments_zoom, 100);
        assert_eq!(s.replay_zoom, 100);
    }

    #[test]
    fn parses_full_settings_and_clamps_zoom() {
        let s = Settings::parse_json(
            r#"{
                "width": 420.0,
                "portrait_ratio": 0.45,
                "sidebar": false,
                "times": true,
                "comments_zoom": 130,
                "replay_zoom": 400,
                "window_bounds": {"x": 100, "y": 50, "width": 1280, "height": 720, "maximized": false}
            }"#,
        );
        assert_eq!(s.width, 420.0);
        assert_eq!(s.portrait_ratio, 0.45);
        assert!(!s.sidebar);
        assert!(s.times);
        assert_eq!(s.comments_zoom, 130);
        assert_eq!(s.replay_zoom, 200);
        assert!(s.window_bounds.is_some());
    }

    #[test]
    fn zoom_stepping_respects_bounds() {
        assert_eq!(step_zoom(100, 1), 110);
        assert_eq!(step_zoom(100, -1), 90);
        assert_eq!(step_zoom(70, -1), 70);
        assert_eq!(step_zoom(200, 1), 200);
        assert_eq!(step_zoom(0, 1), 110);
    }
}

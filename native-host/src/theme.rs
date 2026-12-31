use gpui::{px, Pixels};

pub const FONT_FAMILY: &str = "Segoe UI";

// Chatterino-inspired dark palette for Twitch/Kick VOD replay.
pub const REPLAY_BG: u32 = 0x191919;
pub const REPLAY_HEADER_BG: u32 = 0x222222;
pub const REPLAY_BORDER: u32 = 0x323232;
pub const REPLAY_TEXT: u32 = 0xf2f2f2;
pub const REPLAY_MUTED: u32 = 0x8c8c8c;
pub const REPLAY_ALT_BG: u32 = 0x202020;
pub const REPLAY_TWITCH_ACCENT: u32 = 0xc3abff;
pub const REPLAY_KICK_ACCENT: u32 = 0x86ea8a;
pub const REPLAY_SCROLLBAR_THUMB: u32 = 0x575757;
pub const REPLAY_SELECTION: u32 = 0x40ffffff;

// YouTube comments dark palette (distinct from replay).
pub const YT_BG: u32 = 0x141414;
pub const YT_SURFACE: u32 = 0x1d1d1d;
pub const YT_BORDER: u32 = 0x2e2e2e;
pub const YT_DIVIDER: u32 = 0x242424;
pub const YT_TEXT: u32 = 0xf1f1f1;
pub const YT_MUTED: u32 = 0xaaaaaa;
pub const YT_ACCENT: u32 = 0x3ea6ff;
pub const YT_CHIP: u32 = 0x272727;
pub const YT_CHIP_ACTIVE: u32 = 0xf1f1f1;
pub const YT_CHIP_ACTIVE_TEXT: u32 = 0x0f0f0f;
pub const YT_CREATOR_BG: u32 = 0x3f3f3f;
pub const YT_HEART: u32 = 0xff6b81;
pub const YT_TOAST_BG: u32 = 0x1e1e24;
pub const YT_TOAST_BORDER: u32 = 0x444444;
pub const YT_TS_BG: u32 = 0x3ea6ff28;

// Shared divider highlight.
pub const DIVIDER_HIGHLIGHT: u32 = 0x7aa4db;

#[derive(Debug, Clone, Copy)]
pub struct ZoomMetrics {
    pub scale: f32,
}

impl ZoomMetrics {
    pub fn from_percent(percent: u16) -> Self {
        Self {
            scale: f32::from(crate::settings::clamp_zoom(percent)) / 100.0,
        }
    }

    pub fn s(self, base: f32) -> f32 {
        (base * self.scale).round().max(1.0)
    }

    pub fn px(self, base: f32) -> Pixels {
        px(base * self.scale)
    }

    // Chat replay typography
    pub fn chat_body(self) -> Pixels {
        self.px(14.5)
    }
    pub fn chat_line_height(self) -> Pixels {
        self.px(20.5)
    }
    pub fn chat_timestamp(self) -> Pixels {
        self.px(12.0)
    }
    pub fn emote_height(self) -> f32 {
        28.0 * self.scale
    }
    pub fn chat_row_pad_y(self) -> Pixels {
        self.px(3.5)
    }
    pub fn chat_row_pad_x(self) -> Pixels {
        self.px(10.0)
    }

    // YouTube comments typography
    pub fn yt_body(self) -> Pixels {
        self.px(16.0)
    }
    pub fn yt_line_height(self) -> Pixels {
        self.px(22.5)
    }
    pub fn yt_author(self) -> Pixels {
        self.px(14.0)
    }
    pub fn yt_meta(self) -> Pixels {
        self.px(12.5)
    }
    pub fn yt_badge(self) -> Pixels {
        self.px(11.5)
    }
    pub fn yt_avatar(self) -> f32 {
        32.0 * self.scale
    }
    pub fn yt_reply_avatar(self) -> f32 {
        24.0 * self.scale
    }
}

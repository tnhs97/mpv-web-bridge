use crate::emote_cache::EmoteCacheConfig;
use crate::emotes::{
    emote_display_width, hint_display_width, EmoteLookup, Emotes, FetchMode, FetchPriority,
    Message, Segment,
};
use crate::header::{action_button, Icon};
use crate::measure::{scrollbar_track, HeightTable, MeasureHeight};
use crate::selectable_text::{SelectableText, SelectionManager};
use crate::theme::{
    self, ZoomMetrics, REPLAY_ALT_BG, REPLAY_BG, REPLAY_BORDER, REPLAY_HEADER_BG,
    REPLAY_KICK_ACCENT, REPLAY_MUTED, REPLAY_SCROLLBAR_THUMB, REPLAY_SELECTION, REPLAY_TEXT,
    REPLAY_TWITCH_ACCENT,
};
use gpui::{
    canvas, div, point, px, rgb, rgba, size, AppContext, Bounds, Context, CursorStyle, Div,
    ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement, RenderImage,
    ScrollHandle, StatefulInteractiveElement, Styled, Window,
};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

const MAX_ROWS: usize = 300;
const OVERSCAN_PX: f32 = 240.0;
const IMMINENT_DECODE_WINDOW_SECS: f64 = 8.0;
const NEAR_VIEWPORT_PREFETCH_ROWS: usize = 12;
const FREQUENT_MIN_OCCURRENCES: u32 = 3;
const MAX_FREQUENT_PREFETCH: usize = 16;

pub struct Replay {
    pub times: bool,
    pub scroll: ScrollHandle,
    pub offset: f32,
    pub reading: bool,
    state: Value,
    rows: VecDeque<Row>,
    pub emotes: Emotes,
    heights: HeightTable,
    last_layout_key: Option<(i32, u16, bool, i32)>,
    next_owner_id: u64,
    epoch: u64,
    selection: SelectionManager,
    last_viewport_h: f32,
    last_catalog_revision: Option<String>,
    last_prefetch: Value,
    emote_freq: HashMap<String, (&'static str, u32)>,
}

struct Row {
    owner_id: u64,
    source: Value,
    message: Message,
    author: String,
    color_index: usize,
    timestamp: String,
}

impl Row {
    fn new(owner_id: u64, source: Value, emotes: &Emotes, site: &str) -> Self {
        let user = source["user"].as_str().unwrap_or_default();
        Self {
            owner_id,
            message: emotes.prepare(&source, site),
            author: format!("{user}:"),
            color_index: user.bytes().map(usize::from).sum(),
            timestamp: stamp(source["at"].as_f64().unwrap_or_default() as u64),
            source,
        }
    }
}

pub fn stamp(s: u64) -> String {
    format!("{:02}:{:02}:{:02}", s / 3600, s / 60 % 60, s % 60)
}

impl Replay {
    #[allow(dead_code)]
    pub fn new(times: bool, selection: SelectionManager) -> Self {
        Self::with_cache_config(
            times,
            selection,
            EmoteCacheConfig::from_settings_and_env(&Default::default()),
        )
    }

    pub fn with_cache_config(
        times: bool,
        selection: SelectionManager,
        cache_config: EmoteCacheConfig,
    ) -> Self {
        Self {
            times,
            scroll: ScrollHandle::new(),
            offset: 0.0,
            reading: false,
            state: Value::Null,
            rows: VecDeque::new(),
            emotes: Emotes::with_config(cache_config),
            heights: HeightTable::default(),
            last_layout_key: None,
            next_owner_id: 100_000,
            epoch: 0,
            selection,
            last_viewport_h: 600.0,
            last_catalog_revision: None,
            last_prefetch: Value::Null,
            emote_freq: HashMap::new(),
        }
    }

    pub fn set_emote_wake(&mut self, wake: Arc<dyn Fn() + Send + Sync>) {
        self.emotes.set_wake(wake);
    }

    pub fn drain_dropped_images(&mut self) -> Vec<Arc<RenderImage>> {
        self.emotes.drain_dropped_images()
    }

    pub fn metrics(&self) -> (usize, f32) {
        (self.rows.len(), self.offset)
    }

    pub fn catalog(&mut self, id: String, data: Value) {
        if self.state["id"] == id {
            let rev = data
                .get("revision")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            if rev.is_some() && rev == self.last_catalog_revision {
                return;
            }
            self.last_catalog_revision = rev;
            self.emotes.set_catalog(&data);
            let site = self.state["site"].as_str().unwrap_or_default().to_owned();
            for row in &mut self.rows {
                row.message = self.emotes.prepare(&row.source, &site);
            }
            self.last_layout_key = None;
            let t = self.state["time"].as_f64().unwrap_or_default();
            self.schedule_upcoming_prefetch(&site, t);
        }
    }

    pub fn update(&mut self, v: Value) {
        let t = v["time"].as_f64().unwrap_or_default();
        let delta = t - self.state["time"].as_f64().unwrap_or_default();
        let changed = v["id"] != self.state["id"];
        let seeked = !changed && !(-1.0..=8.0).contains(&delta);
        if changed {
            self.emotes.on_recording_switch();
            self.last_catalog_revision = None;
            self.last_prefetch = Value::Null;
            self.emote_freq.clear();
        } else if seeked {
            self.emotes.cancel_prefetch();
        }
        if changed || seeked {
            self.reading = false;
            self.offset = 0.0;
            self.rows.clear();
            self.heights.clear();
            self.selection.clear();
            self.epoch += 1;
        }
        let site = v["site"].as_str().unwrap_or_default().to_owned();
        if let Some(rows) = v["rows"].as_array() {
            let start = self
                .rows
                .back()
                .and_then(|last| rows.iter().position(|r| r["id"] == last.source["id"]))
                .map_or(0, |i| i + 1);
            for r in &rows[start..] {
                let owner_id = self.next_owner_id;
                self.next_owner_id += 1;
                let row = Row::new(owner_id, r.clone(), &self.emotes, &site);
                self.tally_row_emotes(&row.message);
                self.rows.push_back(row);
            }
            if !self.rows.is_empty() {
                self.emotes.record_first_message();
            }
            if self.rows.len() > MAX_ROWS {
                let excess = self.rows.len() - MAX_ROWS;
                for _ in 0..excess {
                    self.rows.pop_front();
                }
                let removed_h = self.heights.remove_front(excess);
                if self.reading {
                    self.offset = (self.offset - removed_h).max(0.0);
                }
            }
        }
        self.last_prefetch = v.get("prefetch").cloned().unwrap_or(Value::Null);
        self.state = v;
        if !site.is_empty() {
            self.schedule_upcoming_prefetch(&site, t);
        }
    }

    fn tally_row_emotes(&mut self, msg: &Message) {
        if self.emote_freq.len() >= 512 {
            return;
        }
        for seg in &msg.0 {
            if let Segment::Emote(stack) = seg {
                let entry = self
                    .emote_freq
                    .entry(stack.base.url.clone())
                    .or_insert((stack.base.provider, 0));
                entry.1 = entry.1.saturating_add(1);
                for ov in &stack.overlays {
                    let oentry = self
                        .emote_freq
                        .entry(ov.url.clone())
                        .or_insert((ov.provider, 0));
                    oentry.1 = oentry.1.saturating_add(1);
                }
            }
        }
    }

    fn schedule_upcoming_prefetch(&mut self, site: &str, now_time: f64) {
        if !self.emotes.prefetch_enabled() {
            return;
        }
        let lookahead = self.emotes.prefetch_lookahead_secs() as f64;
        let mut imminent: Vec<(f64, String, &'static str, FetchMode)> = Vec::new();

        if let Some(native_arr) = self.last_prefetch.get("native").and_then(|v| v.as_array()) {
            for item in native_arr {
                let at = item.get("at").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let dt = at - now_time;
                if dt <= 0.0 || dt > lookahead {
                    continue;
                }
                let Some((provider, url)) = Emotes::resolve_native_url(site, item.get("id")) else {
                    continue;
                };
                let count = item.get("count").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                if self.emote_freq.len() < 512 || self.emote_freq.contains_key(&url) {
                    let e = self.emote_freq.entry(url.clone()).or_insert((provider, 0));
                    e.1 = e.1.saturating_add(count);
                }
                let mode = if dt <= IMMINENT_DECODE_WINDOW_SECS {
                    FetchMode::Decode
                } else {
                    FetchMode::WarmDiskOnly
                };
                imminent.push((dt, url, provider, mode));
            }
        }

        if let Some(tokens_arr) = self.last_prefetch.get("tokens").and_then(|v| v.as_array()) {
            for item in tokens_arr {
                let at = item.get("at").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let dt = at - now_time;
                if dt <= 0.0 || dt > lookahead {
                    continue;
                }
                let Some(tok) = item.get("text").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(url) = self.emotes.catalog_url(tok).map(str::to_owned) else {
                    continue;
                };
                let count = item.get("count").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                if self.emote_freq.len() < 512 || self.emote_freq.contains_key(&url) {
                    let e = self.emote_freq.entry(url.clone()).or_insert(("7TV", 0));
                    e.1 = e.1.saturating_add(count);
                }
                let mode = if dt <= IMMINENT_DECODE_WINDOW_SECS {
                    FetchMode::Decode
                } else {
                    FetchMode::WarmDiskOnly
                };
                imminent.push((dt, url, "7TV", mode));
            }
        }

        imminent.sort_by(|a, b| a.0.total_cmp(&b.0));
        for (_, url, provider, mode) in imminent {
            self.emotes
                .prefetch(&url, provider, FetchPriority::Imminent, mode);
        }

        // Tier 4: frequently recurring emotes in the active recording (disk-warm only).
        let mut frequent: Vec<(u32, String, &'static str)> = self
            .emote_freq
            .iter()
            .filter(|(_, (_, c))| *c >= FREQUENT_MIN_OCCURRENCES)
            .map(|(u, (p, c))| (*c, u.clone(), *p))
            .collect();
        frequent.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, url, provider) in frequent.into_iter().take(MAX_FREQUENT_PREFETCH) {
            self.emotes.prefetch(
                &url,
                provider,
                FetchPriority::Frequent,
                FetchMode::WarmDiskOnly,
            );
        }
    }

    fn prefetch_near_viewport(&mut self, start: usize, end: usize) {
        if !self.emotes.prefetch_enabled() || self.rows.is_empty() {
            return;
        }
        let pre_start = start.saturating_sub(NEAR_VIEWPORT_PREFETCH_ROWS);
        let post_end = (end + NEAR_VIEWPORT_PREFETCH_ROWS).min(self.rows.len());
        let mut specs: Vec<(String, &'static str)> = Vec::new();
        for idx in (pre_start..start).chain(end..post_end) {
            let Some(row) = self.rows.get(idx) else {
                continue;
            };
            for seg in &row.message.0 {
                if let Segment::Emote(stack) = seg {
                    specs.push((stack.base.url.clone(), stack.base.provider));
                    for ov in &stack.overlays {
                        specs.push((ov.url.clone(), ov.provider));
                    }
                }
            }
        }
        for (url, provider) in specs {
            self.emotes.prefetch(
                &url,
                provider,
                FetchPriority::NearViewport,
                FetchMode::Decode,
            );
        }
    }

    /// Anchor current reading position before zoom change and restore after invalidation.
    pub fn on_zoom_changed(&mut self, zoom_percent: u16) {
        let z = ZoomMetrics::from_percent(zoom_percent);
        let est = z.s(30.0);
        if self.reading {
            if let Some((idx, frac)) = self.heights.anchor_at(self.offset) {
                self.heights.invalidate_all(est);
                self.offset = self.heights.offset_for_anchor(idx, frac);
            } else {
                self.heights.invalidate_all(est);
            }
        } else {
            self.heights.invalidate_all(est);
        }
        self.last_layout_key = None;
    }

    pub fn apply_wheel_delta(&mut self, delta: f32, viewport_h: f32) -> f32 {
        self.last_viewport_h = viewport_h.max(1.0);
        let total = self.heights.total();
        let max_scroll = (total - viewport_h).max(0.0);
        if delta > 0.0 {
            // Scrolling up into history enters reading mode.
            self.reading = true;
            self.offset = (self.offset - delta).clamp(0.0, max_scroll);
        } else if delta < 0.0 {
            self.offset = (self.offset - delta).clamp(0.0, max_scroll);
            if self.offset >= max_scroll - 1.0 {
                self.reading = false;
                self.offset = max_scroll;
            }
        } else if !self.reading {
            self.offset = max_scroll;
        }
        max_scroll
    }

    pub fn jump_to_latest(&mut self) {
        self.reading = false;
        let max_scroll = (self.heights.total() - self.last_viewport_h).max(0.0);
        self.offset = max_scroll;
    }

    pub fn render_panel<V: 'static>(
        &mut self,
        panel_w: f32,
        panel_h: f32,
        scale_factor: f32,
        zoom_percent: u16,
        elapsed_ms: u64,
        cx: &mut Context<V>,
        on_toggle_times: impl Fn(&mut V, &mut Window, &mut Context<V>) + 'static,
        on_jump_latest: impl Fn(&mut V, &mut Window, &mut Context<V>) + 'static,
    ) -> (Div, Option<u64>) {
        let z = ZoomMetrics::from_percent(zoom_percent);
        let site = self.state["site"].as_str().unwrap_or("Replay").to_owned();
        let accent = if site == "Kick" {
            REPLAY_KICK_ACCENT
        } else {
            REPLAY_TWITCH_ACCENT
        };
        let t = self.state["time"].as_f64().unwrap_or_default() as u64;
        let header_h = z.s(40.0);
        let viewport_h = (panel_h - header_h).max(40.0);
        self.last_viewport_h = viewport_h;

        let layout_key = (
            panel_w.round() as i32,
            zoom_percent,
            self.times,
            (scale_factor * 100.0).round() as i32,
        );
        if self.last_layout_key != Some(layout_key) {
            self.last_layout_key = Some(layout_key);
            self.heights.invalidate_all(z.s(30.0));
        }
        self.heights.ensure_len(self.rows.len(), z.s(30.0));

        let total_h = self.heights.total();
        let max_scroll = (total_h - viewport_h).max(0.0);
        if !self.reading {
            self.offset = max_scroll;
        } else {
            self.offset = self.offset.clamp(0.0, max_scroll);
        }

        let (start, end, top_spacer, bottom_spacer) =
            self.heights
                .visible_range(self.offset, viewport_h, OVERSCAN_PX);

        self.prefetch_near_viewport(start, end);

        let mut min_next_delay_ms: Option<u64> = None;
        let mut visible_ready_count: u64 = 0;
        let mut visible_placeholder_count: u64 = 0;
        let mut saw_animated_frame = false;
        let colors = [accent, 0x76dcf2, 0xf39fbb, 0x86dcbf, 0xf6c885];
        let mut list_content = div().w_full().flex().flex_col();

        if top_spacer > 0.0 {
            list_content = list_content.child(div().w_full().h(px(top_spacer)).flex_shrink_0());
        }

        for idx in start..end {
            let Some(row) = self.rows.get(idx) else {
                continue;
            };
            let bg = if idx % 2 == 1 {
                REPLAY_ALT_BG
            } else {
                REPLAY_BG
            };
            let color = colors[row.color_index % colors.len()];
            let is_visible_rough = {
                let top = self.heights.offset_for_anchor(idx, 0.0);
                let h = self.heights.height_at(idx);
                top + h >= self.offset && top <= self.offset + viewport_h
            };

            let mut line = div()
                .w_full()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_x(z.px(4.0))
                .gap_y(z.px(2.0))
                .px(z.chat_row_pad_x())
                .py(z.chat_row_pad_y())
                .bg(rgb(bg));

            if self.times {
                line = line.child(
                    div()
                        .text_size(z.chat_timestamp())
                        .text_color(rgb(REPLAY_MUTED))
                        .flex_shrink_0()
                        .child(row.timestamp.clone()),
                );
            }
            line = line.child(
                div()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(color))
                    .flex_shrink_0()
                    .child(row.author.clone()),
            );

            if let Some(plain) = row.message.plain() {
                line = line.child(div().flex_1().min_w_0().child(SelectableText::new(
                    ElementId::Name(format!("rc-{}", row.owner_id).into()),
                    row.owner_id,
                    plain.to_owned(),
                    self.selection.clone(),
                    REPLAY_SELECTION,
                )));
            } else {
                for (seg_i, seg) in row.message.0.iter().enumerate() {
                    match seg {
                        Segment::Text(text) => {
                            for word in text.split_whitespace() {
                                line = line.child(div().child(word.to_owned()));
                            }
                        }
                        Segment::Emote(stack) => {
                            let req_prio = if is_visible_rough {
                                FetchPriority::Visible
                            } else {
                                FetchPriority::NearViewport
                            };
                            let base_lookup = self.emotes.lookup_with_priority(
                                &stack.base.url,
                                stack.base.provider,
                                elapsed_ms,
                                Some(req_prio),
                            );
                            let box_h = z.emote_height();
                            match base_lookup {
                                EmoteLookup::Ready {
                                    image,
                                    frame_idx,
                                    size: img_size,
                                    next_delay_ms,
                                } => {
                                    let box_w = emote_display_width(img_size, z.scale);
                                    if is_visible_rough {
                                        visible_ready_count += 1;
                                        if next_delay_ms.is_some() {
                                            saw_animated_frame = true;
                                        }
                                        merge_min_delay(&mut min_next_delay_ms, next_delay_ms);
                                    }
                                    let mut overlays_ready: Vec<(Arc<RenderImage>, [u32; 2])> =
                                        Vec::new();
                                    let mut tip_lines = vec![format!(
                                        "{} · {}",
                                        stack.base.name, stack.base.provider
                                    )];
                                    for ov in &stack.overlays {
                                        match self.emotes.lookup_with_priority(
                                            &ov.url,
                                            ov.provider,
                                            elapsed_ms,
                                            Some(req_prio),
                                        ) {
                                            EmoteLookup::Ready {
                                                image: ov_img,
                                                size: ov_size,
                                                next_delay_ms: ov_delay,
                                                ..
                                            } => {
                                                if is_visible_rough {
                                                    merge_min_delay(
                                                        &mut min_next_delay_ms,
                                                        ov_delay,
                                                    );
                                                }
                                                overlays_ready.push((ov_img, ov_size));
                                                tip_lines
                                                    .push(format!("{} · {}", ov.name, ov.provider));
                                            }
                                            EmoteLookup::Failed => {}
                                            _ => {
                                                tip_lines
                                                    .push(format!("{} · {}", ov.name, ov.provider));
                                            }
                                        }
                                    }
                                    let url_for_trace = stack.base.url.clone();
                                    let tip_text = tip_lines.join("\n");
                                    let el = div()
                                        .id(ElementId::Name(
                                            format!("em-{}-{seg_i}", row.owner_id).into(),
                                        ))
                                        .w(px(box_w))
                                        .h(px(box_h))
                                        .flex_shrink_0()
                                        .tooltip(move |_window, cx| {
                                            let tip = tip_text.clone();
                                            cx.new(|_| EmoteTooltip(tip)).into()
                                        })
                                        .child(
                                            canvas(
                                                |_, _, _| (),
                                                move |bounds, _, window, _| {
                                                    let clip = window
                                                        .content_mask()
                                                        .bounds
                                                        .intersect(&bounds);
                                                    if clip.size.width <= px(0.0)
                                                        || clip.size.height <= px(0.0)
                                                    {
                                                        return;
                                                    }
                                                    let draw = contain_bounds(
                                                        bounds,
                                                        img_size[0] as f32,
                                                        img_size[1] as f32,
                                                    );
                                                    if window
                                                        .paint_image(
                                                            draw,
                                                            draw,
                                                            Default::default(),
                                                            image,
                                                            0,
                                                            false,
                                                        )
                                                        .is_ok()
                                                        && next_delay_ms.is_some()
                                                    {
                                                        crate::frame_trace::seen(
                                                            &url_for_trace,
                                                            frame_idx,
                                                        );
                                                    }
                                                    for (ov_img, ov_sz) in overlays_ready {
                                                        let ov_draw = contain_bounds(
                                                            bounds,
                                                            ov_sz[0] as f32,
                                                            ov_sz[1] as f32,
                                                        );
                                                        let _ = window.paint_image(
                                                            ov_draw,
                                                            ov_draw,
                                                            Default::default(),
                                                            ov_img,
                                                            0,
                                                            false,
                                                        );
                                                    }
                                                },
                                            )
                                            .size_full(),
                                        );
                                    line = line.child(el);
                                }
                                EmoteLookup::Failed => {
                                    line = line.child(div().child(stack.base.name.clone()));
                                    for ov in &stack.overlays {
                                        line = line.child(div().child(ov.name.clone()));
                                    }
                                }
                                EmoteLookup::Loading | EmoteLookup::Unfetched => {
                                    if is_visible_rough {
                                        visible_placeholder_count += 1;
                                    }
                                    let w = hint_display_width(stack.base.hint_width, z.scale);
                                    line = line.child(
                                        div()
                                            .w(px(w))
                                            .h(px(box_h))
                                            .rounded(px(4.0))
                                            .bg(rgba(0xa0a0af18))
                                            .flex_shrink_0(),
                                    );
                                }
                            }
                        }
                    }
                }
            }

            let recorder = self.heights.recorder(idx);
            list_content = list_content.child(MeasureHeight::new(line, recorder));
        }

        if bottom_spacer > 0.0 {
            list_content = list_content.child(div().w_full().h(px(bottom_spacer)).flex_shrink_0());
        }

        if saw_animated_frame {
            self.emotes.record_animated_frame();
        }
        self.emotes
            .record_render_pass(visible_ready_count, visible_placeholder_count);

        // Scroll header
        let header = div()
            .h(px(header_h))
            .px(px(12.0))
            .bg(rgb(REPLAY_HEADER_BG))
            .border_b_1()
            .border_color(rgb(REPLAY_BORDER))
            .flex_shrink_0()
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(z.px(15.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(accent))
                    .child(site),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .font_family("Consolas")
                            .text_size(z.px(12.5))
                            .text_color(rgb(REPLAY_MUTED))
                            .child(stamp(t)),
                    )
                    .child(
                        action_button(
                            "replay-toggle-times",
                            Icon::Clock(self.times, accent),
                            z.scale.min(1.15),
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| {
                                on_toggle_times(this, window, cx);
                            },
                        )),
                    ),
            );

        self.scroll.set_offset(point(px(0.0), px(-self.offset)));

        let mut body_wrap = div().relative().flex_1().min_h_0().w_full();
        if let Some(error) = self.state["error"].as_str().filter(|s| !s.is_empty()) {
            body_wrap = body_wrap.child(
                div()
                    .px(px(10.0))
                    .py(px(6.0))
                    .bg(rgb(0x2a2020))
                    .text_size(z.px(12.5))
                    .text_color(rgb(0xf2b8b5))
                    .child(format!("{error} · Retrying…")),
            );
        }

        let scroll_area = div()
            .id(("replay-scroll", self.epoch))
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .child(list_content);
        body_wrap = body_wrap.child(scroll_area);

        if let Some(bar) = scrollbar_track(self.offset, viewport_h, total_h, REPLAY_SCROLLBAR_THUMB)
        {
            body_wrap = body_wrap.child(bar);
        }

        if self.reading {
            body_wrap = body_wrap.child(
                div()
                    .absolute()
                    .bottom(px(14.0))
                    .left_0()
                    .right_0()
                    .flex()
                    .justify_center()
                    .child(
                        div()
                            .id("jump-to-latest")
                            .px(px(14.0))
                            .py(px(6.0))
                            .rounded(px(17.0))
                            .bg(rgb(accent))
                            .text_color(rgb(0x111218))
                            .text_size(z.px(13.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .cursor(CursorStyle::PointingHand)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                on_jump_latest(this, window, cx);
                            }))
                            .child("↓  Jump to latest"),
                    ),
            );
        }

        let panel = div()
            .size_full()
            .bg(rgb(REPLAY_BG))
            .flex()
            .flex_col()
            .font_family(theme::FONT_FAMILY)
            .text_size(z.chat_body())
            .line_height(z.chat_line_height())
            .text_color(rgb(REPLAY_TEXT))
            .child(header)
            .child(body_wrap);

        (panel, min_next_delay_ms)
    }
}

struct EmoteTooltip(String);

impl gpui::Render for EmoteTooltip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px(px(8.0))
            .py(px(4.0))
            .rounded(px(4.0))
            .bg(rgb(0x1f1f24))
            .border_1()
            .border_color(rgb(0x40404a))
            .text_size(px(12.0))
            .text_color(rgb(0xf2f2f2))
            .child(self.0.clone())
    }
}

fn contain_bounds(bounds: Bounds<gpui::Pixels>, img_w: f32, img_h: f32) -> Bounds<gpui::Pixels> {
    let bw = f32::from(bounds.size.width);
    let bh = f32::from(bounds.size.height);
    if img_w <= 0.0 || img_h <= 0.0 || bw <= 0.0 || bh <= 0.0 {
        return bounds;
    }
    let scale = (bw / img_w).min(bh / img_h);
    let w = img_w * scale;
    let h = img_h * scale;
    Bounds::new(
        point(
            bounds.origin.x + px((bw - w) * 0.5),
            bounds.origin.y + px((bh - h) * 0.5),
        ),
        size(px(w), px(h)),
    )
}

fn merge_min_delay(target: &mut Option<u64>, candidate: Option<u64>) {
    if let Some(ms) = candidate {
        *target = Some(match *target {
            Some(prev) => prev.min(ms),
            None => ms,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn late_catalog_replaces_cached_tokens_only_for_active_video() {
        let sel = SelectionManager::default();
        let mut r = Replay::new(false, sel);
        r.update(json!({"id":"vod","site":"Twitch","rows":[{"id":"1","text":"hello Kappa","user":"bob","at":65}]}));
        let catalog = json!({"emotes":[{"name":"Kappa","id":"0123456789abcdef01234567"}]});
        r.catalog("stale".into(), catalog.clone());
        assert_eq!(r.rows[0].message.plain(), Some("hello Kappa"));
        assert_eq!(r.rows[0].timestamp, "00:01:05");
        r.catalog("vod".into(), catalog);
        assert!(r.rows[0].message.plain().is_none());
        r.catalog("vod".into(), Value::Null);
        assert_eq!(r.rows[0].message.plain(), Some("hello Kappa"));
    }

    #[test]
    fn bounded_history_and_source_switch() {
        let sel = SelectionManager::default();
        let mut r = Replay::new(false, sel);
        for i in 0..350 {
            r.update(json!({"id":"a","time":i,"rows":[{"id":i}]}));
        }
        assert_eq!(r.rows.len(), 300);
        assert_eq!(r.rows[0].source["id"], 50);
        r.update(json!({"videoId":"jNQXAC9IVRw"}));
        assert!(r.rows.is_empty());
    }

    #[test]
    fn overlap_deduplicates_and_rewind_clears() {
        let sel = SelectionManager::default();
        let mut r = Replay::new(true, sel);
        r.update(json!({"id":"a","time":10,"rows":[{"id":"one"},{"id":"two"}]}));
        r.update(json!({"id":"a","time":11,"rows":[{"id":"two"},{"id":"three"}]}));
        assert_eq!(r.rows.len(), 3);
        r.update(json!({"id":"a","time":1,"rows":[{"id":"one"}]}));
        assert_eq!(r.rows.len(), 1);
    }

    #[test]
    fn catalog_refresh_handles_renamed_removed_and_replaced_emotes_and_never_leaks_prefetch() {
        let sel = SelectionManager::default();
        let mut r = Replay::new(false, sel);
        r.update(json!({
            "id": "vod1",
            "site": "Twitch",
            "time": 100.0,
            "rows": [{"id": "m1", "text": "OldName SameName", "user": "u", "at": 100.0}],
            "prefetch": {
                "native": [],
                "tokens": [{"text": "FutureOnly", "at": 110.0, "count": 2}]
            }
        }));
        // Future prefetch tokens must NEVER appear in rendered rows!
        assert_eq!(r.rows.len(), 1);
        assert_eq!(r.rows[0].message.plain(), Some("OldName SameName"));

        // Initial catalog: OldName -> id1, SameName -> id2.
        r.catalog(
            "vod1".into(),
            json!({
                "revision": "rev1",
                "emotes": [
                    {"name": "OldName", "id": "0123456789abcdef01234567"},
                    {"name": "SameName", "id": "111111111111111111111111"}
                ]
            }),
        );
        assert!(r.rows[0].message.plain().is_none());

        // Refreshed catalog: OldName removed, SameName replaced with id3!
        r.catalog(
            "vod1".into(),
            json!({
                "revision": "rev2",
                "emotes": [
                    {"name": "NewName", "id": "0123456789abcdef01234567"},
                    {"name": "SameName", "id": "222222222222222222222222"}
                ]
            }),
        );
        let segs = &r.rows[0].message.0;
        assert!(matches!(&segs[0], Segment::Text(t) if t.contains("OldName")));
        assert!(segs.iter().any(|s| matches!(
            s,
            Segment::Emote(st) if st.base.name == "SameName" && st.base.url.contains("222222222222222222222222")
        )));
    }
}

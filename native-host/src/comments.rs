use crate::header::{action_button, Icon};
use crate::measure::{scrollbar_track, HeightTable, MeasureHeight};
use crate::selectable_text::{ClickableRange, SelectableText, SelectionManager};
use crate::theme::{
    self, ZoomMetrics, REPLAY_SCROLLBAR_THUMB, YT_ACCENT, YT_BG, YT_BORDER, YT_CHIP,
    YT_CHIP_ACTIVE, YT_CHIP_ACTIVE_TEXT, YT_CREATOR_BG, YT_DIVIDER, YT_HEART, YT_MUTED, YT_SURFACE,
    YT_TEXT, YT_TOAST_BG, YT_TOAST_BORDER, YT_TS_BG,
};
use gpui::{
    div, img, point, px, rgb, rgba, Context, CursorStyle, Div, ElementId, FontWeight,
    HighlightStyle, InteractiveElement, ObjectFit, ParentElement, RenderImage, ScrollHandle,
    StatefulInteractiveElement, Styled, StyledImage, Window,
};
use image::Frame;
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    rc::Rc,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

const MAX_CONCURRENT_AVATARS: usize = 6;
const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
const MAX_TRANSLATE_BODY_BYTES: usize = 65_536;
const TOAST_DURATION: Duration = Duration::from_millis(1600);
const OVERSCAN_PX: f32 = 280.0;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SortMode {
    Top,
    New,
}

impl SortMode {
    fn as_param(self) -> &'static str {
        match self {
            Self::Top => "top",
            Self::New => "new",
        }
    }
}

pub struct RawComment {
    pub author: String,
    pub avatar: String,
    pub text: String,
    pub published_time: String,
    pub likes: String,
    pub reply_count: usize,
    pub is_pinned: bool,
    pub is_hearted: bool,
    pub is_creator: bool,
    pub reply_token: Option<String>,
    pub can_translate: bool,
}

pub struct CommentsPage {
    pub title: Option<String>,
    pub channel: Option<String>,
    pub comments: Vec<RawComment>,
    pub next_continuation: Option<String>,
    pub sort_tokens: Vec<(String, String)>,
}

enum TranslationState {
    Original,
    Loading,
    Translated { text: String, showing_english: bool },
    Failed,
}

struct RepliesState {
    loaded: bool,
    expanded: bool,
    loading: bool,
    failed: bool,
    items: Vec<CommentNode>,
    next_continuation: Option<String>,
    loading_more: bool,
    load_more_failed: bool,
}

impl Default for RepliesState {
    fn default() -> Self {
        Self {
            loaded: false,
            expanded: false,
            loading: false,
            failed: false,
            items: Vec::new(),
            next_continuation: None,
            loading_more: false,
            load_more_failed: false,
        }
    }
}

struct CommentNode {
    uid: u64,
    author: String,
    avatar: String,
    text: String,
    published_time: String,
    likes: String,
    reply_count: usize,
    reply_label: String,
    is_pinned: bool,
    is_hearted: bool,
    is_creator: bool,
    reply_token: Option<String>,
    can_translate: bool,
    translation: TranslationState,
    replies: RepliesState,
}

enum AvatarState {
    Pending,
    Loaded(Arc<RenderImage>),
    Failed,
}

pub enum CommentEvent {
    CommentsPage {
        seq: u64,
        append: bool,
        result: Result<CommentsPage, String>,
    },
    RepliesPage {
        seq: u64,
        parent_uid: u64,
        append: bool,
        result: Result<CommentsPage, String>,
    },
    Translation {
        seq: u64,
        target_uid: u64,
        result: Result<String, ()>,
    },
    Avatar {
        url: String,
        image: Option<Arc<RenderImage>>,
    },
    Seeked(String),
}

pub struct Comments {
    base: String,
    pub video_id: String,
    pub ipc: String,
    client: reqwest::blocking::Client,
    tx: smol::channel::Sender<CommentEvent>,
    title: String,
    channel: String,
    sort: SortMode,
    sort_token_top: Option<String>,
    sort_token_new: Option<String>,
    comments: Vec<CommentNode>,
    next_continuation: Option<String>,
    load_seq: u64,
    next_uid: u64,
    pub loading_initial: bool,
    initial_failed: bool,
    initial_error: String,
    loading_more: bool,
    load_more_failed: bool,
    avatars: HashMap<String, AvatarState>,
    avatar_queue: VecDeque<String>,
    avatar_in_flight: usize,
    dropped_images: Vec<Arc<RenderImage>>,
    pub toast: Option<(String, Instant)>,
    pub scroll: ScrollHandle,
    pub offset: f32,
    heights: HeightTable,
    last_layout_key: Option<(i32, u16, i32)>,
    last_viewport_h: f32,
    selection: SelectionManager,
}

impl Comments {
    pub fn new(
        base: String,
        video_id: String,
        ipc: String,
        tx: smol::channel::Sender<CommentEvent>,
        selection: SelectionManager,
    ) -> Self {
        let base = base.trim_end_matches('/').to_owned();
        let client = reqwest::blocking::Client::builder()
            .user_agent("mpv-host")
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new());
        let mut this = Self {
            base,
            video_id,
            ipc,
            client,
            tx,
            title: String::new(),
            channel: String::new(),
            sort: SortMode::Top,
            sort_token_top: None,
            sort_token_new: None,
            comments: Vec::new(),
            next_continuation: None,
            load_seq: 0,
            next_uid: 1,
            loading_initial: true,
            initial_failed: false,
            initial_error: String::new(),
            loading_more: false,
            load_more_failed: false,
            avatars: HashMap::new(),
            avatar_queue: VecDeque::new(),
            avatar_in_flight: 0,
            dropped_images: Vec::new(),
            toast: None,
            scroll: ScrollHandle::new(),
            offset: 0.0,
            heights: HeightTable::default(),
            last_layout_key: None,
            last_viewport_h: 600.0,
            selection,
        };
        this.start_load_comments(None, false, SortMode::Top);
        this
    }

    pub fn is_loading_initial(&self) -> bool {
        self.loading_initial && self.comments.is_empty()
    }

    pub fn metrics(&self) -> (usize, f32) {
        (self.comments.len(), self.offset)
    }

    pub fn drain_dropped_images(&mut self) -> Vec<Arc<RenderImage>> {
        std::mem::take(&mut self.dropped_images)
    }

    pub fn release_all_images(&mut self) {
        for (_, state) in self.avatars.drain() {
            if let AvatarState::Loaded(img) = state {
                self.dropped_images.push(img);
            }
        }
    }

    pub fn on_zoom_changed(&mut self, zoom_percent: u16) {
        let z = ZoomMetrics::from_percent(zoom_percent);
        let est = z.s(96.0);
        if let Some((idx, frac)) = self.heights.anchor_at(self.offset) {
            self.heights.invalidate_all(est);
            self.offset = self.heights.offset_for_anchor(idx, frac);
        } else {
            self.heights.invalidate_all(est);
        }
        self.last_layout_key = None;
    }

    pub fn apply_wheel_delta(&mut self, delta: f32, viewport_h: f32) -> f32 {
        self.last_viewport_h = viewport_h.max(1.0);
        let total = self.heights.total();
        let max_scroll = (total - viewport_h).max(0.0);
        self.offset = (self.offset - delta).clamp(0.0, max_scroll);
        max_scroll
    }

    pub fn show_toast(&mut self, msg: impl Into<String>) {
        self.toast = Some((msg.into(), Instant::now() + TOAST_DURATION));
    }

    pub fn handle_event(&mut self, event: CommentEvent) {
        match event {
            CommentEvent::CommentsPage {
                seq,
                append,
                result,
            } => {
                if seq != self.load_seq {
                    return;
                }
                match result {
                    Ok(page) => {
                        if let Some(title) = page.title {
                            self.title = title;
                        }
                        if let Some(channel) = page.channel {
                            self.channel = channel;
                        }
                        for (label, token) in page.sort_tokens {
                            if label.to_ascii_lowercase().contains("new") {
                                self.sort_token_new = Some(token);
                            } else {
                                self.sort_token_top = Some(token);
                            }
                        }
                        if !append {
                            self.comments.clear();
                            self.heights.clear();
                            self.offset = 0.0;
                        }
                        for raw in page.comments {
                            let node = self.make_comment_node(raw);
                            if !node.avatar.is_empty() {
                                self.enqueue_avatar(node.avatar.clone());
                            }
                            self.comments.push(node);
                        }
                        self.next_continuation = page.next_continuation;
                        self.loading_initial = false;
                        self.initial_failed = false;
                        self.initial_error.clear();
                        self.loading_more = false;
                        self.load_more_failed = false;
                    }
                    Err(err) => {
                        if !append {
                            self.loading_initial = false;
                            self.initial_failed = true;
                            self.initial_error = err;
                        } else {
                            self.loading_more = false;
                            self.load_more_failed = true;
                        }
                    }
                }
            }
            CommentEvent::RepliesPage {
                seq,
                parent_uid,
                append,
                result,
            } => {
                if seq != self.load_seq {
                    return;
                }
                let idx = self.comments.iter().position(|c| c.uid == parent_uid);
                let Some(idx) = idx else {
                    return;
                };
                match result {
                    Ok(page) => {
                        let mut new_nodes = Vec::with_capacity(page.comments.len());
                        for raw in page.comments {
                            let node = self.make_comment_node(raw);
                            if !node.avatar.is_empty() {
                                self.enqueue_avatar(node.avatar.clone());
                            }
                            new_nodes.push(node);
                        }
                        let parent = &mut self.comments[idx];
                        if !append {
                            parent.replies.items = new_nodes;
                            parent.replies.loaded = true;
                            parent.replies.expanded = true;
                            parent.replies.loading = false;
                            parent.replies.failed = false;
                        } else {
                            parent.replies.items.extend(new_nodes);
                            parent.replies.loading_more = false;
                            parent.replies.load_more_failed = false;
                        }
                        parent.replies.next_continuation = page.next_continuation;
                        self.heights.invalidate_index(idx, 120.0);
                    }
                    Err(_) => {
                        let parent = &mut self.comments[idx];
                        if !append {
                            parent.replies.loading = false;
                            parent.replies.failed = true;
                        } else {
                            parent.replies.loading_more = false;
                            parent.replies.load_more_failed = true;
                        }
                    }
                }
            }
            CommentEvent::Translation {
                seq,
                target_uid,
                result,
            } => {
                if seq != self.load_seq {
                    return;
                }
                match result {
                    Ok(translated) => {
                        if let Some((parent_idx, node)) = self.find_comment_mut(target_uid) {
                            node.translation = TranslationState::Translated {
                                text: translated,
                                showing_english: true,
                            };
                            self.heights.invalidate_index(parent_idx, 110.0);
                        }
                    }
                    Err(()) => {
                        if let Some((_, node)) = self.find_comment_mut(target_uid) {
                            node.translation = TranslationState::Failed;
                        }
                        self.show_toast("Translation failed. Check BlinkTranslate and its proxy.");
                    }
                }
            }
            CommentEvent::Avatar { url, image } => {
                self.avatar_in_flight = self.avatar_in_flight.saturating_sub(1);
                if let Some(img) = image {
                    self.avatars.insert(url, AvatarState::Loaded(img));
                } else {
                    self.avatars.insert(url, AvatarState::Failed);
                }
                self.pump_avatar_queue();
            }
            CommentEvent::Seeked(label) => {
                self.show_toast(format!("Seeked mpv to {label}"));
            }
        }
    }

    pub fn switch_sort(&mut self, next: SortMode) {
        if next == self.sort {
            return;
        }
        self.sort = next;
        self.offset = 0.0;
        let token = match next {
            SortMode::Top => self.sort_token_top.clone(),
            SortMode::New => self.sort_token_new.clone(),
        };
        self.comments.clear();
        self.heights.clear();
        self.next_continuation = None;
        self.loading_initial = true;
        self.initial_failed = false;
        self.initial_error.clear();
        self.loading_more = false;
        self.load_more_failed = false;
        self.start_load_comments(token, false, next);
    }

    pub fn retry_initial(&mut self) {
        let token = match self.sort {
            SortMode::Top => self.sort_token_top.clone(),
            SortMode::New => self.sort_token_new.clone(),
        };
        self.loading_initial = true;
        self.initial_failed = false;
        self.initial_error.clear();
        self.start_load_comments(token, false, self.sort);
    }

    pub fn load_more(&mut self) {
        if self.loading_more {
            return;
        }
        if let Some(tok) = self.next_continuation.clone() {
            self.loading_more = true;
            self.load_more_failed = false;
            self.start_load_comments(Some(tok), true, self.sort);
        }
    }

    pub fn translate_or_toggle(&mut self, uid: u64) {
        let mut to_fetch = None;
        if let Some((parent_idx, node)) = self.find_comment_mut(uid) {
            match &mut node.translation {
                TranslationState::Original | TranslationState::Failed => {
                    to_fetch = Some(node.text.clone());
                    node.translation = TranslationState::Loading;
                }
                TranslationState::Translated {
                    showing_english, ..
                } => {
                    *showing_english = !*showing_english;
                    self.heights.invalidate_index(parent_idx, 100.0);
                }
                TranslationState::Loading => {}
            }
        }
        if let Some(text) = to_fetch {
            self.start_translate(uid, text);
        }
    }

    pub fn toggle_replies(&mut self, uid: u64) {
        let mut fetch_token = None;
        if let Some(idx) = self.comments.iter().position(|c| c.uid == uid) {
            let node = &mut self.comments[idx];
            if node.replies.loading {
                return;
            }
            if node.replies.loaded {
                node.replies.expanded = !node.replies.expanded;
                self.heights.invalidate_index(idx, 120.0);
            } else if let Some(tok) = node.reply_token.clone() {
                node.replies.loading = true;
                node.replies.failed = false;
                fetch_token = Some(tok);
            }
        }
        if let Some(tok) = fetch_token {
            self.start_load_replies(uid, tok, false);
        }
    }

    pub fn load_more_replies(&mut self, uid: u64) {
        let mut fetch_token = None;
        if let Some(idx) = self.comments.iter().position(|c| c.uid == uid) {
            let node = &mut self.comments[idx];
            if node.replies.loading_more {
                return;
            }
            if let Some(tok) = node.replies.next_continuation.clone() {
                node.replies.loading_more = true;
                node.replies.load_more_failed = false;
                fetch_token = Some(tok);
            }
        }
        if let Some(tok) = fetch_token {
            self.start_load_replies(uid, tok, true);
        }
    }

    fn make_comment_node(&mut self, raw: RawComment) -> CommentNode {
        let uid = self.next_uid;
        self.next_uid += 1;
        CommentNode {
            uid,
            author: raw.author,
            avatar: raw.avatar,
            text: raw.text,
            published_time: raw.published_time,
            likes: if raw.likes.is_empty() {
                String::new()
            } else {
                format!("👍 {}", raw.likes)
            },
            reply_label: match raw.reply_count {
                0 => String::new(),
                1 => "View 1 reply".to_owned(),
                n => format!("View {n} replies"),
            },
            reply_count: raw.reply_count,
            is_pinned: raw.is_pinned,
            is_hearted: raw.is_hearted,
            is_creator: raw.is_creator,
            reply_token: raw.reply_token,
            can_translate: raw.can_translate,
            translation: TranslationState::Original,
            replies: RepliesState::default(),
        }
    }

    fn find_comment_mut(&mut self, uid: u64) -> Option<(usize, &mut CommentNode)> {
        for (idx, comment) in self.comments.iter_mut().enumerate() {
            if comment.uid == uid {
                return Some((idx, comment));
            }
            for reply in &mut comment.replies.items {
                if reply.uid == uid {
                    return Some((idx, reply));
                }
            }
        }
        None
    }

    fn start_load_comments(&mut self, continuation: Option<String>, append: bool, sort: SortMode) {
        if !append {
            self.load_seq += 1;
        }
        let seq = self.load_seq;
        let client = self.client.clone();
        let tx = self.tx.clone();
        let mut url = format!(
            "{}/yt/comments/api?v={}&sort={}",
            self.base,
            encode_query_component(&self.video_id),
            sort.as_param()
        );
        if let Some(tok) = continuation {
            url.push_str("&c=");
            url.push_str(&encode_query_component(&tok));
        }
        thread::spawn(move || {
            let result = fetch_comments_page(&client, &url);
            let _ = tx.send_blocking(CommentEvent::CommentsPage {
                seq,
                append,
                result,
            });
        });
    }

    fn start_load_replies(&mut self, parent_uid: u64, token: String, append: bool) {
        let seq = self.load_seq;
        let client = self.client.clone();
        let tx = self.tx.clone();
        let url = format!(
            "{}/yt/comments/api?v={}&c={}",
            self.base,
            encode_query_component(&self.video_id),
            encode_query_component(&token)
        );
        thread::spawn(move || {
            let result = fetch_comments_page(&client, &url);
            let _ = tx.send_blocking(CommentEvent::RepliesPage {
                seq,
                parent_uid,
                append,
                result,
            });
        });
    }

    fn start_translate(&mut self, target_uid: u64, text: String) {
        let seq = self.load_seq;
        let client = self.client.clone();
        let tx = self.tx.clone();
        let base = self.base.clone();
        thread::spawn(move || {
            let result = fetch_translation(&client, &base, &text);
            let _ = tx.send_blocking(CommentEvent::Translation {
                seq,
                target_uid,
                result,
            });
        });
    }

    fn enqueue_avatar(&mut self, url: String) {
        if self.avatars.contains_key(&url) {
            return;
        }
        if !is_allowed_avatar_url(&url) {
            self.avatars.insert(url, AvatarState::Failed);
            return;
        }
        self.avatars.insert(url.clone(), AvatarState::Pending);
        self.avatar_queue.push_back(url);
        self.pump_avatar_queue();
    }

    fn pump_avatar_queue(&mut self) {
        while self.avatar_in_flight < MAX_CONCURRENT_AVATARS {
            let Some(url) = self.avatar_queue.pop_front() else {
                break;
            };
            self.avatar_in_flight += 1;
            let client = self.client.clone();
            let tx = self.tx.clone();
            thread::spawn(move || {
                let image = fetch_avatar_image(&client, &url);
                let _ = tx.send_blocking(CommentEvent::Avatar { url, image });
            });
        }
    }

    pub fn render_panel<V: 'static>(
        &mut self,
        panel_w: f32,
        panel_h: f32,
        scale_factor: f32,
        zoom_percent: u16,
        cx: &mut Context<V>,
        on_action: impl Fn(&mut V, CommentUiAction, &mut Window, &mut Context<V>) + 'static,
    ) -> Div {
        let z = ZoomMetrics::from_percent(zoom_percent);
        let on_action: Rc<dyn Fn(&mut V, CommentUiAction, &mut Window, &mut Context<V>)> =
            Rc::new(on_action);
        let header_h = z.s(82.0);
        let viewport_h = (panel_h - header_h).max(60.0);
        self.last_viewport_h = viewport_h;

        let layout_key = (
            panel_w.round() as i32,
            zoom_percent,
            (scale_factor * 100.0).round() as i32,
        );
        if self.last_layout_key != Some(layout_key) {
            self.last_layout_key = Some(layout_key);
            self.heights.invalidate_all(z.s(96.0));
        }
        self.heights.ensure_len(self.comments.len(), z.s(96.0));

        // Clear expired toast
        if let Some((_, until)) = &self.toast {
            if Instant::now() >= *until {
                self.toast = None;
            }
        }

        // Header
        let heading = if !self.title.is_empty() {
            self.title.clone()
        } else {
            "Comments".to_owned()
        };
        let video_url = format!("https://www.youtube.com/watch?v={}", self.video_id);
        let sort = self.sort;
        let on_top = Rc::clone(&on_action);
        let on_new = Rc::clone(&on_action);

        let header = div()
            .px(px(12.0))
            .py(px(10.0))
            .border_b_1()
            .border_color(rgb(YT_BORDER))
            .bg(rgb(YT_BG))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_start()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(z.px(15.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(YT_TEXT))
                            .line_clamp(2)
                            .child(heading),
                    )
                    .child(
                        action_button("yt-open-external", Icon::External, z.scale.min(1.15))
                            .on_click(cx.listener(move |_, _, _, cx| {
                                cx.open_url(&video_url);
                            })),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(z.px(13.0))
                            .text_color(rgb(YT_MUTED))
                            .truncate()
                            .child(self.channel.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .gap(px(6.0))
                            .child(
                                sort_pill("yt-sort-top", "Top", sort == SortMode::Top, z).on_click(
                                    cx.listener(move |this, _, window, cx| {
                                        on_top(
                                            this,
                                            CommentUiAction::SwitchSort(SortMode::Top),
                                            window,
                                            cx,
                                        );
                                    }),
                                ),
                            )
                            .child(
                                sort_pill("yt-sort-new", "Newest", sort == SortMode::New, z)
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        on_new(
                                            this,
                                            CommentUiAction::SwitchSort(SortMode::New),
                                            window,
                                            cx,
                                        );
                                    })),
                            ),
                    ),
            );

        // Body
        let mut body_inner = div().w_full().px(px(12.0)).pb(px(28.0)).flex().flex_col();

        if self.loading_initial && self.comments.is_empty() {
            return div()
                .size_full()
                .bg(rgb(YT_BG))
                .child(crate::loading::sidebar_skeleton(0.0));
        } else if self.initial_failed && self.comments.is_empty() {
            let on_retry = Rc::clone(&on_action);
            body_inner = body_inner.child(
                div()
                    .py(px(28.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .text_size(z.yt_body())
                            .text_color(rgb(YT_MUTED))
                            .child("Failed to load comments."),
                    )
                    .child(
                        div()
                            .id("yt-retry-initial")
                            .px(px(14.0))
                            .py(px(6.0))
                            .rounded(px(8.0))
                            .bg(rgb(YT_SURFACE))
                            .border_1()
                            .border_color(rgb(YT_BORDER))
                            .text_size(z.px(14.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(YT_TEXT))
                            .cursor(CursorStyle::PointingHand)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                on_retry(this, CommentUiAction::RetryInitial, window, cx);
                            }))
                            .child("Retry"),
                    ),
            );
        } else if self.comments.is_empty() {
            body_inner = body_inner.child(
                div()
                    .py(px(28.0))
                    .text_size(z.yt_body())
                    .text_color(rgb(YT_MUTED))
                    .child("No comments available (comments may be disabled or this is a live stream)."),
            );
        } else {
            let total_h = self.heights.total();
            let max_scroll = (total_h - viewport_h).max(0.0);
            self.offset = self.offset.clamp(0.0, max_scroll);
            let (start, end, top_spacer, bottom_spacer) =
                self.heights
                    .visible_range(self.offset, viewport_h, OVERSCAN_PX);

            if top_spacer > 0.0 {
                body_inner = body_inner.child(div().w_full().h(px(top_spacer)).flex_shrink_0());
            }
            for idx in start..end {
                let node = &self.comments[idx];
                let row_el = self.render_comment_node(node, false, z, cx, &on_action);
                let rec = self.heights.recorder(idx);
                body_inner = body_inner.child(MeasureHeight::new(row_el, rec));
            }
            if bottom_spacer > 0.0 {
                body_inner = body_inner.child(div().w_full().h(px(bottom_spacer)).flex_shrink_0());
            }

            if self.loading_more || self.next_continuation.is_some() {
                let (label, enabled) = if self.loading_more {
                    ("Loading...", false)
                } else if self.load_more_failed {
                    ("Retry loading more", true)
                } else {
                    ("Load more comments", true)
                };
                let on_more = Rc::clone(&on_action);
                let mut btn = div()
                    .id("yt-load-more")
                    .mt(px(10.0))
                    .w_full()
                    .h(px(z.s(36.0)))
                    .rounded(px(8.0))
                    .bg(rgb(YT_SURFACE))
                    .border_1()
                    .border_color(rgb(YT_BORDER))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(z.px(14.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(if enabled { YT_TEXT } else { YT_MUTED }))
                    .child(label);
                if enabled {
                    btn = btn.cursor(CursorStyle::PointingHand).on_click(cx.listener(
                        move |this, _, window, cx| {
                            on_more(this, CommentUiAction::LoadMoreComments, window, cx);
                        },
                    ));
                }
                body_inner = body_inner.child(btn);
            }
        }

        let total_h = self.heights.total();
        self.scroll.set_offset(point(px(0.0), px(-self.offset)));

        let mut body_wrap = div().relative().flex_1().min_h_0().w_full().child(
            div()
                .id(ElementId::Name(
                    format!("yt-scroll-{}", self.video_id).into(),
                ))
                .size_full()
                .overflow_y_scroll()
                .track_scroll(&self.scroll)
                .child(body_inner),
        );

        if let Some(bar) = scrollbar_track(self.offset, viewport_h, total_h, REPLAY_SCROLLBAR_THUMB)
        {
            body_wrap = body_wrap.child(bar);
        }

        if let Some((msg, _)) = &self.toast {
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
                            .px(px(12.0))
                            .py(px(6.0))
                            .rounded(px(16.0))
                            .bg(rgb(YT_TOAST_BG))
                            .border_1()
                            .border_color(rgb(YT_TOAST_BORDER))
                            .text_size(z.px(13.5))
                            .text_color(rgb(0xffffff))
                            .child(msg.clone()),
                    ),
            );
        }

        div()
            .size_full()
            .bg(rgb(YT_BG))
            .flex()
            .flex_col()
            .font_family(theme::FONT_FAMILY)
            .text_size(z.yt_body())
            .line_height(z.yt_line_height())
            .text_color(rgb(YT_TEXT))
            .child(header)
            .child(body_wrap)
    }

    fn render_comment_node<V: 'static>(
        &self,
        comment: &CommentNode,
        is_reply: bool,
        z: ZoomMetrics,
        cx: &mut Context<V>,
        on_action: &Rc<dyn Fn(&mut V, CommentUiAction, &mut Window, &mut Context<V>)>,
    ) -> Div {
        let avatar_sz = if is_reply {
            z.yt_reply_avatar()
        } else {
            z.yt_avatar()
        };
        let avatar_el =
            if let Some(AvatarState::Loaded(img_data)) = self.avatars.get(&comment.avatar) {
                div()
                    .flex_shrink_0()
                    .w(px(avatar_sz))
                    .h(px(avatar_sz))
                    .rounded_full()
                    .overflow_hidden()
                    .bg(rgb(YT_CHIP))
                    .child(
                        img(Arc::clone(img_data))
                            .w(px(avatar_sz))
                            .h(px(avatar_sz))
                            .object_fit(ObjectFit::Cover),
                    )
            } else {
                div()
                    .flex_shrink_0()
                    .w(px(avatar_sz))
                    .h(px(avatar_sz))
                    .rounded_full()
                    .bg(rgb(YT_CHIP))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(avatar_sz * 0.44))
                    .text_color(rgb(YT_MUTED))
                    .child(author_initial(&comment.author))
            };

        let mut head = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(6.0))
            .min_h(z.px(21.0));
        if comment.is_creator {
            head = head.child(
                div()
                    .bg(rgb(YT_CREATOR_BG))
                    .rounded(px(10.0))
                    .px(px(6.0))
                    .py(px(1.0))
                    .text_size(z.yt_author())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(0xffffff))
                    .child(comment.author.clone()),
            );
        } else {
            head = head.child(
                div()
                    .text_size(z.yt_author())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(YT_TEXT))
                    .child(comment.author.clone()),
            );
        }
        if !comment.published_time.is_empty() {
            head = head.child(
                div()
                    .text_size(z.yt_meta())
                    .text_color(rgb(YT_MUTED))
                    .child(comment.published_time.clone()),
            );
        }
        if comment.is_pinned {
            head = head.child(
                div()
                    .bg(rgb(YT_CHIP))
                    .rounded(px(4.0))
                    .px(px(5.0))
                    .py(px(1.0))
                    .text_size(z.yt_badge())
                    .text_color(rgb(YT_MUTED))
                    .child("Pinned"),
            );
        }
        if comment.is_hearted {
            head = head.child(
                div()
                    .bg(rgb(YT_CHIP))
                    .rounded(px(4.0))
                    .px(px(5.0))
                    .py(px(1.0))
                    .text_size(z.yt_badge())
                    .text_color(rgb(YT_HEART))
                    .child("♥"),
            );
        }

        let display_text = match &comment.translation {
            TranslationState::Translated {
                text,
                showing_english: true,
            } => text.clone(),
            _ => comment.text.clone(),
        };
        let (highlights, links) = build_timestamp_highlights(&display_text, !self.ipc.is_empty());
        let cb_seek = Rc::clone(on_action);
        let seek_cb = Rc::new(
            move |seconds: u64, label: String, _w: &mut Window, _cx: &mut gpui::App| {
                let _ = (&cb_seek, seconds, label);
            },
        );
        let _ = seek_cb;
        let ipc_for_seek = self.ipc.clone();
        let seek_tx = self.tx.clone();
        let seek_cb = Rc::new(
            move |seconds: u64, label: String, _w: &mut Window, _cx: &mut gpui::App| {
                if !ipc_for_seek.is_empty() {
                    crate::ipc::mpv(
                        &ipc_for_seek,
                        serde_json::json!(["seek", seconds, "absolute"]),
                    );
                    let _ = seek_tx.try_send(CommentEvent::Seeked(label));
                }
            },
        );

        let mut body_text = SelectableText::new(
            ElementId::Name(format!("yt-body-{}", comment.uid).into()),
            comment.uid,
            display_text,
            self.selection.clone(),
            0x3ea6ff44,
        )
        .with_highlights(highlights);
        if !links.is_empty() {
            body_text = body_text.with_links(links, seek_cb);
        }

        let mut col = div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .child(head)
            .child(div().mt(px(2.0)).child(body_text));

        let has_replies = !is_reply && comment.reply_token.is_some() && comment.reply_count > 0;
        if !comment.likes.is_empty() || comment.can_translate || has_replies {
            let mut footer = div()
                .mt(px(4.0))
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(12.0));
            if !comment.likes.is_empty() {
                footer = footer.child(
                    div()
                        .text_size(z.yt_meta())
                        .text_color(rgb(YT_MUTED))
                        .child(comment.likes.clone()),
                );
            }
            if comment.can_translate {
                let (label, enabled) = match &comment.translation {
                    TranslationState::Original => ("Translate to English", true),
                    TranslationState::Loading => ("Translating...", false),
                    TranslationState::Translated {
                        showing_english: true,
                        ..
                    } => ("Show original", true),
                    TranslationState::Translated {
                        showing_english: false,
                        ..
                    } => ("Show English", true),
                    TranslationState::Failed => ("Retry translation", true),
                };
                let uid = comment.uid;
                let cb = Rc::clone(on_action);
                let mut btn = div()
                    .id(ElementId::Name(format!("yt-tr-{uid}").into()))
                    .text_size(z.px(13.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(if enabled { YT_ACCENT } else { YT_MUTED }))
                    .child(label);
                if enabled {
                    btn = btn.cursor(CursorStyle::PointingHand).on_click(cx.listener(
                        move |this, _, window, cx| {
                            cb(this, CommentUiAction::TranslateOrToggle(uid), window, cx);
                        },
                    ));
                }
                footer = footer.child(btn);
            }
            if has_replies {
                let (label, enabled) = if comment.replies.loading {
                    ("Loading replies...".to_owned(), false)
                } else if comment.replies.loaded && comment.replies.expanded {
                    ("Hide replies".to_owned(), true)
                } else if comment.replies.failed && !comment.replies.loaded {
                    ("Failed to load replies".to_owned(), true)
                } else {
                    (comment.reply_label.clone(), true)
                };
                let uid = comment.uid;
                let cb = Rc::clone(on_action);
                let mut btn = div()
                    .id(ElementId::Name(format!("yt-rep-{uid}").into()))
                    .text_size(z.px(13.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(if enabled { YT_ACCENT } else { YT_MUTED }))
                    .child(label);
                if enabled {
                    btn = btn.cursor(CursorStyle::PointingHand).on_click(cx.listener(
                        move |this, _, window, cx| {
                            cb(this, CommentUiAction::ToggleReplies(uid), window, cx);
                        },
                    ));
                }
                footer = footer.child(btn);
            }
            col = col.child(footer);
        }

        if !is_reply && comment.replies.loaded && comment.replies.expanded {
            let mut rep_box = div()
                .mt(px(6.0))
                .pl(px(12.0))
                .border_l_2()
                .border_color(rgb(YT_BORDER))
                .flex()
                .flex_col();
            if comment.replies.items.is_empty() {
                rep_box = rep_box.child(
                    div()
                        .text_size(z.px(13.5))
                        .text_color(rgb(YT_MUTED))
                        .child("No replies"),
                );
            } else {
                for reply in &comment.replies.items {
                    rep_box =
                        rep_box.child(self.render_comment_node(reply, true, z, cx, on_action));
                }
            }
            if comment.replies.loading_more || comment.replies.next_continuation.is_some() {
                let (label, enabled) = if comment.replies.loading_more {
                    ("Loading more replies...", false)
                } else if comment.replies.load_more_failed {
                    ("Retry loading replies", true)
                } else {
                    ("Load more replies", true)
                };
                let uid = comment.uid;
                let cb = Rc::clone(on_action);
                let mut btn = div()
                    .id(ElementId::Name(format!("yt-more-rep-{uid}").into()))
                    .mt(px(4.0))
                    .text_size(z.px(13.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(if enabled { YT_ACCENT } else { YT_MUTED }))
                    .child(label);
                if enabled {
                    btn = btn.cursor(CursorStyle::PointingHand).on_click(cx.listener(
                        move |this, _, window, cx| {
                            cb(this, CommentUiAction::LoadMoreReplies(uid), window, cx);
                        },
                    ));
                }
                rep_box = rep_box.child(btn);
            }
            col = col.child(rep_box);
        }

        let v_pad = if is_reply { 5.0 } else { 8.0 };
        let mut outer = div().w_full().flex().flex_col().child(
            div()
                .w_full()
                .py(px(v_pad * z.scale))
                .flex()
                .flex_row()
                .items_start()
                .gap(px(8.0 * z.scale))
                .child(avatar_el)
                .child(col),
        );
        if !is_reply {
            outer = outer.child(div().w_full().h(px(1.0)).bg(rgb(YT_DIVIDER)));
        }
        outer
    }
}

pub enum CommentUiAction {
    SwitchSort(SortMode),
    RetryInitial,
    LoadMoreComments,
    TranslateOrToggle(u64),
    ToggleReplies(u64),
    LoadMoreReplies(u64),
}

fn sort_pill(
    id: impl Into<ElementId>,
    label: &'static str,
    active: bool,
    z: ZoomMetrics,
) -> gpui::Stateful<Div> {
    let (bg, fg) = if active {
        (YT_CHIP_ACTIVE, YT_CHIP_ACTIVE_TEXT)
    } else {
        (YT_CHIP, YT_TEXT)
    };
    div()
        .id(id)
        .px(px(12.0))
        .h(px(z.s(26.0)))
        .rounded(px(12.0))
        .bg(rgb(bg))
        .flex()
        .items_center()
        .justify_center()
        .text_size(z.px(12.5))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(fg))
        .cursor(CursorStyle::PointingHand)
        .child(label)
}

fn fetch_comments_page(
    client: &reqwest::blocking::Client,
    url: &str,
) -> Result<CommentsPage, String> {
    let resp = client
        .get(url)
        .header("X-MPV-Bridge", "1")
        .timeout(Duration::from_secs(25))
        .send()
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let bytes = resp.bytes().map_err(|e| e.to_string())?;
    let val: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if !status.is_success() || !ok {
        let msg = val
            .get("error")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        return Err(msg);
    }
    let title = non_empty_str(val.get("title"));
    let channel = non_empty_str(val.get("channel"));
    let next_continuation = non_empty_str(val.get("nextContinuation"));
    let mut sort_tokens = Vec::new();
    if let Some(arr) = val.get("sortTokens").and_then(Value::as_array) {
        for item in arr {
            if let (Some(label), Some(token)) = (
                non_empty_str(item.get("label")),
                non_empty_str(item.get("token")),
            ) {
                sort_tokens.push((label, token));
            }
        }
    }
    let mut comments = Vec::new();
    if let Some(arr) = val.get("comments").and_then(Value::as_array) {
        for item in arr {
            comments.push(parse_comment(item));
        }
    }
    Ok(CommentsPage {
        title,
        channel,
        comments,
        next_continuation,
        sort_tokens,
    })
}

fn parse_comment(v: &Value) -> RawComment {
    RawComment {
        author: non_empty_str(v.get("author")).unwrap_or_else(|| "Unknown".to_owned()),
        avatar: v
            .get("avatar")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        text: v
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        published_time: v
            .get("publishedTime")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        likes: v
            .get("likes")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        reply_count: json_usize(v.get("replyCount")),
        is_pinned: v.get("isPinned").and_then(Value::as_bool).unwrap_or(false),
        is_hearted: v.get("isHearted").and_then(Value::as_bool).unwrap_or(false),
        is_creator: v.get("isCreator").and_then(Value::as_bool).unwrap_or(false),
        reply_token: non_empty_str(v.get("replyToken")),
        can_translate: v
            .get("canTranslate")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

fn fetch_translation(
    client: &reqwest::blocking::Client,
    base: &str,
    text: &str,
) -> Result<String, ()> {
    if text.trim().is_empty() {
        return Err(());
    }
    let payload = serde_json::json!({ "text": text }).to_string().into_bytes();
    if payload.is_empty() || payload.len() > MAX_TRANSLATE_BODY_BYTES {
        return Err(());
    }
    let url = format!("{base}/yt/comments/translate");
    let resp = client
        .post(&url)
        .header("Origin", base)
        .header("Content-Type", "application/json")
        .body(payload)
        .timeout(Duration::from_secs(65))
        .send()
        .map_err(|_| ())?;
    if !resp.status().is_success() {
        return Err(());
    }
    let val: Value = resp.json().map_err(|_| ())?;
    if val.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(());
    }
    non_empty_str(val.get("translation")).ok_or(())
}

fn fetch_avatar_image(client: &reqwest::blocking::Client, url: &str) -> Option<Arc<RenderImage>> {
    let resp = client
        .get(url)
        .timeout(Duration::from_secs(10))
        .send()
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if resp
        .content_length()
        .is_some_and(|l| l as usize > MAX_AVATAR_BYTES)
    {
        return None;
    }
    let bytes = resp.bytes().ok()?;
    if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
        return None;
    }
    const SIZE: u32 = 64;
    let mut rgba_img = image::load_from_memory(&bytes)
        .ok()?
        .resize_to_fill(SIZE, SIZE, image::imageops::FilterType::Triangle)
        .to_rgba8();
    // Apply smooth antialiased circular alpha mask.
    let center = (SIZE as f32 - 1.0) * 0.5;
    let radius = SIZE as f32 * 0.5;
    for (y, row) in rgba_img.chunks_exact_mut((SIZE * 4) as usize).enumerate() {
        let dy = y as f32 - center;
        for (x, px) in row.chunks_exact_mut(4).enumerate() {
            let dx = x as f32 - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let cov = (radius - dist).clamp(0.0, 1.0);
            px[3] = (px[3] as f32 * cov).round() as u8;
            // Convert RGBA -> BGRA for GPUI RenderImage.
            px.swap(0, 2);
        }
    }
    Some(Arc::new(RenderImage::new([Frame::new(rgba_img)])))
}

fn is_allowed_avatar_url(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| {
        u.scheme() == "https"
            && u.port().is_none()
            && u.host_str().is_some_and(|h| {
                h.ends_with(".ggpht.com")
                    || h.ends_with(".googleusercontent.com")
                    || h.ends_with(".ytimg.com")
            })
    })
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn json_usize(v: Option<&Value>) -> usize {
    let Some(v) = v else {
        return 0;
    };
    if let Some(n) = v.as_u64() {
        return n as usize;
    }
    if let Some(n) = v.as_i64() {
        return n.max(0) as usize;
    }
    if let Some(n) = v.as_f64() {
        return if n.is_finite() && n > 0.0 {
            n as usize
        } else {
            0
        };
    }
    v.as_str()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(0)
}

fn encode_query_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0F) as usize] as char);
            }
        }
    }
    out
}

fn author_initial(author: &str) -> String {
    author
        .trim_start_matches('@')
        .chars()
        .find(|c| c.is_alphanumeric())
        .or_else(|| author.chars().next())
        .map(|c| c.to_uppercase().to_string())
        .unwrap_or_else(|| "?".to_owned())
}

pub fn build_timestamp_highlights(
    text: &str,
    can_seek: bool,
) -> (
    Vec<(std::ops::Range<usize>, HighlightStyle)>,
    Vec<ClickableRange>,
) {
    if !can_seek || !text.contains(':') {
        return (Vec::new(), Vec::new());
    }
    let bytes = text.as_bytes();
    let mut highlights = Vec::new();
    let mut links = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let left_ok = i == 0
                || (!bytes[i - 1].is_ascii_alphanumeric()
                    && bytes[i - 1] != b'_'
                    && bytes[i - 1] != b':');
            if left_ok {
                if let Some((end, seconds)) = match_timestamp_at(bytes, i) {
                    let style = HighlightStyle {
                        color: Some(rgb(YT_ACCENT).into()),
                        font_weight: Some(FontWeight::SEMIBOLD),
                        background_color: Some(rgba(YT_TS_BG).into()),
                        ..Default::default()
                    };
                    highlights.push((i..end, style));
                    links.push(ClickableRange {
                        range: i..end,
                        seconds,
                        label: text[i..end].to_owned(),
                    });
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }
    (highlights, links)
}

fn match_timestamp_at(bytes: &[u8], start: usize) -> Option<(usize, u64)> {
    let (d1, pos) = parse_1_or_2_digits(bytes, start)?;
    if bytes.get(pos) != Some(&b':') {
        return None;
    }
    let pos2_start = pos + 1;
    let (d2, pos2_end) = parse_1_or_2_digits(bytes, pos2_start)?;
    let len2 = pos2_end - pos2_start;
    if bytes.get(pos2_end) == Some(&b':')
        && pos2_end + 3 <= bytes.len()
        && bytes[pos2_end + 1].is_ascii_digit()
        && bytes[pos2_end + 2].is_ascii_digit()
    {
        let end = pos2_end + 3;
        if right_boundary_ok(bytes, end) && d2 < 60 {
            let d3 =
                ((bytes[pos2_end + 1] - b'0') as u64) * 10 + ((bytes[pos2_end + 2] - b'0') as u64);
            if d3 < 60 {
                return Some((end, d1 * 3600 + d2 * 60 + d3));
            }
        }
    }
    if len2 == 2 && d2 < 60 && right_boundary_ok(bytes, pos2_end) {
        return Some((pos2_end, d1 * 60 + d2));
    }
    None
}

fn parse_1_or_2_digits(bytes: &[u8], start: usize) -> Option<(u64, usize)> {
    let first = *bytes.get(start)?;
    if !first.is_ascii_digit() {
        return None;
    }
    let mut val = (first - b'0') as u64;
    let mut pos = start + 1;
    if let Some(&second) = bytes.get(pos) {
        if second.is_ascii_digit() {
            val = val * 10 + (second - b'0') as u64;
            pos += 1;
        }
    }
    Some((val, pos))
}

fn right_boundary_ok(bytes: &[u8], end: usize) -> bool {
    if end == bytes.len() {
        return true;
    }
    let next = bytes[end];
    if next.is_ascii_alphanumeric() || next == b'_' {
        return false;
    }
    if next == b':' && matches!(bytes.get(end + 1), Some(b) if b.is_ascii_digit()) {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_timestamps_only() {
        let (_, links) = build_timestamp_highlights("Skip to 1:23 or 01:02:03, not 99:99", true);
        assert_eq!(links.len(), 2);
        assert_eq!(links[0].seconds, 83);
        assert_eq!(links[0].label, "1:23");
        assert_eq!(links[1].seconds, 3723);
        assert_eq!(links[1].label, "01:02:03");
    }

    #[test]
    fn url_allowlist_checks_youtube_hosts() {
        assert!(is_allowed_avatar_url("https://yt3.ggpht.com/abc=s88"));
        assert!(is_allowed_avatar_url(
            "https://lh3.googleusercontent.com/abc"
        ));
        assert!(!is_allowed_avatar_url("http://yt3.ggpht.com/abc"));
        assert!(!is_allowed_avatar_url("https://evil.example/a.png"));
    }

    #[test]
    fn loading_initial_tracks_initial_sort_and_retry_states() {
        let (tx, _rx) = smol::channel::unbounded();
        let mut c = Comments::new(
            String::new(),
            "YE7VzlLtp-4".to_owned(),
            String::new(),
            tx,
            SelectionManager::default(),
        );
        assert!(c.is_loading_initial());

        let seq = c.load_seq;
        c.handle_event(CommentEvent::CommentsPage {
            seq,
            append: false,
            result: Ok(CommentsPage {
                title: None,
                channel: None,
                comments: Vec::new(),
                next_continuation: None,
                sort_tokens: Vec::new(),
            }),
        });
        assert!(!c.is_loading_initial());

        c.switch_sort(SortMode::New);
        assert!(c.is_loading_initial());

        let seq = c.load_seq;
        c.handle_event(CommentEvent::CommentsPage {
            seq,
            append: false,
            result: Err("offline".to_owned()),
        });
        assert!(!c.is_loading_initial());

        c.retry_initial();
        assert!(c.is_loading_initial());
    }
}

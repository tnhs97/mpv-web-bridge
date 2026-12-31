#![windows_subsystem = "windows"]
mod chat_job;
mod chatterino;
mod comments;
mod emote_cache;
mod emotes;
mod frame_trace;
mod header;
mod ipc;
mod loading;
mod measure;
mod motion;
mod replay;
mod selectable_text;
mod settings;
mod theme;
mod trace;
mod vsync;
mod window;

use comments::{CommentEvent, CommentUiAction, Comments};
use gpui::{prelude::*, *};
use ipc::{Event, Notify};
use selectable_text::SelectionManager;
use settings::{step_zoom, Settings, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

actions!(mpv_host, [CopySelection, ZoomIn, ZoomOut, ZoomReset]);

enum WakeSignal {
    Emote,
    VBlank,
    AnimTimer,
}

struct Host {
    live_mode: bool,
    fallback: Option<(String, String)>,
    chat: Option<chatterino::Chat>,
    video: window::Video,
    key_policy: window::KeyPolicy,
    selection: SelectionManager,
    settings: Settings,
    base: String,
    ipc: String,
    generation: Arc<AtomicU64>,
    comment_tx: smol::channel::Sender<CommentEvent>,
    wake_tx: smol::channel::Sender<WakeSignal>,
    pacer: vsync::VBlankPacer,
    current_monitor: vsync::MonitorInfo,
    opening: bool,
    waiting: bool,
    visible: bool,
    fullscreen: bool,
    full_chat: bool,
    available: bool,
    dragging: Option<(bool, f32)>,
    comments: Option<Comments>,
    yt: String,
    pending_title: Option<String>,
    pending_drops: Vec<Arc<RenderImage>>,
    replay: replay::Replay,
    start: Instant,
    wheel: motion::Wheel,
    lines: f32,
    zoom_toast: Option<(u16, Instant)>,
    anim_task: Option<Task<()>>,
    focus_handle: FocusHandle,
    trace_enabled: bool,
    trace: trace::Run,
}

impl Host {
    fn new(
        window: &mut Window,
        cx: &mut Context<Self>,
        base: String,
        ipc: String,
        live: Option<(String, String)>,
    ) -> Self {
        let mut settings = Settings::load();
        let key_policy = window::KeyPolicy::default();
        let selection = SelectionManager::new(key_policy.has_selection.clone());
        let video = window::Video::new(window, key_policy.clone());
        let is_live = live.is_some();
        let chat = live.as_ref().and_then(|(channel, exe)| {
            chatterino::Chat::new(video.parent, exe.clone(), channel.clone()).ok()
        });

        let (ipc_tx, ipc_rx) = smol::channel::unbounded::<Event>();
        let (comment_tx, comment_rx) = smol::channel::unbounded::<CommentEvent>();
        let (wake_tx, wake_rx) = smol::channel::unbounded::<WakeSignal>();

        let generation = Arc::new(AtomicU64::new(0));
        let notify = Notify {
            tx: ipc_tx,
            generation: generation.clone(),
        };
        let sidebar = (!is_live).then(|| {
            let (tx, events) = mpsc::channel();
            let (url, id, sig) = (base.clone(), ipc.clone(), notify.clone());
            thread::spawn(move || ipc::follow(url, id, sig, events));
            tx
        });
        let (pipe_id, watch) = (ipc.clone(), notify.clone());
        thread::spawn(move || {
            let _ = ipc::observe(&pipe_id, &watch, sidebar);
            watch.send(Event::Exit);
        });

        let current_monitor =
            vsync::query_monitor(windows::Win32::Foundation::HWND(video.parent as _));
        let wake_for_pacer = wake_tx.clone();
        let pacer = vsync::VBlankPacer::new(current_monitor, move || {
            let _ = wake_for_pacer.try_send(WakeSignal::VBlank);
        });

        let cache_config =
            emote_cache::EmoteCacheConfig::from_settings_and_env(&settings.emote_cache);
        let mut replay =
            replay::Replay::with_cache_config(settings.times, selection.clone(), cache_config);
        let wake_for_emotes = wake_tx.clone();
        replay.set_emote_wake(Arc::new(move || {
            let _ = wake_for_emotes.try_send(WakeSignal::Emote);
        }));

        // Event-driven IPC receiver loop (zero polling).
        let ipc_rx_task = ipc_rx.clone();
        cx.spawn(async move |this, cx| {
            while let Ok(ev) = ipc_rx_task.recv().await {
                if this
                    .update(cx, |view, cx| {
                        view.handle_ipc_event(ev, cx);
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();

        // Event-driven YouTube comment worker receiver loop.
        let comment_rx_task = comment_rx.clone();
        cx.spawn(async move |this, cx| {
            while let Ok(ev) = comment_rx_task.recv().await {
                if this
                    .update(cx, |view, cx| {
                        if let Some(c) = &mut view.comments {
                            c.handle_event(ev);
                            cx.notify();
                        }
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();

        // Event-driven wake loop for emotes, vblank pacing, and coalesced timers.
        cx.spawn(async move |this, cx| {
            while let Ok(sig) = wake_rx.recv().await {
                if this
                    .update(cx, |view, cx| match sig {
                        WakeSignal::Emote => {
                            view.replay.emotes.drain();
                            cx.notify();
                        }
                        WakeSignal::VBlank => {
                            unsafe {
                                windows_sys::Win32::Graphics::Gdi::RedrawWindow(
                                    view.video.parent,
                                    std::ptr::null(),
                                    std::ptr::null_mut(),
                                    windows_sys::Win32::Graphics::Gdi::RDW_INVALIDATE,
                                );
                            }
                            cx.notify();
                        }
                        WakeSignal::AnimTimer => {
                            view.anim_task = None;
                            cx.notify();
                        }
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();

        // Live Chatterino health/attach check (only when live mode is active).
        if is_live {
            cx.spawn(async move |this, cx| loop {
                let delay = this
                    .read_with(cx, |v, _| {
                        if v.chat.as_ref().is_some_and(|c| c.ready()) {
                            Duration::from_millis(1200)
                        } else {
                            Duration::from_millis(250)
                        }
                    })
                    .unwrap_or(Duration::from_millis(1000));
                smol::Timer::after(delay).await;
                if this
                    .update(cx, |view, cx| {
                        if view.fallback.is_some() && view.chat.as_mut().is_none_or(|c| c.failed())
                        {
                            view.chat = None;
                            if let Some((channel, exe)) = view.fallback.take() {
                                use std::process::{Command, Stdio};
                                let _ = Command::new(exe)
                                    .args(["-c", &channel])
                                    .stdin(Stdio::null())
                                    .stdout(Stdio::null())
                                    .stderr(Stdio::null())
                                    .spawn();
                            }
                            view.available = false;
                            cx.notify();
                        }
                    })
                    .is_err()
                {
                    break;
                }
            })
            .detach();
        }

        let ipc_on_close = ipc.clone();
        window.on_window_should_close(cx, move |window, _| {
            if std::env::var_os("MPV_SCROLL_TRACE").is_none() {
                let mut s = Settings::load();
                let (b, maximized) = match window.window_bounds() {
                    WindowBounds::Maximized(b) => (b, true),
                    WindowBounds::Windowed(b) | WindowBounds::Fullscreen(b) => (b, false),
                };
                s.window_bounds = Some(settings::SavedBounds {
                    x: f32::from(b.origin.x),
                    y: f32::from(b.origin.y),
                    width: f32::from(b.size.width),
                    height: f32::from(b.size.height),
                    maximized,
                });
                s.save();
            }
            ipc::mpv(&ipc_on_close, serde_json::json!(["quit"]));
            true
        });

        let mut lines = 0u32;
        unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::*;
            SystemParametersInfoW(
                SPI_GETWHEELSCROLLLINES,
                0,
                (&mut lines as *mut u32).cast(),
                0,
            );
        }

        // Clamp saved width safely.
        settings.width = settings.width.clamp(232.0, 800.0);
        let visible = settings.sidebar;

        // Ensure sidebar focus handle receives Ctrl+C and zoom shortcuts initially.
        let focus_handle = cx.focus_handle();
        if !background_benchmark() {
            window.focus(&focus_handle, cx);
        }

        Self {
            live_mode: is_live,
            fallback: live,
            chat,
            video,
            key_policy,
            selection,
            settings,
            base,
            ipc,
            generation,
            comment_tx,
            wake_tx,
            pacer,
            current_monitor,
            opening: true,
            waiting: true,
            visible,
            fullscreen: false,
            full_chat: false,
            available: true,
            dragging: None,
            comments: None,
            yt: String::new(),
            pending_title: None,
            pending_drops: Vec::new(),
            replay,
            start: Instant::now(),
            wheel: motion::Wheel::default(),
            lines: lines.max(1) as f32,
            zoom_toast: None,
            anim_task: None,
            focus_handle,
            trace_enabled: std::env::var_os("MPV_SCROLL_TRACE").is_some(),
            trace: trace::Run::default(),
        }
    }

    fn handle_ipc_event(&mut self, event: Event, cx: &mut Context<Self>) {
        match event {
            Event::Opening => {
                self.opening = true;
                self.waiting = true;
                if !self.live_mode {
                    self.available = true;
                }
                self.wheel = motion::Wheel::default();
            }
            Event::Ready => self.opening = false,
            Event::Exit => {
                self.replay.emotes.write_diag_if_enabled();
                self.save_settings();
                cx.quit();
                return;
            }
            Event::Property(v) => {
                let d = &v["data"];
                match v["name"].as_str().unwrap_or_default() {
                    "fullscreen" => {
                        self.fullscreen = d == true;
                    }
                    "ontop" => self.video.set_always_on_top(d == true),
                    "media-title" => {
                        if let Some(title) = d.as_str() {
                            self.pending_title = Some(format!("{title} — mpv"));
                        }
                    }
                    "user-data/host/sidebar" if d.is_number() => {
                        if self.fullscreen {
                            self.full_chat = !self.full_chat;
                        } else {
                            self.visible = !self.visible;
                            self.settings.sidebar = self.visible;
                            self.save_settings();
                        }
                    }
                    _ => {}
                }
            }
            Event::State(gen, v) => {
                if gen != self.generation.load(Ordering::SeqCst) {
                    return;
                }
                self.waiting = false;
                let yt = v["videoId"].as_str().unwrap_or_default();
                self.available = !yt.is_empty() || v["site"].is_string();
                if self.yt != yt {
                    if let Some(mut old) = self.comments.take() {
                        old.release_all_images();
                        self.pending_drops.extend(old.drain_dropped_images());
                    }
                    self.selection.clear();
                    self.yt = yt.to_owned();
                    self.comments = (!yt.is_empty()).then(|| {
                        Comments::new(
                            self.base.clone(),
                            self.yt.clone(),
                            self.ipc.clone(),
                            self.comment_tx.clone(),
                            self.selection.clone(),
                        )
                    });
                }
                self.replay.update(v);
            }
            Event::Catalog(id, v) => {
                self.replay.catalog(id, v);
            }
        }
        cx.notify();
    }

    fn save_settings(&mut self) {
        self.settings.sidebar = self.visible;
        self.settings.times = self.replay.times;
        self.settings.save();
    }

    fn active_zoom(&self) -> u16 {
        if self.comments.is_some() {
            self.settings.comments_zoom
        } else {
            self.settings.replay_zoom
        }
    }

    fn apply_zoom(&mut self, next: u16, cx: &mut Context<Self>) {
        let clamped = settings::clamp_zoom(next);
        if let Some(c) = &mut self.comments {
            if self.settings.comments_zoom == clamped {
                return;
            }
            self.settings.comments_zoom = clamped;
            c.on_zoom_changed(clamped);
        } else {
            if self.settings.replay_zoom == clamped {
                return;
            }
            self.settings.replay_zoom = clamped;
            self.replay.on_zoom_changed(clamped);
        }
        self.zoom_toast = Some((clamped, Instant::now() + Duration::from_millis(1500)));
        self.settings.save();
        self.schedule_wake(Duration::from_millis(1550), cx);
        cx.notify();
    }

    fn schedule_wake(&mut self, delay: Duration, cx: &mut Context<Self>) {
        if self.anim_task.is_some() {
            return;
        }
        let tx = self.wake_tx.clone();
        self.anim_task = Some(cx.spawn(async move |_this, _cx| {
            smol::Timer::after(delay).await;
            let _ = tx.try_send(WakeSignal::AnimTimer);
        }));
    }

    fn handle_scroll_event(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        if event.modifiers.control {
            let n = match event.delta {
                ScrollDelta::Lines(p) => p.y / self.lines,
                ScrollDelta::Pixels(p) => f32::from(p.y) / motion::NOTCH,
            };
            if n != 0.0 {
                let steps = if n > 0.0 { 1 } else { -1 };
                self.apply_zoom(step_zoom(self.active_zoom(), steps), cx);
                cx.stop_propagation();
            }
            return;
        }
        let n = match event.delta {
            ScrollDelta::Lines(p) => p.y / self.lines,
            ScrollDelta::Pixels(p) => f32::from(p.y) / motion::NOTCH,
        };
        if n != 0.0 {
            self.trace.input(n);
            self.wheel
                .push(self.start.elapsed().as_secs_f64(), n * motion::NOTCH);
            cx.stop_propagation();
            cx.notify();
        }
    }

    fn on_comment_action(
        &mut self,
        action: CommentUiAction,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(c) = &mut self.comments {
            match action {
                CommentUiAction::SwitchSort(s) => c.switch_sort(s),
                CommentUiAction::RetryInitial => c.retry_initial(),
                CommentUiAction::LoadMoreComments => c.load_more(),
                CommentUiAction::TranslateOrToggle(uid) => c.translate_or_toggle(uid),
                CommentUiAction::ToggleReplies(uid) => c.toggle_replies(uid),
                CommentUiAction::LoadMoreReplies(uid) => c.load_more_replies(uid),
            }
            cx.notify();
        }
    }

    fn update_monitor_if_changed(&mut self) {
        let m = vsync::query_monitor(windows::Win32::Foundation::HWND(self.video.parent as _));
        if m.handle != self.current_monitor.handle || m.hz != self.current_monitor.hz {
            self.current_monitor = m;
            self.pacer.set_monitor(m);
        }
    }
}

impl Render for Host {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let render_start = Instant::now();
        self.update_monitor_if_changed();

        // Apply fullscreen and media-title updates from mpv properties.
        if !background_benchmark() && w.is_fullscreen() != self.fullscreen {
            w.toggle_fullscreen();
        }
        if let Some(title) = self.pending_title.take() {
            w.set_window_title(&title);
        }
        // Flush deferred GPU image drops to prevent VRAM growth.
        self.replay.emotes.drain();
        let mut drops = std::mem::take(&mut self.pending_drops);
        drops.extend(self.replay.drain_dropped_images());
        if let Some(c) = &mut self.comments {
            drops.extend(c.drain_dropped_images());
        }
        for img in drops {
            let _ = w.drop_image(img);
        }

        let size = w.viewport_size();
        let (width, height) = (f32::from(size.width), f32::from(size.height));
        let portrait = height > width;
        let scale = w.scale_factor();
        let sidebar_shown = self.available
            && if self.fullscreen {
                self.full_chat
            } else {
                self.visible
            };
        let is_live = self.chat.is_some();

        self.key_policy
            .sidebar_zoom_active
            .store(sidebar_shown && !is_live, Ordering::Relaxed);

        let span = if portrait { height } else { width };
        let limits = if portrait {
            150.0..=(span * 0.76).max(150.0)
        } else {
            232.0..=(span * 0.55).clamp(235.0, 800.0)
        };
        let sidebar_size = if sidebar_shown {
            let raw = if portrait {
                if self.settings.portrait_ratio > 0.0 {
                    span * self.settings.portrait_ratio
                } else {
                    span - width * 9.0 / 16.0
                }
            } else {
                self.settings.width
            };
            raw.clamp(*limits.start(), *limits.end())
        } else {
            0.0
        };

        let (vw, vh) = if !sidebar_shown {
            (width, height)
        } else if portrait {
            (width, (height - sidebar_size).max(1.0))
        } else {
            ((width - sidebar_size).max(1.0), height)
        };

        self.video.resize(vw, vh, scale);
        self.video.show(!self.opening);

        let chat_rect = if sidebar_shown && is_live {
            Some(window::chat_bounds(width, height, vw, vh, portrait, scale))
        } else {
            None
        };
        if let Some(chat) = &mut self.chat {
            chat.layout(chat_rect);
        }

        // Advance smooth scroll wheel motion.
        let elapsed = self.start.elapsed();
        let delta = self.wheel.advance(elapsed.as_secs_f64());
        let sh = if portrait { sidebar_size } else { height };
        let sw = if portrait { width } else { sidebar_size };

        if delta != 0.0 && sidebar_shown && !is_live {
            if let Some(c) = &mut self.comments {
                c.apply_wheel_delta(delta, sh);
            } else {
                self.replay.apply_wheel_delta(delta, sh);
            }
        }

        if self.wheel.active() {
            if self.current_monitor.needs_custom_pacing() {
                self.pacer.request_tick();
            } else {
                w.request_animation_frame();
            }
        }

        let sidebar_loading = self.waiting
            || self
                .comments
                .as_ref()
                .is_some_and(|c| c.is_loading_initial());
        let mut min_next_delay_ms: Option<u64> = None;
        if self.opening {
            min_next_delay_ms = Some(33);
        } else if sidebar_shown && sidebar_loading && !is_live {
            min_next_delay_ms = Some(40);
        }

        let mut root = div()
            .size_full()
            .relative()
            .track_focus(&self.focus_handle)
            .bg(rgb(0x090a0e))
            .on_action(cx.listener(|this, _: &CopySelection, _, cx| {
                if let Some(text) = this.selection.selected_text() {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                }
            }))
            .on_action(cx.listener(|this, _: &ZoomIn, _, cx| {
                if !this.live_mode {
                    this.apply_zoom(step_zoom(this.active_zoom(), 1), cx);
                }
            }))
            .on_action(cx.listener(|this, _: &ZoomOut, _, cx| {
                if !this.live_mode {
                    this.apply_zoom(step_zoom(this.active_zoom(), -1), cx);
                }
            }))
            .on_action(cx.listener(|this, _: &ZoomReset, _, cx| {
                if !this.live_mode {
                    this.apply_zoom(settings::DEFAULT_ZOOM, cx);
                }
            }))
            .on_mouse_move(cx.listener(move |this, ev: &MouseMoveEvent, _, cx| {
                if let Some((orient, inset)) = this.dragging {
                    if orient == portrait {
                        let dist = if portrait {
                            height - f32::from(ev.position.y)
                        } else {
                            width - f32::from(ev.position.x)
                        };
                        let next = (dist + inset).clamp(*limits.start(), *limits.end());
                        if portrait {
                            this.settings.portrait_ratio = next / span;
                        } else {
                            this.settings.width = next;
                        }
                        cx.notify();
                    }
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _, _, _| {
                    if this.dragging.take().is_some() {
                        this.save_settings();
                    }
                }),
            );

        if self.opening {
            root = root.child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .w(px(vw))
                    .h(px(vh))
                    .child(loading::video_spinner(elapsed.as_secs_f32())),
            );
        }

        if sidebar_shown {
            let panel_x = if portrait { 0.0 } else { vw };
            let panel_y = if portrait { vh } else { 0.0 };
            let mut panel_wrap = div()
                .absolute()
                .left(px(panel_x))
                .top(px(panel_y))
                .w(px(sw))
                .h(px(sh))
                .on_scroll(cx.listener(Self::handle_scroll_event));

            if is_live {
                // Chatterino renders directly into its own child HWND.
                panel_wrap = panel_wrap.bg(rgb(theme::REPLAY_BG));
            } else if sidebar_loading {
                let bg = if self.comments.is_some() {
                    theme::YT_BG
                } else {
                    theme::REPLAY_BG
                };
                panel_wrap = panel_wrap
                    .bg(rgb(bg))
                    .child(loading::sidebar_skeleton(elapsed.as_secs_f32()));
            } else if let Some(comments) = &mut self.comments {
                let zoom = self.settings.comments_zoom;
                let view = comments.render_panel(sw, sh, scale, zoom, cx, Self::on_comment_action);
                panel_wrap = panel_wrap.child(view);
            } else {
                let zoom = self.settings.replay_zoom;
                let (view, emote_delay) = self.replay.render_panel(
                    sw,
                    sh,
                    scale,
                    zoom,
                    elapsed.as_millis() as u64,
                    cx,
                    |this, _, cx| {
                        this.replay.times = !this.replay.times;
                        this.save_settings();
                        cx.notify();
                    },
                    |this, _, cx| {
                        this.replay.jump_to_latest();
                        cx.notify();
                    },
                );
                if let Some(ms) = emote_delay {
                    let min_ms = self.current_monitor.interval.as_millis().max(16) as u64;
                    let clamped = ms.max(min_ms);
                    min_next_delay_ms = Some(min_next_delay_ms.map_or(clamped, |p| p.min(clamped)));
                }
                panel_wrap = panel_wrap.child(view);
            }

            // Zoom percentage indicator pill (1.5s temporary toast).
            if let Some((pct, until)) = self.zoom_toast {
                if Instant::now() < until {
                    panel_wrap = panel_wrap.child(
                        div()
                            .id("zoom-toast")
                            .absolute()
                            .top(px(8.0))
                            .right(px(12.0))
                            .px(px(9.0))
                            .py(px(3.0))
                            .rounded(px(10.0))
                            .bg(rgba(0x1f1f26ee))
                            .border_1()
                            .border_color(rgb(0x4a4a55))
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(0xffffff))
                            .cursor(CursorStyle::PointingHand)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.apply_zoom(settings::DEFAULT_ZOOM, cx);
                            }))
                            .child(format!("{pct}%")),
                    );
                } else {
                    self.zoom_toast = None;
                }
            }

            // 3px draggable divider positioned directly on root so child HWNDs
            // (mpv and Chatterino) cannot obscure it.
            let div_highlight = self.dragging.is_some();
            let gap = 3.0 / scale;
            let divider = div()
                .id("sidebar-divider")
                .absolute()
                .when(portrait, |d| {
                    let top = if is_live { vh } else { vh - 3.0 };
                    let h = if is_live { gap } else { 6.0 };
                    d.top(px(top))
                        .left_0()
                        .w_full()
                        .h(px(h))
                        .cursor(CursorStyle::ResizeUpDown)
                })
                .when(!portrait, |d| {
                    let left = if is_live { vw } else { vw - 3.0 };
                    let w = if is_live { gap } else { 6.0 };
                    d.left(px(left))
                        .top_0()
                        .h_full()
                        .w(px(w))
                        .cursor(CursorStyle::ResizeLeftRight)
                })
                .when(div_highlight, |d| d.bg(rgb(theme::DIVIDER_HIGHLIGHT)))
                .hover(|s| s.bg(rgb(theme::DIVIDER_HIGHLIGHT)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, _, _| {
                        let dist = if portrait {
                            height - f32::from(ev.position.y)
                        } else {
                            width - f32::from(ev.position.x)
                        };
                        this.dragging = Some((portrait, sidebar_size - dist));
                    }),
                );

            root = root.child(panel_wrap).child(divider);
        }

        if let Some(delay_ms) = min_next_delay_ms {
            if !self.wheel.active() {
                self.schedule_wake(Duration::from_millis(delay_ms), cx);
            }
        }

        let (count, y) = self
            .comments
            .as_ref()
            .map_or_else(|| self.replay.metrics(), |c| c.metrics());
        if self
            .trace
            .record(render_start, !self.opening, count, y, sw - 24.0, sh - 24.0)
        {
            self.replay.emotes.write_diag_if_enabled();
        }
        if self.trace_enabled && !self.opening && count >= 5 && !self.wheel.active() {
            self.schedule_wake(Duration::from_millis(100), cx);
        }

        root
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let first_arg = args.next().unwrap_or_default();
    if first_arg == "--cache-stats" {
        let settings = Settings::load();
        let cfg = emote_cache::EmoteCacheConfig::from_settings_and_env(&settings.emote_cache);
        let info = emote_cache::DiskEmoteCache::inspect_disk_cache(&cfg);
        if let Ok(text) = serde_json::to_string_pretty(&info) {
            println!("{text}");
        }
        return;
    }
    if first_arg == "--clear-cache" {
        let settings = Settings::load();
        let cfg = emote_cache::EmoteCacheConfig::from_settings_and_env(&settings.emote_cache);
        match emote_cache::DiskEmoteCache::clear_native_cache(&cfg) {
            Ok(report) => {
                if let Ok(text) = serde_json::to_string_pretty(&report) {
                    println!("{text}");
                }
            }
            Err(err) => {
                eprintln!("{err}");
                std::process::exit(1);
            }
        }
        return;
    }
    // A legacy host expects a numeric port first and cannot open a window
    // with this protocol. Require both signals before creating a benchmark UI.
    let background = background_benchmark();
    let port = if first_arg == std::hint::black_box("--background-benchmark-v1") {
        assert!(background);
        args.next().unwrap()
    } else {
        assert!(!background);
        first_arg
    }
    .parse::<u16>()
    .unwrap();
    let id = args.next().unwrap();
    let live = args.next().map(|flag| {
        assert!(!background);
        assert_eq!(flag, "--twitch");
        let channel = args.next().unwrap();
        assert!(
            (1..=25).contains(&channel.len())
                && channel
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        );
        (channel, args.next().unwrap())
    });
    assert!(id.starts_with("yt_") && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'));

    let _ = AtomicBool::new(false);
    let base = format!("http://127.0.0.1:{port}");
    gpui_platform::application().run(move |cx: &mut App| {
        cx.bind_keys([
            KeyBinding::new("ctrl-c", CopySelection, None),
            KeyBinding::new("ctrl-=", ZoomIn, None),
            KeyBinding::new("ctrl-+", ZoomIn, None),
            KeyBinding::new("ctrl--", ZoomOut, None),
            KeyBinding::new("ctrl-_", ZoomOut, None),
            KeyBinding::new("ctrl-0", ZoomReset, None),
        ]);
        cx.on_window_closed(|cx, _| cx.quit()).detach();

        let bounds = Bounds::centered(
            None,
            size(px(DEFAULT_WINDOW_WIDTH), px(DEFAULT_WINDOW_HEIGHT)),
            cx,
        );
        let window_bounds = if !background {
            Settings::load()
                .window_bounds
                .map(|b| {
                    let bounds =
                        Bounds::new(point(px(b.x), px(b.y)), size(px(b.width), px(b.height)));
                    if b.maximized {
                        WindowBounds::Maximized(bounds)
                    } else {
                        WindowBounds::Windowed(bounds)
                    }
                })
                .unwrap_or_else(|| WindowBounds::Windowed(bounds))
        } else {
            WindowBounds::Windowed(bounds)
        };
        cx.open_window(
            WindowOptions {
                focus: !background,
                show: !background,
                window_bounds: Some(window_bounds),
                window_min_size: Some(size(px(540.0), px(320.0))),
                inactive_frame_interval: None,
                titlebar: Some(TitlebarOptions {
                    title: Some("mpv".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
            move |window, cx| cx.new(|cx| Host::new(window, cx, base, id, live)),
        )
        .detach_and_log_err(cx);
        if !background {
            cx.activate(true);
        }
    });
}

fn background_benchmark() -> bool {
    std::env::var_os("MPV_BACKGROUND_BENCH").as_deref() == Some(std::ffi::OsStr::new("1"))
}

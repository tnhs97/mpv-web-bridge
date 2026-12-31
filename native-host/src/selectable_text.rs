use gpui::{
    fill, point, px, rgb, rgba, size, App, Bounds, CursorStyle, Element, ElementId,
    GlobalElementId, HighlightStyle, InspectorElementId, LayoutId, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, Point, SharedString, StyledText, TextLayout, Window,
};
use std::{
    cell::{Cell, RefCell},
    ops::Range,
    rc::Rc,
    sync::atomic::{AtomicBool, Ordering},
};

/// Shared selection state across the entire sidebar so only one text block
/// holds an active selection at a time and `Ctrl+C` copies it cleanly.
#[derive(Clone, Default)]
pub struct SelectionManager {
    inner: Rc<RefCell<ActiveSelection>>,
    has_selection: std::sync::Arc<AtomicBool>,
}

#[derive(Default)]
struct ActiveSelection {
    owner: Option<u64>,
    text: String,
    anchor: usize,
    focus: usize,
    dragging: bool,
}

impl SelectionManager {
    pub fn new(has_selection: std::sync::Arc<AtomicBool>) -> Self {
        Self {
            inner: Rc::new(RefCell::new(ActiveSelection::default())),
            has_selection,
        }
    }

    pub fn clear(&self) {
        let mut s = self.inner.borrow_mut();
        s.owner = None;
        s.text.clear();
        s.anchor = 0;
        s.focus = 0;
        s.dragging = false;
        self.has_selection.store(false, Ordering::Relaxed);
    }

    pub fn selected_text(&self) -> Option<String> {
        let s = self.inner.borrow();
        if s.owner.is_none() || s.anchor == s.focus || s.text.is_empty() {
            return None;
        }
        let lo = s.anchor.min(s.focus).min(s.text.len());
        let hi = s.anchor.max(s.focus).min(s.text.len());
        if lo >= hi || !s.text.is_char_boundary(lo) || !s.text.is_char_boundary(hi) {
            return None;
        }
        Some(s.text[lo..hi].to_owned())
    }

    fn range_for(&self, owner: u64) -> Option<Range<usize>> {
        let s = self.inner.borrow();
        if s.owner == Some(owner) && s.anchor != s.focus {
            let lo = s.anchor.min(s.focus);
            let hi = s.anchor.max(s.focus);
            Some(lo..hi)
        } else {
            None
        }
    }

    fn set_selection(&self, owner: u64, text: &str, anchor: usize, focus: usize, dragging: bool) {
        let mut s = self.inner.borrow_mut();
        s.owner = Some(owner);
        if s.text != text {
            s.text = text.to_owned();
        }
        s.anchor = clamp_char_boundary(text, anchor);
        s.focus = clamp_char_boundary(text, focus);
        s.dragging = dragging;
        self.has_selection
            .store(s.anchor != s.focus && !s.text.is_empty(), Ordering::Relaxed);
    }

    fn is_dragging(&self, owner: u64) -> bool {
        let s = self.inner.borrow();
        s.owner == Some(owner) && s.dragging
    }

    fn stop_drag(&self, owner: u64) {
        let mut s = self.inner.borrow_mut();
        if s.owner == Some(owner) {
            s.dragging = false;
        }
    }
}

#[derive(Clone)]
pub struct ClickableRange {
    pub range: Range<usize>,
    pub seconds: u64,
    pub label: String,
}

pub struct SelectableText {
    id: ElementId,
    owner: u64,
    text: SharedString,
    selection: SelectionManager,
    selection_bg: u32,
    highlights: Vec<(Range<usize>, HighlightStyle)>,
    links: Vec<ClickableRange>,
    on_link: Option<Rc<dyn Fn(u64, String, &mut Window, &mut App)>>,
    styled: StyledText,
}

impl SelectableText {
    pub fn new(
        id: impl Into<ElementId>,
        owner: u64,
        text: impl Into<SharedString>,
        selection: SelectionManager,
        selection_bg: u32,
    ) -> Self {
        let text: SharedString = text.into();
        let styled = StyledText::new(text.clone());
        Self {
            id: id.into(),
            owner,
            text,
            selection,
            selection_bg,
            highlights: Vec::new(),
            links: Vec::new(),
            on_link: None,
            styled,
        }
    }

    pub fn with_highlights(mut self, highlights: Vec<(Range<usize>, HighlightStyle)>) -> Self {
        self.highlights = highlights;
        self
    }

    pub fn with_links(
        mut self,
        links: Vec<ClickableRange>,
        on_link: Rc<dyn Fn(u64, String, &mut Window, &mut App)>,
    ) -> Self {
        self.links = links;
        self.on_link = Some(on_link);
        self
    }
}

impl Element for SelectableText {
    type RequestLayoutState = ();
    type PrepaintState = (TextLayout, gpui::Hitbox);

    fn id(&self) -> Option<ElementId> {
        Some(self.id.clone())
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut styled = StyledText::new(self.text.clone());
        if !self.highlights.is_empty() {
            styled = styled.with_highlights(self.highlights.clone());
        }
        self.styled = styled;
        self.styled.request_layout(None, _inspector_id, window, cx)
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        self.styled
            .prepaint(None, inspector_id, bounds, state, window, cx);
        let hitbox = window.insert_hitbox(bounds, gpui::HitboxBehavior::Normal);
        (self.styled.layout().clone(), hitbox)
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let (layout, hitbox) = prepaint;

        // Paint selection highlight quads behind text.
        if let Some(sel_range) = self.selection.range_for(self.owner) {
            paint_selection_rects(layout, sel_range, rgba(self.selection_bg), window);
        }

        self.styled
            .paint(None, inspector_id, bounds, state, &mut (), window, cx);

        if hitbox.is_hovered(window) {
            window.set_cursor_style(CursorStyle::IBeam, hitbox);
        }

        let owner = self.owner;
        let text = self.text.clone();
        let selection = self.selection.clone();
        let layout_down = layout.clone();
        let links_down = self.links.clone();
        let on_link = self.on_link.clone();
        let bounds_down = bounds;
        let down_index = Rc::new(Cell::new(0usize));
        let down_index_up = Rc::clone(&down_index);

        window.on_mouse_event(move |ev: &MouseDownEvent, phase, window, cx| {
            if phase != gpui::DispatchPhase::Bubble || ev.button != MouseButton::Left {
                return;
            }
            if !bounds_down.contains(&ev.position) {
                return;
            }
            let idx = index_from_layout(&layout_down, &text, ev.position);
            down_index.set(idx);
            if ev.click_count >= 3 {
                selection.set_selection(owner, &text, 0, text.len(), false);
            } else if ev.click_count == 2 {
                let (s, e) = word_bounds(&text, idx);
                selection.set_selection(owner, &text, s, e, false);
            } else {
                selection.set_selection(owner, &text, idx, idx, true);
            }
            window.refresh();
            cx.stop_propagation();
        });

        let layout_move = layout.clone();
        let text_move = self.text.clone();
        let sel_move = self.selection.clone();
        window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, _cx| {
            if phase != gpui::DispatchPhase::Bubble {
                return;
            }
            if !sel_move.is_dragging(owner) {
                return;
            }
            let idx = index_from_layout(&layout_move, &text_move, ev.position);
            let anchor = sel_move.inner.borrow().anchor;
            sel_move.set_selection(owner, &text_move, anchor, idx, true);
            window.refresh();
        });

        let text_up = self.text.clone();
        let sel_up = self.selection.clone();
        let layout_up = layout.clone();
        window.on_mouse_event(move |ev: &MouseUpEvent, phase, window, cx| {
            if phase != gpui::DispatchPhase::Bubble || ev.button != MouseButton::Left {
                return;
            }
            if !sel_up.is_dragging(owner) {
                return;
            }
            sel_up.stop_drag(owner);
            let up_idx = index_from_layout(&layout_up, &text_up, ev.position);
            let start_idx = down_index_up.get();
            if start_idx == up_idx {
                if let Some(ref cb) = on_link {
                    for link in &links_down {
                        if link.range.contains(&start_idx) || link.range.contains(&up_idx) {
                            cb(link.seconds, link.label.clone(), window, cx);
                            sel_up.clear();
                            break;
                        }
                    }
                }
            }
            window.refresh();
        });
        let _ = rgb(0);
    }
}

fn paint_selection_rects(
    layout: &TextLayout,
    range: Range<usize>,
    color: gpui::Rgba,
    window: &mut Window,
) {
    let Some(start) = layout.position_for_index(range.start) else {
        return;
    };
    let Some(end) = layout.position_for_index(range.end) else {
        return;
    };
    let line_h = layout.line_height();
    let bounds = layout.bounds();

    if (start.y - end.y).abs() < px(1.0) {
        let rect = Bounds::new(
            point(start.x, start.y),
            size((end.x - start.x).max(px(2.0)), line_h),
        );
        window.paint_quad(fill(rect, color));
    } else {
        // First line
        let first = Bounds::new(
            point(start.x, start.y),
            size((bounds.right() - start.x).max(px(2.0)), line_h),
        );
        window.paint_quad(fill(first, color));
        // Middle full lines
        let mid_top = start.y + line_h;
        if end.y > mid_top + px(0.5) {
            let mid = Bounds::new(
                point(bounds.left(), mid_top),
                size(bounds.size.width, end.y - mid_top),
            );
            window.paint_quad(fill(mid, color));
        }
        // Last line
        let last = Bounds::new(
            point(bounds.left(), end.y),
            size((end.x - bounds.left()).max(px(2.0)), line_h),
        );
        window.paint_quad(fill(last, color));
    }
}

fn index_from_layout(layout: &TextLayout, text: &str, pos: Point<Pixels>) -> usize {
    let raw = match layout.index_for_position(pos) {
        Ok(i) | Err(i) => i,
    };
    clamp_char_boundary(text, raw)
}

fn clamp_char_boundary(text: &str, mut idx: usize) -> usize {
    idx = idx.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn word_bounds(text: &str, idx: usize) -> (usize, usize) {
    let idx = clamp_char_boundary(text, idx);
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let mut start = idx;
    for (i, c) in text[..idx].char_indices().rev() {
        if !is_word(c) {
            break;
        }
        start = i;
    }
    let mut end = idx;
    for (i, c) in text[idx..].char_indices() {
        if !is_word(c) {
            break;
        }
        end = idx + i + c.len_utf8();
    }
    (start, end)
}

use gpui::{
    div, px, rgb, App, AvailableSpace, Bounds, Element, GlobalElementId, InspectorElementId,
    IntoElement, LayoutId, Pixels, Styled, Window,
};
use std::{cell::RefCell, rc::Rc};

/// Wraps a child element and reports its exact laid-out height into a shared
/// `Rc<RefCell<...>>` callback during prepaint. Used for variable-height list
/// virtualization.
pub struct MeasureHeight<E> {
    child: E,
    on_height: Rc<dyn Fn(f32)>,
}

impl<E: IntoElement> MeasureHeight<E> {
    pub fn new(child: E, on_height: Rc<dyn Fn(f32)>) -> Self {
        Self { child, on_height }
    }
}

impl<E: IntoElement + 'static> IntoElement for MeasureHeight<E> {
    type Element = MeasureHeightElement;

    fn into_element(self) -> Self::Element {
        MeasureHeightElement {
            child: self.child.into_any_element(),
            on_height: self.on_height,
        }
    }
}

pub struct MeasureHeightElement {
    child: gpui::AnyElement,
    on_height: Rc<dyn Fn(f32)>,
}

impl Element for MeasureHeightElement {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<gpui::ElementId> {
        None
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
        let layout_id = self.child.request_layout(window, cx);
        (layout_id, ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _state: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let h = f32::from(bounds.size.height);
        if h.is_finite() && h > 0.0 {
            (self.on_height)(h);
        }
        self.child.prepaint(window, cx);
        let _ = AvailableSpace::Definite(bounds.size.width);
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _state: &mut Self::RequestLayoutState,
        _prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        self.child.paint(window, cx);
    }
}

/// Shared height table for spacer-virtualized variable-height lists.
#[derive(Default)]
pub struct HeightTable {
    heights: Rc<RefCell<Vec<f32>>>,
}

impl HeightTable {
    pub fn ensure_len(&self, len: usize, estimate: f32) {
        let mut h = self.heights.borrow_mut();
        if h.len() < len {
            h.resize(len, estimate);
        } else if h.len() > len {
            h.truncate(len);
        }
    }

    pub fn invalidate_all(&self, estimate: f32) {
        let mut h = self.heights.borrow_mut();
        for v in h.iter_mut() {
            *v = estimate;
        }
    }

    pub fn invalidate_index(&self, idx: usize, estimate: f32) {
        let mut h = self.heights.borrow_mut();
        if let Some(v) = h.get_mut(idx) {
            *v = estimate;
        }
    }

    pub fn remove_front(&self, count: usize) -> f32 {
        let mut h = self.heights.borrow_mut();
        let n = count.min(h.len());
        let removed: f32 = h.drain(..n).sum();
        removed
    }

    pub fn clear(&self) {
        self.heights.borrow_mut().clear();
    }

    pub fn total(&self) -> f32 {
        self.heights.borrow().iter().sum()
    }

    pub fn height_at(&self, idx: usize) -> f32 {
        self.heights.borrow().get(idx).copied().unwrap_or(0.0)
    }

    pub fn recorder(&self, idx: usize) -> Rc<dyn Fn(f32)> {
        let heights = Rc::clone(&self.heights);
        Rc::new(move |measured: f32| {
            let mut h = heights.borrow_mut();
            if let Some(slot) = h.get_mut(idx) {
                if (*slot - measured).abs() > 0.5 {
                    *slot = measured;
                }
            }
        })
    }

    /// Returns `(start_idx, end_idx_exclusive, top_spacer_px, bottom_spacer_px)`.
    pub fn visible_range(
        &self,
        scroll_y: f32,
        viewport_h: f32,
        overscan: f32,
    ) -> (usize, usize, f32, f32) {
        let h = self.heights.borrow();
        let len = h.len();
        if len == 0 {
            return (0, 0, 0.0, 0.0);
        }
        let min_y = (scroll_y - overscan).max(0.0);
        let max_y = scroll_y + viewport_h.max(100.0) + overscan;
        let mut y = 0.0f32;
        let mut start = len;
        let mut end = len;
        let mut top_spacer = 0.0f32;
        let mut bottom_spacer = 0.0f32;
        for (i, &item_h) in h.iter().enumerate() {
            let next_y = y + item_h;
            if start == len && next_y >= min_y {
                start = i;
                top_spacer = y;
            }
            if start != len && end == len && y > max_y {
                end = i;
            }
            if end != len {
                bottom_spacer += item_h;
            }
            y = next_y;
        }
        if start == len {
            start = len.saturating_sub(1);
            top_spacer = (y - h[start]).max(0.0);
            end = len;
            bottom_spacer = 0.0;
        }
        (start, end, top_spacer, bottom_spacer)
    }

    /// Anchor the top visible item index + fractional offset inside it for
    /// reading-position preservation across zoom / resize / reflow.
    pub fn anchor_at(&self, scroll_y: f32) -> Option<(usize, f32)> {
        let h = self.heights.borrow();
        let mut y = 0.0f32;
        for (i, &item_h) in h.iter().enumerate() {
            let next_y = y + item_h;
            if next_y > scroll_y || i + 1 == h.len() {
                let frac = if item_h > 0.0 {
                    ((scroll_y - y) / item_h).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                return Some((i, frac));
            }
            y = next_y;
        }
        None
    }

    pub fn offset_for_anchor(&self, idx: usize, frac: f32) -> f32 {
        let h = self.heights.borrow();
        if h.is_empty() {
            return 0.0;
        }
        let i = idx.min(h.len() - 1);
        let top: f32 = h[..i].iter().sum();
        top + h[i] * frac.clamp(0.0, 1.0)
    }
}

/// Compact Chatterino-inspired scrollbar overlay indicator.
pub fn scrollbar_track(
    scroll_y: f32,
    viewport_h: f32,
    total_h: f32,
    thumb_color: u32,
) -> Option<gpui::Div> {
    if total_h <= viewport_h + 1.0 || viewport_h <= 20.0 {
        return None;
    }
    let track_h = (viewport_h - 8.0).max(16.0);
    let ratio = (viewport_h / total_h).clamp(0.05, 1.0);
    let thumb_h = (track_h * ratio).max(24.0);
    let max_scroll = (total_h - viewport_h).max(1.0);
    let progress = (scroll_y / max_scroll).clamp(0.0, 1.0);
    let thumb_top = 4.0 + (track_h - thumb_h) * progress;

    Some(
        div()
            .absolute()
            .top(px(thumb_top))
            .right(px(2.0))
            .w(px(5.0))
            .h(px(thumb_h))
            .rounded(px(2.5))
            .bg(rgb(thumb_color)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visible_range_and_anchor_preserve_position() {
        let t = HeightTable::default();
        t.ensure_len(100, 50.0);
        let (start, end, top, bottom) = t.visible_range(500.0, 200.0, 0.0);
        assert_eq!(start, 9);
        assert!(end >= 14 && end <= 16);
        assert!((top - 450.0).abs() < 0.01);
        assert!((top + bottom + (end - start) as f32 * 50.0 - 5000.0).abs() < 0.01);
        let (idx, frac) = t.anchor_at(525.0).unwrap();
        assert_eq!(idx, 10);
        assert!((frac - 0.5).abs() < 0.01);
        assert!((t.offset_for_anchor(idx, frac) - 525.0).abs() < 0.01);
    }
}

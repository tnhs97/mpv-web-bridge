use gpui::{
    canvas, div, point, px, rgb, rgba, Bounds, CursorStyle, InteractiveElement, ParentElement,
    PathBuilder, Point, Styled,
};

pub enum Icon {
    External,
    Clock(bool, u32),
}

pub fn action_button(
    id: impl Into<gpui::ElementId>,
    icon: Icon,
    scale: f32,
) -> gpui::Stateful<gpui::Div> {
    let dim = (32.0 * scale).round();
    let (bg, bg_hover, ink) = match icon {
        Icon::Clock(true, accent) => (
            rgba((accent << 8) | 0x29),
            rgba((accent << 8) | 0x47),
            rgb(accent),
        ),
        _ => (rgb(0x272727).into(), rgb(0x3f3f3f).into(), rgb(0xcccccc)),
    };
    let is_external = matches!(icon, Icon::External);
    let _ = ink;
    div()
        .id(id)
        .w(px(dim))
        .h(px(dim))
        .rounded_full()
        .bg(bg)
        .hover(move |s| s.bg(bg_hover))
        .flex()
        .items_center()
        .justify_center()
        .cursor(CursorStyle::PointingHand)
        .child(
            canvas(
                |_, _, _| (),
                move |bounds: Bounds<gpui::Pixels>, _, window, _| {
                    let c = bounds.center();
                    let stroke_color = match icon {
                        Icon::Clock(true, accent) => rgb(accent),
                        _ => rgb(0xcccccc),
                    };
                    let s = scale;
                    let stroke_w = px(1.65 * s);
                    let mut p = PathBuilder::stroke(stroke_w);
                    if is_external {
                        let pt = |x: f32, y: f32| -> Point<gpui::Pixels> {
                            point(c.x + px(x * s), c.y + px(y * s))
                        };
                        p.move_to(pt(-2.0, 2.0));
                        p.line_to(pt(7.0, -7.0));
                        p.move_to(pt(1.0, -7.0));
                        p.line_to(pt(7.0, -7.0));
                        p.line_to(pt(7.0, -1.0));
                        p.move_to(pt(-2.0, -6.0));
                        p.line_to(pt(-7.0, -6.0));
                        p.line_to(pt(-7.0, 7.0));
                        p.line_to(pt(6.0, 7.0));
                        p.line_to(pt(6.0, 2.0));
                    } else {
                        // Clock circle approximation + hands
                        let r = 7.0 * s;
                        let steps = 20;
                        for i in 0..=steps {
                            let angle = (i as f32 / steps as f32) * std::f32::consts::TAU;
                            let pt = point(c.x + px(angle.cos() * r), c.y + px(angle.sin() * r));
                            if i == 0 {
                                p.move_to(pt);
                            } else {
                                p.line_to(pt);
                            }
                        }
                        p.move_to(point(c.x, c.y - px(4.0 * s)));
                        p.line_to(point(c.x, c.y));
                        p.line_to(point(c.x + px(3.5 * s), c.y + px(2.0 * s)));
                    }
                    if let Ok(path) = p.build() {
                        window.paint_path(path, stroke_color);
                    }
                },
            )
            .w(px(dim))
            .h(px(dim)),
        )
}

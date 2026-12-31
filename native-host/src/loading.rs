use gpui::{
    canvas, div, point, px, relative, rgb, rgba, Bounds, Div, IntoElement, ParentElement,
    PathBuilder, Styled,
};

pub fn video_spinner(phase: f32) -> impl IntoElement {
    div()
        .size_full()
        .bg(rgb(0x090a0e))
        .flex()
        .items_center()
        .justify_center()
        .child(
            canvas(
                |_, _, _| (),
                move |bounds: Bounds<gpui::Pixels>, _, window, _| {
                    let c = bounds.center();
                    let min_dim = f32::from(bounds.size.width).min(f32::from(bounds.size.height));
                    let radius = (min_dim * 0.04).clamp(12.0, 22.0);
                    let stroke_w = px(3.0);

                    // Background track ring
                    let mut track = PathBuilder::stroke(stroke_w);
                    let steps = 32;
                    for i in 0..=steps {
                        let a = (i as f32 / steps as f32) * std::f32::consts::TAU;
                        let pt = point(c.x + px(a.cos() * radius), c.y + px(a.sin() * radius));
                        if i == 0 {
                            track.move_to(pt);
                        } else {
                            track.line_to(pt);
                        }
                    }
                    if let Ok(path) = track.build() {
                        window.paint_path(path, rgb(0x292a34));
                    }

                    // Animated spinner arc
                    let mut arc = PathBuilder::stroke(stroke_w);
                    let arc_steps = 20;
                    for i in 0..=arc_steps {
                        let a = phase * 5.0 + i as f32 * 0.16;
                        let pt = point(c.x + px(a.cos() * radius), c.y + px(a.sin() * radius));
                        if i == 0 {
                            arc.move_to(pt);
                        } else {
                            arc.line_to(pt);
                        }
                    }
                    if let Ok(path) = arc.build() {
                        window.paint_path(path, rgb(0xb59eff));
                    }
                },
            )
            .size_full(),
        )
}

pub fn sidebar_skeleton(phase: f32) -> Div {
    let mut root = div()
        .size_full()
        .p(px(12.0))
        .flex()
        .flex_col()
        .gap(px(18.0))
        .overflow_hidden();

    root = root.child(
        div()
            .pb(px(10.0))
            .border_b_1()
            .border_color(rgb(0x26272e))
            .child(
                div()
                    .w(relative(0.38))
                    .max_w(px(122.0))
                    .h(px(12.0))
                    .rounded(px(6.0))
                    .bg(rgb(0x353643)),
            ),
    );

    let rows: [(f32, f32, f32); 5] = [
        (0.42, 0.93, 0.65),
        (0.32, 0.76, 0.48),
        (0.51, 0.98, 0.79),
        (0.37, 0.86, 0.58),
        (0.45, 0.92, 0.43),
    ];

    for (i, (name, first, last)) in rows.into_iter().enumerate() {
        let light = ((phase * 3.0 - i as f32 * 0.6).sin() * 4.0 + 4.0) as u32;
        let color = |v: u32| -> u32 {
            let r = (v + light).min(255);
            let g = (v + 1 + light).min(255);
            let b = (v + 7 + light).min(255);
            (r << 16) | (g << 8) | b
        };
        let avatar_color = rgb(color(36));
        let name_color = rgb(color(43));
        let line_color = rgb(color(32));
        root = root.child(
            div()
                .flex()
                .flex_row()
                .items_start()
                .gap(px(12.0))
                .child(
                    div()
                        .w(px(32.0))
                        .h(px(32.0))
                        .rounded_full()
                        .flex_shrink_0()
                        .bg(avatar_color),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .max_w(px(560.0))
                        .flex()
                        .flex_col()
                        .gap(px(8.0))
                        .child(
                            div()
                                .w(relative(name))
                                .h(px(10.0))
                                .rounded(px(5.0))
                                .bg(name_color),
                        )
                        .child(
                            div()
                                .w(relative(first))
                                .h(px(9.0))
                                .rounded(px(4.5))
                                .bg(line_color),
                        )
                        .child(
                            div()
                                .w(relative(last))
                                .h(px(9.0))
                                .rounded(px(4.5))
                                .bg(line_color),
                        ),
                ),
        );
    }

    let _ = rgba;

    root
}

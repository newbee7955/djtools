use super::*;
#[path = "studio/palette.rs"]
mod palette;
#[path = "studio/mod.rs"]
pub(crate) mod studio;
use palette::rgb;

const GREEN: u32 = 0x147855;
const INK: u32 = 0x172d29;
const MUTED: u32 = 0x637571;
const BORDER: u32 = 0xdde6e2;
const TINT: u32 = 0xe4f4ea;
fn row() -> Div {
    div().flex().items_center().gap_2()
}
fn col() -> Div {
    div().flex().flex_col().min_h_0().min_w_0()
}
fn label(s: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(13.))
        .text_color(rgb(MUTED))
        .child(s.into())
}
fn title(s: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(21.))
        .font_weight(FontWeight::BOLD)
        .child(s.into())
}
fn card() -> Div {
    col()
        .border_1()
        .border_color(rgb(BORDER))
        .rounded_xl()
        .p_5()
        .gap_4()
        .bg(rgb(0xffffff))
}
fn btn(
    cx: &Context<Desktop>,
    id: impl Into<SharedString>,
    text: impl Into<SharedString>,
    primary: bool,
    f: impl Fn(&mut Desktop, &mut Window, &mut Context<Desktop>) + 'static,
) -> impl IntoElement {
    row()
        .id(id.into())
        .flex_none()
        .justify_center()
        .px_3()
        .h(px(34.))
        .rounded_md()
        .cursor_pointer()
        .text_size(px(14.))
        .font_weight(FontWeight::MEDIUM)
        .bg(rgb(if primary { GREEN } else { 0xeff4f2 }))
        .text_color(if primary {
            gpui::rgb(0xffffff)
        } else {
            rgb(INK)
        })
        .hover(move |d| d.bg(rgb(if primary { 0x0b6444 } else { 0xddece6 })))
        .on_click(cx.listener(move |s, _, w, cx| {
            if !s.busy || s.running {
                f(s, w, cx)
            }
        }))
        .child(text.into())
}
#[cfg(feature = "tools")]
#[path = "../../dev-toys/ui/mod.rs"]
mod developer;
#[cfg(not(feature = "tools"))]
impl Render for Desktop {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.studio_view(cx)
    }
}

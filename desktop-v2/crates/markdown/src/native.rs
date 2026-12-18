use crate::model::*;
use gpui_kit::{
    div, px, AnyElement, Div, FontStyle, FontWeight, HighlightStyle, InteractiveElement,
    IntoElement, ParentElement, StatefulInteractiveElement, StrikethroughStyle, Styled, StyledText,
    UnderlineStyle,
};
use pulldown_cmark::Alignment;

const ACCENT: u32 = 0x147855;
const BORDER: u32 = 0xdde6e2;
const PALE: u32 = 0xf2f7f5;
thread_local! {static DARK:std::cell::Cell<bool>=const{std::cell::Cell::new(false)};}
pub fn set_dark(dark: bool) {
    DARK.set(dark)
}
fn rgb(c: u32) -> gpui_kit::Rgba {
    gpui_kit::rgb(if DARK.get() {
        match c {
            0xffefbf => 0x644a18,
            0xe4f1ec | 0xe7f4ec | 0xf3faf6 | PALE => 0x253b39,
            ACCENT => 0x70ddba,
            BORDER => 0x495e5b,
            0x637571 | 0x61736e => 0xb4c8c4,
            0x6547a1 => 0xcda9ff,
            0xa23e1e => 0xffad86,
            _ => 0xecf3f2,
        }
    } else {
        c
    })
}

fn styled(rich: Rich) -> StyledText {
    let mut text = String::new();
    let mut highlights = Vec::new();
    let mut fonts = Vec::new();
    for (style, span) in rich.0 {
        if span.is_empty() {
            continue;
        }
        let start = text.len();
        text.push_str(&span);
        if style == 0 {
            continue;
        }
        let range = start..text.len();
        let mut h = HighlightStyle::default();
        if style & BOLD != 0 {
            h.font_weight = Some(FontWeight::BOLD)
        }
        if style & ITALIC != 0 {
            h.font_style = Some(FontStyle::Italic)
        }
        if style & DELETE != 0 {
            h.strikethrough = Some(StrikethroughStyle {
                thickness: px(1.),
                color: None,
            })
        }
        if style & UNDERLINE != 0 {
            h.underline = Some(UnderlineStyle {
                thickness: px(1.),
                ..Default::default()
            })
        }
        if style & MARK != 0 {
            h.background_color = Some(rgb(0xffefbf).into())
        }
        if style & CODE != 0 {
            h.background_color = Some(rgb(0xe4f1ec).into());
            fonts.push((range.clone(), "Consolas".into()));
        } else if style & FORMULA != 0 {
            fonts.push((range.clone(), "Cambria Math".into()));
        }
        h.color = match style {
            s if s & KEYWORD != 0 => Some(0x6547a1),
            s if s & NUMBER != 0 => Some(0xa23e1e),
            s if s & COMMENT != 0 => Some(0x61736e),
            s if s & (STRING | LINK | CODE) != 0 => Some(ACCENT),
            _ => None,
        }
        .map(|c| rgb(c).into());
        highlights.push((range, h));
    }
    StyledText::new(text)
        .with_highlights(highlights)
        .with_font_family_overrides(fonts)
}
fn column() -> Div {
    div().flex().flex_col().w_full().min_w_0().flex_none()
}

fn table(align: Vec<Alignment>, rows: Vec<Vec<Rich>>) -> Div {
    let mut table = column()
        .rounded_md()
        .border_1()
        .border_color(rgb(BORDER))
        .overflow_hidden();
    for (i, cells) in rows.into_iter().enumerate() {
        let mut row = div().flex().w_full().flex_none();
        row = if i == 0 {
            row.bg(rgb(0xe7f4ec)).font_weight(FontWeight::BOLD)
        } else {
            row.border_t_1().border_color(rgb(BORDER))
        };
        for (j, content) in cells.into_iter().enumerate() {
            let mut cell = div()
                .flex_1()
                .min_w_0()
                .px_3()
                .py_2()
                .child(styled(content));
            if j != 0 {
                cell = cell.border_l_1().border_color(rgb(BORDER))
            }
            row = row.child(match align.get(j) {
                Some(Alignment::Center) => cell.text_center(),
                Some(Alignment::Right) => cell.text_right(),
                _ => cell,
            });
        }
        table = table.child(row)
    }
    table
}

fn render_block(index: usize, block: Block) -> Div {
    let mut row = column();
    if block.quote {
        row = row
            .bg(rgb(0xf3faf6))
            .border_l_2()
            .border_color(rgb(ACCENT))
            .pl_3()
            .py_2();
    }
    match block.kind {
        Kind::Rule => row.h(px(1.)).my_2().bg(rgb(BORDER)),
        Kind::Table(align, rows) => row.child(table(align, rows)),
        Kind::Heading(level) => {
            let size = [27., 23., 20., 18., 16., 15.][usize::from(level - 1)];
            if level <= 2 {
                row = row.border_b_1().border_color(rgb(BORDER)).pb_2()
            }
            if index != 0 {
                row = row.mt_3()
            }
            row.font_weight(FontWeight::BOLD)
                .text_size(px(size))
                .line_height(px(size + 10.))
                .child(styled(block.body))
        }
        Kind::Text => row.child(styled(block.body)),
        kind => {
            let formula = matches!(kind, Kind::Math);
            let diagram = matches!(kind, Kind::Diagram);
            let mut panel = row.bg(rgb(PALE)).rounded_lg().p_3().gap_2();
            if let Kind::Code(lang) = kind {
                if !lang.is_empty() {
                    let name = &lang[..lang.floor_char_boundary(64)];
                    let name = if lang == "mermaid" {
                        "Mermaid · 源码"
                    } else {
                        name
                    };
                    panel = panel.child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(0x61736e))
                            .child(name.to_owned()),
                    );
                }
            }
            let mut line = div()
                .id(("markdown-pre", index))
                .w_full()
                .min_w_0()
                .overflow_x_scroll()
                .whitespace_nowrap()
                .font_family("Consolas")
                .text_size(px(14.));
            if formula {
                line = line.text_size(px(20.)).text_center().line_height(px(28.))
            }
            if diagram {
                line = line.text_color(rgb(ACCENT)).line_height(px(16.))
            }
            panel.child(line.child(styled(block.body)))
        }
    }
}

/// Build the preview body. Embed in a vertical scroll container supplied by the caller.
pub fn render_preview(text: &str) -> AnyElement {
    let blocks = preview(text);
    let mut page = column()
        .gap_3()
        .text_color(rgb(0x172d29))
        .text_size(px(15.))
        .line_height(px(25.));
    if blocks.is_empty() {
        page = page
            .text_color(rgb(0x637571))
            .child("在编辑区输入 Markdown 后，这里会显示预览。")
    }
    page.children(
        blocks
            .into_iter()
            .enumerate()
            .map(|(i, b)| render_block(i, b)),
    )
    .into_any_element()
}

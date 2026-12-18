//! A bounded, inert view model shared by GPUI and standalone HTML export.
//! It cannot hold executable markup, image handles or URL callbacks.
use pulldown_cmark::{Alignment, CodeBlockKind, Event, Options, Parser, Tag, TagEnd};
use regex::Regex;
use std::{mem, sync::LazyLock};

pub fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_MATH
}

pub const BOLD: u16 = 1;
pub const ITALIC: u16 = 2;
pub const DELETE: u16 = 4;
pub const CODE: u16 = 8;
pub const LINK: u16 = 16;
pub const FORMULA: u16 = 32;
pub const MARK: u16 = 64;
pub const KEYWORD: u16 = 128;
pub const STRING: u16 = 256;
pub const COMMENT: u16 = 512;
pub const NUMBER: u16 = 1024;
pub const UNDERLINE: u16 = 2048;
#[derive(Default)]
pub struct Rich(pub Vec<(u16, String)>);
impl Rich {
    fn add(&mut self, style: u16, text: &str) {
        if text.is_empty() {
            return;
        }
        if let Some((s, t)) = self.0.last_mut() {
            if *s == style {
                t.push_str(text);
                return;
            }
        }
        self.0.push((style, text.into()));
    }
}
pub enum Kind {
    Heading(u8),
    Text,
    Code(String),
    Math,
    Diagram,
    Rule,
    Table(Vec<Alignment>, Vec<Vec<Rich>>),
}
pub struct Block {
    pub kind: Kind,
    pub body: Rich,
    pub quote: bool,
}

fn formula(raw: &str, display: bool) -> String {
    let src = raw.trim();
    // Keep recursion in the LaTeX reader well below the UI thread stack limit.
    if src.is_empty()
        || src.len() > 2048
        || src.matches(['{', '\\', '^', '_']).count() > 48
        || src.matches('{').count() != src.matches('}').count()
        || src.contains('$')
    {
        return raw.into();
    }
    std::panic::catch_unwind(|| {
        if display {
            latex_to_unicode::latex_to_unicode_block(src)
        } else {
            latex_to_unicode::latex_to_unicode(src)
        }
    })
    .ok()
    .filter(|t| !t.is_empty())
    .unwrap_or_else(|| raw.into())
}

fn diagram(src: &str) -> Option<String> {
    let kind = src.split_whitespace().next()?;
    if !matches!(
        kind,
        "graph"
            | "flowchart"
            | "sequenceDiagram"
            | "mindmap"
            | "pie"
            | "erDiagram"
            | "classDiagram"
    ) || src.len() > 2048
        || src.lines().count() > 40
        || src.matches([';', '>', '&']).count() > 48
        || src.lines().any(|line| line.len() > 200)
    {
        return None;
    }
    std::panic::catch_unwind(|| mermaid_text::render(src))
        .ok()?
        .ok()
        .filter(|s| !s.trim().is_empty() && s.len() < 64 * 1024)
}

fn highlight(language: &str, src: &str) -> Rich {
    static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?m)//[^\n]*|#[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\b[0-9]+(?:\.[0-9]+)?\b|\b(?:let|mut|fn|def|enum|use|pub|async|await|function|var|int|class|const|return|for|if|else|in|match|true|false|null|None|True|False|type|struct|new|import|from|try|except|while|impl|static|void|public|private|SELECT|FROM|WHERE|JOIN|INSERT|INTO|AS|UPDATE|GROUP|ORDER|BY|LIMIT)\b"#
    ).unwrap()
    });
    let mut out = Rich::default();
    let mut i = 0;
    if !language.is_empty() && src.len() <= 64 * 1024 {
        for token in TOKENS.find_iter(src).take(4096) {
            out.add(0, &src[i..token.start()]);
            let style = match token.as_str().as_bytes()[0] {
                b'"' | b'\'' => STRING,
                b'/' | b'#' => COMMENT,
                b'0'..=b'9' => NUMBER,
                _ => KEYWORD,
            };
            out.add(style, token.as_str());
            i = token.end();
        }
    }
    out.add(0, &src[i..]);
    out
}

#[derive(Default)]
struct Document {
    blocks: Vec<Block>,
    body: Rich,
    style: u16,
    html_style: u16,
    quote: usize,
    lists: Vec<Option<u64>>,
    rows: Vec<Vec<Rich>>,
    align: Vec<Alignment>,
    html_hidden: bool,
}
impl Document {
    fn add(&mut self, extra: u16, text: &str) {
        if !self.html_hidden {
            self.body.add(self.style | self.html_style | extra, text);
        }
    }
    fn flush(&mut self, kind: Kind) {
        if !matches!(kind, Kind::Text) || !self.body.0.is_empty() {
            self.blocks.push(Block {
                kind,
                body: mem::take(&mut self.body),
                quote: self.quote > 0,
            });
        }
        self.html_style = 0;
        self.html_hidden = false;
    }
    fn code(&mut self, lang: String, src: &str, allow_diagram: bool) {
        let src = src.trim_end_matches('\n');
        if lang == "mermaid" && allow_diagram {
            if let Some(rendered) = diagram(src) {
                self.add(0, &rendered);
                self.flush(Kind::Diagram);
                return;
            }
        }
        if matches!(lang.as_str(), "math" | "latex" | "tex") {
            self.add(FORMULA, &formula(src, true));
            self.flush(Kind::Math);
            return;
        }
        self.body = highlight(&lang, src);
        self.flush(Kind::Code(lang));
    }
    fn html_tag(&mut self, name: &[u8], open: bool) {
        let flag = match name {
            b"script" | b"style" | b"iframe" | b"object" => {
                self.html_hidden = open;
                return;
            }
            b"br" | b"hr" if open => {
                self.add(0, "\n");
                return;
            }
            b"p" | b"div" | b"tr" | b"li" if !open => {
                self.add(0, "\n");
                return;
            }
            b"td" | b"th" if !open => {
                self.add(0, "    ");
                return;
            }
            b"strong" | b"b" => BOLD,
            b"em" | b"i" => ITALIC,
            b"s" | b"del" | b"strike" => DELETE,
            b"ins" | b"u" => UNDERLINE,
            b"code" | b"kbd" => CODE,
            b"mark" => MARK,
            b"a" => LINK,
            _ => return,
        };
        if open {
            self.html_style |= flag
        } else {
            self.html_style &= !flag
        }
    }
    fn html(&mut self, input: &str) {
        use html5gum::{Token, Tokenizer};
        for token in Tokenizer::new(input).flatten() {
            match token {
                Token::StartTag(t) => self.html_tag(&t.name, true),
                Token::EndTag(t) => self.html_tag(&t.name, false),
                Token::String(t) => self.add(0, &String::from_utf8_lossy(&t.value)),
                _ => {}
            }
        }
    }
}

pub fn parse(text: &str, limited: bool) -> Vec<Block> {
    let mut d = Document::default();
    let mut heading = None;
    let mut md_styles = Vec::new();
    let mut code = None;
    let mut raw = String::new();
    let mut cells = 0;
    let mut diagrams = 0;
    let mut clipped = false;
    let mut in_table = false;
    for (index, event) in Parser::new_ext(text, options()).enumerate() {
        if limited && (d.blocks.len() >= 750 || index >= 24000 || cells >= 1600) {
            clipped = true;
            break;
        }
        match event {
            Event::Start(t) => match t {
                Tag::Heading { level, .. } => {
                    d.flush(Kind::Text);
                    heading = Some(level as u8)
                }
                Tag::BlockQuote(_) => {
                    d.flush(Kind::Text);
                    d.quote += 1
                }
                Tag::List(start) => {
                    d.flush(Kind::Text);
                    d.lists.push(start)
                }
                Tag::Item => {
                    d.flush(Kind::Text);
                    let mut marker = "    ".repeat(d.lists.len().saturating_sub(1).min(8));
                    if let Some(Some(n)) = d.lists.last_mut() {
                        marker.push_str(&format!("{n}. "));
                        *n += 1
                    } else {
                        marker.push_str("• ")
                    }
                    d.add(LINK, &marker);
                }
                Tag::FootnoteDefinition(label) => {
                    d.flush(Kind::Text);
                    d.add(LINK, &format!("[{label}] "))
                }
                Tag::Table(a) => {
                    d.flush(Kind::Text);
                    d.align = a;
                    in_table = true
                }
                Tag::TableHead | Tag::TableRow => d.rows.push(vec![]),
                Tag::CodeBlock(kind) => {
                    d.flush(Kind::Text);
                    code = Some(match kind {
                        CodeBlockKind::Fenced(s) => s
                            .split_whitespace()
                            .next()
                            .unwrap_or_default()
                            .to_ascii_lowercase(),
                        _ => String::new(),
                    });
                }
                Tag::Strong
                | Tag::Emphasis
                | Tag::Strikethrough
                | Tag::Link { .. }
                | Tag::Image { .. } => {
                    md_styles.push(d.style);
                    d.style |= match t {
                        Tag::Strong => BOLD,
                        Tag::Emphasis => ITALIC,
                        Tag::Strikethrough => DELETE,
                        Tag::Image { .. } => {
                            d.add(LINK, "〔图片 · ");
                            LINK
                        }
                        _ => LINK,
                    }
                }
                _ => {}
            },
            Event::End(t) => match t {
                TagEnd::Heading(_) => d.flush(Kind::Heading(heading.take().unwrap_or(1))),
                TagEnd::Paragraph
                | TagEnd::Item
                | TagEnd::HtmlBlock
                | TagEnd::FootnoteDefinition => d.flush(Kind::Text),
                TagEnd::List(_) => {
                    d.flush(Kind::Text);
                    d.lists.pop();
                }
                TagEnd::BlockQuote(_) => {
                    d.flush(Kind::Text);
                    d.quote = d.quote.saturating_sub(1)
                }
                TagEnd::CodeBlock => {
                    let lang = code.take().unwrap_or_default();
                    if lang == "mermaid" {
                        diagrams += 1
                    }
                    d.code(lang, &raw, diagrams <= 12);
                    raw.clear();
                }
                TagEnd::TableCell => {
                    if let Some(row) = d.rows.last_mut() {
                        row.push(mem::take(&mut d.body))
                    }
                    d.html_style = 0;
                    d.html_hidden = false;
                    cells += 1;
                }
                TagEnd::Table => {
                    let table = Kind::Table(mem::take(&mut d.align), mem::take(&mut d.rows));
                    d.flush(table);
                    in_table = false;
                }
                TagEnd::Strong
                | TagEnd::Emphasis
                | TagEnd::Strikethrough
                | TagEnd::Link
                | TagEnd::Image => {
                    if t == TagEnd::Image {
                        d.add(0, "〕")
                    }
                    d.style = md_styles.pop().unwrap_or_default()
                }
                _ => {}
            },
            Event::Text(t) if code.is_some() => raw.push_str(&t),
            Event::Text(t) => d.add(0, &t),
            Event::SoftBreak | Event::HardBreak => d.add(0, "\n"),
            Event::Code(t) => d.add(CODE, &t),
            Event::InlineMath(t) => d.add(FORMULA, &formula(&t, false)),
            Event::DisplayMath(t) if in_table => d.add(FORMULA, &formula(&t, false)),
            Event::DisplayMath(t) => {
                d.flush(Kind::Text);
                d.add(FORMULA, &formula(&t, true));
                d.flush(Kind::Math);
            }
            Event::FootnoteReference(t) => d.add(LINK, &format!("[{t}]")),
            Event::TaskListMarker(checked) => {
                if let Some((_, marker)) = d.body.0.last_mut() {
                    if marker.ends_with("• ") {
                        marker.truncate(marker.len() - "• ".len());
                    }
                }
                d.add(BOLD | LINK, if checked { "☑ " } else { "☐ " });
            }
            Event::Rule => {
                d.flush(Kind::Text);
                d.flush(Kind::Rule)
            }
            Event::Html(t) | Event::InlineHtml(t) => d.html(&t),
        }
    }
    if clipped {
        d.body = Rich::default();
        d.body
            .add(MARK, "文档较长，仅显示前部分内容。源码和导出保留全文。");
    }
    d.flush(Kind::Text);
    d.blocks
}

#[cfg(any(feature = "native", test))]
pub fn preview(text: &str) -> Vec<Block> {
    let end = text.floor_char_boundary(256 * 1024);
    let mut blocks = parse(&text[..end], true);
    if end < text.len() {
        blocks.push(Block {
            kind: Kind::Text,
            quote: false,
            body: Rich(vec![(
                MARK,
                "预览限制为前 256 KiB，源码和导出保留全文。".into(),
            )]),
        });
    }
    blocks
}

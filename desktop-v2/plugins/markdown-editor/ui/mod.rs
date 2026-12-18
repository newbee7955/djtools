use super::{layout::*, *};
use dj_markdown::{self as md, Command as Format};
impl Desktop {
    pub(super) fn load_doc(&mut self, mut d: fs::Document, w: &mut Window, cx: &mut Ctx) {
        if let Some(r) = d.draft.take().filter(|r| r.text != d.text) {
            self.ask_user(
                "发现尚未写入原文件的本地草稿。恢复到编辑器？选择否将显示当前文件。",
                cx,
                move |s, yes, w, cx| {
                    s.fill_editor(d, yes.then_some(r), w, cx);
                },
            );
            return;
        }
        self.fill_editor(d, None, w, cx);
    }
    fn fill_editor(
        &mut self,
        mut d: fs::Document,
        draft: Option<fs::Draft>,
        w: &mut Window,
        cx: &mut Ctx,
    ) {
        let recovery = draft.is_some();
        let content = if let Some(r) = draft {
            d.version = r.version;
            r.text
        } else {
            d.text.clone()
        };
        self.desk.doc = Some(d);
        self.desk.revision += 1;
        self.desk.drafted = 0;
        self.desk.drafting = None;
        self.desk.page = Page::Editor;
        self.desk.next = None;
        self.desk.op = None;
        self.desk.dirty = recovery;
        self.desk.checked.clear();
        self.desk.history.clear();
        self.desk.pane = Pane::Write;
        self.desk.editor.update(cx, |s, cx| {
            s.set_value(content, w, cx);
            s.set_selected_range(0..0, cx);
            s.focus(w, cx)
        });
        if recovery {
            self.notice = "已恢复草稿，请核对后保存。若源文件已变更，请另存副本。".into();
        }
    }
    pub(super) fn draft(&mut self, cx: &mut Ctx) {
        let Some(doc) = &self.desk.doc else { return };
        if self.busy {
            return;
        }
        let path = doc.path.clone();
        let cmd = if self.desk.dirty {
            let text = self.text(cx);
            if text.len() > fs::MAX_TEXT_BYTES {
                self.failed(
                    "超过 512 KiB，无法保存草稿。可另存副本（上限 2 MiB）或缩短正文".into(),
                    cx,
                );
                return;
            }
            F::Draft {
                path,
                version: doc.version.clone(),
                text,
            }
        } else {
            if self.desk.drafted == 0 {
                return;
            }
            F::DiscardDraft { path }
        };
        self.desk.drafting = Some(self.desk.revision);
        self.dispatch(Op::Files(cmd), cx);
    }
    pub(super) fn save(&mut self, cx: &mut Ctx) {
        let Some(d) = &self.desk.doc else { return };
        if d.read_only {
            self.save_copy(false, cx);
            return;
        }
        if !self.desk.dirty {
            self.notice = "文件已是最新内容".into();
            cx.notify();
            return;
        }
        self.request(
            Op::Files(F::Save {
                path: d.path.clone(),
                version: d.version.clone(),
                text: self.text(cx),
            }),
            None,
            cx,
        )
    }
    fn save_copy(&mut self, html: bool, cx: &mut Ctx) {
        let text = self.text(cx);
        let text = if html { md::export_html(&text) } else { text };
        self.pick(
            Pick::Save(if html { "html".into() } else { "md".into() }),
            cx,
            move |s, target, _, cx| s.request(Op::SaveAs { target, text }, None, cx),
        )
    }
    pub(super) fn markup(&mut self, fmt: Format, w: &mut Window, cx: &mut Ctx) {
        if self.busy || self.desk.mode == Mode::Preview {
            return;
        }
        let text = self.text(cx);
        let range = self.desk.editor.read(cx).selected_range();
        let change = md::edit(&text, range, fmt);
        self.replace_buffer(change.text, change.selection, w, cx)
    }
    fn replace_buffer(
        &mut self,
        value: String,
        selection: std::ops::Range<usize>,
        w: &mut Window,
        cx: &mut Ctx,
    ) {
        if value.len() > fs::MAX_TEXT_BYTES {
            self.alert("内容超过 512 KiB，无法修改", cx);
            return;
        }
        let len = self.text(cx).len();
        self.desk.editor.update(cx, |f, cx| {
            f.focus(w, cx);
            f.set_selected_range(0..len, cx);
            f.insert(value, w, cx);
            f.set_selected_range(selection, cx)
        });
    }
    pub(super) fn find(&mut self, w: &mut Window, cx: &mut Ctx) {
        let value = self.text(cx);
        let range = self.desk.editor.read(cx).selected_range();
        if let Some(found) = md::find_next(&value, &self.val("find", cx), range.end) {
            self.desk.editor.update(cx, |f, cx| {
                f.focus(w, cx);
                f.set_selected_range(found, cx)
            });
            self.notice.clear();
            cx.notify()
        } else {
            self.alert("未找到匹配的文字", cx)
        }
    }
    fn history(&mut self, op: F, cx: &mut Ctx) {
        self.request(Op::Files(op), Some(Page::Editor), cx)
    }
    fn formats(&self, cx: &mut Ctx) -> impl IntoElement {
        use Format::*;
        let items = if self.desk.pane == Pane::Table {
            vec![
                ("插入表格", Table),
                ("上方插行", RowAbove),
                ("下方插行", RowBelow),
                ("删除行", DeleteRow),
                ("左侧插列", ColumnLeft),
                ("右侧插列", ColumnRight),
                ("删除列", DeleteColumn),
            ]
        } else {
            vec![
                ("H1", Heading(1)),
                ("H2", Heading(2)),
                ("H3", Heading(3)),
                ("加粗", Bold),
                ("斜体", Italic),
                ("删除线", Strike),
                ("引用", Quote),
                ("列表", Bullet),
                ("有序", Ordered),
                ("待办", Task),
                ("链接", Link),
                ("图片", Image),
                ("行内代码", InlineCode),
                ("代码块", CodeBlock),
                ("分隔线", Rule),
                ("公式", MathBlock),
                ("图表", Mermaid),
            ]
        };
        let mut bar = row().gap_1().flex_wrap();
        for (i, (label, f)) in items.into_iter().enumerate() {
            bar = bar.child(small(
                cx,
                format!("fmt{i}"),
                label,
                false,
                move |s, w, cx| s.markup(f, w, cx),
            ));
        }
        bar
    }
    pub(super) fn editor_view(&self, cx: &mut Ctx) -> impl IntoElement {
        let Some(d) = &self.desk.doc else {
            return stack()
                .p_5()
                .child(title("Markdown 编辑器"))
                .child(label("打开工作区中的文档，或在本地创建一篇笔记。"))
                .child(
                    row()
                        .child(btn(cx, "create", "新建笔记", true, |s, _, cx| {
                            let path =
                                format!("笔记-{}.md", chrono::Local::now().format("%Y%m%d-%H%M%S"));
                            s.request(
                                Op::Files(F::Create {
                                    path,
                                    text: String::new(),
                                }),
                                Some(Page::Editor),
                                cx,
                            )
                        }))
                        .child(btn(cx, "browse", "文件工作区", false, |s, w, cx| {
                            s.go(Page::Files, w, cx)
                        })),
                );
        };
        let path = d.path.clone();
        let dirty = self.desk.dirty;
        let mode = self.desk.mode;
        let state = if d.read_only {
            "原文件只读"
        } else if dirty {
            "未写入原文件"
        } else {
            "已保存"
        };
        let text = self.text(cx);
        let stats = md::stats(&text);
        let mut top = row()
            .child(title(short(&name(&path), 27)))
            .child(badge(state))
            .child(div().flex_1());
        for (i, (m, t)) in [
            (Mode::Source, "源码"),
            (Mode::Split, "双栏"),
            (Mode::Preview, "预览"),
        ]
        .into_iter()
        .enumerate()
        {
            top = top.child(small(
                cx,
                format!("mode{i}"),
                t,
                m == mode,
                move |s, _, cx| {
                    s.desk.mode = m;
                    cx.notify()
                },
            ))
        }
        top = top
            .child(btn(cx, "save-as", "另存为", false, |s, _, cx| {
                s.save_copy(false, cx)
            }))
            .child(btn(cx, "html", "导出 HTML", false, |s, _, cx| {
                s.save_copy(true, cx)
            }))
            .child(btn(cx, "capture", "收录", false, |s, _, cx| {
                if let Some(doc) = &s.desk.doc {
                    let title = name(&doc.path);
                    let text = s.text(cx);
                    s.confirm(
                        "将当前编辑器中的正文作为待审资料送入知识库？此操作不会覆盖原文件。",
                        cx,
                        move |s, _, cx| {
                            s.desk.return_to = Page::Editor;
                            s.request(Op::Propose { title, text }, Some(Page::Article), cx)
                        },
                    )
                }
            }));
        if !d.read_only {
            top = top.child(btn(cx, "save", "保存", true, |s, _, cx| s.save(cx)))
        }
        let mut tools = row().gap_1();
        for (i, (p, l)) in [
            (Pane::Write, "写作"),
            (Pane::Table, "表格"),
            (Pane::Find, "查找替换"),
            (Pane::Outline, "大纲"),
            (Pane::Check, "文档检查"),
            (Pane::Versions, "版本历史"),
        ]
        .into_iter()
        .enumerate()
        {
            let file = path.clone();
            tools = tools.child(small(
                cx,
                format!("pane{i}"),
                l,
                self.desk.pane == p,
                move |s, _, cx| {
                    if p == Pane::Versions {
                        s.history(F::History { path: file.clone() }, cx)
                    } else if p == Pane::Check {
                        s.request(Op::Check(s.text(cx)), None, cx)
                    } else {
                        s.desk.pane = p;
                        if p == Pane::Find && s.desk.mode == Mode::Preview {
                            s.desk.mode = Mode::Split
                        }
                        cx.notify()
                    }
                },
            ))
        }
        tools = tools.child(div().flex_1()).child(hint(format!(
            "{} 字符   ·   {} 行   ·   约 {} 分钟",
            stats.chars, stats.lines, stats.minutes
        )));
        let mut page = stack().px_5().py_4().child(top).child(tools);
        match self.desk.pane {
            Pane::Write | Pane::Table if mode != Mode::Preview => {
                page = page.child(self.formats(cx))
            }
            Pane::Find => {
                page = page.child(
                    row()
                        .child(div().flex_1().child(self.field("find")))
                        .child(div().flex_1().child(self.field("replace")))
                        .child(btn(cx, "next", "下一个", false, |s, w, cx| {
                            s.find(w, cx)
                        }))
                        .child(btn(cx, "replace-all", "全部替换", false, |s, w, cx| {
                            let (t, n) = md::replace_all(
                                &s.text(cx),
                                &s.val("find", cx),
                                &s.val("replace", cx),
                            );
                            if n > 0 {
                                s.replace_buffer(t, 0..0, w, cx)
                            } else {
                                s.alert("未找到可替换文字", cx)
                            }
                        })),
                );
            }
            Pane::Check => {
                page = page.child(
                    col()
                        .max_h(px(94.))
                        .id("checked")
                        .overflow_y_scroll()
                        .child(label(self.desk.checked.clone())),
                );
            }
            _ => {}
        }
        let mut area = div().flex().gap_3().flex_1().min_h_0();
        if self.desk.pane == Pane::Outline {
            let mut list = col()
                .id("outline")
                .overflow_y_scroll()
                .w(px(178.))
                .flex_none();
            for (i, h) in md::outline(&text).into_iter().take(250).enumerate() {
                let offset = h.offset;
                list = list.child(small(
                    cx,
                    format!("anchor{i}"),
                    format!("{} {}", h.line, short(&h.title, 12)),
                    false,
                    move |s, w, cx| {
                        if s.desk.mode == Mode::Preview {
                            s.desk.mode = Mode::Split
                        }
                        s.desk.editor.update(cx, |f, cx| {
                            f.focus(w, cx);
                            f.set_selected_range(offset..offset, cx)
                        });
                        cx.notify()
                    },
                ))
            }
            area = area.child(list);
        }
        if mode != Mode::Preview {
            area = area.child(
                stack().child(
                    Textarea::new(&self.desk.editor)
                        .readonly(
                            self.busy
                                && (self.desk.drafting.is_none()
                                    || self.desk.finish
                                    || self.desk.after.is_some()),
                        )
                        .h(relative(1.)),
                ),
            );
        }
        if self.desk.pane == Pane::Versions {
            let file = path.clone();
            let mut controls = col()
                .id("history")
                .overflow_y_scroll()
                .max_h(px(155.))
                .gap_1()
                .child(btn(
                    cx,
                    "git",
                    "对照本地 Git HEAD",
                    false,
                    move |s, _, cx| s.history(F::Git { path: file.clone() }, cx),
                ));
            if self.desk.history.is_empty() {
                controls = controls.child(hint("暂无本地快照，保存修改后会保留上一个版本。"))
            }
            for (i, h) in self.desk.history.iter().enumerate() {
                let (a, b) = (h.id.clone(), h.id.clone());
                let (p, q) = (path.clone(), path.clone());
                let version = d.version.clone();
                let mut item = row()
                    .child(hint(format!(
                        "{}  ·  {} B",
                        date(h.created as i64 / 1000),
                        h.size
                    )))
                    .child(div().flex_1())
                    .child(small(
                        cx,
                        format!("diff{i}"),
                        "比较",
                        false,
                        move |s, _, cx| {
                            s.history(
                                F::Diff {
                                    path: p.clone(),
                                    id: a.clone(),
                                },
                                cx,
                            )
                        },
                    ));
                if !d.read_only {
                    item = item.child(small(
                        cx,
                        format!("revert{i}"),
                        "恢复",
                        false,
                        move |s, _, cx| {
                            if s.desk.dirty {
                                s.alert("请先保存当前修改再恢复历史版本", cx);
                                return;
                            }
                            let req = Op::Files(F::Revert {
                                path: q.clone(),
                                version: version.clone(),
                                id: b.clone(),
                            });
                            s.confirm(
                                "将此历史版本恢复到当前文档？",
                                cx,
                                move |s, _, cx| s.request(req, None, cx),
                            )
                        },
                    ))
                }
                controls = controls.child(item)
            }
            area = area.child(
                stack().child(controls).child(
                    stack().child(
                        Textarea::new(&self.desk.diff)
                            .readonly(true)
                            .h(relative(1.)),
                    ),
                ),
            );
        } else if mode != Mode::Source {
            area = area.child(
                col()
                    .flex_1()
                    .id("preview")
                    .overflow_y_scroll()
                    .border_1()
                    .border_color(rgb(BORDER))
                    .rounded_lg()
                    .px_5()
                    .py_3()
                    .child(md::render_preview(&text)),
            );
        }
        page.child(area)
    }
}

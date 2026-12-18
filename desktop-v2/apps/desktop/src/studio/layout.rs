use super::*;
pub(super) fn stack() -> Div {
    col().flex_1().gap_3()
}
pub(super) fn hint(t: impl Into<SharedString>) -> Div {
    label(t).text_size(px(12.))
}
pub(super) fn badge(s: impl Into<SharedString>) -> Div {
    hint(s)
        .px_2()
        .py_1()
        .bg(rgb(TINT))
        .text_color(palette::accent())
        .rounded_md()
}
pub(super) fn small(
    cx: &Ctx,
    id: impl Into<SharedString>,
    t: impl Into<SharedString>,
    active: bool,
    f: impl Fn(&mut Desktop, &mut Window, &mut Ctx) + 'static,
) -> impl IntoElement {
    row()
        .id(id.into())
        .cursor_pointer()
        .rounded_md()
        .h(px(29.))
        .flex_none()
        .px_2()
        .justify_center()
        .text_size(px(13.))
        .when(active, |d| {
            d.font_weight(FontWeight::SEMIBOLD)
                .text_color(palette::accent())
                .bg(rgb(TINT))
        })
        .hover(|d| d.bg(rgb(0xdbece4)))
        .on_click(cx.listener(move |s, _, w, cx| {
            if !s.busy {
                f(s, w, cx)
            }
        }))
        .child(t.into())
}
pub(super) fn rail() -> Div {
    col()
        .w(px(192.))
        .flex_none()
        .p_4()
        .gap_2()
        .bg(rgb(0xf6f9f7))
        .border_r_1()
        .border_color(rgb(BORDER))
}
pub(super) fn side(
    cx: &Ctx,
    id: impl Into<SharedString>,
    t: impl Into<SharedString>,
    active: bool,
    f: impl Fn(&mut Desktop, &mut Window, &mut Ctx) + 'static,
) -> impl IntoElement {
    row()
        .id(id.into())
        .cursor_pointer()
        .rounded_md()
        .h(px(35.))
        .flex_none()
        .px_3()
        .text_size(px(14.))
        .when(active, |d| {
            d.text_color(palette::accent())
                .bg(rgb(TINT))
                .font_weight(FontWeight::SEMIBOLD)
        })
        .hover(|d| d.bg(rgb(0xe4f0e9)))
        .on_click(cx.listener(move |s, _, w, cx| {
            if !s.busy {
                f(s, w, cx)
            }
        }))
        .child(t.into())
}
impl Desktop {
    pub(super) fn go(&mut self, page: Page, w: &mut Window, cx: &mut Ctx) {
        if self.busy {
            return;
        }
        if self.desk.page == Page::Compose && page != Page::Compose {
            self.confirm(
                "离开后未提交的表单将被清空，继续？",
                cx,
                move |s, w, cx| s.navigate(page, w, cx),
            );
            return;
        }
        self.navigate(page, w, cx)
    }
    pub(super) fn navigate(&mut self, page: Page, w: &mut Window, cx: &mut Ctx) {
        if self.desk.page == Page::Settings && page != Page::Settings {
            self.clear_ai_secrets(w, cx);
            self.forget_passwords(w, cx);
        }
        match page {
            Page::Files => {
                let dir = self.desk.files.dir.clone();
                self.browse(dir, cx);
            }
            Page::Editor => {
                if self.desk.doc.is_some() {
                    self.desk.page = page;
                    self.notice.clear();
                    cx.notify();
                } else {
                    self.begin_name(Name::New, w, cx);
                }
            }
            Page::Library => {
                self.set("query", "", w, cx);
                self.list_notes(Filter::All, 0, cx)
            }
            Page::Ask => self.request(Op::Knowledge(K::Chats), Some(Page::Ask), cx),
            Page::Capture | Page::KnowledgeSettings => self.request(
                Op::Capture(Box::new(dj_studio::capture::Op::Refresh)),
                Some(page),
                cx,
            ),
            Page::Records | Page::Timeline => {
                use dj_studio::records::{Mode, Op as R, Query};
                let q = if page == Page::Timeline {
                    R::Browse(Query {
                        mode: Mode::Timeline,
                        ..Default::default()
                    })
                } else {
                    R::Refresh
                };
                self.request(Op::Records(Box::new(q)), Some(page), cx)
            }
            Page::Agents => self.request(
                Op::Agents(Box::new(dj_studio::agents::Op::Refresh)),
                Some(page),
                cx,
            ),
            Page::Connections => self.request(
                Op::Sources(Box::new(dj_studio::sources::Op::Refresh)),
                Some(page),
                cx,
            ),
            Page::Settings => self.request(Op::Settings, Some(page), cx),
            Page::Plugins => self.request(Op::Start, Some(Page::Plugins), cx),
            Page::Legacy => self.request(Op::Start, Some(Page::Legacy), cx),
            _ => {
                self.desk.page = page;
                cx.notify()
            }
        }
    }
    fn plugins_view(&self, cx: &mut Ctx) -> impl IntoElement {
        let mut cards = col().gap_3().p_6().child(title("插件中心")).child(label(
            "官方离线仓库  ·  独立安装与停用，卸载后保留文档和知识库。",
        ));
        for t in [Tool::Markdown, Tool::Knowledge] {
            let st = self.desk.shelf.get(t);
            let id = t.id();
            let enabled = st.enabled;
            let mut actions = row();
            if st.installed {
                if enabled {
                    actions = actions.child(btn(
                        cx,
                        format!("open-{id}"),
                        "打开",
                        true,
                        move |s, w, cx| {
                            s.go(
                                if t == Tool::Markdown {
                                    Page::Editor
                                } else {
                                    Page::Records
                                },
                                w,
                                cx,
                            )
                        },
                    ));
                }
                actions = actions.child(btn(
                    cx,
                    format!("enable-{id}"),
                    if enabled { "停用" } else { "启用" },
                    false,
                    move |s, _, cx| {
                        let op = Op::Manage(t, Manage::Enable(!enabled));
                        if enabled {
                            s.confirm(
                                "停用将关闭当前插件，已留存的草稿和资料会保留。继续？",
                                cx,
                                move |s, _, cx| s.dispatch(op, cx),
                            )
                        } else {
                            s.dispatch(op, cx)
                        }
                    },
                ));
                if let Some(v) = &st.previous {
                    actions = actions.child(btn(
                        cx,
                        format!("prev-{id}"),
                        format!("恢复 v{v}"),
                        false,
                        move |s, _, cx| {
                            s.confirm("确认回退插件？", cx, move |s, _, cx| {
                                s.dispatch(Op::Manage(t, Manage::Rollback), cx)
                            })
                        },
                    ))
                }
                actions = actions.child(btn(
                    cx,
                    format!("remove-{id}"),
                    "卸载",
                    false,
                    move |s, _, cx| {
                        s.confirm(
                            "仅卸载插件，保留全部用户资料和文档。继续？",
                            cx,
                            move |s, _, cx| s.dispatch(Op::Manage(t, Manage::Uninstall), cx),
                        )
                    },
                ));
            }
            if !st.digest.is_empty() {
                let digest = st.digest.clone();
                let msg = format!(
                    "确认安装 {} v{}？\n{}\nSHA-256  {}",
                    t.label(),
                    st.available,
                    access(t),
                    &digest[..12]
                );
                actions = actions.child(btn(
                    cx,
                    format!("add-{id}"),
                    if st.installed { "更新" } else { "安装" },
                    true,
                    move |s, _, cx| {
                        let digest = digest.clone();
                        s.confirm(msg.clone(), cx, move |s, _, cx| {
                            s.dispatch(Op::Manage(t, Manage::Install { digest }), cx)
                        })
                    },
                ))
            }
            let status = if st.installed {
                format!(
                    "v{}  ·  {}",
                    st.version,
                    if enabled { "已启用" } else { "已暂停" }
                )
            } else if st.digest.is_empty() {
                "签名包不可用".into()
            } else {
                format!("v{}  ·  签名已验证", st.available)
            };
            cards = cards.child(
                card()
                    .flex_none()
                    .child(
                        row()
                            .child(title(t.label()))
                            .child(badge(status))
                            .child(div().flex_1())
                            .child(actions),
                    )
                    .child(label(access(t))),
            );
        }
        cards.child(
            card()
                .flex_none()
                .child(
                    row()
                        .child(title("开发者工具"))
                        .child(div().flex_1())
                        .child(btn(cx, "legacy", "打开与管理", false, |s, w, cx| {
                            s.go(Page::Legacy, w, cx)
                        })),
                )
                .child(label("JSON、时间、哈希、二维码等八组 46 项离线工具。")),
        )
    }
    pub(crate) fn studio_view(&mut self, cx: &mut Ctx) -> impl IntoElement {
        let p = self.desk.page;
        let mut header = row()
            .px_5()
            .h(px(62.))
            .border_b_1()
            .border_color(rgb(BORDER))
            .flex_none()
            .child(
                row()
                    .justify_center()
                    .size(px(32.))
                    .bg(rgb(GREEN))
                    .rounded_lg()
                    .font_weight(FontWeight::BOLD)
                    .text_color(gpui::rgb(0xffffff))
                    .child("豆"),
            )
            .child(
                div()
                    .text_size(px(18.))
                    .font_weight(FontWeight::BOLD)
                    .mr_5()
                    .child("豆角"),
            );
        for (i, (t, page)) in [
            ("文件工作区", Page::Files),
            ("Markdown", Page::Editor),
            ("知识库", Page::Records),
            ("开发者工具", Page::Legacy),
            ("插件中心", Page::Plugins),
            ("应用设置", Page::Settings),
        ]
        .into_iter()
        .enumerate()
        {
            let on = page == p
                || page == Page::Records
                    && matches!(
                        p,
                        Page::Article
                            | Page::Library
                            | Page::Capture
                            | Page::Agents
                            | Page::Timeline
                            | Page::Compose
                            | Page::Connections
                            | Page::Ask
                            | Page::KnowledgeSettings
                    );
            header = header.child(small(cx, format!("nav{i}"), t, on, move |s, w, cx| {
                s.go(page, w, cx)
            }))
        }
        header = header
            .child(div().flex_1())
            .child(hint("2.0   /   Preview 4"));
        let content = match p {
            Page::Files => self.files_view(cx).into_any_element(),
            Page::Editor => self.editor_view(cx).into_any_element(),
            Page::Settings => self.settings_view(cx).into_any_element(),
            Page::Plugins => col()
                .id("plugins")
                .overflow_y_scroll()
                .flex_1()
                .child(self.plugins_view(cx))
                .into_any_element(),
            _ => self.library_view(cx).into_any_element(),
        };
        let notice = if self.notice.is_empty() {
            if p == Page::Editor {
                "Ctrl + S   保存      Ctrl + F   查找      Ctrl + B   加粗"
            } else {
                "本地存储   ·   独立配置"
            }
            .to_owned()
        } else {
            self.notice.clone()
        };
        col()
            .size_full()
            .bg(rgb(0xffffff))
            .text_color(rgb(INK))
            .text_size(px(15.))
            .font_family("Microsoft YaHei UI")
            .on_key_down(cx.listener(|s, e: &KeyDownEvent, w, cx| {
                if !e.keystroke.modifiers.control || s.busy {
                    return;
                }
                if e.keystroke.key == "," {
                    s.go(Page::Settings, w, cx);
                    w.prevent_default();
                    return;
                }
                if s.desk.page == Page::Editor {
                    match e.keystroke.key.as_str() {
                        "s" => s.save(cx),
                        "f" => {
                            s.desk.pane = Pane::Find;
                            s.desk.fields["find"].update(cx, |f, cx| f.focus(w, cx));
                            cx.notify()
                        }
                        "b" => s.markup(dj_markdown::Command::Bold, w, cx),
                        "i" => s.markup(dj_markdown::Command::Italic, w, cx),
                        _ => return,
                    }
                    w.prevent_default()
                } else if s.desk.page == Page::Files && e.keystroke.key == "n" {
                    s.begin_name(Name::New, w, cx)
                }
            }))
            .child(header)
            .child(content)
            .child(
                row()
                    .border_t_1()
                    .border_color(rgb(BORDER))
                    .px_5()
                    .py_2()
                    .flex_none()
                    .child(
                        label(notice)
                            .flex_1()
                            .line_clamp(2)
                            .text_color(rgb(if self.warning { 0xb6402a } else { MUTED })),
                    )
                    .when(self.desk.cancellable && self.busy, |v| {
                        v.child(
                            div()
                                .id("cancel-op")
                                .cursor_pointer()
                                .child(badge("停止"))
                                .on_click(cx.listener(|s, _, _, cx| {
                                    let _ = s.tx.send(Client::Cancel);
                                    s.notice = "正在取消…".into();
                                    cx.notify();
                                })),
                        )
                    })
                    .child(hint(format!("配置   {}", self.desk.shelf.profile))),
            )
    }
}

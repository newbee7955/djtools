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
        let dest = match page {
            Page::Plugins => Some(None),
            Page::Files if !cfg!(feature = "files") => Some(Some("file-workspace")),
            Page::Editor if !cfg!(feature = "markdown") => Some(Some("markdown-editor")),
            Page::Settings if !cfg!(feature = "settings") => Some(Some("settings")),
            Page::Legacy => Some(Some("dev-toys")),
            _ => None,
        };
        if let Some(id) = dest {
            if let Err(e) = dj_plugin_service::open(id) {
                self.alert(e.to_string(), cx)
            }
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
        match page {
            #[cfg(feature = "files")]
            Page::Files => self.browse(self.desk.files.dir.clone(), cx),
            #[cfg(feature = "markdown")]
            Page::Editor => {
                self.desk.page = Page::Editor;
                cx.notify()
            }
            #[cfg(feature = "knowledge")]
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

            _ => {
                self.desk.page = page;
                cx.notify()
            }
        }
    }
    pub(crate) fn studio_view(&mut self, cx: &mut Ctx) -> impl IntoElement {
        let p = self.desk.page;
        let header = if crate::dock::managed() {
            div()
        } else {
            let mut header = row()
                .px_5()
                .h(px(62.))
                .border_b_1()
                .border_color(rgb(BORDER))
                .flex_none()
                .child(title("豆角"))
                .child(hint("2.0"))
                .child(div().w(px(16.)));
            for app in dj_plugin_service::apps() {
                let on = app.id == dj_plugin_service::ID;
                let id = app.id;
                header = header.child(small(cx, id.clone(), app.title, on, move |s, _, cx| {
                    if !on {
                        if let Err(e) = dj_plugin_service::open(Some(&id)) {
                            s.alert(e.to_string(), cx)
                        }
                    }
                }))
            }
            header = header.child(div().flex_1()).child(small(
                cx,
                "catalog",
                "插件中心",
                false,
                |s, w, cx| s.return_to_desk(w, cx),
            ));
            header
        };
        #[cfg(feature = "knowledge")]
        let content = self.library_view(cx).into_any_element();
        #[cfg(feature = "files")]
        let content = self.files_view(cx).into_any_element();
        #[cfg(feature = "markdown")]
        let content = self.editor_view(cx).into_any_element();
        #[cfg(feature = "settings")]
        let content = self.settings_view(cx).into_any_element();
        #[cfg(feature = "tools")]
        let content = div().into_any_element();
        #[cfg(feature = "downloader")]
        let content = self.downloader_view(cx).into_any_element();
        #[cfg(feature = "samba")]
        let content = self.samba_view(cx).into_any_element();
        #[cfg(feature = "album")]
        let content = self.album_view(cx).into_any_element();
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
                if crate::dock::shortcut(w, e) {
                    w.prevent_default();
                    return;
                }
                #[cfg(feature = "samba")]
                if !s.busy {
                    if e.keystroke.modifiers.alt && e.keystroke.key == "up" {
                        s.smb_navigate_up(cx);
                        w.prevent_default();
                        return;
                    }
                    if e.keystroke.key == "escape" && s.smb_handle_escape(cx) {
                        w.prevent_default();
                        return;
                    }
                }
                #[cfg(feature = "album")]
                if !s.busy && e.keystroke.key == "escape" && s.album_handle_escape(cx) {
                    w.prevent_default();
                    return;
                }
                if !e.keystroke.modifiers.control || s.busy {
                    return;
                }
                if e.keystroke.key == "," {
                    s.go(Page::Settings, w, cx);
                    w.prevent_default();
                    return;
                }
                #[cfg(feature = "markdown")]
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
                }
                #[cfg(feature = "files")]
                if s.desk.page == Page::Files && e.keystroke.key == "n" {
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

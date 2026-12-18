use super::*;
use dj_studio::samba::SambaProfileDraft;

impl Desktop {
    pub(super) fn smb_open_new_profile(&mut self, w: &mut Window, cx: &mut Ctx) {
        let p = &mut self.desk.smb_panel;
        p.editing_profile_id = None;
        p.clear_password_field(w, cx);
        for (k, val) in [
            ("name", "家庭 NAS"),
            ("host", ""),
            ("port", "445"),
            ("share", ""),
            ("base_path", ""),
            ("username", ""),
            ("domain", ""),
        ] {
            p.profile_fields[k].update(cx, |f, cx| f.set_value(val.to_string(), w, cx));
        }
        self.desk.smb.test_report = None;
        p.modal = ModalKind::Profile;
        cx.notify();
    }

    pub(super) fn smb_open_edit_profile(
        &mut self,
        prof: SambaProfileView,
        w: &mut Window,
        cx: &mut Ctx,
    ) {
        let p = &mut self.desk.smb_panel;
        p.editing_profile_id = Some(prof.id);
        p.clear_password_field(w, cx);
        let port_str = prof.config.port.to_string();
        for (k, val) in [
            ("name", prof.name.as_str()),
            ("host", prof.config.host.as_str()),
            ("port", port_str.as_str()),
            ("share", prof.config.share.as_str()),
            ("base_path", prof.config.base_path.as_str()),
            ("username", prof.config.username.as_str()),
            ("domain", prof.config.domain.as_str()),
        ] {
            p.profile_fields[k].update(cx, |f, cx| f.set_value(val.to_string(), w, cx));
        }
        self.desk.smb.test_report = None;
        p.modal = ModalKind::Profile;
        cx.notify();
    }

    pub(super) fn smb_open_mkdir(&mut self, w: &mut Window, cx: &mut Ctx) {
        let p = &mut self.desk.smb_panel;
        p.modal = ModalKind::Mkdir;
        p.modal_name_input.update(cx, |f, cx| {
            f.set_placeholder("输入新文件夹名称", w, cx);
            f.set_value(String::new(), w, cx);
            f.focus(w, cx);
        });
        cx.notify();
    }

    pub(super) fn smb_open_rename(&mut self, ent: SambaEntry, w: &mut Window, cx: &mut Ctx) {
        let p = &mut self.desk.smb_panel;
        p.rename_target_path = ent.path;
        p.modal = ModalKind::Rename;
        p.modal_name_input.update(cx, |f, cx| {
            f.set_placeholder("输入新名称", w, cx);
            f.set_value(ent.name, w, cx);
            f.focus(w, cx);
        });
        cx.notify();
    }

    pub(super) fn smb_submit_name_modal(&mut self, cx: &mut Ctx) {
        let Some(pid) = self.desk.smb.active_profile_id.clone() else {
            return;
        };
        let value = self
            .desk
            .smb_panel
            .modal_name_input
            .read(cx)
            .value()
            .trim()
            .to_string();
        if value.is_empty() {
            self.alert("名称不能为空", cx);
            return;
        }
        let kind = self.desk.smb_panel.modal;
        self.desk.smb_panel.modal = ModalKind::None;
        match kind {
            ModalKind::Mkdir => {
                let parent = self.desk.smb.current_path.clone();
                self.smb_dispatch(
                    SmbOp::CreateDir {
                        profile_id: pid,
                        parent_path: parent,
                        name: value,
                    },
                    cx,
                );
            }
            ModalKind::Rename => {
                let old_path = self.desk.smb_panel.rename_target_path.clone();
                self.smb_dispatch(
                    SmbOp::RenameItem {
                        profile_id: pid,
                        old_path,
                        new_name: value,
                    },
                    cx,
                );
            }
            _ => {}
        }
    }

    fn read_profile_draft(&self, cx: &App) -> Result<(String, SambaProfileDraft), String> {
        let f = &self.desk.smb_panel.profile_fields;
        let get = |k: &str| f[k].read(cx).value().to_string();
        let host = get("host").trim().to_string();
        let share = get("share").trim().to_string();
        if host.is_empty() {
            return Err("请输入主机地址".into());
        }
        if share.is_empty() {
            return Err("请输入共享文件夹名称".into());
        }
        let port_raw = get("port").trim().to_string();
        let port: u16 = if port_raw.is_empty() {
            445
        } else {
            port_raw
                .parse::<u16>()
                .ok()
                .filter(|p| *p > 0)
                .ok_or_else(|| "端口号须为 1 – 65535 的整数".to_string())?
        };
        let pw = get("password");
        Ok((
            get("name"),
            SambaProfileDraft {
                host,
                port,
                share,
                base_path: get("base_path"),
                username: get("username"),
                password: (!pw.is_empty()).then_some(pw),
                domain: get("domain"),
            },
        ))
    }

    pub(super) fn smb_modal_overlay(&self, cx: &mut Ctx) -> Div {
        let p = &self.desk.smb_panel;
        let body = match p.modal {
            ModalKind::None => return div(),
            ModalKind::Profile => {
                let f = &p.profile_fields;
                let report = self.desk.smb.test_report.clone();
                card()
                    .w(px(560.))
                    .gap_3()
                    .child(title(if p.editing_profile_id.is_some() {
                        "编辑 Samba 连接"
                    } else {
                        "新增 Samba 连接"
                    }))
                    .child(
                        col()
                            .gap_1()
                            .child(hint("连接显示名称"))
                            .child(Input::new(&f["name"])),
                    )
                    .child(
                        row()
                            .gap_2()
                            .child(
                                col()
                                    .flex_1()
                                    .gap_1()
                                    .child(hint("主机 IP / 域名 *"))
                                    .child(Input::new(&f["host"])),
                            )
                            .child(
                                col()
                                    .w(px(110.))
                                    .gap_1()
                                    .child(hint("端口 (默认 445)"))
                                    .child(Input::new(&f["port"])),
                            ),
                    )
                    .child(
                        row()
                            .gap_2()
                            .child(
                                col()
                                    .flex_1()
                                    .gap_1()
                                    .child(hint("共享名 (Share) *"))
                                    .child(Input::new(&f["share"])),
                            )
                            .child(
                                col()
                                    .flex_1()
                                    .gap_1()
                                    .child(hint("起始子路径 (可选)"))
                                    .child(Input::new(&f["base_path"])),
                            ),
                    )
                    .child(
                        row()
                            .gap_2()
                            .child(
                                col()
                                    .flex_1()
                                    .gap_1()
                                    .child(hint("用户名 (匿名留空)"))
                                    .child(Input::new(&f["username"])),
                            )
                            .child(
                                col()
                                    .flex_1()
                                    .gap_1()
                                    .child(hint("密码"))
                                    .child(Input::new(&f["password"])),
                            ),
                    )
                    .child(
                        col()
                            .gap_1()
                            .child(hint(
                                "域 / 工作组（群晖 / 威联通 / Linux 本地账号请保持留空）",
                            ))
                            .child(Input::new(&f["domain"])),
                    )
                    .when_some(report, |d, (ok, msg)| {
                        d.child(
                            div()
                                .p_3()
                                .rounded_md()
                                .bg(palette::rgb(if ok { TINT } else { 0xfff1e9 }))
                                .text_size(px(13.))
                                .text_color(palette::rgb(if ok { GREEN } else { 0xb6402a }))
                                .child(msg),
                        )
                    })
                    .child(
                        row()
                            .gap_2()
                            .child(btn(cx, "smb-m-test", "测试连接", false, |s, _, cx| match s
                                .read_profile_draft(cx)
                            {
                                Ok((_, config)) => {
                                    let id = s.desk.smb_panel.editing_profile_id.clone();
                                    s.smb_dispatch(SmbOp::TestConnection { id, config }, cx);
                                }
                                Err(msg) => s.alert(msg, cx),
                            }))
                            .child(div().flex_1())
                            .child(btn(cx, "smb-m-cancel", "取消", false, |s, w, cx| {
                                s.desk.smb_panel.clear_password_field(w, cx);
                                s.desk.smb_panel.modal = ModalKind::None;
                                cx.notify();
                            }))
                            .child(btn(cx, "smb-m-save", "保存配置", true, |s, w, cx| match s
                                .read_profile_draft(cx)
                            {
                                Ok((name, config)) => {
                                    let id = s.desk.smb_panel.editing_profile_id.clone();
                                    s.desk.smb_panel.clear_password_field(w, cx);
                                    s.desk.smb_panel.modal = ModalKind::None;
                                    s.smb_dispatch(SmbOp::SaveProfile { id, name, config }, cx);
                                }
                                Err(msg) => s.alert(msg, cx),
                            })),
                    )
            }
            ModalKind::Mkdir | ModalKind::Rename => {
                let heading_text = if p.modal == ModalKind::Mkdir {
                    "新建远端文件夹"
                } else {
                    "重命名条目"
                };
                card()
                    .w(px(420.))
                    .gap_3()
                    .child(title(heading_text))
                    .child(Input::new(&p.modal_name_input))
                    .child(
                        row()
                            .justify_end()
                            .gap_2()
                            .child(btn(cx, "smb-n-cancel", "取消", false, |s, _, cx| {
                                s.desk.smb_panel.modal = ModalKind::None;
                                cx.notify();
                            }))
                            .child(btn(cx, "smb-n-ok", "确定", true, |s, _, cx| {
                                s.smb_submit_name_modal(cx);
                            })),
                    )
            }
        };

        div()
            .absolute()
            .inset_0()
            .bg(gpui::rgba(0x00000066))
            .flex()
            .items_center()
            .justify_center()
            .p_6()
            .child(body)
    }
}

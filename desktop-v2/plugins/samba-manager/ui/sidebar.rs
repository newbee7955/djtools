use super::*;

impl Desktop {
    pub(super) fn smb_sidebar(&self, cx: &mut Ctx) -> Div {
        let smb = &self.desk.smb;
        let p = &self.desk.smb_panel;
        let active_id = smb.active_profile_id.as_deref();

        let mut list = col()
            .id("smb-profile-list")
            .flex_1()
            .overflow_y_scroll()
            .gap_2();
        if smb.profiles.is_empty() {
            list = list.child(hint("暂无 Samba 连接配置，点击下方按钮新增。").p_2());
        } else {
            for (idx, prof) in smb.profiles.iter().enumerate() {
                let is_active = active_id == Some(prof.id.as_str());
                let dot_color = if is_active {
                    match smb.conn_status {
                        ConnStatus::Connected => 0x16a34a,
                        ConnStatus::Connecting => 0xd97706,
                        ConnStatus::Error(_) => 0xb6402a,
                        ConnStatus::Disconnected => 0x94a3b8,
                    }
                } else {
                    0x94a3b8
                };
                let pid = prof.id.clone();
                let prof_clone = prof.clone();
                let prof_name = prof.name.clone();

                list = list.child(
                    col()
                        .p_3()
                        .rounded_lg()
                        .border_1()
                        .border_color(palette::rgb(if is_active { GREEN } else { BORDER }))
                        .bg(palette::rgb(if is_active { TINT } else { 0xffffff }))
                        .gap_2()
                        .child(
                            row()
                                .id(("smb-prof-connect", idx))
                                .cursor_pointer()
                                .gap_2()
                                .on_click(cx.listener({
                                    let id = pid.clone();
                                    move |s, _, _, cx| {
                                        if !s.busy {
                                            s.smb_dispatch(SmbOp::Connect { id: id.clone() }, cx);
                                        }
                                    }
                                }))
                                .child(div().size(px(8.)).rounded_full().bg(gpui::rgb(dot_color)))
                                .child(
                                    col()
                                        .flex_1()
                                        .child(
                                            div()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .line_clamp(1)
                                                .child(prof.name.clone()),
                                        )
                                        .child(hint(format!(
                                            "{}:{}/{}",
                                            prof.config.host, prof.config.port, prof.config.share
                                        ))),
                                ),
                        )
                        .child(
                            row()
                                .gap_1()
                                .when(is_active && smb.conn_status == ConnStatus::Connected, |d| {
                                    let id = pid.clone();
                                    d.child(small(cx, format!("smb-disc-{idx}"), "断开", false, move |s, _, cx| {
                                        s.smb_dispatch(SmbOp::Disconnect { id: id.clone() }, cx);
                                    }))
                                })
                                .child(small(cx, format!("smb-edit-{idx}"), "编辑", false, move |s, w, cx| {
                                    s.smb_open_edit_profile(prof_clone.clone(), w, cx);
                                }))
                                .child(small(cx, format!("smb-del-{idx}"), "删除", false, move |s, _, cx| {
                                    let id = pid.clone();
                                    s.confirm(
                                        format!("确认删除连接配置「{prof_name}」？删除后将断开连接并撤销其串流授权。"),
                                        cx,
                                        move |s, _, cx| s.smb_dispatch(SmbOp::DeleteProfile { id: id.clone() }, cx),
                                    );
                                })),
                        ),
                );
            }
        }

        let active_transfers = smb
            .transfers
            .iter()
            .filter(|t| t.status == TransferStatus::Transferring)
            .count();

        col()
            .w(px(248.))
            .h_full()
            .flex_none()
            .bg(palette::rgb(0xf6f9f7))
            .border_r_1()
            .border_color(palette::rgb(BORDER))
            .p_3()
            .gap_3()
            .child(
                row()
                    .justify_between()
                    .child(div().font_weight(FontWeight::BOLD).child("Samba 连接"))
                    .child(btn(cx, "smb-add-prof", "+ 新增", true, |s, w, cx| {
                        s.smb_open_new_profile(w, cx);
                    })),
            )
            .child(list)
            .child(
                col()
                    .pt_2()
                    .border_t_1()
                    .border_color(palette::rgb(BORDER))
                    .gap_2()
                    .child(btn(
                        cx,
                        "smb-toggle-transfers",
                        if p.show_transfers {
                            format!("收起传输队列 ({})", smb.transfers.len())
                        } else if active_transfers > 0 {
                            format!("传输队列（{} 进行中）", active_transfers)
                        } else {
                            format!("传输队列 ({})", smb.transfers.len())
                        },
                        active_transfers > 0,
                        |s, _, cx| {
                            s.desk.smb_panel.show_transfers = !s.desk.smb_panel.show_transfers;
                            cx.notify();
                        },
                    ))
                    .child(btn(
                        cx,
                        "smb-open-dl-dir",
                        "打开下载目录",
                        false,
                        |s, _, cx| {
                            s.smb_dispatch(SmbOp::OpenDownloadDir, cx);
                        },
                    )),
            )
    }
}

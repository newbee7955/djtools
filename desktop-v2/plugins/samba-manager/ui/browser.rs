use super::*;
use crate::dialog::Pick;

impl Desktop {
    fn filtered_sorted_entries(&self, cx: &App) -> Vec<SambaEntry> {
        let p = &self.desk.smb_panel;
        let q = p.search_input.read(cx).value().trim().to_ascii_lowercase();
        let mut items: Vec<SambaEntry> = self
            .desk
            .smb
            .entries
            .iter()
            .filter(|e| q.is_empty() || e.name.to_ascii_lowercase().contains(&q))
            .cloned()
            .collect();

        items.sort_by(|a, b| {
            // Directories stay before files regardless of sort field.
            match (a.is_dir, b.is_dir) {
                (true, false) => return std::cmp::Ordering::Less,
                (false, true) => return std::cmp::Ordering::Greater,
                _ => {}
            }
            let ord = match p.sort_by {
                SortBy::Name => a
                    .name
                    .to_ascii_lowercase()
                    .cmp(&b.name.to_ascii_lowercase()),
                SortBy::Size => a.size.cmp(&b.size),
                SortBy::Mtime => a.mtime_ms.cmp(&b.mtime_ms),
            };
            if p.sort_asc {
                ord
            } else {
                ord.reverse()
            }
        });
        items
    }

    fn on_entry_click(&mut self, pid: String, ent: SambaEntry, cx: &mut Ctx) {
        if self.busy {
            return;
        }
        if ent.is_dir {
            let next_gen = self.desk.smb.dir_gen + 1;
            self.smb_dispatch(
                SmbOp::ListDir {
                    profile_id: pid,
                    path: ent.path,
                    dir_gen: next_gen,
                },
                cx,
            );
        } else if is_text_ext(&ent.ext) {
            self.smb_dispatch(
                SmbOp::PreviewText {
                    profile_id: pid,
                    path: ent.path,
                },
                cx,
            );
        } else if is_image_ext(&ent.ext) {
            self.smb_dispatch(
                SmbOp::PreviewImage {
                    profile_id: pid,
                    path: ent.path,
                },
                cx,
            );
        } else if is_video_ext(&ent.ext) {
            self.smb_dispatch(
                SmbOp::OpenVideo {
                    profile_id: pid,
                    path: ent.path,
                },
                cx,
            );
        } else {
            self.smb_dispatch(
                SmbOp::StartDownload {
                    profile_id: pid,
                    remote_path: ent.path,
                    save_path: None,
                },
                cx,
            );
        }
    }

    pub(super) fn smb_browser(&self, cx: &mut Ctx) -> Div {
        let smb = &self.desk.smb;
        let p = &self.desk.smb_panel;

        let Some(pid) = smb.active_profile_id.clone() else {
            return col()
                .flex_1()
                .min_h_0()
                .items_center()
                .justify_center()
                .p_6()
                .gap_3()
                .child(title("未连接 Samba 共享"))
                .child(hint("请在左侧选择一个配置点击连接，或新建 Samba 配置。"))
                .child(small(
                    cx,
                    "smb-empty-add",
                    "新建连接",
                    true,
                    |s, w, cx| {
                        s.smb_open_new_profile(w, cx);
                    },
                ));
        };

        if smb.conn_status != ConnStatus::Connected {
            let status_desc = match &smb.conn_status {
                ConnStatus::Connecting => "正在连接共享，请稍候…".to_string(),
                ConnStatus::Error(err) => format!("连接失败: {err}"),
                ConnStatus::Disconnected => {
                    "当前配置未连接，点击左侧配置或下方按钮重连。".to_string()
                }
                ConnStatus::Connected => String::new(),
            };
            return col()
                .flex_1()
                .min_h_0()
                .items_center()
                .justify_center()
                .p_6()
                .gap_3()
                .child(title("等待共享就绪"))
                .child(hint(status_desc))
                .child(small(cx, "smb-retry-conn", "连接此共享", true, {
                    let id = pid.clone();
                    move |s, _, cx| {
                        s.smb_dispatch(SmbOp::Connect { id: id.clone() }, cx);
                    }
                }));
        }

        // Breadcrumb + path editor bar
        let path_bar = if p.editing_path {
            row()
                .gap_2()
                .flex_1()
                .child(div().flex_1().child(Input::new(&p.path_input)))
                .child(small(cx, "smb-path-go", "跳转", true, {
                    let id = pid.clone();
                    move |s, _, cx| {
                        let clean = s
                            .desk
                            .smb_panel
                            .path_input
                            .read(cx)
                            .value()
                            .trim()
                            .trim_matches(['/', '\\'])
                            .to_string();
                        s.desk.smb_panel.editing_path = false;
                        let next_gen = s.desk.smb.dir_gen + 1;
                        s.smb_dispatch(
                            SmbOp::ListDir {
                                profile_id: id.clone(),
                                path: clean,
                                dir_gen: next_gen,
                            },
                            cx,
                        );
                    }
                }))
                .child(small(cx, "smb-path-cancel", "取消", false, |s, _, cx| {
                    s.desk.smb_panel.editing_path = false;
                    cx.notify();
                }))
        } else {
            let mut crumbs = row().gap_1().flex_1().overflow_x_hidden().child(small(
                cx,
                "smb-crumb-root",
                "根目录",
                smb.current_path.is_empty(),
                {
                    let id = pid.clone();
                    move |s, _, cx| {
                        let next_gen = s.desk.smb.dir_gen + 1;
                        s.smb_dispatch(
                            SmbOp::ListDir {
                                profile_id: id.clone(),
                                path: String::new(),
                                dir_gen: next_gen,
                            },
                            cx,
                        );
                    }
                },
            ));
            let mut acc = String::new();
            for (i, seg) in smb
                .current_path
                .split('/')
                .filter(|s| !s.is_empty())
                .enumerate()
            {
                if !acc.is_empty() {
                    acc.push('/');
                }
                acc.push_str(seg);
                let target = acc.clone();
                let id = pid.clone();
                crumbs = crumbs.child(hint("/")).child(small(
                    cx,
                    format!("smb-crumb-{i}"),
                    seg.to_string(),
                    target == smb.current_path,
                    move |s, _, cx| {
                        let next_gen = s.desk.smb.dir_gen + 1;
                        s.smb_dispatch(
                            SmbOp::ListDir {
                                profile_id: id.clone(),
                                path: target.clone(),
                                dir_gen: next_gen,
                            },
                            cx,
                        );
                    },
                ));
            }
            crumbs.child(small(
                cx,
                "smb-edit-path",
                "输入路径",
                false,
                |s, w, cx| {
                    let cur = s.desk.smb.current_path.clone();
                    s.desk.smb_panel.editing_path = true;
                    s.desk.smb_panel.path_input.update(cx, |f, cx| {
                        f.set_value(cur, w, cx);
                        f.focus(w, cx);
                    });
                    cx.notify();
                },
            ))
        };

        let active_transfers = smb
            .transfers
            .iter()
            .filter(|t| t.status == TransferStatus::Transferring)
            .count();
        let transfer_label = if active_transfers > 0 {
            format!("传输队列 ({active_transfers})")
        } else {
            format!("传输队列 ({})", smb.transfers.len())
        };

        let toolbar = row()
            .gap_2()
            .px_4()
            .py_2()
            .border_b_1()
            .border_color(palette::rgb(BORDER))
            .child(small(cx, "smb-up", "上级", false, |s, _, cx| {
                s.smb_navigate_up(cx);
            }))
            .child(small(cx, "smb-refresh", "刷新", false, {
                let id = pid.clone();
                move |s, _, cx| {
                    let cur = s.desk.smb.current_path.clone();
                    let next_gen = s.desk.smb.dir_gen + 1;
                    s.smb_dispatch(
                        SmbOp::ListDir {
                            profile_id: id.clone(),
                            path: cur,
                            dir_gen: next_gen,
                        },
                        cx,
                    );
                }
            }))
            .child(path_bar)
            .child(div().w(px(160.)).child(Input::new(&p.search_input)));

        let action_bar = row()
            .gap_2()
            .px_4()
            .py_2()
            .border_b_1()
            .border_color(palette::rgb(BORDER))
            .child(small(cx, "smb-upload", "上传文件", true, {
                let id = pid.clone();
                move |s, _, cx| {
                    let remote_dir = s.desk.smb.current_path.clone();
                    let profile_id = id.clone();
                    s.pick(Pick::Open, cx, move |s, local_path, _, cx| {
                        s.smb_dispatch(
                            SmbOp::StartUpload {
                                profile_id,
                                local_path,
                                remote_dir,
                                overwrite: false,
                            },
                            cx,
                        );
                    });
                }
            }))
            .child(small(
                cx,
                "smb-mkdir",
                "新建文件夹",
                false,
                |s, w, cx| {
                    s.smb_open_mkdir(w, cx);
                },
            ))
            .child(small(
                cx,
                "smb-sort-name",
                if p.sort_by == SortBy::Name {
                    if p.sort_asc {
                        "名称 ↑"
                    } else {
                        "名称 ↓"
                    }
                } else {
                    "名称"
                },
                p.sort_by == SortBy::Name,
                |s, _, cx| {
                    let p = &mut s.desk.smb_panel;
                    if p.sort_by == SortBy::Name {
                        p.sort_asc = !p.sort_asc;
                    } else {
                        p.sort_by = SortBy::Name;
                        p.sort_asc = true;
                    }
                    cx.notify();
                },
            ))
            .child(small(
                cx,
                "smb-sort-size",
                if p.sort_by == SortBy::Size {
                    if p.sort_asc {
                        "大小 ↑"
                    } else {
                        "大小 ↓"
                    }
                } else {
                    "大小"
                },
                p.sort_by == SortBy::Size,
                |s, _, cx| {
                    let p = &mut s.desk.smb_panel;
                    if p.sort_by == SortBy::Size {
                        p.sort_asc = !p.sort_asc;
                    } else {
                        p.sort_by = SortBy::Size;
                        p.sort_asc = false;
                    }
                    cx.notify();
                },
            ))
            .child(small(
                cx,
                "smb-sort-mtime",
                if p.sort_by == SortBy::Mtime {
                    if p.sort_asc {
                        "时间 ↑"
                    } else {
                        "时间 ↓"
                    }
                } else {
                    "时间"
                },
                p.sort_by == SortBy::Mtime,
                |s, _, cx| {
                    let p = &mut s.desk.smb_panel;
                    if p.sort_by == SortBy::Mtime {
                        p.sort_asc = !p.sort_asc;
                    } else {
                        p.sort_by = SortBy::Mtime;
                        p.sort_asc = false;
                    }
                    cx.notify();
                },
            ))
            .child(div().flex_1())
            .child(small(
                cx,
                "smb-view-toggle",
                if p.view_mode == ViewMode::Grid {
                    "切换列表"
                } else {
                    "切换网格"
                },
                false,
                |s, _, cx| {
                    s.desk.smb_panel.view_mode = match s.desk.smb_panel.view_mode {
                        ViewMode::Grid => ViewMode::List,
                        ViewMode::List => ViewMode::Grid,
                    };
                    cx.notify();
                },
            ))
            .child(small(
                cx,
                "smb-open-dl",
                "下载目录",
                false,
                |s, _, cx| {
                    s.smb_dispatch(SmbOp::OpenDownloadDir, cx);
                },
            ))
            .child(small(
                cx,
                "smb-toggle-transfers",
                transfer_label,
                p.show_transfers,
                |s, _, cx| {
                    s.desk.smb_panel.show_transfers = !s.desk.smb_panel.show_transfers;
                    cx.notify();
                },
            ));

        let entries = self.filtered_sorted_entries(cx);
        let mut body = col()
            .id("smb-entry-scroll")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .p_4();

        if entries.is_empty() {
            body = body.child(hint("当前目录为空或无匹配项。").p_4());
        } else if p.view_mode == ViewMode::Grid {
            let mut grid = div().flex().flex_wrap().gap_3();
            for (idx, ent) in entries.into_iter().enumerate() {
                let thumb = p.thumbs.get(&(pid.clone(), ent.path.clone())).cloned();
                let kind_label = if ent.is_dir {
                    "目录"
                } else if is_image_ext(&ent.ext) {
                    "图片"
                } else if is_video_ext(&ent.ext) {
                    "视频"
                } else if is_text_ext(&ent.ext) {
                    "文本"
                } else {
                    "文件"
                };
                let ent_click = ent.clone();
                let ent_dl = ent.clone();
                let ent_ren = ent.clone();
                let ent_del = ent.clone();
                let id_c = pid.clone();
                let id_d = pid.clone();
                let id_x = pid.clone();

                let thumb_box = div()
                    .w_full()
                    .h(px(108.))
                    .rounded_md()
                    .bg(palette::rgb(0xf4f7f5))
                    .flex()
                    .items_center()
                    .justify_center()
                    .overflow_hidden()
                    .map(|d| {
                        if let Some(t) = thumb {
                            d.child(img(t).max_w_full().max_h_full())
                        } else {
                            d.child(badge(kind_label))
                        }
                    });

                grid = grid.child(
                    col()
                        .w(px(176.))
                        .p_2()
                        .gap_1()
                        .rounded_lg()
                        .border_1()
                        .border_color(palette::rgb(BORDER))
                        .bg(palette::rgb(0xffffff))
                        .child(
                            div()
                                .id(("smb-grid-open", idx))
                                .cursor_pointer()
                                .on_click(cx.listener(move |s, _, _, cx| {
                                    s.on_entry_click(id_c.clone(), ent_click.clone(), cx);
                                }))
                                .child(thumb_box),
                        )
                        .child(
                            div()
                                .text_size(px(13.))
                                .font_weight(FontWeight::MEDIUM)
                                .line_clamp(1)
                                .child(ent.name.clone()),
                        )
                        .child(hint(if ent.is_dir {
                            "文件夹".to_string()
                        } else {
                            format_bytes(ent.size)
                        }))
                        .child(
                            row()
                                .gap_1()
                                .when(!ent.is_dir, |r| {
                                    r.child(small(
                                        cx,
                                        format!("smb-gdl-{idx}"),
                                        "下载",
                                        false,
                                        move |s, _, cx| {
                                            s.smb_dispatch(
                                                SmbOp::StartDownload {
                                                    profile_id: id_d.clone(),
                                                    remote_path: ent_dl.path.clone(),
                                                    save_path: None,
                                                },
                                                cx,
                                            );
                                        },
                                    ))
                                })
                                .child(small(
                                    cx,
                                    format!("smb-gren-{idx}"),
                                    "改名",
                                    false,
                                    move |s, w, cx| {
                                        s.smb_open_rename(ent_ren.clone(), w, cx);
                                    },
                                ))
                                .child(small(
                                    cx,
                                    format!("smb-gdel-{idx}"),
                                    "删除",
                                    false,
                                    move |s, _, cx| {
                                        let target = ent_del.clone();
                                        let pid_del = id_x.clone();
                                        s.confirm(
                                            format!("确定永久删除「{}」？", target.name),
                                            cx,
                                            move |s, _, cx| {
                                                s.smb_dispatch(
                                                    SmbOp::DeleteItem {
                                                        profile_id: pid_del,
                                                        path: target.path,
                                                        is_dir: target.is_dir,
                                                    },
                                                    cx,
                                                );
                                            },
                                        );
                                    },
                                )),
                        ),
                );
            }
            body = body.child(grid);
        } else {
            let mut rows = col().gap_1();
            for (idx, ent) in entries.into_iter().enumerate() {
                let kind_label = if ent.is_dir { "目录" } else { "文件" };
                let ent_click = ent.clone();
                let ent_dl = ent.clone();
                let ent_ren = ent.clone();
                let ent_del = ent.clone();
                let id_c = pid.clone();
                let id_d = pid.clone();
                let id_x = pid.clone();

                rows = rows.child(
                    row()
                        .gap_3()
                        .px_3()
                        .py_2()
                        .rounded_md()
                        .border_1()
                        .border_color(palette::rgb(BORDER))
                        .bg(palette::rgb(0xffffff))
                        .child(badge(kind_label))
                        .child(
                            div()
                                .id(("smb-list-open", idx))
                                .flex_1()
                                .cursor_pointer()
                                .on_click(cx.listener(move |s, _, _, cx| {
                                    s.on_entry_click(id_c.clone(), ent_click.clone(), cx);
                                }))
                                .child(div().line_clamp(1).child(ent.name.clone())),
                        )
                        .child(hint(if ent.is_dir {
                            "-".to_string()
                        } else {
                            format_bytes(ent.size)
                        }))
                        .when(!ent.is_dir, |r| {
                            r.child(small(
                                cx,
                                format!("smb-ldl-{idx}"),
                                "下载",
                                false,
                                move |s, _, cx| {
                                    s.smb_dispatch(
                                        SmbOp::StartDownload {
                                            profile_id: id_d.clone(),
                                            remote_path: ent_dl.path.clone(),
                                            save_path: None,
                                        },
                                        cx,
                                    );
                                },
                            ))
                        })
                        .child(small(
                            cx,
                            format!("smb-lren-{idx}"),
                            "改名",
                            false,
                            move |s, w, cx| {
                                s.smb_open_rename(ent_ren.clone(), w, cx);
                            },
                        ))
                        .child(small(
                            cx,
                            format!("smb-ldel-{idx}"),
                            "删除",
                            false,
                            move |s, _, cx| {
                                let target = ent_del.clone();
                                let pid_del = id_x.clone();
                                s.confirm(
                                    format!("确定永久删除「{}」？", target.name),
                                    cx,
                                    move |s, _, cx| {
                                        s.smb_dispatch(
                                            SmbOp::DeleteItem {
                                                profile_id: pid_del,
                                                path: target.path,
                                                is_dir: target.is_dir,
                                            },
                                            cx,
                                        );
                                    },
                                );
                            },
                        )),
                );
            }
            body = body.child(rows);
        }

        col()
            .flex_1()
            .min_h_0()
            .child(toolbar)
            .child(action_bar)
            .child(body)
    }

    pub(super) fn smb_transfer_drawer(&self, cx: &mut Ctx) -> Div {
        let transfers = &self.desk.smb.transfers;
        let mut list = col()
            .id("smb-transfer-list")
            .max_h(px(176.))
            .overflow_y_scroll()
            .gap_1();
        if transfers.is_empty() {
            list = list.child(hint("暂无上传 / 下载传输记录。").p_2());
        } else {
            for (idx, t) in transfers.iter().enumerate() {
                let kind = match t.kind {
                    api::TransferKind::Upload => "上传",
                    api::TransferKind::Download => "下载",
                };
                let status = match t.status {
                    TransferStatus::Transferring => format!("{}% ({})", t.progress, t.speed),
                    TransferStatus::Completed => "已完成".to_string(),
                    TransferStatus::Failed => {
                        format!("失败: {}", t.error.as_deref().unwrap_or("未知错误"))
                    }
                    TransferStatus::Cancelled => "已取消".to_string(),
                };
                let tid = t.id.clone();
                list = list.child(
                    row()
                        .gap_2()
                        .px_2()
                        .py_1()
                        .rounded_md()
                        .bg(palette::rgb(0xffffff))
                        .border_1()
                        .border_color(palette::rgb(BORDER))
                        .child(badge(kind))
                        .child(div().flex_1().line_clamp(1).child(t.file_name.clone()))
                        .child(hint(format!(
                            "{} / {}",
                            format_bytes(t.transferred_bytes),
                            format_bytes(t.total_bytes)
                        )))
                        .child(hint(status))
                        .when(t.status == TransferStatus::Transferring, |r| {
                            let id = tid.clone();
                            r.child(small(
                                cx,
                                format!("smb-tcancel-{idx}"),
                                "取消",
                                false,
                                move |s, _, cx| {
                                    s.smb_dispatch(
                                        SmbOp::CancelTransfer {
                                            task_id: id.clone(),
                                        },
                                        cx,
                                    );
                                },
                            ))
                        }),
                );
            }
        }

        col()
            .border_t_1()
            .border_color(palette::rgb(BORDER))
            .bg(palette::rgb(0xf6f9f7))
            .p_3()
            .gap_2()
            .child(
                row()
                    .gap_2()
                    .child(div().font_weight(FontWeight::SEMIBOLD).child("传输队列"))
                    .child(div().flex_1())
                    .child(small(
                        cx,
                        "smb-tclear",
                        "清理已完成",
                        false,
                        |s, _, cx| {
                            s.smb_dispatch(SmbOp::ClearFinishedTransfers, cx);
                        },
                    ))
                    .child(small(cx, "smb-thide", "收起", false, |s, _, cx| {
                        s.desk.smb_panel.show_transfers = false;
                        cx.notify();
                    })),
            )
            .child(list)
    }
}

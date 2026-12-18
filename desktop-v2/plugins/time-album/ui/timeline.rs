use super::*;
use dj_studio::album::{DatePreset, GridDensity, Op as AlbumOp, PhotoCard};

impl Desktop {
    pub(super) fn album_photo_thumb(
        &self,
        card: &PhotoCard,
        size: f32,
        cx: &mut Ctx,
    ) -> Stateful<Div> {
        let p = &self.desk.album_panel;
        let thumb_img = p.thumbs.get(&(card.source_id.clone(), card.id)).cloned();
        let pid = card.id;
        let selected = p.selected_ids.contains(&pid);

        let mut box_el = col()
            .id(format!("album-card-{pid}"))
            .w(px(size))
            .gap_1()
            .p_1()
            .rounded_md()
            .border_1()
            .border_color(rgb(if selected { 0x2b8a64 } else { BORDER }))
            .bg(rgb(if selected { TINT } else { 0xffffff }))
            .cursor_pointer()
            .on_click(cx.listener(move |s, _, _, cx| {
                if !s.busy {
                    s.desk.album_panel.zoom_pct = 100;
                    s.album_dispatch(AlbumOp::OpenPhoto(pid), cx);
                }
            }))
            .child(
                div()
                    .w_full()
                    .h(px(size - 16.0))
                    .rounded_sm()
                    .bg(rgb(0xf1f5f3))
                    .flex()
                    .items_center()
                    .justify_center()
                    .when_some(thumb_img, |d, im| {
                        d.child(img(im).w_full().h_full().object_fit(ObjectFit::Cover))
                    })
                    .when(
                        !self
                            .desk
                            .album_panel
                            .thumbs
                            .contains_key(&(card.source_id.clone(), pid)),
                        |d| {
                            d.child(hint(if card.media_type == "video" {
                                "视频"
                            } else {
                                "加载中"
                            }))
                        },
                    ),
            )
            .child(
                row()
                    .gap_1()
                    .child(small(
                        cx,
                        format!("sel-{pid}"),
                        if selected { "☑" } else { "☐" },
                        selected,
                        move |s, _, cx| {
                            if !s.desk.album_panel.selected_ids.remove(&pid) {
                                s.desk.album_panel.selected_ids.insert(pid);
                            }
                            cx.notify();
                        },
                    ))
                    .child(hint(short(&card.file_name, 14)).flex_1()),
            );

        if !card.place_name.is_empty() || !card.dominant_color.is_empty() {
            let meta = if !card.place_name.is_empty() {
                card.place_name.clone()
            } else {
                card.dominant_color.clone()
            };
            box_el = box_el.child(hint(short(&meta, 14)));
        }
        box_el
    }

    pub(super) fn album_timeline_view(&self, cx: &mut Ctx) -> Div {
        let a = &self.desk.album;
        let p = &self.desk.album_panel;
        let mut page = col().flex_none().gap_4();

        if a.sources.is_empty() {
            return page.child(
                card()
                    .flex_none()
                    .gap_3()
                    .child(title("欢迎使用时光相册"))
                    .child(label("支持添加本机照片文件夹，或挂载 AWS S3 / 阿里云 OSS / 腾讯云 COS / MinIO / Cloudflare R2 只读云相册。扫描与缩略图缓存均保存在当前配置私有目录下。"))
                    .child(row().gap_2().child(btn(cx, "tl-add-local", "选择本机照片目录", true, |s, _, cx| {
                        s.pick(Pick::Directory, cx, |s, path, _, cx| {
                            s.album_dispatch(AlbumOp::AddLocalSource(path), cx);
                        });
                    })).child(btn(cx, "tl-add-s3", "配置对象存储云相册", false, |s, _, cx| {
                        s.desk.album_panel.show_source_modal = true;
                        cx.notify();
                    }))),
            );
        }

        // Source switcher chips
        let mut src_bar = row().flex_wrap().gap_2().child(hint("相册来源："));
        for src in &a.sources {
            let sid = src.id.clone();
            let active = a.active_source_id.as_deref() == Some(sid.as_str());
            src_bar = src_bar.child(small(
                cx,
                format!("src-chip-{sid}"),
                format!(
                    "{} · {} ({})",
                    if src.kind == dj_studio::album::SourceKind::S3 {
                        "云"
                    } else {
                        "本机"
                    },
                    short(&src.name, 14),
                    src.photo_count
                ),
                active,
                move |s, _, cx| s.album_dispatch(AlbumOp::SelectSource(sid.clone()), cx),
            ));
        }
        page = page.child(src_bar);

        // On This Day banner (AL-010)
        if !a.on_this_day.is_empty() {
            let mut otd = row().flex_wrap().gap_2();
            for item in a.on_this_day.iter().take(6) {
                let pid = item.id;
                otd = otd.child(small(
                    cx,
                    format!("otd-{pid}"),
                    format!("{} · {}", item.date_day, short(&item.file_name, 12)),
                    false,
                    move |s, _, cx| s.album_dispatch(AlbumOp::OpenPhoto(pid), cx),
                ));
            }
            page = page.child(
                card()
                    .flex_none()
                    .gap_2()
                    .child(title("往年今日回忆"))
                    .child(otd),
            );
        }

        // Multi-condition filter bar (AL-011..AL-013)
        let f = a.filter.clone();
        let mut date_row = row().flex_wrap().gap_2();
        for (preset, label_txt) in [
            (DatePreset::All, "全部日期"),
            (DatePreset::ThisYear, "今年"),
            (DatePreset::LastYear, "去年"),
            (DatePreset::Custom, "自定义范围"),
        ] {
            let mut nf = f.clone();
            nf.date_preset = preset;
            date_row = date_row.child(small(
                cx,
                format!("dp-{preset:?}"),
                label_txt,
                f.date_preset == preset,
                move |s, _, cx| s.apply_album_filter(nf.clone(), cx),
            ));
        }

        let mut color_row = row().flex_wrap().gap_1().child(hint("主色调："));
        for c in [
            "", "红", "橙", "黄", "绿", "青", "蓝", "紫", "白", "灰", "黑",
        ] {
            let mut nf = f.clone();
            nf.color = c.to_string();
            let text = if c.is_empty() { "全部" } else { c };
            color_row = color_row.child(small(
                cx,
                format!("col-{text}"),
                text,
                f.color == c,
                move |s, _, cx| s.apply_album_filter(nf.clone(), cx),
            ));
        }

        let density_row = row()
            .flex_wrap()
            .gap_2()
            .child(hint("视图密度："))
            .child(small(
                cx,
                "dens-c",
                "紧凑",
                p.density == GridDensity::Compact,
                |s, _, cx| {
                    s.desk.album_panel.density = GridDensity::Compact;
                    cx.notify();
                },
            ))
            .child(small(
                cx,
                "dens-s",
                "标准",
                p.density == GridDensity::Standard,
                |s, _, cx| {
                    s.desk.album_panel.density = GridDensity::Standard;
                    cx.notify();
                },
            ))
            .child(small(
                cx,
                "dens-l",
                "大图",
                p.density == GridDensity::Large,
                |s, _, cx| {
                    s.desk.album_panel.density = GridDensity::Large;
                    cx.notify();
                },
            ))
            .child(small(cx, "flt-shot", "仅看截图", f.only_screenshots, {
                let mut nf = f.clone();
                nf.only_screenshots = !nf.only_screenshots;
                move |s, _, cx| s.apply_album_filter(nf.clone(), cx)
            }))
            .child(small(
                cx,
                "flt-trash",
                if f.include_deleted {
                    "查看回收站 (开启)"
                } else {
                    "回收站"
                },
                f.include_deleted,
                {
                    let mut nf = f.clone();
                    nf.include_deleted = !nf.include_deleted;
                    move |s, _, cx| s.apply_album_filter(nf.clone(), cx)
                },
            ));

        let mut filter_card = card()
            .flex_none()
            .gap_2()
            .child(
                row()
                    .flex_wrap()
                    .gap_2()
                    .child(div().flex_1().child(Input::new(&p.search_input)))
                    .child(btn(cx, "tl-apply-search", "筛选", true, |s, _, cx| {
                        let mut nf = s.desk.album.filter.clone();
                        nf.query = s.desk.album_panel.search_input.read(cx).value().to_string();
                        if nf.date_preset == DatePreset::Custom {
                            nf.date_from = s
                                .desk
                                .album_panel
                                .date_from_input
                                .read(cx)
                                .value()
                                .trim()
                                .to_string();
                            nf.date_to = s
                                .desk
                                .album_panel
                                .date_to_input
                                .read(cx)
                                .value()
                                .trim()
                                .to_string();
                        }
                        s.apply_album_filter(nf, cx);
                    }))
                    .child(btn(
                        cx,
                        "tl-reset-filter",
                        "重置全部条件",
                        false,
                        |s, w, cx| {
                            s.desk
                                .album_panel
                                .search_input
                                .update(cx, |i, cx| i.set_value(String::new(), w, cx));
                            s.apply_album_filter(PhotoFilter::default(), cx);
                        },
                    )),
            )
            .child(date_row)
            .when(f.date_preset == DatePreset::Custom, |d| {
                d.child(
                    row()
                        .gap_2()
                        .child(div().flex_1().child(Input::new(&p.date_from_input)))
                        .child(div().flex_1().child(Input::new(&p.date_to_input))),
                )
            })
            .child(color_row)
            .child(density_row);

        if !f.smart_tag.is_empty() || !f.place_name.is_empty() || !f.person_ids.is_empty() {
            filter_card = filter_card.child(hint(format!(
                "当前附加筛选：场景[{}] 地点[{}] 人物数[{}]",
                f.smart_tag,
                f.place_name,
                f.person_ids.len()
            )));
        }
        page = page.child(filter_card);

        // Batch bar
        if !p.selected_ids.is_empty() {
            let ids: Vec<i64> = p.selected_ids.iter().copied().collect();
            let count = ids.len();
            let mut batch = row()
                .flex_wrap()
                .p_3()
                .rounded_md()
                .bg(rgb(TINT))
                .gap_2()
                .child(badge(format!("已选中 {count} 张照片")));
            if f.include_deleted {
                batch = batch
                    .child(btn(cx, "tl-restore", "从回收站恢复", true, {
                        let ids = ids.clone();
                        move |s, _, cx| {
                            s.desk.album_panel.selected_ids.clear();
                            s.album_dispatch(AlbumOp::RestorePhotos(ids.clone()), cx);
                        }
                    }))
                    .child(btn(cx, "tl-purge", "清理本地索引", false, {
                        let ids = ids.clone();
                        move |s, _, cx| {
                            let ids = ids.clone();
                            s.confirm(
                                "仅清除本地缩略图和索引记录（不改动源磁盘文件）？",
                                cx,
                                move |s, _, cx| {
                                    s.desk.album_panel.selected_ids.clear();
                                    s.album_dispatch(AlbumOp::PurgePhotos(ids.clone()), cx);
                                },
                            );
                        }
                    }));
            } else {
                batch = batch
                    .child(btn(
                        cx,
                        "tl-batch-vision",
                        "批量计算视觉标签",
                        false,
                        {
                            let ids = ids.clone();
                            let cur_gen = a.source_gen;
                            move |s, _, cx| {
                                s.album_dispatch(
                                    AlbumOp::RunBatchVision {
                                        source_gen: cur_gen,
                                        photo_ids: ids.clone(),
                                    },
                                    cx,
                                );
                            }
                        },
                    ))
                    .child(btn(cx, "tl-batch-trash", "移入相册回收站", false, {
                        let ids = ids.clone();
                        move |s, _, cx| {
                            s.desk.album_panel.selected_ids.clear();
                            s.album_dispatch(AlbumOp::TrashPhotos(ids.clone()), cx);
                        }
                    }));
            }
            batch = batch.child(small(
                cx,
                "tl-clear-sel",
                "取消选择",
                false,
                |s, _, cx| {
                    s.desk.album_panel.selected_ids.clear();
                    cx.notify();
                },
            ));
            page = page.child(batch);
        }

        // Photo timeline grouped by day (AL-009)
        let card_size = match p.density {
            GridDensity::Compact => 124.0,
            GridDensity::Standard => 160.0,
            GridDensity::Large => 210.0,
        };
        if a.sections.is_empty() {
            page = page.child(card().child(label("当前筛选条件下没有匹配的照片。")));
        } else {
            for sec in a.sections.iter().take(40) {
                let mut grid = row().flex_wrap().gap_2();
                for photo in &sec.photos {
                    grid = grid.child(self.album_photo_thumb(photo, card_size, cx));
                }
                page = page.child(
                    col()
                        .flex_none()
                        .gap_2()
                        .child(
                            row()
                                .gap_2()
                                .child(title(sec.label.clone()))
                                .child(badge(format!("{} 项", sec.count))),
                        )
                        .child(grid),
                );
            }
        }
        page
    }
}

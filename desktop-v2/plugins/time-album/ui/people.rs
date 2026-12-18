use super::*;
use dj_studio::album::Op as AlbumOp;

impl Desktop {
    pub(super) fn album_people_view(&self, cx: &mut Ctx) -> Div {
        let a = &self.desk.album;
        let p = &self.desk.album_panel;
        let cur_gen = a.source_gen;
        let mut page = col().flex_none().gap_4();

        let idle_on = a.idle_face_scan;
        page = page.child(
            card()
                .flex_none()
                .gap_3()
                .child(
                    row()
                        .flex_wrap()
                        .gap_2()
                        .child(title("人物与人脸识别"))
                        .child(badge(if a.face_model_ready {
                            "离线人脸模型已就绪 (SCRFD + ArcFace)"
                        } else {
                            "未安装人脸模型 · 请前往 设置 -> 相册本地模型 下载/导入"
                        }))
                        .child(div().flex_1())
                        .child(small(
                            cx,
                            "ppl-idle-toggle",
                            if idle_on { "闲时扫描：开" } else { "闲时扫描：关" },
                            idle_on,
                            move |s, _, cx| {
                                s.album_dispatch(AlbumOp::ToggleIdleFaceScan(!idle_on), cx);
                            },
                        )),
                )
                .child(hint(format!(
                    "未扫描照片 {} 张 · 尚未检出人脸 {} 张",
                    a.unscanned_faces, a.missing_faces_count
                )))
                .child(
                    row()
                        .flex_wrap()
                        .gap_2()
                        .child(btn(cx, "ppl-scan", "全速增量扫描", true, move |s, _, cx| {
                            s.album_dispatch(
                                AlbumOp::ScanFaces {
                                    source_gen: cur_gen,
                                    only_missing: false,
                                },
                                cx,
                            );
                        }))
                        .child(btn(cx, "ppl-miss", "补扫未检出人脸", false, move |s, _, cx| {
                            s.album_dispatch(
                                AlbumOp::ScanFaces {
                                    source_gen: cur_gen,
                                    only_missing: true,
                                },
                                cx,
                            );
                        }))
                        .child(btn(cx, "ppl-recluster", format!("使用缓存重新分组 (阈值 {:.2})", p.cluster_threshold), false, move |s, _, cx| {
                            let threshold = s.desk.album_panel.cluster_threshold;
                            s.album_dispatch(AlbumOp::ReclusterCachedFaces { threshold }, cx);
                        }))
                        .child(small(cx, "ppl-th-down", "宽松 -0.05", false, |s, _, cx| {
                            s.desk.album_panel.cluster_threshold = (s.desk.album_panel.cluster_threshold - 0.05).max(0.30);
                            cx.notify();
                        }))
                        .child(small(cx, "ppl-th-up", "严格 +0.05", false, |s, _, cx| {
                            s.desk.album_panel.cluster_threshold = (s.desk.album_panel.cluster_threshold + 0.05).min(0.80);
                            cx.notify();
                        }))
                        .child(btn(cx, "ppl-reset", "清空自动标记再扫描", false, move |s, _, cx| {
                            s.confirm(
                                "将先为当前人物分组创建快照备份，然后清空非手动标记并重扫。继续？",
                                cx,
                                move |s, _, cx| {
                                    s.album_dispatch(AlbumOp::ResetAndRescanFaces { source_gen: cur_gen }, cx);
                                },
                            );
                        })),
                ),
        );

        // Create Person manually (AL-031 / AL-045)
        page = page.child(
            card()
                .flex_none()
                .gap_2()
                .child(title("新建人物 / 家庭成员"))
                .child(
                    row()
                        .flex_wrap()
                        .gap_2()
                        .child(div().flex_1().child(Input::new(&p.person_name_input)))
                        .child(div().w(px(180.)).child(Input::new(&p.birthday_input)))
                        .child(small(
                            cx,
                            "ppl-new-fam",
                            "家庭成员",
                            p.person_is_family,
                            |s, _, cx| {
                                s.desk.album_panel.person_is_family =
                                    !s.desk.album_panel.person_is_family;
                                cx.notify();
                            },
                        ))
                        .child(btn(cx, "ppl-create", "新建人物", true, |s, w, cx| {
                            let name = s
                                .desk
                                .album_panel
                                .person_name_input
                                .read(cx)
                                .value()
                                .to_string();
                            let birthday = s
                                .desk
                                .album_panel
                                .birthday_input
                                .read(cx)
                                .value()
                                .to_string();
                            let is_family = s.desk.album_panel.person_is_family;
                            s.desk
                                .album_panel
                                .person_name_input
                                .update(cx, |i, cx| i.set_value(String::new(), w, cx));
                            s.desk
                                .album_panel
                                .birthday_input
                                .update(cx, |i, cx| i.set_value(String::new(), w, cx));
                            s.album_dispatch(
                                AlbumOp::CreatePerson {
                                    name,
                                    birthday,
                                    is_family,
                                },
                                cx,
                            );
                        })),
                ),
        );

        // People list
        let mut plist = row().flex_wrap().gap_2();
        for person in &a.people {
            let pid = person.id;
            let active = a.active_person_id == Some(pid);
            let mut label_str = format!("{} ({})", person.name, person.photo_count);
            if person.is_family {
                label_str.push_str(" ★家庭");
            }
            plist = plist.child(btn(
                cx,
                format!("ppl-card-{pid}"),
                label_str,
                active,
                move |s, _, cx| s.album_dispatch(AlbumOp::SelectPerson(Some(pid)), cx),
            ));
        }
        page = page.child(
            card()
                .flex_none()
                .gap_2()
                .child(title(format!("人物列表 ({})", a.people.len())))
                .when(a.people.is_empty(), |d| {
                    d.child(label("暂无已识别或新建人物。"))
                })
                .child(plist),
        );

        // Active Person detail & curation (AL-031..AL-034)
        if let Some(active_id) = a.active_person_id {
            if let Some(person) = a.people.iter().find(|x| x.id == active_id) {
                let mut merge_btns = row().flex_wrap().gap_1().child(hint("并入目标："));
                for other in a.people.iter().filter(|x| x.id != active_id) {
                    let oid = other.id;
                    let oname = other.name.clone();
                    merge_btns = merge_btns.child(small(
                        cx,
                        format!("ppl-mrg-{oid}"),
                        oname.clone(),
                        false,
                        move |s, _, cx| {
                            s.confirm(
                                format!("将当前人物全部照片合并到「{oname}」？"),
                                cx,
                                move |s, _, cx| {
                                    s.album_dispatch(
                                        AlbumOp::MergePeople {
                                            target_id: oid,
                                            source_id: active_id,
                                        },
                                        cx,
                                    );
                                },
                            );
                        },
                    ));
                }

                let mut photos_grid = row().flex_wrap().gap_2();
                for ph in &a.active_person_photos {
                    photos_grid = photos_grid.child(self.album_photo_thumb(ph, 150.0, cx));
                }

                let sel: Vec<i64> = p.selected_ids.iter().copied().collect();
                page = page.child(
                    card()
                        .flex_none()
                        .gap_3()
                        .child(
                            row()
                                .flex_wrap()
                                .gap_2()
                                .child(title(format!("人物档案：{}", person.name)))
                                .when(!person.birthday.is_empty(), |d| {
                                    d.child(badge(format!("生日 {}", person.birthday)))
                                })
                                .child(div().flex_1())
                                .child(small(
                                    cx,
                                    "ppl-del",
                                    "删除人物分组",
                                    false,
                                    move |s, _, cx| {
                                        s.confirm(
                                            "删除人物分组（照片仍保留在图库中）？",
                                            cx,
                                            move |s, _, cx| {
                                                s.album_dispatch(
                                                    AlbumOp::DeletePerson(active_id),
                                                    cx,
                                                );
                                            },
                                        );
                                    },
                                )),
                        )
                        .child(
                            row()
                                .flex_wrap()
                                .gap_2()
                                .child(div().flex_1().child(Input::new(&p.rename_person_input)))
                                .child(btn(cx, "ppl-rename", "重命名", true, move |s, w, cx| {
                                    let name = s
                                        .desk
                                        .album_panel
                                        .rename_person_input
                                        .read(cx)
                                        .value()
                                        .to_string();
                                    s.desk
                                        .album_panel
                                        .rename_person_input
                                        .update(cx, |i, cx| i.set_value(String::new(), w, cx));
                                    s.album_dispatch(
                                        AlbumOp::RenamePerson {
                                            person_id: active_id,
                                            name,
                                        },
                                        cx,
                                    );
                                }))
                                .child(small(
                                    cx,
                                    "ppl-fam-toggle",
                                    if person.is_family {
                                        "取消家庭成员"
                                    } else {
                                        "设为家庭成员"
                                    },
                                    person.is_family,
                                    {
                                        let bday = person.birthday.clone();
                                        let next_fam = !person.is_family;
                                        move |s, _, cx| {
                                            s.album_dispatch(
                                                AlbumOp::SetPersonBirthday {
                                                    person_id: active_id,
                                                    birthday: bday.clone(),
                                                    is_family: next_fam,
                                                },
                                                cx,
                                            );
                                        }
                                    },
                                )),
                        )
                        .child(merge_btns)
                        .when(!sel.is_empty(), |d| {
                            let sel_cover = sel[0];
                            let sel_add = sel.clone();
                            let sel_split = sel.clone();
                            d.child(
                                row()
                                    .flex_wrap()
                                    .gap_2()
                                    .p_2()
                                    .rounded_md()
                                    .bg(rgb(TINT))
                                    .child(badge(format!("已选 {} 张", sel.len())))
                                    .child(small(
                                        cx,
                                        "ppl-set-cover",
                                        "设第一张为封面",
                                        false,
                                        move |s, _, cx| {
                                            s.album_dispatch(
                                                AlbumOp::SetPersonCover {
                                                    person_id: active_id,
                                                    photo_id: sel_cover,
                                                },
                                                cx,
                                            );
                                        },
                                    ))
                                    .child(small(
                                        cx,
                                        "ppl-batch-add",
                                        "关联到该人物",
                                        true,
                                        move |s, _, cx| {
                                            s.album_dispatch(
                                                AlbumOp::AssignPhotosToPerson {
                                                    photo_ids: sel_add.clone(),
                                                    person_id: active_id,
                                                },
                                                cx,
                                            );
                                        },
                                    ))
                                    .child(div().w(px(160.)).child(Input::new(&p.split_name_input)))
                                    .child(small(
                                        cx,
                                        "ppl-split",
                                        "拆出为新人物",
                                        false,
                                        move |s, w, cx| {
                                            let new_name = s
                                                .desk
                                                .album_panel
                                                .split_name_input
                                                .read(cx)
                                                .value()
                                                .to_string();
                                            s.desk
                                                .album_panel
                                                .split_name_input
                                                .update(cx, |i, cx| {
                                                    i.set_value(String::new(), w, cx)
                                                });
                                            s.album_dispatch(
                                                AlbumOp::SplitPersonPhotos {
                                                    from_person_id: active_id,
                                                    photo_ids: sel_split.clone(),
                                                    new_name,
                                                },
                                                cx,
                                            );
                                        },
                                    )),
                            )
                        })
                        .child(photos_grid),
                );
            }
        }

        // Old cluster backup viewer & restore (AL-030)
        if !a.cluster_backups.is_empty() {
            let mut bks = col().gap_2();
            for bk in &a.cluster_backups {
                let bid = bk.id;
                bks = bks.child(
                    row()
                        .gap_2()
                        .child(badge(date(bk.created_at)))
                        .child(label(bk.summary.clone()).flex_1())
                        .child(small(
                            cx,
                            format!("bk-rest-{bid}"),
                            "恢复此旧分组",
                            false,
                            move |s, _, cx| {
                                s.confirm(
                                    "恢复旧的人物分组快照？将覆盖当前未锁定分组。",
                                    cx,
                                    move |s, _, cx| {
                                        s.album_dispatch(AlbumOp::RestoreClusterBackup(bid), cx);
                                    },
                                );
                            },
                        )),
                );
            }
            page = page.child(
                card()
                    .flex_none()
                    .gap_2()
                    .child(title("历史人物分组备份"))
                    .child(bks),
            );
        }

        page
    }
}

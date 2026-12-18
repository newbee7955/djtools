use super::*;
use dj_studio::album::Op as AlbumOp;

impl Desktop {
    pub(super) fn album_viewer_modal(&self, cx: &mut Ctx) -> Div {
        let a = &self.desk.album;
        let p = &self.desk.album_panel;
        let Some(detail) = &a.selected_photo else {
            return div();
        };
        let card_info = &detail.card;
        let pid = card_info.id;
        let preview = p
            .original_img
            .clone()
            .or_else(|| p.thumbs.get(&(card_info.source_id.clone(), pid)).cloned());

        // Find prev / next IDs inside active timeline sections
        let flat: Vec<i64> = a
            .sections
            .iter()
            .flat_map(|s| s.photos.iter().map(|ph| ph.id))
            .collect();
        let pos = flat.iter().position(|&id| id == pid);
        let prev_id = pos
            .and_then(|i| i.checked_sub(1))
            .and_then(|i| flat.get(i).copied());
        let next_id = pos.and_then(|i| flat.get(i + 1).copied());

        let mut tags_row = row().flex_wrap().gap_1();
        for t in &card_info.custom_tags {
            let tag = t.clone();
            tags_row = tags_row.child(small(
                cx,
                format!("rm-tag-{t}"),
                format!("{t} ✕"),
                false,
                move |s, _, cx| {
                    s.album_dispatch(
                        AlbumOp::RemoveCustomTag {
                            photo_id: pid,
                            tag: tag.clone(),
                        },
                        cx,
                    );
                },
            ));
        }

        let mut people_links = row().flex_wrap().gap_1();
        for person in &a.people {
            let person_id = person.id;
            let linked = detail.faces.iter().any(|f| f.person_id == Some(person_id));
            people_links = people_links.child(small(
                cx,
                format!("vw-p-{person_id}"),
                if linked {
                    format!("✓ {}", person.name)
                } else {
                    person.name.clone()
                },
                linked,
                move |s, _, cx| {
                    if linked {
                        s.album_dispatch(
                            AlbumOp::RemovePhotoFromPerson {
                                photo_id: pid,
                                person_id,
                            },
                            cx,
                        );
                    } else {
                        s.album_dispatch(
                            AlbumOp::AssignPhotoToPerson {
                                photo_id: pid,
                                person_id,
                            },
                            cx,
                        );
                    }
                },
            ));
        }

        let view_w = (680.0 * (p.zoom_pct as f32 / 100.0)).clamp(320.0, 1400.0);

        div()
            .absolute()
            .inset_0()
            .bg(gpui::rgba(0x00000088))
            .flex()
            .items_center()
            .justify_center()
            .p_4()
            .child(
                row()
                    .w_full()
                    .h_full()
                    .bg(rgb(0xffffff))
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(BORDER))
                    .overflow_hidden()
                    .child(
                        col()
                            .flex_1()
                            .min_h_0()
                            .bg(rgb(0x161918))
                            .p_3()
                            .gap_2()
                            .child(
                                row()
                                    .gap_2()
                                    .when_some(prev_id, |r, prev| {
                                        r.child(btn(cx, "vw-prev", "← 上一张", false, move |s, _, cx| {
                                            s.album_dispatch(AlbumOp::OpenPhoto(prev), cx);
                                        }))
                                    })
                                    .when_some(next_id, |r, next| {
                                        r.child(btn(cx, "vw-next", "下一张 →", false, move |s, _, cx| {
                                            s.album_dispatch(AlbumOp::OpenPhoto(next), cx);
                                        }))
                                    })
                                    .child(small(cx, "vw-zout", "缩小", false, |s, _, cx| {
                                        s.desk.album_panel.zoom_pct = s.desk.album_panel.zoom_pct.saturating_sub(25).max(50);
                                        cx.notify();
                                    }))
                                    .child(badge(format!("{}%", p.zoom_pct)))
                                    .child(small(cx, "vw-zin", "放大", false, |s, _, cx| {
                                        s.desk.album_panel.zoom_pct = (s.desk.album_panel.zoom_pct + 25).min(200);
                                        cx.notify();
                                    }))
                                    .child(small(cx, "vw-reset", "复位", false, |s, _, cx| {
                                        s.desk.album_panel.zoom_pct = 100;
                                        cx.notify();
                                    }))
                                    .child(div().flex_1())
                                    .child(btn(cx, "vw-close", "关闭 (Esc)", false, |s, _, cx| {
                                        s.album_dispatch(AlbumOp::ClosePhoto, cx);
                                    })),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_h_0()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .when_some(preview, |d, im| {
                                        d.child(img(im).w(px(view_w)).h_full().object_fit(ObjectFit::Contain))
                                    }),
                            ),
                    )
                    .child(
                        col()
                            .id("viewer-meta-scroll")
                            .w(px(330.))
                            .flex_none()
                            .overflow_y_scroll()
                            .p_4()
                            .gap_3()
                            .border_l_1()
                            .border_color(rgb(BORDER))
                            .child(title(card_info.file_name.clone()))
                            .child(hint(format!(
                                "{} · {}×{} · {:.1} KB",
                                card_info.date_day,
                                card_info.width,
                                card_info.height,
                                detail.size_bytes as f64 / 1024.0
                            )))
                            .when(!detail.model.is_empty(), |d| {
                                d.child(hint(format!(
                                    "{} {} · {} {} {} {}",
                                    detail.make, detail.model, detail.f_number, detail.exposure, detail.iso, detail.focal_length
                                )))
                            })
                            .when(!card_info.place_name.is_empty(), |d| {
                                d.child(badge(format!("地点：{}", card_info.place_name)))
                            })
                            .child(
                                card()
                                    .flex_none()
                                    .gap_2()
                                    .child(label("人物标记与关联"))
                                    .child(people_links),
                            )
                            .child(
                                card()
                                    .flex_none()
                                    .gap_2()
                                    .child(label("标签"))
                                    .when(!card_info.smart_tags.is_empty(), |d| {
                                        d.child(hint(format!("智能：{}", card_info.smart_tags.join(" · "))))
                                    })
                                    .child(tags_row)
                                    .child(
                                        row()
                                            .gap_1()
                                            .child(div().flex_1().child(Input::new(&p.new_tag_input)))
                                            .child(small(cx, "vw-add-tag", "添加", true, move |s, w, cx| {
                                                let tag = s.desk.album_panel.new_tag_input.read(cx).value().to_string();
                                                s.desk.album_panel.new_tag_input.update(cx, |i, cx| i.set_value(String::new(), w, cx));
                                                s.album_dispatch(AlbumOp::AddCustomTag { photo_id: pid, tag }, cx);
                                            })),
                                    ),
                            )
                            .child(
                                card()
                                    .flex_none()
                                    .gap_2()
                                    .child(label("AI 视觉解读与以图找相似"))
                                    .when(!card_info.ai_caption.is_empty(), |d| d.child(label(card_info.ai_caption.clone())))
                                    .when(!a.ai_answer.is_empty(), |d| d.child(badge(a.ai_answer.clone())))
                                    .child(Input::new(&p.ai_question_input))
                                    .child(
                                        row()
                                            .flex_wrap()
                                            .gap_1()
                                            .child(small(cx, "vw-ai-ask", "发送 AI 分析", true, move |s, _, cx| {
                                                let Some(model) = s.desk.ai.chat("vision") else {
                                                    return s.alert("请先在「设置 -> 全局 AI 服务」配置支持视觉的模型", cx);
                                                };
                                                let sel = dj_studio::selection(model);
                                                let q = s.desk.album_panel.ai_question_input.read(cx).value().to_string();
                                                let msg = format!("确认使用视觉模型进行分析？\n将上传当前照片元信息与提问。");
                                                s.confirm(msg, cx, move |s, _, cx| {
                                                    s.album_dispatch(
                                                        AlbumOp::AnalyzePhotoWithAi {
                                                            photo_id: pid,
                                                            selection: Some(sel),
                                                            question: (!q.trim().is_empty()).then_some(q),
                                                        },
                                                        cx,
                                                    );
                                                });
                                            }))
                                            .child(small(cx, "vw-similar", "查找相似", false, move |s, _, cx| {
                                                s.desk.album_panel.tab = dj_studio::album::Tab::Discover;
                                                s.album_dispatch(AlbumOp::FindSimilarToPhoto(pid), cx);
                                                s.album_dispatch(AlbumOp::ClosePhoto, cx);
                                            })),
                                    ),
                            )
                            .child(
                                card()
                                    .flex_none()
                                    .gap_2()
                                    .child(label("文件操作"))
                                    .child(
                                        row()
                                            .gap_1()
                                            .child(div().flex_1().child(Input::new(&p.rename_input)))
                                            .child(small(cx, "vw-rename", "重命名", false, move |s, _, cx| {
                                                let new_name = s.desk.album_panel.rename_input.read(cx).value().to_string();
                                                s.album_dispatch(AlbumOp::RenamePhoto { photo_id: pid, new_name }, cx);
                                            })),
                                    )
                                    .child(
                                        row()
                                            .flex_wrap()
                                            .gap_1()
                                            .child(small(cx, "vw-copy-path", "复制路径", false, move |s, _, cx| {
                                                s.album_dispatch(AlbumOp::CopyFilePath(pid), cx);
                                            }))
                                            .child(small(cx, "vw-reveal", "打开所在目录", false, move |s, _, cx| {
                                                s.album_dispatch(AlbumOp::RevealInExplorer(pid), cx);
                                            }))
                                            .child(small(cx, "vw-trash", "移入回收站", false, move |s, _, cx| {
                                                s.album_dispatch(AlbumOp::TrashPhotos(vec![pid]), cx);
                                            })),
                                    ),
                            ),
                    ),
            )
    }
}

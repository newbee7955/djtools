use super::*;
use dj_studio::album::Op as AlbumOp;

impl Desktop {
    pub(super) fn album_discover_view(&self, cx: &mut Ctx) -> Div {
        let a = &self.desk.album;
        let p = &self.desk.album_panel;
        let cur_gen = a.source_gen;
        let mut page = col().flex_none().gap_4();

        let ai_on = a.ai_enabled;
        page = page.child(
            card()
                .flex_none()
                .gap_3()
                .child(
                    row()
                        .flex_wrap()
                        .gap_2()
                        .child(title("发现 · 视觉索引与智能搜图"))
                        .child(badge(if ai_on {
                            "已授权端侧分析"
                        } else {
                            "默认关闭 · 需先授权开启"
                        }))
                        .when(a.vision_model_ready, |r| r.child(badge("本地视觉模型就绪")))
                        .child(div().flex_1())
                        .child(btn(
                            cx,
                            "disc-consent",
                            if ai_on {
                                "关闭智能分析"
                            } else {
                                "授权开启智能分析"
                            },
                            !ai_on,
                            move |s, _, cx| {
                                s.album_dispatch(AlbumOp::ToggleAiConsent(!ai_on), cx);
                            },
                        )),
                )
                .child(hint(format!(
                    "待构建视觉特征与色彩索引：{} 张",
                    a.unindexed_visual
                )))
                .child(
                    row()
                        .flex_wrap()
                        .gap_2()
                        .child(btn(
                            cx,
                            "disc-idx",
                            "构建/续建视觉索引",
                            true,
                            move |s, _, cx| {
                                s.album_dispatch(
                                    AlbumOp::RunVisualIndex {
                                        source_gen: cur_gen,
                                        resume: true,
                                    },
                                    cx,
                                );
                            },
                        ))
                        .child(btn(
                            cx,
                            "disc-ref-img",
                            "以图搜图（选择本地参考图）",
                            false,
                            |s, _, cx| {
                                s.pick(Pick::Open, cx, |s, path, _, cx| {
                                    s.album_dispatch(AlbumOp::VisualSearchImage { path }, cx);
                                });
                            },
                        )),
                ),
        );

        // Text + Year + Person visual search (AL-036)
        let mut pick_people = row().flex_wrap().gap_1().child(hint("限定人物："));
        for person in &a.people {
            let pid = person.id;
            let on = p.group_pick_ids.contains(&pid);
            pick_people = pick_people.child(small(
                cx,
                format!("disc-p-{pid}"),
                person.name.clone(),
                on,
                move |s, _, cx| {
                    if !s.desk.album_panel.group_pick_ids.remove(&pid) {
                        s.desk.album_panel.group_pick_ids.insert(pid);
                    }
                    cx.notify();
                },
            ));
        }

        page = page.child(
            card()
                .flex_none()
                .gap_2()
                .child(title("多条件自然语言搜图"))
                .child(
                    row()
                        .flex_wrap()
                        .gap_2()
                        .child(div().flex_1().child(Input::new(&p.visual_query_input)))
                        .child(div().w(px(140.)).child(Input::new(&p.visual_year_input)))
                        .child(btn(cx, "disc-search", "智能搜图", true, |s, _, cx| {
                            let query = s
                                .desk
                                .album_panel
                                .visual_query_input
                                .read(cx)
                                .value()
                                .to_string();
                            let year = s
                                .desk
                                .album_panel
                                .visual_year_input
                                .read(cx)
                                .value()
                                .trim()
                                .to_string();
                            let person_ids: Vec<i64> =
                                s.desk.album_panel.group_pick_ids.iter().copied().collect();
                            s.album_dispatch(
                                AlbumOp::VisualSearchText {
                                    query,
                                    person_ids,
                                    year,
                                },
                                cx,
                            );
                        })),
                )
                .when(!a.people.is_empty(), |d| d.child(pick_people)),
        );

        let mut grid = row().flex_wrap().gap_2();
        for card_item in &a.search_results {
            grid = grid.child(self.album_photo_thumb(card_item, 160.0, cx));
        }
        page.child(
            card()
                .flex_none()
                .gap_2()
                .child(title(format!("检索结果 ({})", a.search_results.len())))
                .when(a.search_results.is_empty(), |d| {
                    d.child(label("输入关键词或选择参考图开始相似照片查找。"))
                })
                .child(grid),
        )
    }
}

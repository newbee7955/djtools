use super::*;
impl Desktop {
    pub(in crate::view::studio) fn ask(&mut self, cx: &mut Ctx) {
        let question = self.val("ask", cx).trim().to_string();
        if question.is_empty() {
            self.alert("请输入问题", cx);
            return;
        }
        let facets = self.facets(cx);
        if facets.invalid_dates {
            return self.alert("请修正筛选日期", cx);
        }
        let conversation = self.desk.lib.chat.as_ref().map(|c| c.id);
        let d = &self.desk;
        let mut targets = Vec::new();
        let selection = if d.external {
            let Some(p) = d.ai.chat("ask") else {
                self.alert("请在应用设置的 AI 服务中为问答分配一个已启用的模型", cx);
                return;
            };
            targets.push(format!(
                "问答模型  {}\n{}\n发送问题和匹配的已发布资料标题、摘录。继续会话时还会发送最近的问答与早期对话摘要。",
                p.model, p.base_url
            ));
            Some(dj_studio::selection(p))
        } else {
            None
        };
        let vectors = d.options.semantic.then(|| d.ai.embedding_id());
        if vectors.is_some() && self.vector_remote() {
            targets.push(format!("向量模型  {}\n仅发送问题。", self.vector_label()));
        }
        let req = if selection.is_none() && vectors.is_none() && facets.empty() {
            Op::Knowledge(K::Ask {
                conversation,
                question,
            })
        } else {
            Op::AskModel {
                facets: Box::new(facets),
                selection,
                vectors,
                conversation,
                question,
            }
        };
        if targets.is_empty() {
            self.request(req, Some(Page::Ask), cx)
        } else {
            self.confirm(
                format!("是否允许本次提问访问以下服务？\n\n{}", targets.join("\n\n")),
                cx,
                move |s, _, cx| s.request(req, Some(Page::Ask), cx),
            )
        }
    }
    pub(super) fn chat(&self, cx: &mut Ctx) -> impl IntoElement {
        let d = &self.desk;
        let mut list = col().id("threads").flex_1().overflow_y_scroll().gap_1();
        for c in &d.lib.conversations {
            let id = c.id;
            list = list.child(side(
                cx,
                format!("thread-{id}"),
                short(&c.title, 9),
                d.lib.chat.as_ref().is_some_and(|t| t.id == id),
                move |s, _, cx| s.request(Op::Knowledge(K::Chat { id }), Some(Page::Ask), cx),
            ))
        }
        let mut menu = rail()
            .child(btn(cx, "new-chat", "＋  新对话", true, |s, _, cx| {
                s.desk.lib.chat = None;
                s.desk.chat_id = None;
                cx.notify()
            }))
            .child(hint("最近对话").mt_2())
            .child(list);
        if let Some(c) = &d.lib.chat {
            let id = c.id;
            menu = menu.child(self.field("chat-name")).child(small(
                cx,
                "rename-chat",
                "重命名",
                false,
                move |s, _, cx| {
                    s.request(
                        Op::RenameChat(id, s.val("chat-name", cx)),
                        Some(Page::Ask),
                        cx,
                    )
                },
            ));
            menu = menu.child(btn(
                cx,
                "remove-chat",
                "删除本次对话",
                false,
                move |s, _, cx| {
                    s.confirm(
                        "删除本次对话及其摘要？删除后无法恢复。",
                        cx,
                        move |s, _, cx| {
                            s.request(Op::Knowledge(K::DeleteChat { id }), Some(Page::Ask), cx)
                        },
                    )
                },
            ));
        }
        let mut transcript = col().id("answers").flex_1().overflow_y_scroll().gap_4();
        if let Some(thread) = &d.lib.chat {
            let offset = d.lib.offset;
            let id = thread.id;
            if offset > 0 || !thread.summary.is_empty() {
                transcript = transcript.child(
                    row()
                        .flex_none()
                        .when(!thread.summary.is_empty(), |r| {
                            r.child(small(
                                cx,
                                "earlier",
                                "更早的消息",
                                false,
                                move |s, _, cx| {
                                    s.request(Op::ChatPage(id, offset + 3), Some(Page::Ask), cx)
                                },
                            ))
                        })
                        .when(offset > 0, |r| {
                            r.child(small(
                                cx,
                                "later",
                                "更新的消息",
                                false,
                                move |s, _, cx| {
                                    s.request(
                                        Op::ChatPage(id, offset.saturating_sub(3)),
                                        Some(Page::Ask),
                                        cx,
                                    )
                                },
                            ))
                            .child(small(
                                cx,
                                "latest",
                                "回到最新",
                                false,
                                move |s, _, cx| s.request(Op::ChatPage(id, 0), Some(Page::Ask), cx),
                            ))
                        }),
                );
            }
            if !thread.summary.is_empty() {
                transcript = transcript.child(
                    card()
                        .flex_none()
                        .child(label("更早的对话摘要"))
                        .child(label(thread.summary.clone())),
                )
            }
            if thread.turns.is_empty() {
                transcript = transcript.child(label("暂无可用问答。引用的资料可能已经失效。"))
            }
            for (i, turn) in thread.turns.iter().enumerate() {
                let answer = col()
                    .flex_none()
                    .gap_3()
                    .child(
                        row().child(badge("问题")).child(
                            div()
                                .flex_1()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(turn.question.clone()),
                        ),
                    )
                    .child(
                        col()
                            .flex_none()
                            .border_l_2()
                            .border_color(rgb(0xa6d1ba))
                            .pl_4()
                            .child(md(&turn.answer)),
                    );
                let mut cites = row().flex_wrap();
                for (j, c) in turn.citations.iter().enumerate() {
                    let (id, version) = (c.id, c.version);
                    cites = cites.child(small(
                        cx,
                        format!("ref{i}-{j}"),
                        format!("[{}] {}", j + 1, short(&c.title, 20)),
                        true,
                        move |s, _, cx| {
                            s.desk.return_to = Page::Ask;
                            s.request(
                                Op::Knowledge(K::Citation { id, version }),
                                Some(Page::Article),
                                cx,
                            )
                        },
                    ))
                }
                let text = turn.answer.clone();
                let question = turn.question.clone();
                cites = cites
                    .child(small(
                        cx,
                        format!("copy-{i}"),
                        "复制回答",
                        false,
                        move |s, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(text.clone()));
                            s.notice = "已复制".into();
                            cx.notify()
                        },
                    ))
                    .child(small(
                        cx,
                        format!("again-{i}"),
                        "再次提问",
                        false,
                        move |s, w, cx| s.set("ask", &question, w, cx),
                    ));
                transcript = transcript.child(answer.child(cites));
            }
        } else {
            transcript = transcript.child(
                col()
                    .items_center()
                    .justify_center()
                    .flex_1()
                    .gap_3()
                    .child(title("从你的资料中查找答案"))
                    .child(label(
                        "仅引用已发布且可用的资料。先收录、审核并发布，再输入问题。",
                    ))
                    .child(btn(
                        cx,
                        "review",
                        "查看已发布资料",
                        false,
                        |s, w, cx| {
                            s.set("query", "", w, cx);
                            s.list_notes(Filter::Published, 0, cx)
                        },
                    )),
            )
        }
        div().flex().flex_1().min_h_0().child(menu).child(
            stack()
                .p_5()
                .child(
                    row()
                        .child(title("AI 问答"))
                        .child(div().flex_1())
                        .child(small(
                            cx,
                            "extract",
                            "本地摘录",
                            !d.external,
                            |s, _, cx| {
                                s.desk.external = false;
                                cx.notify()
                            },
                        ))
                        .child(small(
                            cx,
                            "model",
                            "全局模型",
                            d.external,
                            |s, _, cx| {
                                s.desk.external = true;
                                cx.notify()
                            },
                        ))
                        .child(btn(
                            cx,
                            "ai-settings",
                            "配置 AI 服务",
                            false,
                            |s, w, cx| s.open_ai(0, w, cx),
                        )),
                )
                .child(self.filters_view(cx))
                .child(transcript)
                .when(!d.partial.is_empty(), |v| {
                    v.child(
                        card()
                            .max_h(px(172.))
                            .id("answer-progress")
                            .overflow_y_scroll()
                            .child(label(d.partial.clone())),
                    )
                })
                .child(
                    row()
                        .child(div().flex_1().child(self.field("ask")))
                        .child(btn(cx, "ask", "提问  ↵", true, |s, _, cx| s.ask(cx))),
                )
                .child(hint(if d.external {
                    d.ai.chat("ask")
                        .map(|p| format!("{}  ·  {}    发送前会确认目标地址。", p.name, p.model))
                        .unwrap_or_else(|| "尚未分配问答模型，请先配置 AI 服务。".to_string())
                } else if d.options.semantic {
                    format!("原文摘录  ·  混合检索使用 {}", self.vector_label())
                } else {
                    "在本机检索并摘录原文。点击引用可核对来源。".to_string()
                })),
        )
    }
}

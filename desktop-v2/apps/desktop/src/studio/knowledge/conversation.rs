use super::*;
impl Desktop {
    pub(in crate::view::studio) fn ask(&mut self, cx: &mut Ctx) {
        let question = self.val("ask", cx).trim().to_string();
        if question.is_empty() {
            self.alert("请输入问题", cx);
            return;
        }
        let conversation = self.desk.lib.chat.as_ref().map(|c| c.id);
        let req = if self.desk.external {
            let endpoint = self.val("url", cx);
            let model = self.val("model", cx);
            if endpoint.is_empty() || model.is_empty() {
                self.alert("请先在来源与模型中填写完整服务地址和模型名", cx);
                return;
            }
            let message=format!("允许本次向以下地址发送问题、匹配的已发布资料标题和摘录？\n\n{endpoint}\n模型    {model}\n\n请确认该服务可信。此授权仅用于本次提问。");
            let req = Op::AskModel {
                settings: Endpoint {
                    provider: Provider::Model,
                    endpoint,
                    query: model,
                    token: self.val("key", cx),
                    account: String::new(),
                },
                conversation,
                question,
            };
            return self.confirm(message, cx, move |s, _, cx| {
                s.request(req, Some(Page::Ask), cx)
            });
        } else {
            Op::Knowledge(K::Ask {
                conversation,
                question,
            })
        };
        self.request(req, Some(Page::Ask), cx)
    }
    fn sync_remote(&mut self, cx: &mut Ctx) {
        let endpoint = self.val("server", cx);
        let query = self.val("source", cx);
        if endpoint.is_empty() || query.is_empty() {
            self.alert("请填写来源地址和查询条件", cx);
            return;
        }
        let message=format!("使用填写的凭据从以下地址读取本次查询结果？\n\n{endpoint}\n{query}\n\n读取后先预览，不自动发布。");
        let req = Op::PreviewRemote(Endpoint {
            provider: self.desk.provider,
            endpoint,
            account: self.val("account", cx),
            token: self.val("token", cx),
            query,
        });
        self.confirm(message, cx, move |s, _, cx| s.request(req, None, cx))
    }
    pub(super) fn connections(&self, cx: &mut Ctx) -> impl IntoElement {
        let jira = self.desk.provider == Provider::Jira;
        col().id("connections").overflow_y_scroll().p_6().gap_4().flex_1()
   .child(row().child(title("来源与模型")).child(div().flex_1()).child(btn(cx,"back","返回知识库",false,|s,w,cx|s.go(Page::Library,w,cx))))
   .child(label("连接参数只在本窗口使用，关闭后清除。不会自动联网或读取其他版本的配置。"))
   .child(card().flex_none().child(row().child(title("资料同步")).child(div().flex_1())
    .child(btn(cx,"conf","Confluence",!jira,|s,_,cx|{s.desk.provider=Provider::Confluence;cx.notify()}))
    .child(btn(cx,"jira","Jira",jira,|s,_,cx|{s.desk.provider=Provider::Jira;cx.notify()})))
    .child(label(if jira{"Atlassian Cloud 站点。使用 JQL 查询，单次最多 50 条。"}else{"Atlassian Cloud 站点。填写数字页面 ID，再次导入同一页会检查内容变化。"}))
    .child(row().child(div().flex_1().child(self.field("server"))).child(div().flex_1().child(self.field("source"))))
    .child(row().child(div().flex_1().child(self.field("account"))).child(div().flex_1().child(self.field("token")))
      .child(btn(cx,"sync","读取并预览",true,|s,_,cx|s.sync_remote(cx)))))
   .child(card().flex_none().child(title("问答模型"))
    .child(label("默认使用本地摘录。可指定兼容 Chat Completions 的完整接口地址，支持 HTTPS 和本机回环 HTTP。每次请求前确认。"))
    .child(self.field("url")).child(row().child(div().flex_1().child(self.field("model"))).child(div().flex_1().child(self.field("key")))
      .child(btn(cx,"use-model","前往模型问答",true,|s,w,cx|{s.desk.external=true;s.go(Page::Ask,w,cx)}))))
   .child(card().flex_none().child(title("本地资料与 AI 会话"))
    .child(label("支持 Markdown、纯文本、含文字 PDF、DOCX、PPTX、Excel、HTML，以及包含用户和助手消息的 JSON / JSONL。文件最大 16 MiB，提取文本最大 512 KiB。"))
    .child(row().child(btn(cx,"import","选择文件",true,|s,_,cx|s.pick(Pick::Open,cx,|s,p,_,cx|s.request(Op::PreviewSource(p),None,cx))))
      .child(btn(cx,"directory","在文件工作区收录目录",false,|s,w,cx|s.go(Page::Files,w,cx)))))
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
                        .child(title("知识问答"))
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
                            "指定模型",
                            d.external,
                            |s, _, cx| {
                                s.desk.external = true;
                                cx.notify()
                            },
                        ))
                        .child(btn(cx, "settings", "来源与模型", false, |s, w, cx| {
                            s.go(Page::Connections, w, cx)
                        })),
                )
                .child(transcript)
                .child(
                    row()
                        .child(div().flex_1().child(self.field("ask")))
                        .child(btn(cx, "ask", "提问  ↵", true, |s, _, cx| s.ask(cx))),
                )
                .child(hint(if d.external {
                    "发送前会显示本次请求的目标地址。"
                } else {
                    "本地检索并摘录原文，不调用外部模型。点击引用可核对来源。"
                })),
        )
    }
}

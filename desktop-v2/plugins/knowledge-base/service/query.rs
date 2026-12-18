use super::*;
impl Studio {
    fn vector_key(&self, key: &str) -> Result<()> {
        ensure!(
            !key.is_empty() && self.ai.view().embedding_id() == key,
            "向量模型已变化，请重新确认"
        );
        Ok(())
    }
    fn query_embedding(&mut self, key: &str, text: &str) -> Result<Vec<f32>> {
        self.vector_key(key)?;
        ensure!(
            !text.trim().is_empty() && text.len() <= 4096 && !dj_knowledge::sensitive(text),
            "查询为空、过长或可能包含敏感信息，请使用本地全文检索"
        );
        ensure!(
            self.kb.vector_count(key)? > 0,
            "请在知识库设置中重建当前模型的索引，或关闭混合检索"
        );
        self.ai.embed_query(text)
    }
    pub(super) fn query(&mut self, op: Op) -> Result<Update> {
        self.library.ensure_ready()?;
        if matches!(
            &op,
            Op::Rebuild(_)
                | Op::Digest { .. }
                | Op::Hybrid { key: Some(_), .. }
                | Op::AskModel {
                    selection: Some(_),
                    ..
                }
                | Op::AskModel {
                    vectors: Some(_),
                    ..
                }
        ) {
            ensure!(
                capture::prefs(&self.root)?.ai,
                "知识库 AI 已停用。请启用或选择全文检索与原文摘录"
            );
        }
        let view = match op {
            Op::IndexStatus => {
                return Ok(Update::Index {
                    count: self.count()?,
                    notice: String::new(),
                })
            }
            Op::Rebuild(key) => {
                self.vector_key(&key)?;
                let count = self.kb.rebuild_vectors(&key, |texts| {
                    crate::progress::check()?;
                    let v = self.ai.embed(texts)?;
                    crate::progress::check()?;
                    Ok(v)
                })?;
                return Ok(Update::Index {
                    count,
                    notice: format!("向量索引已重建，共 {count} 个片段"),
                });
            }
            Op::RenameChat(id, name) => {
                self.kb.rename_chat(id, &name)?;
                self.kb.handle(Note::Chat { id })?
            }
            Op::ChatPage(id, n) => self.kb.chat_page(id, n)?,
            Op::Digest {
                selection: binding,
                query,
                items,
            } => {
                ensure!(
                    self.ai.view().chat("chat-summary").map(selection).as_ref() == Some(&binding),
                    "模型已变化，请重新确认"
                );
                let turn = self.kb.summarize(&query, &items, |p| {
                    crate::progress::check()?;
                    let answer = self.ai.chat("chat-summary", p)?;
                    crate::progress::check()?;
                    Ok(answer)
                })?;
                self.summary = Some(turn.clone());
                return Ok(Update::Digest(Box::new(turn)));
            }
            Op::ContinueDigest => {
                let result = self.summary.take().context("摘要已失效，请重新生成")?;
                self.kb.promote(&result)?
            }
            Op::Hybrid {
                key,
                query,
                offset,
                facets,
            } => {
                ensure!(!facets.invalid_dates, "日期格式不正确");
                let vectors = key
                    .as_ref()
                    .map(|k| self.query_embedding(k, &query))
                    .transpose()?;
                crate::progress::check()?;
                self.kb.scoped_search(
                    &query,
                    offset,
                    key.as_deref().zip(vectors.as_deref()),
                    &facets,
                )?
            }
            Op::AskModel {
                facets,
                selection: binding,
                vectors,
                conversation,
                question,
            } => {
                if let Some(ref selected) = binding {
                    ensure!(
                        self.ai.view().chat("ask").map(selection).as_ref() == Some(selected),
                        "问答模型已变更，请重新确认"
                    );
                }
                ensure!(!facets.invalid_dates, "日期格式不正确");
                let embedding = vectors
                    .as_ref()
                    .map(|key| self.query_embedding(key, &question))
                    .transpose()?;
                crate::progress::check()?;
                let vec = vectors.as_deref().zip(embedding.as_deref());
                if binding.is_some() {
                    self.kb.scoped_dialog(
                        conversation,
                        &question,
                        vec,
                        &facets,
                        Some(Box::new(|p| {
                            crate::progress::check()?;
                            let answer = self.ai.chat("ask", p)?;
                            crate::progress::check()?;
                            Ok(answer)
                        })),
                    )?
                } else {
                    self.kb
                        .scoped_dialog(conversation, &question, vec, &facets, None)?
                }
            }
            _ => bail!("无效检索请求"),
        };
        Ok(Update::Knowledge(Box::new(view)))
    }
    // Only the built-in allowlist supplies URLs, file names, sizes and hashes.
    // Redirects are for these public files alone and carry no model secrets.
}

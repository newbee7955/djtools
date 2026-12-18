use super::*;
impl Studio {
    pub(super) fn knowledge(&mut self, op: Op) -> Result<Update> {
        use Op::*;
        let files = |v: fs::View| -> Result<Update> { Ok(Update::Files(Box::new(v))) };
        let note = |v: kb::View| -> Result<Update> { Ok(Update::Knowledge(Box::new(v))) };
        match op {
            Knowledge(cmd) => {
                self.library.ensure_ready()?;
                ensure!(!matches!(cmd, Note::Sync { .. }), "需预览并确认导入");
                note(self.kb.handle(cmd)?)
            }
            Propose { title, text } => {
                self.library.ensure_ready()?;
                let draft = kb::Draft {
                    title,
                    body: text,
                    category: "工作区".into(),
                    private: self.options.private_first,
                    ..Default::default()
                };
                note(self.kb.handle(Note::Capture(draft))?)
            }
            PreviewBatch(paths) => {
                self.library.ensure_ready()?;
                let source = format!("工作区-{}", self.files.root_id());
                let items = self
                    .files
                    .documents(&paths)?
                    .into_iter()
                    .map(|d| kb::Draft {
                        title: clean_title(&d.path),
                        reference: d.path,
                        body: d.text,
                        category: "工作区".into(),
                        ..Default::default()
                    })
                    .collect();
                self.preview(source, items)
            }
            PreviewSource(path) => {
                let p = session::local_file(&path)?;
                let f = session::pinned_local(p, true)?
                    .pop()
                    .context("文件不存在")?;
                let ext = p
                    .extension()
                    .and_then(|v| v.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                ensure!(
                    ext.len() <= 12 && f.metadata()?.len() <= 100 << 20,
                    "导入文件最大 100 MiB"
                );
                let body = self.library.run("extract", "", &ext, Some(f))?;
                let category = if matches!(ext.as_str(), "json" | "jsonl") {
                    "AI 会话"
                } else {
                    "本地资料"
                };
                self.preview(
                    "本地文件".into(),
                    vec![kb::Draft {
                        title: clean_title(&path),
                        reference: hex::encode(Sha256::digest(path.to_lowercase())),
                        body,
                        category: category.into(),
                        ..Default::default()
                    }],
                )
            }
            PreviewRemote(settings) => {
                self.library.ensure_ready()?;
                let (source, items) = remote::fetch(&settings, self.prefs.proxy()?.as_deref())?;
                self.preview(source, items)
            }
            Commit(nonce) => {
                let p = self.pending.take().context("请重新选择来源")?;
                ensure!(
                    nonce == p.nonce && p.created.elapsed().as_secs() <= 300,
                    "确认过期，请重新预览"
                );
                self.library.ensure_ready()?;
                note(self.kb.handle(Note::Sync {
                    source: p.source,
                    items: p.items,
                })?)
            }
            Abort => Ok(Update::Notice("已取消，未收录".into())),
            ExportNote {
                id,
                version,
                target,
            } => {
                self.library.ensure_ready()?;
                safe_source(Path::new(&target))?;
                let text = self.kb.export_markdown(id, version)?;
                self.files.save_as(Path::new(&target), &text)?;
                Ok(Update::Notice("已导出 Markdown".into()))
            }
            _ => bail!("未知插件操作"),
        }
    }
}

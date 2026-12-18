use super::*;
use dj_studio::{
    kb::{Action, Filter},
    Manage as Admin,
};
fn doc(update: Update) -> Result<fs::Document> {
    let Update::Files(v) = update else {
        bail!("missing files")
    };
    v.doc.context("missing document")
}
fn knowledge(s: &mut Studio, op: Note) -> Result<kb::View> {
    let Update::Knowledge(v) = s.apply(Op::Knowledge(op))? else {
        bail!("missing library")
    };
    Ok(*v)
}
pub fn check(dir: &Path, key: VerifyingKey) -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("test-profile");
    let new = || Studio::new(&root, "acceptance", &dir.join("bundled"), key);
    let mut s = new()?;
    let saved_options = Options {
        appearance: Appearance::Blue,
        source_only: true,
        ..Options::default()
    };
    s.apply(Op::Configure(saved_options))?;
    use dj_studio::ai::{Draft as ModelDraft, Op as Model, Provider as ModelProvider};
    let fake_key = "fixture-ai-key-4259";
    let sample = ModelDraft {
        provider: ModelProvider {
            name: "全局服务自测".into(),
            base_url: "https://example.invalid/v1".into(),
            model: "mock".into(),
            ..Default::default()
        },
        key: Some(fake_key.into()),
    };
    let Update::Ai(view) = s.apply(Op::Ai(Box::new(Model::Save(sample))))? else {
        bail!("AI settings missing")
    };
    let model = view.chat("ask").context("missing default model")?;
    ensure!(model.has_key && !serde_json::to_string(&view)?.contains(fake_key));
    let backup = temp
        .path()
        .join("settings.dj2backup")
        .to_string_lossy()
        .into_owned();
    let secret = "sample-12345";
    s.apply(Op::ExportConfig {
        path: backup.clone(),
        password: secret.into(),
        parts: Parts::default(),
    })?;
    ensure!(!String::from_utf8_lossy(&std::fs::read(&backup)?).contains(fake_key));
    s.apply(Op::Ai(Box::new(Model::Delete(model.id.clone()))))?;
    ensure!(s.ai.view().chat("ask").is_none());
    s.apply(Op::Configure(Options::default()))?;
    let preview = |password: &str| Op::PreviewConfig {
        path: backup.clone(),
        password: password.into(),
        parts: Parts::default(),
    };
    ensure!(s.apply(preview("invalid-pass")).is_err());
    ensure!(s.options == Options::default());
    let Update::Restore { nonce, .. } = s.apply(preview(secret))? else {
        bail!("missing preview")
    };
    ensure!(s.options == Options::default());
    s.apply(Op::RestoreConfig(nonce))?;
    ensure!(s
        .ai
        .view()
        .chat("ask")
        .is_some_and(|p| p.id == model.id && p.has_key));
    ensure!(s.options == saved_options);
    ensure!(s.apply(Op::RestoreConfig(nonce)).is_err());
    let Update::Ready { profile, .. } = s.apply(Op::Start)? else {
        bail!("missing panels")
    };
    ensure!(s
        .apply(Op::Knowledge(Note::List {
            filter: Filter::All,
            query: String::new(),
            offset: 0
        }))
        .is_err());
    for t in [Tool::Markdown, Tool::Knowledge] {
        ensure!(s
            .apply(Op::Manage(
                t,
                Admin::Install {
                    digest: "invalid".into()
                }
            ))
            .is_err());
        s.apply(Op::Manage(
            t,
            Admin::Install {
                digest: profile.get(t).digest.clone(),
            },
        ))?;
    }
    let path = "阶段测试.md".to_string();
    let d = doc(s.apply(Op::Files(File::Create {
        path: path.clone(),
        text: "# 测试\n豆角绿色标记".into(),
    }))?)?;
    let update = "# 测试\n豆角天蓝标记 与 Android".to_string();
    s.apply(Op::Files(File::Draft {
        path: path.clone(),
        text: update.clone(),
        version: d.version.clone(),
    }))?;
    drop(s);
    let mut s = new()?;
    let updated = doc(s.apply(Op::Files(File::Open { path: path.clone() }))?)?;
    ensure!(s.options == saved_options);
    ensure!(s
        .apply(Op::AskModel {
            facets: Default::default(),
            selection: Some("stale".into()),
            vectors: None,
            conversation: None,
            question: "test".into()
        })
        .is_err());
    ensure!(updated.draft.context("missing draft after reopen")?.text == update);
    ensure!(matches!(
        s.apply(Op::Files(File::DiscardDraft { path: path.clone() }))?,
        Update::Drafted
    ));
    ensure!(s.files.read(&path)?.draft.is_none());
    let saved = doc(s.apply(Op::Files(File::Save {
        path: path.clone(),
        text: update.clone(),
        version: d.version.clone(),
    }))?)?;
    ensure!(s
        .apply(Op::Files(File::Save {
            path: path.clone(),
            text: "old".into(),
            version: d.version
        }))
        .is_err());
    ensure!(s.files.read(&path)?.text == update);
    ensure!(matches!(
        s.apply(Op::Check(saved.text.clone()))?,
        Update::Checked(_)
    ));
    let batch = |s: &mut Studio| -> Result<u64> {
        let Update::Batch { nonce, .. } = s.apply(Op::PreviewBatch(vec![path.clone()]))? else {
            bail!("batch")
        };
        Ok(nonce)
    };
    let n = batch(&mut s)?;
    ensure!(s.apply(Op::Commit(n.wrapping_add(1))).is_err());
    let n = batch(&mut s)?;
    s.apply(Op::Commit(n))?;
    ensure!(s.apply(Op::Commit(n)).is_err());
    let list = |filter| Note::List {
        filter,
        query: String::new(),
        offset: 0,
    };
    let id = knowledge(&mut s, list(Filter::Review))?
        .cards
        .first()
        .context("missing review")?
        .id;
    let query = || Note::List {
        filter: Filter::Search,
        query: "天蓝标记".into(),
        offset: 0,
    };
    ensure!(knowledge(&mut s, query())?.cards.is_empty());
    knowledge(
        &mut s,
        Note::Change {
            id,
            action: Action::Publish,
        },
    )?;
    ensure!(!knowledge(&mut s, query())?.cards.is_empty());
    let a = knowledge(
        &mut s,
        Note::Ask {
            conversation: None,
            question: "天蓝标记".into(),
        },
    )?;
    ensure!(!a.chat.context("missing answer")?.turns[0]
        .citations
        .is_empty());
    knowledge(
        &mut s,
        Note::Change {
            id,
            action: Action::Pause,
        },
    )?;
    ensure!(knowledge(&mut s, query())?.cards.is_empty());
    let json = temp.path().join("chat.jsonl");
    std::fs::write(&json, r#"{"role":"user","content":"test note"}"#)?;
    ensure!(matches!(
        s.apply(Op::PreviewSource(json.to_string_lossy().to_string()))?,
        Update::Batch { .. }
    ));
    s.apply(Op::Abort)?;
    {
        use dj_studio::capture::Op as C;
        let cap = |s: &mut Studio, op| -> Result<dj_studio::capture::View> {
            let Update::Capture(v) = s.apply(Op::Capture(Box::new(op)))? else {
                bail!("capture")
            };
            Ok(*v)
        };
        let file = temp.path().join("右键验收.md");
        std::fs::write(&file, "# 验收\n一份隔离测试文件")?;
        crate::shell::queue(&root, vec![file.to_string_lossy().into_owned()])?;
        let view = cap(&mut s, C::Queue)?;
        ensure!(
            view.files.len() == 1 && !view.files[0].blocked,
            "右键队列未载入"
        );
        let token = view.token;
        let done = cap(
            &mut s,
            C::Process {
                token,
                index: 0,
                archive: Some(true),
                vision: None,
            },
        )?;
        ensure!(
            done.reviews == view.reviews + 1 && done.jobs[0].undo,
            "右键收录失败 {:?}",
            done.jobs
        );
        ensure!(
            cap(
                &mut s,
                C::Process {
                    token,
                    index: 0,
                    archive: Some(true),
                    vision: None
                }
            )
            .is_err(),
            "已使用的导入请求不应再次提交"
        );
        ensure!(
            std::fs::read_dir(root.join("assets"))?.next().is_some(),
            "未写入归档副本"
        );
        let after = cap(&mut s, C::Undo(done.jobs[0].id))?;
        ensure!(
            after.reviews == view.reviews
                && !after.jobs[0].undo
                && after.files[0].status == "已撤销"
        );
        let view = cap(&mut s, C::Scan(vec![file.to_string_lossy().into_owned()]))?;
        std::fs::write(&file, "# 发生了未授权变化")?;
        let bad = cap(
            &mut s,
            C::Process {
                token: view.token,
                index: 0,
                archive: None,
                vision: None,
            },
        )?;
        ensure!(
            bad.reviews == view.reviews && bad.jobs[0].entry.is_none(),
            "预览之后文件变化仍被导入"
        );
        for op in [
            Op::Records(Box::new(dj_studio::records::Op::Refresh)),
            Op::Agents(Box::new(dj_studio::agents::Op::Refresh)),
            Op::Sources(Box::new(dj_studio::sources::Op::Refresh)),
        ] {
            s.apply(op)?;
        }
    }
    s.apply(Op::Manage(Tool::Knowledge, Admin::Enable(false)))?;
    ensure!(s.apply(Op::Knowledge(list(Filter::All))).is_err());
    s.apply(Op::Manage(Tool::Knowledge, Admin::Enable(true)))?;
    s.apply(Op::Manage(Tool::Markdown, Admin::Uninstall))?;
    ensure!(s.files.read(&path)?.text == update);
    Ok(())
}

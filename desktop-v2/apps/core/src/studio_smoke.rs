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
    s.apply(Op::Manage(Tool::Knowledge, Admin::Enable(false)))?;
    ensure!(s.apply(Op::Knowledge(list(Filter::All))).is_err());
    s.apply(Op::Manage(Tool::Knowledge, Admin::Enable(true)))?;
    s.apply(Op::Manage(Tool::Markdown, Admin::Uninstall))?;
    ensure!(s.files.read(&path)?.text == update);
    Ok(())
}

use anyhow::Result;
use dj_knowledge::*;
#[test]
fn pausing_keeps_existing_access_filters_and_resumes_indexing() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut kb = Knowledge::open(tmp.path())?;
    let count = |k: &mut Knowledge| {
        k.handle(Op::List {
            filter: Filter::Search,
            query: "原生验收".into(),
            offset: 0,
        })
        .map(|v| v.total)
    };
    kb.pause_index(true)?;
    let id = kb
        .handle(Op::Capture(Draft {
            title: "验收记录".into(),
            body: "原生验收确认".into(),
            ..Default::default()
        }))?
        .selected
        .unwrap()
        .id;
    kb.handle(Op::Change {
        id,
        action: Action::Publish,
    })?;
    assert_eq!(count(&mut kb)?, 0);
    kb.pause_index(false)?;
    assert_eq!(count(&mut kb)?, 1);
    kb.pause_index(true)?;
    kb.handle(Op::Change {
        id,
        action: Action::Private(true),
    })?;
    kb.pause_index(false)?;
    assert_eq!(count(&mut kb)?, 0);
    Ok(())
}
#[test]
fn renamed_chats_survive_reopen_and_only_public_history_enters_prompts() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut kb = Knowledge::open(tmp.path())?;
    let id = kb
        .handle(Op::Capture(Draft {
            title: "发布规范".into(),
            body: "原生验收确认".into(),
            ..Default::default()
        }))?
        .selected
        .unwrap()
        .id;
    kb.handle(Op::Change {
        id,
        action: Action::Publish,
    })?;
    let chat = kb
        .handle(Op::Ask {
            question: "原生验收".into(),
            conversation: None,
        })?
        .chat
        .unwrap()
        .id;
    kb.rename_chat(chat, "  验收跟进  ")?;
    drop(kb);
    let mut kb = Knowledge::open(tmp.path())?;
    assert_eq!(kb.handle(Op::Chats)?.conversations[0].title, "验收跟进");
    assert!(kb.rename_chat(chat, " ").is_err());
    assert!(kb.chat_context(chat)?.contains("原生验收"));
    kb.handle(Op::Change {
        id,
        action: Action::Pause,
    })?;
    assert!(kb.chat_context(chat)?.is_empty());
    Ok(())
}

#[test]
fn follow_up_answers_retire_with_prior_dependencies() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut kb = Knowledge::open(tmp.path())?;
    let mut ids = Vec::new();
    for label in ["violetfruit", "azurefish"] {
        let c = kb
            .handle(Op::Capture(Draft {
                title: label.into(),
                body: format!("{label} memo"),
                ..Default::default()
            }))?
            .selected
            .unwrap();
        kb.handle(Op::Change {
            id: c.id,
            action: Action::Publish,
        })?;
        ids.push(c.id);
    }
    let chat = kb
        .dialog(None, "violetfruit", None, |_| Ok("earlier".into()))?
        .chat
        .unwrap()
        .id;
    kb.dialog(Some(chat), "azurefish", None, |p| {
        assert!(p.contains("earlier"));
        Ok("later".into())
    })?;
    assert_eq!(
        kb.handle(Op::Chat { id: chat })?.chat.unwrap().turns.len(),
        2
    );
    kb.handle(Op::Change {
        id: ids[0],
        action: Action::Pause,
    })?;
    assert!(kb
        .handle(Op::Chat { id: chat })?
        .chat
        .unwrap()
        .turns
        .is_empty());
    Ok(())
}

#[test]
fn filtered_search_dialog_and_summary_only_see_revalidated_matches() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut kb = Knowledge::open(tmp.path())?;
    for i in 0..8 {
        let c = kb
            .handle(Op::Capture(Draft {
                title: format!("巡检报告 {i}"),
                body: format!("巡检 memo {i}"),
                tags: vec![format!("筛选{i}")],
                ..Default::default()
            }))?
            .selected
            .unwrap();
        kb.handle(Op::Change {
            id: c.id,
            action: Action::Publish,
        })?;
    }
    let mut f = dj_knowledge_model::records::Facets::default();
    f.tags.push("筛选7".into());
    let hits = kb.scoped_search("巡检", 0, None, &f)?;
    assert_eq!(hits.total, 1);
    let c = &hits.cards[0];
    assert_eq!(c.title, "巡检报告 7");
    let chat = kb
        .scoped_dialog(None, "巡检", None, &f, None)?
        .chat
        .unwrap();
    assert_eq!(chat.turns[0].citations.len(), 1);
    let later = kb
        .scoped_dialog(Some(chat.id), "巡检", None, &f, None)?
        .chat
        .unwrap();
    assert_eq!(later.turns.len(), 2);
    assert_eq!(kb.chat_page(chat.id, 1)?.chat.unwrap().turns.len(), 1);
    let result = kb.summarize("巡检", &[(c.id, c.version)], |p| {
        assert!(p.contains("巡检报告 7"));
        Ok("本地测试摘要".into())
    })?;
    assert_eq!(
        kb.promote(&result)?.chat.unwrap().turns[0].citations.len(),
        1
    );
    kb.handle(Op::Change {
        id: c.id,
        action: Action::Pause,
    })?;
    assert!(kb.promote(&result).is_err());
    assert!(kb
        .summarize("巡检", &[(c.id, c.version)], |_| panic!(
            "过期引用不可转出"
        ))
        .is_err());
    Ok(())
}

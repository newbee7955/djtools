use super::*;
#[test]
fn selected_folder_scans_without_following_duplicates_or_build_output() -> Result<()> {
    let d = tempfile::tempdir()?;
    let root = d.path().join("profile");
    let docs = d.path().join("examples");
    std::fs::create_dir_all(docs.join("build"))?;
    for p in ["a.md", "b.rs", "build/secret.txt", "binary.exe"] {
        std::fs::write(docs.join(p), "天蓝标记对应周五")?
    }
    let _kb = Knowledge::open(&root)?;
    let mut scan = Scan::default();
    scan.collect(
        &root,
        vec![
            docs.to_string_lossy().into(),
            docs.join("a.md").to_string_lossy().into(),
        ],
    )?;
    assert_eq!(scan.files.len(), 2);
    assert_eq!(scan.files.iter().filter(|e| e.card.duplicate).count(), 1);
    std::fs::write(&scan.files[0].path, "preview changed")?;
    assert!(scan.files[0].check().is_err());
    Ok(())
}
#[test]
fn profile_binding_requires_native_marker_and_preserves_both_libraries() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let base = tmp.path().join("profile");
    let doc = tmp.path().join("library");
    std::fs::create_dir(&doc)?;
    let mut k = Knowledge::open(&base)?;
    k.handle(Note::Capture(kb::Draft {
        title: "原始".into(),
        body: "示例标记".into(),
        ..Default::default()
    }))?;
    assert!(select(&base, &base, Some(doc.to_str().unwrap()), true, false).is_err());
    std::fs::write(doc.join("knowledge.sqlite3"), "foreign")?;
    assert!(select(&base, &base, Some(doc.to_str().unwrap()), false, true).is_err());
    let dest = tmp.path().join("clean");
    std::fs::create_dir(&dest)?;
    let path = select(&base, &base, Some(dest.to_str().unwrap()), false, true)?;
    let mut copy = Knowledge::open(&path)?;
    let list = || Note::List {
        filter: kb::Filter::All,
        query: String::new(),
        offset: 0,
    };
    assert_eq!(copy.handle(list())?.total, 1);
    copy.handle(Note::Capture(kb::Draft {
        title: "新".into(),
        body: "独立副本".into(),
        ..Default::default()
    }))?;
    assert_eq!(k.handle(list())?.total, 1);
    assert_eq!(select(&base, &path, None, false, false)?, base);
    Ok(())
}

#[test]
fn image_authorization_never_overrides_privacy_and_sensitive_content() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut kb = Knowledge::open(root.path())?;
    let source = "本地文件";
    let unique = "snapshot01";
    let key = format!("{source}\n{unique}");
    let db = database(root.path())?;
    assert!(allow_image(&db, &key, "日常安排", false, true).is_ok());
    assert!(allow_image(&db, &key, "日常安排", true, true).is_err());
    assert!(allow_image(&db, &key, "日常安排", false, false).is_err());
    assert!(allow_image(&db, &key, "-----BEGIN PRIVATE KEY-----", false, true).is_err());
    kb.handle(Note::Sync {
        source: source.into(),
        items: vec![kb::Draft {
            title: "截图".into(),
            body: "本地安排".into(),
            reference: unique.into(),
            private: true,
            ..Default::default()
        }],
    })?;
    assert!(allow_image(&db, &key, "其他内容", false, true).is_err());
    Ok(())
}

#[test]
fn renamed_first_generation_library_is_not_a_source_or_destination() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("profile");
    let _kb = Knowledge::open(&root)?;
    let old = tmp.path().join("custom");
    let nested = old.join("space");
    std::fs::create_dir_all(old.join(".kb"))?;
    std::fs::create_dir_all(&nested)?;
    std::fs::write(old.join(".kb/kb.json"), "{}")?;
    let file = nested.join("hidden.md");
    std::fs::write(&file, "旧版本标记")?;
    assert!(safe_source(&file).is_err());
    assert!(dj_workspace::external(&nested, &root).is_err());
    let mut scan = Scan::default();
    scan.collect(&root, vec![file.to_string_lossy().into_owned()])?;
    assert!(scan.files.is_empty());
    Ok(())
}

#[test]
fn capture_history_tracks_the_current_review_state() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut kb = Knowledge::open(temp.path())?;
    let c = kb
        .handle(Note::Capture(kb::Draft {
            title: "预览更新".into(),
            body: "状态测试".into(),
            ..Default::default()
        }))?
        .selected
        .unwrap();
    let db = database(temp.path())?;
    db.execute("INSERT INTO capture_log(entry,version,title,hash,path,state,done,undo) VALUES(?,?,'测试','','','引用待审',1,1)",params![c.id,c.version])?;
    assert!(jobs(&db)?[0].undo);
    kb.handle(Note::Change {
        id: c.id,
        action: kb::Action::Publish,
    })?;
    assert_eq!(jobs(&db)?[0].state, "已发布");
    assert!(!jobs(&db)?[0].undo);
    kb.handle(Note::Change {
        id: c.id,
        action: kb::Action::Pause,
    })?;
    assert_eq!(jobs(&db)?[0].state, "已暂停");
    Ok(())
}

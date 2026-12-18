use super::*;
use std::collections::{BTreeSet, VecDeque};

fn label(relation: Relation) -> &'static str {
    match relation {
        Relation::Related => "related",
        Relation::Conflict => "conflict",
        Relation::Duplicate => "duplicate",
        Relation::Replaces => "replaces",
    }
}

pub(super) fn links(db: &Connection, rows: &[Row]) -> Result<Vec<Edge>> {
    let by_id: HashMap<_, _> = rows.iter().map(|r| (r.card.id, &r.card)).collect();
    let mut s = db.prepare("SELECT src,dst,relation FROM record_links ORDER BY src,dst")?;
    let mut list = vec![];
    let mut data = s.query([])?;
    while let Some(raw) = data.next()? {
        let (Some(a), Some(b)) = (
            by_id.get(&raw.get::<_, i64>(0)?),
            by_id.get(&raw.get::<_, i64>(1)?),
        ) else {
            continue;
        };
        let relation = match raw.get::<_, String>(2)?.as_str() {
            "replaces" => Relation::Replaces,
            "related" => Relation::Related,
            "conflict" => Relation::Conflict,
            "duplicate" => Relation::Duplicate,
            _ => continue,
        };
        list.push(Edge {
            source: (a.id, a.version),
            target: (b.id, b.version),
            first: a.title.clone(),
            second: b.title.clone(),
            relation,
        });
    }
    Ok(list)
}
pub(super) fn neighborhood(id: i64, edges: &[Edge]) -> HashSet<i64> {
    let mut by_id: HashMap<i64, BTreeSet<i64>> = HashMap::new();
    for e in edges {
        by_id.entry(e.source.0).or_default().insert(e.target.0);
        by_id.entry(e.target.0).or_default().insert(e.source.0);
    }
    let mut visited = HashSet::from([id]);
    let mut queue = VecDeque::from([id]);
    while let Some(id) = queue.pop_front() {
        for &other in by_id.get(&id).into_iter().flatten() {
            if visited.insert(other) {
                queue.push_back(other)
            }
        }
    }
    visited
}
pub(super) fn apply(db: &Connection, selected: &[Revision], edit: Edit) -> Result<String> {
    ensure!(selected.len() == 2, "请依次选择两篇资料");
    let new = store::owner(db, selected[0].0, None)?;
    let old = store::owner(db, selected[1].0, None)?;
    let ids = [new.id, old.id];
    let existing: Option<String> = db
        .query_row(
            "SELECT relation FROM record_links WHERE (src=?1 AND dst=?2) OR (src=?2 AND dst=?1)",
            ids,
            |r| r.get(0),
        )
        .optional()?;
    if matches!(edit, Edit::Unlink) {
        ensure!(existing.is_some(), "该关系已解除");
        db.execute(
            "DELETE FROM record_links WHERE (src=?1 AND dst=?2) OR (src=?2 AND dst=?1)",
            ids,
        )?;
        for id in ids {
            log(db, id, "解除关联")?;
        }
        return Ok(if existing.as_deref() == Some("replaces") {
            "取代关系已解除，旧版仍暂停，请按需恢复使用"
        } else {
            "关联已解除"
        }
        .into());
    }
    ensure!(
        [&new, &old]
            .iter()
            .all(|c| !c.private && !c.archived && !c.trashed),
        "不能关联私密或已移除的资料"
    );
    ensure!(
        existing.as_deref() != Some("replaces"),
        "请先解除原取代关系"
    );
    let merge = matches!(edit, Edit::Merge);
    let relation = match edit {
        Edit::Link(r) => r,
        Edit::Merge => {
            ensure!(
                new.body.trim() != old.body.trim() && !old.body.contains(new.body.trim()),
                "目标已包含这段原文，无需重复合并"
            );
            let date: String = db.query_row("SELECT date('now','localtime')", [], |r| r.get(0))?;
            let mut d = draft(old.clone());
            d.body.push_str(&format!(
                "\n\n## 更新（{date}）\n\n**{}**\n\n{}\n",
                new.title,
                new.body.trim()
            ));
            write::edit(db, old.id, d)?;
            Relation::Related
        }
        _ => bail!("请选择关系"),
    };
    db.execute(
        "DELETE FROM record_links WHERE (src=?1 AND dst=?2) OR (src=?2 AND dst=?1)",
        ids,
    )?;
    if relation == Relation::Replaces {
        // Only a currently eligible revision may retire a previous one. A
        // replaced node cannot introduce a cycle or become a replacement.
        store::public(db, new.id, new.version, false)?;
        ensure!(
            !db.prepare("SELECT 1 FROM record_links WHERE dst IN (?1,?2) AND relation='replaces'")?
                .exists(ids)?,
            "其中一篇已被取代，请先解除原关系"
        );
        db.execute("UPDATE entries SET paused=1 WHERE id=?", [old.id])?;
        chat::revoke(db, old.id)?;
    }
    db.execute(
        "INSERT INTO record_links(src,dst,relation) VALUES (?,?,?)",
        params![new.id, old.id, label(relation)],
    )?;
    log(db, new.id, relation.name())?;
    log(
        db,
        old.id,
        if relation == Relation::Replaces {
            "已被新版取代"
        } else {
            relation.name()
        },
    )?;
    Ok(if merge {
        "更新已合并到第二篇并送审，两篇原文均已保留".into()
    } else {
        format!("已记录{}关系", relation.name())
    })
}

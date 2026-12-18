//! The file browser owns the layout, filters, selection and all file actions.
//! IDs crossing the UI boundary refer to entries of the current revision.
use super::*;
use dj_studio::{
    fs::{FileEntry, Op as F, View},
    Op,
};
use dj_workspace::Workspace;
pub const ID: &str = "file-workspace";
const FILTERS: [&str; 6] = [
    "全部文件",
    "最近打开",
    "我的收藏",
    "恢复草稿",
    "回收站",
    "搜索结果",
];
pub struct Model {
    root: PathBuf,
    files: Workspace,
    data: View,
    rows: Vec<FileEntry>,
    filter: usize,
    selected: Option<usize>,
    edit: Option<(&'static str, String)>,
    notice: String,
}
fn by_index(id: &str, prefix: &str) -> Option<usize> {
    id.strip_prefix(prefix)?.parse().ok()
}
fn stamp(ms: u64) -> String {
    if ms == 0 {
        return String::new();
    }
    chrono::DateTime::from_timestamp((ms / 1000) as i64, 0)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%Y-%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_default()
}
fn pick(path: Option<String>) -> Result<String> {
    let p = path.context("尚未选择目录或文件")?;
    studio::safe_source(Path::new(&p).join("check").as_path())?;
    Ok(p)
}
impl Model {
    pub fn new(
        root: &Path,
        _dir: &Path,
        _key: VerifyingKey,
        _profile: &str,
        _kill: Interrupt,
    ) -> Result<Self> {
        let mut files = Workspace::open(root)?;
        let mut notice = String::new();
        if let Some(p) = paths(root)?.workspace {
            let p = Path::new(&p);
            if studio::safe_source(&p.join("check"))
                .and_then(|_| dj_workspace::external(p, root))
                .and_then(|_| files.mount_writable(p).map(|_| ()))
                .is_err()
            {
                notice = "自定义工作区不可用，已返回本机目录".into()
            }
        }
        let mut model = Self {
            root: root.to_owned(),
            files,
            data: View::default(),
            rows: vec![],
            filter: 0,
            selected: None,
            edit: None,
            notice,
        };
        model.list(String::new(), 0)?;
        Ok(model)
    }
    fn update(&mut self, v: View) {
        self.rows = match self.filter {
            1 => Some(&v.recent),
            2 => Some(&v.favorites),
            3 => Some(&v.drafts),
            _ => None,
        }
        .map(|names| {
            names
                .iter()
                .map(|p| {
                    v.entries
                        .iter()
                        .find(|f| &f.path == p)
                        .cloned()
                        .unwrap_or_else(|| FileEntry {
                            path: p.clone(),
                            name: p.clone(),
                            is_text: true,
                            ..Default::default()
                        })
                })
                .collect()
        })
        .unwrap_or_else(|| v.entries.clone());
        self.selected = None;
        self.edit = None;
        self.data = v;
    }
    fn list(&mut self, dir: String, filter: usize) -> Result<()> {
        let v = self.files.handle(F::List { dir })?;
        self.filter = filter;
        self.update(v);
        Ok(())
    }
    fn link(&mut self, id: &str, op: Op) -> Result<()> {
        let (root, writable) = self.files.share();
        bridge::route(
            id,
            bridge::Link::Document {
                root,
                writable,
                op: Box::new(op),
            },
        )?;
        self.notice = "已发送到目标插件".into();
        self.edit = None;
        Ok(())
    }
    fn selected(&self) -> Result<&FileEntry> {
        self.selected
            .and_then(|i| self.rows.get(i))
            .context("请先选中文件")
    }
    fn begin(&mut self, id: &'static str, name: String) -> Result<()> {
        ensure!(!self.data.read_only, "当前工作区只读");
        self.edit = Some((id, name));
        Ok(())
    }
    pub fn handle(&mut self, event: Event) -> Result<()> {
        let lock = fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.root.join("files.lock"))?;
        lock.lock()?;
        self.files.reload()?;
        self.notice.clear();
        let id = event.id.as_str();
        let folder = self.data.dir.clone();
        let prefix = if folder.is_empty() {
            String::new()
        } else {
            format!("{folder}/")
        };
        if id == "center" {
            return bridge::open(None);
        }
        if let Some(plugin) = id.strip_prefix("app:") {
            return bridge::open(Some(plugin));
        }
        if let Some(i) = by_index(id, "filter-").filter(|n| *n < 5) {
            return self.list(String::new(), i);
        }
        if let Some(i) = by_index(id, "options-").filter(|i| *i < self.rows.len()) {
            self.edit = None;
            self.selected = if self.selected == Some(i) {
                None
            } else {
                Some(i)
            };
            return Ok(());
        }
        if let Some(i) = by_index(id, "ingest-") {
            let p = self.rows.get(i).context("项目已变更")?.path.clone();
            return self.link(dj_studio::KB, Op::PreviewBatch(vec![p]));
        }
        let cmd = match id {
            "all" => F::Home,
            "write" | "read" => {
                let p = pick(event.path)?;
                let mount = Path::new(&p);
                let data = if id == "write" {
                    self.files.mount_writable(mount)?
                } else {
                    self.files.mount(mount)?
                };
                self.filter = 0;
                self.update(data);
                return Ok(());
            }
            "refresh-folder" => return self.list(folder, 0),
            "up" => {
                return self.list(
                    folder
                        .rsplit_once('/')
                        .map(|(s, _)| s.to_string())
                        .unwrap_or_default(),
                    0,
                )
            }
            "search" => {
                let q = event.value("query").trim().to_owned();
                if q.is_empty() {
                    return self.list(String::new(), 0);
                }
                let view = self.files.handle(F::Search { query: q })?;
                self.filter = 5;
                self.update(view);
                return Ok(());
            }
            "new" => return self.begin("新建文档", format!("{prefix}未命名.md")),
            "mkdir" => return self.begin("新建文件夹", format!("{prefix}新建文件夹")),
            "rename" => return self.begin("移动或重命名", self.selected()?.path.clone()),
            "copy" => {
                return self.begin("复制到", format!("{prefix}副本-{}", self.selected()?.name))
            }
            "abort" => {
                self.edit = None;
                return Ok(());
            }
            "commit" => {
                let path = event.value("path").trim().replace('\\', "/");
                ensure!(!path.is_empty(), "请输入名称");
                match self.edit.as_ref().context("请先选择操作")?.0 {
                    "新建文档" => {
                        let path = if path.rsplit('/').next().unwrap().contains('.') {
                            path
                        } else {
                            format!("{path}.md")
                        };
                        return self.link(
                            dj_studio::MD,
                            Op::Files(F::Create {
                                path,
                                text: String::new(),
                            }),
                        );
                    }
                    "新建文件夹" => F::Mkdir { path },
                    "移动或重命名" => F::Move {
                        path: self.selected()?.path.clone(),
                        to: path,
                    },
                    "复制到" => F::Copy {
                        path: self.selected()?.path.clone(),
                        to: path,
                    },
                    _ => bail!("操作已失效"),
                }
            }
            "import" => {
                let path = pick(event.path)?;
                let v = self.files.import(Path::new(&path), &folder)?;
                self.filter = 0;
                self.update(v);
                return Ok(());
            }
            "export" => {
                let target = pick(event.path)?;
                self.files
                    .export(&self.selected()?.path, Path::new(&target))?;
                self.notice = "已导出副本".into();
                return Ok(());
            }
            "trash" => F::Trash {
                path: self.selected()?.path.clone(),
            },
            "batch" => return self.link(dj_studio::KB, Op::PreviewBatch(vec![folder])),
            _ => {
                if let Some(i) = by_index(id, "open-") {
                    let f = self.rows.get(i).context("文件列表已变化")?;
                    if f.is_dir {
                        return self.list(f.path.clone(), 0);
                    }
                    if !f.is_text {
                        self.selected = Some(i);
                        bail!("非文本文件可导出或交给知识库解析")
                    }
                    return self.link(
                        dj_studio::MD,
                        Op::Files(F::Open {
                            path: f.path.clone(),
                        }),
                    );
                }
                if let Some(i) = by_index(id, "star-") {
                    F::Favorite {
                        path: self.rows.get(i).context("项目无效")?.path.clone(),
                    }
                } else if let Some(i) = by_index(id, "restore-") {
                    F::Restore {
                        id: self.data.trash.get(i).context("回收记录已失效")?.id.clone(),
                    }
                } else {
                    bail!("未知的文件操作")
                }
            }
        };
        let home = matches!(
            cmd,
            F::Home | F::Mkdir { .. } | F::Copy { .. } | F::Move { .. }
        );
        let v = self.files.handle(cmd)?;
        if home {
            self.filter = 0
        }
        self.update(v);
        Ok(())
    }
    pub fn view(&mut self) -> Screen {
        let d = &self.data;
        let mut s = Screen {
            title: "文件工作区".into(),
            heading: if self.filter == 0 {
                "文件工作区"
            } else {
                FILTERS[self.filter]
            }
            .into(),
            subtitle: format!(
                "{}    ·    {}  /  {}",
                if d.read_only { "只读" } else { "可读写" },
                d.root,
                d.dir
            ),
            notice: if self.notice.is_empty() {
                d.message.clone()
            } else {
                self.notice.clone()
            },
            ..Default::default()
        };
        s.nav.push(btn("", "位置"));
        for (i, name) in FILTERS[..5].iter().enumerate() {
            s.nav
                .push(btn(format!("filter-{i}"), *name).active(self.filter == i))
        }
        s.nav.extend([
            btn("", "工作目录"),
            btn("all", "豆角本地目录"),
            btn("read", "打开目录 · 只读").pick("folder"),
            btn("write", "打开目录 · 读写")
                .ask("授权对接下来选择的目录进行真实读写操作，直到关闭窗口？")
                .pick("folder"),
        ]);
        if std::env::var_os("DOUJIAO_DOCK").is_none() {
            s.nav.extend([btn("", "应用"), btn("center", "插件中心")]);
            for app in bridge::apps().into_iter().filter(|a| a.id != ID) {
                s.nav.push(btn(format!("app:{}", app.id), app.title))
            }
        }
        if !d.read_only {
            s.toolbar = vec![
                btn("import", "导入文件").pick("open"),
                btn("mkdir", "新建文件夹"),
                btn("new", "＋ 新建文档").active(true),
            ];
        }
        let mut commands = vec![btn("search", "搜索"), btn("refresh-folder", "刷新")];
        if !d.dir.is_empty() {
            commands.push(btn("up", "上一级"));
        }
        commands
            .push(btn("batch", "预览收录此目录").ask("读取本目录已保存的文本，并在知识库预览？"));
        s.filters.push((
            Field {
                id: "query".into(),
                hint: "搜索文件名或内容".into(),
                enter: "search".into(),
                ..Default::default()
            },
            commands,
        ));
        if let Some((label, text)) = &self.edit {
            s.filters.push((
                Field {
                    id: "path".into(),
                    hint: (*label).into(),
                    enter: "commit".into(),
                    set: Some(text.clone()),
                    focus: true,
                },
                vec![btn("commit", *label).active(true), btn("abort", "取消")],
            ));
        } else if let Some(i) = self.selected {
            if let Some(item) = self.rows.get(i) {
                if item.is_text || item.is_dir {
                    s.menu.push(ingest(i, item));
                }
                if !item.is_dir {
                    s.menu.push(
                        btn("export", "导出副本")
                            .pick(item.path.rsplit_once('.').map_or("txt", |(_, ext)| ext)),
                    );
                }
                if !d.read_only {
                    s.menu.extend([
                        btn("rename", "移动 / 改名"),
                        btn("copy", "复制到"),
                        btn("trash", "移到回收站")
                            .ask(format!("将 {} 移到当前工作区的回收站？", item.path)),
                    ]);
                }
            }
        }
        if self.filter == 4 {
            for (i, item) in d.trash.iter().enumerate() {
                s.rows.push(Entry {
                    label: item.path.clone(),
                    meta: stamp(item.created),
                    actions: vec![btn(format!("restore-{i}"), "恢复")],
                    ..Default::default()
                });
            }
        } else {
            for (i, item) in self.rows.iter().enumerate() {
                let fav = d.favorites.contains(&item.path);
                let on = self.selected == Some(i);
                let size = if item.size > 0 && !item.is_dir {
                    format!("   {:.1} KB", item.size as f64 / 1024.)
                } else {
                    String::new()
                };
                s.rows.push(Entry {
                    id: format!("open-{i}"),
                    label: item.name.clone(),
                    active: on,
                    detail: if !item.snippet.is_empty() {
                        item.snippet.chars().take(90).collect()
                    } else if self.filter != 0 {
                        item.path.clone()
                    } else {
                        String::new()
                    },
                    badge: if item.is_dir {
                        "目录"
                    } else if item.is_text {
                        "文本"
                    } else {
                        "文件"
                    }
                    .into(),
                    meta: format!("{}{size}", stamp(item.modified)),
                    right: Some(ingest(i, item)),
                    actions: vec![
                        btn(format!("star-{i}"), if fav { "已收藏" } else { "收藏" }).active(fav),
                        btn(format!("options-{i}"), "操作").active(on),
                    ],
                });
            }
        }
        s.note = if s.rows.is_empty() {
            "暂无内容，可新建文档或打开本机目录".into()
        } else {
            format!(
                "{} 项{}",
                s.rows.len(),
                if d.truncated {
                    "  ·  列表已截断，请缩小范围"
                } else {
                    ""
                }
            )
        };
        s
    }
}
fn ingest(i: usize, f: &FileEntry) -> Button {
    btn(format!("ingest-{i}"), "收录到知识库")
        .ask(format!("将 {} 已保存的内容发送到知识库预览？", f.path))
}
pub fn rpc(_: &Path, _: &Path, _: VerifyingKey, _: &str, _: String, _: String) -> Result<String> {
    bail!("不支持此请求")
}
pub fn self_test(root: &Path, dir: &Path, key: VerifyingKey) -> Result<()> {
    let mut m = Model::new(root, dir, key, "health", Interrupt::default())?;
    let event = |id: &str| Event {
        id: id.into(),
        ..Default::default()
    };
    m.handle(event("mkdir"))?;
    let mut add = event("commit");
    add.values.insert("path".into(), "roundtrip".into());
    m.handle(add)?;
    m.handle(event("refresh-folder"))?;
    ensure!(m.view().rows.iter().any(|r| r.label == "roundtrip"));
    m.handle(event("options-0"))?;
    m.handle(event("trash"))?;
    m.handle(event("filter-4"))?;
    ensure!(!m.view().rows.is_empty(), "回收站未返回记录");
    m.handle(event("restore-0"))?;
    m.handle(event("refresh-folder"))?;
    ensure!(!m.view().rows.is_empty());
    ensure!(m.handle(event("open-99999")).is_err());
    Ok(())
}
#[cfg(test)]
mod tests {
    #[test]
    fn parses_indexes_without_path_injection() {
        assert_eq!(super::by_index("open-24", "open-"), Some(24));
        assert_eq!(super::by_index("open-../../abc", "open-"), None);
    }

    #[test]
    fn refresh_reloads_disk_entries_and_updates_the_wire_view() -> anyhow::Result<()> {
        use super::*;
        use std::time::Instant;
        let dir = tempfile::tempdir()?;
        let key = ed25519_dalek::SigningKey::from_bytes(&[0; 32]).verifying_key();
        let mut model = Model::new(dir.path(), dir.path(), key, "health", Interrupt::default())?;
        let docs = dir.path().join("documents");
        for i in 0..120 {
            std::fs::write(docs.join(format!("文档 {i:03}.md")), "# fixture")?;
        }
        for round in 0..4 {
            let changed = docs.join("外部新增.md");
            if round == 1 {
                std::fs::write(&changed, "extra")?;
            }
            if round == 2 {
                std::fs::remove_file(&changed)?;
            }
            let started = Instant::now();
            model.handle(Event {
                id: "refresh-folder".into(),
                ..Default::default()
            })?;
            let scanned = Instant::now();
            let view = model.view();
            let prepared = Instant::now();
            let mut encoded = Vec::new();
            dj_surface::write(&mut encoded, &view)?;
            let decoded: Screen = dj_surface::read(&mut encoded.as_slice())?;
            eprintln!(
                "scan {:?}, view {:?}, protocol {:?}, {} bytes",
                scanned - started,
                prepared - scanned,
                prepared.elapsed(),
                encoded.len()
            );
            assert_eq!(decoded.rows.len(), 120 + usize::from(round == 1));
            assert_eq!(
                decoded.rows.iter().any(|r| r.label == "外部新增.md"),
                round == 1
            );
            assert!(!decoded.rows[0].meta.is_empty());
        }
        Ok(())
    }
}

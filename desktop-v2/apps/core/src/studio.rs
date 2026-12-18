//! The core owns all paths, installs, writes, review decisions and source snapshots.
use crate::{remote, session};
pub(crate) mod agents;
mod capture;
pub(crate) mod records;
mod settings;
pub(crate) mod sources;
use anyhow::{bail, ensure, Context, Result};
use dj_catalog::{candidate_for, Catalog};
use dj_knowledge::Knowledge;
use dj_studio::{fs::Op as File, kb::Op as Note, *};
use dj_supervisor::Worker;
use dj_workspace::Workspace;
use ed25519_dalek::VerifyingKey;
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    time::Instant,
};

struct Panel {
    kind: Tool,
    db: Catalog,
    worker: Option<Worker>,
}
fn launch(m: &dj_contract::Manifest, bytes: &[u8]) -> Result<Worker> {
    let actions = m
        .commands
        .iter()
        .filter_map(|c| c.id.split_once('.').map(|v| v.1.into()))
        .collect::<Vec<_>>();
    Worker::verified(bytes, &m.id, &m.version, rand::random(), &actions)
}
fn health(m: &dj_contract::Manifest, b: &[u8]) -> Result<()> {
    let mut w = launch(m, b)?;
    let action = if m.id == MD { "check" } else { "summarize" };
    let value = w
        .run(action, "# test", "", None)?
        .map_err(anyhow::Error::msg)?;
    ensure!(!value.trim().is_empty(), "插件启动测试失败");
    w.close();
    Ok(())
}
impl Panel {
    fn open(root: &Path, key: &VerifyingKey, kind: Tool) -> Result<Self> {
        Ok(Self {
            kind,
            db: Catalog::for_plugin(&root.join("panels").join(kind.id()), key, kind.id())?,
            worker: None,
        })
    }
    fn state(&self, repo: &Path, key: &VerifyingKey) -> Result<State> {
        let s = self.db.state()?;
        let (available, digest) = candidate_for(repo, key, s.active.as_deref(), self.kind.id())
            .map(|(v, _, d, _)| (v, d))
            .unwrap_or_default();
        Ok(State {
            installed: s.active.is_some(),
            enabled: s.enabled && !self.db.quarantined()?,
            version: s.active.unwrap_or_default(),
            digest,
            available,
            previous: s.previous,
        })
    }
    fn stop(&mut self) {
        if let Some(w) = self.worker.take() {
            w.close()
        }
    }
    fn manage(&mut self, op: Manage, repo: &Path, key: &VerifyingKey) -> Result<()> {
        self.stop();
        match op {
            Manage::Install { digest } => {
                let (_, path, _, _) = candidate_for(
                    repo,
                    key,
                    self.db.state()?.active.as_deref(),
                    self.kind.id(),
                )
                .context("无可验证的新版本，请检查离线包")?;
                self.db.install_pinned(&path, Some(&digest), true, health)?;
            }
            Manage::Enable(on) => {
                if on {
                    let (m, b) = self.db.verified()?;
                    health(&m, &b)?;
                }
                self.db.enable(on)?;
            }
            Manage::Uninstall => self.db.uninstall()?,
            Manage::Rollback => self.db.rollback(health)?,
        }
        Ok(())
    }
    fn ensure_ready(&mut self) -> Result<&mut Worker> {
        let s = self.db.state()?;
        ensure!(
            s.active.is_some() && s.enabled && !self.db.quarantined()?,
            "请先在插件中心安装或启用{}",
            self.kind.label()
        );
        if self.worker.as_ref().is_some_and(|w| !w.alive()) {
            self.worker.take();
            self.db.record_crash()?;
            bail!("插件异常退出，请重试")
        }
        if self.worker.is_none() {
            let (m, b) = self.db.verified()?;
            self.worker = Some(launch(&m, &b).inspect_err(|_| {
                let _ = self.db.record_crash();
            })?);
        }
        Ok(self.worker.as_mut().unwrap())
    }
    fn run(
        &mut self,
        action: &str,
        text: &str,
        ext: &str,
        file: Option<std::fs::File>,
    ) -> Result<String> {
        let result = self.ensure_ready()?.run(action, text, ext, file);
        match result {
            Ok(r) => {
                self.db.clear_crashes()?;
                r.map_err(anyhow::Error::msg)
            }
            Err(_) => {
                self.stop();
                self.db.record_crash()?;
                bail!("插件超时或退出，请重试")
            }
        }
    }
}
struct Pending {
    nonce: u64,
    created: Instant,
    source: String,
    items: Vec<kb::Draft>,
}
pub struct Studio {
    scan: capture::Scan,

    source_pending: Option<sources::Pending>,
    agent_runtime: agents::Runtime,
    root: PathBuf,
    home: PathBuf,
    options: Options,
    ai: crate::ai::Service,
    prefs: crate::prefs::Service,
    restore: Option<settings::Restore>,
    startup_notice: String,
    profile: String,
    repo: PathBuf,
    key: VerifyingKey,
    md: Panel,
    library: Panel,
    files: Workspace,
    kb: Knowledge,
    pending: Option<Pending>,
    summary: Option<kb::Turn>,
}
pub(crate) fn safe_source(path: &Path) -> Result<()> {
    // Compare normal directory components, including relocated and named
    // profiles. Never open a protected path just to decide whether to deny it.
    for dir in path.ancestors().skip(1).filter_map(Path::file_name) {
        let name = dir.to_string_lossy().to_lowercase();
        ensure!(
            !["doujiao", "doujiao2", "djtools", "豆角", "豆角工具箱"]
                .iter()
                .any(|root| name == *root
                    || name.strip_prefix(root).is_some_and(|s| s.starts_with('-'))),
            "不允许访问豆角应用及配置目录"
        );
    }
    if path.is_absolute() {
        ensure!(
            !path
                .ancestors()
                .skip(1)
                .any(|p| p.join(".kb").join("kb.json").is_file()),
            "不能从 1.x 知识库读写文件，请先复制到独立位置"
        );
    }
    Ok(())
}
fn clean_title(s: &str) -> String {
    Path::new(s)
        .file_stem()
        .and_then(|p| p.to_str())
        .unwrap_or("未命名")
        .chars()
        .take(128)
        .collect()
}
pub(crate) fn kb_home(root: &Path) -> Result<PathBuf> {
    capture::storage::home(root)
}
impl Studio {
    pub(crate) fn kb_path(&self) -> PathBuf {
        self.home.clone()
    }
    pub fn new(root: &Path, profile: &str, repo: &Path, key: VerifyingKey) -> Result<Self> {
        let mut files = Workspace::open(root)?;
        let mut startup_notice = String::new();
        let prefs = crate::prefs::Service::open(root)?;
        if let Some(path) = prefs.workspace() {
            if files.mount_writable(&path).is_err() {
                startup_notice = "自定义目录无法打开，本次回到豆角本地目录".into();
            }
        }
        let mut ai = crate::ai::Service::open(root)?;
        ai.set_proxy(prefs.proxy()?);
        let options = crate::vault::load(&root.join("general.dat"))?;
        let home = kb_home(root).unwrap_or_else(|_| {
            startup_notice =
                "自定义知识库不可用，本次使用本机默认库。请在知识库设置重新选择目录。".into();
            root.to_path_buf()
        });
        Ok(Self {
            root: root.to_owned(),
            scan: Default::default(),

            source_pending: None,
            agent_runtime: Default::default(),
            ai,
            prefs,
            options,
            restore: None,
            startup_notice,
            profile: profile.into(),
            repo: repo.into(),
            key,
            md: Panel::open(root, &key, Tool::Markdown)?,
            library: Panel::open(root, &key, Tool::Knowledge)?,
            files,
            kb: Knowledge::open(&home)?,
            home,
            pending: None,
            summary: None,
        })
    }
    pub fn stop(&mut self) {
        {
            self.source_pending = None;
        }
        self.md.stop();
        self.library.stop();
        self.pending = None;
    }
    fn shelf(&self) -> Result<Box<Shelf>> {
        Ok(Box::new(Shelf {
            profile: self.profile.clone(),
            md: self.md.state(&self.repo, &self.key)?,
            kb: self.library.state(&self.repo, &self.key)?,
        }))
    }
    fn preview(&mut self, source: String, mut items: Vec<kb::Draft>) -> Result<Update> {
        if self.options.private_first {
            for draft in &mut items {
                draft.private = true;
            }
        }
        ensure!(!items.is_empty(), "没有可导入的资料");
        ensure!(
            items.len() <= kb::MAX_ITEMS
                && items.iter().map(|a| a.body.len()).sum::<usize>() <= kb::MAX_BATCH_BYTES,
            "本次导入最多 200 篇、正文合计 3 MiB"
        );
        let mut summary = format!(
            "已读取 {} 篇资料，将作为待审核内容收录。未审核正文不参与问答。\n",
            items.len()
        );
        for draft in items.iter().take(6) {
            summary.push_str(&format!(
                "\n• {}  ·  {} 字",
                draft.title.chars().take(46).collect::<String>(),
                draft.body.chars().count()
            ));
        }
        if items.len() > 6 {
            summary.push_str("\n…")
        }
        let nonce = rand::random();
        self.pending = Some(Pending {
            nonce,
            created: Instant::now(),
            source,
            items,
        });
        Ok(Update::Batch { nonce, summary })
    }
    pub fn apply(&mut self, op: Op) -> Result<Update> {
        use Op::*;
        if !matches!(op, ContinueDigest) {
            self.summary = None;
        }
        if !matches!(op, Commit(_)) {
            self.pending = None;
        }
        if !matches!(op, RestoreConfig(_)) {
            self.restore = None;
        }
        let files = |v| Ok(Update::Files(Box::new(v)));
        let note = |v| Ok(Update::Knowledge(Box::new(v)));
        match op {
            Start => {
                self.stop();
                let notice = std::mem::take(&mut self.startup_notice);
                Ok(Update::Ready {
                    profile: self.shelf()?,
                    configuration: self.configuration(notice)?,
                    files: Box::new(self.files.handle(File::List { dir: String::new() })?),
                })
            }
            Agents(action) => self.agent_action(*action),
            Sources(action) => self.source_action(*action),
            Records(action) => self.record_action(*action),
            Capture(action) => self.capture_action(*action),
            Settings => Ok(Update::Configuration(self.configuration(String::new())?)),
            Tools(_) => bail!("工具请求由托盘宿主管理"),
            Configure(options) => self.configure(options),
            Ai(cmd) => Ok(Update::Ai(Box::new(self.ai.handle(*cmd)?))),
            Prefs(cmd) => {
                let view = self.prefs.handle(*cmd)?;
                self.ai.set_proxy(self.prefs.proxy()?);
                Ok(Update::Prefs(Box::new(view)))
            }
            ExportConfig {
                path,
                password,
                parts,
            } => self.export_config(&path, password, parts),
            PreviewConfig {
                path,
                password,
                parts,
            } => self.preview_config(&path, password, parts),
            RestoreConfig(nonce) => self.restore_config(nonce),
            CancelRestore => Ok(Update::Notice("已取消，配置未变更".into())),
            DownloadModel(id) => self.download_model(&id),
            RenameChat(..)
            | ChatPage(..)
            | Digest { .. }
            | ContinueDigest
            | IndexStatus
            | Rebuild(_)
            | Hybrid { .. }
            | AskModel { .. } => self.query(op),
            Manage(tool, operation) => {
                if tool == Tool::Knowledge
                    && matches!(
                        operation,
                        dj_studio::Manage::Enable(false) | dj_studio::Manage::Uninstall
                    )
                {
                    sources::cancel_all();
                    self.agent_runtime = Default::default();
                    self.source_pending = None;
                    capture::disable(&self.root, &self.profile)?;
                    self.scan = Default::default();
                }
                let target = if tool == Tool::Markdown {
                    &mut self.md
                } else {
                    &mut self.library
                };
                target.manage(operation, &self.repo, &self.key)?;
                Ok(Update::Managed(self.shelf()?))
            }
            Files(cmd) => {
                self.library.stop();
                match &cmd {
                    File::Open { .. }
                    | File::Save { .. }
                    | File::Revert { .. }
                    | File::Create { .. }
                    | File::Draft { .. }
                    | File::DiscardDraft { .. }
                    | File::History { .. }
                    | File::Diff { .. }
                    | File::Git { .. } => {
                        self.md.ensure_ready()?;
                    }
                    _ => self.md.stop(),
                }
                let draft = matches!(cmd, File::Draft { .. } | File::DiscardDraft { .. });
                let result = self.files.handle(cmd)?;
                if draft {
                    Ok(Update::Drafted)
                } else {
                    files(result)
                }
            }
            Mount { path, write } => {
                self.stop();
                safe_source(Path::new(&path))?;
                files(if write {
                    self.files.mount_writable(Path::new(&path))?
                } else {
                    self.files.mount(Path::new(&path))?
                })
            }
            Import { path, dir } => {
                safe_source(Path::new(&path))?;
                files(self.files.import(Path::new(&path), &dir)?)
            }
            Export { path, target } => {
                safe_source(Path::new(&target))?;
                self.files.export(&path, Path::new(&target))?;
                Ok(Update::Notice("文件已导出".into()))
            }
            SaveAs { target, text } => {
                self.md.ensure_ready()?;
                safe_source(Path::new(&target))?;
                self.files.save_as(Path::new(&target), &text)?;
                Ok(Update::Notice("已另存副本，编辑器仍保留当前文档".into()))
            }
            Check(text) => {
                ensure!(
                    text.len() <= dj_contract::INPUT_LIMIT,
                    "文档检查支持 256 KiB 以内的文本"
                );
                Ok(Update::Checked(self.md.run("check", &text, "", None)?))
            }
            Knowledge(cmd) => {
                self.md.stop();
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
        }
    }
}
#[path = "studio_smoke.rs"]
mod smoke;
pub use smoke::check;

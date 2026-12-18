use super::*;
use dj_studio::{fs, kb, Manage, Op, Shelf, Tool, Update};
use dj_studio::{Appearance, Home, Options, Parts, Shortcut};
use fs::Op as F;
use kb::{Action as A, Filter, Op as K};
use std::collections::HashMap;
use std::time::Duration;
mod editor;
mod files;
mod knowledge;
mod layout;
mod settings;
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum Page {
    Files,
    Editor,
    Library,
    Records,
    Timeline,
    Agents,
    Capture,
    Article,
    Compose,
    Ask,
    Connections,
    KnowledgeSettings,
    Settings,
    Plugins,
    Legacy,
}
#[derive(Copy, Clone, PartialEq)]
enum Mode {
    Source,
    Split,
    Preview,
}
#[derive(Copy, Clone, PartialEq)]
enum Pane {
    Write,
    Find,
    Outline,
    Versions,
    Table,
    Check,
}
#[derive(Copy, Clone, PartialEq)]
enum List {
    Folder,
    Recent,
    Starred,
    Trash,
    Drafts,
    Search,
}
#[derive(Clone, Copy)]
enum Name {
    New,
    Folder,
    Move,
    Copy,
}
type Field = &'static str;
type Ctx<'a> = Context<'a, Desktop>;
pub(crate) struct Book {
    page: Page,
    started: bool,
    options: Options,
    ai: dj_studio::ai::View,
    ai_panel: settings::ai::Panel,
    prefs: dj_studio::prefs::View,
    prefs_panel: settings::prefs::Panel,
    tools: dj_studio::tools::View,
    tools_panel: settings::ai_tools::Panel,
    section: settings::Section,
    parts: Parts,
    count: usize,
    shelf: Shelf,
    files: fs::View,
    lib: kb::View,
    filter: Filter,
    query: String,
    fields: HashMap<Field, Entity<InputState>>,
    editor: Entity<TextareaState>,
    body: Entity<TextareaState>,
    diff: Entity<TextareaState>,
    doc: Option<fs::Document>,
    dirty: bool,
    revision: u64,
    drafted: u64,
    drafting: Option<u64>,
    forget_on_success: bool,
    finish: bool,
    quit: bool,
    mode: Mode,
    pane: Pane,
    list: List,
    selected: String,
    op: Option<Name>,
    history: Vec<fs::Revision>,
    checked: String,
    editing: Option<i64>,
    private: bool,
    records: dj_studio::records::View,
    records_panel: knowledge::records::Panel,
    sources: dj_studio::sources::View,
    sources_panel: knowledge::sources::Panel,
    agents: dj_studio::agents::View,
    agents_panel: knowledge::agents::Panel,
    capture: dj_studio::capture::View,
    capture_panel: knowledge::capture::Panel,

    external: bool,
    chat_id: Option<i64>,
    partial: String,
    cancellable: bool,
    filters_panel: knowledge::filters::Panel,
    digest: Option<kb::Turn>,
    after: Option<Box<Op>>,
    next: Option<Page>,
    return_to: Page,
}
impl Book {
    pub(crate) fn download_dir(&self) -> &str {
        &self.prefs.downloads
    }
    fn unsynced(&self) -> bool {
        if self.dirty {
            self.drafted != self.revision
        } else {
            self.drafted != 0
        }
    }
    fn forget_doc(&mut self) {
        self.doc = None;
        self.dirty = false;
        self.drafted = 0;
        self.drafting = None;
        self.revision += 1;
        self.history.clear();
        self.checked.clear();
    }
    pub fn is_legacy(&self) -> bool {
        self.page == Page::Legacy
    }
    pub fn new(w: &mut Window, cx: &mut Ctx) -> Self {
        let mut fields = HashMap::new();
        for (id, label) in [
            ("path", "名称或相对路径，如 读书/摘要.md"),
            ("files", "搜索文件名和正文"),
            ("find", "查找"),
            ("replace", "替换为"),
            ("query", "搜索标题、标签或正文"),
            ("title", "资料标题"),
            ("category", "分类，如 项目资料"),
            ("tags", "标签，用逗号分隔"),
            ("ask", "向已发布且可用的资料提问"),
            ("chat-name", "对话名称"),
            ("backup-pass", "至少 8 个字符的备份密码"),
            ("backup-confirm", "再次输入密码（导出时使用）"),
        ] {
            fields.insert(
                id,
                cx.new(|cx| {
                    InputState::new(w, cx)
                        .placeholder(label)
                        .masked(matches!(id, "token" | "backup-pass" | "backup-confirm"))
                }),
            );
        }
        Self {
            page: Page::Files,
            started: false,
            options: Options::default(),
            ai: Default::default(),
            prefs: Default::default(),
            ai_panel: settings::ai::Panel::new(w, cx),
            prefs_panel: settings::prefs::Panel::new(w, cx),
            tools: Default::default(),
            tools_panel: settings::ai_tools::Panel::new(w, cx),
            section: settings::Section::General,
            parts: Parts::default(),
            count: 0,
            shelf: Shelf::default(),
            files: fs::View::default(),
            lib: kb::View::default(),
            filter: Filter::All,
            query: String::new(),
            fields,
            editor: cx.new(|cx| TextareaState::new(w, cx).placeholder("写下你的内容…")),
            body: cx.new(|cx| TextareaState::new(w, cx).placeholder("正文，支持 Markdown")),
            diff: cx.new(|cx| TextareaState::new(w, cx).placeholder("选择历史版本查看差异")),
            doc: None,
            dirty: false,
            revision: 0,
            drafted: 0,
            drafting: None,
            forget_on_success: false,
            finish: false,
            quit: false,
            mode: Mode::Split,
            pane: Pane::Write,
            list: List::Folder,
            selected: String::new(),
            op: None,
            history: vec![],
            checked: String::new(),
            editing: None,
            private: false,
            records: Default::default(),
            records_panel: knowledge::records::Panel::new(w, cx),
            sources: Default::default(),
            sources_panel: knowledge::sources::Panel::new(w, cx),
            agents: Default::default(),
            agents_panel: knowledge::agents::Panel::new(w, cx),
            capture: Default::default(),
            capture_panel: knowledge::capture::Panel::new(w, cx),

            external: false,
            chat_id: None,
            partial: String::new(),
            cancellable: false,
            filters_panel: knowledge::filters::Panel::new(w, cx),
            digest: None,
            after: None,
            next: None,
            return_to: Page::Library,
        }
    }
}
fn name(s: &str) -> String {
    s.rsplit('/').next().unwrap_or(s).into()
}
fn date(n: i64) -> String {
    chrono::DateTime::from_timestamp(n, 0)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_default()
}
fn short(t: &str, n: usize) -> String {
    let s = t
        .chars()
        .take(n + 1)
        .collect::<String>()
        .replace(['\n', '\r'], " ");
    if s.chars().count() > n {
        format!("{}…", s.chars().take(n).collect::<String>())
    } else {
        s
    }
}
impl Desktop {
    fn val(&self, id: Field, cx: &App) -> String {
        self.desk.fields[id].read(cx).value().to_string()
    }
    fn set(&self, id: Field, value: &str, w: &mut Window, cx: &mut Ctx) {
        self.desk.fields[id].update(cx, |f, cx| f.set_value(value.to_owned(), w, cx));
    }
    fn field(&self, id: Field) -> Input {
        Input::new(&self.desk.fields[id])
    }
    fn text(&self, cx: &App) -> String {
        self.desk.editor.read(cx).value().to_string()
    }
    pub(crate) fn initialize(&mut self, w: &mut Window, cx: &mut Ctx) {
        cx.subscribe_in(&self.desk.editor, w, |s, _, event: &InputEvent, _, cx| {
            if !matches!(event, InputEvent::Change) {
                return;
            }
            let Some(d) = s.desk.doc.as_ref() else { return };
            let value = s.text(cx);
            s.desk.dirty = d.text != value;
            s.desk.revision += 1;
            s.desk.checked.clear();
            let rev = s.desk.revision;
            cx.notify();
            cx.spawn(async move |view, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(700))
                    .await;
                let _ = view.update(cx, |s, cx| {
                    if s.desk.revision == rev && s.desk.page == Page::Editor && !s.busy {
                        s.draft(cx)
                    }
                });
            })
            .detach();
        })
        .detach();
        for id in ["query", "files", "ask", "path", "find"] {
            cx.subscribe_in(
                &self.desk.fields[id],
                w,
                move |s, _, e: &InputEvent, w, cx| {
                    if !s.busy && matches!(e, InputEvent::PressEnter { .. }) {
                        match id {
                            "files" => s.search_files(cx),
                            "query" => s.list_notes(s.desk.filter, 0, cx),
                            "ask" => s.ask(cx),
                            "path" => s.commit_name(cx),
                            "find" => s.find(w, cx),
                            _ => {}
                        }
                    }
                },
            )
            .detach();
        }
        let weak = cx.weak_entity();
        w.on_window_should_close(cx, move |_, cx| {
            weak.update(cx, |s, cx| s.should_close(false, cx))
                .unwrap_or(true)
        });
        self.dispatch(Op::Start, cx);
    }
    pub(crate) fn should_close(&mut self, quit: bool, cx: &mut Ctx) -> bool {
        if self.busy {
            self.alert("请等待当前操作完成后再关闭", cx);
            return false;
        }
        self.desk.quit = quit;
        if self.desk.page == Page::Compose {
            self.confirm(
                "知识库表单尚未提交，确定放弃并关闭？",
                cx,
                |s, w, _| s.end_session(w),
            );
            return false;
        }
        if self.desk.unsynced() {
            if self.desk.dirty && self.text(cx).len() > fs::MAX_TEXT_BYTES {
                self.confirm(
                    "正文过长，未写入文件或草稿。确认放弃本次未保存的修改并关闭？",
                    cx,
                    |s, w, _| s.end_session(w),
                );
            } else {
                self.desk.finish = true;
                self.draft(cx);
            }
            return false;
        }
        true
    }
    pub(crate) fn end_session(&self, w: &mut Window) {
        if self.desk.quit {
            let _ = self.tx.send(Client::Quit);
        } else {
            w.remove_window();
        }
    }
    fn dispatch(&mut self, op: Op, cx: &mut Ctx) {
        if self.busy {
            return;
        }
        self.desk.forget_on_success = match &op {
            Op::Files(F::Move { path, .. } | F::Trash { path }) => {
                self.desk.doc.as_ref().is_some_and(|d| {
                    let current = d.path.to_lowercase();
                    let affected = path.to_lowercase();
                    current == affected || current.starts_with(&format!("{affected}/"))
                })
            }
            _ => false,
        };
        self.desk.partial.clear();
        self.desk.digest = None;
        self.desk.cancellable = matches!(&op, Op::Ai(action) if matches!(&**action,dj_studio::ai::Op::ImportLocal{..}))
            || matches!(
                &op,
                Op::Digest { .. }
                    | Op::AskModel { .. }
                    | Op::DownloadModel(_)
                    | Op::Rebuild(_)
                    | Op::Hybrid { .. }
            );
        let request = Client::Studio(Box::new(op));
        if dj_studio::write(&mut std::io::sink(), &request).is_err() {
            self.failed("内容过长，请拆分".into(), cx);
            return;
        }
        self.busy = true;
        self.warning = false;
        self.notice = if self.desk.drafting.is_some() {
            "正在保留本地草稿…"
        } else {
            "正在处理…"
        }
        .into();
        if self.tx.send(request).is_err() {
            self.failed("核心连接已断开".into(), cx);
        }
        cx.notify()
    }
    fn request(&mut self, op: Op, next: Option<Page>, cx: &mut Ctx) {
        if self.busy {
            return;
        }
        self.desk.next = next;
        if self.desk.page == Page::Editor
            && self.desk.unsynced()
            && !matches!(
                op,
                Op::SaveAs { .. } | Op::Files(F::Save { .. } | F::Draft { .. })
            )
        {
            self.desk.after = Some(Box::new(op));
            self.draft(cx);
            return;
        }
        self.require(op, cx)
    }
    fn require(&mut self, op: Op, cx: &mut Ctx) {
        let task = match &op {
            Op::Files(F::Open { .. } | F::Create { .. }) => Some(Tool::Markdown),
            Op::Knowledge(_)
            | Op::Propose { .. }
            | Op::PreviewBatch(_)
            | Op::PreviewSource(_)
            | Op::PreviewRemote(_)
            | Op::Records(_)
            | Op::Sources(_)
            | Op::Agents(_)
            | Op::Capture(_)
            | Op::IndexStatus
            | Op::Rebuild(_)
            | Op::RenameChat(..)
            | Op::ChatPage(..)
            | Op::Digest { .. }
            | Op::ContinueDigest
            | Op::Hybrid { .. }
            | Op::AskModel { .. } => Some(Tool::Knowledge),
            _ => None,
        };
        if let Some(t) = task {
            let st = self.desk.shelf.get(t);
            if !st.installed || !st.enabled {
                let action = if !st.installed {
                    if st.digest.is_empty() {
                        self.failed("未找到有效的签名插件包".into(), cx);
                        return;
                    }
                    Manage::Install {
                        digest: st.digest.clone(),
                    }
                } else {
                    Manage::Enable(true)
                };
                self.ask_user(
                    format!(
                        "{}{}？\n\n{}\n仅在本机处理。外部目录和联网另行确认。",
                        if st.installed {
                            "重新启用"
                        } else {
                            "安装并打开"
                        },
                        t.label(),
                        access(t)
                    ),
                    cx,
                    move |s, yes, _, cx| {
                        if !yes {
                            s.failed("已取消".into(), cx);
                            return;
                        }
                        s.desk.after = Some(Box::new(op));
                        s.dispatch(Op::Manage(t, action), cx);
                    },
                );
                return;
            }
        }
        self.dispatch(op, cx)
    }
    pub(crate) fn receive_part(&mut self, part: String, cx: &mut Ctx) {
        if self.busy && self.desk.cancellable && self.desk.partial.len() < 65536 {
            self.desk.partial.push_str(&part);
            cx.notify();
        }
    }
    pub(crate) fn failed(&mut self, reason: String, cx: &mut Ctx) {
        self.agents_failed();
        self.desk.capture_panel.pending.clear();
        self.desk.partial.clear();
        self.desk.cancellable = false;
        self.busy = false;
        self.desk.after = None;
        self.desk.next = None;
        self.desk.finish = false;
        self.desk.drafting = None;
        self.desk.forget_on_success = false;
        self.alert(reason, cx)
    }
    pub(crate) fn received(&mut self, v: Update, w: &mut Window, cx: &mut Ctx) {
        self.desk.partial.clear();
        self.desk.cancellable = false;
        self.busy = false;
        self.warning = false;
        self.notice.clear();
        match v {
            Update::Ready {
                profile,
                files,
                configuration,
            } => {
                self.desk.shelf = *profile;
                self.desk.files = *files;
                self.desk.page = Page::Files;
                self.apply_configuration(*configuration, w, cx);
                if !self.desk.started {
                    self.desk.started = true;
                    let target = match self.desk.options.home {
                        Home::Files => None,
                        Home::Library => Some(Page::Records),
                        Home::Ask => Some(Page::Ask),
                        Home::Plugins => Some(Page::Plugins),
                    };
                    if let Some(page) = target {
                        if page == Page::Plugins {
                            self.desk.page = page;
                        } else {
                            self.go(page, w, cx);
                            return;
                        }
                    }
                }
            }
            Update::Records(view) => {
                self.desk.records = *view;
                self.received_records(w, cx);
            }
            Update::Sources(view) => {
                self.desk.sources = *view;
                self.received_sources(w, cx);
            }
            Update::Agents(view) => {
                self.desk.agents = *view;
                self.received_agents(w, cx);
            }
            Update::Capture(view) => {
                self.desk.capture = *view;
                self.received_capture(w, cx);
            }
            Update::Configuration(config) => self.apply_configuration(*config, w, cx),
            Update::Tools(view) => {
                self.notice = view.notice.clone();
                self.desk.tools = *view;
                self.received_tools(w, cx);
            }
            Update::Ai(view) => {
                if view.embedding_id() != self.desk.ai.embedding_id() {
                    self.desk.count = 0
                }
                self.notice = view.notice.clone();
                self.warning = view.failed;
                self.desk.ai = *view;
                self.received_ai(w, cx);
            }
            Update::Prefs(view) => {
                self.notice = view.notice.clone();
                self.desk.prefs = *view;
                self.received_prefs(w, cx)
            }
            Update::Index { count, notice } => {
                self.desk.count = count;
                self.notice = notice;
            }
            Update::Restore { nonce, summary } => {
                self.ask_user(summary, cx, move |s, yes, _, cx| {
                    s.dispatch(
                        if yes {
                            Op::RestoreConfig(nonce)
                        } else {
                            Op::CancelRestore
                        },
                        cx,
                    );
                });
                return;
            }
            Update::Managed(state) => {
                self.desk.shelf = *state;
                self.notice = "插件状态已更新".into();
                if !self.desk.shelf.kb.enabled || !self.desk.shelf.kb.installed {
                    self.desk.lib = Default::default();
                    self.desk.records = Default::default();
                    self.desk.records_panel = knowledge::records::Panel::new(w, cx);
                    self.desk.agents = Default::default();
                    self.desk.agents_panel = knowledge::agents::Panel::new(w, cx);
                    self.desk.sources = Default::default();
                    self.desk.sources_panel = knowledge::sources::Panel::new(w, cx);
                    self.desk.capture = Default::default();
                    self.desk.capture_panel = knowledge::capture::Panel::new(w, cx);
                    self.desk.chat_id = None;
                    self.desk.editing = None;
                    self.desk.filters_panel = knowledge::filters::Panel::new(w, cx);
                    self.desk
                        .body
                        .update(cx, |f, cx| f.set_value(String::new(), w, cx));
                    for id in ["chat-name", "ask", "query", "title", "category", "tags"] {
                        self.set(id, "", w, cx);
                    }
                }
                if !self.desk.shelf.md.enabled || !self.desk.shelf.md.installed {
                    self.desk.forget_doc();
                }
            }
            Update::Drafted => {
                let sent = self.desk.drafting.take().unwrap_or_default();
                if sent != self.desk.revision {
                    // Input changed during I/O. Keep the pending navigation or
                    // close until the newest content (or a revert) is durable.
                    self.desk.drafted = sent;
                    self.draft(cx);
                    return;
                }
                if self.desk.dirty {
                    self.desk.drafted = sent;
                    self.notice = "已保存本地恢复草稿".into();
                } else {
                    self.desk.drafted = 0;
                    self.notice = "已恢复文件原文".into();
                }
                if self.desk.finish {
                    self.desk.finish = false;
                    self.end_session(w);
                    return;
                }
            }
            Update::Checked(text) => {
                self.desk.checked = text;
                self.desk.pane = Pane::Check;
            }
            Update::Files(mut v) => {
                self.notice = v.message.clone();
                if let Some(d) = v.doc.take() {
                    self.desk.files = *v;
                    self.load_doc(d, w, cx);
                } else if self.desk.page == Page::Editor && self.desk.next == Some(Page::Editor) {
                    self.desk.history = std::mem::take(&mut v.history);
                    self.desk
                        .diff
                        .update(cx, |field, cx| field.set_value(v.diff.clone(), w, cx));
                    self.desk.pane = Pane::Versions;
                } else {
                    if self.desk.forget_on_success || self.desk.files.root_id != v.root_id {
                        self.desk.forget_doc();
                    }
                    self.desk.files = *v;
                    self.desk.selected.clear();
                    self.desk.op = None;
                }
            }
            Update::Knowledge(k) => {
                self.notice = k.notice.clone();
                if let Some(stats) = &k.sync {
                    self.notice = format!(
                        "新增 {}   更新 {}   无变更 {}   跳过 {}",
                        stats.added, stats.updated, stats.unchanged, stats.skipped
                    );
                }
                if let Some(c) = &k.chat {
                    self.desk.chat_id = Some(c.id);
                    let name = k
                        .conversations
                        .iter()
                        .find(|v| v.id == c.id)
                        .map_or("", |v| v.title.as_str());
                    self.set("chat-name", name, w, cx);
                    self.set("ask", "", w, cx)
                }
                if k.sync.is_some() {
                    self.desk.filter = Filter::All;
                    self.set("query", "", w, cx)
                }
                if self.desk.next == Some(Page::Article) && k.selected.is_none() {
                    self.desk.next = Some(Page::Library)
                }
                self.desk.lib = *k;
            }
            Update::Batch { nonce, summary } => {
                self.ask_user(
                    format!("{summary}\n\n确认收录到知识库？"),
                    cx,
                    move |s, yes, _, cx| {
                        if yes {
                            s.desk.next = Some(Page::Library);
                            s.dispatch(Op::Commit(nonce), cx)
                        } else {
                            s.desk.next = None;
                            s.dispatch(Op::Abort, cx)
                        }
                    },
                );
                return;
            }
            Update::Digest(turn) => {
                self.desk.digest = Some(*turn);
                self.notice = "已完成摘要，可继续提问".into()
            }
            Update::Notice(s) => self.notice = s,
        }
        if let Some(op) = self.desk.after.take() {
            self.require(*op, cx);
            return;
        }
        if let Some(page) = self.desk.next.take() {
            self.desk.page = page;
            if page == Page::Settings && self.desk.section == settings::Section::Tools {
                self.request(Op::Tools(Box::new(dj_studio::tools::Op::Refresh)), None, cx);
                return;
            }
            if page == Page::Legacy {
                self.send(Request::Status, cx);
                return;
            }
        }
        if self.desk.page == Page::Editor
            && self.desk.unsynced()
            && self.text(cx).len() <= fs::MAX_TEXT_BYTES
        {
            self.draft(cx)
        }
        cx.notify()
    }
    pub(crate) fn return_to_desk(&mut self, _: &mut Window, cx: &mut Ctx) {
        self.desk.page = Page::Files;
        self.desk.list = List::Folder;
        self.dispatch(Op::Start, cx)
    }
}
fn access(t: Tool) -> &'static str {
    match t {
        Tool::Markdown => "使用选择的文件、版本历史及知识库草稿入口。",
        Tool::Knowledge => "在此配置中管理资料、审核和问答，按选择读取导入文件。",
    }
}

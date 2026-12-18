#![windows_subsystem = "windows"]
extern crate gpui_kit as gpui;
use base64::{engine::general_purpose::STANDARD, Engine};
use dj_contract::{is_stream_hash, write, Command, Reply, Request, Status};
use dj_studio::{Client, Server};
use gpui_kit::{
    component::{
        input::{Input, InputEvent, InputState, Textarea, TextareaState},
        Theme, ThemeMode,
    },
    prelude::FluentBuilder as _,
    *,
};
use std::sync::{mpsc, Arc};
mod dialog;
use dialog::Pick;
mod view;

struct Desktop {
    handle: AnyWindowHandle,
    status: Status,
    tx: mpsc::Sender<Client>,
    desk: view::studio::Book,
    search: Entity<InputState>,
    input: Entity<TextareaState>,
    extra: Entity<TextareaState>,
    output: Entity<TextareaState>,
    current: usize,
    receipt: Option<u64>,
    revision: u64,
    submitted: u64,
    image: Option<Arc<Image>>,
    busy: bool,
    running: bool,
    warning: bool,
    notice: String,
}
impl Desktop {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (tx, out) = mpsc::channel();
        let (incoming, rx) = async_channel::bounded(8);
        std::thread::spawn(move || {
            let mut dst = std::io::stdout().lock();
            while let Ok(req) = out.recv() {
                if dj_studio::write(&mut dst, &req).is_err() {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            let mut src = std::io::stdin().lock();
            while let Ok(reply) = dj_studio::read::<Server>(&mut src) {
                if incoming.send_blocking(reply).is_err() {
                    break;
                }
            }
        });
        cx.spawn_in(window, async move |this, cx| {
            while let Ok(reply) = rx.recv().await {
                if this
                    .update_in(cx, |s, w, cx| match reply {
                        Server::Tools(r) => s.apply(*r, w, cx),
                        Server::Studio(result) => s.received(*result, w, cx),
                        Server::Progress(part) => s.receive_part(part, cx),
                        Server::Capture(kind) => s.incoming_capture(kind, w, cx),
                        Server::Failed(e) => s.failed(e, cx),
                        Server::RequestQuit => {
                            w.activate_window();
                            if s.should_close(true, cx) {
                                s.end_session(w)
                            }
                        }
                    })
                    .is_err()
                {
                    return;
                }
            }
            let _ = this.update_in(cx, |_, w, _| w.remove_window());
        })
        .detach();
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("搜索插件或工具"));
        cx.subscribe(&search, |_, _, _: &InputEvent, cx| cx.notify())
            .detach();
        let mut s = Self {
            handle: window.window_handle(),
            desk: view::studio::Book::new(window, cx),
            tx,
            status: Status::default(),
            search,
            input: cx.new(|cx| TextareaState::new(window, cx)),
            extra: cx.new(|cx| TextareaState::new(window, cx)),
            output: cx.new(|cx| TextareaState::new(window, cx).placeholder("运行后在这里查看结果")),
            current: 0,
            receipt: None,
            revision: 0,
            submitted: 0,
            image: None,
            busy: false,
            running: false,
            notice: String::new(),
            warning: false,
        };
        for field in [&s.input, &s.extra] {
            cx.subscribe_in(field, window, |s, _, event: &InputEvent, w, cx| {
                if matches!(event, InputEvent::Change) {
                    s.revision = s.revision.wrapping_add(1);
                    s.reset_result(w, cx);
                    if !s.busy {
                        s.notice.clear();
                    }
                    cx.notify();
                }
            })
            .detach();
        }
        s.initialize(window, cx);
        s
    }
    fn send(&mut self, req: Request, cx: &mut Context<Self>) {
        if self.busy && !matches!(req, Request::Cancel) {
            return;
        }
        self.running = matches!(req, Request::Run { .. });
        if self.running {
            self.submitted = self.revision;
        }
        self.busy = true;
        self.warning = false;
        self.notice = if self.running {
            "正在本地处理…"
        } else {
            "正在处理…"
        }
        .into();
        if self.tx.send(Client::Tools(Box::new(req))).is_err() {
            self.notice = "核心服务已退出".into();
            self.warning = true;
            self.busy = false;
        }
        cx.notify();
    }
    fn alert(&mut self, s: impl Into<String>, cx: &mut Context<Self>) {
        self.warning = true;
        self.notice = s.into();
        cx.notify();
    }
    fn apply(&mut self, reply: Reply, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(reply, Reply::Focus) {
            window.activate_window();
            return;
        }
        let stale_run = self.running && self.submitted != self.revision;
        self.busy = false;
        self.running = false;
        self.warning = false;
        if stale_run && matches!(reply, Reply::Error { .. } | Reply::Output { .. }) {
            self.alert("输入已变更，请重新运行", cx);
            return;
        }
        match reply {
            Reply::Status { status, info } => {
                let entering = !self.status.active && status.active;
                let leaving = self.status.active && !status.active;
                self.status = *status;
                self.notice = info;
                if entering {
                    self.select(self.current, window, cx);
                }
                if leaving {
                    self.clear(window, cx);
                    self.search.update(cx, |s, cx| s.set_value("", window, cx));
                }
            }
            Reply::Error { reason } => self.alert(reason, cx),
            Reply::Notice { info } => self.notice = info,
            Reply::Output {
                receipt,
                action,
                value,
            } => {
                if self.action() != action || self.submitted != self.revision {
                    self.alert("输入已变更，请重新运行", cx);
                    return;
                }
                self.receipt = Some(receipt);
                self.image = value
                    .strip_prefix("data:image/png;base64,")
                    .filter(|_| action == "qr-code")
                    .and_then(|s| STANDARD.decode(s).ok())
                    .map(|png| Arc::new(Image::from_bytes(ImageFormat::Png, png)));
                self.notice = format!("已完成  ·  {} 字节", value.len());
                self.output
                    .update(cx, |s, cx| s.set_value(value, window, cx));
            }
            Reply::Saved => {
                self.receipt = None;
                self.notice = "已保存 PNG".into()
            }
            Reply::Clipboard { value } => {
                if self.submitted != self.revision {
                    self.alert("输入已变更，已取消复制", cx);
                    return;
                }
                cx.write_to_clipboard(ClipboardItem::new_string(value));
                self.receipt = None;
                self.notice = "已复制到剪贴板".into()
            }
            Reply::Closed => window.remove_window(),
            Reply::Focus => {}
        }
        cx.notify();
    }
    fn commands(&self) -> &[Command] {
        self.status
            .installed
            .as_ref()
            .map(|m| m.commands.as_slice())
            .unwrap_or_default()
    }
    fn action(&self) -> &str {
        self.commands()
            .get(self.current)
            .and_then(|cmd| cmd.id.split_once('.'))
            .map(|c| c.1)
            .unwrap_or_default()
    }
    fn reset_result(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.image = None;
        self.receipt = None;
        self.output.update(cx, |s, cx| s.set_value("", window, cx));
    }
    fn clear(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reset_result(window, cx);
        for field in [&self.input, &self.extra] {
            field.update(cx, |s, cx| s.set_value("", window, cx));
        }
        self.warning = false;
        cx.notify()
    }
    fn select(&mut self, i: usize, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.current = if i < self.commands().len() { i } else { 0 };
        self.clear(window, cx);
        self.notice.clear();
        if let Some(cmd) = self.commands().get(self.current).cloned() {
            self.input
                .update(cx, |s, cx| s.set_placeholder(cmd.hint, window, cx));
            self.extra
                .update(cx, |s, cx| s.set_placeholder(cmd.extra, window, cx));
            self.example(window, cx);
        }
    }
    fn example(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(cmd) = self.commands().get(self.current).cloned() {
            self.reset_result(window, cx);
            self.input
                .update(cx, |s, cx| s.set_value(cmd.example, window, cx));
            self.extra
                .update(cx, |s, cx| s.set_value(cmd.example_extra, window, cx));
            self.warning = false;
            self.notice.clear();
            cx.notify()
        }
    }
    fn run(&mut self, file: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !self.status.active || self.busy {
            return;
        }
        if file {
            if !self.status.allow_files {
                self.alert("请先在插件中心开启所选文件权限", cx);
                return;
            }
            self.pick(Pick::Open, cx, |s, path, w, cx| {
                s.run_input(Some(path), w, cx)
            });
            return;
        }
        self.run_input(None, window, cx)
    }
    fn run_input(&mut self, path: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let file = path.is_some();
        let input = if file {
            String::new()
        } else {
            self.input.read(cx).value().to_string()
        };
        let extra = self.extra.read(cx).value().to_string();
        if input.len() + extra.len() > dj_contract::INPUT_LIMIT {
            self.alert("文本总长度不能超过 256 KiB", cx);
            return;
        }
        let req = Request::Run {
            action: self.action().into(),
            input,
            extra,
            file: path,
        };
        if write(&mut Vec::new(), &req).is_err() {
            self.alert("编码后的数据过长，请减少输入", cx);
            return;
        }
        self.reset_result(window, cx);
        self.send(req, cx)
    }
}
fn main() {
    if !std::env::args().any(|arg| arg == "--from-core") {
        return;
    }
    gpui_kit::application()
        .with_assets(gpui_kit::assets::Assets)
        .run(|cx| {
            gpui_kit::init(cx);
            Theme::change(ThemeMode::Light, None, cx);
            cx.on_window_closed(|cx, _| {
                if cx.windows().is_empty() {
                    cx.quit()
                }
            })
            .detach();
            let bounds = Bounds::centered(None, size(px(1210.), px(780.)), cx);
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                window_min_size: Some(size(px(1000.), px(635.))),
                app_id: Some("Doujiao.Desktop.V2".into()),
                ..Default::default()
            };
            let task = gpui_kit::open_window(options, cx, |window, cx| {
                window.set_window_title("豆角 2.0  ·  Preview 4");
                cx.new(|cx| Desktop::new(window, cx))
            });
            cx.spawn(async move |cx| {
                if task.await.is_err() {
                    cx.update(|cx| cx.quit());
                }
            })
            .detach();
        });
}

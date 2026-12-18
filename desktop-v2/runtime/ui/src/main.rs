#![windows_subsystem = "windows"]
// The runtime consumes generic controls. It has no plugin IDs, data stores,
// command implementations, model access or application routes.
extern crate gpui_kit as gpui;
#[path = "../../dock.rs"]
mod dock;
use base64::{engine::general_purpose::STANDARD, Engine};
use dj_surface::{Button as Control, Event as Action, Message, Screen, API};
use gpui_kit::{
    component::{
        input::{Input, InputEvent, InputState, Textarea, TextareaState},
        Theme, ThemeMode,
    },
    prelude::FluentBuilder as _,
    *,
};
use std::{
    collections::HashMap,
    sync::{mpsc, Arc},
};
#[path = "../../../plugins/runtime-window/src/dialog.rs"]
mod dialog;
use dialog::Pick;
#[cfg(feature = "perf")]
#[path = "../../../tests/perf/frame.rs"]
mod timing;

const GREEN: u32 = 0x147855;
const INK: u32 = 0x172d29;
const MUTED: u32 = 0x637571;
const LINE: u32 = 0xdde6e2;
thread_local! {static DARK:std::cell::Cell<bool>=const{std::cell::Cell::new(false)};}
fn tone(n: u32) -> Rgba {
    gpui::rgb(if DARK.get() {
        match n {
            0xffffff => 0x1c1f22,
            0xf5f8f6 => 0x15181b,
            LINE => 0x363d42,
            INK => 0xe0e8e5,
            MUTED => 0xa8b5b1,
            0xe3f3eb => 0x214a3a,
            0xecf3ef => 0x293633,
            0xb6402a => 0xff9586,
            _ => n,
        }
    } else {
        n
    })
}
fn row() -> Div {
    div().flex().items_center().gap_2().min_w_0()
}
fn col() -> Div {
    div().flex().flex_col().min_h_0().min_w_0()
}
fn label(s: impl Into<SharedString>) -> Div {
    div()
        .text_color(tone(MUTED))
        .text_size(px(13.))
        .child(s.into())
}
fn heading(s: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(22.))
        .font_weight(FontWeight::BOLD)
        .child(s.into())
}
struct Desktop {
    handle: AnyWindowHandle,
    desk: Box<Screen>,
    tx: mpsc::Sender<Action>,
    seq: u64,
    fields: HashMap<String, Entity<InputState>>,
    search: Entity<InputState>,
    body: Entity<TextareaState>,
    extra: Entity<TextareaState>,
    result: Entity<TextareaState>,
    image: Option<Arc<Image>>,
    busy: bool,
    running: bool,
    dirty: bool,
    choice: Option<String>,
    revision: u64,
    submitted: u64,
    error: String,
}
type Ctx<'a> = Context<'a, Desktop>;
impl Desktop {
    fn new(
        w: &mut Window,
        cx: &mut Ctx,
        desk: Box<Screen>,
        seq: u64,
        tx: mpsc::Sender<Action>,
        rx: async_channel::Receiver<Message>,
    ) -> Self {
        let search = cx.new(|cx| InputState::new(w, cx).placeholder("搜索名称或关键词"));
        cx.subscribe(&search, |_, _, _: &InputEvent, cx| cx.notify())
            .detach();
        let mut s = Self {
            desk: Box::default(),
            handle: w.window_handle(),
            tx,
            seq,
            search,
            fields: HashMap::new(),
            body: cx.new(|cx| TextareaState::new(w, cx)),
            extra: cx.new(|cx| TextareaState::new(w, cx)),
            result: cx.new(|cx| TextareaState::new(w, cx)),
            image: None,
            busy: false,
            running: false,
            dirty: false,
            choice: None,
            revision: 0,
            submitted: 0,
            error: String::new(),
        };
        for field in [&s.body, &s.extra] {
            cx.subscribe_in(field, w, |s, _, e: &InputEvent, w, cx| {
                if matches!(e, InputEvent::Change) {
                    s.revision = s.revision.wrapping_add(1);
                    if !s.dirty {
                        s.dirty = true;
                        s.image = None;
                        s.result.update(cx, |f, cx| f.set_value("", w, cx));
                    }
                    cx.notify()
                }
            })
            .detach();
        }
        s.receive(seq, desk, w, cx);
        cx.spawn_in(w, async move |this, cx| {
            while let Ok(msg) = rx.recv().await {
                if this
                    .update_in(cx, |s, w, cx| match msg {
                        Message::View {
                            seq,
                            screen,
                            api: API,
                        } if seq > s.seq => s.receive(seq, screen, w, cx),
                        Message::Focus => dock::activate(w),
                        Message::Quit => w.remove_window(),
                        _ => {}
                    })
                    .is_err()
                {
                    return;
                }
            }
            let _ = this.update_in(cx, |_, w, _| w.remove_window());
        })
        .detach();
        s
    }
    fn receive(&mut self, seq: u64, mut screen: Box<Screen>, w: &mut Window, cx: &mut Ctx) {
        let changed = self.submitted != self.revision;
        self.busy = false;
        self.running = false;
        self.seq = seq;
        self.error.clear();
        if DARK.replace(screen.dark) != screen.dark || self.desk.title.is_empty() {
            Theme::change(
                if screen.dark {
                    ThemeMode::Dark
                } else {
                    ThemeMode::Light
                },
                Some(w),
                cx,
            );
        }
        w.set_window_title(&format!("豆角 2.0   /   {}   ·   Preview 9", screen.title));
        for (spec, _) in &screen.filters {
            if !self.fields.contains_key(&spec.id) {
                let field = cx.new(|cx| InputState::new(w, cx).placeholder(spec.hint.clone()));
                let id = spec.id.clone();
                cx.subscribe_in(&field, w, move |s, _, e: &InputEvent, _, cx| {
                    if !s.busy && matches!(e, InputEvent::PressEnter { .. }) {
                        if let Some((f, _)) = s.desk.filters.iter().find(|(f, _)| f.id == id) {
                            let cmd = f.enter.clone();
                            if !cmd.is_empty() {
                                s.fire(cmd, None, cx)
                            }
                        }
                    }
                })
                .detach();
                self.fields.insert(spec.id.clone(), field);
            }
            self.fields[&spec.id].update(cx, |f, cx| {
                if let Some(value) = &spec.set {
                    f.set_value(value.clone(), w, cx)
                }
                if spec.focus {
                    f.focus(w, cx);
                    if let Some(v) = &spec.set {
                        f.set_selected_range(v.rfind('/').map_or(0, |i| i + 1)..v.len(), cx);
                    }
                }
            });
        }
        if let Some(ed) = screen.editor.as_mut() {
            if let Some((body, extra)) = ed.reset.take() {
                self.body.update(cx, |f, cx| {
                    f.set_placeholder(ed.hint.clone(), w, cx);
                    f.set_value(body, w, cx)
                });
                self.extra.update(cx, |f, cx| f.set_value(extra, w, cx));
                self.image = None;
                self.dirty = true;
                self.result.update(cx, |f, cx| f.set_value("", w, cx));
            }
            if let Some(value) = ed.result.take() {
                if changed {
                    self.error = "输入已变更，请重新运行".into();
                } else {
                    self.image = value
                        .strip_prefix("data:image/png;base64,")
                        .and_then(|v| STANDARD.decode(v).ok())
                        .map(|png| Arc::new(Image::from_bytes(ImageFormat::Png, png)));
                    self.result.update(cx, |f, cx| f.set_value(value, w, cx));
                    self.dirty = false;
                }
            }
        } else if self.desk.editor.is_some() {
            self.image = None;
            for field in [&self.body, &self.extra, &self.result] {
                field.update(cx, |f, cx| f.set_value("", w, cx));
            }
        }
        if let Some(text) = screen.clipboard.take() {
            if !changed {
                cx.write_to_clipboard(ClipboardItem::new_string(text))
            } else {
                self.error = "输入已变更，已取消复制".into();
            }
        }
        self.choice = None;
        self.desk = screen;
        cx.notify()
    }
    fn fire(&mut self, id: String, path: Option<String>, cx: &mut Ctx) {
        if self.busy || id.is_empty() {
            return;
        }
        let mut e = Action {
            seq: self.seq,
            id,
            path,
            ..Default::default()
        };
        if let Some(choice) = &self.choice {
            e.values.insert("$choice".into(), choice.clone());
        }
        for (field, _) in &self.desk.filters {
            e.values.insert(
                field.id.clone(),
                self.fields[&field.id].read(cx).value().to_string(),
            );
        }
        self.submitted = self.revision;
        if let Some(ed) = &self.desk.editor {
            if e.id == ed.run || e.path.is_some() && ed.commands.iter().any(|b| b.id == e.id) {
                self.running = true;
                if e.path.is_none() {
                    e.values
                        .insert("input".into(), self.body.read(cx).value().to_string());
                }
                e.values
                    .insert("extra".into(), self.extra.read(cx).value().to_string());
                if e.values.values().map(String::len).sum::<usize>() > 256 * 1024 {
                    self.error = "文本总长度不能超过 256 KiB".into();
                    self.running = false;
                    cx.notify();
                    return;
                }
            }
        }
        self.busy = self.tx.send(e).is_ok();
        if self.running {
            cx.notify()
        }
    }
    fn trigger(&mut self, b: Control, w: &mut Window, cx: &mut Ctx) {
        if self.busy {
            return;
        }
        if let Some(preset) = self.desk.presets.get(&b.id).cloned() {
            if let Some(ed) = self.desk.editor.as_mut() {
                self.desk.heading = preset.heading;
                self.desk.subtitle = preset.subtitle;
                for item in &mut self.desk.nav {
                    item.primary = item.id == b.id;
                }
                self.choice = Some(b.id);
                ed.commands = preset.commands;
                ed.output.clear();
                ed.extra = preset.extra;
                ed.hint = preset.hint;
                self.body.update(cx, |f, cx| {
                    f.set_placeholder(ed.hint.clone(), w, cx);
                    f.set_value(preset.sample.0, w, cx);
                });
                self.extra
                    .update(cx, |f, cx| f.set_value(preset.sample.1, w, cx));
                self.result.update(cx, |f, cx| f.set_value("", w, cx));
                self.dirty = true;
                self.image = None;
                self.error.clear();
                self.desk.notice.clear();
                cx.notify();
            }
            return;
        }
        self.activate(b, cx)
    }
    fn activate(&mut self, mut b: Control, cx: &mut Ctx) {
        if self.busy {
            return;
        }
        if let Some(msg) = b.confirm.take() {
            self.confirm(msg, cx, move |s, _, cx| s.activate(b, cx));
            return;
        }
        if let Some(pick) = b.pick.take() {
            let kind = match pick.as_str() {
                "folder" => Pick::Directory,
                "open" => Pick::Open,
                _ => Pick::Save(pick),
            };
            self.pick(kind, cx, move |s, path, _, cx| s.fire(b.id, Some(path), cx));
            return;
        }
        self.fire(b.id, None, cx)
    }
    fn button(&self, b: &Control, rail: bool, cx: &Ctx) -> impl IntoElement {
        let action = b.clone();
        let on = b.primary;
        row()
            .id(SharedString::from(b.id.clone()))
            .flex_none()
            .rounded_md()
            .h(px(if rail { 34. } else { 32. }))
            .px_3()
            .cursor_pointer()
            .text_size(px(14.))
            .when(!rail, |d| d.justify_center())
            .bg(tone(if on {
                if rail {
                    0xe3f3eb
                } else {
                    GREEN
                }
            } else if rail {
                0xf5f8f6
            } else {
                0xecf3ef
            }))
            .text_color(if on && !rail {
                gpui::rgb(0xffffff)
            } else {
                tone(INK)
            })
            .hover(move |d| d.bg(tone(if on && !rail { 0x116747 } else { 0xe3f3eb })))
            .on_click(cx.listener(move |s, _, w, cx| s.trigger(action.clone(), w, cx)))
            .child(b.label.clone())
    }
    fn controls(&self, buttons: &[Control], cx: &Ctx) -> Div {
        let mut line = row().flex_wrap();
        for b in buttons {
            line = line.child(self.button(b, false, cx));
        }
        line
    }
    fn rail(&self, cx: &Ctx) -> impl IntoElement {
        let query = self.search.read(cx).value().trim().to_lowercase();
        let mut rail = col()
            .w(px(222.))
            .h_full()
            .p_4()
            .gap_3()
            .flex_none()
            .border_r_1()
            .border_color(tone(LINE))
            .bg(tone(0xf5f8f6));
        if !dock::managed() {
            rail = rail.child(
                row()
                    .py_2()
                    .child(
                        row()
                            .justify_center()
                            .rounded_lg()
                            .size(px(34.))
                            .bg(tone(GREEN))
                            .text_color(gpui::rgb(0xffffff))
                            .child("豆"),
                    )
                    .child(heading("豆角"))
                    .child(label("2.0")),
            );
        }
        if self.desk.search {
            rail = rail.child(Input::new(&self.search).cleanable(true));
        }
        let mut options = col().id("options").overflow_y_scroll().gap_1().flex_1();
        for b in &self.desk.nav {
            if b.id.is_empty() {
                options = options.child(label(b.label.clone()).mt_3().mb_1());
                continue;
            }
            if !self.desk.search
                || query.is_empty()
                || b.filter.is_empty()
                || b.filter.contains(&query)
            {
                options = options.child(self.button(b, true, cx))
            }
        }
        rail.child(options)
    }
    fn list(&self, cx: &Ctx) -> AnyElement {
        if self.desk.rows.is_empty() {
            return col()
                .items_center()
                .justify_center()
                .flex_1()
                .child(label(self.desk.note.clone()))
                .into_any_element();
        }
        uniform_list(
            "visible-rows",
            self.desk.rows.len(),
            cx.processor(|s, range: std::ops::Range<usize>, _, cx| {
                range.map(|i| s.line(i, cx)).collect::<Vec<_>>()
            }),
        )
        .flex_1()
        .w_full()
        .min_h_0()
        .into_any_element()
    }
    fn line(&self, i: usize, cx: &Ctx) -> AnyElement {
        let Some(item) = self.desk.rows.get(i) else {
            return div().h(px(58.)).into_any_element();
        };
        let id = item.id.clone();
        let right = item.right.clone();
        let mut line = row()
            .id(("line", i))
            .w_full()
            .border_b_1()
            .border_color(tone(LINE))
            .px_2()
            .py_2()
            .flex_none()
            .when(item.active, |d| d.bg(tone(0xe3f3eb)))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |s, _, _, cx| {
                    if let Some(a) = &right {
                        s.activate(a.clone(), cx)
                    }
                }),
            );
        if !item.badge.is_empty() {
            line = line.child(
                label(item.badge.clone())
                    .px_2()
                    .py_1()
                    .rounded_md()
                    .bg(tone(0xecf3ef)),
            );
        }
        line = line.child(
            col()
                .id(("title", i))
                .flex_1()
                .gap_1()
                .when(!id.is_empty(), |d| {
                    d.cursor_pointer()
                        .hover(|d| d.text_color(tone(GREEN)))
                        .on_click(cx.listener(move |s, _, _, cx| s.fire(id.clone(), None, cx)))
                })
                .child(div().line_clamp(1).child(item.label.clone()))
                .when(!item.detail.is_empty(), |d| {
                    d.child(label(item.detail.clone()).line_clamp(1))
                }),
        );
        if !item.meta.is_empty() {
            line = line.child(label(item.meta.clone()));
        }
        if !item.actions.is_empty() {
            line = line.child(self.controls(&item.actions, cx));
        }
        line.h(px(58.)).overflow_hidden().into_any_element()
    }

    fn editor(&self, e: &dj_surface::Editor, cx: &Ctx) -> impl IntoElement {
        let mut input = col()
            .flex_1()
            .gap_2()
            .child(
                row()
                    .justify_between()
                    .h(px(35.))
                    .child("输入")
                    .child(self.controls(&e.commands, cx)),
            )
            .child(
                col()
                    .flex_1()
                    .child(Textarea::new(&self.body).h(relative(1.))),
            );
        if !e.extra.is_empty() {
            input = input
                .child(label(e.extra.clone()))
                .child(Textarea::new(&self.extra).h(px(96.)));
        }
        let mut output = col().flex_1().gap_2().child(
            row()
                .h(px(35.))
                .justify_between()
                .child("结果")
                .when(!self.dirty, |d| d.child(self.controls(&e.output, cx))),
        );
        if let Some(image) = &self.image {
            output = output.child(
                col()
                    .flex_1()
                    .items_center()
                    .justify_center()
                    .child(img(image.clone()).size(px(264.))),
            );
        } else {
            output = output.child(
                col()
                    .flex_1()
                    .child(Textarea::new(&self.result).readonly(true).h(relative(1.))),
            );
        }
        col()
            .gap_4()
            .flex_1()
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .gap_4()
                    .child(input)
                    .child(output),
            )
            .child(
                row()
                    .child(label("本次窗口"))
                    .child(self.controls(&e.footer, cx)),
            )
    }
    #[cfg(feature = "perf")]
    fn measure_ready(&self) -> bool {
        self.desk.editor.is_some() || self.desk.rows.len() == 120
    }
    #[cfg(feature = "perf")]
    fn measure_event(&mut self, index: usize, w: &mut Window, cx: &mut Ctx) {
        let cmd = if self.desk.editor.is_some() {
            format!("select-{}", (index + 1) % 2)
        } else {
            "refresh-folder".into()
        };
        self.trigger(dj_surface::btn(cmd, ""), w, cx)
    }
}
impl Render for Desktop {
    fn render(&mut self, _window: &mut Window, cx: &mut Ctx) -> impl IntoElement {
        #[cfg(feature = "perf")]
        self.measure(_window, cx);
        let mut top = row()
            .justify_between()
            .flex_none()
            .child(heading(self.desk.heading.clone()));
        if self.running {
            top = top.child(
                row()
                    .id("cancel")
                    .cursor_pointer()
                    .rounded_md()
                    .px_3()
                    .py_2()
                    .text_color(gpui::rgb(0xffffff))
                    .bg(tone(GREEN))
                    .child("取消运行")
                    .on_click(cx.listener(|s, _, _, _| {
                        let _ = s.tx.send(Action {
                            seq: s.seq,
                            id: "$cancel".into(),
                            ..Default::default()
                        });
                    })),
            );
        } else {
            top = top.child(self.controls(&self.desk.toolbar, cx))
        }
        let mut content = col()
            .flex_1()
            .gap_3()
            .p_5()
            .child(top)
            .child(label(self.desk.subtitle.clone()).line_clamp(2));
        for (field, buttons) in &self.desk.filters {
            content = content.child(
                row()
                    .child(
                        div()
                            .flex_1()
                            .child(Input::new(&self.fields[&field.id]).cleanable(true)),
                    )
                    .child(self.controls(buttons, cx)),
            );
        }
        if !self.desk.menu.is_empty() {
            content = content.child(self.controls(&self.desk.menu, cx));
        }
        if let Some(e) = &self.desk.editor {
            content = content.child(self.editor(e, cx));
        } else {
            content = content.child(self.list(cx))
        }
        let msg = if self.busy {
            "正在处理…"
        } else if !self.error.is_empty() {
            &self.error
        } else if !self.desk.notice.is_empty() {
            &self.desk.notice
        } else {
            &self.desk.note
        };
        let bottom = row()
            .flex_none()
            .border_t_1()
            .border_color(tone(LINE))
            .py_2()
            .px_5()
            .child(
                label(msg.to_string())
                    .text_color(tone(if self.desk.warning || !self.error.is_empty() {
                        0xb6402a
                    } else {
                        MUTED
                    }))
                    .line_clamp(2),
            );
        div()
            .flex()
            .size_full()
            .bg(tone(0xffffff))
            .text_color(tone(INK))
            .text_size(px(15.))
            .font_family("Microsoft YaHei UI")
            .on_key_down(cx.listener(|s, e: &KeyDownEvent, w, cx| {
                if dock::shortcut(w, e) {
                    w.prevent_default();
                    return;
                }
                if e.keystroke.modifiers.control && e.keystroke.key == "enter" {
                    if let Some(ed) = &s.desk.editor {
                        s.fire(ed.run.clone(), None, cx)
                    }
                }
            }))
            .child(self.rail(cx))
            .child(col().h_full().flex_1().child(content).child(bottom))
    }
}
// Rich plugins own a signed view module. The same renderer process and GPUI
// image serve both the surface protocol and native modules, one UI per process.
fn native_view() -> Result<(), String> {
    use std::{env, os::windows::ffi::OsStrExt, path::PathBuf};
    use windows_sys::Win32::System::LibraryLoader::*;
    let dir = PathBuf::from(env::var_os("DOUJIAO_VIEW_DIR").ok_or("缺少插件目录")?);
    let id = env::var("DOUJIAO_ID").map_err(|_| "缺少插件 ID")?;
    let runner = env::current_exe().map_err(|e| e.to_string())?;
    let check = std::time::Instant::now();
    let (path, _pin) = dj_native::lock_view(&dir, &id, runner.parent().ok_or("运行时目录错误")?)
        .map_err(|e| format!("{e:#}"))?;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: signed view.dll, pinned through load, fixed C entry without values
    // crossing the boundary. Keep the module loaded until this process exits.
    unsafe {
        let module = LoadLibraryExW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_APPLICATION_DIR,
        );
        if module.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        dj_native::timing::current("view_check_load", check);
        let entry =
            GetProcAddress(module, c"dj_open_view_v1".as_ptr().cast()).ok_or("缺少界面入口")?;
        let open: unsafe extern "C" fn() = std::mem::transmute(entry);
        open();
    }
    Ok(())
}
fn main() {
    if std::env::args().nth(1).as_deref() == Some("--native-view-v1") {
        if let Err(error) = native_view() {
            eprintln!("{error}");
            std::process::exit(4)
        }
        return;
    }
    if std::env::args().nth(1).as_deref() != Some("--surface-v1") {
        std::process::exit(2)
    }
    let probe = std::env::var("DOUJIAO_WINDOW_PROBE").as_deref() == Ok("1");
    let mut src = std::io::stdin();
    let Ok(Message::View {
        api: API,
        screen,
        seq,
    }) = dj_surface::read::<Message>(&mut src)
    else {
        std::process::exit(3)
    };
    let (tx, events) = mpsc::channel::<Action>();
    std::thread::spawn(move || {
        let mut out = std::io::stdout().lock();
        for event in events {
            if dj_surface::write(&mut out, &event).is_err() {
                break;
            }
        }
    });
    let (inbox, rx) = async_channel::bounded(6);
    std::thread::spawn(move || {
        let mut src = src.lock();
        while let Ok(m) = dj_surface::read::<Message>(&mut src) {
            if !m.supported() || inbox.send_blocking(m).is_err() {
                break;
            }
        }
    });
    let began = std::time::Instant::now();
    gpui_kit::application()
        .with_assets(gpui_kit::assets::Assets)
        .run(move |cx| {
            let options = dock::options(cx, probe);
            dj_native::timing::current("gpui_init", began);
            let task = gpui_kit::open_window(options, cx, move |w, cx| {
                cx.new(move |cx| {
                    let s = Desktop::new(w, cx, screen, seq, tx, rx);
                    dj_native::timing::current("gpui_view", began);
                    dock::register(w);
                    if probe {
                        let ack = s.tx.clone();
                        cx.spawn(async move |_, cx| {
                            cx.background_executor()
                                .timer(std::time::Duration::from_millis(180))
                                .await;
                            let _ = ack.send(Action {
                                seq,
                                id: "$ready".into(),
                                ..Default::default()
                            });
                        })
                        .detach()
                    }
                    s
                })
            });
            cx.spawn(async move |cx| {
                if task.await.is_err() {
                    cx.update(|cx| cx.quit());
                }
            })
            .detach();
        })
}

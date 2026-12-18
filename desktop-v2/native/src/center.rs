//! Native launchpad. Keep message dispatch reentrant while a plugin closes or
//! the system file picker runs. Mutations execute only in the outer loop.
use super::*;
use std::{
    ffi::OsString,
    mem::size_of,
    os::windows::ffi::OsStringExt,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Graphics::Gdi::*,
    System::LibraryLoader::GetModuleHandleW,
    UI::{Controls::Dialogs::*, HiDpi::*, Shell::*},
};
const TRAY: u32 = WM_APP + 1;
const SHOW: u32 = WM_APP + 2;
const ACT: u32 = WM_APP + 3;
const LIST: i32 = 100;
const OPEN: usize = 1;
const ADD: usize = 2;
const STATE: usize = 3;
const BACK: usize = 4;
const REMOVE: usize = 5;
const LOCAL: usize = 6;
const REFRESH: usize = 7;
const QUIT: usize = 8;
const INIT: usize = 10;
const HOME: usize = 11;
const POP: usize = 12;
const RETURN: usize = 13;
const CLOSE: usize = 14;
const PREVIOUS: usize = 15;
const NEXT: usize = 16;
const LASTPAGE: usize = 17;
const NEXTPAGE: usize = 18;

const TAB: usize = 300;
const ROW: usize = 1000;
const LAYOUT: u32 = WM_APP + 4;
const FLOAT_CLOSE: u32 = WM_APP + 5;
const FLOAT_DOCK: u32 = WM_APP + 6;

const REGISTER: u32 = WM_APP + 81;
const KEYEND: u32 = WM_APP + 96;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use windows_sys::Win32::UI::{
    Controls::{DRAWITEMSTRUCT, MEASUREITEMSTRUCT, ODS_FOCUS, ODS_SELECTED},
    Input::KeyboardAndMouse::{GetFocus, SetFocus},
};
#[path = "paint.rs"]
mod paint;
#[path = "panes.rs"]
mod panes;
use panes::{Pane, Workspace};
pub(super) fn activate_controller(window: HWND, expected: &std::ffi::OsStr) -> bool {
    panes::activate_controller(window, Path::new(expected))
}
pub fn alert(s: &str) {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(s).as_ptr(),
            wide("豆角 2.0").as_ptr(),
            MB_ICONWARNING | MB_OK,
        );
    }
}
fn ask(w: HWND, s: &str) -> bool {
    unsafe {
        MessageBoxW(
            w,
            wide(s).as_ptr(),
            wide("豆角 2.0 · 插件管理").as_ptr(),
            MB_ICONQUESTION | MB_YESNO | MB_DEFBUTTON2,
        ) == IDYES
    }
}
fn choose(w: HWND) -> Option<PathBuf> {
    unsafe {
        let mut file = vec![0u16; 32768];
        let ext = wide("豆角原生插件 (*.djn)\0*.djn\0");
        let title = wide("选择安装或升级包");
        let mut d = OPENFILENAMEW {
            lStructSize: size_of::<OPENFILENAMEW>() as u32,
            hwndOwner: w,
            lpstrTitle: title.as_ptr(),
            lpstrFilter: ext.as_ptr(),
            lpstrFile: file.as_mut_ptr(),
            nMaxFile: file.len() as u32,
            Flags: OFN_NOCHANGEDIR | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_DONTADDTORECENT,
            ..Default::default()
        };
        if GetOpenFileNameW(&mut d) == 0 {
            return None;
        }
        let n = file.iter().position(|x| *x == 0)?;
        Some(OsString::from_wide(&file[..n]).into())
    }
}
unsafe fn tray(w: HWND, op: u32) {
    let mut data = NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: w,
        uID: 1,
        uFlags: NIF_ICON | NIF_MESSAGE | NIF_TIP,
        uCallbackMessage: TRAY,
        hIcon: LoadIconW(GetModuleHandleW(null()), std::ptr::without_provenance(1)),
        ..Default::default()
    };
    let s = wide("豆角 2.0  ·  打开主窗口");
    data.szTip[..s.len()].copy_from_slice(&s);
    Shell_NotifyIconW(op, &data);
}
#[derive(Clone)]
struct Row {
    app: App,
    available: Option<(App, PathBuf)>,
    installed: bool,
    enabled: bool,
    previous: Option<String>,
}

static RESTORE: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
const ACTIVATED: u32 = WM_APP + 8;

const READY: u32 = WM_APP + 10;
// OS dialogs, window dragging and cross-thread focus changes can all pump
// nested message loops. Retain user commands until the outer loop can safely
// update the workspace. Only the wake-up notice is expendable (timer fallback).
use std::collections::VecDeque;
thread_local! {
    static PENDING: std::cell::RefCell<VecDeque<(u32,usize,isize)>> = const { std::cell::RefCell::new(VecDeque::new()) };
}
unsafe fn enqueue(main: HWND, msg: u32, p: usize, l: isize) {
    PENDING.with(|q| q.borrow_mut().push_back((msg, p, l)));
    PostMessageW(main, READY, 0, 0);
}
unsafe extern "system" fn wnd(w: HWND, msg: u32, p: WPARAM, l: LPARAM) -> LRESULT {
    if msg == WM_NCCREATE {
        let ptr = (*(l as *const CREATESTRUCTW)).lpCreateParams;
        SetWindowLongPtrW(w, GWLP_USERDATA, ptr as isize);
    }
    let owner = GetWindowLongPtrW(w, GWLP_USERDATA) as HWND;
    let floating = !owner.is_null();
    let main = if floating { owner } else { w };
    match msg {
        WM_GETMINMAXINFO => {
            let mm = &mut *(l as *mut MINMAXINFO);
            mm.ptMinTrackSize.x =
                paint::px(w, if floating { 830 } else { 960 }).min(GetSystemMetrics(SM_CXSCREEN));
            mm.ptMinTrackSize.y = paint::px(w, 540).min(GetSystemMetrics(SM_CYSCREEN) - 32);
        }
        WM_DPICHANGED => {
            let r = &*(l as *const RECT);
            SetWindowPos(
                w,
                null_mut(),
                r.left,
                r.top,
                r.right - r.left,
                r.bottom - r.top,
                SWP_NOACTIVATE | SWP_NOZORDER,
            );
            PostMessageW(main, LAYOUT, 0, w as isize);
        }
        WM_COMMAND => {
            let id = p & 65535;
            let tag = p >> 16;
            if floating {
                if id == RETURN {
                    enqueue(main, FLOAT_DOCK, 0, w as isize);
                }
            } else if id == LIST as usize {
                if tag == LBN_SELCHANGE as usize || tag == LBN_DBLCLK as usize {
                    let i = SendDlgItemMessageW(w, LIST, LB_GETCURSEL, 0, 0);
                    if i >= 0 {
                        enqueue(w, ACT, ROW + i as usize * 10 + OPEN, 0);
                    }
                }
            } else if tag == BN_CLICKED as usize {
                enqueue(w, ACT, id, 0);
            }
        }
        WM_MEASUREITEM => {
            (*(l as *mut MEASUREITEMSTRUCT)).itemHeight = paint::px(w, 47) as u32;
            return 1;
        }
        WM_DRAWITEM => {
            paint::draw(w, &*(l as *const DRAWITEMSTRUCT));
            return 1;
        }
        WM_CTLCOLORLISTBOX => {
            static BG: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
            return *BG.get_or_init(|| CreateSolidBrush(0x00f5f7f3) as usize) as isize;
        }
        WM_PAINT => paint::paint(w, floating),
        WM_ERASEBKGND => return 1,
        WM_SIZE if p != SIZE_MINIMIZED as usize => {
            PostMessageW(main, LAYOUT, 0, w as isize);
        }
        WM_ACTIVATE => {
            PostMessageW(main, ACTIVATED, p, w as isize);
        }
        WM_CLOSE if floating => {
            enqueue(main, FLOAT_CLOSE, 0, w as isize);
        }
        WM_CLOSE => {
            ShowWindow(w, SW_HIDE);
        }
        WM_DESTROY if !floating => {
            tray(w, NIM_DELETE);
            PostQuitMessage(0);
        }
        TRAY if !floating && l as u32 == WM_RBUTTONUP => {
            let menu = CreatePopupMenu();
            AppendMenuW(menu, MF_STRING, REFRESH, wide("打开主窗口").as_ptr());
            AppendMenuW(menu, MF_STRING, HOME, wide("插件中心").as_ptr());
            AppendMenuW(menu, MF_STRING, QUIT, wide("退出豆角及插件").as_ptr());
            let mut pt = POINT::default();
            GetCursorPos(&mut pt);
            SetForegroundWindow(w);
            let op = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                pt.x,
                pt.y,
                0,
                w,
                null(),
            );
            DestroyMenu(menu);
            if op == QUIT as i32 {
                enqueue(w, ACT, QUIT, 0);
            } else if op != 0 {
                PostMessageW(w, SHOW, (op == HOME as i32) as usize, 0);
            }
        }
        SHOW | TRAY if !floating && (msg == SHOW || l as u32 == WM_LBUTTONUP) => {
            panes::reveal(w);
            enqueue(
                w,
                ACT,
                if msg == SHOW && p != 0 { HOME } else { REFRESH },
                0,
            );
        }
        REGISTER..=KEYEND | ACT | FLOAT_CLOSE | FLOAT_DOCK if !floating => {
            enqueue(main, msg, p, l);
        }
        WM_EXITSIZEMOVE => {
            PostMessageW(main, LAYOUT, 0, w as isize);
        }
        _ if !floating && Some(&msg) == RESTORE.get() => tray(w, NIM_ADD),
        _ => return DefWindowProcW(w, msg, p, l),
    }
    0
}
unsafe fn new_frame(class: &str, title: &str, owner: HWND) -> Result<HWND> {
    let h = GetModuleHandleW(null());
    let name = wide(class);
    let wc = WNDCLASSW {
        lpfnWndProc: Some(wnd),
        hInstance: h,
        lpszClassName: name.as_ptr(),
        hCursor: LoadCursorW(null_mut(), IDC_ARROW),
        hIcon: LoadIconW(h, std::ptr::without_provenance(1)),
        ..Default::default()
    };
    ensure!(
        RegisterClassW(&wc) != 0 || GetLastError() == ERROR_CLASS_ALREADY_EXISTS,
        "无法注册窗口"
    );
    let mut area = RECT::default();
    SystemParametersInfoW(SPI_GETWORKAREA, 0, (&mut area as *mut RECT).cast(), 0);
    let scale = GetDpiForSystem() as i32;
    let dx = area.right - area.left;
    let dy = area.bottom - area.top;
    let width = (if owner.is_null() { 1420 } else { 1200 } * scale / 96).min(dx);
    let height = (870 * scale / 96).min(dy);
    let window = CreateWindowExW(
        WS_EX_APPWINDOW,
        name.as_ptr(),
        wide(title).as_ptr(),
        WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
        area.left + (dx - width) / 2,
        area.top + (dy - height) / 2,
        width,
        height,
        null_mut(),
        null_mut(),
        h,
        owner.cast(),
    );
    ensure!(!window.is_null(), "无法创建主窗口");
    Ok(window)
}
struct Opening {
    id: String,
    since: Instant,
    deferred: bool,
}
struct Manager {
    w: HWND,
    host: Arc<Host>,
    rows: Vec<Row>,
    space: Workspace,
    controls: Vec<usize>,
    page: usize,
    note: String,
    launches: Vec<(Option<String>, std::thread::JoinHandle<Result<()>>)>,
    opening: Vec<Opening>,
    selected: Option<String>,
    job: Option<mpsc::Receiver<Result<bool>>>,
    changed: Option<std::time::SystemTime>,
}
impl Manager {
    fn title(&self, id: &str) -> String {
        self.rows
            .iter()
            .find(|r| r.app.id == id)
            .map(|r| r.app.title.clone())
            .unwrap_or_else(|| id.into())
    }
    fn stamp(&self) -> Option<std::time::SystemTime> {
        std::fs::metadata(
            profile_dir(&self.host.profile)
                .ok()?
                .join("native-v1/apps.json"),
        )
        .ok()?
        .modified()
        .ok()
    }
    fn layout(&mut self, focus: bool) {
        let text = self
            .space
            .active
            .as_deref()
            .map(|id| self.title(id))
            .unwrap_or("插件中心".into());
        unsafe {
            paint::layout(self, focus);
            SetWindowTextW(
                self.w,
                wide(&format!("豆角 2.0   /   {text}   ·   Preview 9")).as_ptr(),
            );
        }
    }
    fn refresh(&mut self) -> Result<()> {
        self.changed = self.stamp();
        let mut rows = std::collections::BTreeMap::new();
        for (id, s) in self.host.store.list()? {
            rows.insert(
                id,
                Row {
                    app: s.current,
                    installed: true,
                    enabled: s.enabled,
                    previous: s.previous.map(|p| p.version),
                    available: None,
                },
            );
        }
        for (a, p) in self.host.store.available(&self.host.catalog())? {
            let r = rows.entry(a.id.clone()).or_insert_with(|| Row {
                app: a.clone(),
                installed: false,
                enabled: false,
                previous: None,
                available: None,
            });
            if !r.installed
                || semver::Version::parse(&r.app.version)? < semver::Version::parse(&a.version)?
            {
                r.available = Some((a, p));
            }
        }
        self.rows = rows.into_values().collect();
        self.rows.sort_by_key(|r| r.app.order);
        unsafe {
            SendDlgItemMessageW(self.w, LIST, LB_RESETCONTENT, 0, 0);
            for row in &self.rows {
                let text = wide(&row.app.title);
                SendDlgItemMessageW(self.w, LIST, LB_ADDSTRING, 0, text.as_ptr() as isize);
            }
        }
        self.layout(false);
        Ok(())
    }

    fn select(&mut self, i: usize) {
        let Some(p) = self.space.panes.get(i) else {
            return;
        };
        if !p.alive() {
            return;
        }
        self.selected = None;
        if p.floating() {
            panes::reveal(p.frame);
            unsafe {
                paint::floating(p, true);
            }
        } else if self.space.active.as_ref() == Some(&p.id)
            && unsafe { IsWindowVisible(p.view) != 0 }
        {
            panes::reveal(self.w);
            unsafe {
                if GetFocus() != p.view {
                    SetFocus(p.view);
                }
            }
        } else {
            self.space.active = Some(p.id.clone());
            panes::reveal(self.w);
            self.layout(true);
        }
    }
    fn start_services(&mut self, request: Option<(String, Vec<String>)>) {
        let host = self.host.clone();
        self.launches.push((
            None,
            std::thread::spawn(move || {
                let t = Instant::now();
                let requested = request
                    .map(|(id, args)| host.launch(&id, &args))
                    .transpose();
                let background = host.start_background();
                dj_native::timing::record(&host.profile, "background_dispatch", t);
                requested?;
                background
            }),
        ));
    }
    fn launch_tab(&mut self, id: String) {
        let host = self.host.clone();
        self.launches.push((
            Some(id.clone()),
            std::thread::spawn(move || host.launch(&id, &[])),
        ));
    }
    fn open(&mut self, index: usize) -> Result<()> {
        let Some(row) = self.rows.get(index) else {
            return Ok(());
        };
        if !row.enabled {
            self.note = format!("请先安装或启用「{}」。", row.app.title);
            self.page = 0;
            self.home();
            return Ok(());
        }
        let id = row.app.id.clone();
        // A close followed by an immediate click can beat the cleanup timer.
        // Never activate a destroyed view or forward the click to its exiting process.
        self.space.prune();
        if let Some(i) = self.space.find(&id) {
            self.select(i);
            return Ok(());
        }
        ensure!(self.job.is_none(), "插件管理操作结束后可打开新标签");
        self.selected = Some(id.clone());
        if !self.opening.iter().any(|a| a.id == id) {
            let deferred = !row.app.background && !self.host.handle(&id).is_null();
            if !deferred {
                self.launch_tab(id.clone());
            }
            self.opening.push(Opening {
                id: id.clone(),
                since: Instant::now(),
                deferred,
            });
        }
        self.note = format!("正在打开{}…", self.title(&id));
        self.layout(false);
        Ok(())
    }
    fn home(&mut self) {
        self.selected = None;
        self.space.active = None;
        self.layout(false);
    }
    fn toggle(&mut self, i: usize) -> Result<()> {
        let Some(p) = self.space.panes.get(i) else {
            return Ok(());
        };
        let title = self.title(&p.id);
        if p.floating() {
            self.space.panes[i].reparent(self.w, self.w)?;
            self.select(i);
        } else {
            let frame = unsafe {
                new_frame(
                    &format!("Doujiao2.Floating.{}", self.host.profile),
                    &format!("{title}    /    豆角 2.0"),
                    self.w,
                )?
            };
            if let Err(err) = self.space.panes[i].reparent(frame, self.w) {
                unsafe {
                    DestroyWindow(frame);
                }
                return Err(err);
            }
            self.space.fallback(i);
            self.layout(false);
            panes::reveal(frame);
            unsafe {
                paint::floating(&self.space.panes[i], true);
            }
        }
        Ok(())
    }
    fn cycle(&mut self, prev: bool) {
        if let Some(i) = self.space.cycle(prev) {
            self.select(i)
        }
    }
    fn registered(&mut self, msg: u32, view: HWND, controller: HWND) -> Result<()> {
        if view.is_null() || controller.is_null() || unsafe { IsWindow(view) } == 0 {
            return Ok(());
        }
        if let Some(i) = self
            .space
            .panes
            .iter()
            .position(|p| p.view == view && p.controller == controller && p.alive())
        {
            match msg - REGISTER {
                0 | 1 => self.select(i),
                2 => self.space.panes[i].close(),
                3 | 4 => {
                    if !self.space.panes[i].floating() {
                        self.cycle(msg - REGISTER == 3)
                    }
                }
                5 => self.toggle(i)?,
                6 => self.perform(HOME)?,
                7..=15 => self.perform(TAB + 2 * (msg - REGISTER - 7) as usize)?,
                _ => {}
            }
            return Ok(());
        }
        if msg != REGISTER {
            return Ok(());
        }
        self.space.prune();
        if self.changed != self.stamp() {
            self.refresh()?;
        }
        let Some(row) = self
            .rows
            .iter()
            .find(|row| row.enabled && self.host.handle(&row.app.id) == controller)
        else {
            return Ok(());
        };
        let id = row.app.id.clone();
        ensure!(self.space.find(&id).is_none(), "插件已有窗口");
        let started = Instant::now();
        let view = Pane::attach(&self.host, self.w, &row.app, view, controller)?;
        dj_native::timing::record(&self.host.profile, "window_attach", started);
        let i = self.space.panes.len();
        self.space.panes.push(view);
        let pending = self.opening.iter().any(|a| a.id == id);
        self.opening.retain(|a| a.id != id);
        if self.opening.is_empty() {
            self.note = tip().into();
        }
        if !pending || self.selected.as_ref() == Some(&id) {
            self.select(i)
        } else {
            self.layout(false)
        }
        Ok(())
    }
    fn job(&mut self, f: impl FnOnce(&Host) -> Result<bool> + Send + 'static) -> Result<()> {
        ensure!(self.job.is_none(), "有插件正在更新，请稍后再试");
        let (tx, rx) = mpsc::channel();
        let host = self.host.clone();
        let launches = std::mem::take(&mut self.launches);
        self.job = Some(rx);
        self.note = "正在处理，请稍候…".into();
        self.layout(false);
        std::thread::spawn(move || {
            // Management and exit must not race pending process creation.
            for (_, launch) in launches {
                let _ = launch.join();
            }
            let _ = tx.send(f(&host));
        });
        Ok(())
    }
    fn check(&mut self) -> Result<()> {
        let mut rebuild = self.space.prune();
        for pane in &self.space.panes {
            pane.release_if_idle();
        }
        while let Some(i) = self
            .launches
            .iter()
            .position(|(_, task)| task.is_finished())
        {
            let (id, task) = self.launches.swap_remove(i);
            if let Err(err) = task
                .join()
                .unwrap_or_else(|_| Err(anyhow::anyhow!("启动任务中断")))
            {
                if let Some(id) = id {
                    self.opening.retain(|pending| pending.id != id);
                    if self.selected.as_ref() == Some(&id) {
                        self.selected = None;
                    }
                }
                return Err(err);
            }
        }
        if let Some(rx) = &self.job {
            let answer = match rx.try_recv() {
                Ok(v) => Some(v),
                Err(mpsc::TryRecvError::Empty) => None,
                Err(_) => Some(Err(anyhow::anyhow!("插件管理任务已中断"))),
            };
            if let Some(answer) = answer {
                self.job = None;
                if answer? {
                    unsafe {
                        DestroyWindow(self.w);
                    }
                    return Ok(());
                }
                self.note = "操作完成，其他插件保持运行。".into();
                self.refresh()?;
                self.start_services(None);
                return Ok(());
            }
        }
        // When a foreground-only controller is finishing, allow its mutex and
        // hidden window to disappear before launching the new view. A controller
        // still alive after the grace period receives normal activation.
        if self.job.is_none() {
            if let Some(i) = self.opening.iter().position(|a| {
                a.deferred
                    && (self.host.handle(&a.id).is_null()
                        || a.since.elapsed() >= Duration::from_millis(750))
            }) {
                let pending = &mut self.opening[i];
                pending.deferred = false;
                let id = pending.id.clone();
                self.launch_tab(id);
            }
        }
        if let Some(i) = self
            .opening
            .iter()
            .position(|a| a.since.elapsed() > Duration::from_secs(35))
        {
            let name = self.opening.remove(i).id;
            self.note = format!("{} 启动超时，请检查插件或重新打开。", self.title(&name));
            rebuild = true;
        }
        if self.changed != self.stamp() {
            self.refresh()?;
        } else if rebuild {
            self.layout(true);
        }
        Ok(())
    }
    fn perform(&mut self, cmd: usize) -> Result<()> {
        match cmd {
            INIT => self.refresh()?,
            QUIT => self.job(|host| {
                for id in host.store.list()?.keys() {
                    host.stop(id)?;
                }
                Ok(true)
            })?,
            REFRESH => self.refresh()?,
            HOME => {
                self.home();
                self.refresh()?;
            }
            POP => {
                if let Some(i) = self.space.current() {
                    self.toggle(i)?;
                }
            }
            CLOSE => {
                if let Some(i) = self.space.current() {
                    self.space.panes[i].close();
                }
            }
            PREVIOUS | NEXT => self.cycle(cmd == PREVIOUS),
            LASTPAGE | NEXTPAGE => {
                self.page = if cmd == NEXTPAGE {
                    self.page + 1
                } else {
                    self.page.saturating_sub(1)
                };
                self.layout(false);
            }
            LOCAL => {
                let Some(path) = choose(self.w) else {
                    return Ok(());
                };
                let app = self.host.store.inspect(&path)?;
                if ask(self.w,&format!("安装或升级 {} {}？\n\n{}\n\n原生插件以当前用户权限运行。更新会关闭目标插件，请先保存其内容。",app.title,app.version,app.summary)){
                    self.job(move|h|h.install(&path,Some(&app)).map(|_|false))?;
                }
            }
            TAB..=999 => {
                if let Some(&i) = self.space.visible().get((cmd - TAB) / 2) {
                    self.select(i);
                    if cmd % 2 == 1 {
                        self.space.panes[i].close();
                    }
                }
            }
            ROW.. => {
                let i = (cmd - ROW) / 10;
                if cmd % 10 == OPEN {
                    return self.open(i);
                }
                let Some(row) = self.rows.get(i).cloned() else {
                    return Ok(());
                };
                let id = row.app.id.clone();
                let title = row.app.title.clone();
                let op = match cmd % 10 {
                    ADD => {
                        let (a, path) = row.available.context("没有可用版本")?;
                        if ask(
                            self.w,
                            &format!(
                                "安装 {title} {}？\n\n原生程序将以当前用户权限运行。",
                                a.version
                            ),
                        ) {
                            self.job(move |h| h.install(&path, Some(&a)).map(|_| false))?;
                        }
                        return Ok(());
                    }
                    BACK => {
                        let v = row.previous.context("没有上一版本")?;
                        if !ask(
                            self.w,
                            &format!("关闭{title}并回滚到 {v}？\n此操作仅恢复插件程序。"),
                        ) {
                            return Ok(());
                        }
                        Action::Rollback
                    }
                    REMOVE => {
                        if !ask(
                            self.w,
                            &format!("关闭并卸载{title}？已保存的数据和设置会保留。"),
                        ) {
                            return Ok(());
                        }
                        Action::Remove
                    }
                    STATE if row.enabled => Action::Disable,
                    STATE => Action::Enable,
                    _ => return Ok(()),
                };
                self.job(move |h| h.change(&id, op).map(|_| false))?;
            }
            _ => {}
        }
        Ok(())
    }
    fn dispatch(&mut self, msg: &MSG) -> Result<bool> {
        let from = msg.lParam as HWND;
        match msg.message {
            ACT => self.perform(msg.wParam)?,
            READY | WM_TIMER => {
                while let Some((what, p, l)) = PENDING.with(|q| q.borrow_mut().pop_front()) {
                    if (REGISTER..=KEYEND).contains(&what) {
                        self.registered(what, p as HWND, l as HWND)?;
                    } else {
                        debug_assert!(matches!(what, ACT | FLOAT_DOCK | FLOAT_CLOSE));
                        self.dispatch(&MSG {
                            hwnd: self.w,
                            message: what,
                            wParam: p,
                            lParam: l,
                            ..MSG::default()
                        })?;
                    }
                }
                if msg.message == WM_TIMER {
                    self.check()?;
                }
            }
            LAYOUT if from == self.w => self.layout(false),
            LAYOUT | FLOAT_DOCK | FLOAT_CLOSE if !from.is_null() => {
                if let Some(i) = self.space.panes.iter().position(|p| p.frame == from) {
                    match msg.message {
                        FLOAT_DOCK => self.toggle(i)?,
                        FLOAT_CLOSE => self.space.panes[i].close(),
                        _ => unsafe {
                            paint::floating(&self.space.panes[i], false);
                        },
                    }
                }
            }
            ACTIVATED => {
                let target = if from == self.w {
                    self.space.current()
                } else {
                    self.space
                        .panes
                        .iter()
                        .position(|p| p.floating() && p.frame == from)
                };
                if let Some(i) = target {
                    let p = &self.space.panes[i];
                    if p.alive() {
                        unsafe {
                            PostMessageW(p.view, WM_ACTIVATE, msg.wParam, 0);
                            if msg.wParam & 0xffff != WA_INACTIVE as usize
                                && GetFocus() != p.view
                                && IsWindowVisible(p.view) != 0
                            {
                                SetFocus(p.view);
                            }
                        }
                    }
                }
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
}
fn tip() -> &'static str {
    "Ctrl + 1 至 9 选择标签    ·    Ctrl + Shift + P 插件中心    ·    Ctrl + Shift + Enter 弹出或收回"
}
pub fn run(
    host: Host,
    name: &str,
    hidden: bool,
    request: Option<(String, Vec<String>)>,
) -> Result<()> {
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = RESTORE.set(RegisterWindowMessageW(wide("TaskbarCreated").as_ptr()));
        let w = new_frame(name, "豆角 2.0", null_mut())?;
        paint::sidebar(w)?;
        tray(w, NIM_ADD);
        SetTimer(w, 11, 250, None);
        let mut ui = Manager {
            w,
            host: Arc::new(host),
            rows: vec![],
            space: Workspace::default(),
            page: 0,
            controls: vec![],
            note: tip().into(),
            launches: vec![],
            opening: vec![],
            selected: None,
            job: None,
            changed: None,
        };
        let begin = Instant::now();
        ui.perform(INIT)?;
        dj_native::timing::record(&ui.host.profile, "catalog", begin);
        if !hidden {
            panes::reveal(w);
            UpdateWindow(w);
        }
        dj_native::timing::record(&ui.host.profile, "shell_present", begin);
        ui.start_services(request);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, null_mut(), 0, 0) > 0 {
            if msg.hwnd == w {
                match ui.dispatch(&msg) {
                    Ok(true) => continue,
                    Err(e) => {
                        ui.note = format!("{e:#}");
                        alert(&ui.note);
                        let _ = ui.refresh();
                        continue;
                    }
                    _ => {}
                }
            }
            if msg.message == WM_KEYDOWN {
                use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
                    GetKeyState, VK_CONTROL, VK_SHIFT,
                };
                if GetKeyState(VK_CONTROL as i32) < 0 {
                    let shift = GetKeyState(VK_SHIFT as i32) < 0;
                    let id = match msg.wParam {
                        9 if shift => PREVIOUS,
                        9 => NEXT,
                        87 => CLOSE,
                        13 if shift => POP,
                        0x50 if shift => HOME,
                        0x31..=0x39 if !shift => TAB + 2 * (msg.wParam - 0x31),
                        _ => 0,
                    };
                    if id != 0 {
                        let root = GetAncestor(msg.hwnd, GA_ROOT);
                        if root != w && (id == POP || id == CLOSE) {
                            enqueue(
                                w,
                                if id == POP { FLOAT_DOCK } else { FLOAT_CLOSE },
                                0,
                                root as isize,
                            );
                        } else {
                            enqueue(w, ACT, id, 0);
                        }
                        continue;
                    }
                } else if msg.wParam == 13 && msg.hwnd == GetDlgItem(w, LIST) {
                    let i = SendDlgItemMessageW(w, LIST, LB_GETCURSEL, 0, 0);
                    if i >= 0 {
                        enqueue(w, ACT, ROW + i as usize * 10 + OPEN, 0);
                    }
                    continue;
                }
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        Ok(())
    }
}

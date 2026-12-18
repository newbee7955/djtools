//! Native workspace chrome. No dependency on the plugin renderer.
use super::*;
use std::cell::RefCell;
const INK: u32 = 0x192e2a;
const SOFT: u32 = 0x61736d;
const LINE: u32 = 0xdde6e2;
const PALE: u32 = 0xf3f7f5;
const GREEN: u32 = 0x147855;
const MINT: u32 = 0xdff2e8;
const WHITE: u32 = 0xffffff;
const RED: u32 = 0xac493b;
thread_local! {static SCENE:RefCell<Scene>=RefCell::new(Scene::default());}
#[derive(Clone, Default)]
struct Scene {
    rows: Vec<Row>,
    rail: i32,
    current: Option<String>,
    tabs: Vec<String>,
    popped: Vec<String>,
    cards: Vec<(usize, RECT)>,
    note: String,
    page: usize,
    pages: usize,
    profile: String,
    waiting: bool,
}
fn color(n: u32) -> u32 {
    (n & 0xff) << 16 | (n & 0xff00) | n >> 16
}
pub fn px(w: HWND, n: i32) -> i32 {
    (n * unsafe { GetDpiForWindow(w) } as i32 + 48) / 96
}
fn rect(x: i32, y: i32, width: i32, height: i32) -> RECT {
    RECT {
        left: x,
        top: y,
        right: x + width,
        bottom: y + height,
    }
}
pub fn client(w: HWND) -> RECT {
    let mut r = RECT::default();
    unsafe {
        GetClientRect(w, &mut r);
    }
    r
}
struct Ink {
    dc: HDC,
    w: HWND,
}
impl Ink {
    fn p(&self, n: i32) -> i32 {
        px(self.w, n)
    }
    fn fill(&self, r: RECT, n: u32) {
        unsafe {
            let b = CreateSolidBrush(color(n));
            FillRect(self.dc, &r, b);
            DeleteObject(b);
        }
    }
    fn pill(&self, r: RECT, n: u32, radius: i32) {
        unsafe {
            let b = CreateSolidBrush(color(n));
            let prior = SelectObject(self.dc, b);
            let line = SelectObject(self.dc, GetStockObject(NULL_PEN));
            RoundRect(
                self.dc,
                r.left,
                r.top,
                r.right + 1,
                r.bottom + 1,
                self.p(radius * 2),
                self.p(radius * 2),
            );
            SelectObject(self.dc, line);
            SelectObject(self.dc, prior);
            DeleteObject(b);
        }
    }
    fn text(&self, s: &str, mut r: RECT, n: u32, size: i32, bold: bool, center: bool) {
        if r.right <= r.left || s.is_empty() {
            return;
        }
        unsafe {
            let f = CreateFontW(
                -self.p(size),
                0,
                0,
                0,
                if bold { 630 } else { 400 },
                0,
                0,
                0,
                DEFAULT_CHARSET.into(),
                0,
                0,
                CLEARTYPE_QUALITY.into(),
                0,
                wide("Microsoft YaHei UI").as_ptr(),
            );
            let prev = SelectObject(self.dc, f);
            SetBkMode(self.dc, TRANSPARENT as i32);
            SetTextColor(self.dc, color(n));
            DrawTextW(
                self.dc,
                wide(s).as_ptr(),
                -1,
                &mut r,
                DT_SINGLELINE
                    | DT_VCENTER
                    | DT_NOPREFIX
                    | DT_END_ELLIPSIS
                    | if center { DT_CENTER } else { 0 },
            );
            SelectObject(self.dc, prev);
            DeleteObject(f);
        }
    }
    fn draw(&self, s: &Scene, r: RECT, floating: bool) {
        let p = |v| self.p(v);
        let width = r.right;
        self.fill(r, WHITE);
        if floating {
            self.fill(rect(0, 0, width, p(45)), PALE);
            self.text(
                "独立窗口",
                rect(p(18), 0, width - p(200), p(44)),
                SOFT,
                14,
                true,
                false,
            );
            self.fill(rect(0, p(44), width, 1), LINE);
            return;
        }
        let rail = s.rail;
        let top = p(52);
        self.fill(rect(0, 0, rail, r.bottom), PALE);
        self.fill(rect(rail - 1, 0, 1, r.bottom), LINE);
        self.fill(rect(rail, 0, width - rail, top), 0xf8faf9);
        self.fill(rect(rail, top - 1, width - rail, 1), LINE);
        let badge = rect(p(16), p(14), p(32), p(32));
        self.pill(badge, GREEN, 10);
        self.text("豆", badge, WHITE, 18, true, true);
        if rail >= p(114) {
            self.text(
                "豆角",
                rect(p(56), p(12), rail - p(56), p(36)),
                INK,
                20,
                true,
                false,
            );
        }
        self.text(
            "我的插件",
            rect(p(19), p(65), rail - p(23), p(25)),
            SOFT,
            12,
            false,
            false,
        );
        if s.tabs.is_empty() {
            self.text(
                "插件中心",
                rect(rail + p(24), 0, width - rail - p(240), top),
                INK,
                16,
                true,
                false,
            );
        }
        if s.current.is_some() {
            return;
        }
        let x = rail + p(32);
        let w = width - x - p(30);
        self.text(
            "插件管理",
            rect(x, top + p(14), w - p(236), p(35)),
            INK,
            23,
            true,
            false,
        );
        self.text(
            &format!("{} 个插件    /    配置  {}", s.rows.len(), s.profile),
            rect(x, top + p(50), w - p(20), p(23)),
            SOFT,
            13,
            false,
            false,
        );
        if s.cards.is_empty() {
            self.text(
                "从文件安装签名的 .djn 插件包",
                rect(x, top + p(93), w, p(90)),
                SOFT,
                16,
                false,
                true,
            )
        }
        for &(i, c) in &s.cards {
            let row = &s.rows[i];
            self.pill(c, LINE, 12);
            self.pill(
                rect(
                    c.left + 1,
                    c.top + 1,
                    c.right - c.left - 2,
                    c.bottom - c.top - 2,
                ),
                WHITE,
                11,
            );
            let y = (c.bottom + c.top) / 2;
            let mark = rect(c.left + p(15), y - p(20), p(40), p(40));
            self.pill(mark, if row.enabled { MINT } else { PALE }, 11);
            self.text(
                &row.app.title.chars().take(1).collect::<String>(),
                mark,
                if row.enabled { GREEN } else { SOFT },
                18,
                true,
                true,
            );
            let x = c.left + p(68);
            let w = c.right - x - p(308);
            let status = if !row.installed {
                "未安装"
            } else if !row.enabled {
                "已停用"
            } else if s.popped.contains(&row.app.id) {
                "独立窗口"
            } else if s.tabs.contains(&row.app.id) {
                "运行中"
            } else {
                "已启用"
            };
            self.text(
                &format!(
                    "{}     {}    ·    {}",
                    row.app.title, row.app.version, status
                ),
                rect(x, y - p(27), w, p(27)),
                INK,
                15,
                true,
                false,
            );
            self.text(
                &row.app.summary,
                rect(x, y + p(1), w, p(25)),
                SOFT,
                13,
                false,
                false,
            );
        }
        let mut note = s.note.clone();
        if s.pages > 1 {
            note = format!("{}/{}    {note}", s.page + 1, s.pages)
        }
        self.text(
            &note,
            rect(x, r.bottom - p(45), w - p(160), p(36)),
            if s.waiting { GREEN } else { SOFT },
            13,
            false,
            false,
        );
    }
}
pub unsafe fn paint(w: HWND, floating: bool) {
    let mut paint = PAINTSTRUCT::default();
    let dc = BeginPaint(w, &mut paint);
    let r = client(w);
    if r.right > 0 && r.bottom > 0 {
        let mem = CreateCompatibleDC(dc);
        let buffer = CreateCompatibleBitmap(dc, r.right, r.bottom);
        let old = SelectObject(mem, buffer);
        SCENE.with(|s| Ink { dc: mem, w }.draw(&s.borrow(), r, floating));
        BitBlt(dc, 0, 0, r.right, r.bottom, mem, 0, 0, SRCCOPY);
        SelectObject(mem, old);
        DeleteObject(buffer);
        DeleteDC(mem);
    }
    EndPaint(w, &paint);
}
pub unsafe fn draw(w: HWND, item: &DRAWITEMSTRUCT) {
    let pen = Ink { dc: item.hDC, w };
    let r = item.rcItem;
    let p = |n| pen.p(n);
    let id = item.CtlID as usize;
    SCENE.with(|state| {
        let scene = state.borrow();
        if id == LIST as usize {
            pen.fill(r, PALE);
            let Some(row) = scene.rows.get(item.itemID as usize) else {
                return;
            };
            let selected = scene.current.as_ref() == Some(&row.app.id);
            let bg = if selected { MINT } else { PALE };
            let fg = if !row.enabled {
                SOFT
            } else if selected {
                GREEN
            } else {
                INK
            };
            let y = r.top + p(3);
            let h = r.bottom - r.top - p(6);
            pen.pill(rect(r.left, y, r.right - r.left, h), bg, 9);
            if selected {
                pen.pill(rect(r.left + p(2), y + h / 4, p(3), h / 2), GREEN, 2);
            }
            let icon = if scene.popped.contains(&row.app.id) {
                "↗"
            } else if scene.tabs.contains(&row.app.id) {
                "●"
            } else if row.enabled {
                "○"
            } else {
                "–"
            };
            if r.right - r.left >= p(144) {
                pen.text(
                    icon,
                    rect(p(8), y, p(25), h),
                    if row.enabled { GREEN } else { SOFT },
                    13,
                    false,
                    true,
                );
                pen.text(
                    &row.app.title,
                    rect(p(36), y, r.right - p(38), h),
                    fg,
                    if row.app.title.chars().count() > 9 {
                        14
                    } else {
                        15
                    },
                    selected,
                    false,
                );
            } else {
                pen.text(&row.app.title, r, fg, 13, selected, true)
            }
        } else {
            let mut text = [0u16; 160];
            let n = GetWindowTextW(item.hwndItem, text.as_mut_ptr(), 160);
            let label = String::from_utf16_lossy(&text[..n as usize]);
            let pressed = item.itemState & ODS_SELECTED != 0;
            let tab = (TAB..ROW).contains(&id);
            let (mut bg, mut fg, mut bold) = (PALE, INK, false);
            let canvas = if id == HOME {
                PALE
            } else if tab || id == POP {
                0xf8faf9
            } else if id == RETURN {
                PALE
            } else {
                WHITE
            };
            if id == LOCAL || id >= ROW && id % 10 == OPEN {
                bg = GREEN;
                fg = WHITE;
                bold = true
            } else if id == RETURN || id == POP || id == HOME && scene.current.is_none() {
                bg = MINT;
                fg = GREEN;
                bold = true
            } else if id >= ROW && id % 10 == REMOVE {
                bg = 0xfff4f1;
                fg = RED
            } else if tab {
                let i = (id - TAB) / 2;
                let active = scene.current.is_some() && scene.tabs.get(i) == scene.current.as_ref();
                bg = if active { MINT } else { 0xeff3f1 };
                fg = if active { GREEN } else { SOFT };
                bold = active
            }
            if pressed {
                bg = 0xc9e6d7;
                fg = GREEN
            }
            pen.fill(r, canvas);
            if tab {
                let offset = if id % 2 == 0 { 0 } else { -p(10) };
                let extra = if id % 2 == 0 { p(10) } else { 0 };
                pen.pill(
                    rect(
                        r.left + offset,
                        r.top,
                        r.right - r.left - offset + extra,
                        r.bottom - r.top,
                    ),
                    bg,
                    8,
                );
            } else {
                pen.pill(r, bg, 8);
            }
            pen.text(
                &label,
                r,
                fg,
                if tab && id % 2 == 1 { 17 } else { 14 },
                bold,
                true,
            );
        }
        if item.itemState & ODS_FOCUS != 0 && id != LIST as usize {
            DrawFocusRect(item.hDC, &r);
        }
    });
}

unsafe fn position(w: HWND, r: RECT) {
    SetWindowPos(
        w,
        null_mut(),
        r.left,
        r.top,
        r.right - r.left,
        r.bottom - r.top,
        SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW,
    );
    InvalidateRect(w, null(), 0);
}
unsafe fn button(w: HWND, id: usize, label: &str, r: RECT) {
    let mut b = GetDlgItem(w, id as i32);
    if b.is_null() {
        b = CreateWindowExW(
            0,
            wide("BUTTON").as_ptr(),
            wide(label).as_ptr(),
            WS_CHILD | WS_TABSTOP | BS_OWNERDRAW as u32,
            0,
            0,
            0,
            0,
            w,
            id as HMENU,
            GetModuleHandleW(null()),
            null(),
        );
    } else {
        SetWindowTextW(b, wide(label).as_ptr());
    }
    position(b, r);
}
pub unsafe fn floating(pane: &Pane, focus: bool) {
    let w = pane.frame;
    if w.is_null() || IsIconic(w) != 0 {
        return;
    }
    let p = |v| px(w, v);
    let c = client(w);
    button(
        w,
        RETURN,
        "收回主窗口",
        rect(c.right - p(142), p(6), p(128), p(32)),
    );
    pane.show(true, rect(0, p(45), c.right, c.bottom - p(45)), focus);
    InvalidateRect(w, null(), 0);
}
pub unsafe fn layout(ui: &mut Manager, focus: bool) {
    let w = ui.w;
    if IsIconic(w) != 0 {
        return;
    }
    let p = |v| px(w, v);
    let c = client(w);
    let width = c.right;
    let height = c.bottom;
    let rail = if width >= p(1240) {
        p(196)
    } else if width >= p(1130) {
        p(135)
    } else {
        p(106)
    };
    let top = p(52);
    let choices = ui.space.visible();
    let panes = &ui.space.panes;
    let home = ui.space.active.is_none();
    let mut scene = Scene {
        rows: ui.rows.clone(),
        rail,
        current: ui.space.active.clone(),
        tabs: choices.iter().map(|&i| panes[i].id.clone()).collect(),
        popped: panes
            .iter()
            .filter(|p| p.floating())
            .map(|p| p.id.clone())
            .collect(),
        note: ui.note.clone(),
        profile: ui.host.profile.clone(),
        waiting: ui.job.is_some(),
        ..Default::default()
    };
    let mut buttons = vec![];
    let mut put = |id: usize, label: &str, r: RECT| buttons.push((id, label.to_owned(), r));
    put(
        HOME,
        "插件中心",
        rect(p(9), height - p(56), rail - p(18), p(40)),
    );
    let area = width - rail - p(20);
    let room = area - if home { 0 } else { p(106) };
    let each = (room / (choices.len().max(1) as i32)).clamp(p(85), p(165));
    let shown = (room / each).max(1) as usize;
    let start = ui
        .space
        .current()
        .and_then(|cur| choices.iter().position(|&i| cur == i))
        .map(|i| i.saturating_add(1).saturating_sub(shown))
        .unwrap_or(0);
    for (k, &i) in choices.iter().enumerate().skip(start).take(shown) {
        let x = rail + p(10) + (k - start) as i32 * each;
        let t = ui.title(&panes[i].id);
        put(TAB + 2 * k, &t, rect(x, p(8), each - p(32), p(36)));
        put(
            TAB + 2 * k + 1,
            "×",
            rect(x + each - p(32), p(8), p(25), p(36)),
        );
    }
    if !home {
        put(POP, "弹出窗口", rect(width - p(113), p(8), p(100), p(36)));
    } else {
        put(
            REFRESH,
            "刷新",
            rect(width - p(232), top + p(22), p(64), p(36)),
        );
        put(
            LOCAL,
            "从文件安装",
            rect(width - p(157), top + p(22), p(125), p(36)),
        );
        let list_height = (height - top - p(138)).max(p(75));
        let n = (list_height / p(78)).max(1) as usize;
        let step = (list_height / (ui.rows.len().clamp(1, n) as i32)).min(p(102));
        scene.pages = ui.rows.len().div_ceil(n).max(1);
        ui.page = ui.page.min(scene.pages - 1);
        scene.page = ui.page;
        for (j, (i, row)) in ui
            .rows
            .iter()
            .enumerate()
            .skip(n * ui.page)
            .take(n)
            .enumerate()
        {
            let card = rect(
                rail + p(30),
                top + p(86) + j as i32 * step,
                width - rail - p(60),
                step - p(8),
            );
            let y = (card.bottom + card.top - p(34)) / 2;
            scene.cards.push((i, card));
            let mut x = card.right - p(12);
            let mut add = |id, label: &str| {
                x -= p(58);
                put(ROW + i * 10 + id, label, rect(x, y, p(58), p(34)));
                x -= p(7);
            };
            if row.installed {
                add(REMOVE, "卸载");
                if row.previous.is_some() {
                    add(BACK, "回滚");
                }
                add(STATE, if row.enabled { "停用" } else { "启用" });
            }
            if row.available.is_some() {
                add(ADD, if row.installed { "升级" } else { "安装" });
            }
            if row.enabled {
                add(OPEN, "打开");
            }
        }
        if scene.pages > 1 {
            if ui.page > 0 {
                put(
                    LASTPAGE,
                    "上一页",
                    rect(width - p(182), height - p(41), p(70), p(31)),
                );
            }
            if ui.page + 1 < scene.pages {
                put(
                    NEXTPAGE,
                    "下一页",
                    rect(width - p(105), height - p(41), p(70), p(31)),
                );
            }
        }
    }
    SCENE.with(|s| s.replace(scene));
    let list = GetDlgItem(w, LIST);
    let margin = if rail >= p(160) { p(10) } else { p(4) };
    SendMessageW(list, LB_SETITEMHEIGHT, 0, p(47) as isize);
    let current = ui
        .rows
        .iter()
        .position(|r| Some(&r.app.id) == ui.space.active.as_ref());
    SendMessageW(list, LB_SETCURSEL, current.unwrap_or(usize::MAX), 0);
    position(
        list,
        rect(
            margin,
            p(94),
            rail - margin * 2,
            (height - p(166)).max(p(48)),
        ),
    );
    for id in ui.controls.drain(..) {
        if !buttons.iter().any(|(n, _, _)| *n == id) {
            DestroyWindow(GetDlgItem(w, id as i32));
        }
    }
    for (id, title, r) in buttons {
        button(w, id, &title, r);
        ui.controls.push(id);
    }
    // A returning tab can be earlier in the list than the old selection.
    // Always hide the old child before giving the new one focus.
    let bounds = rect(rail, top, width - rail, height - top);
    let active = ui.space.current();
    for &i in &choices {
        if Some(i) != active {
            panes[i].show(false, bounds, false);
        }
    }
    if let Some(i) = active.filter(|&i| !panes[i].floating()) {
        panes[i].show(true, bounds, focus);
    }
    InvalidateRect(w, null(), 0);
}

pub unsafe fn sidebar(w: HWND) -> Result<()> {
    let list = CreateWindowExW(
        0,
        wide("LISTBOX").as_ptr(),
        wide("").as_ptr(),
        WS_CHILD
            | WS_VISIBLE
            | WS_TABSTOP
            | WS_VSCROLL
            | LBS_NOTIFY as u32
            | LBS_NOINTEGRALHEIGHT as u32
            | LBS_OWNERDRAWFIXED as u32
            | LBS_HASSTRINGS as u32,
        0,
        0,
        1,
        1,
        w,
        LIST as HMENU,
        GetModuleHandleW(null()),
        null(),
    );
    ensure!(!list.is_null(), "无法创建插件导航");
    Ok(())
}

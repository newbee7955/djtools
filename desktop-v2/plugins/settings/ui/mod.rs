use super::{layout::*, *};
use dj_studio::prefs::Section as Part;
pub(super) mod ai;
pub(super) mod ai_tools;
pub(super) mod prefs;

#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum Section {
    General,
    Keys,
    Ai,
    Tools,
    Other(Part),
    Backup,
}
use Section::*;
impl Section {
    fn name(self) -> &'static str {
        match self {
            General => "通用设置",
            Keys => "快捷键",
            Ai => "AI 服务",
            Tools => "AI 工具与本地 MCP",
            Other(Part::Network) => "网络与代理",
            Other(Part::Directories) => "文件与工作目录",
            Other(Part::Media) => "FFmpeg 组件",
            Other(Part::AlbumModels) => "相册本地模型",
            Other(Part::Updates) => "版本与更新",
            Other(Part::Security) => "运行与安全",
            Backup => "数据与备份",
        }
    }
}

impl Desktop {
    pub(super) fn open_ai(&mut self, tab: usize, w: &mut Window, cx: &mut Ctx) {
        self.desk.section = Ai;
        self.ai_tab(tab, cx);
        self.go(Page::Settings, w, cx)
    }
    fn setting_section(&mut self, section: Section, w: &mut Window, cx: &mut Ctx) {
        if section != Ai {
            self.clear_ai_secrets(w, cx);
        }
        if self.desk.section == Backup && section != Backup {
            self.forget_passwords(w, cx);
        }
        self.desk.section = section;
        self.notice.clear();
        self.warning = false;
        if section == Ai {
            self.request(Op::Ai(Box::new(dj_studio::ai::Op::Refresh)), None, cx)
        }
        if section == Tools {
            self.request(Op::Tools(Box::new(dj_studio::tools::Op::Refresh)), None, cx)
        }
        cx.notify()
    }
    pub(super) fn set_options(&mut self, opts: Options, cx: &mut Ctx) {
        self.request(Op::Configure(opts), None, cx);
    }
    fn general_settings(&self, cx: &mut Ctx) -> Div {
        let options = self.desk.options;
        let mut colors = row().gap_3();
        for (i, (theme, label, fill)) in [
            (Appearance::Light, "明亮浅色", 0xe6f1eb),
            (Appearance::Dark, "暗黑极客", 0x242729),
            (Appearance::Blue, "科技深蓝", 0x10284a),
        ]
        .into_iter()
        .enumerate()
        {
            colors = colors.child(
                col()
                    .flex_1()
                    .gap_2()
                    .child(
                        div()
                            .h(px(56.))
                            .rounded_lg()
                            .bg(gpui::rgb(fill))
                            .px_4()
                            .flex()
                            .items_center()
                            .child(div().size(px(12.)).rounded_full().bg(gpui::rgb(
                                if theme == Appearance::Blue {
                                    0x74b5ff
                                } else {
                                    0x35b689
                                },
                            )))
                            .child(
                                div()
                                    .ml_2()
                                    .text_color(gpui::rgb(if theme == Appearance::Light {
                                        INK
                                    } else {
                                        0xffffff
                                    }))
                                    .child("豆角"),
                            ),
                    )
                    .child(btn(
                        cx,
                        format!("theme-{i}"),
                        label,
                        options.appearance == theme,
                        move |s, _, cx| {
                            s.set_options(
                                Options {
                                    appearance: theme,
                                    ..options
                                },
                                cx,
                            )
                        },
                    )),
            )
        }
        let mut homes = row().flex_wrap();
        for (i, (home, t)) in [
            (Home::Files, "文件工作区"),
            (Home::Library, "知识库"),
            (Home::Ask, "知识库 · AI 问答"),
            (Home::Plugins, "插件中心"),
        ]
        .into_iter()
        .enumerate()
        {
            homes = homes.child(btn(
                cx,
                format!("home-{i}"),
                t,
                home == options.home,
                move |s, _, cx| s.set_options(Options { home, ..options }, cx),
            ))
        }
        col()
            .gap_4()
            .flex_none()
            .child(card().flex_none().child(title("外观")).child(colors))
            .child(
                card()
                    .flex_none()
                    .child(title("打开窗口时"))
                    .child(homes)
                    .child(hint("关闭窗口会保留托盘服务，右键托盘图标可完全退出。")),
            )
            .child(
                card().flex_none().child(title("Markdown 默认视图")).child(
                    row()
                        .child(btn(
                            cx,
                            "default-split",
                            "双栏预览",
                            !options.source_only,
                            move |s, _, cx| {
                                s.set_options(
                                    Options {
                                        source_only: false,
                                        ..options
                                    },
                                    cx,
                                )
                            },
                        ))
                        .child(btn(
                            cx,
                            "default-source",
                            "源码",
                            options.source_only,
                            move |s, _, cx| {
                                s.set_options(
                                    Options {
                                        source_only: true,
                                        ..options
                                    },
                                    cx,
                                )
                            },
                        )),
                ),
            )
            .child(hint(format!(
                "独立配置  {}    ·    数据和插件不与 1.x 共享",
                self.desk.shelf.profile
            )))
    }
    fn shortcuts(&self, cx: &mut Ctx) -> Div {
        let options = self.desk.options;
        let mut hot = row().flex_wrap();
        for (i, key) in [
            Shortcut::Off,
            Shortcut::CtrlAltD,
            Shortcut::CtrlShiftSpace,
            Shortcut::AltSpace,
        ]
        .into_iter()
        .enumerate()
        {
            hot = hot.child(btn(
                cx,
                format!("wake{i}"),
                key.label(),
                key == options.shortcut,
                move |s, _, cx| {
                    s.set_options(
                        Options {
                            shortcut: key,
                            ..options
                        },
                        cx,
                    )
                },
            ))
        }
        let mut keys = card().flex_none().child(title("窗口内快捷键"));
        for (name, key) in [
            ("应用设置", "Ctrl + ,"),
            ("文件工作区 · 新建文档", "Ctrl + N"),
            ("编辑器 · 保存", "Ctrl + S"),
            ("编辑器 · 查找", "Ctrl + F"),
            ("加粗 / 斜体", "Ctrl + B / Ctrl + I"),
            ("知识库 · 提问或检索", "Enter"),
            ("开发者工具 · 运行", "Ctrl + Enter"),
        ] {
            keys = keys.child(
                row()
                    .child(label(name))
                    .child(div().flex_1())
                    .child(badge(key)),
            )
        }
        col()
            .flex_none()
            .gap_4()
            .child(
                card()
                    .flex_none()
                    .child(title("全局唤起豆角"))
                    .child(hot)
                    .child(label(
                    "仅在当前配置的托盘服务运行期间生效。若按键已被其他程序占用，会保留原组合。",
                )),
            )
            .child(keys)
    }
    pub(super) fn forget_passwords(&mut self, w: &mut Window, cx: &mut Ctx) {
        for (id, prompt) in [
            ("backup-pass", "至少 8 个字符的备份密码"),
            ("backup-confirm", "再次输入密码（导出时使用）"),
        ] {
            self.desk.fields.insert(
                id,
                cx.new(|cx| InputState::new(w, cx).placeholder(prompt).masked(true)),
            );
        }
    }
    fn backup(&mut self, export: bool, w: &mut Window, cx: &mut Ctx) {
        let parts = self.desk.parts;
        let mode = self.desk.restore_mode;
        if !(parts.general || parts.ai || parts.prefs || parts.samba || parts.object_storage) {
            self.alert("请先选择要处理的设置", cx);
            return;
        }
        let password = self.val("backup-pass", cx);
        if password.trim().chars().count() < 8 {
            self.alert("密码至少 8 个字符", cx);
            return;
        }
        if export && password != self.val("backup-confirm", cx) {
            self.alert("两次输入的密码不一致", cx);
            return;
        }
        self.forget_passwords(w, cx);
        self.pick(
            if export {
                Pick::Save("dj2backup".into())
            } else {
                Pick::Open
            },
            cx,
            move |s, path, _, cx| {
                let op = if export {
                    Op::ExportConfig {
                        path,
                        password,
                        parts,
                    }
                } else {
                    Op::PreviewConfig {
                        path,
                        password,
                        parts,
                        mode,
                    }
                };
                s.request(op, None, cx)
            },
        )
    }
    fn backup_page(&self, cx: &mut Ctx) -> Div {
        let parts = self.desk.parts;
        let mode = self.desk.restore_mode;
        let mut select = card().flex_none().child(title("选择配置范围"));
        for (i, (name, enabled)) in [
            ("通用、快捷键和知识库偏好", parts.general),
            ("AI 模型、密钥和用途分配", parts.ai),
            ("代理、目录、组件与更新设置", parts.prefs),
            ("Samba 文件服务器连接配置", parts.samba),
            ("时光相册对象存储连接配置", parts.object_storage),
        ]
        .into_iter()
        .enumerate()
        {
            select = select.child(row().child(label(name)).child(div().flex_1()).child(btn(
                cx,
                format!("backup{i}"),
                if enabled { "已选" } else { "选择" },
                enabled,
                move |s, _, cx| {
                    let parts = &mut s.desk.parts;
                    match i {
                        0 => parts.general = !enabled,
                        1 => parts.ai = !enabled,
                        2 => parts.prefs = !enabled,
                        3 => parts.samba = !enabled,
                        _ => parts.object_storage = !enabled,
                    }
                    cx.notify()
                },
            )))
        }
        let restore_modes = row()
            .flex_wrap()
            .child(label("导入恢复模式").flex_1())
            .child(btn(
                cx,
                "restore-mode-overwrite",
                "覆盖模式（替换选中模块）",
                mode == dj_studio::RestoreMode::Overwrite,
                |s, _, cx| {
                    s.desk.restore_mode = dj_studio::RestoreMode::Overwrite;
                    cx.notify()
                },
            ))
            .child(btn(
                cx,
                "restore-mode-merge",
                "合并模式（保留既有条目）",
                mode == dj_studio::RestoreMode::Merge,
                |s, _, cx| {
                    s.desk.restore_mode = dj_studio::RestoreMode::Merge;
                    cx.notify()
                },
            ));
        col().flex_none().gap_4().child(select).child(
            card().flex_none().child(title("加密备份与恢复"))
                .child(label("仅处理豆角 2.0 的 .dj2backup。文件包含所选凭据，请另行保存密码。恢复时只需输入一次密码，检查预览并确认后才会执行。"))
                .child(restore_modes)
                .child(self.field("backup-pass"))
                .child(self.field("backup-confirm"))
                .child(row().child(btn(cx,"export-config","导出加密备份",true,|s,w,cx|s.backup(true,w,cx)))
                    .child(btn(cx,"import-config","选择文件并预览",false,|s,w,cx|s.backup(false,w,cx))))
                .child(hint("不包含文档、知识库原文、会话、已下载模型、使用日志、插件包、MCP 令牌和开机启动授权。")))
    }
    pub(super) fn settings_view(&self, cx: &mut Ctx) -> impl IntoElement {
        let section = self.desk.section;
        let mut nav = rail()
            .id("setting-nav")
            .overflow_y_scroll()
            .child(hint("应用设置").mb_2());
        for (i, item) in [
            General,
            Keys,
            Ai,
            Tools,
            Other(Part::Network),
            Other(Part::Directories),
            Other(Part::Media),
            Other(Part::AlbumModels),
            Other(Part::Updates),
            Backup,
            Other(Part::Security),
        ]
        .into_iter()
        .enumerate()
        {
            nav = nav.child(side(
                cx,
                format!("settings-{i}"),
                item.name(),
                item == section,
                move |s, w, cx| s.setting_section(item, w, cx),
            ))
        }
        let body = if section == Ai {
            self.ai_view(cx).into_any_element()
        } else {
            let page = match section {
                General => self.general_settings(cx).into_any_element(),
                Keys => self.shortcuts(cx).into_any_element(),
                Backup => self.backup_page(cx).into_any_element(),
                Other(part) => self.prefs_view(part, cx).into_any_element(),
                Tools => self.tools_view(cx).into_any_element(),
                Ai => unreachable!(),
            };
            col()
                .id(format!("settings-body-{section:?}"))
                .flex_1()
                .overflow_y_scroll()
                .child(page)
                .into_any_element()
        };
        div().flex().flex_1().min_h_0().child(nav).child(
            stack()
                .p_5()
                .child(
                    row()
                        .flex_none()
                        .child(title(section.name()))
                        .child(div().flex_1())
                        .child(badge("当前配置"))
                        .child(hint(self.desk.shelf.profile.clone())),
                )
                .child(body),
        )
    }
}

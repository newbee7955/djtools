use super::{layout::*, *};
use base64::{engine::general_purpose::STANDARD, Engine};
use dj_studio::samba::{
    self as api, ConnStatus, Event as SmbEvent, Op as SmbOp, SambaEntry, SambaProfileView, SortBy,
    TransferStatus, ViewMode,
};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub(super) mod browser;
pub(super) mod modals;
pub(super) mod preview;
pub(super) mod sidebar;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ModalKind {
    None,
    Profile,
    Mkdir,
    Rename,
}

pub(crate) struct Panel {
    pub(super) search_input: Entity<InputState>,
    pub(super) path_input: Entity<InputState>,
    pub(super) editing_path: bool,
    pub(super) sort_by: SortBy,
    pub(super) sort_asc: bool,
    pub(super) view_mode: ViewMode,
    pub(super) show_transfers: bool,

    // Profile / Mkdir / Rename modal state
    pub(super) modal: ModalKind,
    pub(super) editing_profile_id: Option<String>,
    pub(super) profile_fields: HashMap<&'static str, Entity<InputState>>,
    pub(super) rename_target_path: String,
    pub(super) modal_name_input: Entity<InputState>,

    // Preview state
    pub(super) text_area: Entity<TextareaState>,
    pub(super) preview_image: Option<Arc<Image>>,
    pub(super) video_frame: Option<Arc<Image>>,
    pub(super) video_playing: bool,
    pub(super) video_pos: f64,
    pub(super) video_dur: f64,
    pub(super) seek_input: Entity<InputState>,

    // Thumbnail cache scoped by (profile_id, path) and generation tracking
    pub(super) thumbs: HashMap<(String, String), Arc<Image>>,
    pub(super) requested_gen: u64,
    pub(super) requested_paths: HashSet<String>,
}

impl Panel {
    pub(crate) fn new(w: &mut Window, cx: &mut Ctx) -> Self {
        let search_input = cx.new(|cx| InputState::new(w, cx).placeholder("搜索当前目录..."));
        cx.subscribe(&search_input, |_, _, _: &InputEvent, cx| cx.notify())
            .detach();

        let path_input =
            cx.new(|cx| InputState::new(w, cx).placeholder("输入目录相对路径，如 docs/2026"));
        cx.subscribe_in(&path_input, w, |s, _, e: &InputEvent, _, cx| {
            if !s.busy && matches!(e, InputEvent::PressEnter { .. }) {
                let target = s.desk.smb_panel.path_input.read(cx).value().to_string();
                s.desk.smb_panel.editing_path = false;
                if let Some(pid) = s.desk.smb.active_profile_id.clone() {
                    let clean = target.trim().trim_matches(['/', '\\']).to_string();
                    let next_gen = s.desk.smb.dir_gen + 1;
                    s.smb_dispatch(
                        SmbOp::ListDir {
                            profile_id: pid,
                            path: clean,
                            dir_gen: next_gen,
                        },
                        cx,
                    );
                }
            }
        })
        .detach();

        let mut profile_fields = HashMap::new();
        for (id, ph) in [
            ("name", "例如 家庭 NAS"),
            ("host", "192.168.1.100 或 nas.local"),
            ("port", "445"),
            ("share", "例如 media 或 public"),
            ("base_path", "可选，连接后自动进入的子目录"),
            ("username", "用户名（匿名留空）"),
            ("password", "密码（编辑不改终点时留空保留原密码）"),
            ("domain", "域 / 工作组（NAS 本地账号请留空）"),
        ] {
            profile_fields.insert(
                id,
                cx.new(|cx| {
                    InputState::new(w, cx)
                        .placeholder(ph)
                        .masked(id == "password")
                }),
            );
        }

        let modal_name_input = cx.new(|cx| InputState::new(w, cx).placeholder("输入名称"));
        cx.subscribe_in(&modal_name_input, w, |s, _, e: &InputEvent, _, cx| {
            if !s.busy && matches!(e, InputEvent::PressEnter { .. }) {
                s.smb_submit_name_modal(cx);
            }
        })
        .detach();

        let seek_input = cx.new(|cx| InputState::new(w, cx).placeholder("MM:SS 或秒数"));
        cx.subscribe_in(&seek_input, w, |s, _, e: &InputEvent, _, cx| {
            if !s.busy && matches!(e, InputEvent::PressEnter { .. }) {
                s.smb_seek_from_input(cx);
            }
        })
        .detach();

        let text_area = cx.new(|cx| TextareaState::new(w, cx).placeholder("文件内容"));

        Self {
            search_input,
            path_input,
            editing_path: false,
            sort_by: SortBy::Name,
            sort_asc: true,
            view_mode: ViewMode::Grid,
            show_transfers: false,
            modal: ModalKind::None,
            editing_profile_id: None,
            profile_fields,
            rename_target_path: String::new(),
            modal_name_input,
            text_area,
            preview_image: None,
            video_frame: None,
            video_playing: false,
            video_pos: 0.0,
            video_dur: 0.0,
            seek_input,
            thumbs: HashMap::new(),
            requested_gen: 0,
            requested_paths: HashSet::new(),
        }
    }

    pub(super) fn clear_password_field(&mut self, w: &mut Window, cx: &mut Ctx) {
        self.profile_fields.insert(
            "password",
            cx.new(|cx| {
                InputState::new(w, cx)
                    .placeholder("密码（编辑不改终点时留空保留原密码）")
                    .masked(true)
            }),
        );
    }
}

pub(super) fn is_text_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "txt"
            | "md"
            | "json"
            | "js"
            | "ts"
            | "tsx"
            | "jsx"
            | "html"
            | "css"
            | "log"
            | "csv"
            | "yml"
            | "yaml"
            | "xml"
            | "py"
            | "sh"
            | "ini"
            | "conf"
            | "toml"
            | "rs"
            | "sql"
    )
}

pub(super) fn is_image_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "jpg" | "jpeg" | "png" | "webp" | "bmp" | "gif"
    )
}

pub(super) fn is_video_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "mp4" | "mkv" | "mov" | "avi" | "webm" | "flv" | "wmv" | "m4v" | "3gp"
    )
}

pub(super) fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

pub(super) fn format_time_secs(secs: f64) -> String {
    let total = secs.max(0.0).round() as u64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let s = total % 60;
    if h > 0 {
        format!("{h:02}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

impl Desktop {
    pub(crate) fn smb_has_active_transfers(&self) -> bool {
        self.desk
            .smb
            .transfers
            .iter()
            .any(|t| t.status == TransferStatus::Transferring)
    }

    pub(super) fn smb_dispatch(&mut self, op: SmbOp, cx: &mut Ctx) {
        self.request(Op::Samba(Box::new(op)), Some(Page::Samba), cx);
    }

    pub(crate) fn smb_navigate_up(&mut self, cx: &mut Ctx) {
        if self.busy || self.desk.smb.current_path.is_empty() {
            return;
        }
        let Some(pid) = self.desk.smb.active_profile_id.clone() else {
            return;
        };
        let parent = self
            .desk
            .smb
            .current_path
            .rsplit_once('/')
            .map(|(p, _)| p.to_string())
            .unwrap_or_default();
        let next_gen = self.desk.smb.dir_gen + 1;
        self.smb_dispatch(
            SmbOp::ListDir {
                profile_id: pid,
                path: parent,
                dir_gen: next_gen,
            },
            cx,
        );
    }

    pub(crate) fn smb_handle_escape(&mut self, cx: &mut Ctx) -> bool {
        let p = &mut self.desk.smb_panel;
        if p.editing_path {
            p.editing_path = false;
            cx.notify();
            return true;
        }
        if p.modal != ModalKind::None {
            p.modal = ModalKind::None;
            cx.notify();
            return true;
        }
        if self.desk.smb.video_info.is_some() {
            let sid = self
                .desk
                .smb
                .video_info
                .as_ref()
                .map(|v| v.session_id)
                .unwrap_or(0);
            self.desk.smb_panel.video_playing = false;
            self.desk.smb_panel.video_frame = None;
            self.desk.smb.video_info = None;
            self.smb_dispatch(SmbOp::VideoStop { session_id: sid }, cx);
            return true;
        }
        if self.desk.smb.image_preview.is_some() {
            self.desk.smb.image_preview = None;
            self.desk.smb_panel.preview_image = None;
            cx.notify();
            return true;
        }
        if self.desk.smb.text_preview.is_some() {
            self.desk.smb.text_preview = None;
            cx.notify();
            return true;
        }
        false
    }

    pub(crate) fn received_samba(&mut self, w: &mut Window, cx: &mut Ctx) {
        let smb = &self.desk.smb;
        let p = &mut self.desk.smb_panel;

        if let Some(tp) = &smb.text_preview {
            let content = tp.content.clone();
            p.text_area
                .update(cx, |ta, cx| ta.set_value(content, w, cx));
        }

        if let Some(ip) = &smb.image_preview {
            if let Ok(bytes) = STANDARD.decode(&ip.data_b64) {
                let fmt = if ip.is_png {
                    ImageFormat::Png
                } else {
                    ImageFormat::Jpeg
                };
                p.preview_image = Some(Arc::new(Image::from_bytes(fmt, bytes)));
            }
        } else {
            p.preview_image = None;
        }

        if let Some(vi) = &smb.video_info {
            p.video_dur = vi.duration_secs;
        } else {
            p.video_playing = false;
            p.video_frame = None;
            p.video_pos = 0.0;
            p.video_dur = 0.0;
        }

        if p.requested_gen != smb.dir_gen {
            p.requested_gen = smb.dir_gen;
            p.requested_paths.clear();
            p.thumbs.clear();

            if let Some(pid) = smb.active_profile_id.clone() {
                let items: Vec<api::ThumbRequestItem> = smb
                    .entries
                    .iter()
                    .filter(|e| !e.is_dir && (is_image_ext(&e.ext) || is_video_ext(&e.ext)))
                    .take(40)
                    .map(|e| {
                        p.requested_paths.insert(e.path.clone());
                        api::ThumbRequestItem {
                            path: e.path.clone(),
                            ext: e.ext.clone(),
                            size: e.size,
                            mtime_ms: e.mtime_ms,
                        }
                    })
                    .collect();
                if !items.is_empty() {
                    let dir_gen = smb.dir_gen;
                    cx.spawn(async move |view, cx| {
                        let _ = view.update(cx, |s, cx| {
                            if !s.busy && s.desk.smb.dir_gen == dir_gen {
                                s.smb_dispatch(
                                    SmbOp::RequestThumbnails {
                                        profile_id: pid,
                                        dir_gen,
                                        items,
                                    },
                                    cx,
                                );
                            }
                        });
                    })
                    .detach();
                }
            }
        }

        if !smb.notice.is_empty() {
            self.notice = smb.notice.clone();
        }
        cx.notify();
    }

    pub(crate) fn samba_event(&mut self, ev: SmbEvent, cx: &mut Ctx) {
        match ev {
            SmbEvent::Transfer(task) => {
                if let Some(existing) = self.desk.smb.transfers.iter_mut().find(|t| t.id == task.id)
                {
                    *existing = task;
                } else {
                    self.desk.smb.transfers.insert(0, task);
                }
                if let Some(active) = self.desk.smb.active_profile_id.clone() {
                    let last = self.desk.smb.transfers.first();
                    if last.is_some_and(|t| {
                        t.status == TransferStatus::Completed && t.kind == api::TransferKind::Upload
                    }) && !self.busy
                    {
                        let cur = self.desk.smb.current_path.clone();
                        let next_gen = self.desk.smb.dir_gen + 1;
                        self.smb_dispatch(
                            SmbOp::ListDir {
                                profile_id: active,
                                path: cur,
                                dir_gen: next_gen,
                            },
                            cx,
                        );
                    }
                }
            }
            SmbEvent::Thumbnail {
                dir_gen,
                profile_id,
                path,
                jpeg_b64,
            } => {
                if dir_gen == self.desk.smb.dir_gen
                    && self.desk.smb.active_profile_id.as_deref() == Some(profile_id.as_str())
                {
                    if let Ok(bytes) = STANDARD.decode(&jpeg_b64) {
                        self.desk.smb_panel.thumbs.insert(
                            (profile_id, path),
                            Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes)),
                        );
                    }
                }
            }
            SmbEvent::VideoFrame {
                session_id,
                position_secs,
                duration_secs,
                jpeg_b64,
            } => {
                if self
                    .desk
                    .smb
                    .video_info
                    .as_ref()
                    .is_some_and(|v| v.session_id == session_id)
                {
                    if let Ok(bytes) = STANDARD.decode(&jpeg_b64) {
                        let p = &mut self.desk.smb_panel;
                        p.video_frame = Some(Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes)));
                        p.video_pos = position_secs;
                        if duration_secs > 0.0 {
                            p.video_dur = duration_secs;
                        }
                    }
                }
            }
            SmbEvent::VideoEnded { session_id, error } => {
                if self
                    .desk
                    .smb
                    .video_info
                    .as_ref()
                    .is_some_and(|v| v.session_id == session_id)
                {
                    self.desk.smb_panel.video_playing = false;
                    if let Some(err) = error {
                        self.alert(err, cx);
                    }
                }
            }
        }
        cx.notify();
    }

    pub(super) fn samba_view(&self, cx: &mut Ctx) -> impl IntoElement {
        let base = row()
            .flex_1()
            .min_h_0()
            .gap_0()
            .child(self.smb_sidebar(cx))
            .child(
                col()
                    .flex_1()
                    .min_h_0()
                    .child(self.smb_browser(cx))
                    .when(self.desk.smb_panel.show_transfers, |d| {
                        d.child(self.smb_transfer_drawer(cx))
                    }),
            );

        let mut overlay_host = div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .child(base);
        if self.desk.smb_panel.modal != ModalKind::None {
            overlay_host = overlay_host.child(self.smb_modal_overlay(cx));
        } else if self.desk.smb.video_info.is_some() {
            overlay_host = overlay_host.child(self.smb_video_modal(cx));
        } else if self.desk.smb.image_preview.is_some() {
            overlay_host = overlay_host.child(self.smb_image_modal(cx));
        } else if self.desk.smb.text_preview.is_some() {
            overlay_host = overlay_host.child(self.smb_text_modal(cx));
        }
        overlay_host
    }
}

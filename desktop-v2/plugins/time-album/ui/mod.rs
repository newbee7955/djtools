use super::{layout::*, *};
use base64::{engine::general_purpose::STANDARD, Engine};
use dj_studio::album::{
    Event as AlbumEvent, GridDensity, Op as AlbumOp, PhotoFilter, S3Provider, Tab as AlbumTab,
};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

mod discover;
mod memories;
mod organize;
mod people;
mod source_modal;
mod timeline;
mod video_search;
mod viewer;

pub(crate) struct Panel {
    pub(super) tab: AlbumTab,
    pub(super) density: GridDensity,
    pub(super) show_source_modal: bool,

    // Search & filter inputs
    pub(super) search_input: Entity<InputState>,
    pub(super) date_from_input: Entity<InputState>,
    pub(super) date_to_input: Entity<InputState>,
    pub(super) visual_query_input: Entity<InputState>,
    pub(super) visual_year_input: Entity<InputState>,
    pub(super) ocr_query_input: Entity<InputState>,
    pub(super) video_query_input: Entity<InputState>,

    // S3 profile editor fields
    pub(super) s3_editing_id: Option<String>,
    pub(super) s3_provider: S3Provider,
    pub(super) s3_path_style: bool,
    pub(super) s3_fields: HashMap<&'static str, Entity<InputState>>,

    // Viewer & batch selection
    pub(super) selected_ids: HashSet<i64>,
    pub(super) zoom_pct: u32,
    pub(super) slideshow: bool,
    pub(super) original_img: Option<Arc<Image>>,
    pub(super) new_tag_input: Entity<InputState>,
    pub(super) rename_input: Entity<InputState>,
    pub(super) ai_question_input: Entity<InputState>,

    // People & Organize inputs
    pub(super) person_name_input: Entity<InputState>,
    pub(super) birthday_input: Entity<InputState>,
    pub(super) person_is_family: bool,
    pub(super) rename_person_input: Entity<InputState>,
    pub(super) merge_target_id: Option<i64>,
    pub(super) split_name_input: Entity<InputState>,
    pub(super) cluster_threshold: f32,
    pub(super) group_pick_ids: HashSet<i64>,

    // Caches
    pub(super) thumbs: HashMap<(String, i64), Arc<Image>>,
    pub(super) requested_gen: u64,
    pub(super) requested_ids: HashSet<i64>,
    pub(super) map_tiles: HashMap<(u32, u32, u32), Arc<Image>>,

    // Video player state
    pub(super) video_frame: Option<Arc<Image>>,
    pub(super) active_video_id: Option<i64>,
    pub(super) video_playing: bool,
    pub(super) video_pos: f64,
    pub(super) video_dur: f64,
    pub(super) video_seek_input: Entity<InputState>,
}

impl Panel {
    pub(crate) fn new(w: &mut Window, cx: &mut Ctx) -> Self {
        let mut s3_fields = HashMap::new();
        for (k, ph) in [
            ("name", "例如 腾讯云家庭相册"),
            ("endpoint", "https://cos.ap-shanghai.myqcloud.com"),
            ("region", "ap-shanghai 或 us-east-1"),
            ("bucket", "存储桶名称"),
            ("prefix", "可选目录前缀，如 photos/"),
            ("ak", "AccessKeyId"),
            ("sk", "SecretAccessKey（留空保留原密钥）"),
        ] {
            s3_fields.insert(
                k,
                cx.new(|cx| InputState::new(w, cx).placeholder(ph).masked(k == "sk")),
            );
        }

        Self {
            tab: AlbumTab::Timeline,
            density: GridDensity::Standard,
            show_source_modal: false,
            search_input: cx
                .new(|cx| InputState::new(w, cx).placeholder("搜索文件名、地点、标签或文字...")),
            date_from_input: cx.new(|cx| InputState::new(w, cx).placeholder("起始 YYYY-MM-DD")),
            date_to_input: cx.new(|cx| InputState::new(w, cx).placeholder("结束 YYYY-MM-DD")),
            visual_query_input: cx
                .new(|cx| InputState::new(w, cx).placeholder("自然语言描述画面、颜色或标签...")),
            visual_year_input: cx.new(|cx| InputState::new(w, cx).placeholder("年份如 2024")),
            ocr_query_input: cx
                .new(|cx| InputState::new(w, cx).placeholder("检索票据/截图里的中英文文字...")),
            video_query_input: cx
                .new(|cx| InputState::new(w, cx).placeholder("检索视频画面色彩、场景或文字...")),
            s3_editing_id: None,
            s3_provider: S3Provider::AwsS3,
            s3_path_style: false,
            s3_fields,
            selected_ids: HashSet::new(),
            zoom_pct: 100,
            slideshow: false,
            original_img: None,
            new_tag_input: cx.new(|cx| InputState::new(w, cx).placeholder("添加自定义标签...")),
            rename_input: cx.new(|cx| InputState::new(w, cx).placeholder("输入新文件名...")),
            ai_question_input: cx
                .new(|cx| InputState::new(w, cx).placeholder("向视觉模型提问此照片内容...")),
            person_name_input: cx.new(|cx| InputState::new(w, cx).placeholder("人物姓名...")),
            birthday_input: cx
                .new(|cx| InputState::new(w, cx).placeholder("生日 YYYY-MM-DD（可选）")),
            person_is_family: false,
            rename_person_input: cx.new(|cx| InputState::new(w, cx).placeholder("新人物姓名")),
            merge_target_id: None,
            split_name_input: cx.new(|cx| InputState::new(w, cx).placeholder("拆出后的新人物姓名")),
            cluster_threshold: 0.45,
            group_pick_ids: HashSet::new(),
            thumbs: HashMap::new(),
            requested_gen: 0,
            requested_ids: HashSet::new(),
            map_tiles: HashMap::new(),
            video_frame: None,
            active_video_id: None,
            video_playing: false,
            video_pos: 0.0,
            video_dur: 0.0,
            video_seek_input: cx.new(|cx| InputState::new(w, cx).placeholder("秒数如 12.5")),
        }
    }

    pub(super) fn clear_s3_secrets(&mut self, w: &mut Window, cx: &mut Ctx) {
        self.s3_fields.insert(
            "sk",
            cx.new(|cx| {
                InputState::new(w, cx)
                    .placeholder("SecretAccessKey（留空保留原密钥）")
                    .masked(true)
            }),
        );
    }
}

impl Desktop {
    pub(crate) fn album_dispatch(&mut self, op: AlbumOp, cx: &mut Ctx) {
        self.request(Op::Album(Box::new(op)), None, cx);
    }

    pub(crate) fn album_has_active_job(&self) -> bool {
        self.desk.album.job.as_ref().is_some_and(|j| j.running)
    }

    pub(crate) fn received_album(&mut self, _w: &mut Window, cx: &mut Ctx) {
        let cur_gen = self.desk.album.source_gen;
        if self.desk.album_panel.requested_gen != cur_gen {
            self.desk.album_panel.requested_gen = cur_gen;
            self.desk.album_panel.requested_ids.clear();
            self.desk.album_panel.original_img = None;
        }
        if self.desk.album.selected_photo.is_none() {
            self.desk.album_panel.original_img = None;
            self.desk.album_panel.slideshow = false;
        }
        if !self.desk.album.notice.is_empty() {
            self.notice = self.desk.album.notice.clone();
        }
        // Lazy-request visible timeline thumbnails if missing from UI cache
        let active_sid = self.desk.album.active_source_id.clone().unwrap_or_default();
        let mut to_fetch = Vec::new();
        for sec in &self.desk.album.sections {
            for p in &sec.photos {
                if p.media_type == "image"
                    && !self
                        .desk
                        .album_panel
                        .thumbs
                        .contains_key(&(active_sid.clone(), p.id))
                    && !self.desk.album_panel.requested_ids.contains(&p.id)
                {
                    self.desk.album_panel.requested_ids.insert(p.id);
                    to_fetch.push(p.id);
                    if to_fetch.len() >= 48 {
                        break;
                    }
                }
            }
            if to_fetch.len() >= 48 {
                break;
            }
        }
        if !to_fetch.is_empty() {
            let _ = self.tx.send(Client::Studio(Box::new(Op::Album(Box::new(
                AlbumOp::RequestThumbs {
                    source_gen: cur_gen,
                    photo_ids: to_fetch,
                },
            )))));
        }
        cx.notify();
    }

    pub(crate) fn album_event(&mut self, ev: AlbumEvent, cx: &mut Ctx) {
        match ev {
            AlbumEvent::ThumbReady {
                source_id,
                photo_id,
                b64,
            } => {
                if self.desk.album.active_source_id.as_deref() == Some(source_id.as_str()) {
                    if let Ok(bytes) = STANDARD.decode(&b64) {
                        self.desk.album_panel.thumbs.insert(
                            (source_id, photo_id),
                            Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes)),
                        );
                    }
                }
            }
            AlbumEvent::OriginalReady { photo_id, b64 } => {
                if self
                    .desk
                    .album
                    .selected_photo
                    .as_ref()
                    .is_some_and(|d| d.card.id == photo_id)
                {
                    if let Ok(bytes) = STANDARD.decode(&b64) {
                        self.desk.album_panel.original_img =
                            Some(Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes)));
                    }
                }
            }
            AlbumEvent::MapTileReady { z, x, y, b64 } => {
                if let Ok(bytes) = STANDARD.decode(&b64) {
                    self.desk.album_panel.map_tiles.insert(
                        (z, x, y),
                        Arc::new(Image::from_bytes(ImageFormat::Png, bytes)),
                    );
                }
            }
            AlbumEvent::VideoFrameReady {
                video_id,
                timestamp_secs,
                duration_secs,
                playing,
                b64,
            } => {
                let p = &mut self.desk.album_panel;
                if p.active_video_id == Some(video_id) || p.active_video_id.is_none() {
                    p.active_video_id = Some(video_id);
                    p.video_playing = playing;
                    p.video_pos = timestamp_secs;
                    if duration_secs > 0.0 {
                        p.video_dur = duration_secs;
                    }
                    if !b64.is_empty() {
                        if let Ok(bytes) = STANDARD.decode(&b64) {
                            p.video_frame =
                                Some(Arc::new(Image::from_bytes(ImageFormat::Jpeg, bytes)));
                        }
                    }
                }
            }
            AlbumEvent::VideoPlaybackEnded { video_id } => {
                if self.desk.album_panel.active_video_id == Some(video_id) {
                    self.desk.album_panel.video_playing = false;
                }
            }
            AlbumEvent::JobUpdated(jp) => {
                self.desk.album.job = Some(jp);
            }
            AlbumEvent::StateChanged(view) => {
                self.desk.album = *view;
                if !self.desk.album.notice.is_empty() {
                    self.notice = self.desk.album.notice.clone();
                }
            }
        }
        cx.notify();
    }

    pub(super) fn apply_album_filter(&mut self, filter: PhotoFilter, cx: &mut Ctx) {
        self.album_dispatch(AlbumOp::SetFilter(filter), cx);
    }

    pub(crate) fn album_handle_escape(&mut self, cx: &mut Ctx) -> bool {
        if self.desk.album.selected_photo.is_some() {
            self.desk.album_panel.slideshow = false;
            self.album_dispatch(AlbumOp::ClosePhoto, cx);
            return true;
        }
        if self.desk.album_panel.show_source_modal {
            self.desk.album_panel.show_source_modal = false;
            cx.notify();
            return true;
        }
        false
    }

    pub(crate) fn album_view(&self, cx: &mut Ctx) -> impl IntoElement {
        let a = &self.desk.album;
        let p = &self.desk.album_panel;
        let cur_gen = a.source_gen;

        let active_name = a
            .sources
            .iter()
            .find(|s| Some(&s.id) == a.active_source_id.as_ref())
            .map(|s| {
                if s.offline_cached {
                    format!("{}（离线缓存 · {}张）", s.name, s.photo_count)
                } else {
                    format!("{}（{}张）", s.name, s.photo_count)
                }
            })
            .unwrap_or_else(|| "尚未添加相册来源".into());

        let mut header = row()
            .flex_none()
            .flex_wrap()
            .px_4()
            .py_3()
            .border_b_1()
            .border_color(rgb(BORDER))
            .bg(rgb(0xf8faf9))
            .gap_2()
            .child(title("时光相册"))
            .child(badge(active_name));

        for (tab, label_txt) in [
            (AlbumTab::Timeline, "时间线"),
            (AlbumTab::People, "人物"),
            (AlbumTab::Discover, "发现与搜图"),
            (AlbumTab::Organize, "整理与 OCR"),
            (AlbumTab::Memories, "足迹与回忆"),
            (AlbumTab::VideoSearch, "视频检索"),
        ] {
            let active = p.tab == tab;
            header = header.child(small(
                cx,
                format!("album-tab-{tab:?}"),
                label_txt,
                active,
                move |s, _, cx| {
                    s.desk.album_panel.tab = tab;
                    cx.notify();
                },
            ));
        }

        header = header
            .child(div().flex_1())
            .child(btn(
                cx,
                "album-sources-btn",
                "来源与云存储",
                false,
                |s, _, cx| {
                    s.desk.album_panel.show_source_modal = true;
                    cx.notify();
                },
            ))
            .when(a.active_source_id.is_some(), |r| {
                r.child(btn(
                    cx,
                    "album-rescan",
                    "刷新扫描",
                    true,
                    move |s, _, cx| {
                        s.album_dispatch(
                            AlbumOp::RescanActive {
                                source_gen: cur_gen,
                            },
                            cx,
                        );
                    },
                ))
            });

        let mut root = col().flex_1().min_h_0().child(header);

        if let Some(ref jp) = a.job {
            if jp.running || !jp.message.is_empty() {
                let mut bar = row()
                    .flex_none()
                    .px_4()
                    .py_2()
                    .bg(rgb(TINT))
                    .gap_2()
                    .child(badge(if jp.paused {
                        "已暂停"
                    } else if jp.running {
                        "后台处理中"
                    } else {
                        "任务结果"
                    }))
                    .child(label(jp.message.clone()).flex_1());
                if jp.running {
                    bar = bar
                        .child(small(
                            cx,
                            "album-job-pause",
                            if jp.paused { "继续" } else { "暂停" },
                            false,
                            |s, _, cx| s.album_dispatch(AlbumOp::PauseJob, cx),
                        ))
                        .child(small(
                            cx,
                            "album-job-cancel",
                            "中止",
                            false,
                            |s, _, cx| s.album_dispatch(AlbumOp::CancelJob, cx),
                        ));
                }
                root = root.child(bar);
            }
        }

        let body = match p.tab {
            AlbumTab::Timeline => self.album_timeline_view(cx).into_any_element(),
            AlbumTab::People => self.album_people_view(cx).into_any_element(),
            AlbumTab::Discover => self.album_discover_view(cx).into_any_element(),
            AlbumTab::Organize => self.album_organize_view(cx).into_any_element(),
            AlbumTab::Memories => self.album_memories_view(cx).into_any_element(),
            AlbumTab::VideoSearch => self.album_video_view(cx).into_any_element(),
        };

        root = root.child(
            col()
                .id(format!("album-body-{:?}", p.tab))
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .p_4()
                .child(body),
        );

        let mut stack = div()
            .relative()
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .child(root);
        if p.show_source_modal {
            stack = stack.child(self.album_source_modal(cx));
        }
        if a.selected_photo.is_some() {
            stack = stack.child(self.album_viewer_modal(cx));
        }
        stack
    }
}

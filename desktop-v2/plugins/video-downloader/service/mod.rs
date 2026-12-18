pub mod http;
pub mod queue;
#[cfg(test)]
mod tests;

use self::{
    http::{request_bytes, request_json},
    queue::{JobSource, JobSpec, Queue},
};
use anyhow::{bail, ensure, Context, Result};
use dj_studio::downloader::{AuthState, AuthStatus, FfmpegStatus, Op, Platform, View};
use dj_video_downloader::{
    bilibili::{self, BiliId, DEFAULT_UA as BILI_UA, REFERER as BILI_REFERER},
    douyin::{
        self, DouyinApiError, DouyinInput, DouyinParseResult, DouyinResultKind, DouyinUserItem,
        DouyinVideoItem, DESKTOP_UA, MOBILE_UA,
    },
    policy::validate_cookie_header,
    sanitize::sanitize_filename,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

const AUTH_FILE: &str = "douyin-auth.dat";

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DouyinAuthRecord {
    cookie: String,
    updated_at: i64,
}

pub struct Service {
    root: PathBuf,
    queue: Queue,
    auth: AuthStatus,
    douyin_result: Option<DouyinParseResult>,
    douyin_users: Vec<DouyinUserItem>,
    selected_user: Option<DouyinUserItem>,
    user_videos: Vec<DouyinVideoItem>,
    user_has_more: bool,
    user_cursor: i64,
    bili_info: Option<bilibili::BiliVideoInfo>,
    notice: String,
}

impl Service {
    pub fn new(root: &Path) -> Self {
        let mut s = Self {
            root: root.to_path_buf(),
            queue: Queue::new(),
            auth: AuthStatus::default(),
            douyin_result: None,
            douyin_users: Vec::new(),
            selected_user: None,
            user_videos: Vec::new(),
            user_has_more: false,
            user_cursor: 0,
            bili_info: None,
            notice: String::new(),
        };
        s.reload_local_auth();
        s
    }

    pub fn attach_pipe(&self, pipe: crate::progress::Pipe) {
        self.queue.attach_pipe(pipe);
    }

    pub fn shutdown(&self) {
        self.queue.shutdown();
    }

    fn auth_path(&self) -> PathBuf {
        self.root.join(AUTH_FILE)
    }

    fn load_cookie(&self) -> Option<String> {
        let rec: DouyinAuthRecord = crate::vault::load(&self.auth_path()).ok()?;
        let cookie = rec.cookie.trim().to_string();
        (!cookie.is_empty()).then_some(cookie)
    }

    fn reload_local_auth(&mut self) {
        let rec: DouyinAuthRecord = crate::vault::load(&self.auth_path()).unwrap_or_default();
        if rec.cookie.trim().is_empty() {
            self.auth = AuthStatus {
                state: AuthState::Unauthorized,
                checked_at: dj_catalog::now() as i64,
                hint: "未配置抖音授权，部分合集或创作者主页可能受限".into(),
                detail: String::new(),
            };
        } else if let Ok((_, has_session)) = validate_cookie_header(&rec.cookie) {
            self.auth = AuthStatus {
                state: if has_session {
                    AuthState::Authorized
                } else {
                    AuthState::Expired
                },
                checked_at: rec.updated_at,
                hint: if has_session {
                    "已通过本机 DPAPI 保存抖音授权凭据".into()
                } else {
                    "已保存 Cookie，但缺少 sessionid 等会话标识".into()
                },
                detail: String::new(),
            };
        } else {
            self.auth = AuthStatus {
                state: AuthState::Expired,
                checked_at: dj_catalog::now() as i64,
                hint: "本地授权凭据格式异常，请重新导入".into(),
                detail: String::new(),
            };
        }
    }

    fn ffmpeg_status(&self, prefs: &crate::prefs::Service) -> FfmpegStatus {
        match prefs.verified_ffmpeg() {
            Some((path, summary)) => FfmpegStatus {
                available: true,
                detail: format!("{} · {}", path.display(), summary),
            },
            None => FfmpegStatus {
                available: false,
                detail: "未检测到已校验的 FFmpeg，B 站将自动降级为免混流单流模式（480P/720P）"
                    .into(),
            },
        }
    }

    pub fn view(&self, prefs: &crate::prefs::Service) -> View {
        View {
            auth: self.auth.clone(),
            ffmpeg: self.ffmpeg_status(prefs),
            download_dir: prefs.downloads_dir().display().to_string(),
            douyin_result: self.douyin_result.clone(),
            douyin_users: self.douyin_users.clone(),
            selected_user: self.selected_user.clone(),
            user_videos: self.user_videos.clone(),
            user_has_more: self.user_has_more,
            user_cursor: self.user_cursor,
            bili_info: self.bili_info.clone(),
            tasks: self.queue.list(),
            notice: self.notice.clone(),
        }
    }

    pub fn handle(&mut self, op: Op, prefs: &crate::prefs::Service) -> Result<View> {
        self.notice.clear();
        let proxy = prefs.proxy()?;
        let cookie = self.load_cookie();
        match op {
            Op::Refresh | Op::CheckFfmpeg => {
                self.reload_local_auth();
                if matches!(op, Op::CheckFfmpeg) {
                    let ff = self.ffmpeg_status(prefs);
                    self.notice = if ff.available {
                        "已检测到可用的 FFmpeg，支持 B 站 1080P+/4K 音视频混流".into()
                    } else {
                        "未检测到可用 FFmpeg，当前为单流降级模式".into()
                    };
                }
            }
            Op::OpenDownloadDir => {
                prefs.open_downloads_dir()?;
                self.notice = "已打开下载目录".into();
            }
            Op::OpenDouyinLoginPage => {
                crate::prefs::platform::open_validated_url("https://www.douyin.com/")?;
                self.notice = "已在系统浏览器打开抖音网页版，登录后请复制 Cookie 并保存授权".into();
            }
            Op::SaveDouyinAuth { cookie: raw } => {
                let (normalized, has_session) = validate_cookie_header(&raw)?;
                ensure!(
                    has_session,
                    "未检测到 sessionid / passport_csrf_token / LOGIN_STATUS，请确认已在浏览器完成登录再复制完整 Cookie"
                );
                let rec = DouyinAuthRecord {
                    cookie: normalized,
                    updated_at: dj_catalog::now() as i64,
                };
                crate::vault::save(&self.auth_path(), &rec)?;
                self.auth = AuthStatus {
                    state: AuthState::Authorized,
                    checked_at: rec.updated_at,
                    hint: "抖音授权已加密保存在当前配置".into(),
                    detail: String::new(),
                };
                self.notice = "抖音账号授权已保存".into();
            }
            Op::CheckDouyinAuth => {
                self.reload_local_auth();
                if let Some(c) = cookie.as_deref() {
                    let url = "https://www.douyin.com/aweme/v1/web/discover/search/?keyword=douyin&search_channel=aweme_user_web&device_platform=webapp&aid=6383&channel=channel_pc_web";
                    match request_json(
                        url,
                        &[
                            ("User-Agent", DESKTOP_UA),
                            ("Referer", "https://www.douyin.com/"),
                        ],
                        proxy.as_deref(),
                        Some(c),
                        15,
                    ) {
                        Ok(json) => match douyin::parse_user_search_json(&json) {
                            Ok(_) => {
                                self.auth.state = AuthState::Authorized;
                                self.auth.checked_at = dj_catalog::now() as i64;
                                self.auth.hint = "在线检查通过：抖音授权有效".into();
                                self.notice = "抖音授权有效".into();
                            }
                            Err(DouyinApiError::AuthRequired(msg)) => {
                                self.auth.state = AuthState::Expired;
                                self.auth.checked_at = dj_catalog::now() as i64;
                                self.auth.hint = msg.clone();
                                self.notice = msg;
                            }
                            Err(DouyinApiError::Message(msg)) => {
                                self.auth.checked_at = dj_catalog::now() as i64;
                                self.auth.detail = msg.clone();
                                self.notice = format!("检查返回异常：{msg}");
                            }
                        },
                        Err(e) => {
                            self.notice = format!("网络检查失败：{e}");
                        }
                    }
                } else {
                    self.notice = "尚未保存抖音授权凭据".into();
                }
            }
            Op::ClearDouyinAuth => {
                let p = self.auth_path();
                if p.exists() {
                    let _ = fs::remove_file(p);
                }
                self.auth = AuthStatus {
                    state: AuthState::Unauthorized,
                    checked_at: dj_catalog::now() as i64,
                    hint: "已取消/清除抖音授权".into(),
                    detail: String::new(),
                };
                self.notice = "已清除本机保存的抖音授权".into();
            }
            Op::ParseDouyin { input } => {
                let parsed =
                    self.parse_douyin_input(&input, proxy.as_deref(), cookie.as_deref())?;
                self.notice = format!("解析成功：共 {} 项", parsed.items.len());
                self.douyin_result = Some(parsed);
            }
            Op::SearchDouyinUsers { keyword } => {
                let kw = keyword.trim();
                ensure!(!kw.is_empty(), "请输入创作者昵称或抖音号");
                self.selected_user = None;
                self.user_videos.clear();
                self.user_has_more = false;
                self.user_cursor = 0;
                let encoded = douyin::encode_query_component(kw);
                let url = format!(
                    "https://www.douyin.com/aweme/v1/web/discover/search/?keyword={encoded}&search_channel=aweme_user_web&device_platform=webapp&aid=6383&channel=channel_pc_web"
                );
                let json = request_json(
                    &url,
                    &[
                        ("User-Agent", DESKTOP_UA),
                        ("Referer", "https://www.douyin.com/"),
                    ],
                    proxy.as_deref(),
                    cookie.as_deref(),
                    20,
                )?;
                match douyin::parse_user_search_json(&json) {
                    Ok(users) => {
                        ensure!(!users.is_empty(), "未找到匹配的抖音创作者");
                        self.notice = format!("找到 {} 位创作者", users.len());
                        self.douyin_users = users;
                    }
                    Err(DouyinApiError::AuthRequired(msg)) => {
                        self.auth.state = AuthState::Expired;
                        self.auth.hint = msg.clone();
                        bail!("{msg}");
                    }
                    Err(DouyinApiError::Message(msg)) => bail!("{msg}"),
                }
            }
            Op::LoadDouyinUserPosts {
                sec_uid,
                cursor,
                append,
            } => {
                ensure!(!sec_uid.trim().is_empty(), "创作者标识无效");
                if !append {
                    if let Some(u) = self.douyin_users.iter().find(|u| u.sec_uid == sec_uid) {
                        self.selected_user = Some(u.clone());
                    }
                    self.user_videos.clear();
                    self.user_has_more = false;
                    self.user_cursor = 0;
                }
                let url = format!(
                    "https://www.douyin.com/aweme/v1/web/aweme/post/?device_platform=webapp&aid=6383&channel=channel_pc_web&sec_user_id={}&count=18&max_cursor={cursor}",
                    sec_uid.trim()
                );
                let json = request_json(
                    &url,
                    &[
                        ("User-Agent", DESKTOP_UA),
                        ("Referer", "https://www.douyin.com/"),
                    ],
                    proxy.as_deref(),
                    cookie.as_deref(),
                    20,
                )?;
                match douyin::parse_user_posts_json(&json, &sec_uid) {
                    Ok(page) => {
                        if let Some(u) = page.user {
                            if self.selected_user.is_none() {
                                self.selected_user = Some(u);
                            }
                        }
                        if append {
                            let (merged, has_more, next_cur) = douyin::merge_paginated_videos(
                                &self.user_videos,
                                page.videos,
                                cursor,
                                page.max_cursor,
                                page.has_more,
                            );
                            let added = merged.len().saturating_sub(self.user_videos.len());
                            self.user_videos = merged;
                            self.user_has_more = has_more;
                            self.user_cursor = next_cur;
                            self.notice = if added > 0 {
                                format!("已追加 {added} 条作品，共 {} 条", self.user_videos.len())
                            } else {
                                "没有更多新作品".into()
                            };
                        } else {
                            let (merged, has_more, next_cur) = douyin::merge_paginated_videos(
                                &[],
                                page.videos,
                                -1,
                                page.max_cursor,
                                page.has_more,
                            );
                            self.user_videos = merged;
                            self.user_has_more = has_more;
                            self.user_cursor = next_cur;
                            self.notice = format!("已加载 {} 条作者作品", self.user_videos.len());
                        }
                    }
                    Err(DouyinApiError::AuthRequired(msg)) => {
                        self.auth.state = AuthState::Expired;
                        self.auth.hint = msg.clone();
                        bail!("{msg}");
                    }
                    Err(DouyinApiError::Message(msg)) => bail!("{msg}"),
                }
            }
            Op::ClearDouyinUserSelection => {
                self.selected_user = None;
                self.user_videos.clear();
                self.user_has_more = false;
                self.user_cursor = 0;
            }
            Op::ParseBili { input } => {
                let info = self.parse_bili_input(&input, proxy.as_deref())?;
                self.notice = format!("解析成功：{}（共 {} 集）", info.title, info.pages.len());
                self.bili_info = Some(info);
            }
            Op::ClearBili => {
                self.bili_info = None;
            }
            Op::EnqueueDouyin { items } => {
                ensure!(!items.is_empty(), "请至少勾选一个要下载的抖音作品");
                let dir = prefs.downloads_dir();
                let mut count = 0usize;
                for item in items {
                    let qtag = if item.quality_label.is_empty() {
                        String::new()
                    } else {
                        let head = item.quality_label.split(' ').next().unwrap_or("");
                        if head.is_empty() {
                            String::new()
                        } else {
                            format!(" [{head}]")
                        }
                    };
                    let base = if item.title.trim().is_empty() {
                        format!("douyin_{}", item.aweme_id)
                    } else {
                        item.title.clone()
                    };
                    let filename = format!("{}.mp4", sanitize_filename(&format!("{base}{qtag}")));
                    let task_id = format!(
                        "dl_dy_{}_{:06x}",
                        dj_catalog::now(),
                        rand::random::<u32>() & 0xff_ffff
                    );
                    self.queue.enqueue(JobSpec {
                        task_id,
                        platform: Platform::Douyin,
                        title: item.title,
                        author: item.author_name,
                        quality: item.quality_label,
                        filename,
                        download_dir: dir.clone(),
                        proxy: proxy.clone(),
                        douyin_cookie: cookie.clone(),
                        ffmpeg: None,
                        allow_loopback_http: false,
                        source: JobSource::Douyin {
                            aweme_id: item.aweme_id,
                            url: item.url,
                        },
                    })?;
                    count += 1;
                }
                self.notice = format!("已提交 {count} 个抖音下载任务");
            }
            Op::EnqueueBili {
                bvid,
                title,
                author,
                quality,
                pages,
            } => {
                ensure!(!pages.is_empty(), "请至少选择一个 B 站分集");
                let dir = prefs.downloads_dir();
                let ffmpeg = prefs.verified_ffmpeg().map(|(p, _)| p);
                let multi = pages.len() > 1;
                let qlabel = bilibili::quality_label(quality);
                let mut count = 0usize;
                for page in pages {
                    let b_page = bilibili::BiliPage {
                        cid: page.cid,
                        page: page.page,
                        part: page.part,
                        duration: 0,
                    };
                    let filename = bilibili::format_bili_filename(&title, &b_page, multi, &qlabel);
                    let task_id = format!(
                        "dl_bili_{}_{:06x}",
                        dj_catalog::now(),
                        rand::random::<u32>() & 0xff_ffff
                    );
                    self.queue.enqueue(JobSpec {
                        task_id,
                        platform: Platform::Bilibili,
                        title: if multi {
                            format!("{title} - P{} {}", b_page.page, b_page.part)
                        } else {
                            title.clone()
                        },
                        author: author.clone(),
                        quality: qlabel.clone(),
                        filename,
                        download_dir: dir.clone(),
                        proxy: proxy.clone(),
                        douyin_cookie: None,
                        ffmpeg: ffmpeg.clone(),
                        allow_loopback_http: false,
                        source: JobSource::Bilibili {
                            bvid: bvid.clone(),
                            cid: b_page.cid,
                            qn: quality,
                            direct_urls: Vec::new(),
                            audio_urls: Vec::new(),
                        },
                    })?;
                    count += 1;
                }
                self.notice = format!("已提交 {count} 个 B 站下载任务");
            }
            Op::CancelTask { task_id } => {
                self.queue.cancel(&task_id)?;
                self.notice = "已请求取消下载任务".into();
            }
            Op::RetryTask { task_id } => {
                let ff = prefs.verified_ffmpeg().map(|(p, _)| p);
                self.queue
                    .retry(&task_id, prefs.downloads_dir(), proxy, ff, cookie)?;
                self.notice = "已重新加入下载队列".into();
            }
            Op::ClearTasks { only_finished } => {
                self.queue.clear(only_finished);
                self.notice = if only_finished {
                    "已清理已完成任务".into()
                } else {
                    "已清空下载监控列表".into()
                };
            }
        }
        Ok(self.view(prefs))
    }

    fn parse_douyin_input(
        &self,
        raw_input: &str,
        proxy: Option<&str>,
        cookie: Option<&str>,
    ) -> Result<DouyinParseResult> {
        let extracted = douyin::extract_url_from_text(raw_input);
        let mut resolved = extracted.clone();
        if douyin::needs_redirect_resolution(&extracted) {
            if let Ok(resp) = request_bytes(
                &extracted,
                &[("User-Agent", MOBILE_UA)],
                proxy,
                None,
                20,
                false,
            ) {
                let html = String::from_utf8_lossy(&resp.body);
                if let Some(target) =
                    douyin::extract_redirect_target(resp.location.as_deref(), &html)
                {
                    resolved = target;
                } else if !resp.final_url.is_empty() {
                    resolved = resp.final_url;
                }
            }
        }

        match douyin::classify_input(raw_input, &resolved)? {
            DouyinInput::Zhuanti { id, .. } => {
                let url = format!("https://m.douyin.com/zhuanti/{id}");
                let resp =
                    request_bytes(&url, &[("User-Agent", MOBILE_UA)], proxy, None, 20, false)?;
                let html = String::from_utf8_lossy(&resp.body);
                douyin::parse_zhuanti_html(&html, &id)
            }
            DouyinInput::Mix { id, .. } => self.fetch_douyin_collection(&id, proxy, cookie),
            DouyinInput::Video {
                aweme_id, mix_id, ..
            } => {
                if let Some(mid) = mix_id.filter(|_| raw_input.contains("合集")) {
                    if let Ok(res) = self.fetch_douyin_collection(&mid, proxy, cookie) {
                        return Ok(res);
                    }
                }
                let item = self.fetch_douyin_video(&aweme_id, proxy, cookie)?;
                Ok(DouyinParseResult {
                    kind: DouyinResultKind::Video,
                    title: item.title.clone(),
                    items: vec![item],
                })
            }
            DouyinInput::User { sec_uid, .. } => {
                let url = format!(
                    "https://www.douyin.com/aweme/v1/web/aweme/post/?device_platform=webapp&aid=6383&channel=channel_pc_web&sec_user_id={sec_uid}&count=18&max_cursor=0"
                );
                let json = request_json(
                    &url,
                    &[
                        ("User-Agent", DESKTOP_UA),
                        ("Referer", "https://www.douyin.com/"),
                    ],
                    proxy,
                    cookie,
                    20,
                )?;
                let page = douyin::parse_user_posts_json(&json, &sec_uid)
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
                ensure!(
                    !page.videos.is_empty(),
                    "该作者主页暂无可解析作品，可能需要授权"
                );
                Ok(DouyinParseResult {
                    kind: DouyinResultKind::User,
                    title: page
                        .user
                        .map(|u| format!("{} 的作品", u.nickname))
                        .unwrap_or_else(|| "作者主页".into()),
                    items: page.videos,
                })
            }
        }
    }

    fn fetch_douyin_video(
        &self,
        aweme_id: &str,
        proxy: Option<&str>,
        cookie: Option<&str>,
    ) -> Result<DouyinVideoItem> {
        let api_url = format!(
            "https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id={aweme_id}&device_platform=webapp&aid=6383&channel=channel_pc_web"
        );
        if let Ok(json) = request_json(
            &api_url,
            &[
                ("User-Agent", DESKTOP_UA),
                ("Referer", "https://www.douyin.com/"),
            ],
            proxy,
            cookie,
            20,
        ) {
            if let Ok(item) = douyin::parse_video_detail_json(&json) {
                return Ok(item);
            }
        }
        let share_url = format!("https://m.douyin.com/share/video/{aweme_id}");
        if let Ok(resp) = request_bytes(
            &share_url,
            &[("User-Agent", MOBILE_UA)],
            proxy,
            None,
            20,
            false,
        ) {
            let html = String::from_utf8_lossy(&resp.body);
            if let Ok(item) = douyin::parse_mobile_share_html(&html, aweme_id) {
                return Ok(item);
            }
        }
        bail!("未能解析抖音视频 ({aweme_id})，可能已被作者删除或需要登录授权")
    }

    fn fetch_douyin_collection(
        &self,
        mix_id: &str,
        proxy: Option<&str>,
        cookie: Option<&str>,
    ) -> Result<DouyinParseResult> {
        let api_url = format!(
            "https://www.douyin.com/aweme/v1/web/mix/aweme/?mix_id={mix_id}&cursor=0&count=30&device_platform=webapp&aid=6383"
        );
        if let Ok(json) = request_json(
            &api_url,
            &[
                ("User-Agent", DESKTOP_UA),
                ("Referer", "https://www.douyin.com/"),
            ],
            proxy,
            cookie,
            20,
        ) {
            if let Ok(res) = douyin::parse_collection_json(&json, mix_id) {
                return Ok(res);
            }
        }
        let page_url = format!("https://www.douyin.com/collection/{mix_id}");
        let resp = request_bytes(
            &page_url,
            &[
                ("User-Agent", DESKTOP_UA),
                ("Referer", "https://www.douyin.com/"),
            ],
            proxy,
            cookie,
            20,
            false,
        )?;
        let html = String::from_utf8_lossy(&resp.body);
        douyin::parse_collection_html(&html, mix_id)
    }

    fn parse_bili_input(
        &self,
        input: &str,
        proxy: Option<&str>,
    ) -> Result<bilibili::BiliVideoInfo> {
        let id = bilibili::extract_bili_id(input).context("未能识别 B 站链接、BV 号或 AV 号")?;
        let query = match id {
            BiliId::Bvid(bv) => format!("bvid={bv}"),
            BiliId::Aid(av) => format!("aid={av}"),
            BiliId::ShortUrl(short) => {
                let resp = request_bytes(
                    &short,
                    &[("User-Agent", BILI_UA), ("Referer", BILI_REFERER)],
                    proxy,
                    None,
                    20,
                    false,
                )?;
                let html = String::from_utf8_lossy(&resp.body);
                let bv = bilibili::extract_bvid_from_redirect(
                    resp.location.as_deref().or(Some(resp.final_url.as_str())),
                    &html,
                )
                .context("短链未解析出有效的 BV 号")?;
                format!("bvid={bv}")
            }
        };
        let api_url = format!("https://api.bilibili.com/x/web-interface/view?{query}");
        let json = request_json(
            &api_url,
            &[("User-Agent", BILI_UA), ("Referer", BILI_REFERER)],
            proxy,
            None,
            20,
        )?;
        bilibili::parse_view_json(&json)
    }
}

pub mod player;
pub mod store;
pub mod stream;
#[cfg(test)]
mod tests;
pub mod thumb;
pub mod transfer;

use self::{
    player::VideoPlayer, store::ProfileRecord, stream::StreamServer, thumb::ThumbPool,
    transfer::TransferManager,
};
use anyhow::{ensure, Context, Result};
use dj_smb2::{
    guard::{join_display_path, samba_relative_path, to_display_path},
    SmbClient, SmbConfig, SmbEntry,
};
use dj_studio::samba::{ConnStatus, Op, SambaEntry, SambaProfileDraft, VideoInfo, View};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

struct ActiveConn {
    client: SmbClient,
    cfg: SmbConfig,
}

pub struct Service {
    root: PathBuf,
    profiles: Vec<ProfileRecord>,
    active_profile_id: Option<String>,
    conn_status: ConnStatus,
    current_path: String,
    dir_gen: u64,
    entries: Vec<SambaEntry>,
    clients: HashMap<String, ActiveConn>,
    stream: Arc<StreamServer>,
    thumbs: ThumbPool,
    transfers: TransferManager,
    player: VideoPlayer,
    test_report: Option<(bool, String)>,
    text_preview: Option<dj_studio::samba::TextPreview>,
    image_preview: Option<dj_studio::samba::ImagePreview>,
    video_info: Option<VideoInfo>,
    notice: String,
}

impl Service {
    pub fn new(root: &Path) -> Self {
        let profiles = store::load_profiles(root).unwrap_or_default();
        let stream = Arc::new(StreamServer::new());
        let thumbs = ThumbPool::new(root, stream.clone());
        Self {
            root: root.to_path_buf(),
            profiles,
            active_profile_id: None,
            conn_status: ConnStatus::Disconnected,
            current_path: String::new(),
            dir_gen: 0,
            entries: Vec::new(),
            clients: HashMap::new(),
            stream,
            thumbs,
            transfers: TransferManager::new(),
            player: VideoPlayer::new(),
            test_report: None,
            text_preview: None,
            image_preview: None,
            video_info: None,
            notice: String::new(),
        }
    }

    pub fn attach_pipe(&self, pipe: crate::progress::Pipe) {
        self.thumbs.attach_pipe(pipe.clone());
        self.transfers.attach_pipe(pipe.clone());
        self.player.attach_pipe(pipe);
    }

    pub fn shutdown(&mut self) {
        self.player.stop();
        self.thumbs.shutdown();
        self.transfers.shutdown();
        self.stream.shutdown();
        self.clients.clear();
    }

    fn reload_profiles(&mut self) -> Result<()> {
        self.profiles = store::load_profiles(&self.root)?;
        Ok(())
    }

    fn profile_cfg(&self, id: &str) -> Result<SmbConfig> {
        let rec = self
            .profiles
            .iter()
            .find(|p| p.id == id)
            .context("未找到指定 Samba 连接档案")?;
        Ok(rec.to_smb_config())
    }

    fn with_client<T>(
        &mut self,
        profile_id: &str,
        mut f: impl FnMut(&mut SmbClient) -> std::result::Result<T, dj_smb2::SmbError>,
    ) -> Result<T> {
        let cfg = self.profile_cfg(profile_id)?;
        if !self.clients.contains_key(profile_id) {
            let client = SmbClient::connect(&cfg).map_err(|e| anyhow::anyhow!("{e}"))?;
            self.clients.insert(
                profile_id.to_string(),
                ActiveConn {
                    client,
                    cfg: cfg.clone(),
                },
            );
        }
        let first = {
            let conn = self.clients.get_mut(profile_id).unwrap();
            f(&mut conn.client)
        };
        match first {
            Ok(v) => Ok(v),
            Err(dj_smb2::SmbError::Network(_)) => {
                // Reconnect once if idle socket dropped.
                self.clients.remove(profile_id);
                let mut client = SmbClient::connect(&cfg).map_err(|e| anyhow::anyhow!("{e}"))?;
                let res = f(&mut client).map_err(|e| anyhow::anyhow!("{e}"))?;
                self.clients
                    .insert(profile_id.to_string(), ActiveConn { client, cfg });
                Ok(res)
            }
            Err(e) => Err(anyhow::anyhow!("{e}")),
        }
    }

    fn map_entries(list: Vec<SmbEntry>) -> Vec<SambaEntry> {
        list.into_iter()
            .map(|e| SambaEntry {
                name: e.name,
                path: e.path,
                is_dir: e.is_dir,
                size: e.size,
                mtime_ms: e.mtime_ms,
                ext: e.extension,
            })
            .collect()
    }

    pub fn view(&self, prefs: &crate::prefs::Service) -> View {
        View {
            profiles: self.profiles.iter().map(ProfileRecord::to_public).collect(),
            active_profile_id: self.active_profile_id.clone(),
            conn_status: self.conn_status.clone(),
            current_path: self.current_path.clone(),
            dir_gen: self.dir_gen,
            entries: self.entries.clone(),
            transfers: self.transfers.list(),
            test_report: self.test_report.clone(),
            text_preview: self.text_preview.clone(),
            image_preview: self.image_preview.clone(),
            video_info: self.video_info.clone(),
            download_dir: prefs.downloads_dir().display().to_string(),
            notice: self.notice.clone(),
        }
    }

    pub fn handle(&mut self, op: Op, prefs: &crate::prefs::Service) -> Result<View> {
        self.notice.clear();
        match op {
            Op::Refresh => {
                self.reload_profiles()?;
            }
            Op::SaveProfile { id, name, config } => {
                if let Some(ref existing) = id {
                    self.clients.remove(existing);
                    self.stream.revoke_profile(existing);
                }
                let (list, saved) = store::upsert_profile(&self.root, id, name, config)?;
                self.profiles = list;
                self.test_report = None;
                self.notice = format!("已保存连接档案「{}」", saved.name);
            }
            Op::DeleteProfile { id } => {
                self.clients.remove(&id);
                self.stream.revoke_profile(&id);
                self.profiles = store::delete_profile(&self.root, &id)?;
                if self.active_profile_id.as_deref() == Some(id.as_str()) {
                    self.player.stop();
                    self.active_profile_id = None;
                    self.conn_status = ConnStatus::Disconnected;
                    self.current_path.clear();
                    self.entries.clear();
                    self.dir_gen += 1;
                    self.thumbs.cancel_below(self.dir_gen);
                    self.text_preview = None;
                    self.image_preview = None;
                    self.video_info = None;
                }
                self.notice = "已删除连接档案".into();
            }
            Op::TestConnection { id, config } => {
                self.reload_profiles()?;
                let report = self.test_connection_impl(id.as_deref(), &config);
                self.notice = report.1.clone();
                self.test_report = Some(report);
            }
            Op::Connect { id } => {
                self.reload_profiles()?;
                let cfg = self.profile_cfg(&id)?;
                let base_rel = samba_relative_path(&cfg.base_path)?;
                let base_display = to_display_path(&base_rel);

                self.clients.remove(&id);
                self.player.stop();
                self.text_preview = None;
                self.image_preview = None;
                self.video_info = None;

                let mut client = match SmbClient::connect(&cfg) {
                    Ok(c) => c,
                    Err(e) => {
                        let msg = e.user_message();
                        self.conn_status = ConnStatus::Error(msg.clone());
                        anyhow::bail!("{msg}");
                    }
                };
                let listed = match client.list_directory(&base_rel) {
                    Ok(items) => items,
                    Err(e) => {
                        let msg = e.user_message();
                        self.conn_status = ConnStatus::Error(msg.clone());
                        anyhow::bail!("{msg}");
                    }
                };
                self.clients.insert(id.clone(), ActiveConn { client, cfg });
                self.profiles = store::mark_connected(&self.root, &id)?;
                self.active_profile_id = Some(id);
                self.conn_status = ConnStatus::Connected;
                self.current_path = base_display;
                self.dir_gen += 1;
                self.thumbs.cancel_below(self.dir_gen);
                self.entries = Self::map_entries(listed);
                self.notice = if self.current_path.is_empty() {
                    format!("已连接，根目录共 {} 项", self.entries.len())
                } else {
                    format!(
                        "已连接至 /{}（共 {} 项）",
                        self.current_path,
                        self.entries.len()
                    )
                };
            }
            Op::Disconnect { id } => {
                self.clients.remove(&id);
                self.stream.revoke_profile(&id);
                if self.active_profile_id.as_deref() == Some(id.as_str()) {
                    self.player.stop();
                    self.active_profile_id = None;
                    self.conn_status = ConnStatus::Disconnected;
                    self.current_path.clear();
                    self.entries.clear();
                    self.dir_gen += 1;
                    self.thumbs.cancel_below(self.dir_gen);
                    self.text_preview = None;
                    self.image_preview = None;
                    self.video_info = None;
                }
                self.notice = "已断开连接并撤销当前会话的串流授权".into();
            }
            Op::ListDir {
                profile_id,
                path,
                dir_gen,
            } => {
                let norm = samba_relative_path(&path)?;
                let display = to_display_path(&norm);
                let list = self.with_client(&profile_id, |c| c.list_directory(&norm))?;
                self.dir_gen = dir_gen.max(self.dir_gen + 1);
                self.thumbs.cancel_below(self.dir_gen);
                self.current_path = display;
                self.entries = Self::map_entries(list);
            }
            Op::CreateDir {
                profile_id,
                parent_path,
                name,
            } => {
                let target_display = join_display_path(&parent_path, &name)?;
                let target_smb = samba_relative_path(&target_display)?;
                self.with_client(&profile_id, |c| c.create_directory(&target_smb))?;
                let cur = samba_relative_path(&self.current_path)?;
                let list = self.with_client(&profile_id, |c| c.list_directory(&cur))?;
                self.entries = Self::map_entries(list);
                self.notice = format!("已创建文件夹「{}」", name.trim());
            }
            Op::RenameItem {
                profile_id,
                old_path,
                new_name,
            } => {
                let old_smb = samba_relative_path(&old_path)?;
                let parent = old_path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
                let new_display = join_display_path(parent, &new_name)?;
                let new_smb = samba_relative_path(&new_display)?;
                self.with_client(&profile_id, |c| c.rename(&old_smb, &new_smb))?;
                let cur = samba_relative_path(&self.current_path)?;
                let list = self.with_client(&profile_id, |c| c.list_directory(&cur))?;
                self.entries = Self::map_entries(list);
                self.notice = format!("已重命名为「{}」", new_name.trim());
            }
            Op::DeleteItem {
                profile_id,
                path,
                is_dir,
            } => {
                let norm = samba_relative_path(&path)?;
                self.with_client(&profile_id, |c| c.delete_item(&norm, is_dir))?;
                let cur = samba_relative_path(&self.current_path)?;
                let list = self.with_client(&profile_id, |c| c.list_directory(&cur))?;
                self.entries = Self::map_entries(list);
                self.notice = "删除成功".into();
            }
            Op::RequestThumbnails {
                profile_id,
                dir_gen,
                items,
            } => {
                let cfg = self.profile_cfg(&profile_id)?;
                let ff = prefs.verified_ffmpeg().map(|(p, _)| p);
                self.thumbs.enqueue(profile_id, cfg, dir_gen, items, ff);
            }
            Op::CancelThumbnails { dir_gen } => {
                self.thumbs.cancel_below(dir_gen);
            }
            Op::PreviewText { profile_id, path } => {
                let norm = samba_relative_path(&path)?;
                let preview = self.with_client(&profile_id, |c| {
                    player::preview_text(c, &norm)
                        .map_err(|e| dj_smb2::SmbError::Network(e.to_string()))
                })?;
                self.text_preview = Some(preview);
                self.image_preview = None;
            }
            Op::PreviewImage { profile_id, path } => {
                let norm = samba_relative_path(&path)?;
                let preview = self.with_client(&profile_id, |c| {
                    player::preview_image(c, &norm)
                        .map_err(|e| dj_smb2::SmbError::Network(e.to_string()))
                })?;
                self.image_preview = Some(preview);
                self.text_preview = None;
            }
            Op::OpenVideo { profile_id, path } => {
                let cfg = self.profile_cfg(&profile_id)?;
                let norm = samba_relative_path(&path)?;
                ensure!(!norm.is_empty(), "视频路径无效");
                let stream_url = self.stream.issue_url(&profile_id, &path, cfg)?;
                let ff = prefs.verified_ffmpeg().map(|(p, _)| p);
                let (duration_secs, width, height) = if let Some(ref ffp) = ff {
                    player::probe_video_stream(ffp, &stream_url)
                } else {
                    (0.0, 0, 0)
                };
                let session_id = self.player.next_session_id();
                let name = Path::new(&path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&path)
                    .to_string();
                let can_play = ff.is_some();
                let note = if can_play {
                    "已通过本机 HTTP Range 串流服务端就绪，支持进度跳转播放".into()
                } else {
                    "未检测到 FFmpeg，窗口内解码播放不可用；可复制串流地址到 PotPlayer / VLC 播放或直接下载".into()
                };
                self.video_info = Some(VideoInfo {
                    session_id,
                    profile_id,
                    name,
                    path,
                    stream_url,
                    duration_secs,
                    width,
                    height,
                    ffmpeg_available: can_play,
                    can_play,
                    note,
                });
            }
            Op::VideoPlay {
                profile_id,
                path,
                position_secs,
                session_id,
            } => {
                let cfg = self.profile_cfg(&profile_id)?;
                let url = self.stream.issue_url(&profile_id, &path, cfg)?;
                let ff = prefs.verified_ffmpeg().map(|(p, _)| p);
                let dur = self
                    .video_info
                    .as_ref()
                    .map(|v| v.duration_secs)
                    .unwrap_or(0.0);
                self.player
                    .play(ff.as_deref(), &url, position_secs, dur, session_id)?;
                if let Some(info) = self.video_info.as_mut() {
                    info.stream_url = url;
                    info.session_id = session_id;
                }
            }
            Op::VideoPause { .. } | Op::VideoStop { .. } => {
                self.player.stop();
                if matches!(op, Op::VideoStop { .. }) {
                    self.video_info = None;
                }
            }
            Op::RevokeStreams { profile_id } => {
                self.player.stop();
                self.stream.revoke_profile(&profile_id);
                self.video_info = None;
                self.notice = "已撤销当前连接的全部串流授权，旧串流链接已失效".into();
            }
            Op::OpenExternalStream { url } => {
                crate::prefs::platform::open_validated_url(&url)?;
                self.notice = "已调用系统默认播放器打开串流地址".into();
            }
            Op::StartDownload {
                profile_id,
                remote_path,
                save_path,
            } => {
                let cfg = self.profile_cfg(&profile_id)?;
                self.transfers.start_download(
                    profile_id,
                    cfg,
                    remote_path,
                    save_path,
                    prefs.downloads_dir(),
                )?;
                self.notice = "已加入流式下载队列".into();
            }
            Op::StartUpload {
                profile_id,
                local_path,
                remote_dir,
                overwrite,
            } => {
                let cfg = self.profile_cfg(&profile_id)?;
                self.transfers
                    .start_upload(profile_id, cfg, local_path, remote_dir, overwrite)?;
                self.notice = "已加入流式上传队列".into();
            }
            Op::CancelTransfer { task_id } => {
                self.transfers.cancel(&task_id)?;
                self.notice = "已取消传输任务".into();
            }
            Op::ClearFinishedTransfers => {
                self.transfers.clear_finished();
                self.notice = "已清理已完成传输记录".into();
            }
            Op::OpenDownloadDir => {
                prefs.open_downloads_dir()?;
                self.notice = "已打开下载目录".into();
            }
        }
        Ok(self.view(prefs))
    }

    fn test_connection_impl(&self, id: Option<&str>, draft: &SambaProfileDraft) -> (bool, String) {
        let cfg = match store::resolve_draft_config(&self.profiles, id, draft) {
            Ok(c) => c,
            Err(e) => return (false, e.to_string()),
        };
        let base_rel = match samba_relative_path(&cfg.base_path) {
            Ok(p) => p,
            Err(e) => return (false, e.to_string()),
        };
        match SmbClient::connect(&cfg) {
            Ok(mut client) => match client.list_directory(&base_rel) {
                Ok(items) => (
                    true,
                    format!(
                        "连接测试成功！{}:{}/{} 可访问，当前目录共 {} 项。",
                        cfg.host,
                        cfg.port,
                        cfg.share,
                        items.len()
                    ),
                ),
                Err(e) => (
                    false,
                    format!("已登录共享，但无法打开起始子路径：{}", e.user_message()),
                ),
            },
            Err(e) => (false, e.user_message()),
        }
    }
}

//! Profile-scoped native settings. Only the core ever handles decrypted proxy credentials.
use anyhow::{ensure, Context, Result};
use dj_studio::prefs::{Folder, Mode, Op, Report, View, VERSION};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

mod media;
mod network;
mod package;
pub(crate) mod platform;
#[cfg(test)]
mod tests;
mod transfer;

const FILE: &str = "preferences.dat";

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    mode: Mode,
    address: String,
    user: String,
    password: String,
    workspace: Option<String>,
    downloads: Option<String>,
    media_path: String,
    media_hash: String,
    package: String,
    auto_check: bool,
    #[serde(default)]
    feed: String,
}

pub struct Service {
    root: PathBuf,
    settings: Settings,
    status: View,
    checked_feed: Option<std::time::Instant>,
}

fn report(result: Result<String>) -> Report {
    Report {
        ok: result.is_ok(),
        message: result.unwrap_or_else(|e| e.to_string()),
        checked_at: dj_catalog::now() as i64,
    }
}

fn custom_dir(root: &Path, path: &str) -> Result<PathBuf> {
    let dir = Path::new(path);
    ensure!(path.len() <= 4096, "所选路径过长");
    dj_workspace::external(dir, root)?;
    crate::studio::safe_source(&dir.join("folder-check"))?;
    platform::pin_dir(dir).context("文件夹无法访问，或包含链接、映射盘")?;
    Ok(dir.to_owned())
}

fn local_input(root: &Path, path: &str) -> Result<std::fs::File> {
    ensure!(path.len() <= 4096, "所选路径过长");
    let file = crate::session::local_file(path)?;
    let normalized = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
    ensure!(
        !normalized(file).starts_with(&format!("{}\\", normalized(root))),
        "不能从当前配置目录选择文件"
    );
    crate::session::pinned_local(file, true)?
        .pop()
        .context("未找到本地文件")
}

impl Service {
    pub fn open(root: &Path) -> Result<Self> {
        let settings: Settings = crate::vault::load(&root.join(FILE))?;
        settings.validate_network()?;
        let mut service = Self {
            root: root.to_path_buf(),
            checked_feed: None,
            settings,
            status: View {
                auto_start: platform::startup(root).ok(),
                ..Default::default()
            },
        };
        if service.settings.auto_check && !service.settings.package.is_empty() {
            service.check_update();
        }
        if service.settings.workspace.is_some() && service.workspace().is_none() {
            service.status.notice =
                "默认工作目录不可用，已回到本机文档。请在设置中重新选择。".into();
        }
        Ok(service)
    }

    pub fn proxy(&self) -> Result<Option<String>> {
        self.settings.proxy()
    }

    pub fn workspace(&self) -> Option<PathBuf> {
        custom_dir(&self.root, self.settings.workspace.as_deref()?).ok()
    }

    pub fn downloads_dir(&self) -> PathBuf {
        self.settings
            .downloads
            .as_deref()
            .and_then(|path| custom_dir(&self.root, path).ok())
            .unwrap_or_else(|| self.root.join("downloads"))
    }

    pub fn open_downloads_dir(&self) -> Result<()> {
        let dir = self.downloads_dir();
        if self.settings.downloads.is_none() {
            std::fs::create_dir_all(&dir)?;
        }
        platform::show(&dir)
    }

    pub fn verified_ffmpeg(&self) -> Option<(PathBuf, String)> {
        if !self.settings.media_path.is_empty() {
            if let Ok(summary) = media::check(&self.root, &self.settings) {
                return Some((PathBuf::from(&self.settings.media_path), summary));
            }
        }
        media::detect(&self.root)
            .ok()
            .map(|(path, hash)| (PathBuf::from(path), media::summary(&hash)))
    }

    pub fn view(&self) -> View {
        let cfg = &self.settings;
        let workspace = cfg
            .workspace
            .clone()
            .unwrap_or_else(|| self.root.join("documents").display().to_string());
        View {
            mode: cfg.mode,
            address: cfg.address.clone(),
            authenticated: !cfg.user.is_empty(),
            workspace,
            custom_workspace: cfg.workspace.is_some(),
            // Do not pass a removed folder or a newly swapped junction to a native dialog.
            downloads: cfg
                .downloads
                .as_deref()
                .filter(|path| custom_dir(&self.root, path).is_ok())
                .unwrap_or_default()
                .to_owned(),
            media_path: cfg.media_path.clone(),
            package: cfg.package.clone(),
            feed: cfg.feed.clone(),
            auto_check: cfg.auto_check,
            ..self.status.clone()
        }
    }

    /// Only used inside the parent service's authenticated, password-encrypted backup.
    pub fn export(&self) -> Result<Value> {
        Ok(serde_json::to_value(&self.settings)?)
    }

    fn decoded(&self, json: &Value) -> Result<Settings> {
        let cfg: Settings = serde_json::from_value(json.clone())
            .map_err(|_| anyhow::anyhow!("应用设置备份格式无效"))?;
        cfg.validate_network()?;
        if !cfg.feed.is_empty() {
            transfer::feed(&cfg.feed)?;
        }
        for dir in [&cfg.workspace, &cfg.downloads].into_iter().flatten() {
            custom_dir(&self.root, dir).context("备份中的工作目录或导出目录在本机不可用")?;
        }
        if !cfg.media_path.is_empty() {
            media::check(&self.root, &cfg).context("备份中的 FFmpeg 不可用或已被替换")?;
        } else {
            ensure!(cfg.media_hash.is_empty(), "FFmpeg 配置缺少路径");
        }
        if !cfg.package.is_empty() {
            package::check(&self.root, &cfg.package).context("备份中的离线包不可用")?;
        }
        Ok(cfg)
    }

    pub fn validate_import(&self, json: &Value) -> Result<()> {
        self.decoded(json).map(|_| ())
    }

    pub fn import(&mut self, json: Value) -> Result<()> {
        let next = self.decoded(&json)?;
        self.save(next)?;
        self.checked_feed = None;
        self.status = View {
            auto_start: self.status.auto_start,
            ..Default::default()
        };
        Ok(())
    }

    fn save(&mut self, next: Settings) -> Result<()> {
        next.validate_network()?;
        crate::vault::save(&self.root.join(FILE), &next)?;
        self.settings = next;
        self.status.diagnostics.clear();
        Ok(())
    }

    fn open_folder(&self, folder: Folder) -> Result<()> {
        let cfg = &self.settings;
        let dir = match folder {
            Folder::Workspace => match &cfg.workspace {
                Some(path) => custom_dir(&self.root, path)?,
                None => self.root.join("documents"),
            },
            Folder::Downloads => custom_dir(
                &self.root,
                cfg.downloads.as_deref().context("请先选择导出目录")?,
            )?,
            Folder::Media | Folder::Updates => {
                let file = if folder == Folder::Media {
                    &cfg.media_path
                } else {
                    &cfg.package
                };
                if folder != Folder::Media || !media::owned(&self.root, cfg) {
                    local_input(&self.root, file)?;
                }
                Path::new(file)
                    .parent()
                    .context("缺少文件父目录")?
                    .to_path_buf()
            }
        };
        platform::show(&dir)
    }

    fn check_update(&mut self) {
        let result = package::check(&self.root, &self.settings.package);
        if let Ok((true, message)) = &result {
            self.status.notice = message.clone();
        }
        self.status.update = Some(report(result.map(|(_, msg)| msg)));
    }

    fn diagnostics(&self) -> Vec<Report> {
        let mut checks = vec![
            report(platform::vault_probe(&self.root).context("本机加密存储读写失败")),
            report(platform::bundles()),
            report((|| {
                let _pin = platform::pin_dir(&self.root)?;
                for path in [&self.settings.workspace, &self.settings.downloads]
                    .into_iter()
                    .flatten()
                {
                    custom_dir(&self.root, path).context("自定义目录不可用或不满足隔离要求")?;
                }
                Ok("目录检查 · 当前配置和自定义目录均在本地，路径未经过链接".into())
            })()),
        ];
        if !self.settings.media_path.is_empty() {
            checks.push(report(media::check(&self.root, &self.settings)));
        }
        checks
    }

    pub fn handle(&mut self, op: Op) -> Result<View> {
        self.status.notice.clear();
        let mut next = self.settings.clone();
        match op {
            Op::Switch(_) | Op::Manual { .. } | Op::ClearProxy => {
                match op {
                    Op::Switch(mode) => next.mode = mode,
                    Op::Manual {
                        address,
                        user,
                        password,
                    } => next.manual(&address, user, password)?,
                    Op::ClearProxy => {
                        if next.mode == Mode::Manual {
                            next.mode = Mode::System;
                        }
                        next.address.clear();
                        next.user.clear();
                        next.password.clear();
                    }
                    _ => unreachable!(),
                }
                self.save(next)?;
                self.status.network = None;
                self.status.notice = "网络设置已保存，新请求将使用当前连接方式".into();
            }
            Op::TestNetwork => {
                self.status.network = Some(report(network::test(self.proxy()?.as_deref())));
            }
            Op::Workspace(path) => {
                if let Some(value) = &path {
                    custom_dir(&self.root, value)?;
                }
                next.workspace = path;
                self.save(next)?;
                self.status.notice =
                    "默认工作目录将在下次打开窗口时生效，原有文档保留在原位置".into();
            }
            Op::Downloads(path) => {
                if let Some(value) = &path {
                    custom_dir(&self.root, value)?;
                }
                next.downloads = path;
                self.save(next)?;
                self.status.notice = "导出目录已保存".into();
            }
            Op::Open(folder) => self.open_folder(folder)?,
            Op::Media(_) | Op::DetectMedia | Op::ImportMedia(_) | Op::DownloadMedia { .. } => {
                let (path, hash) = match op {
                    Op::ImportMedia(path) => {
                        let expected = media::read(&self.root, &path)?;
                        media::store(&self.root, local_input(&self.root, &path)?, Some(&expected))?
                    }
                    Op::DownloadMedia { url, sha256 } => {
                        transfer::component(&self.root, &url, &sha256, self.proxy()?.as_deref())?
                    }
                    Op::Media(Some(path)) => {
                        let hash = media::read(&self.root, &path)?;
                        (path, hash)
                    }
                    Op::DetectMedia => media::detect(&self.root)?,
                    _ => (String::new(), String::new()),
                };
                let result = (!hash.is_empty()).then(|| report(Ok(media::summary(&hash))));
                next.media_path = path;
                next.media_hash = hash;
                self.save(next)?;
                self.status.media = result;
                self.status.notice = "FFmpeg 设置已保存".into();
            }
            Op::CheckMedia => {
                self.status.media = Some(report(media::check(&self.root, &self.settings)))
            }
            Op::Package(path) => {
                let result = path
                    .as_ref()
                    .map(|p| package::check(&self.root, p))
                    .transpose()?;
                next.package = path.unwrap_or_default();
                if next.package.is_empty() {
                    next.auto_check = false;
                }
                self.save(next)?;
                self.status.update = result.map(|(_, msg)| report(Ok(msg)));
                self.status.notice = "离线包设置已保存".into();
            }
            Op::CheckUpdate => self.check_update(),
            Op::Feed(value) => {
                next.feed = value.trim().to_owned();
                if !next.feed.is_empty() {
                    transfer::feed(&next.feed)?;
                }
                self.save(next)?;
                self.checked_feed = None;
                self.status.online = None;
                self.status.available = None;
                self.status.notice = "更新源已保存，只有手动检查时才会联网".into();
            }
            Op::CheckFeed => {
                self.checked_feed = None;
                self.status.available = None;
                let outcome = transfer::check(&self.settings.feed, self.proxy()?.as_deref());
                self.status.online = Some(report(outcome.map(|(message, candidate)| {
                    self.status.available = candidate;
                    self.checked_feed = Some(std::time::Instant::now());
                    message
                })));
            }
            Op::Download(target) => {
                ensure!(
                    self.checked_feed
                        .is_some_and(|t| t.elapsed().as_secs() <= 600),
                    "清单已过期，请重新检查"
                );
                let candidate = self.status.available.as_ref().context("请先检查更高版本")?;
                let outcome =
                    transfer::download(&self.root, &target, candidate, self.proxy()?.as_deref());
                if let Ok(summary) = &outcome {
                    next.package = target;
                    self.save(next).context("下载已完成，未能记住新路径")?;
                    self.status.update = Some(report(Ok(summary.clone())));
                    self.status.available = None;
                    self.checked_feed = None;
                    self.status.notice =
                        "新便携包已保存。请核实发布者，退出托盘后再手动更换版本。".into();
                }
                self.status.online =
                    Some(report(outcome.map(|_| {
                        "版本号、包内文件与清单 SHA-256 均已核对，便携包已保存".into()
                    })));
            }
            Op::AutoCheck(on) => {
                next.auto_check = on;
                self.save(next)?;
                self.status.notice = "启动检查设置已保存".into();
            }
            Op::AutoStart(on) => {
                self.status.auto_start = Some(platform::set_startup(&self.root, on)?);
                self.status.notice = "已核对当前用户的开机启动项".into();
            }
            Op::Diagnose => {
                self.status.diagnostics = self.diagnostics();
                self.status.auto_start = platform::startup(&self.root).ok();
            }
        }
        Ok(self.view())
    }
}

//! Private desktop preferences. Replies never include proxy credentials.
use serde::{Deserialize, Serialize};

pub const VERSION: &str = "2.0.0-preview.4";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum Section {
    Network,
    Directories,
    Media,
    Updates,
    Security,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub enum Mode {
    #[default]
    System,
    Direct,
    Manual,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum Folder {
    Workspace,
    Downloads,
    Media,
    Updates,
}

#[derive(Serialize, Deserialize)]
pub enum Op {
    Switch(Mode),
    Manual {
        address: String,
        user: String,
        password: String,
    },
    ClearProxy,
    TestNetwork,
    Workspace(Option<String>),
    Downloads(Option<String>),
    Open(Folder),
    Media(Option<String>),
    ImportMedia(String),
    DownloadMedia {
        url: String,
        sha256: String,
    },
    DetectMedia,
    CheckMedia,
    Package(Option<String>),
    CheckUpdate,
    Feed(String),
    CheckFeed,
    Download(String),
    AutoCheck(bool),
    AutoStart(bool),
    Diagnose,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Report {
    pub ok: bool,
    pub message: String,
    pub checked_at: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Package {
    pub version: String,
    pub url: String,
    pub sha256: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct View {
    pub mode: Mode,
    pub address: String,
    pub authenticated: bool,
    pub network: Option<Report>,
    pub workspace: String,
    pub custom_workspace: bool,
    /// Empty delegates to the Windows save dialog's default location.
    pub downloads: String,
    pub media_path: String,
    pub media: Option<Report>,
    pub package: String,
    pub update: Option<Report>,
    pub feed: String,
    pub online: Option<Report>,
    pub available: Option<Package>,
    pub auto_check: bool,
    /// None when an isolated test profile or registry policy precludes startup registration.
    pub auto_start: Option<bool>,
    pub diagnostics: Vec<Report>,
    pub notice: String,
}

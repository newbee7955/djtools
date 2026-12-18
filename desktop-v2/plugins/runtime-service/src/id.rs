pub const ID: &str = if cfg!(feature = "knowledge") {
    "knowledge-base"
} else if cfg!(feature = "settings") {
    "settings"
} else if cfg!(feature = "downloader") {
    "video-downloader"
} else if cfg!(feature = "samba") {
    "samba-manager"
} else if cfg!(feature = "album") {
    "time-album"
} else if cfg!(feature = "tools") {
    "dev-toys"
} else if cfg!(feature = "files") {
    "file-workspace"
} else {
    "markdown-editor"
};

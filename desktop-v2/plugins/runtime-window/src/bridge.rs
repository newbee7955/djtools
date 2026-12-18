//! Narrow native view bridge. Share the existing typed navigation contract.
use anyhow::{ensure, Context, Result};
use std::{
    path::{Path, PathBuf},
    process::Command,
};
#[path = "../../runtime-service/src/vault.rs"]
mod vault;
include!("../../runtime-service/src/id.rs");
mod links {
    include!("../../runtime-service/src/links.rs");
}
pub use links::{apps, open, receive, route, Link};
pub fn title() -> String {
    let mut title = apps()
        .into_iter()
        .find(|a| a.id == ID)
        .map(|a| a.title)
        .unwrap_or_else(|| ID.into());
    if cfg!(feature = "sample") && std::env::var("DOUJIAO_VIEW_VERSION").as_deref() == Ok("2.4.1") {
        title.push_str(" · 2.4.1");
    }
    title
}

//! Inspect a local portable ZIP in place. Never unpack, launch or trust it as a signed update.
use super::*;
use semver::Version;
use std::{collections::BTreeMap, io::Read};
use zip::ZipArchive;

const MAX: u64 = 512 << 20;

pub(super) fn check(root: &Path, file: &str) -> Result<(bool, String)> {
    ensure!(
        file.to_ascii_lowercase().ends_with(".zip"),
        "请选择豆角 2.x 的便携包 ZIP"
    );
    verify(local_input(root, file)?, None)
}

pub(super) fn verify(input: std::fs::File, expected: Option<&str>) -> Result<(bool, String)> {
    let size = input.metadata()?.len();
    ensure!(size <= MAX, "便携包不能超过 512 MiB");
    let mut archive = ZipArchive::new(input).context("无法打开便携包 ZIP")?;
    ensure!((5..=128).contains(&archive.len()), "便携包文件数量异常");
    let mut entries = BTreeMap::new();
    let mut folder = String::new();
    let mut total = 0;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).context("便携包损坏或已加密")?;
        let (dir, name) = entry.name().split_once('/').context("便携包目录结构无效")?;
        if folder.is_empty() {
            ensure!(
                dir.starts_with("Doujiao2-")
                    && dir
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b)),
                "仅支持豆角 2.x 便携包"
            );
            folder = dir.into();
        }
        ensure!(
            dir == folder
                && entry.is_file()
                && !entry.is_symlink()
                && name.split('/').all(|s| !s.is_empty()
                    && !s.starts_with('.')
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b)))
                && entries.insert(name.to_owned(), i).is_none(),
            "便携包路径无效或包含重复文件"
        );
        ensure!(entry.size() <= MAX - total, "便携包解压后超过 512 MiB");
        total += entry.size();
    }
    ensure!(
        ["version.txt", "dj-core.exe", "dj-desktop.exe"]
            .iter()
            .all(|s| entries.contains_key(*s))
            && entries
                .keys()
                .any(|s| s.starts_with("bundled/") && s.ends_with(".djp")),
        "缺少豆角 2.x 版本文件、应用或离线插件"
    );
    let manifest = entries
        .remove("SHA256SUMS.txt")
        .context("缺少 SHA256SUMS.txt")?;
    let mut checksums = String::new();
    archive
        .by_index(manifest)?
        .take(65_537)
        .read_to_string(&mut checksums)
        .context("校验清单内容无效")?;
    ensure!(checksums.len() <= 65_536, "校验清单过大");
    let mut version = None;
    let mut buffer = [0; 65536];
    for line in checksums.trim_start_matches('\u{feff}').lines() {
        let (hash, name) = line.split_once("  ").context("校验清单格式无效")?;
        let name = name.replace('\\', "/");
        let index = entries
            .remove(&name)
            .context("校验清单含重复或缺失的文件")?;
        let mut entry = archive.by_index(index)?;
        let length = entry.size();
        ensure!(
            length > 0 && (name != "version.txt" || length <= 128),
            "版本文件或包内容异常"
        );
        let mut digest = Sha256::new();
        let mut count = 0;
        let mut text = Vec::new();
        loop {
            let n = entry.read(&mut buffer).context("便携包内容损坏")?;
            if n == 0 {
                break;
            }
            count += n as u64;
            ensure!(count <= length, "便携包文件大小不符");
            digest.update(&buffer[..n]);
            if name == "version.txt" {
                text.extend_from_slice(&buffer[..n]);
            }
        }
        ensure!(
            count == length && hex::encode(digest.finalize()).eq_ignore_ascii_case(hash),
            "SHA-256 校验失败，便携包内容已变化"
        );
        if name == "version.txt" {
            let value = std::str::from_utf8(&text).context("版本文件无法识别")?;
            version = Some(
                Version::parse(value.trim_start_matches('\u{feff}').trim())
                    .context("版本号无效")?,
            );
        }
    }
    ensure!(entries.is_empty(), "存在未列入校验清单的文件");
    let version = version.context("版本文件缺失")?;
    ensure!(version.major == 2, "仅支持豆角 2.x 便携包");
    if let Some(expected) = expected {
        ensure!(
            version.to_string() == expected,
            "便携包版本与在线清单不一致"
        );
    }
    let relation = version.cmp_precedence(&Version::parse(VERSION)?);
    let label = match relation {
        std::cmp::Ordering::Greater => "发现更高版本",
        std::cmp::Ordering::Equal => "与当前版本相同",
        std::cmp::Ordering::Less => "低于当前版本",
    };
    Ok((
        relation.is_gt(),
        format!(
            "{label} · v{version} · {:.1} MiB · SHA-256 与包内清单一致",
            size as f64 / 1048576.0
        ),
    ))
}

//! Explicit HTTPS requests only. No built-in endpoint, no redirect and no installer.
use super::*;
use dj_studio::prefs::Package;
use semver::Version;
use std::io::{Read, Seek, Write};

const MAX: u64 = 512 << 20;

pub(super) fn hash_ok(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn url(text: &str, suffix: &str) -> Result<()> {
    let parsed = url::Url::parse(text).map_err(|_| anyhow::anyhow!("链接格式无效"))?;
    ensure!(
        text.len() <= 2048
            && text.starts_with("https://")
            && parsed.has_host()
            && parsed.scheme() == "https"
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none()
            && !text.contains(['@', '\\', '%'])
            && !text.chars().any(|c| c.is_whitespace() || c.is_control())
            && parsed.path().to_ascii_lowercase().ends_with(suffix),
        "仅接受可信 HTTPS {suffix} 直链，请勿包含账号、查询参数或转义字符"
    );
    Ok(())
}

pub(super) fn feed(value: &str) -> Result<()> {
    url(value, ".json")?;
    ensure!(
        !value.to_ascii_lowercase().contains("/app-version.json"),
        "请使用豆角 2.x 独立的清单地址，不能使用旧版渠道"
    );
    Ok(())
}

fn get(proxy: Option<&str>, url: &str, seconds: u64) -> Result<impl Read> {
    let agent = crate::net::agent(proxy, seconds).map_err(|_| anyhow::anyhow!("代理设置无效"))?;
    let response = agent
        .get(url)
        .header("Accept-Encoding", "identity")
        .call()
        .map_err(|_| anyhow::anyhow!("请求失败，请确认网络、证书和直链是否有效"))?;
    ensure!(
        response.status().as_u16() == 200,
        "需要直接返回文件的 HTTPS 链接，不允许跳转"
    );
    Ok(response.into_body().into_reader())
}

pub(super) fn manifest(source: impl Read) -> Result<Package> {
    let mut bytes = Vec::new();
    source
        .take(16_385)
        .read_to_end(&mut bytes)
        .context("更新清单读取失败")?;
    ensure!(bytes.len() <= 16_384, "更新清单不能超过 16 KiB");
    let candidate: Package =
        serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
            .map_err(|_| anyhow::anyhow!("清单必须仅包含 version、url 和 sha256 三个字符串字段"))?;
    ensure!(
        candidate.version.len() <= 100
            && Version::parse(&candidate.version).is_ok_and(|v| v.major == 2),
        "仅支持豆角 2.x 的版本号"
    );
    url(&candidate.url, ".zip")?;
    ensure!(
        hash_ok(&candidate.sha256),
        "便携包需要 64 位十六进制 SHA-256"
    );
    Ok(candidate)
}

pub(super) fn check(address: &str, proxy: Option<&str>) -> Result<(String, Option<Package>)> {
    feed(address)?;
    let candidate = manifest(get(proxy, address, 15)?)?;
    let newer = Version::parse(&candidate.version)?
        .cmp_precedence(&Version::parse(VERSION)?)
        .is_gt();
    let label = if newer {
        "发现更高版本"
    } else {
        "此清单未提供更高版本"
    };
    Ok((
        format!("{label} · v{}", candidate.version),
        newer.then_some(candidate),
    ))
}

fn destination<'a>(root: &Path, target: &'a str) -> Result<&'a Path> {
    let path = crate::session::local_file(target)?;
    ensure!(
        path.extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("zip")),
        "请保存为 .zip 文件"
    );
    let parent = path
        .parent()
        .and_then(Path::to_str)
        .context("缺少保存目录")?;
    custom_dir(root, parent)?;
    ensure!(!path.try_exists()?, "文件已存在，请另选一个新文件名");
    Ok(path)
}

pub(super) fn save(
    root: &Path,
    target: &str,
    candidate: &Package,
    mut source: impl Read,
) -> Result<String> {
    let file = destination(root, target)?;
    let _pins = crate::session::pinned_local(file, false)?;
    let mut temp = tempfile::NamedTempFile::new_in(file.parent().context("缺少保存目录")?)?;
    let mut bytes = [0u8; 65536];
    let mut digest = Sha256::new();
    let mut size = 0u64;
    let mut last_report = 0u64;
    loop {
        crate::progress::check()?;
        let n = source
            .read(&mut bytes)
            .context("下载中断，请重新检查清单")?;
        if n == 0 {
            break;
        }
        size += n as u64;
        ensure!(size <= MAX, "下载超过 512 MiB，已取消");
        digest.update(&bytes[..n]);
        temp.write_all(&bytes[..n])?;
        if size.saturating_sub(last_report) >= (1 << 20) {
            last_report = size;
            crate::progress::report(&format!(
                "正在下载便携包 v{} · {:.1} MiB…",
                candidate.version,
                size as f64 / (1024.0 * 1024.0)
            ));
        }
    }
    ensure!(
        hex::encode(digest.finalize()).eq_ignore_ascii_case(&candidate.sha256),
        "便携包 SHA-256 与在线清单不一致，未保存文件"
    );
    temp.as_file().sync_all()?;
    let mut input = temp.as_file().try_clone()?;
    input.rewind()?;
    let (newer, summary) = package::verify(input, Some(&candidate.version))?;
    ensure!(newer, "仅可下载高于当前版本的 2.x 便携包");
    temp.persist_noclobber(file)
        .context("无法保存，请选择未被占用的新文件名")?;
    Ok(summary)
}

pub(super) fn download(
    root: &Path,
    target: &str,
    candidate: &Package,
    proxy: Option<&str>,
) -> Result<String> {
    destination(root, target)?;
    save(root, target, candidate, get(proxy, &candidate.url, 180)?)
}

pub(super) fn component(
    root: &Path,
    address: &str,
    hash: &str,
    proxy: Option<&str>,
) -> Result<(String, String)> {
    url(address, ".exe")?;
    ensure!(hash_ok(hash), "请填写 64 位十六进制 SHA-256");
    media::store(root, get(proxy, address, 180)?, Some(hash))
}

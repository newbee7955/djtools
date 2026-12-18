//! Local/S3 thumbnail cache & async streamer (`ThumbReady`, `OriginalReady`),
//! applying EXIF orientation so rotated phone photos display upright.
use super::Service;
use anyhow::{ensure, Context, Result};
use dj_studio::album::{Event, SourceKind};
use dj_time_album::{
    exif,
    fingerprint::{self, encode_b64},
    s3::{self, S3EndpointConfig},
    AlbumDb,
};
use image::ImageReader;
use std::{
    io::Cursor,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread,
};

const MAX_DECODE_BYTES: u64 = 32 * 1024 * 1024;

pub(crate) fn load_photo_bytes(
    db: &AlbumDb,
    s3_cfg: Option<&S3EndpointConfig>,
    proxy: Option<&str>,
    source_id: &str,
    rel_key: &str,
) -> Result<(Vec<u8>, bool)> {
    let srcs = db.list_sources()?;
    let src = srcs
        .into_iter()
        .find(|s| s.id == source_id)
        .context("找不到照片所属来源")?;
    match src.kind {
        SourceKind::Local => {
            let full = Path::new(&src.location).join(rel_key);
            let meta = std::fs::metadata(&full).context("本地原文件不可用，当前处于缓存浏览")?;
            ensure!(
                meta.len() <= MAX_DECODE_BYTES,
                "原图大于 32 MiB，跳过在线缩放"
            );
            Ok((std::fs::read(full)?, true))
        }
        SourceKind::S3 => {
            let cfg = s3_cfg.context("找不到对应的对象存储配置")?;
            let data = s3::get_object(cfg, proxy, rel_key, MAX_DECODE_BYTES as usize)?;
            Ok((data, false))
        }
    }
}

pub(crate) fn ensure_thumb(
    root: &Path,
    db: &AlbumDb,
    s3_cfg: Option<&S3EndpointConfig>,
    proxy: Option<&str>,
    photo_id: i64,
) -> Result<String> {
    let Some((source_id, rel_key, existing_rel)) = db.photo_thumb_rel(photo_id)? else {
        anyhow::bail!("照片不存在");
    };
    let thumb_dir = root.join("time-album").join("thumbs");
    std::fs::create_dir_all(&thumb_dir)?;
    if !existing_rel.is_empty() {
        let p = root.join("time-album").join(&existing_rel);
        if let Ok(bytes) = std::fs::read(p) {
            return Ok(encode_b64(&bytes));
        }
    }

    if exif::is_video_ext(&rel_key) {
        anyhow::bail!("视频项目不生成静态照片缩略图");
    }

    let (bytes, _) = load_photo_bytes(db, s3_cfg, proxy, &source_id, &rel_key)?;
    let ex = exif::extract_from_bytes(&bytes, &rel_key);
    let dyn_img = ImageReader::new(Cursor::new(&bytes))
        .with_guessed_format()?
        .decode()?;
    let oriented = exif::apply_orientation(dyn_img, ex.orientation);
    let fp = fingerprint::compute(
        &oriented,
        &rel_key,
        !ex.make.is_empty() || !ex.model.is_empty(),
    );
    let jpeg = fingerprint::make_thumbnail_jpeg(&oriented, 360)?;

    let rel_thumb = format!("thumbs/{photo_id}.jpg");
    std::fs::write(root.join("time-album").join(&rel_thumb), &jpeg)?;
    db.set_photo_thumb_and_fp(photo_id, &rel_thumb, Some(&fp))?;
    Ok(encode_b64(&jpeg))
}

pub(crate) fn spawn_thumb_batch(
    svc: &Service,
    requested_gen: u64,
    photo_ids: Vec<i64>,
    proxy: Option<String>,
) {
    if photo_ids.is_empty() {
        return;
    }
    let Some(sid) = svc.active_source_id.clone() else {
        return;
    };
    let db_open = AlbumDb::open(&svc.root);
    let s3_cfg = db_open
        .as_ref()
        .ok()
        .and_then(|d| svc.active_s3_for_source(d, &sid));
    drop(db_open);

    let root = svc.root.clone();
    let gen_ref: Arc<AtomicU64> = svc.source_gen.clone();
    let pipe = svc.pipe.clone();

    thread::spawn(move || {
        let Ok(db) = AlbumDb::open(&root) else {
            return;
        };
        for photo_id in photo_ids.into_iter().take(60) {
            if gen_ref.load(Ordering::Acquire) != requested_gen {
                break;
            }
            if let Ok(b64) = ensure_thumb(&root, &db, s3_cfg.as_ref(), proxy.as_deref(), photo_id) {
                if gen_ref.load(Ordering::Acquire) != requested_gen {
                    break;
                }
                Service::emit(
                    &pipe,
                    Event::ThumbReady {
                        source_id: sid.clone(),
                        photo_id,
                        b64,
                    },
                );
            }
        }
    });
}

pub(crate) fn emit_original_async(svc: &Service, photo_id: i64, proxy: Option<String>) {
    let Some(sid) = svc.active_source_id.clone() else {
        return;
    };
    let gen_now = svc.source_gen.load(Ordering::Acquire);
    let gen_ref = svc.source_gen.clone();
    let root = svc.root.clone();
    let s3_cfg = AlbumDb::open(&root)
        .ok()
        .and_then(|d| svc.active_s3_for_source(&d, &sid));
    let pipe = svc.pipe.clone();

    thread::spawn(move || {
        let Ok(db) = AlbumDb::open(&root) else {
            return;
        };
        let Ok(Some((src_id, rel_key, _))) = db.photo_thumb_rel(photo_id) else {
            return;
        };
        let Ok((bytes, _)) =
            load_photo_bytes(&db, s3_cfg.as_ref(), proxy.as_deref(), &src_id, &rel_key)
        else {
            return;
        };
        let ex = exif::extract_from_bytes(&bytes, &rel_key);
        let Ok(reader) = ImageReader::new(Cursor::new(&bytes)).with_guessed_format() else {
            return;
        };
        let Ok(dyn_img) = reader.decode() else {
            return;
        };
        let oriented = exif::apply_orientation(dyn_img, ex.orientation);
        let Ok(jpeg) = fingerprint::make_thumbnail_jpeg(&oriented, 1920) else {
            return;
        };
        if gen_ref.load(Ordering::Acquire) == gen_now {
            Service::emit(
                &pipe,
                Event::OriginalReady {
                    photo_id,
                    b64: encode_b64(&jpeg),
                },
            );
        }
    });
}

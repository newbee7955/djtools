//! Action handlers for Time Album IPC commands (AL-001..AL-047).
use super::{build_view, jobs::JobKind, S3ProfileRecord, Service};
use anyhow::{ensure, Context, Result};
use dj_studio::album::{Event, Op, PhotoFilter, SourceKind, View};
use dj_time_album::{
    exif,
    fingerprint::{self, encode_b64},
    geo, s3, AlbumDb,
};
use std::{fs::File, io::Read, path::Path, sync::atomic::Ordering, time::UNIX_EPOCH};

pub(crate) fn dispatch(
    svc: &mut Service,
    op: Op,
    ai: &mut crate::ai::Service,
    prefs: &crate::prefs::Service,
) -> Result<View> {
    let db = AlbumDb::open(&svc.root)?;
    let proxy = prefs.proxy()?;

    match op {
        Op::Refresh => {}
        Op::AddLocalSource(raw) => {
            let dir = Path::new(&raw);
            dj_workspace::external(dir, &svc.root)?;
            ensure!(dir.is_dir(), "所选本地相册目录不存在");
            let id = format!("local-{}", hex::encode(&sha2::Sha256::digest_dir(dir)));
            let name = dir
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("本地相册")
                .to_string();
            db.upsert_source(&id, SourceKind::Local, &name, &dir.to_string_lossy())?;
            switch_active(svc, &db, &id);
            let cur_gen = svc.source_gen.load(Ordering::Acquire);
            let count = scan_local_dir(&db, &id, dir, cur_gen, &svc.source_gen)?;
            svc.notice = format!("已添加并扫描「{name}」：发现 {count} 个媒体文件");
        }
        Op::RemoveSource(id) => {
            if svc.active_source_id.as_deref() == Some(&id) {
                svc.cancel_job();
                svc.source_gen.fetch_add(1, Ordering::AcqRel);
                svc.active_source_id = None;
                svc.selected_photo_id = None;
                svc.active_person_id = None;
                svc.search_results.clear();
            }
            db.remove_source(&id)?;
            let srcs = db.list_sources()?;
            if let Some(first) = srcs.first() {
                let _ = db.set_str("active_source_id", &first.id);
                svc.active_source_id = Some(first.id.clone());
            }
            svc.notice = "已移除相册来源及其索引缓存".into();
        }
        Op::SelectSource(id) => {
            ensure!(
                db.list_sources()?.iter().any(|s| s.id == id),
                "找不到该相册来源"
            );
            switch_active(svc, &db, &id);
            svc.notice = "已切换相册来源（历史后台任务已中止）".into();
        }
        Op::RescanActive { source_gen } => {
            if source_gen != svc.source_gen.load(Ordering::Acquire) {
                return build_view(svc, &db, prefs);
            }
            let sid = svc
                .active_source_id
                .clone()
                .context("请先选择一个相册来源")?;
            let src = db
                .list_sources()?
                .into_iter()
                .find(|s| s.id == sid)
                .context("来源不存在")?;
            let count = match src.kind {
                SourceKind::Local => {
                    let p = Path::new(&src.location);
                    ensure!(p.is_dir(), "本地目录当前不可访问，继续为您展示离线缓存数据");
                    scan_local_dir(&db, &sid, p, source_gen, &svc.source_gen)?
                }
                SourceKind::S3 => {
                    let cfg = svc
                        .active_s3_for_source(&db, &sid)
                        .context("对应的对象存储连接配置不存在")?;
                    scan_s3_source(
                        &db,
                        &sid,
                        &cfg,
                        proxy.as_deref(),
                        source_gen,
                        &svc.source_gen,
                    )?
                }
            };
            svc.notice = format!("重新扫描完成：当前共 {count} 个媒体文件");
        }
        Op::SaveS3Profile(draft) => {
            let existing = draft
                .id
                .as_deref()
                .and_then(|id| svc.s3_profiles.iter().find(|p| p.id == id));
            let rec = S3ProfileRecord::from_draft(&draft, existing)?;
            if let Some(pos) = svc.s3_profiles.iter().position(|p| p.id == rec.id) {
                svc.s3_profiles[pos] = rec.clone();
            } else {
                ensure!(svc.s3_profiles.len() < 64, "最多保存 64 个对象存储配置");
                svc.s3_profiles.push(rec.clone());
            }
            svc.save_profiles()?;
            svc.notice = format!("已保存对象存储连接「{}」", rec.name);
        }
        Op::DeleteS3Profile(id) => {
            let src_id = format!("s3-{id}");
            if svc.active_source_id.as_deref() == Some(&src_id) {
                svc.cancel_job();
                svc.active_source_id = None;
            }
            let _ = db.remove_source(&src_id);
            svc.s3_profiles.retain(|p| p.id != id);
            svc.save_profiles()?;
            svc.notice = "已删除对象存储配置".into();
        }
        Op::TestS3Connection(draft) => {
            let existing = draft
                .id
                .as_deref()
                .and_then(|id| svc.s3_profiles.iter().find(|p| p.id == id));
            let rec = S3ProfileRecord::from_draft(&draft, existing)?;
            let cfg = rec.to_s3_config();
            match s3::test_connection(&cfg, proxy.as_deref()) {
                Ok(msg) => {
                    svc.s3_test_report = Some((true, msg.clone()));
                    svc.notice = msg;
                }
                Err(e) => {
                    let msg = e.to_string();
                    svc.s3_test_report = Some((false, msg.clone()));
                    svc.notice = msg;
                }
            }
        }
        Op::ListS3Buckets(draft) => {
            let existing = draft
                .id
                .as_deref()
                .and_then(|id| svc.s3_profiles.iter().find(|p| p.id == id));
            let rec = S3ProfileRecord::from_draft(&draft, existing)?;
            let cfg = rec.to_s3_config();
            let buckets = s3::list_buckets(&cfg, proxy.as_deref())?;
            svc.s3_buckets = buckets.clone();
            svc.notice = format!("成功获取 {} 个存储桶", buckets.len());
        }
        Op::ConnectS3Source(profile_id) => {
            let rec = svc
                .s3_profiles
                .iter()
                .find(|p| p.id == profile_id)
                .cloned()
                .context("找不到该对象存储配置")?;
            ensure!(!rec.bucket.trim().is_empty(), "请先填写目标存储桶名称");
            let sid = format!("s3-{}", rec.id);
            let loc = format!("s3://{}", rec.id);
            db.upsert_source(&sid, SourceKind::S3, &rec.name, &loc)?;
            switch_active(svc, &db, &sid);
            let cur_gen = svc.source_gen.load(Ordering::Acquire);
            let cfg = rec.to_s3_config();
            let count =
                scan_s3_source(&db, &sid, &cfg, proxy.as_deref(), cur_gen, &svc.source_gen)?;
            svc.notice = format!("已挂载对象存储「{}」：扫描到 {count} 个媒体对象", rec.name);
        }
        Op::SetFilter(f) => {
            svc.filter = f;
        }
        Op::RequestThumbs {
            source_gen,
            photo_ids,
        } => {
            if source_gen == svc.source_gen.load(Ordering::Acquire) {
                super::thumb::spawn_thumb_batch(svc, source_gen, photo_ids, proxy);
            }
        }
        Op::OpenPhoto(photo_id) => {
            svc.selected_photo_id = Some(photo_id);
            svc.ai_answer.clear();
            super::thumb::emit_original_async(svc, photo_id, proxy);
        }
        Op::OpenPhotoOriginal(photo_id) => {
            svc.selected_photo_id = Some(photo_id);
            super::thumb::emit_original_async(svc, photo_id, proxy);
        }
        Op::ClosePhoto => {
            svc.selected_photo_id = None;
            svc.ai_answer.clear();
        }
        Op::ToggleAiConsent(on) => {
            db.set_bool("ai_consent_enabled", on)?;
            svc.notice = if on {
                "已开启时光相册智能分析与检索（仅在主动执行或分析时处理）".into()
            } else {
                "已关闭端侧及远端智能分析功能".into()
            };
        }
        Op::ToggleOsmTiles(on) => {
            db.set_bool("osm_tiles_enabled", on)?;
            svc.notice = if on {
                "已开启在线 OSM 地图瓦片底图（仅浏览地图时按需请求并缓存）".into()
            } else {
                "已切回纯离线地点与地理坐标模式".into()
            };
        }
        Op::ToggleIdleFaceScan(on) => {
            db.set_bool("idle_face_scan", on)?;
            svc.notice = if on {
                "已启用闲时人脸增量扫描".into()
            } else {
                "已暂停闲时扫描，切回手动触发".into()
            };
        }
        Op::RunBatchVision {
            source_gen,
            photo_ids,
        } => {
            ensure!(
                db.get_bool("ai_consent_enabled", false),
                "请先勾选同意开启智能识别开关"
            );
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            let s3_cfg = svc.active_s3_for_source(&db, &sid);
            if source_gen == svc.source_gen.load(Ordering::Acquire) {
                let mut done = 0usize;
                for pid in photo_ids.into_iter().take(60) {
                    if super::thumb::ensure_thumb(
                        &svc.root,
                        &db,
                        s3_cfg.as_ref(),
                        proxy.as_deref(),
                        pid,
                    )
                    .is_ok()
                    {
                        done += 1;
                    }
                }
                svc.notice = format!("已更新 {done} 张选中照片的视觉智能标签");
            }
        }
        Op::RunVisualIndex { source_gen, .. } => {
            ensure!(
                db.get_bool("ai_consent_enabled", false),
                "请先勾选同意开启智能识别开关"
            );
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            svc.spawn_job(JobKind::VisualIndex, source_gen, sid, prefs)?;
            svc.notice = "已启动后台视觉索引构建".into();
        }
        Op::PauseJob => {
            let now = !svc.job_pause.load(Ordering::Acquire);
            svc.job_pause.store(now, Ordering::Release);
            if let Some(ref mut jp) = *svc.job_progress.lock().unwrap() {
                jp.paused = now;
                Service::emit(&svc.pipe, Event::JobUpdated(jp.clone()));
            }
            svc.notice = if now {
                "后台任务已暂停，可随时继续".into()
            } else {
                "已继续执行后台任务".into()
            };
        }
        Op::CancelJob => {
            svc.cancel_job();
            svc.notice = "后台任务已取消".into();
        }
        Op::AnalyzePhotoWithAi {
            photo_id,
            selection,
            question,
        } => {
            ensure!(
                db.get_bool("ai_consent_enabled", false),
                "请先开启智能分析功能"
            );
            let model = ai
                .view()
                .chat("vision")
                .cloned()
                .context("请先在「应用设置 -> 全局 AI 服务」配置支持视觉的模型")?;
            ensure!(
                selection.as_deref() == Some(dj_studio::selection(&model).as_str()),
                "AI 模型配置已变更，请重新确认发送当前图片"
            );
            let detail = db.photo_detail(photo_id)?.context("照片不存在")?;
            let q = question
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("请简要描述这张照片的画面内容、主体对象和场景氛围（中文 1-2 句）");
            let prompt = format!(
                "照片信息：文件名 {}，拍摄于 {}，地点 {}，主色 {}。\n用户问题：{}",
                detail.card.file_name,
                detail.card.date_day,
                if detail.card.place_name.is_empty() {
                    "未知"
                } else {
                    &detail.card.place_name
                },
                detail.card.dominant_color,
                q
            );
            let answer = ai.chat("vision", &prompt)?;
            let mut tags = detail.card.smart_tags.clone();
            if !tags.iter().any(|t| t == "AI 已解读") {
                tags.push("AI 已解读".into());
            }
            db.set_photo_caption_tags(photo_id, &answer, &tags)?;
            svc.ai_answer = answer;
            svc.notice = "已完成 AI 视觉分析并保存至本地相册库".into();
        }
        Op::AddCustomTag { photo_id, tag } => {
            db.add_custom_tag(photo_id, &tag)?;
            svc.notice = format!("已添加标签「{}」", tag.trim());
        }
        Op::RemoveCustomTag { photo_id, tag } => {
            db.remove_custom_tag(photo_id, &tag)?;
            svc.notice = format!("已移除标签「{tag}」");
        }
        Op::CopyFilePath(photo_id) => {
            let path_text = resolve_photo_location(&db, photo_id)?;
            crate::ai_tools::ocr::write_clipboard_text(&path_text)?;
            svc.notice = "已复制路径到剪贴板".into();
        }
        Op::RevealInExplorer(photo_id) => {
            let detail = db.photo_detail(photo_id)?.context("照片不存在")?;
            let src = db
                .list_sources()?
                .into_iter()
                .find(|s| s.id == detail.card.source_id)
                .context("来源不存在")?;
            ensure!(
                src.kind == SourceKind::Local,
                "仅本地目录来源支持在资源管理器中定位文件"
            );
            let target = Path::new(&src.location).join(&detail.card.rel_key);
            ensure!(target.exists(), "本地原文件不存在");
            reveal_in_explorer(&target)?;
            svc.notice = "已在资源管理器中定位文件".into();
        }
        Op::RenamePhoto { photo_id, new_name } => {
            let clean = new_name.trim();
            ensure!(
                !clean.is_empty()
                    && !clean.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']),
                "新文件名包含非法字符"
            );
            let detail = db.photo_detail(photo_id)?.context("照片不存在")?;
            let src = db
                .list_sources()?
                .into_iter()
                .find(|s| s.id == detail.card.source_id)
                .context("来源不存在")?;
            ensure!(
                src.kind == SourceKind::Local,
                "对象存储来源保持只读，不支持重命名"
            );
            let old_abs = Path::new(&src.location).join(&detail.card.rel_key);
            ensure!(old_abs.is_file(), "找不到原文件");
            let parent_rel = Path::new(&detail.card.rel_key)
                .parent()
                .unwrap_or(Path::new(""));
            let new_rel_path = if parent_rel.as_os_str().is_empty() {
                Path::new(clean).to_path_buf()
            } else {
                parent_rel.join(clean)
            };
            let new_abs = Path::new(&src.location).join(&new_rel_path);
            ensure!(!new_abs.exists(), "目标目录下已存在同名文件：{clean}");
            std::fs::rename(&old_abs, &new_abs)?;
            let new_rel = new_rel_path.to_string_lossy().replace('\\', "/");
            db.rename_photo_record(photo_id, &new_rel, clean)?;
            svc.notice = format!("已重命名为 {clean}");
        }
        Op::TrashPhotos(ids) => {
            let n = ids.len();
            db.trash_photos(&ids)?;
            if svc.selected_photo_id.is_some_and(|s| ids.contains(&s)) {
                svc.selected_photo_id = None;
            }
            svc.notice = format!("已将 {n} 项移入相册回收站");
        }
        Op::RestorePhotos(ids) => {
            let n = ids.len();
            db.restore_photos(&ids)?;
            svc.notice = format!("已从回收站恢复 {n} 项");
        }
        Op::PurgePhotos(ids) => {
            let n = ids.len();
            db.purge_photos(&ids)?;
            svc.notice = format!("已彻底清理 {n} 条本地索引记录（未改动磁盘/云端源文件）");
        }
        Op::ScanFaces {
            source_gen,
            only_missing,
        } => {
            ensure!(
                dj_album_models::group_ready(&svc.root, "face"),
                "请先在「设置 -> 相册本地模型」下载或导入人脸识别模型"
            );
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            svc.spawn_job(JobKind::FaceScan { only_missing }, source_gen, sid, prefs)?;
            svc.notice = if only_missing {
                "已启动未检出人脸照片补扫任务".into()
            } else {
                "已启动全速增量人脸扫描任务".into()
            };
        }
        Op::ReclusterCachedFaces { threshold } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            let samples = db.load_face_samples(&sid)?;
            let t = threshold.clamp(0.30, 0.85);
            let groups = dj_time_album::face::cluster_auto_faces(&samples, t);
            let n = db.apply_face_clusters(&sid, groups)?;
            svc.notice = format!(
                "已使用本地缓存向量重新分组（阈值 {t:.2}），生成 {n} 个自动人物（已保留手动归属）"
            );
        }
        Op::ResetAndRescanFaces { source_gen } => {
            ensure!(
                dj_album_models::group_ready(&svc.root, "face"),
                "请先在「设置 -> 相册本地模型」下载或导入人脸识别模型"
            );
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            db.reset_auto_faces(&sid)?;
            svc.spawn_job(
                JobKind::FaceScan {
                    only_missing: false,
                },
                source_gen,
                sid,
                prefs,
            )?;
            svc.notice = "已创建旧分组备份并清空自动标记，开始重新扫描".into();
        }
        Op::RestoreClusterBackup(backup_id) => {
            svc.notice = db.restore_cluster_backup(backup_id)?;
        }
        Op::CreatePerson {
            name,
            birthday,
            is_family,
        } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            ensure!(!name.trim().is_empty(), "请输入人物名称");
            let pid = db.create_person(&sid, &name, &birthday, is_family, true)?;
            svc.active_person_id = Some(pid);
            svc.notice = format!("已创建人物「{}」", name.trim());
        }
        Op::RenamePerson { person_id, name } => {
            db.rename_person(person_id, &name)?;
            svc.notice = format!("已重命名为「{}」", name.trim());
        }
        Op::DeletePerson(person_id) => {
            if svc.active_person_id == Some(person_id) {
                svc.active_person_id = None;
            }
            db.delete_person(person_id)?;
            svc.notice = "已删除人物分组（照片保留在图库中）".into();
        }
        Op::MergePeople {
            target_id,
            source_id,
        } => {
            db.merge_people(target_id, source_id)?;
            svc.active_person_id = Some(target_id);
            svc.notice = "已合并人物及其全部关联照片".into();
        }
        Op::SplitPersonPhotos {
            from_person_id,
            photo_ids,
            new_name,
        } => {
            ensure!(!photo_ids.is_empty(), "请选择要拆出的照片");
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            let new_pid = db.create_person(&sid, &new_name, "", false, true)?;
            for pid in &photo_ids {
                db.remove_photo_from_person(*pid, from_person_id)?;
                db.assign_photo_to_person(&sid, *pid, new_pid)?;
            }
            svc.active_person_id = Some(new_pid);
            svc.notice = format!(
                "已将 {} 张照片拆出至新人物「{}」",
                photo_ids.len(),
                new_name.trim()
            );
        }
        Op::AssignPhotoToPerson {
            photo_id,
            person_id,
        } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            db.assign_photo_to_person(&sid, photo_id, person_id)?;
            svc.notice = "已关联人物到当前照片".into();
        }
        Op::AssignPhotosToPerson {
            photo_ids,
            person_id,
        } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            for pid in &photo_ids {
                db.assign_photo_to_person(&sid, *pid, person_id)?;
            }
            svc.notice = format!("已批量关联 {} 张照片", photo_ids.len());
        }
        Op::RemovePhotoFromPerson {
            photo_id,
            person_id,
        } => {
            db.remove_photo_from_person(photo_id, person_id)?;
            svc.notice = "已从该人物中移除照片关联".into();
        }
        Op::SetPersonCover {
            person_id,
            photo_id,
        } => {
            db.set_person_cover(person_id, photo_id)?;
            svc.notice = "已更新人物封面照片".into();
        }
        Op::SetPersonBirthday {
            person_id,
            birthday,
            is_family,
        } => {
            db.set_person_birthday(person_id, &birthday, is_family)?;
            svc.notice = "已更新家庭成员与生日时间轴设置".into();
        }
        Op::SelectPerson(pid) => {
            svc.active_person_id = pid;
        }
        Op::VisualSearchText {
            query,
            person_ids,
            year,
        } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            svc.search_results = db.search_visual_text(&sid, &query, &person_ids, &year)?;
            svc.notice = format!("智能搜图找到 {} 张匹配照片", svc.search_results.len());
        }
        Op::VisualSearchImage { path } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            let bytes = std::fs::read(crate::session::local_file(&path)?)?;
            let sig = fingerprint::signature_from_bytes(&bytes)?;
            svc.search_results = db.search_by_signature(&sid, &sig, None)?;
            svc.notice = format!("以图搜图找到 {} 张相似照片", svc.search_results.len());
        }
        Op::FindSimilarToPhoto(photo_id) => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            let sig = db.photo_color_sig(photo_id)?;
            ensure!(
                !sig.is_empty(),
                "该照片尚未生成视觉指纹，请先运行索引或查看缩略图"
            );
            svc.search_results = db.search_by_signature(&sid, &sig, Some(photo_id))?;
            svc.notice = format!("找到 {} 张视觉风格相近的照片", svc.search_results.len());
        }
        Op::ComputeDuplicates => {
            svc.notice = "已刷新重复与连拍照片检测结果".into();
        }
        Op::QueryGroupPhotos(person_ids) => {
            ensure!(!person_ids.is_empty(), "请至少选择 1 位人物");
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            svc.group_photos = db.query_photos(
                &sid,
                &PhotoFilter {
                    person_ids,
                    ..Default::default()
                },
            )?;
            svc.notice = format!("合照检索命中 {} 张照片", svc.group_photos.len());
        }
        Op::RunPhotoOcr { source_gen } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            svc.spawn_job(JobKind::PhotoOcr, source_gen, sid, prefs)?;
            svc.notice = "已启动后台中英文照片 OCR 识别任务".into();
        }
        Op::SearchPhotoOcr(query) => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            let q = query.trim().to_ascii_lowercase();
            let all = db.query_photos(&sid, &PhotoFilter::default())?;
            svc.ocr_hits = all
                .into_iter()
                .filter(|c| {
                    !c.ocr_text.trim().is_empty()
                        && (q.is_empty() || c.ocr_text.to_ascii_lowercase().contains(&q))
                })
                .collect();
            svc.notice = format!("文字识别检索命中 {} 张照片", svc.ocr_hits.len());
        }
        Op::BackfillMissingGps { source_gen } => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            let s3_cfg = svc.active_s3_for_source(&db, &sid);
            let rows = db.missing_gps_rows(&sid)?;
            let mut filled = 0usize;
            for (pid, key) in rows {
                if source_gen != svc.source_gen.load(Ordering::Acquire) {
                    break;
                }
                let head = read_head_bytes(&db, s3_cfg.as_ref(), proxy.as_deref(), &sid, &key);
                if let Ok(buf) = head {
                    let ex = exif::extract_from_bytes(&buf, &key);
                    if let (Some(lat), Some(lng)) = (ex.lat, ex.lng) {
                        let place = geo::nearest_place(lat, lng).unwrap_or_default();
                        db.update_photo_gps(pid, lat, lng, &place)?;
                        filled += 1;
                    }
                }
            }
            svc.notice = format!("GPS 信息补读完成：新增地理坐标 {filled} 张");
        }
        Op::RequestMapTile { z, x, y } => {
            if let Some(blob) = db.get_cached_tile(z, x, y) {
                Service::emit(
                    &svc.pipe,
                    Event::MapTileReady {
                        z,
                        x,
                        y,
                        b64: encode_b64(&blob),
                    },
                );
            } else if db.get_bool("osm_tiles_enabled", false) && z <= 14 {
                let root = svc.root.clone();
                let pipe = svc.pipe.clone();
                let p = proxy.clone();
                std::thread::spawn(move || {
                    let url = format!("https://tile.openstreetmap.org/{z}/{x}/{y}.png");
                    if let Ok(ag) = crate::net::agent(p.as_deref(), 10) {
                        if let Ok(mut rsp) = ag
                            .get(&url)
                            .header("User-Agent", "DoujiaoTimeAlbum/2.0")
                            .call()
                        {
                            let mut buf = Vec::new();
                            if rsp
                                .body_mut()
                                .as_reader()
                                .take(2 * 1024 * 1024)
                                .read_to_end(&mut buf)
                                .is_ok()
                                && buf.starts_with(b"\x89PNG\r\n\x1a\n")
                            {
                                if let Ok(d) = AlbumDb::open(&root) {
                                    let _ = d.save_cached_tile(z, x, y, &buf);
                                }
                                Service::emit(
                                    &pipe,
                                    Event::MapTileReady {
                                        z,
                                        x,
                                        y,
                                        b64: encode_b64(&buf),
                                    },
                                );
                            }
                        }
                    }
                });
            }
        }
        Op::AddLocalVideo(raw) => {
            let sid = svc
                .active_source_id
                .clone()
                .context("请先选择一个相册来源")?;
            let p = crate::session::local_file(&raw)?;
            ensure!(
                p.is_file() && exif::is_video_ext(&raw),
                "请选择有效的本地视频文件"
            );
            let mut head = vec![0u8; 64 * 1024];
            let n = File::open(p)?.read(&mut head).unwrap_or(0);
            let ex = exif::extract_from_bytes(&head[..n], &raw);
            let title = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("本地视频")
                .to_string();
            db.add_video_source(
                &sid,
                &title,
                &p.to_string_lossy(),
                ex.duration_secs.unwrap_or(0.0),
            )?;
            svc.notice = format!("已添加视频「{title}」，可点击提取关键帧索引");
        }
        Op::IndexVideo { video_id, .. } => {
            let sid = svc
                .active_source_id
                .clone()
                .context("请先选择一个相册来源")?;
            let cur_gen = svc.source_gen.load(Ordering::Acquire);
            svc.spawn_job(JobKind::VideoIndex { video_id }, cur_gen, sid, prefs)?;
            svc.notice = "已开始抽取视频关键帧并建立搜索索引".into();
        }
        Op::RemoveVideo(video_id) => {
            svc.player.stop();
            db.remove_video(video_id)?;
            svc.video_hits.clear();
            svc.notice = "已移除该视频索引记录".into();
        }
        Op::SearchVideos(query) => {
            let sid = svc.active_source_id.clone().context("请先选择相册来源")?;
            svc.video_hits = db.search_video_frames(&sid, &query, &svc.root)?;
            svc.notice = format!("视频画面检索命中 {} 个时间点", svc.video_hits.len());
        }
        Op::VideoOpen {
            video_id,
            seek_secs,
        } => {
            let (file_path, _, dur) = db.video_info(video_id)?;
            let ff = prefs.view().media_path;
            svc.player
                .open(video_id, file_path, seek_secs, dur, Some(&ff))?;
        }
        Op::VideoPlayPause => {
            svc.player.play_pause()?;
        }
        Op::VideoSeek(pos) => {
            svc.player.seek(pos)?;
        }
        Op::VideoStop => {
            svc.player.stop();
        }
    }

    build_view(svc, &db, prefs)
}

fn switch_active(svc: &mut Service, db: &AlbumDb, sid: &str) {
    svc.cancel_job();
    svc.player.stop();
    svc.source_gen.fetch_add(1, Ordering::AcqRel);
    svc.active_source_id = Some(sid.to_string());
    svc.selected_photo_id = None;
    svc.active_person_id = None;
    svc.search_results.clear();
    svc.group_photos.clear();
    svc.ocr_hits.clear();
    svc.video_hits.clear();
    let _ = db.set_str("active_source_id", sid);
}

fn read_head_bytes(
    db: &AlbumDb,
    s3_cfg: Option<&s3::S3EndpointConfig>,
    proxy: Option<&str>,
    source_id: &str,
    rel_key: &str,
) -> Result<Vec<u8>> {
    let srcs = db.list_sources()?;
    let src = srcs
        .into_iter()
        .find(|s| s.id == source_id)
        .context("来源不存在")?;
    match src.kind {
        SourceKind::Local => {
            let full = Path::new(&src.location).join(rel_key);
            let mut buf = vec![0u8; 131072];
            let n = File::open(full)?.read(&mut buf)?;
            buf.truncate(n);
            Ok(buf)
        }
        SourceKind::S3 => {
            let cfg = s3_cfg.context("缺少 S3 配置")?;
            s3::get_object_range(cfg, proxy, rel_key, 0, 131071)
        }
    }
}

trait ShaExt {
    fn digest_dir(dir: &Path) -> Vec<u8>;
}
impl ShaExt for sha2::Sha256 {
    fn digest_dir(dir: &Path) -> Vec<u8> {
        use sha2::Digest;
        let mut h = sha2::Sha256::new();
        h.update(dir.to_string_lossy().as_bytes());
        h.finalize()[..8].to_vec()
    }
}

pub(crate) fn scan_local_dir(
    db: &AlbumDb,
    source_id: &str,
    root_dir: &Path,
    expected_gen: u64,
    gen_ref: &std::sync::atomic::AtomicU64,
) -> Result<usize> {
    let mut stack = vec![root_dir.to_path_buf()];
    let mut keys = Vec::new();
    let mut count = 0usize;
    while let Some(dir) = stack.pop() {
        if gen_ref.load(Ordering::Acquire) != expected_gen {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let p = entry.path();
            if ft.is_dir() {
                stack.push(p);
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_img = exif::is_image_ext(&name);
            let is_vid = exif::is_video_ext(&name);
            if !is_img && !is_vid {
                continue;
            }
            let Ok(rel) = p.strip_prefix(root_dir) else {
                continue;
            };
            let rel_key = rel.to_string_lossy().replace('\\', "/");
            let meta = entry.metadata()?;
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let mut head = vec![0u8; 65536];
            let n = File::open(&p)
                .and_then(|mut f| f.read(&mut head))
                .unwrap_or(0);
            head.truncate(n);
            let ex = exif::extract_from_bytes(&head, &name);
            let place = match (ex.lat, ex.lng) {
                (Some(lat), Some(lng)) => geo::nearest_place(lat, lng).unwrap_or_default(),
                _ => String::new(),
            };
            db.upsert_photo_meta(
                source_id,
                &rel_key,
                &name,
                if is_img { "image" } else { "video" },
                meta.len(),
                mtime,
                &ex,
                &place,
                None,
                None,
            )?;
            keys.push(rel_key);
            count += 1;
            if count >= 8000 {
                stack.clear();
                break;
            }
        }
    }
    if gen_ref.load(Ordering::Acquire) == expected_gen {
        let _ = db.prune_missing_keys(source_id, &keys);
        db.mark_source_scanned(source_id, "")?;
    }
    Ok(count)
}

pub(crate) fn scan_s3_source(
    db: &AlbumDb,
    source_id: &str,
    cfg: &s3::S3EndpointConfig,
    proxy: Option<&str>,
    expected_gen: u64,
    gen_ref: &std::sync::atomic::AtomicU64,
) -> Result<usize> {
    let mut cursor: Option<String> = None;
    let mut keys = Vec::new();
    let mut count = 0usize;
    loop {
        if gen_ref.load(Ordering::Acquire) != expected_gen {
            break;
        }
        let page = match s3::list_objects_page(cfg, proxy, cursor.as_deref(), 200) {
            Ok(p) => p,
            Err(e) => {
                let _ = db.mark_source_scanned(source_id, &e.to_string());
                return Err(e);
            }
        };
        for obj in page.objects {
            if gen_ref.load(Ordering::Acquire) != expected_gen {
                break;
            }
            let is_img = exif::is_image_ext(&obj.key);
            let is_vid = exif::is_video_ext(&obj.key);
            if !is_img && !is_vid {
                continue;
            }
            let file_name = obj.key.rsplit('/').next().unwrap_or(&obj.key).to_string();
            let ex = if is_img {
                s3::get_object_range(cfg, proxy, &obj.key, 0, 131071)
                    .map(|b| exif::extract_from_bytes(&b, &file_name))
                    .unwrap_or_default()
            } else {
                Default::default()
            };
            let place = match (ex.lat, ex.lng) {
                (Some(lat), Some(lng)) => geo::nearest_place(lat, lng).unwrap_or_default(),
                _ => String::new(),
            };
            db.upsert_photo_meta(
                source_id,
                &obj.key,
                &file_name,
                if is_img { "image" } else { "video" },
                obj.size,
                obj.last_modified,
                &ex,
                &place,
                None,
                None,
            )?;
            keys.push(obj.key);
            count += 1;
            if count >= 4000 {
                break;
            }
        }
        cursor = page.next_token;
        if cursor.is_none() || count >= 4000 {
            break;
        }
    }
    if gen_ref.load(Ordering::Acquire) == expected_gen {
        let _ = db.prune_missing_keys(source_id, &keys);
        db.mark_source_scanned(source_id, "")?;
    }
    Ok(count)
}

fn resolve_photo_location(db: &AlbumDb, photo_id: i64) -> Result<String> {
    let detail = db.photo_detail(photo_id)?.context("照片不存在")?;
    let src = db
        .list_sources()?
        .into_iter()
        .find(|s| s.id == detail.card.source_id)
        .context("来源不存在")?;
    Ok(match src.kind {
        SourceKind::Local => Path::new(&src.location)
            .join(&detail.card.rel_key)
            .to_string_lossy()
            .into_owned(),
        SourceKind::S3 => detail.card.rel_key,
    })
}

fn reveal_in_explorer(target: &Path) -> Result<()> {
    let arg = format!("/select,\"{}\"", target.display());
    let wide_verb: Vec<u16> = "open\0".encode_utf16().collect();
    let wide_file: Vec<u16> = "explorer.exe\0".encode_utf16().collect();
    let wide_arg: Vec<u16> = arg.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let code = windows_sys::Win32::UI::Shell::ShellExecuteW(
            std::ptr::null_mut(),
            wide_verb.as_ptr(),
            wide_file.as_ptr(),
            wide_arg.as_ptr(),
            std::ptr::null(),
            1,
        ) as isize;
        ensure!(code > 32, "无法打开 Windows 资源管理器");
    }
    Ok(())
}

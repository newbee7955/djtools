//! InsightFace SCRFD (det_500m.onnx) + ArcFace (w600k_mbf.onnx) ONNX pipeline
//! sharing the single process `ort::environment::Environment` from `dj_embeddings`,
//! plus offline agglomerative face clustering.
use anyhow::{ensure, Context, Result};
use image::{imageops::FilterType, DynamicImage, GenericImageView};
use ort::{session::Session, value::Tensor};
use std::{
    path::Path,
    sync::{LazyLock, Mutex},
};

#[derive(Clone, Debug)]
pub struct DetectedFace {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub score: f32,
    pub embedding: Vec<f32>,
}

#[derive(Clone, Debug)]
pub struct FaceSample {
    pub id: i64,
    pub photo_id: i64,
    pub person_id: Option<i64>,
    pub is_manual: bool,
    pub embedding: Vec<f32>,
}

struct FaceSessions {
    root: std::path::PathBuf,
    det: Session,
    rec: Session,
}

static SESSIONS: LazyLock<Mutex<Option<FaceSessions>>> = LazyLock::new(|| Mutex::new(None));

fn with_sessions<R>(root: &Path, f: impl FnOnce(&mut FaceSessions) -> Result<R>) -> Result<R> {
    ensure!(
        dj_album_models::group_ready(root, "face"),
        "请先在「设置 -> 相册本地模型」中下载或导入人脸识别模型 (det_500m / w600k_mbf)"
    );
    let mut guard = SESSIONS
        .lock()
        .map_err(|_| anyhow::anyhow!("人脸模型会话忙"))?;
    let need_reload = guard.as_ref().is_none_or(|s| s.root != root);
    if need_reload {
        let env = dj_embeddings::environment()?;
        let det_path = dj_album_models::file_path(root, "det_500m.onnx");
        let rec_path = dj_album_models::file_path(root, "w600k_mbf.onnx");
        let threads =
            std::thread::available_parallelism().map_or(1, |n| n.get().div_ceil(2).min(4));
        let det = Session::builder(env)?
            .with_intra_threads(threads)
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .commit_from_file(&det_path)
            .context("加载 SCRFD 人脸检测模型失败")?;
        let rec = Session::builder(env)?
            .with_intra_threads(threads)
            .map_err(|e| anyhow::anyhow!("{e}"))?
            .commit_from_file(&rec_path)
            .context("加载 ArcFace 人脸特征模型失败")?;
        *guard = Some(FaceSessions {
            root: root.to_path_buf(),
            det,
            rec,
        });
    }
    f(guard.as_mut().unwrap())
}

pub fn detect_faces(root: &Path, img: &DynamicImage) -> Result<Vec<DetectedFace>> {
    with_sessions(root, |sessions| run_pipeline(sessions, img))
}

fn run_pipeline(sessions: &mut FaceSessions, img: &DynamicImage) -> Result<Vec<DetectedFace>> {
    const DET_SIZE: u32 = 640;
    let (orig_w, orig_h) = img.dimensions();
    if orig_w == 0 || orig_h == 0 {
        return Ok(Vec::new());
    }
    let scale = (DET_SIZE as f32 / orig_w as f32).min(DET_SIZE as f32 / orig_h as f32);
    let new_w = ((orig_w as f32 * scale).round() as u32).clamp(1, DET_SIZE);
    let new_h = ((orig_h as f32 * scale).round() as u32).clamp(1, DET_SIZE);
    let resized = img
        .resize_exact(new_w, new_h, FilterType::Triangle)
        .to_rgb8();

    let mut det_input = vec![0.0f32; (3 * DET_SIZE * DET_SIZE) as usize];
    let plane = (DET_SIZE * DET_SIZE) as usize;
    for y in 0..new_h as usize {
        for x in 0..new_w as usize {
            let p = resized.get_pixel(x as u32, y as u32);
            let idx = y * (DET_SIZE as usize) + x;
            det_input[idx] = (p[0] as f32 - 127.5) / 128.0;
            det_input[plane + idx] = (p[1] as f32 - 127.5) / 128.0;
            det_input[2 * plane + idx] = (p[2] as f32 - 127.5) / 128.0;
        }
    }

    let det_in_name = sessions
        .det
        .inputs()
        .first()
        .map(|i| i.name().to_owned())
        .context("SCRFD 缺少输入张量")?;
    let det_tensor =
        Tensor::from_array(([1, 3, DET_SIZE as usize, DET_SIZE as usize], det_input))?.into_dyn();
    let outputs = sessions.det.run(vec![(det_in_name, det_tensor)])?;

    let mut tensors: Vec<(Vec<i64>, Vec<f32>)> = Vec::new();
    for (_, val) in outputs.iter() {
        if let Ok((shape, slice)) = val.try_extract_tensor::<f32>() {
            tensors.push((shape.iter().copied().collect(), slice.to_vec()));
        }
    }
    let boxes = decode_scrfd(&tensors, DET_SIZE, new_w as f32, new_h as f32);
    let mut results = Vec::new();
    for b in boxes.into_iter().take(12) {
        let fx1 = ((b[0] / new_w as f32) * orig_w as f32).clamp(0.0, orig_w as f32 - 1.0);
        let fy1 = ((b[1] / new_h as f32) * orig_h as f32).clamp(0.0, orig_h as f32 - 1.0);
        let fx2 = ((b[2] / new_w as f32) * orig_w as f32).clamp(fx1 + 4.0, orig_w as f32);
        let fy2 = ((b[3] / new_h as f32) * orig_h as f32).clamp(fy1 + 4.0, orig_h as f32);

        let cw = (fx2 - fx1) as u32;
        let ch = (fy2 - fy1) as u32;
        if cw < 16 || ch < 16 {
            continue;
        }
        let crop = img
            .crop_imm(fx1 as u32, fy1 as u32, cw, ch)
            .resize_exact(112, 112, FilterType::Triangle)
            .to_rgb8();
        let mut rec_input = vec![0.0f32; 3 * 112 * 112];
        let rplane = 112 * 112;
        for y in 0..112usize {
            for x in 0..112usize {
                let p = crop.get_pixel(x as u32, y as u32);
                let idx = y * 112 + x;
                rec_input[idx] = (p[0] as f32 - 127.5) / 127.5;
                rec_input[rplane + idx] = (p[1] as f32 - 127.5) / 127.5;
                rec_input[2 * rplane + idx] = (p[2] as f32 - 127.5) / 127.5;
            }
        }
        let rec_in_name = sessions
            .rec
            .inputs()
            .first()
            .map(|i| i.name().to_owned())
            .context("ArcFace 缺少输入张量")?;
        let rec_tensor = Tensor::from_array(([1, 3, 112usize, 112usize], rec_input))?.into_dyn();
        let rec_out = sessions.rec.run(vec![(rec_in_name, rec_tensor)])?;
        let first_out = rec_out.iter().next().context("ArcFace 无输出")?;
        let (_, feat_slice) = first_out.1.try_extract_tensor::<f32>()?;
        let mut emb = feat_slice.to_vec();
        let norm = emb.iter().map(|v| v * v).sum::<f32>().sqrt();
        if norm > 1e-6 {
            for v in &mut emb {
                *v /= norm;
            }
        }
        results.push(DetectedFace {
            x: fx1 / orig_w as f32,
            y: fy1 / orig_h as f32,
            w: (fx2 - fx1) / orig_w as f32,
            h: (fy2 - fy1) / orig_h as f32,
            score: b[4],
            embedding: emb,
        });
    }
    Ok(results)
}

fn decode_scrfd(
    tensors: &[(Vec<i64>, Vec<f32>)],
    det_size: u32,
    max_x: f32,
    max_y: f32,
) -> Vec<[f32; 5]> {
    let mut candidates: Vec<[f32; 5]> = Vec::new();
    for stride in [8u32, 16, 32] {
        let cells = ((det_size / stride) * (det_size / stride) * 2) as i64;
        let score_t = tensors
            .iter()
            .find(|(s, _)| s.contains(&cells) && *s.last().unwrap_or(&0) == 1);
        let box_t = tensors
            .iter()
            .find(|(s, _)| s.contains(&cells) && *s.last().unwrap_or(&0) == 4);
        let (Some((_, scores)), Some((_, boxes))) = (score_t, box_t) else {
            continue;
        };
        let grid_w = det_size / stride;
        for idx in 0..(cells as usize) {
            let score = *scores.get(idx).unwrap_or(&0.0);
            if score < 0.50 {
                continue;
            }
            let anchor_idx = idx / 2;
            let gy = (anchor_idx as u32) / grid_w;
            let gx = (anchor_idx as u32) % grid_w;
            let cx = (gx as f32) * (stride as f32);
            let cy = (gy as f32) * (stride as f32);
            let base = idx * 4;
            if base + 3 >= boxes.len() {
                break;
            }
            let x1 = (cx - boxes[base] * stride as f32).clamp(0.0, max_x);
            let y1 = (cy - boxes[base + 1] * stride as f32).clamp(0.0, max_y);
            let x2 = (cx + boxes[base + 2] * stride as f32).clamp(0.0, max_x);
            let y2 = (cy + boxes[base + 3] * stride as f32).clamp(0.0, max_y);
            if x2 > x1 + 4.0 && y2 > y1 + 4.0 {
                candidates.push([x1, y1, x2, y2, score]);
            }
        }
    }
    candidates.sort_by(|a, b| b[4].total_cmp(&a[4]));
    let mut kept = Vec::new();
    for box_a in candidates {
        let overlap = kept
            .iter()
            .any(|box_b: &[f32; 5]| iou(&box_a, box_b) > 0.40);
        if !overlap {
            kept.push(box_a);
        }
    }
    kept
}

fn iou(a: &[f32; 5], b: &[f32; 5]) -> f32 {
    let xx1 = a[0].max(b[0]);
    let yy1 = a[1].max(b[1]);
    let xx2 = a[2].min(b[2]);
    let yy2 = a[3].min(b[3]);
    let inter = (xx2 - xx1).max(0.0) * (yy2 - yy1).max(0.0);
    let area_a = (a[2] - a[0]).max(0.0) * (a[3] - a[1]).max(0.0);
    let area_b = (b[2] - b[0]).max(0.0) * (b[3] - b[1]).max(0.0);
    let union = area_a + area_b - inter;
    if union > 1e-6 {
        inter / union
    } else {
        0.0
    }
}

pub fn cluster_auto_faces(samples: &[FaceSample], threshold: f32) -> Vec<(usize, Vec<i64>)> {
    // Only un-locked faces are re-clustered automatically; manual faces anchor their existing people elsewhere.
    let auto: Vec<&FaceSample> = samples
        .iter()
        .filter(|s| !s.is_manual && !s.embedding.is_empty())
        .collect();
    let mut centroids: Vec<Vec<f32>> = Vec::new();
    let mut groups: Vec<Vec<i64>> = Vec::new();
    for sample in auto {
        let mut best: Option<(usize, f32)> = None;
        for (idx, center) in centroids.iter().enumerate() {
            let sim = crate::fingerprint::cosine_similarity(&sample.embedding, center);
            if sim >= threshold && best.map_or(true, |(_, bsim)| sim > bsim) {
                best = Some((idx, sim));
            }
        }
        if let Some((idx, _)) = best {
            groups[idx].push(sample.id);
            let n = groups[idx].len() as f32;
            let c = &mut centroids[idx];
            for (ci, &ei) in c.iter_mut().zip(sample.embedding.iter()) {
                *ci = (*ci * (n - 1.0) + ei) / n;
            }
            let norm = c.iter().map(|v| v * v).sum::<f32>().sqrt();
            if norm > 1e-6 {
                for v in c.iter_mut() {
                    *v /= norm;
                }
            }
        } else {
            centroids.push(sample.embedding.clone());
            groups.push(vec![sample.id]);
        }
    }
    groups.into_iter().enumerate().collect()
}

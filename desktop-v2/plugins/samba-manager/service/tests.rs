use super::{player, store, stream::StreamServer, thumb, Service};
use anyhow::Result;
use dj_smb2::mock::{MockSmbPolicy, MockSmbServer};
use dj_studio::samba::{ConnStatus, Op, SambaProfileDraft, ThumbRequestItem, TransferStatus};
use image::{codecs::png::PngEncoder, ImageEncoder};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    net::TcpStream,
    thread,
    time::{Duration, Instant},
};

fn make_sample_png() -> Vec<u8> {
    let mut buf = Vec::new();
    let pixels = vec![120u8; 32 * 32 * 3];
    PngEncoder::new(&mut buf)
        .write_image(&pixels, 32, 32, image::ExtendedColorType::Rgb8)
        .unwrap();
    buf
}

fn make_minimal_exif_jpeg() -> Vec<u8> {
    // Valid embedded JPEG SOI..EOI inside APP1 Exif IFD1 (little-endian TIFF)
    let inner_jpeg: Vec<u8> = vec![
        0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x01, 0x00, 0x00,
        0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9,
    ];
    let mut tiff = Vec::new();
    tiff.extend_from_slice(b"II"); // LE
    tiff.extend_from_slice(&42u16.to_le_bytes());
    tiff.extend_from_slice(&8u32.to_le_bytes()); // IFD0 offset = 8
                                                 // IFD0: 0 entries, next IFD1 = 14
    tiff.extend_from_slice(&0u16.to_le_bytes());
    tiff.extend_from_slice(&14u32.to_le_bytes());
    // IFD1 at offset 14: 2 entries -> 2 + 24 + 4 = 30 -> thumb starts at 44
    let thumb_off = 44u32;
    tiff.extend_from_slice(&2u16.to_le_bytes());
    // Tag 0x0201 (offset)
    tiff.extend_from_slice(&0x0201u16.to_le_bytes());
    tiff.extend_from_slice(&4u16.to_le_bytes());
    tiff.extend_from_slice(&1u32.to_le_bytes());
    tiff.extend_from_slice(&thumb_off.to_le_bytes());
    // Tag 0x0202 (length)
    tiff.extend_from_slice(&0x0202u16.to_le_bytes());
    tiff.extend_from_slice(&4u16.to_le_bytes());
    tiff.extend_from_slice(&1u32.to_le_bytes());
    tiff.extend_from_slice(&(inner_jpeg.len() as u32).to_le_bytes());
    // Next IFD = 0
    tiff.extend_from_slice(&0u32.to_le_bytes());
    tiff.extend_from_slice(&inner_jpeg);

    let mut app1 = Vec::new();
    app1.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0xE1]);
    let seg_len = (2 + 6 + tiff.len()) as u16;
    app1.extend_from_slice(&seg_len.to_be_bytes());
    app1.extend_from_slice(b"Exif\0\0");
    app1.extend_from_slice(&tiff);
    app1.extend_from_slice(&[0xFF, 0xD9]);
    app1
}

#[test]
fn end_to_end_samba_workflows_against_mock_server() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let share_root = dir.path().join("nas_share");
    let prof_root = dir.path().join("profile");
    let local_src = dir.path().join("local_src");
    std::fs::create_dir_all(share_root.join("docs/sub"))?;
    std::fs::create_dir_all(&prof_root)?;
    std::fs::create_dir_all(&local_src)?;

    // UTF-8 & GBK Chinese text files, PNG, EXIF JPEG, and 300 KiB binary media file
    std::fs::write(
        share_root.join("docs/utf8.txt"),
        "中文 UTF-8 预览测试".as_bytes(),
    )?;
    let (gbk_bytes, _, _) = encoding_rs::GB18030.encode("中文 GBK 预览测试");
    std::fs::write(share_root.join("docs/gbk.txt"), gbk_bytes.as_ref())?;
    std::fs::write(share_root.join("docs/pic.png"), make_sample_png())?;
    std::fs::write(share_root.join("docs/exif.jpg"), make_minimal_exif_jpeg())?;
    let video_bytes: Vec<u8> = (0..(300 * 1024)).map(|i| (i % 251) as u8).collect();
    std::fs::write(share_root.join("docs/demo.mp4"), &video_bytes)?;

    let srv = MockSmbServer::start(
        share_root.clone(),
        MockSmbPolicy {
            share: "media".into(),
            username: "nasuser".into(),
            password: "nas-password-999".into(),
            allow_anonymous: true,
            denied_names: vec![],
            require_signing: true,
        },
    )?;

    let prefs = crate::prefs::Service::open(&prof_root)?;
    let mut svc = Service::new(&prof_root);

    // 1. Test connection diagnostics (wrong password / wrong share / success)
    let bad_pw = svc.handle(
        Op::TestConnection {
            id: None,
            config: SambaProfileDraft {
                host: "127.0.0.1".into(),
                port: srv.port,
                share: "media".into(),
                base_path: "docs".into(),
                username: "nasuser".into(),
                password: Some("wrong".into()),
                domain: String::new(),
            },
        },
        &prefs,
    )?;
    assert!(!bad_pw.test_report.as_ref().unwrap().0);
    assert!(bad_pw
        .test_report
        .as_ref()
        .unwrap()
        .1
        .contains("STATUS_LOGON_FAILURE"));

    let bad_share = svc.handle(
        Op::TestConnection {
            id: None,
            config: SambaProfileDraft {
                host: "127.0.0.1".into(),
                port: srv.port,
                share: "missing".into(),
                base_path: String::new(),
                username: "nasuser".into(),
                password: Some("nas-password-999".into()),
                domain: String::new(),
            },
        },
        &prefs,
    )?;
    assert!(!bad_share.test_report.as_ref().unwrap().0);
    assert!(bad_share
        .test_report
        .as_ref()
        .unwrap()
        .1
        .contains("STATUS_BAD_NETWORK_NAME"));

    // 2. Save profile (DPAPI protected, redacted in View)
    let saved = svc.handle(
        Op::SaveProfile {
            id: None,
            name: "测试 NAS".into(),
            config: SambaProfileDraft {
                host: "127.0.0.1".into(),
                port: srv.port,
                share: "media".into(),
                base_path: "docs".into(),
                username: "nasuser".into(),
                password: Some("nas-password-999".into()),
                domain: String::new(),
            },
        },
        &prefs,
    )?;
    assert!(!serde_json::to_string(&saved)?.contains("nas-password-999"));
    let disk_raw = std::fs::read(prof_root.join("samba-profiles.dat"))?;
    assert!(!String::from_utf8_lossy(&disk_raw).contains("nas-password-999"));
    let pid = saved.profiles[0].id.clone();

    // Editing host with blank password must NOT leak stored password
    let draft_changed_host = SambaProfileDraft {
        host: "127.0.0.2".into(),
        port: srv.port,
        share: "media".into(),
        base_path: "docs".into(),
        username: "nasuser".into(),
        password: None,
        domain: String::new(),
    };
    let recs = store::load_profiles(&prof_root)?;
    let resolved_other = store::resolve_draft_config(&recs, Some(&pid), &draft_changed_host)?;
    assert!(resolved_other.password.is_empty());

    // 3. Connect -> lands directly in base_path "docs" on custom port
    let view = svc.handle(Op::Connect { id: pid.clone() }, &prefs)?;
    assert_eq!(view.conn_status, ConnStatus::Connected);
    assert_eq!(view.current_path, "docs");
    assert!(view.entries.iter().any(|e| e.name == "demo.mp4"));

    // 4. Mkdir, rename & collision guards, delete non-empty vs empty
    svc.handle(
        Op::CreateDir {
            profile_id: pid.clone(),
            parent_path: "docs".into(),
            name: "newdir".into(),
        },
        &prefs,
    )?;
    assert!(svc
        .handle(
            Op::CreateDir {
                profile_id: pid.clone(),
                parent_path: "docs".into(),
                name: "newdir".into(),
            },
            &prefs,
        )
        .is_err());
    assert!(svc
        .handle(
            Op::RenameItem {
                profile_id: pid.clone(),
                old_path: "docs/utf8.txt".into(),
                new_name: "gbk.txt".into(),
            },
            &prefs,
        )
        .is_err());
    svc.handle(
        Op::DeleteItem {
            profile_id: pid.clone(),
            path: "docs/newdir".into(),
            is_dir: true,
        },
        &prefs,
    )?;

    // 5. Text (UTF-8 & GBK) + full Image preview
    let t_utf8 = svc.handle(
        Op::PreviewText {
            profile_id: pid.clone(),
            path: "docs/utf8.txt".into(),
        },
        &prefs,
    )?;
    assert_eq!(t_utf8.text_preview.unwrap().content, "中文 UTF-8 预览测试");

    let t_gbk = svc.handle(
        Op::PreviewText {
            profile_id: pid.clone(),
            path: "docs/gbk.txt".into(),
        },
        &prefs,
    )?;
    let gbk_p = t_gbk.text_preview.unwrap();
    assert_eq!(gbk_p.content, "中文 GBK 预览测试");
    assert!(gbk_p.encoding.contains("GBK"));

    let img_p = svc.handle(
        Op::PreviewImage {
            profile_id: pid.clone(),
            path: "docs/pic.png".into(),
        },
        &prefs,
    )?;
    assert!(img_p.image_preview.unwrap().is_png);

    // 6. Thumbnails: EXIF fast-path & PNG decode
    let stream_srv = StreamServer::new();
    let smb_cfg = recs[0].to_smb_config();
    let exif_thumb = thumb::generate_thumbnail_sync(
        &prof_root,
        &pid,
        &smb_cfg,
        &ThumbRequestItem {
            path: "docs/exif.jpg".into(),
            ext: "jpg".into(),
            size: 100,
            mtime_ms: 1,
        },
        None,
        &stream_srv,
    );
    assert!(exif_thumb.is_some());
    let png_thumb = thumb::generate_thumbnail_sync(
        &prof_root,
        &pid,
        &smb_cfg,
        &ThumbRequestItem {
            path: "docs/pic.png".into(),
            ext: "png".into(),
            size: 500,
            mtime_ms: 1,
        },
        None,
        &stream_srv,
    );
    assert!(png_thumb.is_some());

    // 7. Streaming HTTP Range server + ticket revocation + closing video preview leaves download intact
    let vid_view = svc.handle(
        Op::OpenVideo {
            profile_id: pid.clone(),
            path: "docs/demo.mp4".into(),
        },
        &prefs,
    )?;
    let stream_url = vid_view.video_info.unwrap().stream_url;
    let url_parsed = url::Url::parse(&stream_url)?;
    let addr = format!("127.0.0.1:{}", url_parsed.port().unwrap());
    let path_q = format!("{}?{}", url_parsed.path(), url_parsed.query().unwrap_or(""));

    // Foreign Origin must get 403
    {
        let mut s = TcpStream::connect(&addr)?;
        write!(
            s,
            "GET {path_q} HTTP/1.1\r\nHost: {addr}\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n"
        )?;
        let mut resp = String::new();
        s.read_to_string(&mut resp)?;
        assert!(resp.starts_with("HTTP/1.1 403"));
    }

    // Range seek bytes=100000-100999 -> 206 Partial Content
    {
        let mut s = TcpStream::connect(&addr)?;
        write!(
            s,
            "GET {path_q} HTTP/1.1\r\nHost: {addr}\r\nRange: bytes=100000-100999\r\nConnection: close\r\n\r\n"
        )?;
        let mut raw = Vec::new();
        s.read_to_end(&mut raw)?;
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let hdr = String::from_utf8_lossy(&raw[..split]);
        assert!(hdr.starts_with("HTTP/1.1 206"));
        assert!(hdr.contains("bytes 100000-100999/307200"));
        assert_eq!(&raw[split + 4..], &video_bytes[100000..101000]);
    }

    // Start download while video preview is open, then close video preview -> download still completes!
    let dl_view = svc.handle(
        Op::StartDownload {
            profile_id: pid.clone(),
            remote_path: "docs/demo.mp4".into(),
            save_path: None,
        },
        &prefs,
    )?;
    let dl_id = dl_view.transfers[0].id.clone();
    svc.handle(Op::VideoStop { session_id: 1 }, &prefs)?;

    // Upload > 128 KiB file too
    let up_payload = vec![0x7Cu8; 160 * 1024];
    let up_local = local_src.join("upload_sample.bin");
    std::fs::write(&up_local, &up_payload)?;
    let up_view = svc.handle(
        Op::StartUpload {
            profile_id: pid.clone(),
            local_path: up_local.display().to_string(),
            remote_dir: "docs".into(),
            overwrite: true,
        },
        &prefs,
    )?;
    let up_id = up_view.transfers[0].id.clone();

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let cur = svc.handle(Op::Refresh, &prefs)?;
        let d = cur.transfers.iter().find(|t| t.id == dl_id).unwrap();
        let u = cur.transfers.iter().find(|t| t.id == up_id).unwrap();
        if d.status == TransferStatus::Completed && u.status == TransferStatus::Completed {
            assert_eq!(
                Sha256::digest(std::fs::read(&d.local_path)?),
                Sha256::digest(&video_bytes)
            );
            assert_eq!(
                Sha256::digest(std::fs::read(share_root.join("docs/upload_sample.bin"))?),
                Sha256::digest(&up_payload)
            );
            break;
        }
        assert!(d.status != TransferStatus::Failed, "{:?}", d.error);
        assert!(u.status != TransferStatus::Failed, "{:?}", u.error);
        assert!(Instant::now() < deadline, "transfer timed out");
        thread::sleep(Duration::from_millis(25));
    }

    // RevokeStreams -> old stream URL returns 403!
    svc.handle(Op::RevokeStreams { profile_id: pid }, &prefs)?;
    {
        let mut s = TcpStream::connect(&addr)?;
        write!(
            s,
            "GET {path_q} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
        )?;
        let mut resp = String::new();
        s.read_to_string(&mut resp)?;
        assert!(resp.starts_with("HTTP/1.1 403"));
    }

    assert!(!player::decode_text_bytes(b"abc").0.is_empty());
    svc.shutdown();
    Ok(())
}

use super::*;
use dj_studio::album::{Op, S3ProfileDraft, S3Provider};
use image::{DynamicImage, ImageBuffer, Rgb};

#[test]
fn time_album_local_scan_tagging_people_and_trash_roundtrip() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("profile");
    let photos = tmp.path().join("album-src");
    std::fs::create_dir_all(&root)?;
    std::fs::create_dir_all(&photos)?;

    let img = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(64, 64, Rgb([40, 120, 220])));
    img.save(photos.join("holiday.png"))?;

    let mut prefs = crate::prefs::Service::open(&root)?;
    let mut ai = crate::ai::Service::open(&root)?;
    let mut svc = Service::new(&root);

    let view = svc.handle(
        Op::AddLocalSource(photos.to_string_lossy().into_owned()),
        &mut ai,
        &prefs,
    )?;
    assert_eq!(view.total_photos, 1);
    let pid = view.sections[0].photos[0].id;

    // Custom tags + Person creation & association
    let v2 = svc.handle(
        Op::AddCustomTag {
            photo_id: pid,
            tag: "海边".into(),
        },
        &mut ai,
        &prefs,
    )?;
    assert!(v2.sections[0].photos[0]
        .custom_tags
        .contains(&"海边".to_string()));

    let v3 = svc.handle(
        Op::CreatePerson {
            name: "小豆".into(),
            birthday: "2022-05-01".into(),
            is_family: true,
        },
        &mut ai,
        &prefs,
    )?;
    let person_id = v3.people[0].id;
    svc.handle(
        Op::AssignPhotoToPerson {
            photo_id: pid,
            person_id,
        },
        &mut ai,
        &prefs,
    )?;
    let v4 = svc.handle(Op::QueryGroupPhotos(vec![person_id]), &mut ai, &prefs)?;
    assert_eq!(v4.group_photos.len(), 1);
    assert!(!v4.growth.is_empty());

    // Trash & restore
    let v5 = svc.handle(Op::TrashPhotos(vec![pid]), &mut ai, &prefs)?;
    assert_eq!(v5.total_photos, 0);
    let v6 = svc.handle(Op::RestorePhotos(vec![pid]), &mut ai, &prefs)?;
    assert_eq!(v6.total_photos, 1);

    // Encrypted S3 credentials persistence without secret echo
    let draft = S3ProfileDraft {
        id: None,
        name: "OSS Test".into(),
        provider: S3Provider::AliyunOss,
        endpoint: "https://oss-cn-hangzhou.aliyuncs.com".into(),
        region: "cn-hangzhou".into(),
        bucket: "demo".into(),
        prefix: "".into(),
        access_key: Some("SECRET_AK".into()),
        secret_key: Some("SECRET_SK".into()),
        path_style: false,
    };
    let v7 = svc.handle(Op::SaveS3Profile(draft), &mut ai, &prefs)?;
    let dumped = serde_json::to_string(&v7)?;
    assert!(!dumped.contains("SECRET_AK") && !dumped.contains("SECRET_SK"));
    let _ = &mut prefs;
    Ok(())
}

use dj_catalog::*;
use ed25519_dalek::SigningKey;
#[test]
fn panel_has_own_publisher_slot_and_permissions() {
    let root = tempfile::tempdir().unwrap();
    let key = SigningKey::from_bytes(&[7; 32]);
    let mut md = panel_manifest("markdown-editor").unwrap();
    let path = pack(root.path(), &md, b"test", &key, now() + 300).unwrap();
    let mut wrong = Catalog::open(root.path(), &key.verifying_key()).unwrap();
    assert!(wrong
        .install(&path, true, |_, _| panic!("wrong slot"))
        .is_err());
    let mut scoped = Catalog::for_plugin(
        &root.path().join("md"),
        &key.verifying_key(),
        "markdown-editor",
    )
    .unwrap();
    scoped.install(&path, true, |_, _| Ok(())).unwrap();
    assert_eq!(scoped.verified().unwrap().0, md);
    md.permissions.push(dj_contract::Permission {
        op: "network".into(),
        scope: "all".into(),
        required: false,
    });
    assert!(validate(&md).is_err());
    assert!(panel_manifest("browser").is_err());
}

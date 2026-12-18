use super::*;
pub fn check(dir: &Path, key: VerifyingKey) -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("test-profile");
    let new = || Studio::new(&root, "acceptance", &dir.join("bundled"), key);
    std::fs::create_dir_all(&root)?;
    Studio::prepare(&root, &dir.join("bundled"), &key)?;
    let mut s = new()?;
    let saved_options = Options {
        appearance: Appearance::Blue,
        source_only: true,
        ..Options::default()
    };
    s.apply(Op::Configure(saved_options))?;
    use dj_studio::ai::{Draft as ModelDraft, Op as Model, Provider as ModelProvider};
    let fake_key = "fixture-ai-key-4259";
    let sample = ModelDraft {
        provider: ModelProvider {
            name: "全局服务自测".into(),
            base_url: "https://example.invalid/v1".into(),
            model: "mock".into(),
            ..Default::default()
        },
        key: Some(fake_key.into()),
    };
    let Update::Ai(view) = s.apply(Op::Ai(Box::new(Model::Save(sample))))? else {
        bail!("AI settings missing")
    };
    let model = view.chat("ask").context("missing default model")?;
    ensure!(model.has_key && !serde_json::to_string(&view)?.contains(fake_key));
    let backup = temp
        .path()
        .join("settings.dj2backup")
        .to_string_lossy()
        .into_owned();
    let secret = "sample-12345";
    s.apply(Op::ExportConfig {
        path: backup.clone(),
        password: secret.into(),
        parts: Parts::default(),
    })?;
    ensure!(!String::from_utf8_lossy(&std::fs::read(&backup)?).contains(fake_key));
    s.apply(Op::Ai(Box::new(Model::Delete(model.id.clone()))))?;
    ensure!(s.ai.view().chat("ask").is_none());
    s.apply(Op::Configure(Options::default()))?;
    let preview = |password: &str| Op::PreviewConfig {
        path: backup.clone(),
        password: password.into(),
        parts: Parts::default(),
    };
    ensure!(s.apply(preview("invalid-pass")).is_err());
    ensure!(s.options == Options::default());
    let Update::Restore { nonce, .. } = s.apply(preview(secret))? else {
        bail!("missing preview")
    };
    ensure!(s.options == Options::default());
    s.apply(Op::RestoreConfig(nonce))?;
    ensure!(s
        .ai
        .view()
        .chat("ask")
        .is_some_and(|p| p.id == model.id && p.has_key));
    ensure!(s.options == saved_options);
    ensure!(s.apply(Op::RestoreConfig(nonce)).is_err());
    Ok(())
}

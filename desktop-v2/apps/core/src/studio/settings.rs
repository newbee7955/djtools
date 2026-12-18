use super::*;
use crate::{tray, vault};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{Read, Write};
use zeroize::Zeroizing;

// Only the core ever holds decrypted backup data. The window gets a short
// summary and a one-use capability, invalidated by any unrelated operation.
#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Bundle {
    version: u32,
    general: Option<Options>,
    ai: Option<Value>,
    prefs: Option<Value>,
}
pub(super) struct Restore {
    nonce: u64,
    time: Instant,
    bundle: Bundle,
}
impl Studio {
    fn count(&self) -> Result<usize> {
        let key = self.ai.view().embedding_id();
        if key.is_empty() {
            return Ok(0);
        }
        self.kb.vector_count(&key)
    }
    pub(super) fn configuration(&self, notice: String) -> Result<Box<Configuration>> {
        Ok(Box::new(Configuration {
            options: self.options,
            ai: self.ai.view(),
            prefs: self.prefs.view(),
            count: self.count()?,
            notice,
        }))
    }
    fn change_options(&mut self, options: Options) -> Result<()> {
        let changed = options.shortcut != self.options.shortcut;
        if changed {
            tray::set_shortcut(options.shortcut)?;
        }
        if let Err(e) = vault::save(&self.root.join("general.dat"), &options) {
            if changed {
                let _ = tray::set_shortcut(self.options.shortcut);
            }
            return Err(e);
        }
        self.options = options;
        Ok(())
    }
    pub(super) fn configure(&mut self, options: Options) -> Result<Update> {
        self.change_options(options)?;
        Ok(Update::Configuration(
            self.configuration("偏好已保存".into())?,
        ))
    }
    fn bundle(&self, parts: Parts) -> Result<Bundle> {
        ensure!(
            parts.ai || parts.prefs || parts.general,
            "请至少选择一项配置"
        );
        Ok(Bundle {
            version: 1,
            general: parts.general.then_some(self.options),
            ai: parts.ai.then(|| self.ai.export()).transpose()?,
            prefs: parts.prefs.then(|| self.prefs.export()).transpose()?,
        })
    }
    fn backup_path(path: &str) -> Result<&Path> {
        let file = session::local_file(path)?;
        ensure!(
            file.extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("dj2backup")),
            "请选择 .dj2backup 格式的豆角 2.0 配置文件"
        );
        Ok(file)
    }
    pub(super) fn export_config(
        &self,
        path: &str,
        password: String,
        parts: Parts,
    ) -> Result<Update> {
        let password = Zeroizing::new(password);
        let path = Self::backup_path(path)?;
        let _pins = session::pinned_local(path, false)?;
        let bytes = Zeroizing::new(serde_json::to_vec(&self.bundle(parts)?)?);
        let data = vault::seal(&password, &bytes)?;
        let mut out = tempfile::NamedTempFile::new_in(path.parent().context("目录不存在")?)?;
        out.write_all(&data)?;
        out.as_file().sync_all()?;
        out.persist_noclobber(path)
            .context("无法保存，另选一个未使用的文件名")?;
        Ok(Update::Notice("已导出加密配置，请单独保管备份密码".into()))
    }
    pub(super) fn preview_config(
        &mut self,
        path: &str,
        password: String,
        parts: Parts,
    ) -> Result<Update> {
        let password = Zeroizing::new(password);
        let mut pins = session::pinned_local(Self::backup_path(path)?, true)?;
        let file = pins.pop().context("缺少备份文件")?;
        let mut data = Vec::new();
        file.take((vault::MAX_BYTES + 1) as u64)
            .read_to_end(&mut data)?;
        let bytes = Zeroizing::new(vault::open(&password, &data)?);
        let mut b: Bundle =
            serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("备份结构无效"))?;
        ensure!(b.version == 1, "无法识别的备份版本");
        if !parts.ai {
            b.ai = None
        }
        if !parts.general {
            b.general = None
        }
        if !parts.prefs {
            b.prefs = None
        }
        let mut items = Vec::new();
        if let Some(o) = b.general {
            items.push(format!(
                "通用、知识库偏好与快捷键（{}）",
                o.shortcut.label()
            ))
        }
        if let Some(ref ai) = b.ai {
            self.ai.validate_import(ai)?;
            items.push("AI 服务、场景分配及密钥".into())
        }
        if let Some(ref p) = b.prefs {
            self.prefs.validate_import(p)?;
            items.push("目录、代理凭据、组件和更新偏好".into())
        }
        ensure!(!items.is_empty(), "备份中没有选中的配置项");
        let nonce = rand::random();
        self.restore = Some(Restore {
            nonce,
            time: Instant::now(),
            bundle: b,
        });
        Ok(Update::Restore{nonce,summary:format!("验证通过，即将替换以下设置\n\n{}\n\n仅恢复可信备份。之后的请求可能会使用新的模型和代理地址，自定义工作目录会在重新打开窗口后启用。文档和知识库内容不变。",items.join("\n"))})
    }
    fn apply_bundle(&mut self, b: Bundle) -> Result<()> {
        if let Some(o) = b.general {
            self.change_options(o)?
        }
        if let Some(p) = b.prefs {
            self.prefs.import(p)?;
            self.ai.set_proxy(self.prefs.proxy()?);
        }
        if let Some(ai) = b.ai {
            self.ai.import(ai)?;
        }
        Ok(())
    }
    pub(super) fn restore_config(&mut self, nonce: u64) -> Result<Update> {
        let p = self.restore.take().context("请先预览备份")?;
        ensure!(
            p.nonce == nonce && p.time.elapsed().as_secs() <= 300,
            "备份预览已失效"
        );
        let previous = self.bundle(Parts {
            ai: p.bundle.ai.is_some(),
            prefs: p.bundle.prefs.is_some(),
            general: p.bundle.general.is_some(),
        })?;
        if let Err(error) = self.apply_bundle(p.bundle) {
            self.apply_bundle(previous)
                .context("恢复未完成，配置回退失败，请检查保存目录及权限")?;
            return Err(error);
        }
        Ok(Update::Configuration(self.configuration(
            "配置恢复完成。重新打开窗口可使用新的工作目录".into(),
        )?))
    }
    fn vector_key(&self, key: &str) -> Result<()> {
        ensure!(
            !key.is_empty() && self.ai.view().embedding_id() == key,
            "向量模型已变化，请重新确认"
        );
        Ok(())
    }
    fn query_embedding(&mut self, key: &str, text: &str) -> Result<Vec<f32>> {
        self.vector_key(key)?;
        ensure!(
            !text.trim().is_empty() && text.len() <= 4096 && !dj_knowledge::sensitive(text),
            "查询为空、过长或可能包含敏感信息，请使用本地全文检索"
        );
        ensure!(
            self.kb.vector_count(key)? > 0,
            "请在知识库设置中重建当前模型的索引，或关闭混合检索"
        );
        self.ai.embed_query(text)
    }
    pub(super) fn query(&mut self, op: Op) -> Result<Update> {
        self.library.ensure_ready()?;
        let view = match op {
            Op::IndexStatus => {
                return Ok(Update::Index {
                    count: self.count()?,
                    notice: String::new(),
                })
            }
            Op::Rebuild(key) => {
                self.vector_key(&key)?;
                let count = self
                    .kb
                    .rebuild_vectors(&key, |texts| self.ai.embed(texts))?;
                return Ok(Update::Index {
                    count,
                    notice: format!("向量索引已重建，共 {count} 个片段"),
                });
            }
            Op::Hybrid { key, query, offset } => {
                ensure!(offset == 0, "混合检索显示最相关的一页结果");
                let embedding = self.query_embedding(&key, &query)?;
                self.kb.vector_search(&key, &query, &embedding)?
            }
            Op::AskModel {
                selection: binding,
                vectors,
                conversation,
                question,
            } => {
                if let Some(ref selected) = binding {
                    ensure!(
                        self.ai.view().chat("ask").map(selection).as_ref() == Some(selected),
                        "问答模型已变更，请重新确认"
                    );
                }
                if let Some(key) = vectors {
                    let embedding = self.query_embedding(&key, &question)?;
                    if binding.is_some() {
                        self.kb.answer_with_vectors(
                            conversation,
                            &question,
                            &key,
                            &embedding,
                            |p| self.ai.chat("ask", p),
                        )?
                    } else {
                        self.kb
                            .ask_with_vectors(conversation, &question, &key, &embedding)?
                    }
                } else {
                    ensure!(binding.is_some(), "未选择问答模型");
                    self.kb
                        .answer_with(conversation, &question, |p| self.ai.chat("ask", p))?
                }
            }
            _ => bail!("无效检索请求"),
        };
        Ok(Update::Knowledge(Box::new(view)))
    }
    // Only the built-in allowlist supplies URLs, file names, sizes and hashes.
    // Redirects are for these public files alone and carry no model secrets.
    pub(super) fn download_model(&mut self, id: &str) -> Result<Update> {
        ensure!(ai::LOCAL_MODELS.contains(&id), "不支持该本地模型");
        let entries = dj_embeddings::files(id)?;
        let tmp = tempfile::tempdir_in(&self.root)?;
        let proxy = self.prefs.proxy()?;
        let agent = crate::net::agent(proxy.as_deref(), 1800)?;
        for (relative, url, len) in entries {
            let file = tmp.path().join(relative);
            std::fs::create_dir_all(file.parent().context("缺少模型目录")?)?;
            let mut url = url::Url::parse(&url)?;
            for step in 0..=6 {
                ensure!(
                    url.scheme() == "https"
                        && url.username().is_empty()
                        && url.password().is_none()
                        && match url.host_str() {
                            Some(h) => [
                                "huggingface.co",
                                "hf.co",
                                "hf-mirror.com",
                                "modelscope.cn",
                                "modelscope.com",
                                "aliyuncs.com",
                                "amazonaws.com",
                                "cloudfront.net",
                                "github.com",
                                "githubusercontent.com"
                            ]
                            .iter()
                            .any(|v| h == *v || h.ends_with(&format!(".{v}"))),
                            None => false,
                        },
                    "模型来源地址不在受信任列表内，请使用本地导入"
                );
                let mut rsp = agent
                    .get(url.as_str())
                    .call()
                    .map_err(|_| anyhow::anyhow!("模型下载失败，请检查网络或手动导入"))?;
                if rsp.status().is_redirection() {
                    ensure!(step < 6, "重定向次数过多");
                    let location = rsp
                        .headers()
                        .get("location")
                        .context("重定向缺少地址")?
                        .to_str()?;
                    url = url.join(location)?;
                    continue;
                }
                ensure!(rsp.status().is_success(), "模型服务未返回文件");
                let mut output = std::fs::File::create_new(&file)?;
                let bytes =
                    std::io::copy(&mut rsp.body_mut().as_reader().take(len + 1), &mut output)?;
                ensure!(bytes == len, "模型文件长度不符，未安装");
                break;
            }
        }
        dj_embeddings::import_model(&self.root, id, tmp.path())?;
        Ok(Update::Configuration(self.configuration(
            "已校验并导入本地模型，可重建向量索引".into(),
        )?))
    }
}

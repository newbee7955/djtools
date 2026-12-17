use crate::{Output, MAX_OUTPUT, OUTPUT_ERROR};
use serde::Serialize;
use serde_json::{ser::PrettyFormatter, Serializer, Value};
use std::io::{self, Write};

// Stop a deeply indented document or a YAML alias expansion at the writer,
// before allocating the full expanded result.
#[derive(Default)]
struct BoundedText(Vec<u8>);

impl Write for BoundedText {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > MAX_OUTPUT - self.0.len() {
            return Err(io::Error::other(OUTPUT_ERROR));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl BoundedText {
    fn finish(self) -> Output {
        String::from_utf8(self.0).map_err(|_| "结果无法编码为 UTF-8".to_string())
    }
}

pub(crate) fn pretty(value: &impl Serialize, indent: &str) -> Output {
    let space = match indent.trim() {
        "" | "2" => "  ",
        "4" => "    ",
        text if text.eq_ignore_ascii_case("tab") => "\t",
        _ => return Err("缩进应为 2、4 或 tab".into()),
    };
    let mut buf = BoundedText::default();
    let format = PrettyFormatter::with_indent(space.as_bytes());
    value
        .serialize(&mut Serializer::with_formatter(&mut buf, format))
        .map_err(|e| e.to_string())?;
    buf.finish()
}

pub(crate) fn convert(action: &str, input: &str, indent: &str) -> Output {
    if action == "yaml-to-json" {
        if input.trim().is_empty() {
            return Err("请输入 YAML 文本".into());
        }
        // Stream aliases into a capped sink before materializing them for
        // duplicate-key checks and YAML merge-key resolution.
        if input.contains('*') {
            serde_transcode::transcode(
                serde_yaml_ng::Deserializer::from_str(input),
                &mut Serializer::new(BoundedText::default()),
            )
            .map_err(|e| format!("YAML 数据展开失败。{e}"))?;
        }
        let mut yaml: serde_yaml_ng::Value = serde_yaml_ng::from_str(input).map_err(|e| {
            if let Some(mark) = e.location() {
                format!(
                    "YAML 解析失败，第 {} 行第 {} 列。{e}",
                    mark.line(),
                    mark.column()
                )
            } else {
                format!("YAML 解析失败。{e}")
            }
        })?;
        yaml.apply_merge()
            .map_err(|e| format!("YAML 合并键无效。{e}"))?;
        return pretty(&yaml, indent).map_err(|e| format!("YAML 转 JSON 失败。{e}"));
    }
    let value: Value = serde_json::from_str(input)
        .map_err(|e| format!("JSON 解析失败，第 {} 行第 {} 列。{e}", e.line(), e.column()))?;
    match action {
        "minify-json" => serde_json::to_string(&value).map_err(|e| format!("JSON 压缩失败。{e}")),
        "json-to-yaml" => {
            let mut buf = BoundedText::default();
            serde_yaml_ng::to_writer(&mut buf, &value)
                .map_err(|e| format!("YAML 生成失败。{e}"))?;
            buf.finish()
        }
        _ => pretty(&value, indent),
    }
}

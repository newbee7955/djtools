//! Explicit, single-request cloud connectors. No background network, disk secrets or redirects.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use dj_studio::{kb::Draft, Endpoint, Provider};
#[cfg(test)]
use serde_json::json;
use serde_json::Value;
use sha2::{Digest, Sha256};

use url::Url;

fn destination(s: &Endpoint) -> Result<Url> {
    let url = Url::parse(s.endpoint.trim()).context("服务地址无效")?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    ensure!(
        (url.scheme() == "https" || url.scheme() == "http" && local)
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "仅允许 HTTPS 或回环 HTTP，请勿在地址中嵌入凭据或查询参数"
    );
    ensure!(
        !s.account.contains(['\r', '\n', ':']) && !s.token.contains(['\r', '\n']),
        "凭据格式不正确"
    );
    Ok(url)
}
fn decode(r: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Value> {
    let mut rsp = r.map_err(|e| match e {
        ureq::Error::StatusCode(n) => anyhow::anyhow!("远端请求失败，HTTP {n}"),
        _ => anyhow::anyhow!("网络连接失败，请检查地址、证书和超时"),
    })?;
    ensure!(rsp.status().is_success(), "拒绝跳转或异常状态");
    let b = rsp
        .body_mut()
        .with_config()
        .limit(5 << 20)
        .read_to_vec()
        .context("无法读取响应或响应超过 5 MiB")?;
    serde_json::from_slice(&b).context("远端没有返回有效 JSON")
}
fn flatten(v: &Value, text: &mut String) {
    if let Some(s) = v.as_str().or_else(|| v["text"].as_str()) {
        text.push_str(s);
    }
    if let Some(a) = v["content"].as_array() {
        for child in a {
            flatten(child, text)
        }
        text.push('\n');
    }
}
fn drafts(p: Provider, data: &Value) -> Result<Vec<Draft>> {
    match p {
        Provider::Jira => {
            let issues = data["issues"].as_array().context("Jira 响应无效")?;
            ensure!(
                data.get("nextPageToken").is_none_or(Value::is_null) && data["isLast"] != false,
                "结果超过一页，请缩小 JQL 范围后重试"
            );
            Ok(issues
                .iter()
                .filter_map(|it| {
                    let key = it["key"].as_str()?;
                    let f = &it["fields"];
                    let title = f["summary"].as_str()?;
                    let mut body = format!("{key}  {title}\n\n");
                    flatten(&f["description"], &mut body);
                    Some(Draft {
                        title: format!("{key} {title}"),
                        body,
                        reference: key.into(),
                        category: "Jira".into(),
                        ..Default::default()
                    })
                })
                .collect())
        }
        Provider::Confluence => {
            let body = data["body"]["storage"]["value"]
                .as_str()
                .context("页面无可读正文")?;
            let mut plain = String::new();
            for token in html5gum::Tokenizer::new(body).flatten() {
                match token {
                    html5gum::Token::String(s) => plain.push_str(&String::from_utf8_lossy(&s)),
                    html5gum::Token::EndTag(t)
                        if matches!(&t.name[..], b"p" | b"li" | b"tr" | b"h1" | b"h2" | b"div") =>
                    {
                        plain.push('\n')
                    }
                    _ => {}
                }
            }
            Ok(vec![Draft {
                title: data["title"].as_str().context("页面无标题")?.into(),
                reference: data["id"].as_str().context("页面无标识")?.into(),
                body: plain,
                category: "Confluence".into(),
                ..Default::default()
            }])
        }
    }
}
pub fn fetch(s: &Endpoint, proxy: Option<&str>) -> Result<(String, Vec<Draft>)> {
    let mut url = destination(s)?;
    ensure!(
        url.path() == "/" && !s.query.trim().is_empty(),
        "请填写站点根地址和查询条件"
    );
    let name = match s.provider {
        Provider::Jira => {
            url.set_path("/rest/api/3/search/jql");
            url.query_pairs_mut()
                .append_pair("jql", s.query.trim())
                .append_pair("fields", "summary,description")
                .append_pair("maxResults", "50");
            "Jira"
        }
        Provider::Confluence => {
            ensure!(
                s.query.trim().bytes().all(|x| x.is_ascii_digit()),
                "请输入数字页面 ID"
            );
            url.set_path(&format!("/wiki/api/v2/pages/{}", s.query.trim()));
            url.query_pairs_mut().append_pair("body-format", "storage");
            "Confluence"
        }
    };
    let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    let mut builder = crate::net::agent(if local { Some("") } else { proxy }, 35)?
        .get(url.as_str())
        .header("accept", "application/json");
    if !s.token.is_empty() {
        let auth = if s.account.is_empty() {
            format!("Bearer {}", s.token)
        } else {
            format!(
                "Basic {}",
                STANDARD.encode(format!("{}:{}", s.account, s.token))
            )
        };
        builder = builder.header("authorization", auth)
    }
    let rsp = decode(builder.call())?;
    let source = format!(
        "{name}-{}",
        &hex::encode(Sha256::digest(url.origin().ascii_serialization()))[..16]
    );
    Ok((source, drafts(s.provider, &rsp)?))
}
#[cfg(test)]
mod tests {
    use super::*;
    fn options(endpoint: &str) -> Endpoint {
        Endpoint {
            provider: Provider::Jira,
            account: String::new(),
            token: String::new(),
            query: "test".into(),
            endpoint: endpoint.into(),
        }
    }
    #[test]
    fn allow_only_explicit_origins() {
        for s in [
            "https://abc@example.com",
            "file:///abc",
            "http://example.com",
            "https://example.com?q=key",
        ] {
            assert!(destination(&options(s)).is_err());
        }
        assert!(destination(&options("http://127.0.0.1:11434/v1/chat/completions")).is_ok());
    }
    #[test]
    fn source_schemas() {
        let j = json!({"issues":[{"key":"DJ-2","fields":{"summary":"Example","description":{"content":[{"text":"synthetic"}]}}}]});
        assert!(drafts(Provider::Jira, &j).unwrap()[0]
            .body
            .contains("synthetic"));
        let c = json!({"title":"Document","id":"21","body":{"storage":{"value":"<p>one &amp; two</p>"}}});
        assert_eq!(
            drafts(Provider::Confluence, &c).unwrap()[0].body.trim(),
            "one & two"
        );
    }
    #[test]
    fn loopback_connector_never_follows_a_redirect() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let s = options(&format!("http://{}", listener.local_addr().unwrap()));
        let t = std::thread::spawn(move || {
            let (mut c, _) = listener.accept().unwrap();
            let mut buf = [0; 4096];
            assert!(c.read(&mut buf).unwrap() > 0);
            c.write_all(
                b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\n\r\n",
            )
            .unwrap();
        });
        assert!(fetch(&s, Some("http://127.0.0.1:1")).is_err());
        t.join().unwrap();
    }
}

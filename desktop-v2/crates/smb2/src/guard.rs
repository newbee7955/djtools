use anyhow::{ensure, Result};

/// Normalizes and validates a relative path inside an SMB share.
/// Rejects UNC prefixes, `.`/`..` segments, illegal filename characters, and trailing dots/spaces.
/// Returns `\`-joined relative path (or `""` for share root).
pub fn samba_relative_path(value: &str) -> Result<String> {
    ensure!(value.len() <= 4096, "共享路径无效");
    let trimmed = value.trim();
    if trimmed.is_empty() || matches!(trimmed, "/" | "\\" | ".") {
        return Ok(String::new());
    }
    ensure!(
        !trimmed.starts_with("\\\\") && !trimmed.starts_with("//"),
        "共享路径无效"
    );
    let stripped = trimmed.strip_prefix(['/', '\\']).unwrap_or(trimmed);
    let stripped = stripped.strip_suffix(['/', '\\']).unwrap_or(stripped);
    if stripped.is_empty() {
        return Ok(String::new());
    }
    let mut parts = Vec::new();
    for seg in stripped.split(['/', '\\']) {
        ensure!(
            !seg.is_empty()
                && seg != "."
                && seg != ".."
                && !seg
                    .chars()
                    .any(|c| matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control())
                && !seg.ends_with('.') && !seg.ends_with(' '),
            "共享路径无效"
        );
        parts.push(seg);
    }
    Ok(parts.join("\\"))
}

pub fn to_display_path(smb_path: &str) -> String {
    smb_path.replace('\\', "/")
}

pub fn join_display_path(parent: &str, name: &str) -> Result<String> {
    let clean_name = samba_relative_path(name)?;
    ensure!(
        !clean_name.is_empty() && !clean_name.contains('\\'),
        "名称无效，不能包含路径分隔符"
    );
    let clean_parent = samba_relative_path(parent)?;
    let joined = if clean_parent.is_empty() {
        clean_name
    } else {
        format!("{clean_parent}\\{clean_name}")
    };
    Ok(to_display_path(&joined))
}

pub fn clean_share_name(share: &str) -> Result<String> {
    let cleaned = share.trim().trim_matches('\\').replace('/', "");
    ensure!(
        !cleaned.is_empty() && !cleaned.contains('\\'),
        "请输入有效的共享文件夹名称"
    );
    Ok(cleaned)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SambaIdentity {
    pub host: String,
    pub port: u16,
    pub share: String,
    pub domain: String,
    pub username: String,
}

impl SambaIdentity {
    pub fn from_fields(host: &str, port: u16, share: &str, domain: &str, username: &str) -> Self {
        Self {
            host: host.trim().to_ascii_lowercase(),
            port: if port == 0 { 445 } else { port },
            share: share.trim().trim_matches(['\\', '/']).to_ascii_lowercase(),
            domain: domain.trim().to_ascii_lowercase(),
            username: username.trim().to_string(),
        }
    }
}

/// Blank-password retention / anti-exfiltration guard:
/// If `draft_password` is None or empty, re-attaches the stored password ONLY when
/// the 5-tuple endpoint identity matches uniquely among stored profiles.
pub fn resolve_editor_password<'a>(
    draft_id: Option<&str>,
    draft_identity: &SambaIdentity,
    draft_password: Option<&str>,
    stored: impl IntoIterator<Item = (&'a str, SambaIdentity, &'a str)>,
) -> String {
    if let Some(pw) = draft_password.filter(|s| !s.is_empty()) {
        return pw.to_string();
    }
    let all: Vec<_> = stored.into_iter().collect();
    if let Some(id) = draft_id.filter(|s| !s.is_empty()) {
        if let Some((_, id_identity, pw)) = all.iter().find(|(sid, _, _)| *sid == id) {
            if id_identity == draft_identity {
                return (*pw).to_string();
            }
            return String::new();
        }
    }
    let matches: Vec<_> = all
        .into_iter()
        .filter(|(_, ident, _)| ident == draft_identity)
        .collect();
    if matches.len() == 1 {
        matches[0].2.to_string()
    } else {
        String::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_guard_rejects_traversal_and_unc() {
        assert_eq!(samba_relative_path("").unwrap(), "");
        assert_eq!(samba_relative_path("/").unwrap(), "");
        assert_eq!(samba_relative_path(".").unwrap(), "");
        assert_eq!(
            samba_relative_path("/docs/2026/a.txt").unwrap(),
            "docs\\2026\\a.txt"
        );
        assert!(samba_relative_path("../secret").is_err());
        assert!(samba_relative_path("a/../b").is_err());
        assert!(samba_relative_path("\\\\server\\share").is_err());
        assert!(samba_relative_path("//server/share").is_err());
        assert!(samba_relative_path("bad:name").is_err());
        assert!(samba_relative_path("bad.").is_err());
    }

    #[test]
    fn blank_password_guard_prevents_endpoint_swap_leak() {
        let orig = SambaIdentity::from_fields("192.168.1.10", 445, "Media", "", "alice");
        let changed_host = SambaIdentity::from_fields("192.168.1.99", 445, "Media", "", "alice");
        let stored = vec![("p1", orig.clone(), "secret123")];
        assert_eq!(
            resolve_editor_password(Some("p1"), &orig, None, stored.clone()),
            "secret123"
        );
        assert_eq!(
            resolve_editor_password(Some("p1"), &changed_host, Some(""), stored),
            ""
        );
    }
}

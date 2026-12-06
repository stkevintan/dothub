//! GitHub rule-set URL rewriting for `/gh/*` mirroring, plus local disk caching.

use crate::crypto::sha256_hex;
use anyhow::{bail, Result};
use regex::Regex;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

const ALLOWED_EXTS: &[&str] = &[".srs", ".mrs", ".json", ".yaml", ".yml", ".txt", ".list"];

fn raw_gh_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^https://raw\.githubusercontent\.com/(.+)$").unwrap())
}

fn jsdelivr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^https://cdn\.jsdelivr\.net/gh/([^/@]+)/([^/@]+)@([^/]+)/(.+)$").unwrap())
}

fn gh_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/[A-Za-z0-9._/@-]+$").unwrap())
}

/// Rewrite supported GitHub raw / jsDelivr rule URLs through `<mirror>/<owner>/<repo>/<ref>/<path>`.
pub fn rewrite_rule_url(url: &str, mirror: Option<&str>) -> String {
    let Some(mirror) = mirror else {
        return url.to_string();
    };
    let base = mirror.trim_end_matches('/');
    if let Some(c) = raw_gh_re().captures(url) {
        return format!("{base}/{}", &c[1]);
    }
    if let Some(c) = jsdelivr_re().captures(url) {
        return format!("{base}/{}/{}/{}/{}", &c[1], &c[2], &c[3], &c[4]);
    }
    url.to_string()
}

/// Validate a `/gh/<path>` tail and return the upstream raw.githubusercontent.com URL.
pub fn mirror_upstream(path: &str) -> Option<String> {
    if !gh_path_re().is_match(path) || path.contains("..") {
        return None;
    }
    let lower = path.to_ascii_lowercase();
    if !ALLOWED_EXTS.iter().any(|ext| lower.ends_with(ext)) {
        return None;
    }
    Some(format!("https://raw.githubusercontent.com/{path}"))
}

pub fn content_type_for_path(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        "text/yaml; charset=utf-8"
    } else if lower.ends_with(".txt") || lower.ends_with(".list") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

/// Disk-cached upstream fetcher (TTL default 6 hours).
pub async fn fetch_cached(
    client: &reqwest::Client,
    cache_dir: &Path,
    namespace: &str,
    url: &str,
    ttl: Duration,
) -> Result<Vec<u8>> {
    let dir = cache_dir.join(namespace);
    let key = sha256_hex(url);
    let file = dir.join(format!("{key}.bin"));

    if let Ok(meta) = tokio::fs::metadata(&file).await {
        if let Ok(modified) = meta.modified() {
            if let Ok(age) = SystemTime::now().duration_since(modified) {
                if age < ttl {
                    if let Ok(bytes) = tokio::fs::read(&file).await {
                        return Ok(bytes);
                    }
                }
            }
        }
    }

    match client.get(url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let bytes = resp.bytes().await?.to_vec();
            let _ = tokio::fs::create_dir_all(&dir).await;
            let tmp = unique_tmp(&dir, &key);
            if tokio::fs::write(&tmp, &bytes).await.is_ok() {
                let _ = tokio::fs::rename(&tmp, &file).await;
            }
            Ok(bytes)
        }
        Ok(resp) => {
            if let Ok(stale) = tokio::fs::read(&file).await {
                return Ok(stale);
            }
            bail!("upstream returned HTTP {}", resp.status().as_u16());
        }
        Err(e) => {
            if let Ok(stale) = tokio::fs::read(&file).await {
                return Ok(stale);
            }
            bail!("upstream fetch failed: {e}");
        }
    }
}

fn unique_tmp(dir: &Path, prefix: &str) -> PathBuf {
    let suffix = crate::crypto::random_token(6);
    dir.join(format!(".{prefix}.{suffix}.tmp"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_raw_and_jsdelivr() {
        assert_eq!(
            rewrite_rule_url(
                "https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs",
                Some("https://sub.divcat.net/gh")
            ),
            "https://sub.divcat.net/gh/SagerNet/sing-geosite/rule-set/geosite-cn.srs"
        );
        assert_eq!(
            rewrite_rule_url(
                "https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/gfw.txt",
                Some("https://sub.divcat.net/gh")
            ),
            "https://sub.divcat.net/gh/Loyalsoldier/clash-rules/release/gfw.txt"
        );
        assert!(mirror_upstream("SagerNet/sing-geosite/rule-set/geosite-cn.srs").is_some());
        assert!(mirror_upstream("owner/repo/../secret.txt").is_none());
        assert!(mirror_upstream("owner/repo/main/script.sh").is_none());
    }
}

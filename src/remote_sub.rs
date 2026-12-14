//! Remote subscription fetching, parsing (Base64/URI/Clash YAML/sing-box JSON),
//! node filtering/renaming, and `Subscription-Userinfo` header parsing & aggregation.

use crate::import::{from_clash, parse_pasted};
use crate::schema::ProxyNode;
use anyhow::{anyhow, bail, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::time::Duration;
use url::Url;

/// Maximum upstream subscription response body size (10 MiB).
pub const MAX_REMOTE_SUB_BYTES: usize = 10 * 1024 * 1024;
/// Default User-Agent sent when fetching remote subscriptions (matches Clash/Mihomo).
pub const DEFAULT_REMOTE_UA: &str = "clash.meta/1.19.0";

/// Parsed `Subscription-Userinfo` header values.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscriptionUserinfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expire: Option<u64>,
}

impl SubscriptionUserinfo {
    pub fn is_empty(&self) -> bool {
        self.upload.is_none()
            && self.download.is_none()
            && self.total.is_none()
            && self.expire.is_none()
    }

    pub fn format_header(&self) -> Option<String> {
        let mut parts = Vec::new();
        if let Some(v) = self.upload {
            parts.push(format!("upload={v}"));
        }
        if let Some(v) = self.download {
            parts.push(format!("download={v}"));
        }
        if let Some(v) = self.total {
            parts.push(format!("total={v}"));
        }
        if let Some(v) = self.expire {
            parts.push(format!("expire={v}"));
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join("; "))
        }
    }
}

/// Parse an upstream `Subscription-Userinfo` header such as
/// `upload=1234; download=5678; total=107374182400; expire=1798761600`.
pub fn parse_userinfo(raw: &str) -> Option<SubscriptionUserinfo> {
    let mut info = SubscriptionUserinfo::default();
    for part in raw.split(';') {
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val_str = v.trim();
        // Some providers emit floats like `1.23e+10` or `12345.0`
        let parsed = val_str
            .parse::<u64>()
            .ok()
            .or_else(|| {
                val_str
                    .parse::<f64>()
                    .ok()
                    .filter(|f| f.is_finite() && *f >= 0.0 && *f <= u64::MAX as f64)
                    .map(|f| f as u64)
            });
        let Some(num) = parsed else {
            continue;
        };
        match key.as_str() {
            "upload" => info.upload = Some(num),
            "download" => info.download = Some(num),
            "total" => info.total = Some(num),
            "expire" => info.expire = Some(num),
            _ => {}
        }
    }
    if info.is_empty() {
        None
    } else {
        Some(info)
    }
}

/// Merge multiple upstream `Subscription-Userinfo` headers:
/// - Single item: preserved as-is.
/// - Multiple items: sums `upload`, `download`, `total` (saturating), and keeps the earliest
///   non-zero `expire` timestamp.
pub fn merge_userinfo(items: &[SubscriptionUserinfo]) -> Option<SubscriptionUserinfo> {
    if items.is_empty() {
        return None;
    }
    if items.len() == 1 {
        return Some(items[0].clone());
    }
    let mut upload: Option<u64> = None;
    let mut download: Option<u64> = None;
    let mut total: Option<u64> = None;
    let mut expire: Option<u64> = None;
    for item in items {
        if let Some(u) = item.upload {
            upload = Some(upload.unwrap_or(0).saturating_add(u));
        }
        if let Some(d) = item.download {
            download = Some(download.unwrap_or(0).saturating_add(d));
        }
        if let Some(t) = item.total {
            total = Some(total.unwrap_or(0).saturating_add(t));
        }
        if let Some(e) = item.expire {
            if e > 0 {
                expire = Some(match expire {
                    Some(cur) => cur.min(e),
                    None => e,
                });
            }
        }
    }
    let merged = SubscriptionUserinfo {
        upload,
        download,
        total,
        expire,
    };
    if merged.is_empty() {
        None
    } else {
        Some(merged)
    }
}

/// Validate a remote subscription URL (must be http/https with a host).
pub fn validate_remote_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("url must not be empty");
    }
    let parsed = Url::parse(trimmed).map_err(|e| anyhow!("invalid url: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => bail!("unsupported url scheme \"{other}\" (expected http or https)"),
    }
    if parsed.host_str().is_none_or(|h| h.is_empty()) {
        bail!("url must include a host");
    }
    Ok(trimmed.to_string())
}

/// Filter & rename options applied to nodes fetched from a remote subscription.
#[derive(Debug, Clone, Default)]
pub struct NodeProcessOptions<'a> {
    pub filter_invalid: bool,
    pub include_pattern: Option<&'a str>,
    pub exclude_pattern: Option<&'a str>,
    pub rename_prefix: Option<&'a str>,
    pub rename_pattern: Option<&'a str>,
    pub rename_replacement: Option<&'a str>,
}

/// Validate regex patterns before persisting a remote subscription.
pub fn validate_process_options(opts: &NodeProcessOptions<'_>) -> Result<()> {
    if let Some(p) = opts.include_pattern.filter(|s| !s.trim().is_empty()) {
        Regex::new(p).map_err(|e| anyhow!("invalid include_pattern regex: {e}"))?;
    }
    if let Some(p) = opts.exclude_pattern.filter(|s| !s.trim().is_empty()) {
        Regex::new(p).map_err(|e| anyhow!("invalid exclude_pattern regex: {e}"))?;
    }
    if let Some(p) = opts.rename_pattern.filter(|s| !s.trim().is_empty()) {
        Regex::new(p).map_err(|e| anyhow!("invalid rename_pattern regex: {e}"))?;
    }
    Ok(())
}

/// Heuristic check for airport info / traffic / expiry / placeholder nodes.
pub fn is_invalid_or_info_node(node: &ProxyNode) -> bool {
    let server = node.server().trim().to_ascii_lowercase();
    if node.port() == 0
        || server.is_empty()
        || matches!(
            server.as_str(),
            "127.0.0.1" | "0.0.0.0" | "localhost" | "::1" | "::" | "example.com"
        )
    {
        return true;
    }
    let name_lower = node.name().trim().to_ascii_lowercase();
    if name_lower.is_empty() {
        return true;
    }
    const INFO_KEYWORDS: &[&str] = &[
        "剩余流量",
        "套餐到期",
        "过期时间",
        "到期时间",
        "重置剩余",
        "距离下次重置",
        "流量重置",
        "最新官网",
        "官方网站",
        "官网",
        "最新网址",
        "防失联",
        "公告",
        "通知",
        "客服",
        "群组",
        "电报",
        "续费",
        "购买",
        "expire",
        "expired",
        "traffic",
        "remaining",
        "reset",
        "website",
        "official",
    ];
    INFO_KEYWORDS.iter().any(|kw| name_lower.contains(kw))
}

/// Apply invalid-node filtering, include/exclude regexes, regex rename, prefix,
/// and intra-source name deduplication.
pub fn process_remote_nodes(
    nodes: Vec<ProxyNode>,
    opts: &NodeProcessOptions<'_>,
) -> Result<(Vec<ProxyNode>, usize)> {
    let inc = opts
        .include_pattern
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Regex::new)
        .transpose()
        .map_err(|e| anyhow!("invalid include_pattern regex: {e}"))?;
    let exc = opts
        .exclude_pattern
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Regex::new)
        .transpose()
        .map_err(|e| anyhow!("invalid exclude_pattern regex: {e}"))?;
    let ren = opts
        .rename_pattern
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Regex::new)
        .transpose()
        .map_err(|e| anyhow!("invalid rename_pattern regex: {e}"))?;
    let ren_rep = opts.rename_replacement.unwrap_or("");
    let prefix = opts.rename_prefix.unwrap_or("");

    let mut out = Vec::with_capacity(nodes.len());
    let mut filtered_count = 0usize;
    let mut seen_names: HashSet<String> = HashSet::new();

    for mut node in nodes {
        if opts.filter_invalid && is_invalid_or_info_node(&node) {
            filtered_count += 1;
            continue;
        }
        let orig_name = node.name();
        if let Some(ref re) = inc {
            if !re.is_match(orig_name) {
                filtered_count += 1;
                continue;
            }
        }
        if let Some(ref re) = exc {
            if re.is_match(orig_name) {
                filtered_count += 1;
                continue;
            }
        }

        let mut new_name = if let Some(ref re) = ren {
            re.replace_all(orig_name, ren_rep).trim().to_string()
        } else {
            orig_name.trim().to_string()
        };
        if !prefix.is_empty() {
            new_name = format!("{prefix}{new_name}");
        }
        if new_name.trim().is_empty() {
            new_name = format!("{}-{}", node.kind(), node.server());
        }

        // Deduplicate within this remote source
        let mut final_name = new_name.clone();
        let mut suffix = 2usize;
        while seen_names.contains(&final_name) {
            final_name = format!("{new_name} #{suffix}");
            suffix += 1;
        }
        seen_names.insert(final_name.clone());
        node.set_name(final_name);
        out.push(node);
    }

    Ok((out, filtered_count))
}

fn try_decode_base64_sub(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains("://") || trimmed.contains("proxies:") {
        return None;
    }
    let cleaned: String = trimmed
        .chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    if cleaned.len() < 12
        || !cleaned
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return None;
    }
    let pad = (4 - (cleaned.len() % 4)) % 4;
    let padded = format!("{cleaned}{}", "=".repeat(pad));
    let bytes = STANDARD.decode(padded).ok()?;
    let text = String::from_utf8(bytes).ok()?;
    if text.contains("://") {
        Some(text)
    } else {
        None
    }
}

/// Benign Clash/Mihomo per-proxy metadata keys commonly emitted by subscription
/// providers that do not affect our core `ProxyNode` model.
const BENIGN_CLASH_KEYS: &[&str] = &[
    "tfo",
    "mptcp",
    "ip-version",
    "interface-name",
    "routing-mark",
    "benchmark-url",
    "benchmark-timeout",
    "disable-sni",
    "fast-open",
    "udp-over-tcp",
    "udp-over-tcp-version",
    "xudp",
    "packet-encoding",
    "global-padding",
    "authenticated-length",
    "reduce-rtt",
    "request-timeout",
    "heartbeat-interval",
    "disable-mtu-discovery",
    "max-open-streams",
    "idle-session-check-interval",
    "idle-session-timeout",
    "min-idle-session",
];

fn sanitize_clash_proxy(obj: &Map<String, Value>) -> Map<String, Value> {
    let mut cleaned = Map::with_capacity(obj.len());
    for (k, v) in obj {
        if BENIGN_CLASH_KEYS.contains(&k.as_str()) {
            continue;
        }
        cleaned.insert(k.clone(), v.clone());
    }
    cleaned
}

/// Parse an upstream subscription response body (Base64 URI list, plain URI list,
/// Clash/Mihomo YAML with `proxies:`, or sing-box JSON with `outbounds:`).
pub fn parse_remote_subscription_body(body: &str) -> (Vec<ProxyNode>, Vec<String>) {
    let trimmed = body.trim().trim_start_matches('\u{feff}');
    if trimmed.is_empty() {
        return (vec![], vec!["upstream response body is empty".to_string()]);
    }

    // 1. Base64-encoded share-link list (most common airport format)
    if let Some(decoded) = try_decode_base64_sub(trimmed) {
        return parse_pasted(&decoded, None);
    }

    // 2. Plain share-link lines
    let lines: Vec<&str> = trimmed
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    if !lines.is_empty() && lines.iter().any(|l| l.contains("://")) && !trimmed.contains("proxies:")
    {
        let uri_lines: Vec<&str> = lines
            .into_iter()
            .filter(|l| {
                l.split_once("://")
                    .is_some_and(|(s, _)| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric()))
            })
            .collect();
        if !uri_lines.is_empty() {
            return parse_pasted(&uri_lines.join("\n"), None);
        }
    }

    // 3. Clash/Mihomo YAML (with benign metadata stripped for real-world providers)
    if let Ok(Value::Object(root)) = serde_yaml::from_str::<Value>(trimmed) {
        if let Some(arr) = root.get("proxies").and_then(|v| v.as_array()) {
            let mut nodes = Vec::new();
            let mut warnings = Vec::new();
            for (idx, item) in arr.iter().enumerate() {
                let Some(obj) = item.as_object() else {
                    warnings.push(format!("proxy {}: not an object", idx + 1));
                    continue;
                };
                let cleaned = sanitize_clash_proxy(obj);
                match from_clash(&cleaned) {
                    Ok(n) => nodes.push(n),
                    Err(e) => {
                        let name = obj
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("unnamed");
                        warnings.push(format!("proxy {} ({name}): {e}", idx + 1));
                    }
                }
            }
            if nodes.is_empty() && warnings.is_empty() {
                warnings.push("no proxies found in Clash YAML".to_string());
            }
            return (nodes, warnings);
        }
    }

    // 4. Fallback to general parser (sing-box JSON, native node JSON, etc.)
    parse_pasted(trimmed, None)
}

#[derive(Debug, Clone)]
pub struct FetchedRemoteSub {
    pub nodes: Vec<ProxyNode>,
    pub raw_count: usize,
    pub filtered_count: usize,
    pub warnings: Vec<String>,
    pub userinfo: Option<String>,
    pub profile_update_interval: Option<u32>,
}

/// Fetch, parse, and process a remote subscription URL.
pub async fn fetch_remote_subscription(
    http: &reqwest::Client,
    url: &str,
    user_agent: Option<&str>,
    opts: &NodeProcessOptions<'_>,
) -> Result<FetchedRemoteSub> {
    let valid_url = validate_remote_url(url)?;
    validate_process_options(opts)?;

    let ua = user_agent
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_REMOTE_UA);

    let resp = http
        .get(&valid_url)
        .header(reqwest::header::USER_AGENT, ua)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| anyhow!("request failed: {}", e.without_url()))?;

    let status = resp.status();
    if !status.is_success() {
        bail!("upstream returned HTTP {}", status.as_u16());
    }

    let userinfo = resp
        .headers()
        .get("subscription-userinfo")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_userinfo)
        .and_then(|u| u.format_header());

    let profile_update_interval = resp
        .headers()
        .get("profile-update-interval")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|h| *h >= 1 && *h <= 8760);

    // Stream response bytes with hard cap to prevent OOM
    let mut resp = resp;
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| anyhow!("failed reading response body: {}", e.without_url()))?
    {
        if buf.len().saturating_add(chunk.len()) > MAX_REMOTE_SUB_BYTES {
            bail!("upstream response exceeds {} MiB limit", MAX_REMOTE_SUB_BYTES / (1024 * 1024));
        }
        buf.extend_from_slice(&chunk);
    }

    let body = String::from_utf8_lossy(&buf);
    let (parsed, warnings) = parse_remote_subscription_body(&body);
    let raw_count = parsed.len();
    if raw_count == 0 {
        let detail = warnings
            .first()
            .cloned()
            .unwrap_or_else(|| "no valid proxy nodes found".to_string());
        bail!("failed to parse remote subscription: {detail}");
    }

    let (nodes, filtered_count) = process_remote_nodes(parsed, opts)?;
    Ok(FetchedRemoteSub {
        nodes,
        raw_count,
        filtered_count,
        warnings,
        userinfo,
        profile_update_interval,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_and_merge_userinfo_works() {
        let u1 = parse_userinfo("upload=100; download=200; total=1000; expire=1800000000").unwrap();
        assert_eq!(u1.upload, Some(100));
        assert_eq!(u1.download, Some(200));
        assert_eq!(u1.total, Some(1000));
        assert_eq!(u1.expire, Some(1800000000));
        assert_eq!(
            u1.format_header().as_deref(),
            Some("upload=100; download=200; total=1000; expire=1800000000")
        );

        let u2 = parse_userinfo("upload=50; download=300; total=2000; expire=1750000000").unwrap();
        let merged = merge_userinfo(&[u1, u2]).unwrap();
        assert_eq!(merged.upload, Some(150));
        assert_eq!(merged.download, Some(500));
        assert_eq!(merged.total, Some(3000));
        assert_eq!(merged.expire, Some(1750000000));
    }

    #[test]
    fn parses_base64_and_clash_yaml_and_processes_nodes() {
        let raw_links = "ss://YWVzLTI1Ni1nY206cHc=@1.2.3.4:443#%E9%A6%99%E6%B8%AF%2001\n\
                         ss://YWVzLTI1Ni1nY206cHc=@1.2.3.5:443#%E5%89%A9%E4%BD%99%E6%B5%81%E9%87%8F%3A%20100GB\n\
                         ss://YWVzLTI1Ni1nY206cHc=@127.0.0.1:443#FakeLocal\n";
        let b64 = STANDARD.encode(raw_links);
        let (parsed, warnings) = parse_remote_subscription_body(&b64);
        assert!(warnings.is_empty(), "warnings: {warnings:?}");
        assert_eq!(parsed.len(), 3);

        let opts = NodeProcessOptions {
            filter_invalid: true,
            include_pattern: None,
            exclude_pattern: None,
            rename_prefix: Some("[Airport] "),
            rename_pattern: Some(r"香港\s*(\d+)"),
            rename_replacement: Some("HK-$1"),
        };
        let (processed, filtered) = process_remote_nodes(parsed, &opts).unwrap();
        assert_eq!(filtered, 2);
        assert_eq!(processed.len(), 1);
        assert_eq!(processed[0].name(), "[Airport] HK-01");

        // Clash YAML with benign extra keys (tfo, mptcp, ip-version)
        let clash_yaml = r#"
proxies:
  - name: "JP 01"
    type: ss
    server: 5.6.7.8
    port: 8388
    cipher: aes-256-gcm
    password: secret
    udp: true
    tfo: true
    mptcp: false
    ip-version: ipv4
"#;
        let (clash_nodes, clash_warnings) = parse_remote_subscription_body(clash_yaml);
        assert!(clash_warnings.is_empty(), "warnings: {clash_warnings:?}");
        assert_eq!(clash_nodes.len(), 1);
        assert_eq!(clash_nodes[0].name(), "JP 01");
    }

    #[tokio::test]
    async fn fetch_error_strips_secret_url_token() {
        // Bind and immediately drop a TCP listener so the port refuses connections quickly
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);

        let http = reqwest::Client::new();
        let url = format!("http://{addr}/sub?token=super-secret-provider-token-xyz");
        let err = fetch_remote_subscription(&http, &url, None, &NodeProcessOptions::default())
            .await
            .unwrap_err();
        let msg = err.to_string();
        assert!(
            !msg.contains("super-secret-provider-token-xyz"),
            "error leaked upstream token: {msg}"
        );
    }
}

//! Rule store (`rule-sets/<name>.(yaml|json)` and legacy `lists/<name>.yaml`):
//! parsing local/remote rule sets, Clash/sing-box conversion, and SSRF protection.

use crate::schema::{is_valid_cidr, is_valid_domain, is_valid_list_name, keyword_re};
use anyhow::{anyhow, bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use url::Url;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct RuleList {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domain: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domain_suffix: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domain_keyword: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domain_regex: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ip_cidr: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub process_name: Vec<String>,
}

impl RuleList {
    pub fn is_empty(&self) -> bool {
        self.domain.is_empty()
            && self.domain_suffix.is_empty()
            && self.domain_keyword.is_empty()
            && self.domain_regex.is_empty()
            && self.ip_cidr.is_empty()
            && self.process_name.is_empty()
    }

    pub fn has_domains(&self) -> bool {
        !self.domain.is_empty()
            || !self.domain_suffix.is_empty()
            || !self.domain_keyword.is_empty()
            || !self.domain_regex.is_empty()
    }

    /// Render to sing-box source rule-set JSON (version 3).
    pub fn to_singbox_json(&self, compact: bool) -> String {
        let mut rules = Vec::new();
        if self.has_domains() {
            let mut m = serde_json::Map::new();
            if !self.domain.is_empty() {
                m.insert("domain".to_string(), json!(self.domain));
            }
            if !self.domain_suffix.is_empty() {
                m.insert("domain_suffix".to_string(), json!(self.domain_suffix));
            }
            if !self.domain_keyword.is_empty() {
                m.insert("domain_keyword".to_string(), json!(self.domain_keyword));
            }
            if !self.domain_regex.is_empty() {
                m.insert("domain_regex".to_string(), json!(self.domain_regex));
            }
            rules.push(Value::Object(m));
        }
        if !self.ip_cidr.is_empty() {
            rules.push(json!({ "ip_cidr": self.ip_cidr }));
        }
        if !self.process_name.is_empty() {
            rules.push(json!({ "process_name": self.process_name }));
        }
        let doc = json!({ "version": 3, "rules": rules });
        if compact {
            serde_json::to_string(&doc).unwrap()
        } else {
            serde_json::to_string_pretty(&doc).unwrap() + "\n"
        }
    }

    /// Render to mihomo classical text format (`.list`).
    pub fn to_mihomo_text(&self) -> String {
        let mut lines = Vec::new();
        for d in &self.domain {
            lines.push(format!("DOMAIN,{d}"));
        }
        for d in &self.domain_suffix {
            lines.push(format!("DOMAIN-SUFFIX,{}", d.trim_start_matches('.')));
        }
        for k in &self.domain_keyword {
            lines.push(format!("DOMAIN-KEYWORD,{k}"));
        }
        for r in &self.domain_regex {
            lines.push(format!("DOMAIN-REGEX,{r}"));
        }
        for c in &self.ip_cidr {
            let kind = if c.contains(':') { "IP-CIDR6" } else { "IP-CIDR" };
            lines.push(format!("{kind},{c}"));
        }
        for p in &self.process_name {
            lines.push(format!("PROCESS-NAME,{p}"));
        }
        lines.join("\n") + "\n"
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteRuleSet {
    pub behavior: Option<String>,
    pub format: Option<String>,
    pub mihomo: Option<String>,
    pub singbox: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StoredRuleSet {
    Local(RuleList),
    Remote(RemoteRuleSet),
}

/// Basic SSRF guard for public https:// upstream URLs.
pub fn is_safe_upstream_url(u: &str) -> bool {
    let Ok(parsed) = Url::parse(u) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    if lower.is_empty() || lower == "localhost" || lower.ends_with(".local") || lower.ends_with(".internal") {
        return false;
    }
    if lower.contains(':') || lower.starts_with('[') {
        return false;
    }
    if let Ok(ip) = lower.parse::<std::net::Ipv4Addr>() {
        let [a, b, _, _] = ip.octets();
        if a == 10
            || a == 127
            || a == 0
            || (a == 169 && b == 254)
            || (a == 172 && (16..=31).contains(&b))
            || (a == 192 && b == 168)
            || (a == 100 && (64..=127).contains(&b))
        {
            return false;
        }
    }
    true
}

pub fn infer_mihomo_format(url: &str) -> &'static str {
    let p = Url::parse(url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default();
    if p.ends_with(".mrs") {
        "mrs"
    } else if p.ends_with(".yaml")
        || p.ends_with(".yml")
        || (p.ends_with(".txt")
            && (p.contains("/loyalsoldier/clash-rules/") || p.contains("/loyalsoldier/clash-rules@")))
    {
        "yaml"
    } else {
        "text"
    }
}

pub fn url_pathname_lower(url: &str) -> String {
    Url::parse(url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_default()
}

pub fn parse_rule_set_path(path: &str) -> Option<(String, &'static str)> {
    let rest = path.strip_prefix("rule-sets/")?;
    let (name, ext) = if let Some(n) = rest.strip_suffix(".yaml") {
        (n, "yaml")
    } else {
        let n = rest.strip_suffix(".json")?;
        (n, "json")
    };
    if name.is_empty()
        || name.starts_with('/')
        || name.ends_with('/')
        || name.contains("//")
        || name.split('/').any(|s| s == "." || s == "..")
    {
        return None;
    }
    Some((name.to_string(), ext))
}

#[derive(Debug, Clone)]
pub struct RuleSetEntry {
    pub content: String,
    pub ext: &'static str,
}

pub fn collect_rule_sets<'a>(files: impl IntoIterator<Item = (&'a str, &'a str)>) -> Result<BTreeMap<String, RuleSetEntry>> {
    let mut out = BTreeMap::new();
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    for (p, content) in files {
        let Some((name, ext)) = parse_rule_set_path(p) else {
            continue;
        };
        if let Some(prev) = seen.get(&name) {
            bail!("duplicate rule set \"{name}\" ({prev} and {p}); keep only one");
        }
        seen.insert(name.clone(), p.to_string());
        out.insert(
            name,
            RuleSetEntry {
                content: content.to_string(),
                ext,
            },
        );
    }
    Ok(out)
}

fn dedupe(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

fn strip_quotes(s: &str) -> &str {
    let t = s.trim();
    if (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
        || (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
    {
        t[1..t.len() - 1].trim()
    } else {
        t
    }
}

const KNOWN_UNSUPPORTED_CLASH: &[&str] = &[
    "GEOIP", "GEOSITE", "DST-PORT", "SRC-PORT", "SRC-IP-CIDR", "SRC-IP-CIDR6",
    "IN-PORT", "IN-TYPE", "IN-USER", "IN-NAME", "PROCESS-PATH", "PROCESS-PATH-REGEX",
    "PROCESS-NAME-REGEX", "NETWORK", "UID", "DSCP", "RULE-SET", "AND", "OR", "NOT",
    "SUB-RULE", "MATCH",
];

fn parse_clash_entries<'a>(
    items: impl IntoIterator<Item = &'a str>,
    behavior: Option<&str>,
    strict: bool,
    context: &str,
) -> Result<RuleList> {
    let mut domain = Vec::new();
    let mut domain_suffix = Vec::new();
    let mut domain_keyword = Vec::new();
    let mut domain_regex = Vec::new();
    let mut ip_cidr = Vec::new();
    let mut process_name = Vec::new();

    for raw in items {
        let line = strip_quotes(raw);
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        if line.contains(',') && (behavior == Some("classical") || behavior.is_none()) {
            let parts: Vec<&str> = line.split(',').map(str::trim).collect();
            let kind = parts[0].to_ascii_uppercase();
            let val = parts.get(1).copied().unwrap_or("");
            match kind.as_str() {
                "DOMAIN" if is_valid_domain(val) => {
                    domain.push(val.to_string());
                    continue;
                }
                "DOMAIN-SUFFIX" if is_valid_domain(val.trim_start_matches('.')) => {
                    domain_suffix.push(val.trim_start_matches('.').to_string());
                    continue;
                }
                "DOMAIN-KEYWORD" if keyword_re().is_match(val) => {
                    domain_keyword.push(val.to_string());
                    continue;
                }
                "DOMAIN-REGEX" if !val.is_empty() && !val.contains('\r') && !val.contains('\n') => {
                    domain_regex.push(val.to_string());
                    continue;
                }
                "IP-CIDR" | "IP-CIDR6" if is_valid_cidr(val) => {
                    ip_cidr.push(val.to_string());
                    continue;
                }
                "PROCESS-NAME" if !val.is_empty() => {
                    process_name.push(val.to_string());
                    continue;
                }
                k if KNOWN_UNSUPPORTED_CLASH.contains(&k) => continue,
                _ => {
                    if strict {
                        bail!("{context}: unsupported or invalid Clash rule \"{line}\"");
                    }
                    continue;
                }
            }
        }
        if behavior == Some("ipcidr") || (behavior.is_none() && is_valid_cidr(line)) {
            if is_valid_cidr(line) {
                ip_cidr.push(line.to_string());
                continue;
            }
            if strict {
                bail!("{context}: not a valid CIDR \"{line}\"");
            }
            continue;
        }
        if behavior == Some("domain") || behavior.is_none() {
            if let Some(rest) = line.strip_prefix("+.") {
                if is_valid_domain(rest) {
                    domain_suffix.push(rest.to_string());
                    continue;
                }
            } else if let Some(rest) = line.strip_prefix('.') {
                if is_valid_domain(rest) {
                    domain_suffix.push(line.to_string());
                    continue;
                }
            } else if let Some(rest) = line.strip_prefix("*.") {
                if is_valid_domain(rest) {
                    domain_regex.push(format!("^[^.]+\\.{}$", regex::escape(rest)));
                    continue;
                }
            } else if is_valid_domain(line) {
                domain.push(line.to_string());
                continue;
            }
            if strict {
                bail!("{context}: not a valid domain or rule \"{line}\"");
            }
            continue;
        }
        if strict {
            bail!("{context}: invalid entry \"{line}\"");
        }
    }

    let out = RuleList {
        domain: dedupe(domain),
        domain_suffix: dedupe(domain_suffix),
        domain_keyword: dedupe(domain_keyword),
        domain_regex: dedupe(domain_regex),
        ip_cidr: dedupe(ip_cidr),
        process_name: dedupe(process_name),
    };
    if out.is_empty() {
        bail!("{context}: no convertible rules found");
    }
    Ok(out)
}

/// Fast line parser for standard Clash YAML `payload:\n  - '...'` (Rust handles 200k+ lines in a few ms!).
pub fn parse_clash_rule_set(text: &str, behavior: Option<&str>, strict: bool, context: &str) -> Result<RuleList> {
    let trimmed = text.trim_start();
    if trimmed.starts_with("payload:") || text.lines().any(|l| l.trim_start().starts_with("payload:")) {
        // Fast path for standard block sequence `payload:\n  - ...`
        let mut found = false;
        let mut fast_ok = true;
        let mut items: Vec<&str> = Vec::new();
        for line in text.lines() {
            let t = line.trim();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            if !found {
                if let Some(rest) = t.strip_prefix("payload:") {
                    let r = rest.trim();
                    if r.is_empty() || r.starts_with('#') {
                        found = true;
                        continue;
                    }
                }
                fast_ok = false;
                break;
            }
            if let Some(rest) = t.strip_prefix("- ") {
                let item = rest.trim();
                if item.starts_with('[') || item.starts_with('{') {
                    fast_ok = false;
                    break;
                }
                items.push(item);
            } else {
                fast_ok = false;
                break;
            }
        }
        if found && fast_ok {
            return parse_clash_entries(items, behavior, strict, context);
        }
        // Fallback to serde_yaml
        let val: Value = serde_yaml::from_str(text).map_err(|e| anyhow!("{context}: {e}"))?;
        if let Some(arr) = val.get("payload").and_then(|v| v.as_array()) {
            let strs: Vec<String> = arr
                .iter()
                .filter_map(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                })
                .collect();
            return parse_clash_entries(strs.iter().map(String::as_str), behavior, strict, context);
        }
    }
    parse_clash_entries(text.lines(), behavior, strict, context)
}

fn as_strings(v: Option<&Value>) -> Vec<&str> {
    match v {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(arr)) => arr.iter().filter_map(|x| x.as_str()).collect(),
        _ => vec![],
    }
}

pub fn parse_singbox_rule_set_value(data: &Value, strict: bool, context: &str) -> Result<RuleList> {
    let Some(obj) = data.as_object() else {
        bail!("{context}: expected a sing-box rule-set object");
    };
    let Some(rules) = obj.get("rules").and_then(|v| v.as_array()) else {
        bail!("{context}: missing \"rules\" array");
    };
    let mut domain = Vec::new();
    let mut domain_suffix = Vec::new();
    let mut domain_keyword = Vec::new();
    let mut domain_regex = Vec::new();
    let mut ip_cidr = Vec::new();
    let mut process_name = Vec::new();

    const DOMAIN_KEYS: &[&str] = &["domain", "domain_suffix", "domain_keyword", "domain_regex"];
    const SUPPORTED_KEYS: &[&str] = &[
        "domain", "domain_suffix", "domain_keyword", "domain_regex", "ip_cidr", "process_name", "type", "invert",
    ];

    #[allow(clippy::too_many_arguments)]
    fn visit(
        rule: &Value,
        strict: bool,
        context: &str,
        domain: &mut Vec<String>,
        domain_suffix: &mut Vec<String>,
        domain_keyword: &mut Vec<String>,
        domain_regex: &mut Vec<String>,
        ip_cidr: &mut Vec<String>,
        process_name: &mut Vec<String>,
    ) -> Result<()> {
        let Some(r) = rule.as_object() else {
            return Ok(());
        };
        if r.get("invert").and_then(|v| v.as_bool()) == Some(true) {
            if strict {
                bail!("{context}: inverted sing-box rules cannot be converted to Clash");
            }
            return Ok(());
        }
        if r.get("type").and_then(|v| v.as_str()) == Some("logical") {
            if r.get("mode").and_then(|v| v.as_str()) == Some("or") {
                if let Some(sub) = r.get("rules").and_then(|v| v.as_array()) {
                    for s in sub {
                        visit(s, strict, context, domain, domain_suffix, domain_keyword, domain_regex, ip_cidr, process_name)?;
                    }
                    return Ok(());
                }
            }
            if strict {
                bail!("{context}: logical sing-box rules (other than OR) cannot be converted to Clash");
            }
            return Ok(());
        }
        let unsupported: Vec<&str> = r
            .keys()
            .filter(|k| !r.get(*k).is_none_or(|v| v.is_null()) && !SUPPORTED_KEYS.contains(&k.as_str()))
            .map(String::as_str)
            .collect();
        if !unsupported.is_empty() {
            if strict {
                bail!("{context}: unsupported sing-box matcher(s) \"{}\" cannot be converted safely", unsupported.join(", "));
            }
            return Ok(());
        }
        let has_domain = DOMAIN_KEYS.iter().any(|k| !as_strings(r.get(*k)).is_empty());
        let has_ip = !as_strings(r.get("ip_cidr")).is_empty();
        let has_proc = !as_strings(r.get("process_name")).is_empty();
        let groups = usize::from(has_domain) + usize::from(has_ip) + usize::from(has_proc);
        if groups > 1 {
            if strict {
                bail!("{context}: combined sing-box rule (mixing domain, ip_cidr, or process_name) cannot be split into OR rules");
            }
            return Ok(());
        }
        if has_domain {
            for v in as_strings(r.get("domain")) {
                let t = v.trim();
                if is_valid_domain(t) {
                    domain.push(t.to_string());
                }
            }
            for v in as_strings(r.get("domain_suffix")) {
                let t = v.trim();
                if is_valid_domain(t.trim_start_matches('.')) {
                    domain_suffix.push(t.to_string());
                }
            }
            for v in as_strings(r.get("domain_keyword")) {
                let t = v.trim();
                if keyword_re().is_match(t) {
                    domain_keyword.push(t.to_string());
                }
            }
            for v in as_strings(r.get("domain_regex")) {
                let t = v.trim();
                if !t.is_empty() && !t.contains('\r') && !t.contains('\n') {
                    domain_regex.push(t.to_string());
                }
            }
        } else if has_ip {
            for v in as_strings(r.get("ip_cidr")) {
                let t = v.trim();
                if is_valid_cidr(t) {
                    ip_cidr.push(t.to_string());
                }
            }
        } else if has_proc {
            for v in as_strings(r.get("process_name")) {
                let t = v.trim();
                if !t.is_empty() && !t.contains('\r') && !t.contains('\n') && !t.contains(',') {
                    process_name.push(t.to_string());
                }
            }
        }
        Ok(())
    }

    for r in rules {
        visit(r, strict, context, &mut domain, &mut domain_suffix, &mut domain_keyword, &mut domain_regex, &mut ip_cidr, &mut process_name)?;
    }

    let out = RuleList {
        domain: dedupe(domain),
        domain_suffix: dedupe(domain_suffix),
        domain_keyword: dedupe(domain_keyword),
        domain_regex: dedupe(domain_regex),
        ip_cidr: dedupe(ip_cidr),
        process_name: dedupe(process_name),
    };
    if out.is_empty() {
        bail!("{context}: no convertible rules found");
    }
    Ok(out)
}

pub fn parse_singbox_rule_set(text: &str, strict: bool, context: &str) -> Result<RuleList> {
    let val: Value = serde_json::from_str(text)
        .or_else(|_| serde_yaml::from_str(text))
        .map_err(|e| anyhow!("{context}: {e}"))?;
    parse_singbox_rule_set_value(&val, strict, context)
}

pub fn parse_rule_set_file(name: &str, content: &str, dir: &str, ext: &str) -> Result<StoredRuleSet> {
    let file = format!("{dir}/{name}.{ext}");
    if !is_valid_list_name(name) {
        bail!("{file}: invalid rule-set name");
    }
    if content.trim().is_empty() {
        bail!("{file}: a list needs at least one entry");
    }

    let parsed_val: Value = if ext == "json" {
        serde_json::from_str(content).map_err(|e| anyhow!("{file}: invalid JSON: {e}"))?
    } else {
        match serde_yaml::from_str::<Value>(content) {
            Ok(v) if v.is_object() => v,
            Ok(_) | Err(_) => {
                // Plain-text Clash rules pasted directly
                let rl = parse_clash_rule_set(content, None, true, &file)?;
                return Ok(StoredRuleSet::Local(rl));
            }
        }
    };

    let Some(obj) = parsed_val.as_object() else {
        bail!("{file}: expected a mapping or JSON object");
    };

    if let Some(t) = obj.get("type") {
        let Some(ts) = t.as_str() else {
            bail!("{file}: type must be \"local\" or \"remote\"");
        };
        if ts != "local" && ts != "remote" {
            bail!("{file}: type must be \"local\" or \"remote\"");
        }
    }

    let is_remote = obj.get("type").and_then(|v| v.as_str()) == Some("remote")
        || (obj.get("type").is_none()
            && !obj.contains_key("payload")
            && !obj.contains_key("rules")
            && (obj.contains_key("mihomo") || obj.contains_key("singbox")));

    if is_remote {
        const ALLOWED: &[&str] = &["type", "behavior", "format", "mihomo", "singbox"];
        let extra: Vec<&str> = obj.keys().filter(|k| !ALLOWED.contains(&k.as_str())).map(String::as_str).collect();
        if !extra.is_empty() {
            bail!("{file}: unexpected key(s): {}", extra.join(", "));
        }
        let mihomo = obj.get("mihomo").and_then(|v| v.as_str()).map(String::from);
        let singbox = obj.get("singbox").and_then(|v| v.as_str()).map(String::from);
        let behavior = obj.get("behavior").and_then(|v| v.as_str()).map(String::from);
        let format = obj.get("format").and_then(|v| v.as_str()).map(String::from);
        if mihomo.is_none() && singbox.is_none() {
            bail!("{file}: remote rule set needs at least one of mihomo or singbox URL");
        }
        if let Some(ref b) = behavior {
            if !matches!(b.as_str(), "domain" | "ipcidr" | "classical") {
                bail!("{file}: behavior must be domain, ipcidr, or classical");
            }
        }
        if let Some(ref f) = format {
            if !matches!(f.as_str(), "mrs" | "yaml" | "text") {
                bail!("{file}: format must be mrs, yaml, or text");
            }
        }
        if let Some(ref m) = mihomo {
            if !is_safe_upstream_url(m) {
                bail!("{file}: mihomo must be a public https:// URL");
            }
            if behavior.is_none() {
                bail!("{file}: behavior (domain, ipcidr, or classical) is required when mihomo URL is set");
            }
            if singbox.is_none() && url_pathname_lower(m).ends_with(".mrs") {
                bail!("{file}: binary .mrs rule sets cannot be auto-converted for sing-box; add a singbox URL or use a text/yaml Clash source");
            }
        }
        if let Some(ref s) = singbox {
            if !is_safe_upstream_url(s) {
                bail!("{file}: singbox must be a public https:// URL");
            }
            if mihomo.is_none() && url_pathname_lower(s).ends_with(".srs") {
                bail!("{file}: binary .srs rule sets cannot be auto-converted for mihomo; add a mihomo URL or use a .json sing-box source");
            }
        }
        return Ok(StoredRuleSet::Remote(RemoteRuleSet {
            behavior,
            format,
            mihomo,
            singbox,
        }));
    }

    // Local rule set: payload, sing-box rules, or structured fields
    if obj.contains_key("payload") {
        const ALLOWED: &[&str] = &["type", "behavior", "payload"];
        let extra: Vec<&str> = obj.keys().filter(|k| !ALLOWED.contains(&k.as_str())).map(String::as_str).collect();
        if !extra.is_empty() {
            bail!("{file}: unexpected key(s) with payload: {}", extra.join(", "));
        }
        let arr = obj
            .get("payload")
            .and_then(|v| v.as_array())
            .ok_or_else(|| anyhow!("{file}: payload must be a list"))?;
        let behavior = obj.get("behavior").and_then(|v| v.as_str());
        if let Some(b) = behavior {
            if !matches!(b, "domain" | "ipcidr" | "classical") {
                bail!("{file}: behavior must be domain, ipcidr, or classical");
            }
        }
        let strs: Vec<String> = arr
            .iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .collect();
        let rl = parse_clash_entries(strs.iter().map(String::as_str), behavior, true, &file)?;
        return Ok(StoredRuleSet::Local(rl));
    }

    if obj.get("rules").is_some_and(|v| v.is_array()) {
        const ALLOWED: &[&str] = &["type", "version", "rules"];
        let extra: Vec<&str> = obj.keys().filter(|k| !ALLOWED.contains(&k.as_str())).map(String::as_str).collect();
        if !extra.is_empty() {
            bail!("{file}: unexpected key(s) with sing-box rules: {}", extra.join(", "));
        }
        let rl = parse_singbox_rule_set_value(&parsed_val, true, &file)?;
        return Ok(StoredRuleSet::Local(rl));
    }

    const LOCAL_KEYS: &[&str] = &[
        "type", "domain", "domain_suffix", "domain_keyword", "domain_regex", "ip_cidr", "process_name",
    ];
    let extra: Vec<&str> = obj.keys().filter(|k| !LOCAL_KEYS.contains(&k.as_str())).map(String::as_str).collect();
    if !extra.is_empty() {
        bail!("{file}: unexpected key(s): {}", extra.join(", "));
    }
    let read_list = |key: &str, check: fn(&str) -> bool, what: &str| -> Result<Vec<String>> {
        let Some(v) = obj.get(key) else {
            return Ok(vec![]);
        };
        let arr = v.as_array().ok_or_else(|| anyhow!("{file}: {key} must be a list"))?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let s = item
                .as_str()
                .ok_or_else(|| anyhow!("{file}: {key} entries must be strings"))?
                .trim();
            if !check(s) {
                bail!("{file}: {key}: \"{s}\" is not a valid {what}");
            }
            out.push(s.to_string());
        }
        Ok(out)
    };
    let rl = RuleList {
        domain: read_list("domain", is_valid_domain, "domain")?,
        domain_suffix: read_list("domain_suffix", |v| is_valid_domain(v.trim_start_matches('.')), "domain suffix")?,
        domain_keyword: read_list("domain_keyword", |v| keyword_re().is_match(v), "keyword")?,
        domain_regex: read_list("domain_regex", |v| !v.is_empty() && !v.contains('\r') && !v.contains('\n'), "domain regex")?,
        ip_cidr: read_list("ip_cidr", is_valid_cidr, "CIDR")?,
        process_name: read_list("process_name", |v| !v.is_empty() && !v.contains('\r') && !v.contains('\n') && !v.contains(','), "process name")?,
    };
    if rl.is_empty() {
        bail!("{file}: a list needs at least one entry");
    }
    Ok(StoredRuleSet::Local(rl))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_loyalsoldier_payload_and_renders() {
        let raw = "payload:\n  - '+.google.com'\n  - 'exact.org'\n  - '.sub.net'\n";
        let rl = parse_clash_rule_set(raw, Some("domain"), false, "test").unwrap();
        assert_eq!(rl.domain, vec!["exact.org"]);
        assert_eq!(rl.domain_suffix, vec!["google.com", ".sub.net"]);
        let sb = rl.to_singbox_json(true);
        assert!(sb.contains("\"version\":3"));
        assert!(sb.contains("\"google.com\""));
    }
}

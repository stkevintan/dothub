//! Core domain types & validation for proxy nodes, routing rules, groups, and subscriptions.

use anyhow::{anyhow, bail, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

pub const NODE_FORMAT: &str = "sub-worker/node@1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TlsConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sni: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub insecure: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alpn: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RealityConfig {
    pub public_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Transport {
    Ws {
        #[serde(skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        host: Option<String>,
    },
    Grpc {
        service_name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ObfsConfig {
    #[serde(rename = "type")]
    pub kind: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ProxyNode {
    Ss {
        name: String,
        server: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        udp: Option<bool>,
        method: String,
        #[serde(default)]
        password: String,
    },
    Vmess {
        name: String,
        server: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        udp: Option<bool>,
        uuid: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        security: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tls: Option<TlsConfig>,
        #[serde(skip_serializing_if = "Option::is_none")]
        transport: Option<Transport>,
    },
    Vless {
        name: String,
        server: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        udp: Option<bool>,
        uuid: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        flow: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tls: Option<TlsConfig>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reality: Option<RealityConfig>,
        #[serde(skip_serializing_if = "Option::is_none")]
        transport: Option<Transport>,
    },
    Trojan {
        name: String,
        server: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        udp: Option<bool>,
        password: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tls: Option<TlsConfig>,
        #[serde(skip_serializing_if = "Option::is_none")]
        transport: Option<Transport>,
    },
    Hysteria2 {
        name: String,
        server: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        udp: Option<bool>,
        password: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        up_mbps: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        down_mbps: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        obfs: Option<ObfsConfig>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tls: Option<TlsConfig>,
    },
    Tuic {
        name: String,
        server: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        udp: Option<bool>,
        uuid: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        password: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        congestion_control: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tls: Option<TlsConfig>,
    },
    Anytls {
        name: String,
        server: String,
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        udp: Option<bool>,
        password: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tls: Option<TlsConfig>,
    },
}

impl ProxyNode {
    pub fn name(&self) -> &str {
        match self {
            ProxyNode::Ss { name, .. }
            | ProxyNode::Vmess { name, .. }
            | ProxyNode::Vless { name, .. }
            | ProxyNode::Trojan { name, .. }
            | ProxyNode::Hysteria2 { name, .. }
            | ProxyNode::Tuic { name, .. }
            | ProxyNode::Anytls { name, .. } => name,
        }
    }

    pub fn set_name(&mut self, new_name: String) {
        match self {
            ProxyNode::Ss { name, .. }
            | ProxyNode::Vmess { name, .. }
            | ProxyNode::Vless { name, .. }
            | ProxyNode::Trojan { name, .. }
            | ProxyNode::Hysteria2 { name, .. }
            | ProxyNode::Tuic { name, .. }
            | ProxyNode::Anytls { name, .. } => *name = new_name,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            ProxyNode::Ss { .. } => "ss",
            ProxyNode::Vmess { .. } => "vmess",
            ProxyNode::Vless { .. } => "vless",
            ProxyNode::Trojan { .. } => "trojan",
            ProxyNode::Hysteria2 { .. } => "hysteria2",
            ProxyNode::Tuic { .. } => "tuic",
            ProxyNode::Anytls { .. } => "anytls",
        }
    }

    pub fn server(&self) -> &str {
        match self {
            ProxyNode::Ss { server, .. }
            | ProxyNode::Vmess { server, .. }
            | ProxyNode::Vless { server, .. }
            | ProxyNode::Trojan { server, .. }
            | ProxyNode::Hysteria2 { server, .. }
            | ProxyNode::Tuic { server, .. }
            | ProxyNode::Anytls { server, .. } => server,
        }
    }

    pub fn port(&self) -> u16 {
        match self {
            ProxyNode::Ss { port, .. }
            | ProxyNode::Vmess { port, .. }
            | ProxyNode::Vless { port, .. }
            | ProxyNode::Trojan { port, .. }
            | ProxyNode::Hysteria2 { port, .. }
            | ProxyNode::Tuic { port, .. }
            | ProxyNode::Anytls { port, .. } => *port,
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self.name().trim().is_empty() {
            bail!("name: must not be empty");
        }
        if self.server().trim().is_empty() {
            bail!("server: must not be empty");
        }
        if self.port() == 0 {
            bail!("port: must be between 1 and 65535");
        }
        match self {
            ProxyNode::Ss { method, password, .. } => {
                if method.trim().is_empty() {
                    bail!("method: must not be empty");
                }
                if password.is_empty() && method != "none" && method != "plain" {
                    bail!("password: must not be empty");
                }
            }
            ProxyNode::Vmess { uuid, .. } => {
                if uuid.trim().is_empty() {
                    bail!("uuid: must not be empty");
                }
            }
            ProxyNode::Vless { uuid, reality, tls, .. } => {
                if uuid.trim().is_empty() {
                    bail!("uuid: must not be empty");
                }
                if let Some(r) = reality {
                    if r.public_key.trim().is_empty() {
                        bail!("reality.public_key: must not be empty");
                    }
                    if tls.is_none() {
                        bail!("reality requires tls");
                    }
                }
            }
            ProxyNode::Trojan { password, .. } => {
                if password.trim().is_empty() {
                    bail!("password: must not be empty");
                }
            }
            ProxyNode::Hysteria2 { password, obfs, up_mbps, down_mbps, .. } => {
                if password.trim().is_empty() {
                    bail!("password: must not be empty");
                }
                if let Some(o) = obfs {
                    if o.kind != "salamander" {
                        bail!("obfs.type: only \"salamander\" is supported");
                    }
                    if o.password.is_empty() {
                        bail!("obfs.password: must not be empty");
                    }
                }
                if let Some(u) = up_mbps {
                    if !u.is_finite() || *u <= 0.0 {
                        bail!("up_mbps: must be positive");
                    }
                }
                if let Some(d) = down_mbps {
                    if !d.is_finite() || *d <= 0.0 {
                        bail!("down_mbps: must be positive");
                    }
                }
            }
            ProxyNode::Tuic { uuid, congestion_control, .. } => {
                if uuid.trim().is_empty() {
                    bail!("uuid: must not be empty");
                }
                if let Some(cc) = congestion_control {
                    if !matches!(cc.as_str(), "cubic" | "new_reno" | "bbr") {
                        bail!("congestion_control: must be cubic, new_reno, or bbr");
                    }
                }
            }
            ProxyNode::Anytls { password, .. } => {
                if password.trim().is_empty() {
                    bail!("password: must not be empty");
                }
            }
        }
        Ok(())
    }

    /// Return a copy with credentials blanked out for returning to the portal UI.
    pub fn redact(&self) -> ProxyNode {
        let mut copy = self.clone();
        match &mut copy {
            ProxyNode::Ss { password, .. } => password.clear(),
            ProxyNode::Vmess { uuid, .. } => uuid.clear(),
            ProxyNode::Vless { uuid, .. } => uuid.clear(),
            ProxyNode::Trojan { password, .. } => password.clear(),
            ProxyNode::Hysteria2 { password, obfs, .. } => {
                password.clear();
                if let Some(o) = obfs {
                    o.password.clear();
                }
            }
            ProxyNode::Tuic { uuid, password, .. } => {
                uuid.clear();
                if let Some(p) = password {
                    p.clear();
                }
            }
            ProxyNode::Anytls { password, .. } => password.clear(),
        }
        copy
    }
}

/// Merge an edited JSON node object with the stored node so blanked secret fields keep their values.
pub fn merge_node_secrets(current: &ProxyNode, edited: &serde_json::Value) -> Result<ProxyNode> {
    let cur_val = serde_json::to_value(current)?;
    let Some(mut out) = edited.as_object().cloned() else {
        bail!("node must be a JSON object");
    };
    let cur_obj = cur_val.as_object().unwrap();
    let same_type = out.get("type") == cur_obj.get("type");
    if same_type {
        for k in ["password", "uuid"] {
            let empty = out
                .get(k)
                .map(|v| v.is_null() || v.as_str() == Some(""))
                .unwrap_or(true);
            if empty {
                if let Some(cv) = cur_obj.get(k) {
                    out.insert(k.to_string(), cv.clone());
                }
            }
        }
        if let (Some(eo), Some(co)) = (
            out.get_mut("obfs").and_then(|v| v.as_object_mut()),
            cur_obj.get("obfs").and_then(|v| v.as_object()),
        ) {
            let empty = eo
                .get("password")
                .map(|v| v.is_null() || v.as_str() == Some(""))
                .unwrap_or(true);
            if empty {
                if let Some(cp) = co.get("password") {
                    eo.insert("password".to_string(), cp.clone());
                }
            }
        }
    }
    let node: ProxyNode = serde_json::from_value(serde_json::Value::Object(out))
        .map_err(|e| anyhow!("invalid node: {e}"))?;
    node.validate()?;
    Ok(node)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupDef {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, alias = "proxies")]
    pub members: Option<Vec<String>>,
    #[serde(default, alias = "filter")]
    pub include: Option<String>,
    #[serde(default)]
    pub exclude: Option<String>,
    #[serde(default)]
    pub providers: Option<Vec<String>>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub interval: Option<u64>,
    #[serde(default)]
    pub tolerance: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum InlineRuleSet {
    List {
        list: String,
    },
    Remote {
        #[serde(default)]
        behavior: Option<String>,
        #[serde(default)]
        format: Option<String>,
        #[serde(default)]
        mihomo: Option<String>,
        #[serde(default)]
        singbox: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuleDef {
    #[serde(default)]
    pub domain: Option<Vec<String>>,
    #[serde(default)]
    pub domain_suffix: Option<Vec<String>>,
    #[serde(default)]
    pub domain_keyword: Option<Vec<String>>,
    #[serde(default)]
    pub ip_cidr: Option<Vec<String>>,
    #[serde(default)]
    pub ip_is_private: Option<bool>,
    #[serde(default)]
    pub rule_set: Option<Vec<String>>,
    #[serde(default)]
    pub process_name: Option<Vec<String>>,
    pub target: String,
    #[serde(default)]
    pub no_resolve: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChainDef {
    pub name: String,
    pub node: String,
    pub via: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RulesFile {
    #[serde(default)]
    pub groups: Vec<GroupDef>,
    #[serde(default)]
    pub chains: Vec<ChainDef>,
    #[serde(default)]
    pub rule_sets: BTreeMap<String, InlineRuleSet>,
    #[serde(default)]
    pub rules: Vec<RuleDef>,
    #[serde(rename = "final")]
    pub final_target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_proxy: Option<String>,
}

impl RulesFile {
    pub fn parse_yaml(yaml: &str) -> Result<Self> {
        let rf: RulesFile = serde_yaml::from_str(yaml).map_err(|e| anyhow!("invalid rules YAML: {e}"))?;
        if rf.groups.is_empty() {
            bail!("groups: at least one group is required");
        }
        if rf.final_target.trim().is_empty() {
            bail!("final: must not be empty");
        }
        let mut seen = HashSet::new();
        for g in &rf.groups {
            if g.name.trim().is_empty() {
                bail!("group name must not be empty");
            }
            if !matches!(g.kind.as_str(), "select" | "url-test" | "fallback") {
                bail!("group \"{}\": unsupported type \"{}\"", g.name, g.kind);
            }
            if !seen.insert(g.name.as_str()) {
                bail!("duplicate group name \"{}\"", g.name);
            }
        }
        let mut chain_via: BTreeMap<&str, &str> = BTreeMap::new();
        for (i, c) in rf.chains.iter().enumerate() {
            let name = c.name.trim();
            let node = c.node.trim();
            let via = c.via.trim();
            if name.is_empty() {
                bail!("chains[{i}].name: must not be empty");
            }
            if node.is_empty() {
                bail!("chains[{i}].node: must not be empty");
            }
            if via.is_empty() {
                bail!("chains[{i}].via: must not be empty");
            }
            if matches!(name, "DIRECT" | "REJECT") {
                bail!("chain \"{name}\": cannot use reserved target name");
            }
            if matches!(via, "DIRECT" | "REJECT") {
                bail!("chain \"{name}\": via cannot be \"{via}\"");
            }
            if name == node {
                bail!("chain \"{name}\": name cannot equal node");
            }
            if name == via {
                bail!("chain \"{name}\": cannot detour through itself");
            }
            if !seen.insert(c.name.as_str()) {
                bail!("chain \"{}\": name collides with another group or chain", c.name);
            }
            chain_via.insert(c.name.as_str(), c.via.as_str());
        }
        // Detect cycles across chain -> via -> chain references
        for &start in chain_via.keys() {
            let mut visited = HashSet::new();
            let mut cur = start;
            while let Some(&next) = chain_via.get(cur) {
                if !visited.insert(cur) {
                    bail!("chain \"{start}\": cycle detected in via references");
                }
                cur = next;
            }
        }
        for (i, r) in rf.rules.iter().enumerate() {
            let has_cond = r.domain.as_ref().is_some_and(|v| !v.is_empty())
                || r.domain_suffix.as_ref().is_some_and(|v| !v.is_empty())
                || r.domain_keyword.as_ref().is_some_and(|v| !v.is_empty())
                || r.ip_cidr.as_ref().is_some_and(|v| !v.is_empty())
                || r.ip_is_private == Some(true)
                || r.rule_set.as_ref().is_some_and(|v| !v.is_empty())
                || r.process_name.as_ref().is_some_and(|v| !v.is_empty());
            if !has_cond {
                bail!("rules[{i}]: rule needs at least one matcher");
            }
            if r.target.trim().is_empty() {
                bail!("rules[{i}].target: must not be empty");
            }
        }
        Ok(rf)
    }

    /// Primary proxy group used for sing-box `download_detour` / `http_clients`, remote DNS detour,
    /// and `clash_mode: Global` outbound. Uses explicit `default_proxy` when configured, otherwise
    /// prefers a group named `Proxy` before falling back to the first `select` group or first group.
    pub fn download_group(&self) -> String {
        if let Some(ref name) = self.default_proxy {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        self.groups
            .iter()
            .find(|g| g.name == "Proxy")
            .or_else(|| self.groups.iter().find(|g| g.kind == "select"))
            .or_else(|| self.groups.first())
            .map(|g| g.name.clone())
            .unwrap_or_else(|| "Proxy".to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct NodeSelection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub names: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude: Option<String>,
}

impl NodeSelection {
    pub fn is_empty(&self) -> bool {
        self.names.as_ref().is_none_or(|v| v.is_empty())
            && self.tags.as_ref().is_none_or(|v| v.is_empty())
            && self.include.as_deref().is_none_or(|s| s.is_empty())
            && self.exclude.as_deref().is_none_or(|s| s.is_empty())
    }
}

pub fn select_nodes<T>(
    all: &[T],
    sel: Option<&NodeSelection>,
    get_name: impl Fn(&T) -> &str,
    get_tags: impl Fn(&T) -> &[String],
) -> Result<(Vec<usize>, Vec<String>)> {
    let Some(sel) = sel else {
        return Ok(((0..all.len()).collect(), vec![]));
    };
    if sel.is_empty() {
        return Ok(((0..all.len()).collect(), vec![]));
    }
    let inc = match sel.include.as_deref().filter(|s| !s.is_empty()) {
        Some(pat) => Some(Regex::new(pat).map_err(|e| anyhow!("nodes.include: invalid regex: {e}"))?),
        None => None,
    };
    let exc = match sel.exclude.as_deref().filter(|s| !s.is_empty()) {
        Some(pat) => Some(Regex::new(pat).map_err(|e| anyhow!("nodes.exclude: invalid regex: {e}"))?),
        None => None,
    };
    let names: HashSet<&str> = sel
        .names
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    let tags: HashSet<&str> = sel
        .tags
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();

    let base = names.is_empty() && tags.is_empty() && inc.is_none();
    let mut kept = Vec::new();
    let mut known = HashSet::new();
    for (idx, item) in all.iter().enumerate() {
        let name = get_name(item);
        known.insert(name);
        let has_tag = !tags.is_empty() && get_tags(item).iter().any(|t| tags.contains(t.as_str()));
        let included = base || names.contains(name) || has_tag || inc.as_ref().is_some_and(|r| r.is_match(name));
        let excluded = exc.as_ref().is_some_and(|r| r.is_match(name));
        if included && !excluded {
            kept.push(idx);
        }
    }
    let unknown = sel
        .names
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|n| !known.contains(n.as_str()))
        .cloned()
        .collect();
    Ok((kept, unknown))
}

fn bad_seg_char(c: char) -> bool {
    c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
}

pub const ALL_SUBSCRIPTION_CLIENTS: &[&str] = &["mihomo", "singbox", "dae"];

pub fn default_subscription_clients() -> Vec<String> {
    ALL_SUBSCRIPTION_CLIENTS.iter().map(|s| (*s).to_string()).collect()
}

pub fn normalize_subscription_clients(raw: Option<&[String]>) -> Result<Vec<String>> {
    let Some(items) = raw else {
        return Ok(default_subscription_clients());
    };
    if items.is_empty() {
        bail!("at least one client capability is required");
    }
    let mut seen = HashSet::new();
    for item in items {
        let norm = item.trim().to_ascii_lowercase();
        if !ALL_SUBSCRIPTION_CLIENTS.contains(&norm.as_str()) {
            bail!(
                "unknown client \"{item}\", expected one of: {}",
                ALL_SUBSCRIPTION_CLIENTS.join(", ")
            );
        }
        seen.insert(norm);
    }
    Ok(ALL_SUBSCRIPTION_CLIENTS
        .iter()
        .filter(|c| seen.contains(**c))
        .map(|c| (*c).to_string())
        .collect())
}

pub fn is_valid_sub_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name != "."
        && name != ".."
        && !name.chars().any(bad_seg_char)
}

pub fn is_valid_rules_name(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let segs: Vec<&str> = name.split('/').collect();
    if segs.is_empty() || segs.len() > 6 {
        return false;
    }
    segs.iter()
        .all(|s| !s.is_empty() && s.len() <= 64 && *s != "." && *s != ".." && !s.chars().any(bad_seg_char))
}

pub fn is_valid_list_name(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let segs: Vec<&str> = name.split('/').collect();
    if segs.is_empty() || segs.len() > 6 {
        return false;
    }
    segs.iter().all(|s| {
        !s.is_empty()
            && s.len() <= 64
            && *s != "."
            && *s != ".."
            && !s.chars().any(|c| bad_seg_char(c) || c == ',')
    })
}

pub fn domain_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$").unwrap()
    })
}

pub fn keyword_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^[a-z0-9_.-]{1,253}$").unwrap())
}

pub fn is_valid_domain(v: &str) -> bool {
    !v.is_empty() && v.len() <= 253 && domain_re().is_match(v)
}

pub fn is_valid_cidr(v: &str) -> bool {
    let Some((ip, len_str)) = v.split_once('/') else {
        return false;
    };
    if len_str.contains('/') || len_str.is_empty() || len_str.len() > 3 || !len_str.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let Ok(prefix) = len_str.parse::<u8>() else {
        return false;
    };
    if let Ok(addr) = ip.parse::<std::net::IpAddr>() {
        match addr {
            std::net::IpAddr::V4(_) => prefix <= 32,
            std::net::IpAddr::V6(_) => prefix <= 128,
        }
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anytls_redact_and_merge_node_secrets_preserves_password() {
        let orig = ProxyNode::Anytls {
            name: "JP-AnyTLS".into(),
            server: "jp.example.com".into(),
            port: 443,
            udp: None,
            password: "super-secret-password".into(),
            tls: Some(TlsConfig {
                sni: Some("jp.example.com".into()),
                insecure: None,
                alpn: None,
                fingerprint: None,
            }),
        };

        let redacted = orig.redact();
        match &redacted {
            ProxyNode::Anytls { password, .. } => assert!(password.is_empty()),
            other => panic!("expected anytls, got {other:?}"),
        }

        // Simulate portal editing a non-secret field while leaving password blank.
        let mut edited = serde_json::to_value(&redacted).unwrap();
        edited["port"] = serde_json::json!(8443);

        let merged = merge_node_secrets(&orig, &edited).unwrap();
        match merged {
            ProxyNode::Anytls { port, password, .. } => {
                assert_eq!(port, 8443);
                assert_eq!(password, "super-secret-password");
            }
            other => panic!("expected anytls, got {other:?}"),
        }
    }
}

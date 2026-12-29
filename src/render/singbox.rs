//! sing-box 1.12+ JSON renderer with:
//! - Full 7-protocol outbound rendering
//! - On-demand binary `.srs` rule-set URLs (when `srs_enabled`) or `.json` source fallback
//! - Whitelist & blacklist DNS auto-derivation
//! - Non-invasive Rule / Global / Direct `clash_mode` injection (preserving custom & nested logical `clash_mode` rules)

use crate::lists::url_pathname_lower;
use crate::render::{
    encode_path_segments, mirror_url, resolve_all_rule_sets, resolve_group_members_with_extra,
    singbox_endpoint_tags, validate_targets_with_extra, RenderContext, ResolvedRuleSet,
};
use crate::schema::{ProxyNode, RuleDef, TlsConfig, Transport};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};

fn render_tls(tls: &TlsConfig, reality: Option<&crate::schema::RealityConfig>) -> Value {
    let mut o = Map::new();
    o.insert("enabled".into(), json!(true));
    if let Some(ref sni) = tls.sni {
        o.insert("server_name".into(), json!(sni));
    }
    if tls.insecure == Some(true) {
        o.insert("insecure".into(), json!(true));
    }
    if let Some(ref alpn) = tls.alpn {
        if !alpn.is_empty() {
            o.insert("alpn".into(), json!(alpn));
        }
    }
    if let Some(ref fp) = tls.fingerprint {
        o.insert(
            "utls".into(),
            json!({ "enabled": true, "fingerprint": fp }),
        );
    }
    if let Some(r) = reality {
        let mut ro = Map::new();
        ro.insert("enabled".into(), json!(true));
        ro.insert("public_key".into(), json!(r.public_key));
        if let Some(ref sid) = r.short_id {
            ro.insert("short_id".into(), json!(sid));
        }
        o.insert("reality".into(), Value::Object(ro));
    }
    Value::Object(o)
}

fn render_transport(tr: &Transport) -> Value {
    match tr {
        Transport::Ws { path, host } => {
            let mut o = Map::new();
            o.insert("type".into(), json!("ws"));
            if let Some(p) = path {
                o.insert("path".into(), json!(p));
            }
            if let Some(h) = host {
                o.insert("headers".into(), json!({ "Host": h }));
            }
            Value::Object(o)
        }
        Transport::Grpc { service_name } => json!({
            "type": "grpc",
            "service_name": service_name
        }),
    }
}

fn render_outbound(node: &ProxyNode) -> Value {
    let mut o = Map::new();
    match node {
        ProxyNode::Ss { name, server, port, udp, method, password } => {
            o.insert("type".into(), json!("shadowsocks"));
            o.insert("tag".into(), json!(name));
            o.insert("server".into(), json!(server));
            o.insert("server_port".into(), json!(port));
            o.insert("method".into(), json!(method));
            o.insert("password".into(), json!(password));
            if *udp == Some(false) {
                o.insert("network".into(), json!("tcp"));
            }
        }
        ProxyNode::Vmess { name, server, port, udp, uuid, security, tls, transport } => {
            o.insert("type".into(), json!("vmess"));
            o.insert("tag".into(), json!(name));
            o.insert("server".into(), json!(server));
            o.insert("server_port".into(), json!(port));
            o.insert("uuid".into(), json!(uuid));
            o.insert("security".into(), json!(security.as_deref().unwrap_or("auto")));
            o.insert("alter_id".into(), json!(0));
            if *udp == Some(false) {
                o.insert("network".into(), json!("tcp"));
            }
            if let Some(t) = tls {
                o.insert("tls".into(), render_tls(t, None));
            }
            if let Some(tr) = transport {
                o.insert("transport".into(), render_transport(tr));
            }
        }
        ProxyNode::Vless { name, server, port, udp, uuid, flow, tls, reality, transport } => {
            o.insert("type".into(), json!("vless"));
            o.insert("tag".into(), json!(name));
            o.insert("server".into(), json!(server));
            o.insert("server_port".into(), json!(port));
            o.insert("uuid".into(), json!(uuid));
            if let Some(f) = flow {
                o.insert("flow".into(), json!(f));
            }
            if *udp == Some(false) {
                o.insert("network".into(), json!("tcp"));
            }
            if let Some(t) = tls {
                o.insert("tls".into(), render_tls(t, reality.as_ref()));
            }
            if let Some(tr) = transport {
                o.insert("transport".into(), render_transport(tr));
            }
        }
        ProxyNode::Trojan { name, server, port, udp, password, tls, transport } => {
            o.insert("type".into(), json!("trojan"));
            o.insert("tag".into(), json!(name));
            o.insert("server".into(), json!(server));
            o.insert("server_port".into(), json!(port));
            o.insert("password".into(), json!(password));
            if *udp == Some(false) {
                o.insert("network".into(), json!("tcp"));
            }
            if let Some(t) = tls {
                o.insert("tls".into(), render_tls(t, None));
            }
            if let Some(tr) = transport {
                o.insert("transport".into(), render_transport(tr));
            }
        }
        ProxyNode::Hysteria2 { name, server, port, password, up_mbps, down_mbps, obfs, tls, .. } => {
            o.insert("type".into(), json!("hysteria2"));
            o.insert("tag".into(), json!(name));
            o.insert("server".into(), json!(server));
            o.insert("server_port".into(), json!(port));
            o.insert("password".into(), json!(password));
            if let Some(u) = up_mbps {
                o.insert("up_mbps".into(), json!(u));
            }
            if let Some(d) = down_mbps {
                o.insert("down_mbps".into(), json!(d));
            }
            if let Some(ob) = obfs {
                o.insert("obfs".into(), json!({ "type": ob.kind, "password": ob.password }));
            }
            if let Some(t) = tls {
                o.insert("tls".into(), render_tls(t, None));
            }
        }
        ProxyNode::Tuic { name, server, port, uuid, password, congestion_control, tls, .. } => {
            o.insert("type".into(), json!("tuic"));
            o.insert("tag".into(), json!(name));
            o.insert("server".into(), json!(server));
            o.insert("server_port".into(), json!(port));
            o.insert("uuid".into(), json!(uuid));
            if let Some(p) = password {
                o.insert("password".into(), json!(p));
            }
            if let Some(cc) = congestion_control {
                o.insert("congestion_control".into(), json!(cc));
            }
            if let Some(t) = tls {
                o.insert("tls".into(), render_tls(t, None));
            }
        }
        ProxyNode::Anytls { name, server, port, password, tls, .. } => {
            o.insert("type".into(), json!("anytls"));
            o.insert("tag".into(), json!(name));
            o.insert("server".into(), json!(server));
            o.insert("server_port".into(), json!(port));
            o.insert("password".into(), json!(password));
            if let Some(t) = tls {
                o.insert("tls".into(), render_tls(t, None));
            } else {
                o.insert("tls".into(), json!({ "enabled": true }));
            }
        }
    }
    Value::Object(o)
}

/// Recursively detect whether a sing-box route or DNS rule references `clash_mode`
/// (either at top-level or nested inside a `{ type: "logical", rules: [...] }` rule).
pub fn has_clash_mode(rule: &Value) -> bool {
    let Some(obj) = rule.as_object() else {
        return false;
    };
    if obj.contains_key("clash_mode") {
        return true;
    }
    if let Some(arr) = obj.get("rules").and_then(|v| v.as_array()) {
        return arr.iter().any(has_clash_mode);
    }
    false
}

fn is_ip_only_rule_set(name: &str, sets: &BTreeMap<String, ResolvedRuleSet>) -> bool {
    matches!(
        sets.get(name),
        Some(ResolvedRuleSet::Remote { behavior: Some(b), .. }) if b == "ipcidr"
    )
}

fn pick_dns_servers(dns: &Map<String, Value>) -> (String, String) {
    let servers = dns
        .get("servers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let tags: HashSet<String> = servers
        .iter()
        .filter_map(|s| s.get("tag").and_then(|t| t.as_str()).map(String::from))
        .collect();
    let local = if tags.contains("local") {
        "local".to_string()
    } else {
        servers
            .iter()
            .find(|s| s.get("detour").is_none())
            .and_then(|s| s.get("tag").and_then(|t| t.as_str()))
            .unwrap_or("local")
            .to_string()
    };
    let remote = if tags.contains("remote") {
        "remote".to_string()
    } else {
        servers
            .iter()
            .find(|s| s.get("tag").and_then(|t| t.as_str()) != Some(local.as_str()))
            .and_then(|s| s.get("tag").and_then(|t| t.as_str()))
            .unwrap_or(&local)
            .to_string()
    };
    (local, remote)
}

fn find_fakeip_server(dns: &Map<String, Value>) -> Option<(String, Vec<&'static str>)> {
    let servers = dns.get("servers")?.as_array()?;
    for s in servers {
        let Some(obj) = s.as_object() else { continue };
        if obj.get("type").and_then(|v| v.as_str()) == Some("fakeip") {
            let tag = obj.get("tag").and_then(|v| v.as_str()).filter(|t| !t.is_empty())?;
            let mut qtypes = Vec::new();
            if obj
                .get("inet4_range")
                .and_then(|v| v.as_str())
                .is_some_and(|r| !r.is_empty())
            {
                qtypes.push("A");
            }
            if obj
                .get("inet6_range")
                .and_then(|v| v.as_str())
                .is_some_and(|r| !r.is_empty())
            {
                qtypes.push("AAAA");
            }
            if qtypes.is_empty() {
                qtypes.push("A");
            }
            return Some((tag.to_string(), qtypes));
        }
    }
    None
}

/// Rewrite DNS rules for blacklist mode (`final: DIRECT`), keeping any base `clash_mode` DNS rules intact.
fn blacklist_dns(
    dns: &Map<String, Value>,
    rules: &[RuleDef],
    resolved_sets: &BTreeMap<String, ResolvedRuleSet>,
) -> Map<String, Value> {
    let (local, remote) = pick_dns_servers(dns);
    let fakeip = find_fakeip_server(dns);
    let mut out_rules: Vec<Value> = dns
        .get("rules")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter(|r| has_clash_mode(r)).cloned().collect())
        .unwrap_or_default();

    for r in rules {
        let mut cond = Map::new();
        if let Some(ref d) = r.domain {
            if !d.is_empty() {
                cond.insert("domain".into(), json!(d));
            }
        }
        if let Some(ref ds) = r.domain_suffix {
            if !ds.is_empty() {
                cond.insert("domain_suffix".into(), json!(ds));
            }
        }
        if let Some(ref dk) = r.domain_keyword {
            if !dk.is_empty() {
                cond.insert("domain_keyword".into(), json!(dk));
            }
        }
        if let Some(ref rs) = r.rule_set {
            let domain_sets: Vec<&String> = rs
                .iter()
                .filter(|s| !is_ip_only_rule_set(s, resolved_sets))
                .collect();
            if !domain_sets.is_empty() {
                cond.insert("rule_set".into(), json!(domain_sets));
            }
        }
        if cond.is_empty() {
            continue;
        }
        if r.target == "REJECT" {
            cond.insert("action".into(), json!("predefined"));
            cond.insert("rcode".into(), json!("REFUSED"));
        } else if r.target == "DIRECT" {
            cond.insert("server".into(), json!(local));
        } else if let Some((ref fakeip_tag, ref qtypes)) = fakeip {
            cond.insert("query_type".into(), json!(qtypes));
            cond.insert("server".into(), json!(fakeip_tag));
        } else {
            cond.insert("server".into(), json!(remote));
        }
        out_rules.push(Value::Object(cond));
    }

    let mut next = dns.clone();
    next.insert("rules".into(), Value::Array(out_rules));
    next.insert("final".into(), json!(local));
    next
}

pub fn render_singbox(ctx: &RenderContext<'_>) -> Result<String> {
    let endpoint_tags = singbox_endpoint_tags(ctx.base_singbox_json);
    validate_targets_with_extra(ctx.rules, ctx.nodes, &endpoint_tags)?;
    let resolved_sets = resolve_all_rule_sets(ctx)?;

    let mut base: Map<String, Value> = serde_json::from_str::<Value>(ctx.base_singbox_json)
        .map_err(|e| anyhow!("invalid base/singbox.json: {e}"))?
        .as_object()
        .cloned()
        .unwrap_or_default();

    let download_detour = ctx.rules.download_group();

    // Outbounds: groups first, then proxy nodes, then chained proxies, then built-in DIRECT
    let group_names: HashSet<&str> = ctx.rules.groups.iter().map(|g| g.name.as_str()).collect();
    let chain_names: HashSet<&str> = ctx.rules.chains.iter().map(|c| c.name.as_str()).collect();
    let mut outbounds: Vec<Value> = Vec::new();
    for g in &ctx.rules.groups {
        let mut members = resolve_group_members_with_extra(
            g,
            ctx.nodes,
            &group_names,
            &chain_names,
            &endpoint_tags,
            true,
        )?;
        if members.is_empty() {
            // sing-box has no mihomo proxy-providers; keep outbound list non-empty
            members.push("DIRECT".to_string());
        }
        let mut go = Map::new();
        go.insert("tag".into(), json!(g.name));
        if g.kind == "select" {
            go.insert("type".into(), json!("selector"));
            go.insert("outbounds".into(), json!(members));
        } else {
            go.insert("type".into(), json!("urltest"));
            go.insert("outbounds".into(), json!(members));
            go.insert(
                "url".into(),
                json!(g.url.as_deref().unwrap_or("https://www.gstatic.com/generate_204")),
            );
            go.insert("interval".into(), json!(format!("{}s", g.interval.unwrap_or(300))));
            go.insert("tolerance".into(), json!(g.tolerance.unwrap_or(50)));
        }
        outbounds.push(Value::Object(go));
    }
    for n in ctx.nodes {
        outbounds.push(render_outbound(n));
    }
    if !ctx.rules.chains.is_empty() {
        let node_map: std::collections::HashMap<&str, &ProxyNode> =
            ctx.nodes.iter().map(|n| (n.name(), n)).collect();
        for c in &ctx.rules.chains {
            let base_node = node_map
                .get(c.node.as_str())
                .copied()
                .ok_or_else(|| anyhow!("chain \"{}\": unknown node \"{}\"", c.name, c.node))?;
            let mut obj = render_outbound(base_node)
                .as_object()
                .cloned()
                .unwrap_or_default();
            obj.insert("tag".into(), json!(c.name));
            obj.insert("detour".into(), json!(c.via));
            outbounds.push(Value::Object(obj));
        }
    }
    outbounds.push(json!({ "type": "direct", "tag": "DIRECT" }));
    base.insert("outbounds".into(), Value::Array(outbounds));

    // Route rule_set entries. sing-box 1.14 deprecated the per-rule-set
    // `download_detour` field in favour of top-level `http_clients` entries,
    // referenced by tag through each rule-set's `http_client`. We keep emitting
    // `download_detour` for sing-box 1.12/1.13 clients, which reject the new fields.
    const DIRECT_HTTP_CLIENT: &str = "rule-set-dl-direct";
    const PROXY_HTTP_CLIENT: &str = "rule-set-dl-proxy";

    let mut sb_rule_sets: Vec<Value> = Vec::new();
    let mut need_direct_client = false;
    let mut need_proxy_client = false;

    for (name, rs) in &resolved_sets {
        let (url, fmt, detour_direct) = match rs {
            ResolvedRuleSet::Local { list_name } => {
                let Some(base_url) = ctx.list_base_url else {
                    bail!("listBaseUrl is required to render local rule set \"{name}\"");
                };
                let (ext, fmt) = if ctx.srs_enabled { ("srs", "binary") } else { ("json", "source") };
                let url = format!("{base_url}/{}.{ext}", encode_path_segments(list_name));
                (url, fmt, true)
            }
            ResolvedRuleSet::Remote { singbox, .. } => {
                if let Some(sb_url) = singbox {
                    let url = mirror_url(sb_url, ctx.mirror_origin);
                    let is_mirrored = url != *sb_url;
                    let fmt = if url_pathname_lower(sb_url).ends_with(".srs") {
                        "binary"
                    } else {
                        "source"
                    };
                    (url, fmt, is_mirrored)
                } else {
                    // mihomo-only remote rule set -> on-demand compiled .srs (or .json fallback)
                    let Some(base_url) = ctx.list_base_url else {
                        bail!("listBaseUrl is required to auto-convert rule set \"{name}\" for sing-box");
                    };
                    let (ext, fmt) = if ctx.srs_enabled { ("srs", "binary") } else { ("json", "source") };
                    let url = format!("{base_url}/{}.{ext}", encode_path_segments(name));
                    (url, fmt, true)
                }
            }
        };

        let mut entry = json!({
            "tag": name,
            "type": "remote",
            "format": fmt,
            "url": url,
            "update_interval": "1d"
        });
        if ctx.singbox_http_clients {
            if detour_direct {
                need_direct_client = true;
                entry["http_client"] = json!(DIRECT_HTTP_CLIENT);
            } else {
                need_proxy_client = true;
                entry["http_client"] = json!(PROXY_HTTP_CLIENT);
            }
        } else {
            let detour = if detour_direct { "DIRECT" } else { download_detour.as_str() };
            entry["download_detour"] = json!(detour);
        }
        sb_rule_sets.push(entry);
    }

    // Emit top-level `http_clients` for the detours actually used (sing-box >= 1.14
    // only), merged with any entries the base template already defines.
    if ctx.singbox_http_clients && !sb_rule_sets.is_empty() {
        let mut http_clients: Vec<Value> = base
            .get("http_clients")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let existing: HashSet<String> = http_clients
            .iter()
            .filter_map(|c| c.get("tag").and_then(|t| t.as_str()).map(String::from))
            .collect();
        if need_direct_client && !existing.contains(DIRECT_HTTP_CLIENT) {
            // Omit `detour` for direct connections: sing-box 1.14 rejects an
            // explicit detour pointing to an empty `direct` outbound at dial
            // time ("detour to an empty direct outbound makes no sense").
            http_clients.push(json!({ "tag": DIRECT_HTTP_CLIENT }));
        }
        if need_proxy_client && !existing.contains(PROXY_HTTP_CLIENT) {
            http_clients.push(json!({ "tag": PROXY_HTTP_CLIENT, "detour": download_detour.as_str() }));
        }
        base.insert("http_clients".into(), Value::Array(http_clients));
    }

    // Route rules
    let base_route = base
        .get("route")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let base_route_rules = base_route
        .get("rules")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let has_route_clash_mode = base_route_rules.iter().any(has_clash_mode);

    let mut route_rules = base_route_rules;
    if !has_route_clash_mode {
        route_rules.push(json!({ "clash_mode": "Direct", "outbound": "DIRECT" }));
        route_rules.push(json!({ "clash_mode": "Global", "outbound": download_detour }));
    }

    for r in &ctx.rules.rules {
        let mut entry = Map::new();
        if let Some(ref d) = r.domain {
            if !d.is_empty() {
                entry.insert("domain".into(), json!(d));
            }
        }
        if let Some(ref ds) = r.domain_suffix {
            if !ds.is_empty() {
                entry.insert("domain_suffix".into(), json!(ds));
            }
        }
        if let Some(ref dk) = r.domain_keyword {
            if !dk.is_empty() {
                entry.insert("domain_keyword".into(), json!(dk));
            }
        }
        if let Some(ref ip) = r.ip_cidr {
            if !ip.is_empty() {
                entry.insert("ip_cidr".into(), json!(ip));
            }
        }
        if r.ip_is_private == Some(true) {
            entry.insert("ip_is_private".into(), json!(true));
        }
        if let Some(ref rs) = r.rule_set {
            if !rs.is_empty() {
                entry.insert("rule_set".into(), json!(rs));
            }
        }
        if let Some(ref p) = r.process_name {
            if !p.is_empty() {
                entry.insert("process_name".into(), json!(p));
            }
        }
        if r.target == "REJECT" {
            entry.insert("action".into(), json!("reject"));
        } else {
            entry.insert("outbound".into(), json!(r.target));
        }
        route_rules.push(Value::Object(entry));
    }

    let mut route = base_route;
    route.insert("rules".into(), Value::Array(route_rules));
    if !sb_rule_sets.is_empty() {
        route.insert("rule_set".into(), Value::Array(sb_rule_sets));
    } else {
        route.remove("rule_set");
    }
    route.insert("final".into(), json!(ctx.rules.final_target));
    base.insert("route".into(), Value::Object(route));

    // DNS: set remote detour to download_detour, handle blacklist mode, inject clash_mode DNS rules
    if let Some(base_dns_obj) = base.get("dns").and_then(|v| v.as_object()).cloned() {
        let orig_dns_rules = base_dns_obj
            .get("rules")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let has_dns_clash_mode = orig_dns_rules.iter().any(has_clash_mode);

        let mut dns = base_dns_obj;
        let rewrite_proxy_detour = ctx.rules.default_proxy.is_some() || !group_names.contains("Proxy");
        if rewrite_proxy_detour {
            if let Some(servers) = dns.get_mut("servers").and_then(|v| v.as_array_mut()) {
                for s in servers.iter_mut() {
                    if let Some(so) = s.as_object_mut() {
                        if so.get("detour").and_then(|v| v.as_str()) == Some("Proxy") {
                            so.insert("detour".into(), json!(download_detour));
                        }
                    }
                }
            }
        }
        if ctx.rules.final_target == "DIRECT" {
            dns = blacklist_dns(&dns, &ctx.rules.rules, &resolved_sets);
        }
        if !has_dns_clash_mode {
            let (local_dns, remote_dns) = pick_dns_servers(&dns);
            let mut next_rules = vec![
                json!({ "clash_mode": "Direct", "server": local_dns }),
                json!({ "clash_mode": "Global", "server": remote_dns }),
            ];
            if let Some(existing) = dns.get("rules").and_then(|v| v.as_array()) {
                next_rules.extend(existing.iter().cloned());
            }
            dns.insert("rules".into(), Value::Array(next_rules));
        }
        base.insert("dns".into(), Value::Object(dns));
    }

    // experimental.clash_api.default_mode = "Rule" (if not already configured)
    let mut exp = base
        .get("experimental")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let mut clash_api = exp
        .get("clash_api")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    if !clash_api.contains_key("default_mode") {
        clash_api.insert("default_mode".into(), json!("Rule"));
    }
    exp.insert("clash_api".into(), Value::Object(clash_api));
    base.insert("experimental".into(), Value::Object(exp));

    Ok(serde_json::to_string_pretty(&Value::Object(base))? + "\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::default_bases::{DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON};
    use crate::schema::RulesFile;

    #[test]
    fn renders_clash_mode_in_whitelist_and_blacklist_and_preserves_nested_logical() {
        let nodes = vec![ProxyNode::Ss {
            name: "HK-01".into(),
            server: "1.2.3.4".into(),
            port: 8388,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "pass".into(),
        }];
        let rules_yaml = r#"
groups:
  - name: Proxy
    type: select
    proxies: [$ALL]
rules:
  - domain_suffix: [google.com]
    target: Proxy
final: DIRECT
"#;
        let rules = RulesFile::parse_yaml(rules_yaml).unwrap();
        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();

        // Default blacklist injects Direct/Global clash_mode + default_mode = Rule
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: DEFAULT_SINGBOX_BASE_JSON,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: Some("https://sub.example.com/tok/lists"),
            mirror_origin: Some("https://sub.example.com"),
            srs_enabled: true,
            singbox_http_clients: false,
        };
        let rendered = render_singbox(&ctx).unwrap();
        let doc: Value = serde_json::from_str(&rendered).unwrap();
        assert_eq!(doc["experimental"]["clash_api"]["default_mode"], "Rule");
        let route_rules = doc["route"]["rules"].as_array().unwrap();
        assert!(route_rules.iter().any(|r| r["clash_mode"] == "Global" && r["outbound"] == "Proxy"));
        assert!(route_rules.iter().any(|r| r["clash_mode"] == "Direct" && r["outbound"] == "DIRECT"));
        let dns_rules = doc["dns"]["rules"].as_array().unwrap();
        assert!(dns_rules.iter().any(|r| r["clash_mode"] == "Global" && r["server"] == "remote"));
        assert!(dns_rules.iter().any(|r| r["clash_mode"] == "Direct" && r["server"] == "local"));

        // Custom nested logical clash_mode in base is preserved and suppresses injection
        let mut custom_base: Value = serde_json::from_str(DEFAULT_SINGBOX_BASE_JSON).unwrap();
        custom_base["route"]["rules"] = json!([
            { "type": "logical", "mode": "and", "rules": [{ "clash_mode": "Custom" }], "outbound": "DIRECT" }
        ]);
        custom_base["dns"]["rules"] = json!([
            { "type": "logical", "mode": "and", "rules": [{ "clash_mode": "Custom" }], "server": "local" }
        ]);
        let custom_base_str = serde_json::to_string(&custom_base).unwrap();
        let ctx2 = RenderContext {
            base_singbox_json: &custom_base_str,
            ..ctx
        };
        let rendered2 = render_singbox(&ctx2).unwrap();
        let doc2: Value = serde_json::from_str(&rendered2).unwrap();
        assert!(!doc2["route"]["rules"].as_array().unwrap().iter().any(|r| r.get("clash_mode").is_some()));
        assert!(!doc2["dns"]["rules"].as_array().unwrap().iter().any(|r| r.get("clash_mode").is_some()));
        assert!(doc2["dns"]["rules"].as_array().unwrap().iter().any(has_clash_mode));
    }

    #[test]
    fn renders_explicit_ip_is_private_after_specific_cidr() {
        let nodes = vec![ProxyNode::Ss {
            name: "Home-SS".into(),
            server: "1.2.3.4".into(),
            port: 8388,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "pass".into(),
        }];
        let rules_yaml = r#"
groups:
  - name: Proxy
    type: select
    members: [Home-SS]
  - name: Relay
    type: select
    members: [Home-SS]
rules:
  - ip_cidr: [192.168.50.0/24]
    target: Relay
  - ip_is_private: true
    target: DIRECT
final: DIRECT
"#;
        let rules = RulesFile::parse_yaml(rules_yaml).unwrap();
        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();

        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: DEFAULT_SINGBOX_BASE_JSON,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: true,
            singbox_http_clients: false,
        };
        let rendered = render_singbox(&ctx).unwrap();
        let doc: Value = serde_json::from_str(&rendered).unwrap();
        let route_rules = doc["route"]["rules"].as_array().unwrap();

        let global_pos = route_rules
            .iter()
            .position(|r| r.get("clash_mode") == Some(&json!("Global")))
            .expect("Global clash_mode rule present");
        let relay_pos = route_rules
            .iter()
            .position(|r| r.get("ip_cidr") == Some(&json!(["192.168.50.0/24"])) && r["outbound"] == "Relay")
            .expect("Relay CIDR rule present");
        let priv_positions: Vec<usize> = route_rules
            .iter()
            .enumerate()
            .filter_map(|(i, r)| (r.get("ip_is_private") == Some(&json!(true)) && r["outbound"] == "DIRECT").then_some(i))
            .collect();
        assert_eq!(priv_positions.len(), 1);
        assert!(global_pos < relay_pos);
        assert!(relay_pos < priv_positions[0], "192.168.50.0/24 -> Relay must precede ip_is_private -> DIRECT");
    }

    #[test]
    fn renders_rule_sets_with_http_client_instead_of_deprecated_download_detour() {
        let nodes = vec![ProxyNode::Ss {
            name: "HK-01".into(),
            server: "1.2.3.4".into(),
            port: 8388,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "pass".into(),
        }];
        let rules_yaml = r#"
groups:
  - name: Proxy
    type: select
    members: [HK-01]
rule_sets:
  gfw:
    behavior: domain
    singbox: "https://raw.githubusercontent.com/example/gfw.srs"
  local-list:
    list: my-local
rules:
  - rule_set: [gfw]
    target: Proxy
  - rule_set: [local-list]
    target: DIRECT
final: DIRECT
"#;
        let rules = RulesFile::parse_yaml(rules_yaml).unwrap();
        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();

        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: DEFAULT_SINGBOX_BASE_JSON,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: Some("https://sub.example.com/tok/lists"),
            mirror_origin: None,
            srs_enabled: true,
            singbox_http_clients: true,
        };
        let rendered = render_singbox(&ctx).unwrap();
        let doc: Value = serde_json::from_str(&rendered).unwrap();

        // The deprecated per-rule-set field must not appear anywhere.
        assert!(!rendered.contains("download_detour"), "rendered config still uses deprecated download_detour");

        let rule_sets = doc["route"]["rule_set"].as_array().unwrap();
        assert_eq!(rule_sets.len(), 2);

        let gfw = rule_sets.iter().find(|r| r["tag"] == "gfw").unwrap();
        assert_eq!(gfw["http_client"], "rule-set-dl-proxy");
        assert!(gfw.get("download_detour").is_none());

        let local = rule_sets.iter().find(|r| r["tag"] == "local-list").unwrap();
        assert_eq!(local["http_client"], "rule-set-dl-direct");
        assert!(local.get("download_detour").is_none());

        // Top-level http_clients carries one entry per detour actually used.
        let http_clients = doc["http_clients"].as_array().unwrap();
        let proxy_client = http_clients.iter().find(|c| c["tag"] == "rule-set-dl-proxy").unwrap();
        assert_eq!(proxy_client["detour"], "Proxy");
        let direct_client = http_clients.iter().find(|c| c["tag"] == "rule-set-dl-direct").unwrap();
        assert!(
            direct_client.get("detour").is_none(),
            "direct http_client must omit detour for sing-box 1.14+"
        );
    }

    #[test]
    fn renders_legacy_download_detour_for_older_singbox_clients() {
        let nodes = vec![ProxyNode::Ss {
            name: "HK-01".into(),
            server: "1.2.3.4".into(),
            port: 8388,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "pass".into(),
        }];
        let rules_yaml = r#"
groups:
  - name: Proxy
    type: select
    members: [HK-01]
rule_sets:
  gfw:
    behavior: domain
    singbox: "https://raw.githubusercontent.com/example/gfw.srs"
  local-list:
    list: my-local
rules:
  - rule_set: [gfw]
    target: Proxy
  - rule_set: [local-list]
    target: DIRECT
final: DIRECT
"#;
        let rules = RulesFile::parse_yaml(rules_yaml).unwrap();
        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();

        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: DEFAULT_SINGBOX_BASE_JSON,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: Some("https://sub.example.com/tok/lists"),
            mirror_origin: None,
            srs_enabled: true,
            singbox_http_clients: false,
        };
        let rendered = render_singbox(&ctx).unwrap();
        let doc: Value = serde_json::from_str(&rendered).unwrap();

        // Older clients keep the (deprecated but supported) download_detour and
        // get no http_clients / http_client fields.
        assert!(rendered.contains("download_detour"));
        assert!(doc.get("http_clients").is_none());

        let rule_sets = doc["route"]["rule_set"].as_array().unwrap();
        assert_eq!(rule_sets.len(), 2);
        let gfw = rule_sets.iter().find(|r| r["tag"] == "gfw").unwrap();
        assert_eq!(gfw["download_detour"], "Proxy");
        assert!(gfw.get("http_client").is_none());
        let local = rule_sets.iter().find(|r| r["tag"] == "local-list").unwrap();
        assert_eq!(local["download_detour"], "DIRECT");
        assert!(local.get("http_client").is_none());
    }

    #[test]
    fn download_group_prefers_proxy_urltest_over_auxiliary_select_group() {
        let nodes = vec![ProxyNode::Ss {
            name: "HK-01".into(),
            server: "1.2.3.4".into(),
            port: 8388,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "pass".into(),
        }];
        let rules_yaml = r#"
groups:
  - name: Proxy
    type: url-test
    members: [HK-01]
  - name: Relay
    type: select
    members: [HK-01]
rule_sets:
  gfw:
    behavior: domain
    singbox: "https://raw.githubusercontent.com/example/gfw.srs"
rules:
  - ip_cidr: [192.168.50.0/24]
    target: Relay
  - rule_set: [gfw]
    target: Proxy
final: DIRECT
"#;
        let rules = RulesFile::parse_yaml(rules_yaml).unwrap();
        assert_eq!(rules.download_group(), "Proxy");

        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: DEFAULT_SINGBOX_BASE_JSON,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: true,
            singbox_http_clients: true,
        };
        let rendered = render_singbox(&ctx).unwrap();
        let doc: Value = serde_json::from_str(&rendered).unwrap();

        let remote_dns = doc["dns"]["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["tag"] == "remote")
            .unwrap();
        assert_eq!(remote_dns["detour"], "Proxy");

        let route_rules = doc["route"]["rules"].as_array().unwrap();
        assert!(route_rules.iter().any(|r| r["clash_mode"] == "Global" && r["outbound"] == "Proxy"));

        let proxy_client = doc["http_clients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["tag"] == "rule-set-dl-proxy")
            .unwrap();
        assert_eq!(proxy_client["detour"], "Proxy");

        // Explicit `default_proxy` overrides auto-selection for DNS detour, Global clash_mode, and http_clients.
        let explicit_rules = RulesFile::parse_yaml(
            r#"
groups:
  - name: Proxy
    type: url-test
    members: [HK-01]
  - name: Outbound
    type: select
    members: [HK-01]
rule_sets:
  gfw:
    behavior: domain
    singbox: "https://raw.githubusercontent.com/example/gfw.srs"
rules:
  - rule_set: [gfw]
    target: Outbound
final: DIRECT
default_proxy: Outbound
"#,
        )
        .unwrap();
        assert_eq!(explicit_rules.download_group(), "Outbound");
        let ctx_explicit = RenderContext {
            rules: &explicit_rules,
            ..ctx
        };
        let rendered_explicit = render_singbox(&ctx_explicit).unwrap();
        let doc_explicit: Value = serde_json::from_str(&rendered_explicit).unwrap();
        let remote_dns_explicit = doc_explicit["dns"]["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["tag"] == "remote")
            .unwrap();
        assert_eq!(remote_dns_explicit["detour"], "Outbound");
        assert!(doc_explicit["route"]["rules"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["clash_mode"] == "Global" && r["outbound"] == "Outbound"));
        let proxy_client_explicit = doc_explicit["http_clients"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["tag"] == "rule-set-dl-proxy")
            .unwrap();
        assert_eq!(proxy_client_explicit["detour"], "Outbound");

        // Unknown `default_proxy` fails target validation.
        let invalid_rules = RulesFile::parse_yaml(
            r#"
groups:
  - name: Proxy
    type: select
    members: [HK-01]
rules: []
final: DIRECT
default_proxy: DoesNotExist
"#,
        )
        .unwrap();
        let ctx_invalid = RenderContext {
            rules: &invalid_rules,
            ..ctx
        };
        assert!(render_singbox(&ctx_invalid).is_err());

        // Without a group named `Proxy`, still falls back to the first `select` group.
        let fallback_rules = RulesFile::parse_yaml(
            r#"
groups:
  - name: Auto
    type: url-test
    members: [HK-01]
  - name: Manual
    type: select
    members: [HK-01]
rules: []
final: DIRECT
"#,
        )
        .unwrap();
        assert_eq!(fallback_rules.download_group(), "Manual");
    }

    #[test]
    fn renders_anytls_outbound() {
        let with_tls = ProxyNode::Anytls {
            name: "JP-AnyTLS".into(),
            server: "jp.example.com".into(),
            port: 443,
            udp: Some(false),
            password: "pw".into(),
            tls: Some(TlsConfig {
                sni: Some("jp.example.com".into()),
                insecure: None,
                alpn: Some(vec!["h2".into()]),
                fingerprint: Some("chrome".into()),
            }),
        };
        let out = render_outbound(&with_tls);
        assert_eq!(out["type"], "anytls");
        assert_eq!(out["tag"], "JP-AnyTLS");
        assert_eq!(out["server"], "jp.example.com");
        assert_eq!(out["server_port"], 443);
        assert_eq!(out["password"], "pw");
        assert!(out.get("network").is_none());
        assert_eq!(out["tls"]["enabled"], true);
        assert_eq!(out["tls"]["server_name"], "jp.example.com");
        assert_eq!(out["tls"]["utls"]["fingerprint"], "chrome");

        let bare = ProxyNode::Anytls {
            name: "Bare".into(),
            server: "jp.example.com".into(),
            port: 443,
            udp: None,
            password: "pw".into(),
            tls: None,
        };
        assert_eq!(render_outbound(&bare)["tls"]["enabled"], true);
    }

    #[test]
    fn blacklist_dns_uses_fakeip_for_proxy_rules_when_available() {
        let nodes = vec![ProxyNode::Ss {
            name: "Home-SS".into(),
            server: "home.example.com".into(),
            port: 38443,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "pass".into(),
        }];
        let rules = RulesFile::parse_yaml(
            r#"
groups:
  - name: Home
    type: select
    members: [Home-SS]
rules:
  - domain_suffix: [lan.divcat.net]
    target: Home
  - domain: [corp.example.com]
    target: DIRECT
  - domain: [ads.example.com]
    target: REJECT
final: DIRECT
"#,
        )
        .unwrap();
        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();

        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: DEFAULT_SINGBOX_BASE_JSON,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: false,
            singbox_http_clients: true,
        };
        let rendered = render_singbox(&ctx).unwrap();
        let doc: Value = serde_json::from_str(&rendered).unwrap();
        let dns_rules = doc["dns"]["rules"].as_array().unwrap();

        let lan_rule = dns_rules
            .iter()
            .find(|r| r.get("domain_suffix") == Some(&json!(["lan.divcat.net"])))
            .expect("lan.divcat.net DNS rule");
        assert_eq!(lan_rule["server"], "fakeip");
        assert_eq!(lan_rule["query_type"], json!(["A"]));

        let direct_rule = dns_rules
            .iter()
            .find(|r| r.get("domain") == Some(&json!(["corp.example.com"])))
            .expect("direct DNS rule");
        assert_eq!(direct_rule["server"], "local");
        assert!(direct_rule.get("query_type").is_none());

        let reject_rule = dns_rules
            .iter()
            .find(|r| r.get("domain") == Some(&json!(["ads.example.com"])))
            .expect("reject DNS rule");
        assert_eq!(reject_rule["action"], "predefined");
        assert_eq!(reject_rule["rcode"], "REFUSED");

        // Dual-stack fakeip base includes both A and AAAA.
        let dual_stack_base = DEFAULT_SINGBOX_BASE_JSON.replace(
            r#""inet4_range": "198.18.0.0/15""#,
            r#""inet4_range": "198.18.0.0/15", "inet6_range": "fc00::/18""#,
        );
        let ctx_dual = RenderContext {
            base_singbox_json: &dual_stack_base,
            ..ctx
        };
        let doc_dual: Value = serde_json::from_str(&render_singbox(&ctx_dual).unwrap()).unwrap();
        let lan_dual = doc_dual["dns"]["rules"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r.get("domain_suffix") == Some(&json!(["lan.divcat.net"])))
            .unwrap();
        assert_eq!(lan_dual["server"], "fakeip");
        assert_eq!(lan_dual["query_type"], json!(["A", "AAAA"]));
    }

    #[test]
    fn blacklist_dns_falls_back_to_remote_without_fakeip_server() {
        let nodes = vec![ProxyNode::Ss {
            name: "Home-SS".into(),
            server: "home.example.com".into(),
            port: 38443,
            udp: None,
            method: "aes-256-gcm".into(),
            password: "pass".into(),
        }];
        let rules = RulesFile::parse_yaml(
            r#"
groups:
  - name: Home
    type: select
    members: [Home-SS]
rules:
  - domain_suffix: [lan.divcat.net]
    target: Home
final: DIRECT
"#,
        )
        .unwrap();
        let no_fakeip_base = r#"{
  "dns": {
    "servers": [
      { "type": "https", "tag": "remote", "server": "1.1.1.1", "detour": "Proxy" },
      { "type": "https", "tag": "local", "server": "223.5.5.5" }
    ],
    "rules": [],
    "final": "remote"
  },
  "outbounds": [],
  "route": { "rules": [] }
}"#;
        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: no_fakeip_base,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: false,
            singbox_http_clients: true,
        };
        let doc: Value = serde_json::from_str(&render_singbox(&ctx).unwrap()).unwrap();
        let lan_rule = doc["dns"]["rules"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r.get("domain_suffix") == Some(&json!(["lan.divcat.net"])))
            .unwrap();
        assert_eq!(lan_rule["server"], "remote");
        assert!(lan_rule.get("query_type").is_none());
    }
}

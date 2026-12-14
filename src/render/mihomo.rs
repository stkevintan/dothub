//! mihomo / Clash Meta YAML renderer.

use crate::lists::infer_mihomo_format;
use crate::render::{
    encode_path_segments, mirror_url, resolve_all_rule_sets, resolve_group_members_with_extra,
    singbox_endpoint_tags, validate_group_providers, validate_targets_with_extra, RenderContext,
    ResolvedRuleSet, BUILTIN_TARGETS,
};
use crate::schema::{ProxyNode, TlsConfig, Transport};
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const PRIVATE_IP_CIDRS: &[&str] = &[
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "224.0.0.0/4",
    "240.0.0.0/4",
    "255.255.255.255/32",
    "::1/128",
    "fc00::/7",
    "fe80::/10",
    "ff00::/8",
];

fn apply_tls(obj: &mut Map<String, Value>, tls: &TlsConfig, sni_key: &str) {
    if let Some(ref sni) = tls.sni {
        obj.insert(sni_key.to_string(), json!(sni));
    }
    if tls.insecure == Some(true) {
        obj.insert("skip-cert-verify".to_string(), json!(true));
    }
    if let Some(ref alpn) = tls.alpn {
        if !alpn.is_empty() {
            obj.insert("alpn".to_string(), json!(alpn));
        }
    }
    if let Some(ref fp) = tls.fingerprint {
        obj.insert("client-fingerprint".to_string(), json!(fp));
    }
}

fn apply_transport(obj: &mut Map<String, Value>, transport: &Transport) {
    match transport {
        Transport::Ws { path, host } => {
            obj.insert("network".to_string(), json!("ws"));
            let mut ws = Map::new();
            if let Some(p) = path {
                ws.insert("path".to_string(), json!(p));
            }
            if let Some(h) = host {
                ws.insert("headers".to_string(), json!({ "Host": h }));
            }
            if !ws.is_empty() {
                obj.insert("ws-opts".to_string(), Value::Object(ws));
            }
        }
        Transport::Grpc { service_name } => {
            obj.insert("network".to_string(), json!("grpc"));
            obj.insert(
                "grpc-opts".to_string(),
                json!({ "grpc-service-name": service_name }),
            );
        }
    }
}

fn render_proxy(node: &ProxyNode) -> Value {
    let mut o = Map::new();
    match node {
        ProxyNode::Ss { name, server, port, udp, method, password } => {
            o.insert("name".into(), json!(name));
            o.insert("type".into(), json!("ss"));
            o.insert("server".into(), json!(server));
            o.insert("port".into(), json!(port));
            o.insert("cipher".into(), json!(method));
            o.insert("password".into(), json!(password));
            o.insert("udp".into(), json!(udp.unwrap_or(true)));
        }
        ProxyNode::Vmess { name, server, port, udp, uuid, security, tls, transport } => {
            o.insert("name".into(), json!(name));
            o.insert("type".into(), json!("vmess"));
            o.insert("server".into(), json!(server));
            o.insert("port".into(), json!(port));
            o.insert("uuid".into(), json!(uuid));
            o.insert("alterId".into(), json!(0));
            o.insert("cipher".into(), json!(security.as_deref().unwrap_or("auto")));
            o.insert("udp".into(), json!(udp.unwrap_or(true)));
            if let Some(t) = tls {
                o.insert("tls".into(), json!(true));
                apply_tls(&mut o, t, "servername");
            }
            if let Some(tr) = transport {
                apply_transport(&mut o, tr);
            }
        }
        ProxyNode::Vless { name, server, port, udp, uuid, flow, tls, reality, transport } => {
            o.insert("name".into(), json!(name));
            o.insert("type".into(), json!("vless"));
            o.insert("server".into(), json!(server));
            o.insert("port".into(), json!(port));
            o.insert("uuid".into(), json!(uuid));
            o.insert("udp".into(), json!(udp.unwrap_or(true)));
            if let Some(f) = flow {
                o.insert("flow".into(), json!(f));
            }
            if let Some(t) = tls {
                o.insert("tls".into(), json!(true));
                apply_tls(&mut o, t, "servername");
            }
            if let Some(r) = reality {
                let mut ro = Map::new();
                ro.insert("public-key".into(), json!(r.public_key));
                if let Some(ref sid) = r.short_id {
                    ro.insert("short-id".into(), json!(sid));
                }
                o.insert("reality-opts".into(), Value::Object(ro));
            }
            if let Some(tr) = transport {
                apply_transport(&mut o, tr);
            }
        }
        ProxyNode::Trojan { name, server, port, udp, password, tls, transport } => {
            o.insert("name".into(), json!(name));
            o.insert("type".into(), json!("trojan"));
            o.insert("server".into(), json!(server));
            o.insert("port".into(), json!(port));
            o.insert("password".into(), json!(password));
            o.insert("udp".into(), json!(udp.unwrap_or(true)));
            if let Some(t) = tls {
                apply_tls(&mut o, t, "sni");
            }
            if let Some(tr) = transport {
                apply_transport(&mut o, tr);
            }
        }
        ProxyNode::Hysteria2 { name, server, port, password, up_mbps, down_mbps, obfs, tls, .. } => {
            o.insert("name".into(), json!(name));
            o.insert("type".into(), json!("hysteria2"));
            o.insert("server".into(), json!(server));
            o.insert("port".into(), json!(port));
            o.insert("password".into(), json!(password));
            if let Some(u) = up_mbps {
                o.insert("up".into(), json!(format!("{u} Mbps")));
            }
            if let Some(d) = down_mbps {
                o.insert("down".into(), json!(format!("{d} Mbps")));
            }
            if let Some(ob) = obfs {
                o.insert("obfs".into(), json!(ob.kind));
                o.insert("obfs-password".into(), json!(ob.password));
            }
            if let Some(t) = tls {
                apply_tls(&mut o, t, "sni");
            }
        }
        ProxyNode::Tuic { name, server, port, uuid, password, congestion_control, tls, .. } => {
            o.insert("name".into(), json!(name));
            o.insert("type".into(), json!("tuic"));
            o.insert("server".into(), json!(server));
            o.insert("port".into(), json!(port));
            o.insert("uuid".into(), json!(uuid));
            if let Some(p) = password {
                o.insert("password".into(), json!(p));
            }
            if let Some(cc) = congestion_control {
                o.insert("congestion-controller".into(), json!(cc));
            }
            if let Some(t) = tls {
                apply_tls(&mut o, t, "sni");
            }
        }
        ProxyNode::Anytls { name, server, port, udp, password, tls } => {
            o.insert("name".into(), json!(name));
            o.insert("type".into(), json!("anytls"));
            o.insert("server".into(), json!(server));
            o.insert("port".into(), json!(port));
            o.insert("password".into(), json!(password));
            o.insert("udp".into(), json!(udp.unwrap_or(true)));
            if let Some(t) = tls {
                apply_tls(&mut o, t, "sni");
            }
        }
    }
    Value::Object(o)
}

pub fn render_mihomo(ctx: &RenderContext<'_>) -> Result<String> {
    let endpoint_tags = singbox_endpoint_tags(ctx.base_singbox_json);
    validate_targets_with_extra(ctx.rules, ctx.nodes, &endpoint_tags)?;
    validate_group_providers(ctx.rules, ctx.base_mihomo_yaml)?;
    let resolved_sets = resolve_all_rule_sets(ctx)?;

    let mut base: Map<String, Value> = serde_yaml::from_str::<Value>(ctx.base_mihomo_yaml)
        .map_err(|e| anyhow!("invalid base/mihomo.yaml: {e}"))?
        .as_object()
        .cloned()
        .unwrap_or_default();

    let mut proxies: Vec<Value> = ctx.nodes.iter().map(render_proxy).collect();
    if !ctx.rules.chains.is_empty() {
        let node_map: std::collections::HashMap<&str, &ProxyNode> =
            ctx.nodes.iter().map(|n| (n.name(), n)).collect();
        for c in &ctx.rules.chains {
            let base_node = node_map
                .get(c.node.as_str())
                .copied()
                .ok_or_else(|| anyhow!("chain \"{}\": unknown node \"{}\"", c.name, c.node))?;
            let mut obj = render_proxy(base_node)
                .as_object()
                .cloned()
                .unwrap_or_default();
            obj.insert("name".into(), json!(c.name));
            obj.insert("dialer-proxy".into(), json!(c.via));
            proxies.push(Value::Object(obj));
        }
    }
    base.insert("proxies".into(), Value::Array(proxies));

    let group_names: HashSet<&str> = ctx.rules.groups.iter().map(|g| g.name.as_str()).collect();
    let chain_names: HashSet<&str> = ctx.rules.chains.iter().map(|c| c.name.as_str()).collect();
    let node_names: HashSet<&str> = ctx.nodes.iter().map(|n| n.name()).collect();
    let singbox_only_endpoints: HashSet<&str> = endpoint_tags
        .iter()
        .map(String::as_str)
        .filter(|t| {
            !BUILTIN_TARGETS.contains(t)
                && !group_names.contains(t)
                && !chain_names.contains(t)
                && !node_names.contains(t)
        })
        .collect();

    let mut proxy_groups = Vec::with_capacity(ctx.rules.groups.len());
    for g in &ctx.rules.groups {
        let members = resolve_group_members_with_extra(
            g,
            ctx.nodes,
            &group_names,
            &chain_names,
            &endpoint_tags,
            false,
        )?;
        let mut go = Map::new();
        go.insert("name".into(), json!(g.name));
        go.insert("type".into(), json!(g.kind));
        if !members.is_empty() {
            go.insert("proxies".into(), json!(members));
        }
        if let Some(ref provs) = g.providers {
            if !provs.is_empty() {
                go.insert("use".into(), json!(provs));
            }
        }
        if g.kind == "url-test" || g.kind == "fallback" {
            go.insert(
                "url".into(),
                json!(g.url.as_deref().unwrap_or("https://www.gstatic.com/generate_204")),
            );
            go.insert("interval".into(), json!(g.interval.unwrap_or(300)));
            if g.kind == "url-test" {
                go.insert("tolerance".into(), json!(g.tolerance.unwrap_or(50)));
            }
        }
        proxy_groups.push(Value::Object(go));
    }
    base.insert("proxy-groups".into(), Value::Array(proxy_groups));

    // Rule providers
    let mut providers = Map::new();
    for (name, rs) in &resolved_sets {
        match rs {
            ResolvedRuleSet::Local { list_name } => {
                let Some(base_url) = ctx.list_base_url else {
                    bail!("listBaseUrl is required to render local rule set \"{name}\"");
                };
                let url = format!("{base_url}/{}.list", encode_path_segments(list_name));
                providers.insert(
                    name.clone(),
                    json!({
                        "type": "http",
                        "behavior": "classical",
                        "format": "text",
                        "url": url,
                        "interval": 86400
                    }),
                );
            }
            ResolvedRuleSet::Remote {
                behavior,
                format,
                mihomo,
                singbox: _,
            } => {
                if let Some(mh_url) = mihomo {
                    let url = mirror_url(mh_url, ctx.mirror_origin);
                    let fmt = format
                        .as_deref()
                        .unwrap_or_else(|| infer_mihomo_format(mh_url));
                    providers.insert(
                        name.clone(),
                        json!({
                            "type": "http",
                            "behavior": behavior.as_deref().unwrap_or("classical"),
                            "format": fmt,
                            "url": url,
                            "interval": 86400
                        }),
                    );
                } else {
                    // singbox-only remote rule set -> auto-convert on demand via /lists/<name>.list
                    let Some(base_url) = ctx.list_base_url else {
                        bail!("listBaseUrl is required to auto-convert rule set \"{name}\" for mihomo");
                    };
                    let url = format!("{base_url}/{}.list", encode_path_segments(name));
                    providers.insert(
                        name.clone(),
                        json!({
                            "type": "http",
                            "behavior": "classical",
                            "format": "text",
                            "url": url,
                            "interval": 86400
                        }),
                    );
                }
            }
        }
    }
    if !providers.is_empty() {
        base.insert("rule-providers".into(), Value::Object(providers));
    } else {
        base.remove("rule-providers");
    }

    // Rules
    let mut rules_out: Vec<Value> = Vec::new();
    for r in &ctx.rules.rules {
        if singbox_only_endpoints.contains(r.target.as_str()) {
            continue;
        }
        let nr = if r.no_resolve == Some(true) { ",no-resolve" } else { "" };
        if let Some(ref domains) = r.domain {
            for d in domains {
                rules_out.push(json!(format!("DOMAIN,{d},{}", r.target)));
            }
        }
        if let Some(ref suffixes) = r.domain_suffix {
            for d in suffixes {
                rules_out.push(json!(format!("DOMAIN-SUFFIX,{},{}", d.trim_start_matches('.'), r.target)));
            }
        }
        if let Some(ref keywords) = r.domain_keyword {
            for k in keywords {
                rules_out.push(json!(format!("DOMAIN-KEYWORD,{k},{}", r.target)));
            }
        }
        if let Some(ref cidrs) = r.ip_cidr {
            for c in cidrs {
                let kind = if c.contains(':') { "IP-CIDR6" } else { "IP-CIDR" };
                rules_out.push(json!(format!("{kind},{c},{}{nr}", r.target)));
            }
        }
        if r.ip_is_private == Some(true) {
            let priv_nr = if r.no_resolve == Some(false) { "" } else { ",no-resolve" };
            for c in PRIVATE_IP_CIDRS {
                let kind = if c.contains(':') { "IP-CIDR6" } else { "IP-CIDR" };
                rules_out.push(json!(format!("{kind},{c},{}{priv_nr}", r.target)));
            }
        }
        if let Some(ref sets) = r.rule_set {
            for s in sets {
                let is_ip = matches!(
                    resolved_sets.get(s),
                    Some(ResolvedRuleSet::Remote { behavior: Some(b), .. }) if b == "ipcidr"
                );
                let suffix = if is_ip || r.no_resolve == Some(true) { ",no-resolve" } else { "" };
                rules_out.push(json!(format!("RULE-SET,{s},{}{suffix}", r.target)));
            }
        }
        if let Some(ref procs) = r.process_name {
            for p in procs {
                rules_out.push(json!(format!("PROCESS-NAME,{p},{}", r.target)));
            }
        }
    }
    let final_target = if singbox_only_endpoints.contains(ctx.rules.final_target.as_str()) {
        "DIRECT"
    } else {
        ctx.rules.final_target.as_str()
    };
    rules_out.push(json!(format!("MATCH,{final_target}")));
    base.insert("rules".into(), Value::Array(rules_out));

    let yaml = serde_yaml::to_string(&Value::Object(base))?;
    Ok(yaml)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::default_bases::{DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON};
    use crate::schema::RulesFile;
    use std::collections::BTreeMap;

    #[test]
    fn renders_ip_is_private_after_specific_cidr_with_no_resolve() {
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
    no_resolve: true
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
        let rendered = render_mihomo(&ctx).unwrap();
        let doc: Value = serde_yaml::from_str(&rendered).unwrap();
        let out_rules = doc["rules"].as_array().unwrap();
        let relay_pos = out_rules
            .iter()
            .position(|v| v.as_str() == Some("IP-CIDR,192.168.50.0/24,Relay,no-resolve"))
            .expect("Relay CIDR rule present");
        let priv_pos = out_rules
            .iter()
            .position(|v| v.as_str() == Some("IP-CIDR,192.168.0.0/16,DIRECT,no-resolve"))
            .expect("Private IPv4 CIDR rule present");
        let priv6_pos = out_rules
            .iter()
            .position(|v| v.as_str() == Some("IP-CIDR6,fc00::/7,DIRECT,no-resolve"))
            .expect("Private IPv6 CIDR rule present");
        assert!(relay_pos < priv_pos);
        assert!(priv_pos < priv6_pos);
    }

    #[test]
    fn renders_anytls_proxy() {
        let node = ProxyNode::Anytls {
            name: "JP-AnyTLS".into(),
            server: "jp.example.com".into(),
            port: 443,
            udp: None,
            password: "pw".into(),
            tls: Some(TlsConfig {
                sni: Some("jp.example.com".into()),
                insecure: Some(true),
                alpn: Some(vec!["h2".into()]),
                fingerprint: Some("chrome".into()),
            }),
        };
        let out = render_proxy(&node);
        assert_eq!(out["type"], "anytls");
        assert_eq!(out["name"], "JP-AnyTLS");
        assert_eq!(out["server"], "jp.example.com");
        assert_eq!(out["port"], 443);
        assert_eq!(out["password"], "pw");
        assert_eq!(out["udp"], true);
        assert_eq!(out["sni"], "jp.example.com");
        assert_eq!(out["skip-cert-verify"], true);
        assert_eq!(out["client-fingerprint"], "chrome");
    }
}

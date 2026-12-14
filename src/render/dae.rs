//! dae / honk-core configuration renderer.
//!
//! Renders DotHub's normalized proxy nodes, groups, and routing rules into a
//! `.dae` config file compatible with both `dae` and `honk-core`.

use crate::lists::{parse_rule_set_file, RuleList, StoredRuleSet};
use crate::render::{
    resolve_all_rule_sets, resolve_group_members_with_extra, singbox_endpoint_tags,
    validate_targets_with_extra, RenderContext, ResolvedRuleSet, BUILTIN_TARGETS,
};
use crate::schema::{ProxyNode, TlsConfig, Transport};
use anyhow::{anyhow, bail, Result};
use base64::Engine;
use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};

const QUERY_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'&')
    .add(b'\'')
    .add(b'+')
    .add(b'/')
    .add(b':')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

const FRAGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'\'')
    .add(b'<')
    .add(b'>')
    .add(b'`');

const DAE_RESERVED_IDENTS: &[&str] = &[
    "direct",
    "block",
    "must_direct",
    "must_rules",
    "fallback",
    "global",
    "subscription",
    "node",
    "group",
    "dns",
    "routing",
    "experimental",
];

/// Quote a literal string for dae's config grammar.
/// dae's lexer does not unescape `\'` inside quoted strings (it strips the outer quotes verbatim),
/// so prefer single quotes when no `'` is present, fall back to double quotes when `'` is present,
/// and strip control/quote collisions only if both quote types appear.
fn dae_quote(s: &str) -> String {
    let clean: String = s.chars().filter(|c| !matches!(c, '\r' | '\n')).collect();
    if !clean.contains('\'') {
        format!("'{clean}'")
    } else if !clean.contains('"') {
        format!("\"{clean}\"")
    } else {
        let safe = clean.replace('\'', "");
        format!("'{safe}'")
    }
}

fn format_host_port(server: &str, port: u16) -> String {
    if server.contains(':') && !server.starts_with('[') {
        format!("[{server}]:{port}")
    } else {
        format!("{server}:{port}")
    }
}

fn pct_query(s: &str) -> String {
    utf8_percent_encode(s, QUERY_ENCODE_SET).to_string()
}

fn pct_fragment(s: &str) -> String {
    utf8_percent_encode(s, FRAGMENT_ENCODE_SET).to_string()
}

fn push_query(params: &mut Vec<(String, String)>, k: &str, v: impl Into<String>) {
    let val = v.into();
    if !val.is_empty() {
        params.push((k.to_string(), val));
    }
}

fn format_query(params: &[(String, String)]) -> String {
    if params.is_empty() {
        return String::new();
    }
    let joined = params
        .iter()
        .map(|(k, v)| format!("{k}={}", pct_query(v)))
        .collect::<Vec<_>>()
        .join("&");
    format!("?{joined}")
}

fn append_tls_params(params: &mut Vec<(String, String)>, tls: &TlsConfig) {
    if let Some(ref sni) = tls.sni {
        push_query(params, "sni", sni.clone());
    }
    if tls.insecure == Some(true) {
        push_query(params, "allowInsecure", "1");
    }
    if let Some(ref alpn) = tls.alpn {
        if !alpn.is_empty() {
            push_query(params, "alpn", alpn.join(","));
        }
    }
    if let Some(ref fp) = tls.fingerprint {
        push_query(params, "fp", fp.clone());
    }
}

fn append_transport_params(params: &mut Vec<(String, String)>, transport: &Transport) {
    match transport {
        Transport::Ws { path, host } => {
            push_query(params, "type", "ws");
            if let Some(p) = path {
                push_query(params, "path", p.clone());
            }
            if let Some(h) = host {
                push_query(params, "host", h.clone());
            }
        }
        Transport::Grpc { service_name } => {
            push_query(params, "type", "grpc");
            push_query(params, "serviceName", service_name.clone());
        }
    }
}

/// Convert a normalized DotHub `ProxyNode` into a standard share-link URI accepted by `dae` / `honk-core`.
pub fn node_to_share_link(node: &ProxyNode) -> String {
    match node {
        ProxyNode::Ss {
            name,
            server,
            port,
            method,
            password,
            ..
        } => {
            let userinfo = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .encode(format!("{method}:{password}"));
            format!(
                "ss://{}@{}#{}",
                userinfo,
                format_host_port(server, *port),
                pct_fragment(name)
            )
        }
        ProxyNode::Vmess {
            name,
            server,
            port,
            uuid,
            security,
            tls,
            transport,
            ..
        } => {
            let (net, host, path) = match transport {
                Some(Transport::Ws { path, host }) => (
                    "ws",
                    host.clone().unwrap_or_default(),
                    path.clone().unwrap_or_default(),
                ),
                Some(Transport::Grpc { service_name }) => {
                    ("grpc", String::new(), service_name.clone())
                }
                None => ("tcp", String::new(), String::new()),
            };
            let mut obj = json!({
                "v": "2",
                "ps": name,
                "add": server,
                "port": port,
                "id": uuid,
                "aid": 0,
                "scy": security.as_deref().unwrap_or("auto"),
                "net": net,
                "type": "none",
                "host": host,
                "path": path,
                "tls": if tls.is_some() { "tls" } else { "" },
            });
            if let Some(t) = tls {
                if let Some(map) = obj.as_object_mut() {
                    if let Some(ref sni) = t.sni {
                        map.insert("sni".into(), json!(sni));
                    }
                    if let Some(ref alpn) = t.alpn {
                        if !alpn.is_empty() {
                            map.insert("alpn".into(), json!(alpn.join(",")));
                        }
                    }
                    if let Some(ref fp) = t.fingerprint {
                        map.insert("fp".into(), json!(fp));
                    }
                    if t.insecure == Some(true) {
                        map.insert("allowInsecure".into(), json!(true));
                    }
                }
            }
            let encoded = base64::engine::general_purpose::STANDARD.encode(obj.to_string());
            format!("vmess://{encoded}")
        }
        ProxyNode::Vless {
            name,
            server,
            port,
            uuid,
            flow,
            tls,
            reality,
            transport,
            ..
        } => {
            let mut params = Vec::new();
            push_query(&mut params, "encryption", "none");
            if let Some(ref f) = flow {
                push_query(&mut params, "flow", f.clone());
            }
            if let Some(ref r) = reality {
                push_query(&mut params, "security", "reality");
                push_query(&mut params, "pbk", r.public_key.clone());
                if let Some(ref sid) = r.short_id {
                    push_query(&mut params, "sid", sid.clone());
                }
                if let Some(ref t) = tls {
                    append_tls_params(&mut params, t);
                }
            } else if let Some(ref t) = tls {
                push_query(&mut params, "security", "tls");
                append_tls_params(&mut params, t);
            } else {
                push_query(&mut params, "security", "none");
            }
            if let Some(ref tr) = transport {
                append_transport_params(&mut params, tr);
            }
            format!(
                "vless://{}@{}{}#{}",
                pct_query(uuid),
                format_host_port(server, *port),
                format_query(&params),
                pct_fragment(name)
            )
        }
        ProxyNode::Trojan {
            name,
            server,
            port,
            password,
            tls,
            transport,
            ..
        } => {
            let mut params = Vec::new();
            if let Some(ref t) = tls {
                append_tls_params(&mut params, t);
            }
            if let Some(ref tr) = transport {
                append_transport_params(&mut params, tr);
            }
            format!(
                "trojan://{}@{}{}#{}",
                pct_query(password),
                format_host_port(server, *port),
                format_query(&params),
                pct_fragment(name)
            )
        }
        ProxyNode::Hysteria2 {
            name,
            server,
            port,
            password,
            up_mbps,
            down_mbps,
            obfs,
            tls,
            ..
        } => {
            let mut params = Vec::new();
            if let Some(u) = up_mbps {
                push_query(&mut params, "upmbps", format!("{u}"));
            }
            if let Some(d) = down_mbps {
                push_query(&mut params, "downmbps", format!("{d}"));
            }
            if let Some(ref ob) = obfs {
                push_query(&mut params, "obfs", ob.kind.clone());
                push_query(&mut params, "obfs-password", ob.password.clone());
            }
            if let Some(ref t) = tls {
                if let Some(ref sni) = t.sni {
                    push_query(&mut params, "sni", sni.clone());
                }
                if t.insecure == Some(true) {
                    push_query(&mut params, "insecure", "1");
                }
                if let Some(ref alpn) = t.alpn {
                    if !alpn.is_empty() {
                        push_query(&mut params, "alpn", alpn.join(","));
                    }
                }
            }
            format!(
                "hysteria2://{}@{}{}#{}",
                pct_query(password),
                format_host_port(server, *port),
                format_query(&params),
                pct_fragment(name)
            )
        }
        ProxyNode::Tuic {
            name,
            server,
            port,
            uuid,
            password,
            congestion_control,
            tls,
            ..
        } => {
            let mut params = Vec::new();
            if let Some(ref cc) = congestion_control {
                push_query(&mut params, "congestion_control", cc.clone());
            }
            if let Some(ref t) = tls {
                append_tls_params(&mut params, t);
            }
            let auth = match password {
                Some(p) if !p.is_empty() => format!("{}:{}", pct_query(uuid), pct_query(p)),
                _ => pct_query(uuid),
            };
            format!(
                "tuic://{}@{}{}#{}",
                auth,
                format_host_port(server, *port),
                format_query(&params),
                pct_fragment(name)
            )
        }
        ProxyNode::Anytls {
            name,
            server,
            port,
            password,
            tls,
            ..
        } => {
            let mut params = Vec::new();
            if let Some(ref t) = tls {
                if let Some(ref sni) = t.sni {
                    push_query(&mut params, "sni", sni.clone());
                }
                if t.insecure == Some(true) {
                    push_query(&mut params, "insecure", "1");
                }
                if let Some(ref alpn) = t.alpn {
                    if !alpn.is_empty() {
                        push_query(&mut params, "alpn", alpn.join(","));
                    }
                }
                if let Some(ref fp) = t.fingerprint {
                    push_query(&mut params, "fp", fp.clone());
                }
            }
            format!(
                "anytls://{}@{}/{}#{}",
                pct_query(password),
                format_host_port(server, *port),
                format_query(&params),
                pct_fragment(name)
            )
        }
    }
}

fn sanitize_dae_ident(raw: &str, used: &mut HashSet<String>, fallback_prefix: &str) -> String {
    let mut base = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            base.push(ch.to_ascii_lowercase());
        } else if !base.ends_with('_') {
            base.push('_');
        }
    }
    let trimmed = base.trim_matches('_').to_string();
    let mut candidate = if trimmed.is_empty() {
        fallback_prefix.to_string()
    } else if trimmed.starts_with(|c: char| c.is_ascii_digit()) {
        format!("{fallback_prefix}_{trimmed}")
    } else {
        trimmed
    };
    if DAE_RESERVED_IDENTS.contains(&candidate.as_str()) {
        candidate = format!("{fallback_prefix}_{candidate}");
    }
    if used.insert(candidate.clone()) {
        return candidate;
    }
    let mut idx = 2usize;
    loop {
        let next = format!("{candidate}_{idx}");
        if used.insert(next.clone()) {
            return next;
        }
        idx += 1;
    }
}

fn dae_policy_for_group(kind: &str) -> &'static str {
    match kind {
        "url-test" => "min_moving_avg",
        "fallback" => "min_avg10",
        "load-balance" => "random",
        _ => "fixed(0)",
    }
}

/// Flatten group members recursively into concrete proxy node names, preserving order
/// and guarding against cyclic group definitions.
fn flatten_group_nodes(
    group_name: &str,
    raw_members: &HashMap<String, Vec<String>>,
    node_set: &HashSet<&str>,
    visiting: &mut HashSet<String>,
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    if !visiting.insert(group_name.to_string()) {
        return;
    }
    if let Some(members) = raw_members.get(group_name) {
        for m in members {
            if BUILTIN_TARGETS.contains(&m.as_str()) {
                continue;
            }
            if node_set.contains(m.as_str()) {
                if seen.insert(m.clone()) {
                    out.push(m.clone());
                }
            } else if raw_members.contains_key(m) {
                flatten_group_nodes(m, raw_members, node_set, visiting, out, seen);
            }
        }
    }
    visiting.remove(group_name);
}

fn load_local_rule_list(ctx: &RenderContext<'_>, list_name: &str) -> Result<RuleList> {
    if let Some(entry) = ctx.rule_sets.get(list_name) {
        if let StoredRuleSet::Local(list) =
            parse_rule_set_file(list_name, &entry.content, "rule-sets", entry.ext)?
        {
            return Ok(list);
        }
    }
    if let Some(content) = ctx.lists.get(list_name) {
        if let StoredRuleSet::Local(list) =
            parse_rule_set_file(list_name, content, "lists", "yaml")?
        {
            return Ok(list);
        }
    }
    bail!("local rule_set \"{list_name}\" not found");
}

fn map_remote_ruleset_to_dae(name: &str, behavior: Option<&str>) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    if lower == "private" {
        return match behavior {
            Some("ipcidr") => Some("dip(geoip:private)".to_string()),
            _ => Some("domain(geosite:private)".to_string()),
        };
    }
    if let Some(tag) = lower.strip_prefix("geosite:").or_else(|| lower.strip_prefix("geosite-")) {
        if !tag.is_empty() {
            return Some(format!("domain(geosite:{tag})"));
        }
    }
    if let Some(tag) = lower.strip_prefix("geoip:").or_else(|| lower.strip_prefix("geoip-")) {
        if !tag.is_empty() {
            return Some(format!("dip(geoip:{tag})"));
        }
    }
    if lower == "cn" || lower == "cn-direct" || lower == "china" {
        return match behavior {
            Some("ipcidr") => Some("dip(geoip:cn)".to_string()),
            _ => Some("domain(geosite:cn)".to_string()),
        };
    }
    None
}

fn format_domain_items(prefix: &str, items: &[String]) -> Vec<String> {
    items
        .iter()
        .map(|v| {
            let trimmed = v.trim().trim_start_matches('.');
            format!("{prefix}: {}", dae_quote(trimmed))
        })
        .collect()
}

/// Validate `.dae` template syntax (non-empty and balanced `{` / `}` braces outside comments & quotes).
pub fn validate_dae_template(path: &str, content: &str) -> Result<()> {
    if content.trim().is_empty() {
        bail!("{path} must not be empty");
    }
    let mut depth: i32 = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut chars = content.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
            }
            continue;
        }
        if in_block_comment {
            if ch == '*' && chars.peek() == Some(&'/') {
                chars.next();
                in_block_comment = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else if ch == '\n' {
                bail!("{path}: unterminated string literal");
            }
            continue;
        }
        if in_double {
            if ch == '"' {
                in_double = false;
            } else if ch == '\n' {
                bail!("{path}: unterminated string literal");
            }
            continue;
        }
        match ch {
            '#' => in_line_comment = true,
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                in_block_comment = true;
            }
            '\'' => in_single = true,
            '"' => in_double = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth < 0 {
                    bail!("{path}: unexpected '}}'");
                }
            }
            _ => {}
        }
    }
    if in_block_comment {
        bail!("{path}: unterminated block comment");
    }
    if in_single || in_double {
        bail!("{path}: unterminated string literal");
    }
    if depth != 0 {
        bail!("{path}: unbalanced braces ({{ / }})");
    }
    Ok(())
}

pub fn render_dae(ctx: &RenderContext<'_>) -> Result<String> {
    if !ctx.rules.chains.is_empty() {
        bail!("dae does not support chained proxies (`chains` in rules YAML)");
    }
    let endpoint_tags = singbox_endpoint_tags(ctx.base_singbox_json);
    validate_targets_with_extra(ctx.rules, ctx.nodes, &endpoint_tags)?;
    let resolved_sets = resolve_all_rule_sets(ctx)?;

    let group_names: HashSet<&str> = ctx.rules.groups.iter().map(|g| g.name.as_str()).collect();
    let chain_names: HashSet<&str> = HashSet::new();
    let node_set: HashSet<&str> = ctx.nodes.iter().map(|n| n.name()).collect();
    let singbox_only_endpoints: HashSet<&str> = endpoint_tags
        .iter()
        .map(String::as_str)
        .filter(|t| {
            !BUILTIN_TARGETS.contains(t) && !group_names.contains(t) && !node_set.contains(t)
        })
        .collect();

    // 1. Render `node { ... }` using valid unquoted dae IDs (`ID : 'uri'`).
    // dae sets each dialer's Name to the declared ID, so `group` filters reference those exact IDs.
    let mut used_node_idents = HashSet::new();
    let mut node_ident: HashMap<String, String> = HashMap::new();
    let mut node_lines = Vec::new();
    node_lines.push("node {".to_string());
    if ctx.nodes.is_empty() {
        node_lines.push("  # No enabled nodes matched this subscription.".to_string());
    } else {
        for n in ctx.nodes {
            let ident = sanitize_dae_ident(n.name(), &mut used_node_idents, "node");
            node_ident.insert(n.name().to_string(), ident.clone());
            let link = node_to_share_link(n);
            if ident != n.name() {
                let comment_name: String = n
                    .name()
                    .chars()
                    .filter(|c| !matches!(c, '\r' | '\n'))
                    .collect();
                node_lines.push(format!("  # {comment_name}"));
            }
            node_lines.push(format!("  {ident}: {}", dae_quote(&link)));
        }
    }
    node_lines.push("}".to_string());
    let nodes_block = node_lines.join("\n");

    // 2. Resolve raw group members and flatten to concrete node lists
    let mut raw_members: HashMap<String, Vec<String>> = HashMap::new();
    for g in &ctx.rules.groups {
        let members = resolve_group_members_with_extra(
            g,
            ctx.nodes,
            &group_names,
            &chain_names,
            &endpoint_tags,
            false,
        )?;
        raw_members.insert(g.name.clone(), members);
    }

    let mut used_group_idents = HashSet::new();
    let mut target_ident: BTreeMap<String, String> = BTreeMap::new();
    let mut group_blocks: Vec<String> = Vec::new();

    for g in &ctx.rules.groups {
        let ident = sanitize_dae_ident(&g.name, &mut used_group_idents, "g");
        target_ident.insert(g.name.clone(), ident.clone());

        let mut flattened = Vec::new();
        let mut seen = HashSet::new();
        let mut visiting = HashSet::new();
        flatten_group_nodes(
            &g.name,
            &raw_members,
            &node_set,
            &mut visiting,
            &mut flattened,
            &mut seen,
        );

        let mut block = Vec::new();
        block.push(format!("  {ident} {{"));
        let member_idents: Vec<&str> = flattened
            .iter()
            .filter_map(|n| node_ident.get(n).map(String::as_str))
            .collect();
        if !member_idents.is_empty() {
            block.push(format!("    filter: name({})", member_idents.join(", ")));
        } else {
            // In dae, omitting `filter:` matches ALL nodes. Emit an explicit empty filter
            // when a group resolves to zero proxy nodes so it never leaks unrelated nodes.
            block.push("    # No matched proxy nodes for this group.".to_string());
            block.push("    filter: !name(regex: '.*')".to_string());
        }
        if let Some(ref url) = g.url {
            let trimmed = url.trim();
            if !trimmed.is_empty() {
                block.push(format!("    tcp_check_url: {}", dae_quote(trimmed)));
            }
        }
        if let Some(interval) = g.interval {
            if interval > 0 {
                block.push(format!("    check_interval: {interval}s"));
            }
        }
        if let Some(tolerance) = g.tolerance {
            if tolerance > 0 {
                block.push(format!("    check_tolerance: {tolerance}ms"));
            }
        }
        block.push(format!("    policy: {}", dae_policy_for_group(&g.kind)));
        block.push("  }".to_string());
        group_blocks.push(block.join("\n"));
    }

    // Helper: resolve a rule/final target name to a dae outbound identifier.
    // Individual nodes referenced directly by a rule get an automatic single-node group.
    let mut resolve_target = |target: &str| -> Result<String> {
        if target == "DIRECT" {
            return Ok("direct".to_string());
        }
        if target == "REJECT" {
            return Ok("block".to_string());
        }
        if let Some(ident) = target_ident.get(target) {
            return Ok(ident.clone());
        }
        if let Some(n_ident) = node_ident.get(target) {
            let g_ident = sanitize_dae_ident(target, &mut used_group_idents, "g");
            target_ident.insert(target.to_string(), g_ident.clone());
            group_blocks.push(format!(
                "  {g_ident} {{\n    filter: name({n_ident})\n    policy: fixed(0)\n  }}"
            ));
            return Ok(g_ident);
        }
        Err(anyhow!("unknown dae target \"{target}\""))
    };

    // 3. Render `routing { ... }`
    let mut routing_lines = Vec::new();
    routing_lines.push("routing {".to_string());
    routing_lines.push("  dip(224.0.0.0/3, 'ff00::/8') -> direct".to_string());

    for r in &ctx.rules.rules {
        if singbox_only_endpoints.contains(r.target.as_str()) {
            continue;
        }
        let target = resolve_target(&r.target)?;

        if r.ip_is_private == Some(true) {
            routing_lines.push(format!("  dip(geoip:private) -> {target}"));
        }

        let mut domain_args = Vec::new();
        if let Some(ref domains) = r.domain {
            domain_args.extend(format_domain_items("full", domains));
        }
        if let Some(ref suffixes) = r.domain_suffix {
            domain_args.extend(format_domain_items("suffix", suffixes));
        }
        if let Some(ref keywords) = r.domain_keyword {
            domain_args.extend(format_domain_items("keyword", keywords));
        }
        if !domain_args.is_empty() {
            routing_lines.push(format!("  domain({}) -> {target}", domain_args.join(", ")));
        }

        if let Some(ref cidrs) = r.ip_cidr {
            if !cidrs.is_empty() {
                let quoted: Vec<String> = cidrs.iter().map(|c| dae_quote(c.trim())).collect();
                routing_lines.push(format!("  dip({}) -> {target}", quoted.join(", ")));
            }
        }

        if let Some(ref procs) = r.process_name {
            let quoted: Vec<String> = procs
                .iter()
                .map(|p| p.trim())
                .filter(|p| !p.is_empty())
                .map(dae_quote)
                .collect();
            if !quoted.is_empty() {
                routing_lines.push(format!("  pname({}) -> {target}", quoted.join(", ")));
            }
        }

        if let Some(ref sets) = r.rule_set {
            for rs_name in sets {
                let Some(resolved) = resolved_sets.get(rs_name) else {
                    continue;
                };
                match resolved {
                    ResolvedRuleSet::Local { list_name } => {
                        let list = load_local_rule_list(ctx, list_name)?;
                        let mut rs_domains = Vec::new();
                        rs_domains.extend(format_domain_items("full", &list.domain));
                        rs_domains.extend(format_domain_items("suffix", &list.domain_suffix));
                        rs_domains.extend(format_domain_items("keyword", &list.domain_keyword));
                        if !rs_domains.is_empty() {
                            routing_lines
                                .push(format!("  domain({}) -> {target}", rs_domains.join(", ")));
                        }
                        if !list.ip_cidr.is_empty() {
                            let quoted: Vec<String> =
                                list.ip_cidr.iter().map(|c| dae_quote(c.trim())).collect();
                            routing_lines
                                .push(format!("  dip({}) -> {target}", quoted.join(", ")));
                        }
                    }
                    ResolvedRuleSet::Remote { behavior, .. } => {
                        if let Some(expr) =
                            map_remote_ruleset_to_dae(rs_name, behavior.as_deref())
                        {
                            routing_lines.push(format!("  {expr} -> {target}"));
                        } else {
                            routing_lines.push(format!(
                                "  # skipped unsupported remote rule_set: {rs_name}"
                            ));
                        }
                    }
                }
            }
        }
    }

    let final_target = if singbox_only_endpoints.contains(ctx.rules.final_target.as_str()) {
        "direct".to_string()
    } else {
        resolve_target(&ctx.rules.final_target)?
    };
    routing_lines.push(format!("  fallback: {final_target}"));
    routing_lines.push("}".to_string());
    let routing_block = routing_lines.join("\n");

    let groups_block = if group_blocks.is_empty() {
        "group {\n}".to_string()
    } else {
        format!("group {{\n{}\n}}", group_blocks.join("\n"))
    };

    // 4. Combine with base template (supporting optional {{nodes}} / {{groups}} / {{routing}} placeholders)
    let mut rendered = ctx.base_dae.trim_end().to_string();
    let mut appended = Vec::new();

    if rendered.contains("{{nodes}}") {
        rendered = rendered.replace("{{nodes}}", &nodes_block);
    } else {
        appended.push(nodes_block);
    }

    if rendered.contains("{{groups}}") {
        rendered = rendered.replace("{{groups}}", &groups_block);
    } else {
        appended.push(groups_block);
    }

    if rendered.contains("{{routing}}") {
        rendered = rendered.replace("{{routing}}", &routing_block);
    } else {
        appended.push(routing_block);
    }

    if !appended.is_empty() {
        rendered.push_str("\n\n");
        rendered.push_str(&appended.join("\n\n"));
    }
    rendered.push('\n');
    Ok(rendered)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::default_bases::{DEFAULT_DAE_BASE, DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON};
    use crate::schema::{ObfsConfig, RealityConfig, RulesFile};

    #[test]
    fn renders_all_protocols_and_flattens_nested_groups() {
        let nodes = vec![
            ProxyNode::Ss {
                name: "JP-01".into(),
                server: "1.2.3.4".into(),
                port: 8388,
                udp: Some(true),
                method: "aes-256-gcm".into(),
                password: "secret".into(),
            },
            ProxyNode::Vless {
                name: "US's Node".into(),
                server: "2001:db8::1".into(),
                port: 443,
                udp: Some(true),
                uuid: "11111111-1111-1111-1111-111111111111".into(),
                flow: Some("xtls-rprx-vision".into()),
                tls: Some(TlsConfig {
                    sni: Some("example.com".into()),
                    insecure: None,
                    alpn: Some(vec!["h2".into()]),
                    fingerprint: Some("chrome".into()),
                }),
                reality: Some(RealityConfig {
                    public_key: "pub123".into(),
                    short_id: Some("abcd".into()),
                }),
                transport: None,
            },
            ProxyNode::Hysteria2 {
                name: "HK-Hy2".into(),
                server: "hy2.example.com".into(),
                port: 8443,
                udp: None,
                password: "pw".into(),
                up_mbps: Some(50.0),
                down_mbps: Some(200.0),
                obfs: Some(ObfsConfig {
                    kind: "salamander".into(),
                    password: "obfspw".into(),
                }),
                tls: Some(TlsConfig {
                    sni: Some("hy2.example.com".into()),
                    insecure: Some(true),
                    alpn: None,
                    fingerprint: None,
                }),
            },
        ];

        let rules = RulesFile::parse_yaml(
            r#"
groups:
  - name: Proxy
    type: select
    members: [Auto, DIRECT]
  - name: Auto
    type: url-test
    include: ".*"
rules:
  - { ip_is_private: true, target: DIRECT }
  - { domain_suffix: [github.com], target: Proxy }
  - { rule_set: [my-local, geosite-cn], target: DIRECT }
final: Proxy
"#,
        )
        .unwrap();

        let mut rule_sets = BTreeMap::new();
        rule_sets.insert(
            "my-local".to_string(),
            crate::lists::RuleSetEntry {
                ext: "yaml",
                content: "domain_suffix:\n  - internal.lan\nip_cidr:\n  - 10.99.0.0/16\n".into(),
            },
        );
        rule_sets.insert(
            "geosite-cn".to_string(),
            crate::lists::RuleSetEntry {
                ext: "yaml",
                content: "behavior: domain\nmihomo: https://example.com/cn.yaml\n".into(),
            },
        );
        let lists = BTreeMap::new();

        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rules,
            base_mihomo_yaml: DEFAULT_MIHOMO_BASE_YAML,
            base_singbox_json: DEFAULT_SINGBOX_BASE_JSON,
            base_dae: DEFAULT_DAE_BASE,
            rule_sets: &rule_sets,
            lists: &lists,
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: false,
            singbox_http_clients: true,
        };

        let out = render_dae(&ctx).unwrap();
        assert!(out.contains("global {"));
        assert!(out.contains("  jp_01: 'ss://"));
        assert!(out.contains("  us_s_node: 'vless://"));
        assert!(out.contains("%27s%20Node"));
        assert!(out.contains("[2001:db8::1]:443"));
        assert!(out.contains("security=reality"));
        assert!(out.contains("  hk_hy2: 'hysteria2://"));
        assert!(out.contains("filter: name(jp_01, us_s_node, hk_hy2)"));
        assert!(out.contains("policy: min_moving_avg"));
        assert!(out.contains("dip(geoip:private) -> direct"));
        assert!(out.contains("domain(suffix: 'github.com') -> proxy"));
        assert!(out.contains("domain(suffix: 'internal.lan') -> direct"));
        assert!(out.contains("dip('10.99.0.0/16') -> direct"));
        assert!(out.contains("domain(geosite:cn) -> direct"));
        assert!(out.contains("fallback: proxy"));
        validate_dae_template("rendered.dae", &out).unwrap();
    }

    #[test]
    fn renders_empty_group_process_name_and_health_check_overrides() {
        let nodes = vec![ProxyNode::Ss {
            name: "日本节点 01".into(),
            server: "1.2.3.4".into(),
            port: 8388,
            udp: Some(true),
            method: "aes-256-gcm".into(),
            password: "secret".into(),
        }];
        let rules = RulesFile::parse_yaml(
            r#"
groups:
  - name: EmptyGroup
    type: select
    include: "^does-not-match$"
  - name: Auto
    type: url-test
    include: ".*"
    url: "http://cp.cloudflare.com"
    interval: 60
    tolerance: 80
rules:
  - { process_name: [curl, git], target: Auto }
final: Auto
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
            base_dae: DEFAULT_DAE_BASE,
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: false,
            singbox_http_clients: true,
        };
        let out = render_dae(&ctx).unwrap();
        assert!(out.contains("  node_01: 'ss://"));
        assert!(out.contains("filter: !name(regex: '.*')"));
        assert!(out.contains("tcp_check_url: 'http://cp.cloudflare.com'"));
        assert!(out.contains("check_interval: 60s"));
        assert!(out.contains("check_tolerance: 80ms"));
        assert!(out.contains("pname('curl', 'git') -> auto"));
        validate_dae_template("rendered.dae", &out).unwrap();
    }

    #[test]
    fn map_remote_private_ruleset_respects_behavior() {
        assert_eq!(
            map_remote_ruleset_to_dae("private", Some("domain")).as_deref(),
            Some("domain(geosite:private)")
        );
        assert_eq!(
            map_remote_ruleset_to_dae("private", None).as_deref(),
            Some("domain(geosite:private)")
        );
        assert_eq!(
            map_remote_ruleset_to_dae("private", Some("ipcidr")).as_deref(),
            Some("dip(geoip:private)")
        );
    }

    #[test]
    fn validate_dae_template_rejects_unbalanced_braces() {
        assert!(validate_dae_template("templates/bad.dae", "global { wan_interface: auto").is_err());
        assert!(validate_dae_template("templates/bad.dae", "global { } }").is_err());
        assert!(validate_dae_template("templates/bad.dae", "global { /* unterminated }").is_err());
        assert!(validate_dae_template(
            "templates/ok.dae",
            "# } comment\n/* { block comment */\nglobal { log_level: info }\n"
        )
        .is_ok());
    }

    #[test]
    fn renders_anytls_share_link() {
        let node = ProxyNode::Anytls {
            name: "Azure-JP-AnyTLS".into(),
            server: "jp.example.com".into(),
            port: 443,
            udp: None,
            password: "pw:1".into(),
            tls: Some(TlsConfig {
                sni: Some("jp.example.com".into()),
                insecure: Some(true),
                alpn: Some(vec!["h2".into()]),
                fingerprint: Some("chrome".into()),
            }),
        };
        assert_eq!(
            node_to_share_link(&node),
            "anytls://pw%3A1@jp.example.com:443/?sni=jp.example.com&insecure=1&alpn=h2&fp=chrome#Azure-JP-AnyTLS"
        );
    }
}

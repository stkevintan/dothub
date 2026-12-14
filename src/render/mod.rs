//! Rendering engine for mihomo (YAML), sing-box (JSON), and dae / honk-core (.dae).

pub mod dae;
pub mod mihomo;
pub mod singbox;

use crate::lists::{parse_rule_set_file, RuleSetEntry, StoredRuleSet};
use crate::mirror::rewrite_rule_url as rewrite_mirror_url;
use crate::schema::{GroupDef, InlineRuleSet, ProxyNode, RulesFile};
use anyhow::{anyhow, bail, Result};
use regex::Regex;
use std::collections::{BTreeMap, HashSet};

pub const BUILTIN_TARGETS: &[&str] = &["DIRECT", "REJECT"];

#[derive(Debug, Clone)]
pub enum ResolvedRuleSet {
    Local {
        list_name: String,
    },
    Remote {
        behavior: Option<String>,
        format: Option<String>,
        mihomo: Option<String>,
        singbox: Option<String>,
    },
}

#[derive(Debug, Clone)]
pub struct RenderContext<'a> {
    pub nodes: &'a [ProxyNode],
    pub rules: &'a RulesFile,
    pub base_mihomo_yaml: &'a str,
    pub base_singbox_json: &'a str,
    pub base_dae: &'a str,
    pub rule_sets: &'a BTreeMap<String, RuleSetEntry>,
    pub lists: &'a BTreeMap<String, String>,
    pub list_base_url: Option<&'a str>,
    pub mirror_origin: Option<&'a str>,
    /// When true, sing-box renderer emits `format: "binary"` pointing to `*.srs` for compiled rule sets.
    pub srs_enabled: bool,
    /// When true, sing-box renderer emits top-level `http_clients` + per-rule-set `http_client`
    /// (sing-box >= 1.14) instead of the deprecated `download_detour` field (1.12/1.13).
    pub singbox_http_clients: bool,
}

pub fn encode_path_segments(name: &str) -> String {
    name.split('/')
        .map(|s| percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string())
        .collect::<Vec<_>>()
        .join("/")
}

pub fn mirror_url(url: &str, mirror_origin: Option<&str>) -> String {
    match mirror_origin {
        Some(origin) if !origin.is_empty() => {
            let trimmed = origin.trim_end_matches('/');
            let base = if trimmed.ends_with("/gh") {
                trimmed.to_string()
            } else {
                format!("{trimmed}/gh")
            };
            rewrite_mirror_url(url, Some(&base))
        }
        _ => url.to_string(),
    }
}

/// Resolve all rule sets referenced by `rules.rules` (from inline `rules.rule_sets` or `rule-sets/` / `lists/` store).
pub fn resolve_all_rule_sets(ctx: &RenderContext<'_>) -> Result<BTreeMap<String, ResolvedRuleSet>> {
    let mut out = BTreeMap::new();

    // Start with inline rule_sets defined directly in rules YAML
    for (name, rs) in &ctx.rules.rule_sets {
        match rs {
            InlineRuleSet::List { list } => {
                out.insert(
                    name.clone(),
                    ResolvedRuleSet::Local {
                        list_name: list.clone(),
                    },
                );
            }
            InlineRuleSet::Remote {
                behavior,
                format,
                mihomo,
                singbox,
            } => {
                out.insert(
                    name.clone(),
                    ResolvedRuleSet::Remote {
                        behavior: behavior.clone(),
                        format: format.clone(),
                        mihomo: mihomo.clone(),
                        singbox: singbox.clone(),
                    },
                );
            }
        }
    }

    // Resolve any rule_set referenced in `rules:` that isn't inline
    let mut referenced = HashSet::new();
    for r in &ctx.rules.rules {
        if let Some(ref sets) = r.rule_set {
            for s in sets {
                referenced.insert(s.as_str());
            }
        }
    }

    for name in referenced {
        if out.contains_key(name) {
            continue;
        }
        if let Some(entry) = ctx.rule_sets.get(name) {
            let parsed = parse_rule_set_file(name, &entry.content, "rule-sets", entry.ext)?;
            match parsed {
                StoredRuleSet::Local(_) => {
                    out.insert(
                        name.to_string(),
                        ResolvedRuleSet::Local {
                            list_name: name.to_string(),
                        },
                    );
                }
                StoredRuleSet::Remote(r) => {
                    out.insert(
                        name.to_string(),
                        ResolvedRuleSet::Remote {
                            behavior: r.behavior,
                            format: r.format,
                            mihomo: r.mihomo,
                            singbox: r.singbox,
                        },
                    );
                }
            }
            continue;
        }
        if let Some(content) = ctx.lists.get(name) {
            let _ = parse_rule_set_file(name, content, "lists", "yaml")?;
            out.insert(
                name.to_string(),
                ResolvedRuleSet::Local {
                    list_name: name.to_string(),
                },
            );
            continue;
        }
        bail!("rule_set \"{name}\" is not defined in rule-sets/ or rule_sets:");
    }

    Ok(out)
}

pub fn singbox_endpoint_tags(base_singbox_json: &str) -> Vec<String> {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str(base_singbox_json) else {
        return Vec::new();
    };
    let Some(endpoints) = map.get("endpoints").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for ep in endpoints {
        if let Some(tag) = ep.get("tag").and_then(|t| t.as_str()) {
            if !tag.is_empty() && seen.insert(tag.to_string()) {
                out.push(tag.to_string());
            }
        }
    }
    out
}

fn is_catch_all_regex(pat: &str) -> bool {
    matches!(pat.trim(), ".*" | "^.*$" | ".+" | "^.+$")
}

#[cfg(test)]
pub fn resolve_group_members(
    group: &GroupDef,
    nodes: &[ProxyNode],
    group_names: &HashSet<&str>,
    chain_names: &HashSet<&str>,
) -> Result<Vec<String>> {
    resolve_group_members_with_extra(group, nodes, group_names, chain_names, &[], false)
}

/// Resolve proxy group members, optionally recognizing extra template-defined targets
/// (such as sing-box `endpoints[].tag`).
///
/// When `include_extra` is true (sing-box), matching `extra_targets` are included via explicit
/// `members` or non-catch-all `include` regexes (catch-all `.*` / empty `include` only matches
/// regular proxy nodes so endpoints like Tailscale are not pulled into general proxy groups).
/// When `include_extra` is false (mihomo / dae), explicit references to `extra_targets` are
/// accepted and silently omitted so shared subscriptions stay valid across clients.
pub fn resolve_group_members_with_extra(
    group: &GroupDef,
    nodes: &[ProxyNode],
    group_names: &HashSet<&str>,
    chain_names: &HashSet<&str>,
    extra_targets: &[String],
    include_extra: bool,
) -> Result<Vec<String>> {
    let include_pat = group.include.as_deref().filter(|s| !s.is_empty());
    let has_include = include_pat.is_some();
    let inc = match include_pat {
        Some(pat) => Some(Regex::new(pat).map_err(|e| anyhow!("group \"{}\": invalid include regex: {e}", group.name))?),
        None => None,
    };
    let exc = match group.exclude.as_deref().filter(|s| !s.is_empty()) {
        Some(pat) => Some(Regex::new(pat).map_err(|e| anyhow!("group \"{}\": invalid exclude regex: {e}", group.name))?),
        None => None,
    };

    let matched_nodes: Vec<String> = nodes
        .iter()
        .map(|n| n.name().to_string())
        .filter(|name| inc.as_ref().is_none_or(|r| r.is_match(name)))
        .filter(|name| exc.as_ref().is_none_or(|r| !r.is_match(name)))
        .collect();

    let extra_set: HashSet<&str> = extra_targets.iter().map(String::as_str).collect();
    let matched_extra: Vec<String> = if include_extra
        && include_pat.is_some_and(|p| !is_catch_all_regex(p))
    {
        extra_targets
            .iter()
            .filter(|tag| inc.as_ref().is_some_and(|r| r.is_match(tag)))
            .filter(|tag| exc.as_ref().is_none_or(|r| !r.is_match(tag)))
            .cloned()
            .collect()
    } else {
        Vec::new()
    };

    let mut members = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |m: String| {
        if seen.insert(m.clone()) {
            members.push(m);
        }
    };

    let mut expanded_all = false;
    if let Some(ref explicit) = group.members {
        for entry in explicit {
            if entry == "$ALL" {
                expanded_all = true;
                for n in &matched_nodes {
                    push(n.clone());
                }
                for ep in &matched_extra {
                    push(ep.clone());
                }
            } else if BUILTIN_TARGETS.contains(&entry.as_str())
                || group_names.contains(entry.as_str())
                || chain_names.contains(entry.as_str())
                || nodes.iter().any(|n| n.name() == entry)
            {
                if entry == &group.name {
                    bail!("group \"{}\" lists itself", group.name);
                }
                push(entry.clone());
            } else if extra_set.contains(entry.as_str()) {
                if include_extra {
                    push(entry.clone());
                }
            } else {
                bail!("group \"{}\": unknown proxy or group \"{entry}\"", group.name);
            }
        }
    }

    let has_providers = group.providers.as_ref().is_some_and(|p| !p.is_empty());
    if (has_include && !expanded_all) || (group.members.is_none() && !has_providers) {
        for n in &matched_nodes {
            push(n.clone());
        }
        for ep in &matched_extra {
            push(ep.clone());
        }
    }

    if members.is_empty() && !has_providers {
        // Keep group valid even when node list is empty (e.g. preview with 0 nodes)
        members.push("DIRECT".to_string());
    }
    Ok(members)
}

/// Validate that every group `providers` reference exists in `base/mihomo.yaml`'s `proxy-providers`.
pub fn validate_group_providers(rules: &RulesFile, base_mihomo_yaml: &str) -> Result<()> {
    let any_providers = rules
        .groups
        .iter()
        .any(|g| g.providers.as_ref().is_some_and(|p| !p.is_empty()));
    if !any_providers {
        return Ok(());
    }
    let base: serde_json::Value = serde_yaml::from_str(base_mihomo_yaml)
        .map_err(|e| anyhow!("invalid base/mihomo.yaml: {e}"))?;
    let defined: HashSet<&str> = base
        .get("proxy-providers")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    for g in &rules.groups {
        if let Some(ref provs) = g.providers {
            for p in provs {
                if !defined.contains(p.as_str()) {
                    bail!(
                        "group \"{}\": unknown proxy provider \"{p}\" (not defined in base proxy-providers)",
                        g.name
                    );
                }
            }
        }
    }
    Ok(())
}

/// Validate `rules.chains` against the selected `nodes` and `rules.groups`.
pub fn validate_chains(rules: &RulesFile, nodes: &[ProxyNode]) -> Result<()> {
    if rules.chains.is_empty() {
        return Ok(());
    }
    let node_names: HashSet<&str> = nodes.iter().map(|n| n.name()).collect();
    let group_names: HashSet<&str> = rules.groups.iter().map(|g| g.name.as_str()).collect();
    let chain_names: HashSet<&str> = rules.chains.iter().map(|c| c.name.as_str()).collect();

    let mut edges: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for c in &rules.chains {
        if node_names.contains(c.name.as_str()) {
            bail!(
                "chain \"{}\": name collides with existing node \"{}\"",
                c.name,
                c.name
            );
        }
        if !node_names.contains(c.node.as_str()) {
            bail!(
                "chain \"{}\": unknown node \"{}\" (must be included in subscription nodes)",
                c.name,
                c.node
            );
        }
        if !node_names.contains(c.via.as_str())
            && !chain_names.contains(c.via.as_str())
            && !group_names.contains(c.via.as_str())
        {
            bail!(
                "chain \"{}\": unknown via \"{}\" (must be a selected node, chain, or group)",
                c.name,
                c.via
            );
        }
        edges.insert(c.name.as_str(), vec![c.via.as_str()]);
    }
    for g in &rules.groups {
        if let Some(ref members) = g.members {
            let group_edges: Vec<&str> = members
                .iter()
                .map(String::as_str)
                .filter(|m| group_names.contains(m) || chain_names.contains(m))
                .collect();
            edges.insert(g.name.as_str(), group_edges);
        }
    }

    // DFS cycle check starting from each chain (covers chain->chain and chain->group->chain cycles)
    fn has_cycle<'a>(
        node: &'a str,
        edges: &BTreeMap<&'a str, Vec<&'a str>>,
        visiting: &mut HashSet<&'a str>,
        visited: &mut HashSet<&'a str>,
    ) -> bool {
        if !visiting.insert(node) {
            return true;
        }
        if let Some(nexts) = edges.get(node) {
            for &next in nexts {
                if !visited.contains(next) && has_cycle(next, edges, visiting, visited) {
                    return true;
                }
            }
        }
        visiting.remove(node);
        visited.insert(node);
        false
    }

    for c in &rules.chains {
        let mut visiting = HashSet::new();
        let mut visited = HashSet::new();
        if has_cycle(c.name.as_str(), &edges, &mut visiting, &mut visited) {
            bail!("chain \"{}\": cycle detected through via/group references", c.name);
        }
    }
    Ok(())
}

#[cfg(test)]
pub fn validate_targets(rules: &RulesFile, nodes: &[ProxyNode]) -> Result<()> {
    validate_targets_with_extra(rules, nodes, &[])
}

/// Validate target references in `rules.rules`, `rules.chains`, and `rules.final_target`,
/// also accepting `extra_targets` (such as sing-box `endpoints[].tag`).
pub fn validate_targets_with_extra(
    rules: &RulesFile,
    nodes: &[ProxyNode],
    extra_targets: &[String],
) -> Result<()> {
    validate_chains(rules, nodes)?;
    let mut valid: HashSet<&str> = BUILTIN_TARGETS.iter().copied().collect();
    for g in &rules.groups {
        valid.insert(g.name.as_str());
    }
    for c in &rules.chains {
        valid.insert(c.name.as_str());
    }
    for n in nodes {
        valid.insert(n.name());
    }
    for ep in extra_targets {
        valid.insert(ep.as_str());
    }
    for (i, r) in rules.rules.iter().enumerate() {
        if !valid.contains(r.target.as_str()) {
            bail!("rules[{i}]: unknown target \"{}\"", r.target);
        }
    }
    if !valid.contains(rules.final_target.as_str()) {
        bail!("final: unknown target \"{}\"", rules.final_target);
    }
    if let Some(ref dp) = rules.default_proxy {
        let trimmed = dp.trim();
        if trimmed.is_empty() {
            bail!("default_proxy: must not be empty");
        }
        if !rules.groups.iter().any(|g| g.name == trimmed) {
            bail!("default_proxy: unknown group \"{trimmed}\"");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ss_node(name: &str) -> ProxyNode {
        ProxyNode::Ss {
            name: name.to_string(),
            server: "1.2.3.4".to_string(),
            port: 8388,
            udp: Some(true),
            method: "aes-256-gcm".to_string(),
            password: "secret".to_string(),
        }
    }

    #[test]
    fn default_rules_files_parse_and_expand_members_and_include() {
        let default_rf = RulesFile::parse_yaml(include_str!("../../defaults/rules/default.yaml"))
            .expect("defaults/rules/default.yaml must parse");
        let blacklist_rf = RulesFile::parse_yaml(include_str!("../../defaults/rules/blacklist.yaml"))
            .expect("defaults/rules/blacklist.yaml must parse");
        assert_eq!(blacklist_rf.final_target, "DIRECT");

        let nodes = vec![ss_node("Tokyo"), ss_node("Azure-JP")];
        let group_names: HashSet<&str> = default_rf.groups.iter().map(|g| g.name.as_str()).collect();
        let no_chains: HashSet<&str> = HashSet::new();

        let proxy_members = resolve_group_members(&default_rf.groups[0], &nodes, &group_names, &no_chains).unwrap();
        assert_eq!(proxy_members, vec!["Auto", "DIRECT", "Tokyo", "Azure-JP"]);

        let auto_members = resolve_group_members(&default_rf.groups[1], &nodes, &group_names, &no_chains).unwrap();
        assert_eq!(auto_members, vec!["Tokyo", "Azure-JP"]);

        let ai_members = resolve_group_members(&default_rf.groups[2], &nodes, &group_names, &no_chains).unwrap();
        assert_eq!(ai_members, vec!["Proxy", "Azure-JP"]);
    }

    #[test]
    fn group_aliases_exclude_and_self_reference() {
        let yaml = r#"
groups:
  - name: Proxy
    type: select
    proxies: ["$ALL", DIRECT]
    filter: ".*"
    exclude: "Test"
    providers: ["airport-a"]
rules: []
final: Proxy
"#;
        let rf = RulesFile::parse_yaml(yaml).expect("alias fields must parse");
        assert_eq!(rf.groups[0].providers.as_deref(), Some(&["airport-a".to_string()][..]));

        let nodes = vec![ss_node("HK-1"), ss_node("Test-1")];
        let group_names: HashSet<&str> = rf.groups.iter().map(|g| g.name.as_str()).collect();
        let no_chains: HashSet<&str> = HashSet::new();
        let members = resolve_group_members(&rf.groups[0], &nodes, &group_names, &no_chains).unwrap();
        assert_eq!(members, vec!["HK-1", "DIRECT"]);

        let self_ref = RulesFile::parse_yaml(
            "groups:\n  - name: Loop\n    type: select\n    members: [Loop]\nfinal: Loop\n",
        )
        .unwrap();
        let self_names: HashSet<&str> = self_ref.groups.iter().map(|g| g.name.as_str()).collect();
        let err = resolve_group_members(&self_ref.groups[0], &nodes, &self_names, &no_chains).unwrap_err();
        assert!(err.to_string().contains("lists itself"));
    }

    #[test]
    fn providers_only_group_skips_local_nodes_and_validates_against_base() {
        let yaml = r#"
groups:
  - name: Airport
    type: select
    providers: [airport-a]
rules: []
final: Airport
"#;
        let rf = RulesFile::parse_yaml(yaml).unwrap();
        let nodes = vec![ss_node("Local-1")];
        let group_names: HashSet<&str> = rf.groups.iter().map(|g| g.name.as_str()).collect();
        let no_chains: HashSet<&str> = HashSet::new();

        // Provider-only group must not implicitly pull in local nodes
        let members = resolve_group_members(&rf.groups[0], &nodes, &group_names, &no_chains).unwrap();
        assert!(members.is_empty());

        let base_with_provider = "proxy-providers:\n  airport-a:\n    type: http\n";
        let ctx_ok = RenderContext {
            nodes: &nodes,
            rules: &rf,
            base_mihomo_yaml: base_with_provider,
            base_singbox_json: "{}",
            base_dae: "",
            rule_sets: &BTreeMap::new(),
            lists: &BTreeMap::new(),
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: false,
            singbox_http_clients: false,
        };
        let rendered_mh = mihomo::render_mihomo(&ctx_ok).unwrap();
        let mh_val: serde_json::Value = serde_yaml::from_str(&rendered_mh).unwrap();
        let grp = &mh_val["proxy-groups"][0];
        assert_eq!(grp["use"], serde_json::json!(["airport-a"]));
        assert!(grp.get("proxies").is_none());

        // sing-box still gets a valid non-empty outbound list
        let rendered_sb = singbox::render_singbox(&ctx_ok).unwrap();
        let sb_val: serde_json::Value = serde_json::from_str(&rendered_sb).unwrap();
        assert_eq!(sb_val["outbounds"][0]["outbounds"], serde_json::json!(["DIRECT"]));

        // Missing provider in base/mihomo.yaml is rejected
        let ctx_missing = RenderContext {
            base_mihomo_yaml: "{}\n",
            ..ctx_ok
        };
        let err = mihomo::render_mihomo(&ctx_missing).unwrap_err();
        assert!(err.to_string().contains("unknown proxy provider \"airport-a\""));
    }

    #[test]
    fn singbox_endpoints_work_in_groups_and_rules_without_breaking_mihomo_or_dae() {
        let base_sb = r#"{
            "endpoints": [
                { "type": "tailscale", "tag": "ts-ep" },
                { "type": "wireguard", "tag": "wg-ep" },
                { "type": "tailscale", "tag": "ts-ep" },
                { "type": "tailscale", "tag": "" }
            ]
        }"#;
        assert_eq!(singbox_endpoint_tags(base_sb), vec!["ts-ep", "wg-ep"]);
        assert!(singbox_endpoint_tags("not json").is_empty());

        let yaml = r#"
groups:
  - name: Proxy
    type: select
    members: [Auto, DIRECT, "$ALL"]
    include: ".*"
  - name: Auto
    type: url-test
  - name: Relay
    type: select
    include: "Home-SS|ts-ep"
  - name: Explicit
    type: select
    members: [Home-SS, ts-ep]
  - name: EndpointOnly
    type: select
    members: [ts-ep]
rules:
  - ip_cidr: ["192.168.50.0/24"]
    target: Relay
  - ip_cidr: ["100.64.0.0/10"]
    target: ts-ep
final: Proxy
"#;
        let rf = RulesFile::parse_yaml(yaml).unwrap();
        let nodes = vec![ss_node("Home-SS"), ss_node("HK-01")];
        let empty_rs = BTreeMap::new();
        let empty_lists = BTreeMap::new();
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rf,
            base_mihomo_yaml: "{}\n",
            base_singbox_json: base_sb,
            base_dae: "",
            rule_sets: &empty_rs,
            lists: &empty_lists,
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: false,
            singbox_http_clients: false,
        };

        // sing-box: catch-all groups do NOT pull in endpoints; explicit members and specific include do.
        let sb_doc: serde_json::Value =
            serde_json::from_str(&singbox::render_singbox(&ctx).unwrap()).unwrap();
        let outbounds = sb_doc["outbounds"].as_array().unwrap();
        let members_of = |tag: &str| {
            outbounds
                .iter()
                .find(|o| o["tag"] == tag)
                .unwrap()["outbounds"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(members_of("Proxy"), vec!["Auto", "DIRECT", "Home-SS", "HK-01"]);
        assert_eq!(members_of("Auto"), vec!["Home-SS", "HK-01"]);
        assert_eq!(members_of("Relay"), vec!["Home-SS", "ts-ep"]);
        assert_eq!(members_of("Explicit"), vec!["Home-SS", "ts-ep"]);
        assert_eq!(members_of("EndpointOnly"), vec!["ts-ep"]);
        let sb_rules = sb_doc["route"]["rules"].as_array().unwrap();
        assert!(sb_rules
            .iter()
            .any(|r| r.get("ip_cidr") == Some(&serde_json::json!(["100.64.0.0/10"]))
                && r["outbound"] == "ts-ep"));

        // mihomo: silently omits sing-box-only endpoints from groups and rules.
        let mh_doc: serde_json::Value =
            serde_yaml::from_str(&mihomo::render_mihomo(&ctx).unwrap()).unwrap();
        let mh_groups = mh_doc["proxy-groups"].as_array().unwrap();
        let mh_members = |name: &str| {
            mh_groups
                .iter()
                .find(|g| g["name"] == name)
                .unwrap()["proxies"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(mh_members("Relay"), vec!["Home-SS"]);
        assert_eq!(mh_members("Explicit"), vec!["Home-SS"]);
        assert_eq!(mh_members("EndpointOnly"), vec!["DIRECT"]);
        let mh_rules = mh_doc["rules"].as_array().unwrap();
        assert!(!mh_rules.iter().any(|r| r.as_str().unwrap().contains("ts-ep")));
        assert!(mh_rules.iter().any(|r| r == "IP-CIDR,192.168.50.0/24,Relay"));

        // dae: renders cleanly without referencing sing-box-only endpoints.
        let dae_text = dae::render_dae(&ctx).unwrap();
        assert!(!dae_text.contains("ts-ep"));
        assert!(dae_text.contains("192.168.50.0/24"));
    }

    #[test]
    fn chains_render_in_mihomo_and_singbox_and_reject_in_dae() {
        let yaml = r#"
chains:
  - name: Home-via-HK
    node: home-SS
    via: hk
groups:
  - name: Proxy
    type: select
    members: [Home-via-HK]
rules:
  - domain_suffix: [lan.divcat.net]
    target: Home-via-HK
final: DIRECT
"#;
        let rf = RulesFile::parse_yaml(yaml).expect("chained rules YAML must parse");
        let nodes = vec![ss_node("hk"), ss_node("home-SS")];
        let ctx = RenderContext {
            nodes: &nodes,
            rules: &rf,
            base_mihomo_yaml: "{}\n",
            base_singbox_json: "{}",
            base_dae: "# {{NODES}}\n# {{GROUPS}}\n# {{ROUTING}}\n",
            rule_sets: &BTreeMap::new(),
            lists: &BTreeMap::new(),
            list_base_url: None,
            mirror_origin: None,
            srs_enabled: false,
            singbox_http_clients: true,
        };

        // Mihomo emits cloned proxy with dialer-proxy
        let mh = mihomo::render_mihomo(&ctx).unwrap();
        let mh_val: serde_json::Value = serde_yaml::from_str(&mh).unwrap();
        let proxies = mh_val["proxies"].as_array().unwrap();
        let chained_mh = proxies.iter().find(|p| p["name"] == "Home-via-HK").unwrap();
        assert_eq!(chained_mh["type"], "ss");
        assert_eq!(chained_mh["dialer-proxy"], "hk");
        assert_eq!(mh_val["proxy-groups"][0]["proxies"], serde_json::json!(["Home-via-HK"]));

        // sing-box emits cloned outbound with detour
        let sb = singbox::render_singbox(&ctx).unwrap();
        let sb_val: serde_json::Value = serde_json::from_str(&sb).unwrap();
        let outbounds = sb_val["outbounds"].as_array().unwrap();
        let chained_sb = outbounds.iter().find(|o| o["tag"] == "Home-via-HK").unwrap();
        assert_eq!(chained_sb["type"], "shadowsocks");
        assert_eq!(chained_sb["detour"], "hk");
        assert_eq!(outbounds[0]["outbounds"], serde_json::json!(["Home-via-HK"]));

        // dae explicitly rejects chains
        let dae_err = dae::render_dae(&ctx).unwrap_err();
        assert!(dae_err.to_string().contains("dae does not support chained proxies"));
    }

    #[test]
    fn chains_validation_rejects_missing_nodes_collisions_and_cycles() {
        let nodes = vec![ss_node("hk"), ss_node("home-SS")];

        // Static cycle in chain -> chain
        let cyclic_chains = r#"
chains:
  - name: A
    node: home-SS
    via: B
  - name: B
    node: hk
    via: A
groups:
  - name: Proxy
    type: select
    members: [hk]
final: DIRECT
"#;
        assert!(RulesFile::parse_yaml(cyclic_chains)
            .unwrap_err()
            .to_string()
            .contains("cycle"));

        // Runtime cycle in chain -> group -> chain
        let group_cycle = RulesFile::parse_yaml(
            r#"
chains:
  - name: Home-via-Proxy
    node: home-SS
    via: Proxy
groups:
  - name: Proxy
    type: select
    members: [Home-via-Proxy]
final: DIRECT
"#,
        )
        .unwrap();
        assert!(validate_targets(&group_cycle, &nodes)
            .unwrap_err()
            .to_string()
            .contains("cycle"));

        // Missing base node
        let missing_node = RulesFile::parse_yaml(
            r#"
chains:
  - name: Home-via-HK
    node: missing
    via: hk
groups:
  - name: Proxy
    type: select
    members: [hk]
final: DIRECT
"#,
        )
        .unwrap();
        assert!(validate_targets(&missing_node, &nodes)
            .unwrap_err()
            .to_string()
            .contains("unknown node \"missing\""));

        // Name collides with existing node
        let collide_node = RulesFile::parse_yaml(
            r#"
chains:
  - name: hk
    node: home-SS
    via: Proxy
groups:
  - name: Proxy
    type: select
    members: [home-SS]
final: DIRECT
"#,
        )
        .unwrap();
        assert!(validate_targets(&collide_node, &nodes)
            .unwrap_err()
            .to_string()
            .contains("collides with existing node"));

        // Built-in ai.yaml parses cleanly as a local rule set
        let ai_parsed = parse_rule_set_file(
            "ai",
            include_str!("../../defaults/rule-sets/ai.yaml"),
            "rule-sets",
            "yaml",
        )
        .expect("defaults/rule-sets/ai.yaml must parse");
        assert!(matches!(ai_parsed, StoredRuleSet::Local(_)));
    }
}


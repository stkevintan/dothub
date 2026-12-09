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

pub fn resolve_group_members(
    group: &GroupDef,
    nodes: &[ProxyNode],
    group_names: &HashSet<&str>,
) -> Result<Vec<String>> {
    let has_include = group.include.as_deref().is_some_and(|s| !s.is_empty());
    let inc = match group.include.as_deref().filter(|s| !s.is_empty()) {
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
            } else if BUILTIN_TARGETS.contains(&entry.as_str())
                || group_names.contains(entry.as_str())
                || nodes.iter().any(|n| n.name() == entry)
            {
                if entry == &group.name {
                    bail!("group \"{}\" lists itself", group.name);
                }
                push(entry.clone());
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

/// Validate target references in `rules.rules` and `rules.final_target`.
pub fn validate_targets(rules: &RulesFile, nodes: &[ProxyNode]) -> Result<()> {
    let mut valid: HashSet<&str> = BUILTIN_TARGETS.iter().copied().collect();
    for g in &rules.groups {
        valid.insert(g.name.as_str());
    }
    for n in nodes {
        valid.insert(n.name());
    }
    for (i, r) in rules.rules.iter().enumerate() {
        if !valid.contains(r.target.as_str()) {
            bail!("rules[{i}]: unknown target \"{}\"", r.target);
        }
    }
    if !valid.contains(rules.final_target.as_str()) {
        bail!("final: unknown target \"{}\"", rules.final_target);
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

        let proxy_members = resolve_group_members(&default_rf.groups[0], &nodes, &group_names).unwrap();
        assert_eq!(proxy_members, vec!["Auto", "DIRECT", "Tokyo", "Azure-JP"]);

        let auto_members = resolve_group_members(&default_rf.groups[1], &nodes, &group_names).unwrap();
        assert_eq!(auto_members, vec!["Tokyo", "Azure-JP"]);

        let ai_members = resolve_group_members(&default_rf.groups[2], &nodes, &group_names).unwrap();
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
        let members = resolve_group_members(&rf.groups[0], &nodes, &group_names).unwrap();
        assert_eq!(members, vec!["HK-1", "DIRECT"]);

        let self_ref = RulesFile::parse_yaml(
            "groups:\n  - name: Loop\n    type: select\n    members: [Loop]\nfinal: Loop\n",
        )
        .unwrap();
        let self_names: HashSet<&str> = self_ref.groups.iter().map(|g| g.name.as_str()).collect();
        let err = resolve_group_members(&self_ref.groups[0], &nodes, &self_names).unwrap_err();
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

        // Provider-only group must not implicitly pull in local nodes
        let members = resolve_group_members(&rf.groups[0], &nodes, &group_names).unwrap();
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
}


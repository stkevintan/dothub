//! Rendering engine for mihomo (YAML) and sing-box (JSON).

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
    pub rule_sets: &'a BTreeMap<String, RuleSetEntry>,
    pub lists: &'a BTreeMap<String, String>,
    pub list_base_url: Option<&'a str>,
    pub mirror_origin: Option<&'a str>,
    /// When true, sing-box renderer emits `format: "binary"` pointing to `*.srs` for compiled rule sets.
    pub srs_enabled: bool,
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
    let inc = match group.filter.as_deref().filter(|s| !s.is_empty()) {
        Some(pat) => Some(Regex::new(pat).map_err(|e| anyhow!("group \"{}\": invalid filter regex: {e}", group.name))?),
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

    if let Some(ref explicit) = group.proxies {
        for entry in explicit {
            if entry == "$ALL" {
                for n in &matched_nodes {
                    push(n.clone());
                }
            } else if BUILTIN_TARGETS.contains(&entry.as_str())
                || group_names.contains(entry.as_str())
                || nodes.iter().any(|n| n.name() == entry)
            {
                push(entry.clone());
            } else {
                bail!("group \"{}\": unknown proxy or group \"{entry}\"", group.name);
            }
        }
    } else {
        for n in &matched_nodes {
            push(n.clone());
        }
    }

    if members.is_empty() {
        // Keep group valid even when node list is empty (e.g. preview with 0 nodes)
        members.push("DIRECT".to_string());
    }
    Ok(members)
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

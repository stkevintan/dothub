//! Portal file/folder validation: ensures edits, renames, and deletes never break active subscriptions.

use crate::db::{Db, StoredSubscription};
use crate::default_bases::DEFAULT_MIHOMO_BASE_YAML;
use crate::lists::{collect_rule_sets, parse_rule_set_file, parse_rule_set_path};
use crate::render::{resolve_all_rule_sets, validate_group_providers};
use crate::schema::RulesFile;
use anyhow::{anyhow, bail, Result};
use std::collections::BTreeMap;

pub fn validate_sub_file(
    db: &Db,
    space: &str,
    path: &str,
    content: &str,
    sub_space: &str,
) -> Result<()> {
    if space != sub_space {
        return Ok(());
    }
    if path.starts_with("rules/") && path.ends_with(".yaml") {
        let rf = RulesFile::parse_yaml(content)?;
        let mut files = db.get_all_files(space)?;
        files.insert(path.to_string(), content.to_string());
        validate_rules_against_files(&rf, &files)?;
        return Ok(());
    }
    if let Some((name, ext)) = parse_rule_set_path(path) {
        let _ = parse_rule_set_file(&name, content, "rule-sets", ext)?;
        let mut files = db.get_all_files(space)?;
        files.insert(path.to_string(), content.to_string());
        let _ = collect_rule_sets(files.iter().map(|(k, v)| (k.as_str(), v.as_str())))?;
        return Ok(());
    }
    if let Some(name) = path.strip_prefix("lists/").and_then(|s| s.strip_suffix(".yaml")) {
        let _ = parse_rule_set_file(name, content, "lists", "yaml")?;
        return Ok(());
    }
    if path == "base/mihomo.yaml" {
        let v: serde_json::Value =
            serde_yaml::from_str(content).map_err(|e| anyhow!("invalid base/mihomo.yaml: {e}"))?;
        if !v.is_object() {
            bail!("base/mihomo.yaml must be a YAML mapping");
        }
        let mut added = BTreeMap::new();
        added.insert(path.to_string(), content.to_string());
        validate_sub_mutations(db, space, sub_space, &[], &added)?;
        return Ok(());
    }
    if path == "base/singbox.json" {
        let v: serde_json::Value =
            serde_json::from_str(content).map_err(|e| anyhow!("invalid base/singbox.json: {e}"))?;
        if !v.is_object() {
            bail!("base/singbox.json must be a JSON object");
        }
        return Ok(());
    }
    Ok(())
}

pub fn validate_rules_against_files(rf: &RulesFile, files: &BTreeMap<String, String>) -> Result<()> {
    let rule_sets = collect_rule_sets(files.iter().map(|(k, v)| (k.as_str(), v.as_str())))?;
    let mut lists = BTreeMap::new();
    for (p, c) in files {
        if let Some(name) = p.strip_prefix("lists/").and_then(|s| s.strip_suffix(".yaml")) {
            lists.insert(name.to_string(), c.clone());
        }
    }
    let ctx = crate::render::RenderContext {
        nodes: &[],
        rules: rf,
        base_mihomo_yaml: "{}",
        base_singbox_json: "{}",
        rule_sets: &rule_sets,
        lists: &lists,
        list_base_url: None,
        mirror_origin: None,
        srs_enabled: false,
    };
    let _ = resolve_all_rule_sets(&ctx)?;
    let base_mihomo = files
        .get("base/mihomo.yaml")
        .map(String::as_str)
        .unwrap_or(DEFAULT_MIHOMO_BASE_YAML);
    validate_group_providers(rf, base_mihomo)?;
    Ok(())
}

/// Check that deleting or renaming away `removed_paths` (with optional `added_files`)
/// does not leave any routing file or subscription referencing a missing rule set or rules file.
pub fn validate_sub_mutations(
    db: &Db,
    space: &str,
    sub_space: &str,
    removed_paths: &[String],
    added_files: &BTreeMap<String, String>,
) -> Result<()> {
    if space != sub_space {
        return Ok(());
    }
    let mut files = db.get_all_files(space)?;
    for p in removed_paths {
        files.remove(p);
    }
    for (p, c) in added_files {
        files.insert(p.clone(), c.clone());
    }

    // Check subscriptions' referenced rules files & inline routing_yaml
    let subs: Vec<StoredSubscription> = db.list_subscriptions()?;
    for s in &subs {
        if let Some(ref ry) = s.routing_yaml {
            let rf = RulesFile::parse_yaml(ry)
                .map_err(|e| anyhow!("subscription \"{}\": {e}", s.name))?;
            validate_rules_against_files(&rf, &files)
                .map_err(|e| anyhow!("subscription \"{}\" would break: {e}", s.name))?;
        } else {
            let rpath = format!("rules/{}.yaml", s.rules);
            if !files.contains_key(&rpath) {
                bail!("cannot remove \"{rpath}\": referenced by subscription \"{}\"", s.name);
            }
        }
    }

    // Check all remaining rules/*.yaml files
    for (p, c) in &files {
        if p.starts_with("rules/") && p.ends_with(".yaml") {
            if let Ok(rf) = RulesFile::parse_yaml(c) {
                validate_rules_against_files(&rf, &files)
                    .map_err(|e| anyhow!("routing file \"{p}\" would break: {e}"))?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saving_base_mihomo_rejects_dropping_used_provider() {
        let db = Db::open(std::path::Path::new(":memory:"), "test-key".to_string()).unwrap();
        db.put_file(
            "proxy",
            "base/mihomo.yaml",
            "proxy-providers:\n  airport-a:\n    type: http\n",
            "test@example.com",
            None,
        )
        .unwrap();
        db.put_file(
            "proxy",
            "rules/default.yaml",
            "groups:\n  - name: Airport\n    type: select\n    providers: [airport-a]\nrules: []\nfinal: Airport\n",
            "test@example.com",
            None,
        )
        .unwrap();

        // Keeping airport-a succeeds
        validate_sub_file(
            &db,
            "proxy",
            "base/mihomo.yaml",
            "proxy-providers:\n  airport-a:\n    type: http\n    interval: 3600\n",
            "proxy",
        )
        .unwrap();

        // Dropping airport-a is rejected
        let err = validate_sub_file(&db, "proxy", "base/mihomo.yaml", "mixed-port: 7890\n", "proxy")
            .unwrap_err();
        assert!(err.to_string().contains("unknown proxy provider \"airport-a\""));

        // Deleting/resetting base/mihomo.yaml falls back to DEFAULT_MIHOMO_BASE_YAML and is also rejected
        let err = validate_sub_mutations(
            &db,
            "proxy",
            "proxy",
            &["base/mihomo.yaml".to_string()],
            &BTreeMap::new(),
        )
        .unwrap_err();
        assert!(err.to_string().contains("unknown proxy provider \"airport-a\""));
    }
}


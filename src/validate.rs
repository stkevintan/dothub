//! Portal file/folder validation: ensures edits, renames, and deletes never break active subscriptions.

use crate::db::{Db, DefaultTemplates, StoredSubscription};
use crate::lists::{collect_rule_sets, parse_rule_set_file, parse_rule_set_path};
use crate::render::{resolve_all_rule_sets, validate_group_providers};
use crate::schema::RulesFile;
use crate::templates::{
    is_readonly_template_path, is_template_path, normalize_default_template,
    normalize_sub_template_override, resolve_template_content, template_client_for_path,
    validate_template_ref, TemplateClient,
};
use anyhow::{anyhow, bail, Result};
use std::collections::{BTreeMap, HashMap};

pub fn validate_template_content(path: &str, client: TemplateClient, content: &str) -> Result<()> {
    match client {
        TemplateClient::Mihomo => {
            let v: serde_json::Value =
                serde_yaml::from_str(content).map_err(|e| anyhow!("invalid {path}: {e}"))?;
            if !v.is_object() {
                bail!("{path} must be a YAML mapping");
            }
        }
        TemplateClient::Singbox => {
            let v: serde_json::Value =
                serde_json::from_str(content).map_err(|e| anyhow!("invalid {path}: {e}"))?;
            if !v.is_object() {
                bail!("{path} must be a JSON object");
            }
        }
        TemplateClient::Dae => {
            crate::render::dae::validate_dae_template(path, content)?;
        }
    }
    Ok(())
}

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
    if is_readonly_template_path(path) {
        bail!("built-in base templates under templates/base/ are read-only");
    }
    if is_template_path(path) {
        let Some(client) = template_client_for_path(path) else {
            bail!("templates/ files must end with .yaml, .yml (Mihomo), .json (sing-box), or .dae (dae)");
        };
        validate_template_content(path, client, content)?;
        if client == TemplateClient::Mihomo {
            let mut added = BTreeMap::new();
            added.insert(path.to_string(), content.to_string());
            validate_sub_mutations(db, space, sub_space, &[], &added)?;
        }
        return Ok(());
    }
    if path.starts_with("rules/") && path.ends_with(".yaml") {
        let rf = RulesFile::parse_yaml(content)?;
        let mut files = db.get_all_files(space)?;
        files.insert(path.to_string(), content.to_string());
        let defaults = db.get_default_templates()?;
        let subs = db.list_subscriptions()?;
        let rules_name = path
            .strip_prefix("rules/")
            .and_then(|s| s.strip_suffix(".yaml"))
            .unwrap_or("");

        // Validate against each subscription referencing this rules file using its effective Mihomo template.
        let mut referenced = false;
        for sub in &subs {
            if sub.routing_yaml.is_none() && sub.rules == rules_name {
                referenced = true;
                let (_, sub_mihomo) = resolve_template_content(
                    TemplateClient::Mihomo,
                    sub.mihomo_template.as_deref(),
                    defaults.mihomo.as_deref(),
                    &files,
                )?;
                validate_rules_against_files_with_base(&rf, &files, &sub_mihomo)
                    .map_err(|e| anyhow!("subscription \"{}\" would break: {e}", sub.name))?;
            }
        }
        // Only fall back to validating against the global default when no subscription references this file.
        if !referenced {
            let (_, base_mihomo) = resolve_template_content(
                TemplateClient::Mihomo,
                None,
                defaults.mihomo.as_deref(),
                &files,
            )?;
            validate_rules_against_files_with_base(&rf, &files, &base_mihomo)?;
        }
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
        validate_template_content(path, TemplateClient::Mihomo, content)?;
        let mut added = BTreeMap::new();
        added.insert(path.to_string(), content.to_string());
        validate_sub_mutations(db, space, sub_space, &[], &added)?;
        return Ok(());
    }
    if path == "base/singbox.json" {
        validate_template_content(path, TemplateClient::Singbox, content)?;
        return Ok(());
    }
    if path == "base/dae.dae" {
        validate_template_content(path, TemplateClient::Dae, content)?;
        return Ok(());
    }
    Ok(())
}

pub fn validate_rules_against_files_with_base(
    rf: &RulesFile,
    files: &BTreeMap<String, String>,
    base_mihomo_yaml: &str,
) -> Result<()> {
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
        base_dae: "",
        rule_sets: &rule_sets,
        lists: &lists,
        list_base_url: None,
        mirror_origin: None,
        srs_enabled: false,
        singbox_http_clients: true,
    };
    let _ = resolve_all_rule_sets(&ctx)?;
    validate_group_providers(rf, base_mihomo_yaml)?;
    Ok(())
}

/// Check that deleting or editing `removed_paths` / `added_files` does not break active
/// subscriptions, global defaults, or routing files.
pub fn validate_sub_mutations(
    db: &Db,
    space: &str,
    sub_space: &str,
    removed_paths: &[String],
    added_files: &BTreeMap<String, String>,
) -> Result<()> {
    validate_sub_mutations_with_renames(db, space, sub_space, removed_paths, added_files, &[])
}

/// Like [`validate_sub_mutations`], but also accounts for template file/folder renames whose
/// references in `proxy_settings` and `proxy_subscriptions` will be updated atomically.
pub fn validate_sub_mutations_with_renames(
    db: &Db,
    space: &str,
    sub_space: &str,
    removed_paths: &[String],
    added_files: &BTreeMap<String, String>,
    renames: &[(String, String)],
) -> Result<()> {
    if space != sub_space {
        return Ok(());
    }
    for p in removed_paths {
        if is_readonly_template_path(p) {
            bail!("built-in base templates under templates/base/ are read-only");
        }
    }
    for p in added_files.keys() {
        if is_readonly_template_path(p) {
            bail!("built-in base templates under templates/base/ are read-only");
        }
    }

    let rename_map: HashMap<&str, &str> = renames
        .iter()
        .map(|(from, to)| (from.as_str(), to.as_str()))
        .collect();

    let before_defaults = db.get_default_templates()?;
    let mut defaults = before_defaults.clone();
    let mut subs: Vec<StoredSubscription> = db.list_subscriptions()?;

    // Validate rename compatibility for template files and simulate reference rewrites.
    for (from, to) in renames {
        if is_readonly_template_path(from) || is_readonly_template_path(to) {
            bail!("built-in base templates under templates/base/ are read-only");
        }
        if is_template_path(from) || is_template_path(to) {
            let from_client = template_client_for_path(from);
            let to_client = template_client_for_path(to);
            if is_template_path(to) && to_client.is_none() {
                bail!("templates/ files must end with .yaml, .yml (Mihomo), .json (sing-box), or .dae (dae)");
            }
            let referenced = defaults.mihomo.as_deref() == Some(from.as_str())
                || defaults.singbox.as_deref() == Some(from.as_str())
                || defaults.dae.as_deref() == Some(from.as_str())
                || subs.iter().any(|s| {
                    s.mihomo_template.as_deref() == Some(from.as_str())
                        || s.singbox_template.as_deref() == Some(from.as_str())
                        || s.dae_template.as_deref() == Some(from.as_str())
                });
            if referenced && (!is_template_path(to) || from_client != to_client) {
                bail!(
                    "cannot move/rename \"{from}\" to \"{to}\": referenced template must remain a compatible {} template under templates/",
                    from_client.map(|c| c.as_str()).unwrap_or("client")
                );
            }
        }
    }

    // Check pure deletions (not part of a rename) against template references.
    for p in removed_paths {
        if rename_map.contains_key(p.as_str()) || !is_template_path(p) {
            continue;
        }
        let mut refs = Vec::new();
        if defaults.mihomo.as_deref() == Some(p.as_str()) {
            refs.push("global default Mihomo template".to_string());
        }
        if defaults.singbox.as_deref() == Some(p.as_str()) {
            refs.push("global default sing-box template".to_string());
        }
        if defaults.dae.as_deref() == Some(p.as_str()) {
            refs.push("global default dae template".to_string());
        }
        for s in &subs {
            if s.mihomo_template.as_deref() == Some(p.as_str())
                || s.singbox_template.as_deref() == Some(p.as_str())
                || s.dae_template.as_deref() == Some(p.as_str())
            {
                refs.push(format!("subscription \"{}\"", s.name));
            }
        }
        if !refs.is_empty() {
            bail!("cannot delete \"{p}\": in use by {}", refs.join(", "));
        }
    }

    // Apply simulated reference updates for renamed templates.
    if !rename_map.is_empty() {
        if let Some(ref mut m) = defaults.mihomo {
            if let Some(next) = rename_map.get(m.as_str()) {
                *m = (*next).to_string();
            }
        }
        if let Some(ref mut s) = defaults.singbox {
            if let Some(next) = rename_map.get(s.as_str()) {
                *s = (*next).to_string();
            }
        }
        if let Some(ref mut d) = defaults.dae {
            if let Some(next) = rename_map.get(d.as_str()) {
                *d = (*next).to_string();
            }
        }
        for sub in &mut subs {
            if let Some(ref mut m) = sub.mihomo_template {
                if let Some(next) = rename_map.get(m.as_str()) {
                    *m = (*next).to_string();
                }
            }
            if let Some(ref mut s) = sub.singbox_template {
                if let Some(next) = rename_map.get(s.as_str()) {
                    *s = (*next).to_string();
                }
            }
            if let Some(ref mut d) = sub.dae_template {
                if let Some(next) = rename_map.get(d.as_str()) {
                    *d = (*next).to_string();
                }
            }
        }
    }

    let before_files = db.get_all_files(space)?;
    let mut files = before_files.clone();
    for p in removed_paths {
        files.remove(p);
    }
    for (p, c) in added_files {
        files.insert(p.clone(), c.clone());
    }

    validate_all_subscriptions_and_rules(
        &before_files,
        &before_defaults,
        &files,
        &defaults,
        &subs,
        added_files,
    )
}

fn validate_all_subscriptions_and_rules(
    before_files: &BTreeMap<String, String>,
    before_defaults: &DefaultTemplates,
    files: &BTreeMap<String, String>,
    defaults: &DefaultTemplates,
    subs: &[StoredSubscription],
    added_files: &BTreeMap<String, String>,
) -> Result<()> {
    // Validate every subscription's templates and routing rules.
    for s in subs {
        let (_, sub_mihomo) = resolve_template_content(
            TemplateClient::Mihomo,
            s.mihomo_template.as_deref(),
            defaults.mihomo.as_deref(),
            files,
        )
        .map_err(|e| anyhow!("subscription \"{}\" would break: {e}", s.name))?;
        let _ = resolve_template_content(
            TemplateClient::Singbox,
            s.singbox_template.as_deref(),
            defaults.singbox.as_deref(),
            files,
        )
        .map_err(|e| anyhow!("subscription \"{}\" would break: {e}", s.name))?;
        let _ = resolve_template_content(
            TemplateClient::Dae,
            s.dae_template.as_deref(),
            defaults.dae.as_deref(),
            files,
        )
        .map_err(|e| anyhow!("subscription \"{}\" would break: {e}", s.name))?;

        if let Some(ref ry) = s.routing_yaml {
            let rf = RulesFile::parse_yaml(ry)
                .map_err(|e| anyhow!("subscription \"{}\": {e}", s.name))?;
            validate_rules_against_files_with_base(&rf, files, &sub_mihomo)
                .map_err(|e| anyhow!("subscription \"{}\" would break: {e}", s.name))?;
        } else {
            let rpath = format!("rules/{}.yaml", s.rules);
            let Some(raw) = files.get(&rpath) else {
                bail!("cannot remove \"{rpath}\": referenced by subscription \"{}\"", s.name);
            };
            if let Ok(rf) = RulesFile::parse_yaml(raw) {
                validate_rules_against_files_with_base(&rf, files, &sub_mihomo)
                    .map_err(|e| anyhow!("subscription \"{}\" would break: {e}", s.name))?;
            }
        }
    }

    // Validate unreferenced rules/*.yaml files against the global default when they are part
    // of this mutation or were already valid against the pre-mutation global default (so
    // mutations cannot break valid standalone rules files, while an orphaned rules file left
    // behind after deleting an override subscription does not block unrelated edits).
    // Referenced rules files were already validated above against each referencing subscription's
    // effective Mihomo template.
    let (_, default_mihomo) =
        resolve_template_content(TemplateClient::Mihomo, None, defaults.mihomo.as_deref(), files)?;
    let before_default_mihomo = resolve_template_content(
        TemplateClient::Mihomo,
        None,
        before_defaults.mihomo.as_deref(),
        before_files,
    )
    .ok()
    .map(|(_, content)| content);
    for (p, c) in files {
        let Some(rules_name) = p.strip_prefix("rules/").and_then(|s| s.strip_suffix(".yaml")) else {
            continue;
        };
        if is_rules_file_referenced(rules_name, subs) {
            continue;
        }
        let was_valid_before = before_default_mihomo
            .as_deref()
            .and_then(|before_base| {
                before_files
                    .get(p)
                    .and_then(|raw| RulesFile::parse_yaml(raw).ok())
                    .map(|rf| validate_rules_against_files_with_base(&rf, before_files, before_base).is_ok())
            })
            .unwrap_or(false);
        if !added_files.contains_key(p) && !was_valid_before {
            continue;
        }
        if let Ok(rf) = RulesFile::parse_yaml(c) {
            validate_rules_against_files_with_base(&rf, files, &default_mihomo)
                .map_err(|e| anyhow!("routing file \"{p}\" would break: {e}"))?;
        }
    }
    Ok(())
}

fn is_rules_file_referenced(rules_name: &str, subs: &[StoredSubscription]) -> bool {
    subs.iter()
        .any(|sub| sub.routing_yaml.is_none() && sub.rules == rules_name)
}

/// Validate changing the global default Mihomo/sing-box/dae templates before saving.
pub fn validate_default_templates_update(
    db: &Db,
    sub_space: &str,
    next_mihomo: Option<Option<&str>>,
    next_singbox: Option<Option<&str>>,
    next_dae: Option<Option<&str>>,
) -> Result<()> {
    let files = db.get_all_files(sub_space)?;
    let before_defaults = db.get_default_templates()?;
    let mut defaults = before_defaults.clone();
    if let Some(opt) = next_mihomo {
        let norm = normalize_default_template(TemplateClient::Mihomo, opt);
        if let Some(ref p) = norm {
            validate_template_ref(TemplateClient::Mihomo, p, &files)?;
        }
        defaults.mihomo = norm;
    }
    if let Some(opt) = next_singbox {
        let norm = normalize_default_template(TemplateClient::Singbox, opt);
        if let Some(ref p) = norm {
            validate_template_ref(TemplateClient::Singbox, p, &files)?;
        }
        defaults.singbox = norm;
    }
    if let Some(opt) = next_dae {
        let norm = normalize_default_template(TemplateClient::Dae, opt);
        if let Some(ref p) = norm {
            validate_template_ref(TemplateClient::Dae, p, &files)?;
        }
        defaults.dae = norm;
    }
    let subs = db.list_subscriptions()?;
    let empty = BTreeMap::new();
    validate_all_subscriptions_and_rules(
        &files,
        &before_defaults,
        &files,
        &defaults,
        &subs,
        &empty,
    )
}

/// Validate per-subscription template overrides and routing compatibility.
#[allow(clippy::too_many_arguments)]
pub fn validate_subscription_templates_and_routing(
    db: &Db,
    sub_space: &str,
    rules_name: &str,
    routing_yaml: Option<&str>,
    clients: &[String],
    mihomo_template: Option<&str>,
    singbox_template: Option<&str>,
    dae_template: Option<&str>,
) -> Result<()> {
    let files = db.get_all_files(sub_space)?;
    let defaults = db.get_default_templates()?;

    let has_mihomo = clients.iter().any(|c| c == "mihomo");
    let has_singbox = clients.iter().any(|c| c == "singbox");
    let has_dae = clients.iter().any(|c| c == "dae");

    let m_override = normalize_sub_template_override(mihomo_template);
    let s_override = normalize_sub_template_override(singbox_template);
    let d_override = normalize_sub_template_override(dae_template);

    if let Some(ref p) = m_override {
        if !has_mihomo {
            bail!("mihomoTemplate cannot be set when \"mihomo\" client is disabled");
        }
        validate_template_ref(TemplateClient::Mihomo, p, &files)?;
    }
    if let Some(ref p) = s_override {
        if !has_singbox {
            bail!("singboxTemplate cannot be set when \"singbox\" client is disabled");
        }
        validate_template_ref(TemplateClient::Singbox, p, &files)?;
    }
    if let Some(ref p) = d_override {
        if !has_dae {
            bail!("daeTemplate cannot be set when \"dae\" client is disabled");
        }
        validate_template_ref(TemplateClient::Dae, p, &files)?;
    }

    let (_, eff_mihomo) = resolve_template_content(
        TemplateClient::Mihomo,
        if has_mihomo { m_override.as_deref() } else { None },
        defaults.mihomo.as_deref(),
        &files,
    )?;

    if let Some(ry) = routing_yaml.filter(|s| !s.trim().is_empty()) {
        let rf = RulesFile::parse_yaml(ry)?;
        validate_rules_against_files_with_base(&rf, &files, &eff_mihomo)?;
    } else if let Some(raw) = files.get(&format!("rules/{rules_name}.yaml")) {
        let rf = RulesFile::parse_yaml(raw)?;
        validate_rules_against_files_with_base(&rf, &files, &eff_mihomo)?;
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

    #[test]
    fn template_validation_readonly_delete_and_rename_guards() {
        let db = Db::open(
            std::path::Path::new(":memory:"),
            "test-key-0123456789".to_string(),
        )
        .unwrap();

        // Reject writing under templates/base/
        let err = validate_sub_file(
            &db,
            "proxy",
            "templates/base/mihomo.yaml",
            "mixed-port: 7890\n",
            "proxy",
        )
        .unwrap_err();
        assert!(err.to_string().contains("read-only"));

        // Reject unsupported extension under templates/
        let err = validate_sub_file(&db, "proxy", "templates/notes.txt", "hi", "proxy").unwrap_err();
        assert!(err.to_string().contains(".yaml"));

        // Valid custom templates
        db.put_file(
            "proxy",
            "templates/work/mihomo.yaml",
            "mixed-port: 7891\nproxy-providers:\n  corp:\n    type: http\n",
            "admin",
            None,
        )
        .unwrap();
        db.put_file(
            "proxy",
            "rules/default.yaml",
            "groups:\n  - name: Corp\n    type: select\n    providers: [corp]\nrules: []\nfinal: Corp\n",
            "admin",
            None,
        )
        .unwrap();
        db.set_default_templates(Some(Some("templates/work/mihomo.yaml")), None, None, "admin")
            .unwrap();
        db.create_subscription(
            "office",
            "default",
            None,
            None,
            None,
            Some("templates/work/mihomo.yaml"),
            None,
            None,
            "admin",
        )
        .unwrap();

        // Editing referenced custom Mihomo template to drop used provider fails
        let err = validate_sub_file(
            &db,
            "proxy",
            "templates/work/mihomo.yaml",
            "mixed-port: 7891\n",
            "proxy",
        )
        .unwrap_err();
        assert!(err.to_string().contains("unknown proxy provider \"corp\""));

        // Deleting referenced template fails with clear message naming global default & subscription
        let err = validate_sub_mutations(
            &db,
            "proxy",
            "proxy",
            &["templates/work/mihomo.yaml".to_string()],
            &BTreeMap::new(),
        )
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("global default") && msg.contains("office"), "unexpected err: {msg}");

        // Renaming referenced Mihomo template to incompatible .json fails
        let mut added = BTreeMap::new();
        added.insert("templates/work/mihomo.json".to_string(), "{}".to_string());
        let err = validate_sub_mutations_with_renames(
            &db,
            "proxy",
            "proxy",
            &["templates/work/mihomo.yaml".to_string()],
            &added,
            &[(
                "templates/work/mihomo.yaml".to_string(),
                "templates/work/mihomo.json".to_string(),
            )],
        )
        .unwrap_err();
        assert!(err.to_string().contains("compatible"));

        // Renaming to another valid Mihomo path under templates/ succeeds
        let mut added_ok = BTreeMap::new();
        added_ok.insert(
            "templates/archive/mihomo.yaml".to_string(),
            "mixed-port: 7891\nproxy-providers:\n  corp:\n    type: http\n".to_string(),
        );
        validate_sub_mutations_with_renames(
            &db,
            "proxy",
            "proxy",
            &["templates/work/mihomo.yaml".to_string()],
            &added_ok,
            &[(
                "templates/work/mihomo.yaml".to_string(),
                "templates/archive/mihomo.yaml".to_string(),
            )],
        )
        .unwrap();
    }

    #[test]
    fn override_subscription_supplies_providers_for_file_based_rules() {
        let db = Db::open(
            std::path::Path::new(":memory:"),
            "test-key-0123456789".to_string(),
        )
        .unwrap();

        // Global default remains the built-in base (no `corp` provider).
        db.put_file(
            "proxy",
            "templates/work.yaml",
            "mixed-port: 7892\nproxy-providers:\n  corp:\n    type: http\n",
            "admin",
            None,
        )
        .unwrap();
        db.put_file(
            "proxy",
            "rules/corp.yaml",
            "groups:\n  - name: Proxy\n    type: select\nrules: []\nfinal: Proxy\n",
            "admin",
            None,
        )
        .unwrap();
        db.create_subscription(
            "office",
            "corp",
            None,
            None,
            None,
            Some("templates/work.yaml"),
            None,
            None,
            "admin",
        )
        .unwrap();

        let corp_rules = "groups:\n  - name: Corp\n    type: select\n    providers: [corp]\nrules: []\nfinal: Corp\n";

        // Saving rules/corp.yaml with `providers: [corp]` succeeds because the only referencing
        // subscription (`office`) overrides mihomo_template with templates/work.yaml.
        validate_sub_file(&db, "proxy", "rules/corp.yaml", corp_rules, "proxy").unwrap();
        db.put_file("proxy", "rules/corp.yaml", corp_rules, "admin", None)
            .unwrap();

        // Updating global default (staying on built-in base) also succeeds while all referencing
        // subscriptions override their Mihomo template.
        validate_default_templates_update(&db, "proxy", Some(None), None, None).unwrap();

        // Dropping `corp` from templates/work.yaml still fails because `office` depends on it.
        let err = validate_sub_file(
            &db,
            "proxy",
            "templates/work.yaml",
            "mixed-port: 7892\n",
            "proxy",
        )
        .unwrap_err();
        assert!(err.to_string().contains("unknown proxy provider \"corp\""));

        // An unreferenced rules file using an unknown provider is still rejected against global default.
        let err = validate_sub_file(&db, "proxy", "rules/orphan.yaml", corp_rules, "proxy")
            .unwrap_err();
        assert!(err.to_string().contains("unknown proxy provider \"corp\""));

        // Deleting the override subscription leaves rules/corp.yaml unreferenced,
        // but must not block unrelated file deletions, template saves, or default updates.
        db.put_file("proxy", "lists/x.yaml", "payload:\n  - DOMAIN,example.com\n", "admin", None)
            .unwrap();
        db.delete_subscription("office").unwrap();

        validate_sub_mutations(
            &db,
            "proxy",
            "proxy",
            &["lists/x.yaml".to_string()],
            &BTreeMap::new(),
        )
        .unwrap();
        validate_sub_file(
            &db,
            "proxy",
            "templates/other.yaml",
            "mixed-port: 7893\n",
            "proxy",
        )
        .unwrap();
        validate_default_templates_update(&db, "proxy", Some(None), None, None).unwrap();
    }
}


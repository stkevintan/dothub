//! Client template paths, built-in read-only base templates, and resolution helpers.

use crate::default_bases::{
    DEFAULT_DAE_BASE, DEFAULT_MIHOMO_BASE_YAML, DEFAULT_SINGBOX_BASE_JSON,
};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const TEMPLATES_PREFIX: &str = "templates/";
pub const BUILTIN_BASE_DIR: &str = "templates/base";
pub const BUILTIN_BASE_PREFIX: &str = "templates/base/";
pub const BUILTIN_MIHOMO_TEMPLATE: &str = "templates/base/mihomo.yaml";
pub const BUILTIN_SINGBOX_TEMPLATE: &str = "templates/base/singbox.json";
pub const BUILTIN_DAE_TEMPLATE: &str = "templates/base/dae.dae";

pub const LEGACY_MIHOMO_BASE_PATH: &str = "base/mihomo.yaml";
pub const LEGACY_SINGBOX_BASE_PATH: &str = "base/singbox.json";
pub const LEGACY_DAE_BASE_PATH: &str = "base/dae.dae";

pub const SETTING_DEFAULT_MIHOMO_TEMPLATE: &str = "default_mihomo_template";
pub const SETTING_DEFAULT_SINGBOX_TEMPLATE: &str = "default_singbox_template";
pub const SETTING_DEFAULT_DAE_TEMPLATE: &str = "default_dae_template";
pub const SETTING_LEGACY_BASE_MIGRATED: &str = "legacy_base_migrated";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TemplateClient {
    Mihomo,
    Singbox,
    Dae,
}

impl TemplateClient {
    pub fn as_str(self) -> &'static str {
        match self {
            TemplateClient::Mihomo => "mihomo",
            TemplateClient::Singbox => "singbox",
            TemplateClient::Dae => "dae",
        }
    }

    pub fn builtin_path(self) -> &'static str {
        match self {
            TemplateClient::Mihomo => BUILTIN_MIHOMO_TEMPLATE,
            TemplateClient::Singbox => BUILTIN_SINGBOX_TEMPLATE,
            TemplateClient::Dae => BUILTIN_DAE_TEMPLATE,
        }
    }

    pub fn builtin_content(self) -> &'static str {
        match self {
            TemplateClient::Mihomo => DEFAULT_MIHOMO_BASE_YAML,
            TemplateClient::Singbox => DEFAULT_SINGBOX_BASE_JSON,
            TemplateClient::Dae => DEFAULT_DAE_BASE,
        }
    }

    pub fn legacy_base_path(self) -> &'static str {
        match self {
            TemplateClient::Mihomo => LEGACY_MIHOMO_BASE_PATH,
            TemplateClient::Singbox => LEGACY_SINGBOX_BASE_PATH,
            TemplateClient::Dae => LEGACY_DAE_BASE_PATH,
        }
    }

    pub fn expected_extensions(self) -> &'static str {
        match self {
            TemplateClient::Mihomo => ".yaml or .yml",
            TemplateClient::Singbox => ".json",
            TemplateClient::Dae => ".dae",
        }
    }
}

/// True for any file under `templates/`.
pub fn is_template_path(path: &str) -> bool {
    path.starts_with(TEMPLATES_PREFIX)
}

/// True for the reserved `templates/base` directory or any path inside it.
pub fn is_readonly_template_path(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    trimmed == BUILTIN_BASE_DIR || path.starts_with(BUILTIN_BASE_PREFIX)
}

/// Infer which client a file under `templates/` targets based on its extension.
pub fn template_client_for_path(path: &str) -> Option<TemplateClient> {
    if !is_template_path(path) {
        return None;
    }
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        Some(TemplateClient::Mihomo)
    } else if lower.ends_with(".json") {
        Some(TemplateClient::Singbox)
    } else if lower.ends_with(".dae") {
        Some(TemplateClient::Dae)
    } else {
        None
    }
}

/// Return built-in content if `path` is one of the read-only base templates.
pub fn builtin_template_content(path: &str) -> Option<&'static str> {
    if path == BUILTIN_MIHOMO_TEMPLATE {
        Some(DEFAULT_MIHOMO_BASE_YAML)
    } else if path == BUILTIN_SINGBOX_TEMPLATE {
        Some(DEFAULT_SINGBOX_BASE_JSON)
    } else if path == BUILTIN_DAE_TEMPLATE {
        Some(DEFAULT_DAE_BASE)
    } else {
        None
    }
}

/// Normalize a global default template value: empty or built-in path becomes `None`.
pub fn normalize_default_template(client: TemplateClient, raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed == client.builtin_path() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Normalize a per-subscription template override: empty becomes `None` (inherit global default).
/// Unlike global defaults, `templates/base/...` is preserved so a subscription can explicitly pin
/// the built-in base even when the global default points to a custom template.
pub fn normalize_sub_template_override(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Resolve the effective template `(path, content)` for a given client.
///
/// Precedence:
/// 1. `sub_override` (explicit built-in base or custom file under `templates/`)
/// 2. `global_default` (explicit built-in base or custom file under `templates/`)
/// 3. Legacy `base/mihomo.yaml` or `base/singbox.json` if still present in `files`
/// 4. Built-in read-only base template
pub fn resolve_template_content(
    client: TemplateClient,
    sub_override: Option<&str>,
    global_default: Option<&str>,
    files: &BTreeMap<String, String>,
) -> Result<(String, String)> {
    if let Some(path) = normalize_sub_template_override(sub_override) {
        return load_explicit_template(client, &path, files, "subscription template");
    }
    if let Some(path) = normalize_default_template(client, global_default) {
        return load_explicit_template(client, &path, files, "default template");
    }
    let legacy = client.legacy_base_path();
    if let Some(content) = files.get(legacy) {
        return Ok((legacy.to_string(), content.clone()));
    }
    Ok((
        client.builtin_path().to_string(),
        client.builtin_content().to_string(),
    ))
}

fn load_explicit_template(
    client: TemplateClient,
    path: &str,
    files: &BTreeMap<String, String>,
    label: &str,
) -> Result<(String, String)> {
    if path == client.builtin_path() {
        return Ok((path.to_string(), client.builtin_content().to_string()));
    }
    if is_readonly_template_path(path) {
        bail!(
            "{label} \"{path}\" is not a valid {} built-in template (expected \"{}\")",
            client.as_str(),
            client.builtin_path()
        );
    }
    if template_client_for_path(path) != Some(client) {
        bail!(
            "{label} \"{path}\" must be under templates/ and end with {}",
            client.expected_extensions()
        );
    }
    let Some(content) = files.get(path) else {
        bail!("{label} \"{path}\" not found");
    };
    Ok((path.to_string(), content.clone()))
}

/// Return the effective template path without requiring the file content to exist (for display).
pub fn effective_template_path(
    client: TemplateClient,
    sub_override: Option<&str>,
    global_default: Option<&str>,
) -> String {
    if let Some(path) = normalize_sub_template_override(sub_override) {
        return path;
    }
    if let Some(path) = normalize_default_template(client, global_default) {
        return path;
    }
    client.builtin_path().to_string()
}

/// Validate that a template reference path is valid for `client` and exists in `files` (or is built-in).
pub fn validate_template_ref(
    client: TemplateClient,
    path: &str,
    files: &BTreeMap<String, String>,
) -> Result<()> {
    if path == client.builtin_path() {
        return Ok(());
    }
    if is_readonly_template_path(path) {
        bail!(
            "invalid {} template \"{path}\": only \"{}\" is available under templates/base/",
            client.as_str(),
            client.builtin_path()
        );
    }
    if template_client_for_path(path) != Some(client) {
        bail!(
            "invalid {} template \"{path}\": path must be under templates/ and end with {}",
            client.as_str(),
            client.expected_extensions()
        );
    }
    if !files.contains_key(path) {
        bail!("template \"{path}\" does not exist");
    }
    Ok(())
}

/// Compare two template contents for semantic equivalence during legacy `base/` migration.
pub fn template_matches_builtin(client: TemplateClient, content: &str) -> bool {
    let builtin = client.builtin_content();
    match client {
        TemplateClient::Mihomo | TemplateClient::Dae => content.trim() == builtin.trim(),
        TemplateClient::Singbox => {
            match (
                serde_json::from_str::<serde_json::Value>(content),
                serde_json::from_str::<serde_json::Value>(builtin),
            ) {
                (Ok(a), Ok(b)) => a == b,
                _ => content.trim() == builtin.trim(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn template_client_detection_and_readonly_paths() {
        assert_eq!(
            template_client_for_path("templates/home/mihomo.yaml"),
            Some(TemplateClient::Mihomo)
        );
        assert_eq!(
            template_client_for_path("templates/work.YML"),
            Some(TemplateClient::Mihomo)
        );
        assert_eq!(
            template_client_for_path("templates/singbox/office.json"),
            Some(TemplateClient::Singbox)
        );
        assert_eq!(template_client_for_path("templates/readme.txt"), None);
        assert_eq!(template_client_for_path("rules/default.yaml"), None);

        assert!(is_readonly_template_path("templates/base"));
        assert!(is_readonly_template_path("templates/base/"));
        assert!(is_readonly_template_path("templates/base/mihomo.yaml"));
        assert!(is_readonly_template_path("templates/base/custom.yaml"));
        assert!(!is_readonly_template_path("templates/base-custom.yaml"));
        assert!(!is_readonly_template_path("templates/custom/base/mihomo.yaml"));
    }

    #[test]
    fn resolve_precedence_sub_over_global_over_builtin() {
        let mut files = BTreeMap::new();
        files.insert(
            "templates/global.yaml".to_string(),
            "mixed-port: 7891\n".to_string(),
        );
        files.insert(
            "templates/sub.yaml".to_string(),
            "mixed-port: 7892\n".to_string(),
        );

        // 1. Built-in fallback when neither set
        let (p, c) = resolve_template_content(TemplateClient::Mihomo, None, None, &files).unwrap();
        assert_eq!(p, BUILTIN_MIHOMO_TEMPLATE);
        assert_eq!(c, DEFAULT_MIHOMO_BASE_YAML);

        // 2. Global default when sub unset
        let (p, c) = resolve_template_content(
            TemplateClient::Mihomo,
            None,
            Some("templates/global.yaml"),
            &files,
        )
        .unwrap();
        assert_eq!(p, "templates/global.yaml");
        assert_eq!(c, "mixed-port: 7891\n");

        // 3. Sub override beats global default
        let (p, c) = resolve_template_content(
            TemplateClient::Mihomo,
            Some("templates/sub.yaml"),
            Some("templates/global.yaml"),
            &files,
        )
        .unwrap();
        assert_eq!(p, "templates/sub.yaml");
        assert_eq!(c, "mixed-port: 7892\n");

        // 4. Sub explicitly pinning built-in base beats custom global default
        let (p, c) = resolve_template_content(
            TemplateClient::Mihomo,
            Some(BUILTIN_MIHOMO_TEMPLATE),
            Some("templates/global.yaml"),
            &files,
        )
        .unwrap();
        assert_eq!(p, BUILTIN_MIHOMO_TEMPLATE);
        assert_eq!(c, DEFAULT_MIHOMO_BASE_YAML);
    }
}

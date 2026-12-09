use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CookieSecureMode {
    Auto,
    Always,
    Never,
}

impl CookieSecureMode {
    pub fn from_env_str(val: Option<&str>) -> Self {
        match val.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            None | Some("") | Some("auto") => Self::Auto,
            Some("1") | Some("true") | Some("yes") | Some("always") => Self::Always,
            Some("0") | Some("false") | Some("no") | Some("never") => Self::Never,
            Some(other) => {
                tracing::warn!(value = %other, "unrecognized COOKIE_SECURE value; defaulting to auto");
                Self::Auto
            }
        }
    }
}

/// Resolve the encryption key from `ENCRYPTION_KEY` env var or `<data_dir>/.encryption-key`.
/// If neither exists, generates a new 32-byte random key and persists it with mode 0600 (Unix).
/// Returns `(key, Some(path))` if a new key file was created, or `(key, None)` otherwise.
pub fn resolve_encryption_key(env_key: &str, data_dir: &Path) -> Result<(String, Option<PathBuf>)> {
    if !env_key.trim().is_empty() {
        if env_key.len() < 16 {
            bail!("ENCRYPTION_KEY must be at least 16 characters");
        }
        return Ok((env_key.to_string(), None));
    }

    std::fs::create_dir_all(data_dir)
        .with_context(|| format!("creating data directory {}", data_dir.display()))?;
    let key_path = data_dir.join(".encryption-key");

    if key_path.exists() {
        let existing = std::fs::read_to_string(&key_path)
            .with_context(|| format!("reading encryption key from {}", key_path.display()))?;
        let key = existing.trim().to_string();
        if key.len() < 16 {
            bail!(
                "encryption key file {} is invalid (must be at least 16 characters)",
                key_path.display()
            );
        }
        return Ok((key, None));
    }

    let generated = crate::crypto::random_token(32);
    let write_res = {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        opts.open(&key_path)
            .and_then(|mut f| writeln!(f, "{generated}"))
    };

    match write_res {
        Ok(()) => Ok((generated, Some(key_path))),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = std::fs::read_to_string(&key_path)
                .with_context(|| format!("reading encryption key from {}", key_path.display()))?;
            let key = existing.trim().to_string();
            if key.len() < 16 {
                bail!(
                    "encryption key file {} is invalid (must be at least 16 characters)",
                    key_path.display()
                );
            }
            Ok((key, None))
        }
        Err(e) => Err(e)
            .with_context(|| format!("writing generated encryption key to {}", key_path.display())),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpaceConfig {
    pub name: String,
    pub paths: Vec<String>,
    #[serde(default = "default_validate")]
    pub validate: String,
}

fn default_validate() -> String {
    "syntax".to_string()
}

#[derive(Debug, Clone)]
pub struct OidcConfig {
    pub issuer: String,
    pub client_id: String,
    pub client_secret: String,
    pub redirect_uri: Option<String>,
    pub allowed_emails: Vec<String>,
    pub allowed_subs: Vec<String>,
    pub allowed_tenants: Vec<String>,
    pub trust_unverified_email: bool,
    pub direct_sign_in: Option<String>,
    pub label: String,
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub bind: String,
    pub data_dir: PathBuf,
    pub database_path: PathBuf,
    pub cache_dir: PathBuf,
    pub static_dir: PathBuf,
    pub defaults_dir: PathBuf,
    pub encryption_key: String,
    pub session_secret: String,
    pub admin_password: String,
    pub auth_disabled: bool,
    pub admin_email: String,
    pub oidc: Option<OidcConfig>,
    pub oidc_error: Option<String>,
    pub sub_base_url: Option<String>,
    pub sub_space: String,
    pub spaces: Vec<SpaceConfig>,
    pub export_spaces: Vec<String>,
    pub singbox_bin: String,
    pub mihomo_bin: String,
    pub cookie_secure: CookieSecureMode,
}

impl AppConfig {
    pub fn from_env() -> Self {
        let port = std::env::var("PORT").unwrap_or_else(|_| "8080".to_string());
        let bind = std::env::var("BIND").unwrap_or_else(|_| format!("0.0.0.0:{port}"));
        let data_dir = PathBuf::from(std::env::var("DATA_DIR").unwrap_or_else(|_| "./data".to_string()));
        let database_path = std::env::var("DATABASE_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|_| data_dir.join("sub-worker.db"));
        let cache_dir = std::env::var("CACHE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| data_dir.join("cache"));
        let static_dir = std::env::var("STATIC_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("./portal/dist/ui"));
        let defaults_dir = std::env::var("DEFAULTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("./defaults"));
        let encryption_key = std::env::var("ENCRYPTION_KEY").unwrap_or_default();
        let session_secret = std::env::var("SESSION_SECRET").unwrap_or_default();
        let admin_password = std::env::var("ADMIN_PASSWORD").unwrap_or_default();
        let auth_disabled = std::env::var("AUTH_DISABLED")
            .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        let admin_email = std::env::var("ADMIN_EMAIL").unwrap_or_else(|_| "admin@local".to_string());

        let oidc_issuer = std::env::var("OIDC_ISSUER")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let oidc_client_id = std::env::var("OIDC_CLIENT_ID")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let oidc_client_secret = std::env::var("OIDC_CLIENT_SECRET").unwrap_or_default();
        let oidc_redirect_uri = std::env::var("OIDC_REDIRECT_URI")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref uri) = oidc_redirect_uri {
            if uri.contains("/ui/auth/") {
                tracing::warn!(
                    redirect_uri = %uri,
                    "OIDC_REDIRECT_URI points to legacy /ui/auth/ path; update it and your IdP redirect URI to /auth/callback"
                );
            }
        }
        let oidc_allowed_emails: Vec<String> = std::env::var("OIDC_ALLOWED_EMAILS")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let oidc_allowed_subs: Vec<String> = std::env::var("OIDC_ALLOWED_SUBS")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let oidc_allowed_tenants: Vec<String> = std::env::var("OIDC_ALLOWED_TENANTS")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let oidc_trust_unverified_email = std::env::var("OIDC_TRUST_UNVERIFIED_EMAIL")
            .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        let oidc_direct_sign_in = std::env::var("OIDC_DIRECT_SIGN_IN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let oidc_label = std::env::var("OIDC_LABEL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Logto".to_string());

        let (oidc, oidc_error) = match (oidc_issuer, oidc_client_id) {
            (Some(issuer), Some(client_id)) => {
                if oidc_allowed_emails.is_empty() && oidc_allowed_subs.is_empty() {
                    (
                        None,
                        Some(
                            "OIDC_ALLOWED_EMAILS or OIDC_ALLOWED_SUBS must be set when OIDC is enabled"
                                .to_string(),
                        ),
                    )
                } else {
                    (
                        Some(OidcConfig {
                            issuer,
                            client_id,
                            client_secret: oidc_client_secret,
                            redirect_uri: oidc_redirect_uri,
                            allowed_emails: oidc_allowed_emails,
                            allowed_subs: oidc_allowed_subs,
                            allowed_tenants: oidc_allowed_tenants,
                            trust_unverified_email: oidc_trust_unverified_email,
                            direct_sign_in: oidc_direct_sign_in,
                            label: oidc_label,
                        }),
                        None,
                    )
                }
            }
            (Some(_), None) => (
                None,
                Some("OIDC_CLIENT_ID must be set when OIDC_ISSUER is set".to_string()),
            ),
            (None, Some(_)) => (
                None,
                Some("OIDC_ISSUER must be set when OIDC_CLIENT_ID is set".to_string()),
            ),
            (None, None) => (None, None),
        };
        let sub_base_url = std::env::var("SUB_BASE_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());
        let sub_space = std::env::var("SUB_SPACE").unwrap_or_else(|_| "proxy".to_string());

        let default_spaces = vec![
            SpaceConfig {
                name: "proxy".to_string(),
                paths: vec![
                    "templates/**".to_string(),
                    "rules/**".to_string(),
                    "rule-sets/**".to_string(),
                    "lists/**".to_string(),
                ],
                validate: "proxy".to_string(),
            },
            SpaceConfig {
                name: "dotfiles".to_string(),
                paths: vec!["**".to_string()],
                validate: "syntax".to_string(),
            },
        ];

        let spaces = std::env::var("SPACES")
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<SpaceConfig>>(&s).ok())
            .unwrap_or(default_spaces);

        let export_spaces = std::env::var("EXPORT_SPACES")
            .unwrap_or_else(|_| "dotfiles".to_string())
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let singbox_bin = std::env::var("SINGBOX_BIN").unwrap_or_else(|_| "sing-box".to_string());
        let mihomo_bin = std::env::var("MIHOMO_BIN").unwrap_or_else(|_| "mihomo".to_string());
        let cookie_secure = CookieSecureMode::from_env_str(std::env::var("COOKIE_SECURE").ok().as_deref());

        Self {
            bind,
            data_dir,
            database_path,
            cache_dir,
            static_dir,
            defaults_dir,
            encryption_key,
            session_secret,
            admin_password,
            auth_disabled,
            admin_email,
            oidc,
            oidc_error,
            sub_base_url,
            sub_space,
            spaces,
            export_spaces,
            singbox_bin,
            mihomo_bin,
            cookie_secure,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_secure_mode_parsing() {
        assert_eq!(CookieSecureMode::from_env_str(None), CookieSecureMode::Auto);
        assert_eq!(CookieSecureMode::from_env_str(Some("")), CookieSecureMode::Auto);
        assert_eq!(CookieSecureMode::from_env_str(Some("auto")), CookieSecureMode::Auto);
        assert_eq!(CookieSecureMode::from_env_str(Some("AUTO")), CookieSecureMode::Auto);
        assert_eq!(CookieSecureMode::from_env_str(Some("true")), CookieSecureMode::Always);
        assert_eq!(CookieSecureMode::from_env_str(Some("1")), CookieSecureMode::Always);
        assert_eq!(CookieSecureMode::from_env_str(Some("false")), CookieSecureMode::Never);
        assert_eq!(CookieSecureMode::from_env_str(Some("0")), CookieSecureMode::Never);
    }

    #[test]
    fn resolve_encryption_key_generates_and_persists() {
        let tmp = tempfile::tempdir().unwrap();
        let (k1, created) = resolve_encryption_key("", tmp.path()).unwrap();
        assert!(k1.len() >= 32);
        assert_eq!(created, Some(tmp.path().join(".encryption-key")));

        // Second call loads the same persisted key
        let (k2, created2) = resolve_encryption_key("", tmp.path()).unwrap();
        assert_eq!(k1, k2);
        assert!(created2.is_none());

        // Explicit env key takes precedence and is preserved verbatim (no trimming)
        let (k3, created3) =
            resolve_encryption_key("my-explicit-env-key-1234\n", tmp.path()).unwrap();
        assert_eq!(k3, "my-explicit-env-key-1234\n");
        assert!(created3.is_none());

        // Too-short env key is rejected
        assert!(resolve_encryption_key("short", tmp.path()).is_err());
    }
}

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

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
    pub cookie_secure: bool,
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
                    "base/mihomo.yaml".to_string(),
                    "base/singbox.json".to_string(),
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
        let cookie_secure = std::env::var("COOKIE_SECURE")
            .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
            .unwrap_or_else(|_| {
                sub_base_url
                    .as_deref()
                    .map(|u| u.starts_with("https://"))
                    .unwrap_or(false)
            });

        Self {
            bind,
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

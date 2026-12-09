//! OpenID Connect (OIDC) Authorization Code + PKCE authentication (Logto compatible).

use crate::auth;
use crate::config::{AppConfig, OidcConfig};
use anyhow::{anyhow, bail, Context, Result};
use axum::http::HeaderMap;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::RwLock;

pub const OIDC_TX_COOKIE_NAME: &str = "sw_oidc_tx";
pub const OIDC_TX_TTL_SECS: i64 = 600;
const OIDC_TX_DOMAIN: &[u8] = b"sub-worker-oidc-tx-v1:";

#[derive(Debug, Clone, Deserialize)]
pub struct OidcDiscovery {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub userinfo_endpoint: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub end_session_endpoint: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct OidcDiscoveryCache {
    inner: std::sync::Arc<RwLock<Option<OidcDiscovery>>>,
}

impl OidcDiscoveryCache {
    pub async fn get_or_fetch(
        &self,
        http: &reqwest::Client,
        issuer: &str,
    ) -> Result<OidcDiscovery> {
        if let Some(doc) = self.inner.read().await.clone() {
            return Ok(doc);
        }
        let url = format!("{}/.well-known/openid-configuration", issuer.trim_end_matches('/'));
        let resp = http
            .get(&url)
            .send()
            .await
            .with_context(|| format!("fetching OIDC discovery from {url}"))?;
        if !resp.status().is_success() {
            bail!("OIDC discovery {url} returned HTTP {}", resp.status());
        }
        let body = resp
            .bytes()
            .await
            .with_context(|| format!("reading OIDC discovery from {url}"))?;
        let doc: OidcDiscovery = serde_json::from_slice(&body)
            .with_context(|| format!("parsing OIDC discovery from {url}"))?;
        *self.inner.write().await = Some(doc.clone());
        Ok(doc)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OidcTx {
    pub state: String,
    pub nonce: String,
    pub code_verifier: String,
    pub redirect_uri: String,
    pub exp: i64,
}

pub fn random_b64url(len: usize) -> String {
    let mut buf = vec![0u8; len];
    rand::thread_rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

pub fn pkce_s256_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub fn issue_tx_cookie(tx: &OidcTx, config: &AppConfig, password_key: &str, secure: bool) -> String {
    let token = auth::sign_token(
        OIDC_TX_DOMAIN,
        &serde_json::to_vec(tx).unwrap_or_default(),
        &config.session_secret,
        password_key,
        &config.encryption_key,
    );
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{OIDC_TX_COOKIE_NAME}={token}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age={OIDC_TX_TTL_SECS}{secure_attr}"
    )
}

pub fn clear_tx_cookie(secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!("{OIDC_TX_COOKIE_NAME}=; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=0{secure_attr}")
}

pub fn verify_tx_cookie(headers: &HeaderMap, config: &AppConfig, password_key: &str) -> Option<OidcTx> {
    let raw = auth::read_cookie(headers, OIDC_TX_COOKIE_NAME)?;
    let bytes = auth::verify_token(
        OIDC_TX_DOMAIN,
        raw,
        &config.session_secret,
        password_key,
        &config.encryption_key,
    )?;
    let tx: OidcTx = serde_json::from_slice(&bytes).ok()?;
    if tx.exp < chrono::Utc::now().timestamp() {
        return None;
    }
    Some(tx)
}

pub fn constant_time_str_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

pub fn build_authorize_url(
    discovery: &OidcDiscovery,
    oidc: &OidcConfig,
    tx: &OidcTx,
) -> Result<String> {
    let mut url = url::Url::parse(&discovery.authorization_endpoint)
        .context("invalid OIDC authorization_endpoint")?;
    let challenge = pkce_s256_challenge(&tx.code_verifier);
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("client_id", &oidc.client_id);
        q.append_pair("redirect_uri", &tx.redirect_uri);
        q.append_pair("response_type", "code");
        q.append_pair("scope", "openid profile email");
        q.append_pair("state", &tx.state);
        q.append_pair("nonce", &tx.nonce);
        q.append_pair("code_challenge", &challenge);
        q.append_pair("code_challenge_method", "S256");
        if let Some(ref direct) = oidc.direct_sign_in {
            q.append_pair("direct_sign_in", direct);
        }
    }
    Ok(url.to_string())
}

#[derive(Debug, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    #[serde(default)]
    pub id_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UserInfo {
    pub sub: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub email_verified: Option<bool>,
    #[serde(skip)]
    pub untrusted_multi_tenant: bool,
}

#[derive(Debug, Deserialize)]
struct IdTokenClaims {
    #[serde(default)]
    iss: Option<String>,
    #[serde(default)]
    tid: Option<String>,
    #[serde(default)]
    sub: Option<String>,
    #[serde(default)]
    nonce: Option<String>,
    #[serde(default)]
    aud: Option<serde_json::Value>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    preferred_username: Option<String>,
    #[serde(default)]
    email_verified: Option<bool>,
}

fn verify_id_token_claims(
    id_token: &str,
    expected_issuer: &str,
    expected_client_id: &str,
    expected_nonce: &str,
    expected_sub: &str,
    allowed_tenants: &[String],
) -> Result<(IdTokenClaims, bool)> {
    let mut parts = id_token.split('.');
    let _header = parts.next().ok_or_else(|| anyhow!("malformed id_token"))?;
    let payload_b64 = parts.next().ok_or_else(|| anyhow!("malformed id_token"))?;
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .context("decoding id_token payload")?;
    let claims: IdTokenClaims =
        serde_json::from_slice(&payload_bytes).context("parsing id_token claims")?;

    let (resolved_issuer, untrusted_multi_tenant) = if expected_issuer.contains("{tenantid}") {
        let tid = claims
            .tid
            .as_deref()
            .filter(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
            .ok_or_else(|| anyhow!("id_token missing valid tid for templated issuer"))?;
        let tid_lower = tid.to_ascii_lowercase();
        if !allowed_tenants.is_empty() && !allowed_tenants.iter().any(|t| t == &tid_lower) {
            bail!("id_token tenant is not in OIDC_ALLOWED_TENANTS");
        }
        (expected_issuer.replace("{tenantid}", tid), allowed_tenants.is_empty())
    } else {
        (expected_issuer.to_string(), false)
    };

    if let Some(ref iss) = claims.iss {
        if iss.trim_end_matches('/') != resolved_issuer.trim_end_matches('/') {
            bail!("id_token issuer mismatch");
        }
    }
    if let Some(ref sub) = claims.sub {
        if sub != expected_sub {
            bail!("id_token subject mismatch");
        }
    }
    if let Some(ref nonce) = claims.nonce {
        if !constant_time_str_eq(nonce, expected_nonce) {
            bail!("id_token nonce mismatch");
        }
    } else {
        bail!("id_token missing nonce");
    }
    if let Some(ref aud) = claims.aud {
        let aud_ok = match aud {
            serde_json::Value::String(s) => s == expected_client_id,
            serde_json::Value::Array(arr) => arr.iter().any(|v| v.as_str() == Some(expected_client_id)),
            _ => false,
        };
        if !aud_ok {
            bail!("id_token audience mismatch");
        }
    }
    Ok((claims, untrusted_multi_tenant))
}

pub async fn exchange_code_and_fetch_user(
    http: &reqwest::Client,
    discovery: &OidcDiscovery,
    oidc: &OidcConfig,
    tx: &OidcTx,
    code: &str,
) -> Result<UserInfo> {
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", &tx.redirect_uri),
        ("client_id", &oidc.client_id),
        ("code_verifier", &tx.code_verifier),
    ];
    if !oidc.client_secret.is_empty() {
        form.push(("client_secret", &oidc.client_secret));
    }

    let token_resp = http
        .post(&discovery.token_endpoint)
        .form(&form)
        .send()
        .await
        .context("exchanging OIDC authorization code")?;
    if !token_resp.status().is_success() {
        let status = token_resp.status();
        let body = token_resp.text().await.unwrap_or_default();
        bail!("OIDC token exchange failed (HTTP {status}): {body}");
    }
    let token_bytes = token_resp
        .bytes()
        .await
        .context("reading OIDC token response")?;
    let tokens: TokenResponse =
        serde_json::from_slice(&token_bytes).context("parsing OIDC token response")?;

    let ui_resp = http
        .get(&discovery.userinfo_endpoint)
        .bearer_auth(&tokens.access_token)
        .send()
        .await
        .context("fetching OIDC userinfo")?;
    if !ui_resp.status().is_success() {
        let status = ui_resp.status();
        let body = ui_resp.text().await.unwrap_or_default();
        bail!("OIDC userinfo failed (HTTP {status}): {body}");
    }
    let ui_bytes = ui_resp
        .bytes()
        .await
        .context("reading OIDC userinfo")?;
    let mut user: UserInfo = serde_json::from_slice(&ui_bytes).context("parsing OIDC userinfo")?;

    if let Some(ref id_token) = tokens.id_token {
        let (claims, untrusted_multi_tenant) = verify_id_token_claims(
            id_token,
            &discovery.issuer,
            &oidc.client_id,
            &tx.nonce,
            &user.sub,
            &oidc.allowed_tenants,
        )?;
        user.untrusted_multi_tenant = untrusted_multi_tenant;
        if user.email.is_none() {
            user.email = claims
                .email
                .or_else(|| claims.preferred_username.filter(|u| u.contains('@')));
        }
        if user.email_verified.is_none() {
            user.email_verified = claims.email_verified;
        }
    } else if discovery.issuer.contains("{tenantid}") {
        bail!("id_token required to resolve tenant for templated issuer");
    }

    Ok(user)
}

/// Checks whether the OIDC user is permitted by `OIDC_ALLOWED_SUBS` or `OIDC_ALLOWED_EMAILS`.
/// Returns the display identity (email or sub) on success.
pub fn authorize_user(oidc: &OidcConfig, user: &UserInfo) -> Result<String> {
    if oidc.allowed_subs.iter().any(|s| s == &user.sub) {
        return Ok(user.email.clone().unwrap_or_else(|| user.sub.clone()));
    }
    if let Some(ref email) = user.email {
        let normalized = email.trim().to_ascii_lowercase();
        let can_trust_unverified = oidc.trust_unverified_email && !user.untrusted_multi_tenant;
        let email_ok = user.email_verified == Some(true)
            || (can_trust_unverified && user.email_verified != Some(false));
        if email_ok && oidc.allowed_emails.iter().any(|allowed| allowed == &normalized) {
            return Ok(normalized);
        }
    }
    bail!("account is not authorized to access this portal")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc7636_vector() {
        // RFC 7636 Appendix B test vector
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_s256_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn allowlist_checks_email_verified_and_sub() {
        let cfg = OidcConfig {
            issuer: "https://login.example.com/oidc".into(),
            client_id: "cid".into(),
            client_secret: String::new(),
            redirect_uri: None,
            allowed_emails: vec!["alice@outlook.com".into()],
            allowed_subs: vec!["sub-42".into()],
            allowed_tenants: vec![],
            trust_unverified_email: false,
            direct_sign_in: None,
            label: "Logto".into(),
        };

        // Allowed email (case-insensitive)
        let ok = authorize_user(
            &cfg,
            &UserInfo {
                sub: "other".into(),
                email: Some("Alice@Outlook.com".into()),
                email_verified: Some(true),
                untrusted_multi_tenant: false,
            },
        );
        assert_eq!(ok.unwrap(), "alice@outlook.com");

        // Explicitly unverified email is rejected
        let unverified = authorize_user(
            &cfg,
            &UserInfo {
                sub: "other".into(),
                email: Some("alice@outlook.com".into()),
                email_verified: Some(false),
                untrusted_multi_tenant: false,
            },
        );
        assert!(unverified.is_err());

        // Missing email_verified claim is rejected by default (fail closed)
        let missing_verified = authorize_user(
            &cfg,
            &UserInfo {
                sub: "other".into(),
                email: Some("alice@outlook.com".into()),
                email_verified: None,
                untrusted_multi_tenant: false,
            },
        );
        assert!(missing_verified.is_err());

        // Opt-in trust_unverified_email accepts missing email_verified on single-tenant / allowlisted tenant
        // while still rejecting explicit email_verified: false and untrusted multi-tenant issuers (nOAuth)
        let mut ms_cfg = cfg.clone();
        ms_cfg.trust_unverified_email = true;
        assert_eq!(
            authorize_user(
                &ms_cfg,
                &UserInfo {
                    sub: "other".into(),
                    email: Some("Alice@Outlook.com".into()),
                    email_verified: None,
                    untrusted_multi_tenant: false,
                },
            )
            .unwrap(),
            "alice@outlook.com"
        );
        assert!(authorize_user(
            &ms_cfg,
            &UserInfo {
                sub: "other".into(),
                email: Some("alice@outlook.com".into()),
                email_verified: None,
                untrusted_multi_tenant: true,
            },
        )
        .is_err());
        assert!(authorize_user(
            &ms_cfg,
            &UserInfo {
                sub: "other".into(),
                email: Some("alice@outlook.com".into()),
                email_verified: Some(false),
                untrusted_multi_tenant: false,
            },
        )
        .is_err());

        // Allowed sub passes even without email
        let by_sub = authorize_user(
            &cfg,
            &UserInfo {
                sub: "sub-42".into(),
                email: None,
                email_verified: None,
                untrusted_multi_tenant: true,
            },
        );
        assert_eq!(by_sub.unwrap(), "sub-42");

        // Disallowed user rejected
        let denied = authorize_user(
            &cfg,
            &UserInfo {
                sub: "stranger".into(),
                email: Some("stranger@outlook.com".into()),
                email_verified: Some(true),
                untrusted_multi_tenant: false,
            },
        );
        assert!(denied.is_err());
    }

    #[test]
    fn templated_issuer_enforces_allowed_tenants_and_flags_untrusted() {
        let now = chrono::Utc::now().timestamp();
        let make_jwt = |iss: &str, tid: Option<&str>| {
            let hdr = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256"}"#);
            let mut payload = serde_json::json!({
                "iss": iss,
                "aud": "cid",
                "nonce": "n1",
                "exp": now + 300,
                "sub": "u1",
                "email": "alice@outlook.com",
            });
            if let Some(t) = tid {
                payload["tid"] = serde_json::json!(t);
            }
            let body = URL_SAFE_NO_PAD.encode(payload.to_string());
            format!("{hdr}.{body}.sig")
        };

        let templated = "https://login.microsoftonline.com/{tenantid}/v2.0";
        let consumer_tid = "9188040d-6c67-4c5b-b112-36a304b66dad";
        let consumer_iss = format!("https://login.microsoftonline.com/{consumer_tid}/v2.0");
        let jwt = make_jwt(&consumer_iss, Some(consumer_tid));

        // Without allowed_tenants, templated issuer succeeds for claim verification but flags untrusted_multi_tenant=true
        let (_, untrusted) =
            verify_id_token_claims(&jwt, templated, "cid", "n1", "u1", &[]).unwrap();
        assert!(untrusted);

        // With matching allowed_tenants, untrusted_multi_tenant=false
        let (_, untrusted) = verify_id_token_claims(
            &jwt,
            templated,
            "cid",
            "n1",
            "u1",
            &[consumer_tid.to_string()],
        )
        .unwrap();
        assert!(!untrusted);

        // Unknown tid is rejected when allowed_tenants is non-empty
        let attacker_jwt = make_jwt(
            "https://login.microsoftonline.com/attacker-tenant-id/v2.0",
            Some("attacker-tenant-id"),
        );
        assert!(verify_id_token_claims(
            &attacker_jwt,
            templated,
            "cid",
            "n1",
            "u1",
            &[consumer_tid.to_string()],
        )
        .is_err());

        // Fixed /consumers issuer (non-templated) is never untrusted_multi_tenant
        let (_, untrusted) =
            verify_id_token_claims(&jwt, &consumer_iss, "cid", "n1", "u1", &[]).unwrap();
        assert!(!untrusted);
    }
}

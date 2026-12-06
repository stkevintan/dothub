//! Built-in admin password authentication with HMAC-SHA256 signed HttpOnly session cookies.
//! Cookie value format: `<base64url(payload_json)>.<base64url(hmac_sha256)>`

use crate::config::OidcConfig;
use axum::http::{header, HeaderMap};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "sw_session";
pub const SESSION_TTL_SECS: i64 = 30 * 24 * 3600; // 30 days

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionKind {
    Password,
    Oidc,
}

fn default_session_kind() -> SessionKind {
    SessionKind::Password
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionPayload {
    email: String,
    #[serde(default = "default_session_kind")]
    kind: SessionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sub: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    email_verified: Option<bool>,
    exp: i64,
}

fn signing_key(domain: &[u8], session_secret: &str, admin_password: &str, encryption_key: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(domain);
    h.update(session_secret.as_bytes());
    h.update(b":");
    h.update(admin_password.as_bytes());
    h.update(b":");
    h.update(encryption_key.as_bytes());
    let out = h.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&out);
    key
}

pub fn sign_token(
    domain: &[u8],
    payload_bytes: &[u8],
    session_secret: &str,
    admin_password: &str,
    encryption_key: &str,
) -> String {
    let encoded = URL_SAFE_NO_PAD.encode(payload_bytes);
    let key = signing_key(domain, session_secret, admin_password, encryption_key);
    let mut mac = HmacSha256::new_from_slice(&key).expect("HMAC key");
    mac.update(encoded.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{encoded}.{sig}")
}

pub fn verify_token(
    domain: &[u8],
    raw: &str,
    session_secret: &str,
    admin_password: &str,
    encryption_key: &str,
) -> Option<Vec<u8>> {
    let (encoded, sig_b64) = raw.split_once('.')?;
    let sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let key = signing_key(domain, session_secret, admin_password, encryption_key);
    let mut mac = HmacSha256::new_from_slice(&key).ok()?;
    mac.update(encoded.as_bytes());
    mac.verify_slice(&sig).ok()?;
    URL_SAFE_NO_PAD.decode(encoded).ok()
}

pub fn verify_password(candidate: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let a = Sha256::digest(candidate.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    bool::from(a.ct_eq(&b))
}

#[allow(clippy::too_many_arguments)]
pub fn issue_session_cookie(
    email: &str,
    kind: SessionKind,
    sub: Option<&str>,
    email_verified: Option<bool>,
    session_secret: &str,
    admin_password: &str,
    encryption_key: &str,
    secure: bool,
) -> String {
    let now = chrono::Utc::now().timestamp();
    let payload = SessionPayload {
        email: email.to_string(),
        kind,
        sub: sub.map(str::to_string),
        email_verified,
        exp: now + SESSION_TTL_SECS,
    };
    let token = sign_token(
        b"sub-worker-session-v1:",
        &serde_json::to_vec(&payload).unwrap_or_default(),
        session_secret,
        admin_password,
        encryption_key,
    );
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{SESSION_COOKIE_NAME}={token}; Path=/ui; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}{secure_attr}"
    )
}

pub fn clear_session_cookie(secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!("{SESSION_COOKIE_NAME}=; Path=/ui; HttpOnly; SameSite=Lax; Max-Age=0{secure_attr}")
}

pub fn read_cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let cookie_hdr = headers.get(header::COOKIE)?.to_str().ok()?;
    let prefix = format!("{name}=");
    cookie_hdr
        .split(';')
        .map(str::trim)
        .find_map(|kv| kv.strip_prefix(&prefix))
}

pub fn authenticate_request(
    headers: &HeaderMap,
    session_secret: &str,
    admin_password: &str,
    oidc: Option<&OidcConfig>,
    auth_disabled: bool,
    encryption_key: &str,
    default_email: &str,
) -> Option<String> {
    if auth_disabled {
        return Some(default_email.to_string());
    }
    if admin_password.is_empty() && oidc.is_none() {
        return None;
    }
    if !admin_password.is_empty() {
        if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
            if let Some(tok) = auth.strip_prefix("Bearer ").map(str::trim) {
                if verify_password(tok, admin_password) {
                    return Some(default_email.to_string());
                }
            }
        }
    }
    let raw = read_cookie(headers, SESSION_COOKIE_NAME)?;
    let payload_bytes = verify_token(
        b"sub-worker-session-v1:",
        raw,
        session_secret,
        admin_password,
        encryption_key,
    )?;
    let payload: SessionPayload = serde_json::from_slice(&payload_bytes).ok()?;
    if payload.exp < chrono::Utc::now().timestamp() {
        return None;
    }
    match payload.kind {
        SessionKind::Password => {
            if admin_password.is_empty() {
                return None;
            }
        }
        SessionKind::Oidc => {
            let oidc_cfg = oidc?;
            let sub_allowed = payload
                .sub
                .as_deref()
                .is_some_and(|s| oidc_cfg.allowed_subs.iter().any(|allowed| allowed == s));
            let email_ok = payload.email_verified == Some(true)
                || (oidc_cfg.trust_unverified_email && payload.email_verified != Some(false));
            let email_allowed = email_ok
                && oidc_cfg
                    .allowed_emails
                    .iter()
                    .any(|allowed| allowed == &payload.email.trim().to_ascii_lowercase());
            if !sub_allowed && !email_allowed {
                return None;
            }
        }
    }
    Some(payload.email)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn sample_oidc(emails: &[&str], subs: &[&str]) -> OidcConfig {
        OidcConfig {
            issuer: "https://login.example.com/oidc".into(),
            client_id: "cid".into(),
            client_secret: String::new(),
            redirect_uri: None,
            allowed_emails: emails.iter().map(|s| s.to_string()).collect(),
            allowed_subs: subs.iter().map(|s| s.to_string()).collect(),
            allowed_tenants: vec![],
            trust_unverified_email: false,
            direct_sign_in: None,
            label: "Logto".into(),
        }
    }

    #[test]
    fn issue_and_verify_cookie() {
        let cookie = issue_session_cookie(
            "alice@example.com",
            SessionKind::Password,
            None,
            None,
            "",
            "secret-pass",
            "enc-key-1234567890",
            false,
        );
        let pair = cookie.split(';').next().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, HeaderValue::from_str(pair).unwrap());
        let who = authenticate_request(&headers, "", "secret-pass", None, false, "enc-key-1234567890", "admin@local");
        assert_eq!(who.as_deref(), Some("alice@example.com"));
        assert!(authenticate_request(&headers, "", "other-pass", None, false, "enc-key-1234567890", "admin@local").is_none());
        // Fail closed when both admin_password and oidc are disabled
        assert!(authenticate_request(&HeaderMap::new(), "", "", None, false, "enc-key-1234567890", "admin@local").is_none());

        // OIDC-only mode accepts signed OIDC session cookie while user is in allowlist
        let oidc = sample_oidc(&["bob@outlook.com"], &["sub-99"]);
        let oidc_cookie = issue_session_cookie(
            "bob@outlook.com",
            SessionKind::Oidc,
            Some("sub-1"),
            Some(true),
            "sess-sec",
            "",
            "enc-key-1234567890",
            false,
        );
        let oidc_pair = oidc_cookie.split(';').next().unwrap();
        let mut oidc_headers = HeaderMap::new();
        oidc_headers.insert(header::COOKIE, HeaderValue::from_str(oidc_pair).unwrap());
        assert_eq!(
            authenticate_request(&oidc_headers, "sess-sec", "", Some(&oidc), false, "enc-key-1234567890", "admin@local").as_deref(),
            Some("bob@outlook.com")
        );

        // Removing user from allowlist immediately invalidates existing OIDC cookie
        let shrunk_oidc = sample_oidc(&["someone-else@outlook.com"], &[]);
        assert!(
            authenticate_request(&oidc_headers, "sess-sec", "", Some(&shrunk_oidc), false, "enc-key-1234567890", "admin@local").is_none()
        );

        // Disabling OIDC immediately invalidates existing OIDC cookie even if password auth is enabled
        let oidc_with_pass_cookie = issue_session_cookie(
            "bob@outlook.com",
            SessionKind::Oidc,
            Some("sub-1"),
            Some(true),
            "sess-sec",
            "secret-pass",
            "enc-key-1234567890",
            false,
        );
        let mut oidc_with_pass_headers = HeaderMap::new();
        oidc_with_pass_headers.insert(
            header::COOKIE,
            HeaderValue::from_str(oidc_with_pass_cookie.split(';').next().unwrap()).unwrap(),
        );
        assert!(
            authenticate_request(&oidc_with_pass_headers, "sess-sec", "secret-pass", None, false, "enc-key-1234567890", "admin@local").is_none()
        );

        // Explicit email_verified=false is still rejected when trust_unverified_email=true once sub is removed
        let mut trust_oidc = sample_oidc(&["bob@outlook.com"], &[]);
        trust_oidc.trust_unverified_email = true;
        let explicit_false_cookie = issue_session_cookie(
            "bob@outlook.com",
            SessionKind::Oidc,
            Some("sub-removed"),
            Some(false),
            "sess-sec",
            "",
            "enc-key-1234567890",
            false,
        );
        let mut explicit_false_headers = HeaderMap::new();
        explicit_false_headers.insert(
            header::COOKIE,
            HeaderValue::from_str(explicit_false_cookie.split(';').next().unwrap()).unwrap(),
        );
        assert!(
            authenticate_request(&explicit_false_headers, "sess-sec", "", Some(&trust_oidc), false, "enc-key-1234567890", "admin@local").is_none()
        );

        // Sub-based allowlist works without verified email, and revokes when sub is removed
        let sub_cookie = issue_session_cookie(
            "sub-99",
            SessionKind::Oidc,
            Some("sub-99"),
            None,
            "sess-sec",
            "",
            "enc-key-1234567890",
            false,
        );
        let mut sub_headers = HeaderMap::new();
        sub_headers.insert(
            header::COOKIE,
            HeaderValue::from_str(sub_cookie.split(';').next().unwrap()).unwrap(),
        );
        assert_eq!(
            authenticate_request(&sub_headers, "sess-sec", "", Some(&oidc), false, "enc-key-1234567890", "admin@local").as_deref(),
            Some("sub-99")
        );
        assert!(
            authenticate_request(&sub_headers, "sess-sec", "", Some(&shrunk_oidc), false, "enc-key-1234567890", "admin@local").is_none()
        );

        assert_eq!(
            authenticate_request(&HeaderMap::new(), "", "", None, true, "enc-key-1234567890", "admin@local").as_deref(),
            Some("admin@local")
        );
    }
}

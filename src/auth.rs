//! Built-in admin password authentication with HMAC-SHA256 signed HttpOnly session cookies.
//! Cookie value format: `<base64url(payload_json)>.<base64url(hmac_sha256)>`

use axum::http::{header, HeaderMap};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_COOKIE_NAME: &str = "sw_session";
pub const SESSION_TTL_SECS: i64 = 30 * 24 * 3600; // 30 days

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionPayload {
    email: String,
    exp: i64,
}

fn signing_key(admin_password: &str, encryption_key: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"sub-worker-session-v1:");
    h.update(admin_password.as_bytes());
    h.update(b":");
    h.update(encryption_key.as_bytes());
    let out = h.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&out);
    key
}

pub fn verify_password(candidate: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let a = Sha256::digest(candidate.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    bool::from(a.ct_eq(&b))
}

pub fn issue_session_cookie(
    email: &str,
    admin_password: &str,
    encryption_key: &str,
    secure: bool,
) -> String {
    let now = chrono::Utc::now().timestamp();
    let payload = SessionPayload {
        email: email.to_string(),
        exp: now + SESSION_TTL_SECS,
    };
    let encoded = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap_or_default());
    let key = signing_key(admin_password, encryption_key);
    let mut mac = HmacSha256::new_from_slice(&key).expect("HMAC key");
    mac.update(encoded.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    let secure_attr = if secure { "; Secure" } else { "" };
    format!(
        "{SESSION_COOKIE_NAME}={encoded}.{sig}; Path=/ui; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}{secure_attr}"
    )
}

pub fn clear_session_cookie(secure: bool) -> String {
    let secure_attr = if secure { "; Secure" } else { "" };
    format!("{SESSION_COOKIE_NAME}=; Path=/ui; HttpOnly; SameSite=Lax; Max-Age=0{secure_attr}")
}

pub fn authenticate_request(
    headers: &HeaderMap,
    admin_password: &str,
    auth_disabled: bool,
    encryption_key: &str,
    default_email: &str,
) -> Option<String> {
    if auth_disabled {
        return Some(default_email.to_string());
    }
    if admin_password.is_empty() {
        return None;
    }
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(tok) = auth.strip_prefix("Bearer ").map(str::trim) {
            if verify_password(tok, admin_password) {
                return Some(default_email.to_string());
            }
        }
    }
    let cookie_hdr = headers.get(header::COOKIE)?.to_str().ok()?;
    let raw = cookie_hdr
        .split(';')
        .map(str::trim)
        .find_map(|kv| kv.strip_prefix(&format!("{SESSION_COOKIE_NAME}=")))?;
    let (encoded, sig_b64) = raw.split_once('.')?;
    let sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let key = signing_key(admin_password, encryption_key);
    let mut mac = HmacSha256::new_from_slice(&key).ok()?;
    mac.update(encoded.as_bytes());
    mac.verify_slice(&sig).ok()?;
    let payload_bytes = URL_SAFE_NO_PAD.decode(encoded).ok()?;
    let payload: SessionPayload = serde_json::from_slice(&payload_bytes).ok()?;
    if payload.exp < chrono::Utc::now().timestamp() {
        return None;
    }
    Some(payload.email)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn issue_and_verify_cookie() {
        let cookie = issue_session_cookie("alice@example.com", "secret-pass", "enc-key-1234567890", false);
        let pair = cookie.split(';').next().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, HeaderValue::from_str(pair).unwrap());
        let who = authenticate_request(&headers, "secret-pass", false, "enc-key-1234567890", "admin@local");
        assert_eq!(who.as_deref(), Some("alice@example.com"));
        assert!(authenticate_request(&headers, "other-pass", false, "enc-key-1234567890", "admin@local").is_none());
        // Fail closed when admin_password is empty and auth_disabled is false
        assert!(authenticate_request(&HeaderMap::new(), "", false, "enc-key-1234567890", "admin@local").is_none());
        assert_eq!(
            authenticate_request(&HeaderMap::new(), "", true, "enc-key-1234567890", "admin@local").as_deref(),
            Some("admin@local")
        );
    }
}
